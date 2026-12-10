import {
  observeWindowedSessionRows,
  resampleWindowedSessionRows,
  restoreSessionScrollAnchor,
  sessionScrollPosition,
  WindowedSessionRows,
} from "@agentkib/session-ui";
import { useI18n } from "@/core/useI18n";
import { api } from "@/core/api";
import {
  PROJECT_AGENT_WORKER_NOTICE_THRESHOLD,
  sessionCollection,
} from "@agentkib/runtime-protocol";
import { partitionProjectSessions } from "@agentkib/session-catalog";
import {
  ProjectSessionOverflow,
  sessionGroupActivity,
  sessionContinuationListState,
  SessionContinuationDot,
  SessionPinnedMark,
  requestReadReview,
  useDelayedBusy,
  useDirectoryFocusedSession,
} from "@agentkib/session-ui";
import { cn } from "cn";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { Folder, FolderOpen, LoaderCircle, MessageSquare, Monitor } from "lucide-react";
import { Button } from "@agentkib/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { useSessionHub } from "./SessionHubContext";
import { useConversationDisplayLive } from "./DesktopConversationWindow";
import { useSessionViewStore } from "./session-view-store";
import {
  orchestrationLabel,
  sessionAgentNames,
  sessionRecordLabel,
  sessionSourceLabel,
  sessionWithObservedActivity,
  worktreeLabel,
} from "./session-labels";
import { groupSessions } from "./session-catalog";
import { SessionDirectoryControls } from "./SessionDirectoryControls";
import { SessionWorkspaceMenu } from "./SessionWorkspaceMenu";
import { sessionOrder, useSessionDirectoryOrder } from "./useSessionDirectoryOrder";
import { SessionDirectoryEntry } from "./SessionDirectoryEntry";
import { resolveSessionTrailingStatus, SessionDirectoryTrailing } from "./SessionDirectoryTrailing";
import { SessionDirectoryHoverCard } from "./SessionDirectoryHoverCard";
import { SessionDirectoryNotices } from "./SessionSourceNotices";
import {
  hasProjectAgentControl,
  requestProjectAgentControl,
} from "./conversation/features/sessions/project-agent-adapter";
import { useDesktopNewSessionAccess } from "./new-session/desktop-new-session-access";
import { SidebarWorkerDrawer } from "./SidebarWorkerDrawer";
import {
  countWorkerTeamActivity,
  formatWorkerTeamActivitySummary,
  workerTeamSignalKey,
  type WorkerStatusDetail,
} from "./sidebar-worker-role";
import { useWorkerDrawerDrop } from "./useWorkerDrawerDrop";
import { workerDrawerCopy } from "./worker-drawer-copy";
import {
  collectDrawerManagedWorkerIds,
  extractHostLeadEligibility,
  isWorkerHiddenInUpperDirectory,
  leadSupportsWorkerDrawer,
  resolveLeadWorkers,
  resolveWorkerDrawerModel,
} from "./worker-drawer-dnd";
import {
  DirectoryAgentFilterSlot,
  useSessionDirectoryAgentMotion,
} from "./session-directory-agent-motion";

