import type { DatabaseSync } from "node:sqlite";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { isProvenAgySendCompletion } from "../managed/submitted-intent-replay";

export type WorkerUnknownState = "unknown-unproven" | "unknown-fenced";

/** The assignment identity required before an unknown result may be preserved. */
export type WorkerUnknownScope = Readonly<{
  leadId: string;
  laneId: string;
  workerId: string;
  workspaceId: string;
  deviceId: string;
  runtimeBootId: string;
}>;

type JsonRecord = Record<string, unknown>;

function record(value: string | null): JsonRecord {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : {};
  } catch {
    return {};
  }
}

function timestamp(value: unknown, defaultValue: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : defaultValue;
}

function workerUnknownSince(current: JsonRecord, now: number): number {
  return timestamp(current.unknownSince, now);
}

function unknownResult(
  current: JsonRecord,
  reason: string | undefined,
  now: number,
  scope?: WorkerUnknownScope,
): JsonRecord {
  return {
    ...current,
    accepted: false,
    completed: false,
    controlOutcome: "unknown",
    outcome: "unknown",
    reason: reason || "control-outcome-unconfirmed",
    unknownSince: workerUnknownSince(current, now),
    workerUnknownPreserved: true,
    ...(scope && { workerUnknownScope: { ...scope } }),
  };
}

function validScope(scope: WorkerUnknownScope | undefined): scope is WorkerUnknownScope {
  return (
    scope !== undefined &&
    [scope.leadId, scope.laneId, scope.workerId, scope.workspaceId, scope.deviceId].every(
      (value) => typeof value === "string" && value.length > 0,
    ) &&
    scope.runtimeBootId.length > 0
  );
}

function dispatchMatchesScope(
  database: DatabaseSync,
  requestId: string,
  scope: WorkerUnknownScope,
): boolean {
  const table = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'")
    .get();
  if (!table) return false;
  const columns = database.prepare("PRAGMA table_info(worker_dispatches)").all() as Array<{
    name?: unknown;
  }>;
  if (!columns.some(({ name }) => name === "lane_id")) return false;
  const row = database
    .prepare(
      "SELECT lead_id,lane_id,worker_id,workspace_id,device_id FROM worker_dispatches WHERE request_id=?",
    )
    .get(requestId) as
    | {
        lead_id?: unknown;
        lane_id?: unknown;
        worker_id?: unknown;
        workspace_id?: unknown;
        device_id?: unknown;
      }
    | undefined;
  if (
    !(
      row?.lead_id === scope.leadId &&
      row.lane_id === scope.laneId &&
      row.worker_id === scope.workerId &&
      row.workspace_id === scope.workspaceId &&
      row.device_id === scope.deviceId
    )
  )
    return false;
  const command = database
    .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
    .get(requestId) as { evidence?: string | null } | undefined;
  return record(command?.evidence ?? null).runtimeBootId === scope.runtimeBootId;
}

function isSettledTerminal(
  result: JsonRecord,
  evidence: JsonRecord,
  submittedIntentSnapshot: unknown,
  ledgerRowState: string | null | undefined,
  settlementState: string | null | undefined,
  rowIdentity?: Parameters<typeof isProvenAgySendCompletion>[4],
): boolean {
  if (settlementState === "rejected") return true;
  if (settlementState === "completed")
    return isProvenAgySendCompletion(
      result,
      evidence,
      submittedIntentSnapshot,
      undefined,
      rowIdentity,
    );
  if (settlementState === "withheld" || result.controlOutcome === "unknown") return false;
  if (ledgerRowState !== "resolved") return false;
  if (
    result.accepted === true &&
    result.completed === true &&
    result.completionObserved !== false &&
    result.controlOutcome !== "cancelled"
  )
    return true;
  return result.controlOutcome === "not-dispatched" || result.controlOutcome === "cancelled";
}

