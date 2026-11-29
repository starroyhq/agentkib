import { lstatSync } from "node:fs";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  managedSessionHasPendingCommands,
  notifyManagedCommandResolution,
  openManagedLedger,
  readPendingManagedCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
import type { UsageLimitHit } from "../../usage-limit";
import type { bindControlReceipt } from "../../sessions/control-receipts";
import { claudeCommandKind } from "./claude-command-fences";
import { coldClaudeHandoverTurn, settledClaudeSnapshot } from "./claude-execution";
import { terminationCodeOf } from "./claude-frame-policy";
import { validClaudeDeviceId } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeRunnerSnapshot } from "./claude-managed-runner";
import { uuidPattern } from "./claude-quit-evidence";
import {
  readClaudeManagedCompletion,
  readClaudeManagedFailure,
} from "./claude-terminal-turn-evidence";
import { sameClaudeTranscript } from "./claude-transcript-proof";
import { restrictClaudeLiveControls } from "./claude-reconciliation-state";

export function readClaudeReconcileRequest(value: Record<string, unknown>, bootId: string) {
  const { requestId, deviceId, expectedRevision } = value;
  const end = value.endOwnedProcess === true;
  const allowed = new Set([
    "operation",
    "sessionId",
    "requestId",
    "deviceId",
    "endOwnedProcess",
    "runtimeBootId",
    "expectedRevision",
  ]);
  if (
    !validClaudeDeviceId(deviceId) ||
    typeof requestId !== "string" ||
    !uuidPattern.test(requestId) ||
    (value.endOwnedProcess !== undefined && !end) ||
    (end && (value.runtimeBootId !== bootId || !Number.isSafeInteger(expectedRevision))) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-reconcile");
  return {
    requestId,
    deviceId,
    end,
    expectedRevision: end ? (expectedRevision as number) : undefined,
  };
}

export const ORPHANED_CLAUDE_COMMAND = "orphaned-claude-command";

/** An idle runner can still carry the previous request's result after a failed write. */
export function completedClaudeRunnerTurn(snapshot: ClaudeRunnerSnapshot): boolean {
  const { status, turnId, terminalResult, lastOutcome, exitedForegroundTurnId } = snapshot;
  if (!turnId || exitedForegroundTurnId === turnId) return false;
  if (terminalResult) return terminalResult.turnId === turnId;
  return status === "idle" && lastOutcome === "cancelled";
}

export function unresolvedClaudeRunnerTurn(snapshot: ClaudeRunnerSnapshot): string | undefined {
  if (snapshot.exitedForegroundTurnId) return snapshot.exitedForegroundTurnId;
  if (snapshot.status === "outcome-unknown" && snapshot.terminalResult?.turnId !== snapshot.turnId)
    return snapshot.turnId;
}

const legacyForegroundResult =
  /^claude-protocol-violation: Claude result with unresolved foreground tasks(?: \(Claude Code [\d.]+, newer than the [\d.]+ AgentKib verified\))?$/;

function failedForegroundTurn(record: ClaudeRecord): string | undefined {
  const { status, turnId, reason, turnOrigin } = record.snapshot;
  return !record.fresh &&
    status === "outcome-unknown" &&
    turnOrigin === "host" &&
    typeof turnId === "string" &&
    uuidPattern.test(turnId) &&
    typeof reason === "string" &&
    legacyForegroundResult.test(reason)
    ? turnId
    : undefined;
}

/** The runner records this only after the owned process tree has stopped. */
export type ClaudeSteeringRecovery = { version: 1; inputIds: string[] };

export function claudeSteeringCompletionPending(record: ClaudeRecord | null, requestId: string) {
  const pending = record?.snapshot.pendingSteeringIds;
  return Array.isArray(pending) && pending.includes(requestId);
}

function verifiedHandoverCandidate(record: ClaudeRecord | null): string | undefined {
  const ids = record?.snapshot.pendingSteeringIds;
  if (!Array.isArray(ids) || ids.length === 0) return coldClaudeHandoverTurn(record);
}

function confirmedSteeringInputs(record: ClaudeRecord | null): string[] | undefined {
  if (record?.snapshot.status !== "outcome-unknown") return;
  const { steeringRecovery, pendingSteeringIds, reason } = record.snapshot;
  if (
    (terminationCodeOf(reason) !== "claude-unrequested-turn" &&
      reason !== "claude-steering-start-unconfirmed") ||
    !steeringRecovery ||
    typeof steeringRecovery !== "object" ||
    !("version" in steeringRecovery) ||
    steeringRecovery.version !== 1 ||
    !("inputIds" in steeringRecovery)
  )
    return;
  const ids = steeringRecovery.inputIds;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((id): id is string => typeof id === "string" && uuidPattern.test(id)) ||
    new Set(ids).size !== ids.length ||
    !Array.isArray(pendingSteeringIds) ||
    pendingSteeringIds.length !== ids.length ||
    ids.some((id) => !pendingSteeringIds.includes(id) || record.completedRequests.includes(id))
  )
    return;
  return ids;
}

