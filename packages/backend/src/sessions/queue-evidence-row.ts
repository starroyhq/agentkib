import { controlAttemptResult, hasControlAcceptanceCounterevidence } from "./control-attempt-facts";
import { stableJson } from "./control-fingerprint";

export type Fact = Record<string, unknown>;
export type QueueEvidenceRow = {
  request_id: string;
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};

export function queueFact(value: unknown): Fact | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fact) : undefined;
}

export function readQueueFact(value: string | null) {
  try {
    return value === null ? undefined : queueFact(JSON.parse(value));
  } catch {
    return undefined;
  }
}

type ReceiptKind = "ordinary" | "atomic" | "host-withdrawal" | "native-codex" | "native-dsh";

function populated(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function receiptKind(evidence: Fact | undefined): ReceiptKind {
  if (!evidence) return "ordinary";
  if (
    Object.hasOwn(evidence, "archivedQueueDiscard") ||
    Object.hasOwn(evidence, "queuedWithdrawal") ||
    queueFact(evidence.queueProofV1)?.kind === "withdraw"
  )
    return "atomic";
  if (evidence.operation !== "queue-delete") return "ordinary";
  if (evidence.executionMode === "claude-managed" || evidence.executionMode === "claude-follower")
    return "ordinary";
  // The native Codex claim names an expected revision. Its hosted serial
  // queue uses the same execution mode and omits the revision.
  if (
    evidence.executionMode === "codex-managed" &&
    typeof evidence.expectedRevision === "number" &&
    Number.isSafeInteger(evidence.expectedRevision) &&
    evidence.expectedRevision >= 0 &&
    evidence.nativeRequestId === null &&
    (evidence.turnId === null || populated(evidence.turnId)) &&
    populated(evidence.runtimeBootId) &&
    populated(evidence.workspaceId)
  )
    return "native-codex";
  // The DSH bridge can refresh a native queue receipt's live snapshot after settlement.
  if (
    evidence.executionMode === "dsh-follower" &&
    [evidence.commandId, evidence.runtimeId, evidence.nativeId, evidence.itemId].every(populated)
  )
    return "native-dsh";
  return "host-withdrawal";
}

function claimsWithdrawal(result: Fact | undefined) {
  return (
    result?.accepted === true ||
    result?.controlOutcome === "accepted" ||
    result?.status === "accepted"
  );
}

function sameOutcomeWithoutLive(previous: Fact, proposed: Fact) {
  const { live: _oldLive, ...oldOutcome } = previous;
  const { live: _newLive, ...newOutcome } = proposed;
  return stableJson(oldOutcome) === stableJson(newOutcome);
}

/**
 * Receipt-only writers cannot create a host withdrawal. SQLite keeps the
 * existing claim's evidence on update, so adjudicate the pair it would persist.
 */
export function replayQueueEffectReceipt(
  current: Record<string, unknown> | undefined,
  proposed: Fact,
  {
    evidence,
    ownerMatches = true,
    native = false,
    recoveryEvidence,
  }: { evidence?: Fact; ownerMatches?: boolean; native?: boolean; recoveryEvidence?: Fact } = {},
): boolean {
  const incoming = receiptKind(evidence);
  if (incoming === "atomic" || (incoming !== "ordinary" && claimsWithdrawal(proposed)))
    throw new Error("control-outcome-unconfirmed");
  if (!ownerMatches) throw new Error("request-id-reused-with-different-input");
  if (!current) return false;

  const retained = readQueueFact(typeof current.evidence === "string" ? current.evidence : null);
  const previous = readQueueFact(typeof current.result === "string" ? current.result : null);
  const kind = receiptKind(retained);
  const scope = {
    operation: retained?.operation,
    requestId: current.request_id,
    sessionId: current.session_id,
    deviceId: current.device_id,
    executionMode: retained?.executionMode,
    workspaceId: retained?.workspaceId,
    expectedRevision: retained?.expectedRevision,
    runtimeBootId: retained?.runtimeBootId,
  };
  const nativeClaim =
    native &&
    current.claim_version === 1 &&
    !!retained &&
    !hasControlAcceptanceCounterevidence(retained, scope);
  // Reconciliation may observe an old native DSH claim from a new boot. It
  // names the exact persisted claim and can only settle an in-flight attempt.
  const recovering =
    recoveryEvidence !== undefined &&
    nativeClaim &&
    kind === "native-dsh" &&
    current.phase === "dispatched" &&
    stableJson(retained) === stableJson(recoveryEvidence);
  if (recoveryEvidence !== undefined && !recovering) throw new Error("control-outcome-unconfirmed");
  const terminalWithdrawal =
    claimsWithdrawal(previous) ||
    (previous?.accepted === false && previous.controlOutcome === "not-dispatched");
  if (kind === "atomic" || (kind !== "ordinary" && terminalWithdrawal)) {
    if (current.phase === "resolved" && previous) {
      if (stableJson(previous) === stableJson(proposed)) return true;
      if (
        nativeClaim &&
        kind === "native-dsh" &&
        previous.runtimeBootId === scope.runtimeBootId &&
        previous.requestId === scope.requestId &&
        previous.sessionId === scope.sessionId &&
        controlAttemptResult(previous, scope) !== "unresolved" &&
        sameOutcomeWithoutLive(previous, proposed)
      )
        return false;
    }
    throw new Error("control-outcome-unconfirmed");
  }
  if (kind === "ordinary" || !claimsWithdrawal(proposed)) return false;
  if (
    nativeClaim &&
    (current.phase === "prepared" ||
      current.phase === "dispatched" ||
      (current.phase === "resolved" && previous?.controlOutcome === "unknown")) &&
    proposed.requestId === scope.requestId &&
    proposed.sessionId === scope.sessionId &&
    (recovering
      ? populated(proposed.runtimeBootId)
      : proposed.runtimeBootId === scope.runtimeBootId) &&
    controlAttemptResult(proposed, {
      ...scope,
      runtimeBootId: recovering ? proposed.runtimeBootId : scope.runtimeBootId,
    }) === "accepted" &&
    ((kind === "native-dsh" && proposed.controlOutcome === "accepted") ||
      (kind === "native-codex" &&
        proposed.completed === true &&
        proposed.controlOutcome === undefined))
  )
    return false;
  throw new Error("control-outcome-unconfirmed");
}
