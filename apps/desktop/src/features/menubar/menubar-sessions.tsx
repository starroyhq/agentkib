import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Loader2, Square } from "lucide-react";
import { AgentMark, agentName } from "@agentkib/agent-identity";
import { sessionProviderDeclaration, type InteractionReply, type Live } from "@agentkib/web-client";
import {
  CompactApprovalCard,
  homeSessionCopy,
  interactionCardCopy,
  interactionKey,
  LoadingSkeleton,
  readStateCopy,
  sessionInteractionItems,
  terminalGoneAuthScope,
  userTodoCopy,
  useTerminalGoneInteractions,
  useShallowSupportGate,
  type ApprovalDockItem,
  type HomeListGroups,
  type HomeListNeed,
  type HomeListPlace,
  type HomeListResult,
} from "@agentkib/session-ui";
import { cn } from "cn";
import { Button } from "@agentkib/ui/button";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import type { HomeReplies } from "@/features/home/home-replies";
import { sessionReason } from "@/features/sessions/conversation/session-copy";
import {
  countActionableMenuBarTodos,
  MenuBarTodoItem,
  todoExpansionKey,
  type MenuBarTodosModel,
} from "./menubar-todos";

type Session = ConversationSessionSummary;
type Tone = "waiting" | "running" | "success" | "failed" | "neutral";

/** Max priority items (realtime approvals/questions + P13 todos) rendered before the overflow link. */
export const MAX_POPOVER_PRIORITY_ITEMS = 4;
/** Minimum priority slots reserved for realtime needsYou items whenever any exist. */
const MIN_RESERVED_NEEDS_YOU_SLOTS = 1;
/** Hard cap for unread results rendered in the popover (no long scroll list). */
export const MAX_POPOVER_REVIEW_ITEMS = 3;
/** Max running rows shown when the user expands the 1-line in-progress summary. */
export const MAX_POPOVER_RUNNING_PREVIEW = 3;

function isRealtimeNeed(need?: HomeListNeed): boolean {
  return need === "approval" || need === "question";
}

/**
 * Allocates the 4 priority slots between pinned P13 todos and needsYou items:
 * - No needsYou: todos take up to 4 slots.
 * - Any needsYou: reserve at least 1 slot at the bottom so todos take at most 3 slots
 *   (when todos < 3, needsYou fills the rest up to 4).
 * - Realtime protection: if the sliced needsYou items contain no approval/question while
 *   one exists later in needsYou (behind newer verify/delegation items), promote the first
 *   realtime item into the visible quota while keeping the remaining order and overflow.
 * - Draft protection: if an already-expanded todo falls past the todo cap (for example,
 *   todo #4 expanded during cold start before approvals arrive), keep #1, #2, and that
 *   expanded todo mounted so its draft selection is not lost.
 */
export function allocateMenuBarPriorityItems<
  T extends { id: string },
  N extends { need?: HomeListNeed },
>(
  todoEntries: readonly T[],
  needsYou: readonly N[],
  expanded?: string,
): { visibleTodos: T[]; visibleNeedsYou: N[]; overflowCount: number } {
  const maxTodoSlots =
    needsYou.length > 0
      ? Math.max(0, MAX_POPOVER_PRIORITY_ITEMS - MIN_RESERVED_NEEDS_YOU_SLOTS)
      : MAX_POPOVER_PRIORITY_ITEMS;

  let visibleTodos: T[];
  if (todoEntries.length <= maxTodoSlots) {
    visibleTodos = todoEntries.slice();
  } else {
    const expandedTodoIndex = expanded
      ? todoEntries.findIndex((entry) => todoExpansionKey(entry.id) === expanded)
      : -1;
    if (maxTodoSlots >= 1 && expandedTodoIndex >= maxTodoSlots) {
      visibleTodos = [...todoEntries.slice(0, maxTodoSlots - 1), todoEntries[expandedTodoIndex]!];
    } else {
      visibleTodos = todoEntries.slice(0, maxTodoSlots);
    }
  }

  const remainingSlots = Math.max(0, MAX_POPOVER_PRIORITY_ITEMS - visibleTodos.length);
  let visibleNeedsYou = needsYou.slice(0, remainingSlots);
  if (remainingSlots > 0 && !visibleNeedsYou.some((item) => isRealtimeNeed(item.need))) {
    const firstRealtimeIndex = needsYou.findIndex((item) => isRealtimeNeed(item.need));
    if (firstRealtimeIndex >= remainingSlots) {
      visibleNeedsYou = [
        ...visibleNeedsYou.slice(0, remainingSlots - 1),
        needsYou[firstRealtimeIndex]!,
      ];
    }
  }
  const overflowCount =
    todoEntries.length + needsYou.length - visibleTodos.length - visibleNeedsYou.length;
  return { visibleTodos, visibleNeedsYou, overflowCount };
}

