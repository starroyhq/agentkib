// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_AGENT_MAX_WORKERS, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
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
vi.mock("@/core/api", () => ({
  api: {
    previewWorkspaceResume: vi.fn(),
    openWorkspaceStoragePath: vi.fn(),
  },
}));

const workspaces: WorkspaceSummary[] = [
  { id: "ws-a", name: "Alpha", path: "/projects/alpha" } as WorkspaceSummary,
  { id: "ws-b", name: "Beta", path: "/projects/beta" } as WorkspaceSummary,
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

function createDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: "all",
    dropEffect: "none",
    get types() {
      return [...store.keys()];
    },
    setData: vi.fn((type: string, value: string) => {
      store.set(type, value);
    }),
    getData: vi.fn((type: string) => store.get(type) ?? ""),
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

describe("SidebarWorkerDrawer Drag-and-Drop (T1–T8 / A2–A8)", () => {
  beforeEach(() => {
    initializeI18n("zh-CN");
    vi.clearAllMocks();
    localStorage.clear();
    claudeRequest = vi.fn(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        const candidateIds = (params.candidateIds as string[]) ?? [];
        return {
          capable: true,
          remaining: 32,
          eligibility: {
            availability: { available: true },
            executionSide: "agentkib",
            toolsReady: true,
          },
          candidates: candidateIds.map((sessionId) => ({
            sessionId,
            reason: null,
            eligibility: {
              availability: { available: true },
              executionSide: "agentkib",
              actions: { send: true, stop: true },
            },
          })),
        };
      }
      if (params.operation === "lead-status") return { lead: null };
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
      workerDrawerOpen: true,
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

  it.each(["before hover", "during hover", "after drop"])(
    "explains a view-only candidate when the host answers %s",
    async (when) => {
      const lead = makeSession({ id: "lead" });
      const ide = makeSession({ id: "ide", agent: "antigravity", title: "IDE 会话" });
      hub.sessions = [lead, ide];
      hub.selected = lead;
      let answer!: () => void;
      const reply = new Promise<void>((resolve) => {
        answer = resolve;
      });
      claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
        if (params.operation !== "lead-assignment-options") return { lead: null };
        await reply;
        return {
          capable: true,
          remaining: 10,
          candidates: [
            {
              sessionId: ide.id,
              eligibility: {
                availability: { available: false, reason: "antigravity-acp-disabled" },
              },
            },
          ],
        };
      });
      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const row = screen.getByRole("button", { name: /IDE 会话/ });
      const dt = createDataTransfer();
      fireEvent.dragStart(row, { dataTransfer: dt });
      if (when === "before hover") await act(async () => answer());
      fireEvent.dragOver(drawer, { dataTransfer: dt });
      if (when === "during hover") {
        await act(async () => answer());
        expect(drawer).toHaveAttribute("data-drop-state", "invalid");
        fireEvent.dragOver(drawer, { dataTransfer: dt });
      }
      if (when !== "after drop") {
        expect(dt.dropEffect).toBe("none");
        expect(within(drawer).getByText("仅可查看")).toBeVisible();
        fireEvent.dragEnd(row);
        expect(within(drawer).queryByText("仅可查看")).toBeNull();
      } else {
        fireEvent.drop(drawer, { dataTransfer: dt });
        await act(async () => answer());
        expect(screen.getByText("仅可查看")).toBeVisible();
      }
      expect(screen.queryByText(/审批和提问默认由你处理/)).toBeNull();
      expect(claudeRequest).not.toHaveBeenCalledWith(
        expect.objectContaining({ operation: "lead-assign-workers" }),
      );
    },
  );

  it("blocks a real drag when the host has no live candidate eligibility proof", async () => {
    const lead = makeSession({ id: "lead-live-proof" });
    const candidate = makeSession({ id: "candidate-without-proof", title: "Unproven candidate" });
    hub.sessions = [lead, candidate];
    hub.selected = lead;
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation !== "lead-assignment-options") return { lead: null };
      return {
        capable: true,
        remaining: 1,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
        },
        // A static Worker declaration and a null legacy reason are not live proof.
        candidates: [{ sessionId: candidate.id, reason: null }],
      };
    });

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const row = screen.getByRole("button", { name: /Unproven candidate/ });
    const dataTransfer = createDataTransfer();
    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.dragOver(drawer, { dataTransfer });
    await waitFor(() => expect(drawer).toHaveAttribute("data-drop-state", "invalid"));
    fireEvent.drop(drawer, { dataTransfer });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
  });

  it("T1 & T3 / A2: drops into empty Worker (0) with first-assignment confirmation and single-flight lock", async () => {
    const user = userEvent.setup();
    const candidateLead = makeSession({ id: "lead-candidate", title: "候选主控" });
    const workerOne = makeSession({ id: "cand-1", title: "同项目会话一" });
    const workerTwo = makeSession({ id: "cand-2", title: "同项目会话二" });
    hub.sessions = [candidateLead, workerOne, workerTwo];
    hub.selected = candidateLead;

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const rowOne = screen.getByRole("button", { name: /同项目会话一/ });
    const rowTwo = screen.getByRole("button", { name: /同项目会话二/ });

    // Drag session 1 over empty drawer -> highlights & drop opens first-assignment confirm.
    const dt1 = createDataTransfer();
    fireEvent.dragStart(rowOne, { dataTransfer: dt1 });
    fireEvent.dragOver(drawer, { dataTransfer: dt1 });
    expect(drawer).toHaveAttribute("data-drop-state", "valid");
    expect(dt1.dropEffect).toBe("move");
    fireEvent.drop(drawer, { dataTransfer: dt1 });

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText(/审批和提问默认由你处理/)).toBeVisible();

    // T3: while confirm dialog is open, a second drop is rejected (single-flight lock).
    const dt2 = createDataTransfer();
    fireEvent.dragStart(rowTwo, { dataTransfer: dt2 });
    fireEvent.dragOver(drawer, { dataTransfer: dt2 });
    expect(dt2.dropEffect).toBe("none");
    fireEvent.drop(drawer, { dataTransfer: dt2 });

    // Cancel first dialog -> zero lead-assign-workers requests.
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );

    // Drag & confirm -> sends lead-assign-workers once and refreshes catalog.
    const dt3 = createDataTransfer();
    fireEvent.dragStart(rowOne, { dataTransfer: dt3 });
    fireEvent.dragOver(drawer, { dataTransfer: dt3 });
    fireEvent.drop(drawer, { dataTransfer: dt3 });
    const confirmAgain = await screen.findByRole("alertdialog");
    await user.click(within(confirmAgain).getByRole("button", { name: "设为项目 Agent" }));

    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-assign-workers",
        sessionId: candidateLead.id,
        workers: [workerOne.id],
      }),
    );
    expect(hub.refresh).toHaveBeenCalled();
  });

  it("D-5: requires Codex workspace resume confirmation when dragged candidate needs resume", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-1",
      title: "已有主控",
      orchestration: { role: "lead", workers: 0, paused: false },
    });
    const codexWorker = makeSession({ id: "codex-resume", title: "待接管 Codex" });
    hub.sessions = [lead, codexWorker];
    hub.selected = lead;

    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        return {
          capable: true,
          remaining: 32,
          eligibility: {
            availability: { available: true },
            executionSide: "agentkib",
            toolsReady: true,
          },
          candidates: [
            {
              sessionId: codexWorker.id,
              reason: REMOTE_ERROR_CODES.nativePolicySandboxTmpdirMismatch,
              eligibility: {
                availability: {
                  available: false,
                  reason: REMOTE_ERROR_CODES.nativePolicySandboxTmpdirMismatch,
                },
                executionSide: "external",
                actions: {},
              },
            },
          ],
        };
      }
      return { ok: true };
    });
    vi.mocked(api.previewWorkspaceResume).mockResolvedValue({
      restriction: "workspace-only",
      sessionId: codexWorker.id,
      ticket: "resume-ticket-1",
      expiresAt: Date.now() + 60_000,
    } as never);

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const row = screen.getByRole("button", { name: /待接管 Codex/ });
    const dt = createDataTransfer();
    fireEvent.dragStart(row, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    fireEvent.drop(drawer, { dataTransfer: dt });

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("待接管 Codex")).toBeVisible();
    await user.click(within(confirm).getByRole("button", { name: "在工作区内续接" }));

    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-assign-workers",
        sessionId: lead.id,
        workers: [codexWorker.id],
        workspaceResumeTickets: { [codexWorker.id]: "resume-ticket-1" },
      }),
    );
  });

  it("A3: existing lead assigns directly on drop without first-assign dialog, and upper reorder DnD stays isolated", async () => {
    const lead = makeSession({
      id: "lead-1",
      title: "已有主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const existingWorker = makeSession({
      id: "w-existing",
      title: "已有 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "existing" },
    });
    const sessionA = makeSession({ id: "s-a", title: "普通 A" });
    const sessionB = makeSession({ id: "s-b", title: "普通 B" });
    hub.sessions = [lead, existingWorker, sessionB, sessionA];
    hub.selected = lead;

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const rowA = screen.getByRole("button", { name: /普通 A/ });
    const rowB = screen.getByRole("button", { name: /普通 B/ });

    // Reordering in upper list does NOT trigger worker assignment.
    const dtReorder = createDataTransfer();
    Object.defineProperty(rowB, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 100,
        height: 100,
        bottom: 200,
        left: 0,
        right: 20,
        width: 20,
        x: 0,
        y: 100,
      }),
    });
    fireEvent.dragStart(rowA, { dataTransfer: dtReorder });
    fireEvent.dragOver(rowB, { dataTransfer: dtReorder, clientY: 110 });
    fireEvent.drop(rowB, { dataTransfer: dtReorder });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
    expect(useSessionViewStore.getState().sessionOrder["ws-a"]).toEqual([
      lead.id,
      existingWorker.id,
      sessionA.id,
      sessionB.id,
    ]);

    // Dragging into drawer assigns directly without confirmation dialog.
    const dtAssign = createDataTransfer();
    fireEvent.dragStart(rowA, { dataTransfer: dtAssign });
    fireEvent.dragOver(drawer, { dataTransfer: dtAssign });
    expect(drawer).toHaveAttribute("data-drop-state", "valid");
    fireEvent.drop(drawer, { dataTransfer: dtAssign });
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-assign-workers",
        sessionId: lead.id,
        workers: [sessionA.id],
      }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("T2 & T6 / A5: rejects cross-project, other lead, other worker, read-only, paused lead, and full 32 silently", () => {
    const lead = makeSession({
      id: "lead-1",
      title: "主控",
      orchestration: { role: "lead", workers: 0, paused: false },
    });
    const crossProject = makeSession({
      id: "cross-1",
      workspace_id: "ws-b",
      title: "跨项目会话",
    });
    const otherLead = makeSession({
      id: "lead-2",
      title: "其他主控",
      orchestration: { role: "lead", workers: 0, paused: false },
    });
    const orphanOtherWorker = makeSession({
      id: "other-worker",
      title: "他人的 Worker",
      orchestration: { role: "worker", leadId: "missing-lead", name: "x" },
    });
    const readOnly = makeSession({
      id: "cursor-1",
      agent: "cursor",
      title: "Cursor 只读",
    });
    hub.sessions = [lead, crossProject, otherLead, orphanOtherWorker, readOnly];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;

    for (const label of [/跨项目会话/, /其他主控/, /他人的 Worker/, /Cursor 只读/]) {
      const row = screen.getByRole("button", { name: label });
      const dt = createDataTransfer();
      fireEvent.dragStart(row, { dataTransfer: dt });
      fireEvent.dragOver(drawer, { dataTransfer: dt });
      expect(drawer).not.toHaveAttribute("data-drop-state", "valid");
      expect(dt.dropEffect).toBe("none");
      fireEvent.drop(drawer, { dataTransfer: dt });
      fireEvent.dragEnd(row);
    }
    // Zero assign requests and zero error alerts/dialogs (U68).
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // T6: at 32-worker cap, even a same-project eligible session is rejected silently.
    const sameProjectEligible = makeSession({ id: "elig-33", title: "第 33 个会话" });
    const fullWorkers = Array.from({ length: PROJECT_AGENT_MAX_WORKERS }, (_, idx) =>
      makeSession({
        id: `w-${idx + 1}`,
        title: `W${idx + 1}`,
        orchestration: { role: "worker", leadId: lead.id, name: `w${idx + 1}` },
      }),
    );
    hub.sessions = [
      {
        ...lead,
        orchestration: { role: "lead", workers: PROJECT_AGENT_MAX_WORKERS, paused: false },
      },
      ...fullWorkers,
      sameProjectEligible,
    ];
    hub.selected = hub.sessions[0];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const row33 = screen.getByRole("button", { name: /第 33 个会话/ });
    const dtFull = createDataTransfer();
    fireEvent.dragStart(row33, { dataTransfer: dtFull });
    fireEvent.dragOver(drawer, { dataTransfer: dtFull });
    expect(dtFull.dropEffect).toBe("none");
    expect(drawer).not.toHaveAttribute("data-drop-state", "valid");
    fireEvent.drop(drawer, { dataTransfer: dtFull });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
  });

  it("T4 & T5 / A6: drag-out only removes when dropped on upper list, confirms, and keeps Lead at Worker (0)", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-1",
      title: "主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const runningWorker = makeSession({
      id: "w-running",
      title: "跑任务 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "runner" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    hub.sessions = [lead, runningWorker];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const workerRow = within(drawer).getByRole("button", { name: /^跑任务 Worker$/ });

    // Drop on drawer itself -> cancels silently, no dialog.
    const dtCancel = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dtCancel });
    fireEvent.dragOver(drawer, { dataTransfer: dtCancel });
    fireEvent.drop(drawer, { dataTransfer: dtCancel });
    fireEvent.dragEnd(workerRow);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Drag over upper list -> shows amber remove drop state & banner.
    const dtRemove = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dtRemove });
    fireEvent.dragOver(upperTree, { dataTransfer: dtRemove });
    expect(upperTree).toHaveAttribute("data-worker-remove-drop", "active");
    expect(screen.getByText(workerDrawerCopy["zh-CN"].dropToRemove)).toBeVisible();
    fireEvent.drop(upperTree, { dataTransfer: dtRemove });

    // Cancel confirmation -> zero remove request.
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText(/未派发的任务将被撤回/)).toBeVisible();
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-worker-remove" }),
    );

    // Drag again and confirm -> sends lead-worker-remove.
    const dtRemove2 = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dtRemove2 });
    fireEvent.dragOver(upperTree, { dataTransfer: dtRemove2 });
    fireEvent.drop(upperTree, { dataTransfer: dtRemove2 });
    const confirm2 = await screen.findByRole("alertdialog");
    await user.click(within(confirm2).getByRole("button", { name: "移出" }));
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-worker-remove",
        sessionId: lead.id,
        worker: runningWorker.id,
      }),
    );

    // T5: after last worker is removed, lead identity stays at Worker (0).
    hub.sessions = [
      { ...lead, orchestration: { role: "lead", workers: 0, paused: false } },
      { ...runningWorker, orchestration: undefined },
    ];
    hub.selected = hub.sessions[0];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    expect(within(drawer).getByText(/Worker \(0\)/)).toBeVisible();
    expect(within(upperTree).getByText("跑任务 Worker")).toBeVisible();
  });

  it("A3: hovering over a collapsed drawer bar auto-expands after 350ms", async () => {
    vi.useFakeTimers();
    try {
      const lead = makeSession({
        id: "lead-collapsed",
        title: "收起主控",
        orchestration: { role: "lead", workers: 1, paused: false },
      });
      const worker = makeSession({
        id: "w-1",
        title: "成员一",
        orchestration: { role: "worker", leadId: lead.id, name: "one" },
      });
      const candidate = makeSession({ id: "cand-x", title: "可拖入会话" });
      hub.sessions = [lead, worker, candidate];
      hub.selected = lead;
      useSessionViewStore.setState({ workerDrawerOpen: false });

      const { container } = renderDirectory();
      const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
      const toggle = within(drawer).getByRole("button", { name: /Worker \(1\)/ });
      expect(toggle).toHaveAttribute("aria-expanded", "false");

      const row = screen.getByRole("button", { name: /可拖入会话/ });
      const dt = createDataTransfer();
      fireEvent.dragStart(row, { dataTransfer: dt });
      fireEvent.dragOver(drawer, { dataTransfer: dt });
      expect(drawer).toHaveAttribute("data-drop-state", "valid");

      act(() => {
        vi.advanceTimersByTime(360);
      });
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("D-2 & T2: does not optimistically move row before receipt and silently blocks paused lead or disabled agent", async () => {
    let resolveAssign!: () => void;
    const assignPending = new Promise<void>((resolve) => {
      resolveAssign = resolve;
    });
    claudeRequest.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.operation === "lead-assignment-options") {
        const candidateIds = (params.candidateIds as string[]) ?? [];
        return {
          capable: true,
          remaining: 32,
          eligibility: {
            availability: { available: true },
            executionSide: "agentkib",
            toolsReady: true,
          },
          candidates: candidateIds.map((sessionId) => ({
            sessionId,
            reason: null,
            eligibility: {
              availability: { available: true },
              executionSide: "agentkib",
              actions: { send: true },
            },
          })),
        };
      }
      if (params.operation === "lead-assign-workers") {
        await assignPending;
        return { ok: true };
      }
      return { lead: null };
    });

    const lead = makeSession({
      id: "lead-live",
      agent: "claude-code",
      title: "主控",
      orchestration: { role: "lead", workers: 0, paused: false },
    });
    const cand = makeSession({ id: "cand-non-opt", agent: "codex", title: "待指派会话" });
    hub.sessions = [lead, cand];
    hub.selected = lead;

    const { container, rerender } = renderDirectory();
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const row = screen.getByRole("button", { name: /待指派会话/ });

    const dt = createDataTransfer();
    fireEvent.dragStart(row, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    fireEvent.drop(drawer, { dataTransfer: dt });

    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-assign-workers",
        sessionId: lead.id,
        workers: [cand.id],
      }),
    );
    // D-2: while assign is in flight, count stays Worker (0) and row stays in upper list.
    expect(within(drawer).getByText("Worker (0)")).toBeVisible();
    expect(within(upperTree).getByText("待指派会话")).toBeVisible();
    expect(hub.refresh).not.toHaveBeenCalled();

    await act(async () => {
      resolveAssign();
      await assignPending;
    });
    await waitFor(() => expect(hub.refresh).toHaveBeenCalledTimes(1));

    // Paused lead rejects drop silently.
    claudeRequest.mockClear();
    hub.sessions = [{ ...lead, orchestration: { role: "lead", workers: 0, paused: true } }, cand];
    hub.selected = hub.sessions[0];
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const dtPaused = createDataTransfer();
    fireEvent.dragStart(screen.getByRole("button", { name: /待指派会话/ }), {
      dataTransfer: dtPaused,
    });
    fireEvent.dragOver(drawer, { dataTransfer: dtPaused });
    expect(dtPaused.dropEffect).toBe("none");
    fireEvent.drop(drawer, { dataTransfer: dtPaused });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );

    // Disabled agent provider in host access (including Antigravity ACP disabled) rejects drop silently.
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: {
        disabledSessionProviders: { codex: "session-unavailable" },
      } as never,
    });
    hub.sessions = [lead, cand];
    hub.selected = lead;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const dtDisabled = createDataTransfer();
    fireEvent.dragStart(screen.getByRole("button", { name: /待指派会话/ }), {
      dataTransfer: dtDisabled,
    });
    fireEvent.dragOver(drawer, { dataTransfer: dtDisabled });
    expect(dtDisabled.dropEffect).toBe("none");
    fireEvent.drop(drawer, { dataTransfer: dtDisabled });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );

    // Non-selected Antigravity lead with ACP disabled in host access rejects dropping an enabled Codex candidate.
    vi.mocked(useDesktopNewSessionAccess).mockReturnValue({
      client: {} as never,
      access: {
        disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
      } as never,
    });
    const agLead = makeSession({
      id: "ag-lead-dnd",
      agent: "antigravity",
      title: "Antigravity 主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const agTeamWorker = makeSession({
      id: "ag-team-w1",
      agent: "codex",
      title: "团队 Codex Worker",
      orchestration: { role: "worker", leadId: agLead.id, name: "worker-1" },
    });
    hub.sessions = [agLead, agTeamWorker, cand];
    hub.selected = agTeamWorker;
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const dtAcpOff = createDataTransfer();
    fireEvent.dragStart(screen.getByRole("button", { name: /待指派会话/ }), {
      dataTransfer: dtAcpOff,
    });
    fireEvent.dragOver(drawer, { dataTransfer: dtAcpOff });
    expect(dtAcpOff.dropEffect).toBe("none");
    fireEvent.drop(drawer, { dataTransfer: dtAcpOff });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
  });

  it("drops Worker onto an upper session row or workspace group header to open remove confirmation (not blocked by reorder)", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-drop-targets",
      title: "主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = makeSession({
      id: "w-drop-targets",
      title: "待移出 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
    });
    const upperPeer = makeSession({
      id: "upper-peer",
      title: "上方普通会话",
    });
    hub.sessions = [lead, worker, upperPeer];
    hub.selected = lead;

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const workerRow = within(drawer).getByRole("button", { name: /^待移出 Worker$/ });
    const peerRow = screen.getByRole("button", { name: /上方普通会话/ });
    const groupHeading = container.querySelector<HTMLElement>(".session-workspace-heading")!;

    // 1) Drop directly onto an upper session row button -> remove confirmation opens.
    const dtOnRow = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dtOnRow });
    fireEvent.dragOver(peerRow, { dataTransfer: dtOnRow });
    fireEvent.drop(peerRow, { dataTransfer: dtOnRow });
    const dialogFromRow = await screen.findByRole("alertdialog");
    expect(within(dialogFromRow).getByText(/未派发的任务将被撤回/)).toBeVisible();
    await user.click(within(dialogFromRow).getByRole("button", { name: "取消" }));

    // 2) Drop directly onto a workspace group header -> remove confirmation opens.
    const dtOnHeading = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dtOnHeading });
    fireEvent.dragOver(groupHeading, { dataTransfer: dtOnHeading });
    fireEvent.drop(groupHeading, { dataTransfer: dtOnHeading });
    const dialogFromHeading = await screen.findByRole("alertdialog");
    expect(within(dialogFromHeading).getByText(/未派发的任务将被撤回/)).toBeVisible();
    await user.click(within(dialogFromHeading).getByRole("button", { name: "取消" }));
  });

  it("shows live running and pending-task consequences on drag-out even when catalog summary is idle", async () => {
    const user = userEvent.setup();
    const lead = makeSession({
      id: "lead-detail-remove",
      title: "主控",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    // Catalog summary looks idle, but host lead-status reports the worker is running & stoppable.
    const worker = makeSession({
      id: "w-live-running",
      title: "后台运行中 Worker",
      orchestration: { role: "worker", leadId: lead.id, name: "worker-1" },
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
                title: "后台运行中 Worker",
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

    const { container } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const upperTree = container.querySelector<HTMLElement>(".session-directory-tree")!;
    // Wait for lead-status detail to populate.
    await within(drawer).findByRole("button", { name: "停止" });

    const workerRow = within(drawer).getByRole("button", { name: /^后台运行中 Worker$/ });
    const dt = createDataTransfer();
    fireEvent.dragStart(workerRow, { dataTransfer: dt });
    fireEvent.dragOver(upperTree, { dataTransfer: dt });
    fireEvent.drop(upperTree, { dataTransfer: dt });

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText(/当前正在运行的一轮会继续跑完/)).toBeVisible();
    expect(within(confirm).getByText(/未派发的任务将被撤回/)).toBeVisible();
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
  });

  it("adds the eleventh worker on a quick drop without expanding the drawer or showing a warning", async () => {
    const lead = makeSession({
      id: "lead-10",
      title: "十人主控",
      orchestration: { role: "lead", workers: 10, paused: false },
    });
    const tenWorkers = Array.from({ length: 10 }, (_, idx) =>
      makeSession({
        id: `w10-${idx + 1}`,
        title: `Worker ${idx + 1}`,
        orchestration: { role: "worker", leadId: lead.id, name: `w${idx + 1}` },
      }),
    );
    const eleventh = makeSession({ id: "cand-11", agent: "codex", title: "第 11 个会话" });
    hub.sessions = [lead, ...tenWorkers, eleventh];
    hub.selected = lead;
    // Drawer starts collapsed and user drops immediately (before 350ms hover-expand timer).
    useSessionViewStore.setState({ workerDrawerOpen: false });

    hub.refresh = vi.fn(async () => {
      hub.sessions = [
        { ...lead, orchestration: { role: "lead", workers: 11, paused: false } },
        ...tenWorkers,
        { ...eleventh, orchestration: { role: "worker", leadId: lead.id, name: "w11" } },
      ];
    });

    const { container, rerender } = renderDirectory();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    const candRow = screen.getByRole("button", { name: /第 11 个会话/ });

    const dt = createDataTransfer();
    fireEvent.dragStart(candRow, { dataTransfer: dt });
    fireEvent.dragOver(drawer, { dataTransfer: dt });
    fireEvent.drop(drawer, { dataTransfer: dt });

    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledWith({
        operation: "lead-assign-workers",
        sessionId: lead.id,
        workers: [eleventh.id],
      }),
    );
    await waitFor(() => expect(hub.refresh).toHaveBeenCalledTimes(1));
    rerender(
      <AppDialogProvider>
        <SessionDirectory />
      </AppDialogProvider>,
    );
    const toggle = within(drawer).getByRole("button", { name: "Worker (11)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(drawer).queryByRole("status")).toBeNull();
  });
});
