import { z } from "zod";
import { serialQueueInput, serialQueuePreview } from "./serial-queue-input";
import { scheduleRejection } from "../schedule-rejection";
import { withManagedLedgerReader } from "../managed-ledger";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { requeueUnwrittenAttempt } from "./queue-dispatch-attempt";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { controlReceiptFingerprint, stableDshWireValue, stableJson } from "./control-receipts";
import {
  controlAttemptResult,
  hasControlRefusalCounterevidence,
  type ControlAttemptScope,
} from "./control-attempt-facts";

export function activeSerialQueueKeys(
  dataDir: string,
  prefix: string,
  statuses: readonly string[],
): string[] {
  return (
    withManagedLedgerReader(dataDir, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      return db
        .prepare(`
      SELECT session_id FROM claude_host_states
      WHERE session_id >= ? AND session_id < ?
        AND CASE WHEN json_valid(record) THEN EXISTS (
          SELECT 1 FROM json_each(record, '$.work') AS item
          WHERE CASE WHEN item.type = 'object'
            THEN json_extract(item.value, '$.status') IN (${statuses.map(() => "?").join(",")})
          END
        ) END`)
        .all(prefix, `${prefix}\uffff`, ...statuses)
        .map(({ session_id }) => String(session_id));
    }) ?? []
  );
}

export function isActionPause(state: Pick<ClaudeHostState, "paused" | "reason">): boolean {
  return (
    state.paused &&
    state.reason !== "authorization-changed" &&
    scheduleRejection(state.reason, REMOTE_CONTROL_OUTCOMES.notDispatched) === "user-action"
  );
}

export function clearResolvedPause(state: ClaudeHostState): void {
  // Resolving a setting or an uncertain native attempt still leaves the person's stop in force.
  state.paused = state.userScheduleStopped === true;
  state.reason = state.paused ? "cancelled" : null;
}

export function workerQueuePause(state: ClaudeHostState | null) {
  if (!state?.paused) return;
  return {
    paused: true,
    reason: state.reason === "user-paused" || state.reason === "cancelled" ? "user" : "system",
    requiresResume: true,
    canQueue: false,
  } as const;
}

export function serialSubmission(item: ClaudeHostWork) {
  return {
    id: item.id,
    requestId: item.requestId,
    clientUserMessageId: item.originRequestId,
    status: item.status,
  };
}

export const codexQueueParts = z
  .array(z.looseObject({ type: z.string().min(1).max(64) }))
  .min(1)
  .max(32);

export function codexQueueInput(input: unknown, text: string | undefined) {
  if (input === undefined) return serialQueueInput(undefined, text, false);
  if (text !== undefined) throw new Error("invalid-queue-input");
  const parts = codexQueueParts.parse(input);
  if (Buffer.byteLength(JSON.stringify(parts), "utf8") > 256 * 1024)
    throw new Error("invalid-queue-input");
  return parts;
}

export function codexQueuePreview(input: unknown) {
  if (typeof input === "string") return serialQueuePreview(input);
  const parts = codexQueueParts.safeParse(input).data ?? [];
  const content = parts.map(({ type, text }) =>
    type === "text" && typeof text === "string"
      ? { type, text }
      : { type: ["localImage", "computerPath", "skill"].includes(type) ? type : "file" },
  );
  return {
    text: content.flatMap((part) => ("text" in part ? [part.text] : [])).join("\n"),
    input: content,
  };
}

export function sameQueuedDispatchAttempt(item: ClaudeHostWork, expected: ClaudeHostWork) {
  return (
    item.id === expected.id &&
    item.kind === expected.kind &&
    item.requestId === expected.requestId &&
    item.deviceId === expected.deviceId &&
    item.originRequestId === expected.originRequestId &&
    item.originDeviceId === expected.originDeviceId &&
    item.editedByDeviceId === expected.editedByDeviceId &&
    item.requiresAttachments === expected.requiresAttachments &&
    item.createdAt === expected.createdAt &&
    isDeepStrictEqual(item.workerReportIds, expected.workerReportIds) &&
    isDeepStrictEqual(item.workerReview, expected.workerReview) &&
    isDeepStrictEqual(item.input, expected.input) &&
    isDeepStrictEqual(item.dshQueueMigration, expected.dshQueueMigration)
  );
}

export function queuedSendRequest(
  {
    sessionId,
    requestId,
    deviceId,
    runtimeBootId,
    expectedRevision,
  }: {
    sessionId: string;
    requestId: string;
    deviceId: string;
    runtimeBootId: string;
    expectedRevision: number;
  },
  input: unknown,
) {
  return {
    operation: "send",
    sessionId,
    requestId,
    deviceId,
    runtimeBootId,
    expectedRevision,
    experimentalEnabled: true,
    ...(typeof input === "string" ? { text: input } : { input }),
  };
}

type ScheduledSend = ReturnType<typeof queuedSendRequest>;
type ReceiptClaim = {
  session_id: string;
  device_id: string;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};

function readScheduledClaim(database: DatabaseSync, requestId: string) {
  return database
    .prepare(`SELECT session_id,device_id,fingerprint,claim_version,phase,result,evidence
      FROM managed_commands WHERE request_id=?`)
    .get(requestId) as ReceiptClaim | undefined;
}

function requireQueueResume(state: ClaudeHostState, reason: string) {
  if (!state.paused) state.reason = reason;
  state.paused = true;
  state.queueResumeRequired = true;
}

export function releaseSerialQueueItem(
  state: ClaudeHostState,
  original: ClaudeHostWork,
  sending: boolean,
) {
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (!item) return;
  if (!sending) {
    if (item.status === "claimed") item.status = "pending";
    return;
  }
  if (item.status === "claimed" || item.status === "pending") {
    item.status = "unknown";
    requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  }
}