const TONES: Record<Tone, string> = {
  waiting: "text-[var(--mb-waiting)]",
  running: "text-[var(--mb-running)]",
  success: "text-[var(--mb-success)]",
  failed: "text-[var(--mb-danger)]",
  neutral: "text-[var(--mb-ink-muted)]",
};
const RESULT_TONES: Record<HomeListResult, Tone> = {
  completed: "success",
  failed: "failed",
  cancelled: "neutral",
  ended: "neutral",
  unread: "running",
};
const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

export interface MenuBarRowText {
  title: string;
  workspace?: string;
  /** When the session last changed, such as "12 minutes ago". */
  time?: string;
}

/**
 * Keeps lead sessions, standalone regular sessions, and failed sessions' unread results;
 * drops ordinary completed/non-failed Worker sessions managed under a lead (P24 #5 / D26 §1).
 */
export function filterMenuBarReview<S extends Session>(
  review: readonly { session: S; result: HomeListResult }[],
): { session: S; result: HomeListResult }[] {
  return review.filter(
    ({ session, result }) => session.orchestration?.role !== "worker" || result === "failed",
  );
}

/** Counts running sessions and lead/worker breakdown for the collapsed 1-line summary. */
export function summarizeMenuBarRunning<S extends Session>(running: readonly { session: S }[]) {
  let leads = 0;
  let workers = 0;
  for (const { session } of running) {
    if (session.orchestration?.role === "lead") leads += 1;
    else if (session.orchestration?.role === "worker") workers += 1;
  }
  return {
    total: running.length,
    leads,
    workers,
    hasBreakdown: leads > 0 && workers > 0,
  };
}

/**
 * The slimmed popover session list (P24 Option 1 + D26):
 * 1) Needs you · To-dos (realtime approvals/questions merged with active P13 user todos)
 * 2) In progress (collapsed to 1 compact summary row; click expands up to 3 rows; 0px when idle)
 * 3) Review (filtered to exclude ordinary completed Workers, capped at 3 rows; 0px when empty)
 */
