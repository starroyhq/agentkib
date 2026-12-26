// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state-record";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { withdrawWorkerQueue } from "../../../packages/backend/src/sessions/worker-queue-withdrawal";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";
import * as transitionAuthority from "../../../packages/backend/src/sessions/transition-authority";

const workerId = "delegated-session";
const leadId = "project-lead";
const workspaceId = "workspace";
const deviceId = "desktop";
const bootId = "boot";
const worker = {
  id: "lane",
  name: "Worker",
  sessionId: workerId,
  agent: "antigravity" as const,
  workspaceId,
  policyId: null,
  title: null,
  createdAt: "2026-12-24T00:00:00.000Z",
  reportedTurns: [],
  lastReport: null,
};

async function fixture(followingDelegated = true) {
  const directory = await mkdtemp(join(tmpdir(), "ak-queue-dispatch-evidence-"));
  const registry = new LeadRegistry(directory, bootId);
  const lead = registry.create({
    sessionId: leadId,
    deviceId,
    createdAt: worker.createdAt,
    paused: false,
    reason: null,
    scope: defaultLeadScope([workspaceId]),
  });
  registry.registerWorkers(leadId, () => [worker], null);
  const read = <T>(query: (database: DatabaseSync) => T): T => {
    const database = openManagedLedger(directory)!;
    try {
      return query(database);
    } finally {
      database.close();
    }
  };
  const nativeWrites: string[] = [];
  let beforeProviderWrite: (() => void) | undefined;
  const openQueue = () =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => ({ agent: worker.agent, workspaceId, nativeId: "native-session" }),
      async () => ({
        sessionId: workerId,
        workspaceId,
        revision: 4,
        queuedCount: 0,
        status: "idle",
        sendEnabled: true,
        runtimeBootId: bootId,
      }),
      async (request, beforeWrite) => {
        const inject = beforeProviderWrite;
        beforeProviderWrite = undefined;
        inject?.();
        return acceptScheduledFixture(
          directory,
          request,
          workspaceId,
          "antigravity-acp-managed",
          beforeWrite,
          () => nativeWrites.push(request.requestId),
        );
      },
    );
  const queue = openQueue();
  const scope = queue.scope(workerId)!;
  const snapshot = () =>
    read((database) => ({
      record: database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key)?.record as string,
      cards: database.prepare("SELECT * FROM worker_dispatches ORDER BY request_id").all(),
      mappings: database
        .prepare("SELECT * FROM worker_dispatch_queue_items ORDER BY dispatch_id")
        .all(),
    }));
  const notified = vi.fn((_id: string) => snapshot());
  const ledger = new WorkerDispatchLedger(registry, notified);
  onTestFinished(async () => {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });
  const command = (operation: string, fields: Readonly<Record<string, unknown>> = {}) => ({
    operation,
    requestId: randomUUID(),
    sessionId: workerId,
    deviceId,
    runtimeBootId: bootId,
    expectedRevision: 4,
    experimentalEnabled: true,
    ...fields,
  });
  for (const text of ["Target", "Unrelated"]) {
    const task = { operation: "queue-add" as const, requestId: randomUUID(), text };
    const delegated = text === "Target" || followingDelegated;
    if (delegated) ledger.registerTask(lead, worker, task, undefined, text.length, undefined)!();
    expect(await queue.control(command(task.operation, task), delegated)).toMatchObject({
      accepted: true,
    });
    if (delegated) ledger.initial(task, { controlOutcome: "accepted" }, "queued");
  }
  notified.mockClear();
  const [target, following] = queue.list(workerId).data;
  if (!target || !following) throw new Error("missing fixture work");
  const targetDispatch = read(
    (db) =>
      db
        .prepare(
          "SELECT dispatch_id FROM worker_dispatch_queue_items WHERE worker_id=? AND work_id=?",
        )
        .get(workerId, target.id)?.dispatch_id,
  );
  if (typeof targetDispatch !== "string") throw new Error("missing fixture dispatch mapping");
  const prepare = async (expected = target.id) => {
    const [session] = await queue.scheduleList();
    expect(session?.next?.itemId).toBe(expected);
    const fields = {
      sessionId: workerId,
      itemId: expected,
      requestId: session!.next!.requestId,
      deviceId,
      runtimeBootId: bootId,
      expectedRevision: session!.revision,
    };
    const { permitId } = await queue.schedule({ operation: "schedule-prepare", ...fields });
    return { operation: "schedule-dispatch", ...fields, permitId };
  };
  return {
    directory,
    read,
    queue,
    openQueue,
    command,
    snapshot,
    notified,
    ledger,
    lead,
    target,
    targetDispatch,
    following,
    prepare,
    nativeWrites,
    registry,
    beforeWrite: (action: () => void) => {
      beforeProviderWrite = action;
    },
  };
}

