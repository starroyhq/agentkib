import {
  EmbeddedSessionLoading,
  EmbeddedSessionShell,
  useEmbeddedEmptySelection,
  useEmbeddedSessionSelection,
  useEmbeddedSessionShell,
  useExternalSessionNavigation,
} from "@agentkib/session-ui";
import { isSessionListed } from "@agentkib/session-catalog";
import {
  ComposerPrimaryAction,
  PendingCenter,
  presentHistoryFailure,
  requestReadStateRefresh,
  sessionContinuationCopy,
  sessionContinuationRegistration,
  SessionComposerInput,
  SessionComposerToolbar,
  SessionDetail,
  SessionActivitiesProvider,
  SessionPlatformProvider,
  SessionDegradationSlot,
  sessionDegradationEntry,
  sessionDegradationMemory,
  type ComposerDegradation,
  WorkerDisplayNameProvider,
  type WorkerDisplaySession,
} from "@agentkib/session-ui";
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import type { ConversationCatalog, WebClient } from "@agentkib/web-client";
import type { SupportedLocale as Locale } from "@/core/types";
import { SessionProvider, useSession } from "./desktop-session-context";
import { SessionReader } from "./features/sessions/desktop-session-reader";
import { SessionDialogs } from "./desktop-session-dialogs";
import { Button } from "@agentkib/ui/button";
import { useSessionNavigate } from "./desktop-session-navigation";
import { ConversationWindowTools } from "../conversation-window-tools";
import {
  useConversationDisplayLive,
  useConversationDraft,
  useDesktopConversationWindow,
} from "../DesktopConversationWindow";
import { desktopReadScope } from "../read-state-scope";
import {
  connectionManagementUnavailableReason,
  resolveSessionProvider,
  sessionConnectionPanels,
  sessionProviderControlsDisabled,
  useSessionPlatform,
  webLayoutCopy,
  type ContinueInNewSession,
} from "@agentkib/session-ui";
import { useSessionViewStore } from "../session-view-store";
import { sessionCopy } from "./session-copy";
import { useDesktopSessionPlatform } from "./session-platform";

export type { ConversationClientBridge, WebClient } from "@agentkib/web-client";
export type ConversationPanel = "files" | "actions" | "search" | "terminal";
export interface EmbeddedConversationHandle {
  openPanel: (panel: ConversationPanel) => void;
}
export interface EmbeddedConversationProps {
  controlsRef?: Ref<EmbeddedConversationHandle>;
  initialPanel?: ConversationPanel;
  onInitialPanelConsumed?: () => void;
  client: WebClient;
  sessionId?: string;
  readInitialCatalog?: (sessionId: string) => ConversationCatalog | undefined;
  observeCatalog?: (receive: (catalog: ConversationCatalog) => void) => () => void;
  /** Sidebar-visible sessions kept in sync with the host directory for Worker display names. */
  sidebarSessions?: readonly WorkerDisplaySession[];
  /** Changes only when the host explicitly requests a conversation refresh. */
  refreshRevision?: number;
  locale: Locale;
  /** Also open program-started sessions, as the directory option allows. */
  showExecution?: boolean;
  onSessionChange: (sessionId?: string) => void;
  onCatalogChange?: () => void;
  onContinueInNewSession?: ContinueInNewSession;
}
const EmbeddedContext = createContext<
  | (EmbeddedConversationProps & {
      externalNavigation: { current: boolean };
    })
  | null
