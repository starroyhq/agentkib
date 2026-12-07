import { z } from "zod";
import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "./managed-ledger";
import { projectCodexControlAck } from "./agents/codex/control-reasons";

const requestSchema = z
  .object({ requestId: z.string().uuid(), deviceId: z.string().min(1).max(256) })
  .strict()
  .refine((value) => Buffer.byteLength(value.deviceId, "utf8") <= 256)
  .refine((value) => /^[a-zA-Z0-9_:-]+$/.test(value.deviceId));

type ReceiptRow = {
  session_id: string;
  phase: string;
  result: string | null;
  evidence: string | null;
  device_id: string;
  claim_version: number;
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
  const database = openManagedLedger(dataDir);
  if (!database) return receipt;
  try {
    const { changes } = database
      .prepare(
        "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=? AND session_id=? AND device_id=? AND " +
          "((phase='dispatched' AND result IS NULL) OR " +
          "(phase='resolved' AND json_extract(result,'$.controlOutcome')=? AND json_extract(result,'$.accepted') IS NOT 1 " +
          "AND COALESCE(json_extract(result,'$.recovery'),'')<>'orphaned-claude-command'))",
      )
      .run(
        JSON.stringify({
          accepted: true,
          reconciled: true,
          completed: completedTurnId !== undefined,
          completionObserved: completedTurnId !== undefined,
          ...(completedTurnId === undefined ? {} : { turnId: completedTurnId }),
          controlOutcome: "accepted",
          requestId,
          sessionId,
          runtimeBootId,
        }),
        requestId,
        sessionId,
        deviceId,
        REMOTE_CONTROL_OUTCOMES.unknown,
      );
    if (changes) notifyManagedCommandResolution(dataDir, requestId);
  } finally {
    database.close();
  }
  return readControlReceipt(dataDir, { requestId, deviceId });
}

/** Complete a dispatched deletion after its provider has verified the original source. */
export function completeNativeDeleteReceipt(
  dataDir: string,
  deviceId: string,
  receipt: PendingNativeReceipt,
) {
  const { requestId, sessionId, workspaceId, executionMode, runtimeBootId } = receipt;
  if (typeof executionMode !== "string" || typeof runtimeBootId !== "string") return receipt;
  const database = openManagedLedger(dataDir);
  if (!database) return receipt;
  try {
    const { changes } = database
      .prepare(`
      UPDATE managed_commands SET phase='resolved',result=?
      WHERE request_id=? AND session_id=? AND device_id=? AND phase='dispatched' AND result IS NULL
        AND json_extract(evidence,'$.operation')='delete'
        AND json_extract(evidence,'$.workspaceId')=?
        AND json_extract(evidence,'$.executionMode')=?
        AND json_extract(evidence,'$.runtimeBootId')=?`)
      .run(
        JSON.stringify({
          accepted: true,
          completed: true,
          deleted: true,
          reconciled: true,
          completionObserved: true,
          controlOutcome: "accepted",
          requestId,
          sessionId,
          runtimeBootId,
        }),
        requestId,
        sessionId,
        deviceId,
        workspaceId,
        executionMode,
        runtimeBootId,
      );
    if (changes) notifyManagedCommandResolution(dataDir, requestId);
  } finally {
    database.close();
  }
  return readControlReceipt(dataDir, { requestId, deviceId });
}

/** Persist native completion on the exact accepted stop without replacing its acknowledgement. */
export function completeAcceptedStopReceipt(
  dataDir: string,
  deviceId: string,
  receipt: AcceptedStopReceipt,
) {
  const { requestId, sessionId, workspaceId, executionMode, turnId } = receipt;
  const database = openManagedLedger(dataDir);
  if (!database) return receipt;
  try {
    database
      .prepare(
        `UPDATE managed_commands
          SET result=json_set(result,'$.completed',json('true'),'$.completionObserved',json('true'),'$.turnId',?)
          WHERE request_id=? AND session_id=? AND device_id=? AND phase='resolved'
            AND json_extract(evidence,'$.operation')='stop'
            AND json_extract(evidence,'$.workspaceId')=?
            AND json_extract(evidence,'$.executionMode')=?
            AND json_extract(evidence,'$.turnId')=?
            AND json_type(result,'$.accepted')='true'
            AND COALESCE(json_extract(result,'$.controlOutcome'),'accepted')='accepted'
            AND COALESCE(json_extract(result,'$.turnId'),?)=?
            AND (json_type(result,'$.completed') IS NOT 'true' OR
                 json_type(result,'$.completionObserved') IS NOT 'true' OR
                 json_extract(result,'$.turnId') IS NOT ?)`,
      )
      .run(
        turnId,
        requestId,
        sessionId,
        deviceId,
        workspaceId,
        executionMode,
        turnId,
        turnId,
        turnId,
        turnId,
      );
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

/** Resolve a device-bound control receipt from the durable managed-session ledger. */
export function readControlReceipt(dataDir: string, value: unknown) {
  const { requestId, deviceId } = requestSchema.parse(value);
  const database = openManagedLedger(dataDir);
  if (!database) return { found: false, requestId };
  try {
    beginManagedLedgerWrite(database);

    const row = database
      .prepare(
        "SELECT session_id,phase,result,evidence,device_id,claim_version FROM managed_commands WHERE request_id=? AND (device_id=? OR (device_id='' AND claim_version=0))",
      )
      .get(requestId, deviceId) as ReceiptRow | undefined;
    if (!row) {
      database.exec("COMMIT");
      return { found: false, requestId };
    }
    const ack: unknown = row.result === null ? null : JSON.parse(row.result);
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
    const status =
      row.phase !== "resolved" || ackRecord.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown
        ? REMOTE_CONTROL_OUTCOMES.unknown
        : ackRecord.accepted === true
          ? "accepted"
          : REMOTE_CONTROL_OUTCOMES.notDispatched;
    database.exec("COMMIT");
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
          (typeof evidenceRecord.turnId === "string" &&
            ackRecord.turnId === evidenceRecord.turnId)),
    };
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
