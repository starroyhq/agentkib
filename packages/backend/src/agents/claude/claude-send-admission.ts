import { createHash } from "node:crypto";
import { stableJson } from "../../sessions/control-admission";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import type { ClaudeSchedulePermit } from "./claude-schedule-recovery";

/** Send proofs expire with this runtime, so keep its most recent successful ledger claims here. */
export class ClaudeSendAdmissions {
  #lastClaims = new Map<string, string>();

  claimed(sessionId: string, requestId: string) {
    this.#lastClaims.set(sessionId, requestId);
  }

  proof(live: Record<string, unknown>, record: ClaudeRecord, host: ClaudeHostState) {
    return claudeSendProof(live, record, host, this.#lastClaims.get(record.id));
  }
}

/** A managed send can cross display-only changes after the host has admitted it. */
function claudeSendProof(
  live: Record<string, unknown>,
  record: ClaudeRecord,
  host: ClaudeHostState,
  lastClaim?: string,
): string | undefined {
  if (
    record.released ||
    live.status !== "idle" ||
    live.sendEnabled !== true ||
    live.ownershipReason ||
    live.activity === "compacting" ||
    typeof live.queueAppendScope !== "string" ||
    (Array.isArray(live.approvals) && live.approvals.length) ||
    (Array.isArray(live.questions) && live.questions.length)
  )
    return;
  return createHash("sha256")
    .update(
      stableJson([
        live.runtimeBootId,
        record.id,
        live.queueAppendScope,
        live.turnId || null,
        record.completedRequests.at(-1) ?? null,
        lastClaim ?? null,
        host.settings,
      ]),
    )
    .digest("hex");
}

export function assertClaudeControlRevision(
  input: Record<string, unknown>,
  live: Record<string, unknown>,
  scheduled?: ClaudeSchedulePermit,
): void {
  const { operation, expectedRevision, sendAdmission } = input;
  const stale =
    operation === "stop" || operation === "steer"
      ? input.turnId !== live.turnId || !(Number(expectedRevision) <= Number(live.revision))
      : operation === "send" && scheduled
        ? scheduled.revision !== expectedRevision || scheduled.turnId !== live.turnId
        : operation === "send" && typeof sendAdmission === "string"
          ? sendAdmission !== live.sendAdmission
          : expectedRevision !== live.revision;
  if (stale) throw new ClaudeUndispatchedError("stale-Claude-revision");
}

export function claudeNativeControlFingerprint(value: Record<string, unknown>): string {
  const {
    runtimeBootId: _boot,
    schedulePermitId: _permit,
    sendAdmission: _admission,
    ...logical
  } = value;
  return stableJson(logical);
}
