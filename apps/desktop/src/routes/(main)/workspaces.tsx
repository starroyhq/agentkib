import { subscribeSessionForegroundRefresh, useDelayedBusy } from "@agentkib/session-ui";
import { useI18n } from "@/core/useI18n";
import { useEffect, useMemo, useRef } from "react";
import { createFileRoute, useNavigate, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useAppDialogs } from "@/components/AppDialogProvider";
import { Button } from "@agentkib/ui/button";
import { WorkspacesSkeleton } from "@/features/workspace/WorkspaceSkeleton";
import { WorkspacesLoadError, WorkspacesPage } from "@/features/workspace/WorkspacesPage";
import { api } from "@/core/api";
import { tr } from "@/core/i18n";
import {
  homeKeys,
  useHomeDoctorSummaries,
  useHomeMemories,
  useHomeDiscovery,
  useHomeRefreshJobs,
  useHomeWorkspaces,
} from "@/features/home/home-query";
import { useWorkspaceStore } from "@/features/workspace/workspace-store";
import type { WorkspaceView } from "@/features/workspace/workspace-page-types";
import type { WorkspaceDisplayState } from "@/features/workspace/workspace-status";
import type { WorkspaceSummary } from "@/core/types";
import { useAppStore } from "@/stores/app-store";

type WorkspacesSearch = { workspaceView?: WorkspaceView; workspaceStatus?: WorkspaceDisplayState };

