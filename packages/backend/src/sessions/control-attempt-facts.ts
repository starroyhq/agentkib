import { REMOTE_CONTROL_OUTCOMES as outcomes } from "@agentkib/runtime-protocol";

type RecordValue = Record<string, unknown>;

export type ControlAttemptScope = {
  operation?: unknown;
  requestId?: unknown;
  sessionId?: unknown;
  runtimeBootId?: unknown;
  executionMode?: unknown;
  deviceId?: unknown;
  workspaceId?: unknown;
  expectedRevision?: unknown;
};

/** A legacy outcome is evidence of uncertainty even when a newer field claims success or refusal. */
export function hasUnconfirmedControlOutcome(result: RecordValue | undefined) {
  return result?.outcome !== undefined || result?.controlOutcome === outcomes.unknown;
}

export function hasProvenManagedCommandResult(
  result: unknown,
  evidence: unknown,
  identity: { requestId: string; sessionId: string },
): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const receipt = result as RecordValue;
  const proof = evidence as RecordValue;
  if (hasUnconfirmedControlOutcome(receipt) || hasUnconfirmedControlOutcome(proof)) return false;
  if (
    receipt.reason === "control-outcome-unconfirmed" ||
    proof.reason === "control-outcome-unconfirmed"
  )
    return false;
  if (receipt.requestId !== identity.requestId || receipt.sessionId !== identity.sessionId)
    return false;
  if (proof.requestId !== undefined && proof.requestId !== identity.requestId) return false;
  if (proof.sessionId !== undefined && proof.sessionId !== identity.sessionId) return false;
  if (receipt.controlOutcome === "not-dispatched")
    return (
      receipt.accepted === false &&
      receipt.completed === false &&
      proof.nativeMessageId === undefined
    );
  if (receipt.controlOutcome !== "accepted" && receipt.controlOutcome !== undefined) return false;
  if (receipt.accepted !== true || receipt.completed !== true) return false;
  if (
    receipt.controlOutcome === undefined &&
    receipt.reconciled !== true &&
    receipt.completed !== true
  )
    return false;
  const nativeMessageId = proof.nativeMessageId;
  if (typeof nativeMessageId !== "string" || nativeMessageId.length === 0) return false;
  return receipt.nativeMessageId === undefined || receipt.nativeMessageId === nativeMessageId;
}

/** Completion flags may be absent. If present, they must be boolean. */
export function hasMalformedCompletionEvidence(value: RecordValue) {
  return [value.completed, value.completionObserved].some(
    (field) => field !== undefined && typeof field !== "boolean",
  );
}

/** A claim may gain native execution evidence before the adapter's acceptance is consumed. */
export function hasControlAcceptanceCounterevidence(
  evidence: RecordValue,
  scope: ControlAttemptScope,
) {
  return (
    !matchesControlAttemptScope(evidence, scope) ||
    hasMalformedCompletionEvidence(evidence) ||
    hasUnconfirmedControlOutcome(evidence) ||
    (evidence.controlOutcome !== undefined && evidence.controlOutcome !== "accepted") ||
    (evidence.status !== undefined && evidence.status !== "accepted") ||
    (evidence.accepted !== undefined && evidence.accepted !== true) ||
    evidence.queuedSubmission !== undefined
  );
}

export function matchesControlAttemptScope(result: RecordValue, scope: ControlAttemptScope) {
  const { executionMode, ...identity } = scope;
  return (
    Object.entries(identity).every(
      ([key, value]) => result[key] === undefined || result[key] === value,
    ) &&
    (!Object.hasOwn(scope, "executionMode") ||
      result.executionMode === undefined ||
      result.executionMode === executionMode ||
      (executionMode === "antigravity-acp-managed" &&
        // Compatibility: AGY create and definite refusals use the public ACP mode.
        result.executionMode === "acp-managed" &&
        (scope.operation === "create" ||
          (result.accepted === false && result.controlOutcome === outcomes.notDispatched))))
  );
}

/** A stop or approval claim can name the original turn without proving that control was sent. */
export function hasNativeWriteAnchor(
  record: RecordValue | undefined,
  operation = record?.operation,
) {
  return (
    record?.nativeMessageId != null ||
    (operation !== "stop" &&
      operation !== "approve" &&
      (record?.nativeRequestId != null || record?.turnId != null)) ||
    record?.agyPromptTerminal != null ||
    (record?.agyFirstPromptWritten !== undefined && record.agyFirstPromptWritten !== false)
  );
}

/** These fields express action state on the wire and in durable command evidence. */
export function hasControlRefusalCounterevidence(result: RecordValue, scope: ControlAttemptScope) {
  return (
    !matchesControlAttemptScope(result, scope) ||
    hasNativeWriteAnchor(result, scope.operation) ||
    hasUnconfirmedControlOutcome(result) ||
    (result.controlOutcome !== undefined && result.controlOutcome !== outcomes.notDispatched) ||
    (result.status !== undefined && result.status !== outcomes.notDispatched) ||
    result.queuedSubmission !== undefined ||
    (result.completionObserved !== undefined && result.completionObserved !== false) ||
    (result.accepted !== undefined && result.accepted !== false) ||
    (result.completed !== undefined && result.completed !== false)
  );
}

/** Distinguish a pre-write refusal from an accepted action and a local queue acknowledgement. */
export function controlAttemptResult(
  result: RecordValue | undefined,
  scope: ControlAttemptScope,
  localQueue = false,
) {
  if (
    !result ||
    !matchesControlAttemptScope(result, scope) ||
    hasUnconfirmedControlOutcome(result) ||
    hasMalformedCompletionEvidence(result)
  )
    return "unresolved";
  if (
    result.accepted === false &&
    result.controlOutcome === outcomes.notDispatched &&
    !hasControlRefusalCounterevidence(result, scope)
  )
    return "unwritten";
  if (
    result.accepted !== true ||
    (result.controlOutcome !== undefined && result.controlOutcome !== "accepted")
  )
    return "unresolved";
  if (localQueue && result.status === "queued") return "queued";
  if (
    (result.status === undefined || result.status === "accepted") &&
    (localQueue || result.queuedSubmission === undefined)
  )
    return "accepted";
  return "unresolved";
}
