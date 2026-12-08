// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { homeSessionCopy } from "@agentkib/session-ui";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, QuotaSnapshot } from "@/core/types";
import type { PopoverMaterial } from "../../../electron/api";
import type { WebAdminStatus } from "../../../electron/main/web/service";
import { MenuBarPopover } from "./MenuBarPopover";

const state = vi.hoisted(() => ({
  indexEnabled: true,
  material: "vibrancy" as PopoverMaterial,
  sessions: [] as ConversationSessionSummary[],
  snapshot: undefined as QuotaSnapshot | undefined,
  remote: undefined as WebAdminStatus | undefined,
}));

vi.mock("./use-popover", () => ({
  usePopoverOpen: () => ({ open: true, opened: 1 }),
  usePopoverRuntime: () => ({ session_index_enabled: state.indexEnabled }),
  usePopoverMaterial: () => state.material,
  usePopoverHeight: () => undefined,
}));
vi.mock("@/core/conversation-bridge", async (original) => ({
  ...(await original<typeof import("@/core/conversation-bridge")>()),
  hasDesktopConversation: () => true,
}));
vi.mock("@/features/sessions/conversation-catalog", () => ({
  useConversationCatalog: () => ({
    sessions: state.sessions,
    usable: true,
    ready: true,
    refreshing: false,
    accessDenied: false,
  }),
}));
vi.mock("@/features/home/home-replies", () => ({
  useHomeReplies: () => ({
    client: {},
    unconfirmed: new Set(),
    answered: new Set(),
    reply: vi.fn(),
    stop: vi.fn(),
    markAnswered: vi.fn(),
  }),
}));
vi.mock("@/features/home/home-query", () => ({
  homeKeys: { workspaces: () => ["w"], remoteStatus: () => ["r"] },
  useHomeWorkspaces: () => ({
    data: [{ id: "workspace", name: "northstar-api", path: "/work/northstar-api" }],
  }),
  useHomeRemoteStatus: () => ({ data: state.remote }),
}));
vi.mock("@/features/quota/quota-query", () => ({
  DEFAULT_QUOTA_PREFERENCES: { hidden_providers: [], hidden_windows: [] },
  useQuotaSnapshot: () => ({ data: state.snapshot }),
  useQuotaPreferences: () => ({ data: undefined }),
  useQuotaRefreshJob: () => ({ data: undefined }),
  useQuotaRefreshMutation: () => ({ isPending: false, mutateAsync: vi.fn(async () => undefined) }),
  useQuotaQueryEvents: () => undefined,
}));

const shell = { openMain: vi.fn(async () => undefined), quit: vi.fn(), hideWindow: vi.fn() };

function renderPopover() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MenuBarPopover />
    </QueryClientProvider>,
  );
}

function remoteStatus(
  relay: Partial<NonNullable<WebAdminStatus["config"]["relay"]>> | undefined,
  phase?: string,
) {
  return {
    running: true,
    localUrl: "http://127.0.0.1:1430",
    experimentalAvailable: true,
    pending: [],
    devices: [{ id: "phone", name: "iPhone", send: true, approve: true, createdAt: 1 }],
    config: {
      relay: relay ? { enabled: true, brokerUrl: "https://relay.example", ...relay } : undefined,
    },
    relay: phase ? { phase } : undefined,
  } as unknown as WebAdminStatus;
}

const home = homeSessionCopy("en-US");