function classifyReconciledUnknown(
  current: JsonRecord,
  lifecycle: {
    phase: string | null | undefined;
    ledgerRowState: string | null | undefined;
    preservationState: string | null | undefined;
    settlementState: string | null | undefined;
  },
  binding: { state: WorkerUnknownState; binding: string | null },
  sequence: number,
  now: number,
): {
  result: JsonRecord;
  phase: string;
  ledgerRowState: string;
  preservationState: WorkerUnknownState;
  settlementState: "withheld";
} {
  // F05/F08 are already fenced debts. Reconciliation is a retryable read, not
  // a lifecycle transition. In particular, never turn a dispatched row into
  // resolved while the late-terminal fence is still withheld.
  const fenced =
    lifecycle.preservationState === "unknown-fenced" && lifecycle.settlementState === "withheld";
  const phase =
    lifecycle.phase === "prepared" ||
    lifecycle.phase === "dispatched" ||
    lifecycle.phase === "resolved"
      ? lifecycle.phase
      : lifecycle.ledgerRowState === "prepared" ||
          lifecycle.ledgerRowState === "dispatched" ||
          lifecycle.ledgerRowState === "resolved"
        ? lifecycle.ledgerRowState
        : "resolved";
  const ledgerRowState = fenced
    ? lifecycle.ledgerRowState === "prepared" ||
      lifecycle.ledgerRowState === "dispatched" ||
      lifecycle.ledgerRowState === "resolved"
      ? lifecycle.ledgerRowState
      : phase
    : phase;
  const preservationState = fenced ? "unknown-fenced" : binding.state;
  const result = {
    ...unknownResult(current, String(current.reason || ""), now),
    preservationState,
    ledgerRowState,
    settlementState: "withheld",
    observationSequence: sequence,
  };
  return {
    result,
    phase,
    ledgerRowState,
    preservationState,
    settlementState: "withheld",
  };
}

/** Keep an existing command row explicitly unknown without adding a table or changing its phase. */
export function preserveWorkerUnknown(
  dataDir: string,
  requestId: string,
  reason?: string,
  now = Date.now(),
  scope?: WorkerUnknownScope,
): { unknownSince: number } | undefined {
  if (scope !== undefined && !validScope(scope)) return;
  const database = openManagedLedger(dataDir, false, 0);
  if (!database) return;
  try {
    beginManagedLedgerWrite(database);
    const row = database
      .prepare("SELECT result FROM managed_commands WHERE request_id=?")
      .get(requestId) as { result: string | null } | undefined;
    if (!row) {
      database.exec("COMMIT");
      return;
    }
    // A production worker_send must prove the durable assignment before its
    // unknown result can be written back. Request-only writes could preserve a
    // result from a different lane after reassignment.
    if (scope && !dispatchMatchesScope(database, requestId, scope)) {
      database.exec("COMMIT");
      return;
    }
    const next = unknownResult(record(row.result), reason, now, scope);
    database
      .prepare(
        "UPDATE managed_commands SET phase=CASE WHEN phase='dispatched' THEN 'resolved' ELSE phase END, ledger_row_state='resolved', preservation_state='unknown-unproven', settlement_state='withheld', result=? WHERE request_id=?",
      )
      .run(JSON.stringify(next), requestId);
    database.exec("COMMIT");
    return { unknownSince: next.unknownSince as number };
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

/** Automatic review/retry paths must not select a lane with an unresolved unknown dispatch. */
export function hasUnknownWorkerDispatch(
  dataDir: string,
  leadId: string,
  workerId: string,
  laneId?: string,
): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        if (
          database
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'")
            .get() === undefined
        )
          return false;
        const columns = database.prepare("PRAGMA table_info(worker_dispatches)").all() as Array<{
          name?: unknown;
        }>;
        if (laneId && !columns.some(({ name }) => name === "lane_id")) return false;
        const lane = laneId ? " AND lane_id=?" : "";
        const args = laneId ? [leadId, workerId, laneId] : [leadId, workerId];
        return (
          database
            .prepare(
              `SELECT 1 FROM worker_dispatches WHERE lead_id=? AND worker_id=?${lane} AND status='unknown' LIMIT 1`,
            )
            .get(...args) !== undefined
        );
      },
      "no-wait",
    ) ?? false
  );
}

