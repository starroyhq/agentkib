import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { CodexAppServerError, type CodexAppServerSession } from "./codex-app-server";
import { isCodexAccountModelRejection } from "./codex-account-model-access";
import { readManagedQueue } from "./codex-quit-work";

type Session = Pick<CodexAppServerSession, "request">;

type Guards = {
  beforeAdd(): void;
  beforeStart(): void;
  recheckBeforeStart(): Promise<void>;
};
type WithdrawalProof = "immediate" | "history" | "none";

export type CodexHostQueueOutcome =
  | { outcome: "accepted"; turnId: string; turn: Record<string, unknown> }
  | { outcome: "not-dispatched"; reason?: string }
  | { outcome: "unknown" };

type CodexHostQueueRecovery = CodexHostQueueOutcome | { outcome: "retired-unconfirmed" };

function explicitlyRejected(error: unknown): boolean {
  return (
    !isCodexAccountModelRejection(error) &&
    error instanceof CodexAppServerError &&
    error.code !== undefined &&
    [-32600, -32601, -32602].includes(error.code)
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function acceptedTurn(turn: unknown): CodexHostQueueOutcome | undefined {
  if (isObject(turn) && typeof turn.id === "string" && turn.id)
    return { outcome: "accepted", turnId: turn.id, turn };
}

function fullTurnHistory(turn: unknown): boolean {
  return (
    isObject(turn) &&
    typeof turn.id === "string" &&
    !!turn.id &&
    turn.itemsView === "full" &&
    Array.isArray(turn.items) &&
    turn.items.every(
      (item) =>
        isObject(item) &&
        typeof item.type === "string" &&
        (item.type !== "userMessage" ||
          item.clientId === null ||
          typeof item.clientId === "string"),
    )
  );
}

async function proofOfTurn<Missing extends "not-dispatched" | "retired-unconfirmed" = never>(
  session: Session,
  threadId: string,
  requestId: string,
  onCompleteAbsence?: () => Missing | undefined,
): Promise<CodexHostQueueOutcome | { outcome: Missing }> {
  try {
    const result = await session.request("thread/read", { threadId, includeTurns: true });
    const thread = isObject(result) && result.thread;
    if (isObject(thread) && thread.id === threadId && Array.isArray(thread.turns)) {
      const matched = thread.turns.filter(
        (turn) =>
          isObject(turn) &&
          Array.isArray(turn.items) &&
          turn.items.some(
            (item) => isObject(item) && item.type === "userMessage" && item.clientId === requestId,
          ),
      );
      if (matched.length === 1) return acceptedTurn(matched[0]) ?? { outcome: "unknown" };
      if (matched.length === 0 && onCompleteAbsence && thread.turns.every(fullTurnHistory)) {
        const outcome = onCompleteAbsence();
        if (outcome) return { outcome };
      }
    }
  } catch {
    // Incomplete history or a lost read cannot retire the dispatch fence.
  }
  return { outcome: "unknown" };
}

async function withdraw(
  session: Session,
  threadId: string,
  requestId: string,
  queuedSubmissionId: string,
  proof: WithdrawalProof,
  reason?: string,
): Promise<CodexHostQueueOutcome> {
  let deleted = false;
  try {
    const result = await session.request("thread/queue/delete", { threadId, queuedSubmissionId });
    deleted = isObject(result) && result.deleted === true;
    if (deleted && proof === "immediate")
      return { outcome: "not-dispatched", ...(reason && { reason }) };
  } catch {
    // A missing or ambiguous delete response still allows positive turn recovery.
  }
  return proofOfTurn(
    session,
    threadId,
    requestId,
    deleted && proof === "history" ? () => "not-dispatched" as const : undefined,
  );
}

/** The caller serializes this operation and records the dispatch fence in beforeAdd. */
export async function dispatchCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  input: unknown,
  { beforeAdd, beforeStart, recheckBeforeStart }: Guards,
): Promise<CodexHostQueueOutcome> {
  let addDispatched = false;
  let added: unknown;
  try {
    added = await session.request(
      "thread/queue/add",
      { threadId, input, clientUserMessageId: requestId },
      () => {
        beforeAdd();
        addDispatched = true;
      },
    );
  } catch (error) {
    if (!addDispatched) throw error;
    if (explicitlyRejected(error)) return { outcome: "not-dispatched" };
    return reconcileCodexHostQueue(session, threadId, requestId);
  }
  const item = isObject(added) && added.queuedSubmission;
  if (
    !isObject(item) ||
    item.clientUserMessageId !== requestId ||
    typeof item.id !== "string" ||
    !item.id
  )
    return reconcileCodexHostQueue(session, threadId, requestId);

  const queuedSubmissionId = item.id;
  let startDispatched = false;
  let guardReason: string | undefined;
  try {
    try {
      await recheckBeforeStart();
    } catch (error) {
      guardReason = error instanceof Error ? error.message : undefined;
      throw error;
    }
    const result = await session.request(
      "thread/queue/start",
      { threadId, queuedSubmissionId },
      () => {
        try {
          beforeStart();
        } catch (error) {
          guardReason = error instanceof Error ? error.message : undefined;
          throw error;
        }
        startDispatched = true;
      },
    );
    const started = acceptedTurn(isObject(result) && result.turn);
    if (started) return started;
  } catch (error) {
    const invalidRequest =
      startDispatched && error instanceof CodexAppServerError && error.code === -32600;
    if (invalidRequest && error.message === `queued submission not found: ${queuedSubmissionId}`)
      return proofOfTurn<never>(session, threadId, requestId);
    if (!startDispatched || explicitlyRejected(error)) {
      const reason =
        invalidRequest && error.message === "thread already has an active or pending turn"
          ? REMOTE_ERROR_CODES.workerBusy
          : guardReason;
      return withdraw(session, threadId, requestId, queuedSubmissionId, "immediate", reason);
    }
  }
  // Codex can start the turn before returning an internal error while removing its queue row.
  return withdraw(session, threadId, requestId, queuedSubmissionId, "none");
}

/** Resolve the persisted fence without issuing a new add or start. */
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
): Promise<CodexHostQueueOutcome>;
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  retiredWriter: () => boolean,
): Promise<CodexHostQueueRecovery>;
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  retiredWriter?: () => boolean,
): Promise<CodexHostQueueRecovery> {
  let queuedSubmissionId: string | undefined;
  let completeAbsence = false;
  try {
    const queue = await readManagedQueue(session, threadId, 100);
    if (queue.complete) {
      const matches = queue.data.filter((item) => item.clientUserMessageId === requestId);
      completeAbsence =
        matches.length === 0 &&
        queue.data.every(
          (row) =>
            typeof row.id === "string" &&
            row.id.length > 0 &&
            (row.clientUserMessageId === null || typeof row.clientUserMessageId === "string"),
        ) &&
        new Set(queue.data.map(({ id }) => id)).size === queue.data.length;
      const item = matches.length === 1 ? matches[0] : undefined;
      if (
        typeof item?.id === "string" &&
        item.id &&
        queue.data.every((row) => row === item || row.id !== item.id)
      )
        queuedSubmissionId = item.id;
    }
  } catch {
    // A partial queue does not identify an item safe to withdraw.
  }
  return queuedSubmissionId
    ? // A crash after starting a turn but before removing its row can leave both pieces of evidence.
      withdraw(session, threadId, requestId, queuedSubmissionId, "history")
    : proofOfTurn(session, threadId, requestId, () =>
        completeAbsence && retiredWriter?.() ? "retired-unconfirmed" : undefined,
      );
}
