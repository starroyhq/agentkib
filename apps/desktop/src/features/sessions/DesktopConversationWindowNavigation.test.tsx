// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConversationSubscription, SessionStreamEvent } from "@agentkib/conversation-state";
import type { Access, ConversationEvent, ConversationReadState, Live } from "@agentkib/web-client";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
import type {
  DesktopConversationBridge,
  DesktopConversationResponse,
} from "@/core/conversation-bridge";
import { conversationWords, initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, RuntimeInfo, WorkspaceSummary } from "@/core/types";
import { homeKeys } from "@/features/home/home-query";
import { Route as mainRoute } from "@/routes/(main)/route";
import { Route as sessionsRoute } from "@/routes/(main)/sessions";
import { Route as rootRoute } from "@/routes/__root";
import { useAppStore } from "@/stores/app-store";
import { useSessionViewStore } from "./session-view-store";

vi.mock("@/features/app/AppRuntimeBridge", () => ({ AppRuntimeBridge: () => null }));
vi.mock("@/components/WindowToolbar", () => ({ WindowToolbar: () => null }));

const workspace = {
  id: "window-project",
  name: "Window test project",
  path: "/synthetic/project",
  status: "healthy",
  asset_count: 0,
  warning_count: 0,
  sources: [],
} satisfies WorkspaceSummary;
const readState: ConversationReadState = {
  source: "codex-native",
  status: "read",
  freshness: "current",
  version: "native:read",
  firstUnread: null,
  latestResult: null,
};
const session = {
  id: "window-session",
  workspace_id: workspace.id,
  agent: "codex",
  title: "Retained desktop conversation",
  availability: "readable",
  archived: false,
  sidechain: false,
  readState,
} satisfies ConversationSessionSummary;
const live: Live = {
  sessionId: session.id,
  status: "idle",
  revision: 1,
  sendEnabled: true,
  approvals: [],
  executionMode: "codex-managed",
};
const running: Live = {
  ...live,
  status: "running",
  turnId: "turn",
  sendEnabled: false,
  stopEnabled: true,
  executionLocation: "agentkib",
};
const access: Access = {
  protocolVersion: 2,
  readStateVersion: 1,
  status: "approved",
  csrfToken: "local",
  bootId: "boot",
  experimentalEnabled: true,
  device: {
    id: "test-desktop",
    name: "Test desktop",
    accessMode: "full",
    send: true,
    approve: true,
    advancedControl: true,
    manage: true,
  },
};
const transcriptEvent = (id: string, content: string) => ({
  id,
  kind: "agent-message" as const,
  content,
  attachment_count: 0,
  truncated: false,
});

