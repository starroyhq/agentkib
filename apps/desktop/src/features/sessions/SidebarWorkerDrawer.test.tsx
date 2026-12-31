// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_AGENT_MAX_WORKERS } from "@agentkib/runtime-protocol";
import { mergeCatalogSessions } from "@agentkib/web-client";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { desktopApi } from "@/core/desktop";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { useDesktopNewSessionAccess } from "./new-session/desktop-new-session-access";
import { SessionDirectory } from "./SessionDirectory";
import { SidebarWorkerRow } from "./SidebarWorkerRow";
import { useSessionHub } from "./SessionHubContext";
import { filterSessions } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import { WORKER_REMOVE_MIME } from "./worker-drawer-dnd";
import { workerDrawerCopy } from "./worker-drawer-copy";
import { getDesktopWorkerRemoval } from "./worker-removal";
import { deferred } from "@/test/deferred";

vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: () => ({ data: [{ agent: "antigravity", installed: true }] }),
}));
vi.mock("./SessionHubContext", () => {
  const useSessionHub = vi.fn();
  return { useSessionHub, useOptionalSessionHub: useSessionHub };
});
const { client, openStoragePath } = vi.hoisted(() => ({
  client: {
    sessionCapabilities: vi.fn(),
    codexResumeCommand: vi.fn(),
    access: vi.fn(),
    live: vi.fn(),
    sessionAction: vi.fn(),
  },
  openStoragePath: vi.fn(),
}));
vi.mock("@/core/conversation-bridge", async (original) => ({
  ...(await original<typeof import("@/core/conversation-bridge")>()),
  createDesktopConversationClient: () => client,
}));
vi.mock("@/features/agents/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <span aria-hidden="true">{agent} icon</span>,
}));
vi.mock("@/features/agents/agent-provider-policy", () => ({
  useDisabledLocalSessionProviders: vi.fn(() => new Set<string>()),
}));
vi.mock("./new-session/desktop-new-session-access", () => ({
  useDesktopNewSessionAccess: vi.fn(() => ({
    client: {},
    access: { disabledSessionProviders: {} },
  })),
}));
vi.mock("@/core/desktop", () => ({
  desktopApi: vi.fn(),
}));

const here = dirname(fileURLToPath(import.meta.url));

const workspaces: WorkspaceSummary[] = [
  { id: "ws-a", name: "AgentKib", path: "/projects/agentkib" } as WorkspaceSummary,
  { id: "ws-b", name: "DesignDocs", path: "/projects/design-docs" } as WorkspaceSummary,
];

function makeSession(
  overrides: Partial<ConversationSessionSummary> & { id: string },
): ConversationSessionSummary {
  return {
    workspace_id: "ws-a",
    agent: "codex",
    title: overrides.id,
    availability: "readable",
    archived: false,
    sidechain: false,
    ...overrides,
  };
}

let hub: ReturnType<typeof useSessionHub>;
let claudeRequest: ReturnType<typeof vi.fn>;

function renderDirectory() {
  return render(
    <AppDialogProvider>
      <SessionDirectory />
    </AppDialogProvider>,
  );
}

