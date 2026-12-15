// @vitest-environment jsdom

import { deferred } from "@/test/deferred";
import { useRef, type ReactNode } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  publishUserTodoUpdate,
  UserTodoProvider,
  useUserTodos,
  useUserTodoSourceJump,
} from "@agentkib/session-ui";
import { WebClient, type Access, type ConversationTaskSummary } from "@agentkib/web-client";
import { UserTodoNavigationBridge } from "@/features/sessions/UserTodoNavigationBridge";
import { toast } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import { api } from "@/core/api";
import { useAppStore } from "@/stores/app-store";
import { useWorkspaceStore } from "@/features/workspace/workspace-store";
import type {
  ChangeSet,
  Manifest,
  RuntimeInfo,
  SessionHandoffLaunchRequest,
  WorkspaceScan,
  WorkspaceSummary,
} from "@/core/types";
import { useAppNavigation } from "./useAppNavigation";
import type { AppHistoryEntry } from "./useAppHistory";
import { SESSION_REFRESH_EVENT } from "@/features/sessions/session-refresh";
import { homeKeys } from "@/features/home/home-query";

const testDoubles = vi.hoisted(() => ({
  navigate: vi.fn(),
  notify: vi.fn().mockResolvedValue(undefined),
  confirm: vi.fn().mockResolvedValue(false),
  requestSecrets: vi.fn(),
  open: vi.fn(),
  agentTools: vi.fn(),
  requestRefresh: vi.fn(),
  refreshCatalog: vi.fn(),
  workspaces: vi.fn(),
  location: { pathname: "/" },
  search: {} as Record<string, string>,
}));

const homeHistoryEntry: AppHistoryEntry = {
  key: "home",
  href: "/",
  pathname: "/",
  search: "",
  hash: "",
  browserIndex: 0,
};

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => testDoubles.location,
  useNavigate: () => testDoubles.navigate,
  useSearch: () => testDoubles.search,
}));

vi.mock("@/components/AppDialogProvider", () => ({
  useAppDialogs: () => ({
    notify: testDoubles.notify,
    confirm: testDoubles.confirm,
    requestSecrets: testDoubles.requestSecrets,
  }),
}));

vi.mock("@/features/sessions/conversation-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/conversation-catalog")>()),
  refreshConversationCatalog: testDoubles.refreshCatalog,
}));

