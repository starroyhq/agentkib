import {
  ApiError,
  REMOTE_CONTROL_OUTCOMES,
  type SessionActionResult,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import { registeredSessionQueue } from "../../agents/session-queue";
import {
  isQueueAuthorityFailure,
  isQueueBindingRefusal,
  isReleasedQueueRead,
  revokeQueueReadAfterAuthorityFailure,
} from "./queue-read-authority";
import { REMOTE_ERROR_CODES } from "@agentkib/web-client";

export type ArchiveDiscardResult =
  | { outcome: "completed" }
  | { outcome: "revoked" }
  | { outcome: "conflict-not-dispatched"; code?: string }
  | { outcome: "unconfirmed" }
  | { outcome: "stale" };

export type QueueReadSettlement =
  | { status: "ok"; queue: SessionQueue; readVersion: number; started: number }
  | { status: "revoked" }
  | { status: "failed" }
  | { status: "stale" };

export type ArchiveQueueItemNotice = "conflict" | "refresh-failed" | "unconfirmed";

type ArchiveReceiptIdentity = Pick<
  SessionActionResult,
  "requestId" | "sessionId" | "runtimeBootId"
>;

const receiptIdentityFields = ["requestId", "sessionId", "runtimeBootId"] as const;

/** Older hosts may omit identity. A supplied identity must match this exact submission. */
export function isCompletedArchiveDiscard(
  result: unknown,
  expected: ArchiveReceiptIdentity = {},
): boolean {
  if (!result || typeof result !== "object") return false;
  const receipt = result as SessionActionResult;
  return (
    receipt.accepted === true &&
    receipt.completed === true &&
    receiptIdentityFields.every(
      (field) => receipt[field] === undefined || receipt[field] === expected[field],
    )
  );
}

export function isArchiveAuthorityLossError(error: unknown, agent: string | undefined): boolean {
  return (
    isReleasedQueueRead(error) ||
    isQueueAuthorityFailure(error, registeredSessionQueue(agent)?.readBindingRefusals)
  );
}

export function isArchiveAuthorityLossReason(
  reason: string | undefined,
  agent: string | undefined,
): boolean {
  return (
    reason === REMOTE_ERROR_CODES.sessionReleased ||
    isQueueBindingRefusal(reason, registeredSessionQueue(agent)?.readBindingRefusals)
  );
}

export function resolveArchivePreflightOutcome(
  sameVisit: boolean,
  reason: string | undefined,
  agent: string | undefined,
): ArchiveDiscardResult {
  if (!sameVisit) return { outcome: "stale" };
  return isArchiveAuthorityLossReason(reason, agent)
    ? { outcome: "revoked" }
    : { outcome: "unconfirmed" };
}

export function resolveArchiveSuccessOutcome(
  sameGeneration: boolean,
  result: unknown,
  expected: ArchiveReceiptIdentity,
): ArchiveDiscardResult {
  if (!sameGeneration) return { outcome: "stale" };
  return isCompletedArchiveDiscard(result, expected)
    ? { outcome: "completed" }
    : { outcome: "unconfirmed" };
}

/**
 * Classifies an archive discard failure under the 5-level priority order (D-1 B):
 * 1. Stale visit -> `"stale"`
 * 2. Read authority failure (401/403/binding refusal/409 sessionReleased) -> `"revoked"`
 * 4. Ordinary host 409 with explicit `controlOutcome === "not-dispatched"` -> `"conflict-not-dispatched"`
 * 5. Any missing evidence, `unknown` outcome, non-409, or ambiguous error -> `"unconfirmed"`
 */
export function classifyArchiveDiscardError(
  error: unknown,
  context: {
    sameVisit: boolean;
    agent: string | undefined;
    dispatchedToHost: boolean;
  },
): ArchiveDiscardResult {
  if (!context.sameVisit) return { outcome: "stale" };
  if (isArchiveAuthorityLossError(error, context.agent)) return { outcome: "revoked" };
  if (
    context.dispatchedToHost &&
    error instanceof ApiError &&
    error.status === 409 &&
    error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
  ) {
    return { outcome: "conflict-not-dispatched", code: error.code };
  }
  return { outcome: "unconfirmed" };
}

/**
 * Direct adapter when a standalone queue surface has only `runSessionAction` (without
 * `useSessionController.discardArchivedQueueItem`). Never guesses 409 from `undefined`.
 */
export async function runDirectArchiveDiscard(
  runSessionAction: (
    action: "queue-delete",
    fields?: { queuedSubmissionId?: string },
  ) => Promise<unknown>,
  bound: { queuedSubmissionId?: string },
  context: {
    client: WebClient;
    sessionId: string;
    runtimeBootId?: string;
    agent: string | undefined;
    isStillCurrent(): boolean;
  },
): Promise<ArchiveDiscardResult> {
  try {
    const result = await runSessionAction("queue-delete", bound);
    return resolveArchiveSuccessOutcome(context.isStillCurrent(), result, context);
  } catch (error) {
    const sameVisit = context.isStillCurrent();
    if (sameVisit) {
      revokeQueueReadAfterAuthorityFailure(context.client, context.sessionId, context.agent, error);
    }
    return classifyArchiveDiscardError(error, {
      sameVisit,
      agent: context.agent,
      dispatchedToHost: true,
    });
  }
}
