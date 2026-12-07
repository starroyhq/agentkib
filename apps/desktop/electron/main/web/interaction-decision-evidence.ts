import { REMOTE_ERROR_CODES, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { snapshotField } from "./catalog-stream";
import { correlatedControlOutcome } from "./conversation-transport";

const SESSION_LIMIT = 128;
const ENTRIES_PER_SESSION = 64;
const TTL_MS = 5 * 60 * 1000;

type Target = {
  sessionId: string;
  operation: "approve" | "answer";
  turnId: string;
  interactionId: string | number;
};
type Entry<T> = { value: T; expiresAt: number };
type SessionEvidence = {
  accepted: Map<string, Entry<string>>;
  refusals: Map<string, Entry<RemoteErrorCode>>;
};

export function interactionTarget(
  operation: string,
  sessionId: string,
  input: Record<string, unknown>,
): Target | undefined {
  if (operation !== "approve" && operation !== "answer") return;
  const { turnId } = input;
  const interactionId = operation === "approve" ? input.approvalId : input.questionId;
  if (
    typeof turnId !== "string" ||
    !turnId ||
    turnId.length > 256 ||
    !(
      (typeof interactionId === "string" &&
        interactionId.length > 0 &&
        interactionId.length <= 256) ||
      (typeof interactionId === "number" && Number.isSafeInteger(interactionId))
    )
  )
    return;
  return { sessionId, operation, turnId, interactionId };
}

function waitKey(target: Target, runtimeBootId: string) {
  return JSON.stringify([runtimeBootId, target.operation, target.turnId, target.interactionId]);
}

function prune<Key, Value>(map: Map<Key, Value>, limit: number) {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function recall<T>(entries: Map<string, Entry<T>> | undefined, key: string): T | undefined {
  const entry = entries?.get(key);
  if (!entry) return;
  if (Date.now() < entry.expiresAt) return entry.value;
  entries?.delete(key);
}

function remember<T>(entries: Map<string, Entry<T>>, key: string, value: T) {
  entries.delete(key);
  entries.set(key, { value, expiresAt: Date.now() + TTL_MS });
  prune(entries, ENTRIES_PER_SESSION);
}

export function correlatedHandledElsewhere(
  ack: unknown,
  requestId: string,
  sessionId: string,
  runtimeBootId: unknown,
) {
  return (
    snapshotField(ack, "completed") === false &&
    snapshotField(ack, "reason") === REMOTE_ERROR_CODES.interactionHandledElsewhere &&
    correlatedControlOutcome(ack, requestId, sessionId, runtimeBootId) === "not-dispatched"
  );
}

/** Shared by the host's local and paired listeners. Native wait evidence is never persisted. */
export class InteractionDecisionEvidence {
  #sessions = new Map<string, SessionEvidence>();

  #rememberSession(sessionId: string) {
    const existing = this.#sessions.get(sessionId);
    const evidence = existing ?? { accepted: new Map(), refusals: new Map() };
    this.#sessions.delete(sessionId);
    this.#sessions.set(sessionId, evidence);
    prune(this.#sessions, SESSION_LIMIT);
    return evidence;
  }

  recordAccepted(
    target: Target | undefined,
    observed: { runtimeBootId?: unknown; executionMode?: unknown },
    requestId: string,
    ack: unknown,
  ) {
    const { runtimeBootId, executionMode } = observed;
    if (
      !target ||
      typeof runtimeBootId !== "string" ||
      typeof executionMode !== "string" ||
      !executionMode ||
      correlatedControlOutcome(ack, requestId, target.sessionId, runtimeBootId) !== "accepted"
    )
      return;
    remember(
      this.#rememberSession(target.sessionId).accepted,
      JSON.stringify([executionMode, waitKey(target, runtimeBootId)]),
      requestId,
    );
  }

  #refusalKey(
    target: Target,
    runtimeBootId: string,
    requestId: string,
    deviceId: string,
    decisionId: string,
  ) {
    return JSON.stringify([waitKey(target, runtimeBootId), requestId, deviceId, decisionId]);
  }

  replay(
    target: Target,
    runtimeBootId: string,
    requestId: string,
    deviceId: string,
    decisionId: string,
  ) {
    return recall(
      this.#sessions.get(target.sessionId)?.refusals,
      this.#refusalKey(target, runtimeBootId, requestId, deviceId, decisionId),
    );
  }

  refuse(
    target: Target,
    runtimeBootId: string,
    requestId: string,
    deviceId: string,
    decisionId: string,
    genericReason: RemoteErrorCode,
    observed: { runtimeBootId?: string; executionMode?: string; providerHandled?: boolean },
  ): RemoteErrorCode {
    const previous = this.replay(target, runtimeBootId, requestId, deviceId, decisionId);
    if (previous) return previous;
    const evidence = this.#rememberSession(target.sessionId);
    const accepted =
      observed.runtimeBootId === runtimeBootId && observed.executionMode
        ? recall(
            evidence.accepted,
            JSON.stringify([observed.executionMode, waitKey(target, runtimeBootId)]),
          )
        : undefined;
    const reason =
      observed.providerHandled || (accepted && accepted !== requestId)
        ? REMOTE_ERROR_CODES.interactionHandledElsewhere
        : genericReason;
    remember(
      evidence.refusals,
      this.#refusalKey(target, runtimeBootId, requestId, deviceId, decisionId),
      reason,
    );
    return reason;
  }
}
