import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { hasNativeWriteAnchor } from "./control-attempt-facts";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
  stableJson,
} from "./control-fingerprint";
import { readQueueFact, type QueueEvidenceRow } from "./queue-evidence-row";

const uuid = z.uuid();
type DiscardScope = { key?: string; sessionId: string; workspaceId: string; executionMode: string };
type DiscardDraft = Pick<ClaudeHostWork, "id" | "originRequestId" | "requestId" | "deviceId">;

type DiscardRequest = {
  requestId: string;
  deviceId: string;
  expectedRevision?: number;
  publicInputHash?: string;
};

export function isHeldQueueWithdrawalRequest(
  scope: { key: string; sessionId: string },
  request: Record<string, unknown> & DiscardRequest,
  itemId: string,
): boolean {
  const publicInput = {
    operation: "queue-delete",
    sessionId: scope.sessionId,
    expectedRevision: request.expectedRevision,
    queuedSubmissionId: itemId,
  };
  if (
    request.publicInputHash !== undefined &&
    request.publicInputHash !== controlReceiptFingerprint(stableJson(publicInput))
  )
    return false;
  const expected = {
    ...publicInput,
    requestId: request.requestId,
    deviceId: request.deviceId,
    experimentalEnabled: true,
    serialQueueTarget: scope.key,
    ...(request.publicInputHash !== undefined && { publicInputHash: request.publicInputHash }),
  };
  return (
    claudeCommandFingerprintInput({ ...request, serialQueueTarget: scope.key }) ===
    claudeCommandFingerprintInput(expected)
  );
}

export function archivedQueueDiscardProof(
  item: DiscardDraft & { status?: unknown; outcomeUnconfirmed?: unknown },
) {
  // A discard names its original draft without copying its text into another ledger.
  const { status: _status, outcomeUnconfirmed: _unconfirmed, ...retained } = item;
  return {
    itemId: item.id,
    originRequestId: item.originRequestId,
    attemptRequestId: item.requestId,
    draftDigest: controlReceiptFingerprint(stableJson(retained)),
  };
}

export function archivedQueueDiscardRows(database: DatabaseSync, item: DiscardDraft) {
  return database
    .prepare(
      `SELECT * FROM managed_commands WHERE CASE WHEN json_valid(evidence) THEN
         json_extract(evidence,'$.archivedQueueDiscard.itemId')=? OR
         json_extract(evidence,'$.archivedQueueDiscard.originRequestId')=? OR
         json_extract(evidence,'$.archivedQueueDiscard.attemptRequestId')=? END`,
    )
    .all(item.id, item.originRequestId ?? null, item.requestId) as QueueEvidenceRow[];
}

export function verifiedArchivedQueueDiscard(
  row: QueueEvidenceRow,
  scope: DiscardScope,
  item: Parameters<typeof archivedQueueDiscardProof>[0],
): boolean {
  const evidence = readQueueFact(row.evidence);
  const result = readQueueFact(row.result);
  if (
    !scope.key ||
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    row.session_id !== scope.sessionId ||
    row.device_id !== item.deviceId ||
    !uuid.safeParse(row.request_id).success ||
    [item.id, item.originRequestId, item.requestId].includes(row.request_id) ||
    evidence?.operation !== "queue-delete" ||
    evidence.executionMode !== scope.executionMode ||
    evidence.workspaceId !== scope.workspaceId ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId ||
    typeof evidence.expectedRevision !== "number" ||
    !Number.isSafeInteger(evidence.expectedRevision) ||
    evidence.expectedRevision < 0 ||
    (evidence.publicInputHash !== undefined && typeof evidence.publicInputHash !== "string") ||
    result?.accepted !== true ||
    result.completed !== true ||
    result.controlOutcome !== "accepted" ||
    result.outcome !== undefined ||
    result.requestId !== row.request_id ||
    result.sessionId !== scope.sessionId ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    result.publicInputHash !== evidence.publicInputHash ||
    result.queuedSubmission !== undefined ||
    evidence.queueProofV1 !== undefined ||
    evidence.queuedWithdrawal !== undefined ||
    hasNativeWriteAnchor(evidence) ||
    hasNativeWriteAnchor(result) ||
    stableJson(evidence.archivedQueueDiscard) !== stableJson(archivedQueueDiscardProof(item))
  )
    return false;
  const command = {
    operation: "queue-delete",
    sessionId: scope.sessionId,
    requestId: row.request_id,
    deviceId: item.deviceId,
    expectedRevision: evidence.expectedRevision,
    experimentalEnabled: true,
    queuedSubmissionId: item.id,
    serialQueueTarget: scope.key,
    ...(typeof evidence.publicInputHash === "string" && {
      publicInputHash: evidence.publicInputHash,
    }),
  };
  return (
    isHeldQueueWithdrawalRequest(
      { key: scope.key, sessionId: scope.sessionId },
      command,
      item.id,
    ) && row.fingerprint === controlReceiptFingerprint(claudeCommandFingerprintInput(command))
  );
}