function createHost({
  state = live,
  catalogSession = session,
  catalogSessions = [catalogSession],
  history = () => [transcriptEvent("history", "Existing window history")],
  streamLimit = Infinity,
}: {
  state?: Live;
  catalogSession?: ConversationSessionSummary;
  catalogSessions?: ConversationSessionSummary[];
  history?: (sessionId: string) => ConversationEvent[];
  streamLimit?: number;
} = {}) {
  const listeners = new Set<(event: SessionStreamEvent<Live>) => void>();
  const unavailableListeners = new Set<() => void>();
  const activeSubscriptions = new Map<string, string>();
  const latestSubscriptions = new Map<string, string>();
  const limitRejections: string[] = [];
  let nextSubscription = 0;
  let pendingSubscriptions = 0;
  let blockedAccess: Promise<Access> | undefined;
  let blockedLive: Promise<Live> | undefined;
  const envelope = (seq: number, sessionId = session.id) => ({
    protocolVersion: 2 as const,
    sessionId,
    subscriptionId: latestSubscriptions.get(sessionId)!,
    runtimeBootId: "runtime",
    epoch: "window-epoch",
    seq,
    cursor: `window-cursor-${seq}`,
  });
  const request = vi.fn(
    async (path: string, _body?: unknown): Promise<DesktopConversationResponse> => {
      switch (path.split("?")[0]) {
        case "access":
          return { status: 200, body: blockedAccess ? await blockedAccess : access };
        case "catalog":
          return {
            status: 200,
            body: { workspaces: [workspace], sessions: catalogSessions, indexEnabled: true },
          };
        case "events":
          return {
            status: 200,
            body: {
              events: history(new URLSearchParams(path.split("?")[1]).get("sessionId") ?? ""),
              warnings: [],
            },
          };
        case "live": {
          const sessionId = new URLSearchParams(path.split("?")[1]).get("sessionId") ?? session.id;
          return { status: 200, body: { ...(blockedLive ? await blockedLive : state), sessionId } };
        }
        case "read-state":
          return { status: 200, body: { readState } };
        case "stop":
          return { status: 200, body: { accepted: true } };
        default:
          return { status: 404, body: { code: "not-found" } };
      }
    },
  );
  const subscribe = vi.fn(async (id: string): Promise<ConversationSubscription<Live>> => {
    if (activeSubscriptions.size + pendingSubscriptions >= streamLimit) {
      limitRejections.push(id);
      throw new Error(
        "Error invoking remote method 'agentkib:conversation:subscribe': Error: stream_limit",
      );
    }
    const subscriptionId = `subscription-${++nextSubscription}`;
    activeSubscriptions.set(subscriptionId, id);
    latestSubscriptions.set(id, subscriptionId);
    if (id === "") return { subscriptionId, events: [] };
    const snapshot = {
      ...envelope(0, id),
      type: "snapshot" as const,
      payload: { live: { ...state, sessionId: id } },
    };
    return { subscriptionId, events: [snapshot], cursor: snapshot.cursor };
  });
  const unsubscribe = vi.fn(async (id: string) => {
    activeSubscriptions.delete(id);
  });
  const bridge: DesktopConversationBridge = {
    request,
    upload: vi.fn(async () => ({ status: 400, body: {} })),
    subscribe,
    acknowledge: vi.fn(async () => {}),
    unsubscribe,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onUnavailable: (listener) => {
      unavailableListeners.add(listener);
      return () => {
        unavailableListeners.delete(listener);
      };
    },
    onControlChanged: () => () => {},
  };
  return {
    bridge,
    request,
    subscribe,
    unsubscribe,
    envelope,
    activeSubscriptions,
    limitRejections,
    holdSubscriptionSlot() {
      pendingSubscriptions++;
      return () => pendingSubscriptions--;
    },
    holdAccess() {
      let release!: (result: Access) => void;
      blockedAccess = new Promise((resolve) => {
        release = resolve;
      });
      return (result = access) => release(result);
    },
    holdLive() {
      let release!: (result: Live) => void;
      blockedLive = new Promise((resolve) => {
        release = resolve;
      });
      return (result = state) => release(result);
    },
    emit: (event: SessionStreamEvent<Live>) => {
      for (const listener of listeners) listener(event);
    },
    disconnect() {
      for (const listener of unavailableListeners) listener();
    },
  };
}

