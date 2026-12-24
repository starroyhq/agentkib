import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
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
import { transitionAuthority, type QueueLifecycle } from "./transition-authority";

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

type TextDraft = {
  id: string;
  requestId: string;
  originRequestId: string;
  deviceId: string;
  editedByDeviceId?: unknown;
};

export function mayDiscardHeldAgyDraft(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
  deviceId: string | undefined,
  archive = readAgyQueueArchive(database, work, item, scope),
) {
  return (
    transitionAuthority({
      kind: "queue-lifecycle",
      action: "discard",
      lifecycle: archive?.lifecycle ?? "active",
      ownerMatches: deviceId !== undefined && deviceId === item.deviceId,
    }).effect === "allow-withdraw"
  );
}

export function hasVerifiedAgyReportMembers(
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

/** Only AGY queues carry independent report members on the original item. */
export function queueReportCustody(
  database: DatabaseSync,
  sessionId: string,
  item: Pick<ClaudeHostWork, "workerReportIds" | "originRequestId" | "input">,
): "verified" | "unverified" {
  if (item.workerReportIds === undefined) return "verified";
  return typeof item.input === "string" &&
    item.originRequestId &&
    hasVerifiedAgyReportMembers(
      database,
      sessionId,
      item.originRequestId,
      item.input,
      item.workerReportIds,
    )
    ? "verified"
    : "unverified";
}

export function mayWithdrawQueueItem(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
) {
  return (
    transitionAuthority({
      kind: "queue-lifecycle",
      action: "withdraw",
      lifecycle: queueWorkLifecycle(database, work, item, scope),
      reportCustody: queueReportCustody(database, scope.sessionId, item),
    }).effect === "allow"
  );
}

type Archive = {
  lifecycle: Exclude<QueueLifecycle, "active">;
  localReceiptIds: readonly string[];
};

/** Compatibility: Activated AGY drafts without enough evidence to resume stay in local custody. */
export function readAgyQueueArchive(
  database: DatabaseSync,
  work: readonly (ClaudeHostWork | Record<string, unknown>)[],
  item: ClaudeHostWork | Record<string, unknown>,
  scope: HeldAgyQueueScope,
  history?: QueueEvidenceSnapshot | (() => QueueEvidenceSnapshot),
): Archive | undefined {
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
    typeof id !== "string" ||
    typeof requestId !== "string" ||
    typeof originRequestId !== "string" ||
    typeof deviceId !== "string" ||
    !uuid.safeParse(id).success ||
    !uuid.safeParse(requestId).success ||
    new Set([id, requestId, originRequestId]).size !== 3 ||
    deviceId !== item.originDeviceId ||
    !deviceId
  )
    return;
  const draft = { ...item, id, requestId, originRequestId, deviceId };

  const row = personalQueueClaim(database, originRequestId);
  if (!row || personalQueueClaim(database, requestId)) return;
  const evidence = localReceipt(database, row, draft, scope);
  if (!evidence || evidence.operation !== (item.editedByDeviceId ? "queue-update" : "queue-add"))
    return;

  // The released writer could omit the revision or the report's own independent member list.
  // A temporary loss or repair of the report projection cannot change an object's lifecycle.
  const missingRevision =
    uuidV4.safeParse(id).success &&
    uuidV4.safeParse(requestId).success &&
    hasActivationWork(database) &&
    knowsActivationWork(database, "queue", key, activationQueueKey(draft)) &&
    Object.keys(evidence).every((field) => knownAdmissionFields.has(field));
  const missingMembers =
    item.editedByDeviceId === undefined &&
    hasActivationWork(database) &&
    knowsActivationWork(database, "queue", key, activationQueueKey(draft)) &&
    typeof evidence.projectAgentLeadCreatedAt === "string" &&
    item.workerReportIds === undefined;
  if (!missingRevision && !missingMembers) return;

  const facts =
    typeof history === "function"
      ? history()
      : (history ?? queueEvidenceSnapshot(database, work, scope));
  const admissions = facts.submissionsFor(id);
  if (
    facts.ownership([id, requestId, originRequestId], { requireOrigin: true }) !== "P" ||
    !localArchiveAdmissions(database, admissions, row, draft, scope) ||
    facts.withdrawalsFor(originRequestId, id).length !== 0 ||
    (!missingRevision && readQueuePrivateEvidence(database, item, scope).status !== "verified")
  )
    return;
  const discards = archivedQueueDiscardRows(database, draft);
  const discard = discards[0];
  if (discarded) {
    if (discards.length !== 1 || !discard || !verifiedArchivedQueueDiscard(discard, scope, draft))
      return;
  } else if (discards.length) return;
  return {
    lifecycle: discarded ? "discarded" : "archived",
    localReceiptIds: admissions.map(({ request_id }) => request_id),
  };
}

export function isHeldAgyDraft(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
  history?: QueueEvidenceSnapshot | (() => QueueEvidenceSnapshot),
) {
  return queueWorkLifecycle(database, work, item, scope, history) !== "active";
}

export function queueWorkLifecycle(
  database: DatabaseSync,
  work: readonly (ClaudeHostWork | Record<string, unknown>)[],
  item: ClaudeHostWork | Record<string, unknown>,
  scope: HeldAgyQueueScope,
  history?: QueueEvidenceSnapshot | (() => QueueEvidenceSnapshot),
): QueueLifecycle {
  return readAgyQueueArchive(database, work, item, scope, history)?.lifecycle ?? "active";
}

/** Recover custody of a local text only. The receipt never proves native acceptance. */
function localReceipt(
  database: DatabaseSync,
  row: QueueEvidenceRow,
  item: TextDraft,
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
  item: TextDraft,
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

export function agyQueueReadCustody(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  candidates: readonly ClaudeHostWork[],
  scope: HeldAgyQueueScope,
  deviceId: string | undefined,
) {
  const held = new Map<string, { archived: boolean; mayDiscard: boolean }>();
  let history: QueueEvidenceSnapshot | undefined;
  for (const item of candidates) {
    const archive = readAgyQueueArchive(
      database,
      work,
      item,
      scope,
      () => (history ??= queueEvidenceSnapshot(database, work, scope)),
    );
    if (archive) {
      held.set(item.id, {
        archived: true,
        mayDiscard: mayDiscardHeldAgyDraft(database, work, item, scope, deviceId, archive),
      });
    } else if (queueReportCustody(database, scope.sessionId, item) === "unverified")
      held.set(item.id, { archived: false, mayDiscard: false });
  }
  return held;
}
