import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import { randomUUID } from "node:crypto";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeHostStateStore,
  scheduleRequiresReconcile,
  type ClaudeHostGoal,
  type ClaudeHostState,
  type ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state";
import { claudeTurnTokens } from "../../../packages/backend/src/agents/claude/claude-context-usage";
import { claudePersonalSendQueuePolicy } from "../../../packages/backend/src/agents/claude/claude-personal-send-queue-policy";
import {
  commitClaudeSettings,
  displayNativeHandoverModel,
} from "../../../packages/backend/src/agents/claude/claude-handover-model-state";
import {
  claudeScheduleNeedsUser,
  claudeScheduleView,
  claudeWorkerQueueAdmission,
  resumeClaudeScheduleQueue,
  scheduledWorkerStart,
} from "../../../packages/backend/src/agents/claude/claude-schedule-recovery";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  replayManagedCommand,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import {
  projectWorkerReports,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";

import {
  appendClaudeQueuedInput,
  claudeWorkerControlInput,
  claudeWorkerDispatchInput,
  claudeWorkerQueueBlocked,
} from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import { projectClaudeQueue } from "../../../packages/backend/src/agents/claude/claude-host-state-projection";
import { claudeScheduleListEntry } from "../../../packages/backend/src/agents/claude/claude-schedule-recovery";
import {
  enqueuePersonalSend,
  type PersonalSendAdmission,
} from "../../../packages/backend/src/sessions/queue-personal-send";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agentkib-claude-host-"));
  directories.push(directory);
  const sessionId = randomUUID();
  const store = new ClaudeHostStateStore(directory, randomUUID());
  return { directory, sessionId, store };
}

function readHostCommand(directory: string, id: string) {
  return withManagedLedgerReader(
    directory,
    (database) =>
      database
        .prepare(
          "SELECT request_id,session_id,device_id,phase,result FROM managed_commands WHERE request_id=?",
        )
        .get(id),
    "no-wait",
  );
}

const policy = claudePersonalSendQueuePolicy();
const readPersonalInput = () => ({ input: "Personal message", requiresAttachments: false });

function queueAdmission(
  store: ClaudeHostStateStore,
  sessionId: string,
  overrides: Partial<PersonalSendAdmission> = {},
): PersonalSendAdmission {
  const requestId = randomUUID();
  return {
    sessionId,
    deviceId: "device-a",
    requestId,
    fingerprint: requestId,
    runtimeBootId: store.bootId,
    expectedRevision: store.read(sessionId).revision,
    workspaceId: "workspace",
    receiptEvidence: { executionMode: "claude-managed" },
    ...overrides,
  };
}

it("commits two devices' queued sends in ledger order and replays the same receipt", async () => {
  const { directory, sessionId, store } = await fixture();
  const first = queued({ input: "Already waiting" });
  store.update(sessionId, (state) => state.work.push(first));
  store.pause(sessionId, "usage-limit");
  const admission = queueAdmission(store, sessionId);
  const second = {
    ...admission,
    deviceId: "device-b",
    requestId: randomUUID(),
    fingerprint: "second-send",
  };
  const readFirst = () => ({ input: "First device", requiresAttachments: false });
  const readSecond = () => ({ input: "Second device", requiresAttachments: false });
  const accepted = store.tryQueuePersonalSend(sessionId, admission, readFirst, policy);
  const sameLedger = new ClaudeHostStateStore(directory, store.bootId);
  expect(sameLedger.tryQueuePersonalSend(sessionId, second, readSecond, policy)?.ack).toMatchObject(
    {
      status: "queued",
      requestId: second.requestId,
    },
  );
  expect(sameLedger.tryQueuePersonalSend(sessionId, admission, readFirst, policy)).toEqual({
    ack: accepted?.ack,
    appended: false,
  });
  expect(() =>
    sameLedger.tryQueuePersonalSend(
      sessionId,
      { ...admission, fingerprint: "changed" },
      readFirst,
      policy,
    ),
  ).toThrow("request-id-reused-with-different-input");
  expect(sameLedger.read(sessionId)).toMatchObject({
    paused: false,
    work: [
      { id: first.id, input: "Already waiting" },
      { originRequestId: admission.requestId, input: "First device", deviceId: "device-a" },
      { originRequestId: second.requestId, input: "Second device", deviceId: "device-b" },
    ],
  });
  expect(replayManagedCommand(directory, admission.requestId, admission.fingerprint)).toEqual(
    accepted?.ack,
  );
});

it.each([true, false])(
  "binds a personal queue append to the current host boot (current %s)",
  async (current) => {
    const { directory, sessionId, store } = await fixture();
    const first = queued({ input: "Already waiting" });
    store.update(sessionId, (state) => state.work.push(first));
    const before = store.read(sessionId);
    const admission = queueAdmission(store, sessionId, {
      runtimeBootId: current ? store.bootId : randomUUID(),
    });
    const submit = () =>
      store.tryQueuePersonalSend(sessionId, admission, readPersonalInput, policy);
    if (!current) {
      expect(submit).toThrow(REMOTE_ERROR_CODES.invalidInput);
      expect(store.read(sessionId)).toEqual(before);
      expect(readHostCommand(directory, admission.requestId)).toBeUndefined();
      return;
    }
    const result = submit();
    expect(result?.ack).toMatchObject({
      requestId: admission.requestId,
      queuedSubmission: {
        id: admission.requestId,
        clientUserMessageId: admission.requestId,
        requestId: expect.any(String),
      },
    });
    const tail = store.read(sessionId).work[1];
    expect(tail).toMatchObject({
      id: admission.requestId,
      originRequestId: admission.requestId,
      requestId: (result?.ack.queuedSubmission as { requestId: string }).requestId,
      deviceId: admission.deviceId,
      input: "Personal message",
    });
    expect(tail?.requestId).not.toBe(admission.requestId);
    expect(readHostCommand(directory, admission.requestId)).toMatchObject({
      request_id: admission.requestId,
      device_id: admission.deviceId,
      session_id: sessionId,
      phase: "resolved",
    });
  },
);

