import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasControlRefusalCounterevidence,
  hasNativeWriteAnchor,
} from "./control-attempt-facts";

import { adjudicateEvidence, permits, type EvidenceAxis } from "./evidence-adjudication";
import {
  queueEvidenceSnapshot,
  queueFact as record,
  readQueueFact as readRecord,
  type QueueEvidenceRow,
  type QueueEvidenceSnapshot,
} from "./queue-evidence-snapshot";

type RecordValue = Record<string, unknown>;
export type PersonalQueueClaim = QueueEvidenceRow;
export type PersonalQueueScope = {
  sessionId: string;
  workspaceId: string;
  executionMode: string;
  key?: string;
};
const uuid = z.uuid();

export function personalQueueClaim(db: DatabaseSync, id: string) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id=?`)
    .get(id) as PersonalQueueClaim | undefined;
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
    requestId,
    sessionId: scope.sessionId,
    runtimeBootId: evidence?.runtimeBootId,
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
  removal: PersonalQueueClaim,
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
  const evidence = readRecord(removal.evidence);
  const result = readRecord(removal.result);
  const proof = record(evidence?.queuedWithdrawal);
  const identity = {
    operation: "queue-delete",
    requestId: removal.request_id,
    sessionId: scope.sessionId,
    runtimeBootId: evidence?.runtimeBootId,
    workspaceId: scope.workspaceId,
    executionMode: scope.executionMode,
    deviceId: removal?.device_id,
  };
  if (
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

/** Reduce both sides independently. Neither direction can erase the other's observations. */
function withdrawalFact(
  db: DatabaseSync,
  origin: PersonalQueueClaim,
  scope: PersonalQueueScope,
  submission: RecordValue | undefined,
  custody: RecordValue | undefined,
  present: boolean,
  history: QueueEvidenceSnapshot,
): EvidenceAxis {
  const itemId = submission?.id;
  const initial = submission?.requestId;
  const reverse = history.withdrawalsFor(origin.request_id, itemId);
  const pointer = custody?.withdrawalRequestId;
  const removal = typeof pointer === "string" ? personalQueueClaim(db, pointer) : undefined;
  if (reverse.length > 1 || (pointer !== undefined && !uuid.safeParse(pointer).success)) return "X";
  if (reverse[0] && removal && removal.request_id !== reverse[0].row.request_id) return "X";
  if (reverse[0] && pointer !== undefined && pointer !== reverse[0].row.request_id) return "X";
  if (!custody) return reverse.length ? "M" : "P";
  if (custody.status !== "cancelled") return reverse.length || pointer !== undefined ? "X" : "P";
  if (
    present ||
    custody.turnId !== undefined ||
    custody.id !== itemId ||
    custody.requestId === itemId ||
    custody.requestId === origin.request_id
  )
    return "X";
  if (
    !uuid.safeParse(custody.requestId).success ||
    !uuid.safeParse(initial).success ||
    !uuid.safeParse(itemId).success
  )
    return "M";
  if (personalQueueClaim(db, String(custody.requestId))) return "X";
  if (pointer !== undefined && !removal) return "M";
  const linked = removal ?? reverse[0]?.row;
  if (linked && !verifiedWithdrawal(db, origin, scope, itemId, initial, custody, linked))
    return "X";
  // Compatibility: older withdrawals only linked the original attempt.
  if (pointer === undefined && initial !== custody.requestId) return "M";
  return "P";
}

function attachmentCustodyVerified(
  db: DatabaseSync,
  row: PersonalQueueClaim,
  submission: RecordValue | undefined,
  marker: unknown,
  current: RecordValue | undefined,
  scope: PersonalQueueScope,
): boolean {
  if (marker === undefined) return true;
  const custody = record(marker);
  const itemId = submission?.id;
  const initial = submission?.requestId;
  const device = row.device_id;
  if (
    !custody ||
    !uuid.safeParse(itemId).success ||
    custody.id !== itemId ||
    !uuid.safeParse(custody.requestId).success ||
    custody.requestId === itemId ||
    custody.requestId === row.request_id ||
    (current &&
      (custody.requestId !== current.requestId ||
        (custody.status !== "completed" && current.requiresAttachments !== true)))
  )
    return false;
  // A cancelled marker has already been verified against the independent withdrawal receipt.
  if (custody.status === "cancelled") return true;
  if (custody.requestId !== initial && !unwrittenQueueClaim(db, String(initial), scope, device))
    return false;
  if (
    (custody.status !== "dispatched" && custody.status !== "completed") ||
    typeof custody.turnId !== "string" ||
    !custody.turnId
  )
    return false;
  const sent = personalQueueClaim(db, String(custody.requestId));
  const sentEvidence = sent && readRecord(sent.evidence);
  const result = sent && readRecord(sent.result);
  const boot = sentEvidence?.runtimeBootId;
  const { sessionId, workspaceId, executionMode } = scope;
  const identity = {
    operation: "send",
    requestId: custody.requestId,
    sessionId,
    deviceId: device,
    workspaceId,
    executionMode,
    runtimeBootId: boot,
    expectedRevision: sentEvidence?.expectedRevision,
  };
  if (
    sent?.session_id !== sessionId ||
    sent.device_id !== device ||
    sent.claim_version !== 1 ||
    sentEvidence?.operation !== "send" ||
    sentEvidence.workspaceId !== workspaceId ||
    sentEvidence.executionMode !== executionMode ||
    typeof boot !== "string" ||
    !boot ||
    hasControlAcceptanceCounterevidence(sentEvidence, identity)
  )
    return false;
  const terminal = record(sentEvidence.agyPromptTerminal);
  if (
    (sentEvidence.agyPromptTerminal !== undefined && terminal?.rpcId !== custody.turnId) ||
    (result?.turnId != null && result.turnId !== custody.turnId) ||
    (current && custody.status === "completed" && current.status !== "succeeded")
  )
    return false;
  if (custody.status === "dispatched" && sent.phase === "dispatched" && !result) return true;
  return (
    sent.phase === "resolved" &&
    result !== undefined &&
    result.requestId === custody.requestId &&
    result.sessionId === sessionId &&
    result.runtimeBootId === boot &&
    controlAttemptResult(result, identity) === "accepted"
  );
}

/** The admission receipt proves a local input. Each later dispatch keeps its own claim. */
export function personalQueueAttemptFacts(
  db: DatabaseSync,
  work: readonly RecordValue[],
  row: PersonalQueueClaim,
  scope: PersonalQueueScope,
  history = queueEvidenceSnapshot(db, work, scope),
): "unrelated" | "queued" | "unverified" {
  const result = readRecord(row.result);
  const evidence = readRecord(row.evidence);
  if (evidence?.operation === "queue-add" || evidence?.operation === "queue-update") {
    const submission = record(result?.queuedSubmission);
    const current = work.find((item) => item.id === submission?.id);
    const custody = record(evidence.queuedSubmission);
    const H = history.ownership([row.request_id, submission?.id, submission?.requestId], {
      checkClaimRoles: false,
    });
    const W = withdrawalFact(db, row, scope, submission, custody, !!current, history);
    if (
      adjudicateEvidence({ ...permits, H, W }, "ordinary") !== "allow" ||
      (evidence.queuedSubmission !== undefined &&
        (submission?.clientUserMessageId !== row.request_id ||
          !attachmentCustodyVerified(
            db,
            row,
            submission,
            evidence.queuedSubmission,
            current,
            scope,
          )))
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
    requestId: origin,
    sessionId,
    runtimeBootId: evidence.runtimeBootId,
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
  const H = history.ownership(
    [origin, initial, current?.originRequestId, current?.requestId, custody?.requestId],
    { checkClaimRoles: false },
  );
  const W = withdrawalFact(db, row, scope, submission, custody, !!current, history);
  if (adjudicateEvidence({ ...permits, H, W }, "ordinary") !== "allow") return "unverified";

  // Edits preserve the stable item ID. A retry may change the dispatch ID only
  // when the admission's original dispatch has its own unwritten receipt.
  if (
    current &&
    current.requestId !== initial &&
    !unwrittenQueueClaim(db, String(initial), scope, device)
  )
    return "unverified";

  return attachmentCustodyVerified(db, row, submission, marker, current, scope)
    ? "queued"
    : "unverified";
}

export function serialPersonalQueueIsVerified(
  db: DatabaseSync,
  work: readonly RecordValue[],
  item: RecordValue,
  scope: PersonalQueueScope,
  history = queueEvidenceSnapshot(db, work, scope),
) {
  if (typeof item.id !== "string") return false;
  // A current item by itself cannot replace its original local admission.
  // Reclaimed DSH items are instead anchored by the native migration journal.
  const H = history.ownership([item.id, item.requestId, item.originRequestId], {
    requireOrigin: true,
  });
  if (adjudicateEvidence({ ...permits, H }, "ordinary") !== "allow") return false;
  for (const id of new Set([item.id, item.originRequestId])) {
    if (typeof id !== "string") continue;
    const origin = personalQueueClaim(db, id);
    if (!origin) continue;
    // An edit receipt is a reference to the stable item, even when its envelope
    // is unreadable. It cannot stand in for the original admission.
    if (id !== item.id && readRecord(origin.evidence) === undefined) continue;
    if (personalQueueAttemptFacts(db, work, origin, scope, history) === "unverified") return false;
  }
  return true;
}
