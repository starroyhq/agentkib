import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useDelayedBusy } from "./delayed-busy";
import type { SessionSurface } from "./session-surface-copy";
import type { InteractionOutcome } from "./interaction-outcomes";
import { collapsedInteractionText } from "./interaction-items";
import {
  interactionCardCopy,
  type AnswerContext,
  type ApprovalCardModel,
  type ApprovalChoice,
  type InteractionCardCopy,
  type InteractionLocale,
  type InteractionQuestionRequest,
} from "./interaction-model";

import {
  Frame,
  Icon,
  InlineFailure,
  InlineOutcome,
  NoticeLine,
  resolveInteractionStaleLabel,
  StalePill,
  TerminalHandoverBar,
  spinner,
  type FrameProps,
} from "./interaction-frame";
import { QuestionCard } from "./question-card";

export { HistoryQuestionCard } from "./question-card";

export type InteractionNoticeTone = "neutral" | "pending" | "done" | "lock" | "terminal" | "danger";
export interface InteractionNotice {
  tone: InteractionNoticeTone;
  text: string;
}

export type InteractionStaleState = "expired" | "handled-elsewhere" | (string & {});

export interface ApprovalDockItem {
  kind: "approval";
  key: string;
  model: ApprovalCardModel;
  /** Whether this device may answer it now; a notice says why not when it matters. */
  enabled: boolean;
  terminalOwned?: true;
  notice?: InteractionNotice;
  outcome?: InteractionOutcome;
  stale?: InteractionStaleState;
  risk?: { label: string; text: string };
}
export interface QuestionDockItem {
  kind: "question";
  key: string;
  request: InteractionQuestionRequest;
  enabled: boolean;
  readOnly?: true;
  terminalOwned?: true;
  /** True only when the host declares `answerNotesVersion: 1`. */
  answerNotes?: boolean;
  notice?: InteractionNotice;
  outcome?: InteractionOutcome;
  stale?: InteractionStaleState;
  answerContext?: AnswerContext;
}
export type InteractionDockItem = ApprovalDockItem | QuestionDockItem;

export interface InteractionDockProps {
  locale: InteractionLocale;
  surface?: SessionSurface;
  /** Requests waiting in this session, in the order they arrived. */
  items: InteractionDockItem[];
  busy: boolean;
  /** Why the host refused the last decision sent from a card; shown on that card. */
  failure?: string;
  /** Terminal stale state reported by the host when a card's submission was refused as expired or handled elsewhere. */
  refusedStale?: "expired" | "handled-elsewhere";
  /**
   * Said for a few seconds on a card whose request went away without this card answering it,
   * such as one answered in the agent's own client.
   */
  vanished?: InteractionNotice;
  /** Secondary handover control rendered inside terminal-owned approval/question cards. */
  terminalAction?: ReactNode;
  /** A request to bring forward and expand, such as one picked in the pending list. */
  focusKey?: string;
  onFocused?: () => void;
  /**
   * Shown inside another element, such as a home row: ✕ and Esc call this to fold that element
   * instead of collapsing the card to a line above the composer.
   */
  onDismiss?: () => void;
  /** Use the inset question layout when the dock is inside a home row. */
  embedded?: boolean;
  /** Resolves to `true` once the host accepted the decision. */
  onChoose: (item: ApprovalDockItem, choice: ApprovalChoice) => unknown;
  onAnswer: (
    item: QuestionDockItem,
    answers: Record<string, string[]>,
    answerNotes?: Record<string, string>,
  ) => unknown;
}

const optionRow =
  "flex w-full items-start gap-2.5 rounded-xl border border-transparent px-3 py-2 text-left transition-colors hover:border-border/70 hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-transparent disabled:hover:bg-transparent";
function Details({
  t,
  value,
  action,
}: {
  t: InteractionCardCopy;
  value: string;
  action?: ReactNode;
}) {
  const details = (
    <details className="group text-xs">
      <summary
        className={`${action ? "min-h-8" : "ml-auto"} flex w-fit cursor-pointer list-none items-center gap-0.5 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden`}
      >
        {t.details}
        <Icon name="right" className="size-3 transition-transform group-open:rotate-90" />
      </summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-2.5 font-mono text-[11px] leading-5">
        {value}
      </pre>
    </details>
  );
  if (!action) return details;
  return (
    <div className="relative">
      {details}
      <div className="absolute right-0 top-0 flex min-h-8 items-center">{action}</div>
    </div>
  );
}

