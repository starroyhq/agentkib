import type { ClaudeHostWork } from "../agents/claude/claude-host-state";
import { createHash } from "node:crypto";
import { controlReceiptFingerprint, stableDshWireValue, stableJson } from "./control-fingerprint";
import { matchesControlAttemptScope, type ControlAttemptScope } from "./control-attempt-facts";
import { assertQueuedAcpAttachments } from "./serial-queue-input";
import { serialQueueMode } from "./validate/serial-queue";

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

export type ScheduledSend = ReturnType<typeof queuedSendRequest>;
export type ScheduledSendClaim = {
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};

export function belongsToScheduledSend(
  row: ScheduledSendClaim,
  evidence: Record<string, unknown> | undefined,
  request: ScheduledSend,
  scope: ControlAttemptScope,
): evidence is Record<string, unknown> {
  return (
    row.session_id === request.sessionId &&
    row.device_id === request.deviceId &&
    row.fingerprint === scheduledSendFingerprint(request, scope.executionMode) &&
    row.claim_version === 1 &&
    evidence !== undefined &&
    matchesControlAttemptScope(evidence, {
      requestId: request.requestId,
      sessionId: request.sessionId,
    }) &&
    evidence.operation === scope.operation &&
    evidence.runtimeBootId === request.runtimeBootId &&
    evidence.expectedRevision === scope.expectedRevision &&
    evidence.workspaceId === scope.workspaceId &&
    evidence.executionMode === scope.executionMode
  );
}

export function scheduledSendFingerprint(request: ScheduledSend, executionMode: unknown) {
  return controlReceiptFingerprint(
    executionMode === "dsh-follower"
      ? stableDshWireValue({ ...request, runtimeBootId: undefined })
      : stableJson(request),
  );
}

// Compatibility: Older serial queues allocated random v4 replacements.
/** A reserved v8 successor lets a reader reconstruct every retirement from the original receipt. */
export function replacementDispatchId(itemId: string, outgoingId: string): string {
  const bytes = createHash("sha256")
    .update(JSON.stringify(["agentkib-serial-queue-replacement", itemId, outgoingId]))
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Rebuild the same wire input from the surviving item before granting cleanup. */
export function queuedClaimRequest(
  item: ClaudeHostWork,
  sessionId: string,
  runtimeBootId: unknown,
  expectedRevision: unknown,
  executionMode: unknown,
): ScheduledSend | undefined {
  if (
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    typeof expectedRevision !== "number" ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0
  )
    return;
  try {
    const input = serialQueueMode(executionMode)
      ? (assertQueuedAcpAttachments(item.input, item.requiresAttachments) ?? item.input)
      : item.input;
    return queuedSendRequest(
      {
        sessionId,
        deviceId: item.deviceId,
        requestId: item.requestId,
        runtimeBootId,
        expectedRevision,
      },
      input,
    );
  } catch {
    // Invalid or missing attachment custody cannot prove a matching request.
    return;
  }
}