>(null);
function useEmbedded() {
  const value = useContext(EmbeddedContext);
  if (!value) throw new Error("EmbeddedConversation is missing");
  return value;
}
function EmbeddedRoot() {
  const { client, locale, sessionId, showExecution, readInitialCatalog, observeCatalog } =
    useEmbedded();
  const platform = useDesktopSessionPlatform(client);
  return (
    <SessionPlatformProvider platform={platform}>
      <SessionProvider
        client={client}
        embedded
        initialLocale={locale}
        initialSessionId={sessionId}
        readInitialCatalog={readInitialCatalog}
        observeCatalog={observeCatalog}
        showExecution={showExecution}
      >
        <EmbeddedShell />
      </SessionProvider>
    </SessionPlatformProvider>
  );
}
function EmbeddedShell() {
  const props = useEmbedded();
  const session = useSession();
  const windowConversation = useDesktopConversationWindow();
  const { refresh: refreshSession, setHistorySearchOpen } = session;
  useEffect(() => {
    const current =
      session.capabilities?.sessionId === session.selected ? session.capabilities : undefined;
    windowConversation?.publishCapabilities(current);
    return () => windowConversation?.publishCapabilities(undefined);
  }, [windowConversation, session.capabilities, session.selected]);
  const platform = useSessionPlatform();
  const provider = resolveSessionProvider(
    session.current?.id === session.selected ? session.current : undefined,
    session.capabilities,
  );
  const providerDisabled = sessionProviderControlsDisabled(
    session.access,
    session.current?.id === session.selected ? session.current.agent : undefined,
    session.capabilities?.sessionId === session.selected ? session.capabilities.reason : undefined,
  );
  useEffect(() => {
    const selectedId = session.selected;
    const reportedProjectAgent =
      selectedId && session.capabilities?.sessionId === selectedId
        ? session.capabilities.provider?.projectAgent
        : undefined;
    if (!selectedId || !reportedProjectAgent) return;
    useSessionViewStore.getState().setActiveSessionProjectAgent({
      sessionId: selectedId,
      lead: reportedProjectAgent.lead === true,
      worker: reportedProjectAgent.worker === true,
      providerDisabled,
    });
  }, [session.selected, session.capabilities, providerDisabled]);
  const terminal = sessionConnectionPanels(provider?.connection?.kind, platform)?.terminal;
  const terminalUnavailable = connectionManagementUnavailableReason(session.access, session.locale);
  const { sessionId } = props;
  const navigate = useSessionNavigate();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [statusInToolbar, setStatusInToolbar] = useState(false);
  const refresh = useCallback(() => {
    requestReadStateRefresh("desktop-local", sessionId);
    void refreshSession(true, true);
  }, [sessionId, refreshSession]);
  const panels = useEmbeddedSessionShell({
    sessionId: props.sessionId,
    refreshRevision: props.refreshRevision,
    locale: props.locale,
    onCatalogChange: props.onCatalogChange,
    selected: session.selected,
    sessions: session.sessions,
    setLocale: session.setLocale,
    refresh,
    modal: session.modal,
    setTerminalOpen,
  });
  const { filesOpen, setFilesOpen, setActionsOpen } = panels;
  useImperativeHandle(
    props.controlsRef,
    () => ({
      openPanel(panel) {
        if (panel === "search") {
          setHistorySearchOpen(true);
          return;
        }
        if (!session.selected) return;
        if (panel === "files" && session.access?.device?.files) setFilesOpen(true);
        if (panel === "actions") setActionsOpen(true);
        if (panel === "terminal" && terminal && !terminalUnavailable) setTerminalOpen(true);
      },
    }),
    [
      session.selected,
      terminal,
      terminalUnavailable,
      session.access?.device?.files,
      setActionsOpen,
      setFilesOpen,
      setHistorySearchOpen,
    ],
  );
  const panelRequest = useMemo(
    () => ({ panel: props.initialPanel, sessionId: props.sessionId }),
    [props.initialPanel, props.sessionId],
  );
  const consumedPanel = useRef<typeof panelRequest | undefined>(undefined);
  useEffect(() => {
    if (
      !panelRequest.panel ||
      !panelRequest.sessionId ||
      consumedPanel.current === panelRequest ||
      session.selected !== panelRequest.sessionId ||
      session.current?.id !== panelRequest.sessionId ||
      session.access?.status !== "approved"
    )
      return;
    if (panelRequest.panel === "terminal") {
      if (!terminal) {
        consumedPanel.current = panelRequest;
        props.onInitialPanelConsumed?.();
        return;
      }
      if (
        !session.online ||
        !session.controlReady ||
        session.live?.sessionId !== panelRequest.sessionId ||
        session.busy ||
        !!session.modal ||
        session.notice === "uncertain" ||
        session.live.status === "outcome-unknown" ||
        session.live.reason === "control-outcome-unconfirmed" ||
        session.access.protocolVersion !== 2 ||
        !session.access.experimentalEnabled ||
        !session.access.device?.manage
      )
        return;
      setTerminalOpen(true);
    } else if (panelRequest.panel === "actions") setActionsOpen(true);
    else if (panelRequest.panel === "files" && session.access.device?.files) setFilesOpen(true);
    else if (panelRequest.panel === "search") session.setHistorySearchOpen(true);
    consumedPanel.current = panelRequest;
    props.onInitialPanelConsumed?.();
  }, [
    panelRequest,
    props.onInitialPanelConsumed,
    session.selected,
    session.current?.id,
    terminal,
    session.access?.status,
    session.access?.protocolVersion,
    session.access?.experimentalEnabled,
    session.access?.device?.files,
    session.access?.device?.manage,
    session.online,
    session.controlReady,
    session.live?.sessionId,
    session.live?.status,
    session.live?.reason,
    session.busy,
    session.modal,
    session.notice,
    setActionsOpen,
    setFilesOpen,
    session.setHistorySearchOpen,
  ]);
  const showFloatingError =
    session.error && (!statusInToolbar || session.online || session.incompatible);
  const content = (
    <EmbeddedSessionShell
      panels={{
        ...panels,
        terminalOpen,
        setTerminalOpen,
        statusOutsideComposer: statusInToolbar,
      }}
    >
      <ConversationWindowTools
        key={session.selected}
        filesOpen={filesOpen}
        onFilesOpenChange={setFilesOpen}
        onStatusInToolbarChange={setStatusInToolbar}
      />
      <PendingCenter
        compact
        session={session}
        copy={sessionCopy[session.locale]}
        onNavigate={(sessionId) => {
          void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
        }}
        onNavigateTodoSource={(sessionId) => {
          if (
            session.sessions.some(
              ({ id, availability }) => id === sessionId && availability === "readable",
            )
          ) {
            void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
          } else {
            props.onSessionChange(sessionId);
          }
        }}
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        {(showFloatingError || session.catalogNotice) && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex flex-col items-center gap-2 px-4">
            {showFloatingError &&
              (() => {
                const protocolMismatch = session.incompatible;
                const failure = protocolMismatch
                  ? undefined
                  : presentHistoryFailure(session.historyFailure, session.locale);
                const phrase = protocolMismatch
                  ? session.t.lanIncompatible
                  : (failure?.phrase ?? session.t.error);
                const showAction = !failure || failure.action !== "none";
                const actionLabel = failure?.actionLabel ?? session.t.retry;
                return (
                  <p
                    role="alert"
                    data-floating-session-error="true"
                    className="pointer-events-auto flex max-w-3xl flex-wrap items-center gap-3 rounded-xl border border-destructive bg-popover px-4 py-2 text-sm text-destructive-text shadow-md"
                  >
                    <span>{phrase}</span>
                    {showAction && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          requestReadStateRefresh("desktop-local", session.selected);
                          void session.refresh(true);
                        }}
                      >
                        {actionLabel}
                      </Button>
                    )}
                  </p>
                );
              })()}
            {session.catalogNotice && (
              <p
                role="status"
                className="pointer-events-auto rounded-xl border border-border bg-popover px-4 py-2 text-sm text-muted-foreground shadow-sm"
              >
                {session.c.excludedSession}
              </p>
            )}
          </div>
        )}
        <Outlet />
      </div>
      <SessionDialogs />
    </EmbeddedSessionShell>
  );
  return <SessionActivitiesProvider session={session}>{content}</SessionActivitiesProvider>;
}
const noParkedSubscription = () => () => {};

