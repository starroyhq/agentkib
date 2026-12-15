import { scanSettingsActions } from "@/features/home/scan-settings-actions";
import { useI18n } from "@/core/useI18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useAppDialogs } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
import { useAppStore } from "@/stores/app-store";
import { useWorkspaceStore } from "@/features/workspace/workspace-store";
import {
  preparedManifestBaseline,
  resolveRefreshedManifest,
} from "@/features/workspace/manifest-draft";
import type { Manifest, RefreshKind, WorkspaceSummary } from "@/core/types";
import {
  DEFAULT_SETTINGS_SECTION,
  resolveSettingsDestination,
  type SettingsSection,
  type SettingsTarget,
} from "@/features/settings/SettingsSidebar";
import { refreshAgentTools } from "@/features/settings/agent-tools-query";
import { requestSessionRefresh } from "@/features/sessions/session-refresh";
import { refreshConversationCatalog } from "@/features/sessions/conversation-catalog";
import { offerNewSessionDraft } from "@agentkib/session-ui";
import { findListedSession } from "@/features/sessions/open-listed-session";
import {
  prepareSessionNavigation,
  useSessionViewStore,
} from "@/features/sessions/session-view-store";
import { desktopReadScope } from "@/features/sessions/read-state-scope";
import { withAsyncCleanup } from "@/lib/utils";
import { createGlobalNavigation } from "./global-navigation";
import { useWorkspaceTransitions } from "./useWorkspaceTransitions";
import { usePageMessageScope } from "./usePageMessageScope";
import {
  isWorkbenchRoute,
  parseHistoryRoute,
  type AppSearch,
  type GlobalPage,
  type Page,
  type ParsedRoute,
} from "./app-route";
import type { AppHistoryEntry } from "./useAppHistory";
import {
  homeKeys,
  useOptionalQueryClient,
  useHomeMemories,
  useHomeRefreshJobs,
  useHomeWorkspaces,
} from "@/features/home/home-query";

const EMPTY_WORKSPACES: WorkspaceSummary[] = [];

export type { AppSearch, GlobalPage, Page, ParsedRoute } from "./app-route";

