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
        live.sendClaimSequence ?? 0,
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
    sendClaimSequence: _claimSequence,
    // The acknowledgement format is negotiated independently of the original input.
    allowQueue: _allowQueue,
    ...logical
  } = value;
  return stableJson(logical);
}

export function snapshotBeforeClaudeSend(
  live: Record<string, unknown>,
  saved: Record<string, unknown>,
  runner?: { revision: number },
) {
  const { sendAdmission: _admission, sendClaimSequence: _claim, ...snapshot } = live;
  return {
    ...snapshot,
    // The stored checkpoint seeds the runner. Only public projections add the host revision.
    revision: runner?.revision ?? Number(saved.revision ?? 0),
    // A cold live read projects persisted usage as stale. Keep its original
    // report for the new runner even if the host exits after claiming the send.
    ...(!runner && { model: saved.model, usage: saved.usage }),
    status: "outcome-unknown" as const,
  };
}

const allowedClaudeControlFields = new Set([
  "operation",
  "sessionId",
  "requestId",
  "deviceId",
  "runtimeBootId",
  "expectedRevision",
  "experimentalEnabled",
  "text",
  "input",
  "resourceRefs",
  "historyReferences",
  "historyInputHash",
  "turnId",
  "approvalId",
  "questionId",
  "answers",
  "answerNotes",
  "decision",
  "schedulePermitId",
  "sendAdmission",
  "sendClaimSequence",
  "publicInputHash",
  "allowQueue",
]);

export function validClaudeControlFields(input: Record<string, unknown>): boolean {
  const sequence = input.sendClaimSequence;
  return (
    Object.keys(input).every((key) => allowedClaudeControlFields.has(key)) &&
    (input.allowQueue === undefined || (input.operation === "send" && input.allowQueue === true)) &&
    (sequence === undefined ||
      (input.operation === "send" &&
        typeof sequence === "number" &&
        sequence >= 0 &&
        Number.isSafeInteger(sequence)))
  );
}
