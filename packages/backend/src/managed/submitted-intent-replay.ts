import type { DatabaseSync } from "node:sqlite";

export type ManagedCommandReplayRow = {
  session_id: string;
  device_id?: string | null;
  fingerprint: string;
  phase: string;
  result: string | null;
  evidence?: string | null;
  submitted_intent_snapshot?: string | null;
  ledger_row_state?: string | null;
  preservation_state?: string | null;
  settlement_state?: string | null;
};

const AGY_OPERATIONS = new Set(["send", "settings", "create", "antigravity-create"]);

/**
 * The submitted-intent state machine is only for direct AGY managed work.
 * Queue/private-evidence rows share the table and execution mode, but their
 * own proof chain remains authoritative and must not be reclassified here.
 */
export function isAgyManagedProfileEvidence(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  return (
    evidence.executionMode === "antigravity-acp-managed" &&
    typeof evidence.operation === "string" &&
    AGY_OPERATIONS.has(evidence.operation) &&
    // Direct AGY entries carry a native/lease identity. Queue and orchestration
    // receipts may share the execution mode while using their own proof chain.
    (evidence.operation === "create" ||
      typeof evidence.nativeId === "string" ||
      evidence.agyLease !== undefined ||
      typeof evidence.agyCreateSessionId === "string" ||
      typeof evidence.cliDatabaseIdentity === "string") &&
    evidence.serialQueueBound !== true &&
    evidence.queueProofV1 === undefined &&
    evidence.queueTailV1 === undefined &&
    evidence.archivedQueueDiscard === undefined &&
    evidence.queuedWithdrawal === undefined
  );
}

export function normalizeManagedStates(database: DatabaseSync): void {
  database.exec(`
    UPDATE managed_commands
    SET ledger_row_state=CASE WHEN phase='resolved' THEN 'resolved' ELSE 'prepared' END,
        preservation_state=CASE
          WHEN json_extract(result,'$.controlOutcome')='not-dispatched' THEN 'not-applicable'
          WHEN json_extract(result,'$.accepted')=1 AND json_extract(result,'$.completed')=1
            AND json_extract(result,'$.controlOutcome')='accepted'
            AND (json_type(evidence,'$.agyPromptTerminal') IS NOT NULL OR json_type(evidence,'$.nativeId')='text')
            THEN 'not-applicable'
          WHEN phase='resolved' THEN 'unknown-unproven'
          ELSE 'not-applicable'
        END,
        settlement_state=CASE
          WHEN json_extract(result,'$.controlOutcome')='not-dispatched' THEN 'rejected'
          WHEN json_extract(result,'$.accepted')=1 AND json_extract(result,'$.completed')=1
            AND json_extract(result,'$.controlOutcome')='accepted'
            AND (json_type(evidence,'$.agyPromptTerminal') IS NOT NULL OR json_type(evidence,'$.nativeId')='text')
            THEN 'completed'
          WHEN phase='resolved' THEN 'withheld'
          ELSE 'pending'
        END
    WHERE submitted_intent_snapshot IS NULL
      AND json_valid(evidence)
      AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
      AND json_extract(evidence,'$.operation') IN ('send','settings','create','antigravity-create')
      AND (
        json_extract(evidence,'$.operation')='create' OR
        json_type(evidence,'$.nativeId')='text' OR
        json_type(evidence,'$.agyLease')='object' OR
        json_type(evidence,'$.agyCreateSessionId')='text' OR
        json_type(evidence,'$.cliDatabaseIdentity')='text'
      )
      AND COALESCE(json_extract(evidence,'$.serialQueueBound'),0)<>1
      AND json_type(evidence,'$.queueProofV1') IS NULL
      AND json_type(evidence,'$.queueTailV1') IS NULL
      AND json_type(evidence,'$.archivedQueueDiscard') IS NULL
      AND json_type(evidence,'$.queuedWithdrawal') IS NULL
      AND NOT (
        json_extract(result,'$.accepted')=1 AND
        json_extract(result,'$.completed')=1 AND
        json_extract(result,'$.controlOutcome')='accepted'
      )
      AND (ledger_row_state='prepared' OR preservation_state='not-applicable' OR settlement_state='pending')
  `);
}

export function submittedIntentSnapshotIsProven(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  const target = snapshot.targetIdentity;
  return (
    snapshot.version === 1 &&
    typeof snapshot.operation === "string" &&
    snapshot.operation.length > 0 &&
    typeof snapshot.intentId === "string" &&
    snapshot.intentId.length > 0 &&
    typeof snapshot.requestId === "string" &&
    snapshot.requestId.length > 0 &&
    typeof snapshot.attemptId === "string" &&
    snapshot.attemptId.length > 0 &&
    typeof snapshot.sessionId === "string" &&
    snapshot.sessionId.length > 0 &&
    typeof snapshot.source === "string" &&
    snapshot.source.length > 0 &&
    typeof snapshot.productionEntry === "string" &&
    snapshot.productionEntry.length > 0 &&
    typeof snapshot.observedAt === "number" &&
    Number.isFinite(snapshot.observedAt) &&
    !!target &&
    typeof target === "object" &&
    !Array.isArray(target)
  );
}