it.each([true, false])(
  "retains the delegated Claude queue append source until the host commit (current %s)",
  async (current) => {
    const { directory, sessionId, store } = await fixture();
    const leadId = randomUUID();
    const requestId = randomUUID();
    const deviceId = "device-a";
    const now = new Date().toISOString();
    const registry = new LeadRegistry(directory, store.bootId);
    const ledger = new WorkerDispatchLedger(registry, () => {});
    const lead = registry.create({
      sessionId: leadId,
      deviceId,
      createdAt: now,
      paused: false,
      reason: null,
      scope: { workspaceIds: ["workspace"], policies: [], maxLanes: 2, maxAutoTurns: 5 },
    });
    const worker = {
      id: randomUUID(),
      sessionId,
      name: "worker-1",
      agent: "claude-code" as const,
      workspaceId: "workspace",
      policyId: null,
      title: null,
      createdAt: now,
      reportedTurns: [],
      lastReport: null,
    };
    registry.registerWorkers(leadId, () => [worker], null);
    const text = "Delegated queue body";
    const request = { requestId, operation: "queue-add" as const, text };
    ledger.registerTask(lead, worker, request, undefined, text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    const before = store.read(sessionId);
    let sourceChecks = 0;
    const add = claudeWorkerDispatchInput(
      claudeWorkerControlInput({
        ...request,
        deviceId,
        runtimeBootId: store.bootId,
        expectedRevision: before.revision,
      }),
      () => {
        if (++sourceChecks === 2 && !current) throw new Error("source no longer current");
      },
    );
    const submit = () =>
      store.command(sessionId, add, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(add, state, database, sessionId, [], () => text),
      );
    const mapping = () =>
      withManagedLedgerReader(directory, (database) => {
        if (
          !database
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_dispatch_queue_items'")
            .get()
        )
          return;
        return database
          .prepare("SELECT work_id FROM worker_dispatch_queue_items WHERE dispatch_id=?")
          .get(requestId);
      });
    if (!current) {
      expect(submit).toThrow("source no longer current");
      expect(store.read(sessionId)).toEqual(before);
      expect(readHostCommand(directory, requestId)).toBeUndefined();
      expect(mapping()).toBeUndefined();
      return;
    }
    expect(submit()).toMatchObject({
      accepted: true,
      queuedSubmission: { clientUserMessageId: requestId, status: "pending" },
    });
    const [work] = store.read(sessionId).work;
    expect(work).toMatchObject({ originRequestId: requestId, deviceId, input: text });
    expect(work?.requestId).not.toBe(requestId);
    expect(mapping()).toMatchObject({ work_id: work?.id });
    expect(readHostCommand(directory, requestId)).toMatchObject({
      request_id: requestId,
      session_id: sessionId,
      device_id: deviceId,
      phase: "resolved",
    });
    expect(sourceChecks).toBe(2);
  },
);

it("rejects a queued send whose request ID already identifies a queue item", async () => {
  const { directory, sessionId, store } = await fixture();
  const first = queued({ input: "Already waiting" });
  store.update(sessionId, (state) => state.work.push(first));
  store.pause(sessionId, "usage-limit");
  const before = store.read(sessionId);
  const readInput = vi.fn(() => ({ input: "New message", requiresAttachments: false }));
  expect(() =>
    store.tryQueuePersonalSend(
      sessionId,
      queueAdmission(store, sessionId, {
        requestId: first.id,
        fingerprint: "colliding-send",
      }),
      readInput,
      policy,
    ),
  ).toThrow(REMOTE_ERROR_CODES.invalidInput);
  expect(readInput).not.toHaveBeenCalled();
  expect(store.read(sessionId)).toEqual(before);
  expect(replayManagedCommand(directory, first.id, "colliding-send")).toBeNull();
});

it.each(["user stop", "provider policy"] as const)(
  "leaves the queue and receipt untouched when blocked by %s",
  async (source) => {
    const { directory, sessionId, store } = await fixture();
    store.update(sessionId, (state) => state.work.push(queued()));
    if (source === "user stop") store.stopUserSchedule(sessionId);
    const before = store.read(sessionId);
    const admission = queueAdmission(store, sessionId);
    const readInput = vi.fn(readPersonalInput);
    const sendPolicy = source === "user stop" ? policy : { ...policy, blocks: () => true };
    if (source === "user stop") expect(before).toMatchObject({ userScheduleStopped: true });

    expect(store.tryQueuePersonalSend(sessionId, admission, readInput, sendPolicy)).toBeUndefined();
    expect(readInput).not.toHaveBeenCalled();
    expect(store.read(sessionId)).toEqual(before);
    expect(replayManagedCommand(directory, admission.requestId, admission.fingerprint)).toBeNull();
  },
);

it("clears quota recovery and pauses an active goal in the queued send transaction", async () => {
  const { sessionId, store } = await fixture();
  const waiting = queued();
  const activeGoal = goal();
  const resetsAt = Date.now() + 60_000;
  store.update(sessionId, (state) => {
    state.work.push(waiting);
    state.goal = activeGoal;
    state.paused = true;
    state.reason = "usage-limit";
    state.usageLimit = {
      agent: "claude-code",
      resetsAt,
      continueAt: resetsAt,
      kind: "five-hour",
      scope: null,
      message: "Synthetic quota hold",
      manual: null,
      autoContinues: 0,
      deviceId: "device-a",
      bootId: store.bootId,
    };
  });
  expect(store.read(sessionId)).toMatchObject({
    paused: true,
    usageLimit: { continueAt: resetsAt },
    goal: { status: "active" },
  });
  const admission = queueAdmission(store, sessionId);

  expect(store.tryQueuePersonalSend(sessionId, admission, readPersonalInput, policy)).toMatchObject(
    {
      appended: true,
      ack: { status: "queued" },
    },
  );
  expect(store.read(sessionId)).toMatchObject({
    paused: false,
    reason: null,
    usageLimit: null,
    goal: { id: activeGoal.id, status: "paused", reason: "user-message" },
    work: [
      { id: waiting.id, status: "pending" },
      { id: admission.requestId, status: "pending" },
    ],
  });
});

it("accepts the hundredth active entry and refuses a queued send beyond it", async () => {
  const { directory, sessionId, store } = await fixture();
  store.update(sessionId, (state) => {
    state.work.push(queued({ status: "succeeded" }), ...Array.from({ length: 99 }, () => queued()));
  });
  const hundredth = queueAdmission(store, sessionId);
  expect(
    store.tryQueuePersonalSend(sessionId, hundredth, readPersonalInput, policy)?.appended,
  ).toBe(true);
  const before = store.read(sessionId);
  expect(before.work.filter(({ status }) => status === "pending")).toHaveLength(100);
  const overflow = queueAdmission(store, sessionId);
  const readInput = vi.fn(readPersonalInput);

  expect(() => store.tryQueuePersonalSend(sessionId, overflow, readInput, policy)).toThrow(
    REMOTE_ERROR_CODES.queueLimit,
  );
  expect(readInput).not.toHaveBeenCalled();
  expect(store.read(sessionId)).toEqual(before);
  expect(replayManagedCommand(directory, overflow.requestId, overflow.fingerprint)).toBeNull();
});

it("refuses a queued send that would take the Claude ledger past 64 MiB", async () => {
  const { directory, sessionId, store } = await fixture();
  const admission = queueAdmission(store, sessionId);
  const state = store.read(sessionId);
  const waiting = queued({ input: "" });
  const overhead = Buffer.byteLength(JSON.stringify([waiting]));
  waiting.input = "界".repeat(Math.floor((64 * 1024 * 1024 - overhead) / 3));
  state.work.push(waiting);
  const database = openManagedLedger(directory, true)!;
  try {
    // Keep the large, nearly full queue in memory. Refusal must never write the receipt.
    expect(() =>
      enqueuePersonalSend(database, state, admission, readPersonalInput, policy),
    ).toThrow(REMOTE_ERROR_CODES.queueLimit);
    expect(state.work).toHaveLength(1);
    expect(replayManagedCommand(directory, admission.requestId, admission.fingerprint)).toBeNull();
  } finally {
    database.close();
  }
});

it.each([true, false])(
  "keeps an earlier report ahead of a queued send and later reports behind it (earlier input=%s)",
  async (earlierInput) => {
    const { sessionId, store } = await fixture();
    if (earlierInput)
      store.update(sessionId, (state) => state.work.push(queued({ input: "Already waiting" })));
    store.addReport(sessionId, "device-a", "Earlier report");
    expect(
      store.tryQueuePersonalSend(
        sessionId,
        queueAdmission(store, sessionId),
        readPersonalInput,
        policy,
      ),
    ).toMatchObject({ ack: { status: "queued" } });
    store.addReport(sessionId, "device-a", "Later report");
    const expected = [
      ...(earlierInput ? ["Already waiting"] : []),
      "Earlier report",
      "Personal message",
      "Later report",
    ];
    const texts = [];
    for (let index = 0; index < expected.length; index++) {
      const item = dispatch(store, sessionId);
      texts.push(item.input);
      store.complete(sessionId, item.requestId, { success: true, usage: null });
    }
    expect(texts).toEqual(expected);
  },
);

it("holds only the stopped Lead's hosted queue items and checks again before dispatch", async () => {
  const { directory, sessionId, store } = await fixture();
  const leadId = randomUUID();
  const laneId = randomUUID();
  const registry = new LeadRegistry(directory, store.bootId);
  registry.create({
    sessionId: leadId,
    deviceId: "device-a",
    createdAt: new Date().toISOString(),
    paused: false,
    reason: null,
    scope: { workspaceIds: ["workspace"], policies: [], maxLanes: 2, maxAutoTurns: 5 },
  });
  registry.registerWorkers(
    leadId,
    () => [
      {
        id: laneId,
        sessionId,
        name: "worker-1",
        agent: "claude-code",
        workspaceId: "workspace",
        policyId: null,
        title: null,
        createdAt: new Date().toISOString(),
        reportedTurns: [],
        lastReport: null,
      },
    ],
    null,
  );
  const first = queued({ originRequestId: randomUUID() });
  const second = queued({ originRequestId: randomUUID() });
  const personal = queued({ originRequestId: randomUUID() });
  const delegation = (paused: boolean) =>
    registry.update(leadId, (lead) => {
      lead.paused = paused;
      lead.reason = paused ? "user-paused" : null;
    });
  const enqueue = (item: ClaudeHostWork) => {
    const requestId = item.originRequestId!;
    registry.rememberWorkerTask(leadId, laneId, requestId);
    store.command(
      sessionId,
      { operation: "queue-add", requestId, deviceId: "device-a" },
      "workspace",
      (state) => {
        state.work.push(item);
        return { queuedSubmission: { id: item.id, requestId: item.requestId } };
      },
    );
  };
  enqueue(first);
  enqueue(second);
  store.update(sessionId, (state) => state.work.push(personal));
  const edited = randomUUID();
  store.command(
    sessionId,
    { operation: "queue-update", requestId: edited, deviceId: "device-a" },
    "workspace",
    (state) => {
      state.work[1]!.originRequestId = edited;
      state.work[1]!.input = "Edited Worker task";
      return {};
    },
  );
  expect(store.next(sessionId)?.id).toBe(first.id);
  store.claim(sessionId, first.id, first.deviceId);
  delegation(true);
  expect(() => store.dispatched(sessionId, first.id)).toThrow("schedule-paused");
  store.releaseClaim(sessionId, first.id);
  expect(() => store.claim(sessionId, second.id, second.deviceId)).toThrow("schedule-paused");
  expect(store.read(sessionId).paused).toBe(false);

  // A reboot while paused keeps the durable task origins and the original order.
  const reopened = new ClaudeHostStateStore(directory, "replacement-boot");
  expect(reopened.next(sessionId)?.id).toBe(personal.id);
  reopened.claim(sessionId, personal.id, personal.deviceId);
  reopened.dispatched(sessionId, personal.id);
  reopened.complete(sessionId, personal.requestId, { success: true, usage: null });
  expect(reopened.next(sessionId)).toBeNull();
  expect(reopened.read(sessionId).work.map(({ id, status }) => [id, status])).toEqual([
    [first.id, "pending"],
    [second.id, "pending"],
    [personal.id, "succeeded"],
  ]);
  delegation(false);
  expect(dispatch(reopened, sessionId).id).toBe(first.id);
  reopened.complete(sessionId, first.requestId, { success: true, usage: null });
  expect(dispatch(reopened, sessionId)).toMatchObject({
    id: second.id,
    input: "Edited Worker task",
  });
});

it.each([false, true])(
  "keeps handback separate from a queue pause (queued=%s)",
  async (pending) => {
    const { store, sessionId } = await fixture();
    if (pending) store.update(sessionId, (state) => state.work.push(queued()));
    store.pause(sessionId, "released");
    expect(store.read(sessionId)).toMatchObject({ paused: true, reason: "released" });
    expect(store.next(sessionId)).toBeNull();
    expect(claudeScheduleView(store.read(sessionId))).toMatchObject({
      paused: false,
      reason: null,
    });
    expect(projectClaudeQueue(store.read(sessionId))).toMatchObject({ requiresResume: false });
    store.importTerminalHandover(sessionId, {}, [], undefined);
    expect(store.read(sessionId)).toMatchObject({ paused: false, reason: null });
    expect(!!store.next(sessionId)).toBe(pending);
  },
);

it.each([
  ["owner-opened-elsewhere", false],
  ["turn-failed", false],
  ["authorization-revoked", true],
] as const)("shows a queued %s pause only if the user must act", async (reason, paused) => {
  const { store, sessionId } = await fixture();
  store.pause(sessionId, reason);
  expect(claudeScheduleView(store.read(sessionId))).toMatchObject({
    paused: false,
    reason: null,
  });
  store.update(sessionId, (state) => state.work.push(queued()));
  store.pause(sessionId, reason);
  const stalled = store.read(sessionId);
  expect(stalled).toMatchObject({ paused: true, reason });
  const displayed = { paused, reason: paused ? reason : null };
  expect(claudeScheduleView(stalled)).toMatchObject(displayed);
  expect(projectClaudeQueue(stalled)).toMatchObject({ ...displayed, requiresResume: paused });
});

it("holds Worker admission while the original scheduled dispatch is unsettled", async () => {
  const { sessionId, store } = await fixture();
  store.update(sessionId, (state) => state.work.push(queued({ status: "dispatched" })));
  store.pause(sessionId, "scheduled-outcome-unknown");
  const state = store.read(sessionId);
  expect(claudeWorkerQueueAdmission(state)).toEqual({
    paused: true,
    reason: "system",
    requiresResume: false,
    canQueue: false,
  });
  expect(
    claudeWorkerQueueBlocked(claudeWorkerControlInput({ operation: "queue-add" }), state),
  ).toBe(true);
  expect(claudeWorkerQueueBlocked({ operation: "queue-add" }, state)).toBe(false);
});

it("preserves a user queue pause across a terminal handback and adoption", async () => {
  const { store, sessionId } = await fixture();
  store.update(sessionId, (state) => state.work.push(queued()));
  store.pause(sessionId, "user-paused");
  store.pause(sessionId, "released");
  store.importTerminalHandover(sessionId, {}, [], undefined);
  expect(claudeScheduleView(store.read(sessionId))).toMatchObject({
    paused: true,
    reason: "user-paused",
  });
  expect(store.next(sessionId)).toBeNull();
});

describe("Claude empty queue pause", () => {
  it.each(["user-paused", "authorization-revoked", "authorization-changed"])(
    "clears %s when the final queued item is cancelled",
    async (reason) => {
      const { store, sessionId } = await fixture();
      const item = queued();
      store.update(sessionId, (state) => state.work.push(item));
      store.pause(sessionId, reason);
      expect(claudeWorkerQueueAdmission(store.read(sessionId))?.canQueue).toBe(false);
      store.update(sessionId, (state) => {
        state.work[0]!.status = "cancelled";
      });
      const state = store.read(sessionId);
      expect(claudeScheduleView(state)).toMatchObject({ paused: false, reason: null });
      expect(claudeWorkerQueueAdmission(state)).toBeUndefined();
      expect(
        claudeWorkerQueueBlocked(claudeWorkerControlInput({ operation: "queue-add" }), state),
      ).toBe(false);
    },
  );

  it("pauses the goal before clearing the queue pause and lets the user resume it", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.work.push(queued());
      state.goal = goal();
      state.paused = true;
      state.reason = "user-paused";
    });
    expect(store.read(sessionId).goal?.status).toBe("active");
    store.update(sessionId, (state) => {
      state.work[0]!.status = "cancelled";
    });
    expect(store.read(sessionId)).toMatchObject({
      paused: false,
      reason: null,
      goal: { status: "paused", reason: "user-paused" },
    });
    expect(store.next(sessionId)).toBeNull();

    store.update(sessionId, (state) => {
      resumeClaudeScheduleQueue(state, false);
      state.goal!.status = "active";
      state.goal!.reason = null;
    });
    expect(dispatch(store, sessionId)).toMatchObject({ kind: "goal" });
  });

  it.each(["report", "continue"] as const)(
    "keeps the pause if a %s still waits after the user deletes their queue",
    async (kind) => {
      const { store, sessionId } = await fixture();
      const pending = queued({ kind });
      store.update(sessionId, (state) => state.work.push(queued(), pending));
      store.pause(sessionId, "user-paused");
      store.update(sessionId, (state) => {
        state.work[0]!.status = "cancelled";
      });
      expect(projectClaudeQueue(store.read(sessionId))).toMatchObject({
        paused: true,
        reason: "user-paused",
        requiresResume: true,
      });
      expect(store.next(sessionId)).toBeNull();
      store.update(sessionId, resumeClaudeScheduleQueue);
      expect(dispatch(store, sessionId)).toEqual(pending);
    },
  );

  it.each([false, true])("reads a 0.37.3 empty pause (serial: %s)", async (serial) => {
    const { directory, store, sessionId } = await fixture();
    store.read(sessionId);
    changeSavedHostState(directory, sessionId, (state) => {
      state.paused = true;
      state.reason = "user-paused";
    });
    const reopened = new ClaudeHostStateStore(directory, randomUUID(), {
      requireQueueConfirmation: serial,
    });
    for (const state of [reopened.peek(sessionId), reopened.read(sessionId)])
      expect(state).toMatchObject({ paused: serial, reason: serial ? "user-paused" : null });
    expect(reopened.next(sessionId)).toBeNull();
  });

  it.each([null, "off", "restarted"] as const)(
    "keeps the pause over an empty queue with a quota continuation (%s)",
    async (manual) => {
      const { store, sessionId } = await fixture();
      const resetsAt = Date.now() + 60_000;
      store.update(sessionId, (state) => {
        state.work.push(queued());
        state.usageLimit = {
          agent: "claude-code",
          kind: "five-hour",
          scope: null,
          message: null,
          resetsAt,
          continueAt: manual === null ? resetsAt : null,
          manual,
          autoContinues: 0,
          deviceId: "device-a",
          bootId: store.bootId,
        };
      });
      store.pause(sessionId, "user-paused");
      store.update(sessionId, (state) => {
        state.work[0]!.status = "cancelled";
      });
      const state = store.read(sessionId);
      expect(state).toMatchObject({
        paused: true,
        reason: "user-paused",
        usageLimit: { continueAt: manual === null ? resetsAt : null, manual },
      });
      expect(claudeScheduleView(state)).toMatchObject({ paused: true, reason: "user-paused" });
      expect(store.continueAfterLimit(sessionId, "continue", resetsAt + 1)).toBe("never");
      expect(store.next(sessionId)).toBeNull();
    },
  );
});

