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

type CurrentAgyLease = {
  state: string;
  slotId: string;
  bindingHostId: string;
  hostInstanceId: string;
  leaseEpoch: number;
};

type AgyCompletionOperation =
  | "send"
  | "settings"
  | "create"
  | "antigravity-create"
  | "worker-restart";

const AGY_OPERATIONS = new Set<AgyCompletionOperation>([
  "send",
  "settings",
  "create",
  "antigravity-create",
  "worker-restart",
]);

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
    AGY_OPERATIONS.has(evidence.operation as AgyCompletionOperation) &&
    // Direct AGY entries carry a native/lease identity. Queue and orchestration
    // receipts may share the execution mode while using their own proof chain.
    (evidence.operation === "create" ||
      evidence.operation === "worker-restart" ||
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
      AND json_extract(evidence,'$.operation') IN ('send','settings','create','antigravity-create','worker-restart')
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
    typeof snapshot.fingerprint === "string" &&
    snapshot.fingerprint.length > 0 &&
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

function sameRequiredField(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  key: string,
): boolean {
  const leftValue = left[key];
  const rightValue = right[key];
  if (leftValue === undefined || rightValue === undefined) return false;
  return leftValue === rightValue;
}

type AgyResultIdentity = NonNullable<Parameters<typeof isProvenAgySendCompletion>[4]>;

/** Read the live shared-slot generation without creating or migrating anything. */
export function readCurrentAgyLease(
  database: DatabaseSync,
  evidence: unknown,
): CurrentAgyLease | undefined {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return;
  const lease = (evidence as Record<string, unknown>).agyLease;
  if (!lease || typeof lease !== "object" || Array.isArray(lease)) return;
  const slotId = (lease as Record<string, unknown>).slotId;
  if (typeof slotId !== "string" || slotId.length === 0) return;
  const table = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_shared_slot_leases'")
    .get();
  if (!table)
    return { state: "missing", slotId, bindingHostId: "", hostInstanceId: "", leaseEpoch: 0 };
  const row = database
    .prepare(
      "SELECT state,slot_id AS slotId,binding_host_id AS bindingHostId,host_instance_id AS hostInstanceId,lease_epoch AS leaseEpoch " +
        "FROM managed_shared_slot_leases WHERE slot_id=? ORDER BY lease_epoch DESC LIMIT 1",
    )
    .get(slotId) as CurrentAgyLease | undefined;
  return row ?? { state: "missing", slotId, bindingHostId: "", hostInstanceId: "", leaseEpoch: 0 };
}

export function bindAgyResultIdentity(
  result: Record<string, unknown>,
  evidence: Record<string, unknown>,
  identity: AgyResultIdentity,
): Record<string, unknown> | undefined {
  const expected: Record<string, unknown> = {
    requestId: identity.requestId,
    deviceId: identity.deviceId,
    fingerprint: identity.fingerprint,
    operation: identity.operation ?? evidence.operation,
    workspaceId: identity.workspaceId ?? evidence.workspaceId,
    runtimeBootId: identity.runtimeBootId ?? evidence.runtimeBootId,
  };
  if (expected.operation !== "create" && expected.operation !== "antigravity-create")
    expected.sessionId = identity.sessionId;
  if (typeof evidence.nativeId === "string") expected.nativeId = evidence.nativeId;
  if (typeof evidence.cliDatabaseIdentity === "string")
    expected.cliDatabaseIdentity = evidence.cliDatabaseIdentity;
  for (const [key, value] of Object.entries(expected))
    if (result[key] !== undefined && result[key] !== value) return;
  return { ...result, ...expected };
}

/**
 * Completion evidence matrix for the AGY managed operations.
 *
 * send       = accepted/completed + completionObserved + accepted outcome + prompt terminal
 * settings   = accepted/completed + completionObserved + accepted outcome + appliesTo=next-turn
 * create     = accepted/completed + completionObserved + accepted outcome + origin identity
 * restart    = accepted/completed + completionObserved + accepted outcome + restart identity
 *
 * Every row still needs the same claim/snapshot binding. There is deliberately
 * no non-send fast path: operation-specific evidence is selected here, then
 * all production writers consume this one gate.
 */
export function isProvenAgySendCompletion(
  result: unknown,
  evidence: unknown,
  submittedIntentSnapshot: unknown,
  terminalWitness?: unknown,
  rowIdentity?: {
    requestId: string;
    sessionId: string;
    deviceId?: string | null;
    fingerprint?: string;
    operation?: string;
    workspaceId?: string;
    runtimeBootId?: string;
    nativeId?: string;
    physicalLibraryIdentity?: string;
    bindingHostId?: string;
    slotId?: string;
    leaseEpoch?: number;
    currentLease?: CurrentAgyLease;
  },
): boolean {
  if (!isAgyManagedProfileEvidence(evidence)) return true;
  const operation = evidence.operation as AgyCompletionOperation;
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
  for (const key of [
    "requestId",
    "sessionId",
    "deviceId",
    "fingerprint",
    "operation",
    "workspaceId",
    "runtimeBootId",
  ])
    if (stored[key] === undefined) return false;
  const snapshot = submittedIntentSnapshot as Record<string, unknown>;
  const target = snapshot.targetIdentity as Record<string, unknown>;
  const identity = rowIdentity ?? {
    requestId: String(stored.requestId ?? ""),
    sessionId: String(stored.sessionId ?? ""),
  };
  if (
    stored.requestId !== identity.requestId ||
    (operation !== "create" && operation !== "antigravity-create"
      ? stored.sessionId !== identity.sessionId
      : typeof stored.sessionId !== "string" || stored.sessionId.length === 0) ||
    stored.deviceId !== identity.deviceId ||
    stored.fingerprint !== identity.fingerprint ||
    stored.operation !== operation ||
    stored.workspaceId !== evidence.workspaceId ||
    stored.runtimeBootId !== evidence.runtimeBootId
  )
    return false;
  if (
    snapshot.operation !== operation ||
    (identity.operation !== undefined && identity.operation !== operation) ||
    (typeof stored.operation === "string" && stored.operation !== operation) ||
    (identity.fingerprint !== undefined && snapshot.fingerprint !== identity.fingerprint)
  )
    return false;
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
    target.sessionId !== snapshot.sessionId ||
    target.workspaceId !== snapshot.workspaceId ||
    target.deviceId !== snapshot.deviceId ||
    target.runtimeBootId !== snapshot.runtimeBootId
  )
    return false;
  if (
    typeof evidence.workspaceId !== "string" ||
    typeof evidence.runtimeBootId !== "string" ||
    snapshot.workspaceId !== evidence.workspaceId ||
    snapshot.runtimeBootId !== evidence.runtimeBootId ||
    (typeof stored.runtimeBootId === "string" && stored.runtimeBootId !== evidence.runtimeBootId) ||
    (operation !== "create" &&
      operation !== "antigravity-create" &&
      typeof evidence.nativeId === "string" &&
      stored.nativeId !== evidence.nativeId) ||
    (operation !== "create" &&
      operation !== "antigravity-create" &&
      typeof evidence.cliDatabaseIdentity === "string" &&
      stored.cliDatabaseIdentity !== evidence.cliDatabaseIdentity) ||
    (identity.nativeId !== undefined &&
      operation !== "create" &&
      operation !== "antigravity-create" &&
      target.nativeId !== identity.nativeId) ||
    (typeof evidence.nativeId === "string" &&
      operation !== "create" &&
      operation !== "antigravity-create" &&
      target.nativeId !== evidence.nativeId) ||
    (typeof evidence.cliDatabaseIdentity === "string" &&
      operation !== "create" &&
      operation !== "antigravity-create" &&
      target.physicalLibraryIdentity !== evidence.cliDatabaseIdentity) ||
    (identity.physicalLibraryIdentity !== undefined &&
      operation !== "create" &&
      operation !== "antigravity-create" &&
      target.physicalLibraryIdentity !== identity.physicalLibraryIdentity)
  )
    return false;
  const evidenceLease =
    evidence.agyLease && typeof evidence.agyLease === "object" && !Array.isArray(evidence.agyLease)
      ? (evidence.agyLease as Record<string, unknown>)
      : undefined;
  const snapshotLease =
    target.leaseGeneration &&
    typeof target.leaseGeneration === "object" &&
    !Array.isArray(target.leaseGeneration)
      ? (target.leaseGeneration as Record<string, unknown>)
      : undefined;
  if (evidenceLease) {
    if (
      typeof evidenceLease.bindingHostId !== "string" ||
      typeof evidenceLease.slotId !== "string" ||
      typeof evidenceLease.hostInstanceId !== "string" ||
      !Number.isSafeInteger(evidenceLease.leaseEpoch) ||
      Number(evidenceLease.leaseEpoch) < 1
    )
      return false;
    if (!snapshotLease && operation !== "create" && operation !== "antigravity-create")
      return false;
    if (snapshotLease) {
      for (const key of ["bindingHostId", "slotId", "leaseEpoch"])
        if (snapshotLease[key] !== evidenceLease[key]) return false;
      if (
        typeof snapshotLease.bindingHostId !== "string" ||
        typeof snapshotLease.slotId !== "string" ||
        !Number.isSafeInteger(snapshotLease.leaseEpoch) ||
        Number(snapshotLease.leaseEpoch) < 1
      )
        return false;
    }
    if (stored.agyLease !== undefined) {
      if (!stored.agyLease || typeof stored.agyLease !== "object" || Array.isArray(stored.agyLease))
        return false;
      for (const key of ["bindingHostId", "slotId", "hostInstanceId", "leaseEpoch"])
        if ((stored.agyLease as Record<string, unknown>)[key] !== evidenceLease[key]) return false;
    }
    const leaseForIdentity = snapshotLease ?? evidenceLease;
    if (
      (identity.bindingHostId !== undefined &&
        leaseForIdentity.bindingHostId !== identity.bindingHostId) ||
      (identity.slotId !== undefined && leaseForIdentity.slotId !== identity.slotId) ||
      (identity.leaseEpoch !== undefined && leaseForIdentity.leaseEpoch !== identity.leaseEpoch)
    )
      return false;
    const currentLease = rowIdentity?.currentLease;
    if (
      currentLease &&
      (currentLease.state !== "active" ||
        currentLease.slotId !== evidenceLease.slotId ||
        currentLease.bindingHostId !== evidenceLease.bindingHostId ||
        currentLease.hostInstanceId !== evidenceLease.hostInstanceId ||
        currentLease.leaseEpoch !== evidenceLease.leaseEpoch)
    )
      return false;
  }
  for (const key of [
    "operation",
    "fingerprint",
    ...(operation === "send" || operation === "settings"
      ? ["requestId", "sessionId", "deviceId"]
      : []),
    "workspaceId",
    "runtimeBootId",
  ])
    if (!sameRequiredField(snapshot, evidence, key)) return false;
  for (const key of ["sessionId", "workspaceId", "deviceId", "runtimeBootId"])
    if (!sameRequiredField(snapshot, target, key)) return false;
  if (operation === "worker-restart") return true;
  const terminal = evidence.agyPromptTerminal ?? terminalWitness;
  const terminalRecord =
    terminal && typeof terminal === "object" && !Array.isArray(terminal)
      ? (terminal as Record<string, unknown>)
      : undefined;
  if (operation === "send")
    return typeof terminalRecord?.outcome === "string" && terminalRecord.outcome.length > 0;
  if (operation === "settings") return stored.appliesTo === "next-turn";
  // create/restart have no prompt terminal. Their successful production call
  // is the terminal witness, while the common identity gate remains mandatory.
  return (
    operation === "create" || operation === "antigravity-create" || operation === "worker-restart"
  );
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
  const bound =
    profile &&
    rowIdentity &&
    typeof evidence === "object" &&
    evidence !== null &&
    !Array.isArray(evidence)
      ? (bindAgyResultIdentity(result, evidence as Record<string, unknown>, rowIdentity) ?? result)
      : result;
  return {
    profile,
    result: profile ? normalizeAgyCompletionResult(bound, evidence, snapshot, rowIdentity) : result,
  };
}

