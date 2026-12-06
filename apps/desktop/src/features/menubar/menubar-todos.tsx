import { useState } from "react";
import { ChevronRight, ListTodo } from "lucide-react";
import { AgentMark } from "@agentkib/agent-identity";
import {
  compareUserTodos,
  userTodoCopy,
  userTodoReceiptWord,
  type UserTodoFeedback,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import type { UserTodoEntry } from "@agentkib/web-client";
import { cn } from "cn";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";

const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

export interface MenuBarTodoFeedbackEntry {
  status: UserTodoFeedback;
  awaitingSnapshot?: boolean;
}

export interface MenuBarTodosModel {
  entries: readonly UserTodoEntry[];
  canWrite: boolean;
  busy: ReadonlySet<string>;
  feedback: ReadonlyMap<string, MenuBarTodoFeedbackEntry>;
  sourceSession: (todo: UserTodoEntry) => ConversationSessionSummary | undefined;
  workspaceName: (todo: UserTodoEntry) => string | undefined;
  onChoose: (todo: UserTodoEntry, optionId: string) => void;
  onOpenSource: (todo: UserTodoEntry) => void;
}

/** Keeps active, non-deferred P13 user todos sorted by urgency (blocking first, newest first). */
export function selectMenuBarTodos(entries: readonly UserTodoEntry[]): UserTodoEntry[] {
  return entries
    .filter((todo) => !todo.deferred && (todo.state === "open" || todo.state === "chosen"))
    .sort(compareUserTodos);
}

/** Only open single-choice decision/authorize todos with options are resolved inline in the popover. */
export function isInlinePopoverTodo(todo: UserTodoEntry): boolean {
  return (
    (todo.kind === "decision" || todo.kind === "authorize") &&
    todo.state === "open" &&
    Boolean(todo.options?.length)
  );
}

export function todoExpansionKey(todoId: string): string {
  return `todo:${todoId}`;
}

export function MenuBarTodoItem({
  todo,
  model,
  expanded,
  onExpand,
}: {
  todo: UserTodoEntry;
  model: MenuBarTodosModel;
  expanded: boolean;
  onExpand: (id: string | undefined) => void;
}) {
  const { locale } = useI18n();
  const copy = userTodoCopy(locale);
  const [draft, setDraft] = useState<{
    revision: number;
    content: string;
    pickedAfterConflict: boolean;
    optionId: string;
  }>();

  const feedbackEntry = model.feedback.get(todo.id);
  const feedback = feedbackEntry?.status;
  const busy = model.busy.has(todo.id) || Boolean(feedbackEntry?.awaitingSnapshot);
  const open = todo.state === "open";
  const unknown = feedback === "unknown" || todo.delivery?.state === "unknown";
  const blocked = todo.urgency === "blocking" && !todo.deferred && open;
  const disabled = !model.canWrite || busy || unknown || feedback === "defer-unconfirmed";
  const status = userTodoReceiptWord(todo, copy, feedback);
  const canInline = isInlinePopoverTodo(todo);
  const inlineOpen = expanded && (canInline || todo.state === "chosen" || unknown);
  const showSource = todo.source.state !== "deleted" && Boolean(todo.source.sessionId);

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
  // Host increments revision when returning a rejected dispatch to open; keep the draft option.
  const currentOptionId =
    draft?.content === content &&
    (feedback !== "changed" || draft.pickedAfterConflict) &&
    (draft.revision === todo.revision ||
      (todo.delivery?.state === "not-dispatched" && feedback !== "changed"))
      ? draft.optionId
      : undefined;
  const canChoose =
    currentOptionId !== undefined &&
    Boolean(todo.options?.some(({ id }) => id === currentOptionId));
  const chosenOptionId =
    todo.choice && "optionId" in todo.choice ? todo.choice.optionId : currentOptionId;
  const chosenLabel =
    todo.choice && "text" in todo.choice
      ? todo.choice.text
      : todo.options?.find((option) => option.id === chosenOptionId)?.label;

  const source = model.sourceSession(todo);
  const workspace = model.workspaceName(todo);
  const kindLabel = copy.kind[todo.kind];
  const heading = `#${todo.number} ${todo.title}`;

  return (
    <div className="menubar-tile overflow-hidden" aria-busy={busy || undefined}>
      <Button
        variant="bare"
        size="content"
        aria-expanded={canInline || inlineOpen ? inlineOpen : undefined}
        className={cn(
          "menubar-row-button grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 px-2.5 py-1.5 text-left",
          focusRing,
        )}
        onClick={() => {
          if (inlineOpen) onExpand(undefined);
          else if (canInline) onExpand(todoExpansionKey(todo.id));
          else model.onOpenSource(todo);
        }}
      >
        <span
          aria-hidden="true"
          className="grid size-8 place-items-center rounded-[9px] border border-[var(--mb-tile-border)] bg-[var(--mb-pill-bg)]"
        >
          {source ? (
            <AgentMark agent={source.agent} size={18} />
          ) : (
            <ListTodo className="size-4 text-[var(--mb-ink-muted)]" />
          )}
        </span>
        <span className="grid min-w-0 gap-0.5">
          <strong className="truncate text-[13px] font-medium leading-4.5">{heading}</strong>
          <span className="truncate text-xs leading-4 text-[var(--mb-ink-muted)]">
            {!inlineOpen && status ? (
              <>
                <span className={blocked ? "text-[var(--mb-waiting)]" : undefined}>
                  {blocked ? `${kindLabel} · ${copy.blocking}` : kindLabel}
                </span>
                {" · "}
                <span role="status" className={status.tone ?? "text-[var(--mb-ink-muted)]"}>
                  {status.text}
                </span>
              </>
            ) : blocked ? (
              <span className="text-[var(--mb-waiting)]">{`${kindLabel} · ${copy.blocking}`}</span>
            ) : (
              [workspace, kindLabel].filter(Boolean).join(" · ")
            )}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-[var(--mb-ink-muted)] transition-transform",
            inlineOpen && "rotate-90",
          )}
        />
      </Button>

      {inlineOpen && (
        <div className="grid gap-2 border-t border-[var(--mb-divider)] px-2.5 pb-2 pt-1.5">
          {todo.body.trim() && (
            <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs leading-4.5 text-[var(--mb-ink-muted)]">
              {todo.body}
            </p>
          )}
          {open && !unknown && todo.options && todo.options.length > 0 && (
            <div
              role="group"
              aria-label={todo.title}
              className="divide-y divide-[var(--mb-divider)] overflow-hidden rounded-lg border border-[var(--mb-tile-border)] bg-[var(--mb-pill-bg)]"
            >
              {todo.options.map((option, index) => {
                const checked = currentOptionId === option.id;
                const recommendation = todo.recommended?.optionId === option.id && todo.recommended;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={checked}
                    disabled={disabled}
                    className={cn(
                      "flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50",
                      checked
                        ? "bg-primary/[0.08] dark:bg-primary/[0.16]"
                        : "enabled:hover:bg-[var(--mb-tile-hover)]",
                    )}
                    onClick={() =>
                      setDraft({
                        revision: todo.revision,
                        content,
                        optionId: option.id,
                        pickedAfterConflict: feedback === "changed",
                      })
                    }
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border text-[10px] font-medium leading-none tabular-nums",
                        checked
                          ? "border-primary bg-primary font-semibold text-primary-foreground"
                          : "border-[var(--mb-tile-border)] bg-[var(--mb-tile-bg)] text-[var(--mb-ink-muted)]",
                      )}
                    >
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      <span className="text-xs font-medium leading-4.5 text-[var(--mb-ink)]">
                        {option.label}
                      </span>
                      {recommendation && (
                        <span className="ml-1.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary-text">
                          {copy.recommended}
                        </span>
                      )}
                      {option.detail && (
                        <span className="line-clamp-1 block text-[11px] leading-4 text-[var(--mb-ink-muted)]">
                          {option.detail}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {(!open || unknown) && chosenLabel && (
            <p className="truncate text-xs font-medium text-[var(--mb-ink)]">{chosenLabel}</p>
          )}
          <div className="flex items-center gap-1.5">
            {showSource && (
              <button
                type="button"
                className={cn(
                  "mr-auto rounded-md px-1 font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline",
                  focusRing,
                )}
                onClick={() => model.onOpenSource(todo)}
              >
                <span className="text-xs">{copy.viewSource}</span>
              </button>
            )}
            <div className={cn("flex items-center gap-1.5", !showSource && "ml-auto")}>
              {status && (
                <span
                  role="status"
                  className={cn("text-xs font-medium", status.tone ?? "text-[var(--mb-ink-muted)]")}
                >
                  {status.text}
                </span>
              )}
              {open && !unknown && (
                <button
                  type="button"
                  disabled={disabled || !canChoose}
                  className={cn(
                    "inline-flex h-7 items-center rounded-full bg-primary px-3 font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:bg-muted disabled:text-muted-foreground",
                    focusRing,
                  )}
                  onClick={() => {
                    if (!disabled && canChoose && currentOptionId)
                      model.onChoose(todo, currentOptionId);
                  }}
                >
                  <span className="text-xs">{copy.submit}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