function ApprovalCard({
  item,
  t,
  hidden,
  busy,
  pending,
  failure,
  lastChoiceKey,
  terminalAction,
  pager,
  onCollapse,
  onChoose,
}: {
  item: ApprovalDockItem;
  t: InteractionCardCopy;
  hidden: boolean;
  busy: boolean;
  pending?: string;
  failure?: string;
  lastChoiceKey?: string;
  terminalAction?: ReactNode;
  pager: FrameProps["pager"];
  onCollapse: () => void;
  onChoose: (choice: ApprovalChoice) => void;
}) {
  const { model } = item;
  const [active, setActive] = useState(0);
  const idPrefix = useId();
  const sending = pending !== undefined;
  const showSending = useDelayedBusy(sending);
  const staleLabel = resolveInteractionStaleLabel(
    item.stale,
    item.notice,
    item.outcome,
    item.terminalOwned,
    t,
  );
  const inlineOutcome =
    !staleLabel && (item.outcome === "checking" || item.outcome === "unconfirmed")
      ? item.outcome
      : undefined;
  const showChecking = useDelayedBusy(inlineOutcome === "checking");
  const locked = !item.enabled || busy || sending || Boolean(staleLabel) || Boolean(item.outcome);
  const choices = model.choices;
  const showChoices = choices.length > 0 && item.outcome !== "accepted";
  const showFailure = Boolean(failure) && !staleLabel && !item.outcome;
  const failedChoiceKey = showFailure ? lastChoiceKey : undefined;
  const failedChoiceMatches =
    failedChoiceKey !== undefined && choices.some((choice) => choice.key === failedChoiceKey);
  const outcomeChoiceKey = inlineOutcome ? lastChoiceKey : undefined;
  const outcomeChoiceMatches =
    outcomeChoiceKey !== undefined && choices.some((choice) => choice.key === outcomeChoiceKey);
  const choose = (choice: ApprovalChoice | undefined) => {
    if (choice && !choice.disabled && !locked) onChoose(choice);
  };
  const badge = item.terminalOwned ? (
    <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
      {t.terminalOccupied}
    </span>
  ) : staleLabel ? (
    <StalePill text={staleLabel} />
  ) : inlineOutcome && !outcomeChoiceMatches ? (
    <InlineOutcome outcome={inlineOutcome} showChecking={showChecking} t={t} />
  ) : undefined;
  return (
    <Frame
      t={t}
      icon={model.icon}
      label={t.waitingApproval}
      heading={<h3>{model.title}</h3>}
      frameTone={item.terminalOwned ? "terminal" : "approval"}
      stale={Boolean(staleLabel)}
      badge={badge}
      pager={pager}
      onCollapse={staleLabel ? undefined : onCollapse}
      hidden={hidden}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest("input, textarea, summary, pre, [role=group][tabindex]")) return;
        if (/^[1-9]$/.test(event.key) && choices[Number(event.key) - 1]) {
          event.preventDefault();
          choose(choices[Number(event.key) - 1]);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = Math.min(
            choices.length - 1,
            Math.max(0, active + (event.key === "ArrowDown" ? 1 : -1)),
          );
          setActive(next);
          document.getElementById(`${idPrefix}-choice-${next}`)?.focus();
        } else if (event.key === "Enter" && target === event.currentTarget) {
          event.preventDefault();
          choose(choices[active]);
        }
      }}
    >
      {model.block && (
        <div
          role="group"
          aria-label={model.block.label}
          tabIndex={0}
          className={`max-h-[min(12rem,35dvh)] space-y-1 overflow-y-auto rounded-lg border bg-muted/40 px-3 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
            staleLabel ? "opacity-45" : ""
          }`}
        >
          <p className="text-xs text-muted-foreground">{model.block.label}</p>
          {model.block.lines.map((line, index) => (
            <p
              key={index}
              className="whitespace-pre-wrap break-all font-mono text-[13px] leading-5"
            >
              {line}
            </p>
          ))}
        </div>
      )}
      {model.message && (
        <p className={`whitespace-pre-wrap break-words text-sm ${staleLabel ? "opacity-45" : ""}`}>
          {model.message}
        </p>
      )}
      {(model.reason || model.needs || model.location || item.risk) && (
        <div className={`space-y-1 text-xs leading-5 ${staleLabel ? "opacity-45" : ""}`}>
          {item.risk && (
            <p className="break-words">
              <span className="font-medium">{item.risk.label}</span>
              {" · "}
              {item.risk.text}
            </p>
          )}
          {model.reason && (
            <p className="break-words">
              <span className="text-muted-foreground">{model.reason.label}</span>
              {model.reason.text}
            </p>
          )}
          {model.needs && (
            <p className="break-words">
              <span className="text-muted-foreground">{model.needs.label}</span>
              {model.needs.text}
            </p>
          )}
          {model.location && <p className="break-all text-muted-foreground">{model.location}</p>}
        </div>
      )}
      {!item.terminalOwned && !staleLabel && !item.outcome && item.notice && !showChoices && (
        <NoticeLine notice={item.notice} />
      )}
      {showChoices && (
        <div
          role="group"
          aria-label={t.waitingApproval}
          className={`space-y-1 ${staleLabel ? "pointer-events-none opacity-45" : ""}`}
        >
          {choices.map((choice, index) => {
            const id = `${idPrefix}-choice-${index}`;
            const isPending = pending === choice.key;
            const isFailed = failedChoiceKey === choice.key;
            const isOutcomeChoice = outcomeChoiceKey === choice.key;
            const rowStateClass = isFailed
              ? "border-destructive/25 bg-destructive/[0.06] hover:border-destructive/35 hover:bg-destructive/[0.09] dark:bg-destructive/[0.11] dark:hover:bg-destructive/[0.15]"
              : isOutcomeChoice
                ? "bg-primary/[0.06] disabled:opacity-100 dark:bg-primary/[0.14]"
                : inlineOutcome
                  ? "disabled:opacity-45"
                  : index === active && !locked
                    ? "bg-muted"
                    : "";
            const numberStateClass = isFailed
              ? "border-destructive/55 bg-background text-destructive-text"
              : isOutcomeChoice
                ? "border-primary bg-primary font-semibold text-primary-foreground"
                : "bg-background text-muted-foreground";
            return (
              <button
                key={choice.key}
                id={id}
                type="button"
                className={`${optionRow} ${rowStateClass} ${isPending || staleLabel ? "disabled:opacity-100" : sending ? "disabled:opacity-40" : ""}`}
                aria-label={choice.label}
                aria-describedby={choice.detail ? `${id}-detail` : undefined}
                aria-busy={isPending || undefined}
                disabled={locked || choice.disabled}
                tabIndex={staleLabel ? -1 : undefined}
                onFocus={() => setActive(index)}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(choice)}
              >
                <span
                  aria-hidden="true"
                  className={`grid size-5 shrink-0 place-items-center rounded-md border text-[11px] leading-none tabular-nums ${numberStateClass}`}
                >
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">{choice.label}</span>
                  {choice.detail && (
                    <span
                      id={`${id}-detail`}
                      className="block break-words text-xs text-muted-foreground"
                    >
                      {choice.detail}
                    </span>
                  )}
                </span>
                {isPending && showSending ? (
                  <span
                    role="status"
                    aria-label={t.sending}
                    className={`${spinner} self-center text-primary-text`}
                  />
                ) : isFailed ? (
                  <InlineFailure text={t.sendFailed} icon="retry" className="ml-auto" />
                ) : isOutcomeChoice && inlineOutcome ? (
                  <InlineOutcome
                    outcome={inlineOutcome}
                    showChecking={showChecking}
                    t={t}
                    className="ml-auto"
                  />
                ) : (
                  index === active &&
                  !locked && (
                    <Icon name="arrow" className="size-4 self-center text-muted-foreground" />
                  )
                )}
              </button>
            );
          })}
        </div>
      )}
      {!item.notice && !staleLabel && model.declineOnly && (
        <NoticeLine notice={{ tone: "neutral", text: model.declineOnly }} />
      )}
      {showFailure && !failedChoiceMatches && (
        <div className="flex justify-end">
          <InlineFailure text={t.sendFailed} icon="alert" />
        </div>
      )}
      {item.terminalOwned && item.notice && (
        <TerminalHandoverBar notice={item.notice} action={terminalAction} />
      )}
      {!staleLabel && (
        <Details
          t={t}
          value={model.details}
          action={item.terminalOwned && !item.notice ? terminalAction : undefined}
        />
      )}
    </Frame>
  );
}

