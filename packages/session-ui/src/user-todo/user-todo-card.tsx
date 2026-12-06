import { useEffect, useId, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import type { UserTodoChoice, UserTodoEntry } from "@agentkib/web-client";
import {
  inactiveQuestionNumber,
  questionGroup,
  questionNumber,
  questionOptionBase,
} from "../question-option-styles";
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

type UserTodoCardProps = {
  todo: UserTodoEntry;
  locale: string;
  canWrite: boolean;
  busy?: boolean;
  feedback?: UserTodoFeedback;
  defaultExpanded?: boolean;
  sourceTitle?: string;
  onOpenSource?: () => void;
  onAction: (action: UserTodoAction) => void;
};

const button =
  "inline-flex min-h-7 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:min-h-11";
const quiet = `${button} text-muted-foreground enabled:hover:bg-muted enabled:hover:text-foreground`;
const primary = `${button} bg-primary text-primary-foreground enabled:hover:bg-primary/90`;
const badge = "rounded-full px-1.5 py-0.5 text-[11px] font-medium";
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

function CopyTodo({ body, copy }: { body: string; copy: ReturnType<typeof userTodoCopy> }) {
  const [feedback, setFeedback] = useState<"copied" | "copyFailed">();
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copyBody() {
    try {
      await navigator.clipboard.writeText(body);
      setFeedback("copied");
    } catch {
      setFeedback("copyFailed");
    }
  }

  return (
    <button className={quiet} type="button" onClick={() => void copyBody()}>
      {feedback === "copied" ? (
        <Check aria-hidden="true" className="size-3.5" />
      ) : (
        <Copy aria-hidden="true" className="size-3.5" />
      )}
      <span aria-live="polite">{copy[feedback ?? "copy"]}</span>
    </button>
  );
}

function TodoOptions({
  todo,
  copy,
  choice,
  disabled,
  onChoice,
}: {
  todo: UserTodoEntry;
  copy: ReturnType<typeof userTodoCopy>;
  choice?: UserTodoChoice;
  disabled: boolean;
  onChoice: (choice: UserTodoChoice) => void;
}) {
  return (
    <div role="group" aria-label={todo.title} className={questionGroup}>
      {todo.options?.map(({ id, label, detail }, index) => {
        const checked = choice && "optionId" in choice && choice.optionId === id;
        const recommendation = todo.recommended?.optionId === id && todo.recommended;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={!!checked}
            disabled={disabled}
            className={`${questionOptionBase} py-2 ${
              checked ? "bg-primary/[0.055] dark:bg-primary/[0.12]" : "enabled:hover:bg-muted"
            }`}
            onClick={() => onChoice({ optionId: id })}
          >
            <span
              aria-hidden="true"
              className={`${questionNumber} ${
                checked
                  ? "border-primary bg-primary font-semibold text-primary-foreground"
                  : inactiveQuestionNumber
              }`}
            >
              {index + 1}
            </span>
            <span className="min-w-0 flex-1 break-words">
              <span className="text-[13.5px] font-medium leading-[22px]">{label}</span>
              {recommendation && (
                <span className={`ml-1.5 ${badge} bg-primary/10 text-primary-text`}>
                  {copy.recommended}
                </span>
              )}
              {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
              {recommendation && (
                <span className="block text-xs text-muted-foreground">{recommendation.reason}</span>
              )}
            </span>
          </button>
        );
      })}
      <textarea
        aria-label={copy.custom}
        className="block w-full resize-y bg-background px-3.5 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
        disabled={disabled}
        placeholder={copy.custom}
        rows={1}
        value={choice && "text" in choice ? choice.text : ""}
        onChange={(event) =>
          onChoice({ text: Array.from(event.target.value).slice(0, 4000).join("") })
        }
      />
    </div>
  );
}

export function UserTodoCard({
  todo,
  locale,
  canWrite,
  busy = false,
  feedback,
  defaultExpanded = false,
  sourceTitle,
  onOpenSource,
  onAction,
}: UserTodoCardProps) {
  const copy = userTodoCopy(locale);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [draft, setDraft] = useState<{
    revision: number;
    content: string;
    pickedAfterConflict: boolean;
    choice: UserTodoChoice;
  }>();
  const detailsId = useId();
  const open = todo.state === "open";
  const archived = todo.state === "stale" || todo.state === "withdrawn";
  const decision = todo.kind === "decision" || todo.kind === "authorize";
  const blocked = todo.urgency === "blocking" && !todo.deferred && open;
  const unknown = feedback === "unknown" || todo.delivery?.state === "unknown";
  const disabled = !canWrite || busy || unknown || feedback === "defer-unconfirmed";
  const status = userTodoReceiptWord(todo, copy, feedback);
  const showSource = todo.source.state !== "deleted" && !!todo.source.sessionId;
  const canOpenSource = showSource && onOpenSource;
  const content =
    draft || open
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
  const currentDraft =
    draft?.content === content &&
    (feedback !== "changed" || draft.pickedAfterConflict) &&
    (draft.revision === todo.revision ||
      (todo.delivery?.state === "not-dispatched" && feedback !== "changed"))
      ? draft.choice
      : undefined;
  const canChoose =
    currentDraft &&
    ("optionId" in currentDraft
      ? todo.options?.some(({ id }) => id === currentDraft.optionId)
      : currentDraft.text.trim() && !currentDraft.text.includes("\0"));
  const choice = todo.choice ?? currentDraft;
  const chosenLabel =
    choice &&
    ("text" in choice
      ? choice.text
      : todo.options?.find((option) => option.id === choice.optionId)?.label);

  return (
    <article
      aria-label={todo.title}
      aria-busy={busy || undefined}
      className={`min-w-0 rounded-xl border bg-card text-card-foreground ${
        blocked ? "border-amber-500/40" : "border-border"
      } ${archived ? "opacity-45" : ""}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? (
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
            #{todo.number}
          </span>
          <span
            className={`shrink-0 ${badge} ${
              decision ? "bg-primary/10 text-primary-text" : "bg-muted text-muted-foreground"
            }`}
          >
            {copy.kind[todo.kind]}
          </span>
          {!expanded && <span className="min-w-0 truncate text-sm font-medium">{todo.title}</span>}
          {expanded && <span className="sr-only">{todo.title}</span>}
        </button>
        {blocked && <span className={`${badge} bg-amber-500/10 ${caution}`}>{copy.blocking}</span>}
        {!expanded && !decision && open && (
          <>
            <CopyTodo body={todo.body} copy={copy} />
            <button
              type="button"
              className={quiet}
              disabled={disabled}
              onClick={() => onAction({ action: "close" })}
            >
              {copy.complete}
            </button>
          </>
        )}
        {expanded && todo.source.onBehalfOf && (
          <span className={`${badge} bg-muted text-muted-foreground`}>{copy.onBehalfOf}</span>
        )}
        {expanded && todo.source.state === "released" && (
          <span className={`${badge} bg-muted text-muted-foreground`}>{copy.sourceRemoved}</span>
        )}
        {expanded && showSource && (sourceTitle || canOpenSource) && (
          <div className="ml-auto flex min-w-0 items-center gap-1">
            {sourceTitle && (
              <span className="truncate text-xs text-muted-foreground">{sourceTitle}</span>
            )}
            {canOpenSource && (
              <button type="button" onClick={onOpenSource} className={quiet}>
                {copy.viewSource}
                <ArrowUpRight aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {!expanded && status && (
        <p role="status" className={`px-3 pb-2 text-xs ${status.tone ?? "text-muted-foreground"}`}>
          {status.text}
        </p>
      )}

      <div id={detailsId} hidden={!expanded} className="min-w-0 space-y-2.5 px-3 pb-3">
        {expanded && (
          <>
            <h3 className="break-words text-sm font-semibold">{todo.title}</h3>
            {todo.source.onBehalfOf && (
              <p className="break-words text-xs text-muted-foreground">
                {todo.source.onBehalfOf.label} · {copy.original}
              </p>
            )}
            {decision ? (
              <p className="whitespace-pre-wrap break-words text-sm">{todo.body}</p>
            ) : (
              <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/25 p-2">
                <p
                  className={`min-w-0 flex-1 whitespace-pre-wrap break-words text-sm ${todo.kind === "action" ? "font-mono" : ""}`}
                >
                  {todo.body}
                </p>
                <CopyTodo body={todo.body} copy={copy} />
              </div>
            )}
            {todo.leadNote && (
              <aside className="min-w-0 rounded-md border-l-2 border-border bg-muted/50 px-2.5 py-2">
                <div className="text-xs font-medium text-muted-foreground">{copy.leadNote}</div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-sm">{todo.leadNote}</p>
              </aside>
            )}
            {decision && open && !unknown && (
              <TodoOptions
                todo={todo}
                copy={copy}
                choice={currentDraft}
                disabled={disabled}
                onChoice={(choice) =>
                  setDraft({
                    revision: todo.revision,
                    content,
                    choice,
                    pickedAfterConflict: feedback === "changed",
                  })
                }
              />
            )}
            {decision && (!open || unknown) && chosenLabel && (
              <p className="whitespace-pre-wrap break-words text-sm font-medium">{chosenLabel}</p>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {open && !unknown && (
                <button
                  className={`${quiet} ${todo.deferred ? "bg-muted text-foreground" : ""}`}
                  type="button"
                  aria-pressed={todo.deferred}
                  disabled={disabled}
                  onClick={() => onAction({ action: "defer", on: !todo.deferred })}
                >
                  {copy.defer}
                </button>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {status && (
                  <span
                    role="status"
                    className={`text-xs font-medium ${status.tone ?? "text-muted-foreground"}`}
                  >
                    {status.text}
                  </span>
                )}
                {open &&
                  !unknown &&
                  (decision ? (
                    <button
                      className={primary}
                      type="button"
                      disabled={disabled || !canChoose}
                      onClick={() => {
                        if (currentDraft && canChoose)
                          onAction({ action: "choose", ...currentDraft });
                      }}
                    >
                      {copy.submit}
                    </button>
                  ) : (
                    <button
                      className={primary}
                      type="button"
                      disabled={disabled}
                      onClick={() => onAction({ action: "close" })}
                    >
                      {copy.complete}
                    </button>
                  ))}
                {!decision && todo.state === "done" && (
                  <button
                    className={quiet}
                    type="button"
                    disabled={disabled}
                    onClick={() => onAction({ action: "reopen" })}
                  >
                    {copy.reopen}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </article>
  );
}