it.each(["missing dispatch card", "wrong request", "wrong device"] as const)(
  "rejects a delegated queue item when its dispatch mapping is %s",
  async (failure) => {
    const f = await fixture(false);
    const requestId = randomUUID();
    const task = { requestId, operation: "queue-add" as const, text: "Unbound" };
    f.ledger.registerTask(f.lead, worker, task, undefined, task.text.length, undefined)!();
    f.read((db) => {
      if (failure === "missing dispatch card")
        db.prepare("DELETE FROM worker_dispatches WHERE request_id=?").run(requestId);
      if (failure === "wrong request")
        db.prepare("UPDATE worker_dispatches SET request_id=? WHERE request_id=?").run(
          randomUUID(),
          requestId,
        );
      if (failure === "wrong device")
        db.prepare("UPDATE worker_dispatches SET device_id=? WHERE request_id=?").run(
          "other-device",
          requestId,
        );
    });
    const before = f.snapshot();
    const request = f.command("queue-add", {
      ...task,
    });
    await expect(f.queue.control(request, true)).rejects.toThrow(
      REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    );
    expect(f.snapshot()).toEqual(before);
    expect(f.queue.list(workerId).data.map(({ id }) => id)).toEqual([f.target.id, f.following.id]);
  },
);

it("keeps ordinary non-delegated queue admission on the compatibility path", async () => {
  const f = await fixture(false);
  const before = f.snapshot();
  const request = f.command("queue-add", { text: "Ordinary" });
  await expect(f.queue.control(request)).resolves.toMatchObject({ accepted: true });
  expect(f.snapshot().mappings).toEqual(before.mappings);
  expect(f.queue.list(workerId).data).toHaveLength(3);
});

const delegationStates = [
  "current lane",
  "lead paused before selection",
  "lane changed before claim",
  "lane changed before handoff",
] as const;

it.each(delegationStates)("separates lead and queue eligibility with %s", async (state) => {
  const f = await fixture(false);
  const changeLane = () =>
    f.registry.update(leadId, (lead) => {
      lead.lanes[0]!.sessionId = "another-worker";
    });
  if (state === "lead paused before selection") {
    f.registry.update(leadId, (lead) => {
      lead.paused = true;
      lead.reason = "user-paused";
    });
    expect(await f.queue.schedule(await f.prepare(f.following.id))).toMatchObject({
      accepted: true,
    });
    expect(f.nativeWrites).toHaveLength(1);
    expect(f.queue.list(workerId)).toMatchObject({ paused: false, data: [{ id: f.target.id }] });
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
    expect(f.notified).not.toHaveBeenCalled();
    return;
  }
  if (state === "lane changed before claim") changeLane();
  const attempt = await f.prepare();
  if (state === "lane changed before handoff") f.beforeWrite(changeLane);
  const shouldSend = state === "current lane";
  expect(await f.queue.schedule(attempt)).toMatchObject(
    shouldSend
      ? { accepted: true }
      : {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.accessChanged,
        },
  );
  expect(f.nativeWrites).toEqual(shouldSend ? [attempt.requestId] : []);
  expect(f.notified).toHaveBeenCalledExactlyOnceWith(leadId);
  expect(f.snapshot().cards).toMatchObject([{ status: shouldSend ? "sent" : "not-dispatched" }]);
  expect(f.queue.list(workerId)).toMatchObject({ paused: false, data: [{ id: f.following.id }] });
  const successor = await f.prepare(f.following.id);
  expect(await f.queue.schedule(successor)).toMatchObject({ accepted: true });
  expect(f.nativeWrites).toEqual(
    shouldSend ? [attempt.requestId, successor.requestId] : [successor.requestId],
  );
  expect(f.queue.list(workerId)).toMatchObject({ paused: false, data: [] });
});