/** A send completion is trusted only with its terminal witness and intent snapshot. */
export function isProvenAgySendCompletion(
  result: unknown,
  evidence: unknown,
  submittedIntentSnapshot: unknown,
  terminalWitness?: unknown,
  rowIdentity?: {
    requestId: string;
    sessionId: string;
    deviceId?: string | null;
    workspaceId?: string;
    runtimeBootId?: string;
    nativeId?: string;
    physicalLibraryIdentity?: string;
  },
): boolean {
  if (!isAgyManagedProfileEvidence(evidence)) return true;
  if (evidence.operation !== "send") return true;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const stored = result as Record<string, unknown>;
  if (
    stored.accepted !== true ||
    stored.completed !== true ||
    stored.completionObserved !== true ||
    stored.controlOutcome !== "accepted" ||
    !submittedIntentSnapshotIsProven(submittedIntentSnapshot)
  )
    return false;
  const snapshot = submittedIntentSnapshot as Record<string, unknown>;
  const target = snapshot.targetIdentity as Record<string, unknown>;
  const identity = rowIdentity ?? {
    requestId: String(stored.requestId ?? ""),
    sessionId: String(stored.sessionId ?? ""),
  };
  if (
    snapshot.requestId !== identity.requestId ||
    snapshot.intentId !== identity.requestId ||
    snapshot.attemptId !== identity.requestId ||
    snapshot.sessionId !== identity.sessionId ||
    (identity.deviceId !== undefined && snapshot.deviceId !== identity.deviceId) ||
    (identity.workspaceId !== undefined && snapshot.workspaceId !== identity.workspaceId) ||
    (identity.runtimeBootId !== undefined && snapshot.runtimeBootId !== identity.runtimeBootId)
  )
    return false;
  if (
    typeof evidence.workspaceId !== "string" ||
    snapshot.workspaceId !== evidence.workspaceId ||
    snapshot.runtimeBootId !== evidence.runtimeBootId ||
    (typeof stored.runtimeBootId === "string" && stored.runtimeBootId !== evidence.runtimeBootId) ||
    (identity.nativeId !== undefined && target.nativeId !== identity.nativeId) ||
    (typeof evidence.nativeId === "string" && target.nativeId !== evidence.nativeId) ||
    (typeof evidence.cliDatabaseIdentity === "string" &&
      target.physicalLibraryIdentity !== evidence.cliDatabaseIdentity) ||
    (identity.physicalLibraryIdentity !== undefined &&
      target.physicalLibraryIdentity !== identity.physicalLibraryIdentity)
  )
    return false;
  const terminal = evidence.agyPromptTerminal ?? terminalWitness;
  const terminalRecord =
    terminal && typeof terminal === "object" && !Array.isArray(terminal)
      ? (terminal as Record<string, unknown>)
      : undefined;
  return typeof terminalRecord?.outcome === "string" && terminalRecord.outcome.length > 0;
}

export function normalizeAgyCompletionResult(
  result: Record<string, unknown>,
  evidence: unknown,
  submittedIntentSnapshot: unknown,
  rowIdentity?: Parameters<typeof isProvenAgySendCompletion>[4],
): Record<string, unknown> {
  if (
    result.completed !== true ||
    isProvenAgySendCompletion(result, evidence, submittedIntentSnapshot, undefined, rowIdentity)
  )
    return result;
  return {
    ...result,
    accepted: false,
    completed: false,
    completionObserved: false,
    controlOutcome: "unknown",
    reason: "submitted-intent-unproven",
  };
}

export function normalizeManagedAgyResult(
  result: Record<string, unknown>,
  evidenceJson: string | null | undefined,
  snapshotJson: string | null | undefined,
  rowIdentity?: Parameters<typeof isProvenAgySendCompletion>[4],
): { profile: boolean; result: Record<string, unknown> } {
  let evidence: unknown = null;
  let snapshot: unknown = null;
  try {
    evidence = evidenceJson ? JSON.parse(evidenceJson) : null;
    snapshot = snapshotJson ? JSON.parse(snapshotJson) : null;
  } catch {
    return { profile: false, result };
  }
  const profile = isAgyManagedProfileEvidence(evidence);
  return {
    profile,
    result: profile
      ? normalizeAgyCompletionResult(result, evidence, snapshot, rowIdentity)
      : result,
  };
}