export function MenuBarSessions({
  groups,
  todos,
  describe,
  replies,
  workspacePath,
  expanded,
  runningExpanded: controlledRunningExpanded,
  onToggleRunning,
  onExpand,
  onOpen,
  onOpenHome,
}: {
  groups: HomeListGroups<Session>;
  /** Active P13 user todos merged into the top priority section. */
  todos?: MenuBarTodosModel;
  describe: (session: Session) => MenuBarRowText;
  /** Answers and stops from the popover; without it every row opens its session. */
  replies?: HomeReplies;
  workspacePath: (session: Session) => string | undefined;
  /** The approval row or inline todo currently open as a card. */
  expanded?: string;
  /** Whether the 1-line in-progress summary is expanded inline (up to 3 rows). */
  runningExpanded?: boolean;
  onToggleRunning?: () => void;
  onExpand: (id: string | undefined) => void;
  onOpen: (session: Session) => void;
  onOpenHome?: () => void;
}) {
  const { locale, tr, formatRelativeTime } = useI18n();
  const [uncontrolledRunningExpanded, setUncontrolledRunningExpanded] = useState(false);
  const runningExpanded = controlledRunningExpanded ?? uncontrolledRunningExpanded;
  const toggleRunning =
    onToggleRunning ?? (() => setUncontrolledRunningExpanded((current) => !current));

  const t = homeSessionCopy(locale);
  const read = readStateCopy(locale);
  const card = interactionCardCopy(locale);
  const needLabels: Record<HomeListNeed, string> = {
    approval: card.waitingApproval,
    question: card.waitingAnswer,
    delegation: t.delegationPaused,
  };
  const resultLabels: Record<HomeListResult, string> = {
    completed: read.completed,
    failed: read.failed,
    cancelled: read.cancelled,
    ended: read.ended,
    unread: read.manualUnread,
  };
  const placeLabel = (place: HomeListPlace, session: Session): string | undefined =>
    place === "terminal"
      ? tr("menubar.placeTerminal")
      : place === "external"
        ? agentName(session.agent)
        : undefined;

  const todoCopy = userTodoCopy(locale);
  const todoEntries = todos?.entries ?? [];
  const hasNeedsYou = groups.needsYou.length > 0;
  const hasTodos = todoEntries.length > 0;
  const priorityRowCount = groups.needsYou.length + todoEntries.length;
  const priorityBadgeCount = groups.needsYou.length + countActionableMenuBarTodos(todoEntries);
  const priorityTitle =
    hasNeedsYou && hasTodos
      ? tr("menubar.needsYouWithTodos")
      : hasTodos
        ? todoCopy.groupTitle
        : t.needsYou;
  const {
    visibleTodos,
    visibleNeedsYou,
    overflowCount: overflowPriorityCount,
  } = allocateMenuBarPriorityItems(todoEntries, groups.needsYou, expanded);
  const runningSummary = summarizeMenuBarRunning(groups.running);
  const visibleRunning = groups.running.slice(0, MAX_POPOVER_RUNNING_PREVIEW);
  const filteredReview = filterMenuBarReview(groups.review);
  const visibleReview = filteredReview.slice(0, MAX_POPOVER_REVIEW_ITEMS);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2 px-3 pb-2 pt-0.5">
      {priorityRowCount > 0 && (
        <Group title={priorityTitle} count={priorityBadgeCount} badgeTone="waiting">
          <ul className="grid gap-1.5">
            {todos &&
              visibleTodos.map((todo) => (
                <li key={todoExpansionKey(todo.id)}>
                  <MenuBarTodoItem
                    todo={todo}
                    model={todos}
                    expanded={expanded === todoExpansionKey(todo.id)}
                    onExpand={onExpand}
                  />
                </li>
              ))}
            {visibleNeedsYou.map(({ session, need }) => {
              const text = describe(session);
              const open = need === "approval" && !!replies && expanded === session.id;
              const row = (
                <Row
                  session={session}
                  title={text.title}
                  meta={text.workspace}
                  status={needLabels[need]}
                  tone="waiting"
                  trailing={<Chevron open={open} />}
                  expanded={need === "approval" && replies ? open : undefined}
                  onClick={() =>
                    need === "approval" && replies
                      ? onExpand(open ? undefined : session.id)
                      : onOpen(session)
                  }
                />
              );
              return (
                <li key={session.id}>
                  <div className="menubar-tile overflow-hidden">
                    {row}
                    {open && replies && (
                      <div className="border-t border-[var(--mb-divider)] px-2.5 pb-2 pt-1.5">
                        <MenuBarApproval
                          session={session}
                          workspacePath={workspacePath(session)}
                          replies={replies}
                          onMore={() => onOpen(session)}
                          onClose={() => onExpand(undefined)}
                        />
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {overflowPriorityCount > 0 && (
            <Button
              variant="bare"
              size="content"
              className={cn(
                "menubar-tile-button flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs font-medium text-[var(--mb-ink-muted)] hover:text-[var(--mb-ink)]",
                focusRing,
              )}
              onClick={() => onOpenHome?.()}
            >
              <span className="truncate">
                {tr("menubar.priorityOverflow", { count: overflowPriorityCount })}
              </span>
              <Chevron />
            </Button>
          )}
        </Group>
      )}

      {runningSummary.total > 0 && (
        <section aria-label={t.inProgress} className="grid">
          <div className="menubar-tile overflow-hidden">
            <Button
              variant="bare"
              size="content"
              aria-expanded={runningExpanded}
              className={cn(
                "menubar-row-button flex w-full items-center gap-2.5 px-3 py-2 text-left",
                focusRing,
              )}
              onClick={toggleRunning}
            >
              <Loader2
                aria-hidden="true"
                className="size-4 shrink-0 animate-spin text-[var(--mb-running)] motion-reduce:animate-none"
              />
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                <span>{tr("menubar.runningSummary", { count: runningSummary.total })}</span>
                {runningSummary.hasBreakdown && (
                  <span className="ml-1.5 text-xs font-normal text-[var(--mb-ink-muted)]">
                    ·{" "}
                    {tr("menubar.runningBreakdown", {
                      leads: runningSummary.leads,
                      workers: runningSummary.workers,
                    })}
                  </span>
                )}
              </span>
              <Chevron open={runningExpanded} />
            </Button>
            {runningExpanded && (
              <ul className="divide-y divide-[var(--mb-divider)] border-t border-[var(--mb-divider)]">
                {visibleRunning.map(({ session, place, startedAt }) => {
                  const text = describe(session);
                  const timestamp = startedAt ?? session.updated_at;
                  const time = timestamp ? formatRelativeTime(timestamp) : text.time;
                  return (
                    <li key={session.id}>
                      <RunningRow
                        session={session}
                        text={text}
                        status={placeLabel(place, session)}
                        time={time}
                        stoppable={!!replies && place !== "external"}
                        replies={replies}
                        onOpen={onOpen}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}

      {filteredReview.length > 0 && (
        <Group title={read.pending} count={filteredReview.length} badgeTone="success">
          <ul className="menubar-tile divide-y divide-[var(--mb-divider)] overflow-hidden">
            {visibleReview.map(({ session, result }) => {
              const text = describe(session);
              return (
                <li key={session.id}>
                  <Row
                    session={session}
                    title={text.title}
                    meta={text.workspace}
                    status={resultLabels[result]}
                    tone={RESULT_TONES[result]}
                    after={session.updated_at ? formatRelativeTime(session.updated_at) : undefined}
                    trailing={<Chevron />}
                    onClick={() => onOpen(session)}
                  />
                </li>
              );
            })}
          </ul>
        </Group>
      )}
      {[
        { title: t.verifyResult, sessions: groups.unconfirmed },
        { title: t.approvalUnavailable, sessions: groups.approvalUnavailable },
      ]
        .filter(({ sessions }) => sessions.length)
        .map(({ title, sessions }) => (
          <Group key={title} title={title}>
            <ul className="menubar-tile divide-y divide-[var(--mb-divider)] overflow-hidden">
              {sessions.slice(0, MAX_POPOVER_REVIEW_ITEMS).map((session) => {
                const text = describe(session);
                return (
                  <li key={session.id}>
                    <Row
                      session={session}
                      title={text.title}
                      meta={text.workspace}
                      after={text.time}
                      tone="neutral"
                      trailing={<Chevron />}
                      onClick={() => onOpen(session)}
                    />
                  </li>
                );
              })}
            </ul>
          </Group>
        ))}
    </div>
  );
}

function Group({
  title,
  count,
  badgeTone,
  children,
}: {
  title: string;
  count?: number;
  badgeTone?: "waiting" | "success";
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="grid gap-1.5">
      <h2 className="flex items-center justify-between gap-2 px-0.5 text-xs font-semibold text-[var(--mb-ink)]">
        <span>{title}</span>
        {count !== undefined && count > 0 && (
          <span
            className={cn(
              "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums leading-none",
              badgeTone === "waiting" ? "menubar-badge-waiting" : "menubar-badge-success",
            )}
          >
            {count}
          </span>
        )}
      </h2>
      {children}
    </section>
  );
}

function Chevron({ open = false }: { open?: boolean }) {
  return (
    <ChevronRight
      aria-hidden="true"
      className={cn(
        "size-4 shrink-0 text-[var(--mb-ink-muted)] transition-transform",
        open && "rotate-90",
      )}
    />
  );
}

function Row({
  session,
  title,
  meta,
  status,
  tone,
  after,
  trailing,
  expanded,
  onClick,
}: {
  session: Session;
  title: string;
  meta?: string;
  status?: string;
  tone: Tone;
  /** Said after the status, such as the time. */
  after?: string;
  trailing?: ReactNode;
  expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="bare"
      size="content"
      aria-expanded={expanded}
      className={cn(
        "menubar-row-button grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 px-2.5 py-1.5 text-left",
        focusRing,
      )}
      onClick={onClick}
    >
      <AgentTile agent={session.agent} />
      <span className="grid min-w-0 gap-0.5">
        <strong className="truncate text-[13px] font-medium leading-4.5">{title}</strong>
        <span className="truncate text-xs leading-4 text-[var(--mb-ink-muted)]">
          {status ? (
            <>
              {meta && `${meta} · `}
              <span className={TONES[tone]}>
                {status}
                {after && ` · ${after}`}
              </span>
            </>
          ) : (
            [meta, after].filter(Boolean).join(" · ")
          )}
        </span>
      </span>
      {trailing}
    </Button>
  );
}

function AgentTile({ agent }: { agent: Session["agent"] }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-8 place-items-center rounded-[9px] border border-[var(--mb-tile-border)] bg-[var(--mb-pill-bg)]"
    >
      <AgentMark agent={agent} size={18} />
    </span>
  );
}

/** A running turn inside the expanded summary; "Stop" shows when the row is hovered or focused. */
function RunningRow({
  session,
  text,
  status,
  time,
  stoppable,
  replies,
  onOpen,
}: {
  session: Session;
  text: MenuBarRowText;
  status?: string;
  time?: string;
  stoppable: boolean;
  replies?: HomeReplies;
  onOpen: (session: Session) => void;
}) {
  const { locale, tr } = useI18n();
  const shallowGate = useShallowSupportGate(replies?.client, session.id, session.agent);
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState<string>();
  const stop = async () => {
    if (!replies || stopping || shallowGate.blocked) return;
    setStopping(true);
    setFailure(undefined);
    try {
      const result = await replies.stop(session);
      if (result.status === "accepted" || result.status === "unknown") return;
      if (result.status === "not-dispatched") {
        const reason = sessionReason(locale, result.reason.replaceAll("_", "-"));
        setFailure(reason.technical ? tr("menubar.stopFailed") : reason.text);
      } else
        setFailure(
          result.status === "gone" ? tr("menubar.stopElsewhere") : tr("menubar.stopFailed"),
        );
      setStopping(false);
    } catch {
      setFailure(tr("menubar.stopFailed"));
      setStopping(false);
    }
  };
  return (
    <div className="group relative">
      <Row
        session={session}
        title={text.title}
        meta={text.workspace}
        status={status}
        tone="running"
        after={time}
        // Room for "Stop" only while it shows, so the time is not cut short otherwise.
        trailing={
          stoppable ? (
            <span className="w-0 group-focus-within:w-[4.5rem] group-hover:w-[4.5rem]" />
          ) : (
            <span />
          )
        }
        onClick={() => onOpen(session)}
      />
      {stoppable && !shallowGate.blocked && (
        <Button
          variant="bare"
          size="content"
          disabled={stopping}
          className={cn(
            "menubar-pill absolute right-2 top-1/2 inline-flex h-7 -translate-y-1/2 items-center gap-1.5 rounded-full px-2.5 font-medium opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-100",
            focusRing,
          )}
          onClick={() => void stop()}
        >
          {stopping ? (
            <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          ) : (
            <Square aria-hidden="true" className="size-2.5" />
          )}
          <span className="text-xs">{tr("menubar.stop")}</span>
        </Button>
      )}
      {failure && (
        <p role="alert" className="px-2.5 pb-1.5 pl-[52px] text-xs text-[var(--mb-danger-fg)]">
          {failure}
        </p>
      )}
    </div>
  );
}

/**
 * The first waiting approval of a session as the compact card, read fresh and answered through
 * the same checks as the session view. Once nothing waits the card folds; an unknown outcome
 * folds it too, and the row then asks the person to verify the result.
 */
function MenuBarApproval({
  session,
  workspacePath,
  replies,
  onMore,
  onClose,
}: {
  session: Session;
  workspacePath?: string;
  replies: HomeReplies;
  onMore: () => void;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const copy = homeSessionCopy(locale);
  const card = interactionCardCopy(locale);
  const [live, setLive] = useState<Live>();
  const [state, setState] = useState<"loading" | "ready" | "gone" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ key: string; text: string }>();
  const { client, access } = replies;
  const shallowGate = useShallowSupportGate(client, session.id, session.agent);
  useEffect(() => {
    const controller = new AbortController();
    client.live(session.id, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setLive(value);
        setState(value.approvals.length ? "ready" : "gone");
      },
      () => {
        if (!controller.signal.aborted) setState("failed");
      },
    );
    return () => controller.abort();
  }, [client, session.id]);
  // Read again after a decision, to see whether anything else waits.
  const load = useCallback(async () => {
    try {
      const value = await client.live(session.id);
      setLive(value);
      setState(value.approvals.length ? "ready" : "gone");
      return value;
    } catch {
      setState("failed");
      return undefined;
    }
  }, [client, session.id]);

  const built =
    live && access
      ? sessionInteractionItems(live, access, {
          locale,
          sessionId: session.id,
          agent: agentName(session.agent),
          workspacePath,
          connection: sessionProviderDeclaration(session.agent)?.connection?.kind,
          actionQueue: true,
          canStop: false,
          ready: !busy && !shallowGate.blocked,
          uncertain: false,
        })
      : undefined;
  const approvalItems = built
    ? built.items.filter((entry): entry is ApprovalDockItem => entry.kind === "approval")
    : [];
  const terminalGone = useTerminalGoneInteractions(approvalItems, {
    store: replies.terminalGone,
    authScope: terminalGoneAuthScope(client.origin, access),
    sessionId: session.id,
    onEmpty: ({ deferredAnswered }) => {
      if (deferredAnswered) replies.markAnswered(session.id);
      onClose();
    },
  });

  if (state === "loading" || (state === "ready" && !access))
    return <LoadingSkeleton label={copy.loadingRequest} />;
  if (!terminalGone.items.length) {
    if (terminalGone.closedAfterExpiry) return null;
    if (state !== "ready" || !live || !access || terminalGone.lastStale) {
      return (
        <p role="status" className="text-xs text-[var(--mb-ink-muted)]">
          {state === "failed"
            ? copy.readFailed
            : terminalGone.lastStale === "handled-elsewhere"
              ? copy.requestHandledElsewhere
              : copy.requestGone}
        </p>
      );
    }
    return null;
  }
  if (!built) return null;
  const { approvals } = built;
  const item =
    terminalGone.items.find((entry) => entry.key === terminalGone.focusKey) ??
    terminalGone.items[0];
  if (!item) return null;
  const send = async (target: ApprovalDockItem, reply: InteractionReply) => {
    if (terminalGone.isGone(target.key)) return false;
    setBusy(true);
    setFailure(undefined);
    try {
      const result = await replies.reply(session, reply);
      if (result.status === "accepted") {
        const next = await load();
        const remaining = (next?.approvals ?? [])
          .map((approval) => interactionKey(approval))
          .filter((key) => !terminalGone.isGone(key));
        if (!remaining.length) {
          if (terminalGone.isActiveGone()) {
            terminalGone.deferAnswered();
          } else {
            replies.markAnswered(session.id);
            onClose();
          }
        }
        return true;
      }
      if (result.status === "unknown") {
        onClose();
        return false;
      }
      if (result.status === "gone") {
        terminalGone.markGone(target, result.stale ?? "expired");
        await load();
        return true;
      }
      const reason =
        result.status === "not-dispatched"
          ? sessionReason(locale, result.reason.replaceAll("_", "-"))
          : undefined;
      setFailure({
        key: target.key,
        text: reason && !reason.technical ? reason.text : card.sendFailed,
      });
      return false;
    } catch {
      setFailure({ key: target.key, text: card.sendFailed });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <CompactApprovalCard
      locale={locale}
      item={item}
      busy={busy}
      failure={failure?.key === item.key ? failure.text : undefined}
      onMore={onMore}
      onChoose={(choice) => {
        const approval = approvals.get(item.key);
        if (!approval) return false;
        if (choice.nativeDecision !== undefined)
          return send(item, {
            kind: "approve",
            approval,
            nativeDecision: choice.nativeDecision,
          });
        return choice.decision === undefined
          ? false
          : send(item, { kind: "approve", approval, decision: choice.decision });
      }}
    />
  );
}