async function renderDesktop(indexedSession: ConversationSessionSummary = session) {
  const root = createRootRoute({
    component: rootRoute.options.component,
    validateSearch: rootRoute.options.validateSearch,
  });
  const main = createRoute({
    getParentRoute: () => root,
    id: "main",
    component: mainRoute.options.component,
  });
  const home = createRoute({
    getParentRoute: () => main,
    path: "/",
    staticData: { appRoute: { kind: "global", page: "home" } },
    component: () => <h1>Home content</h1>,
  });
  const catalog = createRoute({
    getParentRoute: () => main,
    path: "/catalog",
    staticData: { appRoute: { kind: "global", page: "catalog" } },
    component: () => <h1>Catalog content</h1>,
  });
  const sessions = createRoute({
    getParentRoute: () => main,
    path: "/sessions",
    component: sessionsRoute.options.component,
    staticData: sessionsRoute.options.staticData,
  });
  const routeTree = root.addChildren([main.addChildren([home, catalog, sessions])]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/sessions?sessionId=${session.id}`] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(homeKeys.workspaces(), [workspace]);
  client.setQueryData(homeKeys.continuations(workspace.id), [indexedSession]);
  await router.load();
  await act(async () => {
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <AppDialogProvider>
            <RouterProvider router={router} />
          </AppDialogProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
  });
  return router;
}

function setIndexEnabled(enabled: boolean) {
  useAppStore.getState().setRuntime({ session_index_enabled: enabled } as RuntimeInfo);
}

beforeAll(async () => {
  // Load the real conversation module before testing navigation between mounted views.
  await import("./conversation/desktop-embedded-conversation");
});

beforeEach(async () => {
  await initializeI18n("en-US");
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(api, "workspaces").mockResolvedValue([workspace]);
  vi.spyOn(api, "workspaceSessions").mockResolvedValue([session]);
  vi.spyOn(api, "workspaceSessionStatus").mockResolvedValue([]);
  vi.spyOn(api, "refreshWorkspaceSessions").mockResolvedValue([session]);
  vi.spyOn(api, "globalMemories").mockResolvedValue([]);
  vi.spyOn(api, "refreshStatus").mockResolvedValue([]);
  vi.spyOn(api, "agentInstallations").mockResolvedValue([]);
  setIndexEnabled(true);
  useSessionViewStore.getState().resetFilters();
});

afterEach(() => {
  cleanup();
  delete window.desktopConversation;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openDesktopConversation(options?: Parameters<typeof createHost>[0]) {
  const host = createHost(options);
  window.desktopConversation = host.bridge;
  const router = await renderDesktop();
  expect(screen.getByText("Existing window history")).toBeVisible();
  await waitFor(() =>
    expect(host.subscribe).toHaveBeenCalledWith(session.id, undefined, undefined, true),
  );
  return { host, router };
}

function directorySpinner() {
  return screen
    .getByRole("button", { name: /^Retained desktop conversation/ })
    .closest(".session-directory-row")
    ?.querySelector(".session-directory-indicator .animate-spin");
}

function runningHint() {
  return document.querySelector("[data-session-turn-status='running']");
}

it.each(["all", "claude-code"] as const)(
  "opens the Worker report target in the desktop route with the %s Agent filter",
  async (filter) => {
    const lead = { ...session, agent: "claude-code" } as const;
    const worker = { ...session, id: "codex-worker", title: "Codex Worker" };
    useSessionViewStore.getState().setAgent(filter);
    const { router } = await openDesktopConversation({
      catalogSessions: [lead, worker],
      history: (id) =>
        id === worker.id
          ? [transcriptEvent("worker-history", "Worker native history")]
          : [
              transcriptEvent("history", "Existing window history"),
              {
                ...transcriptEvent("worker-report", "A Worker finished the task"),
                kind: "user-message",
                worker_reports: {
                  reportId: "report",
                  parts: [
                    {
                      kind: "turn-ended",
                      workerSessionId: worker.id,
                      workerName: "worker-1",
                      agent: "codex",
                      occurredAt: "2026-12-02T12:00:00Z",
                      requiresUser: false,
                      outcome: "completed",
                    },
                  ],
                },
              },
            ],
    });

    fireEvent.click(screen.getByRole("button", { name: "View session" }));

    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ sessionId: worker.id }),
    );
    expect(await screen.findByText("Worker native history")).toBeVisible();
  },
);

it("uses the restored Claude catalog title for both the sidebar and the open conversation", async () => {
  const title = "Claude title saved by AgentKib";
  const indexed = { ...session, agent: "claude-code", title: "Original Claude title" } as const;
  vi.mocked(api.workspaceSessions).mockResolvedValue([indexed]);
  const host = createHost({
    catalogSession: { ...indexed, title },
    state: { ...live, executionMode: "claude-follower", executionLocation: "terminal" },
  });
  window.desktopConversation = host.bridge;
  await renderDesktop(indexed);
  expect(await screen.findByRole("heading", { name: title })).toBeVisible();
  expect(
    screen.getByRole("button", { name: new RegExp(`^${title}`), current: "page" }),
  ).toBeVisible();
});

it.each([true, false])(
  "restores the running conversation and rechecks stop after access (allowed: %s)",
  async (allowed) => {
    const { host, router } = await openDesktopConversation({ state: running });
    const labels = conversationWords("en-US");
    act(() =>
      host.emit({
        ...host.envelope(1),
        type: "item-upsert",
        payload: { ...transcriptEvent("live-item", "Live reply"), turn_id: "turn" },
      }),
    );
    expect(await screen.findByText("Live reply")).toBeVisible();
    expect(screen.getByRole("button", { name: labels.stop })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox", { name: labels.message }), {
      target: { value: "Draft from before Home" },
    });
    const subscription = host.envelope(0).subscriptionId;
    host.request.mockClear();
    host.subscribe.mockClear();
    host.unsubscribe.mockClear();

    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
    });
    expect(screen.getByRole("heading", { name: "Home content" })).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000 - 1));
    expect(host.unsubscribe).not.toHaveBeenCalledWith(subscription);
    act(() =>
      host.emit({
        ...host.envelope(2),
        type: "text-delta",
        payload: {
          itemId: "live-item",
          turnId: "turn",
          offset: "Live reply".length,
          text: " updated while on Home",
        },
      }),
    );

    const requestsBeforeReturn = host.request.mock.calls.length;
    const releaseAccess = host.holdAccess();
    const releaseLive = host.holdLive();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(session.title!) }));
    });
    expect(host.request.mock.calls.slice(requestsBeforeReturn)).toContainEqual([
      "access",
      undefined,
    ]);
    expect(screen.getByText("Existing window history")).toBeVisible();
    expect(screen.getByText(/^Live reply/)).toBeVisible();
    expect(screen.queryByText(tr("conversation.loading"))).not.toBeInTheDocument();
    expect(screen.queryByText(tr("sessions.loading"))).not.toBeInTheDocument();
    expect(directorySpinner()).toBeVisible();
    expect(runningHint()).toBeVisible();
    const editor = screen.getByRole("textbox", { name: labels.message });
    expect(editor).toHaveValue("Draft from before Home");
    expect(editor).toBeEnabled();
    const stop = screen.getByRole("button", { name: labels.stop });
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    fireEvent.change(editor, { target: { value: "Edited during access verification" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.submit(editor.closest("form")!);
    expect(editor).toHaveValue("Edited during access verification");

    expect(host.request.mock.calls.map(([path]) => path.split("?")[0])).not.toContain("live");
    await act(async () => releaseAccess());
    expect(screen.getByRole("button", { name: labels.stop })).toBeDisabled();
    expect(
      host.request.mock.calls.map(([path]) => path.split("?")[0]).filter((op) => op === "live"),
    ).toEqual(["live"]);
    await act(async () => releaseLive({ ...running, stopEnabled: allowed, revision: 2 }));
    expect(screen.getByText("Live reply updated while on Home")).toBeVisible();
    expect(screen.getByText("Existing window history")).toBeVisible();
    expect(directorySpinner()).toBeVisible();
    expect(runningHint()).toBeVisible();
    expect(screen.getByRole("textbox", { name: labels.message })).toHaveValue(
      "Edited during access verification",
    );
    if (allowed) expect(screen.getByRole("button", { name: labels.stop })).toBeEnabled();
    else expect(screen.queryByRole("button", { name: labels.stop })).not.toBeInTheDocument();
    expect(router.state.location.search).toMatchObject({ sessionId: session.id });
    const requestsBeforeProbe = host.request.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(100));
    const operations = host.request.mock.calls.map(([path]) => path.split("?")[0]);
    expect(operations.slice(requestsBeforeProbe)).toContain("read-state");
    expect(operations).not.toContain("events");
    expect(operations.filter((operation) => operation === "live")).toEqual(["live"]);
    expect(host.request.mock.calls.filter(([, body]) => body !== undefined)).toHaveLength(0);
    expect(host.subscribe.mock.calls.map(([id]) => id)).not.toContain(session.id);
    if (allowed) {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: labels.stop })));
      expect(host.request.mock.calls.filter(([path]) => path === "stop")).toEqual([
        [
          "stop",
          expect.objectContaining({ sessionId: session.id, turnId: "turn", expectedRevision: 2 }),
        ],
      ]);
    }
  },
);

it("keeps a long draft after leaving the conversation for Home and returning", async () => {
  await openDesktopConversation();
  const editor = () =>
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: conversationWords("en-US").message,
    });
  const draft = "draft ".repeat(50_000);
  fireEvent.change(editor(), { target: { value: draft } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: tr("nav.catalog") })));
  expect(screen.getByRole("heading", { name: "Catalog content" })).toBeVisible();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: tr("nav.workbench") })));
  await waitFor(() => expect(editor().value.length).toBe(draft.length));
  expect(editor().value === draft).toBe(true);
});

it("removes both running indicators when the turn ends while on Home", async () => {
  const { host } = await openDesktopConversation({
    state: running,
    // Keep the catalog's running summary stale until a subsequent refresh can update it.
    catalogSession: {
      ...session,
      continuation: { status: "running", executionLocation: "agentkib" },
    },
  });
  const labels = conversationWords("en-US");
  await waitFor(() => expect(runningHint()).toBeVisible());
  expect(directorySpinner()).toBeVisible();
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith(`read-state?sessionId=${session.id}`, undefined),
  );
  host.request.mockClear();
  host.subscribe.mockClear();
  const subscription = host.envelope(0).subscriptionId;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
  });
  expect(screen.getByRole("heading", { name: "Home content" })).toBeVisible();
  expect(host.unsubscribe).not.toHaveBeenCalledWith(subscription);
  act(() =>
    host.emit({
      ...host.envelope(1),
      type: "state",
      payload: { status: "idle", revision: 2, sendEnabled: true, stopEnabled: false },
    }),
  );

  const releaseAccess = host.holdAccess();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(session.title!) }));
  });
  expect(host.request).toHaveBeenCalledWith("access", undefined);
  expect(screen.getByText("Existing window history")).toBeVisible();
  expect(directorySpinner()).toBeNull();
  expect(runningHint()).toBeNull();
  const editor = screen.getByRole("textbox", { name: labels.message });
  const send = screen.getByRole("button", { name: labels.send });
  expect(editor).toBeEnabled();
  expect(send).toBeDisabled();
  fireEvent.change(editor, { target: { value: "Draft after the turn ended" } });
  fireEvent.click(send);
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.submit(editor.closest("form")!);

  await act(async () => releaseAccess());
  expect(screen.getByText("Existing window history")).toBeVisible();
  expect(screen.getByRole("textbox", { name: labels.message })).toHaveValue(
    "Draft after the turn ended",
  );
  expect(screen.getByRole("button", { name: labels.send })).toBeEnabled();
  expect(directorySpinner()).toBeNull();
  expect(runningHint()).toBeNull();
  const operations = host.request.mock.calls.map(([path]) => path.split("?")[0]);
  expect(operations).not.toContain("events");
  expect(operations).not.toContain("live");
  expect(host.request.mock.calls.filter(([, body]) => body !== undefined)).toHaveLength(0);
  expect(host.subscribe.mock.calls.map(([id]) => id)).not.toContain(session.id);
});

it("removes retained history when the return access check reports that access ended", async () => {
  const { host } = await openDesktopConversation();
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith(`read-state?sessionId=${session.id}`, undefined),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
  });
  const releaseAccess = host.holdAccess();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(session.title!) }));
  });
  expect(screen.getByText("Existing window history")).toBeVisible();

  await act(async () =>
    releaseAccess({ ...access, status: "ended", csrfToken: "", device: undefined }),
  );
  expect(screen.queryByText("Existing window history")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
});

it("removes the preview if the parked stream disconnects before access is verified", async () => {
  const { host } = await openDesktopConversation();
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith(`read-state?sessionId=${session.id}`, undefined),
  );
  const subscription = host.envelope(0).subscriptionId;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
  });
  const releaseAccess = host.holdAccess();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(session.title!) }));
  });
  expect(screen.getByText("Existing window history")).toBeVisible();

  act(() => host.disconnect());
  expect(screen.queryByText("Existing window history")).not.toBeInTheDocument();
  await act(async () => releaseAccess());
  expect(await screen.findByText("Existing window history")).toBeVisible();
  expect(host.envelope(0).subscriptionId).not.toBe(subscription);
});

it("opens a fresh subscription when the index is re-enabled during a conversation", async () => {
  const { host } = await openDesktopConversation();
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith(`read-state?sessionId=${session.id}`, undefined),
  );
  const subscription = host.envelope(0).subscriptionId;
  await act(async () => setIndexEnabled(false));
  expect(screen.getByText(tr("conversations.indexDisabled"))).toBeVisible();
  expect(host.unsubscribe).toHaveBeenCalledWith(subscription);
  host.request.mockClear();
  host.subscribe.mockClear();

  await act(async () => setIndexEnabled(true));
  expect(await screen.findByText("Existing window history")).toBeVisible();
  await waitFor(() =>
    expect(host.subscribe).toHaveBeenCalledWith(session.id, undefined, undefined, true),
  );
  expect(host.envelope(0).subscriptionId).not.toBe(subscription);
  const operations = host.request.mock.calls.map(([path]) => path.split("?")[0]);
  expect(operations).toContain("events");
  expect(operations).toContain("live");
});

it("rotates beyond the desktop stream limit and releases all owners when the window unmounts", async () => {
  const otherSessions = ["two", "three", "four", "five"].map((suffix) => ({
    ...session,
    id: `${session.id}-${suffix}`,
    title: `Desktop conversation ${suffix}`,
  }));
  const { host } = await openDesktopConversation({
    state: running,
    catalogSessions: [session, ...otherSessions],
    streamLimit: 4,
  });
  const stop = () => screen.getByRole("button", { name: conversationWords("en-US").stop });
  await waitFor(() => expect(stop()).toBeEnabled());
  expect([...host.activeSubscriptions.values()].filter((id) => id === "")).toHaveLength(2);

  for (const target of otherSessions) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${target.title}`) }));
    });
    await waitFor(() =>
      expect(host.subscribe).toHaveBeenCalledWith(target.id, undefined, undefined, true),
    );
    expect(host.limitRejections).toEqual([]);
    await waitFor(() => expect(stop()).toBeEnabled());
    const reply = `Live reply from ${target.title}`;
    act(() =>
      host.emit({
        ...host.envelope(1, target.id),
        type: "item-upsert",
        payload: { ...transcriptEvent("live-item", reply), turn_id: "turn" },
      }),
    );
    expect(await screen.findByText(reply)).toBeVisible();
  }

  expect([...host.activeSubscriptions.values()].sort()).toEqual(
    [
      "",
      "",
      otherSessions[otherSessions.length - 2].id,
      otherSessions[otherSessions.length - 1].id,
    ].sort(),
  );
  cleanup();
  await waitFor(() => expect(host.activeSubscriptions.size).toBe(0));
});

