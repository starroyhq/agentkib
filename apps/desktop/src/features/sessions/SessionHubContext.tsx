import { requestReadStateRefresh } from "@agentkib/session-ui";
import { useI18n } from "@/core/useI18n";
import { SESSION_COLLECTIONS, sessionCollection } from "@agentkib/runtime-protocol";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useHomeWorkspaces } from "@/features/home/home-query";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { dismissActiveOnboarding } from "@/features/home/onboarding-preference";
import { useAppStore } from "@/stores/app-store";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { AccountLoginScope } from "@/features/settings/agent-account-query";
import { useSessionCatalog } from "./useSessionCatalog";
import { catalogReadError } from "./catalog-read-error";
import { filterSessions, isSessionListed } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import { SESSION_REFRESH_EVENT } from "./session-refresh";
import { refreshConversationCatalog, useConversationCatalog } from "./conversation-catalog";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import {
  useRemoteCatalogEntries,
  refreshRemoteCatalog,
} from "@/features/remote/remote-catalog-store";

declare module "@tanstack/react-router" {
  interface HistoryState {
    continuation?: { sourceId: string; token: string };
  }
}

// The catalog store retains the error for the page's retry notice.
const refreshControlledCatalog = (automatic = false) =>
  refreshConversationCatalog({ respectBackoff: automatic }).catch(() => undefined);

