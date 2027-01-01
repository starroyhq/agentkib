// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { NEW_SESSION_AGENTS } from "@agentkib/session-ui";
import { useHomeInstallations } from "@/features/home/home-query";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import type {
  ConversationEventPage,
  ConversationSessionSummary,
  RuntimeInfo,
  WorkspaceSummary,
} from "@/core/types";
import { useAppStore } from "@/stores/app-store";
import { useSessionHub } from "./SessionHubContext";
import { SessionHubPage as SessionPage } from "./SessionHubPage";
import { SessionWindowToolbar } from "./SessionWindowToolbar";
import { useSessionViewStore } from "./session-view-store";
import { initialDesktopNewSessionTarget } from "./new-session/desktop-new-session-entry";
import { readRemoteHistory } from "@/features/remote/remote-catalog-store";
import { parseRemoteCatalog } from "@/features/remote/remote-payload";

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useLocation: ({ select }: { select: (location: { state: object }) => unknown }) =>
    select({ state: {} }),
}));
vi.mock("@/core/api", () => ({
  api: {
    sessionEvents: vi.fn(),
    setSessionIndexEnabled: vi.fn(),
    sessionSourceCapability: vi.fn(),
  },
}));
vi.mock("./SessionHistoryContinuationDialog", () => ({
  SessionHistoryContinuationDialog: ({
    request,
  }: {
    request: { session: ConversationSessionSummary };
  }) => (
    <div role="dialog" data-testid="history-continuation" data-session-id={request.session.id} />
  ),
}));
vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: vi.fn(),
}));
vi.mock("./SessionHubContext", () => ({ useSessionHub: vi.fn() }));
vi.mock("./new-session/NewSessionPane", () => ({
  NewSessionPane: () => <div data-testid="new-session">New session composer</div>,
}));
vi.mock("@/features/home/WorkbenchOverview", () => ({
  WorkbenchOverview: () => <div data-testid="workbench-overview">Pending overview</div>,
}));
vi.mock("./DesktopConversationPane", () => ({
  DesktopConversationPane: ({ sessionId }: { sessionId?: string }) => (
    <div data-testid="desktop-conversation" data-session-id={sessionId}>
      Interactive conversation
    </div>
  ),
}));
vi.mock("@/features/remote/remote-catalog-store", () => ({ readRemoteHistory: vi.fn() }));
vi.mock("@/features/agents/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <span aria-hidden="true">{agent} icon</span>,
}));

const workspace = {
  id: "workspace-a",
  name: "Design kit",
  path: "/projects/design-kit",
} as WorkspaceSummary;
const readable: ConversationSessionSummary = {
  id: "readable-session",
  workspace_id: workspace.id,
  agent: "codex",
  title: "Review theme switching",
  updated_at: "2026-09-06T08:30:00Z",
  archived: false,
  sidechain: false,
  availability: "readable",
};
const archived = { ...readable, id: "archived-session", title: "Archived review", archived: true };
const metadata = {
  ...readable,
  id: "metadata-session",
  title: "Metadata record",
  availability: "metadata-only" as const,
};

function defaultHub(): ReturnType<typeof useSessionHub> {
  return {
    remoteHosts: [],
    remoteErrors: {},
    localEnabled: true,
    workspaces: [workspace],
    sessions: [readable, archived, metadata],
    filtered: [readable, archived, metadata],
    selected: undefined,
    selectedWorkspace: undefined,
    statuses: [
      { workspace_id: workspace.id, agent: "codex", freshness: "fresh", session_count: 3 },
    ],
    errors: {},
    loading: false,
    refreshing: false,
    catalogRefreshing: false,
    ready: true,
    usable: true,
    historyRevision: 0,
    conversationRefreshRevision: 0,
    runtimeReady: true,
    enabled: true,
    workspacesLoading: false,
    workspacesError: "",
    catalogError: "",
    hiddenSessionNotice: false,
    visibility: { execution: false },
    select: vi.fn(),
    selectionVersion: () => 0,
    refresh: vi.fn().mockResolvedValue(undefined),
    retryCatalogRead: vi.fn().mockResolvedValue(undefined),
    retryWorkspaces: vi.fn(),
  };
}

let hub: ReturnType<typeof useSessionHub>;

function sessionSurface() {
  return (
    <>
      <SessionWindowToolbar />
      <SessionPage />
    </>
  );
}

