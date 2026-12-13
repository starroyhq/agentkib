import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import { SessionTranscript, formatWorkerReportClock } from "@agentkib/session-ui";
import {
  type DshEndedTurn,
  DshLaneWatch,
  watchDshLanes,
} from "../../../packages/backend/src/agents/dsh/dsh-lanes";
import {
  type LaneHost,
  OrchestrationService,
} from "../../../packages/backend/src/orchestration-service";
import { MessageLeadReports } from "../../../packages/backend/src/message-lead-reports";
import { projectWorkerReports } from "../../../packages/backend/src/worker-report-ledger";

const start = Date.parse("2026-12-13T10:00:00Z");
const iso = (s: number) => new Date(start + s * 1000).toISOString();
const at = (s: number) => vi.setSystemTime(start + s * 1000);
const cleanup: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  at(0);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
});

const lead = "test-lead";
const workerA = "dsh-a";
const workerB = "codex-b";
const nativeA = { turnId: "turn-A", startedAt: iso(48), endedAt: iso(59), outcome: "completed" };

function render(events: ConversationEvent[]) {
  return renderToStaticMarkup(
    createElement(SessionTranscript, {
      events,
      labels: {
        process: "执行过程",
        tools: "次工具调用",
        failed: "失败",
        attachments: "附件",
        truncated: "已截断",
        unknownTool: "工具",
      },
      locale: "zh-CN",
      earlierLabel: "加载更早记录",
    }),
  ).replace(/<[^>]*>/g, " ");
}