function WorkspacesRoute() {
  const { localizeMessage } = useI18n();
  const navigate = useNavigate();
  const dialogs = useAppDialogs();
  const favoriteWorkspaceIds = useAppStore((state) => state.favoriteWorkspaceIds);
  const toggleFavoriteWorkspace = useAppStore((state) => state.toggleFavoriteWorkspace);
  const queryClient = useQueryClient();
  const search = useSearch({ strict: false }) as WorkspacesSearch;
  const view = search.workspaceView ?? "list";
  const workspacesQuery = useHomeWorkspaces();
  const workspaces = workspacesQuery.data ?? [];
  const { data: discovery } = useHomeDiscovery();
  const workspaceIds = useMemo(() => workspaces.map((workspace) => workspace.id), [workspaces]);
  const doctorQuery = useHomeDoctorSummaries(workspaceIds);
  const memoriesQuery = useHomeMemories();
  const { data: refreshJobs = [] } = useHomeRefreshJobs();
  const initiallyLoading = workspacesQuery.isPending && workspacesQuery.data === undefined;
  const showInitialLoading = useDelayedBusy(initiallyLoading);
  useEffect(() => {
    const refresh = () => {
      const keys = [
        homeKeys.workspaces(),
        homeKeys.doctorSummariesRoot(),
        homeKeys.memories(),
        homeKeys.discovery(),
      ];
      for (const key of keys)
        void queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
    };
    refresh();
    return subscribeSessionForegroundRefresh(refresh);
  }, [queryClient]);
  const openRequest = useRef(0);
  const retryPending = useRef(false);
  const {
    setProject,
    setSelectedWorkspace,
    setScan,
    setManifest,
    setBaselineManifest,
    setChangeSet,
    setChangeSetOrigin,
    setHandoffLaunchRequest,
    setMessage,
  } = useWorkspaceStore();
  const discoveryRefreshing = refreshJobs.some(
    (job) => job.kind === "discovery" && (job.state === "queued" || job.state === "running"),
  );
  const storageJob = refreshJobs.find((job) => job.kind === "storage");

  useEffect(
    () => () => {
      openRequest.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (search.workspaceView !== "storage") return;
    void navigate({
      to: "/settings",
      replace: true,
      search: { settingsSection: "storage" } as never,
    });
  }, [navigate, search.workspaceView]);

  const setView = (nextView: WorkspaceView) => {
    if (nextView === "storage") {
      void navigate({
        to: "/settings",
        search: { settingsSection: "storage" } as never,
      });
      return;
    }
    void navigate({
      to: "/workspaces",
      search: (current) => ({ ...current, workspaceView: nextView }) as never,
    });
  };

  const openWorkspace = async (workspace: WorkspaceSummary) => {
    const requestId = ++openRequest.current;
    setMessage("");
    if (requestId !== openRequest.current) return;
    setChangeSet(undefined);
    setChangeSetOrigin("standard");
    setHandoffLaunchRequest(undefined);
    setProject(workspace.path);
    setScan(undefined);
    setManifest(undefined);
    setBaselineManifest("");
    setSelectedWorkspace(workspace);
    await navigate({
      to: "/workspace/$workspaceId",
      params: { workspaceId: workspace.id },
    });
  };

  const addWorkspace = async () => {
    if (useWorkspaceStore.getState().applyingChanges) {
      await dialogs.notify(tr("workspace.changesApplying"));
      return;
    }
    const selected = await api.pickDirectory(tr("dialog.addWorkspace"));
    if (typeof selected !== "string") return;
    try {
      if (useWorkspaceStore.getState().applyingChanges) {
        await dialogs.notify(tr("workspace.changesApplying"));
        return;
      }
      setMessage("");
      const workspace = await api.addWorkspace(selected);
      await queryClient.invalidateQueries({ queryKey: homeKeys.all });
      if (useWorkspaceStore.getState().applyingChanges) {
        await dialogs.notify(tr("workspace.changesApplying"));
        return;
      }
      await openWorkspace(workspace);
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  };

  const revealWorkspace = async (id: string) => {
    try {
      await api.openWorkspaceStoragePath(id, "");
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  };

  const excludeWorkspace = async (id: string) => {
    if (
      !(await dialogs.confirm({ description: tr("workspace.ignoreConfirm"), tone: "destructive" }))
    ) {
      return;
    }
    try {
      await api.excludeWorkspace(id);
      await queryClient.invalidateQueries({ queryKey: homeKeys.all });
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  };

  const failed = [
    { labelKey: "query.workspaces", query: workspacesQuery },
    { labelKey: "query.doctorSummaries", query: doctorQuery },
    { labelKey: "query.memories", query: memoriesQuery },
  ].filter(({ query }) => query.isError);
  const retryFailed = async () => {
    if (retryPending.current) return;
    retryPending.current = true;
    try {
      await Promise.allSettled(failed.map(({ query }) => query.refetch()));
    } finally {
      retryPending.current = false;
    }
  };
  if (workspacesQuery.isError && workspacesQuery.data === undefined) {
    return (
      <WorkspacesLoadError
        retrying={workspacesQuery.isFetching}
        onRetry={() => void retryFailed()}
      />
    );
  }
  if (initiallyLoading) return showInitialLoading ? <WorkspacesSkeleton view={view} /> : null;

  return (
    <div className="grid gap-4">
      {failed.length > 0 && (
        <section
          role="alert"
          className="grid gap-3 rounded-xl border border-destructive/30 bg-card p-5"
        >
          <h2 className="text-base font-semibold">{tr("query.loadFailed")}</h2>
          <p className="text-sm text-muted-foreground">
            {tr(
              failed.some(({ query }) => query.data === undefined)
                ? "query.initialUnavailable"
                : "query.staleData",
            )}
          </p>
          <ul className="list-inside list-disc text-sm">
            {failed.map(({ labelKey }) => (
              <li key={labelKey}>{tr(labelKey)}</li>
            ))}
          </ul>
          <Button
            className="justify-self-start"
            disabled={failed.some(({ query }) => query.isFetching)}
            onClick={() => void retryFailed()}
          >
            {tr("runtime.retry")}
          </Button>
        </section>
      )}
      <WorkspacesPage
        view={view}
        initialStatus={search.workspaceStatus}
        storageJob={storageJob}
        workspaces={workspaces}
        favoriteWorkspaceIds={favoriteWorkspaceIds}
        onToggleFavorite={toggleFavoriteWorkspace}
        discovery={discovery}
        doctorSummaries={doctorQuery.isError ? {} : (doctorQuery.data ?? {})}
        memories={memoriesQuery.data ?? []}
        discoveryRefreshing={discoveryRefreshing}
        onAddWorkspace={() => void addWorkspace()}
        onViewChange={setView}
        onOpen={openWorkspace}
        onOpenDiscoveryDetails={() =>
          void navigate({
            to: "/settings",
            search: { settingsSection: "discovery", settingsTarget: "discovery-status" },
          })
        }
        onExclude={excludeWorkspace}
        onReveal={revealWorkspace}
      />
    </div>
  );
}

export { discoveryStatusSummary } from "@/features/workspace/WorkspacesPage";

export const Route = createFileRoute("/(main)/workspaces")({
  staticData: { appRoute: { kind: "global", page: "workspaces" } },
  component: WorkspacesRoute,
});
