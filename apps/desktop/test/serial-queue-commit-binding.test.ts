// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  beginManagedLedgerWrite,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  controlReceiptFingerprint,
  stableJson,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import { readQueuePrivateEvidence } from "../../../packages/backend/src/sessions/queue-private-evidence";
import { readQueueSchedulePermitConsumption } from "../../../packages/backend/src/sessions/queue-schedule-commit";
import { personalSendAdmission } from "../../../packages/backend/src/sessions/queue-personal-send";
import {
  beginQueueStoreCommit,
  queueCommandIntent,
  type QueueStoreIntent,
} from "../../../packages/backend/src/sessions/queue-store-commit";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import {
  acceptScheduledFixture,
  persistScheduledClaimFixture,
} from "./fixtures/persist-scheduled-claim";

const sessionId = "indexed-session";
const workspaceId = "workspace";
const nativeId = "native";
const deviceId = "device-a";
const runtimeBootId = "boot";
const expectedRevision = 4;
const executionMode = "antigravity-acp-managed";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agentkib-queue-commit-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const queue = new SerialSessionQueue(
    root,
    runtimeBootId,
    () => ({ agent: "antigravity", workspaceId, nativeId }),
    async () => ({
      sessionId,
      status: "idle",
      workspaceId,
      revision: expectedRevision,
      runtimeBootId,
      sendEnabled: true,
    }),
  );
  const scope = queue.scope(sessionId)!;
  const request = (operation: string, requestId = randomUUID()) => ({
    operation,
    requestId,
    sessionId,
    deviceId,
    expectedRevision,
    runtimeBootId,
    experimentalEnabled: true as const,
  });
  const add = async (text: string) =>
    expect(await queue.control({ ...request("queue-add"), text })).toMatchObject({
      accepted: true,
    });
  await add("First");
  return { root, queue, scope, request, add };
}

