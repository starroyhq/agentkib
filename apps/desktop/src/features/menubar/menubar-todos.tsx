import { ChevronRight, ListTodo } from "lucide-react";
import { AgentMark } from "@agentkib/agent-identity";
import {
  compareUserTodos,
  useUserTodoItemState,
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

/**
 * Keeps active, non-deferred P13 user todos sorted with actionable `open` items ahead of
 * unconfirmed `chosen` receipts, then by urgency (blocking first, newest first).
 */
export function selectMenuBarTodos(entries: readonly UserTodoEntry[]): UserTodoEntry[] {
  return entries
    .filter((todo) => !todo.deferred && (todo.state === "open" || todo.state === "chosen"))
    .sort((a, b) => {
      const stateOrder = Number(a.state !== "open") - Number(b.state !== "open");
      return stateOrder || compareUserTodos(a, b);
    });
}

/** Counts actionable, non-deferred `open` todos for the popover badge (excludes `chosen` receipts). */
export function countActionableMenuBarTodos(entries: readonly UserTodoEntry[]): number {
  return entries.filter((todo) => !todo.deferred && todo.state === "open").length;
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
  const feedbackEntry = model.feedback.get(todo.id);
  const busy = model.busy.has(todo.id) || Boolean(feedbackEntry?.awaitingSnapshot);
  const {
    copy,
    open,
    blocked,
    unknown,
    disabled,
    status,
    showSource,
    draft,
    setDraft,
    canChoose,
    chosenLabel,
  } = useUserTodoItemState({
    todo,
    locale,
    canWrite: model.canWrite,
    busy,
    feedback: feedbackEntry?.status,
  });

  const canInline = isInlinePopoverTodo(todo);
  const inlineOpen = expanded && (canInline || todo.state === "chosen" || unknown);
  const currentOptionId = draft && "optionId" in draft ? draft.optionId : undefined;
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
              className="divide-y divide-[var(--mb-divider)] overflow-hidden rounded-lg border border-[var(--mb-tile-border)] bg-[var(--mb-tile-bg)]"
            >
              {todo.options.map((option, index) => {
                const checked = currentOptionId === option.id;
                const recommendation = todo.recommended?.optionId === option.id && todo.recommended;
                return (
                  <Button
                    key={option.id}
                    variant="bare"
                    size="content"
                    aria-pressed={checked}
                    disabled={disabled}
                    className={cn(
                      "flex w-full items-start justify-start gap-2 px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-100",
                      disabled
                        ? checked
                          ? "bg-[var(--mb-disabled-selected-bg)] hover:bg-[var(--mb-disabled-selected-bg)]"
                          : "bg-[var(--mb-disabled-row-bg)] hover:bg-[var(--mb-disabled-row-bg)]"
                        : checked
                          ? "bg-primary/[0.08] hover:bg-primary/[0.08] dark:bg-primary/[0.16] dark:hover:bg-primary/[0.16]"
                          : "enabled:hover:bg-[var(--mb-tile-hover)]",
                    )}
                    onClick={() => setDraft({ optionId: option.id })}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border text-[10px] font-medium leading-none tabular-nums",
                        disabled
                          ? cn(
                              "border-[var(--mb-disabled-border)] bg-[var(--mb-disabled-bg)] text-[var(--mb-disabled-fg)]",
                              checked && "font-semibold",
                            )
                          : checked
                            ? "border-primary bg-primary font-semibold text-primary-foreground"
                            : "border-[var(--mb-tile-border)] bg-[var(--mb-tile-bg)] text-[var(--mb-ink-muted)]",
                      )}
                    >
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      <span
                        className={cn(
                          "text-xs font-medium leading-4.5",
                          disabled ? "text-[var(--mb-disabled-fg)]" : "text-[var(--mb-ink)]",
                        )}
                      >
                        {option.label}
                      </span>
                      {recommendation && (
                        <span
                          className={cn(
                            "ml-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                            disabled
                              ? "bg-[var(--mb-disabled-bg)] text-[var(--mb-disabled-fg)]"
                              : "bg-primary/10 text-primary-text",
                          )}
                        >
                          {copy.recommended}
                        </span>
                      )}
                      {option.detail && (
                        <span
                          className={cn(
                            "line-clamp-1 block text-[11px] leading-4",
                            disabled
                              ? "text-[var(--mb-disabled-fg)]"
                              : "text-[var(--mb-ink-muted)]",
                          )}
                        >
                          {option.detail}
                        </span>
                      )}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
          {(!open || unknown) && chosenLabel && (
            <p className="truncate text-xs font-medium text-[var(--mb-ink)]">{chosenLabel}</p>
          )}
          <div className="flex items-center gap-1.5">
            {showSource && (
              <Button
                variant="bare"
                size="content"
                className={cn(
                  "mr-auto rounded-md px-1 font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline",
                  focusRing,
                )}
                onClick={() => model.onOpenSource(todo)}
              >
                <span className="text-xs">{copy.viewSource}</span>
              </Button>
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
                <Button
                  variant="bare"
                  size="content"
                  disabled={disabled || !canChoose}
                  className={cn(
                    "inline-flex h-7 items-center rounded-full bg-primary px-3 font-medium text-primary-foreground transition-colors hover:bg-primary enabled:hover:bg-[var(--mb-primary-hover)] disabled:opacity-100 disabled:bg-[var(--mb-disabled-bg)] disabled:text-[var(--mb-disabled-fg)]",
                    focusRing,
                  )}
                  onClick={() => {
                    if (!disabled && canChoose && currentOptionId)
                      model.onChoose(todo, currentOptionId);
                  }}
                >
                  <span className="text-xs">{copy.submit}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
