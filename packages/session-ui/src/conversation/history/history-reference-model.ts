import { historyReferenceUnavailable } from "./history-reference-validity";
import type { RefObject } from "react";
import type { SessionMutation } from "../../session-control";
import type { Access } from "@agentkib/web-client";
import {
  formatHistoryReferences,
  projectPublicHistoryText,
  HISTORY_REFERENCE_BYTES,
  HISTORY_REFERENCE_LIMIT,
  type ResolvedHistoryReference,
  type HistoryReference,
} from "@agentkib/web-client";
import { isValidMessage } from "@agentkib/conversation-state";
export const historyReferenceKey = (reference: HistoryReference) => JSON.stringify(reference);
export function historyMessageText(
  message: string,
  references: readonly ResolvedHistoryReference[],
): string {
  return [
    message.trim(),
    formatHistoryReferences(
      references.filter((reference) => !historyReferenceUnavailable(reference)),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function referencesWithinBudget(references: readonly ResolvedHistoryReference[]): boolean {
  return (
    references.length <= HISTORY_REFERENCE_LIMIT &&
    new TextEncoder().encode(references.map((item) => item.content).join("")).byteLength <=
      HISTORY_REFERENCE_BYTES
  );
}
export function validHistoryMessage(
  message: string,
  references: readonly ResolvedHistoryReference[],
  attachments = false,
  limitBytes?: number,
): boolean {
  return (
    referencesWithinBudget(references) &&
    !references.some(
      (item) => historyReferenceUnavailable(item) || !projectPublicHistoryText(item).referenceable,
    ) &&
    isValidMessage(historyMessageText(message, references), attachments, limitBytes)
  );
}

export function historyReferenceDraft({
  mutating,
  selection,
  accessRef,
  historyReferencesValue,
  setHistoryReferences,
}: {
  mutating: RefObject<SessionMutation>;
  selection: RefObject<string>;
  accessRef: RefObject<Access | undefined>;
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>;
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
}) {
  return (reference: ResolvedHistoryReference, targetId: string) => {
    if (
      mutating.current ||
      targetId !== selection.current ||
      !targetId ||
      !accessRef.current?.device?.send ||
      !accessRef.current?.historySearch ||
      !projectPublicHistoryText(reference).referenceable
    )
      throw new Error("history_reference_unavailable");
    const prior = historyReferencesValue.current;
    if (
      prior.some(
        (item) =>
          !historyReferenceUnavailable(item) &&
          historyReferenceKey(item.reference) === historyReferenceKey(reference.reference),
      )
    )
      return;
    const same = (item: ResolvedHistoryReference) =>
      historyReferenceKey(item.reference) === historyReferenceKey(reference.reference);
    const next = [...prior.filter((item) => !same(item)), { ...reference }];
    if (!referencesWithinBudget(next)) throw new Error("history_reference_limit");
    setHistoryReferences(next);
  };
}
