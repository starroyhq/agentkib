import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import { hasAgyQueuedReport } from "../orchestration/agy-report-custody";
import { readWorkerReportRequestMembers } from "../worker-report-ledger";
import { isDeepStrictEqual } from "node:util";
import {
  activationQueueKey,
  hasActivationWork,
  knowsActivationWork,
} from "./provider-activation-work";
import { personalQueueClaim } from "./queue-dispatch-lineage";
import { queueEvidenceSnapshot, type QueueEvidenceSnapshot } from "./queue-evidence-snapshot";
import { queueFact, readQueueFact, type QueueEvidenceRow } from "./queue-evidence-row";
import { archivedQueueDiscardRows, verifiedArchivedQueueDiscard } from "./agy-legacy-queue-discard";
import { readQueuePrivateEvidence } from "./queue-private-evidence";

export type HeldAgyQueueScope = {
  sessionId: string;
  workspaceId: string;
  executionMode: string;
  key?: string;
};
export const usesHeldAgyDrafts = (scope: Pick<HeldAgyQueueScope, "executionMode">) =>
  scope.executionMode === "antigravity-acp-managed";
const uuid = z.uuid();
const uuidV4 = z.uuidv4();
const knownAdmissionFields = new Set([
  "operation",
  "workspaceId",
  "executionMode",
  "runtimeBootId",
  "publicInputHash",
  "projectAgentLeadCreatedAt",
  "projectAgentReportRouting",
]);
const knownResultFields = new Set([
  "accepted",
  "completed",
  "controlOutcome",
  "requestId",
  "sessionId",
  "runtimeBootId",
  "publicInputHash",
  "queuedSubmission",
]);

export function mayDiscardHeldAgyDraft(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
) {
  return (
    item.status === "pending" &&
    isHeldAgyDraft(database, work, item, scope) &&
    archivedQueueDiscardRows(database, item).length === 0
  );
}

export function hasAgyArchiveMemberList(
  database: DatabaseSync,
  sessionId: string,
  requestId: string,
  text: string,
  stored: unknown,
): boolean {
  if (!Array.isArray(stored) || stored.length === 0) return false;
  return isDeepStrictEqual(
    stored,
    readWorkerReportRequestMembers(database, sessionId, requestId, text, true),
  );
}

/** Compatibility: Activated AGY drafts without enough evidence to resume stay in local custody. */
export function isHeldAgyDraft(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
  history?: QueueEvidenceSnapshot | (() => QueueEvidenceSnapshot),
  stagedDiscardId?: string,
): boolean {
  const { key, sessionId } = scope;
  const { id, requestId, originRequestId, deviceId } = item;
  const discarded = item.status === "cancelled" && item.outcomeUnconfirmed === true;
  if (
    !key ||
    !usesHeldAgyDrafts(scope) ||
    item.kind !== "queue" ||
    (!discarded && (item.status !== "pending" || item.outcomeUnconfirmed)) ||
    item.dispatchedAt !== undefined ||
    item.withdrawnBy !== undefined ||
    (item.editedByDeviceId !== undefined && item.editedByDeviceId !== deviceId) ||
    item.requiresAttachments !== false ||
    typeof item.input !== "string" ||
    !originRequestId ||
    !uuid.safeParse(id).success ||
    !uuid.safeParse(requestId).success ||
    new Set([id, requestId, originRequestId]).size !== 3 ||
    deviceId !== item.originDeviceId ||
    !deviceId
  )
    return false;

  const row = personalQueueClaim(database, originRequestId);
  if (!row || personalQueueClaim(database, requestId)) return false;
  const evidence = localReceipt(database, row, item, scope);
  if (!evidence || evidence.operation !== (item.editedByDeviceId ? "queue-update" : "queue-add"))
    return false;

  // The released writer could omit the revision or the report's own independent member list.
  // The latter is identified by an exact original local admission, independent of the current Lead.
  const missingRevision =
    uuidV4.safeParse(id).success &&
    uuidV4.safeParse(requestId).success &&
    hasActivationWork(database) &&
    knowsActivationWork(database, "queue", key, activationQueueKey(item)) &&
    Object.keys(evidence).every((field) => knownAdmissionFields.has(field));
  const missingMembers =
    item.editedByDeviceId === undefined &&
    hasActivationWork(database) &&
    knowsActivationWork(database, "queue", key, activationQueueKey(item)) &&
    (evidence.projectAgentLeadCreatedAt !== undefined || item.workerReportIds !== undefined) &&
    hasAgyQueuedReport(database, sessionId, item.id, originRequestId) &&
    !hasAgyArchiveMemberList(
      database,
      sessionId,
      originRequestId,
      item.input,
      item.workerReportIds,
    );
  if (!missingRevision && !missingMembers) return false;

  const facts =
    typeof history === "function"
      ? history()
      : (history ?? queueEvidenceSnapshot(database, work, scope));
  if (
    facts.ownership([id, requestId, originRequestId], { requireOrigin: true }) !== "P" ||
    !localArchiveAdmissions(database, facts.submissionsFor(id), row, item, scope) ||
    facts.withdrawalsFor(originRequestId, id).length !== 0 ||
    (!missingRevision && readQueuePrivateEvidence(database, item, scope).status !== "verified")
  )
    return false;
  const discards = archivedQueueDiscardRows(database, item);
  if (discarded || stagedDiscardId)
    return (
      discards.length === 1 &&
      (stagedDiscardId === undefined || discards[0]?.request_id === stagedDiscardId) &&
      verifiedArchivedQueueDiscard(discards[0]!, scope, item)
    );
  return discards.length === 0;
}