const mismatchedProjections = [
  "crossed mapping",
  "foreign workspace",
  "foreign lead",
  "late ownership change",
  "projection side write",
  "another card side write",
] as const;

it.each(
  (["withdraw", "settle"] as const).flatMap((action) =>
    (["consistent", "edited", ...mismatchedProjections] as const).map((relation) => ({
      action,
      relation,
    })),
  ),
)(
  "commits $action independently of a $relation between queue work and dispatch cards",
  async ({ action, relation }) => {
    const f = await fixture();
    const changes = relation === "consistent" || relation === "edited";
    if (relation === "edited") {
      const edit = f.command("queue-update", { queuedSubmissionId: f.target.id, text: "Edited" });
      await expect(f.queue.control(edit)).resolves.toMatchObject({
        accepted: true,
        queuedSubmission: { id: f.target.id, clientUserMessageId: edit.requestId },
      });
    }
    const request = f.command("queue-delete", { queuedSubmissionId: f.target.id });
    const schedule = action === "settle" ? await f.prepare() : undefined;
    const second = f.snapshot().mappings.find(({ work_id }) => work_id === f.following.id)!;
    for (const [id, work] of [
      [f.targetDispatch, f.target],
      [second.dispatch_id as string, f.following],
    ] as const) {
      expect(readControlReceipt(f.directory, { requestId: id, deviceId })).toMatchObject({
        ack: { queuedSubmission: { id: work.id, clientUserMessageId: id } },
      });
    }
    f.read((db) => {
      if (relation === "crossed mapping") {
        db.exec("BEGIN IMMEDIATE");
        const setWork = db.prepare(
          "UPDATE worker_dispatch_queue_items SET work_id=? WHERE dispatch_id=?",
        );
        setWork.run("temporary-work-id", f.targetDispatch);
        setWork.run(f.target.id, second.dispatch_id);
        setWork.run(f.following.id, f.targetDispatch);
        db.exec("COMMIT");
      }
      if (relation === "foreign workspace")
        db.prepare("UPDATE worker_dispatches SET workspace_id='elsewhere' WHERE request_id=?").run(
          f.targetDispatch,
        );
      if (relation === "foreign lead")
        db.prepare("UPDATE worker_dispatches SET lead_id='other-lead' WHERE request_id=?").run(
          f.targetDispatch,
        );
      // Queue commit happens after proposal collection. A change there is
      // visible only to the terminal projection, which may skip independently.
      if (relation === "late ownership change")
        db.exec(`CREATE TRIGGER move_card_after_queue AFTER UPDATE OF record ON claude_host_states
          WHEN NOT EXISTS (SELECT 1 FROM json_each(NEW.record,'$.work')
            WHERE json_extract(value,'$.id')='${f.target.id}' AND json_extract(value,'$.status')<>'succeeded')
          BEGIN UPDATE worker_dispatch_queue_items SET steer_request_id='later-claim'
            WHERE dispatch_id='${f.targetDispatch}'; END`);
      if (relation === "projection side write")
        db.exec(`CREATE TRIGGER move_card_after_projection AFTER UPDATE OF status ON worker_dispatches
          WHEN NEW.request_id='${f.targetDispatch}' AND NEW.status IN ('sent','not-dispatched')
          BEGIN UPDATE worker_dispatch_queue_items SET steer_request_id='later-claim'
            WHERE dispatch_id=NEW.request_id; END`);
      if (relation === "another card side write")
        db.exec(`CREATE TRIGGER change_another_card AFTER UPDATE OF status ON worker_dispatches
          WHEN NEW.request_id='${f.targetDispatch}' AND NEW.status IN ('sent','not-dispatched')
          BEGIN UPDATE worker_dispatches SET status='sent' WHERE request_id='${second.dispatch_id}'; END`);
    });
    const before = f.snapshot();
    f.notified.mockClear();
    const settlement = vi.spyOn(f.queue.stateStore, "settleSerialDispatch");
    await expect(
      schedule ? f.queue.schedule(schedule) : f.queue.control(request),
    ).resolves.toMatchObject({
      accepted: true,
    });
    const after = f.snapshot();
    expect(after.cards).toEqual(
      before.cards.map((row) =>
        changes && row.request_id === f.targetDispatch
          ? { ...row, status: schedule ? "sent" : "not-dispatched", observed_receipt: 1 }
          : row,
      ),
    );
    expect(after.mappings).toEqual(
      before.mappings.map((mapping) =>
        relation === "late ownership change" && mapping.dispatch_id === f.targetDispatch
          ? { ...mapping, steer_request_id: "later-claim" }
          : mapping,
      ),
    );
    if (changes) expect(f.notified).toHaveBeenCalledExactlyOnceWith(leadId);
    else expect(f.notified).not.toHaveBeenCalled();
    const restarted = f.openQueue();
    const state = JSON.parse(after.record) as ClaudeHostState;
    if (schedule) {
      expect(state.work[0]).toMatchObject({ id: f.target.id, input: "", status: "succeeded" });
      expect(restarted.stateStore.settleSerialDispatch(settlement.mock.calls[0]![0]).verdict).toBe(
        "superseded",
      );
    } else {
      expect(state.work.map(({ id }) => id)).toEqual([f.following.id]);
      await expect(restarted.control(request)).resolves.toMatchObject({ accepted: true });
    }
    expect(f.snapshot()).toEqual(after);
    await expect(f.queue.schedule(await f.prepare(f.following.id))).resolves.toMatchObject({
      accepted: true,
    });
    expect(f.nativeWrites).toHaveLength(schedule ? 2 : 1);
    f.ledger.reconcile();
    const afterNext = f.snapshot();
    expect(afterNext.cards).toEqual(
      after.cards.map((row) =>
        relation !== "crossed mapping" && row.request_id === second.dispatch_id
          ? { ...row, status: "sent", observed_receipt: 1 }
          : row,
      ),
    );
    expect(f.notified).toHaveBeenCalledTimes(changes ? 2 : relation === "crossed mapping" ? 0 : 1);
  },
);

