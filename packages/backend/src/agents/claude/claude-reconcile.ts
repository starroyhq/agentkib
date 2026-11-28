import { lstatSync } from "node:fs";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  managedSessionHasPendingCommands,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";
import type { bindControlReceipt } from "../../sessions/control-receipts";
import { coldClaudeHandoverTurn, settledClaudeSnapshot } from "./claude-execution";
import { terminationCodeOf } from "./claude-frame-policy";
import type { ClaudeRecord } from "./claude-managed-record";
import { uuidPattern } from "./claude-quit-evidence";
import { readClaudeManagedCompletion } from "./claude-terminal-turn-evidence";
import { sameClaudeTranscript } from "./claude-transcript-proof";

export const ORPHANED_CLAUDE_COMMAND = "orphaned-claude-command";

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
    terminationCodeOf(reason) !== "claude-unrequested-turn" ||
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

export function claudeReconcileBlockReason(record: ClaudeRecord | null) {
  const reason = record?.snapshot.reason;
  if (typeof reason === "string" && reason.startsWith("Claude process cleanup unconfirmed"))
    return REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable;
  return confirmedSteeringInputs(record) || verifiedHandoverCandidate(record)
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

export function claudeReconcileUnavailableReason(dataDir: string, record: ClaudeRecord | null) {
  if (!supportsClaudeReconcile(record)) return REMOTE_ERROR_CODES.platformUnsupported;
  if (!record || record.released) return null;
  if (process.platform === "win32" && !hasProvenClaudeSteeringReceipts(dataDir, record))
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  return claudeReconcileBlockReason(record);
}

export function hasOtherPendingClaudeReceipts(
  dataDir: string,
  sessionId: string,
  reconcileId: string,
): boolean {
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

/** Only the caller holding the session lease and verifying the old writer is gone may retire these. */
function retireOrphanedCommands(
  dataDir: string,
  record: ClaudeRecord,
  reconcileId: string,
  preparedScheduleIds?: ReadonlySet<string>,
  steeringIds?: string[],
  steeringOnly = false,
): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) return !steeringIds;
  try {
    beginManagedLedgerWrite(database);
    const rows = steeringOnly
      ? []
      : (database
          .prepare(
            "SELECT request_id,phase,evidence,result FROM managed_commands WHERE session_id=? AND request_id<>? AND phase IN ('prepared','dispatched')",
          )
          .all(record.id, reconcileId) as PendingCommand[]);
    if (
      rows.some(({ request_id, phase, evidence, result }) => {
        const scope = evidence === null ? null : JSON.parse(evidence);
        return (
          (phase !== "dispatched" &&
            scope?.operation !== "reconcile" &&
            !(scope?.operation === "send" && preparedScheduleIds?.has(request_id))) ||
          result !== null ||
          scope?.executionMode !== "claude-managed" ||
          scope.workspaceId !== record.workspaceId ||
          typeof scope.operation !== "string" ||
          !scope.operation
        );
      })
    )
      return false;

    const retire = database.prepare(
      "UPDATE managed_commands SET phase='resolved',result=? WHERE session_id=? AND request_id=? AND phase=? AND result IS NULL",
    );
    const retireSteering = database.prepare(
      `UPDATE managed_commands SET phase='resolved',result=? WHERE ${provenSteeringClaim}`,
    );
    for (const { request_id: requestId, phase } of rows) {
      const result =
        phase === "prepared" && preparedScheduleIds?.has(requestId)
          ? JSON.stringify({
              accepted: false,
              completed: false,
              controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
              reason: REMOTE_ERROR_CODES.requestInterrupted,
              requestId,
              sessionId: record.id,
            })
          : orphanedCommand(record.id, requestId);
      if (retire.run(result, record.id, requestId, phase).changes !== 1) return false;
    }
    for (const id of steeringIds ?? []) {
      const result = orphanedCommand(record.id, id);
      // A steer may already have an input ACK. Retire only its unconfirmed completion.
      if (
        retireSteering.run(result, record.id, id, record.workspaceId, Number(steeringOnly), result)
          .changes !== 1
      )
        return false;
    }
    database.exec("COMMIT");
    return true;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

export async function reconcileColdClaudeSession(
  record: ClaudeRecord,
  options: {
    dataDir: string;
    reconcileId?: string;
    preparedScheduleIds?: ReadonlySet<string>;
    steeringOnly?: boolean;
    current: () => boolean;
    transcript: () => string;
    verifyNoOwner: () => Promise<void>;
  },
): Promise<boolean> {
  const { dataDir, reconcileId, steeringOnly, current, transcript, verifyNoOwner } = options;
  if (record.released) return false;
  const steeringIds = confirmedSteeringInputs(record);
  if (
    steeringOnly &&
    (!reconcileId || !steeringIds || !hasProvenClaudeSteeringReceipts(dataDir, record))
  )
    return false;
  const turnId = verifiedHandoverCandidate(record);
  const pending = () => managedSessionHasPendingCommands(dataDir, record.id);
  if (reconcileId) {
    // Explicit protocol stops and unconfirmed process-tree cleanup require their own proof.
    if (claudeReconcileBlockReason(record)) return false;
  } else if (!turnId || pending()) return false;

  const file = turnId ? transcript() : null;
  const proof =
    file && turnId ? await readClaudeManagedCompletion(file, record.nativeId, turnId) : null;
  if (
    !proof &&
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
    reconcileId
      ? !retireOrphanedCommands(
          dataDir,
          record,
          reconcileId,
          options.preparedScheduleIds,
          steeringIds,
          steeringOnly,
        )
      : pending()
  )
    return false;

  if (proof && turnId && !record.completedRequests.includes(turnId))
    record.completedRequests.push(turnId);
  const settled: Record<string, unknown> = settledClaudeSnapshot(
    record.snapshot,
    proof ? (turnId ?? null) : null,
  );
  if (steeringIds) {
    delete settled.pendingSteeringIds;
    delete settled.steeringRecovery;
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
  }: {
    requestId: string;
    sessionId: string;
    deviceId: string;
    workspaceId: string;
    runtimeBootId: string;
  },
  readLive: () => Promise<Record<string, unknown>>,
  recover: () => Promise<boolean>,
  queueRequiresReconcile: () => boolean = () => false,
) {
  let live = await readLive();
  const prior = receipt.claim(sessionId, deviceId, {
    operation: "reconcile",
    workspaceId,
    executionMode: "claude-managed",
    runtimeBootId,
  });
  if (prior) return prior;
  const identity = { requestId, sessionId, runtimeBootId };
  try {
    let reason: string | undefined;
    if (live.status === "outcome-unknown" || queueRequiresReconcile()) {
      const recovered = await recover().catch((error: unknown) => {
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
    const reconciled = live.status === "idle" && !queueRequiresReconcile();
    const result = {
      ...identity,
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      reconciled,
      ...(reconciled ? {} : { reason: reason ?? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }),
      live,
    };
    receipt.finish(result);
    return result;
  } catch (error) {
    receipt.finish({
      ...identity,
      accepted: false,
      completed: false,
      controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
    });
    throw error;
  }
}
