import { DesktopHistorySearch } from "./DesktopHistorySearch";
import { readStateCopy } from "@agentkib/session-ui";
import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bell, Inbox, ListFilter, SlidersHorizontal, SquarePen, X } from "lucide-react";
import { cn } from "cn";
import {
  ariaShortcut,
  formatShortcut,
  getShortcutDefinition,
  isEditableTarget,
  matchesShortcut,
} from "@/core/keyboard-shortcuts";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import {
  formatWorkbenchPendingCount,
  useWorkbenchPendingCount,
} from "@/features/app/workbench-badge";
import { AGENT_KINDS } from "@/core/agents";
import type { AgentKind } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { Button } from "@agentkib/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { useSessionHub } from "./SessionHubContext";
import { useSessionViewStore, type SessionRecordFilter } from "./session-view-store";
import { SessionDirectoryAgentFilter } from "./SessionDirectoryAgentFilter";
import {
  startDesktopNewSession,
  useDesktopNewSessionEntry,
} from "./new-session/desktop-new-session-entry";

const recordFilters = ["current", "archived", "metadata", "all"] as const;

export function SessionDirectoryControls({
  onAgentChange,
  onMenuOpenChange,
}: {
  onAgentChange: (agent: AgentKind | "all") => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const { tr, locale } = useI18n();
  const hub = useSessionHub();
  const appNav = useOptionalAppNavigationContext();
  const { state: newSessionState } = useDesktopNewSessionEntry(hub);
  const creating = useSessionViewStore((state) => state.creatingConversation);
  const newSessionActive = newSessionState === "ready" && creating;
  const overviewActive =
    !creating && !hub.selected && (!appNav || appNav.app.route.kind !== "workspace");
  const pendingCount = useWorkbenchPendingCount();
  const pendingBadge = formatWorkbenchPendingCount(pendingCount);
  const newSessionShortcut = getShortcutDefinition("new-session");
  const activeWorkspaceId =
    appNav?.app.route.kind === "workspace" ? appNav.app.route.workspaceId : undefined;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        newSessionState !== "ready" ||
        isEditableTarget(event.target) ||
        !matchesShortcut(event, newSessionShortcut) ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      event.preventDefault();
      startDesktopNewSession({
        selected: hub.selected,
        select: hub.select,
        workspaceId: activeWorkspaceId,
        guard: appNav?.app.leaveWorkspaceIfActive,
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newSessionState, newSessionShortcut, hub.selected, hub.select, activeWorkspaceId, appNav]);
  const view = useSessionViewStore(
    useShallow((state) => ({
      agent: state.agent,
      filter: state.filter,
      unreadOnly: state.unreadOnly,
      host: state.host,
      execution: state.execution,
      collections: state.collections,
      setAgent: state.setAgent,
      setFilter: state.setFilter,
      setUnreadOnly: state.setUnreadOnly,
      setHost: state.setHost,
      setExecution: state.setExecution,
      setCollections: state.setCollections,
      resetFilters: state.resetFilters,
    })),
  );
  const { agents, unreadAgents } = useMemo(() => {
    const present = new Set<AgentKind>();
    const unreadAgents = new Set<AgentKind>();
    for (const session of hub.sessions) {
      present.add(session.agent);
      if (session.readState?.status === "unread") unreadAgents.add(session.agent);
    }
    return { agents: AGENT_KINDS.filter((agent) => present.has(agent)), unreadAgents };
  }, [hub.sessions]);
  const agent = view.agent;
  const setAgent = view.setAgent;
  const hasAgentFilter = agents.length > 1;
  const agentFilterAvailable = hasAgentFilter && (agent === "all" || agents.includes(agent));
  useEffect(() => {
    if (hub.ready && hub.enabled && agent !== "all" && !agentFilterAvailable) setAgent("all");
  }, [hub.ready, hub.enabled, agent, agentFilterAvailable, setAgent]);

  const activeFilterCount =
    Number(view.filter !== "current") +
    Number(view.host !== "all") +
    Number(view.execution) +
    Number(view.collections);
  const filtersActive = activeFilterCount > 0;
  const counts = useMemo(() => {
    const counts = { current: 0, archived: 0, metadata: 0, all: 0 };
    const workspaces = new Set(hub.workspaces.map(({ id }) => id));
    for (const session of hub.sessions) {
      if (!workspaces.has(session.workspace_id)) continue;
      if (agent !== "all" && session.agent !== agent) continue;
      if (view.host !== "all" && (session.remote?.host_id ?? "local") !== view.host) continue;
      counts.all++;
      if (session.archived) counts.archived++;
      if (!session.archived && session.availability === "readable") counts.current++;
      if (session.availability === "metadata-only") counts.metadata++;
    }
    return counts;
  }, [hub.sessions, hub.workspaces, agent, view.host]);
  const countsAvailable = hub.usable ?? hub.ready;
  return (
    <div
      className={cn(
        "session-directory-controls @container grid grid-cols-1 pb-1.5",
        hasAgentFilter ? "pt-0.5" : "pt-2.5",
      )}
    >
      <SessionDirectoryAgentFilter
        agents={agents}
        unreadAgents={unreadAgents}
        value={agentFilterAvailable ? agent : "all"}
        onChange={onAgentChange}
        disabled={!hub.enabled}
      />
      <div className={cn("mx-2 mb-2 grid gap-1", hasAgentFilter && "mt-1.5")}>
        <Button
          variant="bare"
          size="content"
          type="button"
          data-sidebar-navigate=""
          aria-current={newSessionActive ? "page" : undefined}
          aria-keyshortcuts={ariaShortcut(newSessionShortcut)}
          disabled={newSessionState !== "ready"}
          data-session-disabled-action={newSessionState !== "ready" || undefined}
          onClick={() =>
            startDesktopNewSession({
              selected: hub.selected,
              select: hub.select,
              workspaceId: activeWorkspaceId,
              guard: appNav?.app.leaveWorkspaceIfActive,
            })
          }
          className={cn(
            "group/new-session flex h-8 min-h-8 min-w-0 items-center justify-start gap-2 rounded-[0.625rem] px-3 text-left text-[0.8125rem] font-[520] text-[color:color-mix(in_srgb,var(--sidebar-foreground)_82%,transparent)] hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground active:translate-y-px active:scale-[0.99] active:bg-sidebar-accent motion-reduce:transform-none focus-visible:!outline-sidebar-ring disabled:pointer-events-auto disabled:cursor-not-allowed pointer-coarse:min-h-11",
            newSessionActive && "bg-sidebar-accent font-semibold text-sidebar-accent-foreground",
          )}
        >
          <SquarePen size={16} strokeWidth={1.8} className="shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{tr("sessions.newConversation")}</span>
          <kbd
            className={cn(
              "shrink-0 font-sans text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 tabular-nums group-hover/new-session:text-muted-foreground group-disabled/new-session:text-muted-foreground @max-[13rem]:hidden",
              newSessionActive && "text-muted-foreground",
            )}
            aria-hidden
          >
            {formatShortcut(newSessionShortcut)}
          </kbd>
        </Button>
        <Button
          variant="bare"
          size="content"
          type="button"
          data-sidebar-navigate=""
          aria-current={overviewActive ? "page" : undefined}
          aria-label={tr("workbench.inboxOverview")}
          aria-description={
            pendingCount ? tr("home.itemCount", { count: pendingCount }) : undefined
          }
          onClick={() => {
            if (appNav) appNav.app.openWorkbenchOverview();
            else {
              useSessionViewStore.getState().setCreatingConversation(false);
              hub.select();
            }
          }}
          className={cn(
            "flex h-8 min-h-8 min-w-0 items-center justify-start gap-2 rounded-[0.625rem] px-3 text-left text-[0.8125rem] font-[520] text-[color:color-mix(in_srgb,var(--sidebar-foreground)_82%,transparent)] hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground active:translate-y-px active:scale-[0.99] active:bg-sidebar-accent motion-reduce:transform-none focus-visible:!outline-sidebar-ring pointer-coarse:min-h-11",
            overviewActive && "bg-sidebar-accent font-semibold text-sidebar-accent-foreground",
          )}
        >
          <Inbox size={16} strokeWidth={1.8} className="shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{tr("workbench.inboxOverview")}</span>
          {!!pendingBadge && (
            <em className="workbench-overview-badge inline-flex h-[18px] min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold leading-none not-italic">
              {pendingBadge}
            </em>
          )}
        </Button>
      </div>
      <div
        data-session-directory-toolbar
        className="flex min-h-9 items-center justify-between gap-2 pr-5.5 pl-3.5"
      >
        <div className="flex min-w-0 items-center gap-2">
          <ListFilter size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {tr("sessions.directory")}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="sm"
            className={`size-8 rounded-lg p-0 ${view.unreadOnly ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            aria-label={readStateCopy(locale).pending}
            title={readStateCopy(locale).pending}
            aria-pressed={view.unreadOnly}
            disabled={!hub.enabled}
            onClick={() => view.setUnreadOnly(!view.unreadOnly)}
          >
            <Bell size={15} aria-hidden="true" fill={view.unreadOnly ? "currentColor" : "none"} />
          </Button>
          <DropdownMenu onOpenChange={onMenuOpenChange}>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="relative size-8 rounded-lg p-0 text-muted-foreground hover:text-foreground"
                />
              }
              aria-label={tr("sessions.directoryOptions")}
              data-session-directory-options=""
              disabled={!hub.enabled}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
              {activeFilterCount > 0 && (
                <span className="absolute -top-1 -right-1 grid size-5 place-items-center rounded-full bg-status-running text-[11px] font-medium text-white dark:text-[#111215]">
                  {activeFilterCount}
                </span>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52" positionerClassName="z-80">
              <DropdownMenuRadioGroup
                value={view.filter}
                onValueChange={(value) => view.setFilter(value as SessionRecordFilter)}
              >
                <DropdownMenuLabel>{tr("conversations.filterLabel")}</DropdownMenuLabel>
                {recordFilters.map((filter) => (
                  <DropdownMenuRadioItem key={filter} value={filter} className="min-h-8">
                    {tr(`conversations.filter.${filter}`)}{" "}
                    <span className="ml-auto pl-4 text-xs text-muted-foreground tabular-nums">
                      {countsAvailable ? counts[filter] : "—"}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              {!!hub.remoteHosts?.length && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{tr("remote.hostFilter")}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-44" positionerClassName="z-80">
                    <DropdownMenuRadioGroup value={view.host} onValueChange={view.setHost}>
                      <DropdownMenuRadioItem value="all">
                        {tr("remote.allHosts")}
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="local">
                        {tr("sessions.local")}
                      </DropdownMenuRadioItem>
                      {hub.remoteHosts.map((host) => (
                        <DropdownMenuRadioItem key={host.id} value={host.id}>
                          {host.name}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              <DropdownMenuCheckboxItem
                checked={view.execution}
                onCheckedChange={(checked) => view.setExecution(checked)}
              >
                {tr("sessions.showExecution")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={view.collections}
                onCheckedChange={(checked) => view.setCollections(checked)}
              >
                {tr("sessions.showCollections")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!filtersActive && !view.unreadOnly && agent === "all"}
                onClick={view.resetFilters}
              >
                {tr("sessions.clearFilters")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <DesktopHistorySearch />
        </div>
      </div>
      {filtersActive && (
        <div className="flex flex-wrap gap-1.5 pr-5.5 pl-3.5">
          {view.host !== "all" && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 rounded-full px-2 text-xs"
              onClick={() => view.setHost("all")}
              aria-label={tr("remote.allHosts")}
            >
              {view.host === "local"
                ? tr("sessions.local")
                : (hub.remoteHosts?.find((host) => host.id === view.host)?.name ??
                  tr("remote.hostFilter"))}
              <X size={12} aria-hidden="true" />
            </Button>
          )}
          {view.filter !== "current" && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 rounded-full px-2 text-xs"
              aria-label={`${tr("sessions.clearRecordFilter")}: ${tr(`conversations.filter.${view.filter}`)}`}
              disabled={!hub.enabled}
              onClick={() => view.setFilter("current")}
            >
              {tr(`conversations.filter.${view.filter}`)}
              <X size={12} aria-hidden="true" />
            </Button>
          )}
          {view.execution && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 rounded-full px-2 text-xs"
              aria-label={`${tr("sessions.hideExecution")}: ${tr("sessions.executionSession")}`}
              disabled={!hub.enabled}
              onClick={() => view.setExecution(false)}
            >
              {tr("sessions.executionSession")}
              <X size={12} aria-hidden="true" />
            </Button>
          )}
          {view.collections && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 rounded-full px-2 text-xs"
              aria-label={`${tr("sessions.hideCollections")}: ${tr("sessions.collectionSession")}`}
              disabled={!hub.enabled}
              onClick={() => view.setCollections(false)}
            >
              {tr("sessions.collectionSession")}
              <X size={12} aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