const histories = [
  { history: "queued mapping", changes: true },
  { history: "held by another steer request", steer: "steer-request", changes: false },
  { history: "no mapping", discard: true, changes: false },
  { history: "mapping is for another worker", wrongMapping: true, changes: false },
  { history: "card is for another worker", wrongCard: true, changes: false },
  { history: "unknown with old refusal", status: "unknown", changes: true },
  { history: "sent", status: "sent", changes: false },
  { history: "not dispatched", status: "not-dispatched", changes: false },
  { history: "primary queue write fails", fault: "queue", changes: false },
  { history: "projection throws after its SQL write", fault: "projection", changes: false },
  { history: "projection rolls back the parent transaction", fault: "transaction", changes: false },
] as const;

it.each(
  (["withdraw", "settle"] as const).flatMap((action) =>
    histories.map((shape) => ({ action, ...shape })),
  ),
)("binds original dispatch projection for $action / $history", async (shape) => {
  const f = await fixture();
  const fault = "fault" in shape ? shape.fault : undefined;
  f.read((db) => {
    if ("steer" in shape)
      db.prepare(
        "UPDATE worker_dispatch_queue_items SET steer_request_id=? WHERE dispatch_id=?",
      ).run(shape.steer, f.targetDispatch);
    if ("discard" in shape)
      db.prepare("DELETE FROM worker_dispatch_queue_items WHERE dispatch_id=?").run(
        f.targetDispatch,
      );
    if ("wrongMapping" in shape)
      db.prepare(
        "UPDATE worker_dispatch_queue_items SET worker_id='other' WHERE dispatch_id=?",
      ).run(f.targetDispatch);
    if ("wrongCard" in shape)
      db.prepare("UPDATE worker_dispatches SET worker_id='other' WHERE request_id=?").run(
        f.targetDispatch,
      );
    if ("status" in shape)
      db.prepare(
        "UPDATE worker_dispatches SET status=?,reason='old-reason',observed_receipt=1 WHERE request_id=?",
      ).run(shape.status, f.targetDispatch);
    if (fault === "projection" || fault === "transaction")
      db.exec(`CREATE TRIGGER failing_projection AFTER UPDATE OF status ON worker_dispatches
          WHEN NEW.status IN ('sent','not-dispatched')
          BEGIN SELECT RAISE(${fault === "projection" ? "FAIL" : "ROLLBACK"}, 'projection fixture failure'); END`);
    if (fault === "queue")
      db.exec(`CREATE TRIGGER failing_queue BEFORE UPDATE OF record ON claude_host_states
          WHEN NOT EXISTS (SELECT 1 FROM json_each(NEW.record,'$.work')
            WHERE json_extract(value,'$.id')='${f.target.id}' AND json_extract(value,'$.status')<>'succeeded')
          BEGIN SELECT RAISE(ABORT, 'queue fixture failure'); END`);
  });
  const request = f.command("queue-delete", { queuedSubmissionId: f.target.id });
  const schedule = shape.action === "settle" ? await f.prepare() : undefined;
  f.notified.mockClear();
  f.nativeWrites.length = 0;
  const before = f.snapshot();
  const settlement = vi.spyOn(f.queue.stateStore, "settleSerialDispatch");
  const execute = () => (schedule ? f.queue.schedule(schedule) : f.queue.control(request));
  const rolledBack = fault === "queue" || fault === "transaction";
  if (rolledBack) {
    await expect(execute()).rejects.toThrow(
      fault === "queue" ? "queue fixture failure" : "projection fixture failure",
    );
    const snapshot = f.snapshot();
    expect(snapshot.cards).toEqual(before.cards);
    expect(snapshot.mappings).toEqual(before.mappings);
    expect(f.notified).not.toHaveBeenCalled();
    const state = JSON.parse(snapshot.record) as ClaudeHostState;
    expect(state.work[0]).toMatchObject({
      id: f.target.id,
      input: "Target",
      status: schedule ? "dispatched" : "pending",
    });
    if (!schedule) {
      expect(snapshot.record).toBe(before.record);
      expect(
        readControlReceipt(f.directory, { requestId: request.requestId, deviceId }),
      ).toMatchObject({ found: false });
    }
    f.read((db) =>
      db.exec(`DROP TRIGGER ${fault === "queue" ? "failing_queue" : "failing_projection"}`),
    );
    if (schedule) {
      expect(settlement).toHaveBeenCalledOnce();
      expect(f.queue.stateStore.settleSerialDispatch(settlement.mock.calls[0]![0]).verdict).toBe(
        "accepted",
      );
    } else await expect(execute()).resolves.toMatchObject({ accepted: true, completed: true });
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(leadId);
  } else {
    await expect(execute()).resolves.toMatchObject({ accepted: true });
  }

  const after = f.snapshot();
  const changed = shape.changes || rolledBack;
  expect(after.cards).toEqual(
    before.cards.map((card) =>
      changed && card.request_id === f.targetDispatch
        ? {
            ...card,
            status: schedule ? "sent" : "not-dispatched",
            reason: null,
            observed_receipt: 1,
          }
        : card,
    ),
  );
  expect(after.mappings).toEqual(before.mappings);
  if (changed) {
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(leadId);
    expect(f.notified.mock.results[0]?.value).toEqual(after);
  } else expect(f.notified).not.toHaveBeenCalled();
  if (schedule) {
    expect(f.nativeWrites).toEqual([schedule.requestId]);
    const state = JSON.parse(after.record) as ClaudeHostState;
    expect(state.work[0]).toMatchObject({ id: f.target.id, input: "", status: "succeeded" });
    const sameObservation = settlement.mock.calls[0]![0];
    expect(f.queue.stateStore.settleSerialDispatch(sameObservation).verdict).toBe("superseded");
  } else {
    expect(f.nativeWrites).toEqual([]);
    expect(f.queue.list(workerId).data.map(({ id }) => id)).toEqual([f.following.id]);
    await expect(execute()).resolves.toMatchObject({ accepted: true, completed: true });
  }
  expect(f.snapshot()).toEqual(after);
  expect(f.notified).toHaveBeenCalledTimes(changed ? 1 : 0);
  expect(await f.openQueue().scheduleList()).toMatchObject([{ next: { itemId: f.following.id } }]);
});