function parseObject(value: string | null): Record<string, unknown> | undefined {
  if (value === null) return;
  try {
    const decoded: unknown = JSON.parse(value);
    if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded))
      return decoded as Record<string, unknown>;
  } catch {
    // A malformed receipt cannot prove an unwritten attempt.
  }
}

function matchesRefusal(
  result: Record<string, unknown>,
  request: ScheduledSend,
  scope: ControlAttemptScope,
  durable: boolean,
) {
  const { requestId, sessionId, runtimeBootId } = request;
  return (
    controlAttemptResult(result, scope) === "unwritten" &&
    (result.completed === false || (!durable && result.completed === undefined)) &&
    (result.requestId === requestId || (!durable && result.requestId === undefined)) &&
    (result.sessionId === sessionId || (!durable && result.sessionId === undefined)) &&
    (result.runtimeBootId === runtimeBootId || (!durable && result.runtimeBootId === undefined))
  );
}

function belongsToScheduledSend(
  row: ReceiptClaim,
  evidence: Record<string, unknown> | undefined,
  request: ScheduledSend,
  scope: ControlAttemptScope,
) {
  const encoded =
    scope.executionMode === "dsh-follower"
      ? stableDshWireValue({ ...request, runtimeBootId: undefined })
      : stableJson(request);
  return (
    row.session_id === request.sessionId &&
    row.device_id === request.deviceId &&
    row.fingerprint === controlReceiptFingerprint(encoded) &&
    row.claim_version === 1 &&
    evidence !== undefined &&
    evidence.operation === scope.operation &&
    evidence.runtimeBootId === request.runtimeBootId &&
    evidence.expectedRevision === scope.expectedRevision &&
    evidence.workspaceId === scope.workspaceId &&
    evidence.executionMode === scope.executionMode &&
    !hasControlRefusalCounterevidence(evidence, scope)
  );
}

export function assertSerialQueueWrite(
  database: DatabaseSync,
  request: ScheduledSend,
  workspaceId: string,
  executionMode: string,
  registrationObserved: boolean,
) {
  const row = readScheduledClaim(database, request.requestId);
  const { operation, deviceId, expectedRevision } = request;
  if (
    row
      ? row.phase !== "prepared" ||
        row.result !== null ||
        !belongsToScheduledSend(row, parseObject(row.evidence), request, {
          operation,
          deviceId,
          expectedRevision,
          workspaceId,
          executionMode,
        })
      : registrationObserved
  )
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}

function persistedUnwritten(row: ReceiptClaim, request: ScheduledSend, scope: ControlAttemptScope) {
  const receipt = parseObject(row.result);
  return (
    row.phase === "resolved" &&
    belongsToScheduledSend(row, parseObject(row.evidence), request, scope) &&
    receipt !== undefined &&
    matchesRefusal(receipt, request, scope, true)
  );
}

function unusedSerialAttempt(database: DatabaseSync, item: ClaudeHostWork) {
  return (
    !item.outcomeUnconfirmed && !item.withdrawnBy && !readScheduledClaim(database, item.requestId)
  );
}

export function serialCandidateAvailable(
  database: DatabaseSync,
  item: ClaudeHostWork,
  fence?: true,
) {
  return !fence || unusedSerialAttempt(database, item) ? structuredClone(item) : null;
}

export function assertSerialQueueCandidate(
  database: DatabaseSync,
  item: ClaudeHostWork,
  fence?: true,
) {
  if (fence && !unusedSerialAttempt(database, item))
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}

/** Called only after the adapter returns, in the transaction that mutates the current queue item. */
export function settleSerialQueueRefusal(
  state: ClaudeHostState,
  database: DatabaseSync,
  original: ClaudeHostWork,
  request: ScheduledSend,
  workspaceId: string,
  mode: string,
  result: Record<string, unknown>,
  attempt: {
    dispatchedAt?: number;
    registrationObserved: boolean;
    revoked: boolean;
    noRegistrationProof: boolean;
  },
): "rotated" | "unresolved" | "superseded" {
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (
    !item ||
    item.withdrawnBy ||
    (item.status !== "claimed" &&
      item.status !== "dispatched" &&
      !(attempt.revoked && (item.status === "unknown" || item.status === "pending")))
  )
    return "superseded";

  const { operation, deviceId, expectedRevision } = request;
  const scope = { operation, deviceId, expectedRevision, workspaceId, executionMode: mode };
  const row = readScheduledClaim(database, request.requestId);
  const unwritten =
    !item.outcomeUnconfirmed &&
    original.dispatchedAt === undefined &&
    item.dispatchedAt === attempt.dispatchedAt &&
    matchesRefusal(result, request, scope, false) &&
    (row
      ? persistedUnwritten(row, request, scope)
      : attempt.dispatchedAt === undefined &&
        attempt.noRegistrationProof &&
        !attempt.registrationObserved);
  if (!unwritten) {
    item.status = "unknown";
    requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    return "unresolved";
  }

  requeueUnwrittenAttempt(item, true);
  if (attempt.revoked) requireQueueResume(state, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  return "rotated";
}

export function assertQueuedDispatchAttempt(item: ClaudeHostWork, expected: ClaudeHostWork) {
  if (!sameQueuedDispatchAttempt(item, expected))
    throw new Error(
      item.requiresAttachments || expected.requiresAttachments
        ? "attachment_changed"
        : "stale-schedule-item",
    );
  // A claimed legacy item can carry another attempt's dispatch time. Never overwrite it.
  if (item.dispatchedAt !== undefined)
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
}
