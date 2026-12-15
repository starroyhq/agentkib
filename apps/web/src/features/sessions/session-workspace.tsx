import { sessionProviderPolicyDisabled } from "@agentkib/session-ui";
import {
  homeSessionCopy,
  IconAction,
  hasMetadataOnlySessionHistory,
  sessionDegradationEntry,
  newSessionAgentOf,
  createNewSessionDraftStore,
  newSessionCopy,
  type SessionDegradationDraft,
  type NewSessionDraftStore,
  type NewSessionTarget,
  PendingCenter,
  requestReadStateRefresh,
  SessionActivityButton,
  SessionActivitiesProvider,
  SessionHeaderStatus,
  SessionPanelToolbarEnd,
  subscribeSessionForegroundRefresh,
  useUserTodos,
  userTodoCopy,
} from "@agentkib/session-ui";
import { WebHistorySearchTrigger } from "@/features/conversation/features/history/web-history-search";
import { Outlet, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  PanelRight,
  House,
  MoreHorizontal,
  Plus,
  SquarePen,
  Settings2,
  LogOut,
  Monitor,
} from "lucide-react";
import { SessionCatalog } from "@/features/conversation/features/catalog/session-catalog";
import { SessionRowMenu } from "@/features/conversation/features/catalog/session-row-menu";
import { Button } from "@agentkib/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@agentkib/ui/dialog";
import { useSession } from "@/features/conversation/web-session-context";
import { SessionPanelsContext } from "@agentkib/session-ui";
import { sessionDisplayState } from "@/features/conversation/web-session-display";
import { sessionCopyForSurface } from "@/features/conversation/session-copy";
import { webLayoutCopy } from "@agentkib/session-ui";
import { cn } from "@/features/conversation/lib/utils";
import { sessionAccessCopy } from "./session-access-copy";
import { HomeAttentionProvider, useHomeAttention } from "./home/home-attention";
import { canStartSessions, HomeViewContext } from "./home/session-home";
import { useMediaQuery } from "./home/use-media-query";
import { NewSessionEntryContext, newSessionEntryStatus } from "./new-session/new-session-pane";

// Preserve the full toolbar hit area while centering the icon on wider screens.
const sessionActionButtonClass =
  "session-panel-action relative size-11 rounded-lg p-0 text-muted-foreground aria-expanded:text-foreground sm:h-9 md:w-auto md:px-2.5 lg:after:invisible lg:after:pl-[1.375rem] lg:after:content-[attr(aria-label)] lg:[&>svg]:absolute";

export function SessionWorkspace() {
  return (
    <HomeAttentionProvider>
      <WorkspaceShell />
    </HomeAttentionProvider>
  );
}