async function setup(workers: string[]) {
  const dataDir = mkdtempSync(join(tmpdir(), "dsh-reports-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const history = vi.fn(async (id: string): Promise<DshEndedTurn[]> =>
    id === workerA && Date.now() >= start + 61_000 ? [nativeA] : [],
  );
  const lanes: LaneHost = {
    projectAgentPlatform: "darwin",
    session: (id) => ({
      agent: id === workerA ? "deepseek-harness" : "codex",
      workspaceId: "w",
      title: id,
    }),
    workspaces: () => [{ id: "w", name: "Scratch" }],
    managed: async () => true,
    live: async (sessionId) => ({
      sessionId,
      status: "idle",
      runtimeBootId: "boot",
      revision: 1,
      sendEnabled: true,
      turnId: null,
      approvals: [],
      questions: [],
    }),
    control: async () => {
      throw new Error("Unexpected external command");
    },
    events: async (id) =>
      id === workerA
        ? [{ kind: "agent-message", turn_id: nativeA.turnId, content: "AlphaResult" }]
        : [],
    endedTurns: history,
  };
  const received: ConversationEvent[] = [];
  const sender = new MessageLeadReports({
    dataDir: () => dataDir,
    live: async () => ({ status: "idle", revision: 1, runtimeBootId: "boot" }),
    receipt: () => ({ found: false }),
    queue: async () => ({ data: [], complete: true }),
    control: async (req, guard) => {
      guard?.beforeDispatch();
      if (req.operation !== "send") throw new Error("Unexpected queue operation");
      received.push(
        projectWorkerReports(dataDir, lead, {
          id: "event-" + received.length,
          kind: "user-message",
          timestamp: new Date().toISOString(),
          content: String(req.text),
          attachment_count: 0,
          truncated: false,
          worker_report_request_id: String(req.requestId),
        }),
      );
      return { accepted: true, controlOutcome: "accepted" };
    },
  });
  const attempts: Array<{ when: string; text: string }> = [];
  const service = new OrchestrationService(
    dataDir,
    "boot",
    lanes,
    (id) => id === lead,
    (session, device, text, guard, id, _timing, options) => {
      attempts.push({ when: new Date().toISOString(), text });
      return sender.send(session, device, text, guard, id, options);
    },
  );
  cleanup.push(() => service.close());
  const assign = () =>
    service.assignWorkers({
      sessionId: lead,
      deviceId: "desktop-local",
      workspaceId: "w",
      workers,
    });
  await assign();
  const nativeId = vi.fn((id: string) => (id === workerA ? "native-a" : undefined));
  const bridge = {
    nativeId,
    endedTurns: history,
    events: vi.fn(async () => {
      throw new Error("Unexpected task read");
    }),
    request: vi.fn(async (): Promise<unknown> => {
      throw new Error("Unexpected DSH command");
    }),
  };
  const watch = watchDshLanes(bridge, () => service);
  cleanup.push(() => watch.close());
  function liveA() {
    at(48);
    watch.observe(workerA, { status: "running", turnId: nativeA.turnId });
    at(59);
    watch.observe(workerA, { status: "idle" });
  }
  return { service, liveA, assign, received, attempts, history, nativeId, lanes, bridge };
}

it.each(["live", "history"])(
  "reports the DSH end from %s once at the native minute",
  async (mode) => {
    const p = await setup([workerA]);
    if (mode === "live") {
      p.liveA();
      await vi.advanceTimersByTimeAsync(2000);
      expect(p.history).toHaveBeenCalledTimes(2);
    } else {
      at(73);
      await p.service.catchUp();
      expect(p.attempts).toHaveLength(0);
      at(74);
      await p.service.catchUp();
    }
    await nextTick();
    expect(p.received[0]!.worker_reports!.parts[0]).toMatchObject({
      workerTurnId: "turn-A",
      durationMs: 11000,
      occurredAt: iso(59),
    });
    expect(render(p.received)).toContain(formatWorkerReportClock(iso(59), "zh-CN"));
    expect(p.attempts[0]!.text).toContain("Completed: " + iso(59));
    expect(p.attempts[0]!.when).toBe(iso(mode === "live" ? 61 : 74));
    at(120);
    await p.service.catchUp();
    expect(p.attempts).toHaveLength(1);
    expect(p.received).toHaveLength(1);
  },
);

it.each(["live", "history"])(
  "delivers A before B for %s without moving the deadline",
  async (mode) => {
    const p = await setup([workerA, workerB]);
    if (mode === "live") {
      p.liveA();
      await vi.advanceTimersByTimeAsync(1000);
    } else at(60);
    await p.service.laneTurnEnded(workerB, "turn-B", "completed", 1000, undefined, "BetaResult");
    if (mode === "live") await vi.advanceTimersByTimeAsync(1000);
    at(80);
    await p.service.catchUp();
    const delivery = p.service.registry.get(lead)!.reportDeliveries![0]!;
    expect(delivery.notBefore).toBe(start + 120_000);
    if (mode === "live") {
      expect(delivery.occurredAt).toBe(start + 60_000);
      expect(delivery.parts!.map((part) => [part.meta?.workerTurnId, part.occurredAt])).toEqual([
        ["turn-B", start + 60_000],
        ["turn-A", start + 61_000],
      ]);
    }
    at(119);
    await p.service.catchUp();
    expect(p.attempts).toHaveLength(0);
    at(120);
    await p.service.catchUp();
    await nextTick();
    expect(p.received).toHaveLength(1);
    expect(p.attempts).toHaveLength(1);
    expect(p.attempts[0]!.when).toBe(iso(120));
    const parts = p.received[0]!.worker_reports!.parts;
    expect(parts.map((part) => [part.workerTurnId, part.occurredAt])).toEqual([
      ["turn-A", iso(59)],
      ["turn-B", iso(60)],
    ]);
    expect(p.attempts[0]!.text).toContain("Completed: " + iso(59));
    expect(p.attempts[0]!.text).toContain("Completed: " + iso(60));
    for (const text of [render(p.received), p.attempts[0]!.text, p.received[0]!.content])
      expect(text).toMatch(/AlphaResult[\s\S]*BetaResult/);
  },
);

it.each([14_999, 15_000, 15_001])(
  "keeps a %i ms late DSH read off the catch-up path",
  async (delay) => {
    const p = await setup([workerA]);
    const read = Promise.withResolvers<DshEndedTurn[]>();
    p.history.mockReturnValueOnce(read.promise);
    const ended = vi.spyOn(p.service, "laneTurnEnded");
    p.liveA();
    vi.setSystemTime(start + 59_000 + delay);
    read.resolve([nativeA]);
    await nextTick();
    expect(ended).toHaveBeenCalledExactlyOnceWith(
      workerA,
      "turn-A",
      "completed",
      11000,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.objectContaining({ atMs: start + 59_000, precisionMs: 1 }),
    );
    expect(p.history).toHaveBeenCalledTimes(1);
    expect(p.received[0]!.worker_reports!.parts[0]!.occurredAt).toBe(iso(59));
    at(90);
    await p.service.catchUp();
    expect(p.received).toHaveLength(1);
  },
);

it("keeps one report when a catch-up scan wins against a suspended DSH read", async () => {
  const p = await setup([workerA]);
  const read = Promise.withResolvers<DshEndedTurn[]>();
  p.history.mockReturnValueOnce(read.promise);
  p.liveA();
  at(74);
  await p.service.catchUp();
  await nextTick();
  expect(p.received).toHaveLength(1);
  at(80);
  read.resolve([nativeA]);
  await nextTick();
  expect(p.history).toHaveBeenCalledTimes(2);
  expect(p.attempts).toHaveLength(1);
  expect(p.received).toHaveLength(1);
});

it("does not bypass provider disablement with a DSH terminal clock", async () => {
  const p = await setup([workerA]);
  p.liveA();
  p.lanes.providerEnabled = (agent) => agent === p.lanes.session(lead)?.agent;
  await vi.advanceTimersByTimeAsync(2000);
  expect(p.history).toHaveBeenCalledTimes(2);
  expect(p.attempts).toHaveLength(0);
});

it("does not read task events after a DSH rebind while checking the queue", async () => {
  const p = await setup([workerA]);
  vi.spyOn(p.service.registry, "pendingWorkerTaskRequestIds").mockReturnValue(["request"]);
  p.bridge.request.mockImplementationOnce(async () => {
    p.nativeId.mockReturnValue("native-b");
    return { data: [] };
  });
  p.liveA();
  await vi.advanceTimersByTimeAsync(2000);
  expect(p.bridge.request).toHaveBeenCalledTimes(1);
  expect(p.bridge.events).not.toHaveBeenCalled();
  expect(p.attempts).toHaveLength(0);
});

it.each(["assignment", "native session"])(
  "rejects a changed %s between DSH history retries",
  async (change) => {
    const p = await setup([workerA]);
    p.liveA();
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.history).toHaveBeenCalledTimes(1);
    if (change === "assignment") {
      p.service.registry.remove(lead);
      await p.assign();
    } else p.nativeId.mockReturnValue("native-b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.history).toHaveBeenCalledTimes(1);
    expect(p.attempts).toHaveLength(0);
  },
);

function observeEnd(turns: DshEndedTurn[], change?: "running" | "history" | "task") {
  at(61);
  let owner = "original";
  const notify = vi.fn();
  const turnEnded = vi.fn(async () => undefined);
  const read = vi.fn(async () => {
    if (change === "task") owner = "new";
    return [{ requestId: "old", turnId: nativeA.turnId }];
  });
  const watch = new DshLaneWatch({
    ownerKey: () => owner,
    endedTurns: async () => {
      if (change === "history") owner = "new";
      return turns;
    },
    turnEnded,
    waiting: async () => undefined,
    taskStarts: { pending: () => ["old"], read, notify },
  });
  cleanup.push(() => watch.close());
  watch.observe(workerA, { status: "running", turnId: nativeA.turnId });
  if (change === "running") owner = "new";
  watch.observe(workerA, { status: "idle" });
  return { turnEnded, read, notify };
}

it.each(["running", "history", "task"] as const)(
  "discards a changed owner during %s",
  async (stage) => {
    const p = observeEnd([nativeA], stage);
    await nextTick();
    if (stage !== "task") expect(p.read).not.toHaveBeenCalled();
    expect(p.notify).not.toHaveBeenCalled();
    expect(p.turnEnded).not.toHaveBeenCalled();
  },
);

it("does not choose one of two conflicting DSH outcomes", async () => {
  const p = observeEnd([nativeA, { ...nativeA, outcome: "failed" }]);
  await nextTick();
  expect(p.turnEnded).not.toHaveBeenCalled();
});

it("keeps the agreed outcome without borrowing a clock from conflicting DSH frames", async () => {
  const p = observeEnd([nativeA, { ...nativeA, endedAt: iso(60) }]);
  await nextTick();
  expect(p.turnEnded).toHaveBeenCalledExactlyOnceWith(workerA, "turn-A", "completed", null);
});

it("preserves a verified DSH end with no history start or duration", async () => {
  const p = observeEnd([{ ...nativeA, startedAt: null }]);
  await nextTick();
  expect(p.turnEnded).toHaveBeenCalledExactlyOnceWith(
    workerA,
    "turn-A",
    "completed",
    null,
    expect.objectContaining({ atMs: start + 59_000 }),
  );
});

it("forwards one millisecond clock for repeated identical DSH terminal frames", async () => {
  const turn = { ...nativeA, endedAt: iso(59.123) };
  const p = observeEnd([{ ...turn, turnId: "other" }, turn, { ...turn }]);
  await nextTick();
  expect(p.turnEnded).toHaveBeenCalledExactlyOnceWith(workerA, "turn-A", "completed", 11123, {
    turnId: "turn-A",
    outcome: "completed",
    atMs: start + 59_123,
    precisionMs: 1,
    source: "native",
  });
});

it.each([null, "bad", iso(47), iso(62), "2026-12-13T10:00:59"])(
  "keeps the old callback arity without a reliable DSH end (%s)",
  async (endedAt) => {
    const p = observeEnd([{ ...nativeA, endedAt }]);
    await nextTick();
    expect(p.turnEnded).toHaveBeenCalledTimes(1);
    expect(p.turnEnded.mock.calls[0]).toHaveLength(4);
  },
);
