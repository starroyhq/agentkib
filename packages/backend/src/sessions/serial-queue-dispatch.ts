import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { requeueUnwrittenAttempt } from "./queue-dispatch-attempt";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import {
  controlReceiptFingerprint,
  hasControlRefusalCounterevidence,
  stableDshWireValue,
  stableJson,
} from "./control-receipts";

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

export function releaseSerialQueueItem(
  state: ClaudeHostState,
  database: DatabaseSync,
  original: ClaudeHostWork,
  sending?: boolean,
) {
  const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
  if (item?.status !== "claimed" && !(sending && item?.status === "pending")) return;
  item.status = "pending";
  if (!sending || item.dispatchedAt !== undefined) return;
  if (!readScheduledClaim(database, item.requestId)) requeueUnwrittenAttempt(item, true);
  else {
    item.status = "unknown";
    state.paused = true;
    state.reason ??= REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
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

function zeroWrite(
  result: Record<string, unknown>,
  request: ScheduledSend,
  workspaceId: string,
  receipt: boolean,
) {
  const { requestId, sessionId, runtimeBootId, operation, deviceId, expectedRevision } = request;
  return (
    result.accepted === false &&
    result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
    (result.completed === false || (!receipt && result.completed === undefined)) &&
    (result.requestId === requestId || (!receipt && result.requestId === undefined)) &&
    (result.sessionId === sessionId || (!receipt && result.sessionId === undefined)) &&
    (result.runtimeBootId === runtimeBootId || (!receipt && result.runtimeBootId === undefined)) &&
    result.turnId == null &&
    result.nativeMessageId == null &&
    result.nativeRequestId == null &&
    !hasControlRefusalCounterevidence(result, {
      operation,
      deviceId,
      workspaceId,
      expectedRevision,
    })
  );
}

function persistedUnwritten(
  row: ReceiptClaim,
  request: ScheduledSend,
  workspaceId: string,
  mode: string,
) {
  const evidence = parseObject(row.evidence);
  const receipt = parseObject(row.result);
  const encoded =
    mode === "dsh-follower"
      ? stableDshWireValue({ ...request, runtimeBootId: undefined })
      : stableJson(request);
  return (
    row.session_id === request.sessionId &&
    row.device_id === request.deviceId &&
    row.fingerprint === controlReceiptFingerprint(encoded) &&
    row.claim_version === 1 &&
    row.phase === "resolved" &&
    evidence?.operation === "send" &&
    evidence.runtimeBootId === request.runtimeBootId &&
    evidence.expectedRevision === request.expectedRevision &&
    evidence.workspaceId === workspaceId &&
    evidence.executionMode === mode &&
    evidence.turnId == null &&
    evidence.nativeMessageId == null &&
    evidence.nativeRequestId == null &&
    evidence.agyPromptTerminal == null &&
    evidence.agyFirstPromptWritten !== true &&
    receipt !== undefined &&
    zeroWrite(receipt, request, workspaceId, true)
  );
}

/** Called in the queue state transaction. A replay can contradict the live refusal. */
export function queuedSendProvesUnwritten(
  database: DatabaseSync,
  request: ScheduledSend,
  workspaceId: string,
  mode: string,
  result: Record<string, unknown>,
) {
  if (!zeroWrite(result, request, workspaceId, false)) return false;
  const row = readScheduledClaim(database, request.requestId);
  return !row || persistedUnwritten(row, request, workspaceId, mode);
}

/** A revoked permit stays unusable even if the adapter later proves its attempt never wrote. */
export function settleReleasedQueuedAttempt(
  original: ClaudeHostWork,
  request: ScheduledSend,
  workspaceId: string,
  mode: string,
  result: Record<string, unknown>,
) {
  return (state: ClaudeHostState, database: DatabaseSync) => {
    const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
    if (
      item?.status !== "unknown" ||
      item.outcomeUnconfirmed ||
      original.dispatchedAt !== undefined ||
      item.dispatchedAt !== undefined ||
      !zeroWrite(result, request, workspaceId, false)
    )
      return;
    const row = readScheduledClaim(database, request.requestId);
    if (row && persistedUnwritten(row, request, workspaceId, mode))
      requeueUnwrittenAttempt(item, true);
  };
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
