import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostWork } from "../agents/claude/claude-host-state";
import {
  controlReceiptFingerprint,
  hasUnconfirmedControlOutcome,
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

export function queuedSendHasClaim(database: DatabaseSync, requestId: string) {
  return !!database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(requestId);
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
  { requestId, sessionId, runtimeBootId }: ScheduledSend,
  receipt: boolean,
) {
  return (
    !hasUnconfirmedControlOutcome(result) &&
    result.accepted === false &&
    result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
    (result.completed === false || (!receipt && result.completed === undefined)) &&
    (result.completionObserved === false || result.completionObserved === undefined) &&
    (result.requestId === requestId || (!receipt && result.requestId === undefined)) &&
    (result.sessionId === sessionId || (!receipt && result.sessionId === undefined)) &&
    (result.runtimeBootId === runtimeBootId || (!receipt && result.runtimeBootId === undefined)) &&
    result.turnId == null &&
    result.nativeMessageId == null &&
    result.nativeRequestId == null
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
  if (!zeroWrite(result, request, false)) return false;
  const row = database
    .prepare("SELECT * FROM managed_commands WHERE request_id=?")
    .get(request.requestId) as ReceiptClaim | undefined;
  if (!row) return true;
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
    zeroWrite(receipt, request, true)
  );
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
