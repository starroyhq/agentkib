import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasControlRefusalCounterevidence,
  hasNativeWriteAnchor,
} from "./control-attempt-facts";

type RecordValue = Record<string, unknown>;
export type PersonalQueueClaim = {
  request_id: string;
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};
export type PersonalQueueScope = { sessionId: string; workspaceId: string; executionMode: string };
const uuid = z.uuid();
const record = (input: unknown): RecordValue | undefined =>
  input && typeof input === "object" && !Array.isArray(input) ? (input as RecordValue) : undefined;

function readRecord(json: string | null) {
  try {
    return json === null ? undefined : record(JSON.parse(json));
  } catch {
    return undefined;
  }
}

export function personalQueueClaim(db: DatabaseSync, id: string) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id=?`)
    .get(id) as PersonalQueueClaim | undefined;
}

const queueOriginIds = (item: RecordValue) => [item.id, item.originRequestId];

function hasCompetingEnqueue(
  db: DatabaseSync,
  work: readonly RecordValue[],
  itemId: unknown,
  sessionId: string,
  keys: readonly unknown[],
) {
  const ids = keys.filter((id) => typeof id === "string");
  const others = work.filter((item) => item.id !== itemId);
  const competingOrigins = new Set(
    others.flatMap(queueOriginIds).filter((id): id is string => typeof id === "string"),
  );
  if (
    others.some((item) =>
      [...queueOriginIds(item), item.requestId].some(
        (id) => typeof id === "string" && ids.includes(id),
      ),
    )
  )
    return true;
  if (!competingOrigins.size) return false;
  // Include the explicit enqueue's request ID as well as the stable personal ID.
  // The opposite endpoint can be an item, an enqueue origin, or a dispatch attempt.
  return !!db
    .prepare(`SELECT 1 FROM managed_commands
      WHERE request_id IN (SELECT value FROM json_each($origins)) AND session_id=$sessionId
        AND json_extract(CASE WHEN json_valid(result) THEN result ELSE '{}' END,
          '$.queuedSubmission.requestId') IN (SELECT value FROM json_each($ids)) LIMIT 1`)
    .get({
      origins: JSON.stringify([...competingOrigins]),
      sessionId,
      ids: JSON.stringify(ids),
    });
}

export function unwrittenQueueClaim(
  db: DatabaseSync,
  requestId: string,
  scope: PersonalQueueScope,
  deviceId: string | null,
) {
  const row = personalQueueClaim(db, requestId);
  const evidence = row && readRecord(row.evidence);
  const result = row && readRecord(row.result);
  const identity = {
    operation: "send",
    executionMode: scope.executionMode,
    workspaceId: scope.workspaceId,
    deviceId,
    expectedRevision: evidence?.expectedRevision,
  };
  return (
    row?.session_id === scope.sessionId &&
    row.device_id === deviceId &&
    row.claim_version === 1 &&
    row.phase === "resolved" &&
    /^[a-f0-9]{64}$/.test(row.fingerprint) &&
    evidence?.operation === "send" &&
    evidence.workspaceId === scope.workspaceId &&
    evidence.executionMode === scope.executionMode &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    Number.isSafeInteger(evidence.expectedRevision) &&
    Number(evidence.expectedRevision) >= 0 &&
    result?.requestId === requestId &&
    result.sessionId === scope.sessionId &&
    result.runtimeBootId === evidence.runtimeBootId &&
    controlAttemptResult(result, identity) === "unwritten" &&
    !hasControlRefusalCounterevidence(evidence, identity)
  );
}

export type QueuedWithdrawalProof = {
  originRequestId: string;
  itemId: string;
  initialRequestId: string;
  attemptRequestId: string;
};

function verifiedWithdrawal(
  db: DatabaseSync,
  origin: PersonalQueueClaim,
  scope: PersonalQueueScope,
  itemId: unknown,
  initial: unknown,
  custody: RecordValue,
) {
  if (
    custody.id !== itemId ||
    custody.turnId !== undefined ||
    !uuid.safeParse(itemId).success ||
    !uuid.safeParse(initial).success ||
    !uuid.safeParse(custody.requestId).success ||
    custody.requestId === origin.request_id ||
    custody.requestId === itemId
  )
    return false;
  // Compatibility: older withdrawals only linked the original attempt.
  if (custody.withdrawalRequestId === undefined)
    return custody.requestId === initial && !personalQueueClaim(db, String(initial));
  if (!uuid.safeParse(custody.withdrawalRequestId).success) return false;
  const removal = personalQueueClaim(db, String(custody.withdrawalRequestId));
  const evidence = removal && readRecord(removal.evidence);
  const result = removal && readRecord(removal.result);
  const proof = record(evidence?.queuedWithdrawal);
  const identity = {
    operation: "queue-delete",
    workspaceId: scope.workspaceId,
    executionMode: scope.executionMode,
    deviceId: removal?.device_id,
  };
  if (
    !removal ||
    removal.request_id === origin.request_id ||
    removal.request_id === initial ||
    removal.request_id === custody.requestId ||
    removal.session_id !== scope.sessionId ||
    removal.claim_version !== 1 ||
    removal.phase !== "resolved" ||
    !removal.device_id ||
    !/^[a-f0-9]{64}$/.test(removal.fingerprint) ||
    evidence?.operation !== "queue-delete" ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.executionMode !== scope.executionMode ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId ||
    result?.requestId !== removal.request_id ||
    result.sessionId !== scope.sessionId ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    result.completed !== true ||
    hasControlAcceptanceCounterevidence(evidence, identity) ||
    hasNativeWriteAnchor(evidence) ||
    controlAttemptResult(result, identity) !== "accepted" ||
    hasNativeWriteAnchor(result) ||
    proof?.originRequestId !== origin.request_id ||
    proof.itemId !== itemId ||
    proof.initialRequestId !== initial ||
    proof.attemptRequestId !== custody.requestId ||
    personalQueueClaim(db, String(custody.requestId))
  )
    return false;
  return (
    custody.requestId === initial ||
    unwrittenQueueClaim(db, String(initial), scope, origin.device_id)
  );
}

/** The admission receipt proves a local input. Each later dispatch keeps its own claim. */
export function personalQueueAttemptFacts(
  db: DatabaseSync,
  work: readonly RecordValue[],
  row: PersonalQueueClaim,
  scope: PersonalQueueScope,
): "unrelated" | "queued" | "unverified" {
  const result = readRecord(row.result);
  const evidence = readRecord(row.evidence);
  if (evidence?.operation === "queue-add" || evidence?.operation === "queue-update") {
    const submission = record(result?.queuedSubmission);
    const current = work.find((item) => item.id === submission?.id);
    const custody = record(evidence.queuedSubmission);
    if (
      submission &&
      hasCompetingEnqueue(db, work, submission.id, scope.sessionId, [
        submission.id,
        row.request_id,
        submission.requestId,
        current?.requestId,
        custody?.requestId,
      ])
    )
      return "unverified";
    if (
      custody?.status === "cancelled" &&
      (current ||
        submission?.clientUserMessageId !== row.request_id ||
        !verifiedWithdrawal(db, row, scope, submission?.id, submission?.requestId, custody))
    )
      return "unverified";
    return "unrelated";
  }
  if (result?.status !== "queued" && result?.queuedSubmission === undefined) return "unrelated";
  if (evidence?.operation !== "send") return "unverified";
  const { request_id: origin, device_id: device } = row;
  const { sessionId, workspaceId, executionMode } = scope;
  const submission = record(result?.queuedSubmission);
  const initial = submission?.requestId;
  const identity = {
    operation: "send",
    executionMode,
    workspaceId,
    deviceId: device,
    expectedRevision: evidence.expectedRevision,
  };
  const { queuedSubmission: marker, ...admission } = evidence;
  if (
    row.session_id !== sessionId ||
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    !device ||
    !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
    evidence.workspaceId !== workspaceId ||
    evidence.executionMode !== executionMode ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId ||
    !Number.isSafeInteger(evidence.expectedRevision) ||
    Number(evidence.expectedRevision) < 0 ||
    evidence.nativeId !== undefined ||
    evidence.agyLease !== undefined ||
    evidence.cliDatabaseIdentity !== undefined ||
    hasControlRefusalCounterevidence(admission, identity) ||
    hasNativeWriteAnchor(result) ||
    controlAttemptResult(result, identity, true) !== "queued" ||
    result?.requestId !== origin ||
    result.sessionId !== sessionId ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    result.completed !== false ||
    result.controlOutcome !== "accepted" ||
    (result.completionObserved !== undefined && result.completionObserved !== false) ||
    !uuid.safeParse(origin).success ||
    !uuid.safeParse(initial).success ||
    initial === origin ||
    submission?.id !== origin ||
    submission.clientUserMessageId !== origin ||
    submission.status !== "pending"
  )
    return "unverified";

  const matches = work.filter((item) => item.id === origin);
  const current = matches[0];
  if (
    matches.length > 1 ||
    (current &&
      (current.kind !== "queue" ||
        current.deviceId !== device ||
        current.originDeviceId !== device ||
        !uuid.safeParse(current.requestId).success ||
        current.requestId === origin))
  )
    return "unverified";

  const custody = record(marker);
  if (
    hasCompetingEnqueue(db, work, origin, sessionId, [
      origin,
      initial,
      current?.originRequestId,
      current?.requestId,
      custody?.requestId,
    ])
  )
    return "unverified";

  // Edits preserve the stable item ID. A retry may change the dispatch ID only
  // when the admission's original dispatch has its own unwritten receipt.
  if (
    current &&
    current.requestId !== initial &&
    !unwrittenQueueClaim(db, String(initial), scope, device)
  )
    return "unverified";

  if (marker === undefined) return "queued";
  if (
    !custody ||
    custody.id !== origin ||
    !uuid.safeParse(custody.requestId).success ||
    custody.requestId === origin ||
    (current && (custody.requestId !== current.requestId || current.requiresAttachments !== true))
  )
    return "unverified";
  if (custody.status === "cancelled")
    return !current && verifiedWithdrawal(db, row, scope, origin, initial, custody)
      ? "queued"
      : "unverified";
  if (custody.requestId !== initial && !unwrittenQueueClaim(db, String(initial), scope, device))
    return "unverified";
  if (
    (custody.status !== "dispatched" && custody.status !== "completed") ||
    typeof custody.turnId !== "string" ||
    !custody.turnId
  )
    return "unverified";
  const sent = personalQueueClaim(db, String(custody.requestId));
  const sentResult = sent && readRecord(sent.result);
  const sentEvidence = sent && readRecord(sent.evidence);
  const scopedSend =
    sent?.session_id === sessionId &&
    sent.device_id === device &&
    sent.claim_version === 1 &&
    sentEvidence?.operation === "send" &&
    sentEvidence.workspaceId === workspaceId &&
    sentEvidence.executionMode === executionMode;
  if (!scopedSend) return "unverified";
  const identityForSend = { ...identity, expectedRevision: sentEvidence?.expectedRevision };
  if (sentEvidence && hasControlAcceptanceCounterevidence(sentEvidence, identityForSend))
    return "unverified";
  const terminal = record(sentEvidence?.agyPromptTerminal);
  if (terminal && terminal.rpcId !== custody.turnId) return "unverified";
  if (current && custody.status === "completed" && current.status !== "succeeded")
    return "unverified";
  if (custody.status === "dispatched" && sent?.phase === "dispatched" && !sentResult)
    return "queued";
  return sent?.phase === "resolved" &&
    sentResult !== undefined &&
    sentResult.requestId === custody.requestId &&
    sentResult.sessionId === sessionId &&
    sentResult.runtimeBootId === sentEvidence?.runtimeBootId &&
    controlAttemptResult(sentResult, identityForSend) === "accepted"
    ? "queued"
    : "unverified";
}

export function serialPersonalQueueIsVerified(
  db: DatabaseSync,
  work: readonly RecordValue[],
  item: RecordValue,
  scope: PersonalQueueScope,
) {
  if (typeof item.id !== "string") return false;
  const origin = personalQueueClaim(db, item.id);
  if (origin) {
    const fact = personalQueueAttemptFacts(db, work, origin, scope);
    if (fact !== "unrelated") return fact === "queued";
  }
  const currentOrigin =
    typeof item.originRequestId === "string"
      ? personalQueueClaim(db, item.originRequestId)
      : undefined;
  const first = record(readRecord(currentOrigin?.result ?? null)?.queuedSubmission);
  return (
    item.originRequestId !== item.id &&
    !hasCompetingEnqueue(db, work, item.id, scope.sessionId, [
      ...queueOriginIds(item),
      item.requestId,
      first?.id === item.id ? first?.requestId : undefined,
    ])
  );
}