it("reports a full stream budget and restores live controls when a slot is released", async () => {
  const target = { ...session, id: "overflow-target", title: "Another desktop conversation" };
  const { host } = await openDesktopConversation({
    state: running,
    catalogSessions: [session, target],
    streamLimit: 4,
  });
  const labels = conversationWords("en-US");
  await waitFor(() => expect(screen.getByRole("button", { name: labels.stop })).toBeEnabled());
  const releaseSlot = host.holdSubscriptionSlot();

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^Another desktop conversation/ }));
  });
  const reconnecting = "Reconnecting…";
  expect(screen.queryByRole("button", { name: reconnecting })).not.toBeInTheDocument();
  expect(host.limitRejections).toContain(target.id);
  expect(screen.queryByRole("button", { name: labels.stop })).not.toBeInTheDocument();
  // Simulate another connection taking the slot freed when the parked stream is discarded.
  const releaseReplacementSlot = host.holdSubscriptionSlot();
  await act(async () => vi.advanceTimersByTimeAsync(1_999));
  expect(screen.queryByRole("button", { name: reconnecting })).not.toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const indicator = screen.getByRole("button", { name: reconnecting });
  expect(indicator).toBeVisible();
  expect(
    indicator.querySelector("[data-connection-tone]")?.getAttribute("data-connection-tone"),
  ).toBe("warning");
  expect(screen.queryByText(reconnecting)).not.toBeInTheDocument();

  releaseSlot();
  releaseReplacementSlot();
  await act(async () => vi.advanceTimersByTimeAsync(2500));
  expect(screen.getByRole("button", { name: labels.stop })).toBeEnabled();
  expect(screen.queryByRole("button", { name: reconnecting })).not.toBeInTheDocument();
  vi.useRealTimers();
  act(() =>
    host.emit({
      ...host.envelope(1, target.id),
      type: "item-upsert",
      payload: { ...transcriptEvent("reconnected", "Live reply after reopening"), turn_id: "turn" },
    }),
  );
  expect(await screen.findByText("Live reply after reopening")).toBeVisible();
});