/**
 * Approvals and questions waiting in a session, shown above the composer as one card at a time.
 * The same card serves every agent; hosts build the items and send the decisions.
 */
export function InteractionDock({
  locale,
  surface,
  items,
  busy,
  failure,
  refusedStale,
  vanished,
  terminalAction,
  focusKey,
  onFocused,
  onDismiss,
  embedded = false,
  onChoose,
  onAnswer,
}: InteractionDockProps) {
  const t = interactionCardCopy(locale, surface);
  const [currentKey, setCurrentKey] = useState<string>();
  // The requests waiting when the card was collapsed; a new one brings the card back up.
  const [collapsedWith, setCollapsedWith] = useState<string[]>();
  const [handledFocus, setHandledFocus] = useState<string>();
  const [pending, setPending] = useState<{ itemKey: string; choiceKey?: string }>();
  const [failedKey, setFailedKey] = useState<string>();
  const [lastChoices, setLastChoices] = useState<Record<string, string | undefined>>({});
  const [ghosts, setGhosts] = useState<Array<InteractionDockItem & { fromRefusal?: true }>>([]);
  const [dismissedRefusals, setDismissedRefusals] = useState<string[]>([]);
  const attempting = useRef(false);
  const lastAttempted = useRef<InteractionDockItem | undefined>(undefined);
  const previous = useRef<InteractionDockItem[]>([]);
  const answered = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const scheduleGhosts = useCallback(
    (entries: InteractionDockItem[], stale: InteractionStaleState, fromRefusal?: true) => {
      if (!entries.length) return;
      const entryKeys = new Set(entries.map((item) => item.key));
      setGhosts((list) => [
        ...list.filter((ghost) => !entryKeys.has(ghost.key)),
        ...entries.map((item) => ({
          ...item,
          enabled: false,
          stale,
          notice: undefined,
          ...(fromRefusal ? { fromRefusal: true as const } : {}),
        })),
      ]);
      for (const key of entryKeys) {
        clearTimeout(timers.current.get(key));
        timers.current.set(
          key,
          setTimeout(() => {
            timers.current.delete(key);
            setGhosts((list) => list.filter((ghost) => ghost.key !== key));
            if (fromRefusal) {
              setDismissedRefusals((list) => (list.includes(key) ? list : [...list, key]));
            }
          }, 5000),
        );
      }
    },
    [],
  );
  useEffect(() => {
    if (!refusedStale) return;
    const target = lastAttempted.current;
    if (!target) return;
    lastAttempted.current = undefined;
    setFailedKey((current) => (current === target.key ? undefined : current));
    setCurrentKey(target.key);
    scheduleGhosts([target], refusedStale, true);
  }, [refusedStale, scheduleGhosts]);
  useEffect(() => {
    const present = new Set(items.map((item) => item.key));
    const gone = previous.current.filter(
      (item) =>
        !present.has(item.key) &&
        !answered.current.has(item.key) &&
        !timers.current.has(item.key) &&
        !(item.kind === "question" && item.readOnly),
    );
    previous.current = items;
    if (!vanished || !gone.length) return;
    scheduleGhosts(gone, vanished.text);
  }, [items, vanished, scheduleGhosts]);
  useEffect(() => {
    const pendingTimers = timers.current;
    return () => pendingTimers.forEach((timer) => clearTimeout(timer));
  }, []);
  const keys = items.map((item) => item.key);
  const collapsed = !!collapsedWith && keys.every((key) => collapsedWith.includes(key));
  if (focusKey !== handledFocus) {
    // Adjusting state while rendering: the requested card comes forward, expanded, once.
    setHandledFocus(focusKey);
    if (focusKey) {
      setCurrentKey(focusKey);
      setCollapsedWith(undefined);
    }
  }
  useEffect(() => {
    if (focusKey) onFocused?.();
  }, [focusKey, onFocused]);
  useEffect(() => {
    // Another control action started, so an earlier refusal no longer describes this card.
    if (busy && !attempting.current) setFailedKey(undefined);
  }, [busy]);
  const refusedGhostByKey = new Map(
    ghosts.filter((ghost) => ghost.fromRefusal).map((ghost) => [ghost.key, ghost]),
  );
  const visibleItems = items
    .filter((item) => !dismissedRefusals.includes(item.key))
    .map((item) => refusedGhostByKey.get(item.key) ?? item);
  const shown = [
    ...visibleItems,
    ...ghosts.filter((ghost) => !visibleItems.some((item) => item.key === ghost.key)),
  ];
  if (!shown.length) return null;
  const found = shown.findIndex((item) => item.key === currentKey);
  const index = found < 0 ? 0 : found;
  const current = shown[index];
  const pager = {
    index,
    count: shown.length,
    go: (next: number) => setCurrentKey(shown[next]?.key),
  };
  const run = async (
    item: InteractionDockItem,
    choiceKey: string | undefined,
    action: () => unknown,
  ) => {
    if (pending) return;
    const itemKey = item.key;
    answered.current.add(itemKey);
    lastAttempted.current = item;
    attempting.current = true;
    setFailedKey(undefined);
    setLastChoices((prev) => ({ ...prev, [itemKey]: choiceKey }));
    setPending({ itemKey, choiceKey });
    try {
      const ok = (await action()) === true;
      if (ok) {
        if (lastAttempted.current?.key === itemKey) lastAttempted.current = undefined;
      } else if (!timers.current.has(itemKey)) {
        setFailedKey(itemKey);
      }
    } finally {
      attempting.current = false;
      setPending(undefined);
    }
  };
  if (collapsed)
    return (
      <button
        type="button"
        aria-expanded={false}
        aria-label={`${t.expand} · ${collapsedInteractionText(current, t)}`}
        className="flex w-full max-w-3xl shrink-0 items-center gap-2 self-center rounded-xl border bg-background px-3 py-2 text-left text-sm shadow-sm transition-colors hover:bg-muted"
        onClick={() => setCollapsedWith(undefined)}
      >
        <span
          className={
            current.kind === "approval"
              ? "text-amber-600 dark:text-amber-400"
              : "text-muted-foreground"
          }
        >
          <Icon name={current.kind === "approval" ? current.model.icon : "question"} />
        </span>
        <span className="min-w-0 flex-1 truncate">{collapsedInteractionText(current, t)}</span>
        {shown.length > 1 && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {index + 1}/{shown.length}
          </span>
        )}
        <Icon name="up" className="size-4 text-muted-foreground" />
      </button>
    );
  return (
    <>
      {shown.map((item) =>
        item.kind === "approval" ? (
          <ApprovalCard
            key={item.key}
            item={item}
            t={t}
            hidden={item !== current}
            busy={busy}
            pending={pending?.itemKey === item.key ? (pending.choiceKey ?? "") : undefined}
            failure={failedKey === item.key ? failure : undefined}
            lastChoiceKey={lastChoices[item.key]}
            terminalAction={item.terminalOwned ? terminalAction : undefined}
            pager={pager}
            onCollapse={onDismiss ?? (() => setCollapsedWith(keys))}
            onChoose={(choice) => void run(item, choice.key, () => onChoose(item, choice))}
          />
        ) : (
          <QuestionCard
            key={item.key}
            embedded={embedded}
            item={item}
            t={t}
            locale={locale}
            hidden={item !== current}
            busy={busy}
            sending={pending?.itemKey === item.key}
            failure={failedKey === item.key ? failure : undefined}
            onClearFailure={() => {
              if (failedKey === item.key) setFailedKey(undefined);
            }}
            terminalAction={item.terminalOwned ? terminalAction : undefined}
            pager={pager}
            onCollapse={onDismiss ?? (() => setCollapsedWith(keys))}
            onAnswer={(answers, answerNotes) =>
              void run(item, undefined, () =>
                answerNotes ? onAnswer(item, answers, answerNotes) : onAnswer(item, answers),
              )
            }
          />
        ),
      )}
    </>
  );
}
