// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_AGENT_MAX_WORKERS } from "@agentkib/runtime-protocol";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { desktopApi } from "@/core/desktop";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { SessionDirectory } from "./SessionDirectory";
import { useSessionHub } from "./SessionHubContext";
import { filterSessions } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import { workerDrawerCopy } from "./worker-drawer-copy";

vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: () => ({ data: [{ agent: "antigravity", installed: true }] }),
}));
vi.mock("./SessionHubContext", () => ({ useSessionHub: vi.fn() }));
vi.mock("./SessionRowMenu", () => ({ SessionRowMenu: vi.fn(() => null) }));
vi.mock("@/features/agents/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <span aria-hidden="true">{agent} icon</span>,
}));
vi.mock("@/features/agents/agent-provider-policy", () => ({
  useDisabledLocalSessionProviders: vi.fn(() => new Set<string>()),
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
    claudeRequest = vi.fn(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return { lead: null };
      }
      return { ok: true };
    });
    vi.mocked(desktopApi).mockReturnValue({
      claude: { request: claudeRequest },
    } as unknown as ReturnType<typeof desktopApi>);
    vi.mocked(useDisabledLocalSessionProviders).mockReturnValue(new Set());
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

  it("A4 / T8: keeps showing owner lead team when a Worker is selected, with back-to-lead bar and cross-worker switching", () => {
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

    // Back-to-lead bar jumps straight back to lead.
    const backBar = within(drawer).getByRole("button", { name: /发布主控/ });
    expect(backBar).toHaveTextContent(workerDrawerCopy["zh-CN"].leadTag);
    fireEvent.click(backBar);
    expect(hub.select).toHaveBeenCalledWith(lead.id);

    // Clicking Worker B switches straight to Worker B.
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

  it("A8 / U290 & U294: shows amber pill above 10 workers and disables + at 32-worker cap or paused lead", () => {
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
    const amberBadge = drawer.querySelector("[data-worker-over-threshold='true']")!;
    expect(amberBadge).not.toBeNull();
    expect(amberBadge).toHaveAttribute("title", workerDrawerCopy["zh-CN"].overTenNotice);

    // 32 workers -> + button disabled with solid disabled styling (no opacity-50).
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
    expect(assignBtn).toBeDisabled();
    expect(assignBtn.className).toContain("disabled:opacity-100");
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

    // Running stop button stops without navigating away from lead.
    const stopBtn = within(drawer).getByRole("button", { name: "停止" });
    await user.click(stopBtn);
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

  it("A10 / U273: enforces 100% solid surfaces with zero backdrop-filter and explicit high-contrast rules", () => {
    const css = readFileSync(join(here, "worker-drawer.css"), "utf8");
    expect(css).not.toMatch(/backdrop-filter/i);
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain("--worker-drawer-bg");
    expect(css).toContain("--worker-drawer-disabled-fg");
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
    "renders localized drawer titles and over-10 U290 notice without trailing period in %s",
    (locale) => {
      initializeI18n(locale);
      const copy = workerDrawerCopy[locale];
      expect(copy.overTenNotice).not.toMatch(/[。.!！]$/);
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
      expect(within(drawer).getByRole("button", { name: copy.title(11) })).toBeVisible();
      expect(within(drawer).getByText(copy.titlePrefix)).toBeVisible();
      expect(drawer.querySelector('[data-worker-over-threshold="true"]')).toHaveAttribute(
        "title",
        copy.overTenNotice,
      );
    },
  );
});