describe("menu bar popover", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    state.indexEnabled = true;
    state.material = "vibrancy";
    state.sessions = [];
    state.snapshot = undefined;
    state.remote = undefined;
    for (const fn of Object.values(shell)) fn.mockClear();
    Object.assign(window.agentkibDesktop as object, { shell });
  });
  afterEach(cleanup);

  it("shows only All clear in empty state without hint copy or inline composer, with Open and + New in footer", () => {
    renderPopover();
    expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument();
    expect(screen.queryByText(home.allClearHint)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: tr("menubar.openApp") }));
    expect(shell.openMain).toHaveBeenCalledWith(undefined);

    fireEvent.click(screen.getByRole("button", { name: tr("menubar.new") }));
    expect(shell.openMain).toHaveBeenLastCalledWith({ page: "home", configure_popover: false });
  });

  it("treats only ordinary completed workers as All clear", () => {
    state.sessions = [
      {
        id: "worker-done",
        workspace_id: "workspace",
        agent: "codex",
        title: "Quiet worker",
        updated_at: "2026-11-11T10:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        orchestration: { role: "worker", leadId: "lead-1", name: "api" },
        readState: {
          source: "agentkib",
          status: "unread",
          freshness: "current",
          version: "1",
          firstUnread: { type: "result", resultId: "r", turnId: "t" },
          latestResult: {
            id: "r",
            turnId: "t",
            itemId: null,
            outcome: "completed",
            completedAt: null,
          },
        },
      },
    ];
    renderPopover();
    expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument();
  });

  it("shows concise index-off copy, disables + New, and opens home from footer Open AgentKib", () => {
    state.indexEnabled = false;
    renderPopover();
    expect(screen.getByText(tr("menubar.indexOff"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: tr("menubar.new") })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: tr("menubar.openApp") }));
    expect(shell.openMain).toHaveBeenCalledWith({ page: "home", configure_popover: false });
  });

  it("shows remaining percentages using shared quotaSeverity thresholds and opens window details on click", () => {
    state.snapshot = {
      schema_version: 1,
      backend: "codexbar",
      generated_at: "2026-11-11T10:00:00.000Z",
      fetched_at: "2026-11-11T09:58:00.000Z",
      stale_after_seconds: 3_600,
      freshness: "fresh",
      providers: [
        {
          id: "codex",
          name: "Codex",
          enabled: true,
          accounts: [],
          windows: [
            { kind: "session", label: "", used_percent: 82, remaining_percent: 18 },
            { kind: "weekly", label: "", used_percent: 29, remaining_percent: 71 },
          ],
        },
        {
          id: "claude",
          name: "Claude Code",
          enabled: true,
          accounts: [],
          windows: [{ kind: "session", label: "", used_percent: 92, remaining_percent: 8 }],
        },
        {
          id: "cursor",
          name: "Cursor",
          enabled: true,
          accounts: [],
          windows: [{ kind: "session", label: "", used_percent: 100, remaining_percent: 0 }],
        },
      ],
    } as unknown as QuotaSnapshot;
    renderPopover();

    // 0% (exhausted) keeps the solid red danger capsule without double-coloring the digits.
    const cursorPill = screen.getByRole("button", { name: "Cursor, 0% left" });
    expect(cursorPill).toHaveTextContent("0%");
    expect(cursorPill).toHaveClass("menubar-pill-danger");
    expect(within(cursorPill).getByText("0%")).not.toHaveClass("text-[var(--mb-danger)]");

    // 1–10% (danger, not exhausted) uses neutral capsule with red ring and red digits.
    const claudePill = screen.getByRole("button", { name: "Claude Code, 8% left" });
    expect(claudePill).toHaveTextContent("8%");
    expect(claudePill).not.toHaveClass("menubar-pill-danger");
    expect(claudePill).not.toHaveClass("menubar-pill-warning");
    expect(within(claudePill).getByText("8%")).toHaveClass("text-[var(--mb-danger)]");
    expect(claudePill.querySelectorAll("circle")[1]).toHaveClass("text-[var(--mb-danger)]");

    // 11–20% warning keeps neutral capsule background with amber digits (Frame 01).
    const codexPill = screen.getByRole("button", { name: "Codex, 18% left" });
    expect(codexPill).toHaveTextContent("18%");
    expect(codexPill).not.toHaveClass("menubar-pill-warning");
    expect(codexPill).not.toHaveClass("menubar-pill-danger");
    expect(within(codexPill).getByText("18%")).toHaveClass("text-[var(--mb-waiting)]");

    fireEvent.click(codexPill);
    expect(screen.getByRole("region", { name: "Codex" })).toHaveTextContent("5-hour window");
    expect(screen.getByRole("region", { name: "Codex" })).toHaveTextContent("71% remaining");
    fireEvent.click(screen.getByRole("button", { name: tr("menubar.openQuota") }));
    expect(shell.openMain).toHaveBeenCalledWith({
      page: "quota",
      provider: "codex",
      configure_popover: false,
    });
  });

  it("leaves an exhausted Claude source red and stale while the aggregate snapshot is fresh", () => {
    const at = new Date().toISOString();
    state.snapshot = {
      schema_version: 1,
      backend: "codex-bar-cli",
      generated_at: at,
      fetched_at: at,
      stale_after_seconds: 300,
      freshness: "fresh",
      providers: [
        {
          id: "claude-code",
          name: "Claude Code",
          enabled: true,
          updated_at: "2026-11-11T09:00:00Z",
          refresh_state: "failed",
          accounts: [],
          windows: [
            {
              kind: "session",
              label: "Session",
              used_percent: 104,
              remaining_percent: 0,
              usage_known: true,
            },
          ],
        },
      ],
    };
    renderPopover();
    const ring = screen.getByRole("button", { name: "Claude Code, 0% left" });
    expect(ring).toHaveClass("menubar-pill-danger");
    fireEvent.click(ring);
    const panel = screen.getByRole("region", { name: "Claude Code" });
    expect(panel).toHaveTextContent("0% remaining · Stale data");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
  });

  it("treats rounded 0% remaining quota as exhausted", () => {
    state.snapshot = {
      schema_version: 1,
      backend: "codexbar",
      generated_at: "2026-11-11T10:00:00.000Z",
      fetched_at: "2026-11-11T09:58:00.000Z",
      stale_after_seconds: 3_600,
      freshness: "fresh",
      providers: [
        {
          id: "claude",
          name: "Claude Code",
          enabled: true,
          accounts: [],
          windows: [{ kind: "session", label: "", used_percent: 99.6, remaining_percent: 0.4 }],
        },
      ],
    } as unknown as QuotaSnapshot;
    renderPopover();

    const pill = screen.getByRole("button", { name: "Claude Code, 0% left" });
    expect(pill).toHaveTextContent("0%");
    expect(pill).toHaveClass("menubar-pill-danger");
    expect(within(pill).getByText("0%")).not.toHaveClass("text-[var(--mb-danger)]");
  });

  it("tucks settings, remote access switch, and quit inside the top-right overflow menu", () => {
    state.remote = remoteStatus({}, "offline");
    renderPopover();

    // Header shows interrupted remote pill directly without opening overflow menu.
    const remotePill = screen.getByRole("button", { name: /Remote access/ });
    expect(remotePill).toHaveTextContent(tr("menubar.remoteInterrupted"));
    expect(remotePill).toHaveClass("menubar-pill-warning");

    // Settings and Quit are not exposed outside the overflow menu.
    expect(
      screen.queryByRole("menuitem", { name: tr("menubar.settings") }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: tr("menubar.quit") })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: tr("common.moreActions") }));
    const menu = screen.getByRole("menu", { name: tr("common.moreActions") });
    expect(within(menu).getByRole("switch", { name: tr("menubar.remote") })).toBeChecked();

    fireEvent.click(within(menu).getByRole("menuitem", { name: tr("menubar.settings") }));
    expect(shell.openMain).toHaveBeenCalledWith({
      page: "settings",
      settings_section: "general",
      configure_popover: false,
    });

    fireEvent.click(screen.getByRole("button", { name: tr("common.moreActions") }));
    fireEvent.click(screen.getByRole("menuitem", { name: tr("menubar.quit") }));
    expect(shell.quit).toHaveBeenCalledOnce();
  });

  it("closes overlays before hiding the popover on Escape", () => {
    state.snapshot = {
      schema_version: 1,
      backend: "codexbar",
      generated_at: "2026-11-11T10:00:00.000Z",
      fetched_at: "2026-11-11T09:58:00.000Z",
      stale_after_seconds: 3_600,
      freshness: "fresh",
      providers: [
        {
          id: "codex",
          name: "Codex",
          enabled: true,
          accounts: [],
          windows: [{ kind: "session", label: "", used_percent: 26, remaining_percent: 74 }],
        },
      ],
    } as unknown as QuotaSnapshot;
    renderPopover();

    // First Escape closes overflow menu without hiding popover.
    fireEvent.click(screen.getByRole("button", { name: tr("common.moreActions") }));
    expect(screen.getByRole("menu", { name: tr("common.moreActions") })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(shell.hideWindow).not.toHaveBeenCalled();

    // Next Escape closes expanded quota panel without hiding popover.
    fireEvent.click(screen.getByRole("button", { name: "Codex, 74% left" }));
    expect(screen.getByRole("region", { name: "Codex" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Codex" })).not.toBeInTheDocument();
    expect(shell.hideWindow).not.toHaveBeenCalled();

    // Final Escape hides the popover window.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(shell.hideWindow).toHaveBeenCalledOnce();
  });

  it("applies solid high-contrast material attribute when reduced transparency fallback is active", () => {
    state.material = "solid";
    renderPopover();
    expect(screen.getByRole("main")).toHaveAttribute("data-material", "solid");
  });
});