it("only accepts native model evidence from a new turn in the current setting generation", async () => {
  const { directory, sessionId, store } = await fixture();
  store.importTerminalHandover(sessionId, { permissionMode: "plan" }, [], undefined);
  const old = store.read(sessionId).nativeHandoverModel!;
  expect(store.confirmNativeHandoverModel(sessionId, old.generation, "A", "model-a")).toBe(true);
  expect(displayNativeHandoverModel(store.read(sessionId))).toBe("model-a");
  store.update(sessionId, (state) => commitClaudeSettings(state, { model: "model-b" }, "A", false));
  store.update(sessionId, (state) => commitClaudeSettings(state, {}, "B", true));

  const restarted = new ClaudeHostStateStore(directory, randomUUID());
  const current = restarted.read(sessionId).nativeHandoverModel!;
  expect(current).toMatchObject({ baselineTurnId: "B" });
  expect(displayNativeHandoverModel(restarted.read(sessionId))).toBeNull();
  expect(restarted.confirmNativeHandoverModel(sessionId, old.generation, "A", "model-a")).toBe(
    false,
  );
  expect(restarted.confirmNativeHandoverModel(sessionId, current.generation, "B", "model-b")).toBe(
    false,
  );
  expect(restarted.confirmNativeHandoverModel(sessionId, current.generation, "C", "model-c")).toBe(
    true,
  );
  expect(restarted.read(sessionId).settings.model).toBeUndefined();
  expect(displayNativeHandoverModel(restarted.read(sessionId))).toBe("model-c");
});
function goal(overrides: Partial<ClaudeHostGoal> = {}): ClaudeHostGoal {
  return {
    id: randomUUID(),
    generation: randomUUID(),
    objective: "Complete the synthetic check",
    status: "active",
    deviceId: "device-a",
    tokenBudget: null,
    tokensUsed: 0,
    reason: null,
    lastReport: null,
    ...overrides,
  };
}
function queued(overrides: Partial<ClaudeHostWork> = {}): ClaudeHostWork {
  return {
    id: randomUUID(),
    requestId: randomUUID(),
    deviceId: "device-a",
    originDeviceId: "device-a",
    kind: "queue",
    status: "pending",
    input: "Synthetic queued input",
    requiresAttachments: false,
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
    ...overrides,
  };
}
function dispatch(store: ClaudeHostStateStore, sessionId: string): ClaudeHostWork {
  const work = store.next(sessionId)!;
  expect(work).not.toBeNull();
  store.claim(sessionId, work.id, work.deviceId);
  store.dispatched(sessionId, work.id);
  return work;
}
it("marks only a scheduled quota continuation on the Worker start observer", async () => {
  const { sessionId, store } = await fixture();
  store.complete(sessionId, randomUUID(), {
    success: false,
    usage: null,
    deviceId: "device-a",
    usageLimit: {
      resetsAt: Date.now() + 60_000,
      kind: "five-hour",
      scope: null,
      message: "Quota",
    },
  });
  const due = store.read(sessionId).usageLimit!.continueAt!;
  expect(store.continueAfterLimit(sessionId, "Continue", due)).toBe("continued");
  const continuation = store.read(sessionId).work.find((item) => item.kind === "continue")!;
  const queue = queued({ originRequestId: randomUUID() });
  store.update(sessionId, (state) => state.work.push(queue));
  const taskStarted = vi.fn();
  const started = scheduledWorkerStart(store, sessionId, () => ({
    taskStarted,
    turnEnded: vi.fn(),
    waiting: vi.fn(),
  }));
  started(continuation.requestId, "continued-turn");
  started(queue.requestId, "queued-turn");
  expect(taskStarted.mock.calls).toEqual([
    [sessionId, continuation.requestId, "continued-turn", undefined, true],
    [sessionId, queue.originRequestId, "queued-turn", undefined, undefined, queue.id],
  ]);
});

it.each(["dispatched", "resolved"] as const)(
  "does not let generic completion clear a protected serial claim in phase %s",
  async (phase) => {
    const { directory, sessionId, store } = await fixture();
    const item = queued({
      status: "dispatched",
      dispatchedAt: Date.now(),
      originRequestId: randomUUID(),
    });
    store.update(sessionId, (state) => state.work.push(item));
    claimManagedCommand(directory, item.requestId, sessionId, "serial-send", "device-a", {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace",
      runtimeBootId: store.bootId,
      expectedRevision: 0,
    });
    dispatchManagedCommand(directory, item.requestId);
    if (phase === "resolved")
      finishManagedCommand(directory, item.requestId, {
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
      });
    const before = store.peek(sessionId);

    expect(() => store.complete(sessionId, item.requestId, { success: true, usage: null })).toThrow(
      "control-outcome-unconfirmed",
    );
    expect(store.peek(sessionId)).toEqual(before);
  },
);

it.each([
  ["start", "sent"],
  ["restart", "sent"],
  ["delete", "not-dispatched"],
  ["delete rollback", "queued"],
  ["delete projection failure", "queued"],
  ["steer", "sent"],
  ["steer after ledger reopen", "sent"],
  ["steer as current queue owner", "sent"],
  ["interrupted steer", "unknown"],
  ["refused steer", "not-dispatched"],
  ["wrong workspace steer receipt", "queued"],
])(
  "settles the original Claude dispatch after a queue retry and edit (%s)",
  async (evidence, expectedStatus) => {
    const { directory, sessionId, store } = await fixture();
    const leadId = randomUUID();
    const requestId = randomUUID();
    const registry = new LeadRegistry(directory, store.bootId);
    const changed = vi.fn();
    const ledger = new WorkerDispatchLedger(registry, changed);
    const now = new Date().toISOString();
    const worker = {
      id: randomUUID(),
      sessionId,
      name: "worker-1",
      agent: "claude-code" as const,
      workspaceId: "workspace",
      policyId: null,
      title: null,
      createdAt: now,
      reportedTurns: [],
      lastReport: null,
    };
    const input = "Synthetic dispatch task";
    const status = () => {
      const database = openManagedLedger(directory)!;
      try {
        return database
          .prepare("SELECT status FROM worker_dispatches WHERE request_id=?")
          .get(requestId)?.status;
      } finally {
        database.close();
      }
    };
    try {
      const lead = registry.create({
        sessionId: leadId,
        deviceId: "device-a",
        createdAt: now,
        paused: false,
        reason: null,
        scope: { workspaceIds: ["workspace"], policies: [], maxLanes: 2, maxAutoTurns: 5 },
      });
      registry.registerWorkers(leadId, () => [worker], null);
      const request = { requestId, operation: "queue-add" as const, text: input };
      ledger.registerTask(lead, worker, request, undefined, input.length, undefined)!();
      ledger.initial(request, { controlOutcome: "accepted" }, "queued");
      const add = claudeWorkerControlInput({
        ...request,
        deviceId: lead.deviceId,
        runtimeBootId: store.bootId,
        expectedRevision: store.peek(sessionId)?.revision ?? 0,
      });
      store.command(sessionId, add, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(add, state, database, sessionId, [], () => input),
      );
      const first = store.peek(sessionId)!.work[0]!;
      const mapping = openManagedLedger(directory)!;
      try {
        mapping.exec(`
        CREATE TRIGGER fail_dispatch_mapping_rewrite BEFORE UPDATE ON worker_dispatch_queue_items
        WHEN NEW.steer_request_id IS OLD.steer_request_id
        BEGIN SELECT RAISE(FAIL, 'retry must not update the work mapping'); END;
      `);
      } finally {
        mapping.close();
      }
      const editedOrigin = randomUUID();
      store.update(sessionId, (state) => {
        state.work[0]!.originRequestId = editedOrigin;
      });
      store.claim(sessionId, first.id, first.deviceId);
      claimManagedCommand(directory, first.requestId, sessionId, first.requestId, first.deviceId, {
        operation: "send",
        executionMode: "claude-managed",
      });
      expect(
        store.recoverScheduleDispatch(sessionId, {
          itemId: first.id,
          requestId: first.requestId,
          deviceId: first.deviceId,
        }),
      ).toBe("not-dispatched");
      const retry = store.next(sessionId)!.requestId;
      expect(retry).not.toBe(first.requestId);
      const restarted = new ClaudeHostStateStore(directory, randomUUID());
      const started = scheduledWorkerStart(restarted, sessionId, () => ({
        taskStarted: (id, origin, _turn, _title, _continuation, queueItemId) =>
          ledger.started(id, origin, queueItemId),
        turnEnded: vi.fn(),
        waiting: vi.fn(),
        controlled: vi.fn(),
        isWorker: () => true,
      }));
      started(first.requestId, "late");
      ledger.started("different-worker", requestId, first.id);
      expect(status()).toBe("queued");
      changed.mockClear();
      let steerRequestId: string | null = null;
      if (evidence === "start") {
        started(retry, "current");
      } else if (evidence === "restart") {
        store.claim(sessionId, first.id, first.deviceId);
        store.dispatched(sessionId, first.id);
        const recovered = restarted.read(sessionId);
        expect(recovered.work[0]).toMatchObject({ requestId: retry, status: "unknown" });
        restarted.retireScheduleDispatchAfterReconcile(
          sessionId,
          [first.requestId],
          undefined,
          true,
        );
        expect(status()).toBe("queued");
        restarted.retireScheduleDispatchAfterReconcile(sessionId, [retry], undefined, true);
        expect(restarted.peek(sessionId)!.work[0]!.status).toBe("succeeded");
      } else if (evidence.startsWith("delete")) {
        const database = openManagedLedger(directory)!;
        try {
          if (evidence === "delete rollback")
            database.exec(`
              CREATE TRIGGER fail_queue_delete BEFORE UPDATE ON claude_host_states
              BEGIN SELECT RAISE(ABORT, 'synthetic queue state write failure'); END;
            `);
          if (evidence === "delete projection failure")
            database.exec(`
              CREATE TRIGGER fail_dispatch_settlement BEFORE UPDATE ON worker_dispatches
              BEGIN SELECT RAISE(FAIL, 'synthetic dispatch projection failure'); END;
            `);
        } finally {
          database.close();
        }
        const remove = () =>
          store.command(
            sessionId,
            {
              operation: "queue-delete",
              queuedSubmissionId: first.id,
              requestId: randomUUID(),
              deviceId: first.deviceId,
            },
            worker.workspaceId,
            (state) => {
              state.work[0]!.status = "cancelled";
              return {};
            },
          );
        if (evidence === "delete rollback") {
          expect(remove).toThrow("synthetic queue state write failure");
          expect(store.peek(sessionId)!.work[0]!.status).toBe("pending");
        } else {
          expect(remove()).toMatchObject({ accepted: true, controlOutcome: "accepted" });
          expect(store.peek(sessionId)!.work[0]!.status).toBe("cancelled");
        }
      } else {
        const steerId = randomUUID();
        steerRequestId = steerId;
        const steerEvidence = {
          operation: "queue-steer",
          workspaceId:
            evidence === "wrong workspace steer receipt" ? "other-workspace" : worker.workspaceId,
        };
        if (evidence === "steer as current queue owner") {
          const before = store.peek(sessionId)!.work[0]!;
          store.update(sessionId, (state) => {
            state.work[0]!.deviceId = "device-b";
          });
          expect(() =>
            store.dispatchQueueSteer(sessionId, before, steerId, steerId, steerEvidence),
          ).toThrow("queue-item-unavailable");
        }
        const nowQueued = store.peek(sessionId)!.work[0]!;
        store.dispatchQueueSteer(sessionId, nowQueued, steerId, steerId, steerEvidence);
        const reopen = evidence === "steer after ledger reopen";
        if (reopen) ledger.close();
        if (evidence !== "interrupted steer") {
          const accepted = evidence !== "refused steer";
          finishManagedCommand(directory, steerId, {
            accepted,
            controlOutcome: accepted ? "accepted" : "not-dispatched",
          });
        }
        if (evidence === "interrupted steer") ledger.reconcile();
        else if (reopen) new WorkerDispatchLedger(registry, changed).close();
        else ledger.readReceipt(steerId);
      }
      if (expectedStatus === "queued") expect(changed).not.toHaveBeenCalled();
      else expect(changed).toHaveBeenCalledExactlyOnceWith(leadId);
      expect(status()).toBe(expectedStatus);
      expect(restarted.peek(sessionId)!.work[0]).toMatchObject({
        originRequestId: editedOrigin,
        id: first.id,
        requestId: retry,
      });
      const database = openManagedLedger(directory)!;
      try {
        expect(
          database
            .prepare("SELECT * FROM worker_dispatch_queue_items WHERE worker_id=? AND work_id=?")
            .get(sessionId, first.id),
        ).toEqual({
          dispatch_id: requestId,
          work_id: first.id,
          worker_id: sessionId,
          steer_request_id: evidence === "wrong workspace steer receipt" ? null : steerRequestId,
        });
        ledger.removeLead(leadId);
        expect(
          database.prepare("SELECT count(*) AS count FROM worker_dispatch_queue_items").get(),
        ).toEqual({ count: 0 });
      } finally {
        database.close();
      }
    } finally {
      ledger.close();
    }
  },
);

function changeSavedHostState(
  directory: string,
  sessionId: string,
  change: (state: ClaudeHostState) => void,
) {
  const database = openManagedLedger(directory, true)!;
  try {
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(sessionId) as { record: string };
    const state = JSON.parse(row.record) as ClaudeHostState;
    change(state);
    database
      .prepare("UPDATE claude_host_states SET record=? WHERE session_id=?")
      .run(JSON.stringify(state), sessionId);
  } finally {
    database.close();
  }
}

function resumeQueueWithV0372(directory: string, sessionId: string) {
  changeSavedHostState(directory, sessionId, (state) => {
    expect(state.reason).toBe("cancelled");
    // v0.37.2 clearClaudeSchedulePause clears only the old pause fields.
    state.paused = state.queueResumeRequired === true;
    state.reason = state.paused ? "scheduled-input-unconfirmed" : null;
  });
}

function pendingReport(stepId: string, outcome: "continue" | "complete" | "blocked" = "complete") {
  return {
    stepId,
    reportId: randomUUID(),
    outcome,
    summary: "Synthetic check passed",
    evidence: ["Checked output in fixture"],
    remainingWork: outcome === "complete" ? [] : ["Next check"],
  };
}

