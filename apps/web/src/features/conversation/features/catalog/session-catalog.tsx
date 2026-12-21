import {
  catalogIncompletePhrase,
  IconAction,
  LoadingSkeleton,
  PendingReviewLane,
  ProjectSessionOverflow,
  presentCatalogSourceReason,
  reasonCodeActionLabel,
  observeWindowedSessionRows,
  restoreSessionScrollAnchor,
  sessionScrollPosition,
  WindowedSessionRows,
  useDirectoryFocusedSession,
  sessionContinuationListState,
  SessionContinuationDot,
  SessionPinnedMark,
  interactionCopy,
  sessionGroupActivity,
  SessionGroupActivity,
  catalogCopyForSurface,
  type ReasonCodeActionKind,
} from "@agentkib/session-ui";
import { OrchestrationIcon, orchestrationText, toggleLeadWorkersLabel } from "@agentkib/session-ui";
import { WorktreeMark, worktreeCopy, worktreeLabel } from "@agentkib/session-ui";
import { Collapsible } from "@base-ui/react/collapsible";
import { NativeSelect } from "@agentkib/ui/native-select";
import { Input } from "@agentkib/ui/input";
import { Button } from "@agentkib/ui/button";
import { useId, useState, useRef, useLayoutEffect, type ReactNode } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  GitBranch,
  Info,
  ListFilter,
  Search,
  Split,
} from "lucide-react";
import { AgentMark, agentName } from "@agentkib/agent-identity";
import {
  displaySessionTitle,
  filterSessions,
  groupSessions,
  groupWorkersUnderLeads,
  hasCatalogRowsAwaitingRefresh,
  isSessionListed,
  partitionProjectSessions,
  sortSessions,
} from "@agentkib/session-catalog";
import {
  hasOnlyCatalogScanProgress,
  type ConversationCatalogSourceIssue,
  type ConversationSessionSummary,
  type ConversationWorkspaceSummary,
  type IncompleteSessionSource,
} from "@agentkib/web-client";
import { dictionaries, type Locale } from "../../i18n";

export type CatalogStatus = "loading" | "ready" | "error";

const expandedByCatalog = new WeakMap<object, ReadonlySet<string>>();
const localCatalog = {};
const noExpandedProjects: ReadonlySet<string> = new Set();

const WEB_COLLAPSED_LEADS_STORAGE_KEY = "agentkib.web.collapsed-leads";

function readCollapsedLeads(): Record<string, boolean> {
  try {
    const raw = localStorage?.getItem(WEB_COLLAPSED_LEADS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([id, value]) =>
        typeof value === "boolean" && value ? [[id, true]] : [],
      ),
    );
  } catch {
    return {};
  }
}

