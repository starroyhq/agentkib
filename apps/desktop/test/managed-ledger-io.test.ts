import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  claimManagedCommand,
  createManagedSnapshotWriter,
  dispatchManagedCommand,
  finishManagedCommand,
  listManagedRecords,
  managedSessionHasUnknownCommands,
  openManagedLedger,
  observeManagedCommandCompletion,
  pruneManagedCommandReceipts,
  readManagedCatalogSnapshot,
  readManagedEvents,
  readManagedRecord,
  readUnknownManagedCommands,
  replayManagedCommand,
  retainManagedLedgerReaders,
  saveManagedRecord,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import {
  bindReleasedWorkerTurn,
  isReleasedWorkerTurn,
  retainReleasedWorkerTasks,
  withdrawReleasedQueueSubmission,
} from "../../../packages/backend/src/orchestration/released-worker-tasks";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import { finishControlReceiptInTransaction } from "../../../packages/backend/src/sessions/control-receipts";
import { reconcileWorkerUnknownStates } from "../../../packages/backend/src/orchestration/worker-unknown-preservation";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";

const cleanups: Array<() => void> = [];
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "agentkib-ledger-io-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "codex-managed", "executions.sqlite") };
}
function retain(dir: string) {
  const release = retainManagedLedgerReaders(dir);
  cleanups.push(release);
  return release;
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("managed command receipt retention", () => {
  const week = 7 * 24 * 60 * 60 * 1_000;
  const large = "x".repeat(8_192);
  const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const evidence = {
    operation: "send",
    executionMode: "claude-managed",
    workspaceId: "workspace-a",
    nativeMessageId: ids[0],
    input: large,
  };
  const accepted = { accepted: true, completed: false, live: { streamText: large } };
  const refused = {
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason: "stale_state",
    live: { streamText: large },
  };

  it("reconciles an unversioned full-schema ledger before the fast read path", () => {
    const { dir, file } = fixture();
    const id = ids[0]!;
    const facts = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      nativeId: "native-a",
      workspaceId: "workspace-a",
    };
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
    finishManagedCommand(dir, id, {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      requestId: id,
    });
    const unversioned = new DatabaseSync(file);
    try {
      unversioned
        .prepare(
          `UPDATE managed_commands
           SET submitted_intent_snapshot=NULL,
               ledger_row_state='prepared',
               preservation_state='not-applicable',
               settlement_state='pending'
           WHERE request_id=?`,
        )
        .run(id);
      unversioned.exec("PRAGMA user_version=0");
    } finally {
      unversioned.close();
    }

    const reopened = openManagedLedger(dir)!;
    try {
      expect(
        reopened
          .prepare(
            "SELECT phase,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(id),
      ).toEqual({
        phase: "resolved",
        ledger_row_state: "resolved",
        preservation_state: "unknown-unproven",
        settlement_state: "withheld",
      });
      expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    } finally {
      reopened.close();
    }
  });

  it("reconciles restart unknowns into one three-layer state and preserves settled terminals", () => {
    const { dir, file } = fixture();
    const unknownId = ids[3]!;
    const completedId = ids[4]!;
    const rejectedId = ids[5]!;
    const completedWithoutObservationId = ids[6]!;
    for (const id of [unknownId, completedId, rejectedId, completedWithoutObservationId]) {
      claimManagedCommand(dir, id, "worker-session", "worker-fingerprint", "worker-device", {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "worker-workspace",
      });
    }
    finishManagedCommand(dir, unknownId, {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      requestId: unknownId,
    });
    finishManagedCommand(dir, completedId, {
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
      requestId: completedId,
    });
    finishManagedCommand(dir, rejectedId, {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "worker-removed",
      requestId: rejectedId,
    });
    finishManagedCommand(dir, completedWithoutObservationId, {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      requestId: completedWithoutObservationId,
    });
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE worker_dispatches (
        request_id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL,
        status TEXT NOT NULL
      )`);
      database
        .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
        .run(unknownId, "worker-session", "unknown");
      database
        .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
        .run(completedWithoutObservationId, "worker-session", "unknown");
      database
        .prepare(
          "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state='not-applicable',settlement_state='completed' WHERE request_id=?",
        )
        .run(completedId);
      database
        .prepare(
          "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state='not-applicable',settlement_state='rejected' WHERE request_id=?",
        )
        .run(rejectedId);
      database
        .prepare(
          "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state='not-applicable',settlement_state='pending' WHERE request_id=?",
        )
        .run(completedWithoutObservationId);
    } finally {
      database.close();
    }

    expect(reconcileWorkerUnknownStates(dir, 1_700_000_000_000)).toBe(1);

    const read = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = read
        .prepare(
          "SELECT request_id,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id IN (?,?,?,?) ORDER BY request_id",
        )
        .all(unknownId, completedId, rejectedId, completedWithoutObservationId) as Array<
        Record<string, unknown>
      >;
      const byId = new Map(rows.map((row) => [row.request_id, row]));
      expect(byId.get(unknownId)).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "unknown-unproven",
        settlement_state: "withheld",
      });
      expect(JSON.parse(String(byId.get(unknownId)?.result))).toMatchObject({
        controlOutcome: "unknown",
        ledgerRowState: "resolved",
        preservationState: "unknown-unproven",
        settlementState: "withheld",
      });
      expect(byId.get(completedId)).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "completed",
      });
      expect(byId.get(rejectedId)).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "rejected",
      });
      expect(byId.get(completedWithoutObservationId)).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "pending",
      });
      expect(JSON.parse(String(byId.get(completedWithoutObservationId)?.result))).toMatchObject({
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
      });
    } finally {
      read.close();
    }
  });

  it("reconciles through the production WorkerDispatchLedger restart entry", () => {
    const { dir, file } = fixture();
    const requestId = ids[0]!;
    const workerId = "worker-session";
    claimManagedCommand(dir, requestId, workerId, "worker-fingerprint", "worker-device", {
      operation: "send",
      executionMode: "claude-managed",
      workspaceId: "worker-workspace",
      runtimeBootId: "worker-boot",
    });
    finishManagedCommand(dir, requestId, {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      requestId,
    });
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE worker_dispatches (
      request_id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL
    )`);
    database
      .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
      .run(requestId, workerId, "unknown");
    database.close();

    const dispatchLedger = new WorkerDispatchLedger(new LeadRegistry(dir, "restart-entry"));
    dispatchLedger.close();
    const read = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        read
          .prepare(
            "SELECT phase,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(requestId),
      ).toEqual({
        phase: "resolved",
        ledger_row_state: "resolved",
        preservation_state: "unknown-unproven",
        settlement_state: "withheld",
      });
    } finally {
      read.close();
    }
  });

  it("trusts only complete AGY send evidence during production restart reconciliation", () => {
    const { dir, file } = fixture();
    const provenId = ids[0]!;
    const missingObservationId = ids[1]!;
    const missingSnapshotId = ids[2]!;
    const snapshot = (requestId: string) => ({
      version: 1,
      operation: "send",
      intentId: requestId,
      requestId,
      attemptId: requestId,
      fingerprint: `fingerprint-${requestId}`,
      sessionId: "agy-session",
      workspaceId: "agy-workspace",
      deviceId: "agy-device",
      runtimeBootId: "agy-boot",
      targetIdentity: {
        sessionId: "agy-session",
        workspaceId: "agy-workspace",
        deviceId: "agy-device",
        runtimeBootId: "agy-boot",
        nativeId: "agy-native",
        physicalLibraryIdentity: null,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    });
    const evidence = (requestId: string) => ({
      operation: "send",
      requestId,
      sessionId: "agy-session",
      deviceId: "agy-device",
      fingerprint: `fingerprint-${requestId}`,
      executionMode: "antigravity-acp-managed",
      workspaceId: "agy-workspace",
      runtimeBootId: "agy-boot",
      nativeId: "agy-native",
      agyPromptTerminal: { outcome: "completed", rpcId: requestId, at: 1 },
    });
    for (const [requestId, withSnapshot] of [
      [provenId, true],
      [missingObservationId, true],
      [missingSnapshotId, false],
    ] as const) {
      claimManagedCommand(
        dir,
        requestId,
        "agy-session",
        `fingerprint-${requestId}`,
        "agy-device",
        evidence(requestId),
        withSnapshot ? snapshot(requestId) : undefined,
      );
      finishManagedCommand(dir, requestId, {
        accepted: true,
        completed: true,
        ...(requestId !== missingObservationId && { completionObserved: true }),
        controlOutcome: "accepted",
        requestId,
      });
    }
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE worker_dispatches (
      request_id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL
    )`);
    for (const requestId of [provenId, missingObservationId, missingSnapshotId])
      database
        .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
        .run(requestId, "agy-session", "unknown");
    // Recreate the two older self-reported-complete rows that predate the
    // proof requirement. The production restart entry must repair them.
    for (const requestId of [missingObservationId, missingSnapshotId])
      database
        .prepare(
          "UPDATE managed_commands SET phase='resolved',result=?,ledger_row_state='resolved',preservation_state='not-applicable',settlement_state='completed' WHERE request_id=?",
        )
        .run(
          JSON.stringify({
            accepted: true,
            completed: true,
            ...(requestId === missingSnapshotId && { completionObserved: true }),
            controlOutcome: "accepted",
            requestId,
          }),
          requestId,
        );
    database.close();

    const dispatchLedger = new WorkerDispatchLedger(new LeadRegistry(dir, "proof-restart"));
    dispatchLedger.close();
    const read = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = read
        .prepare(
          "SELECT request_id,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id IN (?,?,?) ORDER BY request_id",
        )
        .all(provenId, missingObservationId, missingSnapshotId) as Array<Record<string, unknown>>;
      const byId = new Map(rows.map((row) => [row.request_id, row]));
      expect(byId.get(provenId)).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "not-applicable",
        settlement_state: "completed",
      });
      for (const requestId of [missingObservationId, missingSnapshotId]) {
        expect(byId.get(requestId)).toMatchObject({
          ledger_row_state: "resolved",
          preservation_state: "unknown-unproven",
          settlement_state: "withheld",
        });
        expect(JSON.parse(String(byId.get(requestId)?.result))).toMatchObject({
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          workerUnknownPreserved: true,
        });
      }
    } finally {
      read.close();
    }
  });

  it("keeps a cancelled terminal out of restart unknown reconciliation", () => {
    const { dir, file } = fixture();
    const requestId = ids[1]!;
    const workerId = "cancelled-worker";
    const facts = {
      operation: "send",
      requestId,
      sessionId: "session",
      deviceId: "dev-a",
      fingerprint: "fingerprint",
      executionMode: "antigravity-acp-managed",
      workspaceId: "worker-workspace",
      runtimeBootId: "worker-boot",
      nativeId: "cancelled-native",
    };
    claimManagedCommand(dir, requestId, workerId, "cancelled-fingerprint", "worker-device", facts);
    finishManagedCommand(dir, requestId, {
      accepted: false,
      completed: false,
      controlOutcome: "cancelled",
      requestId,
    });
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE worker_dispatches (
      request_id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL
    )`);
    database
      .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
      .run(requestId, workerId, "unknown");
    const before = database
      .prepare(
        "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
      )
      .get(requestId);
    database.close();

    expect(reconcileWorkerUnknownStates(dir, 1_700_000_000_000)).toBe(0);

    const read = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        read
          .prepare(
            "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(requestId),
      ).toEqual(before);
    } finally {
      read.close();
    }
  });

  it("rejects an AGY profile at the generic control receipt writer", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "seed" });
    const database = openManagedLedger(dir)!;
    beginManagedLedgerWrite(database);
    try {
      expect(() =>
        finishControlReceiptInTransaction(database, {
          requestId: ids[0]!,
          sessionId: "agy-session",
          fingerprint: "agy-fingerprint",
          deviceId: "agy-device",
          evidence: {
            operation: "send",
            executionMode: "antigravity-acp-managed",
            workspaceId: "agy-workspace",
            runtimeBootId: "agy-boot",
            nativeId: "agy-native",
          },
          result: {
            accepted: true,
            completed: false,
            controlOutcome: "accepted",
          },
        }),
      ).toThrow("control-outcome-unconfirmed");
      database.exec("ROLLBACK");
    } finally {
      database.close();
    }
    const read = new DatabaseSync(file, { readOnly: true });
    try {
      expect(read.prepare("SELECT 1 FROM managed_commands").get()).toBeUndefined();
    } finally {
      read.close();
    }
  });

  it("rejects an AGY profile at the released-worker result-only writer", () => {
    const { dir, file } = fixture();
    claimManagedCommand(dir, ids[1]!, "agy-session", "agy-fingerprint", "agy-device", {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "agy-workspace",
      runtimeBootId: "agy-boot",
      nativeId: "agy-native",
    });
    const database = openManagedLedger(dir)!;
    beginManagedLedgerWrite(database);
    database.exec(`CREATE TABLE orchestration_released_worker_tasks (
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      turn_id TEXT,
      aliases TEXT NOT NULL,
      released_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, request_id)
    ) WITHOUT ROWID`);
    database
      .prepare(
        "INSERT INTO orchestration_released_worker_tasks(session_id,request_id,turn_id,aliases,released_at) VALUES(?,?,?,?,?)",
      )
      .run("agy-session", ids[1]!, null, "[]", 1);
    const before = database
      .prepare("SELECT phase,result FROM managed_commands WHERE request_id=?")
      .get(ids[1]!);
    expect(withdrawReleasedQueueSubmission(database, "agy-session", ids[1]!, "agy-device")).toBe(
      false,
    );
    expect(
      database.prepare("SELECT phase,result FROM managed_commands WHERE request_id=?").get(ids[1]!),
    ).toEqual(before);
    database.exec("ROLLBACK");
    database.close();
    const read = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        read.prepare("SELECT phase,result FROM managed_commands WHERE request_id=?").get(ids[1]!),
      ).toEqual({ phase: "prepared", result: null });
    } finally {
      read.close();
    }
  });

  it.each(["update", "commit"] as const)(
    "rolls back reconcile %s failures without a partial three-layer write",
    (failure) => {
      const { dir, file } = fixture();
      const requestId = ids[2]!;
      const workerId = "rollback-worker";
      claimManagedCommand(dir, requestId, workerId, "rollback-fingerprint", "worker-device", {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        workspaceId: "worker-workspace",
        runtimeBootId: "worker-boot",
        nativeId: "rollback-native",
      });
      finishManagedCommand(dir, requestId, {
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        requestId,
      });
      const database = new DatabaseSync(file);
      database.exec(`CREATE TABLE worker_dispatches (
        request_id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL,
        status TEXT NOT NULL
      )`);
      database
        .prepare("INSERT INTO worker_dispatches(request_id,worker_id,status) VALUES(?,?,?)")
        .run(requestId, workerId, "unknown");
      if (failure === "update") {
        database.exec(`CREATE TRIGGER fail_reconcile_update
          BEFORE UPDATE OF phase ON managed_commands
          WHEN NEW.request_id='${requestId}'
          BEGIN SELECT RAISE(ABORT, 'reconcile update failure'); END`);
      }
      const before = database
        .prepare(
          "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
        )
        .get(requestId);
      database.close();
      const originalExec = DatabaseSync.prototype.exec;
      const commitFailure =
        failure === "commit"
          ? vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (sql: string) {
              if (sql.trim() === "COMMIT") throw new Error("reconcile commit failure");
              return originalExec.call(this, sql);
            })
          : undefined;
      try {
        expect(() => reconcileWorkerUnknownStates(dir, 1_700_000_000_000)).toThrow(
          `reconcile ${failure} failure`,
        );
      } finally {
        commitFailure?.mockRestore();
      }
      const read = new DatabaseSync(file, { readOnly: true });
      try {
        expect(
          read
            .prepare(
              "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
            )
            .get(requestId),
        ).toEqual(before);
      } finally {
        read.close();
      }
    },
  );

  it("rejects a future ledger version without rewriting its state", () => {
    const { dir, file } = fixture();
    const id = ids[1]!;
    const facts = {
      operation: "send",
      requestId: id,
      sessionId: "session",
      deviceId: "dev-a",
      fingerprint: "fingerprint",
      executionMode: "antigravity-acp-managed",
      nativeId: "native-future",
      workspaceId: "workspace-a",
    };
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
    finishManagedCommand(dir, id, {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      requestId: id,
    });
    const future = new DatabaseSync(file);
    const before = future
      .prepare(
        "SELECT phase,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
      )
      .get(id);
    future.exec("PRAGMA user_version=2");
    future.close();

    expect(() => openManagedLedger(dir)).toThrow("unsupported-managed-ledger-version");
    const read = new DatabaseSync(file, { readOnly: true });
    try {
      expect(read.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
      expect(
        read
          .prepare(
            "SELECT phase,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(id),
      ).toEqual(before);
    } finally {
      read.close();
    }
    expect(() => withManagedLedgerReader(dir, () => true)).toThrow(
      "unsupported-managed-ledger-version",
    );
  });

  it("compacts only old settled receipts and permanently replays their original verdict", () => {
    const { dir, file } = fixture();
    const [send, rejected, fresh, prepared, dispatched, unknown, recent] = ids;
    for (const id of ids) claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
    finishManagedCommand(dir, send, { ...accepted, requestId: send });
    finishManagedCommand(dir, rejected, { ...refused, requestId: rejected });
    finishManagedCommand(dir, fresh, { ...accepted, requestId: fresh });
    finishManagedCommand(dir, recent, { ...accepted, requestId: recent });
    dispatchManagedCommand(dir, dispatched);
    finishManagedCommand(dir, unknown, { ...refused, controlOutcome: "unknown" });
    const db = new DatabaseSync(file);
    const read = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    try {
      const settled = read(send)!.prune_after as number;
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled + 1,
        fresh,
      );
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled + 2,
        recent,
      );
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?").run(
        settled,
        rejected,
      );
      const untouched = [fresh, prepared, dispatched, unknown, recent].map(read);
      expect(pruneManagedCommandReceipts(dir, settled)).toBe(0);
      const later = settled + 1;
      db.exec("BEGIN IMMEDIATE");
      expect(() => pruneManagedCommandReceipts(dir, later)).toThrow("database is locked");
      db.exec("ROLLBACK");
      expect(pruneManagedCommandReceipts(dir, later)).toBe(2);
      expect([fresh, prepared, dispatched, unknown, recent].map(read)).toEqual(untouched);
      expect(read(send)).toMatchObject({
        device_id: "dev-a",
        fingerprint: "fingerprint",
        phase: "resolved",
      });
      expect(JSON.parse(read(send)!.evidence as string)).toEqual({
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: "workspace-a",
        nativeMessageId: send,
      });
      let nativeWrites = 0;
      const repeat = (id: string) => {
        const prior = claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
        if (prior === null) nativeWrites++;
        return prior;
      };
      expect(repeat(send)).toEqual({ accepted: true, completed: false, requestId: send });
      expect(repeat(rejected)).toEqual({
        accepted: false,
        completed: false,
        requestId: rejected,
        controlOutcome: "not-dispatched",
        reason: "stale_state",
      });
      expect(replayManagedCommand(dir, send, "fingerprint")).toEqual(repeat(send));
      expect(nativeWrites).toBe(0);
      expect(() => replayManagedCommand(dir, send, "different")).toThrow(
        "request-id-reused-with-different-input",
      );
      expect(readControlReceipt(dir, { requestId: send, deviceId: "dev-a" })).toMatchObject({
        found: true,
        status: "accepted",
        sessionId: "session",
        workspaceId: "workspace-a",
        operation: "send",
      });
      expect(readControlReceipt(dir, { requestId: send, deviceId: "dev-b" })).toEqual({
        found: false,
        requestId: send,
      });
    } finally {
      db.close();
    }
  });

  it("starts a full retention period when an existing receipt has no recorded age", () => {
    const { dir, file } = fixture();
    const id = ids[0];
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
    finishManagedCommand(dir, id, accepted);
    const db = new DatabaseSync(file);
    try {
      db.prepare("UPDATE managed_commands SET prune_after=NULL WHERE request_id=?").run(id);
    } finally {
      db.close();
    }
    const firstSeen = 1_000;
    expect(pruneManagedCommandReceipts(dir, firstSeen)).toBe(0);
    expect(pruneManagedCommandReceipts(dir, firstSeen + week)).toBe(0);
    expect(replayManagedCommand(dir, id, "fingerprint")).toEqual(accepted);
    expect(pruneManagedCommandReceipts(dir, firstSeen + week + 1)).toBe(1);
    expect(replayManagedCommand(dir, id, "fingerprint")).toEqual({
      accepted: true,
      completed: false,
    });
  });

  it("does not let a late finish overwrite a resolved receipt", () => {
    const id = ids[0]!;
    const protectedEvidence = {
      operation: "queue-delete",
      executionMode: "antigravity-acp-managed",
      archivedQueueDiscard: { itemId: id },
    };
    const accepted = { accepted: true, completed: true, requestId: id };
    const late = {
      accepted: false,
      completed: false,
      requestId: id,
      controlOutcome: "not-dispatched",
    };
    const { dir, file } = fixture();
    const database = openManagedLedger(dir, true)!;
    database
      .prepare(
        "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        "session",
        "fingerprint",
        "resolved",
        JSON.stringify(accepted),
        "dev-a",
        JSON.stringify(protectedEvidence),
        1,
      );
    database.close();
    expect(() => finishManagedCommand(dir, id, late)).toThrow("control-outcome-unconfirmed");
    const reopened = new DatabaseSync(file);
    try {
      expect(
        reopened.prepare("SELECT phase,result FROM managed_commands WHERE request_id=?").get(id),
      ).toEqual({
        phase: "resolved",
        result: JSON.stringify(accepted),
      });
    } finally {
      reopened.close();
    }
  });

  it("completes a resolved accepted intermediate receipt", () => {
    const { dir, file } = fixture();
    const id = ids[0]!;
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", evidence);
    const intermediate = { accepted: true, completed: false, requestId: id };
    finishManagedCommand(dir, id, intermediate);
    observeManagedCommandCompletion(
      dir,
      "session",
      { permitMissingRequestId: true },
      { operation: "send", executionMode: "claude-managed" },
      { accepted: true, completed: true },
    );
    const database = new DatabaseSync(file);
    try {
      const receipt = database
        .prepare(
          "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
        )
        .get(id) as {
        phase: string;
        result: string;
        ledger_row_state: string;
        preservation_state: string;
        settlement_state: string;
      };
      expect(receipt.phase).toBe("resolved");
      expect(JSON.parse(receipt.result)).toMatchObject({
        accepted: true,
        completed: true,
        requestId: id,
      });
    } finally {
      database.close();
    }
  });

  function prepareAgyObservation(dir: string, requestId: string) {
    const facts = {
      operation: "send",
      requestId,
      sessionId: "session",
      deviceId: "dev-a",
      fingerprint: "fingerprint",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace-a",
      runtimeBootId: "boot-a",
      nativeId: "native-observe-proof",
    };
    const snapshot = {
      version: 1,
      operation: "send",
      intentId: requestId,
      requestId,
      attemptId: requestId,
      fingerprint: "fingerprint",
      sessionId: "session",
      workspaceId: "workspace-a",
      deviceId: "dev-a",
      runtimeBootId: "boot-a",
      targetIdentity: {
        sessionId: "session",
        workspaceId: "workspace-a",
        deviceId: "dev-a",
        runtimeBootId: "boot-a",
        nativeId: "native-observe-proof",
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    };
    claimManagedCommand(
      dir,
      requestId,
      facts.sessionId,
      facts.fingerprint,
      facts.deviceId,
      facts,
      snapshot,
    );
    finishManagedCommand(dir, requestId, { accepted: true, completed: false, requestId });
    return facts;
  }

  it("requires proof when the production observation writer completes an AGY send", () => {
    const { dir, file } = fixture();
    const id = ids[1]!;
    const facts = prepareAgyObservation(dir, id);
    const observe = (terminalWitness?: Record<string, unknown>) =>
      observeManagedCommandCompletion(
        dir,
        "session",
        { permitMissingRequestId: false },
        facts,
        {
          accepted: true,
          completed: true,
          completionObserved: true,
          controlOutcome: "accepted",
          requestId: id,
        },
        terminalWitness,
      );
    observe();
    const held = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        JSON.parse(
          String(
            held.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)?.result,
          ),
        ),
      ).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
      });
    } finally {
      held.close();
    }
    const completedId = ids[2]!;
    const completionFacts = prepareAgyObservation(dir, completedId);
    const completeWithWitness = () =>
      observeManagedCommandCompletion(
        dir,
        "session",
        { permitMissingRequestId: false },
        completionFacts,
        {
          accepted: true,
          completed: true,
          completionObserved: true,
          controlOutcome: "accepted",
          requestId: completedId,
        },
        { outcome: "completed", rpcId: "observe-terminal", at: 2 },
      );
    completeWithWitness();
    const completed = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        JSON.parse(
          String(
            completed
              .prepare("SELECT result FROM managed_commands WHERE request_id=?")
              .get(completedId)?.result,
          ),
        ),
      ).toMatchObject({
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
      });
    } finally {
      completed.close();
    }
  });

  it("does not bypass the completion gate for a settings operation", () => {
    const { dir, file } = fixture();
    const id = ids[3]!;
    claimManagedCommand(dir, id, "settings-session", "settings-fingerprint", "settings-device", {
      operation: "settings",
      executionMode: "antigravity-acp-managed",
      workspaceId: "settings-workspace",
      runtimeBootId: "settings-boot",
      nativeId: "settings-native",
    });
    finishManagedCommand(dir, id, {
      requestId: id,
      sessionId: "settings-session",
      runtimeBootId: "settings-boot",
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
      appliesTo: "next-turn",
    });
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        JSON.parse(
          String(
            database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)
              ?.result,
          ),
        ),
      ).toMatchObject({
        accepted: false,
        completed: false,
        completionObserved: false,
        controlOutcome: "unknown",
      });
    } finally {
      database.close();
    }
  });

  it("replay rechecks a completed AGY row against its current identity", () => {
    const { dir, file } = fixture();
    const id = ids[4]!;
    const evidence = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "replay-workspace",
      runtimeBootId: "replay-boot",
      nativeId: "replay-native",
      agyPromptTerminal: { outcome: "completed", rpcId: "replay-terminal", at: 1 },
    };
    const snapshot = {
      version: 1,
      operation: "send",
      intentId: id,
      requestId: id,
      attemptId: id,
      fingerprint: "replay-fingerprint",
      sessionId: "replay-session",
      workspaceId: "replay-workspace",
      deviceId: "replay-device",
      runtimeBootId: "replay-boot",
      targetIdentity: {
        sessionId: "replay-session",
        workspaceId: "replay-workspace",
        deviceId: "replay-device",
        runtimeBootId: "replay-boot",
        nativeId: "replay-native",
        physicalLibraryIdentity: null,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    };
    claimManagedCommand(
      dir,
      id,
      "replay-session",
      "replay-fingerprint",
      "replay-device",
      evidence,
      snapshot,
    );
    finishManagedCommand(dir, id, {
      requestId: id,
      sessionId: "replay-session",
      runtimeBootId: "replay-boot",
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
    });
    const database = new DatabaseSync(file);
    try {
      database.exec("DROP TRIGGER managed_commands_submitted_intent_snapshot_immutable");
      database
        .prepare(
          "UPDATE managed_commands SET submitted_intent_snapshot=json_set(submitted_intent_snapshot,'$.sessionId','other-session') WHERE request_id=?",
        )
        .run(id);
    } finally {
      database.close();
    }
    expect(replayManagedCommand(dir, id, "replay-fingerprint")).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "unknown",
    });
  });

  it.each([
    "missing-evidence-fingerprint",
    "wrong-request",
    "wrong-session",
    "wrong-device",
  ] as const)("rejects a completed AGY send when the binding field is %s", (variant) => {
    const { dir, file } = fixture();
    const id = ids[5]!;
    const fingerprint = "binding-fingerprint";
    const evidence = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "binding-workspace",
      runtimeBootId: "binding-boot",
      nativeId: "binding-native",
      ...(variant !== "missing-evidence-fingerprint" && { fingerprint }),
      requestId: variant === "wrong-request" ? "other-request" : id,
      sessionId: variant === "wrong-session" ? "other-session" : "binding-session",
      deviceId: variant === "wrong-device" ? "other-device" : "binding-device",
      agyPromptTerminal: { outcome: "completed", rpcId: "binding-terminal", at: 1 },
    };
    const snapshot = {
      version: 1,
      operation: "send",
      intentId: id,
      requestId: id,
      attemptId: id,
      fingerprint,
      sessionId: "binding-session",
      workspaceId: "binding-workspace",
      deviceId: "binding-device",
      runtimeBootId: "binding-boot",
      targetIdentity: {
        sessionId: "binding-session",
        workspaceId: "binding-workspace",
        deviceId: "binding-device",
        runtimeBootId: "binding-boot",
        nativeId: "binding-native",
        physicalLibraryIdentity: null,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    };
    claimManagedCommand(
      dir,
      id,
      "binding-session",
      fingerprint,
      "binding-device",
      evidence,
      snapshot,
    );
    finishManagedCommand(dir, id, {
      requestId: id,
      sessionId: "binding-session",
      runtimeBootId: "binding-boot",
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
    });
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        JSON.parse(
          String(
            database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)
              ?.result,
          ),
        ),
      ).toMatchObject({
        accepted: false,
        completed: false,
        completionObserved: false,
        controlOutcome: "unknown",
      });
    } finally {
      database.close();
    }
  });

  it("rejects a completed result whose fingerprint disagrees with the row", () => {
    const { dir, file } = fixture();
    const id = ids[6]!;
    const evidence = {
      operation: "send",
      requestId: id,
      sessionId: "result-session",
      deviceId: "result-device",
      fingerprint: "row-fp",
      executionMode: "antigravity-acp-managed",
      workspaceId: "result-workspace",
      runtimeBootId: "result-boot",
      nativeId: "result-native",
      agyPromptTerminal: { outcome: "completed", rpcId: "result-terminal", at: 1 },
    };
    const snapshot = {
      version: 1,
      operation: "send",
      intentId: id,
      requestId: id,
      attemptId: id,
      fingerprint: "row-fp",
      sessionId: "result-session",
      workspaceId: "result-workspace",
      deviceId: "result-device",
      runtimeBootId: "result-boot",
      targetIdentity: {
        sessionId: "result-session",
        workspaceId: "result-workspace",
        deviceId: "result-device",
        runtimeBootId: "result-boot",
        nativeId: "result-native",
        physicalLibraryIdentity: null,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    };
    claimManagedCommand(dir, id, "result-session", "row-fp", "result-device", evidence, snapshot);
    finishManagedCommand(dir, id, {
      requestId: id,
      sessionId: "result-session",
      runtimeBootId: "result-boot",
      fingerprint: "other-fp",
      accepted: true,
      completed: true,
      completionObserved: true,
      controlOutcome: "accepted",
    });
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        JSON.parse(
          String(
            database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id)
              ?.result,
          ),
        ),
      ).toMatchObject({
        accepted: false,
        completed: false,
        completionObserved: false,
        controlOutcome: "unknown",
      });
    } finally {
      database.close();
    }
  });

  it.each(["nativeId", "cliDatabaseIdentity"] as const)(
    "rejects a completed AGY result whose %s disagrees with the evidence",
    (field) => {
      const { dir, file } = fixture();
      const id = ids[0]!;
      const evidence = {
        operation: "send",
        requestId: id,
        sessionId: "artifact-session",
        deviceId: "artifact-device",
        fingerprint: "artifact-fingerprint",
        executionMode: "antigravity-acp-managed",
        workspaceId: "artifact-workspace",
        runtimeBootId: "artifact-boot",
        nativeId: "artifact-native",
        cliDatabaseIdentity: "artifact-library",
        agyPromptTerminal: { outcome: "completed", rpcId: "artifact-terminal", at: 1 },
      };
      const snapshot = {
        version: 1,
        operation: "send",
        intentId: id,
        requestId: id,
        attemptId: id,
        fingerprint: "artifact-fingerprint",
        sessionId: "artifact-session",
        workspaceId: "artifact-workspace",
        deviceId: "artifact-device",
        runtimeBootId: "artifact-boot",
        targetIdentity: {
          sessionId: "artifact-session",
          workspaceId: "artifact-workspace",
          deviceId: "artifact-device",
          runtimeBootId: "artifact-boot",
          nativeId: "artifact-native",
          physicalLibraryIdentity: "artifact-library",
        },
        source: "antigravity-managed-control",
        productionEntry: "session-provider.control",
        observedAt: 1,
      };
      claimManagedCommand(
        dir,
        id,
        "artifact-session",
        "artifact-fingerprint",
        "artifact-device",
        evidence,
        snapshot,
      );
      finishManagedCommand(dir, id, {
        requestId: id,
        sessionId: "artifact-session",
        deviceId: "artifact-device",
        fingerprint: "artifact-fingerprint",
        operation: "send",
        workspaceId: "artifact-workspace",
        runtimeBootId: "artifact-boot",
        [field]: "wrong-artifact",
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
      });
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        const row = database
          .prepare(
            "SELECT result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
          )
          .get(id) as {
          result: string;
          ledger_row_state: string;
          preservation_state: string;
          settlement_state: string;
        };
        expect(JSON.parse(row.result)).toMatchObject({
          accepted: false,
          completed: false,
          completionObserved: false,
          controlOutcome: "unknown",
        });
        expect(row).toMatchObject({
          ledger_row_state: "resolved",
          preservation_state: "unknown-unproven",
          settlement_state: "withheld",
        });
      } finally {
        database.close();
      }
      expect(replayManagedCommand(dir, id, "artifact-fingerprint")).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
      });
    },
  );

  it("rejects a late completion from a retired shared-slot lease epoch", () => {
    const { dir, file } = fixture();
    const leaseInput = {
      authBase: realpathSync(dir),
      slotId: "late-completion-slot",
      bindingHostId: "late-completion-host",
      hostInstanceId: "old-owner",
    };
    const first = beginSharedSlotLease(dir, leaseInput, 1);
    expect(first.status).toBe("reserved");
    if (first.status !== "reserved") throw new Error("first lease unavailable");
    expect(
      activateSharedSlotLease(dir, first.lease, { pid: 100, pgid: 100, startTime: "old" }, 2),
    ).toBe(true);
    expect(
      registerSharedManagedBinding(
        dir,
        {
          sessionId: "late-session",
          provider: "antigravity",
          nativeId: "late-native",
          slotId: first.lease.slotId,
          verifiedCwd: dir,
          workspaceId: "late-workspace",
          workspaceRoot: dir,
          hostId: first.lease.bindingHostId,
          storageScope: "shared-slot",
          ownershipMode: "agentkib-managed",
        },
        first.lease,
      ),
    ).toMatchObject({ status: "created" });
    const id = ids[0]!;
    const evidence = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      requestId: id,
      sessionId: "late-session",
      deviceId: "late-device",
      fingerprint: "late-fingerprint",
      workspaceId: "late-workspace",
      runtimeBootId: "late-boot",
      nativeId: "late-native",
      cliDatabaseIdentity: "late-library",
      agyLease: first.lease,
      agyPromptTerminal: { outcome: "completed", rpcId: "late-terminal", at: 1 },
    };
    const snapshot = {
      version: 1,
      operation: "send",
      intentId: id,
      requestId: id,
      attemptId: id,
      fingerprint: "late-fingerprint",
      sessionId: "late-session",
      workspaceId: "late-workspace",
      deviceId: "late-device",
      runtimeBootId: "late-boot",
      targetIdentity: {
        sessionId: "late-session",
        workspaceId: "late-workspace",
        deviceId: "late-device",
        runtimeBootId: "late-boot",
        nativeId: "late-native",
        physicalLibraryIdentity: "late-library",
        leaseGeneration: first.lease,
      },
      source: "antigravity-managed-control",
      productionEntry: "session-provider.control",
      observedAt: 1,
    };
    expect(
      claimManagedCommand(
        dir,
        id,
        "late-session",
        "late-fingerprint",
        "late-device",
        evidence,
        snapshot,
      ),
    ).toBeNull();
    expect(retireSharedSlotLease(dir, { ...first.lease, state: "active" }, 3)).toBe(true);
    const second = beginSharedSlotLease(dir, { ...leaseInput, hostInstanceId: "new-owner" }, 4);
    expect(second.status).toBe("reserved");
    if (second.status !== "reserved") throw new Error("second lease unavailable");
    expect(
      activateSharedSlotLease(dir, second.lease, { pid: 101, pgid: 101, startTime: "new" }, 5),
    ).toBe(true);
    expect(
      finishManagedCommand(dir, id, {
        requestId: id,
        sessionId: "late-session",
        deviceId: "late-device",
        fingerprint: "late-fingerprint",
        operation: "send",
        workspaceId: "late-workspace",
        runtimeBootId: "late-boot",
        nativeId: "late-native",
        cliDatabaseIdentity: "late-library",
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
      }),
    ).toBe(true);
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      const row = database
        .prepare(
          "SELECT result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
        )
        .get(id) as {
        result: string;
        ledger_row_state: string;
        preservation_state: string;
        settlement_state: string;
      };
      expect(JSON.parse(row.result)).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
      });
      expect(row).toMatchObject({
        ledger_row_state: "resolved",
        preservation_state: "unknown-unproven",
        settlement_state: "withheld",
      });
      expect(replayManagedCommand(dir, id, "late-fingerprint")).toMatchObject({
        completed: false,
        controlOutcome: "unknown",
      });
    } finally {
      database.close();
    }
  });

  it.each(["evidence write", "commit"] as const)(
    "rolls back the AGY receipt, lifecycle and terminal witness when the %s fails",
    (fault) => {
      const { dir, file } = fixture();
      const id = ids[6]!;
      const facts = prepareAgyObservation(dir, id);
      const terminal = { outcome: "completed", rpcId: "observe-terminal", at: 2 };
      const reader = new DatabaseSync(file, { readOnly: true });
      const read = (database: DatabaseSync) =>
        database
          .prepare(
            "SELECT phase,result,ledger_row_state,preservation_state,settlement_state,evidence,submitted_intent_snapshot FROM managed_commands WHERE request_id=?",
          )
          .get(id);
      const before = read(reader);
      const prepare = DatabaseSync.prototype.prepare;
      const exec = DatabaseSync.prototype.exec;
      let writer: DatabaseSync | undefined;
      let duringEvidenceWrite: ReturnType<typeof read>;
      let duringCommit: ReturnType<typeof read>;
      const fail = new Error(`AGY ${fault} failure`);
      const evidenceWrite = vi
        .spyOn(DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: DatabaseSync, sql) {
          if (
            sql.startsWith(
              "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state=",
            )
          ) {
            writer = this;
            duringEvidenceWrite = read(this);
            if (fault === "evidence write") throw fail;
          }
          return prepare.call(this, sql);
        });
      const commit = vi
        .spyOn(DatabaseSync.prototype, "exec")
        .mockImplementation(function (this: DatabaseSync, sql) {
          if (this === writer && sql === "COMMIT") {
            duringCommit = read(this);
            if (fault === "commit") throw fail;
          }
          exec.call(this, sql);
        });
      try {
        expect(() =>
          observeManagedCommandCompletion(
            dir,
            facts.sessionId,
            { permitMissingRequestId: false },
            facts,
            {
              accepted: true,
              completed: true,
              completionObserved: true,
              requestId: id,
              controlOutcome: "accepted",
            },
            terminal,
          ),
        ).toThrow(fail);
        expect(JSON.parse(String(duringEvidenceWrite?.result))).toMatchObject({
          requestId: id,
          completed: true,
        });
        expect(duringEvidenceWrite?.evidence).toBe(before?.evidence);
        if (fault === "commit") {
          expect(duringCommit).toMatchObject({
            phase: "resolved",
            ledger_row_state: "resolved",
            preservation_state: "not-applicable",
            settlement_state: "completed",
            submitted_intent_snapshot: before?.submitted_intent_snapshot,
          });
          expect(JSON.parse(String(duringCommit?.evidence))).toMatchObject({
            agyPromptTerminal: terminal,
          });
        } else expect(duringCommit).toBeUndefined();
        expect(read(reader)).toEqual(before);
      } finally {
        commit.mockRestore();
        evidenceWrite.mockRestore();
        reader.close();
      }
    },
  );

  it("withholds a failed native completion and preserves the three-layer fence", () => {
    const { dir, file } = fixture();
    const id = ids[2]!;
    const facts = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      nativeId: "native-failed",
      workspaceId: "workspace-a",
      runtimeBootId: "boot-a",
    };
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
    finishManagedCommand(dir, id, { accepted: true, completed: false, requestId: id });
    observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: false }, facts, {
      accepted: false,
      completed: false,
      completionObserved: false,
      controlOutcome: "unknown",
      reason: "process-exit",
      requestId: id,
    });
    const database = new DatabaseSync(file);
    try {
      const receipt = database
        .prepare(
          "SELECT phase,result,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
        )
        .get(id) as Record<string, unknown>;
      expect(receipt.phase).toBe("resolved");
      expect(JSON.parse(String(receipt.result))).toMatchObject({
        accepted: false,
        completed: false,
        completionObserved: false,
        controlOutcome: "unknown",
      });
      expect(receipt.ledger_row_state).toBe("resolved");
      expect(receipt.preservation_state).toBe("unknown-unproven");
      expect(receipt.settlement_state).toBe("withheld");
    } finally {
      database.close();
    }
  });

  it("binds completion observation to the exact request id", () => {
    const { dir, file } = fixture();
    const first = ids[0]!;
    const second = ids[1]!;
    claimManagedCommand(dir, first, "session", "fingerprint-a", "dev-a", evidence);
    claimManagedCommand(dir, second, "session", "fingerprint-b", "dev-a", evidence);
    finishManagedCommand(dir, first, { accepted: true, completed: false, requestId: first });
    finishManagedCommand(dir, second, { accepted: true, completed: false, requestId: second });
    observeManagedCommandCompletion(
      dir,
      "session",
      { permitMissingRequestId: true },
      { operation: "send", executionMode: "claude-managed" },
      { accepted: true, completed: true, requestId: first },
    );
    const database = new DatabaseSync(file);
    try {
      const rows = database
        .prepare(
          "SELECT request_id,result FROM managed_commands WHERE session_id=? ORDER BY request_id",
        )
        .all("session") as Array<{ request_id: string; result: string }>;
      const byId = new Map(rows.map((row) => [row.request_id, JSON.parse(row.result)]));
      expect(byId.get(first)).toMatchObject({ completed: true, requestId: first });
      expect(byId.get(second)).toMatchObject({ completed: false, requestId: second });
    } finally {
      database.close();
    }
  });

  it("keeps AGY receipts fenced when the native completion has no request id", () => {
    const { dir, file } = fixture();
    const id = ids[0]!;
    const facts = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace-a",
      runtimeBootId: "boot-a",
    };
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
    finishManagedCommand(dir, id, { accepted: true, completed: false, requestId: id });
    observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: false }, facts, {
      accepted: true,
      completed: true,
      requestId: "",
    });
    const database = new DatabaseSync(file);
    try {
      expect(
        database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id),
      ).toMatchObject({
        result: JSON.stringify({ accepted: true, completed: false, requestId: id }),
      });
    } finally {
      database.close();
    }
  });

  it("fails closed when a completion observation omits its execution mode", () => {
    const { dir, file } = fixture();
    const id = ids[0]!;
    const facts = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace-a",
      runtimeBootId: "boot-a",
    };
    claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
    finishManagedCommand(dir, id, { accepted: true, completed: false, requestId: id });
    observeManagedCommandCompletion(
      dir,
      "session",
      { permitMissingRequestId: false },
      {
        operation: "send",
      } as Record<string, string>,
      {
        accepted: true,
        completed: true,
        requestId: id,
      },
    );
    const database = new DatabaseSync(file);
    try {
      expect(
        JSON.parse(
          (
            database.prepare("SELECT result FROM managed_commands WHERE request_id=?").get(id) as {
              result: string;
            }
          ).result,
        ).completed,
      ).toBe(false);
    } finally {
      database.close();
    }
  });

  it("keeps AGY receipts fenced for NULL and mismatched request ids", () => {
    const { dir, file } = fixture();
    const first = ids[4]!;
    const second = ids[5]!;
    const facts = {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace-a",
      runtimeBootId: "boot-a",
    };
    for (const id of [first, second]) {
      claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
      finishManagedCommand(dir, id, { accepted: true, completed: false, requestId: id });
    }
    for (const requestId of [null, ids[6]!])
      observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: false }, facts, {
        accepted: true,
        completed: true,
        requestId,
      });
    const database = new DatabaseSync(file);
    try {
      const rows = database
        .prepare(
          "SELECT result FROM managed_commands WHERE request_id IN (?,?) ORDER BY request_id",
        )
        .all(first, second) as Array<{ result: string }>;
      expect(rows.map((row) => JSON.parse(row.result).completed)).toEqual([false, false]);
    } finally {
      database.close();
    }
  });

  it("uses one unique Claude or DSH native evidence match for legacy empty request ids", () => {
    const { dir, file } = fixture();
    const claudeId = ids[0]!;
    const dshId = ids[1]!;
    const claudeFacts = {
      operation: "stop",
      executionMode: "claude-follower",
      nativeId: "claude-native",
      turnId: "claude-turn",
    };
    const dshFacts = {
      operation: "stop",
      executionMode: "dsh-follower",
      nativeId: "dsh-native",
      runtimeId: "dsh-runtime",
      turnId: "dsh-turn",
      stopGuard: "turn-scoped",
    };
    claimManagedCommand(dir, claudeId, "session", "claude", "dev-a", claudeFacts);
    claimManagedCommand(dir, dshId, "session", "dsh", "dev-a", dshFacts);
    finishManagedCommand(dir, claudeId, { accepted: true, completed: false, requestId: claudeId });
    finishManagedCommand(dir, dshId, { accepted: true, completed: false, requestId: dshId });
    observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: true }, claudeFacts, {
      accepted: true,
      completed: true,
      requestId: "",
      turnId: "claude-turn",
    });
    observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: true }, dshFacts, {
      accepted: true,
      completed: true,
      requestId: null,
      turnId: "dsh-turn",
    });
    const database = new DatabaseSync(file);
    try {
      const rows = database
        .prepare(
          "SELECT request_id,result FROM managed_commands WHERE request_id IN (?,?) ORDER BY request_id",
        )
        .all(claudeId, dshId) as Array<{ request_id: string; result: string }>;
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => JSON.parse(row.result).completed)).toEqual([true, true]);
    } finally {
      database.close();
    }
  });

  it("rejects a legacy empty id when native evidence is shared by two commands", () => {
    const { dir, file } = fixture();
    const first = ids[2]!;
    const second = ids[3]!;
    const facts = {
      operation: "stop",
      executionMode: "claude-follower",
      nativeId: "claude-native",
      turnId: "same-turn",
    };
    for (const id of [first, second]) {
      claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
      finishManagedCommand(dir, id, { accepted: true, completed: false, requestId: id });
    }
    observeManagedCommandCompletion(dir, "session", { permitMissingRequestId: true }, facts, {
      accepted: true,
      completed: true,
      requestId: "",
      turnId: "same-turn",
    });
    const database = new DatabaseSync(file);
    try {
      const rows = database
        .prepare(
          "SELECT result FROM managed_commands WHERE request_id IN (?,?) ORDER BY request_id",
        )
        .all(first, second) as Array<{ result: string }>;
      expect(rows.map((row) => JSON.parse(row.result).completed)).toEqual([false, false]);
    } finally {
      database.close();
    }
  });

  it("skips settled-looking contradictions before the batch limit and still prunes a historical receipt", () => {
    const { dir, file } = fixture();
    const blocked = [
      ["prepared", accepted],
      ["dispatched", accepted],
      ["resolved", { ...accepted, controlOutcome: "unknown" }],
      ["resolved", { ...accepted, reason: "control-outcome-unconfirmed" }],
      ["resolved", { ...accepted, outcome: "unknown" }],
      ["resolved", { ...accepted, outcome: "unknown", controlOutcome: "accepted" }],
      ["resolved", { ...refused, outcome: "unknown" }],
      ["resolved", { ...accepted, controlOutcome: "accepted", status: "unknown" }],
      ["resolved", { ...accepted, controlOutcome: "accepted", status: "not-dispatched" }],
      ["resolved", { ...accepted, status: "not-dispatched" }],
      ["resolved", { ...accepted, completed: "true" }],
      ["resolved", { ...accepted, completionObserved: "true" }],
      ["resolved", { ...refused, status: "accepted" }],
      ["resolved", { ...refused, completed: true }],
      ["resolved", { ...refused, completionObserved: true }],
      ["resolved", { ...refused, completionObserved: "false" }],
      ["resolved", { ...refused, nativeMessageId: ids[2] }],
      ["resolved", { ...refused, nativeRequestId: ids[2] }],
      ["resolved", { ...refused, turnId: "written-turn" }],
      ["resolved", { ...refused, agyFirstPromptWritten: true }],
      ["resolved", { ...refused, agyPromptTerminal: { turnId: "terminal-turn" } }],
      ["resolved", { ...refused, queuedSubmission: { id: "local-item" } }],
      ["resolved", { ...refused, accepted: true }],
      ["resolved", { ...accepted, accepted: false, controlOutcome: "accepted" }],
      ["resolved", { ...accepted, accepted: "true", controlOutcome: "accepted" }],
      ["resolved", { ...accepted, controlOutcome: null }],
      ["resolved", "invalid-json"],
      ["resolved", accepted, "invalid-evidence"],
    ] as const;
    const controls = [
      accepted,
      { ...accepted, status: "waiting-for-owner" },
      { ...accepted, controlOutcome: "accepted", status: "queued" },
      { reconciled: true, completed: true, live: accepted.live },
      { ...accepted, status: "cancelled", completed: true },
      { ...refused, turnId: "target-turn", completionObserved: false },
    ];
    for (const [index, result] of controls.entries()) {
      const facts = index === 5 ? { ...evidence, operation: "stop" } : evidence;
      claimManagedCommand(dir, ids[index], "session", "historical", "dev-a", facts);
      finishManagedCommand(dir, ids[index], result);
    }
    const now = 50_000;
    const db = new DatabaseSync(file);
    try {
      const insert = db.prepare(`INSERT INTO managed_commands
        (request_id,session_id,fingerprint,phase,result,device_id,evidence)
        VALUES (?,'session','fixture',?,?,'dev-a',?)`);
      const deadline = db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?");
      for (const [index, [phase, result, facts = JSON.stringify(evidence)]] of blocked.entries()) {
        for (let copy = 0; copy < 40; copy++) {
          const requestId = `${index}-${copy}`;
          insert.run(
            requestId,
            phase,
            typeof result === "string" ? result : JSON.stringify(result),
            facts,
          );
          deadline.run(copy < 39 ? now - 2 : null, requestId);
        }
      }
      const readOthers = db.prepare(
        "SELECT * FROM managed_commands WHERE fingerprint='fixture' ORDER BY request_id",
      );
      const before = readOthers.all();
      for (const [index, result] of controls.entries()) {
        deadline.run(now - 1, ids[index]);
        expect(replayManagedCommand(dir, ids[index], "historical")).toEqual(result);
      }
      expect(pruneManagedCommandReceipts(dir, now)).toBe(controls.length);
      expect(readOthers.all()).toEqual(before);
      for (const [index, { live: _live, ...verdict }] of controls.entries())
        expect(replayManagedCommand(dir, ids[index], "historical")).toEqual(verdict);
      expect(pruneManagedCommandReceipts(dir, now)).toBe(0);
      expect(readOthers.all()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it("preserves released task evidence until independently resolved, then prunes the refusal", () => {
    const { dir, file } = fixture();
    const id = ids[0];
    const unrelated = ids[1];
    claimManagedCommand(dir, id, "session", "refusal", "dev-a", evidence);
    finishManagedCommand(dir, id, refused);
    claimManagedCommand(dir, unrelated, "session", "refusal", "dev-a", evidence);
    finishManagedCommand(dir, unrelated, refused);
    new LeadRegistry(dir, "boot").get("lead");
    const now = 50_000;
    const db = new DatabaseSync(file);
    try {
      // Install the real trigger: assigning result on an already refused command also releases this row.
      retainReleasedWorkerTasks(db, "lead", "lane", "session");
      const released = db.prepare(
        "INSERT INTO orchestration_released_worker_tasks VALUES (?, ?, NULL, '[]', ?)",
      );
      released.run("session", id, now - 2);
      released.run("different-session", unrelated, now - 2);
      db.prepare("UPDATE managed_commands SET prune_after=? WHERE fingerprint='refusal'").run(
        now - 1,
      );
      const read = db.prepare("SELECT * FROM managed_commands WHERE request_id=?");
      const before = read.get(id);
      expect(isReleasedWorkerTurn(db, "session", [id])).toBe(true);
      const prunedWhileReleased = pruneManagedCommandReceipts(dir, now);
      expect(isReleasedWorkerTurn(db, "session", [id])).toBe(true);
      expect(isReleasedWorkerTurn(db, "different-session", [unrelated])).toBe(true);
      expect(prunedWhileReleased).toBe(1);
      expect(read.get(id)).toEqual(before);
      const { live: _live, ...verdict } = refused;
      expect(replayManagedCommand(dir, unrelated, "refusal")).toEqual(verdict);

      expect(bindReleasedWorkerTurn(dir, "session", id, "verified-turn")).toBe(true);
      expect(pruneManagedCommandReceipts(dir, now)).toBe(1);
      expect(isReleasedWorkerTurn(db, "session", ["verified-turn"])).toBe(true);
      expect(replayManagedCommand(dir, id, "refusal")).toEqual(verdict);
    } finally {
      db.close();
    }
  });

  it.each([4095, 4096, 4097])("prunes only changed columns for a %i-byte field", (size) => {
    const { dir, file } = fixture();
    const input = "é".repeat(Math.floor((size - 2) / 2)) + "x".repeat((size - 2) % 2);
    expect(Buffer.byteLength(JSON.stringify(input), "utf8")).toBe(size);
    const now = 50_000;
    const deadlines = [null, 0, now + 1, now, now - 1, now - 1, now - 1] as const;
    const source = { ...evidence, input };
    const { live: _live, ...verdict } = accepted;
    const withResultPayload = { ...verdict, text: input };
    for (const [index] of deadlines.entries()) {
      const id = ids[index];
      const facts = index === 5 ? evidence : index === 6 ? { ...source, input: null } : source;
      claimManagedCommand(dir, id, "session", "fingerprint", "dev-a", facts);
      finishManagedCommand(dir, id, index >= 5 ? withResultPayload : verdict);
    }
    const db = new DatabaseSync(file);
    try {
      const deadline = db.prepare("UPDATE managed_commands SET prune_after=? WHERE request_id=?");
      for (const [index, value] of deadlines.entries()) deadline.run(value, ids[index]);
      db.exec("CREATE TABLE retention_updates (id TEXT NOT NULL, field TEXT NOT NULL)");
      for (const field of ["evidence", "result", "prune_after"]) {
        db.exec(`CREATE TRIGGER note_${field} AFTER UPDATE OF ${field} ON managed_commands
          BEGIN INSERT INTO retention_updates VALUES(NEW.request_id,'${field}'); END`);
      }
      const read = db.prepare("SELECT * FROM managed_commands ORDER BY request_id");
      const original = read.all();
      const writes = db.prepare("SELECT id,field FROM retention_updates ORDER BY id,field");
      expect(pruneManagedCommandReceipts(dir, now)).toBe(3);
      const compacted = size > 4096;
      const { input: _input, ...binding } = evidence;
      expect(read.all()).toEqual([
        { ...original[0], prune_after: now + week },
        ...original.slice(1, 4),
        {
          ...original[4],
          prune_after: 0,
          evidence: compacted ? JSON.stringify(binding) : original[4].evidence,
        },
        {
          ...original[5],
          prune_after: 0,
          evidence: JSON.stringify(binding),
          result: compacted ? JSON.stringify(verdict) : original[5].result,
        },
        {
          ...original[6],
          prune_after: 0,
          result: compacted ? JSON.stringify(verdict) : original[6].result,
        },
      ]);
      const expected = [
        { id: ids[0], field: "prune_after" },
        ...(compacted ? [{ id: ids[4], field: "evidence" }] : []),
        { id: ids[4], field: "prune_after" },
        { id: ids[5], field: "evidence" },
        { id: ids[5], field: "prune_after" },
        ...(compacted ? [{ id: ids[5], field: "result" }] : []),
        { id: ids[6], field: "prune_after" },
        ...(compacted ? [{ id: ids[6], field: "result" }] : []),
      ];
      expect(writes.all()).toEqual(expected);
      expect(pruneManagedCommandReceipts(dir, now - 1)).toBe(0);
      expect(pruneManagedCommandReceipts(dir, now)).toBe(0);
      expect(writes.all()).toEqual(expected);
      expect(readControlReceipt(dir, { requestId: ids[5], deviceId: "dev-a" })).toMatchObject({
        found: true,
        status: "accepted",
        sessionId: "session",
        workspaceId: "workspace-a",
        operation: "send",
        ack: compacted ? verdict : withResultPayload,
      });
      expect(readControlReceipt(dir, { requestId: ids[5], deviceId: "dev-b" })).toEqual({
        found: false,
        requestId: ids[5],
      });
    } finally {
      db.close();
    }
  });
});

describe("managed ledger reader lifetime", () => {
  it("does not create a ledger during reads, even with a retained runtime", () => {
    const { dir, file } = fixture();
    retain(dir);
    expect(readManagedRecord(dir, "a")).toBeNull();
    expect(listManagedRecords(dir)).toEqual([]);
    expect(readManagedCatalogSnapshot(dir)).toEqual({ records: [], complete: true });
    expect(replayManagedCommand(dir, "request", "input")).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("reads existing records and legacy receipts without migrating or chmodding", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "original" });
    const legacy = new DatabaseSync(file);
    legacy.exec("DROP TABLE managed_events; DROP TABLE managed_commands");
    legacy.close();
    if (process.platform !== "win32") chmodSync(file, 0o640);
    const before = statSync(file, { bigint: true });
    retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "original" });
    expect(listManagedRecords(dir)).toHaveLength(1);
    expect(readManagedCatalogSnapshot(dir).complete).toBe(true);
    expect(replayManagedCommand(dir, "request", "input")).toBeNull();
    expect(managedSessionHasUnknownCommands(dir, "a")).toBe(false);
    expect(readUnknownManagedCommands(dir, "a")).toEqual([]);
    expect(readManagedEvents(dir, "a", null, 50).events).toEqual([]);
    const after = statSync(file, { bigint: true });
    expect(after.mode).toBe(before.mode);
    expect(after.ctimeNs).toBe(before.ctimeNs);
    const check = new DatabaseSync(file, { readOnly: true });
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE name='managed_commands'").get(),
    ).toBeUndefined();
    check.close();
    // Actual writes still upgrade the old schema and restrict its permissions.
    expect(
      claimManagedCommand(dir, "request", "a", "input", null, { operation: "send" }),
    ).toBeNull();
    expect(replayManagedCommand(dir, "request", "input")).toMatchObject({
      reason: "request-interrupted",
    });
    if (process.platform !== "win32") expect(Number(statSync(file).mode) & 0o777).toBe(0o600);
  });

  it("reads committed data while another connection holds the writer lock", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "before" });
    retain(dir);
    const writer = new DatabaseSync(file);
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("UPDATE managed_sessions SET record=? WHERE id='a'")
        .run(JSON.stringify({ id: "a", title: "after" }));
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "before" });
      expect(listManagedRecords(dir)).toEqual([{ id: "a", title: "before" }]);
      expect(readManagedCatalogSnapshot(dir).records).toEqual([{ id: "a", title: "before" }]);
      // Opening an up-to-date writer must not perform DDL or BEGIN IMMEDIATE.
      openManagedLedger(dir)!.close();
      writer.exec("COMMIT");
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "after" });
    } finally {
      writer.close();
    }
  });

  it("installs the configured busy timeout before the first SQLite schema access", () => {
    const { dir } = fixture();
    saveManagedRecord(dir, { id: "a" });
    const exec = DatabaseSync.prototype.exec;
    const prepare = DatabaseSync.prototype.prepare;
    for (const timeout of [0, 731]) {
      const observed: number[] = [];
      const observe = vi
        .spyOn(DatabaseSync.prototype, "exec")
        .mockImplementation(function (this: DatabaseSync, sql) {
          if (sql.includes("CREATE TEMP TABLE IF NOT EXISTS managed_write_markers")) {
            observed.push(Number(prepare.call(this, "PRAGMA busy_timeout").get()?.timeout));
          }
          return exec.call(this, sql);
        });
      try {
        openManagedLedger(dir, false, timeout)!.close();
      } finally {
        observe.mockRestore();
      }
      expect(observed).toEqual([timeout]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps SQLite's read lock when checking permissions of its retained connection",
    () => {
      const { dir, file } = fixture();
      saveManagedRecord(dir, { id: "a" });
      const setup = new DatabaseSync(file);
      // Rollback journal mode lets a separate process test the main file's lock directly.
      setup.exec("PRAGMA journal_mode=DELETE");
      setup.close();
      retain(dir);
      withManagedLedgerReader(dir, (database) => {
        database.exec("BEGIN");
        try {
          expect(database.prepare("SELECT id FROM managed_sessions").get()).toEqual({ id: "a" });
          expect(readManagedRecord(dir, "a")).toEqual({ id: "a" });
          const competingWriter = spawnSync(
            process.execPath,
            [
              "-e",
              `const { DatabaseSync } = require('node:sqlite');
               const db = new DatabaseSync(process.argv[1]);
               try { db.exec('BEGIN EXCLUSIVE; ROLLBACK'); process.stdout.write('acquired'); }
               catch (error) { process.stdout.write(String(error.errcode)); }
               finally { db.close(); }`,
              file,
            ],
            { encoding: "utf8", timeout: 3000 },
          );
          expect(competingWriter.error).toBeUndefined();
          expect(competingWriter.status).toBe(0);
          expect(competingWriter.stdout).toBe("5"); // SQLITE_BUSY
        } finally {
          database.exec("ROLLBACK");
        }
      });
    },
  );

  it("keeps shared readers until the final owner releases and detects replacement", () => {
    const { dir, file } = fixture();
    saveManagedRecord(dir, { id: "a", title: "before" });
    const first = retain(dir);
    const second = retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "before" });
    first();
    first();
    saveManagedRecord(dir, { id: "a", title: "after" });
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "after" });
    second();
    // With no retained reader there are no handles preventing a move on Windows.
    renameSync(file, `${file}.old`);
    saveManagedRecord(dir, { id: "a", title: "replacement" });
    retain(dir);
    expect(readManagedRecord(dir, "a")).toMatchObject({ title: "replacement" });
    const existing = new DatabaseSync(file);
    existing.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    existing.close();
    if (process.platform !== "win32") {
      // Unix permits atomically replacing an open file; a reader must not stick to its inode.
      const fresh = `${file}.new`;
      const replacement = new DatabaseSync(fresh);
      replacement.exec("CREATE TABLE managed_sessions(id TEXT PRIMARY KEY,record TEXT NOT NULL)");
      replacement
        .prepare("INSERT INTO managed_sessions VALUES('a',?)")
        .run(JSON.stringify({ id: "a", title: "atomic" }));
      replacement.close();
      renameSync(fresh, file);
      expect(readManagedRecord(dir, "a")).toMatchObject({ title: "atomic" });
    }
  });

  it("can cycle more than four directories and reopen evicted readers", () => {
    const dirs = Array.from({ length: 6 }, (_, i) => {
      const { dir } = fixture();
      saveManagedRecord(dir, { id: "a", title: String(i) });
      retain(dir);
      return dir;
    });
    for (let pass = 0; pass < 2; pass += 1)
      dirs.forEach((dir, i) =>
        expect(readManagedRecord(dir, "a")).toMatchObject({ title: String(i) }),
      );
  });
});