/** Unknown worker debt remains visible even after another writer resolves the command phase. */
export function hasUnknownWorkerCommand(
  dataDir: string,
  sessionId: string,
  laneId?: string,
): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        const commandTable = database
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_commands'")
          .get();
        if (commandTable) {
          const commands = database
            .prepare(
              "SELECT result FROM managed_commands WHERE session_id=? AND json_valid(result) AND json_extract(result,'$.workerUnknownPreserved')=1",
            )
            .all(sessionId) as Array<{ result?: string | null }>;
          for (const command of commands) {
            if (!laneId) return true;
            const scope = record(command.result ?? null).workerUnknownScope;
            if (!scope || typeof scope !== "object" || Array.isArray(scope)) return true;
            if ((scope as JsonRecord).laneId === laneId) return true;
          }
        }
        const dispatchTable = database
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'")
          .get();
        if (!dispatchTable) return false;
        const columns = database.prepare("PRAGMA table_info(worker_dispatches)").all() as Array<{
          name?: unknown;
        }>;
        if (!columns.some(({ name }) => name === "lane_id")) return true;
        const rows = database
          .prepare("SELECT lane_id FROM worker_dispatches WHERE worker_id=? AND status='unknown'")
          .all(sessionId) as Array<{ lane_id?: unknown }>;
        return rows.some(({ lane_id }) => !lane_id || !laneId || lane_id === laneId);
      },
      "no-wait",
    ) ?? false
  );
}

/** Pending send/steer fences are scoped to the durable Worker lane. */
export function hasPendingWorkerCommandForLane(
  dataDir: string,
  sessionId: string,
  laneId: string,
): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        const rows = database
          .prepare(
            "SELECT request_id,evidence FROM managed_commands WHERE session_id=? AND phase IN ('prepared','dispatched')",
          )
          .all(sessionId) as Array<{ request_id?: unknown; evidence?: string | null }>;
        const dispatchTable = database
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_dispatches'")
          .get();
        for (const row of rows) {
          const evidence = record(row.evidence ?? null);
          if (!row.evidence || !["send", "steer"].includes(String(evidence.operation))) return true;
          if (!dispatchTable || typeof row.request_id !== "string") return true;
          const dispatch = database
            .prepare("SELECT lane_id,worker_id FROM worker_dispatches WHERE request_id=?")
            .get(row.request_id) as { lane_id?: unknown; worker_id?: unknown } | undefined;
          if (
            dispatch?.worker_id !== sessionId ||
            typeof dispatch.lane_id !== "string" ||
            dispatch.lane_id === laneId
          )
            return true;
        }
        return false;
      },
      "no-wait",
    ) ?? false
  );
}

function stateForBinding(
  database: DatabaseSync,
  sessionId: string,
): { state: WorkerUnknownState; binding: string | null } {
  if (
    database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_bindings'")
      .get() === undefined
  )
    return { state: "unknown-unproven", binding: null };
  const binding = database
    .prepare(
      "SELECT storage_scope AS storageScope, slot_id AS slotId, retired_at AS retiredAt " +
        "FROM managed_bindings WHERE session_id=?",
    )
    .get(sessionId) as
    | { storageScope: string; slotId: string | null; retiredAt: number | null }
    | undefined;
  if (!binding) return { state: "unknown-unproven", binding: null };
  if (binding.retiredAt !== null) return { state: "unknown-fenced", binding: "retired" };
  if (binding.storageScope !== "shared-slot")
    return { state: "unknown-unproven", binding: "active" };
  if (
    database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_shared_slot_leases'",
      )
      .get() === undefined
  )
    return { state: "unknown-fenced", binding: "lease-missing" };
  const lease = database
    .prepare(
      "SELECT state FROM managed_shared_slot_leases " +
        "WHERE slot_id=? ORDER BY lease_epoch DESC LIMIT 1",
    )
    .get(binding.slotId) as { state: string } | undefined;
  return lease?.state === "active"
    ? { state: "unknown-unproven", binding: "active" }
    : { state: "unknown-fenced", binding: lease?.state || "missing" };
}

