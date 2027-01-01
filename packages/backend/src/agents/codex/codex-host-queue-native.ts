import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  CodexAppServerError,
  CodexAppServerWriteNotEntered,
  type CodexAppServerSession,
} from "./codex-app-server";
import { isCodexAccountModelRejection } from "./codex-account-model-access";
import { readManagedQueue } from "./codex-quit-work";
import type { CodexOccupancyPage } from "./codex-turn-occupancy";
import { findCodexHistoryDelivery } from "./codex-turn-history-match";

type Session = Pick<CodexAppServerSession, "request">;

type Guards = {
  beforeAdd(): void;
  beforeStart(): void;
  recheckBeforeStart(): Promise<void>;
  beginHistory?: HistoryObserver;
};
type WithdrawalProof = "immediate" | "history" | "none";
type HistoryObserver = () => (page: CodexOccupancyPage) => void;

export type CodexHostQueueOutcome =
  | { outcome: "accepted"; turnId: string; turn: Record<string, unknown> }
  | { outcome: "not-dispatched"; reason?: string; inputNotEntered?: true }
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
  beginHistory?: HistoryObserver,
): Promise<CodexHostQueueOutcome | { outcome: Missing }> {
  const observeHistory = beginHistory?.();
  let result: unknown;
  try {
    result = await session.request("thread/read", { threadId, includeTurns: true });
  } catch {
    // Incomplete history or a lost read cannot retire the dispatch fence.
  }
  const response = isObject(result) ? result : undefined;
  const thread = response?.thread;
  if (!isObject(thread) || thread.id !== threadId) {
    observeHistory?.({ turns: undefined });
    return { outcome: "unknown" };
  }
  const { turns, status } = thread;
  // Item bodies and customer IDs are necessary to prove dispatch absence. Occupancy
  // only needs the unpaginated turn list and each native turn's lifecycle status.
  const complete =
    Array.isArray(turns) && thread.nextCursor == null && response?.nextCursor == null;
  observeHistory?.({ turns, status, complete });
  if (Array.isArray(turns)) {
    const matched = findCodexHistoryDelivery(turns, requestId);
    if (matched.kind === "matched")
      return { outcome: "accepted", turnId: matched.id, turn: matched.turn };
    if (
      matched.kind === "missing" &&
      onCompleteAbsence &&
      complete &&
      turns.every(fullTurnHistory)
    ) {
      const outcome = onCompleteAbsence();
      if (outcome) return { outcome };
    }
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
  beginHistory?: HistoryObserver,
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
    beginHistory,
  );
}

/** The caller serializes this operation and records the dispatch fence in beforeAdd. */
export async function dispatchCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  input: unknown,
  { beforeAdd, beforeStart, recheckBeforeStart, beginHistory }: Guards,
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
    if (error instanceof CodexAppServerWriteNotEntered)
      return { outcome: "not-dispatched", reason: error.message, inputNotEntered: true };
    if (!addDispatched) throw error;
    if (explicitlyRejected(error)) return { outcome: "not-dispatched" };
    return reconcileCodexHostQueue(session, threadId, requestId, undefined, beginHistory);
  }
  const item = isObject(added) && added.queuedSubmission;
  if (
    !isObject(item) ||
    item.clientUserMessageId !== requestId ||
    typeof item.id !== "string" ||
    !item.id
  )
    return reconcileCodexHostQueue(session, threadId, requestId, undefined, beginHistory);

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
      return proofOfTurn<never>(session, threadId, requestId, undefined, beginHistory);
    if (
      !startDispatched ||
      error instanceof CodexAppServerWriteNotEntered ||
      explicitlyRejected(error)
    ) {
      const reason =
        error instanceof CodexAppServerWriteNotEntered
          ? error.message
          : invalidRequest && error.message === "thread already has an active or pending turn"
            ? REMOTE_ERROR_CODES.workerBusy
            : guardReason;
      return withdraw(
        session,
        threadId,
        requestId,
        queuedSubmissionId,
        "immediate",
        reason,
        beginHistory,
      );
    }
  }
  // Codex can start the turn before returning an internal error while removing its queue row.
  return withdraw(
    session,
    threadId,
    requestId,
    queuedSubmissionId,
    "none",
    undefined,
    beginHistory,
  );
}

/** Resolve the persisted fence without issuing a new add or start. */
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  retiredWriter?: undefined,
  beginHistory?: HistoryObserver,
): Promise<CodexHostQueueOutcome>;
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  retiredWriter: () => boolean,
  beginHistory?: HistoryObserver,
): Promise<CodexHostQueueRecovery>;
export async function reconcileCodexHostQueue(
  session: Session,
  threadId: string,
  requestId: string,
  retiredWriter?: () => boolean,
  beginHistory?: HistoryObserver,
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
      withdraw(session, threadId, requestId, queuedSubmissionId, "history", undefined, beginHistory)
    : proofOfTurn(
        session,
        threadId,
        requestId,
        () => (completeAbsence && retiredWriter?.() ? "retired-unconfirmed" : undefined),
        beginHistory,
      );
}