export function normalizeManagedAgyRow(
  result: Record<string, unknown>,
  row: Record<string, unknown>,
  database?: DatabaseSync,
): { profile: boolean; result: Record<string, unknown> } {
  let evidence: unknown = null;
  let snapshot: unknown = null;
  try {
    evidence = typeof row.evidence === "string" ? JSON.parse(row.evidence) : null;
    snapshot =
      typeof row.submitted_intent_snapshot === "string"
        ? JSON.parse(row.submitted_intent_snapshot)
        : null;
  } catch {
    return { profile: false, result };
  }
  const profile = isAgyManagedProfileEvidence(evidence);
  if (!profile) return { profile, result };
  const currentLease = database ? readCurrentAgyLease(database, evidence) : undefined;
  const record = evidence as Record<string, unknown>;
  const lease =
    record.agyLease && typeof record.agyLease === "object" && !Array.isArray(record.agyLease)
      ? (record.agyLease as Record<string, unknown>)
      : undefined;
  const identity = {
    requestId: String(row.request_id),
    sessionId: String(row.session_id),
    deviceId: typeof row.device_id === "string" ? row.device_id : null,
    fingerprint: typeof row.fingerprint === "string" ? row.fingerprint : undefined,
    operation: typeof record.operation === "string" ? record.operation : undefined,
    workspaceId: typeof record.workspaceId === "string" ? record.workspaceId : undefined,
    runtimeBootId: typeof record.runtimeBootId === "string" ? record.runtimeBootId : undefined,
    nativeId: typeof record.nativeId === "string" ? record.nativeId : undefined,
    physicalLibraryIdentity:
      typeof record.cliDatabaseIdentity === "string" ? record.cliDatabaseIdentity : undefined,
    bindingHostId: typeof lease?.bindingHostId === "string" ? lease.bindingHostId : undefined,
    slotId: typeof lease?.slotId === "string" ? lease.slotId : undefined,
    leaseEpoch: typeof lease?.leaseEpoch === "number" ? lease.leaseEpoch : undefined,
    currentLease,
  } satisfies Parameters<typeof isProvenAgySendCompletion>[4];
  const boundResult = bindAgyResultIdentity(result, record, identity) ?? result;
  return {
    profile,
    result: normalizeAgyCompletionResult(boundResult, evidence, snapshot, identity),
  };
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
  const explicitNotDispatched =
    result?.accepted === false &&
    result?.completed === false &&
    result?.controlOutcome === "not-dispatched";
  if (explicitNotDispatched) return undefined;
  const replayIdentity = {
    requestId,
    sessionId: row.session_id,
    deviceId: row.device_id,
    fingerprint: row.fingerprint,
    operation: typeof evidenceRecord?.operation === "string" ? evidenceRecord.operation : undefined,
    workspaceId:
      typeof evidenceRecord?.workspaceId === "string" ? evidenceRecord.workspaceId : undefined,
    runtimeBootId:
      typeof evidenceRecord?.runtimeBootId === "string" ? evidenceRecord.runtimeBootId : undefined,
    nativeId: typeof evidenceRecord?.nativeId === "string" ? evidenceRecord.nativeId : undefined,
    physicalLibraryIdentity:
      typeof evidenceRecord?.cliDatabaseIdentity === "string"
        ? evidenceRecord.cliDatabaseIdentity
        : undefined,
  } satisfies Parameters<typeof isProvenAgySendCompletion>[4];
  const provenReplayCompletion = isProvenAgySendCompletion(
    result,
    evidenceRecord,
    parsedSnapshot,
    undefined,
    replayIdentity,
  );
  const explicitComplete =
    result?.accepted === true &&
    result?.completed === true &&
    result?.completionObserved === true &&
    result?.controlOutcome === "accepted" &&
    provenReplayCompletion &&
    ledger === "resolved" &&
    preservation === "not-applicable" &&
    settlement === "completed";
  if (explicitComplete) return undefined;
  if (
    !provenReplayCompletion ||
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