function ReturningConversationComposer({
  id,
  agent,
  showStop,
  degradation,
}: {
  id: string;
  agent?: string;
  showStop: boolean;
  degradation?: ComposerDegradation;
}) {
  const { locale, t } = useSession();
  const windowConversation = useDesktopConversationWindow();
  const draft = useConversationDraft(id);
  if (degradation)
    return (
      <SessionDegradationSlot
        degradation={degradation}
        draft={{ text: draft, files: [], references: [] }}
      />
    );
  return (
    <div className="w-full max-w-3xl shrink-0 self-center">
      <SessionComposerInput
        editorContextKey={id}
        editor={{
          id: "message",
          "aria-label": t.message,
          value: draft,
          onChange: (event) => {
            if (windowConversation?.warmStreams.hasParked(id))
              windowConversation.setDraft(id, event.currentTarget.value);
          },
          placeholder: sessionContinuationRegistration(agent)?.continuationPlaceholder
            ? sessionContinuationCopy(locale).placeholder
            : t.message,
        }}
        toolbar={
          <SessionComposerToolbar
            locale={locale}
            add={{ label: sessionCopy[locale].addContext, disabled: true }}
            action={
              <ComposerPrimaryAction
                kind={showStop ? "stop" : "send"}
                label={showStop ? t.stop : t.send}
                disabled
              />
            }
          />
        }
      />
    </div>
  );
}

