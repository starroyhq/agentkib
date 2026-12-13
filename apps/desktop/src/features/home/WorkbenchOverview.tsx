import { sessionCollection } from "@agentkib/runtime-protocol";
import { scanSettingsActions } from "@/features/home/scan-settings-actions";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";
import { useI18n } from "@/core/useI18n";
import { Button } from "@agentkib/ui/button";
import { GlobalHome } from "@/features/home/GlobalHome";
import { InterruptedQuitWork } from "@/features/home/InterruptedQuitWork";
import { HomeSkeleton } from "@/features/home/HomeSkeleton";
import type { HomeSessionsState } from "@/features/home/HomeSessions";
import { api } from "@/core/api";
import { useAppStore } from "@/stores/app-store";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { desktopApi } from "@/core/desktop";
import { homeBenchmarkOutcome } from "@/features/home/home-benchmark";
import {
  refreshConversationCatalog,
  useConversationCatalog,
} from "@/features/sessions/conversation-catalog";
import {
  prepareSessionNavigation,
  useSessionViewStore,
} from "@/features/sessions/session-view-store";
import { dismissActiveOnboarding } from "@/features/home/onboarding-preference";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { useHomeReplies } from "@/features/home/home-replies";
import { NewSessionComposer } from "@/features/sessions/new-session/NewSessionComposer";
import { useAddWorkspace } from "@/features/sessions/new-session/use-add-workspace";
import { useOpenWhenListed } from "@/features/sessions/new-session/use-open-when-listed";
import {
  continuationIndexingEnabled,
  recentContinuationWorkspaces,
} from "@/features/home/home-continuations";
import type { AgentKind, ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import {
  useHomeDoctorSummaries,
  useHomeInstallations,
  useHomeMemories,
  useHomeRemoteStatus,
  useHomeWorkspaces,
  useOptionalQueryClient,
} from "@/features/home/home-query";

export interface WorkbenchOverviewHub {
  workspaces: WorkspaceSummary[];
  workspacesLoading?: boolean;
  workspacesError?: string;
  sessions: ConversationSessionSummary[];
  ready: boolean;
  usable?: boolean;
  catalogError: string;
  catalogErrorRaw?: unknown;
  catalogRefreshing: boolean;
  incompleteSources?: ReadonlyArray<{ workspaceId: string; agent: string }>;
  retryCatalogRead: () => Promise<unknown>;
  retryWorkspaces?: () => void;
}

const settle = () =>
  refreshConversationCatalog().then(
    () => undefined,
    () => undefined,
  );

export function WorkbenchOverview({ hub }: { hub?: WorkbenchOverviewHub }) {
  const { localizeMessage, tr } = useI18n();
  const appNav = useOptionalAppNavigationContext();
  const navigate = useNavigate();
  const runtime = useAppStore((state) => state.runtime);
  const setRuntime = useAppStore((state) => state.setRuntime);
  const queryClient = useOptionalQueryClient();
  const workspacesQuery = useHomeWorkspaces(!hub);
  const workspaces = useMemo(
    () =>
      hub
        ? hub.workspaces.filter(
            (workspace) => !workspace.remote && !sessionCollection(workspace.id),
          )
        : (workspacesQuery.data ?? []),
    [hub, workspacesQuery.data],
  );
  const indexEnabled = continuationIndexingEnabled(runtime);
  const sharedCatalog = Boolean(hub);
  // Reuse the persistent workbench directory catalog when mounted inside SessionHubProvider.
  const standaloneCatalog = useConversationCatalog(indexEnabled && !sharedCatalog);
  const sessions = hub ? hub.sessions : standaloneCatalog.sessions;
  const catalogUsable = hub ? (hub.usable ?? hub.ready) : standaloneCatalog.usable;
  const catalogError = hub
    ? (hub.catalogErrorRaw ?? (hub.catalogError || undefined))
    : standaloneCatalog.error;
  const catalogRefreshing = hub ? hub.catalogRefreshing : standaloneCatalog.refreshing;
  const incompleteSources = hub ? hub.incompleteSources : standaloneCatalog.incompleteSources;
  const replies = useHomeReplies(sessions);

  // Standalone Home visits (without the persistent workbench directory) read recent workspaces once.
  const recentWorkspaceIds = recentContinuationWorkspaces(workspaces)
    .map(({ id }) => id)
    .join(":");
  const readRecentWorkspaces = useRef("");
  useEffect(() => {
    if (sharedCatalog || !indexEnabled || !recentWorkspaceIds) return;
    if (readRecentWorkspaces.current === recentWorkspaceIds) return;
    readRecentWorkspaces.current = recentWorkspaceIds;
    void Promise.allSettled(
      recentWorkspaceIds.split(":").map((id) => api.refreshWorkspaceSessions(id, false)),
    ).then(settle);
  }, [sharedCatalog, indexEnabled, recentWorkspaceIds]);

  const doctorSummariesQuery = useHomeDoctorSummaries(workspaces.map((workspace) => workspace.id));
  const installationsQuery = useHomeInstallations();
  const memoriesQuery = useHomeMemories();
  const benchmarkReported = useRef(false);
  useEffect(() => {
    if (benchmarkReported.current) return;
    const queries = [workspacesQuery, doctorSummariesQuery, installationsQuery, memoriesQuery];
    if (!runtime) return;
    const outcome = homeBenchmarkOutcome(queries);
    if (outcome === "pending") return;
    benchmarkReported.current = true;
    void desktopApi()
      .benchmark.mark(outcome === "ready" ? "home-data-ready" : "home-data-failed")
      .catch(() => undefined);
  }, [doctorSummariesQuery, installationsQuery, memoriesQuery, runtime, workspacesQuery]);

  const remoteStatus = useHomeRemoteStatus();
  const remoteConnected = Boolean(
    remoteStatus.data?.running && remoteStatus.data.devices.length > 0,
  );
  const installations = installationsQuery.data ?? [];
  const installed = new Set(
    installations.filter((item) => item.installed).map((item) => item.agent),
  );
  const notInstalled = new Set(
    installations.filter((item) => !item.installed).map((item) => item.agent),
  );
  const addWorkspace = useAddWorkspace();
  const openWhenListed = useOpenWhenListed(sessions, (session) => {
    dismissActiveOnboarding(setRuntime);
    prepareSessionNavigation(session);
    void navigate({ to: "/sessions", search: { sessionId: session.id } });
  });
  // Agents that are not installed have nothing to read; only an installed one is worth a note.
  const unavailableAgents = [
    ...new Set((incompleteSources ?? []).map((source) => source.agent)),
  ].filter((agent): agent is AgentKind => installed.has(agent as AgentKind));
  const sessionsState: HomeSessionsState = !runtime
    ? "loading"
    : !indexEnabled
      ? "disabled"
      : catalogUsable
        ? "ready"
        : catalogError !== undefined && !catalogRefreshing
          ? "error"
          : "loading";
  const openWorkspace = async (workspace: WorkspaceSummary, page = "overview") => {
    const path =
      page === "overview" ? "/workspace/$workspaceId" : "/workspace/$workspaceId/" + page;
    await navigate({ to: path as never, params: { workspaceId: workspace.id } as never });
  };
  const { addRoot: addScanRoot } = scanSettingsActions(queryClient);
  const workspacesLoading = hub ? Boolean(hub.workspacesLoading) : workspacesQuery.isPending;
  const workspacesError = hub
    ? hub.workspacesError && workspaces.length === 0
      ? hub.workspacesError
      : undefined
    : workspacesQuery.isError && !workspacesQuery.data
      ? localizeMessage(workspacesQuery.error)
      : undefined;
  if (workspacesLoading) return <HomeSkeleton />;
  // A failed read is not an empty computer: say so once and offer the retry.
  if (workspacesError)
    return (
      <div
        role="alert"
        className="grid min-h-[200px] place-content-center justify-items-center gap-3 rounded-xl border border-dashed border-border/80 bg-card p-8 text-center"
      >
        <p className="text-sm font-medium">{workspacesError}</p>
        <Button
          variant="outline"
          onClick={() => void (hub ? hub.retryWorkspaces?.() : workspacesQuery.refetch())}
        >
          {tr("common.retry")}
        </Button>
      </div>
    );
  return (
    <GlobalHome
      workspaces={workspaces}
      doctorSummaries={doctorSummariesQuery.isError ? {} : (doctorSummariesQuery.data ?? {})}
      installations={installations}
      memories={memoriesQuery.data ?? []}
      installationsPending={installationsQuery.isPending}
      sessions={{
        state: sessionsState,
        sessions,
        error: catalogError === undefined ? undefined : localizeMessage(catalogError),
        unavailableAgents,
        replies: hasDesktopConversation() ? replies : undefined,
        onOpen: (session) => {
          dismissActiveOnboarding(setRuntime);
          prepareSessionNavigation(session);
          void navigate({ to: "/sessions", search: { sessionId: session.id } });
        },
        onOpenTodoSource: (sessionId) => {
          dismissActiveOnboarding(setRuntime);
          const session = sessions.find(({ id, remote }) => id === sessionId && !remote);
          if (session) prepareSessionNavigation(session);
          else {
            useSessionViewStore.getState().setCreatingConversation(false);
            void settle();
          }
          void navigate({ to: "/sessions", search: { sessionId } });
        },
        onShowAll: () => void navigate({ to: "/sessions" }),
        onEnableIndex: async () => {
          readRecentWorkspaces.current = recentWorkspaceIds;
          setRuntime(await api.setSessionIndexEnabled(true));
          await Promise.allSettled(
            workspaces.map((workspace) => api.refreshWorkspaceSessions(workspace.id, false)),
          );
          await settle();
        },
        onRetry: () => (hub ? hub.retryCatalogRead().then(() => undefined) : settle()),
        onRetrySources: async () => {
          const ids = new Set((incompleteSources ?? []).map((source) => source.workspaceId));
          await Promise.allSettled([...ids].map((id) => api.refreshWorkspaceSessions(id, true)));
          await settle();
        },
      }}
      interruptedWork={
        runtime?.resume_after_quit !== undefined ? (
          <InterruptedQuitWork
            onOpenSession={(sessionId) => {
              dismissActiveOnboarding(setRuntime);
              const session = sessions.find(({ id }) => id === sessionId);
              if (session) prepareSessionNavigation(session);
              void navigate({ to: "/sessions", search: { sessionId } });
            }}
          />
        ) : undefined
      }
      newSession={
        indexEnabled && hasDesktopConversation() ? (
          <NewSessionComposer
            workspaces={workspaces}
            sessions={sessions}
            notInstalled={notInstalled}
            onCreated={openWhenListed}
            onAddWorkspace={addWorkspace}
            onOpenSettings={(target) =>
              void navigate({
                to: "/settings",
                search: target
                  ? { settingsSection: "tools", settingsTarget: target }
                  : { settingsSection: "tools" },
              })
            }
          />
        ) : undefined
      }
      remoteConnected={remoteConnected}
      onOpenRemote={() => void navigate({ to: "/settings", search: { settingsSection: "remote" } })}
      onOpenDoctor={(workspace) => openWorkspace(workspace, "doctor")}
      onAddWorkspace={appNav ? appNav.app.addWorkspace : () => addWorkspace().then(() => undefined)}
      onAddRoot={addScanRoot}
      onNewSession={
        indexEnabled && hasDesktopConversation()
          ? () => {
              useSessionViewStore.getState().setCreatingConversation(true);
              void navigate({ to: "/sessions" });
            }
          : undefined
      }
      onOpenProjectAgent={() => void navigate({ to: "/sessions" })}
      runtime={runtime}
      onRuntimeChanged={setRuntime}
    />
  );
}