/**
 * Re-derives unknown state after a host restart from binding, lease and event
 * facts. It never creates a snapshot or grants a new write permit.
 */
export function reconcileWorkerUnknownStates(dataDir: string, now = Date.now()): number {
  const database = openManagedLedger(dataDir, false, 0);
  if (!database) return 0;
  try {
    if (
      database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_dispatches'")
        .get() === undefined
    )
      return 0;
    beginManagedLedgerWrite(database);
    const rows = database
      .prepare(
        "SELECT request_id AS requestId, worker_id AS workerId " +
          "FROM worker_dispatches WHERE status='unknown'",
      )
      .all() as Array<{ requestId: string; workerId: string }>;
    const readCommand = database.prepare(
      "SELECT phase,result,evidence,submitted_intent_snapshot,fingerprint,session_id,device_id,ledger_row_state,preservation_state,settlement_state " +
        "FROM managed_commands WHERE request_id=?",
    );
    const readSequence = database.prepare(
      "SELECT COALESCE(MAX(sequence),0) AS sequence FROM managed_events WHERE session_id=?",
    );
    const update = database.prepare(
      "UPDATE managed_commands SET phase=?,result=?,ledger_row_state=?,preservation_state=?,settlement_state=? " +
        "WHERE request_id=?",
    );
    let changed = 0;
    for (const row of rows) {
      const command = readCommand.get(row.requestId) as
        | {
            phase: string | null;
            result: string | null;
            evidence: string | null;
            submitted_intent_snapshot: string | null;
            fingerprint: string;
            session_id: string;
            device_id: string;
            ledger_row_state?: string | null;
            preservation_state?: string | null;
            settlement_state?: string | null;
          }
        | undefined;
      if (!command) continue;
      const current = record(command.result);
      const currentEvidence = record(command.evidence);
      let submittedIntentSnapshot: unknown;
      try {
        submittedIntentSnapshot = command.submitted_intent_snapshot
          ? JSON.parse(command.submitted_intent_snapshot)
          : null;
      } catch {
        submittedIntentSnapshot = null;
      }
      if (
        isSettledTerminal(
          current,
          currentEvidence,
          submittedIntentSnapshot,
          command.ledger_row_state,
          command.settlement_state,
          {
            requestId: row.requestId,
            sessionId: command.session_id,
            deviceId: command.device_id,
            fingerprint: command.fingerprint,
            operation:
              typeof currentEvidence.operation === "string" ? currentEvidence.operation : undefined,
            workspaceId:
              typeof currentEvidence.workspaceId === "string"
                ? currentEvidence.workspaceId
                : undefined,
            runtimeBootId:
              typeof currentEvidence.runtimeBootId === "string"
                ? currentEvidence.runtimeBootId
                : undefined,
            nativeId:
              typeof currentEvidence.nativeId === "string" ? currentEvidence.nativeId : undefined,
            physicalLibraryIdentity:
              typeof currentEvidence.cliDatabaseIdentity === "string"
                ? currentEvidence.cliDatabaseIdentity
                : undefined,
          },
        )
      )
        continue;
      const derived = stateForBinding(database, row.workerId);
      const sequence = Number(readSequence.get(row.workerId)?.sequence ?? 0);
      const classified = classifyReconciledUnknown(
        current,
        {
          phase: command.phase,
          ledgerRowState: command.ledger_row_state,
          preservationState: command.preservation_state,
          settlementState: command.settlement_state,
        },
        derived,
        Number.isSafeInteger(sequence) ? sequence : 0,
        now,
      );
      const outcome = update.run(
        classified.phase,
        JSON.stringify(classified.result),
        classified.ledgerRowState,
        classified.preservationState,
        classified.settlementState,
        row.requestId,
      );
      if (outcome.changes > 0) changed += 1;
    }
    database.exec("COMMIT");
    return changed;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}