it("keeps existing history rows and their sequence unchanged when identical turns replay", () => {
  const { dir, file } = fixture();
  const record = {
    id: "session",
    workspace_id: "workspace",
    workspace: path.join(dir, "workspace"),
    home: path.join(dir, "home"),
    native_id: "native",
    snapshot: { revision: 0 },
  };
  saveManagedRecord(dir, record);
  const save = createManagedSnapshotWriter(dir, record);
  let revision = 0;
  const state = { nativeId: "native", record, snapshot: () => ({ revision: ++revision }) };
  const first = { id: "first", content: "saved reply", turn_meta: { duration_ms: 10 } };
  const second = { id: "second", content: "next reply" };
  save(state, [first, second]);

  const ledger = new DatabaseSync(file);
  try {
    ledger.exec(`
      CREATE TABLE event_writes (event_id TEXT NOT NULL);
      CREATE TRIGGER count_event_update AFTER UPDATE ON managed_events
      BEGIN INSERT INTO event_writes VALUES (new.event_id); END;
    `);
    save(state, [first, second]);
    expect(ledger.prepare("SELECT * FROM event_writes").all()).toEqual([]);
    expect(
      ledger.prepare("SELECT seq FROM sqlite_sequence WHERE name='managed_events'").get(),
    ).toMatchObject({ seq: 2 });

    save(state, [{ ...first, content: "do not overwrite", turn_meta: { duration_ms: 11 } }]);
    expect(ledger.prepare("SELECT * FROM event_writes").all()).toEqual([{ event_id: "first" }]);
    const row = ledger.prepare("SELECT event FROM managed_events WHERE event_id='first'").get();
    expect(JSON.parse(String(row?.event))).toMatchObject({
      content: "saved reply",
      turn_meta: { duration_ms: 11 },
    });
  } finally {
    ledger.close();
  }
});