function EmbeddedReader() {
  const props = useEmbedded();
  const params = useParams({ strict: false }) as { sessionId?: string };
  const session = useSession();
  const { selected, t } = session;
  const windowConversation = useDesktopConversationWindow();
  const navigate = useSessionNavigate();
  const id = params.sessionId;
  const displayLive = useConversationDisplayLive(id === props.sessionId ? id : undefined);
  const { excluded, readable } = useEmbeddedSessionSelection(props, id, session, navigate);
  // The parked subscription and the window's verified catalog only authorize
  // display of the retained history. The active reader still checks fresh access.
  const preview = useSyncExternalStore(
    windowConversation?.warmStreams.subscribeParked ?? noParkedSubscription,
    () => {
      if (
        !id ||
        id !== props.sessionId ||
        selected === id ||
        excluded ||
        session.error ||
        (session.access && session.access.status !== "approved") ||
        windowConversation?.client !== session.client ||
        !desktopReadScope().ready ||
        !windowConversation.warmStreams.hasParked(id) ||
        !props.readInitialCatalog?.(id)
      )
        return undefined;
      return windowConversation.pageCache.peek(id);
    },
  );
  if (excluded) return null;
  if (id && readable && selected === id)
    return (
      <SessionReader
        onOpenSession={props.onSessionChange}
        onContinueInNewSession={props.onContinueInNewSession}
        displaySessions={props.sidebarSessions}
      />
    );
  if (id && preview) {
    const initialSessions = props.readInitialCatalog?.(id)?.sessions;
    const summary = initialSessions?.find((record) => record.id === id);
    const degradation = sessionDegradationEntry(summary?.agent);
    const evidence = sessionDegradationMemory(session.client).parked(summary);
    const state = degradation?.resolve({
      selected: id,
      current: summary,
      live: displayLive,
      preview: true,
      retainedWriteState: evidence?.presentation,
      writeRefusal: evidence?.refusal,
    });
    const card =
      degradation && state?.kind === "replacement"
        ? { state, copy: degradation.copy[session.locale] }
        : undefined;
    const partial = card && preview.warnings.includes("history.warning.partial");

    const previewSessions =
      props.sidebarSessions ??
      (session.sessions.length
        ? session.sessions
        : initialSessions?.filter((record) =>
            isSessionListed(record, { execution: props.showExecution }),
          )) ??
      [];
    return (
      <WorkerDisplayNameProvider
        sessions={previewSessions}
        leadId={id}
        untitled={t.untitled}
        displayTitle={session.displaySessionTitle}
      >
        <SessionDetail
          layout="desktop"
          sessionId={id}
          locale={session.locale}
          labels={t}
          jumpLabel={webLayoutCopy[session.locale].jumpToLatest}
          viewportRef={session.scroll}
          history={{
            page: preview,
            live: displayLive,
            externalTurn: summary?.externalTurn,
            localCacheOnly: partial && preview.events.length ? card.copy.cached : undefined,
            unavailable:
              partial && !preview.events.length ? (
                <SessionDegradationSlot
                  degradation={card}
                  label={card.copy.cold}
                  draft={{ text: "", files: [], references: [] }}
                />
              ) : undefined,
          }}
          composer={
            <ReturningConversationComposer
              id={id}
              agent={summary?.agent}
              showStop={!!(displayLive?.stopEnabled && displayLive.turnId)}
              degradation={card}
            />
          }
        />
      </WorkerDisplayNameProvider>
    );
  }
  return <EmbeddedSessionLoading label={t.loading} />;
}

function EmbeddedEmpty() {
  const props = useEmbedded();
  const { leaveSession, t } = useSession();
  useEmbeddedEmptySelection(props, leaveSession);
  return <p className="p-6 text-sm text-muted-foreground">{t.sessions}</p>;
}
const root = createRootRoute({ component: EmbeddedRoot });
const reader = createRoute({
  getParentRoute: () => root,
  path: "/sessions/$sessionId",
  component: EmbeddedReader,
});
const empty = createRoute({
  getParentRoute: () => root,
  path: "/sessions",
  component: EmbeddedEmpty,
});
const routeTree = root.addChildren([reader, empty]);

/** Full conversation controls, without Web pairing, appearance or catalog chrome. */
export function EmbeddedConversation(props: EmbeddedConversationProps) {
  const externalNavigation = useExternalSessionNavigation(props.sessionId);
  const [router] = useState(() =>
    createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: [
          props.sessionId ? `/sessions/${encodeURIComponent(props.sessionId)}` : "/sessions",
        ],
      }),
    }),
  );
  useEffect(() => {
    const path = props.sessionId ? `/sessions/${encodeURIComponent(props.sessionId)}` : "/sessions";
    if (router.state.location.pathname !== path)
      void router.navigate({ to: path, replace: true } as never);
  }, [props.sessionId, router]);
  return (
    <EmbeddedContext value={{ ...props, externalNavigation }}>
      <RouterProvider router={router} />
    </EmbeddedContext>
  );
}