/** Windows can verify existing steering receipts without launching a managed session. */
export function supportsClaudeReconcile(record: ClaudeRecord | null): boolean {
  return (
    process.platform === "darwin" ||
    process.platform === "linux" ||
    (process.platform === "win32" &&
      record?.released === false &&
      record.fresh === false &&
      confirmedSteeringInputs(record) !== undefined)
  );
}

export function claudeReconcileBlockReason(record: ClaudeRecord | null, orphaned = false) {
  const reason = record?.snapshot.reason;
  if (typeof reason === "string" && reason.startsWith("Claude process cleanup unconfirmed"))
    return REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable;
  return orphaned || confirmedSteeringInputs(record) || verifiedHandoverCandidate(record)
    ? null
    : terminationCodeOf(reason);
}

type PendingCommand = {
  request_id: string;
  phase: string;
  evidence: string | null;
  result: string | null;
};

function orphanedCommand(sessionId: string, requestId: string) {
  return JSON.stringify({
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
    reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    recovery: ORPHANED_CLAUDE_COMMAND,
    requestId,
    sessionId,
  });
}

// Validate the persisted claim and its current acknowledgement, including the
// already-written result when a retry follows a failure to save the snapshot.
const provenSteeringClaim = `session_id=? AND request_id=?
  AND CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.operation') IN ('steer','queue-steer')
        AND json_extract(evidence,'$.workspaceId')=?
        AND json_extract(evidence,'$.executionMode')='claude-managed'
      ELSE 0 END
  AND ((? AND phase='dispatched' AND result IS NULL)
    OR (phase='resolved' AND CASE WHEN json_valid(result) THEN
          (json_type(result,'$.accepted')='true'
            AND json_extract(result,'$.requestId')=request_id
            AND json_extract(result,'$.sessionId')=session_id
            AND COALESCE(json_extract(result,'$.controlOutcome'),'accepted')='accepted'
            AND json_type(result,'$.completed')='false'
            AND COALESCE(json_type(result,'$.completionObserved'),'false')='false')
          OR result=?
        ELSE 0 END))`;

function hasProvenClaudeSteeringReceipts(dataDir: string, record: ClaudeRecord): boolean {
  const ids = confirmedSteeringInputs(record);
  if (!ids) return false;
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const lookup = database.prepare(
          `SELECT 1 FROM managed_commands WHERE ${provenSteeringClaim}`,
        );
        return ids.every((id) =>
          lookup.get(record.id, id, record.workspaceId, 1, orphanedCommand(record.id, id)),
        );
      }) === true
    );
  } catch {
    return false;
  }
}

export function claudeReconcileUnavailableReason(
  dataDir: string,
  record: ClaudeRecord | null,
  orphaned = false,
) {
  if (!supportsClaudeReconcile(record)) return REMOTE_ERROR_CODES.platformUnsupported;
  if (!record || record.released) return null;
  if (process.platform === "win32" && !hasProvenClaudeSteeringReceipts(dataDir, record))
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  return claudeReconcileBlockReason(record, orphaned);
}

