import { useCallback, useReducer, useRef } from "react";
import type { PendingControl } from "./conversation/sessions/pending-controls";

export type InteractionOperation = "approve" | "answer";
export type InteractionIdentity = { requestId: string | number; turnId: string };
type ReceiptStatus = "unconfirmed" | "accepted";
export type InteractionOutcome = "checking" | ReceiptStatus;

export function isInteractionOperation(kind: string): kind is InteractionOperation {
  return kind === "approve" || kind === "answer";
}

export function interactionOutcomeKey(operation: InteractionOperation, item: InteractionIdentity) {
  return JSON.stringify([operation, item.requestId, item.turnId]);
}

function sessionKey(sessionId: string, operation: InteractionOperation, item: InteractionIdentity) {
  return JSON.stringify([sessionId, operation, item.requestId, item.turnId]);
}

export function useInteractionOutcomes() {
  const outcomes = useRef(new Map<string, ReceiptStatus>());
  const [, changed] = useReducer((version: number) => version + 1, 0);
  const write = useCallback(
    (
      sessionId: string,
      operation: InteractionOperation,
      item: InteractionIdentity,
      status: ReceiptStatus | undefined,
    ) => {
      const key = sessionKey(sessionId, operation, item);
      if (outcomes.current.get(key) === status) return;
      if (status) {
        outcomes.current.set(key, status);
        if (outcomes.current.size > 256)
          outcomes.current.delete(outcomes.current.keys().next().value!);
      } else {
        outcomes.current.delete(key);
      }
      changed();
    },
    [],
  );
  const record = useCallback(
    (
      entry: { sessionId?: string; kind: string; interaction?: InteractionIdentity },
      status: ReceiptStatus | undefined,
    ) => {
      if (entry.sessionId && entry.interaction && isInteractionOperation(entry.kind))
        write(entry.sessionId, entry.kind, entry.interaction, status);
    },
    [write],
  );
  const reset = useCallback(() => {
    if (!outcomes.current.size) return;
    outcomes.current.clear();
    changed();
  }, []);
  return {
    record,
    reset,
    read(
      entries: readonly PendingControl[],
      sessionId: string,
      operation: InteractionOperation,
      item: InteractionIdentity,
    ): InteractionOutcome | undefined {
      return (
        outcomes.current.get(sessionKey(sessionId, operation, item)) ??
        (entries.some(
          (entry) =>
            entry.sessionId === sessionId &&
            entry.kind === operation &&
            entry.interaction?.requestId === item.requestId &&
            entry.interaction.turnId === item.turnId,
        )
          ? "checking"
          : undefined)
      );
    },
  };
}