function writeCollapsedLeads(next: Record<string, boolean>) {
  try {
    const active = Object.fromEntries(Object.entries(next).filter(([, value]) => value));
    localStorage?.setItem(WEB_COLLAPSED_LEADS_STORAGE_KEY, JSON.stringify(active));
  } catch {
    // Persisting collapsed lead groups is best-effort in restricted browsers.
  }
}
export function SessionCatalog({
  sessions,
  workspaces,
  selected,
  onSelect,
  historySearch,
  onRetry,
  locale = "zh-CN",
  indexEnabled = true,
  pendingSessions = {},
  status = "ready",
  complete,
  incompleteSources,
  sourceIssues,
  rowMenu,
  execution = false,
  onExecutionChange,
  readContext,
  reviewLane = true,
  onAgentFilterChange,
}: {
  readContext?: object;
  /** The unread results above the directory; off where the page beside it already lists them. */
  reviewLane?: boolean;
  sessions: ConversationSessionSummary[];
  workspaces?: ConversationWorkspaceSummary[];
  selected: string;
  onSelect: (id: string) => void;
  onAgentFilterChange?: (agent: string) => void;
  historySearch?: ReactNode;
  onRetry?: () => void;
  locale?: Locale;
  indexEnabled?: boolean;
  pendingSessions?: Record<string, boolean>;
  status?: CatalogStatus;
  complete?: boolean;
  incompleteSources?: IncompleteSessionSource[];
  sourceIssues?: ConversationCatalogSourceIssue[];
  /** Per-row management (rename, archive, delete); rendered beside the row, never inside it. */
  rowMenu?: (session: ConversationSessionSummary) => ReactNode;
  /** Also list program-started sessions; the option shows only with a change handler. */
  execution?: boolean;
  onExecutionChange?: (execution: boolean) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const t = dictionaries[locale],
    c = catalogCopyForSurface(locale, "web");
  const [query, setQuery] = useState("");
  const [agentChoice, setAgent] = useState("all");
  const [filter, setFilter] = useState<"current" | "archived" | "metadata" | "all">("current");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsId = useId();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const catalog = readContext ?? localCatalog;
  const [expansion, setExpansion] = useState(() => ({
    catalog,
    ids: expandedByCatalog.get(catalog) ?? noExpandedProjects,
  }));
  const expandedProjects =
    expansion.catalog === catalog
      ? expansion.ids
      : (expandedByCatalog.get(catalog) ?? noExpandedProjects);
  const toggleProjectSessions = (id: string) => {
    const next = new Set(expandedByCatalog.get(catalog));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expandedByCatalog.set(catalog, next);
    setExpansion({ catalog, ids: next });
  };
  const { focused, ...focusEvents } = useDirectoryFocusedSession();
  const [collapsedLeads, setCollapsedLeads] = useState<Record<string, boolean>>(() =>
    readCollapsedLeads(),
  );
  const toggleLeadWorkers = (leadId: string) =>
    setCollapsedLeads((current) => {
      const next = { ...current, [leadId]: !current[leadId] };
      writeCollapsedLeads(next);
      return next;
    });
  const w = worktreeCopy[locale];
  const visibleSessions = sessions.filter((s) => isSessionListed(s, { execution }));
  const visibleSessionsById = new Map(visibleSessions.map((session) => [session.id, session]));
  const agents = [...new Set(visibleSessions.map((s) => s.agent))];
  const agent =
    agents.length >= 2 && agents.some((item) => item === agentChoice) ? agentChoice : "all";
  if (agentChoice !== agent && status === "ready" && complete !== false) setAgent(agent);
  const filtered = filterSessions(
    sessions,
    workspaces ?? [],
    { query, agent, filter, execution },
    t.untitled,
  );
  const searching = !!query.trim();
  const groups = groupSessions(filtered, workspaces ?? [], { execution }).map((group) => {
    const entries = groupWorkersUnderLeads(group.sessions);
    const { visible, hidden, hasOverflow } = partitionProjectSessions(entries, [selected], focused);
    const showAll = expandedProjects.has(group.id);
    return {
      group,
      visible: searching || showAll ? entries : visible,
      hidden,
      hasOverflow,
      showAll,
      open: searching || !collapsed[group.id],
    };
  });
  const windowed =
    groups.reduce((length, { visible, open }) => {
      if (!open) return length;
      return length + visible.reduce((count, { workers }) => count + 1 + workers.length, 0);
    }, 0) > 96;
  const position = useRef<ReturnType<typeof sessionScrollPosition> | undefined>(undefined);
  const positionScope = JSON.stringify([agent, filter, query, execution]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    restoreSessionScrollAnchor(element, position.current, positionScope);
    position.current = sessionScrollPosition(element, positionScope);
  });
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    return observeWindowedSessionRows(element, () => {
      position.current = sessionScrollPosition(element, positionScope);
    });
  }, [positionScope]);
  const catalogIssueItems = (() => {
    const items: Array<{ key: string; phrase: string; action: ReasonCodeActionKind }> = [];
    const seen = new Set<string>();
    for (const issue of sourceIssues ?? []) {
      if (agent !== "all" && agent !== issue.agent) continue;
      for (const reason of issue.reasons) {
        const presented = presentCatalogSourceReason(reason, locale);
        if (!presented || seen.has(presented.phrase)) continue;
        seen.add(presented.phrase);
        items.push({
          key: `${issue.agent}:${reason}`,
          phrase: presented.phrase,
          action: presented.action,
        });
      }
    }
    return items;
  })();
  const incompleteWithoutIssues =
    status === "ready" &&
    complete === false &&
    !hasOnlyCatalogScanProgress(incompleteSources) &&
    !catalogIssueItems.length;
  const catalogNoticeAction: ReasonCodeActionKind = incompleteWithoutIssues
    ? "refresh"
    : catalogIssueItems.some((item) => item.action === "retry")
      ? "retry"
      : catalogIssueItems.some((item) => item.action === "refresh")
        ? "refresh"
        : "none";
  const catalogNoticeActionLabel = reasonCodeActionLabel(catalogNoticeAction, locale);
  return (
    <>
      <header className="flex items-center justify-between gap-2 px-4 pb-2 pt-6 md:pt-4">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold">{t.sessions}</h1>
          <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">
            {sessions.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {historySearch}
          <IconAction
            label={c.options}
            render={
              <Button
                type="button"
                variant={optionsOpen ? "secondary" : "ghost"}
                size="icon"
                className="size-11 p-0"
                aria-expanded={optionsOpen}
                aria-controls={optionsId}
                onClick={() => setOptionsOpen((open) => !open)}
              />
            }
          >
            <ListFilter className="size-4" aria-hidden="true" />
          </IconAction>
        </div>
      </header>
      <label className="relative mx-4 mb-3 flex items-center text-muted-foreground [&>svg]:pointer-events-none [&>svg]:absolute [&>svg]:left-3 [&>input]:bg-background [&>input]:pl-9">
        <Search size={16} />
        <Input
          aria-label={t.search}
          placeholder={t.search}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div
        id={optionsId}
        hidden={!optionsOpen}
        className="mx-4 mb-3 space-y-2 border-b pb-3 text-xs text-muted-foreground [&>label]:flex [&>label]:items-center [&>label]:justify-between [&>label]:gap-2 [&_select]:max-w-40 [&_select]:text-xs"
      >
        {agents.length >= 2 && (
          <label>
            {c.agent}
            <NativeSelect
              value={agent}
              onChange={(event) => {
                setAgent(event.target.value);
                onAgentFilterChange?.(event.target.value);
              }}
            >
              <option value="all">{c.allAgents}</option>
              {agents.map((a) => (
                <option key={a} value={a}>
                  {agentName(a)}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <label>
          {c.records}
          <NativeSelect value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
            {(["current", "archived", "metadata", "all"] as const).map((f) => (
              <option key={f} value={f}>
                {c[f]}
              </option>
            ))}
          </NativeSelect>
        </label>
        {onExecutionChange && (
          <label>
            {w.showExecution}
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={execution}
              onChange={(e) => onExecutionChange(e.target.checked)}
            />
          </label>
        )}
      </div>
      <div
        ref={viewport}
        data-windowed-session-viewport
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pb-4"
        style={{ overflowAnchor: "none" }}
        {...focusEvents}
        onScroll={(event) => {
          if (event.target === event.currentTarget)
            position.current = sessionScrollPosition(event.currentTarget, positionScope);
        }}
      >
        {reviewLane && (
          <PendingReviewLane
            sessions={filtered}
            locale={locale}
            onSelect={onSelect}
            context={readContext}
            viewport={viewport}
          />
        )}
        {!indexEnabled ? (
          <p>{t.indexDisabled}</p>
        ) : status === "loading" ? (
          <LoadingSkeleton label={t.loading} rows={5} className="py-1" />
        ) : status === "error" ? (
          onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              {c.retry}
            </Button>
          )
        ) : !workspaces ? (
          <p role="status">{c.missing}</p>
        ) : (
          <>
            {(catalogIssueItems.length > 0 || incompleteWithoutIssues) && (
              <div
                role="status"
                data-catalog-source-issues="true"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              >
                <span className="min-w-0 flex-1">
                  {incompleteWithoutIssues
                    ? catalogIncompletePhrase(locale)
                    : catalogIssueItems.map((item) => item.phrase).join(" · ")}
                </span>
                {catalogNoticeActionLabel && onRetry && (
                  <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                    {catalogNoticeActionLabel}
                  </Button>
                )}
              </div>
            )}
            {groups.map(({ group, visible, hidden, hasOverflow, showAll, open }) => {
              const { sessions: rows, label } = group;
              const refreshLabel =
                status === "ready" &&
                complete === false &&
                hasCatalogRowsAwaitingRefresh(rows, incompleteSources)
                  ? c.catalogNotUpdated
                  : "";
              const activeTopLevel = visible.find(
                ({ session, workers }) =>
                  session.id === selected || workers.some(({ id }) => id === selected),
              )?.session.id;
              const overflowActivity =
                hidden.length && !searching && !showAll
                  ? sessionGroupActivity(
                      hidden.flatMap(({ session, workers }) => [session, ...workers]),
                      locale,
                      (session) => pendingSessions[session.id],
                    )
                  : undefined;
              const worktrees = group.worktrees.length
                ? `${w.count(group.worktrees.length)}: ${group.worktrees.join(", ")}`
                : "";
              // What runs and what waits stays in the heading while the group is folded.
              const activity = sessionGroupActivity(rows, locale);
              return (
                <section key={group.id} className="space-y-1" aria-label={label}>
                  <div
                    className="relative flex items-center"
                    data-directory-anchor={`workspace:${group.id}`}
                  >
                    <Button
                      variant="ghost"
                      className="h-auto min-h-11 min-w-11 flex-1 justify-start gap-2 px-2 text-xs text-muted-foreground [&>strong]:min-w-0 [&>strong]:truncate [&>strong]:text-left [&>strong]:font-medium [&>small]:text-[11px]"
                      aria-expanded={open}
                      title={[group.path, group.worktree ? w.group : "", worktrees]
                        .filter(Boolean)
                        .join("\n")}
                      aria-label={[
                        label,
                        group.worktree ? w.group : "",
                        worktrees,
                        refreshLabel,
                        activity.label,
                        rows.length,
                      ]
                        .filter((part) => part !== "")
                        .join(" · ")}
                      onClick={() => {
                        if (!query.trim())
                          setCollapsed((v) => ({ ...v, [group.id]: !v[group.id] }));
                      }}
                    >
                      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      {open ? <FolderOpen size={16} /> : <Folder size={16} />}
                      <strong>{label}</strong>
                      {group.worktree && (
                        <Split size={12} className="shrink-0" aria-hidden="true" />
                      )}
                      {group.worktrees.length > 0 && (
                        <span className="shrink-0 truncate text-[11px]" aria-hidden="true">
                          · {w.count(group.worktrees.length)}
                        </span>
                      )}
                      {refreshLabel && <small className="shrink-0">{refreshLabel}</small>}
                      <SessionGroupActivity {...activity} className="ml-auto" />
                      <small className={activity.label ? undefined : "ml-auto"}>
                        {rows.length}
                      </small>
                    </Button>
                    <details className="shrink-0 text-muted-foreground [&>summary]:cursor-pointer [&>summary]:list-none [&>summary]:grid [&>summary]:size-11 [&>summary]:place-items-center [&>summary]:rounded-md [&>span]:absolute [&>span]:inset-x-0 [&>span]:top-full [&>span]:z-10 [&>span]:rounded-lg [&>span]:border [&>span]:bg-popover [&>span]:p-3 [&>span]:text-xs [&>span]:break-all [&>span]:shadow-md">
                      <summary aria-label={`${label} · ${c.path}`} title={c.path}>
                        <Info size={14} />
                      </summary>
                      <span>{group.path}</span>
                    </details>
                  </div>
                  {open && (
                    <WindowedSessionRows
                      id={`${optionsId}-sessions-${group.id}`}
                      items={visible}
                      rowKey={({ session }) => session.id}
                      estimate={({ session, workers }) =>
                        44 +
                        (searching ||
                        workers.some((worker) => worker.id === selected || worker.id === focused) ||
                        !collapsedLeads[session.id]
                          ? workers.length * 48
                          : 0)
                      }
                      viewport={viewport}
                      enabled={windowed}
                      revealKey={activeTopLevel}
                      listLabel={label}
                      render={({ session: topSession, workers }) => {
                        const renderCatalogRow = (
                          s: ConversationSessionSummary,
                          nested: boolean,
                          leadWorkersCount = 0,
                          workersOpen = true,
                          hiddenWorkerActivity?: ReturnType<typeof sessionGroupActivity>,
                        ) => {
                          const runtime = sessionContinuationListState(s, locale);
                          const pending = pendingSessions[s.id] && !runtime?.waiting;
                          const pendingLabel = pending
                            ? interactionCopy[locale].pending
                            : undefined;
                          const showRuntime = !nested || !pending;
                          const showRuntimeDot = showRuntime && (!nested || !runtime?.inlineLabel);
                          const title = displaySessionTitle(s.title, t.untitled);
                          const fork =
                            s.origin === "interactive" &&
                            s.forked_from_session_id &&
                            visibleSessionsById.has(s.forked_from_session_id);
                          const role = s.orchestration;
                          const lead =
                            role?.role === "worker"
                              ? visibleSessionsById.get(role.leadId)
                              : undefined;
                          const orchestration = role?.role === "lead" || lead ? role : undefined;
                          const delegation = orchestration
                            ? orchestrationText(
                                orchestration,
                                lead ? displaySessionTitle(lead.title, t.untitled) : null,
                                locale,
                              )
                            : "";
                          const leadPaused =
                            s.orchestration?.role === "lead" &&
                            s.orchestration.paused &&
                            !s.orchestration.recovering;
                          const description = `${agentName(s.agent)} · ${title}${s.availability !== "readable" ? ` · ${t.metadataOnly}` : ""}${s.archived ? ` · ${c.archived}` : ""}${fork ? ` · ${c.fork}` : ""}${s.origin === "execution" ? ` · ${w.execution}` : ""}${delegation ? ` · ${delegation}` : ""}${s.worktree ? ` · ${worktreeLabel(s.worktree, locale)}` : ""}`;
                          const statusLabels = [
                            runtime?.dot || runtime?.inlineLabel ? runtime.label : undefined,
                            nested ? pendingLabel : undefined,
                          ];
                          const toggleLabel = toggleLeadWorkersLabel(
                            leadWorkersCount,
                            workersOpen,
                            locale,
                          );
                          return (
                            <div
                              key={s.id}
                              className="group/session flex items-center gap-1"
                              data-session-menu-row
                              data-directory-anchor={`session:${s.id}`}
                              data-nested-worker={nested ? "true" : undefined}
                            >
                              <Button
                                variant="ghost"
                                className={`h-auto min-h-11 min-w-0 flex-1 justify-start gap-2.5 rounded-lg py-2.5 pr-3 text-left ${nested ? "pl-2.5" : "pl-3"} ${s.id === selected ? "selected bg-[var(--selection-bg,var(--accent))] text-[var(--selection-fg,var(--accent-foreground))] shadow-xs ring-1 ring-border" : "text-muted-foreground"}`}
                                aria-label={[description, ...statusLabels]
                                  .filter(Boolean)
                                  .join(" · ")}
                                title={description}
                                aria-current={s.id === selected ? "page" : undefined}
                                disabled={s.availability !== "readable"}
                                onClick={() => onSelect(s.id)}
                                aria-keyshortcuts={rowMenu ? "Shift+F10 ContextMenu" : undefined}
                              >
                                <AgentMark agent={s.agent} />
                                <span className="grid min-w-0 flex-1">
                                  <span className="truncate text-[13px] font-normal">{title}</span>
                                  {showRuntime && runtime?.inlineLabel && (
                                    <small className="whitespace-normal text-xs text-muted-foreground">
                                      {runtime.inlineLabel}
                                    </small>
                                  )}
                                </span>
                                {s.pinned === true && <SessionPinnedMark locale={locale} />}
                                {showRuntimeDot && runtime?.dot && (
                                  <SessionContinuationDot
                                    label={runtime.label}
                                    active={runtime.active}
                                    waiting={runtime.waiting}
                                    terminal={runtime.terminal}
                                    unread={runtime.unread}
                                  />
                                )}
                                {showRuntimeDot &&
                                  runtime &&
                                  !runtime.dot &&
                                  s.continuation?.reason === "codex-cli-version-too-old" && (
                                    <span className="shrink-0 text-xs text-muted-foreground">
                                      {runtime.label}
                                    </span>
                                  )}
                                {pendingLabel && (
                                  <span
                                    aria-label={pendingLabel}
                                    title={pendingLabel}
                                    className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
                                  />
                                )}
                                {s.origin === "execution" && (
                                  <Bot size={12} className="shrink-0" aria-hidden="true" />
                                )}
                                {orchestration && (
                                  <OrchestrationIcon
                                    role={orchestration.role}
                                    paused={leadPaused}
                                  />
                                )}
                                {s.worktree && (
                                  <WorktreeMark worktree={s.worktree} locale={locale} />
                                )}
                                {fork && <GitBranch size={14} aria-hidden="true" />}
                              </Button>
                              {leadWorkersCount > 0 && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  data-lead-workers-toggle={s.id}
                                  aria-expanded={workersOpen}
                                  aria-controls={
                                    workersOpen ? `${optionsId}-workers-${s.id}` : undefined
                                  }
                                  aria-label={toggleLabel}
                                  title={toggleLabel}
                                  onClick={() => toggleLeadWorkers(s.id)}
                                  className="h-8 shrink-0 gap-0.5 rounded-md px-1.5 text-[11px] tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground"
                                >
                                  {!workersOpen && hiddenWorkerActivity?.label && (
                                    <SessionContinuationDot
                                      label={hiddenWorkerActivity.label}
                                      active={
                                        hiddenWorkerActivity.running > 0 &&
                                        hiddenWorkerActivity.waiting === 0
                                      }
                                      waiting={hiddenWorkerActivity.waiting > 0}
                                    />
                                  )}
                                  <span>{leadWorkersCount}</span>
                                  {workersOpen ? (
                                    <ChevronDown size={12} aria-hidden="true" />
                                  ) : (
                                    <ChevronRight size={12} aria-hidden="true" />
                                  )}
                                </Button>
                              )}
                              {rowMenu?.(s)}
                            </div>
                          );
                        };

                        const keepWorker = workers.some(
                          (worker) => worker.id === selected || worker.id === focused,
                        );
                        const workersOpen =
                          searching || keepWorker || !collapsedLeads[topSession.id];
                        const workerActivity = workers.length
                          ? sessionGroupActivity(workers, locale)
                          : undefined;
                        return (
                          <Collapsible.Root
                            key={topSession.id}
                            open={workersOpen}
                            className="contents"
                          >
                            {renderCatalogRow(
                              topSession,
                              false,
                              workers.length,
                              workersOpen,
                              workerActivity,
                            )}
                            {workers.length > 0 && (
                              <Collapsible.Panel
                                id={`${optionsId}-workers-${topSession.id}`}
                                inert={!workersOpen}
                                aria-hidden={!workersOpen || undefined}
                                data-lead-workers-group={topSession.id}
                                className="ml-4 h-[var(--collapsible-panel-height)] space-y-1 overflow-hidden border-l border-border/70 pl-2 opacity-100 transition-[height,opacity] duration-[180ms] ease-out motion-reduce:transition-none data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0"
                              >
                                <WindowedSessionRows
                                  items={sortSessions(workers)}
                                  rowKey={(worker) => worker.id}
                                  estimate={48}
                                  viewport={viewport}
                                  enabled={windowed && workers.length > 24}
                                  revealKey={keepWorker ? selected : undefined}
                                  listLabel={toggleLeadWorkersLabel(workers.length, true, locale)}
                                  render={(worker) => renderCatalogRow(worker, true)}
                                />
                              </Collapsible.Panel>
                            )}
                          </Collapsible.Root>
                        );
                      }}
                    />
                  )}
                  {open && !searching && hasOverflow && (
                    <ProjectSessionOverflow
                      listId={`${optionsId}-sessions-${group.id}`}
                      expanded={showAll}
                      onToggle={() => toggleProjectSessions(group.id)}
                      locale={locale}
                      activity={overflowActivity}
                      className="min-h-11 pl-3"
                    />
                  )}
                </section>
              );
            })}
            {!groups.length && (
              <p className="px-3 py-8 text-center text-xs leading-6 text-muted-foreground">
                {visibleSessions.length ? c.noResults : t.empty}
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