export function SessionDirectory({
  onMenuOpenChange,
}: { onMenuOpenChange?: (open: boolean) => void } = {}) {
  const { formatDateTime, locale, tr } = useI18n();
  const appNav = useOptionalAppNavigationContext();
  const hub = useSessionHub();
  const currentSessionId = useRef(hub.selected?.id);
  currentSessionId.current = hub.selected?.id;
  const scanning = useDelayedBusy(hub.loading);
  const slowScan = useDelayedBusy(hub.loading, 3000);
  const hasCatalogReadError =
    !!hub.catalogError || !!hub.workspacesError || Object.values(hub.errors).some(Boolean);
  const selected =
    !hub.selected?.remote && hub.selected?.availability === "readable" ? hub.selected : undefined;
  const selectedLive = useConversationDisplayLive(selected?.id);
  const { access: hostAccess } = useDesktopNewSessionAccess();
  const drawerCopy = workerDrawerCopy[locale];
  const [drawerStatusRevision, setDrawerStatusRevision] = useState(0);
  const directoryRef = useRef<HTMLDivElement>(null);
  const workerDetailsRef = useRef<{
    leadId: string;
    signalKey: string;
    workers: Map<string, WorkerStatusDetail>;
  }>(undefined);
  const [workerDetailsByLead, setWorkerDetailsByLead] = useState<{
    leadId: string;
    signalKey: string;
    workers: Map<string, WorkerStatusDetail>;
  }>();
  const handleWorkerDetailsChange = useCallback(
    (leadId: string, workers: Map<string, WorkerStatusDetail>, signalKey: string) => {
      const next = { leadId, signalKey, workers };
      workerDetailsRef.current = next;
      setWorkerDetailsByLead(next);
    },
    [],
  );
  const getWorkerDetail = useCallback((leadId: string, workerId: string) => {
    const current = workerDetailsRef.current;
    return current?.leadId === leadId ? current.workers.get(workerId) : undefined;
  }, []);
  const view = useSessionViewStore(
    useShallow((state) => ({
      agent: state.agent,
      filter: state.filter,
      unreadOnly: state.unreadOnly,
      collapsed: state.collapsed,
      expandedProjects: state.expandedProjects,
      host: state.host,
      sessionOrder: state.sessionOrder,
      scrolled: state.scrollTop > 0,
      workerDrawerOpen: state.workerDrawerOpen,
      activeSessionProjectAgent: state.activeSessionProjectAgent,
      toggleWorkspace: state.toggleWorkspace,
      toggleProjectSessions: state.toggleProjectSessions,
      setWorkerDrawerOpen: state.setWorkerDrawerOpen,
      resetFilters: state.resetFilters,
      setScrollTop: state.setScrollTop,
    })),
  );
  const creating = useSessionViewStore((state) => state.creatingConversation);
  const selectedId = creating ? undefined : hub.selected?.id;
  const [openWorkspaceMenuId, setOpenWorkspaceMenuId] = useState<string>();
  const sessionsWithLive = useMemo(
    () =>
      selectedLive
        ? hub.sessions.map((item) =>
            !item.remote && item.id === selectedLive.sessionId
              ? sessionWithObservedActivity(item, selectedLive)
              : item,
          )
        : hub.sessions,
    [hub.sessions, selectedLive],
  );
  const selectedWithLive = useMemo(
    () =>
      selectedId
        ? (sessionsWithLive.find((item) => item.id === selectedId) ?? hub.selected)
        : undefined,
    [hub.selected, selectedId, sessionsWithLive],
  );
  const drawerModel = useMemo(
    () =>
      resolveWorkerDrawerModel({
        selected: selectedWithLive,
        sessions: sessionsWithLive,
        access: hostAccess,
        activeCapabilities: view.activeSessionProjectAgent,
      }),
    [hostAccess, selectedWithLive, sessionsWithLive, view.activeSessionProjectAgent],
  );
  const drawerVisible = drawerModel.kind !== "hidden" && drawerModel.kind !== "disabled";
  useEffect(() => {
    useSessionViewStore
      .getState()
      .setWorkerDrawerAvailability(
        selectedId ? { sessionId: selectedId, visible: drawerVisible } : undefined,
      );
  }, [drawerVisible, selectedId]);
  useEffect(
    () => () => {
      useSessionViewStore.getState().setWorkerDrawerAvailability(undefined);
    },
    [],
  );
  // Query host lead eligibility for a standalone candidate session so non-controllable sessions
  // (e.g. capable=false / lead-not-controllable) render disabled immediately (A1 / U16).
  const candidateLeadId =
    selectedWithLive &&
    !selectedWithLive.remote &&
    selectedWithLive.orchestration?.role !== "lead" &&
    selectedWithLive.orchestration?.role !== "worker" &&
    drawerModel.kind !== "hidden"
      ? selectedWithLive.id
      : undefined;
  const candidateLeadSignal = selectedWithLive
    ? `${selectedWithLive.continuation?.status ?? ""}:${selectedWithLive.updated_at ?? ""}`
    : "";
  useEffect(() => {
    if (!candidateLeadId || !hasProjectAgentControl()) return;
    let live = true;
    void requestProjectAgentControl({ operation: "lead-status", sessionId: candidateLeadId }).then(
      (value) => {
        if (!live) return;
        const eligibility = extractHostLeadEligibility(value);
        if (eligibility.leadCapable !== undefined) {
          useSessionViewStore
            .getState()
            .updateActiveSessionLeadStatus(candidateLeadId, eligibility);
        }
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [candidateLeadId, candidateLeadSignal, drawerStatusRevision]);
  const { focused, ...focusEvents } = useDirectoryFocusedSession();
  const scrollRef = useRef<HTMLDivElement>(null);
  const position = useRef<ReturnType<typeof sessionScrollPosition> | undefined>(undefined);
  const positionScope = JSON.stringify([view.agent, view.filter, view.host, view.unreadOnly]);
  const fullGroups = useMemo(
    () => groupSessions(sessionsWithLive, hub.workspaces, hub.visibility),
    [hub.visibility, hub.workspaces, sessionsWithLive],
  );
  const fullGroupSessionsById = useMemo(
    () => new Map(fullGroups.map((group) => [group.id, group.sessions])),
    [fullGroups],
  );
  const drawerManagedWorkerIds = useMemo(
    () => collectDrawerManagedWorkerIds(fullGroups, view.activeSessionProjectAgent),
    [fullGroups, view.activeSessionProjectAgent],
  );
  // Review filtering is directory-only: an ACK must not close the reader it came from.
  const directorySessions = useMemo(
    () =>
      hub.filtered.filter((session) => {
        if (view.unreadOnly && session.readState?.status !== "unread") return false;
        return !isWorkerHiddenInUpperDirectory(session, drawerManagedWorkerIds, view.unreadOnly);
      }),
    [drawerManagedWorkerIds, hub.filtered, view.unreadOnly],
  );
  const revealed = useSessionViewStore((state) => state.revealedSessionId);
  const setScrollTop = view.setScrollTop;
  const directoryReady = hub.usable ?? hub.ready;
  useLayoutEffect(() => {
    if (!directoryReady) return;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = useSessionViewStore.getState().scrollTop;
    resampleWindowedSessionRows(element);
    useSessionViewStore.getState().setScrollTop(element.scrollTop);
  }, [directoryReady]);
  const {
    groups,
    allGroups,
    orderGroups,
    orderedGroups,
    draggingId,
    dropTargetId,
    dropAfter,
    startDrag,
    finishDrag,
    allowDrop,
    dropBefore,
    moveByKeyboard,
  } = useSessionDirectoryOrder({ ...hub, filtered: directorySessions });
  const ownerLeadId =
    drawerModel.kind === "lead" ||
    drawerModel.kind === "worker-team" ||
    drawerModel.kind === "candidate"
      ? drawerModel.ownerLead.id
      : undefined;
  const ownerLeadGroup = ownerLeadId
    ? allGroups.find((item) => item.sessions.some((session) => session.id === ownerLeadId))
    : undefined;
  const workerDrop = useWorkerDrawerDrop({
    model: drawerModel,
    sessions: sessionsWithLive,
    workspaces: hub.workspaces,
    access: hostAccess,
    targetGroupId: ownerLeadGroup?.id,
    drawerOpen: view.workerDrawerOpen,
    setDrawerOpen: view.setWorkerDrawerOpen,
    getWorkerDetail,
    onChanged: () => hub.refresh(),
    onStatusChanged: () => setDrawerStatusRevision((version) => version + 1),
  });
  const limitProjects = directoryReady && !view.unreadOnly;
  const projects = orderedGroups.map((group) => {
    const sessions = sessionOrder(group.sessions, view.sessionOrder[group.id] ?? []);
    const observed = selectedLive
      ? sessions.findIndex((session) => !session.remote && session.id === selectedLive.sessionId)
      : -1;
    if (selectedLive && observed >= 0)
      sessions[observed] = sessionWithObservedActivity(sessions[observed], selectedLive);
    const groupFullSessions = fullGroupSessionsById.get(group.id) ?? sessions;
    const entries = sessions.map((session) => ({
      session,
      workers: leadSupportsWorkerDrawer(session, view.activeSessionProjectAgent)
        ? resolveLeadWorkers(session, groupFullSessions)
        : [],
    }));
    const activitySessionsById = new Map<string, (typeof sessions)[number]>();
    for (const entry of entries) {
      activitySessionsById.set(entry.session.id, entry.session);
      for (const worker of entry.workers) {
        activitySessionsById.set(worker.id, worker);
      }
    }
    const folded = partitionProjectSessions(entries, [selectedId, revealed], focused);
    const showAll = !!view.expandedProjects[group.id];
    const visible = limitProjects && !showAll ? folded.visible : entries;
    const orderable = (
      limitProjects && !showAll && folded.hasOverflow ? folded.regular : entries
    ).map(({ session }) => session.id);
    return {
      group: {
        ...group,
        sessions: visible.map(({ session }) => session),
      },
      sessions: Array.from(activitySessionsById.values()),
      orderable,
      hidden: showAll ? [] : folded.hidden,
      toggle: limitProjects && folded.hasOverflow,
    };
  });
  const visibleProjects = new Map(projects.map((project) => [project.group.id, project]));
  const overflowKey = (id: string) => `project-more:${id}`;
  const agentMotion = useSessionDirectoryAgentMotion({
    viewport: scrollRef,
    ready: hub.enabled && directoryReady,
    agent: view.agent,
    scope: JSON.stringify([view.filter, view.host, view.unreadOnly]),
    sessions: hub.sessions,
    workspaces: hub.workspaces,
    groups: projects.map(({ group }) => group),
    extraSlots: projects.filter(({ toggle }) => toggle).map(({ group }) => overflowKey(group.id)),
    allGroups,
    orderGroups,
  });
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !directoryReady) return;
    if (agentMotion.active || revealed) {
      position.current = undefined;
      return;
    }
    restoreSessionScrollAnchor(element, position.current, positionScope);
    position.current = sessionScrollPosition(element, positionScope);
    setScrollTop(element.scrollTop);
  }, [
    agentMotion.active,
    directorySessions,
    hub.workspaces,
    directoryReady,
    view.sessionOrder,
    view.collapsed,
    view.expandedProjects,
    positionScope,
    revealed,
    setScrollTop,
  ]);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !directoryReady || agentMotion.active || revealed) return;
    return observeWindowedSessionRows(element, () => {
      position.current = sessionScrollPosition(element, positionScope);
    });
  }, [agentMotion.active, directoryReady, positionScope, revealed]);
  // A revealed session can sit in its repository's group rather than its own workspace's.
  const windowed = projects.reduce((count, { group }) => count + group.sessions.length, 0) > 96;
  const revealedGroup = revealed
    ? (
        groups.find((group) => group.sessions.some((session) => session.id === revealed)) ??
        fullGroups.find((group) => group.sessions.some((session) => session.id === revealed))
      )?.id
    : undefined;
  useEffect(() => {
    if (revealedGroup) useSessionViewStore.getState().expandRevealed(revealedGroup);
  }, [revealedGroup]);

  return (
    <div
      ref={directoryRef}
      className="session-directory flex min-w-0 min-h-0 flex-1 flex-col text-sm [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-ring [&_button:focus-visible]:outline-offset-2"
      aria-label={tr("sessions.directory")}
    >
      <div
        className="session-directory-header relative shrink-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-sidebar-border after:opacity-0 after:transition-opacity data-[scrolled=true]:after:opacity-100 motion-reduce:after:transition-none"
        data-scrolled={directoryReady && view.scrolled}
      >
        <SessionDirectoryControls
          onAgentChange={agentMotion.selectAgent}
          onMenuOpenChange={onMenuOpenChange}
        />
      </div>
      <div
        className="session-directory-tree relative min-h-0 flex-1 overflow-auto overscroll-contain pl-2 pr-2 pb-3"
        data-windowed-session-viewport
        data-worker-remove-drop={workerDrop.upperRemoveActive ? "active" : undefined}
        style={{ overflowAnchor: "none" }}
        data-directory-agent-motion={agentMotion.active || undefined}
        ref={scrollRef}
        {...focusEvents}
        onDragOver={workerDrop.handleUpperDragOver}
        onDragLeave={workerDrop.handleUpperDragLeave}
        onDrop={workerDrop.handleUpperDrop}
        onScroll={(event) => {
          if (directoryReady && event.target === event.currentTarget) {
            if (!agentMotion.active)
              position.current = sessionScrollPosition(event.currentTarget, positionScope);
            view.setScrollTop(event.currentTarget.scrollTop);
          }
        }}
      >
        <p id="session-directory-reorder-hint" className="sr-only">
          {tr("sessions.reorderHint")}
        </p>
        {(hub.statuses?.some((status) => status.error_key) ||
          hasCatalogReadError ||
          !!hub.sourceIssues?.length ||
          hub.catalogComplete === false ||
          hub.remoteHosts?.some(
            (host) => host.status !== "online" || hub.remoteErrors?.[host.id],
          )) && <SessionDirectoryNotices />}
        {agentMotion.displayed.map((group, index) => {
          const { workspace, sessions: workspaceSessions, label } = group;
          const project = visibleProjects.get(group.id);
          const overflowSlot = overflowKey(group.id);
          const overflowStart = agentMotion.startSize(overflowSlot);
          const overflowActivity = project?.hidden.length
            ? sessionGroupActivity(
                project.hidden.flatMap(({ session, workers }) => [session, ...workers]),
                locale,
              )
            : undefined;
          const workspaceKey = `workspace:${group.id}`;
          const hostKey = `host:${workspace.remote?.host_id ?? ""}`;
          const groupVisible = agentMotion.isVisible(workspaceKey);
          const groupStart = agentMotion.startSize(workspaceKey);
          const expanded = view.unreadOnly || !view.collapsed[group.id];
          const sessions = sessionOrder(workspaceSessions, view.sessionOrder[group.id] ?? []);
          const workerSessions = allGroups.find((item) => item.id === group.id)?.sessions ?? [];
          if (selectedLive) {
            const index = sessions.findIndex(
              (session) => !session.remote && session.id === selectedLive.sessionId,
            );
            if (index !== -1)
              sessions[index] = sessionWithObservedActivity(sessions[index], selectedLive);
          }
          const groupFullSessions = fullGroupSessionsById.get(group.id) ?? sessions;
          const workerGroups = sessions.map((session) => ({
            session,
            workers: leadSupportsWorkerDrawer(session, view.activeSessionProjectAgent)
              ? resolveLeadWorkers(session, groupFullSessions)
              : [],
          }));
          const revealRow = revealed;
          const revealLead =
            revealRow &&
            workerGroups.find(
              ({ session, workers }) =>
                session.id === revealRow || workers.some(({ id }) => id === revealRow),
            )?.session.id;
          const worktreeNames = group.worktrees.join("\n");
          const activity = sessionGroupActivity(project?.sessions ?? sessions, locale);
          const groupDescription = [
            group.path ? `${group.name}\n${group.path}` : group.name,
            group.worktree ? tr("sessions.worktree.group") : "",
            group.worktrees.length
              ? `${tr("workspace.worktrees", { count: group.worktrees.length })}\n${worktreeNames}`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
          return (
            <Fragment key={group.id}>
              {!!hub.remoteHosts?.length &&
                view.host === "all" &&
                (index === 0 ||
                  agentMotion.displayed[index - 1].workspace.remote?.host_id !==
                    workspace.remote?.host_id) && (
                  <DirectoryAgentFilterSlot
                    from={agentMotion.startSize(hostKey)}
                    visible={agentMotion.isVisible(hostKey)}
                  >
                    <div className="session-host-heading flex items-center gap-2 px-3 pt-3 pb-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                      <Monitor size={14} aria-hidden="true" />
                      <strong className="min-w-0 flex-1 truncate">
                        {workspace.remote?.host_name ?? tr("sessions.local")}
                      </strong>
                      {workspace.remote && (
                        <small>
                          {tr(
                            workspace.remote.online
                              ? "remote.state.online"
                              : "remote.state.offline",
                          )}
                        </small>
                      )}
                    </div>
                  </DirectoryAgentFilterSlot>
                )}
              <Collapsible
                className="session-workspace"
                key={group.id}
                open={expanded}
                inert={!groupVisible}
                aria-hidden={!groupVisible || undefined}
                onOpenChange={() => {
                  if (!view.unreadOnly) view.toggleWorkspace(group.id);
                }}
              >
                <DirectoryAgentFilterSlot from={groupStart} visible={groupVisible}>
                  <div
                    data-expanded={expanded ? "true" : "false"}
                    data-menu-open={openWorkspaceMenuId === group.id ? "true" : undefined}
                    className={cn(
                      "session-workspace-row group/workspace flex min-w-0 items-center gap-0.5 rounded-xl transition-colors hover:bg-sidebar-accent/70",
                      openWorkspaceMenuId === group.id && "bg-sidebar-accent/70",
                    )}
                    onContextMenu={
                      !workspace.remote && !sessionCollection(workspace.id)
                        ? (event) => {
                            event.preventDefault();
                            setOpenWorkspaceMenuId(group.id);
                          }
                        : undefined
                    }
                  >
                    <SessionDirectoryHoverCard
                      title={label}
                      details={[groupDescription.split("\n").slice(1).join("\n"), activity.label]
                        .filter(Boolean)
                        .join("\n")}
                      disabled={!!draggingId || !groupVisible}
                    >
                      <CollapsibleTrigger
                        data-directory-anchor={`workspace:${group.id}`}
                        render={
                          <Button
                            variant="bare"
                            size="content"
                            draggable
                            className={cn(
                              "session-workspace-heading session-directory-draggable flex min-h-8 min-w-0 flex-1 items-center justify-start gap-2 rounded-xl border border-transparent px-3 py-1 text-left transition-colors cursor-grab active:cursor-grabbing [&_svg]:shrink-0 [&_strong]:min-w-0 [&_strong]:truncate [&_strong]:font-semibold [&_span]:text-muted-foreground",
                              draggingId === `workspace:${group.id}` &&
                                "session-directory-dragging opacity-[0.45]",
                              dropTargetId === group.id &&
                                (dropAfter
                                  ? "session-directory-drop-after bg-sidebar-accent shadow-[inset_0_-2px_0_var(--ring)]"
                                  : "session-directory-drop-before bg-sidebar-accent shadow-[inset_0_2px_0_var(--ring)]"),
                            )}
                            onDragStart={(event) =>
                              startDrag(
                                event,
                                { kind: "workspace", workspaceId: group.id },
                                `workspace:${group.id}`,
                              )
                            }
                            onDragEnd={finishDrag}
                            onDragOver={(event) =>
                              allowDrop(event, { kind: "workspace", workspaceId: group.id })
                            }
                            onDrop={(event) =>
                              dropBefore(event, { kind: "workspace", workspaceId: group.id })
                            }
                            onKeyDown={(event) =>
                              moveByKeyboard(event, { kind: "workspace", workspaceId: group.id })
                            }
                            aria-describedby="session-directory-reorder-hint"
                            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                          />
                        }
                        aria-description={groupDescription}
                      >
                        {sessionCollection(workspace.id) ? (
                          <MessageSquare size={16} aria-hidden="true" />
                        ) : !expanded ? (
                          <Folder size={16} aria-hidden="true" />
                        ) : (
                          <FolderOpen size={16} aria-hidden="true" />
                        )}
                        <strong>{label}</strong>
                        {!expanded && activity.label && (
                          <span className="sr-only">{activity.label}</span>
                        )}
                      </CollapsibleTrigger>
                    </SessionDirectoryHoverCard>
                    {((!expanded && activity.label) ||
                      (!workspace.remote && !sessionCollection(workspace.id))) && (
                      <div
                        className="session-workspace-trailing relative mr-1 grid size-6 shrink-0 place-items-center"
                        data-has-menu={
                          !workspace.remote && !sessionCollection(workspace.id) ? "true" : undefined
                        }
                        data-has-indicator={!expanded && activity.label ? "true" : undefined}
                      >
                        {!expanded && activity.label && (
                          <span className="session-workspace-indicator pointer-events-none absolute inset-0 grid place-items-center transition-opacity duration-150 motion-reduce:transition-none">
                            <SessionContinuationDot
                              label={activity.label}
                              active={activity.running > 0 && activity.waiting === 0}
                              waiting={activity.waiting > 0}
                            />
                          </span>
                        )}
                        {!workspace.remote && !sessionCollection(workspace.id) && (
                          <SessionWorkspaceMenu
                            workspace={workspace}
                            open={openWorkspaceMenuId === group.id}
                            onOpenChange={(open) =>
                              setOpenWorkspaceMenuId((current) =>
                                open ? group.id : current === group.id ? undefined : current,
                              )
                            }
                            onMenuOpenChange={onMenuOpenChange}
                          />
                        )}
                      </div>
                    )}
                  </div>
                </DirectoryAgentFilterSlot>
                <CollapsibleContent
                  className="session-workspace-items h-[var(--collapsible-panel-height)] overflow-hidden opacity-100 transition-[height,opacity] duration-[180ms] ease-out motion-reduce:transition-none data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0"
                  inert={!expanded}
                  aria-hidden={!expanded || undefined}
                >
                  <WindowedSessionRows
                    items={expanded || agentMotion.active ? workerGroups : []}
                    rowKey={({ session }) => session.id}
                    listLabel={label ?? group.name}
                    estimate={32}
                    viewport={scrollRef}
                    enabled={windowed}
                    revealKey={revealLead || undefined}
                    render={({ session: rowSession }) => {
                      const sessionKey = `session:${rowSession.id}`;
                      const sessionVisible = agentMotion.isVisible(sessionKey);
                      const orderable = project?.orderable ?? [];
                      const canReorder = orderable.includes(rowSession.id);
                      const orderTarget = {
                        kind: "session" as const,
                        workspaceId: group.id,
                        sessionId: rowSession.id,
                      };
                      const owner =
                        hub.workspaces.find((item) => item.id === rowSession.workspace_id) ??
                        workspace;
                      const title = displaySessionTitle(rowSession.title, tr);
                      const description = [
                        title,
                        [sessionAgentNames[rowSession.agent], sessionRecordLabel(rowSession, tr)]
                          .filter(Boolean)
                          .join(" · "),
                        rowSession.worktree ? worktreeLabel(rowSession.worktree, tr) : owner.path,
                        rowSession.origin === "execution" ? tr("sessions.executionSession") : "",
                        sessionSourceLabel(rowSession, hub.sessions, tr, formatDateTime),
                      ]
                        .filter(Boolean)
                        .join("\n");
                      const status = sessionContinuationListState(rowSession, locale);
                      const isLead = rowSession.orchestration?.role === "lead";
                      const leadWorkers = isLead
                        ? resolveLeadWorkers(rowSession, sessionsWithLive)
                        : [];
                      const leadWorkersCount = isLead
                        ? leadWorkers.length ||
                          (rowSession.orchestration?.role === "lead"
                            ? rowSession.orchestration.workers
                            : 0)
                        : 0;
                      const leadDetailsFresh =
                        isLead &&
                        view.workerDrawerOpen &&
                        workerDetailsByLead?.leadId === rowSession.id &&
                        workerDetailsByLead.signalKey ===
                          workerTeamSignalKey(rowSession, leadWorkers);
                      const leadTeamActivity =
                        isLead && leadWorkers.length
                          ? countWorkerTeamActivity(
                              leadWorkers,
                              leadDetailsFresh ? workerDetailsByLead.workers : undefined,
                            )
                          : undefined;
                      const leadOverThreshold =
                        leadWorkersCount > PROJECT_AGENT_WORKER_NOTICE_THRESHOLD;
                      const leadOrchestrationLine = rowSession.orchestration
                        ? [
                            orchestrationLabel(rowSession.orchestration, hub.sessions, tr),
                            isLead && leadWorkersCount > 0
                              ? drawerCopy.leadWorkersCountLabel(leadWorkersCount)
                              : "",
                            formatWorkerTeamActivitySummary(leadTeamActivity, drawerCopy),
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : "";
                      const trailingStatus = resolveSessionTrailingStatus({
                        session: rowSession,
                        locale,
                        tr,
                        teamActivity: leadTeamActivity,
                      });
                      const rowDescription = [description, leadOrchestrationLine]
                        .filter(Boolean)
                        .join("\n");

                      return (
                        <DirectoryAgentFilterSlot
                          key={rowSession.id}
                          from={agentMotion.startSize(sessionKey)}
                          visible={sessionVisible}
                          sessionKey={sessionKey}
                        >
                          <div
                            data-session-menu-row
                            data-directory-anchor={sessionKey}
                            data-active={selectedId === rowSession.id ? "true" : undefined}
                            className={cn(
                              "session-directory-row group/session flex min-h-8 items-center gap-1 rounded-xl transition-colors hover:bg-sidebar-accent/70",
                              selectedId === rowSession.id && "bg-sidebar-accent",
                            )}
                          >
                            <SessionDirectoryHoverCard
                              title={title}
                              details={[
                                description.split("\n").slice(1).join("\n"),
                                leadOrchestrationLine,
                                leadOverThreshold ? drawerCopy.overTenNotice : "",
                                status?.label ||
                                  (trailingStatus?.tone === "error" ? trailingStatus.label : ""),
                              ]
                                .filter(Boolean)
                                .join("\n")}
                              disabled={!!draggingId || !sessionVisible}
                            >
                              <Button
                                variant="bare"
                                size="content"
                                data-session-entry
                                draggable={canReorder}
                                className={cn(
                                  "session-directory-item flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-xl border border-transparent py-1 pr-2 pl-5 text-left transition-colors [&>div]:shrink-0 [&_strong]:truncate aria-[current=page]:font-medium",
                                  canReorder &&
                                    "session-directory-draggable cursor-grab active:cursor-grabbing",
                                  draggingId === `session:${rowSession.id}` &&
                                    "session-directory-dragging opacity-[0.45]",
                                  dropTargetId === rowSession.id &&
                                    (dropAfter
                                      ? "session-directory-drop-after bg-sidebar-accent shadow-[inset_0_-2px_0_var(--ring)]"
                                      : "session-directory-drop-before bg-sidebar-accent shadow-[inset_0_2px_0_var(--ring)]"),
                                )}
                                onDragStart={
                                  canReorder
                                    ? (event) => {
                                        startDrag(event, orderTarget, sessionKey);
                                        workerDrop.startAssignDrag(event, rowSession, group.id);
                                      }
                                    : undefined
                                }
                                onDragEnd={
                                  canReorder
                                    ? () => {
                                        finishDrag();
                                        workerDrop.finishWorkerDrag();
                                      }
                                    : undefined
                                }
                                onDragOver={
                                  canReorder
                                    ? (event) => allowDrop(event, orderTarget, orderable)
                                    : undefined
                                }
                                onDrop={
                                  canReorder
                                    ? (event) => dropBefore(event, orderTarget, orderable)
                                    : undefined
                                }
                                onKeyDown={
                                  canReorder
                                    ? (event) => moveByKeyboard(event, orderTarget, orderable)
                                    : undefined
                                }
                                aria-describedby={
                                  canReorder ? "session-directory-reorder-hint" : undefined
                                }
                                aria-keyshortcuts={
                                  canReorder
                                    ? "Alt+ArrowUp Alt+ArrowDown Shift+F10 ContextMenu"
                                    : "Shift+F10 ContextMenu"
                                }
                                aria-current={selectedId === rowSession.id ? "page" : undefined}
                                onClick={() => {
                                  const openSession = () => {
                                    if (
                                      view.unreadOnly &&
                                      rowSession.readState?.status === "unread"
                                    )
                                      requestReadReview(
                                        rowSession.id,
                                        rowSession.readState,
                                        rowSession.remote
                                          ? `remote:${rowSession.remote.host_id}`
                                          : "desktop-local",
                                      );
                                    hub.select(rowSession.id);
                                  };
                                  if (appNav?.app.leaveWorkspaceIfActive)
                                    void appNav.app.leaveWorkspaceIfActive(openSession);
                                  else openSession();
                                }}
                                aria-description={rowDescription}
                              >
                                <SessionDirectoryEntry
                                  session={rowSession}
                                  sessions={hub.sessions}
                                  selected={selectedId === rowSession.id}
                                  hideIndicators
                                  mergedStatus={trailingStatus}
                                />
                                {rowSession.pinned === true && (
                                  <SessionPinnedMark locale={locale} />
                                )}
                              </Button>
                            </SessionDirectoryHoverCard>
                            {/* A paired host's sessions are managed on that host. */}
                            <SessionDirectoryTrailing
                              session={rowSession}
                              sessions={hub.sessions}
                              workerSessions={workerSessions}
                              teamActivity={leadTeamActivity}
                              resolvedStatus={trailingStatus}
                              local={!owner.remote && sessionVisible}
                              remoteReadStateMarkSupported={
                                rowSession.remote
                                  ? hub.remoteReadStateMarkHosts?.[rowSession.remote.host_id] ===
                                    true
                                  : undefined
                              }
                              onChanged={() => void hub.refresh()}
                              onRemovedFromList={() => {
                                if (currentSessionId.current === rowSession.id)
                                  hub.select(undefined, true);
                                void hub.refresh();
                              }}
                              onOpenFork={() => {
                                const open = () => {
                                  useSessionViewStore
                                    .getState()
                                    .requestPanel(rowSession.id, "actions");
                                  if (hub.selected?.id !== rowSession.id) hub.select(rowSession.id);
                                };
                                if (appNav?.app.leaveWorkspaceIfActive)
                                  void appNav.app.leaveWorkspaceIfActive(open);
                                else open();
                              }}
                              onOpenWorkspace={
                                !owner.remote && owner.path && owner.id === rowSession.workspace_id
                                  ? async () => {
                                      await api.openWorkspaceStoragePath(owner.id, "");
                                    }
                                  : undefined
                              }
                              onConnectTerminal={() => {
                                const open = () => {
                                  useSessionViewStore
                                    .getState()
                                    .requestPanel(rowSession.id, "terminal");
                                  if (hub.selected?.id !== rowSession.id) hub.select(rowSession.id);
                                };
                                if (appNav?.app.leaveWorkspaceIfActive)
                                  void appNav.app.leaveWorkspaceIfActive(open);
                                else open();
                              }}
                              onOpenIntegrations={
                                appNav ? () => appNav.app.openSettings("integrations") : undefined
                              }
                              onOpenWorkspaces={
                                appNav ? () => appNav.app.navigateGlobal("workspaces") : undefined
                              }
                              onOpenLeadPanel={(targetSessionId) => {
                                const open = () => {
                                  const target = hub.sessions.find(
                                    (item) =>
                                      item.id === targetSessionId ||
                                      item.indexedSessionIds?.includes(targetSessionId),
                                  );
                                  const resolvedId = target?.id ?? targetSessionId;
                                  if (target) useSessionViewStore.getState().revealSession(target);
                                  useSessionViewStore
                                    .getState()
                                    .requestPanel(resolvedId, "actions");
                                  if (hub.selected?.id !== resolvedId) hub.select(resolvedId);
                                };
                                if (appNav?.app.leaveWorkspaceIfActive)
                                  void appNav.app.leaveWorkspaceIfActive(open);
                                else open();
                              }}
                              onDeleted={() => {
                                if (hub.selected?.id === rowSession.id) hub.select(undefined, true);
                                void hub.refresh();
                              }}
                            />
                          </div>
                        </DirectoryAgentFilterSlot>
                      );
                    }}
                  />
                  {(project?.toggle || !!overflowStart) && (
                    <DirectoryAgentFilterSlot
                      from={overflowStart}
                      visible={!!project?.toggle && agentMotion.isVisible(overflowSlot)}
                    >
                      <ProjectSessionOverflow
                        expanded={!!view.expandedProjects[group.id]}
                        onToggle={() => view.toggleProjectSessions(group.id)}
                        locale={locale}
                        activity={overflowActivity}
                        className="min-h-8 pl-5"
                      />
                    </DirectoryAgentFilterSlot>
                  )}
                </CollapsibleContent>
                <DirectoryAgentFilterSlot from={groupStart} visible={groupVisible}>
                  <div className="h-1" aria-hidden="true" />
                </DirectoryAgentFilterSlot>
              </Collapsible>
            </Fragment>
          );
        })}
        {hub.enabled && !hub.loading && !hasCatalogReadError && !agentMotion.displayed.length && (
          <div className="session-directory-empty p-[18px_10px] text-center text-muted-foreground">
            <p>{tr(hub.sessions.length ? "sessions.noMatches" : "sessions.noSessions")}</p>
            {hub.sessions.length > 0 && (
              <Button variant="ghost" onClick={view.resetFilters}>
                {tr("sessions.clearFilters")}
              </Button>
            )}
          </div>
        )}
        {scanning && (
          <p
            className="session-directory-empty flex items-center justify-center gap-2 px-2.5 py-4 text-center text-muted-foreground"
            role="status"
            aria-label={!slowScan ? tr("conversations.scanning") : undefined}
          >
            <LoaderCircle
              className="size-3.5 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
            {slowScan && tr("conversations.scanning")}
          </p>
        )}
        {workerDrop.upperRemoveActive && (
          <div
            data-worker-remove-banner=""
            className="worker-remove-drop-banner pointer-events-none sticky bottom-2 z-20 mx-1 rounded-lg px-3 py-1.5 text-center text-xs font-semibold shadow-sm"
          >
            {drawerCopy.dropToRemove}
          </div>
        )}
      </div>
      <SidebarWorkerDrawer
        model={drawerModel}
        access={hostAccess}
        directoryRef={directoryRef}
        selectedSessionId={selectedId}
        workerCandidateSessions={ownerLeadGroup?.sessions ?? []}
        dropState={workerDrop.drawerDropState}
        operationBusy={workerDrop.operationBusy}
        transientOverTenNotice={workerDrop.transientOverTenNotice}
        statusRevision={drawerStatusRevision}
        onSelectSession={(id) => hub.select(id)}
        onOpenSettings={(leadSessionId) => {
          useSessionViewStore.getState().requestPanel(leadSessionId, "actions");
          if (hub.selected?.id !== leadSessionId) hub.select(leadSessionId);
        }}
        onChanged={() => hub.refresh()}
        onConnectTerminal={(sessionId) => {
          useSessionViewStore.getState().requestPanel(sessionId, "terminal");
          if (hub.selected?.id !== sessionId) hub.select(sessionId);
        }}
        onOpenIntegrations={appNav ? () => appNav.app.openSettings("integrations") : undefined}
        onOpenWorkspaces={appNav ? () => appNav.app.navigateGlobal("workspaces") : undefined}
        onOpenLeadPanel={(targetSessionId) => {
          const target = hub.sessions.find(
            (item) =>
              item.id === targetSessionId || item.indexedSessionIds?.includes(targetSessionId),
          );
          const resolvedId = target?.id ?? targetSessionId;
          if (target) useSessionViewStore.getState().revealSession(target);
          useSessionViewStore.getState().requestPanel(resolvedId, "actions");
          if (hub.selected?.id !== resolvedId) hub.select(resolvedId);
        }}
        onStartRemoveDrag={workerDrop.startRemoveDrag}
        onFinishDrag={workerDrop.finishWorkerDrag}
        onDragOver={workerDrop.handleDrawerDragOver}
        onDragLeave={workerDrop.handleDrawerDragLeave}
        onDrop={(event) => void workerDrop.handleDrawerDrop(event)}
        onWorkerDetailsChange={handleWorkerDetailsChange}
        onRequestRemoveWorker={(leadId, worker, detail) =>
          void workerDrop.requestRemoveWorker(leadId, worker, detail)
        }
      />
    </div>
  );
}
