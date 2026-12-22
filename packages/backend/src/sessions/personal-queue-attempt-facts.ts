import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasControlRefusalCounterevidence,
  hasNativeWriteAnchor,
} from "./control-attempt-facts";
import { replacementDispatchId } from "./scheduled-send-proof";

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
  if (
    row?.session_id !== scope.sessionId ||
    row.device_id !== deviceId ||
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    evidence?.operation !== "send" ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.executionMode !== scope.executionMode ||
    controlAttemptResult(result, identity) !== "unwritten" ||
    hasControlRefusalCounterevidence(evidence, identity)
  )
    return false;
  // Compatibility: Pre-activation AGY refusals can omit the versioned request envelope.
  const hasEnvelope =
    evidence.expectedRevision !== undefined ||
    evidence.runtimeBootId !== undefined ||
    result?.runtimeBootId !== undefined ||
    /^[a-f0-9]{64}$/.test(row.fingerprint);
  if (!hasEnvelope) return scope.executionMode === "antigravity-acp-managed";
  return (
    /^[a-f0-9]{64}$/.test(row.fingerprint) &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    Number.isSafeInteger(evidence.expectedRevision) &&
    Number(evidence.expectedRevision) >= 0 &&
    result?.requestId === requestId &&
    result.sessionId === scope.sessionId &&
    result.runtimeBootId === evidence.runtimeBootId
  );
}

