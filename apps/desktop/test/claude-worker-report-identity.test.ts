import { randomUUID } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { claudeWorkerEndedTurns } from "../../../packages/backend/src/agents/claude/claude-worker-turns";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import {
  annotateManagedInputMessage,
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { observeReadHistory } from "../../../packages/backend/src/read-state-history";
import {
  conversationReadKey,
  ReadStateLedger,
} from "../../../packages/backend/src/read-state-ledger";

it("reports a live Claude turn once after positioning its transcript result and restarting", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-worker-report-"));
  const start = Date.parse("2026-01-01T12:00:00Z");
  const at = (offset: number) => new Date(start + offset).toISOString();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const nativeId = randomUUID();
  const liveTurnId = randomUUID();
  const replyId = randomUUID();
  const markerId = randomUUID();
  const nextTurnId = randomUUID();
  const nextReplyId = randomUUID();
  const transcript = path.join(root, "transcript.jsonl");
  const key = conversationReadKey("claude-code", root, nativeId);
  const ledger = new ReadStateLedger(root);
  const reply = "Original work result";
  const delivered = vi.fn(() => false);
  const v = { sessionId: nativeId, entrypoint: "sdk-cli" };
  const rows = [
    { ...v, type: "user", uuid: liveTurnId, timestamp: at(1_000), message: { content: "Work" } },
    {
      ...v,
      type: "assistant",
      uuid: replyId,
      parentUuid: liveTurnId,
      timestamp: at(4_000),
      message: { content: reply },
    },
    {
      ...v,
      type: "system",
      subtype: "turn_duration",
      uuid: markerId,
      parentUuid: replyId,
      timestamp: at(5_000),
    },
    {
      ...v,
      type: "user",
      uuid: nextTurnId,
      parentUuid: markerId,
      timestamp: at(5_000),
      message: { content: "Work" },
    },
  ];
  const save = () =>
    writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const owner = { sessionId: "lead", deviceId: "desktop-local", workspaceId: "fixture" };
  const worker = "worker";
  let running: string | null = null;
  const host: LaneHost = {
    control: async () => ({ accepted: true, controlOutcome: "accepted" }),
    live: async (id) => ({
      status: id === worker && running ? "running" : "idle",
      turnId: id === worker ? running : null,
      sendEnabled: id !== worker || running === null,
      stopEnabled: id === worker && running !== null,
      revision: 3,
    }),
    events: async () => [
      { id: replyId, kind: "agent-message", content: reply },
      { id: nextReplyId, kind: "agent-message", content: reply },
    ],
    session: () => ({ agent: "claude-code", workspaceId: owner.workspaceId, title: null }),
    managed: async (id) => id === worker,
    workspaces: () => [{ id: owner.workspaceId, name: "Fixture" }],
    endedTurns: async (id) =>
      id === worker ? claudeWorkerEndedTurns(ledger, key, transcript, nativeId) : [],
  };
  const open = (boot: string) =>
    new OrchestrationService(root, boot, host, (id) => id === owner.sessionId, delivered);
  let service = open("first-boot");
  try {
    service.designate(owner);
    await service.assignWorkers({ ...owner, workers: [worker] });
    save();
    vi.setSystemTime(start + 5_000);
    expect(
      ledger.record(
        key,
        {
          id: `turn:${liveTurnId}`,
          turnId: liveTurnId,
          itemId: null,
          outcome: "completed",
          completedAt: at(5_000),
        },
        false,
        at(1_000),
      ),
    ).toBe(true);
    await service.laneTurnEnded(worker, liveTurnId, "completed", 4_000, undefined, reply);
    expect(delivered).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 28_000);
    await service.catchUp(start + 28_000);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(ledger.recentTerminalResults(key)).toHaveLength(1);
    observeReadHistory(ledger, key, "claude-code", transcript);
    expect(ledger.recentTerminalResults(key)).toHaveLength(0);

    running = nextTurnId;
    vi.setSystemTime(start + 60_000);
    await service.catchUp(start + 60_000);
    expect(delivered).toHaveBeenCalledTimes(1);
    await service.close();
    service = open("next-boot");
    vi.setSystemTime(start + 90_000);
    await service.catchUp(start + 90_000);
    expect(delivered).toHaveBeenCalledTimes(1);

    // Same reply and completion timestamp, but a separately verified native input.
    rows.push(
      {
        ...v,
        type: "assistant",
        uuid: nextReplyId,
        parentUuid: nextTurnId,
        timestamp: at(5_000),
        message: { content: reply },
      },
      {
        ...v,
        type: "system",
        subtype: "turn_duration",
        uuid: randomUUID(),
        parentUuid: nextReplyId,
        timestamp: at(5_000),
      },
    );
    save();
    running = null;
    vi.setSystemTime(start + 120_000);
    await service.catchUp(start + 120_000);
    expect(delivered).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveBeenLastCalledWith(
      owner.sessionId,
      owner.deviceId,
      expect.stringContaining(reply),
      expect.any(Function),
      expect.any(String),
    );
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

type TerminalTurn = {
  prompt: string;
  reply: string;
  marker: string;
  hook: string;
  body: string;
  startedAt: number;
  endedAt: number;
};

function terminalTurn(body: string, startedAt: number, endedAt: number): TerminalTurn {
  return {
    prompt: randomUUID(),
    reply: randomUUID(),
    marker: randomUUID(),
    hook: randomUUID(),
    body,
    startedAt,
    endedAt,
  };
}

function terminalFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-terminal-worker-report-"));
  const epoch = Date.parse("2026-01-01T10:00:00Z");
  const nativeId = randomUUID();
  const transcript = path.join(root, "transcript.jsonl");
  const key = conversationReadKey("claude-code", root, nativeId);
  const worker = "worker";
  const owner = { sessionId: "lead", deviceId: "desktop-local", workspaceId: "fixture" };
  const delivered = vi.fn((_lead: string, _device: string, _text: string) => false);
  const ledger = new ReadStateLedger(root);
  const at = (offset: number) => new Date(epoch + offset).toISOString();
  const time = (offset: number) => vi.setSystemTime(epoch + offset);
  let turns: TerminalTurn[] = [];
  const project = () =>
    claudeWorkerEndedTurns(new ReadStateLedger(root), key, transcript, nativeId);
  const host: LaneHost = {
    control: async () => ({ accepted: true, controlOutcome: "accepted" }),
    live: async () => ({ status: "idle", sendEnabled: true, revision: 3 }),
    events: async () =>
      turns.map(({ reply, body }) => ({ id: reply, kind: "agent-message", content: body })),
    session: () => ({ agent: "claude-code", workspaceId: owner.workspaceId, title: null }),
    managed: async (id) => id === worker,
    workspaces: () => [{ id: owner.workspaceId, name: "Fixture" }],
    endedTurns: async (id) => (id === worker ? project() : []),
  };
  const open = (boot: string) =>
    new OrchestrationService(root, boot, host, (id) => id === owner.sessionId, delivered);
  const save = (next: TerminalTurn[], { explicit = false, replacement = false } = {}) => {
    turns = next;
    const rows = turns.flatMap((turn) => [
      {
        type: "user",
        uuid: turn.prompt,
        timestamp: at(turn.startedAt),
        message: { content: "Work" },
      },
      {
        type: "assistant",
        uuid: turn.reply,
        parentUuid: turn.prompt,
        message: { content: turn.body },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: turn.marker,
        parentUuid: turn.reply,
        timestamp: at(turn.endedAt),
        ...(explicit ? { turn_id: turn.hook } : {}),
      },
    ]);
    const file = replacement ? path.join(root, "replacement.jsonl") : transcript;
    writeFileSync(
      file,
      rows
        .map((row) => JSON.stringify({ sessionId: nativeId, entrypoint: "cli", ...row }))
        .join("\n") + (rows.length ? "\n" : ""),
    );
    if (replacement) renameSync(file, transcript);
  };
  const observe = (turn: TerminalTurn, completedAt = turn.endedAt, started = false) =>
    ledger.record(
      key,
      {
        id: `turn:${turn.hook}`,
        turnId: turn.hook,
        itemId: null,
        outcome: "ended",
        completedAt: at(completedAt),
      },
      false,
      started ? at(turn.startedAt) : null,
    );
  const report = (service: OrchestrationService, turn: TerminalTurn, completedAt = turn.endedAt) =>
    service.laneTurnEnded(
      worker,
      turn.hook,
      "completed",
      null,
      undefined,
      turn.body,
      undefined,
      epoch + completedAt,
    );
  const bindReceipt = (
    service: OrchestrationService,
    turn: TerminalTurn,
    workspaceId = owner.workspaceId,
  ) => {
    const requestId = randomUUID();
    const commandId = randomUUID();
    const bindingId = randomUUID();
    const lane = service.registry.leadOfLane(worker)!.lane;
    service.registry.rememberWorkerTask(owner.sessionId, lane.id, requestId);
    service.registry.taskStarted(worker, requestId, turn.hook);
    claimManagedCommand(root, requestId, worker, requestId, owner.deviceId, {
      operation: "send",
      executionMode: "claude-follower",
      commandId,
      bindingId,
      nativeId,
      workspaceId,
    });
    dispatchManagedCommand(root, requestId);
    annotateManagedInputMessage(root, {
      requestId,
      sessionId: worker,
      commandId,
      bindingId,
      nativeId,
      messageId: turn.prompt,
    });
    finishManagedCommand(root, requestId, { accepted: true, controlOutcome: "accepted" });
  };
  const position = () => observeReadHistory(ledger, key, "claude-code", transcript);
  const scan = (service: OrchestrationService, offset: number) => {
    time(offset);
    return service.catchUp(epoch + offset);
  };
  const count = (body: string) =>
    delivered.mock.calls
      .map(([, , text]) => text)
      .join("\n")
      .split(body).length - 1;
  return {
    root,
    worker,
    owner,
    ledger,
    key,
    open,
    save,
    observe,
    report,
    bindReceipt,
    position,
    project,
    time,
    scan,
    count,
  };
}

it("reports the independent native replacement instead of suppressing it with a positioned bridge completion", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = terminalFixture();
  f.time(0);
  let service = f.open("first");
  try {
    service.designate(f.owner);
    await service.assignWorkers({ ...f.owner, workers: [f.worker] });
    const original = terminalTurn("Original result", 100, 1_000);
    const replacement = terminalTurn("Independent replacement result", 100, 1_000);
    f.save([]);
    f.position();
    expect(f.observe(original, original.endedAt, true)).toBe(true);
    f.time(original.endedAt);
    await f.report(service, original);
    f.save([original], { explicit: true });
    f.position();
    expect(f.ledger.recentTerminalResults(f.key, true)).toMatchObject([{ positioned: true }]);
    f.save([replacement], { replacement: true });
    f.position();
    expect(f.project()).toContainEqual(
      expect.objectContaining({ turnId: `claude-history:${replacement.marker}` }),
    );
    await service.close();
    service = f.open("restarted");
    await f.scan(service, 30_000);
    expect(f.count(original.body)).toBe(1);
    expect(f.count(replacement.body)).toBe(1);
    await service.close();
    service = f.open("restarted-again");
    await f.scan(service, 90_000);
    expect(f.count(replacement.body)).toBe(1);
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("keeps two reported bridge completions with verified native identities distinct across restarts", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = terminalFixture();
  f.time(0);
  let service = f.open("first");
  try {
    service.designate(f.owner);
    await service.assignWorkers({ ...f.owner, workers: [f.worker] });
    const first = terminalTurn("First native reply", 100, 300);
    const second = terminalTurn("Second native reply", 400, 600);
    for (const [turn, skew] of [
      [first, 0],
      [second, 15],
    ] as const) {
      const completedAt = turn.endedAt + skew;
      f.time(completedAt);
      expect(f.observe(turn, completedAt)).toBe(true);
      await f.report(service, turn, completedAt);
    }
    expect([f.count(first.body), f.count(second.body)]).toEqual([1, 1]);
    f.save([first, second], { explicit: true });
    expect(f.project()).toMatchObject(
      [first, second].map((turn) => ({
        turnId: turn.hook,
        reportTurnIds: [turn.hook, turn.prompt, `claude-reply:${turn.reply}`],
      })),
    );
    await service.close();
    service = f.open("restarted");
    await f.scan(service, 30_000);
    expect([f.count(first.body), f.count(second.body)]).toEqual([1, 1]);
    await f.scan(service, 90_000);
    expect([f.count(first.body), f.count(second.body)]).toEqual([1, 1]);
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("releases ambiguous old bridge timing after a bounded wait without merging distinct native turns", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = terminalFixture();
  f.time(0);
  const service = f.open("first");
  try {
    service.designate(f.owner);
    await service.assignWorkers({ ...f.owner, workers: [f.worker] });
    const opaque = terminalTurn("Previously reported bridge reply", 100, 1_000);
    f.time(opaque.endedAt);
    expect(f.observe(opaque)).toBe(true);
    await f.report(service, opaque);
    const first = terminalTurn("First independent native reply", 100, 1_000);
    const second = terminalTurn("Second independent native reply", 200, 1_000);
    f.save([first, second]);
    expect(f.project()).toMatchObject([
      { turnId: `claude-history:${first.marker}`, reportNotBefore: expect.any(Number) },
      { turnId: `claude-history:${second.marker}`, reportNotBefore: expect.any(Number) },
    ]);
    await f.scan(service, 30_000);
    expect([f.count(opaque.body), f.count(first.body), f.count(second.body)]).toEqual([1, 0, 0]);
    await f.scan(service, 60_000);
    expect([f.count(opaque.body), f.count(first.body), f.count(second.body)]).toEqual([1, 1, 1]);
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("delivers an independent native reply even when its body and timing match an opaque bridge report", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = terminalFixture();
  f.time(0);
  let service = f.open("first");
  try {
    service.designate(f.owner);
    await service.assignWorkers({ ...f.owner, workers: [f.worker] });
    const body = "Done. All checks passed.";
    const opaque = terminalTurn(body, 100, 1_000);
    f.time(opaque.endedAt);
    expect(f.observe(opaque)).toBe(true);
    await f.report(service, opaque);

    // This is a different turn with its own prompt, reply and completion marker.
    const native = terminalTurn(body, 100, 1_000);
    f.bindReceipt(service, { ...opaque, prompt: native.prompt }, "previous-workspace");
    f.save([native]);
    expect(f.project()).toMatchObject([
      {
        turnId: `claude-history:${native.marker}`,
        reportTurnIds: [native.prompt, `claude-reply:${native.reply}`],
        reportNotBefore: expect.any(Number),
      },
    ]);
    await f.scan(service, 30_000);
    expect(f.count(body)).toBe(1);
    await f.scan(service, 60_000);
    expect(f.count(body)).toBe(2);
    await service.close();
    service = f.open("restarted");
    await f.scan(service, 90_000);
    expect(f.count(body)).toBe(2);
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it.each([
  { case: "a verified native identity", sameTurn: true, expected: 1 },
  { case: "only identical reply text and timing", sameTurn: false, expected: 2 },
])("reconciles a delayed bridge completion with $case", async ({ sameTurn, expected }) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = terminalFixture();
  f.time(0);
  let service = f.open("first");
  try {
    service.designate(f.owner);
    await service.assignWorkers({ ...f.owner, workers: [f.worker] });
    const native = terminalTurn("Done. All checks passed.", 100, 1_000);
    f.save([native], { explicit: sameTurn });
    await f.scan(service, 30_000);
    expect(f.count(native.body)).toBe(1);

    await service.close();
    service = f.open("restarted");
    f.time(75_000);
    const delayed = sameTurn ? native : terminalTurn(native.body, native.startedAt, native.endedAt);
    expect(f.observe(delayed)).toBe(true);
    await f.report(service, delayed);
    expect(f.count(native.body)).toBe(expected);
    await f.scan(service, 90_000);
    expect(f.count(native.body)).toBe(expected);
  } finally {
    await service.close();
    vi.useRealTimers();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it.each(["bridge-first", "history-first"] as const)(
  "uses confirmed terminal input receipts to report each turn once after restart (%s)",
  async (order) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = terminalFixture();
    f.time(0);
    let service = f.open("first");
    try {
      service.designate(f.owner);
      await service.assignWorkers({ ...f.owner, workers: [f.worker] });
      const first = terminalTurn("First receipt-bound reply", 100, 300);
      const second = terminalTurn("Second receipt-bound reply", 400, 600);
      const turns = [first, second];
      const publishBridge = async () => {
        for (const turn of turns) {
          expect(f.observe(turn, turn.endedAt, true)).toBe(true);
          await f.report(service, turn);
        }
      };
      if (order === "bridge-first") {
        f.time(700);
        await publishBridge();
      } else {
        f.save(turns);
        await f.scan(service, 30_000);
      }
      expect(turns.map(({ body }) => f.count(body))).toEqual([1, 1]);
      for (const turn of turns) f.bindReceipt(service, turn);
      await service.close();
      service = f.open("restarted");
      if (order === "bridge-first") f.save(turns);
      else {
        f.time(60_000);
        await publishBridge();
      }
      await f.scan(service, 90_000);
      expect(turns.map(({ body }) => f.count(body))).toEqual([1, 1]);
    } finally {
      await service.close();
      vi.useRealTimers();
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
