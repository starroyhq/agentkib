import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state-record";
import {
  activationQueueKey,
  hasActivationWork,
  knowsActivationWork,
} from "./provider-activation-work";
import { personalQueueClaim } from "./queue-dispatch-lineage";
import { queueEvidenceSnapshot, type QueueEvidenceSnapshot } from "./queue-evidence-snapshot";
import { queueFact, readQueueFact } from "./queue-evidence-row";
import { claudeCommandFingerprintInput, controlReceiptFingerprint } from "./control-fingerprint";

export type HeldAgyQueueScope = {
  sessionId: string;
  workspaceId: string;
  executionMode: string;
  key?: string;
};
export const usesHeldAgyDrafts = (scope: HeldAgyQueueScope) =>
  scope.executionMode === "antigravity-acp-managed";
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

export function heldQueueWithdrawalFingerprint(
  scope: { key: string; sessionId: string },
  request: { requestId: string; deviceId: string; revision?: number },
  itemId: string,
): string {
  return controlReceiptFingerprint(
    claudeCommandFingerprintInput({
      operation: "queue-delete",
      sessionId: scope.sessionId,
      requestId: request.requestId,
      deviceId: request.deviceId,
      expectedRevision: request.revision,
      experimentalEnabled: true,
      queuedSubmissionId: itemId,
      serialQueueTarget: scope.key,
    }),
  );
}

export function isHeldQueueWithdrawalRequest(
  scope: { key: string; sessionId: string },
  request: Record<string, unknown> & {
    requestId: string;
    deviceId: string;
    expectedRevision?: number;
  },
  itemId: string,
): boolean {
  return (
    controlReceiptFingerprint(
      claudeCommandFingerprintInput({ ...request, serialQueueTarget: scope.key }),
    ) ===
    heldQueueWithdrawalFingerprint(
      scope,
      { ...request, revision: request.expectedRevision },
      itemId,
    )
  );
}

/** Compatibility: Activated AGY text drafts whose original admission omitted its revision.
 * The old receipt can identify a held draft, but cannot authorize native work.
 */
export function isHeldAgyDraft(
  database: DatabaseSync,
  work: readonly ClaudeHostWork[],
  item: ClaudeHostWork,
  scope: HeldAgyQueueScope,
  history?: QueueEvidenceSnapshot | (() => QueueEvidenceSnapshot),
): boolean {
  const { key, sessionId, workspaceId, executionMode } = scope;
  const { id, requestId, originRequestId, deviceId } = item;
  if (
    !key ||
    !usesHeldAgyDrafts(scope) ||
    item.kind !== "queue" ||
    item.status !== "pending" ||
    item.dispatchedAt !== undefined ||
    item.outcomeUnconfirmed ||
    item.withdrawnBy !== undefined ||
    item.editedByDeviceId !== undefined ||
    item.requiresAttachments !== false ||
    typeof item.input !== "string" ||
    !originRequestId ||
    !uuidV4.safeParse(id).success ||
    !uuidV4.safeParse(requestId).success ||
    new Set([id, requestId, originRequestId]).size !== 3 ||
    deviceId !== item.originDeviceId ||
    !deviceId
  )
    return false;

  const row = personalQueueClaim(database, originRequestId);
  const evidence = row && readQueueFact(row.evidence);
  const result = row && readQueueFact(row.result);
  const submission = queueFact(result?.queuedSubmission);
  if (
    !row ||
    row.claim_version !== 1 ||
    row.phase !== "resolved" ||
    row.session_id !== sessionId ||
    row.device_id !== deviceId ||
    !/^[a-f0-9]{64}$/u.test(row.fingerprint) ||
    !evidence ||
    evidence.operation !== "queue-add" ||
    evidence.workspaceId !== workspaceId ||
    evidence.executionMode !== executionMode ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId ||
    Object.keys(evidence).some((field) => !knownAdmissionFields.has(field)) ||
    !result ||
    result.accepted !== true ||
    result.completed !== false ||
    result.controlOutcome !== "accepted" ||
    result.sessionId !== sessionId ||
    result.requestId !== originRequestId ||
    result.runtimeBootId !== evidence.runtimeBootId ||
    Object.keys(result).some((field) => !knownResultFields.has(field)) ||
    !submission ||
    submission.id !== id ||
    submission.clientUserMessageId !== originRequestId ||
    submission.requestId !== requestId ||
    submission.status !== "pending" ||
    Object.keys(submission).length !== 4 ||
    personalQueueClaim(database, requestId) ||
    !hasActivationWork(database) ||
    !knowsActivationWork(database, "queue", key, activationQueueKey(item))
  )
    return false;

  const facts =
    typeof history === "function"
      ? history()
      : (history ?? queueEvidenceSnapshot(database, work, scope));
  return (
    facts.ownership([id, requestId, originRequestId], { requireOrigin: true }) === "P" &&
    facts.submissionsFor(id).every((entry) => entry.request_id === originRequestId) &&
    facts.withdrawalsFor(originRequestId, id).length === 0
  );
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
