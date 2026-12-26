// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationSessionSummary,
  Manifest,
  RuntimeInfo,
  WorkspaceSummary,
} from "@/core/types";
import { initializeI18n, tr } from "@/core/i18n";
import {
  AppNavigationProvider,
  type AppNavigationContextValue,
} from "@/features/app/AppNavigationContext";
import { isWorkbenchRoute, parseHistoryRoute } from "@/features/app/app-route";
import { useAppNavigation } from "@/features/app/useAppNavigation";
import { useWorkspaceStore } from "@/features/workspace/workspace-store";
import { useAppStore } from "@/stores/app-store";
import {
  DesktopConversationWindowProvider,
  useDesktopConversationWindow,
} from "./DesktopConversationWindow";
import { SessionHubProvider } from "./SessionHubContext";
import { SessionHubPage } from "./SessionHubPage";
import { SessionDirectory } from "./SessionDirectory";
import { useSessionViewStore } from "./session-view-store";
import type {
  DesktopConversationBridge,
  DesktopConversationResponse,
} from "@/core/conversation-bridge";
import type { Live } from "@agentkib/web-client";
import { EmbeddedConversation } from "./conversation/desktop-embedded-conversation";

const harness = vi.hoisted(() => ({
  confirm: vi.fn(),
  notify: vi.fn(),
  bootId: "boot-1",
  sessions: [] as ConversationSessionSummary[],
  realContinuation: false,
  workspaces: [] as WorkspaceSummary[],
  bridge: undefined as DesktopConversationBridge | undefined,
  appNav: undefined as ReturnType<typeof useAppNavigation> | undefined,
  windowConv: undefined as ReturnType<typeof useDesktopConversationWindow> | undefined,
}));

vi.mock("@/components/AppDialogProvider", () => ({
  useAppDialogs: () => ({
    confirm: harness.confirm,
    notify: harness.notify,
  }),
  useOptionalAppDialogs: () => ({
    confirm: harness.confirm,
    notify: harness.notify,
  }),
}));