it("opens a review participant in the real desktop window route", async () => {
  const lead = { ...session, agent: "claude-code" } as const;
  const worker = { ...session, id: "review-worker", title: "Review Worker" };
  vi.mocked(api.workspaceSessions).mockResolvedValue([lead, worker]);
  const host = createHost({
    catalogSessions: [lead, worker],
    state: { ...live, executionMode: "claude-managed", executionLocation: "agentkib" },
  });
  const request = host.request.getMockImplementation()!;
  host.request.mockImplementation((path, body) =>
    path.startsWith("events?") &&
    new URLSearchParams(path.split("?")[1]).get("sessionId") === worker.id
      ? Promise.resolve({
          status: 200,
          body: {
            events: [transcriptEvent("worker-history", "Participant native history")],
            warnings: [],
          },
        })
      : request(path, body),
  );
  const claude = {
    request: vi.fn(async ({ operation }: { operation: string }) =>
      operation === "lead-status"
        ? {
            lead: {
              sessionId: lead.id,
              paused: false,
              scope: { workspaceIds: [workspace.id], policies: [], maxLanes: 4, maxAutoTurns: 25 },
              pendingReports: 0,
              workers: [],
              reviews: [
                {
                  exchange: "review",
                  subject: "Check export",
                  author: "Worker reviewing the export",
                  authorSessionId: worker.id,
                  reviewer: "Other participant",
                  waitingFor: "Other participant",
                  round: 1,
                  maxRounds: 3,
                  status: "reviewing",
                  createdAt: "2026-12-02T12:00:00Z",
                },
              ],
            },
          }
        : { available: false },
    ),
  };
  vi.stubGlobal("agentkibDesktop", {
    claude,
    events: { onRuntimeStatus: () => () => {} },
  });
  window.desktopConversation = host.bridge;
  const router = await renderDesktop(lead);
  expect(await screen.findByText("Existing window history")).toBeVisible();

  const user = userEvent.setup();
  const toolbar = document.querySelector<HTMLElement>("[data-session-window-session]")!;
  await user.click(within(toolbar).getByRole("button", { name: tr("common.moreActions") }));
  await user.click(await screen.findByRole("menuitem", { name: "Session actions…" }));
  const participant = await screen.findByRole("button", { name: "Worker reviewing the export" });
  await user.click(participant);

  await waitFor(() => expect(router.state.location.search).toMatchObject({ sessionId: worker.id }));
  expect(await screen.findByText("Participant native history")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Session actions" })).not.toBeInTheDocument();
});

it("rechecks stop after a parked complete snapshot replay", async () => {
  const { host } = await openDesktopConversation({ state: running });
  const labels = conversationWords("en-US");
  const item = { ...transcriptEvent("live-item", "Live reply"), turn_id: "turn" };
  act(() => host.emit({ ...host.envelope(1), type: "item-upsert", payload: item }));
  expect(await screen.findByText("Live reply")).toBeVisible();
  const stop = () => screen.getByRole<HTMLButtonElement>("button", { name: labels.stop });
  expect(stop()).toBeEnabled();

  const subscription = host.envelope(0).subscriptionId;
  host.request.mockClear();
  host.subscribe.mockClear();
  host.unsubscribe.mockClear();
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: tr("workbench.inboxOverview") }));
  });
  expect(screen.getByRole("heading", { name: "Home content" })).toBeVisible();
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.unsubscribe).not.toHaveBeenCalledWith(subscription);

  const snapshot = {
    ...host.envelope(2),
    type: "snapshot" as const,
    payload: {
      live: { ...running, revision: 2 },
      items: [{ ...item, content: "Live reply updated while on Home" }],
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
      authoritativeTurnIds: ["turn"],
      removedItemIds: [],
      removedTurnIds: [],
    },
  };
  act(() => host.emit(snapshot));

  const releaseAccess = host.holdAccess();
  const releaseLive = host.holdLive();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(session.title!) }));
  });
  const operations = (name: string) =>
    host.request.mock.calls.filter(([path]) => path.split("?")[0] === name);
  const state = () => ({
    reads: operations("live").length,
    disabled: stop().disabled,
    stops: operations("stop").map(([, body]) => {
      const request = body as { turnId?: string; expectedRevision?: number } | undefined;
      return [request?.turnId, request?.expectedRevision];
    }),
  });
  expect(operations("stop")).toHaveLength(0);
  await act(async () => releaseAccess());
  expect(operations("live")).toHaveLength(1);
  expect(stop()).toBeDisabled();
  await act(async () => releaseLive({ ...running, revision: 2 }));
  await act(async () => vi.advanceTimersByTimeAsync(101_100));
  expect(screen.getByText("Live reply updated while on Home")).toBeVisible();
  expect(screen.getByText("Existing window history")).toBeVisible();
  expect(state()).toEqual({ reads: 1, disabled: false, stops: [] });

  await act(async () => fireEvent.click(stop()));
  expect(stop()).toBeDisabled();
  expect(state().stops).toEqual([["turn", 2]]);
});