describe("SidebarWorkerDrawer (P29 / U300)", () => {
  beforeEach(() => {
    initializeI18n("zh-CN");
    vi.clearAllMocks();
    localStorage.clear();
    client.sessionCapabilities.mockImplementation(async (sessionId: string) => ({
      sessionId,
      features: { rename: { available: true }, fork: { available: true } },
    }));
    client.codexResumeCommand.mockResolvedValue({
      available: true,
      command: "codex resume fixture",
    });
    client.access.mockResolvedValue({
      status: "approved",
      bootId: "boot",
      readStateMarkVersion: 1,
    });
    client.live.mockImplementation(async (sessionId: string) => ({ sessionId, revision: 7 }));
    client.sessionAction.mockResolvedValue({ accepted: true });
    claudeRequest = vi.fn(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return { lead: null };
      }
      return { ok: true };
    });
    vi.mocked(desktopApi).mockReturnValue({
      claude: { request: claudeRequest },
      home: { openStoragePath },
    } as unknown as ReturnType<typeof desktopApi>);
    vi.mocked(useDisabledLocalSessionProviders).mockReturnValue(new Set());
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: { disabledSessionProviders: {} } as never,
    });
    useSessionViewStore.setState({
      agent: "all",
      host: "all",
      filter: "current",
      unreadOnly: false,
      execution: false,
      collapsed: {},
      expandedProjects: {},
      workspaceOrder: [],
      sessionOrder: {},
      scrollTop: 0,
      creatingConversation: false,
      requestedPanel: undefined,
      workerDrawerOpen: false,
      workerDrawerHeight: undefined,
      workerDrawerFocusTick: 0,
      workerDrawerAvailability: undefined,
      activeSessionProjectAgent: undefined,
    });
    hub = {
      remoteHosts: [],
      remoteErrors: {},
      localEnabled: true,
      workspaces,
      sessions: [],
      filtered: [],
      selected: undefined,
      selectedWorkspace: workspaces[0],
      statuses: [],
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
    vi.mocked(useSessionHub).mockImplementation(() => ({
      ...hub,
      filtered: filterSessions(hub.sessions, hub.workspaces, {
        ...useSessionViewStore.getState(),
        query: "",
      }),
    }));
  });

  afterEach(cleanup);

  function renderWorkerMenu(overrides: Partial<ConversationSessionSummary> = {}) {
    const lead = makeSession({
      id: "lead",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "target",
      workspace_id: "ws-b",
      title: "测试任务",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
      pinningAvailable: true,
      ...overrides,
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const { container } = renderDirectory();
    return within(container.querySelector<HTMLElement>('[data-worker-row="target"]')!);
  }

  it("targets the Worker for both clipboard actions and opens its own workspace without selecting it", async () => {
    const user = userEvent.setup();
    const row = renderWorkerMenu();
    expect(client.sessionCapabilities).not.toHaveBeenCalled();
    expect(client.codexResumeCommand).not.toHaveBeenCalled();
    await user.pointer({ target: row.getByText("测试任务"), keys: "[MouseRight]" });
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-worker-drawer-menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(7);
    expect(within(menu).queryByRole("menuitem", { name: /置顶|归档|删除|指派|标为/ })).toBeNull();
    expect(client.access).not.toHaveBeenCalled();
    expect(client.codexResumeCommand).toHaveBeenCalledExactlyOnceWith(
      "target",
      expect.any(AbortSignal),
    );
    await user.click(within(menu).getByRole("menuitem", { name: "复制恢复命令" }));
    expect(await navigator.clipboard.readText()).toBe("codex resume fixture");
    const more = row.getByRole("button", { name: "测试任务 的更多操作" });
    fireEvent.click(more);
    await user.click(screen.getByRole("menuitem", { name: "复制 AgentKib 会话 ID" }));
    expect(await navigator.clipboard.readText()).toBe("target");
    fireEvent.click(more);
    await user.click(screen.getByRole("menuitem", { name: /打开工作区/ }));
    expect(openStoragePath).toHaveBeenCalledExactlyOnceWith("ws-b", "");
    expect(hub.select).not.toHaveBeenCalled();
  });

  it("renames the Worker at its own revision and opens the existing actions panel for fork", async () => {
    const user = userEvent.setup();
    const row = renderWorkerMenu();
    const entry = row.getByRole("button", { name: "测试任务" });
    act(() => entry.focus());
    await user.keyboard("{Shift>}{F10}{/Shift}");
    await user.click(screen.getByRole("menuitem", { name: "重命名" }));
    const dialog = within(screen.getByRole("dialog", { name: "重命名" }));
    const name = dialog.getByRole("textbox");
    expect(name).toHaveValue("测试任务");
    await user.clear(name);
    await user.type(name, "改名后");
    await user.click(dialog.getByRole("button", { name: "重命名" }));
    expect(client.sessionAction).toHaveBeenCalledExactlyOnceWith(
      "rename",
      expect.objectContaining({ sessionId: "target", expectedRevision: 7, name: "改名后" }),
      "codex",
    );
    expect(hub.refresh).toHaveBeenCalledOnce();
    expect(hub.select).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(row.getByRole("button", { name: "测试任务 的更多操作" }));
    });
    await user.click(screen.getByRole("menuitem", { name: "分支会话…" }));
    expect(hub.select).toHaveBeenCalledExactlyOnceWith("target");
    expect(useSessionViewStore.getState().requestedPanel).toEqual({
      sessionId: "target",
      panel: "actions",
    });
    expect(client.sessionAction).toHaveBeenCalledOnce();
  });

  it("uses the running Worker's host capabilities and does not fall back to the lead workspace", async () => {
    const user = userEvent.setup();
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "target",
      features: { rename: { available: true }, fork: { available: false } },
    });
    client.codexResumeCommand.mockResolvedValueOnce({ available: false });
    const row = renderWorkerMenu({
      workspace_id: "missing",
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    await user.pointer({ target: row.getByText("测试任务"), keys: "[MouseRight]" });
    expect(client.sessionCapabilities).toHaveBeenCalledExactlyOnceWith(
      "target",
      "codex",
      expect.any(AbortSignal),
    );
    expect(screen.getByRole("menuitem", { name: "重命名" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    for (const name of ["分支会话…", "复制恢复命令"]) {
      expect(screen.getByRole("menuitem", { name })).toHaveAttribute("aria-disabled", "true");
    }
    expect(screen.getByRole("menuitem", { name: "停止" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: /打开工作区/ })).toBeNull();
  });

  it("keeps Worker actions and ID copy without offering unregistered session actions", async () => {
    const user = userEvent.setup();
    const row = renderWorkerMenu({ agent: "antigravity" });
    await user.pointer({ target: row.getByText("测试任务"), keys: "[MouseRight]" });
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByRole("menuitem", { name: "设置职责…" })).toBeVisible();
    expect(menu.getByRole("menuitem", { name: "移出" })).toBeVisible();
    expect(menu.getByRole("menuitem", { name: "复制 AgentKib 会话 ID" })).toBeVisible();
    expect(menu.queryByRole("menuitem", { name: /重命名|分支会话|复制恢复命令|置顶/ })).toBeNull();
  });

  it("orders workers by their own activity without promoting their lead or losing pins", () => {
    const lead = makeSession({
      id: "lead",
      agent: "claude-code",
      orchestration: { role: "lead", workers: 2, paused: false },
      updated_at: "2026-12-10",
    });
    const plain = makeSession({ id: "plain", updated_at: "2026-12-11" });
    const worker = (id: string, date: string, pinned = false) =>
      makeSession({
        id,
        updated_at: date,
        pinned,
        orchestration: { role: "worker", leadId: lead.id, name: id },
        continuation: { status: "running", executionLocation: "agentkib" },
      });
    const pin = worker("pinned", "2026-12-09", true);
    const other = worker("other", "2026-12-08");
    hub.sessions = [plain, lead, other, pin];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const { container, rerender } = renderDirectory();
    const drawer = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>("[data-worker-row]"),
        (el) => el.dataset.workerRow,
      );
    const roots = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-directory-anchor^="session:"]'),
        (el) => el.dataset.directoryAnchor,
      );
    expect(drawer()).toEqual([pin.id, other.id]);
    const focused = container.querySelector<HTMLButtonElement>(
      '[data-worker-row="other"] button[draggable=true]',
    )!;
    act(() => focused.focus());
    const latest = worker(other.id, "2026-12-12");
    hub.sessions = [plain, lead, pin, latest];
    hub.selected = latest;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer()).toEqual([other.id, pin.id]);
    expect(focused).toHaveFocus();
    expect(roots()).toEqual(["session:plain", "session:lead"]);
    expect(container.querySelector("[data-lead-worker-activity]")).not.toBeNull();
    hub.sessions = [plain, lead, { ...pin, orchestration: undefined }, latest];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(roots()).toEqual(["session:pinned", "session:plain", "session:lead"]);
  });

  it("retains focused and dragged identities when activity changes the virtual window", () => {
    const lead = makeSession({
      id: "lead",
      agent: "claude-code",
      orchestration: { role: "lead", workers: 30, paused: false },
    });
    const workers = Array.from({ length: 30 }, (_, i) =>
      makeSession({
        id: "w" + i,
        updated_at: "2026-12-10",
        orchestration: { role: "worker", leadId: lead.id, name: "worker-" + i },
        continuation: { status: "running", executionLocation: "agentkib" },
      }),
    );
    hub.sessions = [lead, ...workers];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const { container, rerender } = renderDirectory();
    const viewport = container.querySelector<HTMLElement>("[data-worker-drawer-list]")!;
    Object.defineProperty(viewport, "clientHeight", { value: 120 });
    fireEvent(viewport, new Event("windowed-session-resample"));
    const row = (id: string) =>
      viewport.querySelector<HTMLElement>('[data-windowed-session-key="' + id + '"]');
    expect(row("w29")).toBeNull();
    const focused = row("w0")!.querySelector<HTMLButtonElement>("button[draggable=true]")!;
    const dragged = row("w1")!.querySelector<HTMLButtonElement>("button[draggable=true]")!;
    act(() => focused.focus());
    const dataTransfer = { effectAllowed: "", setData: vi.fn() };
    fireEvent.dragStart(dragged, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith(
      WORKER_REMOVE_MIME,
      JSON.stringify({ leadId: lead.id, workerId: "w1" }),
    );
    const refreshed = workers.map((worker, i) => ({
      ...worker,
      updated_at: i < 2 ? "2026-12-10" : "2026-12-11",
    }));
    for (const activityVersion of [1, 2, 3]) {
      hub.sessions = [lead, ...refreshed.map((worker) => ({ ...worker, activityVersion }))];
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
      expect(row("w2")).toHaveAttribute("aria-posinset", "1");
      expect(row("w0")).toHaveAttribute("aria-posinset", "29");
      expect(row("w1")).toHaveAttribute("aria-posinset", "30");
      expect(focused).toHaveFocus();
      expect(dragged).toBeInTheDocument();
    }
    fireEvent.dragEnd(dragged, { dataTransfer });
    expect(row("w1")).toBeNull();
    expect(useSessionViewStore.getState().sessionOrder).toEqual({});
  });

  it("A1: removes upper worker tree, keeps lead count & activity dot, and renders bottom split-pane drawer", async () => {
    const lead = makeSession({
      id: "lead-1",
      agent: "claude-code",
      title: "主控会话",
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const workerRunning = makeSession({
      id: "w-1",
      agent: "codex",
      title: "前端样式修复",
      orchestration: { role: "worker", leadId: lead.id, name: "frontend" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const workerWaiting = makeSession({
      id: "w-2",
      agent: "claude-code",
      title: "审查接口",
      orchestration: { role: "worker", leadId: lead.id, name: "review" },
      continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
    });
    const standalone = makeSession({ id: "plain-1", title: "普通会话" });
    hub.sessions = [lead, workerRunning, workerWaiting, standalone];
    hub.selected = lead;

    const { container } = renderDirectory();

    // Upper list MUST NOT render the old vertical worker tree or fold toggle.
    expect(container.querySelector("[data-lead-workers-group]")).toBeNull();
    expect(container.querySelector("[data-lead-workers-toggle]")).toBeNull();
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    expect(within(upperTree).queryByText("前端样式修复")).toBeNull();
    expect(within(upperTree).queryByText("审查接口")).toBeNull();

    // Lead row in upper list keeps compact count badge & worker activity indicator.
    expect(upperTree.querySelector('[data-lead-worker-count="2"]')).not.toBeNull();
    expect(upperTree.querySelector("[data-lead-worker-activity]")).not.toBeNull();

    // Bottom drawer is a regular flex sibling right after .session-directory-tree (NOT absolute overlay).
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(drawer).not.toBeNull();
    expect(drawer.parentElement).toBe(upperTree.parentElement);
    expect(drawer.previousElementSibling).toBe(upperTree);
    expect(drawer.className).not.toContain("absolute");

    // Collapsed bar shows Worker (2) and expands on click.
    const toggle = within(drawer).getByRole("button", { name: /Worker \(2\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(drawer).getByText("前端样式修复")).toBeVisible();
    expect(within(drawer).getByText("审查接口")).toBeVisible();

    // Settings gear opens P28 actions panel for the lead.
    const gear = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].settingsLabel,
    });
    fireEvent.click(gear);
    expect(useSessionViewStore.getState().requestedPanel).toEqual({
      sessionId: lead.id,
      panel: "actions",
    });
  });

  it("A1 / P29 ② Row C, D, E: enforces visibility, disabled U16, and hidden U140 states", () => {
    const standalone = makeSession({ id: "plain", agent: "codex", title: "独立会话" });
    const archived = makeSession({
      id: "arch",
      agent: "codex",
      title: "已归档会话",
      archived: true,
    });
    const readOnlyCursor = makeSession({
      id: "cur",
      agent: "cursor",
      title: "Cursor 历史",
    });
    const unsupportedAntigravity = makeSession({
      id: "ag-win",
      agent: "antigravity",
      title: "Windows Antigravity",
      projectAgent: { lead: false, worker: false },
    });
    hub.sessions = [standalone, archived, readOnlyCursor, unsupportedAntigravity];

    // Row E: no selection (Home) -> drawer hidden (0px).
    hub.selected = undefined;
    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(useSessionViewStore.getState().workerDrawerAvailability).toBeUndefined();

    // Row E: read-only Cursor -> drawer hidden (U140).
    hub.selected = readOnlyCursor;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    // Row E: host projects projectAgent.lead === false (e.g. #896 Windows/Linux Antigravity) -> drawer hidden.
    hub.selected = unsupportedAntigravity;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    // Row D: host projects lead === true, but archived -> disabled Worker (0), non-expandable, zero explanatory text (U68).
    hub.selected = archived;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const disabledDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(disabledDrawer).toHaveAttribute("data-worker-drawer-state", "disabled");
    const disabledToggle = within(disabledDrawer).getByRole("button", { name: /Worker \(0\)/ });
    expect(disabledToggle).toBeDisabled();
    expect(disabledToggle.className).toContain("disabled:opacity-100");
    expect(
      within(disabledDrawer).queryByRole("button", {
        name: workerDrawerCopy["zh-CN"].settingsLabel,
      }),
    ).toBeNull();

    // Row C: standalone eligible session -> Worker (0), expandable to empty drop zone without creating lead, gear hidden (U140).
    hub.selected = standalone;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const emptyDrawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(emptyDrawer).toHaveAttribute("data-worker-drawer-state", "candidate");
    expect(
      within(emptyDrawer).queryByRole("button", {
        name: workerDrawerCopy["zh-CN"].settingsLabel,
      }),
    ).toBeNull();
    expect(
      within(emptyDrawer).getByRole("button", {
        name: workerDrawerCopy["zh-CN"].assignLabel,
      }),
    ).toBeEnabled();
    const emptyToggle = within(emptyDrawer).getByRole("button", { name: /Worker \(0\)/ });
    fireEvent.click(emptyToggle);
    expect(within(emptyDrawer).getByText(workerDrawerCopy["zh-CN"].dropPlaceholder)).toBeVisible();
    // Expanding empty drawer MUST NOT create a lead.
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-designate" }),
    );
  });

  it("A4 / T8: locates the owner Lead from the drawer header without repeating the Lead row", () => {
    const lead = makeSession({
      id: "lead-1",
      agent: "claude-code",
      title: "发布主控",
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const workerA = makeSession({
      id: "w-a",
      agent: "codex",
      title: "Worker A",
      orchestration: { role: "worker", leadId: lead.id, name: "a" },
    });
    const workerB = makeSession({
      id: "w-b",
      agent: "codex",
      title: "Worker B",
      orchestration: { role: "worker", leadId: lead.id, name: "b" },
    });
    hub.sessions = [lead, workerA, workerB];
    hub.selected = workerA;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(within(drawer).getByText(/Worker \(2\)/)).toBeVisible();

    // Active worker row highlighted with aria-current="page".
    const rowA = within(drawer).getByRole("button", { name: /^Worker A$/ });
    expect(rowA).toHaveAttribute("aria-current", "page");

    const header = drawer.querySelector<HTMLElement>("[data-worker-drawer-header]")!;
    const locate = within(header).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].locateLeadLabel("发布主控"),
    });
    expect(within(drawer).queryByText("发布主控")).not.toBeInTheDocument();
    const toggle = within(header).getByRole("button", { name: "Worker (2)" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(locate);
    expect(hub.select).toHaveBeenCalledWith(lead.id);

    // Clicking Worker B switches straight to Worker B.
    fireEvent.click(toggle);
    fireEvent.click(within(drawer).getByRole("button", { name: /^Worker B$/ }));
    expect(hub.select).toHaveBeenCalledWith(workerB.id);

    // Gear targets owner Lead, not the Worker.
    fireEvent.click(
      within(drawer).getByRole("button", { name: workerDrawerCopy["zh-CN"].settingsLabel }),
    );
    expect(useSessionViewStore.getState().requestedPanel).toEqual({
      sessionId: lead.id,
      panel: "actions",
    });
  });

  it("keeps counts for large teams and preserves assignment controls at capacity, when paused, and when disabled", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-big",
      agent: "claude-code",
      title: "大团队主控",
      orchestration: { role: "lead", workers: 11, paused: false },
    });
    const elevenWorkers = Array.from({ length: 11 }, (_, idx) =>
      makeSession({
        id: `w-${idx + 1}`,
        title: `Worker ${idx + 1}`,
        orchestration: { role: "worker", leadId: lead.id, name: `w${idx + 1}` },
      }),
    );
    hub.sessions = [lead, ...elevenWorkers];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const toggleBtn = within(drawer).getByRole("button", { name: "Worker (11)" });
    expect(within(toggleBtn).getByText("Worker (11)", { exact: true })).toBeVisible();
    expect(toggleBtn).not.toHaveAttribute("title");
    fireEvent.focus(toggleBtn);
    expect(toggleBtn).not.toHaveAccessibleDescription();
    expect(within(drawer).queryByText("超过 10 个 Worker 可能影响电脑性能")).toBeNull();

    const leadCount = container.querySelector('[data-lead-worker-count="11"]')!;
    expect(leadCount).toBeVisible();
    expect(leadCount).toHaveAttribute("title", workerDrawerCopy["zh-CN"].leadWorkersCountLabel(11));

    // 32 workers -> + stays enabled and opens the existing full-capacity assignment dialog (P29 ⑧).
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        return { capable: true, remaining: 0, candidates: [] };
      }
      return { lead: null };
    });
    const fullWorkers = Array.from({ length: PROJECT_AGENT_MAX_WORKERS }, (_, idx) =>
      makeSession({
        id: `full-${idx + 1}`,
        title: `Worker ${idx + 1}`,
        orchestration: { role: "worker", leadId: lead.id, name: `f${idx + 1}` },
      }),
    );
    hub.sessions = [
      {
        ...lead,
        orchestration: { role: "lead", workers: PROJECT_AGENT_MAX_WORKERS, paused: false },
      },
      ...fullWorkers,
    ];
    hub.selected = hub.sessions[0];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const assignBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].assignLabel,
    });
    expect(assignBtn).not.toBeDisabled();
    await user.click(assignBtn);
    const assignDialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(assignDialog).getByText(/名额已满/)).toBeVisible());
    await user.keyboard("{Escape}");

    // Paused lead keeps + enabled and opens the existing assignment dialog with paused status & recovery (P29 ⑦).
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        return { capable: true, reason: "delegation-paused", remaining: 30, candidates: [] };
      }
      return { lead: null };
    });
    const pausedLead = {
      ...lead,
      orchestration: { role: "lead" as const, workers: 2, paused: true },
    };
    hub.sessions = [pausedLead, ...elevenWorkers.slice(0, 2)];
    hub.selected = pausedLead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(assignBtn).not.toBeDisabled();
    await user.click(assignBtn);
    const pausedDialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(pausedDialog).getByText(/已暂停/)).toBeVisible());
    await user.keyboard("{Escape}");

    // Selecting a Worker of a paused lead also keeps + enabled.
    hub.selected = elevenWorkers[0];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(
      within(drawer).getByRole("button", { name: workerDrawerCopy["zh-CN"].assignLabel }),
    ).not.toBeDisabled();

    // Disabling the lead's Agent provider in host access disables + (solid disabled styling).
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: {
        disabledSessionProviders: { "claude-code": "session-unavailable" },
      } as never,
    });
    hub.selected = pausedLead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const disabledAssignBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].assignLabel,
    });
    expect(disabledAssignBtn).toBeDisabled();
    expect(disabledAssignBtn.className).toContain("disabled:opacity-100");
  });

  it("A9 / T7: supports full keyboard toggle, running stop button without selecting, role edit, and menu remove", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-kb",
      agent: "claude-code",
      title: "键盘主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-run",
      agent: "codex",
      title: "运行中任务",
      orchestration: { role: "worker", leadId: lead.id, name: "runner" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return {
          lead: {
            sessionId: lead.id,
            paused: false,
            pendingReports: 0,
            scope: { maxAutoTurns: 25, stallMinutes: 10, approvals: [], answers: false },
            workers: [
              {
                sessionId: worker.id,
                name: "runner",
                title: "运行中任务",
                status: "running",
                stopEnabled: true,
                role: { label: "前端", description: "负责前端样式" },
              },
            ],
            roleChanges: [],
          },
        };
      }
      return { ok: true };
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    // Toggle open via keyboard Enter.
    const toggle = within(drawer).getByRole("button", { name: /Worker \(1\)/ });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    // Role chip arrives from lead-status without new backend fields.
    await waitFor(() => expect(within(drawer).getByText("前端")).toBeVisible());

    const row = drawer.querySelector<HTMLElement>(`[data-worker-row="${worker.id}"]`)!;
    expect(row.querySelectorAll("[data-worker-status]")).toHaveLength(1);
    expect(row.querySelector("[data-worker-status]")).toHaveAttribute(
      "data-worker-status",
      "running",
    );
    const workerButton = within(row).getByRole("button", { name: /^运行中任务\s*前端$/ });
    const stopBtn = within(row).getByRole("button", { name: "停止" });
    workerButton.focus();
    await user.tab();
    expect(stopBtn).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(hub.select).not.toHaveBeenCalled();
    expect(claudeRequest).toHaveBeenCalledWith({
      operation: "lead-worker-stop",
      sessionId: lead.id,
      worker: worker.id,
    });

    // Open solid ⋯ menu -> Remove -> confirm -> lead-worker-remove.
    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel("运行中任务"),
    });
    await user.click(moreBtn);
    const stopItem = await screen.findByRole("menuitem", { name: "停止" });
    await user.click(stopItem);
    expect(
      claudeRequest.mock.calls.filter(([request]) => request.operation === "lead-worker-stop"),
    ).toHaveLength(2);
    expect(hub.select).not.toHaveBeenCalled();
    await user.click(moreBtn);
    const removeItem = await screen.findByRole("menuitem", { name: "移出" });
    await user.click(removeItem);
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText(/不再向项目 Agent 汇报/)).toBeVisible();
    await user.click(within(confirmDialog).getByRole("button", { name: "移出" }));
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-worker-remove",
        sessionId: lead.id,
        worker: worker.id,
      }),
    );
  });

  it.each(["fresh", "cached"] as const)(
    "blocks a duplicate removal through the assignment dialog with %s candidates",
    async (source) => {
      const user = userEvent.setup();
      const lead = makeSession({
        id: "lead-independent-removals",
        orchestration: { role: "lead", workers: 2, paused: false },
      });
      const workerA = makeSession({
        id: "worker-remove-a",
        title: "待移出 A",
        indexedSessionIds: ["old-worker-a"],
        orchestration: { role: "worker", leadId: lead.id, name: "worker-a" },
      });
      const workerB = makeSession({
        id: "worker-remove-b",
        title: "待移出 B",
        indexedSessionIds: ["old-worker-b"],
        orchestration: { role: "worker", leadId: lead.id, name: "worker-b" },
      });
      const options = {
        capable: true,
        remaining: 1,
        candidates: [
          { sessionId: workerA.id, reason: null },
          { sessionId: "old-worker-a", assigned: true, reason: null },
          { sessionId: "old-worker-b", assigned: true, reason: null },
        ],
      };
      const reads = Array.from({ length: 4 }, () => deferred<typeof options>());
      const readStarted = reads.map(() => deferred<void>());
      let readsStarted = 0;
      const a = deferred<{ ok: true }>();
      const b = deferred<{ ok: true }>();
      const aStarted = deferred<void>();
      const bStarted = deferred<void>();
      const removals: unknown[] = [];
      claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
        if (params.operation === "lead-status")
          return {
            lead: {
              sessionId: lead.id,
              workers: [
                { sessionId: "old-worker-a", name: "worker-a" },
                { sessionId: "old-worker-b", name: "worker-b" },
              ],
            },
          };
        if (params.operation === "lead-assignment-options") {
          const index = readsStarted++;
          readStarted[index]?.resolve();
          return reads[index]?.promise ?? options;
        }
        if (params.operation === "lead-worker-remove") {
          removals.push(params.worker);
          if (params.worker === "old-worker-b") {
            bStarted.resolve();
            return b.promise;
          }
          if (params.worker === "old-worker-a") {
            aStarted.resolve();
            return a.promise;
          }
        }
        return { ok: true };
      });
      const first = makeSession({ id: "ordinary-first", title: "普通甲" });
      const second = makeSession({ id: "ordinary-second", title: "普通乙" });
      hub.sessions = [lead, workerA, workerB, second, first];
      hub.selected = lead;

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const assign = () => within(drawer).getByRole("button", { name: "指派 Worker" });
      const openRemoval = async () => {
        await user.click(
          within(drawer).getByRole("button", {
            name: workerDrawerCopy["zh-CN"].workerMenuLabel("待移出 A"),
          }),
        );
        await user.click(await screen.findByRole("menuitem", { name: "移出" }));
        return screen.getByRole("alertdialog");
      };

      await user.click(within(drawer).getByRole("button", { name: "Worker (2)" }));
      if (source === "cached") {
        await user.click(assign());
        await readStarted[0].promise;
        await act(async () => reads[0].resolve(options));
        expect(screen.getByRole("button", { name: workerA.title, pressed: true })).toBeEnabled();
        await user.keyboard("{Escape}");
      }

      const canceled = await openRemoval();
      const rowA = drawer.querySelector<HTMLElement>(`[data-worker-row="${workerA.id}"]`)!;
      expect(rowA).not.toHaveAttribute("data-worker-removing");
      expect(within(rowA).queryByRole("status", { name: "正在移出" })).toBeNull();
      expect(removals).toEqual([]);
      await user.click(within(canceled).getByRole("button", { name: "取消" }));
      expect(removals).toEqual([]);

      const confirmation = await openRemoval();
      await user.click(within(confirmation).getByRole("button", { name: "移出" }));
      await aStarted.promise;
      const ordinaryRow = screen.getByRole("button", { name: first.title });
      fireEvent.keyDown(ordinaryRow, { key: "ArrowUp", altKey: true });
      const order = useSessionViewStore.getState().sessionOrder["ws-a"] ?? [];
      expect(order.indexOf(first.id)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(first.id)).toBeLessThan(order.indexOf(second.id));
      await user.click(assign());
      const readIndex = source === "fresh" ? 0 : 1;
      await readStarted[readIndex].promise;
      if (source === "fresh") await act(async () => reads[0].resolve(options));
      const candidateA = screen.getByRole("button", { name: workerA.title, pressed: true });
      expect(candidateA).toBeDisabled();
      await user.click(candidateA);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(removals).toEqual(["old-worker-a"]);

      const candidateB = screen.getByRole("button", { name: workerB.title, pressed: true });
      expect(candidateB).toBeEnabled();
      await user.click(candidateB);
      await user.click(
        within(screen.getByRole("alertdialog")).getByRole("button", { name: "移出" }),
      );
      await bStarted.promise;
      expect(removals).toEqual(["old-worker-a", "old-worker-b"]);

      await act(async () => b.reject(new Error("worker-not-assigned")));
      await readStarted[readIndex + 1].promise;
      await act(async () => reads[readIndex + 1].resolve(options));
      expect(screen.getByRole("button", { name: workerB.title, pressed: true })).toBeEnabled();
      expect(screen.getByRole("button", { name: workerA.title, pressed: true })).toBeDisabled();

      await act(async () => a.resolve({ ok: true }));
      await readStarted[readIndex + 2].promise;
      // Even a late result from a read predating the successful removal cannot rearm A.
      if (source === "cached") await act(async () => reads[readIndex].resolve(options));
      const staleCandidateA = screen.getByRole("button", { name: workerA.title, pressed: true });
      expect(staleCandidateA).toBeDisabled();
      await user.click(staleCandidateA);
      expect(screen.getByRole("button", { name: workerB.title, pressed: true })).toBeEnabled();
      await act(async () =>
        reads[readIndex + 2].resolve({
          ...options,
          candidates: options.candidates.filter(
            (candidate) => candidate.sessionId !== "old-worker-a",
          ),
        }),
      );
      expect(screen.getByRole("button", { name: workerA.title, pressed: false })).toBeEnabled();
      expect(removals).toEqual(["old-worker-a", "old-worker-b"]);
    },
  );

  it("keeps removal phase, row menu and drag state isolated per Worker", async () => {
    const lead = makeSession({
      id: "lead-row-isolation",
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const workerA = makeSession({
      id: "worker-row-a",
      title: "隔离甲",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-a" },
    });
    const workerB = makeSession({
      id: "worker-row-b",
      title: "隔离乙",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-b" },
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status")
        return {
          lead: {
            sessionId: lead.id,
            workers: [
              { sessionId: workerA.id, name: "worker-a" },
              { sessionId: workerB.id, name: "worker-b" },
            ],
          },
        };
      return { ok: true };
    });
    hub.sessions = [lead, workerA, workerB];
    hub.selected = lead;
    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    await userEvent.setup().click(within(drawer).getByRole("button", { name: "Worker (2)" }));

    const submitted = deferred<void>();
    const removal = getDesktopWorkerRemoval();
    const running = removal.run({
      leadId: lead.id,
      workerId: workerA.id,
      confirm: async () => true,
      submit: async () => submitted.promise,
      canSubmit: () => true,
      candidateRevision: 0,
    });
    const rowA = () => drawer.querySelector<HTMLElement>(`[data-worker-row="${workerA.id}"]`)!;
    const rowB = () => drawer.querySelector<HTMLElement>(`[data-worker-row="${workerB.id}"]`)!;
    await waitFor(() => expect(rowA()).toHaveAttribute("data-worker-removing", "true"));
    expect(rowB()).not.toHaveAttribute("data-worker-removing");
    expect(rowA().querySelector<HTMLButtonElement>("button[draggable]")).toHaveAttribute(
      "draggable",
      "false",
    );
    expect(rowB().querySelector<HTMLButtonElement>("button[draggable]")).toHaveAttribute(
      "draggable",
      "true",
    );
    expect(within(rowA()).getByRole("button", { name: "隔离甲 的更多操作" })).toBeInTheDocument();
    expect(within(rowB()).getByRole("button", { name: "隔离乙 的更多操作" })).toBeInTheDocument();

    submitted.resolve();
    await running;
    await waitFor(() => expect(rowA()).not.toHaveAttribute("data-worker-removing"));
    expect(rowB()).not.toHaveAttribute("data-worker-removing");
  });

  it.each(["menu", "drag", "dialog"] as const)(
    "keeps one actual removal after the catalog replaces the Worker row (%s)",
    async (entry) => {
      const user = userEvent.setup();
      const lead = makeSession({
        id: "lead-id-replacement",
        orchestration: { role: "lead", workers: 1, paused: false },
      });
      const native = makeSession({
        id: "native-worker",
        title: "被换行的工位",
        orchestration: { role: "worker", leadId: lead.id, name: "worker-a" },
      });
      const managed = { ...native, id: "managed-worker", indexedSessionIds: [native.id] };
      const actualWorker = { sessionId: native.id, name: "worker-a", status: "running" };
      const firstRemoval = deferred<{ ok: true }>();
      const submitted = deferred<void>();
      const optionsRead = deferred<void>();
      const calls: unknown[] = [];
      claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
        switch (params.operation) {
          case "lead-status":
            return { lead: { sessionId: lead.id, workers: [actualWorker] } };
          case "lead-assignment-options":
            optionsRead.resolve();
            return {
              capable: true,
              remaining: 1,
              candidates: [{ sessionId: native.id, assigned: true, reason: null }],
            };
          case "lead-worker-remove":
            calls.push(params.worker);
            submitted.resolve();
            return firstRemoval.promise;
          default:
            return { ok: true };
        }
      });
      hub.sessions = [lead, native];
      hub.selected = lead;
      const { container, rerender } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const openMenu = () =>
        user.click(within(drawer).getByRole("button", { name: "被换行的工位 的更多操作" }));
      await user.click(within(drawer).getByRole("button", { name: "Worker (1)" }));
      await openMenu();
      await user.click(await screen.findByRole("menuitem", { name: "移出" }));
      await user.click(
        within(screen.getByRole("alertdialog")).getByRole("button", { name: "移出" }),
      );
      await submitted.promise;
      expect(calls).toEqual([native.id]);

      hub.sessions = mergeCatalogSessions(
        hub.sessions,
        [managed],
        [{ workspaceId: "ws-a", agent: "codex" }],
      );
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
      expect(drawer.querySelector(`[data-worker-row="${native.id}"]`)).toBeNull();
      const row = drawer.querySelector<HTMLElement>(`[data-worker-row="${managed.id}"]`)!;
      expect(row).toBeInTheDocument();
      switch (entry) {
        case "menu": {
          await openMenu();
          const remove = await screen.findByRole("menuitem", { name: "移出" });
          await user.click(remove);
          break;
        }
        case "drag": {
          const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
          fireEvent.dragStart(within(row).getByRole("button", { name: native.title }), {
            dataTransfer,
          });
          const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
          fireEvent.dragOver(upperTree, { dataTransfer });
          fireEvent.drop(upperTree, { dataTransfer });
          break;
        }
        case "dialog": {
          await user.click(within(drawer).getByRole("button", { name: "指派 Worker" }));
          await act(async () => optionsRead.promise);
          await user.click(screen.getByRole("button", { name: native.title, pressed: true }));
          break;
        }
      }
      // If the second entry leaks an action, count its actual wire target after confirmation.
      const duplicate = screen.queryByRole("alertdialog");
      if (duplicate) await user.click(within(duplicate).getByRole("button", { name: "移出" }));
      expect(calls).toEqual([native.id]);
      await act(async () => firstRemoval.resolve({ ok: true }));
    },
  );

  it("withdraws a confirmation when the host proves a different assignment for the same row", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-replaced-assignment",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "one-directory-row",
      title: "归属已变化",
      indexedSessionIds: ["original-assignment"],
      orchestration: { role: "worker", leadId: lead.id, name: "worker-a" },
    });
    const replaced = deferred<void>();
    let actual = "original-assignment";
    const requests: unknown[] = [];
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        if (actual === "new-assignment") replaced.resolve();
        return { lead: { sessionId: lead.id, workers: [{ sessionId: actual, name: "worker-a" }] } };
      }
      if (params.operation === "lead-worker-remove")
        requests.push([params.sessionId, params.worker]);
      return { ok: true };
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const openRemoval = async () => {
      await user.click(within(drawer).getByRole("button", { name: "归属已变化 的更多操作" }));
      await user.click(await screen.findByRole("menuitem", { name: "移出" }));
      return screen.getByRole("alertdialog");
    };
    const confirm = async (dialog: HTMLElement) =>
      user.click(within(dialog).getByRole("button", { name: "移出" }));

    await user.click(within(drawer).getByRole("button", { name: "Worker (1)" }));
    const outdated = await openRemoval();
    actual = "new-assignment";
    hub.sessions = [lead, { ...worker, indexedSessionIds: [actual] }];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    await act(async () => replaced.promise);
    await confirm(outdated);
    expect(requests).toEqual([]);

    await confirm(await openRemoval());
    expect(requests).toEqual([[lead.id, actual]]);
  });

  it("requires a fresh assigned roster after removal even when the catalog retains the Worker", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "retained-row-lead",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "retained-row",
      title: "保留的旧行",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-a" },
    });
    const readStarted = Array.from({ length: 4 }, () => deferred<void>());
    const roster = Array.from({ length: 4 }, () =>
      deferred<{ lead: { sessionId: string; workers: { sessionId: string; name: string }[] } }>(),
    );
    const removal = deferred<{ ok: true }>();
    const submitted = deferred<void>();
    const calls: unknown[] = [];
    let reads = 0;
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        const index = reads++;
        readStarted[index]?.resolve();
        return roster[index]?.promise;
      }
      if (params.operation === "lead-worker-remove") {
        calls.push(params.worker);
        submitted.resolve();
        return removal.promise;
      }
      return { ok: true };
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const openMenu = async () => {
      await user.click(within(drawer).getByRole("button", { name: "保留的旧行 的更多操作" }));
      return await screen.findByRole("menuitem", { name: "移出" });
    };
    const confirm = async () =>
      user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "移出" }));
    const assigned = {
      lead: { sessionId: lead.id, workers: [{ sessionId: worker.id, name: "worker-a" }] },
    };

    await user.click(within(drawer).getByRole("button", { name: "Worker (1)" }));
    await readStarted[0].promise;
    await act(async () => roster[0].resolve(assigned));
    await user.click(await openMenu());
    await confirm();
    await submitted.promise;
    await act(async () => removal.resolve({ ok: true }));
    await readStarted[1].promise;

    expect(await openMenu()).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await act(async () => roster[1].reject(new Error("unavailable")));
    expect(await openMenu()).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("menuitem", { name: "重试" }));
    await readStarted[2].promise;
    await act(async () => roster[2].resolve({ lead: { sessionId: lead.id, workers: [] } }));
    expect(await openMenu()).toHaveAttribute("aria-disabled", "true");
    expect(calls).toEqual([worker.id]);
    await user.keyboard("{Escape}");

    hub.sessions = [lead, { ...worker, updated_at: "2026-12-24T01:21:00Z" }];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    await readStarted[3].promise;
    await act(async () => roster[3].resolve(assigned));
    await user.click(await openMenu());
    await confirm();
    expect(calls).toEqual([worker.id, worker.id]);
  });

  it.each([
    ["zh-CN", "正在移出"],
    ["zh-Hant", "正在移出"],
    ["ja-JP", "外しています"],
    ["en-US", "Removing"],
  ] as const)("delays and clears %s removal feedback by phase", (locale, label) => {
    initializeI18n(locale);
    vi.useFakeTimers();
    try {
      const worker = makeSession({ id: "removing" });
      const noop = () => {};
      const renderRow = (removing: boolean) => (
        <AppDialogProvider>
          <SidebarWorkerRow
            worker={worker}
            sidebar={undefined}
            onChanged={noop}
            selected={false}
            readOnly={false}
            busy={true}
            removing={removing}
            onSelect={noop}
            onStop={noop}
            onEditRole={noop}
            onRemove={noop}
            onDragStart={noop}
            onDragEnd={noop}
          />
        </AppDialogProvider>
      );
      const { rerender } = render(renderRow(false));
      act(() => vi.advanceTimersByTime(3_000));
      expect(screen.queryByRole("status", { name: label })).toBeNull();

      rerender(renderRow(true));
      act(() => vi.advanceTimersByTime(299));
      expect(screen.queryByRole("status", { name: label })).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      const progress = screen.getByRole("status", { name: label });
      expect(progress).toHaveTextContent(/^$/);
      act(() => vi.advanceTimersByTime(2_700));
      expect(within(progress).getByText(label)).toBeVisible();
      expect(progress.closest(".worker-drawer-row-indicator")).toBeNull();

      rerender(renderRow(false));
      expect(screen.queryByRole("status", { name: label })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("A10 / U273: enforces 100% solid surfaces with zero backdrop-filter and compliant normal (>=4.5:1) and high-contrast (>=7:1) drag banners", () => {
    const css = readFileSync(join(here, "worker-drawer.css"), "utf8");
    expect(css).not.toMatch(/backdrop-filter/i);
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain("--worker-drawer-bg");
    expect(css).toContain("--worker-drawer-disabled-fg");

    const hexContrast = (a: string, b: string) => {
      const lum = (hex: string) => {
        const clean = hex.trim().replace("#", "");
        const [r, g, bl] = [0, 2, 4].map((i) => {
          const v = parseInt(clean.slice(i, i + 2), 16) / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      };
      const [l1, l2] = [lum(a), lum(b)];
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const varsInBlock = (block: string) =>
      Object.fromEntries(
        [...block.matchAll(/(--worker-drawer-[\w-]+):\s*([^;]+);/g)].map((m) => [
          m[1],
          m[2].trim().toLowerCase(),
        ]),
      );

    const resolveColor = (value: string | undefined, vars: Record<string, string>): string => {
      let current = value?.trim().toLowerCase() ?? "";
      for (let depth = 0; depth < 6; depth++) {
        const ref = current.match(/^var\((--worker-drawer-[\w-]+)\)$/);
        if (!ref) break;
        current = vars[ref[1]!]?.trim().toLowerCase() ?? "";
      }
      return current;
    };

    const ruleColor = (source: string, selectorPattern: RegExp) => {
      const match = source.match(selectorPattern);
      const body = match?.[1] ?? "";
      return body.match(/\bcolor:\s*([^;]+);/)?.[1]?.trim();
    };

    const [normalPart, hcSection] = css.split("@media (prefers-contrast: more) {");
    expect(hcSection).toBeDefined();
    const hcPart = hcSection.split("\n}\n")[0]!;

    const extractTheme = (part: string, theme: "light" | "dark") => {
      const pattern =
        theme === "light"
          ? /:root\[data-theme="light"\]\s*\{([^}]+)\}/
          : /:root\[data-theme="dark"\]\s*\{([^}]+)\}/;
      return varsInBlock(part.match(pattern)?.[1] ?? "");
    };

    const light = extractTheme(normalPart, "light");
    const dark = extractTheme(normalPart, "dark");
    const hcLight = { ...light, ...extractTheme(hcPart, "light") };
    const hcDark = { ...dark, ...extractTheme(hcPart, "dark") };

    // Normal light & dark drag-in and drag-out banners >= 4.5:1
    expect(
      hexContrast(
        light["--worker-drawer-drop-banner-fg"]!,
        light["--worker-drawer-drop-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(
        light["--worker-drawer-remove-banner-fg"]!,
        light["--worker-drawer-remove-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(dark["--worker-drawer-drop-banner-fg"]!, dark["--worker-drawer-drop-banner-bg"]!),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(
        dark["--worker-drawer-remove-banner-fg"]!,
        dark["--worker-drawer-remove-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(4.5);

    // Enhanced contrast light & dark define explicit solid banner tokens and reach >= 7:1
    const hcLightRaw = extractTheme(hcPart, "light");
    const hcDarkRaw = extractTheme(hcPart, "dark");
    expect(hcLightRaw["--worker-drawer-drop-banner-bg"]).toBeDefined();
    expect(hcLightRaw["--worker-drawer-remove-banner-bg"]).toBeDefined();
    expect(hcDarkRaw["--worker-drawer-drop-banner-bg"]).toBeDefined();
    expect(hcDarkRaw["--worker-drawer-remove-banner-bg"]).toBeDefined();
    expect(
      hexContrast(
        hcLight["--worker-drawer-drop-banner-fg"]!,
        hcLight["--worker-drawer-drop-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(
        hcLight["--worker-drawer-remove-banner-fg"]!,
        hcLight["--worker-drawer-remove-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(
        hcDark["--worker-drawer-drop-banner-fg"]!,
        hcDark["--worker-drawer-drop-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(
        hcDark["--worker-drawer-remove-banner-fg"]!,
        hcDark["--worker-drawer-remove-banner-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);

    // High-contrast enabled vs disabled icon button separation must be >= 3.5:1 (U273 / README §6).
    const iconEnabledRaw =
      ruleColor(hcPart, /\.worker-drawer-icon-btn(?::not\(:disabled\))?\s*\{([^}]+)\}/) ??
      ruleColor(css, /\.worker-drawer-icon-btn\s*\{([^}]+)\}/);
    const iconDisabledRaw = ruleColor(css, /\.worker-drawer-icon-btn:disabled\s*\{([^}]+)\}/);
    expect(iconEnabledRaw).toBeDefined();
    expect(iconDisabledRaw).toBeDefined();

    const hcLightEnabled = resolveColor(iconEnabledRaw, hcLight);
    const hcLightDisabled = resolveColor(iconDisabledRaw, hcLight);
    const hcDarkEnabled = resolveColor(iconEnabledRaw, hcDark);
    const hcDarkDisabled = resolveColor(iconDisabledRaw, hcDark);

    expect(hexContrast(hcLightEnabled, hcLightDisabled)).toBeGreaterThanOrEqual(3.5);
    expect(hexContrast(hcDarkEnabled, hcDarkDisabled)).toBeGreaterThanOrEqual(3.5);
    expect(hexContrast(hcLightDisabled, hcLight["--worker-drawer-bg"]!)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(hexContrast(hcDarkDisabled, hcDark["--worker-drawer-bg"]!)).toBeGreaterThanOrEqual(4.5);

    // Drawer action menu enforces solid disabled items (opacity: 1) and preserves high-contrast /
    // forced-colors disabled colors across the real styles.css cascade (not shadowed by later rules).
    type MediaMode = "normal" | "more-contrast" | "forced-colors";
    type ParsedRule = {
      media: string | null;
      selector: string;
      specificity: readonly [number, number, number];
      order: number;
      declarations: Record<string, string>;
    };

    const loadCssWithImports = (entryPath: string): string => {
      const raw = readFileSync(entryPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const imported: string[] = [];
      const body = raw.replace(/@import\s+["']([^"']+)["']\s*;/g, (_, spec: string) => {
        if (spec.startsWith(".")) {
          imported.push(loadCssWithImports(join(entryPath, "..", spec)));
        }
        return "";
      });
      return [...imported, body].join("\n");
    };

    const splitTopLevel = (input: string, delimiter: string): string[] => {
      const parts: string[] = [];
      let depthParen = 0;
      let depthBracket = 0;
      let start = 0;
      for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === "(") depthParen++;
        else if (ch === ")") depthParen--;
        else if (ch === "[") depthBracket++;
        else if (ch === "]") depthBracket--;
        else if (ch === delimiter && depthParen === 0 && depthBracket === 0) {
          parts.push(input.slice(start, i).trim());
          start = i + 1;
        }
      }
      const tail = input.slice(start).trim();
      if (tail) parts.push(tail);
      return parts;
    };

    const selectorSpecificity = (selector: string): readonly [number, number, number] => {
      let a = 0;
      let b = 0;
      let c = 0;
      const stripped = selector
        .replace(/:where\([^)]*\)/g, "")
        .replace(/:(?:not|is|has)\(([^)]*)\)/g, (_, inner: string) => {
          const [ia, ib, ic] = selectorSpecificity(inner);
          a += ia;
          b += ib;
          c += ic;
          return "";
        });
      const noAttr = stripped.replace(/\[[^\]]+\]/g, () => {
        b += 1;
        return "";
      });
      const noPseudoEl = noAttr.replace(/::[a-z-]+/gi, () => {
        c += 1;
        return "";
      });
      const noIds = noPseudoEl.replace(/#[a-z0-9_-]+/gi, () => {
        a += 1;
        return "";
      });
      const noClasses = noIds.replace(/\.[a-z0-9_-]+/gi, () => {
        b += 1;
        return "";
      });
      const noPseudos = noClasses.replace(/:[a-z-]+(?:\([^)]*\))?/gi, () => {
        b += 1;
        return "";
      });
      for (const token of noPseudos.split(/[\s>+~]+/)) {
        const clean = token.trim();
        if (clean && clean !== "*") c += 1;
      }
      return [a, b, c];
    };

    const parseCssRules = (
      source: string,
      media: string | null,
      counter: { value: number },
    ): ParsedRule[] => {
      const rules: ParsedRule[] = [];
      let i = 0;
      while (i < source.length) {
        while (i < source.length && /\s/.test(source[i]!)) i++;
        if (i >= source.length) break;
        const braceStart = source.indexOf("{", i);
        const semi = source.indexOf(";", i);
        if (semi !== -1 && (braceStart === -1 || semi < braceStart)) {
          i = semi + 1;
          continue;
        }
        if (braceStart === -1) break;
        const header = source.slice(i, braceStart).trim();
        let depth = 1;
        let j = braceStart + 1;
        while (j < source.length && depth > 0) {
          if (source[j] === "{") depth++;
          else if (source[j] === "}") depth--;
          j++;
        }
        const block = source.slice(braceStart + 1, j - 1);
        i = j;
        if (!header) continue;
        if (header.startsWith("@media")) {
          const cond = header.slice("@media".length).trim();
          rules.push(...parseCssRules(block, cond, counter));
          continue;
        }
        if (header.startsWith("@")) continue;
        // Extract only top-level declarations (skip nested CSS blocks like `& ... { ... }`).
        let flat = "";
        let nested = 0;
        for (let k = 0; k < block.length; k++) {
          const ch = block[k]!;
          if (ch === "{") nested++;
          else if (ch === "}") nested--;
          else if (nested === 0) flat += ch;
        }
        const declarations: Record<string, string> = {};
        for (const decl of flat.split(";")) {
          const colon = decl.indexOf(":");
          if (colon === -1) continue;
          const prop = decl.slice(0, colon).trim().toLowerCase();
          const val = decl.slice(colon + 1).trim();
          if (prop && val && !prop.includes("&")) declarations[prop] = val;
        }
        if (Object.keys(declarations).length === 0) continue;
        for (const selector of splitTopLevel(header, ",")) {
          if (!selector || selector.includes("&")) continue;
          rules.push({
            media,
            selector,
            specificity: selectorSpecificity(selector),
            order: counter.value++,
            declarations,
          });
        }
      }
      return rules;
    };

    const mediaMatches = (media: string | null, mode: MediaMode): boolean => {
      if (!media) return true;
      return splitTopLevel(media, ",").some((branch) => {
        const normalized = branch.replace(/\s+/g, " ").trim().toLowerCase();
        if (mode === "more-contrast") return normalized === "(prefers-contrast: more)";
        if (mode === "forced-colors") return normalized === "(forced-colors: active)";
        return false;
      });
    };

    const computeElementStyles = (
      rules: readonly ParsedRule[],
      el: Element,
      mode: MediaMode,
      inheritedVars: Record<string, string>,
      inheritedColor?: string,
    ) => {
      const matched = rules
        .filter((rule) => {
          if (!mediaMatches(rule.media, mode)) return false;
          try {
            return el.matches(rule.selector);
          } catch {
            return false;
          }
        })
        .sort(
          (a, b) =>
            a.specificity[0] - b.specificity[0] ||
            a.specificity[1] - b.specificity[1] ||
            a.specificity[2] - b.specificity[2] ||
            a.order - b.order,
        );
      const vars = { ...inheritedVars };
      let color = inheritedColor;
      let opacity: string | undefined;
      for (const rule of matched) {
        for (const [prop, val] of Object.entries(rule.declarations)) {
          if (prop.startsWith("--")) vars[prop] = val;
          else if (prop === "color") color = val;
          else if (prop === "opacity") opacity = val;
        }
      }
      const resolveVar = (raw: string | undefined): string => {
        let cur = raw?.trim().toLowerCase() ?? "";
        for (let depth = 0; depth < 8; depth++) {
          const ref = cur.match(/^var\((--[\w-]+)(?:\s*,\s*([^)]+))?\)$/);
          if (!ref) break;
          cur = (vars[ref[1]!] ?? ref[2] ?? "").trim().toLowerCase();
        }
        return cur;
      };
      return {
        vars,
        color: resolveVar(color),
        opacity: opacity?.trim(),
        resolveVar,
      };
    };

    const fullCss = loadCssWithImports(join(here, "../../styles.css"));
    const allRules = parseCssRules(fullCss, null, { value: 0 });
    const prevTheme = document.documentElement.getAttribute("data-theme");

    const host = document.createElement("div");
    host.innerHTML = `
      <div data-solid-action-menu="" data-worker-drawer-menu="">
        <div role="menuitem" data-test="enabled">打开会话</div>
        <div role="menuitem" aria-disabled="true" data-test="aria-disabled">设置职责…</div>
        <div role="menuitem" data-disabled="" data-test="data-disabled">停止</div>
      </div>
    `;
    document.body.appendChild(host);
    try {
      const menuEl = host.querySelector("[data-worker-drawer-menu]")!;
      const enabledEl = host.querySelector('[data-test="enabled"]')!;
      const disabledEls = [
        host.querySelector('[data-test="aria-disabled"]')!,
        host.querySelector('[data-test="data-disabled"]')!,
      ];

      for (const theme of ["light", "dark"] as const) {
        document.documentElement.setAttribute("data-theme", theme);

        // Normal mode: solid opacity 1 with distinct muted foreground vs enabled popover ink.
        const normalRoot = computeElementStyles(allRules, document.documentElement, "normal", {});
        const normalMenu = computeElementStyles(
          allRules,
          menuEl,
          "normal",
          normalRoot.vars,
          normalRoot.resolveVar("var(--popover-foreground)"),
        );
        const normalEnabled = computeElementStyles(
          allRules,
          enabledEl,
          "normal",
          normalMenu.vars,
          normalMenu.color,
        );
        for (const disabledEl of disabledEls) {
          const normalDisabled = computeElementStyles(
            allRules,
            disabledEl,
            "normal",
            normalMenu.vars,
            normalMenu.color,
          );
          expect(normalDisabled.opacity, `normal ${theme} opacity`).toBe("1");
          expect(normalDisabled.color, `normal ${theme} disabled color`).not.toBe(
            normalEnabled.color,
          );
        }

        // High-contrast mode: rendered disabled items keep opacity 1, stay within 4.2-4.8:1
        // against the real popover surface, and separate from enabled items by >= 3.5:1.
        const hcRoot = computeElementStyles(
          allRules,
          document.documentElement,
          "more-contrast",
          {},
        );
        const hcSurface = hcRoot.resolveVar("var(--popover)");
        const hcMenu = computeElementStyles(
          allRules,
          menuEl,
          "more-contrast",
          hcRoot.vars,
          hcRoot.resolveVar("var(--popover-foreground)"),
        );
        const hcEnabled = computeElementStyles(
          allRules,
          enabledEl,
          "more-contrast",
          hcMenu.vars,
          hcMenu.color,
        );
        for (const disabledEl of disabledEls) {
          const hcDisabled = computeElementStyles(
            allRules,
            disabledEl,
            "more-contrast",
            hcMenu.vars,
            hcMenu.color,
          );
          expect(hcDisabled.opacity, `more-contrast ${theme} opacity`).toBe("1");
          expect(
            hexContrast(hcEnabled.color, hcDisabled.color),
            `more-contrast ${theme} enabled (${hcEnabled.color}) vs disabled (${hcDisabled.color})`,
          ).toBeGreaterThanOrEqual(3.5);
          const vsSurface = hexContrast(hcDisabled.color, hcSurface);
          expect(vsSurface, `more-contrast ${theme} disabled vs surface`).toBeGreaterThanOrEqual(
            4.2,
          );
          expect(vsSurface, `more-contrast ${theme} disabled vs surface`).toBeLessThanOrEqual(4.8);
        }

        // Forced-colors mode: disabled items resolve to GrayText with opacity 1.
        const fcRoot = computeElementStyles(
          allRules,
          document.documentElement,
          "forced-colors",
          {},
        );
        const fcMenu = computeElementStyles(
          allRules,
          menuEl,
          "forced-colors",
          fcRoot.vars,
          fcRoot.resolveVar("var(--popover-foreground)"),
        );
        for (const disabledEl of disabledEls) {
          const fcDisabled = computeElementStyles(
            allRules,
            disabledEl,
            "forced-colors",
            fcMenu.vars,
            fcMenu.color,
          );
          expect(fcDisabled.opacity, `forced-colors ${theme} opacity`).toBe("1");
          expect(fcDisabled.color, `forced-colors ${theme} color`).toBe("graytext");
        }
      }
    } finally {
      host.remove();
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
    }
  });

  it("reads host-projected activeSessionProjectAgent without judging platform and saves worker role & drawer height", async () => {
    const user = userEvent.setup();
    const agSession = makeSession({
      id: "ag-local",
      agent: "antigravity",
      title: "Antigravity 会话",
    });
    const lead = makeSession({
      id: "lead-role",
      agent: "claude-code",
      title: "职责主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-role",
      agent: "codex",
      title: "待设职责 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
    });
    hub.sessions = [agSession, lead, worker];
    hub.selected = agSession;

    // Host capabilities project lead === false (Windows/Linux Antigravity) -> hidden (Row E).
    useSessionViewStore.setState({
      activeSessionProjectAgent: { sessionId: agSession.id, lead: false, worker: false },
    });
    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();

    // Host capabilities project lead === true but ACP disabled -> disabled Worker (0) (Row D, U16).
    useSessionViewStore.setState({
      activeSessionProjectAgent: {
        sessionId: agSession.id,
        lead: true,
        worker: true,
        providerDisabled: true,
      },
    });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toHaveAttribute(
      "data-worker-drawer-state",
      "disabled",
    );

    // Edit role via ⋯ -> 设置职责… and resize drawer via keyboard separator.
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true, activeSessionProjectAgent: undefined });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const separator = within(drawer).getByRole("separator", {
      name: workerDrawerCopy["zh-CN"].resizeLabel,
    });
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(useSessionViewStore.getState().workerDrawerHeight).toBeGreaterThan(220);
    expect(localStorage.getItem("agentkib.worker-drawer-height")).toBe(
      String(useSessionViewStore.getState().workerDrawerHeight),
    );

    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel("待设职责 Worker"),
    });
    await user.click(moreBtn);
    await user.click(await screen.findByRole("menuitem", { name: "设置职责…" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/标签/), "前端");
    await user.type(within(dialog).getByLabelText(/说明/), "负责侧栏抽屉实现");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-worker-role",
        sessionId: lead.id,
        worker: worker.id,
        role: { label: "前端", description: "负责侧栏抽屉实现" },
      }),
    );
  });

  it.each(["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const)(
    "renders the localized heading with the whole worker count in %s",
    (locale) => {
      initializeI18n(locale);
      const copy = workerDrawerCopy[locale];
      expect(copy.dropPlaceholder).not.toMatch(/[。.!！]$/);
      const lead = makeSession({
        id: "lead-i18n",
        agent: "claude-code",
        title: "Lead",
        orchestration: { role: "lead", workers: 11, paused: false },
      });
      const workers = Array.from({ length: 11 }, (_, idx) =>
        makeSession({
          id: `wi-${idx}`,
          title: `W${idx}`,
          orchestration: { role: "worker", leadId: lead.id, name: `w${idx}` },
        }),
      );
      hub.sessions = [lead, ...workers];
      hub.selected = lead;
      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const button = within(drawer).getByRole("button", { name: copy.title(11) });
      expect(within(button).getByText(copy.title(11), { exact: true })).toBeVisible();
      expect(button).not.toHaveAccessibleDescription();
    },
  );

  it("A1: disables drawer and blocks drop when host reports current session is not lead-capable (lead-not-controllable)", async () => {
    const candidate = makeSession({
      id: "claude-history",
      agent: "claude-code",
      title: "历史普通会话",
    });
    const peer = makeSession({
      id: "peer-1",
      agent: "codex",
      title: "同项目会话",
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status" && params.sessionId === candidate.id) {
        return {
          lead: null,
          capable: false,
          eligibility: {
            availability: { available: false, reason: "lead-not-controllable" },
            actions: {},
          },
        };
      }
      return { lead: null, capable: true };
    });
    hub.sessions = [candidate, peer];
    hub.selected = candidate;

    const { container } = renderDirectory();
    await waitFor(() =>
      expect(container.querySelector("[data-worker-drawer]")).toHaveAttribute(
        "data-worker-drawer-state",
        "disabled",
      ),
    );
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const toggle = within(drawer).getByRole("button", { name: /Worker \(0\)/ });
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Dragging a same-project session over the disabled drawer never lights up accepted drop state.
    const peerRow = screen.getByRole("button", { name: /同项目会话/ });
    const dt = {
      effectAllowed: "all",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => ""),
      types: [] as string[],
    };
    fireEvent.dragStart(peerRow, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    expect(drawer).not.toHaveAttribute("data-drop-state", "valid");
  });

  it("shows host recovery evidence and checks only the explicitly enabled worker", async () => {
    const lead = makeSession({
      id: "recovery-lead",
      agent: "claude-code",
      orchestration: { role: "lead", workers: 2, paused: true },
    });
    const assigned = (id: string) =>
      makeSession({
        id,
        agent: "antigravity",
        orchestration: { role: "worker", leadId: lead.id, name: id },
      });
    const worker = assigned("isolated-worker");
    const other = assigned("old-host-worker");
    const rechecks: Record<string, unknown>[] = [];
    let resolveCheck!: (result: unknown) => void;
    const response = new Promise((resolve) => {
      resolveCheck = resolve;
    });
    claudeRequest.mockImplementation(async (input: Record<string, unknown>) => {
      if (input.operation === "lead-worker-recheck") {
        rechecks.push(input);
        return response;
      }
      return {
        lead: {
          sessionId: lead.id,
          workers: [
            {
              sessionId: worker.id,
              status: "unavailable",
              recoveryRecheck: true,
              recoveryEvidence: {
                status: "blocked",
                blocker: { reason: "old-binding-unverified", outcomeUnconfirmed: true },
              },
            },
            { sessionId: other.id, status: "unavailable", stateReason: "worker-state-unavailable" },
          ],
        },
      };
    });
    hub.sessions = [lead, worker, other];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    const drawer = within(container.querySelector<HTMLElement>("[data-worker-drawer]")!);
    expect(await drawer.findByText(/旧任务的会话和原槽/)).toBeVisible();
    const button = drawer.getByRole("button", { name: "重新核验" });
    expect(rechecks).toEqual([]);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    await act(() =>
      resolveCheck({ status: "blocked", blocker: { reason: "derived-work-unverified" } }),
    );
    expect(rechecks).toEqual([
      { operation: "lead-worker-recheck", sessionId: lead.id, worker: worker.id },
    ]);
    expect(drawer.getByText(/关联工作无法继续写入/)).toBeVisible();
    expect(drawer.queryByText(/旧任务的会话和原槽/)).toBeNull();
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: { status: "ended" } as never,
    });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer.queryByRole("button", { name: "重新核验" })).toBeNull();
    expect(drawer.queryByText(/关联工作无法继续写入/)).toBeNull();
  });

  it.each(["check-before-overview", "overview-before-check"] as const)(
    "keeps recovery authority in request order in the drawer: %s",
    async (order) => {
      userEvent.setup();
      const lead = makeSession({
        id: "recovery-lead",
        agent: "claude-code",
        orchestration: { role: "lead", workers: 1, paused: true },
      });
      const worker = makeSession({
        id: "isolated-worker",
        agent: "antigravity",
        orchestration: { role: "worker", leadId: lead.id, name: "Isolated" },
      });
      const workerStatus = {
        sessionId: worker.id,
        status: "unavailable",
        recoveryScope: "first-assignment",
        recoveryRecheck: true,
        recoveryEvidence: {
          status: "blocked",
          blocker: {
            reason: "old-binding-unverified",
            blockingRequestId: "63e07cad-1e35-499f-896d-953cd7a298ee",
          },
        },
      };
      const status = () => ({ lead: { sessionId: lead.id, workers: [{ ...workerStatus }] } });
      let resolveOverview!: (value: unknown) => void;
      const overview = new Promise((resolve) => {
        resolveOverview = resolve;
      });
      let resolveCheck!: (value: unknown) => void;
      let rejectCheck!: (reason: Error) => void;
      const check = new Promise((resolve, reject) => {
        resolveCheck = resolve;
        rejectCheck = reject;
      });
      let resolveFresh!: (value: unknown) => void;
      const fresh = new Promise((resolve) => {
        resolveFresh = resolve;
      });
      let statusReads = 0;
      claudeRequest.mockImplementation(({ operation }) => {
        if (operation === "lead-worker-recheck") return check;
        return [Promise.resolve(status()), overview, fresh, Promise.resolve(status())][
          statusReads++
        ];
      });
      hub.sessions = [lead, worker];
      hub.selected = lead;
      useSessionViewStore.setState({ workerDrawerOpen: true });
      const { container, rerender } = renderDirectory();
      const drawer = within(container.querySelector<HTMLElement>("[data-worker-drawer]")!);
      expect(await drawer.findByRole("button", { name: "复制原请求号" })).toBeVisible();
      hub.sessions = [lead, { ...worker, updated_at: "2026-12-22T21:00:00.000Z" }];
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
      await act(async () => {});
      expect(statusReads).toBe(2);
      await act(async () => fireEvent.click(drawer.getByRole("button", { name: "重新核验" })));
      if (order === "check-before-overview") {
        await act(() =>
          resolveCheck({ status: "blocked", blocker: { reason: "derived-work-unverified" } }),
        );
        expect(drawer.queryByRole("button", { name: "复制原请求号" })).toBeNull();
        await act(() => resolveOverview(status()));
      } else {
        await act(() => resolveOverview(status()));
        await act(() => rejectCheck(new Error("worker-not-assigned")));
      }
      expect(drawer.queryByRole("button", { name: "复制原请求号" })).toBeNull();
      if (order === "check-before-overview") {
        expect(drawer.getByText(/关联工作无法继续写入/)).toBeVisible();
      } else {
        expect(statusReads).toBe(3);
        await act(() =>
          resolveFresh({
            lead: {
              sessionId: lead.id,
              workers: [
                {
                  ...workerStatus,
                  recoveryEvidence: {
                    status: "blocked",
                    blocker: { reason: "native-store-unverified" },
                  },
                },
              ],
            },
          }),
        );
        expect(drawer.getByRole("button", { name: "重新核验" })).toBeVisible();
        expect(drawer.queryByRole("button", { name: "复制原请求号" })).toBeNull();
      }
    },
  );

  it("waits for a new recovery overview after re-enabling the worker provider", async () => {
    const lead = makeSession({
      id: "recheck-scope-lead",
      agent: "claude-code",
      orchestration: { role: "lead", workers: 1, paused: true },
    });
    const worker = makeSession({
      id: "recheck-scope-worker",
      agent: "antigravity",
      orchestration: { role: "worker", leadId: lead.id, name: "Isolated" },
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const reply = {
      lead: {
        sessionId: lead.id,
        workers: [
          {
            sessionId: worker.id,
            status: "unavailable",
            recoveryRecheck: true,
            recoveryEvidence: { status: "blocked", blocker: { reason: "old-binding-unverified" } },
          },
        ],
      },
    };
    let complete!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      complete = resolve;
    });
    claudeRequest.mockResolvedValueOnce(reply).mockReturnValue(deferred);
    const { container, rerender } = renderDirectory();
    const drawer = within(container.querySelector<HTMLElement>("[data-worker-drawer]")!);
    expect(await drawer.findByRole("button", { name: "重新核验" })).toBeVisible();
    const setAccess = (disabledSessionProviders: Record<string, string>) => {
      vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
        client: {} as never,
        access: { disabledSessionProviders } as never,
      });
      rerender(
        <AppDialogProvider>
          <SessionDirectory />
        </AppDialogProvider>,
      );
    };
    setAccess({ antigravity: "antigravity-acp-disabled" });
    expect(drawer.queryByRole("button", { name: "重新核验" })).toBeNull();
    setAccess({});
    expect(drawer.queryByRole("button", { name: "重新核验" })).toBeNull();
    await act(() => complete(reply));
    expect(drawer.getByRole("button", { name: "重新核验" })).toBeVisible();
  });

  it.each([-3_600_000, 3_600_000])(
    "keeps the drawer recheck deadline on monotonic time after a wall-clock jump of %d ms",
    async (jump) => {
      vi.useFakeTimers();
      try {
        const hostNow = Date.parse("2026-12-23T08:00:00Z");
        vi.setSystemTime(hostNow);
        const lead = makeSession({
          id: "lead-retry",
          agent: "claude-code",
          orchestration: { role: "lead", workers: 1, paused: false },
        });
        const worker = makeSession({
          id: "retry-worker",
          agent: "antigravity",
          orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
        });
        claudeRequest.mockResolvedValueOnce({
          hostNow,
          lead: {
            sessionId: lead.id,
            workers: [
              {
                sessionId: worker.id,
                name: "worker-1",
                status: "unavailable",
                admissionRetryAt: hostNow + 4_000,
              },
            ],
          },
        });
        hub.sessions = [lead, worker];
        hub.selected = lead;
        useSessionViewStore.setState({ workerDrawerOpen: true });
        const { container } = renderDirectory();
        await act(async () => {});
        const retry = () => container.querySelector("[data-worker-admission-retry]");
        expect(retry()).toHaveTextContent(/4秒(?:钟)?后重新核验/);
        vi.setSystemTime(hostNow + jump);
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(retry()).toHaveTextContent(/3秒(?:钟)?后重新核验/);
        await act(async () => vi.advanceTimersByTimeAsync(3_000));
        expect(retry()).toBeNull();
        expect(
          claudeRequest.mock.calls.filter(([params]) => params.operation === "lead-status"),
        ).toHaveLength(1);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    },
  );

  it("shows Stop when the host confirms the current turn is waiting for approval", async () => {
    const lead = makeSession({
      id: "lead-with-approval",
      agent: "claude-code",
      orchestration: { role: "lead", workers: 1, paused: true },
    });
    const worker = makeSession({
      id: "worker-with-approval",
      agent: "antigravity",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
    });
    claudeRequest.mockResolvedValueOnce({
      hostNow: 1_000,
      lead: {
        sessionId: lead.id,
        paused: true,
        workers: [
          {
            sessionId: worker.id,
            name: "worker-1",
            status: "awaiting-approval",
            stopEnabled: true,
            admissionRetryAt: 61_000,
            eligibility: { actions: { stop: true }, availability: { available: true } },
          },
        ],
      },
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const { container } = renderDirectory();
    await act(async () => {});
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(drawer.querySelector('[data-worker-status="waiting"]')).toBeVisible();
    expect(within(drawer).getByRole("button", { name: "停止" })).toBeEnabled();
    expect(drawer.querySelector("[data-worker-admission-retry]")).toBeNull();
  });

  it("refreshes worker live status and stop button while drawer stays open as worker starts and stops running", async () => {
    const lead = makeSession({
      id: "lead-live-status",
      agent: "claude-code",
      title: "主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const idleWorker = makeSession({
      id: "w-live",
      agent: "codex",
      title: "动态 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
    });
    let hostRunning = false;
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return {
          lead: {
            sessionId: lead.id,
            paused: false,
            pendingReports: 0,
            scope: { maxAutoTurns: 25, stallMinutes: 10, approvals: [], answers: false },
            workers: [
              {
                sessionId: idleWorker.id,
                name: "worker-1",
                title: "动态 Worker",
                status: hostRunning ? "running" : "idle",
                stopEnabled: hostRunning,
              },
            ],
            roleChanges: [],
          },
        };
      }
      return { ok: true };
    });
    hub.sessions = [lead, idleWorker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({ operation: "lead-status", sessionId: lead.id }),
    );
    expect(drawer.querySelector('[data-worker-status="running"]')).toBeNull();
    expect(within(drawer).queryByRole("button", { name: "停止" })).toBeNull();

    // Same worker begins running in catalog while drawer stays open -> refetches lead-status & shows Stop.
    hostRunning = true;
    hub.sessions = [
      lead,
      {
        ...idleWorker,
        continuation: { status: "running", executionLocation: "agentkib" },
      },
    ];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    await waitFor(() =>
      expect(drawer.querySelector('[data-worker-status="running"]')).not.toBeNull(),
    );
    expect(within(drawer).getByRole("button", { name: "停止" })).toBeVisible();

    // Same worker finishes running in catalog -> refetches lead-status & hides Stop.
    hostRunning = false;
    hub.sessions = [lead, { ...idleWorker, continuation: undefined }];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    await waitFor(() => expect(within(drawer).queryByRole("button", { name: "停止" })).toBeNull());
    expect(drawer.querySelector('[data-worker-status="running"]')).toBeNull();
  });

  it("disables Set role and Stop in drawer row when the lead's Agent provider is disabled on host", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-disabled-provider",
      agent: "claude-code",
      title: "停用主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-provider-off",
      agent: "codex",
      title: "受限 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return {
          lead: {
            sessionId: lead.id,
            paused: false,
            pendingReports: 0,
            scope: { maxAutoTurns: 25, stallMinutes: 10, approvals: [], answers: false },
            workers: [
              {
                sessionId: worker.id,
                name: "worker-1",
                title: "受限 Worker",
                status: "running",
                stopEnabled: true,
              },
            ],
            roleChanges: [],
          },
        };
      }
      return { ok: true };
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({
      workerDrawerOpen: true,
      activeSessionProjectAgent: {
        sessionId: lead.id,
        lead: true,
        worker: true,
        providerDisabled: true,
      },
    });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const inlineStop = await within(drawer).findByRole("button", { name: "停止" });
    expect(inlineStop).toBeDisabled();

    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel("受限 Worker"),
    });
    await user.click(moreBtn);
    const setRoleItem = await screen.findByRole("menuitem", { name: "设置职责…" });
    const stopItem = await screen.findByRole("menuitem", { name: "停止" });
    expect(setRoleItem).toHaveAttribute("aria-disabled", "true");
    expect(stopItem).toHaveAttribute("aria-disabled", "true");
  });

  it("P29 Row E: keeps Workers of an unsupported-platform lead in the upper project list when drawer is hidden", () => {
    const unsupportedLead = makeSession({
      id: "ag-lead-win",
      agent: "antigravity",
      title: "存量不支持平台主控",
      projectAgent: { lead: false, worker: false },
      orchestration: { role: "lead", workers: 2, paused: true },
      readState: {
        source: "agentkib",
        status: "read",
        freshness: "current",
        version: "v-lead",
        firstUnread: null,
        latestResult: null,
      },
    });
    const workerUnread = makeSession({
      id: "ag-w-1",
      agent: "codex",
      title: "存量未读 Worker",
      orchestration: { role: "worker", leadId: unsupportedLead.id, name: "worker-1" },
      readState: {
        source: "agentkib",
        status: "unread",
        freshness: "current",
        version: "v-w1",
        firstUnread: { type: "result", resultId: "r-1", turnId: "t-1" },
        latestResult: {
          id: "r-1",
          turnId: "t-1",
          itemId: null,
          outcome: "completed",
          completedAt: null,
        },
      },
    });
    const workerRead = makeSession({
      id: "ag-w-2",
      agent: "codex",
      title: "存量已读 Worker",
      orchestration: { role: "worker", leadId: unsupportedLead.id, name: "worker-2" },
      readState: {
        source: "agentkib",
        status: "read",
        freshness: "current",
        version: "v-w2",
        firstUnread: null,
        latestResult: null,
      },
    });
    hub.sessions = [unsupportedLead, workerUnread, workerRead];
    hub.selected = unsupportedLead;

    const { container, rerender } = renderDirectory();
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(useSessionViewStore.getState().workerDrawerAvailability).toEqual({
      sessionId: unsupportedLead.id,
      visible: false,
    });
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    expect(within(upperTree).getByText("存量不支持平台主控")).toBeVisible();
    expect(within(upperTree).getByText("存量未读 Worker")).toBeVisible();
    expect(within(upperTree).getByText("存量已读 Worker")).toBeVisible();

    // Clicking a Row E worker row in the upper list selects it directly.
    fireEvent.click(within(upperTree).getByRole("button", { name: /存量未读 Worker/ }));
    expect(hub.select).toHaveBeenCalledWith(workerUnread.id);

    // Selecting the Row E worker still hides the drawer and keeps workers visible in the upper list.
    hub.selected = workerUnread;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(container.querySelector("[data-worker-drawer]")).toBeNull();
    expect(within(upperTree).getByText("存量未读 Worker")).toBeVisible();
    expect(within(upperTree).getByText("存量已读 Worker")).toBeVisible();

    // Under unreadOnly, the unread Worker of a Row E lead stays visible in the upper unread list.
    useSessionViewStore.setState({ unreadOnly: true });
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(within(upperTree).getByText("存量未读 Worker")).toBeVisible();
    expect(within(upperTree).queryByText("存量已读 Worker")).toBeNull();
  });

  it("P29 ③ unreadOnly: hides automatic unread Workers even after lead is read, keeps unread dot in drawer, and surfaces manualUnread Workers", () => {
    const unreadResult = {
      source: "agentkib" as const,
      status: "unread" as const,
      freshness: "current" as const,
      version: "v-auto",
      firstUnread: { type: "result" as const, resultId: "r-auto", turnId: "t-auto" },
      latestResult: {
        id: "r-auto",
        turnId: "t-auto",
        itemId: null,
        outcome: "completed" as const,
        completedAt: null,
      },
    };
    const manualUnreadWithResult = {
      source: "agentkib" as const,
      status: "unread" as const,
      freshness: "current" as const,
      version: "v-manual",
      firstUnread: { type: "threadStart" as const },
      latestResult: {
        id: "r-prev",
        turnId: "t-prev",
        itemId: null,
        outcome: "completed" as const,
        completedAt: null,
      },
    };
    const readState = {
      source: "agentkib" as const,
      status: "read" as const,
      freshness: "current" as const,
      version: "v-read",
      firstUnread: null,
      latestResult: null,
    };

    const lead = makeSession({
      id: "lead-unread",
      agent: "claude-code",
      title: "团队主控",
      orchestration: { role: "lead", workers: 2, paused: false },
      readState: unreadResult,
    });
    const autoUnreadWorker = makeSession({
      id: "w-auto-unread",
      agent: "codex",
      title: "自动未读 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
      readState: unreadResult,
    });
    const manualUnreadWorker = makeSession({
      id: "w-manual-unread",
      agent: "codex",
      title: "手动标未读 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-2" },
      readState: manualUnreadWithResult,
    });
    const standaloneUnread = makeSession({
      id: "plain-unread",
      workspace_id: "ws-b",
      title: "独立未读会话",
      readState: unreadResult,
    });

    hub.sessions = [lead, autoUnreadWorker, manualUnreadWorker, standaloneUnread];
    hub.selected = lead;
    useSessionViewStore.setState({ unreadOnly: true, workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    // Case 1: Lead is unread -> upper list shows Lead + manualUnread Worker + standalone, hides automatic unread Worker.
    expect(within(upperTree).getByText("团队主控")).toBeVisible();
    expect(within(upperTree).queryByText("自动未读 Worker")).toBeNull();
    expect(within(upperTree).getByText("手动标未读 Worker")).toBeVisible();
    expect(within(upperTree).getByText("独立未读会话")).toBeVisible();

    // Drawer keeps automatic unread Worker visible with an unread indicator dot.
    const autoRow = drawer.querySelector<HTMLElement>(
      `[data-worker-row="${autoUnreadWorker.id}"]`,
    )!;
    expect(autoRow).not.toBeNull();
    expect(autoRow.querySelector('[data-unread="true"]')).not.toBeNull();

    // Case 2: Lead becomes read -> drops from unreadOnly, but automatic unread Worker MUST NOT pop into upper list!
    const readLead = { ...lead, readState };
    hub.sessions = [readLead, autoUnreadWorker, manualUnreadWorker, standaloneUnread];
    hub.selected = readLead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(within(upperTree).queryByText("团队主控")).toBeNull();
    expect(within(upperTree).queryByText("自动未读 Worker")).toBeNull();
    expect(within(upperTree).getByText("手动标未读 Worker")).toBeVisible();
    expect(within(upperTree).getByText("独立未读会话")).toBeVisible();
    expect(
      drawer.querySelector(`[data-worker-row="${autoUnreadWorker.id}"] [data-unread="true"]`),
    ).not.toBeNull();

    // Case 3: When only automatic unread Worker remains in ws-a, ws-a heading is not rendered as an empty group.
    hub.sessions = [readLead, autoUnreadWorker, standaloneUnread];
    hub.selected = readLead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(within(upperTree).queryByText("AgentKib")).toBeNull();
    expect(within(upperTree).queryByText("自动未读 Worker")).toBeNull();
    expect(within(upperTree).getByText("DesignDocs")).toBeVisible();
    expect(within(upperTree).getByText("独立未读会话")).toBeVisible();
  });

  it("arch 7.2: disables +, Stop, and Set role via host access when non-selected Antigravity lead has ACP disabled", async () => {
    const user = userEvent.setup();
    const agLead = makeSession({
      id: "ag-lead-acp-off",
      agent: "antigravity",
      title: "Antigravity 主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const codexWorker = makeSession({
      id: "codex-w-1",
      agent: "codex",
      title: "Codex Worker",
      orchestration: { role: "worker", leadId: agLead.id, name: "worker-1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return {
          lead: {
            sessionId: agLead.id,
            paused: false,
            pendingReports: 0,
            scope: { maxAutoTurns: 25, stallMinutes: 10, approvals: [], answers: false },
            workers: [
              {
                sessionId: codexWorker.id,
                name: "worker-1",
                title: "Codex Worker",
                status: "running",
                stopEnabled: true,
              },
            ],
            roleChanges: [],
          },
        };
      }
      return { ok: true };
    });
    // Agent switch is ON, but host access reports Antigravity ACP control disabled.
    vi.mocked(useDisabledLocalSessionProviders).mockReturnValue(new Set());
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: {
        disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
      } as never,
    });
    hub.sessions = [agLead, codexWorker];
    // Selected session is the Codex Worker, so the Antigravity lead is NOT the active session.
    hub.selected = codexWorker;
    useSessionViewStore.setState({
      workerDrawerOpen: true,
      activeSessionProjectAgent: {
        sessionId: codexWorker.id,
        lead: true,
        worker: true,
        providerDisabled: false,
      },
    });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    expect(
      within(drawer).getByRole("button", { name: workerDrawerCopy["zh-CN"].assignLabel }),
    ).toBeDisabled();

    const inlineStop = await within(drawer).findByRole("button", { name: "停止" });
    expect(inlineStop).toBeDisabled();

    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel("Codex Worker"),
    });
    await user.click(moreBtn);
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-solid-action-menu");
    expect(menu).toHaveAttribute("data-worker-drawer-menu");

    const roleItem = await screen.findByRole("menuitem", { name: "设置职责…" });
    const stopItem = await screen.findByRole("menuitem", { name: "停止" });
    expect(roleItem).toHaveAttribute("aria-disabled", "true");
    expect(stopItem).toHaveAttribute("aria-disabled", "true");
    for (const item of [roleItem, stopItem]) {
      expect(item.classList.contains("data-disabled:opacity-50")).toBe(false);
      expect(item.classList.contains("data-disabled:opacity-100")).toBe(true);
      expect(item.classList.contains("data-disabled:text-muted-foreground")).toBe(true);
    }
  });

  it("arch 7.2: disables Stop but keeps Set role and + enabled when only the Worker's provider is disabled in host access", async () => {
    const user = userEvent.setup();
    const claudeLead = makeSession({
      id: "claude-lead-ok",
      agent: "claude-code",
      title: "Claude 主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const agWorker = makeSession({
      id: "ag-w-acp-off",
      agent: "antigravity",
      title: "Antigravity Worker",
      orchestration: { role: "worker", leadId: claudeLead.id, name: "worker-1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return {
          lead: {
            sessionId: claudeLead.id,
            paused: false,
            pendingReports: 0,
            scope: { maxAutoTurns: 25, stallMinutes: 10, approvals: [], answers: false },
            workers: [
              {
                sessionId: agWorker.id,
                name: "worker-1",
                title: "Antigravity Worker",
                status: "running",
                stopEnabled: true,
              },
            ],
            roleChanges: [],
          },
        };
      }
      return { ok: true };
    });
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: {
        disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
      } as never,
    });
    hub.sessions = [claudeLead, agWorker];
    hub.selected = claudeLead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    // Lead's provider (claude-code) is available -> + stays enabled.
    expect(
      within(drawer).getByRole("button", { name: workerDrawerCopy["zh-CN"].assignLabel }),
    ).not.toBeDisabled();

    // Stop requires both lead & worker providers available -> disabled.
    const inlineStop = await within(drawer).findByRole("button", { name: "停止" });
    expect(inlineStop).toBeDisabled();

    // Menu: Stop disabled, Set role enabled (requires only lead's provider).
    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel("Antigravity Worker"),
    });
    await user.click(moreBtn);
    expect(await screen.findByRole("menuitem", { name: "停止" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(await screen.findByRole("menuitem", { name: "设置职责…" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("does not replay stale workerDrawerFocusTick focus when SessionDirectory unmounts and remounts", () => {
    const unsupportedLead = makeSession({
      id: "ag-hidden-before-leave",
      agent: "antigravity",
      title: "隐藏抽屉会话",
      projectAgent: { lead: false, worker: false },
    });
    const eligibleCandidate = makeSession({
      id: "codex-eligible-after-return",
      agent: "codex",
      title: "支持抽屉会话",
    });
    hub.sessions = [unsupportedLead, eligibleCandidate];
    hub.selected = unsupportedLead;

    const { rerender, container } = render(
      <AppDialogProvider>
        <div>
          <button type="button">Outside control</button>
          <SessionDirectory />
        </div>
      </AppDialogProvider>,
    );
    useSessionViewStore.getState().openWorkerDrawer({ focus: true });
    expect(useSessionViewStore.getState().workerDrawerFocusTick).toBeGreaterThan(0);

    // Leave sessions page -> SessionDirectory unmounts while outside control keeps focus.
    rerender(
      <AppDialogProvider>
        <div>
          <button type="button">Outside control</button>
        </div>
      </AppDialogProvider>,
    );
    const outside = screen.getByRole("button", { name: "Outside control" });
    outside.focus();
    expect(document.activeElement).toBe(outside);

    // Return to sessions page with a session whose drawer is visible -> remount must not hijack focus.
    hub.selected = eligibleCandidate;
    rerender(
      <AppDialogProvider>
        <div>
          <button type="button">Outside control</button>
          <SessionDirectory />
        </div>
      </AppDialogProvider>,
    );
    const drawerToggle = within(
      container.querySelector<HTMLElement>("[data-worker-drawer]")!,
    ).getByRole("button", { name: /Worker \(0\)/ });
    expect(document.activeElement).toBe(outside);
    expect(document.activeElement).not.toBe(drawerToggle);
  });
});