export function useAppNavigation(activeRoute?: ParsedRoute) {
  const { localizeMessage, tr } = useI18n();
  const dialogs = useAppDialogs();
  const navigate = useNavigate();
  const location = useLocation();
  usePageMessageScope(location.href ?? location.pathname);
  const search = useSearch({ strict: false }) as AppSearch;
  // Route layouts pass the active identity from TanStack matches. The fallback
  // keeps the hook usable in isolated tests and non-route utility surfaces.
  const route = activeRoute ?? parseHistoryRoute(location.pathname);
  const workspaceRouteId = route.kind === "workspace" ? route.workspaceId : undefined;
  const workspaceRoutePage = route.kind === "workspace" ? route.page : undefined;
  const routeGlobalPage = route.kind === "global" ? route.page : "home";
  const globalPage = routeGlobalPage;
  const appMode = route.kind === "settings" ? "settings" : "main";
  const queryClient = useOptionalQueryClient();
  const {
    data: workspaces = EMPTY_WORKSPACES,
    isPending: workspacesPending,
    error: workspaceLoadError,
    dataUpdatedAt: workspacesDataAt,
    errorUpdatedAt: workspacesErrorAt,
  } = useHomeWorkspaces();
  const { data: globalMemories = [] } = useHomeMemories();
  const { data: refreshJobs = [] } = useHomeRefreshJobs();
  const resolvedSettings = resolveSettingsDestination(
    search.settingsSection,
    search.settingsTarget,
  );
  const settingsSection =
    resolvedSettings.kind === "settings" ? resolvedSettings.section : DEFAULT_SETTINGS_SECTION;
  const quotaProvider = search.quotaProvider;
  const quotaWindow = search.quotaWindow;
  const appStore = useAppStore();
  const workspaceStore = useWorkspaceStore();
  const {
    navigationRequest,
    setNavigationRequest,
    menuCommand,
    setMenuCommand,
    setQuotaConfigureRequest,
  } = appStore;
  const {
    project,
    setProject,
    selectedWorkspace,
    setScan,
    manifest,
    setManifest,
    setBaselineManifest,
    message,
    setMessage,
    setBusy,
    setAppliedChanges,
  } = workspaceStore;
  const workspaceOpenRequest = useRef(0);
  const pendingWorkspaceNavigation = useRef<
    { workspaceId: string; messageRevision: number; notice?: string } | undefined
  >(undefined);
  const completedWorkspaceNavigation = useRef<{ message?: string; revision: number } | undefined>(
    undefined,
  );
  const restoringWorkspaceNotice = useRef<string | undefined>(undefined);
  const [workspaceNavigationRevision, setWorkspaceNavigationRevision] = useState(0);
  useEffect(
    () => () => {
      pendingWorkspaceNavigation.current = undefined;
      completedWorkspaceNavigation.current = undefined;
      restoringWorkspaceNotice.current = undefined;
    },
    [],
  );
  const missingWorkspaceNotice = useRef<
    | {
        path: string;
        message: string;
        dataAt: number;
        errorAt: number;
      }
    | undefined
  >(undefined);
  const navigationLocations = useRef(
    new Map<GlobalPage | "settings", { route: ParsedRoute; search: AppSearch }>(),
  );
  useLayoutEffect(() => {
    const currentRoute = route;
    const entry = { route: currentRoute, search: { ...search } };
    if (isWorkbenchRoute(currentRoute)) {
      navigationLocations.current.set("home", entry);
    }
    const key =
      currentRoute.kind === "workspace"
        ? "workspaces"
        : currentRoute.kind === "settings"
          ? "settings"
          : currentRoute.page;
    navigationLocations.current.set(key, entry);
  }, [location.href, location.pathname, search, route]);

  const updateSearch = useCallback(
    (patch: Partial<AppSearch>) => {
      void navigate({
        to: location.pathname as never,
        search: (current) => ({ ...current, ...patch }) as never,
      });
    },
    [location.pathname, navigate],
  );
  const navigateWorkspacePageFor = useCallback(
    (workspaceId: string, nextPage: Page, routeSearch?: AppSearch) => {
      const path =
        nextPage === "overview" ? "/workspace/$workspaceId" : `/workspace/$workspaceId/${nextPage}`;
      // Workspace selection changes before the router finishes. Keep that
      // explicit intent from being restored to the still-rendered old route.
      const intent = {
        workspaceId,
        messageRevision: useWorkspaceStore.getState().messageRevision,
        notice: restoringWorkspaceNotice.current,
      };
      restoringWorkspaceNotice.current = undefined;
      pendingWorkspaceNavigation.current = intent;
      completedWorkspaceNavigation.current = undefined;
      const finish = (failure?: { error: unknown }) => {
        if (pendingWorkspaceNavigation.current !== intent) return;
        pendingWorkspaceNavigation.current = undefined;
        const current = useWorkspaceStore.getState();
        completedWorkspaceNavigation.current = {
          revision: current.messageRevision,
          message:
            current.messageRevision !== intent.messageRevision && current.message
              ? current.messageDismissed
                ? undefined
                : current.message
              : failure
                ? localizeMessage(failure.error)
                : intent.notice,
        };
        // Cancelled/failed navigation may leave the URL unchanged. Reconcile it
        // again even when no router update will trigger the restoration effect.
        setWorkspaceNavigationRevision((revision) => revision + 1);
      };
      try {
        void Promise.resolve(
          navigate({
            to: path as never,
            params: { workspaceId } as never,
            search: (routeSearch ?? {}) as never,
          }),
        ).then(
          () => finish(),
          (error) => finish({ error }),
        );
      } catch (error) {
        finish({ error });
        throw error;
      }
    },
    [navigate, localizeMessage],
  );
  const setGitSubview = useCallback(
    (nextSubview: import("@/features/workspace/WorkspaceGitPage").GitSubview | undefined) =>
      updateSearch({ gitSubview: nextSubview }),
    [updateSearch],
  );
  const clearGitSubview = useCallback(() => setGitSubview(undefined), [setGitSubview]);
  const invalidatePendingLoad = useCallback(() => {
    workspaceOpenRequest.current += 1;
  }, []);
  const { ensureWorkspaceChangeAllowed, leaveWorkspace, openWorkspace } = useWorkspaceTransitions({
    route,
    navigateWorkspacePageFor,
    clearGitSubview,
    invalidatePendingLoad,
  });

  const load = async (path = project, draft?: Manifest) => {
    if (!path || useWorkspaceStore.getState().applyingChanges || useWorkspaceStore.getState().busy)
      return;
    const requestId = ++workspaceOpenRequest.current;
    const targetWorkspaceId = selectedWorkspace?.id;
    const initialState = useWorkspaceStore.getState();
    const initialBaseline =
      initialState.baselineManifest ||
      (targetWorkspaceId && initialState.workspaceDraftBaselines[targetWorkspaceId]) ||
      "";
    const initialBaselineIsDefault = initialState.baselineManifest
      ? initialState.baselineManifestIsDefault
      : !!targetWorkspaceId &&
        initialState.workspaceDraftBaselineDefaults[targetWorkspaceId] === true;
    const isCurrentRequest = () =>
      requestId === workspaceOpenRequest.current &&
      useWorkspaceStore.getState().project === path &&
      useWorkspaceStore.getState().selectedWorkspace?.id === targetWorkspaceId;
    setBusy(true);
    setMessage("");
    await withAsyncCleanup(
      async () => {
        try {
          const [nextScan, nextManifest, nextRuntime] = await Promise.all([
            api.scan(path),
            api.manifest(path),
            api.runtime(),
          ]);
          if (!isCurrentRequest()) return;
          let conflictRetained = false;
          const resolvedManifest = await resolveRefreshedManifest({
            initialManifest: initialState.manifest,
            initialBaseline,
            initialBaselineIsDefault,
            acknowledgedDisk: targetWorkspaceId
              ? initialState.workspaceDraftDisks[targetWorkspaceId]
              : undefined,
            acknowledgedDiskIsDefault:
              !!targetWorkspaceId &&
              initialState.workspaceDraftDiskDefaults[targetWorkspaceId] === true,
            cachedDraft:
              draft ??
              (targetWorkspaceId ? initialState.workspaceDrafts[targetWorkspaceId] : undefined),
            diskManifest: nextManifest,
            diskIsDefault: !nextScan.manifest_exists,
            onConflictRetained: () => {
              conflictRetained = true;
            },
            getCurrentManifest: () => useWorkspaceStore.getState().manifest,
            confirmDiskVersion: () =>
              dialogs.confirm({
                title: tr("workspace.refreshConflictTitle"),
                description: tr("workspace.refreshConflict"),
                confirmLabel: tr("workspace.refreshLoadDisk"),
                cancelLabel: tr("workspace.refreshKeepDraft"),
                tone: "warning",
              }),
          });
          if (!isCurrentRequest()) return;
          setProject(path);
          setScan(nextScan);
          setManifest(resolvedManifest);
          const nextBaseline = nextManifest
            ? conflictRetained
              ? preparedManifestBaseline(
                  initialBaseline,
                  nextManifest,
                  !nextScan.manifest_exists && initialBaselineIsDefault,
                )
              : JSON.stringify(nextManifest)
            : initialBaseline;
          const nextBaselineIsDefault =
            nextManifest && !conflictRetained
              ? !nextScan.manifest_exists
              : initialBaselineIsDefault;
          setBaselineManifest(nextBaseline, nextBaselineIsDefault);
          if (targetWorkspaceId)
            useWorkspaceStore
              .getState()
              .cacheWorkspaceDraft(
                targetWorkspaceId,
                resolvedManifest,
                nextBaseline,
                JSON.stringify(nextManifest),
                {
                  baselineIsDefault: nextBaselineIsDefault,
                  diskIsDefault: !nextScan.manifest_exists,
                },
              );
          useAppStore.getState().setRuntime(nextRuntime);
        } catch (error) {
          if (isCurrentRequest()) setMessage(localizeMessage(error));
        }
      },
      () => {
        if (isCurrentRequest()) setBusy(false);
      },
    );
  };

  const loadGlobal = async () => {
    await queryClient.invalidateQueries({ queryKey: homeKeys.all });
  };
  const retryWorkspaces = async () => {
    await queryClient.invalidateQueries({ queryKey: homeKeys.workspaces() });
  };

  const refreshDiscovery = async () => {
    setMessage("");
    try {
      await api.requestRefresh("discovery", true);
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  };

  const requestRefreshKinds = async (kinds: RefreshKind[]) => {
    setMessage("");
    try {
      await Promise.all(kinds.map((kind) => api.requestRefresh(kind, true)));
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  };

  const prepareHistoryNavigation = async (target: AppHistoryEntry): Promise<boolean> => {
    if (!(await ensureWorkspaceChangeAllowed())) return false;

    const targetRoute = parseHistoryRoute(target.pathname);
    if (selectedWorkspace && targetRoute.kind === "global") {
      return leaveWorkspace(() => undefined, false);
    }
    return true;
  };

  useEffect(() => {
    if (route.kind !== "workspace") {
      missingWorkspaceNotice.current = undefined;
      workspaceOpenRequest.current += 1;
      setBusy(false);
      setAppliedChanges(undefined);
    }
  }, [route.kind, setBusy, setAppliedChanges]);
  useEffect(() => {
    // The URL updates before the committed route matches during navigation.
    // Do not restore the previous workspace while its matches are still rendered.
    const locationRoute = parseHistoryRoute(location.pathname);
    const pendingIntent = pendingWorkspaceNavigation.current;
    const current = useWorkspaceStore.getState();
    if (pendingIntent && current.selectedWorkspace?.id === pendingIntent.workspaceId) return;
    let completion = completedWorkspaceNavigation.current;
    if (completion && completion.revision !== current.messageRevision) {
      completion = {
        revision: current.messageRevision,
        message: current.message
          ? current.messageDismissed
            ? undefined
            : current.message
          : completion.message,
      };
      completedWorkspaceNavigation.current = completion;
    }
    const publishCompletion = () => {
      if (!completion || completedWorkspaceNavigation.current !== completion || current.busy)
        return;
      completedWorkspaceNavigation.current = undefined;
      const latest = useWorkspaceStore.getState();
      if (
        completion.message &&
        latest.messageRevision === completion.revision &&
        latest.message !== completion.message
      )
        latest.setMessage(completion.message);
    };
    const carryCompletion = () => {
      if (!completion || completedWorkspaceNavigation.current !== completion) return;
      completedWorkspaceNavigation.current = undefined;
      const latest = useWorkspaceStore.getState();
      // openWorkspace clears the previous notice once before beforeNavigate.
      // Do not overwrite any message published after this recovery started.
      if (latest.messageRevision === completion.revision + 1 && !latest.message)
        restoringWorkspaceNotice.current = completion.message;
    };
    if (route.kind !== "workspace") {
      publishCompletion();
      return;
    }
    if (locationRoute.kind !== "workspace" || locationRoute.workspaceId !== workspaceRouteId)
      return;
    if (selectedWorkspace?.id === workspaceRouteId) {
      publishCompletion();
      return;
    }
    if (workspacesPending || !workspaceRouteId) return;
    const workspace = workspaces.find((item) => item.id === workspaceRouteId);
    if (workspace) {
      missingWorkspaceNotice.current = undefined;
      // Route-loader failures already use AppErrorFallback. Pre-commit navigate
      // rejections may bypass it, so report them through the existing notice only
      // after selection is aligned; cancellation and old intents publish nothing.
      void openWorkspace(workspace, workspaceRoutePage ?? "overview", search, carryCompletion);
    } else {
      completedWorkspaceNavigation.current = undefined;
      const nextMessage = workspaceLoadError
        ? localizeMessage(workspaceLoadError)
        : tr("common.notFound");
      const previous = missingWorkspaceNotice.current;
      // Closing a notice must not immediately reopen it, but another workspace
      // or a completed retry is a new result, including when its text is identical.
      if (
        previous?.path !== (location.href ?? location.pathname) ||
        previous.message !== nextMessage ||
        previous.dataAt !== workspacesDataAt ||
        previous.errorAt !== workspacesErrorAt
      ) {
        missingWorkspaceNotice.current = {
          path: location.href ?? location.pathname,
          message: nextMessage,
          dataAt: workspacesDataAt,
          errorAt: workspacesErrorAt,
        };
        setMessage(nextMessage);
      }
    }
  }, [
    route.kind,
    location.href,
    location.pathname,
    workspaceNavigationRevision,
    workspaceStore.busy,
    workspaceRouteId,
    workspaceRoutePage,
    search,
    selectedWorkspace?.id,
    workspaces,
    workspacesPending,
    workspaceLoadError,
    workspacesDataAt,
    workspacesErrorAt,
    openWorkspace,
    localizeMessage,
    tr,
    setMessage,
  ]);

  const restoreSavedWorkspace = (saved: { route: ParsedRoute; search: AppSearch }): boolean => {
    if (saved.route.kind !== "workspace") return false;
    const workspaceId = saved.route.workspaceId;
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return false;
    // Execution continuations belong to their original workflow, not navigation memory.
    const {
      handoffSession: _session,
      handoffTarget: _target,
      handoffBudget: _budget,
      handoffFormat: _format,
      handoffPreCompaction: _preCompaction,
      handoffResume: _resume,
      ...restoredSearch
    } = saved.search;
    void openWorkspace(
      workspace,
      saved.route.page === "changes" && !useWorkspaceStore.getState().changeSet
        ? "overview"
        : saved.route.page,
      restoredSearch,
    );
    return true;
  };
  const leaveWorkspaceIfActive = (next: () => void): Promise<boolean> => {
    const workspaceState = useWorkspaceStore.getState();
    const hasWorkspaceState = Boolean(
      workspaceState.selectedWorkspace ||
      workspaceState.applyingChanges ||
      (workspaceState.manifest && workspaceState.baselineManifest),
    );
    if (hasWorkspaceState) return leaveWorkspace(next, false);
    workspaceOpenRequest.current += 1;
    next();
    return Promise.resolve(true);
  };
  const openWorkbenchOverview = () => {
    const goOverview = () => {
      useSessionViewStore.getState().setCreatingConversation(false);
      void navigate({ to: "/" as never, search: {} as never });
    };
    void leaveWorkspaceIfActive(goOverview);
  };
  const navigateGlobalWithSearch = (nextPage: GlobalPage, patch: Partial<AppSearch> = {}) => {
    const path = nextPage === "home" ? "/" : `/${nextPage}`;
    const saved = navigationLocations.current.get(nextPage);
    const baseSearch =
      saved?.route.kind === "global" && saved.route.page === nextPage ? saved.search : undefined;
    void navigate({
      to: path as never,
      search: { ...baseSearch, ...patch } as never,
    });
  };
  const navigateGlobal = (
    nextPage: GlobalPage,
    preserveQuotaSelection = false,
    searchPatch: Partial<AppSearch> = {},
  ) => {
    const saved = navigationLocations.current.get(nextPage);
    if (nextPage === "home" && Object.keys(searchPatch).length === 0) {
      if (!isWorkbenchRoute(route) && saved) {
        if (saved.route.kind === "workspace" && restoreSavedWorkspace(saved)) return;
        if (saved.route.kind === "global" && saved.route.page === "sessions") {
          const goSession = () => {
            void navigate({ to: "/sessions" as never, search: { ...saved.search } as never });
          };
          void leaveWorkspaceIfActive(goSession);
          return;
        }
      }
      openWorkbenchOverview();
      return;
    }
    // 从别处点"工作区"时回到上次打开的工作区；已经在工作区里再点一次则回到列表，
    // 否则列表页永远到不了。
    if (
      nextPage === "workspaces" &&
      route.kind !== "workspace" &&
      saved?.route.kind === "workspace" &&
      Object.keys(searchPatch).length === 0 &&
      restoreSavedWorkspace(saved)
    ) {
      return;
    }
    const next = () =>
      navigateGlobalWithSearch(
        nextPage,
        preserveQuotaSelection ? { quotaProvider, quotaWindow, ...searchPatch } : searchPatch,
      );
    void leaveWorkspaceIfActive(next);
  };
  const openSettings = (section?: SettingsSection, target?: SettingsTarget) => {
    if (useWorkspaceStore.getState().applyingChanges) {
      void dialogs.notify(tr("workspace.changesApplying"));
      return false;
    }
    const remembered = navigationLocations.current.get("settings")?.search;
    const requestedSection = section ?? remembered?.settingsSection;
    const resolved = resolveSettingsDestination(requestedSection, target);
    if (resolved.kind === "catalog") {
      void navigate({
        to: "/catalog",
        search: (current) =>
          ({
            ...current,
            assetSection: resolved.assetSection,
            catalogTarget: resolved.catalogTarget,
          }) as never,
      });
      return true;
    }
    void navigate({
      to: "/settings",
      search: (current) =>
        ({
          ...current,
          ...remembered,
          settingsSection: resolved.section,
          settingsTarget: resolved.target,
        }) as never,
    });
    return true;
  };

  useEffect(() => {
    if (!navigationRequest) return;
    if (navigationRequest.page === "settings") {
      openSettings(navigationRequest.settings_section);
      setNavigationRequest(undefined);
      return;
    }
    if (navigationRequest.page === "sessions" && navigationRequest.session_id) {
      // A session the menu bar points at, perhaps one it just created with its first message
      // or a P13 user todo source turn to scroll to via source-jump.
      const { session_id: sessionId, draft, turn_id: turnId } = navigationRequest;
      setNavigationRequest(undefined);
      if (draft !== undefined) offerNewSessionDraft(sessionId, { text: draft, files: [] });
      const scope = desktopReadScope();
      useAppStore.getState().setTodoSourceJumpRequest({
        sessionId,
        turnId,
        scopeKey: scope.ready ? scope.key : undefined,
      });
      void findListedSession(sessionId).then((session) => {
        if (session) prepareSessionNavigation(session);
        void navigate({ to: "/sessions", search: { sessionId } as never });
      });
      return;
    }
    useAppStore.getState().setTodoSourceJumpRequest(undefined);
    if (navigationRequest.page === "quota") {
      navigateGlobal("quota", false, {
        quotaProvider: navigationRequest.provider,
        quotaWindow: navigationRequest.window,
      });
      if (navigationRequest.configure_popover) setQuotaConfigureRequest((value) => value + 1);
    } else if (navigationRequest.page === "home" && !navigationRequest.restore_workbench) {
      openWorkbenchOverview();
    } else {
      navigateGlobal(navigationRequest.page);
    }
    setNavigationRequest(undefined);
  }, [
    navigationRequest,
    dialogs,
    navigateGlobal,
    navigateGlobalWithSearch,
    navigate,
    openSettings,
    setNavigationRequest,
    setQuotaConfigureRequest,
  ]);

  const onSessionsRoute = route.kind === "global" && route.page === "sessions";
  useEffect(() => {
    if (!onSessionsRoute || !search.sessionId || !search.turnId) return;
    const scope = desktopReadScope();
    useAppStore.getState().setTodoSourceJumpRequest({
      sessionId: search.sessionId,
      turnId: search.turnId,
      scopeKey: scope.ready ? scope.key : undefined,
    });
    void navigate({
      to: "/sessions",
      replace: true,
      search: (current) => ({ ...current, turnId: undefined }) as never,
    });
  }, [onSessionsRoute, search.sessionId, search.turnId, navigate]);

  const selectProject = async () => {
    if (!(await ensureWorkspaceChangeAllowed())) return;
    const selected = await api.pickDirectory(tr("dialog.addWorkspace"));
    if (typeof selected === "string") {
      if (!(await ensureWorkspaceChangeAllowed())) return;
      const workspace = await api.addWorkspace(selected);
      await loadGlobal();
      if (!(await ensureWorkspaceChangeAllowed())) return;
      await openWorkspace(workspace);
    }
  };

  const refreshCurrentView = async () => {
    if (appMode === "settings") {
      if (settingsSection === "workspaces") await requestRefreshKinds(["discovery"]);
      else if (settingsSection === "agents") {
        setMessage("");
        try {
          if (search.settingsSection === "tools") {
            await refreshAgentTools(queryClient);
          } else if (search.settingsSection === "integrations") {
            if (search.settingsTarget === "integrations-agents") {
              await requestRefreshKinds(["discovery", "gateways"]);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: homeKeys.installations() }),
                queryClient.invalidateQueries({ queryKey: homeKeys.catalog() }),
              ]);
            } else {
              await requestRefreshKinds(["gateways"]);
            }
          } else {
            await refreshAgentTools(queryClient);
            await requestRefreshKinds(["discovery", "gateways"]);
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: homeKeys.installations() }),
              queryClient.invalidateQueries({ queryKey: homeKeys.catalog() }),
            ]);
          }
        } catch (error) {
          setMessage(localizeMessage(error));
        }
      } else if (settingsSection === "diagnostics")
        await requestRefreshKinds(["discovery", "gateways", "quota", "insights"]);
      else await loadGlobal();
      return;
    }
    if (route.kind === "workspace" && selectedWorkspace && project && manifest) {
      if (!(await ensureWorkspaceChangeAllowed())) return;
      await load(project, manifest);
      return;
    }
    if (globalPage === "sessions") requestSessionRefresh();
    else if (globalPage === "quota") await requestRefreshKinds(["quota"]);
    else if (globalPage === "insights") await requestRefreshKinds(["insights"]);
    else if (globalPage === "home")
      // The home lists sessions from the catalog; its store keeps the error for the page.
      await Promise.all([
        requestRefreshKinds(["discovery", "doctor"]),
        refreshConversationCatalog().catch(() => undefined),
      ]);
    else if (globalPage === "workspaces") await requestRefreshKinds(["discovery", "doctor"]);
    else await requestRefreshKinds(["discovery"]);
  };

  async function addScanRootFromDialog() {
    try {
      await scanSettingsActions(queryClient).addRoot();
    } catch (error) {
      setMessage(localizeMessage(error));
    }
  }

  useEffect(() => {
    if (!menuCommand) return;
    setMenuCommand(undefined);
    if (menuCommand.command === "add-workspace") void selectProject();
    else if (menuCommand.command === "add-scan-root") void addScanRootFromDialog();
    else if (menuCommand.command === "refresh-current") void refreshCurrentView();
    else if (menuCommand.command === "refresh-all")
      void dialogs.confirm(tr("menu.refreshAllConfirm")).then((confirmed) => {
        if (confirmed) void requestRefreshKinds(["discovery", "gateways", "quota"]);
      });
  }, [
    dialogs,
    menuCommand,
    addScanRootFromDialog,
    refreshCurrentView,
    requestRefreshKinds,
    selectProject,
    setMenuCommand,
  ]);

  return {
    route,
    appMode,
    globalPage,
    message,
    refreshJobs,
    navigation: createGlobalNavigation(
      globalMemories.filter((item) => item.status === "pending").length,
    ),
    workspaces,
    workspacesPending,
    workspacesError: workspaceLoadError ? localizeMessage(workspaceLoadError) : undefined,
    retryWorkspaces,
    openWorkspace,
    leaveWorkspaceIfActive,
    openWorkbenchOverview,
    navigateGlobal,
    openSettings,
    prepareHistoryNavigation,
    refreshCurrentView,
    addWorkspace: selectProject,
    addScanRoot: addScanRootFromDialog,
  };
}