describe("Claude scheduling candidates", () => {
  it("does not keep the one-second cadence for a paused lead's queued report", async () => {
    const { sessionId, store } = await fixture();
    store.update(sessionId, (state) => state.work.push(queued({ kind: "report" })));
    let paused = true;
    const list = () =>
      claudeScheduleListEntry(
        { id: sessionId, workspaceId: "fixture" },
        { revision: 1 },
        store.read(sessionId),
        null,
        { delegationPaused: () => paused },
      );
    expect(list()).toMatchObject({ pending: false, continueAt: null });
    paused = false;
    expect(list()).toMatchObject({ pending: true });
  });

  it("reads delegation pause only for eligible automatic work and a real quota deadline", async () => {
    const { directory, sessionId, store } = await fixture();
    const paused = vi.fn(() => true);
    const lead = new ClaudeHostStateStore(directory, store.bootId, {
      userDelegationPaused: paused,
    });
    const view = () =>
      claudeScheduleListEntry(
        { id: sessionId, workspaceId: "fixture" },
        { revision: 1 },
        lead.read(sessionId),
        null,
        { delegationPaused: paused },
      );
    expect(lead.next(sessionId)).toBeNull();
    expect(view()).toMatchObject({ continueAt: null, pending: false });
    expect(paused).not.toHaveBeenCalled();

    const user = queued();
    lead.update(sessionId, (state) =>
      state.work.push(user, queued({ kind: "report" }), queued({ kind: "continue" })),
    );
    expect(lead.next(sessionId)?.id).toBe(user.id);
    expect(paused).not.toHaveBeenCalled();
    lead.update(sessionId, (state) => {
      state.work = state.work.filter((item) => item.id !== user.id);
    });
    expect(lead.next(sessionId)).toBeNull();
    expect(paused).toHaveBeenCalledExactlyOnceWith(sessionId);

    lead.complete(sessionId, randomUUID(), {
      success: false,
      usage: null,
      deviceId: user.deviceId,
      usageLimit: {
        resetsAt: Date.now() + 60_000,
        kind: "five-hour",
        scope: null,
        message: "Quota",
      },
    });
    paused.mockClear();
    expect(lead.next(sessionId)).toBeNull();
    expect(paused).not.toHaveBeenCalled();
    expect(view().continueAt).toBeNull();
    expect(paused).toHaveBeenCalledTimes(1);
  });

  it("keeps automatic reports and continuations pending, including a prepared dispatch", async () => {
    const { directory, sessionId, store } = await fixture();
    let paused = false;
    const lead = new ClaudeHostStateStore(directory, store.bootId, {
      userDelegationPaused: () => paused,
    });
    const report = queued({ kind: "report" });
    lead.update(sessionId, (state) => state.work.push(report));
    lead.claim(sessionId, report.id, report.deviceId);
    paused = true;
    expect(() => lead.dispatched(sessionId, report.id)).toThrow("schedule-paused");
    lead.releaseClaim(sessionId, report.id);
    expect(lead.next(sessionId)).toBeNull();
    expect(() => lead.claim(sessionId, report.id, report.deviceId)).toThrow("schedule-paused");
    expect(lead.read(sessionId).work).toMatchObject([{ status: "pending", id: report.id }]);

    lead.complete(sessionId, randomUUID(), {
      success: false,
      usage: null,
      deviceId: report.deviceId,
      usageLimit: {
        resetsAt: Date.now() + 60_000,
        kind: "five-hour",
        scope: null,
        message: "Quota",
      },
    });
    const due = lead.read(sessionId).usageLimit!.continueAt!;
    expect(lead.continueAfterLimit(sessionId, "continue", due)).toBe("wait");
    expect(lead.read(sessionId).usageLimit?.continueAt).toBe(due);
    paused = false;
    expect(lead.continueAfterLimit(sessionId, "continue", due)).toBe("continued");
    expect(lead.next(sessionId)).toEqual(report);
  });

  it("keeps live work, active goals and resumable pauses without reading unrelated records", async () => {
    const { directory, store } = await fixture();
    expect(store.scheduleCandidateIds()).toEqual([]);
    for (const status of ["pending", "claimed", "dispatched", "unknown"] as const)
      store.update(status, (state) => state.work.push(queued({ status })));
    store.update("goal", (state) => (state.goal = goal()));
    store.update("repairable", (state) => {
      state.paused = true;
      state.reason = "scheduled-outcome-unknown";
    });
    const continueAt = Date.now() - 60 * 60_000;
    for (const id of ["armed-limit", "manual-limit", "previous-boot"]) {
      store.update(id, (state) => {
        state.paused = true;
        state.reason = "usage-limit";
        state.usageLimit = {
          agent: "claude-code",
          kind: "five-hour",
          scope: null,
          message: "Synthetic rate limit",
          resetsAt: continueAt,
          continueAt,
          manual: id === "manual-limit" ? "off" : null,
          autoContinues: 0,
          deviceId: "device-a",
          bootId: id === "previous-boot" ? randomUUID() : store.bootId,
        };
      });
    }
    store.update("settled", (state) => state.work.push(queued({ status: "succeeded" })));
    store.update("user-paused", (state) => {
      state.paused = true;
      state.reason = "user-paused";
    });
    seedSerialQueueFixture(store, "serial-session-queue:other:fixture", (state) =>
      state.work.push(queued()),
    );
    const database = openManagedLedger(directory)!;
    try {
      const insert = database.prepare("INSERT INTO claude_host_states VALUES (?, ?)");
      insert.run("bad-json", "{");
      insert.run("bad-work", JSON.stringify({ version: 1, work: ["malformed item"] }));
      const armed = store.peek("armed-limit")!;
      insert.run(
        "missing-manual",
        JSON.stringify({ ...armed, usageLimit: { ...armed.usageLimit, manual: undefined } }),
      );
      expect(store.scheduleCandidateIds()).toEqual([
        "armed-limit",
        "claimed",
        "dispatched",
        "goal",
        "pending",
        "previous-boot",
        "repairable",
        "unknown",
      ]);
      // Listing is read-only. A stale arm and a recoverable pause still reach their normal handlers.
      expect(store.peek("armed-limit")?.usageLimit?.continueAt).toBe(continueAt);
      expect(store.peek("repairable")?.paused).toBe(true);
    } finally {
      database.close();
    }
  });
});