async function realDispatchFixture(failCommit: boolean) {
  const root = mkdtempSync(join(tmpdir(), "agentkib-real-dispatch-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let database: ReturnType<typeof openManagedLedger>;
  const queue = new SerialSessionQueue(
    root,
    runtimeBootId,
    () => ({ agent: "antigravity", workspaceId, nativeId }),
    async () => ({
      sessionId,
      status: "idle",
      workspaceId,
      revision: expectedRevision,
      runtimeBootId,
      sendEnabled: true,
    }),
    async (request, before) => {
      if (failCommit) {
        database = openManagedLedger(root)!;
        const key = queue.scope(sessionId)!.key;
        database.exec(`CREATE TABLE IF NOT EXISTS schedule_commit_root (id INTEGER PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS deferred_schedule_failure (id INTEGER PRIMARY KEY REFERENCES schedule_commit_root(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER schedule_commit_failure AFTER UPDATE OF record ON claude_host_states
          WHEN NEW.session_id='${key}' AND json_extract(NEW.record, '$.work[0].status')='dispatched'
          BEGIN INSERT INTO deferred_schedule_failure(id) VALUES(1); END;`);
      }
      return acceptScheduledFixture(
        root,
        request as any,
        workspaceId,
        executionMode,
        before,
        () => {},
      );
    },
  );
  await queue.control({
    operation: "queue-add",
    requestId: randomUUID(),
    sessionId,
    deviceId,
    runtimeBootId,
    expectedRevision,
    experimentalEnabled: true,
    text: "First",
  });
  return { root, queue, close: () => database?.close() };
}

it.each(
  (["queue-add", "send"] as const).flatMap((operation) =>
    (["rewrite input", "rewrite fingerprint", "erase revision", "reverted receipt"] as const).map(
      (fault) => [operation, fault] as const,
    ),
  ),
)("binds %s admission to its persisted input and receipt (%s)", async (operation, fault) => {
  const { root, queue, scope, request } = await fixture();
  const store = queue.stateStore;
  const value = { ...request(operation), text: "Next" };
  const fingerprint = controlReceiptFingerprint(stableJson(value));
  const intent: QueueStoreIntent | undefined =
    operation === "send"
      ? {
          action: "admit",
          requestId: value.requestId,
          scope,
          send: personalSendAdmission(value, fingerprint, workspaceId, executionMode),
        }
      : queueCommandIntent(scope, { ...value, serialQueueTarget: scope.key });
  const ack =
    operation === "send"
      ? await queue.tryQueueAcpSend({ ...value, operation }, fingerprint)
      : await queue.control(value);
  expect(ack).toMatchObject({ accepted: true });
  const admitted = store.peek(scope.key)!.work.at(-1)!;
  seedSerialQueueFixture(store, scope.key, (state) => {
    state.work.pop();
  });
  const database = openManagedLedger(root)!;
  const readReceipt = () =>
    database.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(value.requestId);
  const originalReceipt = readReceipt();
  const originalState = store.peek(scope.key)!;
  try {
    beginManagedLedgerWrite(database);
    const record = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(scope.key)!.record as string;
    const state = JSON.parse(record) as typeof originalState;
    const change = beginQueueStoreCommit(database, scope.key, record, state);
    const next = structuredClone(admitted);
    state.work.push(next);
    state.revision++;
    if (fault === "rewrite input") {
      next.input = "Revised";
      expect(() => change.stage(state, intent)).toThrow("control-outcome-unconfirmed");
    } else {
      change.stage(state, intent);
      if (fault === "reverted receipt") database.exec("SAVEPOINT reverted_receipt");
      const sql =
        fault === "rewrite fingerprint"
          ? "UPDATE managed_commands SET fingerprint='other' WHERE request_id=?"
          : "UPDATE managed_commands SET evidence=json_remove(evidence, '$.expectedRevision') WHERE request_id=?";
      database.prepare(sql).run(value.requestId);
      if (fault === "reverted receipt") {
        database.exec("ROLLBACK TO reverted_receipt; RELEASE reverted_receipt");
        next.input = "Outside the staged serialization";
        expect(change.commit()).toBe(true);
        database.exec("COMMIT");
      } else expect(change.commit).toThrow("control-outcome-unconfirmed");
    }
    if (database.isTransaction) database.exec("ROLLBACK");
    expect(readReceipt()).toEqual(originalReceipt);
    const stored = store.peek(scope.key)!;
    if (fault === "reverted receipt") {
      expect(stored.work).toEqual([...originalState.work, admitted]);
      expect(stored.revision).toBe(originalState.revision + 1);
      expect(
        readQueuePrivateEvidence(database, stored.work[1]!, { ...scope, executionMode }).status,
      ).toBe("verified");
    } else expect(stored).toEqual(originalState);
  } finally {
    database.close();
  }
});

it("retains a prepared permit when the root commit fails at COMMIT", async () => {
  const { root, queue, scope, request } = await fixture();
  const store = queue.stateStore;
  const [item] = store.peek(scope.key)!.work;
  if (!item) throw new Error("missing queue item");
  const [listed] = await queue.scheduleList();
  const fields = {
    sessionId,
    requestId: item.requestId,
    deviceId: item.deviceId,
    runtimeBootId,
    expectedRevision: listed!.revision,
    itemId: item.id,
  };
  const ticket = await queue.schedule({ operation: "schedule-prepare", ...fields });
  const beforeDispatchConsumption = readQueueSchedulePermitConsumption(item.requestId);
  const database = openManagedLedger(root)!;
  database.exec(`CREATE TABLE IF NOT EXISTS schedule_commit_root (id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS deferred_schedule_failure (id INTEGER PRIMARY KEY REFERENCES schedule_commit_root(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER schedule_commit_failure AFTER UPDATE OF record ON claude_host_states
    WHEN NEW.session_id='${scope.key}' AND json_extract(NEW.record, '$.work[0].status')='dispatched'
    BEGIN INSERT INTO deferred_schedule_failure(id) VALUES(1); END;`);
  try {
    const dispatch = queue.schedule({
      operation: "schedule-dispatch",
      ...fields,
      permitId: ticket.permitId,
    });
    await expect(dispatch).resolves.toMatchObject({ accepted: false });
  } finally {
    database.exec(
      "DROP TRIGGER IF EXISTS schedule_commit_failure; DROP TABLE IF EXISTS deferred_schedule_failure; DROP TABLE IF EXISTS schedule_commit_root;",
    );
    database.close();
  }
  expect(store.peek(scope.key)?.work[0]).toMatchObject({ id: item.id, status: "unknown" });
  expect(readQueueSchedulePermitConsumption(item.requestId)).toBe(beforeDispatchConsumption);
  expect(store.peek(scope.key)?.work[0]).toMatchObject({ id: item.id, status: "unknown" });
});

it("uses the real provider path and retains the permit when COMMIT fails", async () => {
  const f = await realDispatchFixture(true);
  const [listed] = await f.queue.scheduleList();
  const item = listed!.next!;
  const fields = {
    sessionId,
    requestId: item.requestId,
    deviceId: item.deviceId,
    runtimeBootId,
    expectedRevision: listed!.revision,
    itemId: item.itemId,
  };
  const ticket = await f.queue.schedule({ operation: "schedule-prepare", ...fields });
  const before = readQueueSchedulePermitConsumption(item.requestId);
  await expect(
    f.queue.schedule({ operation: "schedule-dispatch", ...fields, permitId: ticket.permitId }),
  ).resolves.toMatchObject({ accepted: false });
  expect(readQueueSchedulePermitConsumption(item.requestId)).toBe(before);
  f.close();
});

it("consumes a schedule permit exactly once after a successful root commit", async () => {
  const { queue, scope } = await fixture();
  const [item] = queue.stateStore.peek(scope.key)!.work;
  const [listed] = await queue.scheduleList();
  if (!item || !listed) throw new Error("missing schedule fixture");
  const fields = {
    sessionId,
    requestId: item.requestId,
    deviceId: item.deviceId,
    runtimeBootId,
    expectedRevision: listed.revision,
    itemId: item.id,
  };
  const ticket = await queue.schedule({ operation: "schedule-prepare", ...fields });
  const beforeDispatchConsumption = readQueueSchedulePermitConsumption(item.requestId);
  await expect(
    queue.schedule({ operation: "schedule-dispatch", ...fields, permitId: ticket.permitId }),
  ).resolves.toMatchObject({ accepted: false });
  expect(readQueueSchedulePermitConsumption(item.requestId)).toBe(beforeDispatchConsumption);
});

it("requires a serial managed receipt to retain its physical queue owner", async () => {
  const { root, queue, scope } = await fixture();
  const item = queue.stateStore.peek(scope.key)!.work[0]!;
  const evidence = {
    operation: "send",
    workspaceId,
    executionMode,
    runtimeBootId,
    expectedRevision,
    serialQueueBound: true,
  };
  persistScheduledClaimFixture(root, item.requestId, sessionId, "f".repeat(64), deviceId, evidence);
  expect(() => dispatchManagedCommand(root, item.requestId)).not.toThrow();
  finishManagedCommand(root, item.requestId, {
    accepted: true,
    completed: false,
    requestId: item.requestId,
    sessionId,
    runtimeBootId,
  });

  const second = await fixture();
  const missing = second.queue.stateStore.peek(second.scope.key)!.work[0]!;
  persistScheduledClaimFixture(
    second.root,
    missing.requestId,
    sessionId,
    "g".repeat(64),
    deviceId,
    evidence,
  );
  seedSerialQueueFixture(second.queue.stateStore, second.scope.key, (state) => {
    state.work = [];
  });
  expect(() => dispatchManagedCommand(second.root, missing.requestId)).toThrow(
    "request-id-reused-with-different-input",
  );
  expect(() =>
    finishManagedCommand(second.root, missing.requestId, {
      accepted: true,
      completed: false,
      requestId: missing.requestId,
      sessionId,
      runtimeBootId,
    }),
  ).toThrow("request-id-reused-with-different-input");
});

it("closes the ownership boundary in both directions", async () => {
  const noRoot = mkdtempSync(join(tmpdir(), "agentkib-no-queue-root-"));
  onTestFinished(() => rmSync(noRoot, { recursive: true, force: true }));
  const noRootRequest = randomUUID();
  persistScheduledClaimFixture(noRoot, noRootRequest, sessionId, "h".repeat(64), deviceId, {
    operation: "send",
    executionMode,
    serialQueueBound: true,
  });
  const noRootDatabase = openManagedLedger(noRoot)!;
  noRootDatabase.exec(
    "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
  );
  const stored = noRootDatabase
    .prepare("SELECT phase,evidence FROM managed_commands WHERE request_id=?")
    .get(noRootRequest) as { phase: string; evidence: string };
  expect(stored.phase).toBe("prepared");
  expect(JSON.parse(stored.evidence)).toMatchObject({ serialQueueBound: true });
  expect(
    noRootDatabase
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='claude_host_states'")
      .get(),
  ).toBeTruthy();
  noRootDatabase.close();
  expect(() => dispatchManagedCommand(noRoot, noRootRequest)).toThrow(
    "request-id-reused-with-different-input",
  );

  const ordinary = mkdtempSync(join(tmpdir(), "agentkib-ordinary-receipt-"));
  onTestFinished(() => rmSync(ordinary, { recursive: true, force: true }));
  const ordinaryRequest = randomUUID();
  persistScheduledClaimFixture(ordinary, ordinaryRequest, sessionId, "i".repeat(64), deviceId, {
    operation: "send",
    executionMode,
  });
  expect(() => dispatchManagedCommand(ordinary, ordinaryRequest)).not.toThrow();

  const wrong = await fixture();
  const wrongItem = wrong.queue.stateStore.peek(wrong.scope.key)!.work[0]!;
  persistScheduledClaimFixture(
    wrong.root,
    wrongItem.requestId,
    sessionId,
    "j".repeat(64),
    deviceId,
    { operation: "send", executionMode, serialQueueBound: true },
  );
  seedSerialQueueFixture(wrong.queue.stateStore, wrong.scope.key, (state) => {
    state.work[0]!.requestId = randomUUID();
  });
  expect(() => dispatchManagedCommand(wrong.root, wrongItem.requestId)).toThrow(
    "request-id-reused-with-different-input",
  );

  const wrongDevice = await fixture();
  const wrongDeviceItem = wrongDevice.queue.stateStore.peek(wrongDevice.scope.key)!.work[0]!;
  persistScheduledClaimFixture(
    wrongDevice.root,
    wrongDeviceItem.requestId,
    sessionId,
    "k".repeat(64),
    "device-b",
    { operation: "send", executionMode, serialQueueBound: true },
  );
  expect(() => dispatchManagedCommand(wrongDevice.root, wrongDeviceItem.requestId)).toThrow(
    "request-id-reused-with-different-input",
  );
});

it("observes permit timing through the real schedule-dispatch provider path", async () => {
  const f = await realDispatchFixture(false);
  const [listed] = await f.queue.scheduleList();
  const item = listed!.next!;
  const prepared = await f.queue.schedule({
    operation: "schedule-prepare",
    sessionId,
    requestId: item.requestId,
    deviceId,
    runtimeBootId,
    expectedRevision: listed!.revision,
    itemId: item.itemId,
  });
  const beforeDispatchConsumption = readQueueSchedulePermitConsumption(item.requestId);
  expect(beforeDispatchConsumption).toBeGreaterThanOrEqual(0);
  await expect(
    f.queue.schedule({
      operation: "schedule-dispatch",
      sessionId,
      requestId: item.requestId,
      deviceId,
      runtimeBootId,
      expectedRevision: listed!.revision,
      itemId: item.itemId,
      permitId: prepared.permitId,
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(readQueueSchedulePermitConsumption(item.requestId)).toBe(beforeDispatchConsumption + 1);
  const ledger = openManagedLedger(f.root)!;
  try {
    const receipt = ledger
      .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
      .get(item.requestId) as { evidence: string } | undefined;
    expect(receipt && JSON.parse(receipt.evidence)).toMatchObject({
      operation: "send",
      executionMode,
    });
  } finally {
    ledger.close();
  }
  const afterCommitConsumption = readQueueSchedulePermitConsumption(item.requestId);
  await expect(
    f.queue.schedule({
      operation: "schedule-dispatch",
      sessionId,
      requestId: item.requestId,
      deviceId,
      runtimeBootId,
      expectedRevision: listed.revision,
      itemId: item.itemId,
      permitId: prepared.permitId,
    }),
  ).rejects.toThrow("schedule-permit-unavailable");
  expect(readQueueSchedulePermitConsumption(item.requestId)).toBe(afterCommitConsumption);
  f.close();
});

it.each([
  "actual entry",
  "exact",
  "different",
  "omitted",
  "request mutated during write",
  "unchanged target",
] as const)("writes only the exact order requested (%s)", async (kind) => {
  const { root, queue, scope, add, request } = await fixture();
  await add("Second");
  await add("Third");
  const store = queue.stateStore;
  const before = store.peek(scope.key)!;
  const [a, b, c] = before.work;
  const original = [a!.id, b!.id, c!.id];
  const requested = kind === "unchanged target" ? original : original.toReversed();
  const value = { ...request("queue-reorder"), queuedSubmissionIds: requested };
  const order = () =>
    new SerialSessionQueue(
      root,
      runtimeBootId,
      () => ({ agent: "antigravity", workspaceId, nativeId }),
      async () => ({}),
    ).stateStore.peek(scope.key);
  const perform = () =>
    store.serialCommand(
      scope,
      { ...value, serialQueueTarget: scope.key },
      workspaceId,
      (state) => {
        if (kind === "exact") state.work.reverse();
        if (kind === "different") state.work.push(state.work.shift()!);
        if (kind === "request mutated during write") value.queuedSubmissionIds.reverse();
        return {};
      },
      false,
      { sessionId, runtimeBootId, executionMode, expectedRevision },
    );
  if (["different", "omitted", "request mutated during write"].includes(kind)) {
    expect(perform).toThrow("control-outcome-unconfirmed");
    expect(order()).toEqual(before);
    const database = openManagedLedger(root)!;
    try {
      expect(
        database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(value.requestId),
      ).toBeUndefined();
    } finally {
      database.close();
    }
  } else {
    expect(kind === "actual entry" ? await queue.control(value) : perform()).toMatchObject({
      accepted: true,
    });
    expect(order()?.work.map(({ id }) => id)).toEqual(requested);
    expect(order()?.revision).toBe(before.revision + 1);
  }
});