async function openActionsMenu() {
  await userEvent.setup().click(screen.getByRole("button", { name: tr("common.moreActions") }));
  return screen.findByRole("menu");
}

describe("SessionHubPage", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.getState().reset();
    useSessionViewStore.setState({ historyContinuation: undefined });
    useSessionViewStore.getState().resetFilters();
    useSessionViewStore.getState().setCreatingConversation(false);
    hub = defaultHub();
    vi.mocked(useHomeInstallations).mockReturnValue({
      data: [],
      isLoading: false,
    } as unknown as ReturnType<typeof useHomeInstallations>);
    vi.mocked(useSessionHub).mockImplementation(() => hub);
    vi.mocked(api.sessionEvents)
      .mockReset()
      .mockResolvedValue({
        events: [
          {
            id: "message",
            kind: "agent-message",
            content: "Saved theme review",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      });
    vi.mocked(api.setSessionIndexEnabled).mockReset();
    vi.mocked(api.sessionSourceCapability).mockReset().mockResolvedValue({ status: "supported" });
  });
  afterEach(() => {
    cleanup();
    delete window.desktopConversation;
    vi.useRealTimers();
  });

  it("explains rejected records in the directory without reading a transcript", () => {
    hub = { ...hub, hiddenSessionNotice: true };
    render(sessionSurface());
    expect(
      screen.getByText(/This record belongs to a subagent or execution process/),
    ).toBeVisible();
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(screen.queryByTestId("desktop-conversation")).toBeNull();
  });

  it("opens a local supported session in place without duplicate history reads", async () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());
    expect(screen.getByTestId("desktop-conversation")).toHaveAttribute(
      "data-session-id",
      readable.id,
    );
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(screen.queryByText(tr("sessions.historyReadonly"))).toBeNull();
    const menu = await openActionsMenu();
    await userEvent
      .setup()
      .click(await within(menu).findByRole("menuitem", { name: tr("handoff.create") }));
    expect(navigate).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().historyContinuation).toMatchObject({
      workspace,
      session: { id: readable.id },
    });
  });

  it("shows pending overview on a cold visit and opens new-session only when explicitly triggered", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    render(sessionSurface());
    expect(screen.getByTestId("workbench-overview")).toBeVisible();
    expect(screen.queryByTestId("new-session")).not.toBeInTheDocument();
    expect(screen.getByLabelText(tr("common.breadcrumb"))).toHaveTextContent(
      tr("workbench.inboxOverview"),
    );
    expect(hub.select).not.toHaveBeenCalled();
    expect(api.sessionEvents).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    expect(screen.getByTestId("new-session")).toBeVisible();
    expect(screen.getByLabelText(tr("common.breadcrumb"))).toHaveTextContent("New session");
  });

  it("keeps explicit new-session available when only the catalog read failed", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    useSessionViewStore.getState().setCreatingConversation(true);
    hub = { ...hub, ready: false, usable: false, catalogError: "Raw catalog failure" };
    render(sessionSurface());
    expect(screen.getByTestId("new-session")).toBeVisible();
    expect(screen.queryByText("Raw catalog failure")).not.toBeInTheDocument();
  });

  it("keeps the remote-only directory and offers to enable the local index", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    hub.localEnabled = false;
    render(sessionSurface());
    expect(screen.getByRole("heading", { name: "Remote sessions are view only" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Enable local indexing" })).toBeEnabled();
    expect(screen.queryByTestId("new-session")).not.toBeInTheDocument();
  });

  it("opens settings when explicit new-session finds that no Agent can create a session", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    useSessionViewStore.getState().setCreatingConversation(true);
    vi.mocked(useHomeInstallations).mockReturnValue({
      data: NEW_SESSION_AGENTS.map((agent) => ({ agent, installed: false })),
      isLoading: false,
    } as unknown as ReturnType<typeof useHomeInstallations>);
    render(sessionSurface());
    expect(screen.getByRole("heading", { name: "No Agent available" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/settings",
      search: { settingsSection: "tools" },
    });
  });

  it("opens a new session with Ctrl+N while viewing an existing session", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());
    expect(screen.getByTestId("desktop-conversation")).toBeVisible();
    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    expect(screen.getByTestId("new-session")).toBeVisible();
    expect(screen.queryByTestId("desktop-conversation")).toBeNull();
    expect(useSessionViewStore.getState().creatingFrom).toEqual({
      workspaceId: workspace.id,
      agent: "codex",
    });
    expect(hub.select).toHaveBeenCalledExactlyOnceWith();
  });

  it("uses the explicit Agent filter while keeping the local reader workspace", () => {
    const from = { workspaceId: workspace.id, agent: "claude-code" };
    const filter = { host: "all", agent: "codex" } as const;
    const workspaces = [workspace];
    expect(
      initialDesktopNewSessionTarget({ from, filter, workspaces, notInstalled: new Set() }),
    ).toEqual({ workspaceId: workspace.id, agent: "codex" });
    expect(
      initialDesktopNewSessionTarget({
        from,
        filter: { ...filter, agent: "all" },
        workspaces,
        notInstalled: new Set(),
      }),
    ).toEqual({ workspaceId: workspace.id, agent: "claude-code" });
    expect(
      initialDesktopNewSessionTarget({
        from,
        filter: { ...filter, host: "other-computer" },
        workspaces,
        notInstalled: new Set(),
      }),
    ).toEqual({ workspaceId: workspace.id });
    expect(
      initialDesktopNewSessionTarget({
        from: { ...from, remote: true },
        filter,
        workspaces,
        notInstalled: new Set(),
      }),
    ).toEqual({});
    expect(
      initialDesktopNewSessionTarget({
        from: { ...from, workspaceId: "removed" },
        filter,
        workspaces,
        notInstalled: new Set(["claude-code"]),
      }),
    ).toEqual({ agent: "codex" });
    expect(
      initialDesktopNewSessionTarget({
        from: undefined,
        filter: { ...filter, host: "peer" },
        workspaces,
        notInstalled: new Set(),
      }),
    ).toEqual({});
  });

  it("retries a failed workspace read during explicit new-session without exposing the underlying error", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    useSessionViewStore.getState().setCreatingConversation(true);
    hub = { ...hub, workspaces: [], workspacesError: "Raw workspace failure" };
    render(sessionSurface());
    expect(screen.queryByTestId("new-session")).not.toBeInTheDocument();
    expect(screen.queryByText("Raw workspace failure")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(hub.retryWorkspaces).toHaveBeenCalledOnce();
  });

  it("continues a managed session through its verified history identity", async () => {
    hub = {
      ...hub,
      selected: { ...readable, id: "managed-session", indexedSessionIds: ["indexed-session"] },
      selectedWorkspace: workspace,
    };
    render(<SessionWindowToolbar />);
    const menu = await openActionsMenu();
    await userEvent
      .setup()
      .click(await within(menu).findByRole("menuitem", { name: tr("handoff.create") }));
    expect(api.sessionSourceCapability).toHaveBeenCalledExactlyOnceWith("indexed-session");
    expect(navigate).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().historyContinuation).toMatchObject({
      workspace,
      session: { id: "indexed-session" },
    });
  });

  it("does not route an unindexed managed session into the history-only workspace", async () => {
    hub = {
      ...hub,
      selected: { ...readable, id: "managed-session", indexedSessionIds: [] },
      selectedWorkspace: workspace,
    };
    render(<SessionWindowToolbar />);
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    expect(api.sessionSourceCapability).not.toHaveBeenCalled();
  });

  it("keeps a remote catalog failure out of the session content", () => {
    hub.remoteHosts = [
      {
        id: "remote-host",
        name: "QA Host",
        address: "192.168.1.20:42987",
        status: "offline",
        last_seen: null,
        error: null,
      },
    ];
    hub.remoteErrors = { "remote-host": "RuntimeRequestError: REMOTE_OFFLINE" };
    render(sessionSurface());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/RuntimeRequestError|REMOTE_OFFLINE/)).toBeNull();
  });

  it("displays selected history and opens continuation without navigating away", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());

    expect(await screen.findByText("Saved theme review")).toBeTruthy();
    expect(screen.getByRole("heading", { name: readable.title })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Local session overview" })).toBeNull();
    expect(screen.queryByText(/Saved history, not live agent status/)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(send|approve|stop)/i })).toBeNull();
    const readingContext = screen.getByText("Read-only history").parentElement!;
    fireEvent.click(
      await within(readingContext).findByRole("button", { name: tr("handoff.create") }),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().historyContinuation).toMatchObject({
      workspace,
      session: { id: readable.id },
    });
  });

  it.each(["open-claw", "hermes", "grok-build"] as const)(
    "uses runtime capability for %s historical sources",
    async (agent) => {
      hub = {
        ...hub,
        selected: { ...readable, id: `${agent}-history`, agent },
        selectedWorkspace: workspace,
      };
      render(<SessionWindowToolbar />);

      expect(screen.queryByRole("button", { name: tr("handoff.create") })).toBeNull();
      const menu = await openActionsMenu();
      const action = await within(menu).findByRole("menuitem", { name: tr("handoff.create") });
      expect(action).toBeEnabled();
      await userEvent.setup().click(action);
      expect(navigate).not.toHaveBeenCalled();
      expect(useSessionViewStore.getState().historyContinuation).toMatchObject({
        workspace,
        session: { id: `${agent}-history` },
      });
      expect(api.sessionSourceCapability).toHaveBeenCalledWith(`${agent}-history`);
    },
  );

  it("does not offer continuation when the original format is unsupported", async () => {
    vi.mocked(api.sessionSourceCapability).mockResolvedValue({
      status: "unsupported",
      reason: "Unknown format",
    });
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(<SessionWindowToolbar />);
    await act(async () => {});
    expect(api.sessionSourceCapability).toHaveBeenCalledWith(readable.id);
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
  });

  it("keeps a text continuation action in the visible read-only notice", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());
    const notice = screen.getByText("Read-only history").parentElement!;
    const continuation = await within(notice).findByRole("button", {
      name: tr("handoff.create"),
    });
    expect(continuation).toBeVisible();
    expect(continuation.textContent).toContain(tr("handoff.create"));
    expect(notice.className).not.toMatch(/hidden/);
    expect(continuation.className).not.toMatch(/hidden/);
    fireEvent.click(continuation);
    expect(navigate).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().historyContinuation).toMatchObject({
      workspace,
      session: { id: readable.id },
    });
  });

  it.each([
    ["unsupported", "sessions.continuation.unsupported"],
    ["unverified", "sessions.continuation.unavailable"],
    ["unavailable", "sessions.continuation.unavailable"],
  ] as const)(
    "explains %s source capability without offering continuation",
    async (status, key) => {
      vi.mocked(api.sessionSourceCapability).mockResolvedValue({ status, reason: "Source check" });
      hub = { ...hub, selected: readable, selectedWorkspace: workspace };
      render(sessionSurface());
      expect(await screen.findByText(tr(key))).toBeVisible();
      expect(screen.queryByRole("button", { name: tr("handoff.create") })).toBeNull();
      expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    },
  );

  it("shows pending source verification and never enables continuation early", async () => {
    vi.mocked(api.sessionSourceCapability).mockReturnValue(new Promise(() => {}));
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());
    expect(screen.queryByText(tr("sessions.continuation.checking"))).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: tr("handoff.create") })).toBeDisabled();
    const menu = await openActionsMenu();
    expect(within(menu).getByRole("menuitem", { name: tr("handoff.create") })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it.each<[string, ConversationSessionSummary, WorkspaceSummary | undefined]>([
    ["unindexed", { ...readable, indexedSessionIds: [] }, workspace],
    ["noWorkspace", readable, undefined],
    [
      "collection",
      { ...readable, workspace_id: SESSION_COLLECTIONS.projectless },
      { ...workspace, id: SESSION_COLLECTIONS.projectless },
    ],
  ])(
    "explains the %s gate without checking a source",
    async (reason, selected, selectedWorkspace) => {
      hub = { ...hub, selected, selectedWorkspace };
      render(sessionSurface());
      expect(screen.getByText(tr(`sessions.continuation.${reason}`))).toBeVisible();
      expect(screen.queryByRole("button", { name: tr("handoff.create") })).toBeNull();
      expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
      expect(api.sessionSourceCapability).not.toHaveBeenCalled();
    },
  );

  it("explains metadata-only records without reading history or offering continuation", async () => {
    hub = { ...hub, selected: metadata, selectedWorkspace: workspace };
    render(sessionSurface());
    expect(
      screen.getByText(
        "This record contains session information only. Session content is not available yet.",
      ),
    ).toBeTruthy();
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: tr("handoff.create") })).toBeNull();
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    expect(screen.getByText(tr("sessions.continuation.metadata"))).toBeVisible();
    expect(api.sessionSourceCapability).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows a metadata-only lead's quota pause without reading history or enabling controls", () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    hub = {
      ...hub,
      selected: {
        ...metadata,
        orchestration: { role: "lead", workers: 1, paused: true, reason: "usage-limit" },
      },
      selectedWorkspace: workspace,
    };
    render(sessionSurface());

    const title = within(screen.getByRole("heading", { name: metadata.title }).parentElement!);
    expect(title.getByText("Project Agent")).toBeVisible();
    expect(title.getByRole("status")).toHaveTextContent(
      "Project Agent delegation paused · Usage limited",
    );
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(api.sessionSourceCapability).not.toHaveBeenCalled();
    expect(readRemoteHistory).not.toHaveBeenCalled();
  });

  it("shows a paired lead's current catalog pause and drops it when the role is withdrawn", async () => {
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    const remote = {
      host_id: "remote-host",
      host_name: "Remote host",
      original_id: readable.id,
      online: true,
      last_synced_at: "2026-09-07T00:00:00Z",
    };
    const select = (orchestration: unknown) => {
      const parsed = parseRemoteCatalog({
        workspaces: [workspace],
        sessions: [{ ...readable, orchestration }],
      });
      expect(parsed.sessions).toHaveLength(1);
      hub = {
        ...hub,
        selected: { ...parsed.sessions[0]!, remote },
        selectedWorkspace: { ...workspace, remote },
      };
    };
    vi.mocked(readRemoteHistory).mockResolvedValue({ events: [], warnings: [] });
    const role = { role: "lead", workers: 1 };
    select({ ...role, paused: false });
    const view = render(sessionSurface());
    const title = within(screen.getByRole("heading", { name: readable.title }).parentElement!);
    expect(title.getByText("Project Agent")).toBeVisible();
    expect(title.queryByRole("status")).toBeNull();

    select({ ...role, paused: true, reason: "user-paused" });
    view.rerender(sessionSurface());
    expect(title.getByRole("status")).toHaveTextContent(/^Project Agent delegation paused$/);

    select({ ...role, paused: true, reason: "usage-limit" });
    view.rerender(sessionSurface());
    expect(title.getByRole("status")).toHaveTextContent(
      "Project Agent delegation paused · Usage limited",
    );

    select(undefined);
    await act(async () => view.rerender(sessionSurface()));
    expect(title.queryByText("Project Agent")).toBeNull();
    expect(title.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(api.sessionSourceCapability).not.toHaveBeenCalled();
    expect(readRemoteHistory).toHaveBeenCalledTimes(1);
  });

  it("reads remote history without local indexing or local continuation", async () => {
    const remote = {
      host_id: "host",
      host_name: "Studio Mac",
      original_id: readable.id,
      online: false,
      last_synced_at: "2026-09-07T00:00:00Z",
    };
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    const view = render(sessionSurface());
    expect(screen.getByTestId("desktop-conversation")).toBeVisible();
    expect(api.sessionSourceCapability).toHaveBeenCalledExactlyOnceWith(readable.id);
    vi.mocked(api.sessionSourceCapability).mockClear();

    const selected = { ...readable, id: "remote-session", remote };
    hub = { ...hub, localEnabled: false, selected, selectedWorkspace: { ...workspace, remote } };
    vi.mocked(readRemoteHistory).mockResolvedValue({
      events: [
        {
          id: "remote-message",
          kind: "agent-message",
          content: "Cached remote history",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: [],
    });
    view.rerender(sessionSurface());
    expect(await screen.findByText("Cached remote history")).toBeTruthy();
    expect(screen.queryByTestId("desktop-conversation")).toBeNull();
    expect(readRemoteHistory).toHaveBeenCalledWith(selected);
    expect(api.sessionEvents).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: tr("handoff.create") })).toBeNull();
    expect(screen.getByRole("button", { name: tr("common.moreActions") })).toBeDisabled();
    expect(screen.getByText(tr("sessions.continuation.remote"))).toBeVisible();
    expect(api.sessionSourceCapability).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/Studio Mac/)).toBeTruthy();
  });

  it("explains an empty bounded window and keeps earlier paging available", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    vi.mocked(api.sessionEvents).mockResolvedValueOnce({
      events: [],
      warnings: ["TRANSCRIPT_SCAN_BUDGET"],
      next_cursor: "older",
    });
    const { container } = render(sessionSurface());
    expect(
      await screen.findByText(
        "No displayable records in this window. Continue loading earlier records.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Initially loads up to 50 latest records/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Session details"));
    expect(screen.queryByText(/Initially loads up to 50 latest records/)).not.toBeInTheDocument();
    expect(screen.queryByText("No readable messages")).toBeNull();
    vi.useFakeTimers();
    expect(screen.queryByRole("button", { name: "Load earlier records" })).toBeNull();
    fireEvent.keyDown(container.querySelector(".session-hub-body")!, { key: "PageUp" });
    await act(async () => vi.advanceTimersByTimeAsync(180));
    vi.useRealTimers();
    expect(await screen.findByText("Saved theme review")).toBeVisible();
    expect(api.sessionEvents).toHaveBeenLastCalledWith(readable.id, "older");
  });

  it("retries failed history reads and displays recovered content", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    vi.mocked(api.sessionEvents).mockRejectedValueOnce(new Error("history-read-failed"));
    render(sessionSurface());
    expect(await screen.findByRole("alert")).toHaveTextContent("History temporarily unavailable");
    expect(screen.queryByText("history-read-failed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Saved theme review")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.sessionEvents).toHaveBeenCalledTimes(2);
  });

  it("shows the generic phrase without retry for an unregistered history read error", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    vi.mocked(api.sessionEvents).mockRejectedValueOnce(new Error("History could not be read"));
    render(sessionSurface());
    expect(await screen.findByRole("alert")).toHaveTextContent("Action not completed");
    expect(screen.queryByText("History could not be read")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("keeps a selected cached record usable during a workspace scan failure", async () => {
    hub = {
      ...hub,
      selected: readable,
      selectedWorkspace: workspace,
      errors: { [workspace.id]: "Index source unavailable" },
    };
    render(sessionSurface());
    expect(await screen.findByText("Saved theme review")).toBeVisible();
    expect(screen.queryByText("Index source unavailable")).toBeNull();
  });

  it("keeps workspace discovery errors in the sidebar even without cached workspaces", () => {
    hub = { ...hub, workspaces: [], workspacesError: "Workspaces unavailable" };
    render(sessionSurface());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Workspaces unavailable")).toBeNull();
  });

  it("avoids claiming there are no sessions during a catalog failure", () => {
    hub = { ...hub, sessions: [], filtered: [], catalogError: "Conversation catalog unavailable" };
    render(sessionSurface());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(tr("sessions.noSessions"))).toBeNull();
  });

  it("does not claim indexing is enabled when saving fails and blocks repeated clicks", async () => {
    hub = { ...hub, enabled: false };
    const runtime = { session_index_enabled: false } as RuntimeInfo;
    useAppStore.getState().setRuntime(runtime);
    let reject!: (error: Error) => void;
    vi.mocked(api.setSessionIndexEnabled).mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    render(sessionSurface());
    const enable = screen.getByRole("button", { name: "Enable" });
    fireEvent.click(enable);
    fireEvent.click(enable);
    expect(api.setSessionIndexEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(enable).toBeDisabled();
    expect(enable).toHaveAttribute("aria-busy", "true");
    await act(async () => reject(new Error("Preferences are not writable")));
    expect(screen.getByRole("alert")).toHaveTextContent("Preferences are not writable");
    expect(screen.getByRole("heading", { name: "Session indexing is disabled" })).toBeTruthy();
    expect(useAppStore.getState().runtime).toBe(runtime);
    expect(screen.getByRole("button", { name: "Enable" })).toBeEnabled();
    expect(api.sessionEvents).not.toHaveBeenCalled();
  });

  it("omits the session refresh button and the refresh item in more actions", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    render(sessionSurface());
    expect(screen.queryByRole("button", { name: "Refresh history" })).not.toBeInTheDocument();
    const menu = await openActionsMenu();
    expect(
      within(menu).queryByRole("menuitem", { name: "Refresh history" }),
    ).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Back to overview" })).toBeNull();
  });

  it("rereads the selected native history once when the desktop window returns to the foreground", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      render(sessionSurface());
      expect(await screen.findByText("Saved theme review")).toBeVisible();
      vi.mocked(api.sessionEvents).mockResolvedValue({
        events: [
          {
            id: "new-message",
            kind: "agent-message",
            content: "Native history changed while the window was unfocused",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      });

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(
        await screen.findByText("Native history changed while the window was unfocused"),
      ).toBeVisible();
      expect(api.sessionEvents).toHaveBeenCalledTimes(2);
      expect(hub.refresh).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

  it("keeps one title in the window toolbar and details collapsed until requested", async () => {
    hub = {
      ...hub,
      selected: { ...readable, git_branch: "qa/reader" },
      selectedWorkspace: workspace,
    };
    const { container } = render(sessionSurface());
    await screen.findByText("Saved theme review");
    expect(screen.getAllByRole("heading", { name: readable.title })).toHaveLength(1);
    expect(container.querySelector(".session-hub-page h1")).toBeNull();
    expect(screen.getByText("Read-only history")).toBeVisible();
    expect(screen.getByText(workspace.path)).not.toBeVisible();
    fireEvent.click(screen.getByText("Session details"));
    expect(screen.getByText(workspace.path)).toBeVisible();
    expect(screen.getByText("qa/reader")).toBeVisible();
    fireEvent.click(screen.getByText("Session details"));
    expect(screen.getByText(workspace.path)).not.toBeVisible();
  });

  it("shows a deleted worktree's status in the session details without a second notice", async () => {
    const worktree = {
      repository_group_id: "repo",
      name: "h2",
      path: "/projects/.codex/worktrees/h2/design-kit",
      branch: "codex/h2",
      status: "deleted" as const,
    };
    hub = { ...hub, selected: { ...readable, worktree }, selectedWorkspace: workspace };
    render(sessionSurface());
    await screen.findByText("Saved theme review");
    fireEvent.click(screen.getByText("Session details"));
    expect(screen.getByText(tr("sessions.worktree.chipDeleted", { name: "h2" }))).toBeVisible();
    expect(screen.queryByText("codex/h2")).toBeNull();
    expect(
      screen.getByRole("img", {
        name: tr("sessions.worktree.deleted", { name: "h2", path: worktree.path }),
      }),
    ).toHaveClass("opacity-45");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("anchors a visible record when earlier records prepend and resets on selection change", async () => {
    hub = { ...hub, selected: readable, selectedWorkspace: workspace };
    let finish!: (page: ConversationEventPage) => void;
    vi.mocked(api.sessionEvents)
      .mockResolvedValueOnce({
        events: [
          {
            id: "recent",
            kind: "agent-message",
            content: "Recent anchor",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: "older",
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
    const { container, rerender } = render(sessionSurface());
    await screen.findByText("Recent anchor");
    const scroller = container.querySelector<HTMLDivElement>(".session-hub-body")!;
    scroller.scrollTop = 80;
    const anchor = screen.getByText("Recent anchor").closest<HTMLElement>("[data-event-id]")!;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const boundsSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === scroller) return new DOMRect(0, 50, 700, 240);
        const rows = [...scroller.querySelectorAll("[data-event-id]")];
        const index = rows.indexOf(this);
        return index >= 0
          ? new DOMRect(0, 100 + index * 160 - scroller.scrollTop, 700, 50)
          : originalRect.call(this);
      });
    try {
      vi.useFakeTimers();
      fireEvent.wheel(scroller, { deltaY: -80 });
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      await act(async () => vi.advanceTimersByTimeAsync(180));
      expect(api.sessionEvents).toHaveBeenCalledTimes(2);
      fireEvent.wheel(scroller, { deltaY: 40 });
      scroller.scrollTop = 40;
      fireEvent.scroll(scroller);
      const before = anchor.getBoundingClientRect().top;
      vi.useRealTimers();
      await act(async () =>
        finish({
          events: [
            {
              id: "older",
              kind: "user-message",
              content: "Older record",
              attachment_count: 0,
              truncated: false,
            },
          ],
          warnings: [],
        }),
      );
      expect(await screen.findByText("Older record")).toBeVisible();
      expect(anchor.getBoundingClientRect().top).toBe(before);
      expect(scroller.scrollTop).toBe(200);
      hub = { ...hub, selected: archived };
      rerender(sessionSurface());
      expect(scroller.scrollTop).toBe(0);
    } finally {
      boundsSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