describe("terminal Project Agent report import", () => {
  it.each(["manual", "automatic without a subscriber", "released queue"] as const)(
    "dispatches work within one second of a %s handover commit",
    async (handover) => {
      const { directory, sessionId } = await fixture();
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const sent: string[] = [];
      const scheduler = new ClaudeHostScheduler(async (input) => {
        const { operation, requestId } = input as Record<string, string>;
        if (operation === "schedule-list") {
          const work = store.scheduleCandidateIds().includes(sessionId)
            ? store.next(sessionId)
            : null;
          return {
            sessions: work
              ? [
                  {
                    sessionId,
                    workspaceId: "workspace",
                    runtimeBootId: "boot",
                    revision: 7,
                    paused: false,
                    next: { ...work, itemId: work.id },
                  },
                ]
              : [],
          };
        }
        if (operation === "schedule-prepare")
          return { accepted: true, permitId: "permit", runtimeBootId: "boot", expectedRevision: 8 };
        if (operation === "schedule-dispatch") {
          sent.push(requestId);
          store.update(sessionId, (state) => {
            state.work = state.work.filter((work) => work.requestId !== requestId);
          });
        }
        return { accepted: true };
      });
      const store = new ClaudeHostStateStore(directory, "boot", {
        scheduleChanged: () => scheduler.wake(),
      });
      const unregister = scheduler.register({
        owns: (id) => id === "phone",
        authorize: async () => {},
        reserve: () => true,
        release: () => {},
        settled: async () => {},
      });
      const continuation = { id: randomUUID(), deviceId: "phone", text: "Continue" };
      const report = { id: randomUUID(), text: "Worker finished" };
      try {
        if (handover === "released queue") {
          store.pause(sessionId, "released");
          store.addReport(sessionId, "phone", report.text, report.id);
        }
        await vi.advanceTimersByTimeAsync(1_250);
        expect(sent).toEqual([]);
        store.importTerminalHandover(
          sessionId,
          {},
          handover === "released queue" ? [] : [report],
          "phone",
          handover === "manual" ? continuation : undefined,
        );
        const ordered = store.peek(sessionId)!.work.map(({ requestId }) => requestId);
        expect(ordered).toHaveLength(handover === "manual" ? 2 : 1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sent).toEqual(ordered);
      } finally {
        unregister();
        vi.useRealTimers();
      }
    },
  );

  it("only signals a schedule change after commit and ignores unrelated changes", async () => {
    const { directory, sessionId } = await fixture();
    const changed = vi.fn((id: string) => store.peek(id)?.work.length);
    const store = new ClaudeHostStateStore(directory, randomUUID(), { scheduleChanged: changed });
    store.update(sessionId, (state) => {
      state.title = "Unrelated title";
    });
    expect(() =>
      store.update(sessionId, (state) => {
        state.work.push(queued());
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(changed).not.toHaveBeenCalled();
    store.update(sessionId, (state) => state.work.push(queued()));
    expect(changed).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(changed.mock.results[0]?.value).toBe(1);
  });

  it("binds each imported report to the managed user message that receives its text", async () => {
    const { directory, sessionId, store } = await fixture();
    const recorded = ["first", "second", "third"].map((text) => ({
      reportId: randomUUID(),
      text,
      parts: [
        {
          text,
          meta: {
            kind: "turn-ended" as const,
            agent: "codex",
            workerSessionId: text,
            workerName: text,
            occurredAt: "2026-11-26T12:00:00.000Z",
            requiresUser: false,
          },
        },
      ],
    }));
    for (const delivery of recorded) rememberWorkerReport(directory, sessionId, delivery);
    const [first, second, third] = recorded;
    store.addReport(sessionId, "device-a", first.text, first.reportId);
    store.importTerminalHandover(
      sessionId,
      {},
      [{ id: second.reportId, text: second.text }],
      "device-a",
    );
    const original = dispatch(store, sessionId);
    store.complete(sessionId, original.requestId, { success: true, usage: null });
    store.importTerminalHandover(
      sessionId,
      {},
      [{ id: third.reportId, text: third.text }],
      "device-a",
    );
    const subsequent = dispatch(store, sessionId);

    const project = ({ requestId, input }: ClaudeHostWork) =>
      projectWorkerReports(directory, sessionId, {
        kind: "user-message",
        id: requestId,
        content: input,
      });
    expect(project(original)).toMatchObject({
      content: "first\n\nsecond",
      worker_reports: {
        reportId: first.reportId,
        parts: [first.parts[0].meta, second.parts[0].meta],
      },
    });
    expect(project(subsequent)).toMatchObject({
      content: "third",
      worker_reports: { reportId: third.reportId, parts: [third.parts[0].meta] },
    });
  });

  it("preserves imported IDs and recognizes retries after delivery and restart", async () => {
    const { directory, sessionId, store } = await fixture();
    const primary = randomUUID();
    const merged = randomUUID();
    const secondBatch = randomUUID();
    const reports = [
      { id: primary, text: "one\n\ntwo", mergedIds: [merged] },
      { id: secondBatch, text: "three" },
    ];
    store.addReport(sessionId, "device-a", "already waiting");
    store.importTerminalHandover(sessionId, {}, reports, "device-a");
    store.importTerminalHandover(sessionId, {}, reports, "device-a");
    const anonymous = dispatch(store, sessionId);
    expect(anonymous.input).toBe("already waiting");
    store.complete(sessionId, anonymous.requestId, { success: true, usage: null });
    const work = dispatch(store, sessionId);
    expect(work.input).toBe("one\n\ntwo\n\nthree");
    expect(work.workerReportIds).toEqual([primary, merged, secondBatch]);
    store.complete(sessionId, work.requestId, { success: true, usage: null });

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    restarted.importTerminalHandover(sessionId, {}, reports, "device-a");
    expect(restarted.addReport(sessionId, "device-a", "one", primary)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(restarted.addReport(sessionId, "device-a", "three", secondBatch)).toBe(false);
    expect(() => restarted.addReport(sessionId, "device-b", "one", primary)).toThrow(
      "request-id-reused-with-different-input",
    );
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("keeps separate batches at the managed merge limit and recognizes previously imported work", async () => {
    const { sessionId, store } = await fixture();
    const known = randomUUID();
    const merged = randomUUID();
    const prior = "a".repeat(16_000);
    const next = "b".repeat(16_000);
    const nextId = randomUUID();
    store.update(sessionId, (state) => {
      state.work.push(
        queued({
          id: known,
          requestId: known,
          kind: "report",
          input: prior,
          workerReportIds: [known, merged],
        }),
      );
    });
    store.importTerminalHandover(
      sessionId,
      {},
      [
        { id: known, text: prior, mergedIds: [merged] },
        { id: nextId, text: next },
      ],
      "device-a",
    );
    expect(store.ownedTerminalReportIds(sessionId)).toEqual(new Set([known, merged, nextId]));
    expect(store.read(sessionId).work.map(({ input }) => input)).toEqual([prior, next]);
  });
});

describe("Claude sessions an earlier release archived in AgentKib", () => {
  function writeArchivedHostState(
    directory: string,
    sessionId: string,
    state: Record<string, unknown>,
  ) {
    const database = openManagedLedger(directory, true)!;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      database
        .prepare("INSERT INTO claude_host_states(session_id,record) VALUES(?,?)")
        .run(sessionId, JSON.stringify(state));
    } finally {
      database.close();
    }
  }
  // Archive always paused; the flag alone is enough to stay paused.
  const archived = (bootId: string) => ({
    version: 1,
    bootId,
    revision: 4,
    title: null,
    archived: true,
    settings: {},
    paused: false,
    reason: "archived",
    goal: goal({ status: "paused", reason: "archived" }),
    work: [queued()],
    settledRequests: [],
  });

  it("come back as unarchive left them: paused until the user resumes", async () => {
    const { directory, sessionId } = await fixture();
    const bootId = randomUUID();
    writeArchivedHostState(directory, sessionId, archived(bootId));
    const store = new ClaudeHostStateStore(directory, bootId);
    // A catalog peek sees the same, without writing.
    expect(store.peek(sessionId)).not.toHaveProperty("archived");
    const state = store.read(sessionId);
    expect(state).not.toHaveProperty("archived");
    expect(state).toMatchObject({
      paused: true,
      reason: "user-paused",
      goal: { status: "paused", reason: "user-paused" },
      revision: 5,
    });
    // Nothing runs until the user resumes.
    expect(store.next(sessionId)).toBeNull();
    expect(store.read(sessionId).revision).toBe(5);
  });

  it("clears an empty queue pause migrated from an archive without resuming its goal", async () => {
    const { directory, sessionId } = await fixture();
    const bootId = randomUUID();
    writeArchivedHostState(directory, sessionId, {
      ...archived(bootId),
      work: [],
      goal: goal({ reason: "archived" }),
    });
    const store = new ClaudeHostStateStore(directory, bootId);
    for (const state of [store.peek(sessionId), store.read(sessionId)]) {
      expect(state).toMatchObject({
        paused: false,
        reason: null,
        goal: { status: "paused", reason: "user-paused" },
      });
      expect(state).not.toHaveProperty("archived");
    }
    expect(store.next(sessionId)).toBeNull();
  });

  it("are left as they were when they were not archived", async () => {
    const { directory, sessionId } = await fixture();
    const bootId = randomUUID();
    writeArchivedHostState(directory, sessionId, {
      ...archived(bootId),
      archived: false,
      paused: false,
      reason: null,
      goal: null,
    });
    const state = new ClaudeHostStateStore(directory, bootId).read(sessionId);
    expect(state).not.toHaveProperty("archived");
    expect(state).toMatchObject({ paused: false, reason: null, revision: 4 });
  });

  it("forget a deleted session's state", async () => {
    const { store, sessionId } = await fixture();
    store.pause(sessionId, "delete-requested");
    expect(store.peek(sessionId)).toMatchObject({ paused: true });
    store.forget(sessionId);
    expect(store.peek(sessionId)).toBeNull();
  });
});

describe("Claude host orchestration persistence", () => {
  it("commits receipts with mutations and rejects cross-device request ID reuse", async () => {
    const { store, sessionId, directory } = await fixture();
    const command = {
      requestId: randomUUID(),
      deviceId: "device-a",
      operation: "rename",
      title: "Title",
      runtimeBootId: store.bootId,
    };
    let writes = 0;
    const mutate = (state: ReturnType<typeof store.read>) => {
      writes++;
      state.title = "Title";
      return { title: state.title };
    };
    const first = store.command(sessionId, command, "workspace", mutate);
    const reloaded = new ClaudeHostStateStore(directory, randomUUID());
    expect(
      reloaded.command(
        sessionId,
        { ...command, runtimeBootId: reloaded.bootId },
        "workspace",
        mutate,
      ),
    ).toEqual(first);
    expect(writes).toBe(1);
    expect(reloaded.read(sessionId).title).toBe("Title");
    expect(() =>
      reloaded.command(sessionId, { ...command, deviceId: "device-b" }, "workspace", mutate),
    ).toThrow("request-id-reused-with-different-input");
    expect(() =>
      reloaded.command(sessionId, { ...command, title: "Different" }, "workspace", mutate),
    ).toThrow("request-id-reused-with-different-input");
    expect(writes).toBe(1);
  });

  it("claims the oldest queue item before any goal and keeps exactly one dispatched item", async () => {
    const { store, sessionId } = await fixture();
    const first = queued();
    const second = queued({ deviceId: "device-b", originDeviceId: "device-b" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(first, second);
    });
    expect(store.next(sessionId)?.id).toBe(first.id);
    expect(() => store.claim(sessionId, second.id, second.deviceId)).toThrow("stale-queue-order");
    expect(() => store.claim(sessionId, first.id, "device-b")).toThrow("stale-schedule-item");
    store.claim(sessionId, first.id, first.deviceId);
    expect(store.next(sessionId)).toBeNull();
    expect(() => store.claim(sessionId, second.id, second.deviceId)).toThrow("schedule-paused");
    store.dispatched(sessionId, first.id);
    store.complete(sessionId, first.requestId, { success: true, usage: null });
    expect(dispatch(store, sessionId).id).toBe(second.id);
    store.complete(sessionId, second.requestId, { success: true, usage: null });
    expect(store.next(sessionId)?.kind).toBe("goal");
  });

  it("sends a lead's reports after the person's queued messages and before the goal, as one message while they wait", async () => {
    const { store, sessionId, directory } = await fixture();
    const message = queued();
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(message);
    });
    const add = (name: string) => {
      const reportId = randomUUID();
      const text = `[AgentKib report] Lane "${name}" · turn ended`;
      rememberWorkerReport(directory, sessionId, {
        reportId,
        text,
        parts: [
          {
            text,
            meta: {
              workerSessionId: name,
              workerName: name,
              kind: "turn-ended",
              occurredAt: new Date().toISOString(),
              agent: "codex",
              requiresUser: false,
            },
          },
        ],
      });
      return store.addReport(sessionId, "device-a", text, reportId);
    };
    expect(add("a")).toBe(false);
    expect(add("b")).toBe(true);
    expect(store.next(sessionId)?.id).toBe(message.id);
    const report = store.read(sessionId).work.find((work) => work.kind === "report")!;
    expect(() => store.claim(sessionId, report.id, "device-a")).toThrow("stale-queue-order");
    store.claim(sessionId, message.id, message.deviceId);
    store.dispatched(sessionId, message.id);
    store.complete(sessionId, message.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toMatchObject({
      kind: "report",
      deviceId: "device-a",
      input: '[AgentKib report] Lane "a" · turn ended\n\n[AgentKib report] Lane "b" · turn ended',
    });
    store.claim(sessionId, report.id, "device-a");
    // Claimed: a later report waits for a turn of its own.
    expect(store.addReport(sessionId, "device-a", "later")).toBe(false);
    store.dispatched(sessionId, report.id);
    store.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toMatchObject({ kind: "report", input: "later" });
    expect(() => store.addReport(sessionId, "device a", "x")).toThrow("invalid-report");
  });

  it("replays a report ID without requeueing or remerging even after its turn completed", async () => {
    const { store, sessionId, directory } = await fixture();
    const first = randomUUID();
    const merged = randomUUID();
    expect(store.addReport(sessionId, "device-a", "one", first)).toBe(false);
    expect(store.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(store.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    const report = dispatch(store, sessionId);
    expect(report.input).toBe("one\n\ntwo");
    store.complete(sessionId, report.requestId, { success: true, usage: null });

    const restarted = new ClaudeHostStateStore(directory, "new-boot");
    expect(restarted.addReport(sessionId, "device-a", "one", first)).toBe(false);
    expect(restarted.addReport(sessionId, "device-a", "two", merged)).toBe(true);
    expect(() => restarted.addReport(sessionId, "device-a", "other", merged)).toThrow(
      "request-id-reused-with-different-input",
    );
    expect(restarted.next(sessionId)).toBeNull();
  });

  it("does not merge a small new report ahead of an older batch that could not fit", async () => {
    const { store, sessionId } = await fixture();
    const first = `first ${"a".repeat(19_000)}`;
    const second = `second ${"b".repeat(19_000)}`;
    expect(store.addReport(sessionId, "device-a", first, randomUUID())).toBe(false);
    expect(store.addReport(sessionId, "device-a", second, randomUUID())).toBe(false);
    const thirdId = randomUUID();
    expect(store.addReport(sessionId, "device-a", "third", thirdId)).toBe(true);
    expect(store.addReport(sessionId, "device-a", "third", thirdId)).toBe(true);

    let work = dispatch(store, sessionId);
    expect(work.input).toBe(first);
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    work = dispatch(store, sessionId);
    expect(work.input).toBe(`${second}\n\nthird`);
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toBeNull();
  });

  it("resumes previously claimed input and pending reports after restart while pausing the goal", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(item, report);
    });
    store.claim(sessionId, item.id, item.deviceId);
    expect(store.pauseQueueForQuit(sessionId)).toBe(true);
    expect(store.next(sessionId)).toBeNull();

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const recovered = restarted.read(sessionId);
    expect(recovered).toMatchObject({
      paused: false,
      reason: null,
      goal: { status: "paused" },
      work: [item, report],
      bootId: restarted.bootId,
    });
    expect(restarted.read(sessionId).revision).toBe(recovered.revision);
    expect(dispatch(restarted, sessionId)).toEqual(item);
    restarted.complete(sessionId, item.requestId, { success: true, usage: null });
    expect(dispatch(restarted, sessionId)).toEqual(report);
    restarted.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(restarted.next(sessionId)).toBeNull();
  });

  it.each(["host-stopped", "restart-confirmation-required"])(
    "leaves the goal paused when a %s continuation ends without resuming it",
    async (reason) => {
      const { directory, sessionId, store } = await fixture();
      const report = queued({ kind: "report" });
      store.update(sessionId, (state) => {
        state.goal = goal();
        state.work.push(report);
      });
      expect(store.pauseQueueForQuit(sessionId)).toBe(true);
      if (reason === "restart-confirmation-required") {
        changeSavedHostState(directory, sessionId, (state) => {
          state.reason = reason;
          state.goal = goal({ status: "paused", reason });
        });
      }

      let continuationPending = true;
      const restarted = new ClaudeHostStateStore(directory, randomUUID(), {
        quitContinuationPending: () => continuationPending,
      });
      expect(restarted.read(sessionId)).toMatchObject({
        paused: true,
        reason,
        goal: { status: "paused", reason },
      });
      expect(restarted.recoverObservedPause(sessionId)).toBe(false);
      expect(restarted.next(sessionId)).toBeNull();

      continuationPending = false;
      expect(restarted.recoverObservedPause(sessionId)).toBe(true);
      expect(dispatch(restarted, sessionId)).toEqual(report);
      restarted.complete(sessionId, report.requestId, { success: true, usage: null });
      expect(restarted.next(sessionId)).toBeNull();
      expect(restarted.read(sessionId)).toMatchObject({
        paused: false,
        goal: { status: "paused", reason },
      });
    },
  );

  it("returns a crash-interrupted claim to pending without a confirmation pause", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    store.update(sessionId, (state) => state.work.push(item));
    store.claim(sessionId, item.id, item.deviceId);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toEqual(item);
    expect(restarted.read(sessionId)).toMatchObject({ paused: false, reason: null });
  });

  it("never resends dispatched work after restart without explicit resolution", async () => {
    const { store, sessionId, directory } = await fixture();
    const item = queued();
    store.update(sessionId, (state) => state.work.push(item));
    dispatch(store, sessionId);
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.read(sessionId).work[0]?.status).toBe("unknown");
    restarted.update(sessionId, (state) => {
      state.paused = false;
      state.reason = null;
    });
    expect(restarted.next(sessionId)).toBeNull();
    expect(() => restarted.claim(sessionId, item.id, item.deviceId)).toThrow("schedule-paused");
  });

  it("requires a pending report and a successful native result to complete a goal", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    const report = pendingReport(work.id);
    store.report(sessionId, work.id, report);
    store.report(sessionId, work.id, report);
    expect(store.read(sessionId).goal?.status).toBe("active");
    expect(() => store.report(sessionId, work.id, { ...report, summary: "Changed" })).toThrow(
      "goal-report-conflict",
    );
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 2, output_tokens: 3 },
    });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "completed",
      tokensUsed: 5,
      lastReport: report,
    });
    expect(() => store.report(sessionId, work.id, report)).toThrow("stale-goal-report");
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 2, output_tokens: 3 },
    });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(5);
  });

  it("pauses a result without a report and rejects reports from an obsolete goal generation", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    store.update(sessionId, (state) => {
      state.goal!.generation = randomUUID();
    });
    expect(() => store.report(sessionId, work.id, pendingReport(work.id))).toThrow(
      "stale-goal-report",
    );
    store.update(sessionId, (state) => {
      state.goal!.generation = work.goalGeneration!;
    });
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "paused",
      reason: "report-required",
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("does not resume a user-paused goal when its already-reported native turn finishes", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    store.update(sessionId, (state) => {
      state.goal!.status = "paused";
      state.goal!.reason = "user-paused";
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(store.read(sessionId).goal).toMatchObject({ status: "paused", reason: "user-paused" });
    expect(store.next(sessionId)).toBeNull();
  });

  it("accounts aggregate native usage once and stops at the token budget", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 20 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    const result = {
      success: true,
      usage: {
        input_tokens: 5,
        output_tokens: 4,
        cache_creation_input_tokens: 6,
        cache_read_input_tokens: 7,
      },
    };
    store.complete(sessionId, work.requestId, result);
    store.complete(sessionId, work.requestId, result);
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 22,
      status: "budget-exhausted",
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("does not consume unknown outcome usage or settle the originating request until resolved", async () => {
    const { store, sessionId } = await fixture();
    const originRequestId = randomUUID();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 20 });
    });
    const work = dispatch(store, sessionId);
    store.update(sessionId, (state) => {
      state.work[0]!.originRequestId = originRequestId;
    });
    const usage = { input_tokens: 3, output_tokens: 4 };
    store.complete(sessionId, work.requestId, { success: false, unknown: true, usage });
    store.complete(sessionId, work.requestId, { success: false, unknown: true, usage });
    expect(store.read(sessionId).goal).toMatchObject({ tokensUsed: 0, status: "paused" });
    expect(store.read(sessionId).settledRequests).toEqual([]);
    expect(store.read(sessionId).work[0]?.status).toBe("unknown");
    store.complete(sessionId, work.requestId, { success: false, cancelled: true, usage });
    store.complete(sessionId, work.requestId, { success: false, cancelled: true, usage });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(7);
    expect(store.read(sessionId).settledRequests).toEqual([originRequestId]);
  });

  it("continues after a failed queued input without sending the failed input again", async () => {
    const { store, sessionId } = await fixture();
    const item = queued({ input: "Failed input" });
    const later = queued({ input: "Next user input" });
    store.update(sessionId, (state) => state.work.push(item, later));
    expect(dispatch(store, sessionId)).toEqual(item);
    store.complete(sessionId, item.requestId, { success: false, usage: null });
    expect(store.read(sessionId)).toMatchObject({
      paused: false,
      reason: null,
      work: [{ requestId: item.requestId, status: "failed" }, later],
    });
    expect(dispatch(store, sessionId)).toEqual(later);
    store.complete(sessionId, later.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toBeNull();
  });

  it("pauses goals with missing bounded usage", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => (state.goal = goal({ tokenBudget: 20 })));
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id));
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.read(sessionId).goal).toMatchObject({
      status: "paused",
      reason: "usage-unavailable",
      tokensUsed: 0,
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("backs off automatic work for five and ten seconds, then waits for explicit resume", async () => {
    const { directory, store, sessionId } = await fixture();
    const first = queued({ kind: "report", input: "First report" });
    const second = queued({ kind: "report", input: "Second report" });
    const third = queued({ kind: "report", input: "Third report" });
    const fourth = queued({ kind: "continue", input: "Continue later" });
    store.update(sessionId, (state) => state.work.push(first, second, third, fourth));

    const start = Date.parse("2026-11-30T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      const fail = (current: ClaudeHostStateStore, item: ClaudeHostWork) => {
        expect(dispatch(current, sessionId)).toEqual(item);
        const failure = { success: false, usage: null };
        current.complete(sessionId, item.requestId, failure);
        current.complete(sessionId, item.requestId, failure);
        expect(current.read(sessionId).work.find(({ id }) => id === item.id)?.status).toBe(
          "failed",
        );
      };
      fail(store, first);
      const reopened = new ClaudeHostStateStore(directory, store.bootId);
      vi.setSystemTime(start + 4_999);
      expect(reopened.next(sessionId)).toBeNull();
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      vi.setSystemTime(start + 5_000);
      fail(reopened, second);
      vi.setSystemTime(start + 14_999);
      expect(reopened.next(sessionId)).toBeNull();
      vi.setSystemTime(start + 15_000);
      fail(reopened, third);
      vi.setSystemTime(start + 3_600_000);
      expect(reopened.next(sessionId)).toBeNull();
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(true);
      const paused = reopened.read(sessionId);
      expect(claudeScheduleView(paused)).toMatchObject({ paused: false });
      expect(projectClaudeQueue(paused)).toMatchObject({
        paused: false,
        requiresResume: true,
        reason: "turn-failed",
      });

      const manual = queued({ input: "A new user input while automation waits" });
      reopened.update(sessionId, (state) => state.work.push(manual));
      expect(dispatch(reopened, sessionId)).toEqual(manual);
      reopened.complete(sessionId, manual.requestId, { success: true, usage: null });
      expect(reopened.next(sessionId)).toBeNull();
      reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      expect(dispatch(reopened, sessionId)).toEqual(fourth);
      reopened.complete(sessionId, fourth.requestId, { success: false, usage: null });
      expect(claudeScheduleNeedsUser(reopened.read(sessionId))).toBe(false);
      expect(reopened.read(sessionId).work.map(({ status }) => status)).toEqual([
        "failed",
        "failed",
        "failed",
        "failed",
        "succeeded",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true] as const)(
    "reads legacy empty stops without changing serial queues (serial: %s)",
    async (serial) => {
      const { store, directory, sessionId } = await fixture();
      const stoppedOnV0373 = {
        ...store.read(sessionId),
        paused: true,
        reason: "cancelled",
        userScheduleStopped: true,
      };
      const db = openManagedLedger(directory, true)!;
      try {
        db.prepare("UPDATE claude_host_states SET record = ? WHERE session_id = ?").run(
          JSON.stringify(stoppedOnV0373),
          sessionId,
        );
      } finally {
        db.close();
      }
      const reopened = new ClaudeHostStateStore(directory, store.bootId, {
        requireQueueConfirmation: serial,
      });
      for (const state of [reopened.peek(sessionId), reopened.read(sessionId)]) {
        expect(state).toMatchObject({ paused: serial, reason: serial ? "cancelled" : null });
        if (serial) expect(state?.userScheduleStopped).toBe(true);
        else expect(state).not.toHaveProperty("userScheduleStopped");
      }
      if (!serial) {
        const next = queued({ input: "Queued after upgrade" });
        reopened.update(sessionId, (state) => state.work.push(next));
        expect(dispatch(reopened, sessionId)).toEqual(next);
      }
    },
  );

  it.each([false, true] as const)(
    "clears the stop when deleting the last queued item (unconfirmed receipt: %s)",
    async (unconfirmed) => {
      const { store, sessionId } = await fixture();
      const item = queued();
      store.update(sessionId, (state) => state.work.push(item));
      store.stopUserSchedule(sessionId);
      expect(store.peek(sessionId)).toMatchObject({ paused: true, userScheduleStopped: true });
      store.update(sessionId, (state) => {
        state.work = [];
        if (unconfirmed) state.queueResumeRequired = true;
      });
      const state = store.peek(sessionId);
      expect(state).not.toHaveProperty("userScheduleStopped");
      expect(state?.paused).toBe(unconfirmed);
      expect(state?.reason).not.toBe("cancelled");
      const next = queued({ input: "Queued after removing the old input" });
      store.update(sessionId, (state) => state.work.push(next));
      if (unconfirmed) {
        expect(store.next(sessionId)).toBeNull();
        store.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      }
      expect(dispatch(store, sessionId)).toEqual(next);
    },
  );

  it("pauses a goal without leaving the empty queue stopped", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    store.stopUserSchedule(sessionId);
    expect(store.peek(sessionId)).toMatchObject({
      paused: false,
      reason: null,
      goal: { status: "paused", reason: "cancelled" },
    });
    expect(store.peek(sessionId)).not.toHaveProperty("userScheduleStopped");
  });

  it("does not leave a stop marker when only an automatic report remains", async () => {
    const { store, sessionId } = await fixture();
    const report = queued({ kind: "report", input: "A Worker finished" });
    const followup = queued({ input: "Queued after the stop" });
    store.update(sessionId, (state) => state.work.push(report));
    store.stopUserSchedule(sessionId);
    expect(store.read(sessionId).userScheduleStopped).toBeFalsy();

    store.update(sessionId, (state) => state.work.push(followup));
    expect(dispatch(store, sessionId)).toEqual(followup);
    store.complete(sessionId, followup.requestId, { success: true, usage: null });
    expect(dispatch(store, sessionId)).toEqual(report);
  });

  it("stops the user's queue and goal while continuing to deliver Worker reports", async () => {
    const { directory, store, sessionId } = await fixture();
    const own = queued({ input: "Queued text to keep", originRequestId: randomUUID() });
    const report = queued({ kind: "report", input: "A Worker finished" });
    store.update(sessionId, (state) => {
      state.goal = goal();
      state.work.push(own, report);
    });

    store.stopUserSchedule(sessionId);
    const reopened = new ClaudeHostStateStore(directory, randomUUID());
    expect(reopened.read(sessionId)).toMatchObject({
      goal: { status: "paused", reason: "cancelled" },
      work: [own, report],
      settledRequests: [],
    });
    expect(dispatch(reopened, sessionId)).toEqual(report);
    reopened.complete(sessionId, report.requestId, { success: true, usage: null });
    expect(reopened.next(sessionId)).toBeNull();
    expect(() => reopened.claim(sessionId, own.id, own.deviceId)).toThrow("schedule-paused");
    reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(dispatch(reopened, sessionId)).toEqual(own);
    reopened.complete(sessionId, own.requestId, { success: true, usage: null });
    expect(reopened.read(sessionId).goal?.status).toBe("paused");
    expect(reopened.next(sessionId)).toBeNull();
  });

  it("does not keep a queue stopped after the user resumes it on v0.37.2", async () => {
    const { directory, sessionId, store } = await fixture();
    const item = queued();
    store.update(sessionId, (state) => state.work.push(item));
    store.stopUserSchedule(sessionId);
    expect(store.peek(sessionId)).toMatchObject({ paused: true, userScheduleStopped: true });

    resumeQueueWithV0372(directory, sessionId);
    const reopened = new ClaudeHostStateStore(directory, randomUUID());
    expect(reopened.peek(sessionId)).not.toHaveProperty("userScheduleStopped");
    expect(reopened.read(sessionId)).not.toHaveProperty("userScheduleStopped");
    expect(projectClaudeQueue(reopened.read(sessionId))).toMatchObject({
      paused: false,
      reason: null,
      requiresResume: false,
    });
    expect(dispatch(reopened, sessionId)).toEqual(item);
  });

  it("preserves an explicit queue pause when stopping its user's automation", async () => {
    const { directory, store, sessionId } = await fixture();
    const user = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(user, report));
    store.pause(sessionId, "user-paused");
    store.stopUserSchedule(sessionId);

    const reopened = new ClaudeHostStateStore(directory, randomUUID());
    expect(reopened.read(sessionId)).toMatchObject({
      paused: true,
      reason: "user-paused",
      work: [user, report],
    });
    expect(reopened.next(sessionId)).toBeNull();
  });

  it("blocks repeated reports that offer no new evidence after three steps", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal();
    });
    for (let count = 0; count < 4; count++) {
      const work = dispatch(store, sessionId);
      store.report(sessionId, work.id, pendingReport(work.id, "continue"));
      store.complete(sessionId, work.requestId, {
        success: true,
        usage: { input_tokens: 0, output_tokens: 1 },
      });
    }
    expect(store.read(sessionId).goal).toMatchObject({
      status: "blocked",
      reason: "no-progress",
      noProgressCount: 3,
      tokensUsed: 4,
    });
    expect(store.next(sessionId)).toBeNull();
  });

  it("keeps a verified completed goal complete even when its final turn reaches the budget", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 10 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "complete"));
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(store.read(sessionId).goal).toMatchObject({ status: "completed", tokensUsed: 15 });
    expect(store.next(sessionId)).toBeNull();
  });

  it("rejects invalid native token accounting instead of manufacturing a zero budget charge", () => {
    expect(claudeTurnTokens({ input_tokens: 0, output_tokens: 0 })).toBe(0);
    expect(claudeTurnTokens(null)).toBeNull();
    expect(claudeTurnTokens({ input_tokens: 1 })).toBeNull();
    expect(claudeTurnTokens({ input_tokens: -1, output_tokens: 1 })).toBeNull();
    expect(
      claudeTurnTokens({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: "2" }),
    ).toBeNull();
    expect(
      claudeTurnTokens({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 }),
    ).toBeNull();
  });

  it.each(["succeeded", "cancelled"] as const)(
    "recovers a legacy %s usage gap and blocks bounded scheduling",
    async (status) => {
      const { store, sessionId } = await fixture();
      const legacyGoal = goal({ tokenBudget: 100, tokensUsed: 9 });
      const missing = queued({
        kind: "goal",
        status,
        goalGeneration: legacyGoal.generation,
        usage: null,
      });
      const pending = queued({ kind: "goal", goalGeneration: legacyGoal.generation });
      store.update(sessionId, (state) => {
        state.goal = legacyGoal;
        state.work.push(missing, pending);
      });
      expect(store.read(sessionId).goal).toMatchObject({
        usageIncomplete: true,
        missingUsageStepIds: [missing.id],
        tokensUsed: 9,
      });
      expect(() => store.claim(sessionId, pending.id, pending.deviceId)).toThrow(
        "usage-unavailable",
      );
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId).goal).toMatchObject({
        status: "paused",
        reason: "usage-unavailable",
        tokensUsed: 9,
      });
      store.update(sessionId, (state) => {
        state.goal!.generation = randomUUID();
        state.goal!.status = "active";
      });
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId).goal).toMatchObject({ usageIncomplete: true, tokensUsed: 9 });
    },
  );

  it("repairs a missing native usage record exactly once across a goal update without resuming or losing elapsed evidence", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 100 });
    });
    const work = dispatch(store, sessionId);
    store.report(sessionId, work.id, pendingReport(work.id, "continue"));
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    const missing = store.read(sessionId).goal!;
    store.update(sessionId, (state) => {
      state.goal!.generation = randomUUID();
      state.goal!.objective = "Updated objective";
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 15,
      usageIncomplete: false,
      missingUsageStepIds: [],
      elapsedMs: missing.elapsedMs,
      status: "paused",
      reason: "usage-reconciled-requires-resume",
    });
    store.complete(sessionId, work.requestId, {
      success: true,
      usage: { input_tokens: 1000, output_tokens: 500 },
    });
    expect(store.read(sessionId).goal?.tokensUsed).toBe(15);
    expect(store.next(sessionId)).toBeNull();
  });

  it("keeps cancelled turn consumption unknown until its actual native usage is available", async () => {
    const { store, sessionId } = await fixture();
    store.update(sessionId, (state) => {
      state.goal = goal({ tokenBudget: 100 });
    });
    const work = dispatch(store, sessionId);
    store.complete(sessionId, work.requestId, { success: false, usage: null, cancelled: true });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 0,
      usageIncomplete: true,
      missingUsageStepIds: [work.id],
    });
    store.complete(sessionId, work.requestId, {
      success: false,
      usage: { input_tokens: 7, output_tokens: 3 },
      cancelled: true,
    });
    expect(store.read(sessionId).goal).toMatchObject({
      tokensUsed: 10,
      usageIncomplete: false,
      status: "paused",
    });
    expect(store.read(sessionId).work.find((item) => item.id === work.id)?.status).toBe(
      "cancelled",
    );
  });
});