function useHub(active: boolean, sessionsRoute: boolean) {
  const { tr } = useI18n();
  const appNav = useOptionalAppNavigationContext();
  const workspaceQuery = useHomeWorkspaces();
  const runtime = useAppStore((state) => state.runtime);
  const localEnabled = runtime?.session_index_enabled === true;
  const collections = useSessionViewStore((state) => state.collections);
  const navigate = useNavigate();
  const rawSearch = useSearch({ strict: false }) as { sessionId?: string };
  const sessionId = sessionsRoute ? rawSearch.sessionId : undefined;
  const [selectionSource, setSelectionSource] = useState<{
    id: string;
    workspaceId: string;
    agent: string;
    archived: boolean;
  }>();
  // Keep observing the open collection after its directory switch is turned off.
  const selectedWorkspaceId =
    selectionSource?.id === sessionId ? selectionSource?.workspaceId : undefined;
  const retainedCollection =
    !collections && selectedWorkspaceId && sessionCollection(selectedWorkspaceId)
      ? selectedWorkspaceId
      : undefined;
  const localWorkspaces = useMemo(
    (): WorkspaceSummary[] => [
      ...(workspaceQuery.data ?? []),
      ...(active && localEnabled
        ? Object.entries(SESSION_COLLECTIONS)
            .filter(([, id]) => collections || id === retainedCollection)
            .map(([kind, id]) => ({
              id,
              name: tr(kind === "projectless" ? "sessions.projectless" : "sessions.unclassified"),
              path: "",
              status: "healthy" as const,
              asset_count: 0,
              warning_count: 0,
              sources: [],
            }))
        : []),
    ],
    [workspaceQuery.data, active, localEnabled, collections, retainedCollection, tr],
  );
  const remote = useRemoteCatalogEntries();
  const enabled = active && (localEnabled || remote.hosts.length > 0);
  const controlled = hasDesktopConversation();
  const catalog = useSessionCatalog(
    localWorkspaces,
    active && localEnabled,
    controlled ? refreshControlledCatalog : undefined,
    localEnabled,
  );
  const controlledCatalog = useConversationCatalog(active && localEnabled, localEnabled);
  const localAccessDenied = controlled && controlledCatalog.accessDenied === true;
  const failedControlledCatalog =
    controlled && active && localEnabled && controlledCatalog.error !== undefined;
  const catalogError = failedControlledCatalog ? catalogReadError(controlledCatalog.error, tr) : "";
  const localSessions = useMemo(() => {
    if (localAccessDenied) return [];
    // The persisted workspace index can arrive before the managed directory.
    // Use it for display until that directory has its own trusted snapshot;
    // navigation and controls still wait for its current authoritative read.
    if (!controlled || !(controlledCatalog.usable ?? controlledCatalog.ready))
      return catalog.sessions;
    const identity = (agent: string, id: string) => `${agent}:${id}`;
    const seen = new Set(
      controlledCatalog.sessions.flatMap((session) => [
        identity(session.agent, session.id),
        // Older hosts normalize their workspace-scoped scalar into this array.
        // Only the new Codex plural projection proves aliases across collections.
        ...(session.agent === "codex" && !("indexedSessionId" in session)
          ? (session.indexedSessionIds ?? []).map((id) => identity(session.agent, id))
          : []),
      ]),
    );
    // Managed aliases belong to the controlled catalog. Conversation-only
    // Codex collections have no filesystem workspace and remain in the index.
    return [
      ...controlledCatalog.sessions,
      ...catalog.sessions
        .filter((session) => {
          if (
            session.agent !== "codex" ||
            !sessionCollection(session.workspace_id) ||
            seen.has(identity(session.agent, session.id))
          )
            return false;
          seen.add(identity(session.agent, session.id));
          return true;
        })
        .map((session) =>
          controlledCatalog.codexRuntimeReason && !session.continuation
            ? {
                ...session,
                continuation: {
                  status: "unsupported",
                  executionLocation: null,
                  ownershipReason: null,
                  reason: controlledCatalog.codexRuntimeReason,
                },
              }
            : session,
        ),
    ];
  }, [
    controlled,
    localAccessDenied,
    controlledCatalog.sessions,
    controlledCatalog.usable,
    controlledCatalog.ready,
    controlledCatalog.codexRuntimeReason,
    catalog.sessions,
  ]);
  const workspaces = useMemo(
    () => [...localWorkspaces, ...remote.workspaces],
    [localWorkspaces, remote.workspaces],
  );
  const disabled = useDisabledLocalSessionProviders(active && localEnabled);
  const allSessions = useMemo(
    () => [...localSessions.filter(({ agent }) => !disabled.has(agent)), ...remote.sessions],
    [disabled, localSessions, remote.sessions],
  );
  const execution = useSessionViewStore((state) => state.execution);
  const visibility = useMemo(() => ({ execution }), [execution]);
  // Conversation-only Codex buckets (projectless/rootless) only list when their option is on.
  const listed = useCallback(
    (session: ConversationSessionSummary) =>
      isSessionListed(session, visibility) &&
      (collections || !sessionCollection(session.workspace_id)),
    [visibility, collections],
  );
  const sessions = useMemo(() => allSessions.filter(listed), [allSessions, listed]);
  const [hiddenSessionNotice, setHiddenSessionNotice] = useState(false);
  const refreshCatalog = catalog.refresh;
  const scanLocalCatalog = active && localEnabled && localWorkspaces.length > 0;
  const [historyRevision, setHistoryRevision] = useState(0);
  const [conversationRefreshRevision, setConversationRefreshRevision] = useState(0);
  const refresh = useCallback(
    async ({ skipCatalogRead = false } = {}) => {
      for (const host of remote.hosts) requestReadStateRefresh(`remote:${host.id}`);
      await Promise.all([
        scanLocalCatalog
          ? refreshCatalog(skipCatalogRead)
          : failedControlledCatalog && !skipCatalogRead
            ? refreshControlledCatalog()
            : Promise.resolve(),
        ...remote.hosts.map((host) => refreshRemoteCatalog(host.id, true)),
      ]);
      setHistoryRevision((revision) => revision + 1);
      setConversationRefreshRevision((revision) => revision + 1);
    },
    [scanLocalCatalog, refreshCatalog, failedControlledCatalog, remote.hosts],
  );
  const wasRefreshing = useRef(false);
  useEffect(() => {
    if (wasRefreshing.current && !catalog.refreshing && catalog.ready && enabled) {
      setHistoryRevision((revision) => revision + 1);
    }
    wasRefreshing.current = catalog.refreshing;
  }, [catalog.refreshing, catalog.ready, enabled]);
  useEffect(() => {
    if (!active) return;
    const handleRefresh = () => void refresh();
    window.addEventListener(SESSION_REFRESH_EVENT, handleRefresh);
    return () => window.removeEventListener(SESSION_REFRESH_EVENT, handleRefresh);
  }, [active, refresh]);
  const agent = useSessionViewStore((state) => state.agent);
  const filter = useSessionViewStore((state) => state.filter);
  const host = useSessionViewStore((state) => state.host);
  const creating = useSessionViewStore((state) => state.creatingConversation);
  const [creationSelection, setCreationSelection] = useState<string>();
  const filtered = useMemo(
    () =>
      filterSessions(sessions, workspaces, { query: "", agent, filter, execution }).filter(
        (session) => host === "all" || host === (session.remote?.host_id ?? "local"),
      ),
    [sessions, workspaces, agent, filter, host, execution],
  );
  const canonicalId =
    allSessions.find(
      (session) => !session.remote && session.indexedSessionIds?.includes(sessionId ?? ""),
    )?.id ?? sessionId;
  const target = allSessions.find((session) => session.id === canonicalId);
  const selectedSource = selectionSource?.id === canonicalId ? selectionSource : undefined;
  const retainedByListFilter =
    !!target &&
    selectedSource?.workspaceId === target.workspace_id &&
    selectedSource.agent === target.agent &&
    isSessionListed(target, { execution: true });
  const archivedOutOfCurrent =
    filter === "current" && target?.archived && selectedSource?.archived === false;
  const selected =
    enabled && target && (listed(target) || retainedByListFilter) && !archivedOutOfCurrent
      ? target
      : undefined;
  const selectedWorkspace = selected
    ? workspaces.find((workspace) => workspace.id === selected.workspace_id)
    : undefined;
  if (
    selected &&
    (selectedSource?.workspaceId !== selected.workspace_id ||
      selectedSource.agent !== selected.agent ||
      selectedSource.archived !== selected.archived)
  ) {
    setSelectionSource({
      id: selected.id,
      workspaceId: selected.workspace_id,
      agent: selected.agent,
      archived: selected.archived,
    });
  }
  useLayoutEffect(() => {
    if (selectionSource && selectionSource.id !== canonicalId) setSelectionSource(undefined);
  }, [canonicalId, selectionSource]);
  const directoryUsable =
    !enabled ||
    !localEnabled ||
    (!localAccessDenied &&
      (controlled
        ? (controlledCatalog.usable ?? controlledCatalog.ready) || (catalog.usable ?? catalog.ready)
        : (catalog.usable ?? catalog.ready))) ||
    remote.sessions.length > 0;
  const selectionRevision = useRef(0);
  const selectionVersion = useCallback(() => selectionRevision.current, []);
  const select = useCallback(
    (id?: string, replace = false, continuation?: { sourceId: string; token: string }) => {
      const commit = () => {
        if (id) dismissActiveOnboarding();
        selectionRevision.current += 1;
        setHiddenSessionNotice(false);
        setCreationSelection(
          id && useSessionViewStore.getState().creatingConversation ? id : undefined,
        );
        void navigate({
          to: "/sessions",
          replace,
          ...(continuation && { state: { continuation } }),
          search: (current) => ({ ...current, sessionId: id }),
        });
      };
      if (appNav?.app.leaveWorkspaceIfActive) {
        void appNav.app.leaveWorkspaceIfActive(commit);
        return;
      }
      commit();
    },
    [appNav, navigate],
  );
  useLayoutEffect(() => {
    if (!creating) {
      if (creationSelection) setCreationSelection(undefined);
      return;
    }
    // Keep the embedded conversation mounted until its outer route and catalog
    // agree on the new selection. Clearing creation before navigation commits
    // briefly selects the old record and drops the new thread's last observer.
    if (creationSelection && sessionId === creationSelection && selected) {
      setCreationSelection(undefined);
      useSessionViewStore.getState().setCreatingConversation(false);
    }
  }, [creating, creationSelection, sessionId, selected]);
  useEffect(() => {
    if (enabled && selected && canonicalId !== sessionId) select(canonicalId, true);
  }, [enabled, selected, canonicalId, sessionId, select]);
  useEffect(() => {
    if (!sessionId || !enabled) return;
    if (!target) return;
    if (listed(target) || retainedByListFilter) {
      setHiddenSessionNotice(false);
      return;
    }
    setHiddenSessionNotice(true);
    useSessionViewStore.getState().setCreatingConversation(false);
    void navigate({
      to: "/sessions",
      replace: true,
      search: (current) => ({ ...current, sessionId: undefined }),
    });
  }, [sessionId, target, enabled, navigate, listed, retainedByListFilter]);
  useEffect(() => {
    if (target && !listed(target) && !retainedByListFilter) return;
    // A partial snapshot can prove absence only in sources that completed.
    // Remember the selected source, not its display/control data, so failure of
    // an unrelated provider does not block a confirmed deletion forever.
    const incomplete = controlledCatalog.incompleteSources ?? [];
    const selectionVerified =
      !controlled ||
      controlledCatalog.complete !== false ||
      (selectedSource !== undefined &&
        incomplete.length > 0 &&
        !incomplete.some(
          (source) =>
            source.workspaceId === selectedSource.workspaceId &&
            source.agent === selectedSource.agent,
        ));
    // Wait for a current successful read before validating a deep link. A cached
    // directory remains usable while this background observation is pending.
    if (
      sessionId &&
      (!sessionId.startsWith("remote:") || sessions.some((session) => session.id === sessionId)) &&
      catalog.ready &&
      controlledCatalog.ready &&
      selectionVerified &&
      !catalogError &&
      enabled &&
      !workspaceQuery.isPending &&
      !workspaceQuery.error &&
      !selected &&
      !catalog.refreshing &&
      (controlled ||
        (selectedSource
          ? !catalog.errors[selectedSource.workspaceId]
          : Object.keys(catalog.errors).length === 0))
    ) {
      void navigate({
        to: "/sessions",
        replace: true,
        search: (current) => ({ ...current, sessionId: undefined }),
      });
    }
  }, [
    sessionId,
    target,
    retainedByListFilter,
    catalog.ready,
    controlledCatalog.ready,
    controlledCatalog.complete,
    controlledCatalog.incompleteSources,
    selectedSource,
    controlled,
    catalogError,
    catalog.refreshing,
    catalog.sessions,
    sessions,
    catalog.errors,
    enabled,
    selected,
    workspaceQuery.isPending,
    workspaceQuery.error,
    navigate,
    listed,
  ]);
  const accountScope = useMemo(
    () => ({ sessions: localSessions, disabled }),
    [localSessions, disabled],
  );
  const hub = {
    statuses: catalog.statuses,
    errors: catalog.errors,
    refreshing: catalog.refreshing || controlledCatalog.refreshing,
    catalogRefreshing: controlledCatalog.refreshing,
    ready: catalog.ready && controlledCatalog.ready,
    usable: directoryUsable,
    loading:
      !directoryUsable &&
      !localAccessDenied &&
      (catalog.loading || (controlled && !controlledCatalog.ready)),
    catalogError,
    ...(failedControlledCatalog
      ? {
          catalogErrorRaw: controlledCatalog.error,
          catalogRefreshStale: controlledCatalog.staleRefresh,
        }
      : {}),
    ...(controlled && controlledCatalog.sourceIssues !== undefined
      ? { sourceIssues: controlledCatalog.sourceIssues }
      : {}),
    ...(controlled && controlledCatalog.incompleteSources !== undefined
      ? { incompleteSources: controlledCatalog.incompleteSources }
      : {}),
    ...(controlled && controlledCatalog.progressOnly && { catalogProgressOnly: true }),
    ...((controlled ? controlledCatalog.complete : catalog.complete) !== undefined
      ? { catalogComplete: controlled ? controlledCatalog.complete : catalog.complete }
      : {}),
    hiddenSessionNotice,
    sessions,
    /** The directory's visibility rules; `sessions` and `filtered` already apply them. */
    visibility,
    remoteHosts: remote.hosts,
    ...(remote.readStateMarkHosts && Object.keys(remote.readStateMarkHosts).length
      ? { remoteReadStateMarkHosts: remote.readStateMarkHosts }
      : {}),
    remoteErrors: remote.errors,
    localEnabled,
    historyRevision,
    conversationRefreshRevision,
    refresh,
    workspaces,
    filtered,
    selected,
    selectedWorkspace,
    select,
    selectionVersion,
    enabled,
    runtimeReady: runtime !== undefined,
    workspacesLoading: workspaceQuery.isPending && remote.sessions.length === 0,
    workspacesError: workspaceQuery.error ? catalogReadError(workspaceQuery.error, tr) : "",
    retryWorkspaces: () => void workspaceQuery.refetch(),
    retryCatalogRead: refreshControlledCatalog,
  };
  return { hub, accountScope };
}

const SessionHubContext = createContext<ReturnType<typeof useHub>["hub"] | null>(null);

export function SessionHubProvider({
  children,
  active = true,
  sessionsRoute = true,
}: {
  children: ReactNode;
  active?: boolean;
  sessionsRoute?: boolean;
}) {
  const { hub, accountScope } = useHub(active, sessionsRoute);
  return (
    <SessionHubContext.Provider value={hub}>
      <AccountLoginScope.Provider value={active ? accountScope : undefined}>
        {children}
      </AccountLoginScope.Provider>
    </SessionHubContext.Provider>
  );
}

export function useOptionalSessionHub() {
  return useContext(SessionHubContext);
}

export function useSessionHub() {
  const context = useContext(SessionHubContext);
  if (!context) throw new Error("SessionHubProvider is required");
  return context;
}