it.each(["success", "caught storage error", "outer rollback"] as const)(
  "commits delegated withdrawal receipts and queue edits together through %s",
  async (outcome) => {
    const f = await fixture();
    const observe = () => ({
      ...f.snapshot(),
      commands: f.read((db) =>
        db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      ),
    });
    const before = observe();
    const withdraw = (inject: boolean, rollback: boolean) =>
      f.read((db) => {
        beginManagedLedgerWrite(db);
        try {
          if (inject) {
            db.exec(`CREATE TEMP TRIGGER q16_withdrawal_error AFTER UPDATE ON main.claude_host_states
              BEGIN SELECT RAISE(FAIL, 'injected withdrawal storage failure'); END`);
            expect(() => withdrawWorkerQueue(db, leadId, worker)).toThrow(
              "injected withdrawal storage failure",
            );
          } else {
            expect(withdrawWorkerQueue(db, leadId, worker)).toHaveLength(2);
          }
          db.exec(rollback ? "ROLLBACK" : "COMMIT");
        } finally {
          if (db.isTransaction) db.exec("ROLLBACK");
        }
      });

    withdraw(outcome === "caught storage error", outcome === "outer rollback");
    if (outcome !== "success") {
      expect(observe()).toEqual(before);
      withdraw(false, false);
    }
    const after = observe();
    const state = JSON.parse(after.record) as ClaudeHostState;
    expect(state.work.map(({ status, input }) => [status, input])).toEqual([
      ["cancelled", ""],
      ["cancelled", ""],
    ]);
    const receipt = after.commands.find(({ request_id }) => request_id === f.targetDispatch);
    expect(JSON.parse(String(receipt?.result))).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(
      f.read((db) => {
        beginManagedLedgerWrite(db);
        try {
          const repeat = withdrawWorkerQueue(db, leadId, worker);
          db.exec("COMMIT");
          return repeat;
        } finally {
          if (db.isTransaction) db.exec("ROLLBACK");
        }
      }),
    ).toEqual([]);
    expect(observe()).toEqual(after);
    expect(f.nativeWrites).toEqual([]);
  },
);