describe("Claude queue upgrade", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const oneDay = 24 * 60 * 60 * 1_000;
  const ago = (ms: number) => new Date(now - ms).toISOString();

  function previousRelease(directory: string, sessionId: string) {
    changeSavedHostState(directory, sessionId, (state) => {
      delete state.queueUpgradeChecked;
    });
  }

  it("keeps only stale or untrustworthy user items paused and dispatches eligible work in order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const { directory, sessionId, store } = await fixture();
      const stale = queued({ createdAt: ago(oneDay) });
      const recent = queued({ createdAt: ago(oneDay - 1) });
      const missing = queued();
      const later = queued({ createdAt: ago(30_000) });
      const invalid = queued({ createdAt: "not-a-timestamp" });
      const future = queued({ createdAt: ago(-1) });
      const report = queued({ kind: "report", createdAt: ago(oneDay * 7) });
      store.update(sessionId, (state) => {
        state.work.push(stale, recent, missing, later, invalid, future, report);
      });
      store.pause(sessionId, "turn-failed");
      previousRelease(directory, sessionId);
      changeSavedHostState(directory, sessionId, (state) => {
        delete (state.work.find((item) => item.id === missing.id) as Partial<ClaudeHostWork>)
          .createdAt;
      });

      const reopened = new ClaudeHostStateStore(directory, randomUUID());
      expect(reopened.recoverObservedPause(sessionId)).toBe(true);
      expect(projectClaudeQueue(reopened.read(sessionId))).toMatchObject({
        paused: true,
        reason: "cancelled",
        requiresResume: true,
      });
      expect(() => reopened.claim(sessionId, stale.id, stale.deviceId)).toThrow("schedule-paused");
      for (const eligible of [recent, later, report]) {
        expect(dispatch(reopened, sessionId)).toEqual(eligible);
        reopened.complete(sessionId, eligible.requestId, { success: true, usage: null });
      }
      expect(reopened.next(sessionId)).toBeNull();

      // The same re-open also checks that the old Resume action releases item holds.
      resumeQueueWithV0372(directory, sessionId);
      const reupgraded = new ClaudeHostStateStore(directory, randomUUID());
      expect(reupgraded.peek(sessionId)).not.toMatchObject({ paused: true });
      for (const held of [stale, missing, invalid, future]) {
        expect(dispatch(reupgraded, sessionId).id).toBe(held.id);
        reupgraded.complete(sessionId, held.requestId, { success: true, usage: null });
      }
      expect(reupgraded.next(sessionId)).toBeNull();

      // A queue item written after migration is no longer subject to the upgrade rule.
      const subsequent = queued({ createdAt: ago(oneDay * 2) });
      reupgraded.update(sessionId, (state) => state.work.push(subsequent));
      reupgraded.pause(sessionId, "turn-failed");
      const restarted = new ClaudeHostStateStore(directory, randomUUID());
      expect(restarted.recoverObservedPause(sessionId)).toBe(true);
      expect(projectClaudeQueue(restarted.read(sessionId))).toMatchObject({
        paused: false,
        requiresResume: false,
      });
      expect(dispatch(restarted, sessionId)).toEqual(subsequent);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a recent queue automatically when upgrading from a restart confirmation pause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const { directory, sessionId, store } = await fixture();
      const item = queued({ createdAt: ago(oneDay - 1) });
      store.update(sessionId, (state) => state.work.push(item));
      store.pause(sessionId, "restart-confirmation-required");
      previousRelease(directory, sessionId);

      const reopened = new ClaudeHostStateStore(directory, randomUUID());
      expect(projectClaudeQueue(reopened.read(sessionId))).toMatchObject({
        paused: false,
        reason: null,
        requiresResume: false,
      });
      expect(dispatch(reopened, sessionId)).toEqual(item);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["user-paused", "scheduled-input-unconfirmed"])(
    "preserves a %s guard through upgrade",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      try {
        const { directory, sessionId, store } = await fixture();
        const item = queued({ createdAt: ago(oneDay * 2) });
        const report = queued({ kind: "report" });
        store.update(sessionId, (state) => state.work.push(item, report));
        store.pause(sessionId, reason);
        previousRelease(directory, sessionId);

        const reopened = new ClaudeHostStateStore(directory, randomUUID());
        expect(reopened.recoverObservedPause(sessionId)).toBe(false);
        expect(reopened.read(sessionId)).toMatchObject({
          paused: true,
          reason,
          work: [item, report],
        });
        expect(reopened.next(sessionId)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("Claude scheduler pause recovery", () => {
  const automaticReasons = [
    "scheduled-outcome-unknown",
    "scheduled-dispatch-unconfirmed",
    "authorization-or-prepare-failed",
  ];
  function originalReceipt(
    directory: string,
    sessionId: string,
    { requestId, deviceId }: ClaudeHostWork,
  ) {
    return claimManagedCommand(directory, requestId, sessionId, requestId, deviceId, {
      operation: "send",
      executionMode: "claude-managed",
    });
  }
  const identity = ({ id, requestId, deviceId }: ClaudeHostWork) => ({
    itemId: id,
    requestId,
    deviceId,
  });

  it.each(automaticReasons)("lifts the stale %s pause on startup", async (reason) => {
    const { directory, sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(report));
    store.pause(sessionId, reason);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toEqual(report);
    const recovered = restarted.read(sessionId);
    expect(recovered).toMatchObject({ paused: false, reason: null, work: [report] });
    expect(restarted.read(sessionId).revision).toBe(recovered.revision);
  });

  it.each([
    ["user-paused", "user-paused"],
    ["authorization-revoked", "authorization-revoked"],
    ["resume-confirmation-required", "user-paused"],
  ])("retains the pause from %s across startup", async (original, reason) => {
    const { directory, sessionId, store } = await fixture();
    store.update(sessionId, (state) => state.work.push(queued()));
    store.pause(sessionId, original);
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.next(sessionId)).toBeNull();
    expect(restarted.read(sessionId)).toMatchObject({ paused: true, reason });
  });

  it("holds a stale scheduler pause until the backend finishes every unsettled receipt", async () => {
    const { directory, sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    const other = queued();
    store.update(sessionId, (state) => state.work.push(report));
    originalReceipt(directory, sessionId, other);
    dispatchManagedCommand(directory, other.requestId);
    store.pause(sessionId, "scheduled-outcome-unknown");
    expect(store.next(sessionId)).toBeNull();
    finishManagedCommand(directory, other.requestId, {
      accepted: true,
      controlOutcome: "accepted",
    });
    expect(store.next(sessionId)).toEqual(report);
  });

  it.each([
    "owner-opened-elsewhere",
    "released",
    "goal-report-close-failed",
    "control-outcome-unconfirmed",
    "turn-failed",
  ])(
    "recovers %s only after outstanding receipts settle and the owner is verified",
    async (reason) => {
      const { directory, sessionId, store } = await fixture();
      const report = queued({ kind: "report" });
      const pendingReceipt = queued();
      store.update(sessionId, (state) => state.work.push(report));
      store.pause(sessionId, reason);
      originalReceipt(directory, sessionId, pendingReceipt);
      dispatchManagedCommand(directory, pendingReceipt.requestId);
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.next(sessionId)).toBeNull();
      finishManagedCommand(directory, pendingReceipt.requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });

      // The caller has now verified that the session is still owned on this host.
      expect(store.recoverObservedPause(sessionId)).toBe(true);
      expect(store.next(sessionId)).toEqual(report);
      const recovered = store.read(sessionId);
      expect(recovered).toMatchObject({ paused: false, reason: null, work: [report] });
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.read(sessionId).revision).toBe(recovered.revision);
    },
  );

  it.each(["user-paused", "authorization-revoked"])(
    "does not clear %s after the owner is verified",
    async (reason) => {
      const { sessionId, store } = await fixture();
      const report = queued({ kind: "report" });
      store.update(sessionId, (state) => state.work.push(report));
      store.pause(sessionId, reason);
      expect(store.recoverObservedPause(sessionId)).toBe(false);
      expect(store.next(sessionId)).toBeNull();
      expect(store.read(sessionId)).toMatchObject({ paused: true, reason, work: [report] });
    },
  );

  it("keeps the retired unknown dispatch guard after clearing a stale ownership pause", async () => {
    const { directory, sessionId, store } = await fixture();
    const uncertain = queued();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(uncertain, report));
    originalReceipt(directory, sessionId, uncertain);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, uncertain.requestId);
    expect(store.recoverScheduleDispatch(sessionId, identity(uncertain))).toBe("unknown");
    finishManagedCommand(directory, uncertain.requestId, {
      accepted: true,
      controlOutcome: "accepted",
    });
    store.pause(sessionId, "owner-opened-elsewhere");
    store.retireScheduleDispatchAfterReconcile(sessionId);
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "owner-opened-elsewhere",
      queueResumeRequired: true,
    });

    expect(claudeScheduleView(store.read(sessionId))).toMatchObject({ paused: true });
    expect(store.recoverObservedPause(sessionId)).toBe(true);
    expect(store.next(sessionId)).toBeNull();
    expect(claudeScheduleView(store.read(sessionId))).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
    });
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      queueResumeRequired: true,
      work: [
        { requestId: uncertain.requestId, status: "cancelled", outcomeUnconfirmed: true },
        report,
      ],
    });
    store.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(store.next(sessionId)).toEqual(report);
  });

  it.each([true, false])(
    "keeps a standalone Claude report separate and verifies its source at commit (current %s)",
    async (current) => {
      const { directory, sessionId, store } = await fixture();
      const earlier = randomUUID();
      const reportId = randomUUID();
      const requestId = randomUUID();
      const deviceId = "device-a";
      store.addReport(sessionId, deviceId, "Earlier report", earlier);
      const before = store.read(sessionId);
      let sourceChecks = 0;
      const submit = () =>
        store.addReport(
          sessionId,
          deviceId,
          "Standalone report",
          reportId,
          { standalone: true, requestId },
          () => {
            if (++sourceChecks === 2 && !current)
              throw new Error("report source no longer current");
          },
        );
      if (!current) {
        expect(submit).toThrow("report source no longer current");
        expect(store.read(sessionId)).toEqual(before);
        expect(readHostCommand(directory, requestId)).toBeUndefined();
        return;
      }
      expect(submit()).toBe(false);
      const queue = store.read(sessionId).work;
      expect(queue).toMatchObject([
        { input: "Earlier report", workerReportIds: [earlier] },
        { input: "Standalone report", workerReportIds: [reportId] },
      ]);
      expect(queue[1]?.id).not.toBe(queue[0]?.id);
      expect(queue[1]?.requestId).not.toBe(queue[0]?.requestId);
      expect(queue[1]?.independentReport).toBeUndefined();
      expect(readHostCommand(directory, requestId)).toMatchObject({
        request_id: requestId,
        session_id: sessionId,
        device_id: deviceId,
        phase: "resolved",
      });
      expect(sourceChecks).toBe(2);
    },
  );

  it("keeps a briefing independent and only withdraws the verified pending batch", async () => {
    const { sessionId, store } = await fixture();
    const earlier = randomUUID();
    const briefing = randomUUID();
    const later = randomUUID();
    const alias = randomUUID();
    const derived = randomUUID();
    expect(store.addReport(sessionId, "device-a", "Earlier", earlier)).toBe(false);
    expect(
      store.addReport(sessionId, "device-a", "Briefing", briefing, {
        independent: true,
        requestId: derived,
      }),
    ).toBe(false);
    expect(store.addReport(sessionId, "device-a", "Later", later)).toBe(false);
    const beforeMerge = store.transferQueuedReports(sessionId)[2]!;
    expect(store.addReport(sessionId, "device-a", "Alias", alias)).toBe(true);
    const batches = store.transferQueuedReports(sessionId);
    expect(batches.map(({ text, independent }) => [text, independent === true])).toEqual([
      ["Earlier", false],
      ["Briefing", true],
      ["Later\n\nAlias", false],
    ]);
    expect(store.checkTransferredReport(sessionId, later, later, true, beforeMerge)).toBe(
      "unknown",
    );
    const merged = batches[2]!;
    expect(store.checkTransferredReport(sessionId, later, later, false, merged)).toBe(
      "withdrawable",
    );
    expect(store.checkTransferredReport(sessionId, later, later, true, merged)).toBe("clear");
    expect(store.checkTransferredReport(sessionId, later, later, false, merged)).toBe("clear");
    expect(store.transferQueuedReports(sessionId)).toEqual(batches.slice(0, 2));
  });

  it("continues after a previously unknown report is proved delivered without sending it again", async () => {
    const { directory, sessionId, store } = await fixture();
    const first = queued({ kind: "report" });
    const later = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(first, later));
    originalReceipt(directory, sessionId, first);
    expect(dispatch(store, sessionId)).toEqual(first);
    dispatchManagedCommand(directory, first.requestId);
    store.complete(sessionId, first.requestId, { success: false, usage: null, unknown: true });
    store.pause(sessionId, "control-outcome-unconfirmed");
    expect(store.next(sessionId)).toBeNull();
    expect(store.recoverObservedPause(sessionId)).toBe(false);

    finishManagedCommand(directory, first.requestId, {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
    });
    // Re-reading the resolved receipt can settle the report without restarting the writer.
    expect(store.read(sessionId).work[0]).toMatchObject({
      requestId: first.requestId,
      status: "succeeded",
    });
    store.recoverObservedPause(sessionId);
    expect(store.next(sessionId)).toEqual(later);
    expect(store.read(sessionId)).toMatchObject({ paused: false, reason: null });
  });

  it("releases only the matching claim when there is no receipt", async () => {
    const { sessionId, store } = await fixture();
    const report = queued({ kind: "report" });
    store.update(sessionId, (state) => state.work.push(report));
    store.claim(sessionId, report.id, report.deviceId);
    expect(
      store.recoverScheduleDispatch(sessionId, { ...identity(report), deviceId: "other" }),
    ).toBe("unknown");
    expect(store.next(sessionId)).toBeNull();

    expect(store.recoverScheduleDispatch(sessionId, identity(report))).toBe("not-dispatched");
    expect(store.next(sessionId)).toEqual(report);
  });

  it.each(["prepared", "resolved"])(
    "retains a %s undispatched receipt and retries the same item with a new attempt",
    async (phase) => {
      const { directory, sessionId, store } = await fixture();
      const reportId = randomUUID();
      const text = "Synthetic report";
      const part = {
        kind: "turn-ended" as const,
        agent: "codex" as const,
        workerSessionId: "worker-id",
        workerName: "Worker",
        occurredAt: "2026-11-28T12:00:00.000Z",
        requiresUser: false,
      };
      rememberWorkerReport(directory, sessionId, { reportId, text, parts: [{ text, meta: part }] });
      store.addReport(sessionId, "device-a", text, reportId);
      const report = store.next(sessionId)!;
      store.claim(sessionId, report.id, report.deviceId);
      originalReceipt(directory, sessionId, report);
      if (phase === "resolved")
        finishManagedCommand(directory, report.requestId, {
          accepted: false,
          controlOutcome: "not-dispatched",
        });

      expect(store.recoverScheduleDispatch(sessionId, identity(report))).toBe("not-dispatched");
      const next = store.next(sessionId)!;
      expect(next).toMatchObject({ id: report.id, input: text, status: "pending" });
      expect(next.requestId).not.toBe(report.requestId);
      expect(replayManagedCommand(directory, report.requestId, report.requestId)).toMatchObject({
        controlOutcome: "not-dispatched",
      });
      expect(
        projectWorkerReports(directory, sessionId, {
          kind: "user-message",
          id: next.requestId,
          content: text,
        }),
      ).toMatchObject({ worker_reports: { reportId, parts: [part] } });
    },
  );

  it("keeps a genuinely unknown dispatch paused and never retries it after no-owner reconciliation", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued({ originRequestId: randomUUID() });
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    // A crash can occur after the queue marks the write but before the command receipt is written.
    dispatch(store, sessionId);
    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    const paused = restarted.read(sessionId);
    expect(paused).toMatchObject({ paused: false });
    expect(scheduleRequiresReconcile(paused)).toBe(true);
    expect(restarted.next(sessionId)).toBeNull();

    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    expect(restarted.next(sessionId)).toBeNull();
    expect(restarted.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      settledRequests: [work.originRequestId],
      work: [{ id: work.id, status: "cancelled", input: "", outcomeUnconfirmed: true }, later],
    });
    restarted.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    expect(restarted.next(sessionId)).toEqual(later);
  });

  it("requeues a proved undispatched attempt after explicit reconciliation", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued({ originRequestId: randomUUID() });
    store.update(sessionId, (state) => state.work.push(work));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    store.pause(sessionId, "user-paused");

    // The previous runtime persisted the work's dispatch mark, then stopped before
    // changing the receipt from prepared. Only a confirmed dead writer may retire it.
    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    expect(restarted.read(sessionId).work[0]!.status).toBe("unknown");
    expect(restarted.unknownScheduleRequestIds(sessionId)).toEqual(new Set([work.requestId]));
    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    expect(restarted.read(sessionId).work[0]!.status).toBe("unknown");

    finishManagedCommand(directory, work.requestId, {
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    restarted.retireScheduleDispatchAfterReconcile(sessionId);
    const recovered = restarted.read(sessionId);
    expect(recovered.paused).toBe(true);
    expect(recovered.reason).toBe("user-paused");
    expect(recovered.settledRequests).toEqual([]);
    expect(recovered.work[0]).toMatchObject({
      id: work.id,
      originRequestId: work.originRequestId,
      input: work.input,
      status: "pending",
    });
    expect(recovered.work[0]!.requestId).not.toBe(work.requestId);
  });

  it.each(["dispatched", "unknown"])(
    "keeps a user message stopped after a %s attempt is confirmed not dispatched",
    async (status) => {
      const { directory, sessionId, store } = await fixture();
      const work = queued();
      store.update(sessionId, (state) => state.work.push(work));
      originalReceipt(directory, sessionId, work);
      dispatchManagedCommand(directory, work.requestId);
      dispatch(store, sessionId);
      if (status === "unknown")
        expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
      expect(store.read(sessionId).work[0]?.status).toBe(status);

      store.stopUserSchedule(sessionId);
      const restarted = new ClaudeHostStateStore(directory, randomUUID());
      finishManagedCommand(directory, work.requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
      });
      expect(restarted.recoverScheduleDispatch(sessionId, identity(work))).toBe("not-dispatched");
      expect(restarted.read(sessionId).work[0]).toMatchObject({ id: work.id, status: "pending" });
      expect(restarted.next(sessionId)).toBeNull();

      restarted.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      expect(restarted.next(sessionId)).toMatchObject({ id: work.id, input: work.input });
    },
  );

  it.each([
    "bare",
    "delivered",
    "completed",
    "completed-receipt",
    "observed-receipt",
    "reconciled-receipt",
  ])("distinguishes acceptance from actual delivery after the writer exits (%s)", async (proof) => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    const receipt = {
      accepted: true,
      controlOutcome: "accepted",
      completed: proof === "completed-receipt",
      ...(proof === "observed-receipt" && { completionObserved: true }),
      ...(proof === "reconciled-receipt" && { reconciled: true }),
    };
    finishManagedCommand(directory, work.requestId, receipt);

    const restarted = new ClaudeHostStateStore(directory, randomUUID());
    if (proof === "bare") {
      expect(store.unknownScheduleRequestIds(sessionId)).toEqual(new Set());
      expect(restarted.unknownScheduleRequestIds(sessionId)).toEqual(new Set([work.requestId]));
      expect(restarted.peek(sessionId)).toMatchObject({
        bootId: store.bootId,
        work: [{ requestId: work.requestId, status: "dispatched" }, later],
      });
      restarted.retireScheduleDispatchAfterReconcile(
        sessionId,
        [],
        new Set([later.requestId]),
        true,
      );
      expect(restarted.read(sessionId)).toMatchObject({
        paused: false,
        work: [
          { id: work.id, requestId: work.requestId, status: "unknown", input: work.input },
          later,
        ],
      });
      expect(restarted.next(sessionId)).toBeNull();
    }
    restarted.retireScheduleDispatchAfterReconcile(
      sessionId,
      proof === "completed" ? [work.requestId] : [],
      new Set([proof === "delivered" ? work.requestId : later.requestId]),
      proof !== "bare",
    );
    if (proof === "bare") {
      expect(restarted.next(sessionId)).toBeNull();
      expect(restarted.read(sessionId)).toMatchObject({
        paused: true,
        reason: "scheduled-input-unconfirmed",
        work: [
          {
            id: work.id,
            requestId: work.requestId,
            status: "cancelled",
            input: "",
            outcomeUnconfirmed: true,
          },
          later,
        ],
      });
      restarted.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
    } else {
      expect(restarted.read(sessionId)).toMatchObject({
        paused: false,
        work: [{ id: work.id, requestId: work.requestId, status: "succeeded", input: "" }, later],
      });
    }
    expect(restarted.next(sessionId)).toEqual(later);
    expect(replayManagedCommand(directory, work.requestId, work.requestId)).toEqual(receipt);
  });

  it.each([
    ["retirement first", false, false],
    ["quota first", true, false],
    ["explicit recovery before quota reset", true, true],
  ])(
    "releases an inconclusive queue item and quota independently (%s)",
    async (_, quotaFirst, userFirst) => {
      const { directory, sessionId, store } = await fixture();
      const work = queued();
      const later = queued();
      store.update(sessionId, (state) => state.work.push(work, later));
      originalReceipt(directory, sessionId, work);
      dispatch(store, sessionId);
      dispatchManagedCommand(directory, work.requestId);
      expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
      const receipt = { accepted: true, controlOutcome: "accepted" };
      finishManagedCommand(directory, work.requestId, receipt);

      const applyQuota = () =>
        store.complete(sessionId, randomUUID(), {
          success: false,
          usage: null,
          deviceId: work.deviceId,
          usageLimit: {
            kind: "five-hour",
            scope: null,
            message: "Synthetic rate limit",
            resetsAt: Date.now() + 60_000,
          },
        });
      if (quotaFirst) applyQuota();
      store.retireScheduleDispatchAfterReconcile(sessionId);
      if (!quotaFirst) applyQuota();

      // Reopen the persisted ledger while retaining the boot that armed automatic quota recovery.
      const reopened = new ClaudeHostStateStore(directory, store.bootId);
      expect(reopened.read(sessionId)).toMatchObject({
        paused: true,
        reason: "usage-limit",
        queueResumeRequired: true,
        work: [{ id: work.id, status: "cancelled", outcomeUnconfirmed: true, input: "" }, later],
      });
      expect(reopened.scheduleCandidateIds()).toContain(sessionId);
      const due = reopened.read(sessionId).usageLimit!.continueAt!;
      expect(reopened.next(sessionId)).toBeNull();
      const resume = () => reopened.update(sessionId, (state) => resumeClaudeScheduleQueue(state));
      if (userFirst) {
        resume();
        resume();
        expect(reopened.read(sessionId)).toMatchObject({ paused: true, reason: "usage-limit" });
        expect(reopened.next(sessionId)).toBeNull();
      }

      expect(reopened.continueAfterLimit(sessionId, "Synthetic continue", due)).toBe("continued");
      if (!userFirst) {
        expect(reopened.read(sessionId)).toMatchObject({
          paused: true,
          reason: "scheduled-input-unconfirmed",
          usageLimit: { continueAt: null, autoContinues: 0 },
        });
        expect(reopened.next(sessionId)).toBeNull();
        resume();
      }
      expect(reopened.read(sessionId).queueResumeRequired).toBeUndefined();
      expect(dispatch(reopened, sessionId)).toEqual(later);
      reopened.complete(sessionId, later.requestId, { success: true, usage: null });
      expect(reopened.next(sessionId)).toBeNull();
      expect(replayManagedCommand(directory, work.requestId, work.requestId)).toEqual(receipt);
    },
  );

  it.each([false, true])(
    "keeps the pause after retiring an unknown item with the applicable guard (queued: %s)",
    async (hasPending) => {
      const { sessionId, store } = await fixture();
      const work = queued();
      const pending = hasPending ? [queued()] : [];
      store.update(sessionId, (state) => state.work.push(work, ...pending));
      dispatch(store, sessionId);
      store.pause(sessionId, "user-paused");
      expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
      expect(scheduleRequiresReconcile(store.read(sessionId))).toBe(true);

      store.retireScheduleDispatchAfterReconcile(sessionId);
      const reconciled = store.read(sessionId);
      expect(reconciled).toMatchObject({
        paused: true,
        reason: hasPending ? "user-paused" : "scheduled-input-unconfirmed",
        queueResumeRequired: true,
        work: [{ id: work.id, status: "cancelled" }, ...pending],
      });
      expect(scheduleRequiresReconcile(reconciled)).toBe(false);
      expect(store.next(sessionId)).toBeNull();
    },
  );

  it("automatically retires a scheduler item after the original receipt is resolved as orphaned", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("unknown");
    finishManagedCommand(directory, work.requestId, {
      accepted: false,
      controlOutcome: "unknown",
      recovery: "orphaned-claude-command",
    });

    expect(store.next(sessionId)).toBeNull();
    expect(store.read(sessionId)).toMatchObject({
      paused: true,
      reason: "scheduled-input-unconfirmed",
      work: [{ id: work.id, status: "cancelled", outcomeUnconfirmed: true }, later],
    });
    expect(replayManagedCommand(directory, work.requestId, work.requestId)).toMatchObject({
      controlOutcome: "unknown",
    });
  });

  it("recognizes an accepted dispatch without pausing its running turn", async () => {
    const { directory, sessionId, store } = await fixture();
    const work = queued();
    const later = queued();
    store.update(sessionId, (state) => state.work.push(work, later));
    originalReceipt(directory, sessionId, work);
    dispatch(store, sessionId);
    dispatchManagedCommand(directory, work.requestId);
    finishManagedCommand(directory, work.requestId, { accepted: true, controlOutcome: "accepted" });

    expect(store.recoverScheduleDispatch(sessionId, identity(work))).toBe("dispatched");
    expect(store.read(sessionId)).toMatchObject({
      paused: false,
      work: [{ id: work.id, status: "dispatched" }, later],
    });
    expect(store.next(sessionId)).toBeNull();
    store.complete(sessionId, work.requestId, { success: true, usage: null });
    expect(store.next(sessionId)).toEqual(later);
  });
});
