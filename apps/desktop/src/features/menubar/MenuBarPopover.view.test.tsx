// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  homeSessionCopy,
  interactionCardCopy,
  userTodoCopy,
  UserTodoProvider,
} from "@agentkib/session-ui";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  WebClient,
  type Access,
  type Approval,
  type ConversationTaskSummary,
  type Live,
  type UserTodoEntry,
  type UserTodoMutationRequest,
} from "@agentkib/web-client";
import { initializeI18n, tr } from "@/core/i18n";
import { deferred } from "@/test/deferred";
import type { ConversationSessionSummary, QuotaSnapshot } from "@/core/types";
import type { PopoverMaterial } from "../../../electron/api";
import type { WebAdminStatus } from "../../../electron/main/web/service";
import { MenuBarPopover } from "./MenuBarPopover";

const state = vi.hoisted(() => ({
  runtime: true,
  indexEnabled: true,
  usable: true,
  refreshing: false,
  error: undefined as unknown,
  material: "vibrancy" as PopoverMaterial,
  sessions: [] as ConversationSessionSummary[],
  snapshot: undefined as QuotaSnapshot | undefined,
  remote: undefined as WebAdminStatus | undefined,
  approvalsBySession: new Map<string, Approval[]>(),
  answered: new Set<string>(),
  onAnswerChange: undefined as (() => void) | undefined,
}));