describe("useAppNavigation guards", () => {
  beforeAll(async () => initializeI18n("en-US"));

  beforeEach(() => {
    Object.defineProperty(window, "agentkibDesktop", {
      configurable: true,
      value: {
        shell: { openDirectory: testDoubles.open },
        home: {
          agentTools: testDoubles.agentTools,
          refreshDiscovery: testDoubles.requestRefresh,
          workspaces: testDoubles.workspaces,
        },
      },
    });
    useAppStore.getState().reset();
    useWorkspaceStore.getState().resetWorkspace();
    testDoubles.navigate.mockReset();
    testDoubles.notify.mockReset().mockResolvedValue(undefined);
    testDoubles.confirm.mockReset().mockResolvedValue(false);
    testDoubles.open.mockReset();
    testDoubles.agentTools.mockReset();
    testDoubles.requestRefresh.mockReset().mockResolvedValue(undefined);
    testDoubles.refreshCatalog.mockReset().mockResolvedValue([]);
    testDoubles.workspaces.mockReset().mockResolvedValue([]);
    testDoubles.location.pathname = "/";
    testDoubles.search = {};
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await initializeI18n("en-US");
  });

  it("refreshes Agent discovery, capabilities, configurations and provider status in settings", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const refresh = vi.spyOn(api, "requestRefresh").mockResolvedValue({
      kind: "discovery",
      disposition: "queued",
      request_id: "refresh",
      status: { kind: "discovery", state: "queued" },
    });
    testDoubles.location.pathname = "/settings";
    testDoubles.search = {
      settingsSection: "integrations",
      settingsTarget: "integrations-agents",
      agent: "codex",
    };
    const { result } = renderHook(() => useAppNavigation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    await act(async () => result.current.refreshCurrentView());
    expect(refresh.mock.calls.map(([kind]) => kind)).toEqual(["discovery", "gateways"]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["home", "installations"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["home", "catalog"] });
    queryClient.clear();
  });

  it("includes insights in the explicit diagnostics refresh", async () => {
    const refresh = vi.spyOn(api, "requestRefresh").mockResolvedValue({
      kind: "insights",
      disposition: "queued",
      request_id: "refresh",
      status: { kind: "insights", state: "succeeded" },
    });
    testDoubles.location.pathname = "/settings";
    testDoubles.search = { settingsSection: "diagnostics" };
    const { result } = renderHook(() => useAppNavigation());
    await act(async () => result.current.refreshCurrentView());
    expect(refresh).toHaveBeenCalledWith("insights", true);
  });

  it("keeps the application notice when discovery is busy after a menu write", async () => {
    const refreshed = deferred<Awaited<ReturnType<typeof api.requestDiscoveryAndWait>>>();
    const discoveryRequested = deferred<void>();
    vi.spyOn(api, "pickDirectory").mockResolvedValue("/projects");
    const add = vi.spyOn(api, "addScanRoot").mockResolvedValue({
      id: "scan-root",
      path: "/projects",
      enabled: true,
      max_depth: 5,
      created_at: "2026-11-28T00:00:00Z",
    });
    const refresh = vi.spyOn(api, "requestDiscoveryAndWait").mockImplementationOnce(() => {
      discoveryRequested.resolve();
      return refreshed.promise;
    });
    const success = vi.spyOn(toast, "success").mockReturnValue("directory-added");
    const warning = vi.spyOn(toast, "warning").mockReturnValue("discovery-busy");
    renderHook(() => useAppNavigation());
    act(() => useWorkspaceStore.getState().setMessage("Previous error"));

    await act(async () => {
      useAppStore.getState().setMenuCommand({ command: "add-scan-root" });
    });
    await discoveryRequested.promise;

    expect(add).toHaveBeenCalledExactlyOnceWith("/projects", 5);
    expect(success.mock.calls.map(([message]) => message)).toEqual(["Directory added"]);
    expect(warning).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().message).toBe("Previous error");

    await act(async () => {
      refreshed.reject(new Error("queue-full"));
      await refreshed.promise.catch(() => undefined);
    });

    expect(warning.mock.calls.map(([message]) => message)).toEqual(["Discovery busy"]);
    expect(useWorkspaceStore.getState().message).toBe("Previous error");
    expect(add).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledExactlyOnceWith();
  });

  it("routes session refresh to the mounted hub instead of starting discovery", async () => {
    testDoubles.location.pathname = "/sessions";
    const listener = vi.fn();
    window.addEventListener(SESSION_REFRESH_EVENT, listener);
    try {
      const { result } = renderHook(() => useAppNavigation());
      await act(async () => result.current.refreshCurrentView());
      expect(listener).toHaveBeenCalledOnce();
      expect(testDoubles.requestRefresh).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(SESSION_REFRESH_EVENT, listener);
    }
  });

  it("retires an old global notice when entering settings without clearing its failure state", () => {
    const { rerender } = renderHook(() => useAppNavigation());
    act(() => useWorkspaceStore.getState().setMessage("previous page failed"));
    expect(useWorkspaceStore.getState().messageDismissed).toBe(false);
    testDoubles.location.pathname = "/settings";
    rerender();
    expect(useWorkspaceStore.getState()).toMatchObject({
      message: "previous page failed",
      messageDismissed: true,
    });
    testDoubles.location.pathname = "/catalog";
    rerender();
    expect(useWorkspaceStore.getState().messageDismissed).toBe(true);
  });

  it.each(["previous page failed", "destination failed"])(
    "keeps a new destination notice with text %s during navigation",
    (message) => {
      const { rerender } = renderHook(() => useAppNavigation());
      act(() => useWorkspaceStore.getState().setMessage("previous page failed"));
      testDoubles.location.pathname = "/settings";
      act(() => {
        useWorkspaceStore.getState().setMessage(message);
        rerender();
      });
      expect(useWorkspaceStore.getState()).toMatchObject({ message, messageDismissed: false });
    },
  );

  it("does not loop while resolving a direct workspace route after discovery fails", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    testDoubles.location.pathname = "/workspace/missing-workspace";
    testDoubles.workspaces.mockRejectedValueOnce(new Error("workspace discovery unavailable"));

    renderHook(() => useAppNavigation(), { wrapper });

    await waitFor(() => {
      expect(useWorkspaceStore.getState().message).toContain("workspace discovery unavailable");
    });
    expect(testDoubles.workspaces).toHaveBeenCalledOnce();
    queryClient.clear();
  });

  it("publishes a fresh missing-workspace notice for another destination and a completed retry", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    testDoubles.location.pathname = "/workspace/missing-a";
    const { result, rerender } = renderHook(() => useAppNavigation(), { wrapper });
    await waitFor(() => expect(useWorkspaceStore.getState().message).toBe("Not found"));
    const first = useWorkspaceStore.getState().messageRevision;
    act(() => useWorkspaceStore.getState().dismissMessage(first));
    rerender();
    expect(useWorkspaceStore.getState()).toMatchObject({
      messageRevision: first,
      messageDismissed: true,
    });
    testDoubles.location.pathname = "/workspace/missing-b";
    rerender();
    await waitFor(() =>
      expect(useWorkspaceStore.getState().messageRevision).toBeGreaterThan(first),
    );
    expect(useWorkspaceStore.getState()).toMatchObject({
      message: "Not found",
      messageDismissed: false,
    });
    const second = useWorkspaceStore.getState().messageRevision;
    act(() => useWorkspaceStore.getState().dismissMessage(second));
    await act(async () => result.current.retryWorkspaces());
    await waitFor(() =>
      expect(useWorkspaceStore.getState().messageRevision).toBeGreaterThan(second),
    );
    expect(useWorkspaceStore.getState().messageDismissed).toBe(false);
    testDoubles.location.pathname = "/settings";
    rerender();
    expect(useWorkspaceStore.getState().messageDismissed).toBe(true);
    testDoubles.location.pathname = "/workspace/missing-b";
    rerender();
    expect(useWorkspaceStore.getState().messageDismissed).toBe(false);
    queryClient.clear();
  });

  it("opens settings without discarding the current workspace draft", () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const draft = {} as Manifest;
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      workspaceDrafts: { [workspace.id]: draft },
    });

    const { result } = renderHook(() => useAppNavigation());

    act(() => result.current.openSettings());

    expect(testDoubles.navigate).toHaveBeenCalledOnce();
    expect(testDoubles.navigate.mock.calls[0][0].to).toBe("/settings");
    expect(testDoubles.navigate.mock.calls[0][0].search({})).toEqual({
      settingsSection: "agents",
      settingsTarget: undefined,
    });
    expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(workspace.id);
    expect(useWorkspaceStore.getState().workspaceDrafts[workspace.id]).toBe(draft);
    expect(testDoubles.notify).not.toHaveBeenCalled();
  });

  it.each(["en-US", "zh-CN", "zh-Hant", "ja-JP"] as const)(
    "clears applied feedback after visiting settings and returning without discarding the draft in %s",
    async (locale) => {
      await initializeI18n(locale);
      const workspace: WorkspaceSummary = {
        id: "workspace-1",
        path: "/workspace",
        name: "Workspace",
        status: "healthy",
        asset_count: 0,
        warning_count: 0,
        sources: [],
      };
      const draft = { instructions: { shared: "Unsaved draft" } } as Manifest;
      const plan: ChangeSet = {
        id: "reviewed-plan",
        project_root: workspace.path,
        created_at: "",
        changes: [],
        requires_home_approval: false,
      };
      useWorkspaceStore.setState({
        selectedWorkspace: workspace,
        project: workspace.path,
        manifest: draft,
        baselineManifest: "saved-manifest",
        workspaceDrafts: { [workspace.id]: draft },
        changeSet: plan,
        appliedChanges: {
          workspaceId: workspace.id,
          project: workspace.path,
          changeSet: { ...plan, id: "previously-applied" },
          applied: ["AGENTS.md"],
          backupDir: "",
        },
      });
      testDoubles.location.pathname = "/workspace/workspace-1/assets";
      const { result, rerender } = renderHook(() => useAppNavigation());
      expect(useWorkspaceStore.getState().appliedChanges).toBeDefined();
      act(() => result.current.openSettings("diagnostics"));
      expect(testDoubles.navigate.mock.calls.at(-1)?.[0].to).toBe("/settings");
      testDoubles.location.pathname = "/settings";
      rerender();
      expect(useWorkspaceStore.getState().appliedChanges).toBeUndefined();
      expect(useWorkspaceStore.getState().manifest).toBe(draft);
      expect(useWorkspaceStore.getState().workspaceDrafts[workspace.id]).toBe(draft);
      expect(useWorkspaceStore.getState().changeSet).toBe(plan);
      await act(async () => {
        expect(await result.current.openWorkspace(workspace, "assets")).toBe(true);
      });
      testDoubles.location.pathname = "/workspace/workspace-1/assets";
      rerender();
      expect(useWorkspaceStore.getState().appliedChanges).toBeUndefined();
      expect(useWorkspaceStore.getState().manifest).toBe(draft);
      expect(testDoubles.confirm).not.toHaveBeenCalled();
    },
  );
  it.each(["/catalog", "/sessions"])(
    "clears applied feedback for a direct transition to %s while retaining workspace data",
    (target) => {
      const applied = {
        workspaceId: "workspace-1",
        project: "/workspace",
        changeSet: {
          id: "applied",
          project_root: "/workspace",
          created_at: "",
          changes: [],
          requires_home_approval: false,
        },
        applied: ["AGENTS.md"],
        backupDir: "",
      };
      useWorkspaceStore.setState({ project: "/workspace", appliedChanges: applied });
      testDoubles.location.pathname = "/workspace/workspace-1/changes";
      const { rerender } = renderHook(() => useAppNavigation());
      expect(useWorkspaceStore.getState().appliedChanges).toBe(applied);
      testDoubles.location.pathname = target;
      rerender();
      expect(useWorkspaceStore.getState().appliedChanges).toBeUndefined();
      expect(useWorkspaceStore.getState().project).toBe("/workspace");
    },
  );
  it("retains applied feedback while moving between pages within the same workspace", () => {
    const applied = {
      workspaceId: "workspace-1",
      project: "/workspace",
      changeSet: {
        id: "applied",
        project_root: "/workspace",
        created_at: "",
        changes: [],
        requires_home_approval: false,
      },
      applied: ["AGENTS.md"],
      backupDir: "",
    };
    useWorkspaceStore.setState({ appliedChanges: applied });
    testDoubles.location.pathname = "/workspace/workspace-1/changes";
    const { rerender } = renderHook(() => useAppNavigation());
    testDoubles.location.pathname = "/workspace/workspace-1/sessions";
    rerender();
    expect(useWorkspaceStore.getState().appliedChanges).toBe(applied);
  });
  it("uses the same guarded settings action for native navigation requests", () => {
    useAppStore.setState({
      navigationRequest: { page: "settings", settings_section: "privacy" },
    });

    renderHook(() => useAppNavigation());

    expect(testDoubles.navigate).toHaveBeenCalledOnce();
    expect(testDoubles.navigate.mock.calls[0][0].search({})).toEqual({
      settingsSection: "workspaces",
      settingsTarget: "workspaces-search-index",
    });
    expect(useAppStore.getState().navigationRequest).toBeUndefined();
  });

  it("opens a session the menu bar asks for once the list has it, with its first message", async () => {
    const created = {
      id: "new-session",
      agent: "codex",
      workspace_id: "w",
      title: "Codex",
      availability: "readable",
      archived: false,
      sidechain: false,
    };
    testDoubles.refreshCatalog.mockResolvedValueOnce([]).mockResolvedValue([created]);
    useAppStore.setState({
      navigationRequest: {
        page: "sessions",
        session_id: "new-session",
        draft: "Fix the login timeout",
      },
    });

    renderHook(() => useAppNavigation());

    expect(useAppStore.getState().navigationRequest).toBeUndefined();
    await waitFor(() =>
      expect(testDoubles.navigate).toHaveBeenCalledWith({
        to: "/sessions",
        search: { sessionId: "new-session" },
      }),
    );
    expect(testDoubles.refreshCatalog).toHaveBeenCalledTimes(2);
    // The session's own composer takes the first message and sends it.
    const { takeNewSessionDraft } = await import("@agentkib/session-ui");
    expect(takeNewSessionDraft("new-session")).toMatchObject({
      text: "Fix the login timeout",
      send: true,
    });
  });

  it("bridges cross-window session + turn_id requests via UserTodoNavigationBridge without re-rendering the outer shell on task summary updates", async () => {
    const empty = { entries: [], count: 0 };
    const makeSummary = (version: string, runningCount: number): ConversationTaskSummary => ({
      version,
      coverage: { complete: true, sources: [] },
      groups: {
        pendingApproval: empty,
        pendingAnswer: empty,
        running: { entries: [], count: runningCount },
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      userTodos: { entries: [], count: 0 },
    });
    const transport = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(typeof url === "string" ? url : url.toString(), "https://fixture.test");
      if (path.pathname.endsWith("/catalog")) {
        return Response.json({ taskSummary: makeSummary("v0", 0) });
      }
      throw new Error(`Unexpected route: ${path.pathname}`);
    });
    const client = new WebClient(transport);
    const access = {
      status: "approved",
      taskSummaryVersion: 1,
      protocolVersion: 2,
      device: { id: "desktop", send: true },
    } as Access;
    testDoubles.refreshCatalog.mockResolvedValue([
      {
        id: "s-todo",
        agent: "claude-code",
        workspace_id: "w",
        title: "Lead thread",
        availability: "readable",
        archived: false,
        sidechain: false,
      },
      {
        id: "s-other",
        agent: "codex",
        workspace_id: "w",
        title: "Other thread",
        availability: "readable",
        archived: false,
        sidechain: false,
      },
    ]);

    const viewport = document.createElement("div");
    let shellRenders = 0;
    let latestTodos: ReturnType<typeof useUserTodos>;

    function TranscriptProbe({ inspectTranscript }: { inspectTranscript: boolean }) {
      const todos = useUserTodos();
      latestTodos = todos;
      const viewportRef = useRef<HTMLDivElement | null>(null);
      viewportRef.current = inspectTranscript ? viewport : null;
      useUserTodoSourceJump({
        sessionId: "s-todo",
        viewportRef,
        ready: inspectTranscript,
        cursor: null,
      });
      return null;
    }

    function Shell({ inspectTranscript }: { inspectTranscript: boolean }) {
      shellRenders += 1;
      useAppNavigation();
      return (
        <UserTodoProvider client={client} access={access}>
          <UserTodoNavigationBridge />
          <TranscriptProbe inspectTranscript={inspectTranscript} />
        </UserTodoProvider>
      );
    }

    const { rerender } = render(<Shell inspectTranscript={false} />);
    await waitFor(() => expect(latestTodos?.snapshot?.version).toBe("v0"));

    // Task summary updates (e.g. running count changing) must NOT re-render the outer navigation shell.
    const rendersBeforeSummary = shellRenders;
    for (let i = 1; i <= 5; i += 1) {
      act(() => {
        publishUserTodoUpdate(client, { taskSummary: makeSummary(`v${i}`, i) });
      });
    }
    expect(latestTodos?.snapshot?.version).toBe("v5");
    expect(shellRenders).toBe(rendersBeforeSummary);

    // Cross-window session + turn_id request arms source-jump via the inner bridge and opens the session.
    act(() => {
      useAppStore.getState().setNavigationRequest({
        page: "sessions",
        session_id: "s-todo",
        turn_id: "turn-missing",
        configure_popover: false,
      });
    });

    await waitFor(() =>
      expect(testDoubles.navigate).toHaveBeenCalledWith({
        to: "/sessions",
        search: { sessionId: "s-todo" },
      }),
    );
    await waitFor(() =>
      expect(latestTodos?.sourceJump).toMatchObject({
        sessionId: "s-todo",
        turnId: "turn-missing",
      }),
    );

    // When the opened session transcript does not contain turn-missing, source-jump finishes
    // cleanly and leaves the session open without error.
    rerender(<Shell inspectTranscript={true} />);
    await waitFor(() => expect(latestTodos?.sourceJump).toBeUndefined());
    expect(testDoubles.navigate).toHaveBeenCalledTimes(1);

    // Re-arm a pending source-jump while not inspecting, then send a session request without turn_id
    // to confirm the bridge clears stale source-jump state.
    rerender(<Shell inspectTranscript={false} />);
    act(() => {
      useAppStore.getState().setNavigationRequest({
        page: "sessions",
        session_id: "s-todo",
        turn_id: "turn-active",
        configure_popover: false,
      });
    });
    await waitFor(() =>
      expect(latestTodos?.sourceJump).toMatchObject({
        sessionId: "s-todo",
        turnId: "turn-active",
      }),
    );

    act(() => {
      useAppStore.getState().setNavigationRequest({
        page: "sessions",
        session_id: "s-other",
        configure_popover: false,
      });
    });
    await waitFor(() => expect(latestTodos?.sourceJump).toBeUndefined());
    await waitFor(() =>
      expect(testDoubles.navigate).toHaveBeenLastCalledWith({
        to: "/sessions",
        search: { sessionId: "s-other" },
      }),
    );
  });

  it("retains cross-window turn_id when UserTodoProvider becomes ready later and hands off recreated main-window turnId search params", async () => {
    const empty = { entries: [], count: 0 };
    const summary: ConversationTaskSummary = {
      version: "v0",
      coverage: { complete: true, sources: [] },
      groups: {
        pendingApproval: empty,
        pendingAnswer: empty,
        running: empty,
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      userTodos: { entries: [], count: 0 },
    };
    const transport = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(
        typeof url === "string" ? url : url.toString(),
        "https://fixture.test",
      ).pathname;
      if (pathname.endsWith("/catalog")) return Response.json({ taskSummary: summary });
      throw new Error(`Unexpected route: ${pathname}`);
    });
    const client = new WebClient(transport);
    const approved = {
      status: "approved",
      taskSummaryVersion: 1,
      protocolVersion: 2,
      device: { id: "desktop", send: true },
    } as Access;

    let latestTodos: ReturnType<typeof useUserTodos>;
    let onArmed:
      | ((jump: NonNullable<ReturnType<typeof useUserTodos>>["sourceJump"]) => void)
      | undefined;
    function Probe() {
      const todos = useUserTodos();
      latestTodos = todos;
      if (todos?.sourceJump && onArmed) {
        const notify = onArmed;
        onArmed = undefined;
        notify(todos.sourceJump);
      }
      return null;
    }

    function Shell({ access }: { access?: Access }) {
      useAppNavigation();
      return (
        <UserTodoProvider client={client} access={access}>
          <UserTodoNavigationBridge />
          <Probe />
        </UserTodoProvider>
      );
    }

    // 1. Cross-window IPC arrives while UserTodoProvider is still unready (access=undefined).
    const armedDelayed = new Promise<NonNullable<ReturnType<typeof useUserTodos>>["sourceJump"]>(
      (resolve) => {
        onArmed = resolve;
      },
    );
    const { rerender } = render(<Shell access={undefined} />);
    act(() => {
      useAppStore.getState().setNavigationRequest({
        page: "sessions",
        session_id: "s-todo",
        turn_id: "turn-delayed",
        configure_popover: false,
      });
    });
    expect(useAppStore.getState().todoSourceJumpRequest).toMatchObject({
      sessionId: "s-todo",
      turnId: "turn-delayed",
    });
    expect(latestTodos).toBeUndefined();

    rerender(<Shell access={approved} />);
    expect(await armedDelayed).toMatchObject({ sessionId: "s-todo", turnId: "turn-delayed" });
    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();

    // 2. Recreated main window boots directly on /sessions?sessionId=...&turnId=...
    //    before UserTodoProvider is ready: useAppNavigation bridges turnId into
    //    todoSourceJumpRequest, strips turnId from the URL, and arms source-jump once ready.
    cleanup();
    testDoubles.navigate.mockClear();
    testDoubles.location.pathname = "/sessions";
    testDoubles.search = { sessionId: "s-rebuilt", turnId: "turn-rebuilt" };

    const armedRebuilt = new Promise<NonNullable<ReturnType<typeof useUserTodos>>["sourceJump"]>(
      (resolve) => {
        onArmed = resolve;
      },
    );
    const rebuilt = render(<Shell access={undefined} />);
    expect(useAppStore.getState().todoSourceJumpRequest).toMatchObject({
      sessionId: "s-rebuilt",
      turnId: "turn-rebuilt",
    });
    expect(testDoubles.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/sessions", replace: true }),
    );
    const searchUpdater = testDoubles.navigate.mock.calls.at(-1)?.[0]?.search;
    expect(typeof searchUpdater).toBe("function");
    expect(searchUpdater({ sessionId: "s-rebuilt", turnId: "turn-rebuilt" })).toEqual({
      sessionId: "s-rebuilt",
      turnId: undefined,
    });

    testDoubles.search = { sessionId: "s-rebuilt" };
    rebuilt.rerender(<Shell access={approved} />);
    expect(await armedRebuilt).toMatchObject({ sessionId: "s-rebuilt", turnId: "turn-rebuilt" });
    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();

    // 3. Explicit invalidation: navigating to another page clears any unconsumed turn request.
    rebuilt.rerender(<Shell access={undefined} />);
    act(() => {
      useAppStore.getState().setTodoSourceJumpRequest({
        sessionId: "s-todo",
        turnId: "turn-cancelled",
      });
      useAppStore.getState().setNavigationRequest({
        page: "home",
        configure_popover: false,
      });
    });
    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();
  });

  it.each(["en-US", "zh-CN", "zh-Hant", "ja-JP"] as const)(
    "blocks settings navigation with an operation warning in %s",
    async (locale) => {
      await initializeI18n(locale);
      useWorkspaceStore.setState({ applyingChanges: true });
      const { result } = renderHook(() => useAppNavigation());
      act(() => expect(result.current.openSettings("diagnostics")).toBe(false));
      expect(testDoubles.navigate).not.toHaveBeenCalled();
      expect(testDoubles.notify).toHaveBeenCalledExactlyOnceWith(tr("workspace.changesApplying"));
      expect(testDoubles.notify).not.toHaveBeenCalledWith(tr("dialog.quit.changesApplying"));
    },
  );

  it("redirects the legacy MCP integration anchor directly to Catalog MCP through guarded settings navigation", () => {
    const { result } = renderHook(() => useAppNavigation());
    act(() => result.current.openSettings("integrations", "integrations-mcp"));
    expect(testDoubles.navigate).toHaveBeenCalledOnce();
    expect(testDoubles.navigate.mock.calls[0][0].to).toBe("/catalog");
    expect(
      testDoubles.navigate.mock.calls[0][0].search({ settingsTarget: "diagnostics-activity" }),
    ).toMatchObject({
      assetSection: "mcp",
      catalogTarget: "mcp-network",
    });
  });

  it("keeps the integration shortcut blocked while a change plan is applying", () => {
    useWorkspaceStore.setState({ applyingChanges: true });
    const { result } = renderHook(() => useAppNavigation());
    act(() => expect(result.current.openSettings("integrations", "integrations-mcp")).toBe(false));
    expect(testDoubles.navigate).not.toHaveBeenCalled();
    expect(testDoubles.notify).toHaveBeenCalledOnce();
  });

  it.each(["toolbar", "menu"] as const)(
    "blocks a workspace refresh from the %s while a handoff is applying",
    async (entry) => {
      const workspace: WorkspaceSummary = {
        id: "workspace-1",
        path: "/workspace",
        name: "Workspace",
        status: "healthy",
        asset_count: 0,
        warning_count: 0,
        sources: [],
      };
      const manifest = {} as Manifest;
      const changeSet: ChangeSet = {
        id: "native-import-plan",
        project_root: workspace.path,
        created_at: "2026-10-16T00:00:00Z",
        requires_home_approval: false,
        changes: [],
      };
      const launchRequest: SessionHandoffLaunchRequest = {
        mode: "native-import",
        operation_id: "native-import-operation",
        workspace_id: workspace.id,
        target_agent: "codex",
        plan_hash: "plan-hash",
      };
      useWorkspaceStore.setState({
        selectedWorkspace: workspace,
        project: workspace.path,
        manifest,
        baselineManifest: JSON.stringify(manifest),
        changeSet,
        handoffLaunchRequest: launchRequest,
        applyingChanges: true,
      });
      testDoubles.location.pathname = "/workspace/workspace-1/changes";
      const scan = vi.spyOn(api, "scan");
      const loadManifest = vi.spyOn(api, "manifest");
      const runtime = vi.spyOn(api, "runtime");
      if (entry === "menu") useAppStore.getState().setMenuCommand({ command: "refresh-current" });
      const { result } = renderHook(() => useAppNavigation());

      if (entry === "toolbar") await act(async () => result.current.refreshCurrentView());
      else await waitFor(() => expect(testDoubles.notify).toHaveBeenCalledOnce());

      expect(scan).not.toHaveBeenCalled();
      expect(loadManifest).not.toHaveBeenCalled();
      expect(runtime).not.toHaveBeenCalled();
      expect(testDoubles.notify).toHaveBeenCalledOnce();
      const current = useWorkspaceStore.getState();
      expect(current.busy).toBe(false);
      expect(current.applyingChanges).toBe(true);
      expect(current.manifest).toBe(manifest);
      expect(current.changeSet).toBe(changeSet);
      expect(current.handoffLaunchRequest).toBe(launchRequest);
    },
  );

  it("rechecks the applying lock immediately before starting a workspace reload", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const manifest = {} as Manifest;
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest,
    });
    testDoubles.location.pathname = "/workspace/workspace-1/changes";
    const scan = vi.spyOn(api, "scan");
    const loadManifest = vi.spyOn(api, "manifest");
    const runtime = vi.spyOn(api, "runtime");
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => {
      const refreshing = result.current.refreshCurrentView();
      useWorkspaceStore.getState().setApplyingChanges(true);
      await refreshing;
    });

    expect(scan).not.toHaveBeenCalled();
    expect(loadManifest).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().busy).toBe(false);
    expect(useWorkspaceStore.getState().manifest).toBe(manifest);
  });

  it("blocks adding a workspace before opening the directory picker", async () => {
    useWorkspaceStore.setState({ applyingChanges: true });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => result.current.addWorkspace());

    expect(testDoubles.open).not.toHaveBeenCalled();
    expect(testDoubles.notify).toHaveBeenCalledOnce();
  });

  it.each([
    ["during the disk read", "newer draft"],
    ["during the disk read", "baseline"],
    ["before the disk read starts", "newer draft"],
    ["before the disk read starts", "baseline"],
  ])("retains edits made %s, including %s, on a global workspace refresh", async (timing, text) => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const baseline: Manifest = {
      schema_version: 2,
      workspace: { id: workspace.id, name: workspace.name },
      instructions: { shared: "baseline", scoped: [], platform_overrides: {} },
      skills: [],
      connections: [],
      adapters: {},
      mcp: { config: "mcp.json" },
      memories: { require_approval: true },
    };
    const draft = {
      ...baseline,
      instructions: { ...baseline.instructions, shared: "original draft" },
    };
    const disk = {
      ...baseline,
      instructions: { ...baseline.instructions, shared: "new disk content" },
    };
    const scan: WorkspaceScan = {
      root: workspace.path,
      manifest_exists: true,
      agents: [],
      assets: [],
      warnings: [],
    };
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      project: workspace.path,
      scan,
      manifest: draft,
      baselineManifest: JSON.stringify(baseline),
    });
    testDoubles.location.pathname = "/workspace/workspace-1/assets";
    let finish!: (value: WorkspaceScan) => void;
    const pending = new Promise<WorkspaceScan>((resolve) => {
      finish = resolve;
    });
    const scanRequest = vi.spyOn(api, "scan").mockReturnValue(pending);
    vi.spyOn(api, "manifest").mockResolvedValue(disk);
    vi.spyOn(api, "runtime").mockResolvedValue({ app_name: "AgentKib" } as RuntimeInfo);
    const { result } = renderHook(() => useAppNavigation());
    const newer = { ...draft, instructions: { ...draft.instructions, shared: text } };
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = result.current.refreshCurrentView();
      if (timing === "before the disk read starts") useWorkspaceStore.getState().setManifest(newer);
    });
    await waitFor(() => expect(scanRequest).toHaveBeenCalledOnce());
    if (timing === "during the disk read")
      act(() => useWorkspaceStore.getState().setManifest(newer));
    await act(async () => {
      finish({ ...scan });
      await refreshing;
    });
    expect(useWorkspaceStore.getState().manifest).toEqual(
      timing === "before the disk read starts" && text === "baseline" ? disk : newer,
    );
    expect(useWorkspaceStore.getState().baselineManifest).toBe(
      JSON.stringify(
        timing === "before the disk read starts" && text === "baseline" ? disk : baseline,
      ),
    );
    expect(useWorkspaceStore.getState().busy).toBe(false);
  });

  it.each([true, false])(
    "resolves restored draft conflicts from the global refresh (load disk: %s)",
    async (loadDisk) => {
      const workspace: WorkspaceSummary = {
        id: "workspace-1",
        path: "/workspace",
        name: "Workspace",
        status: "healthy",
        asset_count: 0,
        warning_count: 0,
        sources: [],
      };
      const baseline: Manifest = {
        schema_version: 2,
        workspace: { id: workspace.id, name: workspace.name },
        instructions: { shared: "saved", scoped: [], platform_overrides: {} },
        skills: [],
        connections: [],
        adapters: {},
        mcp: { config: "mcp.json" },
        memories: { require_approval: true },
      };
      const draft = {
        ...baseline,
        instructions: { ...baseline.instructions, shared: "cached edit" },
      };
      const disk = {
        ...baseline,
        instructions: { ...baseline.instructions, shared: "external edit" },
      };
      useWorkspaceStore.setState({
        selectedWorkspace: workspace,
        project: workspace.path,
        manifest: draft,
      });
      useWorkspaceStore
        .getState()
        .cacheWorkspaceDraft(workspace.id, draft, JSON.stringify(baseline));
      testDoubles.location.pathname = "/workspace/workspace-1/assets";
      testDoubles.confirm.mockResolvedValue(loadDisk);
      vi.spyOn(api, "scan").mockResolvedValue({
        root: workspace.path,
        manifest_exists: true,
        agents: [],
        assets: [],
        warnings: [],
      });
      vi.spyOn(api, "manifest").mockResolvedValue(disk);
      vi.spyOn(api, "runtime").mockResolvedValue({ app_name: "AgentKib" } as RuntimeInfo);
      const { result } = renderHook(() => useAppNavigation());
      await act(async () => result.current.refreshCurrentView());
      expect(testDoubles.confirm).toHaveBeenCalledOnce();
      expect(useWorkspaceStore.getState().manifest).toEqual(loadDisk ? disk : draft);
      expect(useWorkspaceStore.getState().workspaceDraftBaselines[workspace.id]).toBe(
        loadDisk ? undefined : JSON.stringify(baseline),
      );
    },
  );

  it("does not reopen the old workspace while an explicit workspace navigation is pending", async () => {
    const current: WorkspaceSummary = {
      id: "atlas",
      path: "/synthetic/atlas",
      name: "Atlas",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const next: WorkspaceSummary = {
      ...current,
      id: "design",
      path: "/synthetic/design",
      name: "Design",
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(homeKeys.workspaces(), [current, next]);
    queryClient.setQueryData(homeKeys.memories(), []);
    queryClient.setQueryData(homeKeys.refreshJobs(), []);
    let finishNavigation!: () => void;
    const pendingNavigation = new Promise<void>((resolve) => {
      finishNavigation = resolve;
    });
    testDoubles.navigate.mockReturnValue(pendingNavigation);
    testDoubles.location.pathname = "/workspace/atlas/assets";
    let activeRoute = {
      kind: "workspace" as const,
      workspaceId: current.id,
      page: "assets" as const,
    };
    useWorkspaceStore.setState({ selectedWorkspace: current, project: current.path });
    const { result, rerender, unmount } = renderHook(() => useAppNavigation(activeRoute), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    try {
      await act(async () => {
        expect(await result.current.openWorkspace(next, "assets")).toBe(true);
      });
      // The router may keep the old location and committed matches while its
      // asynchronous navigation is pending, after the store selected the target.
      await act(async () => Promise.resolve());
      expect(testDoubles.location.pathname).toBe("/workspace/atlas/assets");
      expect(testDoubles.navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/workspace/$workspaceId/assets",
        params: { workspaceId: next.id },
        search: {},
      });
      expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(next.id);
      expect(useWorkspaceStore.getState().project).toBe(next.path);
    } finally {
      // Complete the same navigation so neither the test nor a future pending
      // navigation guard leaks state into the next test.
      activeRoute = { ...activeRoute, workspaceId: next.id };
      testDoubles.location.pathname = "/workspace/design/assets";
      await act(async () => {
        rerender();
        finishNavigation();
        await pendingNavigation;
      });
      unmount();
      queryClient.clear();
    }
  });

  function renderPendingWorkspaceNavigation() {
    const [atlas, design, northstar] = ["atlas", "design", "northstar"].map(
      (id): WorkspaceSummary => ({
        id,
        path: `/synthetic/${id}`,
        name: id,
        status: "healthy",
        asset_count: 0,
        warning_count: 0,
        sources: [],
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(homeKeys.workspaces(), [atlas, design, northstar]);
    queryClient.setQueryData(homeKeys.memories(), []);
    queryClient.setQueryData(homeKeys.refreshJobs(), []);
    const navigations: Array<{
      workspaceId: string;
      promise: Promise<void>;
      resolve: () => void;
      reject: (reason: Error) => void;
    }> = [];
    testDoubles.navigate.mockImplementation((options: { params: { workspaceId: string } }) => {
      let resolve!: () => void;
      let reject!: (reason: Error) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      navigations.push({ workspaceId: options.params.workspaceId, promise, resolve, reject });
      return promise;
    });
    testDoubles.location.pathname = `/workspace/${atlas!.id}/assets`;
    let activeRoute = {
      kind: "workspace" as const,
      workspaceId: atlas!.id,
      page: "assets" as const,
    };
    useWorkspaceStore.setState({ selectedWorkspace: atlas, project: atlas!.path });
    const hook = renderHook(() => useAppNavigation(activeRoute), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    return {
      atlas: atlas!,
      design: design!,
      northstar: northstar!,
      navigations,
      result: hook.result,
      commit(workspace: WorkspaceSummary) {
        activeRoute = { ...activeRoute, workspaceId: workspace.id };
        testDoubles.location.pathname = `/workspace/${workspace.id}/assets`;
        hook.rerender();
      },
      async cleanup() {
        await act(async () => {
          hook.unmount();
          navigations.forEach((entry) => entry.resolve());
          await Promise.allSettled(navigations.map((entry) => entry.promise));
        });
        queryClient.clear();
      },
    };
  }

  it.each(["cancelled", "failed"] as const)(
    "reconciles the actual workspace after the current navigation is %s",
    async (outcome) => {
      const fixture = renderPendingWorkspaceNavigation();
      try {
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.design, "assets");
        });
        expect(fixture.navigations.map((entry) => entry.workspaceId)).toEqual([fixture.design.id]);
        await act(async () => {
          if (outcome === "failed") fixture.navigations[0]!.reject(new Error("Navigation failed"));
          else fixture.navigations[0]!.resolve();
        });
        expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.atlas.id);
        expect(useWorkspaceStore.getState().project).toBe(fixture.atlas.path);
        expect(fixture.navigations.map((entry) => entry.workspaceId)).toEqual([
          fixture.design.id,
          fixture.atlas.id,
        ]);
        await act(async () => {
          fixture.navigations[1]!.resolve();
        });
        expect(useWorkspaceStore.getState().message).toBe(
          outcome === "failed" ? "Error: Navigation failed" : "",
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("reports the current navigation failure after the restored workspace's load clears old notices", async () => {
    const fixture = renderPendingWorkspaceNavigation();
    try {
      await act(async () => {
        await fixture.result.current.openWorkspace(fixture.design, "assets");
      });
      await act(async () => {
        fixture.navigations[0]!.reject(new Error("Unable to open workspace"));
      });
      expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.atlas.id);
      await act(async () => {
        useWorkspaceStore.getState().setBusy(true);
        useWorkspaceStore.getState().setMessage("");
        fixture.navigations[1]!.resolve();
      });
      expect(useWorkspaceStore.getState().message).toBe("");
      await act(async () => {
        useWorkspaceStore.getState().setBusy(false);
      });
      expect(useWorkspaceStore.getState().message).toBe("Error: Unable to open workspace");
      expect(testDoubles.notify).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    "keeps newer feedback priority when the current navigation fails (dismissed: %s)",
    async (dismissed) => {
      const fixture = renderPendingWorkspaceNavigation();
      try {
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.design, "assets");
        });
        act(() => {
          const state = useWorkspaceStore.getState();
          state.setMessage("Newer page feedback");
          if (dismissed) state.dismissMessage(useWorkspaceStore.getState().messageRevision);
        });
        await act(async () => {
          fixture.navigations[0]!.reject(new Error("Outdated failure"));
        });
        await act(async () => {
          fixture.navigations[1]!.resolve();
        });
        expect(useWorkspaceStore.getState().message).toBe(dismissed ? "" : "Newer page feedback");
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("does not replace newer page feedback with an older navigation rejection", async () => {
    const fixture = renderPendingWorkspaceNavigation();
    try {
      await act(async () => {
        await fixture.result.current.openWorkspace(fixture.design, "assets");
      });
      await act(async () => {
        await fixture.result.current.openWorkspace(fixture.northstar, "assets");
      });
      await act(async () => {
        fixture.commit(fixture.northstar);
        fixture.navigations[1]!.resolve();
      });
      act(() => useWorkspaceStore.getState().setMessage("Current workspace feedback"));
      await act(async () => {
        fixture.navigations[0]!.reject(new Error("Obsolete navigation failed"));
      });
      expect(useWorkspaceStore.getState().message).toBe("Current workspace feedback");
      expect(useWorkspaceStore.getState().messageDismissed).toBe(false);
      expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.northstar.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(["completed", "failed"] as const)(
    "keeps a newer workspace intent pending when an older navigation %s first",
    async (outcome) => {
      const fixture = renderPendingWorkspaceNavigation();
      try {
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.design, "assets");
        });
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.northstar, "assets");
        });
        await act(async () => {
          fixture.commit(fixture.design);
        });
        await act(async () => {
          if (outcome === "failed")
            fixture.navigations[0]!.reject(new Error("Older navigation failed"));
          else fixture.navigations[0]!.resolve();
        });
        expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.northstar.id);
        expect(fixture.navigations.map((entry) => entry.workspaceId)).toEqual([
          fixture.design.id,
          fixture.northstar.id,
        ]);
        await act(async () => {
          fixture.commit(fixture.northstar);
          fixture.navigations[1]!.resolve();
        });
        expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.northstar.id);
        expect(fixture.navigations).toHaveLength(2);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(["completed", "failed"] as const)(
    "keeps the newer committed workspace when an older navigation %s afterward",
    async (outcome) => {
      const fixture = renderPendingWorkspaceNavigation();
      try {
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.design, "assets");
        });
        await act(async () => {
          await fixture.result.current.openWorkspace(fixture.northstar, "assets");
        });
        await act(async () => {
          fixture.commit(fixture.northstar);
          fixture.navigations[1]!.resolve();
        });
        await act(async () => {
          if (outcome === "failed")
            fixture.navigations[0]!.reject(new Error("Older navigation failed"));
          else fixture.navigations[0]!.resolve();
        });
        expect(useWorkspaceStore.getState().selectedWorkspace?.id).toBe(fixture.northstar.id);
        expect(useWorkspaceStore.getState().project).toBe(fixture.northstar.path);
        expect(fixture.navigations.map((entry) => entry.workspaceId)).toEqual([
          fixture.design.id,
          fixture.northstar.id,
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("blocks direct workspace navigation while a ChangeSet is applying", async () => {
    const currentWorkspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace-1",
      name: "Current workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const nextWorkspace: WorkspaceSummary = {
      ...currentWorkspace,
      id: "workspace-2",
      path: "C:/workspace-2",
      name: "Next workspace",
    };
    useWorkspaceStore.setState({ applyingChanges: true, selectedWorkspace: currentWorkspace });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => result.current.openWorkspace(nextWorkspace));

    expect(testDoubles.navigate).not.toHaveBeenCalled();
    expect(testDoubles.notify).toHaveBeenCalledOnce();
    expect(useWorkspaceStore.getState().selectedWorkspace).toBe(currentWorkspace);
    expect(useWorkspaceStore.getState().applyingChanges).toBe(true);
  });

  it("rechecks the ChangeSet state after the directory picker", async () => {
    testDoubles.open.mockImplementation(async () => {
      useWorkspaceStore.setState({ applyingChanges: true });
      return "C:/new-workspace";
    });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => result.current.addWorkspace());

    expect(testDoubles.open).toHaveBeenCalledOnce();
    expect(testDoubles.notify).toHaveBeenCalledOnce();
  });

  it("blocks history navigation while a ChangeSet is applying", async () => {
    useWorkspaceStore.setState({ applyingChanges: true });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => {
      expect(await result.current.prepareHistoryNavigation(homeHistoryEntry)).toBe(false);
    });

    expect(testDoubles.notify).toHaveBeenCalledOnce();
  });

  it("keeps history and workspace state when leaving a draft is cancelled", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest: {} as Manifest,
      baselineManifest: '{"version":0}',
    });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => {
      expect(await result.current.prepareHistoryNavigation(homeHistoryEntry)).toBe(false);
    });

    expect(testDoubles.confirm).toHaveBeenCalledOnce();
    expect(useWorkspaceStore.getState().selectedWorkspace).toBe(workspace);
    expect(testDoubles.navigate).not.toHaveBeenCalled();
  });

  it("clears workspace state after confirming protected history navigation", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    testDoubles.confirm.mockResolvedValue(true);
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest: {} as Manifest,
      baselineManifest: '{"version":0}',
    });
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => {
      expect(await result.current.prepareHistoryNavigation(homeHistoryEntry)).toBe(true);
    });

    expect(useWorkspaceStore.getState().selectedWorkspace).toBeUndefined();
    expect(useWorkspaceStore.getState().project).toBe("");
    expect(testDoubles.navigate).not.toHaveBeenCalled();
  });

  it("reports tool refresh failures without rejecting the toolbar action", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    testDoubles.location.pathname = "/settings";
    testDoubles.search = { settingsSection: "tools" };
    testDoubles.agentTools.mockRejectedValueOnce(new Error("refresh unavailable"));
    const { result } = renderHook(() => useAppNavigation(), { wrapper });

    await act(async () => result.current.refreshCurrentView());

    expect(testDoubles.agentTools).toHaveBeenCalledWith(true);
    expect(useWorkspaceStore.getState().message).toContain("refresh unavailable");
    queryClient.clear();
  });

  it("prioritizes a tools settings refresh over retained workspace state", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const snapshot = { tools: [], detected_at: "2026-09-03T00:00:00Z" };
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    testDoubles.location.pathname = "/settings";
    testDoubles.search = { settingsSection: "tools" };
    testDoubles.agentTools.mockResolvedValueOnce(snapshot);
    const manifest = {} as Manifest;
    useWorkspaceStore.setState({
      message: "previous error",
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest,
    });
    const { result } = renderHook(() => useAppNavigation(), { wrapper });

    await act(async () => result.current.refreshCurrentView());

    expect(useWorkspaceStore.getState().message).toBe("");
    expect(queryClient.getQueryData(["settings", "agent-tools"])).toBe(snapshot);
    expect(useWorkspaceStore.getState().selectedWorkspace).toBe(workspace);
    expect(useWorkspaceStore.getState().project).toBe(workspace.path);
    expect(useWorkspaceStore.getState().manifest).toBe(manifest);
    queryClient.clear();
  });

  it("clears stale workspace busy state when opening settings without discarding the draft", () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const manifest = {} as Manifest;
    const draft = {} as Manifest;
    useWorkspaceStore.setState({
      busy: true,
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest,
      baselineManifest: '{"version":0}',
      workspaceDrafts: { [workspace.id]: draft },
    });
    testDoubles.location.pathname = "/workspace/workspace-1";
    const { rerender } = renderHook(() => useAppNavigation());

    testDoubles.location.pathname = "/settings";
    testDoubles.search = { settingsSection: "tools" };
    rerender();

    const state = useWorkspaceStore.getState();
    expect(state.busy).toBe(false);
    expect(state.selectedWorkspace).toBe(workspace);
    expect(state.project).toBe(workspace.path);
    expect(state.manifest).toBe(manifest);
    expect(state.baselineManifest).toBe('{"version":0}');
    expect(state.workspaceDrafts[workspace.id]).toBe(draft);
  });

  it("goes to the workspace list when Workspaces is chosen from inside a workspace", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    useWorkspaceStore.setState({ selectedWorkspace: workspace, project: workspace.path });
    testDoubles.location.pathname = "/workspace/workspace-1";
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => result.current.navigateGlobal("workspaces"));

    // 导航记忆里存的正是当前工作区；这里不能再"恢复"到它，否则列表页永远到不了。
    expect(testDoubles.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/workspaces" }),
    );
    expect(useWorkspaceStore.getState().selectedWorkspace).toBeUndefined();
  });

  it("refreshes the home route instead of retained workspace state", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "C:/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const manifest = {} as Manifest;
    useWorkspaceStore.setState({
      selectedWorkspace: workspace,
      project: workspace.path,
      manifest,
    });
    testDoubles.location.pathname = "/";
    const { result } = renderHook(() => useAppNavigation());

    await act(async () => result.current.refreshCurrentView());

    expect(testDoubles.requestRefresh).toHaveBeenCalledWith(true);
    // The home lists sessions from the catalog, so its refresh reads the catalog again too.
    expect(testDoubles.refreshCatalog).toHaveBeenCalledOnce();
    expect(useWorkspaceStore.getState().selectedWorkspace).toBe(workspace);
    expect(useWorkspaceStore.getState().manifest).toBe(manifest);
  });

  it("restores the last workbench session or project when returning from another section, while menu bar home always opens overview", async () => {
    const workspace: WorkspaceSummary = {
      id: "workspace-1",
      path: "/workspace",
      name: "Workspace",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(homeKeys.workspaces(), [workspace]);
    queryClient.setQueryData(homeKeys.memories(), []);
    queryClient.setQueryData(homeKeys.refreshJobs(), []);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    testDoubles.location.pathname = "/sessions";
    testDoubles.search = { sessionId: "session-42" };
    const { result, rerender } = renderHook(() => useAppNavigation(), { wrapper });

    // Move out of Workbench to Catalog, then return via rail/shortcut Workbench action.
    testDoubles.location.pathname = "/catalog";
    testDoubles.search = {};
    rerender();
    act(() => result.current.navigateGlobal("home"));
    expect(testDoubles.navigate).toHaveBeenLastCalledWith({
      to: "/sessions",
      search: { sessionId: "session-42" },
    });

    // Menu bar page: "home" always opens Pending Overview ("/"), even from Catalog.
    testDoubles.navigate.mockClear();
    act(() => {
      useAppStore.getState().setNavigationRequest({ page: "home", configure_popover: false });
    });
    expect(testDoubles.navigate).toHaveBeenLastCalledWith({
      to: "/",
      search: {},
    });

    // Native macOS View -> Workbench (Cmd+1) restores the last Workbench session from Catalog.
    testDoubles.navigate.mockClear();
    act(() => {
      useAppStore.getState().setNavigationRequest({
        page: "home",
        restore_workbench: true,
        configure_popover: false,
      });
    });
    expect(testDoubles.navigate).toHaveBeenLastCalledWith({
      to: "/sessions",
      search: { sessionId: "session-42" },
    });

    // Clicking Workbench while already inside Workbench opens Pending Overview ("/").
    testDoubles.location.pathname = "/sessions";
    testDoubles.search = { sessionId: "session-42" };
    rerender();
    testDoubles.navigate.mockClear();
    act(() => result.current.navigateGlobal("home"));
    expect(testDoubles.navigate).toHaveBeenLastCalledWith({
      to: "/",
      search: {},
    });

    // Last Workbench view can also be a project settings page.
    testDoubles.location.pathname = "/workspace/workspace-1/assets";
    testDoubles.search = {};
    rerender();
    testDoubles.location.pathname = "/insights";
    rerender();
    testDoubles.navigate.mockClear();
    await act(async () => {
      result.current.navigateGlobal("home");
      await Promise.resolve();
    });
    expect(testDoubles.navigate).toHaveBeenLastCalledWith({
      to: "/workspace/$workspaceId/assets",
      params: { workspaceId: "workspace-1" },
      search: {},
    });
    queryClient.clear();
  });
});
