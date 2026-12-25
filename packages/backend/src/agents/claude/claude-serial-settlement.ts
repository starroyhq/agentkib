import type { DatabaseSync } from "node:sqlite";
import { serialQueueMode } from "../../sessions/validate/serial-queue";
import {
  adjudicateSerialSettlement,
  type SerialSettlement,
} from "../../sessions/serial-queue-dispatch";
import type { ClaudeHostState } from "./claude-host-state";
import type { PersonalQueueScope } from "../../sessions/personal-queue-attempt-facts";
import type { QueueCommitPreimage } from "../../sessions/queue-commit-preimage";
import type { QueueStoreIntent } from "../../sessions/queue-store-commit";
import { completeClaudeHostWork } from "./claude-host-work-completion";
export type { SerialSettlement } from "../../sessions/serial-queue-dispatch";
export function isProtectedSerialCompletion(
  database: DatabaseSync,
  state: ClaudeHostState,
  requestId: string,
  serialStore?: boolean,
) {
  const item = state.work.find((work) => work.requestId === requestId);
  if (item?.kind !== "queue" || (item.status !== "dispatched" && item.status !== "unknown"))
    return false;
  if (serialStore || item.dshQueueMigration) return true;
  const mode = database
    .prepare(
      `SELECT CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.executionMode') END AS mode FROM managed_commands WHERE request_id=?`,
    )
    .get(requestId)?.mode;
  return serialQueueMode(mode) || mode === "dsh-follower";
}

export function rejectProtectedSerialCompletion(
  database: DatabaseSync,
  state: ClaudeHostState,
  requestId: string,
  serialStore?: boolean,
) {
  if (isProtectedSerialCompletion(database, state, requestId, serialStore))
    throw new Error("control-outcome-unconfirmed");
}
export function settleSerialDispatchInTransaction(
  state: ClaudeHostState,
  database: DatabaseSync,
  settle: (
    id: string,
    status: "sent" | "not-dispatched" | "unknown",
    worker?: string,
    scope?: PersonalQueueScope,
  ) => void,
  settlement: SerialSettlement,
  preimage: QueueCommitPreimage,
) {
  const decision = adjudicateSerialSettlement(state, database, settlement, preimage);
  if (decision.verdict === "accepted")
    settle(settlement.original.id, "sent", settlement.target.sessionId, settlement.target);
  return decision;
}

export function settleSerialDispatch(
  transaction: <T>(
    sessionId: string,
    fn: (
      state: ClaudeHostState,
      database: DatabaseSync,
      settle: Parameters<typeof settleSerialDispatchInTransaction>[2],
      preimage: QueueCommitPreimage,
    ) => T,
    writeState?: (result: T) => boolean,
    completingTurn?: boolean,
    intent?: QueueStoreIntent | ((result: T) => QueueStoreIntent | undefined),
  ) => T,
  scheduling: {
    fenceSerialAcp?: true;
    workerSessionId?: (queueKey: string) => string;
    requireQueueConfirmation?: true;
  },
  settlement: SerialSettlement,
) {
  const { key, sessionId } = settlement.target;
  if (!key || !scheduling.fenceSerialAcp || scheduling.workerSessionId?.(key) !== sessionId)
    throw new Error("control-outcome-unconfirmed");
  return transaction(
    key,
    (state, database, settle, preimage) => {
      const decision = settleSerialDispatchInTransaction(
        state,
        database,
        settle,
        settlement,
        preimage,
      );
      if (decision.verdict === "accepted")
        completeClaudeHostWork(
          state,
          database,
          key,
          settlement.original.requestId,
          { success: true, usage: null },
          scheduling.requireQueueConfirmation === true,
        );
      return decision;
    },
    undefined,
    true,
    (result) =>
      result.proof
        ? { action: "settle", itemId: settlement.original.id, proof: result.proof }
        : undefined,
  );
}
