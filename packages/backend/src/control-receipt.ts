import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "./managed-ledger";
import { projectCodexControlAck } from "./agents/codex/control-reasons";
import { queueReadFactsChanged } from "./sessions/queue-read-world";
import { commitReadDeliveryFacts } from "./sessions/read-delivery-write";
import { replayQueueEffectReceipt } from "./sessions/queue-evidence-row";
import { consumeTransitionPermit, transitionAuthority } from "./sessions/transition-authority";
import { notifyD4ReceiptObserver } from "./d4/receipt-observer";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "./managed/submitted-intent-state";
import {
  failClosedManagedReplay,
  isAgyManagedProfileEvidence,
  submittedIntentSnapshotIsProven,
} from "./managed/submitted-intent-replay";

const requestSchema = z
  .object({ requestId: z.string().uuid(), deviceId: z.string().min(1).max(256) })
  .strict()
  .refine((value) => Buffer.byteLength(value.deviceId, "utf8") <= 256)
  .refine((value) => /^[a-zA-Z0-9_:-]+$/.test(value.deviceId));

type ReceiptRow = {
  session_id: string;
  fingerprint: string;
  phase: string;
  result: string | null;
  evidence: string | null;
  device_id: string;
  claim_version: number;
  submitted_intent_snapshot: string | null;
  ledger_row_state: string | null;
  preservation_state: string | null;
  settlement_state: string | null;
};

const legacyPrepared = (requestId: string) => ({
  found: true,
  requestId,
  status: REMOTE_CONTROL_OUTCOMES.notDispatched,
  recovery: "legacy-prepared",
  completionObserved: false,
});

type NativeReceipt = Record<string, unknown> & {
  found: true;
  requestId: string;
  sessionId: string;
  workspaceId: string;
  operation: string;
};

type PendingNativeReceipt = NativeReceipt & { status: typeof REMOTE_CONTROL_OUTCOMES.unknown };

type AcceptedStopReceipt = NativeReceipt & {
  status: "accepted";
  operation: "stop";
  executionMode: string;
  turnId: string;
};

function isNativeReceipt(value: unknown): value is NativeReceipt {
  return (
    object(value) &&
    value.found === true &&
    typeof value.requestId === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.operation === "string"
  );
}

export function isPendingNativeReceipt(value: unknown): value is PendingNativeReceipt {
  return isNativeReceipt(value) && value.status === REMOTE_CONTROL_OUTCOMES.unknown;
}

export function isAcceptedStopAwaitingCompletion(value: unknown): value is AcceptedStopReceipt {
  return (
    isNativeReceipt(value) &&
    value.status === "accepted" &&
    value.operation === "stop" &&
    value.completionObserved === false &&
    typeof value.executionMode === "string" &&
    typeof value.turnId === "string" &&
    value.turnId.length > 0
  );
}