export function normalizeManagedAgyRow(
  result: Record<string, unknown>,
  row: Record<string, unknown>,
): { profile: boolean; result: Record<string, unknown> } {
  return normalizeManagedAgyResult(
    result,
    typeof row.evidence === "string" ? row.evidence : null,
    typeof row.submitted_intent_snapshot === "string" ? row.submitted_intent_snapshot : null,
    {
      requestId: String(row.request_id),
      sessionId: String(row.session_id),
      deviceId: typeof row.device_id === "string" ? row.device_id : null,
    },
  );
}

export function installSubmittedIntentSnapshotGuard(database: DatabaseSync): void {
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_immutable
    BEFORE UPDATE OF submitted_intent_snapshot ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NEW.submitted_intent_snapshot
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_delete
    BEFORE DELETE ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NULL
      AND (json_valid(OLD.evidence)=0 OR json_extract(OLD.evidence,'$.executionMode')='antigravity-acp-managed')
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-delete-forbidden');
    END
  `);
}

function isAntigravityManagedRow(row: ManagedCommandReplayRow): boolean {
  try {
    const evidence = row.evidence ? JSON.parse(row.evidence) : null;
    return isAgyManagedProfileEvidence(evidence);
  } catch {
    return false;
  }
}

export function failClosedManagedReplay(row: ManagedCommandReplayRow, requestId: string) {
  if (!isAntigravityManagedRow(row)) return;
  // A prepared or dispatched row is still an in-flight admission. The public
  // receipt keeps its existing accepted/in-progress projection until a
  // terminal settlement is recorded. Fail-closed replay applies to resolved
  // rows whose terminal evidence must be proven.
  if (row.phase !== "resolved") return;
  const snapshot = row.submitted_intent_snapshot;
  const ledger = row.ledger_row_state;
  const preservation = row.preservation_state;
  const settlement = row.settlement_state;
  let parsedSnapshot: unknown;
  try {
    parsedSnapshot = snapshot ? JSON.parse(snapshot) : null;
  } catch {
    parsedSnapshot = null;
  }
  let result: Record<string, unknown> | null = null;
  try {
    result = row.result ? JSON.parse(row.result) : null;
  } catch {
    result = null;
  }
  let evidenceRecord: Record<string, unknown> | null = null;
  try {
    evidenceRecord = row.evidence ? JSON.parse(row.evidence) : null;
  } catch {
    evidenceRecord = null;
  }
  const legacyTerminalEvidence =
    evidenceRecord?.agyPromptTerminal &&
    typeof evidenceRecord.agyPromptTerminal === "object" &&
    (evidenceRecord.agyPromptTerminal as Record<string, unknown>).outcome !== undefined;
  const explicitNotDispatched =
    result?.accepted === false &&
    result?.completed === false &&
    result?.controlOutcome === "not-dispatched";
  if (explicitNotDispatched) return undefined;
  const explicitComplete =
    result?.accepted === true &&
    result?.completed === true &&
    result?.completionObserved === true &&
    result?.controlOutcome === "accepted" &&
    (submittedIntentSnapshotIsProven(parsedSnapshot) || legacyTerminalEvidence) &&
    ledger === "resolved" &&
    preservation === "not-applicable" &&
    settlement === "completed";
  if (explicitComplete) return undefined;
  if (
    !submittedIntentSnapshotIsProven(parsedSnapshot) ||
    !ledger ||
    !preservation ||
    !settlement ||
    (ledger === "resolved" && preservation === "not-applicable" && settlement === "pending") ||
    (settlement === "withheld" && preservation === "not-applicable")
  )
    return {
      accepted: false,
      completed: false,
      requestId,
      ...(typeof result?.sessionId === "string" ? { sessionId: result.sessionId } : {}),
      ...(typeof result?.runtimeBootId === "string" ? { runtimeBootId: result.runtimeBootId } : {}),
      controlOutcome: "unknown",
      reason:
        typeof result?.reason === "string" && result.reason.length > 0
          ? result.reason
          : "submitted-intent-unproven",
    };
  if (settlement === "withheld" || preservation.startsWith("unknown-"))
    return {
      accepted: false,
      completed: false,
      requestId,
      ...(typeof result?.sessionId === "string" ? { sessionId: result.sessionId } : {}),
      ...(typeof result?.runtimeBootId === "string" ? { runtimeBootId: result.runtimeBootId } : {}),
      controlOutcome: "unknown",
      reason:
        typeof result?.reason === "string" && result.reason.length > 0
          ? result.reason
          : "control-outcome-unconfirmed",
    };
  return undefined;
}