/** Compute each replacement edge from the admitted stable item and immutable attempt ID. */
export function dispatchLineageVerified(
  db: DatabaseSync,
  itemId: string,
  attempts: Iterable<string>,
  current: string,
  scope: PersonalQueueScope,
  deviceId: string | null,
) {
  const proven = new Set([current]);
  for (const first of attempts) {
    const seen = new Set<string>();
    for (let attempt = first; !proven.has(attempt);) {
      if (seen.has(attempt)) return false;
      seen.add(attempt);
      if (!unwrittenQueueClaim(db, attempt, scope, deviceId)) return false;
      // Previously saved random v4 replacements have only the independently
      // linked predecessor receipt. Never use that exception for a v8 successor.
      if (current[14] !== "8") break;
      attempt = replacementDispatchId(itemId, attempt);
    }
    for (const attempt of seen) proven.add(attempt);
  }
  return true;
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
  return dispatchLineageVerified(
    db,
    String(itemId),
    [String(initial)],
    String(custody.requestId),
    scope,
    origin.device_id,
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

function requiresQueueCustody(db: DatabaseSync, item: RecordValue | undefined) {
  if (item?.requiresAttachments !== true) return false;
  if (item.status === "succeeded") return true;
  const sent =
    typeof item.requestId === "string" ? personalQueueClaim(db, item.requestId) : undefined;
  return (
    hasNativeWriteAnchor(sent && readRecord(sent.evidence), "send") ||
    hasNativeWriteAnchor(sent && readRecord(sent.result), "send")
  );
}

function attachmentCustodyVerified(
  db: DatabaseSync,
  row: PersonalQueueClaim,
  submission: RecordValue | undefined,
  marker: unknown,
  current: RecordValue | undefined,
  scope: PersonalQueueScope,
): boolean {
  // A transient local dispatch mark precedes the native write. A completed item
  // or an independent native anchor requires custody even when the whole section is absent.
  if (marker === undefined) return !requiresQueueCustody(db, current);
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
  if (
    !dispatchLineageVerified(
      db,
      String(itemId),
      [String(initial)],
      String(custody.requestId),
      scope,
      device,
    )
  )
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

const verifiesAcpLineage = (scope: PersonalQueueScope) =>
  scope.executionMode === "antigravity-acp-managed" || scope.executionMode === "acp-managed";

/** A local acknowledgement cannot authorize a different version or an unproved attempt. */
function localQueueAdmission(row: PersonalQueueClaim, scope: PersonalQueueScope) {
  const evidence = readRecord(row.evidence);
  const result = readRecord(row.result);
  const operation = evidence?.operation;
  if (operation !== "queue-add" && operation !== "queue-update" && operation !== "send") return;
  const localSend = operation === "send";
  const { sessionId, workspaceId, executionMode } = scope;
  const { request_id: requestId, device_id: deviceId } = row;
  const runtimeBootId = evidence?.runtimeBootId;
  const submission = record(result?.queuedSubmission);
  const initial = submission?.requestId;
  const itemId = submission?.id;
  if (
    row.session_id !== sessionId ||
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    !deviceId ||
    !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
    evidence?.workspaceId !== workspaceId ||
    evidence.executionMode !== executionMode ||
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    result?.requestId !== requestId ||
    result.sessionId !== sessionId ||
    result.runtimeBootId !== runtimeBootId ||
    !uuid.safeParse(requestId).success ||
    typeof itemId !== "string" ||
    !uuid.safeParse(itemId).success ||
    typeof initial !== "string" ||
    !uuid.safeParse(initial).success ||
    (localSend ? itemId !== requestId : itemId === requestId) ||
    initial === itemId ||
    initial === requestId ||
    submission?.clientUserMessageId !== requestId ||
    submission.status !== "pending"
  )
    return;
  const identity = {
    operation,
    requestId,
    sessionId,
    deviceId,
    workspaceId,
    executionMode,
    runtimeBootId,
    ...(localSend && { expectedRevision: evidence.expectedRevision }),
  };
  const { queuedSubmission: marker, ...claim } = evidence;
  if (
    (localSend &&
      (!Number.isSafeInteger(evidence.expectedRevision) ||
        Number(evidence.expectedRevision) < 0 ||
        evidence.nativeId !== undefined ||
        evidence.agyLease !== undefined ||
        evidence.cliDatabaseIdentity !== undefined)) ||
    hasControlAcceptanceCounterevidence(claim, identity) ||
    hasNativeWriteAnchor(claim) ||
    hasNativeWriteAnchor(result) ||
    result.completed !== false ||
    result.controlOutcome !== "accepted" ||
    (result.completionObserved !== undefined && result.completionObserved !== false) ||
    controlAttemptResult(result, identity, true) !== (localSend ? "queued" : "accepted")
  )
    return;
  return { submission, marker, initial, itemId, operation };
}

function serialQueueLineageVerified(
  db: DatabaseSync,
  current: RecordValue,
  scope: PersonalQueueScope,
  receipts: readonly PersonalQueueClaim[],
) {
  if (!verifiesAcpLineage(scope)) return true;
  return verifiedQueueLineage(db, current, scope, receipts) !== undefined;
}

function verifiedQueueLineage(
  db: DatabaseSync,
  current: RecordValue,
  scope: PersonalQueueScope,
  receipts: readonly PersonalQueueClaim[],
) {
  if (
    typeof current.originRequestId !== "string" ||
    !current.originRequestId ||
    current.kind !== "queue" ||
    typeof current.deviceId !== "string" ||
    current.deviceId !== current.originDeviceId ||
    typeof current.requestId !== "string" ||
    !uuid.safeParse(current.requestId).success ||
    current.requestId === current.id
  )
    return;
  let foundOrigin = false;
  let foundCurrent = false;
  const attempts = new Set<string>();
  for (const row of receipts) {
    const local = localQueueAdmission(row, scope);
    if (!local || local.itemId !== current.id || current.requestId === row.request_id) return;
    const edit = local.operation === "queue-update";
    const owner = row.request_id === current.originRequestId;
    if ((!edit || owner) && row.device_id !== (edit ? current.editedByDeviceId : current.deviceId))
      return;
    foundOrigin ||= !edit;
    foundCurrent ||= owner && edit === (current.editedByDeviceId !== undefined);
    attempts.add(local.initial);
  }
  if (
    foundOrigin &&
    foundCurrent &&
    dispatchLineageVerified(
      db,
      String(current.id),
      attempts,
      current.requestId,
      scope,
      current.deviceId,
    )
  )
    return { attempts, requestId: current.requestId };
}

/** Refuse a new replacement whose lineage could not be re-established from reopened evidence. */
export function serialQueueReplacementIsVerifiable(
  db: DatabaseSync,
  work: readonly RecordValue[],
  item: RecordValue,
  scope: PersonalQueueScope,
) {
  if (!verifiesAcpLineage(scope)) return true;
  if (typeof item.id !== "string") return false;
  const history = queueEvidenceSnapshot(db, work, scope);
  const lineage = verifiedQueueLineage(db, item, scope, history.submissionsFor(item.id));
  // Every existing anchor must reach the successor. An isolated historical v4
  // attempt is usable with Z but cannot authorize an unreconstructible v8 change.
  return (
    !!lineage &&
    (lineage.requestId[14] === "8" ||
      (lineage.attempts.size === 1 && lineage.attempts.has(lineage.requestId)))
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
      (verifiesAcpLineage(scope) && submission && !localQueueAdmission(row, scope)) ||
      (current &&
        !serialQueueLineageVerified(
          db,
          current,
          scope,
          history.submissionsFor(String(current.id)),
        )) ||
      (((submission && verifiesAcpLineage(scope) && evidence.operation === "queue-add") ||
        evidence.queuedSubmission !== undefined) &&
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
  const local = localQueueAdmission(row, scope);
  if (!local) return "unverified";
  const { submission, marker, initial } = local;
  const { request_id: origin, device_id: device } = row;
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

  if (
    current &&
    !serialQueueLineageVerified(db, current, scope, history.submissionsFor(String(current.id)))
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
    !verifiesAcpLineage(scope) &&
    current.requestId !== initial &&
    !unwrittenQueueClaim(db, initial, scope, device)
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
  if (!serialQueueLineageVerified(db, item, scope, history.submissionsFor(item.id))) return false;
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

/** The claimant must still own this exact reservation in the same local write transaction. */
export function queueClaimOwnership(
  db: DatabaseSync,
  identity: PersonalQueueScope & {
    key: string;
    itemId: string;
    requestId: string;
  },
): EvidenceAxis {
  const row = db
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(identity.key);
  if (typeof row?.record !== "string") return "M";
  const state = readRecord(row.record);
  if (state?.version !== 1 || !Array.isArray(state.work)) return "M";
  const work = state.work.map(record).filter((item): item is RecordValue => item !== undefined);
  if (work.length !== state.work.length) return "M";
  const item = work.find((entry) => entry.id === identity.itemId);
  if (item?.requestId !== identity.requestId || item.status !== "claimed") return "F";
  const history = queueEvidenceSnapshot(db, work, identity);
  return serialPersonalQueueIsVerified(db, work, item, identity, history) ? "P" : "M";
}
