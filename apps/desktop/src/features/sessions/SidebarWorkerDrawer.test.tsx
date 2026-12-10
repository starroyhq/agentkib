// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_AGENT_MAX_WORKERS } from "@agentkib/runtime-protocol";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { desktopApi } from "@/core/desktop";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { useDesktopNewSessionAccess } from "./new-session/desktop-new-session-access";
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

    // Lead row in upper list removes count pill & inner spinner; merges team activity into the single trailing slot.
    expect(upperTree.querySelector("[data-lead-worker-count]")).toBeNull();
    expect(upperTree.querySelector("[data-lead-worker-activity]")).toBeNull();
    expect(
      upperTree
        .querySelector('[data-directory-anchor="session:lead-1"]')
        ?.querySelector('[data-status-tone="waiting"]'),
    ).not.toBeNull();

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

  it("A8 / U290 & U294: shows amber pill above 10 workers, exposes keyboard-focus hint, keeps + openable at 32-worker cap and when paused, and disables + when provider is disabled", async () => {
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
    const amberBadge = drawer.querySelector("[data-worker-over-threshold='true']")!;
    expect(amberBadge).not.toBeNull();
    expect(amberBadge).toHaveAttribute("title", workerDrawerCopy["zh-CN"].overTenNotice);

    // Keyboard focus on drawer entry exposes the same U290 notice via accessible description & visible banner.
    const toggleBtn = within(drawer).getByRole("button", { name: /Worker \(11\)/ });
    fireEvent.focus(toggleBtn);
    expect(toggleBtn).toHaveAccessibleDescription(workerDrawerCopy["zh-CN"].overTenNotice);
    expect(drawer.querySelector("[data-worker-over-ten-notice]")).toHaveTextContent(
      workerDrawerCopy["zh-CN"].overTenNotice,
    );
    fireEvent.blur(toggleBtn);
    expect(drawer.querySelector("[data-worker-over-ten-notice]")).toBeNull();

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
    let resolveLeadStatus!: (value: unknown) => void;
    const leadStatusPromise = new Promise((resolve) => {
      resolveLeadStatus = resolve;
    });
    claudeRequest.mockImplementation((params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return leadStatusPromise;
      }
      return Promise.resolve({ ok: true });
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

    // Enrich via lead-status without new backend fields; Scheme A keeps unique custom title clean
    // (no inline blue role pill) while full role details live in hover card / role dialog.
    expect(claudeRequest).toHaveBeenCalledWith({
      operation: "lead-status",
      sessionId: lead.id,
    });
    await act(async () => {
      resolveLeadStatus({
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
      });
      await Promise.resolve();
    });
    expect(drawer.querySelector("[data-worker-role-chip]")).toBeNull();
    expect(drawer.querySelector("[data-worker-role]")).toBeNull();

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

    // Sidebar cleanup §5: header summaries & red stop hover contrast across Light, Dark, HC Light, HC Dark.
    expect(
      hexContrast(light["--worker-drawer-summary-muted-fg"]!, light["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(light["--worker-drawer-summary-amber-fg"]!, light["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(dark["--worker-drawer-summary-muted-fg"]!, dark["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(dark["--worker-drawer-summary-amber-fg"]!, dark["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(hcLight["--worker-drawer-summary-muted-fg"]!, hcLight["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(hcLight["--worker-drawer-summary-amber-fg"]!, hcLight["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(hcDark["--worker-drawer-summary-muted-fg"]!, hcDark["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(hcDark["--worker-drawer-summary-amber-fg"]!, hcDark["--worker-drawer-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(light["--worker-drawer-stop-hover-fg"]!, light["--worker-drawer-stop-hover-bg"]!),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      hexContrast(dark["--worker-drawer-stop-hover-fg"]!, dark["--worker-drawer-stop-hover-bg"]!),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(
        hcLight["--worker-drawer-stop-hover-fg"]!,
        hcLight["--worker-drawer-stop-hover-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);
    expect(
      hexContrast(
        hcDark["--worker-drawer-stop-hover-fg"]!,
        hcDark["--worker-drawer-stop-hover-bg"]!,
      ),
    ).toBeGreaterThanOrEqual(7);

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

  it("sidebar cleanup ①: removes lead count pill and merges Lead + Team into one trailing slot without duplicate spinners", () => {
    const lead = makeSession({
      id: "lead-merge",
      agent: "claude-code",
      title: "发布总控",
      orchestration: { role: "lead", workers: 2, paused: false },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const workerRunning = makeSession({
      id: "w-run",
      agent: "codex",
      title: "架构设计",
      orchestration: { role: "worker", leadId: lead.id, name: "arch" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const workerIdle = makeSession({
      id: "w-idle",
      agent: "codex",
      title: "桌面前端",
      orchestration: { role: "worker", leadId: lead.id, name: "fe" },
    });
    hub.sessions = [lead, workerRunning, workerIdle];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    // No count capsule or embedded spinner in upper tree.
    expect(upperTree.querySelector("[data-lead-worker-count]")).toBeNull();
    expect(upperTree.querySelector("[data-lead-worker-activity]")).toBeNull();
    // Lead running + Worker running -> strictly ONE visible spinner in the lead trailing slot.
    const leadRow = upperTree.querySelector<HTMLElement>(
      '[data-directory-anchor="session:lead-merge"]',
    )!;
    expect(leadRow.querySelectorAll(".session-directory-indicator .animate-spin")).toHaveLength(1);

    // Worker waiting outranks Lead running -> single amber dot, zero visible spinners on lead row.
    hub.sessions = [
      lead,
      workerRunning,
      {
        ...workerIdle,
        continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
      },
    ];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const updatedLeadRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:lead-merge"]',
    )!;
    expect(
      updatedLeadRow.querySelectorAll(".session-directory-indicator .animate-spin"),
    ).toHaveLength(0);
    expect(
      updatedLeadRow.querySelector('.session-directory-indicator [data-status-tone="waiting"]'),
    ).not.toBeNull();
  });

  it("sidebar cleanup ②: keeps Worker (x) header summary identical across collapsed/expanded without spinners, supports 4 locales and right-click context menu", async () => {
    const lead = makeSession({
      id: "lead-summary",
      agent: "claude-code",
      title: "发布总控",
      orchestration: { role: "lead", workers: 3, paused: false },
    });
    const wRun1 = makeSession({
      id: "w-r1",
      title: "架构设计",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const wRun2 = makeSession({
      id: "w-r2",
      title: "桌面前端",
      orchestration: { role: "worker", leadId: lead.id, name: "w2" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const wWait = makeSession({
      id: "w-w1",
      title: "代码审查",
      orchestration: { role: "worker", leadId: lead.id, name: "w3" },
      continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
    });
    hub.sessions = [lead, wRun1, wRun2, wWait];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const summaryCollapsed = drawer.querySelector<HTMLElement>("[data-worker-drawer-summary]")!;
    expect(summaryCollapsed).not.toBeNull();
    // Header summary never draws a spinner; amber waiting comes before running.
    expect(summaryCollapsed.querySelector(".animate-spin")).toBeNull();
    expect(summaryCollapsed).toHaveTextContent("1 待处理 · 2 运行");
    expect(summaryCollapsed.querySelector(".worker-drawer-summary-running-tail")).not.toBeNull();

    // Expanding keeps the exact same header summary structure.
    fireEvent.click(within(drawer).getByRole("button", { name: /Worker \(3\)/ }));
    const summaryExpanded = drawer.querySelector<HTMLElement>("[data-worker-drawer-summary]")!;
    expect(summaryExpanded).not.toBeNull();
    expect(summaryExpanded.querySelector(".animate-spin")).toBeNull();
    expect(summaryExpanded).toHaveTextContent("1 待处理 · 2 运行");

    // Right-clicking drawer header exposes Assign & Settings menu items.
    const header = drawer.querySelector<HTMLElement>(".worker-drawer-header")!;
    await act(async () => {
      fireEvent.contextMenu(header);
      await Promise.resolve();
    });
    expect(
      screen.getByRole("menuitem", { name: workerDrawerCopy["zh-CN"].assignLabel }),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: workerDrawerCopy["zh-CN"].settingsLabel }),
    ).toBeVisible();

    // Running only -> "1 运行中" (never bare "1").
    hub.sessions = [lead, wRun1];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 运行中");

    // All idle -> completely blank right side (never "0 运行中").
    hub.sessions = [
      lead,
      { ...wRun1, continuation: { status: "idle", executionLocation: "agentkib" } },
    ];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toBeNull();
  });

  it("sidebar cleanup ③ & ④: drops blue role pills, applies Scheme A + containment dedupe, swaps status with actions in-place, and satisfies §5 CSS a11y/contrast/motion rules", async () => {
    const lead = makeSession({
      id: "lead-roles",
      agent: "claude-code",
      title: "发布总控",
      orchestration: { role: "lead", workers: 5, paused: false },
    });
    const wArch = makeSession({
      id: "w-arch",
      title: "架构设计",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const wUnique = makeSession({
      id: "w-unique",
      title: "修复登录鉴权超时问题",
      orchestration: { role: "worker", leadId: lead.id, name: "w2" },
    });
    const wUntitled = makeSession({
      id: "w-untitled",
      title: "",
      orchestration: { role: "worker", leadId: lead.id, name: "w3" },
    });
    const wDup1 = makeSession({
      id: "w-dup-1",
      title: "代码审查",
      orchestration: { role: "worker", leadId: lead.id, name: "w4" },
    });
    const wDup2 = makeSession({
      id: "w-dup-2",
      title: "代码审查",
      orchestration: { role: "worker", leadId: lead.id, name: "w5" },
    });
    let resolveRoleStatus!: (value: unknown) => void;
    const roleStatusPromise = new Promise((resolve) => {
      resolveRoleStatus = resolve;
    });
    claudeRequest.mockImplementation((params: Record<string, unknown>) => {
      if (params.operation === "lead-status") return roleStatusPromise;
      return Promise.resolve({ lead: null });
    });
    hub.sessions = [lead, wArch, wUnique, wUntitled, wDup1, wDup2];
    hub.selected = wArch;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    // Settle lead-status explicitly without DOM polling.
    await act(async () => {
      resolveRoleStatus({
        lead: {
          sessionId: lead.id,
          workers: [
            {
              sessionId: wArch.id,
              name: "w1",
              status: "running",
              stopEnabled: true,
              role: { label: "架构", description: "协议边界评审" },
            },
            {
              sessionId: wUnique.id,
              name: "w2",
              status: "idle",
              role: { label: "前端", description: "桌面交互" },
            },
            {
              sessionId: wUntitled.id,
              name: "w3",
              status: "idle",
              role: { label: "测试", description: "端到端回归" },
            },
            {
              sessionId: wDup1.id,
              name: "w4",
              status: "awaiting-approval",
              role: { label: "主审" },
            },
            { sessionId: wDup2.id, name: "w5", status: "idle", role: { label: "复审" } },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(within(drawer).getByText(/· 测试/)).toBeVisible();

    // Zero blue role pills anywhere.
    expect(drawer.querySelector("[data-worker-role-chip]")).toBeNull();
    expect(drawer.querySelector(".worker-drawer-role-chip")).toBeNull();

    // Scheme A + containment dedupe:
    // - 架构设计 (role 架构 contained) -> no inline role
    const archRow = drawer.querySelector<HTMLElement>(`[data-worker-row="${wArch.id}"]`)!;
    expect(archRow.querySelector("[data-worker-role]")).toBeNull();
    // - 修复登录鉴权超时问题 (unique custom title, role 前端) -> Scheme A omits inline role
    const uniqueRow = drawer.querySelector<HTMLElement>(`[data-worker-row="${wUnique.id}"]`)!;
    expect(uniqueRow.querySelector("[data-worker-role]")).toBeNull();
    // - 未命名会话 (untitled, role 测试) -> inline muted · 测试
    const untitledRow = drawer.querySelector<HTMLElement>(`[data-worker-row="${wUntitled.id}"]`)!;
    expect(untitledRow.querySelector("[data-worker-role]")).toHaveTextContent("· 测试");
    // - 代码审查 × 2 (duplicate title, distinct roles 主审 / 复审) -> inline disambiguation
    const dup1Row = drawer.querySelector<HTMLElement>(`[data-worker-row="${wDup1.id}"]`)!;
    const dup2Row = drawer.querySelector<HTMLElement>(`[data-worker-row="${wDup2.id}"]`)!;
    expect(dup1Row.querySelector("[data-worker-role]")).toHaveTextContent("· 主审");
    expect(dup2Row.querySelector("[data-worker-role]")).toHaveTextContent("· 复审");

    // Selected running Worker row separates status indicator and hover actions into overlay slots
    // so spinner and stop button never display side-by-side.
    expect(archRow).toHaveAttribute("data-active", "true");
    expect(archRow.querySelector(".worker-drawer-row-indicator")).not.toBeNull();
    expect(archRow.querySelector(".worker-drawer-row-actions")).not.toBeNull();

    // Verify CSS rules for hover-swap, :focus-within, @media (hover: none), reduced-motion,
    // <250px container query, and §5 contrast tokens.
    const css = readFileSync(join(here, "worker-drawer.css"), "utf8");
    expect(css).not.toContain(".worker-drawer-lead-count");
    expect(css).not.toContain(".worker-drawer-role-chip");
    expect(css).toContain("@container worker-drawer (max-width: 249px)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (hover: none)");
    expect(css).toContain(":focus-within");
    expect(css).toContain("--worker-drawer-summary-muted-fg");
    expect(css).toContain("--worker-drawer-summary-amber-fg");
    expect(css).toContain("--worker-drawer-stop-hover-fg");
    expect(css).toContain(".worker-drawer-row:not(:has(:focus-visible)) .worker-drawer-stop-btn");
    expect(css).not.toContain(
      '.worker-drawer-row[data-active="true"]:not(:focus-within) .worker-drawer-stop-btn',
    );
  });

  it("sidebar cleanup ① review: does not let stale cached lead-status override newer catalog approval after collapsing the drawer", async () => {
    const lead = makeSession({
      id: "lead-fresh",
      agent: "claude-code",
      title: "主控新鲜度",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-fresh",
      agent: "codex",
      title: "后台任务",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    let resolveLeadStatus!: (value: unknown) => void;
    const leadStatusPromise = new Promise((resolve) => {
      resolveLeadStatus = resolve;
    });
    claudeRequest.mockImplementation((params: Record<string, unknown>) => {
      if (params.operation === "lead-status") return leadStatusPromise;
      return Promise.resolve({ ok: true });
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    await act(async () => {
      resolveLeadStatus({
        lead: {
          sessionId: lead.id,
          workers: [{ sessionId: worker.id, name: "w1", status: "running", stopEnabled: true }],
        },
      });
      await Promise.resolve();
    });

    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 运行中");

    // Collapse drawer -> detail fetching stops; catalog then receives awaiting-approval.
    fireEvent.click(within(drawer).getByRole("button", { name: /Worker \(1\)/ }));
    hub.sessions = [
      lead,
      {
        ...worker,
        continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
      },
    ];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );

    const leadRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:lead-fresh"]',
    )!;
    expect(
      leadRow.querySelector('.session-directory-indicator [data-status-tone="waiting"]'),
    ).not.toBeNull();
    expect(leadRow.querySelectorAll(".session-directory-indicator .animate-spin")).toHaveLength(0);
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 待处理");
  });

  it("sidebar cleanup ② review: exposes merged lead waiting and offline/failed error states in the row button accessible name while preserving unread info", () => {
    const unreadState = {
      source: "agentkib" as const,
      status: "unread" as const,
      freshness: "current" as const,
      version: "1",
      firstUnread: { type: "result" as const, resultId: "r1", turnId: "t1" },
      latestResult: {
        id: "r1",
        turnId: "t1",
        itemId: null,
        outcome: "completed" as const,
        completedAt: "2026-12-10T10:00:00.000Z",
      },
    };
    const lead = makeSession({
      id: "lead-a11y",
      agent: "claude-code",
      title: "Lead A11y",
      orchestration: { role: "lead", workers: 1, paused: false },
      continuation: { status: "running", executionLocation: "agentkib" },
      readState: unreadState,
    });
    const workerWaiting = makeSession({
      id: "w-a11y",
      agent: "codex",
      title: "Waiting Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
    });
    const offlineRemote = makeSession({
      id: "remote-a11y",
      agent: "codex",
      title: "Remote Offline",
      remote: {
        host_id: "h1",
        host_name: "Peer",
        original_id: "orig",
        online: false,
        last_synced_at: "",
      },
      readState: unreadState,
    });
    const failedSession = makeSession({
      id: "failed-a11y",
      agent: "codex",
      title: "Failed Task",
      continuation: { status: "failed", executionLocation: "agentkib" },
    });
    hub.sessions = [lead, workerWaiting, offlineRemote, failedSession];
    hub.selected = lead;

    const { container } = renderDirectory();

    const leadRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:lead-a11y"]',
    )!;
    expect(
      leadRow.querySelector('.session-directory-indicator [data-status-tone="waiting"]'),
    ).not.toBeNull();
    expect(leadRow.querySelector(".session-directory-indicator")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    const leadBtn = within(leadRow).getByRole("button", { name: /Lead A11y/ });
    expect(leadBtn).toHaveAccessibleName(expect.stringContaining("1 待处理"));
    expect(leadBtn).toHaveAccessibleName(expect.stringContaining("未读"));
    expect(leadBtn.textContent).not.toContain("在 AgentKib 中运行");

    const offlineRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:remote-a11y"]',
    )!;
    expect(
      offlineRow.querySelector('.session-directory-indicator [data-status-tone="error"]'),
    ).not.toBeNull();
    const offlineBtn = within(offlineRow).getByRole("button", { name: /Remote Offline/ });
    expect(offlineBtn).toHaveAccessibleName(expect.stringContaining("离线"));
    expect(offlineBtn).toHaveAccessibleName(expect.stringContaining("未读"));

    const failedRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:failed-a11y"]',
    )!;
    expect(
      failedRow.querySelector('.session-directory-indicator [data-status-tone="error"]'),
    ).not.toBeNull();
    const failedBtn = within(failedRow).getByRole("button", { name: /Failed Task/ });
    expect(failedBtn).toHaveAccessibleName(expect.stringContaining("失败"));
  });

  it("sidebar cleanup r2 ①: retains still-valid unavailable detail after collapsing drawer when catalog is unchanged, and recomputes once catalog updates", async () => {
    const lead = makeSession({
      id: "lead-r2-collapse",
      agent: "claude-code",
      title: "收起保鲜主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-r2-collapse",
      agent: "codex",
      title: "失联 Worker",
      updated_at: "2026-12-10T10:00:00.000Z",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    let resolveLeadStatus!: (value: unknown) => void;
    const leadStatusPromise = new Promise((resolve) => {
      resolveLeadStatus = resolve;
    });
    claudeRequest.mockImplementation((params: Record<string, unknown>) => {
      if (params.operation === "lead-status") return leadStatusPromise;
      return Promise.resolve({ ok: true });
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    await act(async () => {
      resolveLeadStatus({
        lead: {
          sessionId: lead.id,
          workers: [
            {
              sessionId: worker.id,
              name: "w1",
              status: "unavailable",
              stopEnabled: false,
              eligibility: {
                executionSide: "agentkib",
                actions: { stop: false },
                availability: { available: false, reason: "worker-terminal-disconnected" },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });

    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const leadRow = container.querySelector<HTMLElement>(
      '[data-directory-anchor="session:lead-r2-collapse"]',
    )!;
    expect(
      leadRow.querySelector('.session-directory-indicator [data-status-tone="waiting"]'),
    ).not.toBeNull();
    expect(leadRow.querySelectorAll(".session-directory-indicator .animate-spin")).toHaveLength(0);
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 待处理");

    // Collapse drawer without any catalog change -> cached detail stays valid (no regression to running spinner).
    fireEvent.click(within(drawer).getByRole("button", { name: /Worker \(1\)/ }));
    expect(
      leadRow.querySelector('.session-directory-indicator [data-status-tone="waiting"]'),
    ).not.toBeNull();
    expect(leadRow.querySelectorAll(".session-directory-indicator .animate-spin")).toHaveLength(0);
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 待处理");

    // Once catalog updates (worker recovers with fresh timestamp & running status), recompute from catalog.
    hub.sessions = [
      lead,
      {
        ...worker,
        updated_at: "2026-12-10T10:05:00.000Z",
        continuation: { status: "running", executionLocation: "agentkib" },
      },
    ];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(
      leadRow.querySelector('.session-directory-indicator [data-status-tone="running"]'),
    ).not.toBeNull();
    expect(drawer.querySelector("[data-worker-drawer-summary]")).toHaveTextContent("1 运行中");
  });

  it("sidebar cleanup r2 ②: keeps host-disabled Stop hidden during in-flight lead-status refetch and reveals it only after affirmative capability arrives", async () => {
    const lead = makeSession({
      id: "lead-r2-stop",
      agent: "claude-code",
      title: "停止能力主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-r2-stop",
      agent: "codex",
      title: "只读运行中 Worker",
      updated_at: "2026-12-10T10:00:00.000Z",
      orchestration: { role: "worker", leadId: lead.id, name: "w1" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const resolvers: Array<(value: unknown) => void> = [];
    claudeRequest.mockImplementation((params: Record<string, unknown>) => {
      if (params.operation === "lead-status") {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve({ ok: true });
    });
    hub.sessions = [lead, worker];
    hub.selected = lead;
    useSessionViewStore.setState({ workerDrawerOpen: true });

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    // Before first lead-status resolves -> Stop stays hidden until host affirms capability.
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(drawer).queryByRole("button", { name: "停止" })).toBeNull();
    expect(resolvers).toHaveLength(1);

    // First lead-status explicitly forbids Stop.
    await act(async () => {
      resolvers[0]({
        lead: {
          sessionId: lead.id,
          workers: [
            {
              sessionId: worker.id,
              name: "w1",
              status: "running",
              stopEnabled: false,
              eligibility: {
                executionSide: "external",
                actions: { stop: false },
                availability: { available: true },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(within(drawer).queryByRole("button", { name: "停止" })).toBeNull();

    // Catalog bumps updated_at while drawer stays open -> triggers second lead-status (kept pending).
    hub.sessions = [lead, { ...worker, updated_at: "2026-12-10T10:01:00.000Z" }];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(2);

    // During in-flight refetch, neither inline Stop nor row menu Stop may appear.
    expect(within(drawer).queryByRole("button", { name: "停止" })).toBeNull();
    const moreBtn = within(drawer).getByRole("button", {
      name: workerDrawerCopy["zh-CN"].workerMenuLabel(worker.title!),
    });
    await act(async () => {
      fireEvent.click(moreBtn);
      await Promise.resolve();
    });
    expect(screen.queryByRole("menuitem", { name: "停止" })).toBeNull();
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
      await Promise.resolve();
    });

    // Once second lead-status affirms stop capability, Stop becomes available.
    await act(async () => {
      resolvers[1]({
        lead: {
          sessionId: lead.id,
          workers: [
            {
              sessionId: worker.id,
              name: "w1",
              status: "running",
              stopEnabled: true,
              eligibility: {
                executionSide: "agentkib",
                actions: { stop: true },
                availability: { available: true },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(within(drawer).getByRole("button", { name: "停止" })).toBeEnabled();
  });
});
