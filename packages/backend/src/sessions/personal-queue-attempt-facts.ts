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

/** The admission receipt proves a local input. Each later dispatch keeps its own claim. */
export function personalQueueAttemptFacts(
  db: DatabaseSync,
  work: readonly RecordValue[],
  row: PersonalQueueClaim,
  scope: PersonalQueueScope,
): "unrelated" | "queued" | "unverified" {
  const result = readRecord(row.result);
  const evidence = readRecord(row.evidence);
  if (evidence?.operation === "queue-add" || evidence?.operation === "queue-update")
    return "unrelated";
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
  const belongsToAnother = (id: unknown) =>
    work.some(
      (item) => item.id !== origin && [item.id, item.originRequestId, item.requestId].includes(id),
    );
  if (
    matches.length > 1 ||
    belongsToAnother(initial) ||
    belongsToAnother(origin) ||
    (current &&
      (current.kind !== "queue" ||
        current.deviceId !== device ||
        current.originDeviceId !== device ||
        !uuid.safeParse(current.requestId).success ||
        current.requestId === origin ||
        belongsToAnother(current.requestId)))
  )
    return "unverified";

  const competingOrigins = work.flatMap((item) =>
    item.id !== origin && typeof item.id === "string" ? [item.id] : [],
  );
  if (
    competingOrigins.length &&
    db
      .prepare(`SELECT 1 FROM managed_commands
    WHERE request_id IN (SELECT value FROM json_each(?)) AND session_id=? AND phase='resolved'
      AND json_extract(CASE WHEN json_valid(result) THEN result ELSE '{}' END,'$.queuedSubmission.requestId') IN (?,?) LIMIT 1`)
      .get(
        JSON.stringify(competingOrigins),
        sessionId,
        initial as string,
        String(current?.requestId ?? initial),
      )
  )
    return "unverified";

  // Edits preserve the stable item ID. A retry may change the dispatch ID only
  // when the admission's original dispatch has its own unwritten receipt.
  if (current && current.requestId !== initial) {
    const first = personalQueueClaim(db, String(initial));
    const firstEvidence = first && readRecord(first.evidence);
    const firstResult = first && readRecord(first.result);
    if (
      !first ||
      first.session_id !== sessionId ||
      first.device_id !== device ||
      first.claim_version !== 1 ||
      first.phase !== "resolved" ||
      !firstEvidence ||
      firstEvidence.operation !== "send" ||
      firstEvidence.workspaceId !== workspaceId ||
      firstEvidence.executionMode !== executionMode ||
      !firstResult ||
      firstResult.requestId !== initial ||
      firstResult.sessionId !== sessionId ||
      firstResult.runtimeBootId !== firstEvidence.runtimeBootId ||
      controlAttemptResult(firstResult, {
        ...identity,
        expectedRevision: firstEvidence.expectedRevision,
      }) !== "unwritten" ||
      hasControlRefusalCounterevidence(firstEvidence, {
        ...identity,
        expectedRevision: firstEvidence.expectedRevision,
      })
    )
      return "unverified";
  }

  if (marker === undefined) return "queued";
  const custody = record(marker);
  if (
    !custody ||
    custody.id !== origin ||
    !uuid.safeParse(custody.requestId).success ||
    custody.requestId === origin ||
    belongsToAnother(custody.requestId) ||
    (current && (custody.requestId !== current.requestId || current.requiresAttachments !== true))
  )
    return "unverified";
  if (custody.status === "cancelled")
    return !current && custody.requestId === initial && custody.turnId === undefined
      ? "queued"
      : "unverified";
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
  if (!origin) return item.originRequestId !== item.id;
  const fact = personalQueueAttemptFacts(db, work, origin, scope);
  return fact === "queued" || (fact === "unrelated" && item.originRequestId !== item.id);
}