export function hasOtherPendingClaudeReceipts(
  dataDir: string,
  sessionId: string,
  reconcileId: string,
): boolean {
  if (process.platform !== "win32")
    return readPendingManagedCommands(dataDir, sessionId).some(
      (row) => row.requestId !== reconcileId,
    );
  return (
    withManagedLedgerReader(dataDir, (database) =>
      Boolean(
        database
          .prepare(
            "SELECT 1 FROM managed_commands WHERE session_id=? AND request_id<>? AND phase IN ('prepared','dispatched') LIMIT 1",
          )
          .get(sessionId, reconcileId),
      ),
    ) ?? true
  );
}

type Retirement = {
  excludeId?: string;
  steeringIds?: string[];
  runtimeBootId?: string;
  preparedScheduleIds?: ReadonlySet<string>;
  completedTurnId?: string;
  handback?: true;
  steeringOnly?: boolean;
};

function claudeReceiptScope(encoded: string | null): Record<string, unknown> | null {
  if (encoded === null) return null;
  try {
    const scope: unknown = JSON.parse(encoded);
    return scope && typeof scope === "object" && !Array.isArray(scope)
      ? (scope as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function coldOrphanedReceipt(
  scope: Record<string, unknown> | null,
  record: ClaudeRecord,
  bootId: string,
): boolean {
  const kind = claudeCommandKind(scope);
  return (
    scope?.executionMode === "claude-managed" &&
    scope.workspaceId === record.workspaceId &&
    typeof scope.runtimeBootId === "string" &&
    scope.runtimeBootId.length > 0 &&
    scope.runtimeBootId !== bootId &&
    kind !== "lease" &&
    kind !== "steer" &&
    kind !== "unclassified"
  );
}

export function claudeHasColdRecovery(
  dataDir: string,
  record: ClaudeRecord | null,
  bootId: string,
) {
  if (!record || record.released || process.platform === "win32") return false;
  const steer = record.snapshot.pendingSteeringIds;
  if (Array.isArray(steer) && steer.length > 0) return false;
  if (failedForegroundTurn(record) || verifiedHandoverCandidate(record)) return true;
  return readPendingManagedCommands(dataDir, record.id).some(({ evidence }) =>
    coldOrphanedReceipt(evidence, record, bootId),
  );
}

/** Only the caller holding the session lease and verifying the old writer is gone may retire these. */
function retireOrphanedCommands(
  dataDir: string,
  record: ClaudeRecord,
  {
    excludeId,
    steeringIds,
    runtimeBootId,
    preparedScheduleIds,
    completedTurnId,
    handback,
    steeringOnly = false,
  }: Retirement,
): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) return !steeringIds;
  const resolved: string[] = [];
  try {
    beginManagedLedgerWrite(database);
    const rows = steeringOnly
      ? []
      : (database
          .prepare(
            "SELECT request_id,phase,evidence,result FROM managed_commands WHERE session_id=? AND (? IS NULL OR request_id<>?) AND phase IN ('prepared','dispatched')",
          )
          .all(record.id, excludeId ?? null, excludeId ?? null) as PendingCommand[]);

    const retire = database.prepare(
      "UPDATE managed_commands SET phase='resolved',result=? WHERE session_id=? AND request_id=? AND phase=? AND result IS NULL",
    );
    const retireSteering = database.prepare(
      `UPDATE managed_commands SET phase='resolved',result=? WHERE ${provenSteeringClaim}`,
    );
    for (const { request_id: requestId, phase, evidence, result } of rows) {
      const scope = claudeReceiptScope(evidence);
      const kind = claudeCommandKind(scope);
      if (
        handback &&
        scope?.executionMode === "claude-follower" &&
        scope.workspaceId === record.workspaceId &&
        kind !== "unclassified" &&
        kind !== "lease"
      )
        continue;
      if (
        result !== null ||
        scope?.executionMode !== "claude-managed" ||
        scope.workspaceId !== record.workspaceId ||
        typeof scope.operation !== "string" ||
        !scope.operation ||
        (handback && (kind === "lease" || kind === "unclassified")) ||
        (runtimeBootId !== undefined && !coldOrphanedReceipt(scope, record, runtimeBootId))
      )
        return false;
      const identity = { requestId, sessionId: record.id };
      const outcome =
        phase === "prepared"
          ? JSON.stringify({
              ...identity,
              accepted: false,
              completed: false,
              controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
              reason: REMOTE_ERROR_CODES.requestInterrupted,
              ...(scope.operation === "send" && preparedScheduleIds?.has(requestId)
                ? {}
                : { recovery: ORPHANED_CLAUDE_COMMAND }),
            })
          : requestId === completedTurnId && kind === "send"
            ? JSON.stringify({
                ...identity,
                accepted: true,
                completed: true,
                controlOutcome: "accepted",
                completionObserved: true,
              })
            : orphanedCommand(record.id, requestId);
      if (retire.run(outcome, record.id, requestId, phase).changes !== 1) return false;
      resolved.push(requestId);
    }
    for (const id of steeringIds ?? []) {
      if (handback && resolved.includes(id)) continue;
      const result = orphanedCommand(record.id, id);
      // A steer may already have an input ACK. Retire only its unconfirmed completion.
      if (
        retireSteering.run(result, record.id, id, record.workspaceId, Number(steeringOnly), result)
          .changes !== 1
      )
        return false;
      resolved.push(id);
    }
    database.exec("COMMIT");
    for (const id of resolved) notifyManagedCommandResolution(dataDir, id);
    return true;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

/** Handback has already stopped its owned writer. Do not retire the terminal's receipts. */
export function retireClaudeManagedReceiptsForHandback(
  dataDir: string,
  record: ClaudeRecord,
  releaseRequestId?: string,
): boolean {
  const ids = record.snapshot.pendingSteeringIds;
  if (
    ids !== undefined &&
    (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && uuidPattern.test(id)))
  )
    return false;
  return retireOrphanedCommands(dataDir, record, {
    excludeId: releaseRequestId,
    ...(Array.isArray(ids) && ids.length ? { steeringIds: ids } : {}),
    handback: true,
  });
}

export async function reconcileColdClaudeSession(
  record: ClaudeRecord,
  options: {
    dataDir: string;
    reconcileId?: string;
    runtimeBootId?: string;
    preparedScheduleIds?: ReadonlySet<string>;
    steeringOnly?: boolean;
    current: () => boolean;
    transcript: () => string;
    verifyNoOwner: () => Promise<void>;
    onFailedTurn?: (turnId: string, usageLimit?: UsageLimitHit) => void;
  },
): Promise<boolean> {
  const { dataDir, reconcileId, runtimeBootId, steeringOnly, current, transcript, verifyNoOwner } =
    options;
  if (record.released) return false;
  const steeringIds = confirmedSteeringInputs(record);
  if (
    steeringOnly &&
    (!reconcileId || !steeringIds || !hasProvenClaudeSteeringReceipts(dataDir, record))
  )
    return false;
  const failedTurnId =
    !steeringOnly &&
    !(
      Array.isArray(record.snapshot.pendingSteeringIds) && record.snapshot.pendingSteeringIds.length
    )
      ? failedForegroundTurn(record)
      : undefined;
  const turnId = failedTurnId ?? verifiedHandoverCandidate(record);
  const pending = () => managedSessionHasPendingCommands(dataDir, record.id);
  const pendingSteer = record.snapshot.pendingSteeringIds;
  const orphaned =
    !steeringOnly &&
    runtimeBootId !== undefined &&
    !(Array.isArray(pendingSteer) && pendingSteer.length > 0) &&
    readPendingManagedCommands(dataDir, record.id).some(({ evidence }) =>
      coldOrphanedReceipt(evidence, record, runtimeBootId),
    );
  if (
    (!failedTurnId && claudeReconcileBlockReason(record, orphaned)) ||
    (!reconcileId && !orphaned && (!turnId || (!failedTurnId && pending())))
  )
    return false;

  const file = turnId ? transcript() : null;
  const failure =
    file && failedTurnId
      ? await readClaudeManagedFailure(file, record.nativeId, failedTurnId)
      : undefined;
  if (failedTurnId && !failure) return false;
  const proof =
    failure?.version ??
    (file && turnId ? await readClaudeManagedCompletion(file, record.nativeId, turnId) : null);
  if (
    !proof &&
    !orphaned &&
    (!reconcileId || (!steeringIds && terminationCodeOf(record.snapshot.reason) !== null))
  )
    return false;
  await verifyNoOwner();
  if (
    !current() ||
    (proof &&
      file &&
      (transcript() !== file || !sameClaudeTranscript(proof, lstatSync(file, { bigint: true }))))
  )
    return false;
  if (
    reconcileId || orphaned || failure
      ? !retireOrphanedCommands(dataDir, record, {
          excludeId: reconcileId,
          steeringIds,
          steeringOnly,
          runtimeBootId: (orphaned || failure) && !reconcileId ? runtimeBootId : undefined,
          preparedScheduleIds: steeringOnly ? undefined : options.preparedScheduleIds,
          completedTurnId: proof ? turnId : undefined,
        })
      : pending()
  )
    return false;

  if (proof && turnId && !record.completedRequests.includes(turnId))
    record.completedRequests.push(turnId);
  const settled: Record<string, unknown> = settledClaudeSnapshot(
    record.snapshot,
    proof ? (turnId ?? null) : null,
  );
  delete settled.exitedForegroundTurnId;
  if (failure && failedTurnId) {
    settled.lastOutcome = "failed";
    options.onFailedTurn?.(failedTurnId, failure.usageLimit);
  }
  if (steeringIds) {
    delete settled.pendingSteeringIds;
    delete settled.steeringRecovery;
    const opener = record.snapshot.turnId;
    const result = record.snapshot.terminalResult;
    if (
      typeof opener === "string" &&
      record.completedRequests.includes(opener) &&
      result &&
      typeof result === "object" &&
      "turnId" in result &&
      result.turnId === opener
    ) {
      settled.turnId = opener;
      settled.lastOutcome = record.snapshot.lastOutcome;
    }
  }
  record.snapshot =
    record.snapshot.status === "idle"
      ? { ...settled, turnId: record.snapshot.turnId, lastOutcome: record.snapshot.lastOutcome }
      : settled;
  return true;
}

export async function runClaudeReconcile(
  receipt: ReturnType<typeof bindControlReceipt>,
  {
    requestId,
    sessionId,
    deviceId,
    workspaceId,
    runtimeBootId,
    expectedRevision,
  }: {
    requestId: string;
    sessionId: string;
    deviceId: string;
    workspaceId: string;
    runtimeBootId: string;
    expectedRevision?: number;
  },
  readLive: () => Promise<Record<string, unknown>>,
  recover: (live: Record<string, unknown>) => Promise<boolean>,
  hasPending: () => boolean,
  started: (live: Record<string, unknown>) => void,
  settled: (live: Record<string, unknown>, reason: string | null) => void,
) {
  let live = await readLive();
  const prior = receipt.claim(sessionId, deviceId, {
    operation: "reconcile",
    workspaceId,
    executionMode: "claude-managed",
    runtimeBootId,
    ...(expectedRevision === undefined ? {} : { expectedRevision, endOwnedProcess: true }),
  });
  if (prior) return prior;
  const identity = { requestId, sessionId, runtimeBootId };
  let settling = false;
  try {
    started(live);
    let reason: string | undefined;
    if (live.status === "outcome-unknown" || hasPending()) {
      const recovered = await recover(live).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          ![
            REMOTE_ERROR_CODES.claudeOwnerBusy,
            REMOTE_ERROR_CODES.claudeBackgroundSessionRunning,
            REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable,
          ].some((code) => code === error.message)
        )
          throw error;
        reason = error.message;
        return false;
      });
      if (recovered) live = await readLive();
    }
    const reconciled = live.status === "idle" && !hasPending();
    const failure = reconciled ? null : (reason ?? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    settling = true;
    settled(live, failure);
    const result = {
      ...identity,
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      reconciled,
      ...(failure ? { reason: failure } : {}),
      live: restrictClaudeLiveControls(live),
    };
    receipt.finish(result);
    return result;
  } catch (error) {
    try {
      receipt.finish({
        ...identity,
        accepted: false,
        completed: false,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
      });
    } finally {
      // An interrupted observation still ends the active check. Keep the original
      // error and receipt outcome if the failure observation cannot be written.
      if (!settling)
        try {
          settled(live, REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable);
        } catch {}
    }
    throw error;
  }
}
