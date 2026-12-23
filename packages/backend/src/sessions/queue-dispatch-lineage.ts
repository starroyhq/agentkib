import type { DatabaseSync } from "node:sqlite";
import { controlAttemptResult, hasControlRefusalCounterevidence } from "./control-attempt-facts";
import { readQueueFact as readRecord, type QueueEvidenceRow } from "./queue-evidence-row";
import {
  queuedSendRequest,
  replacementDispatchId,
  scheduledSendFingerprint,
} from "./scheduled-send-proof";
import { z } from "zod";

export type DispatchLineageScope = {
  sessionId: string;
  workspaceId: string;
  executionMode: string;
};

const attemptId = z.uuid();
export const validReplacementVersion = (requestId: string) =>
  requestId[14] === "4" || requestId[14] === "8";

export function personalQueueClaim(db: DatabaseSync, id: string) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id=?`)
    .get(id) as QueueEvidenceRow | undefined;
}

export function unwrittenQueueClaim(
  db: DatabaseSync,
  requestId: string,
  scope: DispatchLineageScope,
  deviceId: string | null,
  originalText?: string,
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
  if (!hasEnvelope)
    return originalText === undefined && scope.executionMode === "antigravity-acp-managed";
  const { runtimeBootId, expectedRevision } = evidence;
  if (originalText !== undefined) {
    if (!deviceId || typeof runtimeBootId !== "string" || typeof expectedRevision !== "number")
      return false;
    const request = queuedSendRequest(
      { sessionId: scope.sessionId, requestId, deviceId, runtimeBootId, expectedRevision },
      originalText,
    );
    if (row.fingerprint !== scheduledSendFingerprint(request, scope.executionMode)) return false;
  }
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

/** One existing, matching refusal funds at most one deterministic successor. */
export function walkDispatchLineage(
  db: DatabaseSync,
  itemId: string,
  anchor: string,
  current: string | undefined,
  scope: DispatchLineageScope,
  deviceId: string | null,
  connect: (predecessor: string, successor: string) => void,
  {
    reached = new Set<string>(),
    inferPendingSuccessor = true,
    alreadyReferenced = () => false,
    originalText,
  }: {
    reached?: ReadonlySet<string>;
    inferPendingSuccessor?: boolean;
    alreadyReferenced?: (requestId: string) => boolean;
    originalText?: string;
  } = {},
) {
  if (!attemptId.safeParse(anchor).success || (current && !attemptId.safeParse(current).success))
    return false;
  if (current && anchor !== current && !validReplacementVersion(current)) return false;
  const seen = new Set<string>();
  for (let attempt = anchor; attempt !== current && !reached.has(attempt);) {
    if (seen.has(attempt)) return false;
    seen.add(attempt);
    if (!unwrittenQueueClaim(db, attempt, scope, deviceId, originalText)) return false;
    const derived = replacementDispatchId(itemId, attempt);
    // Occupancy refutes a random v4 link even if the occupied number's role is unreadable.
    if (current?.[14] === "4" && (alreadyReferenced(derived) || personalQueueClaim(db, derived))) {
      connect(attempt, derived);
      return false;
    }
    const successor = current?.[14] === "4" ? current : derived;
    if (!inferPendingSuccessor && !current && !personalQueueClaim(db, successor)) return false;
    connect(attempt, successor);
    attempt = successor;
  }
  return true;
}

export function dispatchLineageVerified(
  db: DatabaseSync,
  itemId: string,
  attempts: Iterable<string>,
  current: string,
  scope: DispatchLineageScope,
  deviceId: string | null,
) {
  const anchors = new Set(attempts);
  const visited = new Set<string>([current]);
  for (const first of anchors) {
    if (visited.has(first)) continue;
    // A queue edit may refer to the same suffix already verified for its origin.
    const path: string[] = [];
    if (
      !walkDispatchLineage(
        db,
        itemId,
        first,
        current,
        scope,
        deviceId,
        (predecessor) => {
          path.push(predecessor);
        },
        { reached: visited },
      )
    )
      return false;
    for (const attempt of path) visited.add(attempt);
  }
  return true;
}
