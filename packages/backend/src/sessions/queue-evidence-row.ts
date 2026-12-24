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

/** A queue-effect receipt must be created by the operation that changes its target. */
export function queueEffectReceipt(evidence: Fact | undefined, result: Fact | undefined) {
  if (!evidence) return false;
  if (
    Object.hasOwn(evidence, "archivedQueueDiscard") ||
    queueFact(evidence.queueProofV1)?.kind === "withdraw"
  )
    return true;
  if (evidence.operation !== "queue-delete" || !result) return false;
  if (evidence.executionMode === "claude-managed" || evidence.executionMode === "claude-follower")
    return false;
  // Codex's own queue confirms with the native adapter's accepted/completed reply.
  if (evidence.executionMode === "codex-managed") return result.controlOutcome === "accepted";
  return result.accepted === true || result.controlOutcome === "accepted";
}

/** A prepared native command can finish, but an existing queue-effect receipt is immutable. */
export function persistedQueueEffectReceipt(row: Record<string, unknown> | undefined) {
  if (!row) return;
  const result = readQueueFact(typeof row.result === "string" ? row.result : null);
  const evidence = readQueueFact(typeof row.evidence === "string" ? row.evidence : null);
  if (!queueEffectReceipt(evidence, result)) return;
  // DSH's native bridge first settles its command, then republishes its live snapshot.
  // It owns that separate queue; neither host-managed receipt proof can use this exception.
  if (
    evidence?.executionMode === "dsh-follower" &&
    !Object.hasOwn(evidence, "archivedQueueDiscard") &&
    queueFact(evidence.queueProofV1)?.kind !== "withdraw" &&
    typeof evidence.commandId === "string" &&
    typeof evidence.runtimeId === "string" &&
    typeof evidence.nativeId === "string" &&
    typeof evidence.itemId === "string"
  )
    return;
  return { result: row.phase === "resolved" ? result : undefined };
}

export function replayQueueEffectReceipt(row: Record<string, unknown>, proposed: Fact): boolean {
  const protectedReceipt = persistedQueueEffectReceipt(row);
  if (!protectedReceipt) return false;
  if (!protectedReceipt.result || stableJson(protectedReceipt.result) !== stableJson(proposed))
    throw new Error("control-outcome-unconfirmed");
  return true;
}