function WorkspaceShell() {
  const session = useSession();
  const {
    t,
    access,
    refresh,
    post,
    pendingSessions,
    sessions,
    workspaces,
    selected,
    choose,
    locale,
    indexEnabled,
    currentTitle,
    currentWorkspace,
    leaveSession,
    setModal,
  } = session;
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useLocation({ select: (location) => location.pathname });
  const creating = pathname === "/sessions/new";
  const reading = !creating && pathname.startsWith("/sessions/") && pathname !== "/sessions/";
  const inDetail = creating || reading;
  const metadataSession =
    indexEnabled && reading
      ? sessions.find(
          (record) =>
            hasMetadataOnlySessionHistory(record) &&
            !("remote" in record && record.remote) &&
            !session.excludedSessionIds.has(record.id) &&
            pathname === `/sessions/${encodeURIComponent(record.id)}`,
        )
      : undefined;
  const disabledSelection = sessionProviderPolicyDisabled(
    access,
    (metadataSession ?? session.current)?.agent,
  );
  const [filesRequested, setFilesOpen] = useState(false);
  const currentRoute =
    reading && !!selected && pathname === `/sessions/${encodeURIComponent(selected)}`;
  const canShowFiles = reading && !!selected && !!access?.device?.files;
  // Navigation and selection can arrive in either order.
  const filesOpen = filesRequested && canShowFiles && currentRoute;
  const [actionsOpen, setActionsOpen] = useState(false);
  const requestedActions = useRef<string | undefined>(undefined);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const logoutLocked = useRef(false);
  const mounted = useRef(false);
  const logoutTrigger = useRef<HTMLButtonElement | null>(null);
  const cancelLogout = useRef<HTMLButtonElement | null>(null);
  const logoutDescriptionId = useId();
  const accessCopy = sessionAccessCopy[locale];
  const home = homeSessionCopy(locale);
  const attention = useHomeAttention();
  const needsYou = attention?.groups.needsYou.length ?? 0;
  const todoCount = useUserTodos()?.summary?.count ?? 0;
  const homeLabel = [
    home.home,
    needsYou ? `${home.needsYou} ${needsYou}` : undefined,
    todoCount ? `${userTodoCopy(locale).groupTitle} ${todoCount}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  // At phone width the home and the directory take turns; wider screens show both.
  const [phoneView, setPhoneView] = useState<"home" | "all">("home");
  const [newTarget, setNewTarget] = useState<Partial<NewSessionTarget>>();
  const [continuedDraft, setContinuedDraft] = useState<{
    agent: NonNullable<NewSessionTarget["agent"]>;
    scope: string;
    client: typeof session.client;
    store: NewSessionDraftStore;
  }>();
  const [agentFilter, setAgentFilter] = useState("all");
  const canCreate = canStartSessions(access);
  const newEntryStatus = newSessionEntryStatus(session);
  const newEntryDisabled = !!newEntryStatus || !!session.error;
  const current =
    metadataSession ??
    (currentRoute && session.current?.id === selected ? session.current : undefined);
  const continuingAgent = sessionDegradationEntry(current?.agent)?.agent;
  const scopedAgent = continuingAgent ?? continuedDraft?.agent;
  const continuationScope =
    canCreate &&
    access?.device?.id &&
    scopedAgent &&
    !access.disabledSessionProviders?.[scopedAgent]
      ? JSON.stringify([
          access.bootId,
          access.device.id,
          access.historySearch,
          access.historySearchScope,
        ])
      : undefined;
  const activeContinuedDraft =
    continuedDraft &&
    continuedDraft.scope === continuationScope &&
    continuedDraft.client === session.client
      ? continuedDraft.store
      : undefined;
  const wasCreating = useRef(false);
  useEffect(() => {
    if ((wasCreating.current && !creating) || (continuedDraft && !activeContinuedDraft))
      setContinuedDraft(undefined);
    wasCreating.current = creating;
  }, [creating, continuedDraft, activeContinuedDraft]);
  const homeView = useMemo(() => ({ showAll: () => setPhoneView("all") }), []);
  // On a wide screen the home beside the directory already lists the unread results.
  const wide = useMediaQuery("(min-width: 768px)", true);
  const homeBeside = wide && !inDetail;
  const newLabel = newSessionCopy(locale).newSession;
  // A decision whose outcome is unknown marks its session in the directory as well.
  const pendingMarks = useMemo(
    () => ({
      ...pendingSessions,
      ...Object.fromEntries([...(attention?.replies.unconfirmed ?? [])].map((id) => [id, true])),
    }),
    [pendingSessions, attention?.replies.unconfirmed],
  );
  function goNew() {
    if (creating || newEntryDisabled) return;
    const current = reading ? session.current : undefined;
    const remote = current && "remote" in current && current.remote;
    const agent = [agentFilter, current?.agent]
      .map(newSessionAgentOf)
      .find((value) => value && !access?.disabledSessionProviders?.[value]);
    setContinuedDraft(undefined);
    setNewTarget(remote ? undefined : { workspaceId: current?.workspace_id, agent });
    leaveSession();
    void navigate({ to: "/sessions/new" });
  }
  const continueInNewSession =
    !newEntryDisabled &&
    continuationScope &&
    current &&
    continuingAgent &&
    !("remote" in current && current.remote) &&
    workspaces?.some(
      (workspace) =>
        workspace.id === current.workspace_id && !("remote" in workspace && workspace.remote),
    )
      ? (draft: SessionDegradationDraft) => {
          const target = { agent: continuingAgent, workspaceId: current.workspace_id };
          const store = createNewSessionDraftStore();
          store.update(() => ({
            target,
            text: draft.text,
            files: [...draft.files],
            historyReferences: [...draft.references],
          }));
          setContinuedDraft({
            agent: continuingAgent,
            scope: continuationScope,
            client: session.client,
            store,
          });
          setNewTarget(target);
          leaveSession();
          void navigate({ to: "/sessions/new" });
        }
      : undefined;
  const metadataTitle = metadataSession ? metadataSession.title || t.untitled : undefined;
  function goHome() {
    leaveSession();
    setPhoneView("home");
    void navigate({ to: "/sessions" });
  }
  useEffect(() => {
    if (!disabledSelection) return;
    leaveSession();
    setPhoneView("home");
    void navigate({ to: "/sessions", replace: true });
  }, [disabledSelection, leaveSession, navigate]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!canShowFiles) setFilesOpen(false);
  }, [canShowFiles]);
  useEffect(() => {
    setActionsOpen(!!selected && requestedActions.current === selected);
    requestedActions.current = undefined;
  }, [selected]);
  useEffect(() => {
    if (selected) return;
    return subscribeSessionForegroundRefresh(() => void refresh(false, true));
  }, [refresh, selected]);
  useEffect(() => {
    if (!session.modal) return;
    // An incoming approval must not compete with the fullscreen file panel's
    // focus trap. Keep the existing global dialog as the sole modal surface.
    setFilesOpen(false);
    setActionsOpen(false);
    setLogoutOpen(false);
  }, [session.modal]);
  function closeLogout() {
    if (logoutLocked.current) return;
    setLogoutOpen(false);
    setLogoutFailed(false);
  }
  async function endAccess() {
    if (logoutLocked.current || session.busy) return;
    logoutLocked.current = true;
    setLogoutPending(true);
    setLogoutFailed(false);
    try {
      await post("logout", {});
    } catch {
      // A thrown request failure is shown as an unconfirmed logout below.
    } finally {
      logoutLocked.current = false;
      if (mounted.current) {
        setLogoutPending(false);
        // post handles transport errors internally. A confirmed access change
        // leaves this workspace through SessionShell; staying here is not success.
        setLogoutFailed(true);
      }
    }
  }
  const copy = webLayoutCopy[locale];
  const status = sessionDisplayState(session, "web");
  const content = (
    <SessionPanelsContext
      value={{
        filesOpen: filesOpen && !session.modal,
        setFilesOpen,
        actionsOpen: actionsOpen && !session.modal,
        setActionsOpen,
        statusOutsideComposer:
          reading && (status.offline || (session.streamReconnecting && !session.error)),
      }}
    >
      <div data-session-panel-shell="" className="flex min-h-0 flex-1 flex-col">
        <header className="flex min-h-16 shrink-0 items-center border-b">
          <div
            className={cn(
              "items-center gap-3 px-4 md:flex md:w-[280px] md:shrink-0 md:border-r",
              inDetail ? "hidden" : "flex flex-1 md:flex-none",
            )}
          >
            <Button
              variant="bare"
              size="content"
              className="min-h-11 flex-1 justify-start gap-3 rounded-lg"
              aria-label={`AgentKib · ${home.home}`}
              title={home.home}
              onClick={goHome}
            >
              <span
                aria-hidden="true"
                className="grid size-8 place-items-center rounded-xl bg-foreground font-bold text-background"
              >
                K
              </span>
              <strong className="text-sm">AgentKib</strong>
            </Button>
            <Button
              variant="ghost"
              className="hidden size-11 p-0 md:inline-flex"
              aria-label={t.preferences}
              onClick={() => setModal("preferences")}
            >
              <Settings2 />
            </Button>
          </div>
          {!inDetail && <h1 className="hidden px-5 text-sm font-medium md:block">{home.home}</h1>}
          {creating && (
            <div className="flex min-w-0 flex-1 items-center gap-1 px-2 md:px-5">
              <Button
                variant="ghost"
                className="size-11 p-0 md:hidden"
                aria-label={t.back}
                onClick={goHome}
              >
                <ArrowLeft />
              </Button>
              <h1 className="truncate text-sm font-semibold">{newLabel}</h1>
            </div>
          )}
          {reading && (
            <div className="flex min-w-0 flex-1 items-center gap-1 px-2 md:px-5">
              <Button
                variant="ghost"
                className="size-11 p-0 md:hidden"
                aria-label={t.back}
                onClick={() => {
                  leaveSession();
                  void navigate({ to: "/sessions" });
                }}
              >
                <ArrowLeft />
              </Button>
              <div className="min-w-0 flex-1 py-2">
                <h1
                  className="truncate text-sm font-semibold"
                  title={metadataTitle ?? currentTitle}
                >
                  {metadataTitle ?? currentTitle}
                </h1>
                {!metadataSession && (
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      className="max-w-[45%] truncate md:max-w-40"
                      title={currentWorkspace?.path}
                    >
                      {currentWorkspace?.name}
                    </span>
                    <SessionHeaderStatus
                      locale={locale}
                      status={status}
                      reconnecting={session.streamReconnecting && !session.error}
                      live={session.live?.sessionId === selected ? session.live : undefined}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
          <div
            className={cn(
              "flex shrink-0 items-center gap-0.5 pr-2 md:gap-2 md:pr-5",
              reading ? "session-panel-actions" : "md:ml-auto",
            )}
          >
            <PendingCenter
              compact
              session={session}
              copy={sessionCopyForSurface(locale, "web")}
              needsYou={attention?.groups.needsYou}
              onNavigate={(sessionId) => {
                void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
              }}
              onNavigateTodoSource={(sessionId) => {
                if (
                  !sessions.some(
                    ({ id, availability }) => id === sessionId && availability === "readable",
                  )
                )
                  void refresh(false, true);
                void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
              }}
            />
            {reading && !metadataSession ? (
              <>
                <IconAction
                  label={copy.actions}
                  render={
                    <Button
                      variant="ghost"
                      className={sessionActionButtonClass}
                      data-dialog-return-focus="true"
                      aria-expanded={actionsOpen}
                      onClick={() => setActionsOpen(true)}
                    />
                  }
                >
                  <MoreHorizontal />
                </IconAction>
                <SessionActivityButton
                  sessionId={selected}
                  locale={locale}
                  Button={Button}
                  variant="ghost"
                  className="session-panel-action size-11 rounded-lg p-0 text-muted-foreground aria-expanded:text-foreground sm:size-9"
                />
                <SessionPanelToolbarEnd>
                  {access?.device?.files && (
                    <IconAction
                      label={copy.files}
                      render={
                        <Button
                          variant={filesOpen ? "secondary" : "ghost"}
                          className={sessionActionButtonClass}
                          aria-expanded={filesOpen}
                          onClick={() => setFilesOpen(!filesOpen)}
                        />
                      }
                    >
                      <PanelRight />
                    </IconAction>
                  )}
                </SessionPanelToolbarEnd>
              </>
            ) : (
              <Button
                variant="ghost"
                className="size-11 p-0 md:hidden"
                aria-label={t.preferences}
                onClick={() => setModal("preferences")}
              >
                <Settings2 />
              </Button>
            )}
          </div>
        </header>
        {!inDetail && (
          <div className="flex items-center gap-3 border-b px-4 py-2 md:hidden">
            <div role="group" className="inline-flex rounded-xl bg-muted p-0.5">
              {(["home", "all"] as const).map((view) => (
                <Button
                  key={view}
                  variant="bare"
                  size="content"
                  aria-pressed={phoneView === view}
                  className={cn(
                    "min-h-10 rounded-[10px] px-4 text-sm",
                    phoneView === view
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground",
                  )}
                  onClick={() => setPhoneView(view)}
                >
                  {view === "home" ? home.home : home.allSessions}
                </Button>
              ))}
            </div>
            {!wide && canCreate && (
              <Button
                className="ml-auto size-11 rounded-full p-0"
                aria-label={newLabel}
                disabled={newEntryDisabled}
                data-session-disabled-icon={newEntryDisabled || undefined}
                onClick={goNew}
              >
                <Plus className="size-5" />
              </Button>
            )}
          </div>
        )}
        {session.catalogNotice && (
          <p role="status" className="border-b px-4 py-3 text-sm text-muted-foreground">
            {session.c.excludedSession}
          </p>
        )}
        <div className="flex min-h-0 flex-1">
          <aside
            className={cn(
              "flex min-h-0 w-full shrink-0 flex-col border-r bg-sidebar md:w-[280px]",
              (inDetail || phoneView === "home") && "hidden md:flex",
            )}
          >
            <div className="hidden px-3 pt-4 md:block">
              <Button
                variant="ghost"
                aria-label={homeLabel}
                aria-current={!inDetail ? "page" : undefined}
                className={cn(
                  "relative h-11 w-full justify-start gap-2 rounded-lg px-3",
                  !inDetail && "bg-background text-foreground shadow-xs ring-1 ring-border",
                )}
                onClick={goHome}
              >
                <House className="size-4" aria-hidden="true" />
                <span className="min-w-0 truncate">{home.home}</span>
                {needsYou + todoCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute end-3 grid h-5 min-w-5 place-items-center rounded-full bg-amber-600 px-1 text-[11px] font-semibold tabular-nums text-white"
                  >
                    {needsYou + todoCount}
                  </span>
                )}
              </Button>
              {wide && (
                <button
                  type="button"
                  aria-current={creating && !newEntryStatus ? "page" : undefined}
                  disabled={newEntryDisabled}
                  data-session-disabled-action={newEntryDisabled || undefined}
                  className={cn(
                    "mt-1.5 flex h-9 min-h-9 w-full items-center gap-2 rounded-[0.625rem] px-3 text-left text-[0.8125rem] font-[520] hover:bg-sidebar-accent/70 active:bg-sidebar-accent focus-visible:outline-sidebar-ring disabled:cursor-not-allowed",
                    creating &&
                      !newEntryStatus &&
                      "bg-sidebar-accent font-semibold text-sidebar-accent-foreground",
                  )}
                  onClick={goNew}
                >
                  <SquarePen size={16} strokeWidth={1.8} className="shrink-0" aria-hidden />
                  <span className="min-w-0 truncate">{newLabel}</span>
                </button>
              )}
            </div>
            <SessionCatalog
              historySearch={<WebHistorySearchTrigger />}
              onRetry={() => {
                requestReadStateRefresh(session.client, selected);
                void refresh(true);
              }}
              readContext={session.client}
              pendingSessions={pendingMarks}
              sessions={sessions}
              workspaces={workspaces}
              selected={selected}
              onAgentFilterChange={setAgentFilter}
              onSelect={(id) => {
                const record = sessions.find((candidate) => candidate.id === id);
                if (!hasMetadataOnlySessionHistory(record)) void choose(id);
                void navigate({
                  to: "/sessions/$sessionId",
                  params: { sessionId: id },
                  resetScroll: false,
                });
              }}
              locale={locale}
              indexEnabled={indexEnabled}
              status={session.catalogStatus}
              complete={session.catalogMeta?.complete}
              incompleteSources={session.catalogMeta?.incompleteSources}
              sourceIssues={session.catalogMeta?.sourceIssues}
              rowMenu={(row) => (
                <SessionRowMenu
                  session={row}
                  sidebar
                  onRemovedFromList={(id) => {
                    if (router.state.location.pathname === `/sessions/${encodeURIComponent(id)}`)
                      goHome();
                  }}
                  onOpenFork={() => {
                    if (selected === row.id) {
                      setActionsOpen(true);
                      return;
                    }
                    requestedActions.current = row.id;
                    void choose(row.id);
                    void navigate({ to: "/sessions/$sessionId", params: { sessionId: row.id } });
                  }}
                />
              )}
              execution={session.showExecution}
              onExecutionChange={session.setShowExecution}
              reviewLane={!homeBeside}
            />
            <footer className="flex items-center gap-3 border-t p-4">
              <span className="grid size-9 place-items-center rounded-lg border bg-background">
                <Monitor className="size-4 text-muted-foreground" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-xs text-muted-foreground">{t.device}</div>
                <div className="truncate text-xs font-medium">{access?.device?.name}</div>
              </div>
              <IconAction
                label={t.logout}
                render={
                  <Button
                    ref={logoutTrigger}
                    className="size-11"
                    variant="ghost"
                    size="icon"
                    aria-haspopup="dialog"
                    disabled={logoutPending || session.busy}
                    onClick={() => {
                      if (logoutLocked.current || session.busy) return;
                      setFilesOpen(false);
                      setActionsOpen(false);
                      setLogoutFailed(false);
                      setLogoutOpen(true);
                    }}
                  />
                }
              >
                <LogOut className="size-4" />
              </IconAction>
            </footer>
          </aside>
          <main
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
              inDetail || phoneView === "home" ? "flex" : "hidden md:flex",
            )}
          >
            <HomeViewContext value={homeView}>
              <NewSessionEntryContext
                value={{
                  initial: newTarget,
                  continuedDraft: activeContinuedDraft,
                  onContinueInNewSession: continueInNewSession,
                }}
              >
                {!disabledSelection && <Outlet />}
              </NewSessionEntryContext>
            </HomeViewContext>
          </main>
        </div>
      </div>
      <Dialog open={logoutOpen && !session.modal} onOpenChange={(open) => !open && closeLogout()}>
        <DialogContent
          showCloseButton={false}
          initialFocus={cancelLogout}
          finalFocus={logoutTrigger}
          aria-describedby={logoutDescriptionId}
          aria-busy={logoutPending || undefined}
        >
          <DialogHeader>
            <DialogTitle>{accessCopy.title}</DialogTitle>
          </DialogHeader>
          <p id={logoutDescriptionId} className="text-sm text-muted-foreground">
            {accessCopy.description}
          </p>
          {logoutFailed && (
            <p role="alert" className="text-sm text-destructive-text">
              {accessCopy.failed}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={cancelLogout}
              variant="outline"
              disabled={logoutPending}
              onClick={closeLogout}
            >
              {accessCopy.cancel}
            </Button>
            <Button
              variant="destructive"
              disabled={logoutPending || session.busy}
              onClick={() => void endAccess()}
            >
              {logoutPending ? accessCopy.pending : accessCopy.confirm}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </SessionPanelsContext>
  );
  return (
    <SessionActivitiesProvider session={session} visible={currentRoute && !disabledSelection}>
      {content}
    </SessionActivitiesProvider>
  );
}
