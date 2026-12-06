import { useState } from "react";
import type { UserTodoChoice, UserTodoEntry } from "@agentkib/web-client";
import { userTodoCopy } from "./user-todo-copy";

export type UserTodoAction =
  | { action: "choose"; optionId: string }
  | { action: "choose"; text: string }
  | { action: "close" | "reopen" }
  | { action: "defer"; on: boolean };

export type UserTodoFeedback =
  | "not-delivered"
  | "unknown"
  | "defer-unconfirmed"
  | "changed"
  | "failed";

const caution = "text-amber-800 dark:text-amber-300";

export function userTodoReceiptWord(
  todo: UserTodoEntry,
  copy: ReturnType<typeof userTodoCopy>,
  feedback?: UserTodoFeedback,
) {
  if (todo.state === "withdrawn") return { text: copy.withdrawn };
  if (todo.state === "stale") return { text: copy.stale };
  if (todo.state === "done") {
    if (todo.delivery?.state === "skipped") return { text: copy.notWritten, tone: caution };
    return { text: todo.closedBy === "lead" ? copy.doneByLead : copy.doneByUser };
  }
  if (feedback === "unknown" || todo.delivery?.state === "unknown")
    return {
      text:
        todo.kind === "decision" || todo.kind === "authorize"
          ? copy.chosenUnconfirmed
          : copy.outcomeUnconfirmed,
      tone: caution,
    };
  if (feedback === "defer-unconfirmed") return { text: copy.outcomeUnconfirmed, tone: caution };
  if (todo.state === "chosen") return { text: copy.delivering, tone: "text-primary-text" };
  if (feedback === "changed" || feedback === "failed")
    return {
      text: feedback === "changed" ? copy.contentUpdated : copy.saveFailed,
      tone: feedback === "changed" ? caution : "text-destructive-text",
    };
  if (feedback === "not-delivered" || todo.delivery?.state === "not-dispatched")
    return { text: copy.notDelivered, tone: "text-destructive-text" };
}

/**
 * Shared draft and submission state machine for a P13 user todo item:
 * validates choice drafts across revision/content updates, retains draft selection when the host
 * returns a rejected dispatch to open, clears stale drafts after conflicts until re-selected, and
 * enforces U118 / read-only disablement.
 */
export function useUserTodoItemState({
  todo,
  locale,
  canWrite,
  busy = false,
  feedback,
}: {
  todo: UserTodoEntry;
  locale: string;
  canWrite: boolean;
  busy?: boolean;
  feedback?: UserTodoFeedback;
}) {
  const copy = userTodoCopy(locale);
  const [storedDraft, setStoredDraft] = useState<{
    revision: number;
    content: string;
    pickedAfterConflict: boolean;
    choice: UserTodoChoice;
  }>();

  const open = todo.state === "open";
  const archived = todo.state === "stale" || todo.state === "withdrawn";
  const decision = todo.kind === "decision" || todo.kind === "authorize";
  const blocked = todo.urgency === "blocking" && !todo.deferred && open;
  const unknown = feedback === "unknown" || todo.delivery?.state === "unknown";
  const disabled = !canWrite || busy || unknown || feedback === "defer-unconfirmed";
  const status = userTodoReceiptWord(todo, copy, feedback);
  const showSource = todo.source.state !== "deleted" && Boolean(todo.source.sessionId);

  const content =
    storedDraft || open
      ? JSON.stringify([
          todo.id,
          todo.title,
          todo.body,
          todo.leadNote,
          todo.options,
          todo.recommended,
          todo.source.sessionId,
        ])
      : "";
  // The host increments the revision when a rejected dispatch returns the item to open.
  const draft =
    storedDraft?.content === content &&
    (feedback !== "changed" || storedDraft.pickedAfterConflict) &&
    (storedDraft.revision === todo.revision ||
      (todo.delivery?.state === "not-dispatched" && feedback !== "changed"))
      ? storedDraft.choice
      : undefined;
  const canChoose = Boolean(
    draft &&
    ("optionId" in draft
      ? todo.options?.some(({ id }) => id === draft.optionId)
      : draft.text.trim() && !draft.text.includes("\0")),
  );
  const choice = todo.choice ?? draft;
  const chosenLabel =
    choice &&
    ("text" in choice
      ? choice.text
      : todo.options?.find((option) => option.id === choice.optionId)?.label);

  const setDraft = (next: UserTodoChoice) =>
    setStoredDraft({
      revision: todo.revision,
      content,
      choice: next,
      pickedAfterConflict: feedback === "changed",
    });

  return {
    copy,
    open,
    archived,
    decision,
    blocked,
    unknown,
    disabled,
    status,
    showSource,
    draft,
    setDraft,
    canChoose,
    chosenLabel,
  };
}