vi.mock("@/core/api", () => ({
  api: {
    getWorkspaceScan: vi.fn().mockResolvedValue({}),
    getWorkspaceManifest: vi.fn().mockResolvedValue({
      version: 1,
      workspace: { name: "Project" },
      rules: [],
      skills: [],
      mcp: [],
      agents: {},
    }),
    openWorkspaceStoragePath: vi.fn().mockResolvedValue(undefined),
    workspaceSessions: vi.fn().mockResolvedValue([]),
    refreshWorkspaceSessions: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/features/home/home-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/home/home-query")>()),
  homeKeys: { workspaces: ["workspaces"] },
  useOptionalQueryClient: () => undefined,
  useHomeWorkspaces: () => ({
    data: harness.workspaces,
    isPending: false,
    isSuccess: true,
    isError: false,
    error: null,
    dataUpdatedAt: 1,
    errorUpdatedAt: 0,
    refetch: vi.fn(),
  }),
  useHomeMemories: () => ({ data: [], isPending: false }),
  useHomeRefreshJobs: () => ({ data: [], isPending: false }),
  useHomeInstallations: () => ({
    data: [
      { agent: "codex", installed: true },
      { agent: "antigravity", installed: true },
    ],
    isLoading: false,
    isPending: false,
  }),
  useHomeDoctorSummaries: () => ({ data: {}, isPending: false }),
  useHomeRemoteStatus: () => ({ data: undefined, isPending: false }),
}));

vi.mock("./useSessionCatalog", () => ({
  useSessionCatalog: () => ({
    sessions: [],
    ready: true,
    usable: true,
    refreshing: false,
    errors: {},
    statuses: [],
    refresh: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock("./conversation-catalog", () => ({
  useConversationCatalog: () => ({
    sessions: harness.sessions,
    ready: true,
    usable: true,
    refreshing: false,
  }),
  refreshConversationCatalog: vi.fn().mockResolvedValue([]),
  cachedConversationCatalog: () => ({
    indexEnabled: true,
    sessions: harness.sessions,
  }),
  observeConversationCatalog: () => () => {},
}));

vi.mock("./new-session/NewSessionPane", async (importOriginal) => {
  const { NewSessionPane } = await importOriginal<typeof import("./new-session/NewSessionPane")>();
  return {
    NewSessionPane: (props: React.ComponentProps<typeof NewSessionPane>) =>
      harness.realContinuation ? (
        <NewSessionPane {...props} />
      ) : (
        <div data-testid="new-session-pane">New session</div>
      ),
  };
});

vi.mock("@/features/home/WorkbenchOverview", () => ({
  WorkbenchOverview: () => <div data-testid="workbench-overview">Overview</div>,
}));

vi.mock("@/features/remote/remote-catalog-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/remote/remote-catalog-store")>()),
  useRemoteCatalogEntries: () => ({ hosts: [], sessions: [], workspaces: [], errors: {} }),
  refreshRemoteCatalog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./DesktopConversationPane", () => ({
  DesktopConversationPane: ({
    sessionId,
    onContinueInNewSession,
  }: React.ComponentProps<
    (typeof import("./DesktopConversationPane"))["DesktopConversationPane"]
  >) => {
    const windowConversation = useDesktopConversationWindow();
    if (!windowConversation || !sessionId) return null;
    return (
      <EmbeddedConversation
        client={windowConversation.client}
        sessionId={sessionId}
        locale="en-US"
        readInitialCatalog={() => ({ indexEnabled: true, sessions: harness.sessions })}
        observeCatalog={() => () => {}}
        sidebarSessions={harness.sessions}
        onSessionChange={() => {}}
        onContinueInNewSession={onContinueInNewSession}
      />
    );
  },
}));

const projectWorkspace: WorkspaceSummary = {
  id: "w1",
  name: "Project Alpha",
  path: "/work/alpha",
  status: "healthy",
  sources: [],
  asset_count: 1,
  warning_count: 0,
};

const leadSession: ConversationSessionSummary = {
  id: "lead-1",
  workspace_id: "w1",
  agent: "codex",
  title: "Lead session",
  availability: "readable",
  archived: false,
  sidechain: false,
  updated_at: "2026-12-10T01:00:00Z",
  orchestration: {
    role: "lead",
    workers: 1,
    paused: false,
  },
  projectAgent: { lead: true, worker: true },
};

const workerSession: ConversationSessionSummary = {
  id: "worker-1",
  workspace_id: "w1",
  agent: "codex",
  title: "Worker one",
  availability: "readable",
  archived: false,
  sidechain: false,
  updated_at: "2026-12-10T01:01:00Z",
  orchestration: {
    role: "worker",
    leadId: "lead-1",
    name: "Reviewer",
  },
};

const baseManifest = {
  version: 1,
  workspace: { name: "Project Alpha" },
  rules: [{ id: "r1", title: "Original rule", body: "Original" }],
  skills: [],
  mcp: [],
  agents: {},
} as unknown as Manifest;

const dirtyManifest = {
  version: 1,
  workspace: { name: "Project Alpha" },
  rules: [{ id: "r1", title: "Edited rule", body: "Modified unsaved content" }],
  skills: [],
  mcp: [],
  agents: {},
} as unknown as Manifest;

const transcriptEvents = Array.from({ length: 12 }, (_, index) => ({
  id: `evt-${index + 1}`,
  kind: index % 2 === 0 ? "user-message" : "agent-message",
  turn_id: `turn-${Math.floor(index / 2) + 1}`,
  content: `Message ${index + 1}`,
  attachment_count: 0,
  truncated: false,
}));

function createBridge(): DesktopConversationBridge {
  return {
    request: vi.fn(async (path: string): Promise<DesktopConversationResponse> => {
      const url = new URL(path, "https://desktop.invalid/");
      if (url.pathname === "/access") {
        return {
          status: 200,
          body: {
            protocolVersion: 2,
            status: "approved",
            experimentalEnabled: true,
            csrfToken: "local",
            bootId: harness.bootId,
            device: { id: "desktop-1", name: "Desktop", send: true, approve: true, manage: true },
          },
        };
      }
      if (url.pathname === "/catalog" || url.pathname === "/sessions") {
        return {
          status: 200,
          body: { indexEnabled: true, sessions: harness.sessions },
        };
      }
      if (url.pathname === "/events") {
        return {
          status: 200,
          body: { events: transcriptEvents, warnings: [], next_cursor: null },
        };
      }
      if (url.pathname === "/capabilities") {
        return {
          status: 200,
          body: {
            sessionId: url.searchParams.get("sessionId") ?? "lead-1",
            revision: 1,
            features: {},
            provider: {
              operations: { execution: false },
              projectAgent: { lead: true, worker: true },
            },
          },
        };
      }
      if (url.pathname === "/live") {
        return {
          status: 200,
          body: {
            sessionId: url.searchParams.get("sessionId") ?? "lead-1",
            status: "idle",
            revision: 1,
            sendEnabled: true,
            approvals: [],
            questions: [],
          },
        };
      }
      if (url.pathname === "/settings") {
        return {
          status: 200,
          body: {
            sessionId: url.searchParams.get("sessionId") ?? "lead-1",
            current: {},
            available: {},
          },
        };
      }
      if (url.pathname === "/queue") {
        return {
          status: 200,
          body: { sessionId: url.searchParams.get("sessionId") ?? "lead-1", data: [] },
        };
      }
      if (url.pathname === "/task-summary") {
        return {
          status: 200,
          body: {
            version: "1",
            groups: {
              pendingApproval: { count: 0, entries: [] },
              pendingAnswer: { count: 0, entries: [] },
              running: { count: 0, entries: [] },
              needsReview: { count: 0, entries: [] },
              failed: { count: 0, entries: [] },
              completed: { count: 0, entries: [] },
            },
            coverage: { complete: true, sources: [] },
            userTodos: { count: 0, entries: [] },
          },
        };
      }
      return { status: 200, body: {} };
    }),
    upload: vi.fn().mockResolvedValue({ status: 200, body: {} }),
    subscribe: vi.fn().mockResolvedValue({ subscriptionId: "sub-1", events: [] }),
    acknowledge: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    onEvent: () => () => {},
    onUnavailable: () => () => {},
    onControlChanged: () => () => {},
  };
}

function WorkbenchShell() {
  const location = useLocation();
  const route = parseHistoryRoute(location.pathname);
  const app = useAppNavigation(route);
  const windowConv = useDesktopConversationWindow();
  harness.appNav = app;
  harness.windowConv = windowConv;
  const workbench = isWorkbenchRoute(route);
  const sessionsRoute = route.kind === "global" && route.page === "sessions";
  return (
    <AppNavigationProvider value={{ app } as AppNavigationContextValue}>
      <SessionHubProvider active={workbench} sessionsRoute={sessionsRoute}>
        <div className="workbench-test-shell">
          {workbench && (
            <aside data-testid="persistent-directory">
              <SessionDirectory />
            </aside>
          )}
          <main data-testid="workbench-main">
            <Outlet />
          </main>
        </div>
      </SessionHubProvider>
    </AppNavigationProvider>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function buildRouter(initialEntry: string) {
  const rootRoute = createRootRoute({ component: WorkbenchShell });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="overview-route">Overview</div>,
  });
  const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sessions",
    validateSearch: (search: Record<string, unknown>) => ({
      sessionId: typeof search.sessionId === "string" ? search.sessionId : undefined,
    }),
    component: SessionHubPage,
  });
  const catalogRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/catalog",
    component: () => <div data-testid="catalog-route">Library</div>,
  });
  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/workspace/$workspaceId",
    component: () => <div data-testid="workspace-route">Project config</div>,
  });
  const routeTree = rootRoute.addChildren([homeRoute, sessionsRoute, catalogRoute, workspaceRoute]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

async function waitForRoute(
  router: ReturnType<typeof buildRouter>,
  predicate: (pathname: string, search: Record<string, unknown>) => boolean,
) {
  const matches = () =>
    predicate(
      router.state.location.pathname,
      router.state.location.search as Record<string, unknown>,
    );
  if (!matches()) {
    await act(
      () =>
        new Promise<void>((resolve) => {
          const stop = router.subscribe("onResolved", () => {
            if (!matches()) return;
            stop();
            resolve();
          });
        }),
    );
  }
  await act(async () => {
    await router.load();
  });
}

function workbenchWrites() {
  harness.sessions = [{ ...leadSession, agent: "antigravity", orchestration: undefined }];
  harness.realContinuation = true;
  const request = vi.mocked(harness.bridge!.request);
  const respond = request.getMockImplementation()!;
  const firstWrite = deferred<void>();
  const secondWrite = deferred<void>();
  const firstResponse = deferred<DesktopConversationResponse>();
  const secondResponse = deferred<DesktopConversationResponse>();
  let state: { status: Live["status"]; revision: number } = { status: "idle", revision: 1 };
  const reads = new Map<string, { entered: () => void; release: Promise<void> }>();
  const sends: { requestId: string; expectedRevision: number; text: string }[] = [];
  request.mockImplementation(async (path, body) => {
    const url = new URL(path, "https://desktop.invalid/");
    if (url.pathname === "/send") {
      sends.push(body as (typeof sends)[number]);
      if (sends.length === 1) {
        firstWrite.resolve();
        return firstResponse.promise;
      }
      secondWrite.resolve();
      return secondResponse.promise;
    }
    if (url.pathname.startsWith("/requests/")) return { status: 200, body: { found: false } };
    const replyState = state;
    const read = reads.get(url.pathname);
    if (read) {
      reads.delete(url.pathname);
      read.entered();
      await read.release;
    }
    const original = await respond(path, body);
    if (url.pathname === "/access") {
      const body = original.body as { device: object };
      return {
        ...original,
        body: {
          ...body,
          sendAdmissionVersion: 1,
          device: { ...body.device, accessMode: "full", attachments: true },
        },
      };
    }
    if (url.pathname === "/catalog")
      return {
        ...original,
        body: { ...(original.body as object), workspaces: harness.workspaces },
      };
    if (url.pathname === "/managed/options")
      return {
        status: 200,
        body: { available: true, models: [], permissionModes: [], workspaces: [] },
      };
    if (url.pathname === "/live" || url.pathname === "/managed/capabilities")
      return {
        status: 200,
        body: {
          sessionId: url.searchParams.get("sessionId"),
          workspaceId: "w1",
          ...replyState,
          executionMode: "acp-managed",
          runtimeBootId: "runtime",
          sendAdmissionVersion: 1,
          sendEnabled: replyState.status === "idle",
          features: {
            send:
              replyState.status === "idle"
                ? { available: true }
                : { available: false, reason: "session-read-only" },
          },
          ...(replyState.status === "unsupported" && { reason: "session-read-only" }),
          ...(replyState.status === "running" && { stopEnabled: true, turnId: "host-turn" }),
          approvals: [],
          questions: [],
        },
      };
    return original;
  });
  vi.mocked(harness.bridge!.subscribe).mockImplementation(async (id) => {
    const subscriptionId = `test-${id}`;
    if (!id) return { subscriptionId, events: [] };
    const state = await request(`/live?sessionId=${id}`);
    return {
      subscriptionId,
      events: [
        {
          protocolVersion: 2,
          sessionId: id,
          subscriptionId,
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq: 0,
          cursor: "initial",
          type: "snapshot",
          payload: { live: state.body as Live },
        },
      ],
      cursor: "initial",
    };
  });
  const listeners = new Set<Parameters<DesktopConversationBridge["onEvent"]>[0]>();
  harness.bridge!.onEvent = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let sequence = 0;
  async function publishLive(next: typeof state) {
    state = next;
    const { body } = await request("/live?sessionId=lead-1");
    const seq = ++sequence;
    await act(async () => {
      for (const listener of listeners)
        listener({
          protocolVersion: 2,
          sessionId: "lead-1",
          subscriptionId: "test-lead-1",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq,
          cursor: `update-${seq}`,
          type: "snapshot",
          payload: { live: body as Live },
        });
    });
  }
  const router = buildRouter("/sessions?sessionId=lead-1");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { getByTestId } = render(
    <QueryClientProvider client={queryClient}>
      <DesktopConversationWindowProvider>
        <RouterProvider router={router} />
      </DesktopConversationWindowProvider>
    </QueryClientProvider>,
  );
  const editor = () => within(getByTestId("workbench-main")).getByRole("textbox");
  const submit = () =>
    getByTestId("workbench-main").querySelector<HTMLButtonElement>('button[type="submit"]')!;
  async function returnFromOverview() {
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    await act(async () => router.history.back());
    await waitForRoute(router, (_, params) => params.sessionId === "lead-1");
    await screen.findByText("Message 12");
  }
  return {
    router,
    main: () => getByTestId("workbench-main"),
    editor,
    submit,
    returnFromOverview,
    publishLive,
    holdRead(path: "/events" | "/live") {
      const entered = deferred<void>();
      const release = deferred<void>();
      reads.set(path, { entered: entered.resolve, release: release.promise });
      return { entered: entered.promise, release: release.resolve };
    },
    setHostLive(next: typeof state) {
      state = next;
    },
    writes: [firstWrite, secondWrite] as const,
    responses: [firstResponse, secondResponse] as const,
    sends,
  };
}

let frames: Map<number, FrameRequestCallback>;
let frameId: number;
let positions: WeakMap<Element, number>;
const viewportHeight = 400;
const contentHeight = 1000;

function flushFrames() {
  act(() => {
    for (let round = 0; frames.size && round < 20; round++) {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    }
  });
}

describe("desktop workbench navigation regressions", () => {
  beforeAll(() => initializeI18n("en-US"));

  beforeEach(() => {
    vi.clearAllMocks();
    frames = new Map();
    frameId = 0;
    positions = new WeakMap();
    harness.workspaces = [projectWorkspace];
    harness.realContinuation = false;
    harness.sessions = [leadSession, workerSession];
    harness.bootId = "boot-1";
    harness.bridge = createBridge();
    harness.confirm.mockResolvedValue(false);
    harness.notify.mockResolvedValue(undefined);
    Object.defineProperty(window, "desktopConversation", {
      configurable: true,
      value: harness.bridge,
    });
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return this.classList.contains("reader-scroll") ? viewportHeight : 0;
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.classList.contains("reader-scroll") ? contentHeight : 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return positions.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      next: number,
    ) {
      positions.set(this, Math.max(0, Math.min(next, contentHeight - viewportHeight)));
    });
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ runtime: { session_index_enabled: true } as RuntimeInfo });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useSessionViewStore.setState(useSessionViewStore.getInitialState(), true);
    useSessionViewStore.setState({ workerDrawerOpen: true });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { desktopConversation?: unknown }).desktopConversation;
  });

  it.each([
    ["first refusal before second refusal", 0, false, false],
    ["first refusal before second acceptance", 0, true, false],
    ["second refusal before first acceptance", 1, true, false],
    ["first refusal with continuation opened while the second is in flight", 0, true, true],
  ] as const)(
    "keeps the write fence across Overview when the %s arrives",
    async (_, rejectedAt, acceptsLast, continueWhilePending) => {
      const { router, main, editor, submit, returnFromOverview, writes, responses, sends } =
        workbenchWrites();
      const [firstWrite, secondWrite] = writes;
      await screen.findByText("Message 12");
      fireEvent.change(editor(), { target: { value: "first request" } });
      await act(async () => {
        fireEvent.click(submit());
        await firstWrite.promise;
      });

      await returnFromOverview();
      fireEvent.change(editor(), { target: { value: "newer draft" } });
      await act(async () => {
        fireEvent.click(submit());
        await secondWrite.promise;
      });
      const refusal = {
        status: 409,
        body: { error: "control_preflight_rejected", controlOutcome: "not-dispatched" },
      };
      await act(async () => responses[rejectedAt].resolve(refusal));

      if (!continueWhilePending) await returnFromOverview();
      expect(editor()).toHaveValue("newer draft");
      expect(submit()).toBeDisabled();
      fireEvent.click(submit());
      expect(sends).toMatchObject([
        { expectedRevision: 1, text: "first request" },
        { expectedRevision: 1, text: "newer draft" },
      ]);
      expect(sends[0].requestId).not.toBe(sends[1].requestId);
      const continueFromRefusal = async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Continue in new session" }));
        await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
        await within(main()).findByRole("textbox");
        expect(editor()).toHaveValue(rejectedAt === 0 ? "first request" : "newer draft");
      };
      if (continueWhilePending) await continueFromRefusal();
      await act(async () =>
        responses[1 - rejectedAt].resolve(
          acceptsLast
            ? {
                status: 200,
                body: {
                  accepted: true,
                  requestId: sends[1 - rejectedAt].requestId,
                  sessionId: "lead-1",
                  controlOutcome: "accepted",
                },
              }
            : refusal,
        ),
      );
      if (continueWhilePending) {
        expect(editor()).toHaveValue("first request");
      } else {
        expect(editor()).toHaveValue("newer draft");
        expect(submit()).toBeDisabled();
        if (acceptsLast) await continueFromRefusal();
      }
      expect(sends).toHaveLength(2);
    },
  );

  it("does not carry a request still in flight when the source becomes read-only", async () => {
    const { router, main, editor, submit, writes, responses, sends, publishLive } =
      workbenchWrites();
    await screen.findByText("Message 12");
    fireEvent.change(editor(), { target: { value: "still in flight" } });
    await act(async () => {
      fireEvent.click(submit());
      await writes[0].promise;
    });

    await publishLive({ status: "unsupported", revision: 0 });
    fireEvent.click(within(main()).getByRole("button", { name: /new session/i }));
    await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
    expect(await within(main()).findByRole("textbox")).toHaveValue("");
    expect(submit()).toBeDisabled();
    await act(async () =>
      responses[0].resolve({
        status: 409,
        body: { error: "control_preflight_rejected", controlOutcome: "not-dispatched" },
      }),
    );
    expect(editor()).toHaveValue("");
    expect(sends).toHaveLength(1);
  });

  it.each([
    { draft: "", interimTurn: false },
    { draft: "user composed now", interimTurn: false },
    { draft: "user composed now", interimTurn: true },
  ])(
    "does not carry an accepted retry into a new session after the source becomes read-only ($draft; interim: $interimTurn)",
    async ({ draft, interimTurn }) => {
      const { router, main, editor, submit, writes, responses, sends, publishLive } =
        workbenchWrites();
      const original = "first request";
      await screen.findByText("Message 12");
      fireEvent.change(editor(), { target: { value: original } });
      await act(async () => {
        fireEvent.click(submit());
        await writes[0].promise;
        responses[0].resolve({
          status: 409,
          body: { error: "control_preflight_rejected", controlOutcome: "not-dispatched" },
        });
      });
      expect(editor()).toHaveValue(original);
      expect(submit()).toBeDisabled();

      await publishLive({ status: "idle", revision: 2 });
      expect(submit()).toBeEnabled();
      await act(async () => {
        fireEvent.click(submit());
        await writes[1].promise;
        responses[1].resolve({
          status: 200,
          body: {
            accepted: true,
            completed: false,
            requestId: sends[1].requestId,
            sessionId: "lead-1",
            runtimeBootId: "runtime",
            controlOutcome: "accepted",
          },
        });
      });
      expect(sends).toMatchObject([
        { expectedRevision: 1, text: original },
        { expectedRevision: 2, text: original },
      ]);
      expect(sends[0].requestId).not.toBe(sends[1].requestId);
      expect(editor()).toHaveValue("");
      if (interimTurn) {
        await publishLive({ status: "running", revision: 3 });
        await publishLive({ status: "idle", revision: 4 });
      }
      if (draft) fireEvent.change(editor(), { target: { value: draft } });
      await publishLive({ status: "unsupported", revision: 0 });
      const preservedEditor = within(main()).queryByRole("textbox");
      if (draft) {
        expect(preservedEditor).toHaveValue(draft);
        expect(preservedEditor).toBeDisabled();
      } else {
        expect(preservedEditor).toBeNull();
      }
      fireEvent.click(
        within(main()).getByRole("button", {
          name: draft ? "Continue in new session" : "New session",
        }),
      );
      await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
      expect(await within(main()).findByRole("textbox")).toHaveValue(draft);
      if (!draft) expect(submit()).toBeDisabled();
      expect(sends).toHaveLength(2);
    },
  );

  it.each(["live first", "history first", "newer stream before direct read"] as const)(
    "settles the post-send zero-revision view-only read with %s",
    async (order) => {
      const host = workbenchWrites();
      await act(async () => host.router.load());
      expect(screen.getByText("Message 12")).toBeVisible();
      fireEvent.change(host.editor(), { target: { value: "first message" } });
      await act(async () => {
        fireEvent.click(host.submit());
        await host.writes[0].promise;
      });
      expect(host.sends).toMatchObject([{ expectedRevision: 1, text: "first message" }]);
      const live = host.holdRead("/live");
      const history = host.holdRead("/events");
      host.setHostLive({ status: "unsupported", revision: 0 });
      try {
        await act(async () => {
          host.responses[0].resolve({
            status: 200,
            body: {
              accepted: true,
              completed: false,
              requestId: host.sends[0].requestId,
              sessionId: "lead-1",
              runtimeBootId: "runtime",
              controlOutcome: "accepted",
            },
          });
          await Promise.all([live.entered, history.entered]);
        });
        if (order === "live first") {
          await act(async () => live.release());
          expect(host.submit()).toBeDisabled();
        } else if (order === "history first") {
          await act(async () => history.release());
        } else {
          await host.publishLive({ status: "idle", revision: 2 });
        }
      } finally {
        await act(async () => {
          live.release();
          history.release();
        });
      }
      const view = within(host.main());
      expect(host.sends).toHaveLength(1);
      if (order === "newer stream before direct read") {
        expect(view.queryByText("View only")).toBeNull();
        expect(host.editor()).toHaveValue("");
        const nextDraft = "the next draft";
        fireEvent.change(host.editor(), { target: { value: nextDraft } });
        expect(host.submit()).toBeEnabled();
        await act(async () => {
          fireEvent.click(host.submit());
          await host.writes[1].promise;
          host.responses[1].resolve({
            status: 200,
            body: {
              accepted: true,
              completed: false,
              requestId: host.sends[1].requestId,
              sessionId: "lead-1",
              runtimeBootId: "runtime",
              controlOutcome: "accepted",
            },
          });
        });
        expect(host.sends[1]).toMatchObject({ expectedRevision: 2, text: nextDraft });
        expect(host.sends).toHaveLength(2);
        return;
      }
      expect(view.queryByRole("textbox")).toBeNull();
      expect(view.getByText("View only")).toBeVisible();
      await act(async () => fireEvent.click(view.getByRole("button", { name: "New session" })));
      await waitForRoute(host.router, (path, search) => path === "/sessions" && !search.sessionId);
      expect(host.editor()).toHaveValue("");
      expect(host.sends).toHaveLength(1);
    },
  );

  it.each(["", "C is independent"])(
    "retires an untouched continuation after the source is edited and reverted (%j)",
    async (nextDraft) => {
      const { router, main, editor, submit, writes, responses, sends, publishLive } =
        workbenchWrites();
      const original = "refused source draft";
      await screen.findByText("Message 12");
      fireEvent.change(editor(), { target: { value: original } });
      await act(async () => {
        fireEvent.click(submit());
        await writes[0].promise;
        responses[0].resolve({
          status: 409,
          body: { error: "control_preflight_rejected", controlOutcome: "not-dispatched" },
        });
      });

      async function continueWith(text: string) {
        fireEvent.click(within(main()).getByRole("button", { name: /new session/i }));
        await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
        expect(await within(main()).findByRole("textbox")).toHaveValue(text);
      }

      await publishLive({ status: "idle", revision: 2 });
      await publishLive({ status: "unsupported", revision: 0 });
      await continueWith(original);
      await publishLive({ status: "idle", revision: 3 });
      fireEvent.click(screen.getByRole("button", { name: /Lead session/ }));
      await waitForRoute(router, (_, params) => params.sessionId === "lead-1");
      await screen.findByText("Message 12");
      fireEvent.change(editor(), { target: { value: original + " edited" } });
      fireEvent.change(editor(), { target: { value: original } });
      await act(async () => {
        fireEvent.click(submit());
        await writes[1].promise;
        responses[1].resolve({
          status: 200,
          body: {
            accepted: true,
            requestId: sends[1].requestId,
            sessionId: "lead-1",
            runtimeBootId: "runtime",
            controlOutcome: "accepted",
          },
        });
      });
      expect(editor()).toHaveValue("");
      if (nextDraft) fireEvent.change(editor(), { target: { value: nextDraft } });
      await publishLive({ status: "unsupported", revision: 0 });
      await continueWith(nextDraft);
      expect(sends.map(({ text }) => text)).toEqual([original, original]);
    },
  );

  it("preserves transcript scroll position, unsent draft, directory tree node, and Worker drawer across Overview Back and Library ⌘1 returns, and clears on read-scope change", async () => {
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => frames.delete(id)),
    );
    const router = buildRouter("/sessions?sessionId=lead-1");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      ));
      await router.load();
    });

    // Wait for EmbeddedConversation to fetch access + history and render transcript + draft box.
    const messageRow = await screen.findByText("Message 12");
    expect(messageRow).toBeVisible();
    flushFrames();

    const viewport = container.querySelector<HTMLElement>("section.reader-scroll")!;
    expect(viewport.scrollTop).toBe(600);

    // Type an unsent draft and verify Worker drawer is open & bound to Worker one.
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "Unsent lead draft" } });
    expect(harness.windowConv?.getDraft("lead-1")).toBe("Unsent lead draft");
    const workerDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]");
    expect(workerDrawer).not.toBeNull();
    expect(within(workerDrawer!).getByText("Worker one")).toBeVisible();

    // Scroll up away from bottom to middle of transcript.
    fireEvent.wheel(viewport, { deltaY: -200 });
    viewport.scrollTop = 240;
    fireEvent.scroll(viewport);
    const treeBefore = container.querySelector(".session-directory-tree");
    expect(treeBefore).not.toBeNull();

    // Navigate to Overview via top-row button; directory stays mounted, drawer hides.
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    expect(screen.getByTestId("overview-route")).toBeVisible();
    expect(container.querySelector(".session-directory-tree")).toBe(treeBefore);
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    // Window Back returns to lead-1 with scroll position, draft, and Worker drawer restored.
    await act(async () => {
      router.history.back();
    });
    await waitForRoute(
      router,
      (path, search) => path === "/sessions" && search.sessionId === "lead-1",
    );
    await screen.findByText("Message 12");
    flushFrames();
    const viewportAfterBack = container.querySelector<HTMLElement>("section.reader-scroll")!;
    expect(viewportAfterBack.scrollTop).toBe(240);
    expect(screen.getByRole("textbox")).toHaveValue("Unsent lead draft");
    expect(container.querySelector(".session-directory-tree")).toBe(treeBefore);
    const drawerAfterBack = container.querySelector<HTMLElement>("[data-worker-drawer]");
    expect(drawerAfterBack).not.toBeNull();
    expect(within(drawerAfterBack!).getByText("Worker one")).toBeVisible();

    // Navigate away to Library (/catalog), then return with ⌘1 (navigateGlobal("home")).
    await act(async () => {
      harness.appNav!.navigateGlobal("catalog");
    });
    await waitForRoute(router, (path) => path === "/catalog");
    expect(screen.getByTestId("catalog-route")).toBeVisible();

    await act(async () => {
      harness.appNav!.navigateGlobal("home");
    });
    await waitForRoute(
      router,
      (path, search) => path === "/sessions" && search.sessionId === "lead-1",
    );
    await screen.findByText("Message 12");
    flushFrames();
    const viewportAfterWorkbenchReturn =
      container.querySelector<HTMLElement>("section.reader-scroll")!;
    expect(viewportAfterWorkbenchReturn.scrollTop).toBe(240);
    expect(screen.getByRole("textbox")).toHaveValue("Unsent lead draft");
    const drawerAfterWorkbenchReturn = container.querySelector<HTMLElement>("[data-worker-drawer]");
    expect(drawerAfterWorkbenchReturn).not.toBeNull();
    expect(within(drawerAfterWorkbenchReturn!).getByText("Worker one")).toBeVisible();

    // Changing read scope clears retained reading position & draft so next visit follows bottom.
    harness.bootId = "boot-2";
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    await act(async () => {
      router.history.back();
    });
    await waitForRoute(
      router,
      (path, search) => path === "/sessions" && search.sessionId === "lead-1",
    );
    await screen.findByText("Message 12");
    flushFrames();
    const viewportAfterScopeReset = container.querySelector<HTMLElement>("section.reader-scroll")!;
    expect(viewportAfterScopeReset.scrollTop).toBe(600);
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("guards persistent directory session selection, top-row new session, project menu new session, and ⌘N with workspace leave confirmation and applyingChanges lock", async () => {
    const user = userEvent.setup();
    const router = buildRouter("/workspace/w1");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useWorkspaceStore.setState({
      selectedWorkspace: projectWorkspace,
      project: projectWorkspace.path,
      manifest: dirtyManifest,
      baselineManifest: JSON.stringify(baseManifest),
      applyingChanges: false,
    });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });

    expect(screen.getByTestId("workspace-route")).toBeVisible();
    // On a project config route, Overview must not show active page highlight.
    const overviewButton = screen.getByRole("button", { name: tr("workbench.inboxOverview") });
    expect(overviewButton).not.toHaveAttribute("aria-current", "page");

    // 1) Cancelling unsaved draft confirmation keeps user on /workspace/w1 for all 4 entry points.
    harness.confirm.mockResolvedValue(false);

    // 1a. Session row click
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Lead session/ }));
    });
    expect(harness.confirm).toHaveBeenCalledTimes(1);
    expect(harness.confirm).toHaveBeenLastCalledWith({
      description: tr("workspace.leaveDraftConfirm"),
      tone: "destructive",
    });
    expect(router.state.location.pathname).toBe("/workspace/w1");
    expect(useWorkspaceStore.getState().manifest).toEqual(dirtyManifest);

    // 1b. Top-row New session button
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: tr("sessions.newConversation") }));
    });
    expect(harness.confirm).toHaveBeenCalledTimes(2);
    expect(router.state.location.pathname).toBe("/workspace/w1");
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
    expect(useWorkspaceStore.getState().manifest).toEqual(dirtyManifest);

    // 1c. Project folder ⋯ menu New session
    const projectMenuTrigger = document.querySelector<HTMLButtonElement>(
      `[data-workspace-menu-trigger="${projectWorkspace.id}"]`,
    )!;
    await user.click(projectMenuTrigger);
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: tr("sessions.newConversation") }));
    expect(harness.confirm).toHaveBeenCalledTimes(3);
    expect(router.state.location.pathname).toBe("/workspace/w1");
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
    expect(useWorkspaceStore.getState().manifest).toEqual(dirtyManifest);

    // 1d. ⌘N / Ctrl+N shortcut
    await act(async () => {
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    });
    expect(harness.confirm).toHaveBeenCalledTimes(4);
    expect(router.state.location.pathname).toBe("/workspace/w1");
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
    expect(useWorkspaceStore.getState().manifest).toEqual(dirtyManifest);

    // 2) applyingChanges blocks all 4 entry points with a notification instead of leaving.
    useWorkspaceStore.setState({ applyingChanges: true });
    harness.confirm.mockClear();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Lead session/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: tr("sessions.newConversation") }));
    });
    await user.click(projectMenuTrigger);
    const menuApplying = await screen.findByRole("menu");
    await user.click(
      within(menuApplying).getByRole("menuitem", { name: tr("sessions.newConversation") }),
    );
    await act(async () => {
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    });
    expect(harness.notify).toHaveBeenCalledTimes(4);
    expect(harness.notify).toHaveBeenCalledWith(tr("workspace.changesApplying"));
    expect(harness.confirm).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe("/workspace/w1");
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);

    // 3) Confirming unsaved draft allows leaving to the chosen session and clears workspace draft.
    useWorkspaceStore.setState({ applyingChanges: false });
    harness.confirm.mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Lead session/ }));
    });
    await waitForRoute(
      router,
      (path, search) => path === "/sessions" && search.sessionId === "lead-1",
    );
    expect(useWorkspaceStore.getState().selectedWorkspace).toBeUndefined();
    expect(useWorkspaceStore.getState().manifest).toBeUndefined();

    // 4) Re-enter workspace with unsaved draft and confirm ⌘N: starts new session bound to w1.
    await act(async () => {
      await router.navigate({ to: "/workspace/$workspaceId", params: { workspaceId: "w1" } });
    });
    await waitForRoute(router, (path) => path === "/workspace/w1");
    useWorkspaceStore.setState({
      selectedWorkspace: projectWorkspace,
      project: projectWorkspace.path,
      manifest: dirtyManifest,
      baselineManifest: JSON.stringify(baseManifest),
      applyingChanges: false,
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    });
    await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
    expect(useSessionViewStore.getState()).toMatchObject({
      creatingConversation: true,
      creatingFrom: { workspaceId: "w1" },
    });
    expect(useWorkspaceStore.getState().selectedWorkspace).toBeUndefined();
  });

  it("keeps the Antigravity editor closed until first verification and on a read-only return", async () => {
    harness.sessions = [{ ...leadSession, agent: "antigravity", title: "Archived Antigravity" }];
    const firstLive = deferred<DesktopConversationResponse>();
    const returning = deferred<DesktopConversationResponse>();
    const request = vi.mocked(harness.bridge!.request);
    const respond = request.getMockImplementation()!;
    let pauseAccess = false;
    const startReturn = deferred<void>();
    request.mockImplementation((path, ...args) => {
      const { pathname } = new URL(path, "https://desktop.invalid/");
      if (pathname === "/live") return firstLive.promise;
      if (pathname === "/access" && pauseAccess) {
        startReturn.resolve();
        return returning.promise;
      }
      return respond(path, ...args);
    });
    vi.mocked(harness.bridge!.subscribe).mockImplementation(async (id) => {
      const subscriptionId = "protected-" + id;
      if (!id) return { subscriptionId, events: [] };
      const response = await firstLive.promise;
      const snapshot = {
        protocolVersion: 2 as const,
        sessionId: id,
        subscriptionId,
        runtimeBootId: "runtime",
        epoch: "epoch",
        seq: 0,
        cursor: "cursor-0",
        type: "snapshot" as const,
        payload: { live: response.body as Live },
      };
      return { subscriptionId, events: [snapshot], cursor: snapshot.cursor };
    });
    const router = buildRouter("/sessions?sessionId=lead-1");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });
    expect(await screen.findByText("Message 12")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await act(async () => {
      firstLive.resolve({
        status: 200,
        body: {
          sessionId: "lead-1",
          status: "unsupported",
          reason: "session-read-only",
          revision: 1,
          sendEnabled: false,
          approvals: [],
          questions: [],
        },
      });
    });
    expect(await screen.findByText("View only")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    pauseAccess = true;
    await act(async () => {
      router.history.back();
    });
    await startReturn.promise;
    expect(await screen.findByText("Message 12")).toBeVisible();
    expect(screen.getByText("View only")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const authorization = await respond("/access");
    pauseAccess = false;
    await act(async () => returning.resolve(authorization));
    expect(screen.getByText("View only")).toBeVisible();
  });

  it("waits for write capabilities after live reports idle and retains read-only evidence on return", async () => {
    harness.sessions = [{ ...leadSession, agent: "antigravity" }];
    const request = vi.mocked(harness.bridge!.request);
    const respond = request.getMockImplementation()!;
    const firstCapability = deferred<DesktopConversationResponse>();
    const returnCapability = deferred<DesktopConversationResponse>();
    const initialCheck = deferred<void>();
    const returnCheck = deferred<void>();
    let returning = false;
    request.mockImplementation((path, ...args) => {
      const pathname = new URL(path, "https://desktop.invalid/").pathname;
      if (pathname !== "/managed/capabilities") return respond(path, ...args);
      if (returning) {
        returnCheck.resolve();
        return returnCapability.promise;
      }
      initialCheck.resolve();
      return firstCapability.promise;
    });
    const router = buildRouter("/sessions?sessionId=lead-1");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });
    await initialCheck.promise;
    expect(await screen.findByText("Message 12")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const readOnly = {
      status: 200,
      body: {
        sessionId: "lead-1",
        status: "unsupported",
        executionMode: "acp-managed",
        reason: "session-read-only",
        features: { send: { available: false, reason: "session-read-only" } },
      },
    };
    await act(async () => firstCapability.resolve(readOnly));
    expect(await screen.findByText("View only")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    returning = true;
    await act(async () => router.history.back());
    await returnCheck.promise;
    expect(await screen.findByText("Message 12")).toBeVisible();
    expect(screen.getByText("View only")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await act(async () => returnCapability.resolve(readOnly));
    expect(screen.getByText("View only")).toBeVisible();
  });

  it("preserves an Antigravity refusal across the workbench at the same runtime revision", async () => {
    harness.sessions = [{ ...leadSession, agent: "antigravity" }];
    const request = vi.mocked(harness.bridge!.request);
    const respond = request.getMockImplementation()!;
    const write = vi.fn(async () => ({
      status: 409,
      body: { error: "control_preflight_rejected", controlOutcome: "not-dispatched" },
    }));
    request.mockImplementation(async (path, ...args) => {
      const url = new URL(path, "https://desktop.invalid/");
      if (url.pathname === "/send") return write();
      const response = await respond(path, ...args);
      if (url.pathname === "/managed/capabilities")
        return {
          ...response,
          body: {
            sessionId: "lead-1",
            status: "idle",
            executionMode: "acp-managed",
            features: { send: { available: true } },
          },
        };
      return response;
    });
    vi.mocked(harness.bridge!.subscribe).mockImplementation(async (id) => {
      const subscriptionId = `agy-${id}`;
      if (!id) return { subscriptionId, events: [] };
      const response = await respond(`/live?sessionId=${id}`);
      return {
        subscriptionId,
        cursor: "cursor-0",
        events: [
          {
            protocolVersion: 2 as const,
            sessionId: id,
            subscriptionId,
            runtimeBootId: "runtime",
            epoch: "epoch",
            seq: 0,
            cursor: "cursor-0",
            type: "snapshot" as const,
            payload: { live: response.body as Live },
          },
        ],
      };
    });
    const router = buildRouter("/sessions?sessionId=lead-1");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });
    const input = await screen.findByRole("textbox");
    await userEvent.type(input, "keep this draft");
    const send = () => screen.getByRole("button", { name: "Send" });
    expect(send()).toBeEnabled();
    await userEvent.click(send());
    expect(write).toHaveBeenCalledOnce();
    await screen.findByText("Can't verify session state · Not sent");

    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    await waitForRoute(router, (path) => path === "/");
    await act(async () => router.history.back());
    expect(await screen.findByText("Message 12")).toBeVisible();
    expect(await screen.findByText("Can't verify session state · Not sent")).toBeVisible();
    expect(send()).toBeDisabled();
    await userEvent.click(send());
    expect(write).toHaveBeenCalledOnce();
  });

  it("shows a metadata-only Antigravity record without loading history or resuming it", async () => {
    harness.sessions = [
      {
        ...leadSession,
        id: "legacy",
        title: "Legacy Antigravity",
        agent: "antigravity",
        availability: "metadata-only",
      },
    ];
    const router = buildRouter("/sessions?sessionId=legacy");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });
    expect(
      await screen.findByText("History not loaded to avoid waking unconfirmed prior work"),
    ).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const open = await within(screen.getByTestId("workbench-main")).findByRole("button", {
      name: "New session",
    });
    fireEvent.click(open);
    await waitForRoute(router, (path, search) => path === "/sessions" && !search.sessionId);
    expect(await screen.findByTestId("new-session-pane")).toBeVisible();
    const requested = vi.mocked(harness.bridge!.request).mock.calls.map(([url]) => url);
    expect(
      requested.every((url) => !/^\/(?:events|managed(?:\/|$)|live|capabilities)\b/.test(url)),
    ).toBe(true);
  });

  it("opens new session with Ctrl+N directly from the Overview route", async () => {
    const router = buildRouter("/");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <DesktopConversationWindowProvider>
            <RouterProvider router={router} />
          </DesktopConversationWindowProvider>
        </QueryClientProvider>,
      );
      await router.load();
    });
    expect(screen.getByTestId("overview-route")).toBeVisible();
    await act(async () => {
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    });
    await waitForRoute(router, (path) => path === "/sessions");
    expect(useSessionViewStore.getState().creatingConversation).toBe(true);
  });
});