vi.mock("./use-popover", () => ({
  usePopoverOpen: () => ({ open: true, opened: 1 }),
  usePopoverRuntime: () =>
    state.runtime ? { session_index_enabled: state.indexEnabled } : undefined,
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
    usable: state.usable,
    ready: state.usable,
    refreshing: state.refreshing,
    error: state.error,
    accessDenied: false,
  }),
}));
vi.mock("@/features/home/home-replies", () => ({
  useHomeReplies: () => ({
    client: {
      live: vi.fn(async (sessionId: string): Promise<Live> => ({
        sessionId,
        status: "waiting-approval",
        revision: 1,
        sendEnabled: false,
        approvals: state.approvalsBySession.get(sessionId) ?? [],
        questions: [],
      })),
    },
    access: {
      status: "approved",
      csrfToken: "csrf",
      bootId: "boot",
      experimentalEnabled: true,
      device: { id: "desktop", name: "Desktop", send: true, approve: true },
    },
    unconfirmed: new Set(),
    answered: new Set(state.answered),
    reply: vi.fn(async (session: { id: string }) => {
      state.approvalsBySession.set(session.id, []);
      return { status: "accepted" as const, requestId: `r-${session.id}` };
    }),
    stop: vi.fn(),
    markAnswered: vi.fn((sessionId: string) => {
      state.answered.add(sessionId);
      state.onAnswerChange?.();
    }),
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
    state.runtime = true;
    state.indexEnabled = true;
    state.usable = true;
    state.refreshing = false;
    state.error = undefined;
    state.material = "vibrancy";
    state.sessions = [];
    state.snapshot = undefined;
    state.remote = undefined;
    state.approvalsBySession.clear();
    state.answered.clear();
    state.onAnswerChange = undefined;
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

const todoCopy = userTodoCopy("en-US");

function todoEntry(extra: Partial<UserTodoEntry> = {}): UserTodoEntry {
  return {
    id: "todo-12",
    workspaceId: "workspace",
    number: 12,
    revision: 1,
    title: "Offline merge strategy",
    kind: "decision",
    body: "Pick how to reconcile conflicting ledger edits.",
    options: [
      { id: "merge", label: "Merge changes", detail: "Keep non-overlapping fields" },
      { id: "local", label: "Keep local" },
    ],
    recommended: { optionId: "merge", reason: "Avoids data loss" },
    urgency: "blocking",
    source: { state: "active", sessionId: "lead-1", turnId: "turn-42" },
    state: "open",
    deferred: false,
    createdAt: "2026-12-06T09:00:00.000Z",
    updatedAt: "2026-12-06T09:00:00.000Z",
    ...extra,
  };
}

function todoProjection(entries: UserTodoEntry[], version = "v1"): ConversationTaskSummary {
  const empty = { entries: [], count: 0 };
  return {
    version,
    coverage: { complete: true, sources: [] },
    groups: {
      pendingApproval: empty,
      pendingAnswer: empty,
      running: empty,
      needsReview: empty,
      failed: empty,
      completed: empty,
    },
    userTodos: {
      entries,
      count: entries.filter((entry) => entry.state === "open" && !entry.deferred).length,
    },
  };
}

function todoAccess(send = true): Access {
  return {
    status: "approved",
    csrfToken: "csrf-fixture",
    taskSummaryVersion: 1,
    protocolVersion: 2,
    device: { id: "desktop", send },
  } as Access;
}

async function renderPopoverWithTodos(
  initialEntries: UserTodoEntry[],
  {
    access = todoAccess(true),
    mutate,
  }: {
    access?: Access;
    mutate?: (request: UserTodoMutationRequest) => Promise<Response>;
  } = {},
) {
  let snapshot = todoProjection(initialEntries, "v1");
  const mutations = vi.fn(
    mutate ??
      (async (request: UserTodoMutationRequest) =>
        Response.json({
          accepted: true,
          todo: { ...initialEntries[0]!, state: "done", revision: request.revision + 1 },
        })),
  );
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(typeof url === "string" ? url : url.toString(), "https://fixture.test");
    if (path.pathname.endsWith("/access")) return Response.json(access);
    if (path.pathname.endsWith("/catalog")) return Response.json({ taskSummary: snapshot });
    if (path.pathname.endsWith("/user-todo") && init?.method === "POST") {
      return mutations(JSON.parse(String(init.body)) as UserTodoMutationRequest);
    }
    throw new Error(`Unexpected route: ${path.pathname}`);
  });
  const client = new WebClient(transport);
  await client.access();
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <UserTodoProvider client={client} access={access}>
        <MenuBarPopover />
      </UserTodoProvider>
    </QueryClientProvider>,
  );
  return {
    mutations,
    rerenderPopover() {
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <UserTodoProvider client={client} access={access}>
            <MenuBarPopover />
          </UserTodoProvider>
        </QueryClientProvider>,
      );
    },
    setEntries(entries: UserTodoEntry[], version: string) {
      snapshot = todoProjection(entries, version);
    },
  };
}

describe("menu bar popover P13 user todos", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    state.runtime = true;
    state.indexEnabled = true;
    state.usable = true;
    state.refreshing = false;
    state.error = undefined;
    state.material = "vibrancy";
    state.sessions = [];
    state.snapshot = undefined;
    state.remote = undefined;
    state.approvalsBySession.clear();
    state.answered.clear();
    state.onAnswerChange = undefined;
    for (const fn of Object.values(shell)) fn.mockClear();
    Object.assign(window.agentkibDesktop as object, { shell });
  });
  afterEach(cleanup);

  it("switches priority group heading dynamically across combined, approval-only, and todo-only states", async () => {
    state.sessions = [
      {
        id: "approval-1",
        workspace_id: "workspace",
        agent: "codex",
        title: "Fix CSV timezone export",
        updated_at: "2026-12-06T09:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        continuation: { status: "awaiting-approval" },
      },
    ];
    await renderPopoverWithTodos([
      todoEntry({
        id: "todo-normal",
        number: 13,
        title: "Review release notes",
        urgency: "normal",
        updatedAt: "2026-12-06T10:00:00.000Z",
      }),
      todoEntry({
        id: "todo-blocking",
        number: 12,
        title: "Offline merge strategy",
        urgency: "blocking",
        updatedAt: "2026-12-06T09:00:00.000Z",
      }),
      todoEntry({
        id: "todo-deferred",
        number: 14,
        title: "Deferred cleanup",
        deferred: true,
      }),
    ]);

    const prioritySection = await screen.findByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(prioritySection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}3`,
    );
    const items = within(prioritySection).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("#12 Offline merge strategy");
    expect(items[1]).toHaveTextContent("#13 Review release notes");
    expect(items[2]).toHaveTextContent("Fix CSV timezone export");

    cleanup();
    await renderPopoverWithTodos([]);
    const approvalOnlySection = await screen.findByRole("region", { name: home.needsYou });
    expect(within(approvalOnlySection).getByRole("heading")).toHaveTextContent(`${home.needsYou}1`);

    cleanup();
    state.sessions = [];
    await renderPopoverWithTodos([todoEntry()]);
    const todoOnlySection = await screen.findByRole("region", { name: todoCopy.groupTitle });
    expect(within(todoOnlySection).getByRole("heading")).toHaveTextContent(
      `${todoCopy.groupTitle}1`,
    );
  });

  it("expands only one priority card at a time across approvals and todos, and routes overflow to main home", async () => {
    state.sessions = [
      {
        id: "approval-1",
        workspace_id: "workspace",
        agent: "codex",
        title: "Fix CSV timezone export",
        updated_at: "2026-12-06T09:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        continuation: { status: "awaiting-approval" },
      },
      {
        id: "approval-2",
        workspace_id: "workspace",
        agent: "codex",
        title: "Hidden fifth priority item",
        updated_at: "2026-12-06T08:59:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        continuation: { status: "awaiting-approval" },
      },
    ];
    await renderPopoverWithTodos([
      todoEntry({
        id: "todo-1",
        number: 12,
        title: "Offline merge strategy",
        urgency: "blocking",
        updatedAt: "2026-12-06T09:30:00.000Z",
      }),
      todoEntry({
        id: "todo-2",
        number: 13,
        title: "Release channel policy",
        urgency: "normal",
        updatedAt: "2026-12-06T09:20:00.000Z",
      }),
      todoEntry({
        id: "todo-3",
        number: 14,
        title: "Archive old snapshots",
        urgency: "normal",
        updatedAt: "2026-12-06T09:10:00.000Z",
      }),
    ]);

    const prioritySection = await screen.findByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(prioritySection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}5`,
    );
    expect(within(prioritySection).getAllByRole("listitem")).toHaveLength(4);
    expect(screen.queryByText(/Hidden fifth priority item/)).not.toBeInTheDocument();

    const approvalButton = within(prioritySection).getByRole("button", {
      name: /Fix CSV timezone export/,
    });
    const firstTodoButton = within(prioritySection).getByRole("button", {
      name: /#12 Offline merge strategy/,
    });
    const secondTodoButton = within(prioritySection).getByRole("button", {
      name: /#13 Release channel policy/,
    });

    // First approval starts expanded while todos stay collapsed.
    expect(approvalButton).toHaveAttribute("aria-expanded", "true");
    expect(firstTodoButton).toHaveAttribute("aria-expanded", "false");
    expect(secondTodoButton).toHaveAttribute("aria-expanded", "false");

    // Expanding a todo collapses the approval card.
    fireEvent.click(firstTodoButton);
    expect(approvalButton).toHaveAttribute("aria-expanded", "false");
    expect(firstTodoButton).toHaveAttribute("aria-expanded", "true");
    expect(secondTodoButton).toHaveAttribute("aria-expanded", "false");

    // Expanding another todo collapses the first todo card.
    fireEvent.click(secondTodoButton);
    expect(approvalButton).toHaveAttribute("aria-expanded", "false");
    expect(firstTodoButton).toHaveAttribute("aria-expanded", "false");
    expect(secondTodoButton).toHaveAttribute("aria-expanded", "true");

    // Clicking overflow row opens the main window home page.
    fireEvent.click(
      within(prioritySection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    );
    expect(shell.openMain).toHaveBeenCalledWith({ page: "home", configure_popover: false });
  });

  it("toggles top and bottom scroll fade masks based on overflow and scroll position", () => {
    renderPopover();
    const scroller = document.querySelector<HTMLDivElement>(".menubar-scroll");
    expect(scroller).not.toBeNull();
    expect(scroller).toHaveAttribute("data-scroll-fade", "none");

    let metrics = { scrollTop: 0, clientHeight: 360, scrollHeight: 520 };
    Object.defineProperties(scroller!, {
      scrollTop: { configurable: true, get: () => metrics.scrollTop },
      clientHeight: { configurable: true, get: () => metrics.clientHeight },
      scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    });

    fireEvent(window, new Event("resize"));
    expect(scroller).toHaveAttribute("data-scroll-fade", "bottom");

    metrics = { scrollTop: 48, clientHeight: 360, scrollHeight: 520 };
    fireEvent.scroll(scroller!);
    expect(scroller).toHaveAttribute("data-scroll-fade", "both");

    metrics = { scrollTop: 160, clientHeight: 360, scrollHeight: 520 };
    fireEvent.scroll(scroller!);
    expect(scroller).toHaveAttribute("data-scroll-fade", "top");

    metrics = { scrollTop: 0, clientHeight: 360, scrollHeight: 320 };
    fireEvent(window, new Event("resize"));
    expect(scroller).toHaveAttribute("data-scroll-fade", "none");
  });

  it("disables scroll fade masks and keeps the solid footer separator class in solid accessibility mode", () => {
    state.material = "solid";
    renderPopover();
    const scroller = document.querySelector<HTMLDivElement>(".menubar-scroll");
    const footer = document.querySelector<HTMLElement>("footer");
    expect(scroller).not.toBeNull();
    expect(footer).toHaveClass("menubar-footer");

    let metrics = { scrollTop: 0, clientHeight: 360, scrollHeight: 520 };
    Object.defineProperties(scroller!, {
      scrollTop: { configurable: true, get: () => metrics.scrollTop },
      clientHeight: { configurable: true, get: () => metrics.clientHeight },
      scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    });

    fireEvent(window, new Event("resize"));
    expect(scroller).toHaveAttribute("data-scroll-fade", "none");

    metrics = { scrollTop: 48, clientHeight: 360, scrollHeight: 520 };
    fireEvent.scroll(scroller!);
    expect(scroller).toHaveAttribute("data-scroll-fade", "none");
  });

  it("resolves a single-choice todo inline with anti-double-click protection and clears it on success", async () => {
    const decision = todoEntry();
    const pending = deferred<Response>();
    const harness = await renderPopoverWithTodos([decision], {
      mutate: async () => pending.promise,
    });

    const row = await screen.findByRole("button", { name: /#12 Offline merge strategy/ });
    expect(
      screen.getByRole("heading", { name: new RegExp(todoCopy.groupTitle) }),
    ).toHaveTextContent("1");
    fireEvent.click(row);

    const mergeOption = screen.getByRole("button", { name: /Merge changes/ });
    const submit = screen.getByRole("button", { name: todoCopy.submit });
    expect(submit).toBeDisabled();

    fireEvent.click(mergeOption);
    expect(submit).toBeEnabled();

    // Rapid double click only dispatches one mutation.
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(harness.mutations).toHaveBeenCalledTimes(1));
    expect(submit).toBeDisabled();

    harness.setEntries([], "v2");
    pending.resolve(
      Response.json({
        accepted: true,
        todo: {
          ...decision,
          state: "done",
          revision: 2,
          updatedAt: "2026-12-06T09:05:00.000Z",
          choice: { optionId: "merge" },
        },
      }),
    );

    await waitFor(() =>
      expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument(),
    );
  });

  it("shows explicit not-delivered receipt and allows retry without losing selection", async () => {
    const decision = todoEntry();
    let attempt = 0;
    const harness = await renderPopoverWithTodos([decision], {
      mutate: async (request) => {
        attempt += 1;
        if (attempt === 1) {
          const bounced: UserTodoEntry = {
            ...decision,
            state: "open",
            revision: request.revision + 1,
            updatedAt: "2026-12-06T09:01:00.000Z",
            delivery: { state: "not-dispatched" },
          };
          harness.setEntries([bounced], "v2");
          return Response.json({ accepted: true, todo: bounced });
        }
        return Response.json(
          {
            error: "Session busy",
            code: REMOTE_ERROR_CODES.invalidInput,
            controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
          },
          { status: 400 },
        );
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: /#12 Offline merge strategy/ }));
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    fireEvent.click(screen.getByRole("button", { name: todoCopy.submit }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(todoCopy.notDelivered),
    );
    // Selection stays active and submit remains retryable on explicit not-dispatched.
    const submit = screen.getByRole("button", { name: todoCopy.submit });
    expect(submit).toBeEnabled();

    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(todoCopy.saveFailed));
    expect(harness.mutations).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: todoCopy.submit })).toBeEnabled();
  });

  it("freezes submission and never auto-replays when outcome is unknown (delivery or network error, U118)", async () => {
    const decision = todoEntry();
    const harness = await renderPopoverWithTodos([decision], {
      mutate: async (request) => {
        const uncertain: UserTodoEntry = {
          ...decision,
          state: "chosen",
          revision: request.revision + 1,
          updatedAt: "2026-12-06T09:02:00.000Z",
          choice: { optionId: "merge" },
          delivery: { state: "unknown" },
        };
        harness.setEntries([uncertain], "v2");
        return Response.json({ accepted: true, todo: uncertain });
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: /#12 Offline merge strategy/ }));
    expect(
      screen.getByRole("heading", { name: new RegExp(todoCopy.groupTitle) }),
    ).toHaveTextContent(`${todoCopy.groupTitle}1`);
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    fireEvent.click(screen.getByRole("button", { name: todoCopy.submit }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(todoCopy.chosenUnconfirmed),
    );
    // Result-unknown chosen todo drops out of the badge count while staying rendered with source jump.
    expect(
      screen.getByRole("heading", { name: new RegExp(`^${todoCopy.groupTitle}$`) }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: todoCopy.submit })).not.toBeInTheDocument();
    expect(harness.mutations).toHaveBeenCalledTimes(1);
    const viewSource = screen.getByRole("button", { name: todoCopy.viewSource });
    expect(viewSource).toBeEnabled();
    fireEvent.click(viewSource);
    expect(shell.openMain).toHaveBeenLastCalledWith({
      page: "sessions",
      session_id: "lead-1",
      turn_id: "turn-42",
      configure_popover: false,
    });

    cleanup();
    const networkHarness = await renderPopoverWithTodos([decision], {
      mutate: async () => {
        throw new Error("connection dropped");
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: /#12 Offline merge strategy/ }));
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    fireEvent.click(screen.getByRole("button", { name: todoCopy.submit }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(todoCopy.chosenUnconfirmed),
    );
    expect(screen.queryByRole("button", { name: todoCopy.submit })).not.toBeInTheDocument();
    expect(networkHarness.mutations).toHaveBeenCalledTimes(1);
  });

  it("keeps an unconfirmed chosen receipt visible without a badge and excludes chosen items from mixed popover counts (M769)", async () => {
    const chosenReceipt = todoEntry({
      id: "todo-chosen-only",
      number: 21,
      title: "Unconfirmed deployment switch",
      state: "chosen",
      choice: { optionId: "merge" },
      delivery: { state: "unknown" },
      source: { state: "active", sessionId: "lead-7", turnId: "turn-77" },
    });
    await renderPopoverWithTodos([chosenReceipt]);

    const receiptOnlySection = await screen.findByRole("region", { name: todoCopy.groupTitle });
    expect(within(receiptOnlySection).getByRole("heading")).toHaveTextContent(
      new RegExp(`^${todoCopy.groupTitle}$`),
    );
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    const receiptRow = within(receiptOnlySection).getByRole("button", {
      name: /#21 Unconfirmed deployment switch/,
    });
    expect(within(receiptRow).getByRole("status")).toHaveTextContent(todoCopy.chosenUnconfirmed);
    fireEvent.click(receiptRow);
    expect(shell.openMain).toHaveBeenLastCalledWith({
      page: "sessions",
      session_id: "lead-7",
      turn_id: "turn-77",
      configure_popover: false,
    });

    cleanup();
    state.sessions = [
      {
        id: "approval-1",
        workspace_id: "workspace",
        agent: "codex",
        title: "Fix CSV timezone export",
        updated_at: "2026-12-06T09:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        continuation: { status: "awaiting-approval" },
      },
    ];
    await renderPopoverWithTodos([
      todoEntry({
        id: "todo-open-1",
        number: 22,
        title: "Select migration window",
        urgency: "normal",
        updatedAt: "2026-12-06T09:00:00.000Z",
      }),
      todoEntry({
        id: "todo-chosen-1",
        number: 23,
        title: "Receipt A",
        urgency: "blocking",
        state: "chosen",
        choice: { optionId: "merge" },
        delivery: { state: "unknown" },
        updatedAt: "2026-12-06T11:00:00.000Z",
      }),
      todoEntry({
        id: "todo-chosen-2",
        number: 24,
        title: "Receipt B",
        urgency: "normal",
        state: "chosen",
        choice: { optionId: "merge" },
        delivery: { state: "unknown" },
        updatedAt: "2026-12-06T10:30:00.000Z",
      }),
      todoEntry({
        id: "todo-chosen-3",
        number: 25,
        title: "Receipt C",
        urgency: "normal",
        state: "chosen",
        choice: { optionId: "merge" },
        delivery: { state: "unknown" },
        updatedAt: "2026-12-06T10:00:00.000Z",
      }),
    ]);

    const mixedSection = await screen.findByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    // 1 approval + 1 open todo = badge 2; 5 total rows -> 4 visible + 1 overflow.
    expect(within(mixedSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}2`,
    );
    const rows = within(mixedSection).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent("#22 Select migration window");
    expect(rows[1]).toHaveTextContent("#23 Receipt A");
    expect(rows[2]).toHaveTextContent("#24 Receipt B");
    expect(rows[3]).toHaveTextContent("Fix CSV timezone export");
    expect(
      within(mixedSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();
  });

  it("jumps to the main window source turn for non-inline todos and View thread, or home when source is deleted", async () => {
    const decision = todoEntry({ id: "todo-inline", number: 12 });
    const actionTodo = todoEntry({
      id: "todo-action",
      number: 13,
      title: "Run production migration",
      kind: "action",
      options: undefined,
      urgency: "normal",
      source: { state: "active", sessionId: "lead-2", turnId: "turn-99" },
    });
    const deletedSourceTodo = todoEntry({
      id: "todo-orphan",
      number: 14,
      title: "Verify backup export",
      kind: "action",
      options: undefined,
      urgency: "normal",
      source: { state: "deleted" },
    });
    await renderPopoverWithTodos([decision, actionTodo, deletedSourceTodo]);

    fireEvent.click(await screen.findByRole("button", { name: /#13 Run production migration/ }));
    expect(shell.openMain).toHaveBeenLastCalledWith({
      page: "sessions",
      session_id: "lead-2",
      turn_id: "turn-99",
      configure_popover: false,
    });

    fireEvent.click(screen.getByRole("button", { name: /#14 Verify backup export/ }));
    expect(shell.openMain).toHaveBeenLastCalledWith({
      page: "home",
      configure_popover: false,
    });

    fireEvent.click(screen.getByRole("button", { name: /#12 Offline merge strategy/ }));
    fireEvent.click(screen.getByRole("button", { name: todoCopy.viewSource }));
    expect(shell.openMain).toHaveBeenLastCalledWith({
      page: "sessions",
      session_id: "lead-1",
      turn_id: "turn-42",
      configure_popover: false,
    });
  });

  it("disables controls without reason copy when read-only and hides todos when unauthorized or deferred-only", async () => {
    await renderPopoverWithTodos([todoEntry()], { access: todoAccess(false) });

    fireEvent.click(await screen.findByRole("button", { name: /#12 Offline merge strategy/ }));
    const optionButton = screen.getByRole("button", { name: /Merge changes/ });
    const submitButton = screen.getByRole("button", { name: todoCopy.submit });
    expect(optionButton).toBeDisabled();
    expect(submitButton).toBeDisabled();
    // U273 / D26 §2.1: never dim entire disabled rows or buttons with opacity; use solid disabled colors.
    expect(optionButton.className).not.toMatch(/\bdisabled:opacity-50\b/);
    expect(optionButton.className).toMatch(/\bdisabled:opacity-100\b/);
    expect(submitButton.className).not.toMatch(/\bhover:opacity-90\b/);
    expect(submitButton.className).not.toMatch(/\bdisabled:opacity-50\b/);
    expect(submitButton.className).toMatch(/\bdisabled:opacity-100\b/);
    expect(submitButton.className).toContain("enabled:hover:bg-[var(--mb-primary-hover)]");
    expect(submitButton.className).toContain("disabled:bg-[var(--mb-disabled-bg)]");
    expect(submitButton.className).toContain("disabled:text-[var(--mb-disabled-fg)]");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    cleanup();
    await renderPopoverWithTodos([todoEntry()], {
      access: { status: "unpaired" } as unknown as Access,
    });
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument(),
    );

    cleanup();
    await renderPopoverWithTodos([todoEntry({ deferred: true })]);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument(),
    );
  });

  it("shows active P13 todos ahead of catalog loading, error, or index-off notice without unmounting when catalog becomes ready", async () => {
    // 1) Catalog still scanning while active todos are already available.
    state.usable = false;
    state.refreshing = true;
    state.sessions = [];
    const { rerenderPopover } = await renderPopoverWithTodos([todoEntry()]);

    const todoToggle = await screen.findByRole("button", { name: /#12 Offline merge strategy/ });
    expect(todoToggle).toBeVisible();
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    // Placeholder sits below the todo section while catalog loads.
    expect(document.querySelector(".animate-pulse")).not.toBeNull();

    // User expands the todo and drafts an option before catalog loads.
    fireEvent.click(todoToggle);
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Catalog finishes loading with a running session: todo keeps its expansion & draft without jumping.
    state.usable = true;
    state.refreshing = false;
    state.sessions = [
      {
        id: "running-1",
        workspace_id: "workspace",
        agent: "codex",
        title: "Build pipeline",
        availability: "readable",
        archived: false,
        sidechain: false,
        continuation: { status: "running", executionLocation: "agentkib" },
      },
    ];
    rerenderPopover();
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText(/Build pipeline|1 running|1 session/i)).toBeVisible();

    // 2) Catalog read error: active todos stay visible above the error notice and remain jumpable.
    cleanup();
    state.usable = false;
    state.refreshing = false;
    state.error = new Error("catalog failed");
    state.sessions = [];
    await renderPopoverWithTodos([todoEntry()]);
    const erroredTodo = await screen.findByRole("button", { name: /#12 Offline merge strategy/ });
    expect(erroredTodo).toBeVisible();
    expect(screen.getByText(/catalog failed/)).toBeVisible();
    fireEvent.click(erroredTodo);
    fireEvent.click(screen.getByRole("button", { name: todoCopy.viewSource }));
    expect(shell.openMain).toHaveBeenCalledWith({
      page: "sessions",
      session_id: "lead-1",
      turn_id: "turn-42",
      configure_popover: false,
    });

    // 3) Session index disabled: active todos stay visible above index-off notice.
    cleanup();
    state.indexEnabled = false;
    state.usable = true;
    state.error = undefined;
    await renderPopoverWithTodos([todoEntry()]);
    expect(await screen.findByRole("button", { name: /#12 Offline merge strategy/ })).toBeVisible();
    expect(screen.getByText(tr("menubar.indexOff"))).toBeVisible();

    // 4) No active todos + catalog loading / error / index-off: keeps placeholder/notice, never shows allClear.
    cleanup();
    state.indexEnabled = true;
    state.usable = false;
    state.refreshing = true;
    await renderPopoverWithTodos([]);
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    expect(document.querySelector(".animate-pulse")).not.toBeNull();

    cleanup();
    state.usable = false;
    state.refreshing = false;
    state.error = new Error("catalog failed");
    await renderPopoverWithTodos([]);
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    expect(screen.getByText(/catalog failed/)).toBeVisible();

    cleanup();
    state.indexEnabled = false;
    state.usable = true;
    state.error = undefined;
    await renderPopoverWithTodos([]);
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    expect(screen.getByText(tr("menubar.indexOff"))).toBeVisible();

    // 5) No runtime at all: still shows whole placeholder even if todos exist.
    cleanup();
    state.runtime = false;
    state.indexEnabled = true;
    state.usable = true;
    state.refreshing = false;
    await renderPopoverWithTodos([todoEntry()]);
    expect(
      screen.queryByRole("button", { name: /#12 Offline merge strategy/ }),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".animate-pulse")).not.toBeNull();
  });

  it("keeps already-shown P13 todos pinned first with expansion and draft intact when catalog finishes with 1 or 4 approvals", async () => {
    const makeApprovalSession = (id: string, title: string) => ({
      id,
      workspace_id: "workspace",
      agent: "codex" as const,
      title,
      updated_at: "2026-12-06T09:00:00.000Z",
      availability: "readable" as const,
      archived: false,
      sidechain: false,
      continuation: { status: "awaiting-approval" as const },
    });

    // Case 1: Catalog finishes with 1 approval after user expanded todo and selected a draft option.
    state.runtime = true;
    state.indexEnabled = true;
    state.usable = false;
    state.refreshing = true;
    state.error = undefined;
    state.sessions = [];
    const oneApproval = await renderPopoverWithTodos([todoEntry()]);

    const todoButton = await screen.findByRole("button", { name: /#12 Offline merge strategy/ });
    fireEvent.click(todoButton);
    expect(todoButton).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    state.usable = true;
    state.refreshing = false;
    state.sessions = [makeApprovalSession("approval-1", "Approve deploy")];
    oneApproval.rerenderPopover();

    const oneApprovalSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    const oneApprovalItems = within(oneApprovalSection).getAllByRole("listitem");
    expect(oneApprovalItems).toHaveLength(2);
    expect(oneApprovalItems[0]).toHaveTextContent("#12 Offline merge strategy");
    expect(oneApprovalItems[1]).toHaveTextContent("Approve deploy");
    expect(
      within(oneApprovalItems[0]!).getByRole("button", { name: /#12 Offline merge strategy/ }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      within(oneApprovalItems[0]!).getByRole("button", { name: /Merge changes/ }),
    ).toHaveAttribute("aria-pressed", "true");

    // Case 2: Untouched todo stays first even when 1 approval arrives and auto-expands below it.
    cleanup();
    state.usable = false;
    state.refreshing = true;
    state.sessions = [];
    const untouched = await renderPopoverWithTodos([todoEntry()]);
    expect(await screen.findByRole("button", { name: /#12 Offline merge strategy/ })).toBeVisible();

    state.usable = true;
    state.refreshing = false;
    state.sessions = [makeApprovalSession("approval-auto", "Approve release")];
    untouched.rerenderPopover();

    const untouchedSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    const untouchedItems = within(untouchedSection).getAllByRole("listitem");
    expect(untouchedItems).toHaveLength(2);
    expect(untouchedItems[0]).toHaveTextContent("#12 Offline merge strategy");
    expect(untouchedItems[1]).toHaveTextContent("Approve release");
    expect(
      within(untouchedItems[1]!).getByRole("button", { name: /Approve release/ }),
    ).toHaveAttribute("aria-expanded", "true");

    // Case 3: Catalog finishes with 4 approvals after user expanded todo and selected a draft option.
    cleanup();
    state.usable = false;
    state.refreshing = true;
    state.sessions = [];
    const fourApprovals = await renderPopoverWithTodos([todoEntry()]);

    const todoForFour = await screen.findByRole("button", { name: /#12 Offline merge strategy/ });
    fireEvent.click(todoForFour);
    expect(todoForFour).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    state.usable = true;
    state.refreshing = false;
    state.sessions = [1, 2, 3, 4].map((index) =>
      makeApprovalSession(`approval-${index}`, `Approval ${index}`),
    );
    fourApprovals.rerenderPopover();

    const fourSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(fourSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}5`,
    );
    const fourItems = within(fourSection).getAllByRole("listitem");
    expect(fourItems).toHaveLength(4);
    expect(fourItems[0]).toHaveTextContent("#12 Offline merge strategy");
    expect(fourItems[1]).toHaveTextContent("Approval 1");
    expect(fourItems[2]).toHaveTextContent("Approval 2");
    expect(fourItems[3]).toHaveTextContent("Approval 3");
    expect(
      within(fourItems[0]!).getByRole("button", { name: /#12 Offline merge strategy/ }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(within(fourItems[0]!).getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      within(fourSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();
  });

  it("reserves slot 4 for approvals when 4 todos exist, advances the next approval on Allow once, and preserves an expanded #4 draft on cold-start shrink", async () => {
    const card = interactionCardCopy("en-US");
    const makeTodoItem = (index: number) =>
      todoEntry({
        id: `todo-slot-${index}`,
        number: 50 + index,
        title: `Priority todo ${index}`,
        urgency: "blocking",
        updatedAt: `2026-12-06T09:0${5 - index}:00.000Z`,
      });
    const makeApprovalSession = (id: string, title: string) => ({
      id,
      workspace_id: "workspace",
      agent: "codex" as const,
      title,
      updated_at: "2026-12-06T09:00:00.000Z",
      availability: "readable" as const,
      archived: false,
      sidechain: false,
      continuation: { status: "awaiting-approval" as const },
    });
    const makeApproval = (requestId: number, command: string): Approval => ({
      requestId,
      turnId: `turn-${requestId}`,
      method: "item/commandExecution/requestApproval",
      command,
      cwd: "/work/northstar-api",
      availableDecisions: ["accept", "decline"],
      supported: true,
    });

    // Part 1: 4 todos + 2 approvals -> top 3 todos + approval-1 (auto-expanded in slot 4);
    // approving approval-1 advances approval-2 into slot 4; approving approval-2 restores todo #4.
    const fourTodos = [1, 2, 3, 4].map(makeTodoItem);
    state.usable = true;
    state.refreshing = false;
    state.sessions = [
      makeApprovalSession("approval-1", "Approve build step"),
      makeApprovalSession("approval-2", "Approve release push"),
    ];
    state.approvalsBySession.set("approval-1", [makeApproval(1, "pnpm build")]);
    state.approvalsBySession.set("approval-2", [makeApproval(2, "pnpm release")]);

    const seq = await renderPopoverWithTodos(fourTodos);
    let resolveAnswer: (() => void) | undefined;
    state.onAnswerChange = () => {
      seq.rerenderPopover();
      const finish = resolveAnswer;
      resolveAnswer = undefined;
      finish?.();
    };

    const seqSection = await screen.findByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(seqSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}6`,
    );
    let items = within(seqSection).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("#51 Priority todo 1");
    expect(items[1]).toHaveTextContent("#52 Priority todo 2");
    expect(items[2]).toHaveTextContent("#53 Priority todo 3");
    expect(items[3]).toHaveTextContent("Approve build step");
    expect(within(items[3]!).getByRole("button", { name: /Approve build step/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(
      within(seqSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 2 }),
      }),
    ).toBeInTheDocument();

    // Approve approval-1 -> approval-2 advances into slot 4, overflow drops to 1.
    const allowFirst = await within(items[3]!).findByRole("button", { name: card.allowOnce });
    const firstAnswered = new Promise<void>((resolve) => {
      resolveAnswer = resolve;
    });
    await act(async () => {
      fireEvent.click(allowFirst);
      await firstAnswered;
    });
    items = within(seqSection).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("#51 Priority todo 1");
    expect(items[1]).toHaveTextContent("#52 Priority todo 2");
    expect(items[2]).toHaveTextContent("#53 Priority todo 3");
    expect(items[3]).toHaveTextContent("Approve release push");
    expect(
      within(seqSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();

    // Expand and approve approval-2 -> no approvals remain, all 4 todos appear with 0 overflow.
    fireEvent.click(within(items[3]!).getByRole("button", { name: /Approve release push/ }));
    const allowSecond = await within(items[3]!).findByRole("button", { name: card.allowOnce });
    const secondAnswered = new Promise<void>((resolve) => {
      resolveAnswer = resolve;
    });
    await act(async () => {
      fireEvent.click(allowSecond);
      await secondAnswered;
    });
    const todoOnlySection = screen.getByRole("region", { name: todoCopy.groupTitle });
    const restoredItems = within(todoOnlySection).getAllByRole("listitem");
    expect(restoredItems).toHaveLength(4);
    expect(restoredItems[3]).toHaveTextContent("#54 Priority todo 4");
    expect(
      within(todoOnlySection).queryByRole("button", { name: /View in main window/i }),
    ).not.toBeInTheDocument();

    // Part 2: Cold-start draft protection when user expands todo #4 and selects a draft option
    // before catalog finishes loading with approvals -> keeps #1, #2, #4 + approval-1 with draft intact.
    cleanup();
    state.usable = false;
    state.refreshing = true;
    state.sessions = [];
    state.answered.clear();
    state.approvalsBySession.clear();
    state.onAnswerChange = undefined;

    const coldStart = await renderPopoverWithTodos(fourTodos);
    const todoFourBtn = await screen.findByRole("button", { name: /#54 Priority todo 4/ });
    fireEvent.click(todoFourBtn);
    expect(todoFourBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Catalog arrives with 2 approvals -> shrinks to 3 todos + 1 approval keeping #1, #2, #4 + approval-1.
    state.usable = true;
    state.refreshing = false;
    state.sessions = [
      makeApprovalSession("approval-cold-1", "Approve cold build"),
      makeApprovalSession("approval-cold-2", "Approve cold deploy"),
    ];
    coldStart.rerenderPopover();

    const coldSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    const coldItems = within(coldSection).getAllByRole("listitem");
    expect(coldItems).toHaveLength(4);
    expect(coldItems[0]).toHaveTextContent("#51 Priority todo 1");
    expect(coldItems[1]).toHaveTextContent("#52 Priority todo 2");
    expect(coldItems[2]).toHaveTextContent("#54 Priority todo 4");
    expect(coldItems[3]).toHaveTextContent("Approve cold build");
    expect(
      within(coldItems[2]!).getByRole("button", { name: /#54 Priority todo 4/ }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(within(coldItems[2]!).getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      within(coldItems[3]!).getByRole("button", { name: /Approve cold build/ }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      within(coldSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 2 }),
      }),
    ).toBeInTheDocument();

    // Folding #4 cleanly restores #1, #2, #3 + approval-1.
    fireEvent.click(within(coldItems[2]!).getByRole("button", { name: /#54 Priority todo 4/ }));
    const settledItems = within(coldSection).getAllByRole("listitem");
    expect(settledItems[0]).toHaveTextContent("#51 Priority todo 1");
    expect(settledItems[1]).toHaveTextContent("#52 Priority todo 2");
    expect(settledItems[2]).toHaveTextContent("#53 Priority todo 3");
    expect(settledItems[3]).toHaveTextContent("Approve cold build");

    // Part 3: Cold-start zero displacement for top 3 todos when #3 is expanded before catalog arrives.
    cleanup();
    state.usable = false;
    state.refreshing = true;
    state.sessions = [];
    const topThreeCold = await renderPopoverWithTodos(fourTodos);
    const todoThreeBtn = await screen.findByRole("button", { name: /#53 Priority todo 3/ });
    fireEvent.click(todoThreeBtn);
    expect(todoThreeBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: /Merge changes/ }));
    expect(screen.getByRole("button", { name: /Merge changes/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    state.usable = true;
    state.refreshing = false;
    state.sessions = [
      makeApprovalSession("approval-top3-1", "Approve top3 build"),
      makeApprovalSession("approval-top3-2", "Approve top3 deploy"),
    ];
    topThreeCold.rerenderPopover();

    const topThreeSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    const topThreeItems = within(topThreeSection).getAllByRole("listitem");
    expect(topThreeItems).toHaveLength(4);
    expect(topThreeItems[0]).toHaveTextContent("#51 Priority todo 1");
    expect(topThreeItems[1]).toHaveTextContent("#52 Priority todo 2");
    expect(topThreeItems[2]).toHaveTextContent("#53 Priority todo 3");
    expect(topThreeItems[3]).toHaveTextContent("Approve top3 build");
    expect(
      within(topThreeItems[2]!).getByRole("button", { name: /#53 Priority todo 3/ }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      within(topThreeItems[2]!).getByRole("button", { name: /Merge changes/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(topThreeItems[3]!).getByRole("button", { name: /Approve top3 build/ }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("fills slot 4 with the real approval and excludes information rows from the action count", async () => {
    const fourTodos = [1, 2, 3, 4].map((index) =>
      todoEntry({
        id: `todo-mixed-${index}`,
        number: 60 + index,
        title: `Mixed todo ${index}`,
        urgency: "blocking",
        updatedAt: `2026-12-06T09:0${5 - index}:00.000Z`,
      }),
    );

    state.usable = true;
    state.refreshing = false;
    state.sessions = [
      {
        id: "verify-newer",
        agent: "claude-code",
        title: "Verify outcome session",
        workspace_id: "workspace",
        updated_at: "2026-12-06T10:00:00.000Z",
        availability: "readable" as const,
        archived: false,
        sidechain: false,
        continuation: { status: "outcome-unknown" as const },
      },
      {
        id: "external-approval",
        agent: "antigravity",
        title: "Unavailable approval session",
        workspace_id: "workspace",
        updated_at: "2026-12-06T10:30:00.000Z",
        availability: "readable" as const,
        archived: false,
        sidechain: false,
        continuation: {
          status: "awaiting-approval" as const,
          reason: "interaction-not-actionable",
        },
      },
      {
        id: "approval-older",
        agent: "codex",
        title: "Approve migration command",
        workspace_id: "workspace",
        updated_at: "2026-12-06T09:00:00.000Z",
        availability: "readable" as const,
        archived: false,
        sidechain: false,
        continuation: { status: "awaiting-approval" as const },
      },
    ];
    state.approvalsBySession.set("approval-older", [
      {
        requestId: 101,
        turnId: "turn-101",
        method: "item/commandExecution/requestApproval",
        command: "pnpm db:migrate",
        cwd: "/work/northstar-api",
        availableDecisions: ["accept", "decline"],
        supported: true,
      },
    ]);

    await renderPopoverWithTodos(fourTodos);

    const section = await screen.findByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(section).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}5`,
    );
    const items = within(section).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("#61 Mixed todo 1");
    expect(items[1]).toHaveTextContent("#62 Mixed todo 2");
    expect(items[2]).toHaveTextContent("#63 Mixed todo 3");
    expect(items[3]).toHaveTextContent("Approve migration command");
    expect(
      within(section).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: home.verifyResult })).getByRole("button", {
        name: /Verify outcome session/,
      }),
    ).not.toHaveAttribute("aria-expanded");
    expect(
      within(screen.getByRole("region", { name: home.approvalUnavailable })).getByRole("button", {
        name: /Unavailable approval session/,
      }),
    ).not.toHaveAttribute("aria-expanded");
  });

  it("groups remote status and overflow menu into a continuous header capsule, colors only the status word on review rows, and uses solid primary button tokens", () => {
    state.material = "glass";
    state.remote = remoteStatus({}, "ready");
    state.sessions = [
      {
        id: "review-1",
        workspace_id: "workspace",
        agent: "claude-code",
        title: "Read repository structure",
        updated_at: "2026-10-01T10:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
        readState: {
          source: "agentkib",
          status: "unread",
          freshness: "current",
          version: "1",
          firstUnread: { type: "result", resultId: "r-1", turnId: "t-1" },
          latestResult: {
            id: "r-1",
            turnId: "t-1",
            itemId: null,
            outcome: "completed",
            completedAt: null,
          },
        },
      },
    ];
    renderPopover();

    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("data-material", "glass");
    const headerCapsule = main.querySelector('[data-menubar-capsule="overflow"]');
    expect(headerCapsule).not.toBeNull();
    const remoteBtn = screen.getByRole("button", { name: /Remote access/ });
    const moreBtn = screen.getByRole("button", { name: tr("common.moreActions") });
    expect(headerCapsule).toContainElement(remoteBtn);
    expect(headerCapsule).toContainElement(moreBtn);

    const completedSpan = screen.getByText("Completed");
    expect(completedSpan).toHaveClass("text-[var(--mb-success)]");
    expect(completedSpan.textContent).toBe("Completed");
    expect(completedSpan.parentElement?.textContent).toMatch(/^northstar-api · Completed · /);

    const rowBtn = screen.getByRole("button", { name: /Read repository structure/ });
    const agentTile = rowBtn.querySelector("span[aria-hidden='true']");
    expect(agentTile?.className).toContain("bg-[var(--mb-code-bg)]");

    const newBtn = screen.getByRole("button", { name: tr("menubar.new") });
    expect(newBtn).toHaveClass("menubar-primary-button", "disabled:opacity-100");
    expect(newBtn.className).not.toMatch(/hover:opacity-|disabled:opacity-(?:45|50)/);
  });
});