/** Settle only the exact device-bound claim, without overwriting a racing acknowledgement. */
export function acceptNativeControlReceipt(
  dataDir: string,
  deviceId: string,
  receipt: PendingNativeReceipt,
  completedTurnId?: string,
) {
  const { requestId, sessionId, runtimeBootId } = receipt;
  if (typeof runtimeBootId !== "string" || runtimeBootId.length === 0) return receipt;
  const database = openManagedLedger(dataDir);
  if (!database) return receipt;
  try {
    beginManagedLedgerWrite(database);
    const target =
      "request_id=? AND session_id=? AND device_id=? AND " +
      "json_type(evidence,'$.runtimeBootId')='text' AND json_extract(evidence,'$.runtimeBootId')=? AND " +
      "(json_extract(evidence,'$.executionMode') IS NOT 'codex-managed' OR json_type(evidence,'$.attachmentOnly') IS NOT 'true') AND " +
      "((phase='dispatched' AND result IS NULL) OR " +
      "(phase='resolved' AND json_extract(result,'$.controlOutcome')=? AND json_extract(result,'$.accepted') IS NOT 1 " +
      "AND COALESCE(json_extract(result,'$.recovery'),'')<>'orphaned-claude-command'))";
    const args = [
      requestId,
      sessionId,
      deviceId,
      runtimeBootId,
      REMOTE_CONTROL_OUTCOMES.unknown,
    ] as const;
    const result = {
      accepted: true,
      reconciled: true,
      completed: completedTurnId !== undefined,
      completionObserved: completedTurnId !== undefined,
      ...(completedTurnId === undefined ? {} : { turnId: completedTurnId }),
      controlOutcome: "accepted",
      requestId,
      sessionId,
      runtimeBootId,
    };
    const current = database
      .prepare(
        `SELECT request_id,session_id,phase,evidence,result FROM managed_commands WHERE ${target}`,
      )
      .get(...args);
    if (current && !replayQueueEffectReceipt(current, result)) {
      const subject = JSON.stringify([requestId, sessionId, deviceId, runtimeBootId]);
      const decision = transitionAuthority({
        kind: "control-receipt-commit",
        subject,
        inTransaction: true,
        ownerMatches: true,
      });
      if (decision.effect !== "allow-control-receipt-commit")
        throw new Error(REMOTE_CONTROL_OUTCOMES.unknown);
      let agyProfile = false;
      try {
        agyProfile = isAgyManagedProfileEvidence(
          current.evidence ? JSON.parse(String(current.evidence)) : null,
        );
      } catch {
        agyProfile = false;
      }
      const changes = agyProfile
        ? database
            .prepare(
              `UPDATE managed_commands SET phase='resolved',ledger_row_state='resolved',preservation_state=?,settlement_state=?,result=? WHERE ${target}`,
            )
            .run(
              submittedPreservationState(result),
              submittedSettlementState(result),
              JSON.stringify(result),
              ...args,
            ).changes
        : database
            .prepare(`UPDATE managed_commands SET phase='resolved',result=? WHERE ${target}`)
            .run(JSON.stringify(result), ...args).changes;
      if (changes !== 1) throw new Error(REMOTE_CONTROL_OUTCOMES.unknown);
      consumeTransitionPermit(decision.permit, "settle", subject, ["command:receipt"]);
      commitReadDeliveryFacts(database, dataDir, () =>
        queueReadFactsChanged(dataDir, "ledger", [sessionId]),
      );
      notifyManagedCommandResolution(dataDir, requestId);
    } else {
      database.exec("COMMIT");
    }
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
  return readControlReceipt(dataDir, { requestId, deviceId });
}

/** Persist native completion on the exact accepted stop without replacing its acknowledgement. */
/* write-port: native-control-receipt */
export function completeAcceptedStopReceipt(
  dataDir: string,
  deviceId: string,
  receipt: AcceptedStopReceipt,
) {
  const { requestId, sessionId, workspaceId, executionMode, turnId } = receipt;
  // This completion helper is Codex-only. AGY stop-shaped evidence must stay
  // on its provider-specific terminal path and cannot use this result-only
  // updater as a settlement bypass.
  if (executionMode === "antigravity-acp-managed")
    return readControlReceipt(dataDir, { requestId, deviceId });
  const database = openManagedLedger(dataDir);
  if (!database) return receipt;
  try {
    beginManagedLedgerWrite(database);
    const stopWhere = `request_id=? AND session_id=? AND device_id=? AND phase='resolved'
      AND json_extract(evidence,'$.operation')='stop'
      AND json_extract(evidence,'$.workspaceId')=?
      AND json_extract(evidence,'$.executionMode')=?
      AND json_extract(evidence,'$.turnId')=?
      AND json_type(result,'$.accepted')='true'
      AND COALESCE(json_extract(result,'$.controlOutcome'),'accepted')='accepted'
      AND COALESCE(json_extract(result,'$.turnId'),?)=?
      AND (json_type(result,'$.completed') IS NOT 'true' OR
           json_type(result,'$.completionObserved') IS NOT 'true' OR
           json_extract(result,'$.turnId') IS NOT ?)`;
    const stopArgs = [
      requestId,
      sessionId,
      deviceId,
      workspaceId,
      executionMode,
      turnId,
      turnId,
      turnId,
      turnId,
    ] as const;
    if (!database.prepare(`SELECT 1 FROM managed_commands WHERE ${stopWhere}`).get(...stopArgs)) {
      database.exec("COMMIT");
      return readControlReceipt(dataDir, { requestId, deviceId });
    }
    const subject = JSON.stringify([
      requestId,
      sessionId,
      deviceId,
      workspaceId,
      executionMode,
      turnId,
    ]);
    const decision = transitionAuthority({
      kind: "control-receipt-commit",
      subject,
      inTransaction: true,
      ownerMatches: true,
    });
    if (decision.effect !== "allow-control-receipt-commit")
      throw new Error(REMOTE_CONTROL_OUTCOMES.unknown);
    const changes = database
      .prepare(
        `UPDATE managed_commands
          SET result=json_set(result,'$.completed',json('true'),'$.completionObserved',json('true'),'$.turnId',?)
          WHERE ${stopWhere}`,
      )
      .run(turnId, ...stopArgs).changes;
    if (changes !== 1) throw new Error(REMOTE_CONTROL_OUTCOMES.unknown);
    consumeTransitionPermit(decision.permit, "settle", subject, ["command:receipt"]);
    commitReadDeliveryFacts(database, dataDir, () => {
      queueReadFactsChanged(dataDir, "ledger", [sessionId]);
    });
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
  return readControlReceipt(dataDir, { requestId, deviceId });
}

function projectControlAck(
  ack: Record<string, unknown>,
  evidence: Record<string, unknown>,
): Record<string, unknown> {
  const { executionMode, operation, nativeMessageId } = evidence;
  const result = projectCodexControlAck(ack, executionMode);
  if (
    (executionMode !== "claude-managed" && executionMode !== "claude-follower") ||
    (operation !== "send" && operation !== "steer")
  )
    return result;
  if (ack.recovery === "orphaned-claude-command") return { ...result, nativeMessageId: null };
  if (
    executionMode === "claude-follower" &&
    requestSchema.shape.requestId.safeParse(nativeMessageId).success
  )
    return { ...result, nativeMessageId };
  return result;
}

function receiptNeedsIntentSnapshot(evidence: Record<string, unknown>): boolean {
  return isAgyManagedProfileEvidence(evidence);
}

function receiptIsExplicitNotDispatched(row: ReceiptRow): boolean {
  try {
    const result = row.result ? JSON.parse(row.result) : null;
    return result?.controlOutcome === "not-dispatched";
  } catch {
    return false;
  }
}

function receiptNeedsProtectedRead(row: ReceiptRow): boolean {
  try {
    const result = row.result ? JSON.parse(row.result) : null;
    if (!result || typeof result !== "object") return true;
    return (
      result?.controlOutcome === "unknown" ||
      result?.accepted === false ||
      (result?.accepted === true && result?.completed !== true)
    );
  } catch {
    return true;
  }
}

function receiptEvidenceIsProven(row: ReceiptRow): boolean {
  let snapshot: unknown;
  try {
    snapshot = row.submitted_intent_snapshot ? JSON.parse(row.submitted_intent_snapshot) : null;
  } catch {
    snapshot = null;
  }
  return (
    submittedIntentSnapshotIsProven(snapshot) &&
    row.ledger_row_state !== null &&
    row.preservation_state !== null &&
    row.settlement_state !== null
  );
}

function projectReceipt(
  row: ReceiptRow,
  requestId: string,
  ack: unknown,
  evidenceRecord: Record<string, unknown>,
) {
  const ackRecord = object(ack) ? ack : {};
  const status =
    row.phase !== "resolved" || ackRecord.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown
      ? REMOTE_CONTROL_OUTCOMES.unknown
      : ackRecord.accepted === true
        ? "accepted"
        : REMOTE_CONTROL_OUTCOMES.notDispatched;
  return {
    found: true,
    requestId,
    sessionId: row.session_id,
    workspaceId: evidenceRecord.workspaceId ?? null,
    operation: evidenceRecord.operation ?? null,
    executionMode: evidenceRecord.executionMode ?? null,
    runtimeBootId: evidenceRecord.runtimeBootId ?? null,
    expectedRevision: evidenceRecord.expectedRevision ?? null,
    turnId: evidenceRecord.turnId ?? null,
    ...(typeof evidenceRecord.historyInputHash === "string" &&
    /^[a-f0-9]{64}$/.test(evidenceRecord.historyInputHash)
      ? { historyInputHash: evidenceRecord.historyInputHash }
      : {}),
    ...(typeof evidenceRecord.publicInputHash === "string" &&
    /^[a-f0-9]{64}$/.test(evidenceRecord.publicInputHash)
      ? { publicInputHash: evidenceRecord.publicInputHash }
      : {}),
    status,
    ack: object(ack) ? projectControlAck(ack, evidenceRecord) : ack,
    completionObserved:
      status === "accepted" &&
      ackRecord.completed === true &&
      ackRecord.completionObserved === true &&
      (evidenceRecord.operation !== "stop" ||
        (typeof evidenceRecord.turnId === "string" && ackRecord.turnId === evidenceRecord.turnId)),
  };
}

/** Observe one exact device-bound claim without resolving it. */
export function observeControlReceipt(database: DatabaseSync, requestId: string, deviceId: string) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_commands'").get())
    return { receipt: { found: false as const, requestId }, hasClaim: false };
  const row = database
    .prepare(
      "SELECT session_id,fingerprint,phase,result,evidence,device_id,claim_version,submitted_intent_snapshot,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
    )
    .get(requestId) as ReceiptRow | undefined;
  if (!row || row.device_id !== deviceId)
    return { receipt: { found: false as const, requestId }, hasClaim: row !== undefined };
  const evidence: unknown = row.evidence === null ? null : JSON.parse(row.evidence);
  let ack: unknown = row.result === null ? null : JSON.parse(row.result);
  if (
    object(evidence) &&
    receiptNeedsProtectedRead(row) &&
    receiptNeedsIntentSnapshot(evidence) &&
    !receiptEvidenceIsProven(row)
  )
    return {
      receipt: {
        found: true as const,
        requestId,
        status: REMOTE_CONTROL_OUTCOMES.unknown,
        reason: "submitted-intent-unproven",
      },
      hasClaim: true,
    };
  return {
    receipt: projectReceipt(row, requestId, ack, object(evidence) ? evidence : {}),
    hasClaim: true,
  };
}

/** Resolve a device-bound control receipt from the durable managed-session ledger. */
export function readControlReceipt(dataDir: string, value: unknown) {
  const { requestId, deviceId } = requestSchema.parse(value);
  const database = openManagedLedger(dataDir);
  if (!database) return { found: false, requestId };
  try {
    beginManagedLedgerWrite(database);

    const row = database
      .prepare(
        "SELECT session_id,fingerprint,phase,result,evidence,device_id,claim_version,submitted_intent_snapshot,ledger_row_state,preservation_state,settlement_state FROM managed_commands WHERE request_id=? AND (device_id=? OR (device_id='' AND claim_version=0))",
      )
      .get(requestId, deviceId) as ReceiptRow | undefined;
    if (!row) {
      database.exec("COMMIT");
      return { found: false, requestId };
    }
    let ack: unknown = row.result === null ? null : JSON.parse(row.result);
    const evidence: unknown = row.evidence === null ? null : JSON.parse(row.evidence);
    const ackRecord = object(ack) ? ack : {};
    const evidenceRecord = object(evidence) ? evidence : {};
    const operation = typeof evidenceRecord.operation === "string" ? evidenceRecord.operation : "";
    const orphan = row.claim_version === 0 && (row.device_id === "" || operation.length === 0);
    if (orphan && row.phase === "prepared") {
      const recovered = {
        accepted: false,
        completed: false,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
        requestId,
        recovery: "legacy-prepared",
      };
      database
        .prepare(
          "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=? AND phase='prepared'",
        )
        .run(JSON.stringify(recovered), requestId);
      database.exec("COMMIT");
      return legacyPrepared(requestId);
    }
    if (
      orphan &&
      row.phase === "resolved" &&
      ackRecord.recovery === "legacy-prepared" &&
      ackRecord.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
    ) {
      database.exec("COMMIT");
      return legacyPrepared(requestId);
    }
    if (row.device_id !== deviceId) {
      database.exec("COMMIT");
      return { found: false, requestId };
    }
    database.exec("COMMIT");
    const failClosed = failClosedManagedReplay(row, requestId);
    if (failClosed) ack = failClosed;
    if (
      receiptNeedsProtectedRead(row) &&
      receiptNeedsIntentSnapshot(evidenceRecord) &&
      !receiptIsExplicitNotDispatched(row) &&
      !receiptEvidenceIsProven(row)
    )
      return {
        found: true,
        requestId,
        status: REMOTE_CONTROL_OUTCOMES.unknown,
        reason: "submitted-intent-unproven",
      };
    const receipt = projectReceipt(row, requestId, ack, evidenceRecord);
    notifyD4ReceiptObserver({
      source: "control-receipt",
      requestId,
      sessionId: row.session_id,
      nativeId:
        typeof evidenceRecord.nativeId === "string"
          ? evidenceRecord.nativeId
          : typeof ackRecord.nativeId === "string"
            ? ackRecord.nativeId
            : undefined,
      runtimeBootId:
        typeof evidenceRecord.runtimeBootId === "string" ? evidenceRecord.runtimeBootId : undefined,
      status: typeof receipt.status === "string" ? receipt.status : undefined,
      completionObserved: receipt.completionObserved === true,
    });
    return receipt;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may already have committed before a later close error.
    }
    throw error;
  } finally {
    database.close();
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