/** Recover custody of a local text only. The receipt never proves native acceptance. */
function localReceipt(
  database: DatabaseSync,
  row: QueueEvidenceRow,
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
) {
  const evidence = readQueueFact(row.evidence);
  const result = readQueueFact(row.result);
  const submission = queueFact(result?.queuedSubmission);
  if (
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    row.session_id !== scope.sessionId ||
    row.device_id !== item.deviceId ||
    !uuid.safeParse(row.request_id).success ||
    !/^[a-f0-9]{64}$/u.test(row.fingerprint) ||
    !evidence ||
    (evidence.operation !== "queue-add" && evidence.operation !== "queue-update") ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.executionMode !== scope.executionMode ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId ||
    !result ||
    result.accepted !== true ||
    result.completed !== false ||
    result.controlOutcome !== "accepted" ||
    result.sessionId !== scope.sessionId ||
    result.requestId !== row.request_id ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    result.publicInputHash !== evidence.publicInputHash ||
    Object.keys(result).some((field) => !knownResultFields.has(field)) ||
    submission?.id !== item.id ||
    submission.clientUserMessageId !== row.request_id ||
    submission.requestId !== item.requestId ||
    submission.status !== "pending" ||
    Object.keys(submission).length !== 4
  )
    return;
  // An ID reused directly as another command is a conflict even if its receipt has no edges.
  if (personalQueueClaim(database, item.id)) return;
  return evidence;
}

function localArchiveAdmissions(
  database: DatabaseSync,
  receipts: readonly QueueEvidenceRow[],
  edition: QueueEvidenceRow,
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
): boolean {
  if (item.editedByDeviceId === undefined)
    return receipts.length === 1 && receipts[0]?.request_id === edition.request_id;
  // The old writer retained the same first attempt across edits. Preserve the
  // latest existing text only if every edition refers to that never-used attempt.
  const { key } = scope;
  if (!key || !hasActivationWork(database)) return false;
  let admissions = 0;
  for (const row of receipts) {
    const evidence = localReceipt(database, row, item, scope);
    if (
      !evidence ||
      Object.keys(evidence).some((field) => !knownAdmissionFields.has(field)) ||
      !knowsActivationWork(
        database,
        "queue",
        key,
        activationQueueKey({
          ...item,
          originRequestId: row.request_id,
        }),
      )
    )
      return false;
    if (evidence.operation === "queue-add") admissions++;
  }
  return admissions === 1 && receipts.some(({ request_id }) => request_id === edition.request_id);
}

export function heldAgyDraftIds(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  candidates: readonly ClaudeHostWork[],
  scope: HeldAgyQueueScope,
): Set<string> {
  const held = new Set<string>();
  if (!usesHeldAgyDrafts(scope)) return held;
  let snapshot: QueueEvidenceSnapshot | undefined;
  for (const item of candidates) {
    if (
      isHeldAgyDraft(
        database,
        work,
        item,
        scope,
        () => (snapshot ??= queueEvidenceSnapshot(database, work, scope)),
      )
    )
      held.add(item.id);
  }
  return held;
}