it("settles a prepared delegated withdrawal without opening a dispatch frame", async () => {
  const f = await fixture();
  f.read((db) => {
    db.prepare(
      "UPDATE managed_commands SET phase='prepared' WHERE json_extract(evidence,'$.queueProofV1.itemId')=?",
    ).run(f.target.id);
  });
  const preparedRequestId = f.read(
    (db) =>
      db
        .prepare(
          "SELECT request_id FROM managed_commands WHERE phase='prepared' AND json_extract(evidence,'$.queueProofV1.itemId')=?",
        )
        .get(f.target.id)?.request_id as string | undefined,
  );
  expect(preparedRequestId).toBeTypeOf("string");
  f.read((db) => {
    db.prepare(
      "UPDATE orchestration_worker_tasks SET request_id=?,source='worker-send' WHERE request_id=?",
    ).run(preparedRequestId, f.targetDispatch);
  });
  f.read((db) => {
    beginManagedLedgerWrite(db);
    try {
      expect(withdrawWorkerQueue(db, leadId, worker)).toHaveLength(1);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  });
  expect(f.nativeWrites).toEqual([]);
  const commandAfter = f.read((db) =>
    db
      .prepare("SELECT request_id,phase FROM managed_commands WHERE request_id=?")
      .get(preparedRequestId),
  );
  expect(commandAfter).toEqual({ request_id: preparedRequestId, phase: "prepared" });
});

it("consumes one receipt permit for each real withdrawal receipt", async () => {
  const f = await fixture();
  const consume = vi.spyOn(transitionAuthority, "consumeTransitionPermit");
  onTestFinished(() => consume.mockRestore());
  f.read((db) => {
    beginManagedLedgerWrite(db);
    try {
      expect(withdrawWorkerQueue(db, leadId, worker)).toHaveLength(2);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  });
  const receipts = consume.mock.calls.filter(
    ([, action, , writes]) =>
      action === "settle" && writes.length === 1 && writes[0] === "command:receipt",
  );
  expect(receipts).toHaveLength(2);
});

it.each(["queue-pause", "queue-resume"] as const)(
  "persists the receipt for a repeated %s with no item changes",
  async (operation) => {
    const f = await fixture();
    expect(await f.queue.control(f.command(operation))).toMatchObject({ accepted: true });
    const before = JSON.parse(f.snapshot().record) as ClaudeHostState;
    const repeated = f.command(operation);
    expect(await f.queue.control(repeated)).toMatchObject({ accepted: true });
    const after = f.snapshot();
    expect(JSON.parse(after.record)).toEqual({ ...before, revision: before.revision + 1 });
    expect(
      f.read((db) =>
        db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(repeated.requestId),
      ),
    ).toEqual({ phase: "resolved" });
    const opened = f.openQueue();
    expect(await opened.control(repeated)).toMatchObject({ accepted: true });
    expect(f.snapshot()).toEqual(after);
    expect(f.nativeWrites).toEqual([]);
  },
);
