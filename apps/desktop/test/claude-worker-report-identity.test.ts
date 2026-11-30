import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { claudeWorkerEndedTurns } from "../../../packages/backend/src/agents/claude/claude-worker-turns";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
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
