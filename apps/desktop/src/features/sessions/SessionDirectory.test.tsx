// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { remoteRecordId } from "@/features/remote/remote-catalog-store";
import {
  readStateCopy,
  requestReadReview,
  sessionContinuationCopy,
  UserTodoProvider,
} from "@agentkib/session-ui";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import {
  applyConversationCatalogPatch,
  conversationCatalogPatch,
  MANAGED_AGENTS,
  WebClient,
  type Access,
  type ConversationTaskSummary,
} from "@agentkib/web-client";
import { toast } from "sonner";
import { deferred } from "@/test/deferred";
import { api } from "@/core/api";
import {
  AppNavigationProvider,
  type AppNavigationContextValue,
} from "@/features/app/AppNavigationContext";
import { SessionDirectory } from "./SessionDirectory";
import { SessionDirectoryAgentFilter } from "./SessionDirectoryAgentFilter";
import { useSessionHub } from "./SessionHubContext";
import { SessionRowMenu } from "./SessionRowMenu";
import { filterSessions } from "./session-catalog";
import { normalizeDirectoryOrder, useSessionViewStore } from "./session-view-store";

vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: () => ({ data: [{ agent: "antigravity", installed: true }] }),
}));
vi.mock("./SessionHubContext", () => ({ useSessionHub: vi.fn() }));
vi.mock("@agentkib/session-ui", async (original) => {
  const actual = await original<typeof import("@agentkib/session-ui")>();
  return { ...actual, requestReadReview: vi.fn(actual.requestReadReview) };
});
// Row menus have their own tests (SessionRowMenu.test.tsx); they read the host on open only.
vi.mock("./SessionRowMenu", () => ({ SessionRowMenu: vi.fn(() => null) }));
vi.mock("@/features/agents/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <span aria-hidden="true">{agent} icon</span>,
}));

const workspaces = [
  { id: "workspace-a", name: "Design kit", path: "/projects/first/design-kit" },
  { id: "workspace-b", name: "Design kit", path: "/projects/second/design-kit" },
] as WorkspaceSummary[];
type NamedSession = ConversationSessionSummary & { title: string };
const first: NamedSession = {
  id: "first",
  workspace_id: "workspace-a",
  agent: "codex",
  title: "Check sidebar selection",
  availability: "readable",
  archived: false,
  sidechain: false,
};
const second: NamedSession = {
  ...first,
  id: "second",
  workspace_id: "workspace-b",
  agent: "claude-code",
  title: "Inspect token layout",
};
const archived = { ...first, id: "archived", title: "Previous icon review", archived: true };
const metadata = {
  ...second,
  id: "metadata",
  title: "Missing transcript",
  availability: "metadata-only" as const,
};
const unreadState: NonNullable<ConversationSessionSummary["readState"]> = {
  source: "codex-native",
  status: "unread",
  freshness: "current",
  version: "native:unread",
  firstUnread: { type: "result", resultId: "latest-result", turnId: "turn" },
  latestResult: {
    id: "latest-result",
    turnId: "turn",
    itemId: "answer",
    outcome: "completed",
    completedAt: null,
  },
};
let hub: ReturnType<typeof useSessionHub>;

function workspaceHeading(workspace: WorkspaceSummary) {
  const heading = screen
    .getAllByRole("button")
    .find(
      (button) =>
        button.getAttribute("aria-description") === `${workspace.name}\n${workspace.path}`,
    );
  expect(heading).toBeDefined();
  return heading!;
}

function dragEntry(source: Element, target: Element, after = false) {
  const dataTransfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
  Object.defineProperty(target, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      top: 100,
      height: 100,
      bottom: 200,
      left: 0,
      right: 20,
      width: 20,
      x: 0,
      y: 0,
    }),
  });
  fireEvent.dragStart(source, { dataTransfer });
  // jsdom falls back to Event for dragover, dropping clientY from the initializer.
  const over = createEvent.dragOver(target, { dataTransfer });
  Object.defineProperty(over, "clientY", { value: after ? 175 : 125 });
  fireEvent(target, over);
  fireEvent.drop(target, { dataTransfer });
}

function orderedWorkspacePaths(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".session-workspace-heading strong"),
  ).map((heading) => heading.closest("button")?.getAttribute("aria-description")?.split("\n")[1]);
}

async function focusByKeyboard(user: ReturnType<typeof userEvent.setup>, element: Element) {
  for (let step = 0; step < 10 && document.activeElement !== element; step++) await user.tab();
  expect(element).toHaveFocus();
}

describe("SessionDirectory", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    initializeI18n("en-US");
    vi.clearAllMocks();
    localStorage.removeItem("agentkib.session-directory-order");
    localStorage.removeItem("agentkib.session-directory-collapsed-leads");
    localStorage.removeItem("agentkib.worker-drawer-height");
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
      sessions: [first, second, archived, metadata],
      filtered: [],
      selected: first,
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
      }).filter((row) => {
        const host = useSessionViewStore.getState().host;
        return host === "all" || host === (row.remote?.host_id ?? "local");
      }),
    }));
  });
  afterEach(cleanup);

  describe("activity order", () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14, 0, 0, seconds)).toISOString();
    const row = (
      id: string,
      seconds: number,
      agent: NamedSession["agent"] = "codex",
    ): NamedSession => ({ ...first, id, title: "Session " + id, agent, updated_at: at(seconds) });
    const order = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '.session-directory-tree [data-directory-anchor^="session:"]',
        ),
        (entry) => entry.dataset.directoryAnchor?.slice("session:".length),
      );
    function patch(id: string, fields: Record<string, unknown>) {
      const decoded = conversationCatalogPatch({
        catalogPatch: { updates: [{ sessionId: id, workspaceId: first.workspace_id, ...fields }] },
      });
      if (!decoded) throw new Error("Invalid catalog fixture");
      hub.sessions = applyConversationCatalogPatch(hub.sessions, decoded);
    }
    const running = (activityVersion: number) => ({
      activityVersion,
      continuation: { status: "running", executionLocation: "agentkib" },
      externalTurn: null,
    });

    function expectCRunning() {
      expect(
        screen
          .getByRole("button", { name: /^Session C/ })
          .closest("[data-session-menu-row]")
          ?.querySelector(".text-status-running"),
      ).toBeInTheDocument();
    }

    it.each(MANAGED_AGENTS)(
      "O-A1 promotes the unselected %s row only on an activity timestamp",
      (agent) => {
        const b = row("B", 2, "antigravity");
        hub.sessions = [row("A", 3, "antigravity"), b, row("C", 1, agent)];
        hub.selected = undefined;
        const { rerender } = render(<SessionDirectory />);
        expect(order()).toEqual(["A", "B", "C"]);
        fireEvent.click(screen.getByRole("button", { name: /^Session B/ }));
        expect(hub.select).toHaveBeenCalledWith(b.id);
        for (const readState of [
          unreadState,
          { ...unreadState, status: "read" as const, firstUnread: null },
        ]) {
          hub.selected = { ...b, readState: { ...readState, source: "agentkib" } };
          hub.sessions = [hub.sessions[0], hub.selected, hub.sessions[2]];
          rerender(<SessionDirectory />);
          const selected = screen.getByRole("button", { name: /^Session B/ });
          expect(
            selected.closest("[data-session-menu-row]")?.querySelector('[data-unread="true"]') !=
              null,
          ).toBe(readState.status === "unread");
          expect(order()).toEqual(["A", "B", "C"]);
        }
        patch("C", running(1));
        rerender(<SessionDirectory />);
        expectCRunning();
        expect(order()).toEqual(["A", "B", "C"]);
        patch("C", { updatedAt: at(4) });
        rerender(<SessionDirectory />);
        expect(order()).toEqual(["C", "A", "B"]);
        expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();
      },
    );

    it("O-A2 rejects dropping an ordinary row above a pin without freezing its peers", () => {
      hub.sessions = [row("A", 3), row("B", 2), row("C", 1), { ...row("P", 0), pinned: true }];
      hub.selected = undefined;
      const { rerender } = render(<SessionDirectory />);
      dragEntry(
        screen.getByRole("button", { name: /^Session B/ }),
        screen.getByRole("button", { name: /^Session P/ }),
      );
      expect(order()).toEqual(["P", "A", "B", "C"]);
      expect(useSessionViewStore.getState().sessionOrder).toEqual({});
      expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();
      patch("C", { updatedAt: at(4) });
      rerender(<SessionDirectory />);
      expect(order()).toEqual(["P", "C", "A", "B"]);
    });

    it.each([5, 0])(
      "O-A3 keeps a real drag stable and puts an unranked row at t=%i below pins",
      (time) => {
        hub.sessions = [row("A", 3), row("B", 2), row("C", 1), { ...row("P", 0), pinned: true }];
        hub.selected = undefined;
        const { rerender } = render(<SessionDirectory />);
        const snapshot = () =>
          JSON.parse(localStorage.getItem("agentkib.session-directory-order")!).sessionOrder;
        dragEntry(
          screen.getByRole("button", { name: /^Session B/ }),
          screen.getByRole("button", { name: /^Session A/ }),
        );
        expect(order()).toEqual(["P", "B", "A", "C"]);
        const saved = snapshot();
        expect(saved[first.workspace_id]).toContain("C");
        patch("C", { ...running(1), updatedAt: at(4) });
        rerender(<SessionDirectory />);
        expect(order()).toEqual(["P", "B", "A", "C"]);
        expectCRunning();
        hub.sessions = [...hub.sessions, row("D", time)];
        rerender(<SessionDirectory />);
        expect(order()).toEqual(["P", "D", "B", "A", "C"]);
        expect(snapshot()).toEqual(saved);
      },
    );

    it("O-A5 O-A6 keeps the lead and both lists stable on interleaved status frames", () => {
      const lead: NamedSession = {
        ...row("A", 3, "claude-code"),
        orchestration: { role: "lead", workers: 2, paused: false },
      };
      const worker = (id: string, time: number): NamedSession => ({
        ...row(id, time),
        orchestration: { role: "worker", leadId: lead.id, name: id },
      });
      hub.sessions = [lead, row("D", 4), worker("W1", 2), worker("W2", 1)];
      hub.selected = lead;
      useSessionViewStore.setState({ workerDrawerOpen: true });
      const { container, rerender } = render(<SessionDirectory />);
      const copy = sessionContinuationCopy("en-US");
      for (const [i, id] of ["W1", "W2", "W1", "W2", "W1", "W2"].entries()) {
        patch(id, running(i + 1));
        rerender(<SessionDirectory />);
        expect(order()).toEqual(["D", "A"]);
        expect(
          Array.from(
            container.querySelectorAll<HTMLElement>("[data-worker-row]"),
            (n) => n.dataset.workerRow,
          ),
        ).toEqual(["W1", "W2"]);
        expect(container.querySelector("[data-lead-worker-activity] i")).toHaveAttribute(
          "title",
          copy.groupRunning(i === 0 ? 1 : 2),
        );
      }
      patch("W1", {
        ...running(7),
        continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
        updatedAt: at(6),
      });
      rerender(<SessionDirectory />);
      expect(order()).toEqual(["D", "A"]);
      expect(container.querySelector("[data-lead-worker-activity] i")).toHaveClass("bg-amber-500");
    });

    it("O-A6 keeps concurrent ordinary turns stable between activity boundaries", () => {
      hub.sessions = [row("A", 3), row("B", 2)];
      hub.selected = undefined;
      const { rerender } = render(<SessionDirectory />);
      patch("B", { ...running(1), updatedAt: at(4) });
      for (const [i, id] of ["A", "B", "A", "B"].entries()) {
        patch(id, running(i + 2));
        rerender(<SessionDirectory />);
        expect(order()).toEqual(["B", "A"]);
      }
      patch("A", { updatedAt: at(5) });
      rerender(<SessionDirectory />);
      expect(order()).toEqual(["A", "B"]);
    });

    it("O-A7 keeps focus at the fold and signals both hidden states after a real move", () => {
      hub.sessions = Array.from("ABCDEFG", (id, i) => row(id, 7 - i));
      hub.selected = undefined;
      const { rerender } = render(<SessionDirectory />);
      const fifth = screen.getByRole("button", { name: /^Session D/ });
      act(() => fifth.focus());
      fireEvent.keyDown(fifth, { key: "ArrowDown", altKey: true });
      expect(order()).toEqual(["A", "B", "C", "E", "D"]);
      const saved = localStorage.getItem("agentkib.session-directory-order");
      expect(saved).not.toBeNull();
      fireEvent.keyDown(fifth, { key: "ArrowDown", altKey: true });
      expect(fifth).toHaveFocus();
      expect(localStorage.getItem("agentkib.session-directory-order")).toBe(saved);
      patch("F", { ...running(1), updatedAt: at(8) });
      const copy = sessionContinuationCopy("en-US");
      rerender(<SessionDirectory />);
      const more = screen.getByRole("button", { name: /^Show more/ });
      expect(more).toHaveAccessibleName("Show more, " + copy.groupRunning(1));
      expect(more.querySelector("i")).toHaveClass("text-status-running");
      patch("G", {
        ...running(1),
        continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
        updatedAt: at(9),
      });
      rerender(<SessionDirectory />);
      expect(more).toHaveAccessibleName(
        "Show more, " + copy.groupWaiting(1) + ", " + copy.groupRunning(1),
      );
      expect(more.querySelector("i")).toHaveClass("bg-amber-500");
      expect(order()).toEqual(["A", "B", "C", "E", "D"]);
      expect(fifth).toHaveFocus();
    });
  });

  it("passes the lead's directory group to Worker assignment even under an Agent filter", () => {
    const sameProject = { ...second, id: "same-project", workspace_id: first.workspace_id };
    const execution = { ...sameProject, id: "execution", origin: "execution" as const };
    hub.sessions = [first, second, sameProject, execution];
    useSessionViewStore.setState({ agent: "codex" });

    render(<SessionDirectory />);

    const leadMenu = vi
      .mocked(SessionRowMenu)
      .mock.calls.find(([props]) => props.session === first);
    expect(leadMenu?.[0].sessions?.map((item) => item.id)).toEqual([first.id, sameProject.id]);
  });

  it("selects the lead and requests its Connect Terminal panel from the row menu", () => {
    const lead = { ...second, agent: "claude-code" as const };
    hub.sessions = [first, lead];
    render(<SessionDirectory />);

    const leadMenu = vi.mocked(SessionRowMenu).mock.calls.find(([props]) => props.session === lead);
    expect(leadMenu?.[0].onConnectTerminal).toBeDefined();
    act(() => leadMenu?.[0].onConnectTerminal?.());

    expect(hub.select).toHaveBeenCalledExactlyOnceWith(lead.id);
    expect(useSessionViewStore.getState().requestedPanel).toEqual({
      sessionId: lead.id,
      panel: "terminal",
    });
  });

  it.each([false, true])(
    "leaves the removed reader only if it is still selected (%s)",
    (switched) => {
      hub.sessions = [first, second];
      hub.selected = second;
      const view = render(<SessionDirectory />);
      const remove = vi
        .mocked(SessionRowMenu)
        .mock.calls.find(([props]) => props.session === second)?.[0].onRemovedFromList;
      expect(remove).toBeDefined();
      if (switched) {
        hub.selected = first;
        view.rerender(<SessionDirectory />);
      }
      act(() => remove?.());
      expect(hub.refresh).toHaveBeenCalledOnce();
      if (switched) expect(hub.select).not.toHaveBeenCalled();
      else expect(hub.select).toHaveBeenCalledExactlyOnceWith(undefined, true);
    },
  );

  it("opens the target Project Agent lead's actions panel rather than the caller's own session", () => {
    const caller = { ...first, agent: "claude-code" as const, id: "second-lead" };
    const actualOwner = { ...second, agent: "claude-code" as const, id: "actual-owner-lead" };
    hub.sessions = [caller, actualOwner];
    hub.selected = caller;
    render(<SessionDirectory />);

    const callerMenu = vi
      .mocked(SessionRowMenu)
      .mock.calls.find(([props]) => props.session === caller);
    expect(callerMenu?.[0].onOpenLeadPanel).toBeDefined();
    act(() => callerMenu?.[0].onOpenLeadPanel?.(actualOwner.id));

    expect(hub.select).toHaveBeenCalledExactlyOnceWith(actualOwner.id);
    expect(useSessionViewStore.getState().requestedPanel).toEqual({
      sessionId: actualOwner.id,
      panel: "actions",
    });
  });

  it("keeps unread dots on ordinary rows without a duplicate review card", () => {
    hub.sessions = [{ ...first, readState: unreadState }, second];
    const { container } = render(<SessionDirectory />);
    expect(screen.queryByRole("region", { name: readStateCopy("en-US").pending })).toBeNull();
    expect(screen.getAllByText(first.title)).toHaveLength(1);
    expect(screen.getByRole("button", { name: readStateCopy("en-US").pending })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      container.querySelector('.session-directory-trailing [data-unread="true"]'),
    ).not.toBeNull();
  });

  it("shows unread dots per Agent and clears them after the last unread session is read", () => {
    const unreadFirst = { ...first, readState: unreadState };
    const unreadOther = { ...first, id: "other-codex", readState: unreadState };
    const readState = { ...unreadState, status: "read" as const, firstUnread: null };
    hub.sessions = [unreadFirst, unreadOther, second];
    useSessionViewStore.setState({ agent: "claude-code" });
    const { rerender } = render(<SessionDirectory />);
    const agents = within(screen.getByRole("group", { name: tr("conversations.agentFilter") }));
    const all = agents.getByRole("button", { name: tr("sessions.allAgents") });
    const codex = agents.getByRole("button", { name: "Codex" });
    const claude = agents.getByRole("button", { name: "Claude Code" });

    expect(codex).toHaveAccessibleDescription(readStateCopy("en-US").unread);
    expect(codex.querySelector("[data-unread]")).toHaveClass("bg-status-running");
    expect(claude.querySelector("[data-unread]")).toBeNull();
    expect(all.querySelector("[data-unread]")).toBeNull();

    hub.sessions = [{ ...unreadFirst, readState }, unreadOther, second];
    rerender(<SessionDirectory />);
    expect(codex.querySelector("[data-unread]")).toBeInTheDocument();

    hub.sessions = [
      { ...unreadFirst, readState },
      { ...unreadOther, readState },
      { ...second, readState: unreadState },
    ];
    rerender(<SessionDirectory />);
    expect(codex.querySelector("[data-unread]")).toBeNull();
    expect(codex).not.toHaveAttribute("aria-description");
    expect(claude.querySelector("[data-unread]")).toBeInTheDocument();
  });

  it("toggles all unread rows including running, manually unread and stale states", () => {
    const rows: NamedSession[] = [
      { ...first, title: "Completed unread", readState: unreadState },
      {
        ...first,
        id: "running-unread",
        title: "Running unread",
        continuation: { status: "running", executionLocation: "agentkib" },
        readState: unreadState,
      },
      {
        ...first,
        id: "manual-unread",
        title: "Manual unread",
        readState: { ...unreadState, latestResult: null, firstUnread: { type: "threadStart" } },
      },
      {
        ...first,
        id: "stale-unread",
        title: "Stale unread",
        readState: { ...unreadState, freshness: "stale" },
      },
      {
        ...second,
        title: "Already read",
        readState: { ...unreadState, status: "read", firstUnread: null },
      },
      {
        ...second,
        id: "unknown-read-state",
        title: "Unknown reading state",
        readState: { ...unreadState, status: "unknown", version: null, firstUnread: null },
      },
    ];
    hub.sessions = rows;
    render(<SessionDirectory />);
    const bell = screen.getByRole("button", { name: readStateCopy("en-US").pending });
    fireEvent.click(bell);
    expect(bell).toHaveAttribute("aria-pressed", "true");
    for (const row of rows.slice(0, 4)) expect(screen.getByText(row.title)).toBeVisible();
    expect(screen.queryByText("Already read")).toBeNull();
    expect(screen.queryByText("Unknown reading state")).toBeNull();
    expect(hub.select).not.toHaveBeenCalled();
    fireEvent.click(bell);
    expect(bell).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Already read")).toBeVisible();
    expect(screen.getByText("Unknown reading state")).toBeVisible();
  });

  it("combines unread filtering with the existing agent and record filters", () => {
    hub.sessions = [
      { ...first, readState: unreadState },
      { ...second, readState: unreadState },
      { ...second, id: "read-second", title: "Read Claude" },
      {
        ...second,
        id: "archived-second",
        title: "Archived unread Claude",
        archived: true,
        readState: unreadState,
      },
    ];
    useSessionViewStore.setState({ agent: "claude-code" });
    render(<SessionDirectory />);
    fireEvent.click(screen.getByRole("button", { name: readStateCopy("en-US").pending }));
    expect(screen.getByText(second.title)).toBeVisible();
    expect(screen.queryByText(first.title)).toBeNull();
    expect(screen.queryByText("Read Claude")).toBeNull();
    expect(screen.queryByText("Archived unread Claude")).toBeNull();
    act(() => useSessionViewStore.getState().setFilter("archived"));
    expect(screen.getByText("Archived unread Claude")).toBeVisible();
    expect(screen.queryByText(second.title)).toBeNull();
    expect(useSessionViewStore.getState()).toMatchObject({
      agent: "claude-code",
      unreadOnly: true,
    });
  });

  it("temporarily opens unread results without changing saved project collapse state", () => {
    hub.sessions = [{ ...first, readState: unreadState }, second];
    const collapsed = { "workspace-a": true, "workspace-b": true };
    useSessionViewStore.setState({ collapsed });
    render(<SessionDirectory />);
    expect(screen.queryByText(first.title)).toBeNull();
    const bell = screen.getByRole("button", { name: readStateCopy("en-US").pending });
    fireEvent.click(bell);
    expect(screen.getByText(first.title)).toBeVisible();
    expect(workspaceHeading(workspaces[0])).toHaveAttribute("aria-expanded", "true");
    expect(useSessionViewStore.getState().collapsed).toEqual(collapsed);
    fireEvent.click(bell);
    expect(workspaceHeading(workspaces[0])).toHaveAttribute("aria-expanded", "false");
    expect(useSessionViewStore.getState().collapsed).toEqual(collapsed);
  });

  it("keeps unread results within the selected computer", () => {
    const remoteWorkspace: WorkspaceSummary = {
      ...workspaces[0],
      id: "remote-workspace",
      name: "Remote project",
      remote: {
        host_id: "other-computer",
        host_name: "Other computer",
        original_id: "native-workspace",
        online: true,
        last_synced_at: "",
      },
    };
    hub.workspaces = [...workspaces, remoteWorkspace];
    hub.sessions = [
      { ...first, readState: unreadState },
      {
        ...first,
        id: "remote-unread",
        title: "Remote unread",
        workspace_id: remoteWorkspace.id,
        remote: { ...remoteWorkspace.remote!, original_id: "native-thread" },
        readState: unreadState,
      },
    ];
    useSessionViewStore.setState({ host: "other-computer" });
    render(<SessionDirectory />);
    fireEvent.click(screen.getByRole("button", { name: readStateCopy("en-US").pending }));
    expect(screen.getByText("Remote unread")).toBeVisible();
    expect(screen.queryByText(first.title)).toBeNull();
    expect(useSessionViewStore.getState()).toMatchObject({
      host: "other-computer",
      unreadOnly: true,
    });
  });

  it("removes a newly read row from unread results without requesting a selection change", () => {
    const row = { ...first, readState: unreadState };
    hub.sessions = [row, second];
    hub.selected = row;
    useSessionViewStore.setState({ unreadOnly: true });
    const view = render(<SessionDirectory />);
    expect(screen.getByText(first.title)).toBeVisible();
    hub.sessions = [{ ...row, readState: { ...unreadState, status: "read" } }, second];
    hub.selected = hub.sessions[0];
    view.rerender(<SessionDirectory />);
    expect(screen.queryByText(first.title)).toBeNull();
    expect(hub.select).not.toHaveBeenCalled();
    expect(hub.selected?.id).toBe(row.id);
  });

  it.each([false, true])(
    "requests the displayed unread result only when entered from the filter (remote=%s)",
    (remote) => {
      const row: ConversationSessionSummary = {
        ...first,
        readState: unreadState,
        ...(remote
          ? {
              remote: {
                host_id: "other-computer",
                host_name: "Other computer",
                original_id: "native-thread",
                online: true,
                last_synced_at: "",
              },
            }
          : {}),
      };
      hub.sessions = [row];
      render(<SessionDirectory />);
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${first.title}`) }));
      expect(requestReadReview).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: readStateCopy("en-US").pending }));
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${first.title}`) }));
      expect(requestReadReview).toHaveBeenCalledExactlyOnceWith(
        row.id,
        row.readState,
        remote ? "remote:other-computer" : "desktop-local",
      );
      expect(hub.select).toHaveBeenLastCalledWith(row.id);
    },
  );

  it("shows one source notice above all workspace groups and retains any real warning", () => {
    hub.statuses = workspaces.map((workspace, index) => ({
      workspace_id: workspace.id,
      agent: "antigravity",
      freshness: "unavailable",
      session_count: index,
      error_key: "errors.conversations.sourceUnavailable",
    }));
    const { container } = render(<SessionDirectory />);
    const warning = screen.getByRole("alert");
    expect(
      screen.getAllByText(tr("sessions.sourceUnavailable", { agent: "Antigravity" })),
    ).toHaveLength(1);
    expect(warning.closest(".session-workspace")).toBeNull();
    expect(warning.closest(".session-directory-tree")).toBe(
      container.querySelector(".session-directory-tree"),
    );
    expect(warning).toHaveClass("text-warning");
    expect(
      warning.compareDocumentPosition(workspaceHeading(workspaces[0])) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(hub.refresh).toHaveBeenCalledOnce();
    act(() => {
      useSessionViewStore.setState({ collapsed: { "workspace-a": true, "workspace-b": true } });
    });
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("combines source, workspace scan, and catalog failures in one directory disclosure", () => {
    hub.workspaces = [workspaces[0], { ...workspaces[1], name: "Design docs" }];
    hub.errors = Object.fromEntries(
      hub.workspaces.map((workspace) => [workspace.id, "Workspace scan unavailable"]),
    );
    hub.catalogError = "Reading the session directory timed out.";
    hub.statuses = [
      {
        workspace_id: workspaces[0].id,
        agent: "antigravity",
        freshness: "unavailable",
        session_count: 1,
        error_key: "errors.conversations.sourceUnavailable",
        error_detail: JSON.stringify(["antigravity-acp-list"]),
      },
    ];
    const { container } = render(<SessionDirectory />);
    const tree = within(container.querySelector<HTMLElement>(".session-directory-tree")!);
    expect(tree.getByText(tr("sessions.partialFailure", { count: 2 }))).toBeVisible();
    expect(tree.queryByText("Workspace scan unavailable")).toBeNull();
    const details = tree.getAllByRole("button", { name: tr("common.details") });
    expect(details).toHaveLength(1);
    fireEvent.click(details[0]);
    expect(tree.getAllByText("Workspace scan unavailable")).toHaveLength(1);
    expect(tree.getByText("Design kit, Design docs")).toBeVisible();
    expect(tree.getByText("Reading the session directory timed out.")).toBeVisible();
    expect(tree.getByText("The ACP session list could not be read.")).toBeVisible();
    const retry = tree.getAllByRole("button", { name: tr("sessions.retry") });
    expect(retry).toHaveLength(1);
    fireEvent.click(retry[0]);
    expect(hub.refresh).toHaveBeenCalledWith({ skipCatalogRead: true });
    expect(hub.retryCatalogRead).toHaveBeenCalledOnce();
  });

  it("keeps empty source notices in the scroll tree and honors installation, host and Agent filters", () => {
    hub.sessions = [];
    hub.workspaces = [
      { ...workspaces[0], name: "Visible source" },
      { ...workspaces[1], name: "Uninstalled source" },
    ];
    hub.statuses = [
      {
        workspace_id: workspaces[0].id,
        agent: "antigravity",
        freshness: "unavailable",
        session_count: 0,
        error_key: "errors.conversations.sourceUnavailable",
      },
      {
        workspace_id: workspaces[1].id,
        agent: "codex",
        freshness: "unavailable",
        session_count: 0,
        error_key: "errors.conversations.sourceUnavailable",
      },
    ];
    const { container, rerender } = render(<SessionDirectory />);
    const text = tr("sessions.sourceUnavailable", { agent: "Antigravity" });
    expect(screen.getByText(text).closest(".session-directory-tree")).toBe(
      container.querySelector(".session-directory-tree"),
    );
    expect(screen.queryByText("Visible source")).toBeNull();
    expect(screen.queryByText("Uninstalled source")).toBeNull();
    hub.sessions = [first, second];
    rerender(<SessionDirectory onMenuOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(screen.queryByText(text)).toBeNull();
    act(() => {
      useSessionViewStore.getState().setAgent("all");
      useSessionViewStore.getState().setHost("remote-fixture");
    });
    expect(screen.queryByText(text)).toBeNull();
  });

  it("does not carry another computer's source warning into the selected computer", () => {
    hub.sessions = [first, second];
    hub.workspaces = [
      workspaces[0],
      {
        ...workspaces[1],
        remote: {
          host_id: "remote-fixture",
          host_name: "Test computer",
          original_id: "remote-workspace",
          online: false,
          last_synced_at: "",
        },
      },
    ];
    hub.statuses = workspaces.map((workspace, index) => ({
      workspace_id: workspace.id,
      agent: "antigravity",
      freshness: "unavailable",
      session_count: index,
      error_key: "errors.conversations.sourceUnavailable",
    }));
    render(<SessionDirectory />);
    expect(screen.getByRole("alert")).toHaveTextContent("Antigravity");
    act(() => useSessionViewStore.getState().setHost("local"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Antigravity");
    act(() => useSessionViewStore.getState().setHost("remote-fixture"));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Antigravity");
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows listing counts in the filter menu in %s, independent of record and unread filters",
    async (locale) => {
      await initializeI18n(locale);
      useSessionViewStore.setState({ filter: "metadata", unreadOnly: true });
      try {
        render(<SessionDirectory />);
        await userEvent
          .setup()
          .click(screen.getByRole("button", { name: tr("sessions.directoryOptions") }));
        const menu = await screen.findByRole("menu");
        for (const [kind, count] of [
          ["current", "2"],
          ["archived", "1"],
          ["metadata", "1"],
          ["all", "4"],
        ]) {
          const label = tr(`conversations.filter.${kind}`);
          expect(
            within(menu).getByRole("menuitemradio", { name: `${label} ${count}` }),
          ).toBeVisible();
        }
        expect(hub.select).not.toHaveBeenCalled();
      } finally {
        await initializeI18n("en-US");
      }
    },
  );

  it("keeps unknown listing counts as placeholders until a catalog is available", async () => {
    hub.ready = false;
    hub.usable = false;
    render(<SessionDirectory />);
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: tr("sessions.directoryOptions") }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByText("—")).toHaveLength(4);
    expect(within(menu).queryByText("0")).toBeNull();
  });

  it("shows a single directory empty state before opening the filter menu", () => {
    hub.sessions = [];
    render(<SessionDirectory />);
    expect(screen.getByText(tr("sessions.noSessions"))).toBeVisible();
    expect(screen.queryByText("Recently updated")).toBeNull();
  });

  it("keeps same-named workspace groups separate and exposes paths and the current session", () => {
    render(<SessionDirectory />);
    expect(screen.getAllByRole("button", { name: /Design kit/ })).toHaveLength(2);
    for (const workspace of workspaces) {
      expect(workspaceHeading(workspace)).toHaveAttribute("aria-expanded", "true");
    }
    const current = screen.getByRole("button", { name: /Check sidebar selection/ });
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveTextContent("codex icon");
    expect(current).not.toHaveTextContent("Codex ·");
    expect(current.querySelector("small")).toBeNull();
    // A readable session has no record word: just the Agent.
    expect(current.getAttribute("aria-description")).toContain("\nCodex\n");
    expect(current.getAttribute("aria-description")).not.toMatch(/Readable|history content/i);
    expect(current.getAttribute("aria-description")).toContain(workspaces[0].path);
    const other = screen.getByRole("button", { name: /Inspect token layout/ });
    expect(other).not.toHaveAttribute("aria-current");
    fireEvent.click(other);
    expect(hub.select).toHaveBeenCalledWith(second.id);
  });

  it("keeps worktree details in the project hover card and an icon-only session mark", async () => {
    const user = userEvent.setup();
    const checkout = {
      repository_group_id: "repo",
      kind: "primary" as const,
      primary_path: "/projects/atlas",
      name: null,
      branch: "main",
      status: "present" as const,
    };
    hub.workspaces = [
      { ...workspaces[0], id: "main", name: "atlas", path: "/projects/atlas", checkout },
      {
        ...workspaces[1],
        id: "h1a",
        name: "atlas",
        path: "/codex/worktrees/h1a/atlas",
        checkout: { ...checkout, kind: "worktree", name: "h1a", branch: "codex/h1a" },
      },
    ];
    const worktree = {
      repository_group_id: "repo",
      name: "h1a",
      path: "/codex/worktrees/h1a/atlas",
      branch: "codex/h1a",
      status: "present" as const,
    };
    hub.sessions = [
      { ...first, workspace_id: "main" },
      { ...second, workspace_id: "h1a", worktree },
      {
        ...second,
        id: "gone",
        title: "Old harness run",
        workspace_id: "h1a",
        worktree: { ...worktree, name: "h2", path: "/codex/worktrees/h2/atlas", status: "deleted" },
      },
    ];
    hub.selected = undefined;
    const { container } = render(<SessionDirectory />);
    const headings = container.querySelectorAll(".session-workspace-heading");
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent(/^atlas$/);
    expect(headings[0].getAttribute("aria-description")).toContain("h1a\nh2");
    const present = tr("sessions.worktree.present", {
      name: "h1a",
      branch: "codex/h1a",
      path: worktree.path,
    });
    const mark = screen.getByRole("img", { name: present });
    expect(mark).toHaveAttribute("title", present);
    expect(mark).not.toHaveTextContent("h1a");
    expect(screen.getByRole("button", { name: /Inspect token layout/ })).toHaveAttribute(
      "aria-description",
      expect.stringContaining(present),
    );
    const deleted = screen.getByRole("img", {
      name: tr("sessions.worktree.deleted", { name: "h2", path: "/codex/worktrees/h2/atlas" }),
    });
    expect(deleted).toHaveClass("opacity-45");
    expect(
      screen
        .getByRole("button", { name: /Check sidebar selection/ })
        .querySelector("[data-worktree-mark]"),
    ).toBeNull();
    // Revealing a worktree session opens its repository's group, not its own workspace's.
    act(() => useSessionViewStore.setState({ collapsed: { main: true } }));
    expect(headings[0]).toHaveAttribute("aria-expanded", "false");
    act(() => useSessionViewStore.getState().revealSession(hub.sessions[2]));
    expect(container.querySelector(".session-workspace-heading")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(useSessionViewStore.getState().revealedSessionId).toBeUndefined();
    await user.hover(container.querySelector(".session-workspace-heading")!);
    const card = await screen.findByRole("tooltip");
    expect(card).toHaveTextContent("/projects/atlas");
    expect(card).toHaveTextContent(tr("workspace.worktrees", { count: 2 }));
    expect(card).toHaveTextContent("h1a");
    expect(card).toHaveTextContent("h2");
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows only one aggregate status on a folded project, without inline counts, in %s",
    (locale) => {
      initializeI18n(locale);
      const copy = sessionContinuationCopy(locale);
      hub.sessions = [
        {
          ...first,
          continuation: { status: "running", executionLocation: "agentkib" },
        },
        {
          ...first,
          id: "approval",
          title: "Approval needed",
          continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
        },
        second,
      ];
      hub.selected = undefined;
      render(<SessionDirectory />);
      const heading = workspaceHeading(workspaces[0]);
      const projectName = heading.querySelector("strong")!.textContent!;
      const label = `${copy.groupWaiting(1)}, ${copy.groupRunning(1)}`;
      expect(heading.textContent).toBe(projectName);
      expect(within(heading).queryByTitle(label)).toBeNull();

      fireEvent.click(heading);
      expect(heading).toHaveAttribute("aria-expanded", "false");
      expect(within(heading).getByTitle(label)).toHaveAttribute("aria-hidden", "true");
      expect(heading).toHaveAccessibleName(expect.stringContaining(label));
      expect(heading.querySelectorAll("i[title]")).toHaveLength(1);

      fireEvent.click(heading);
      expect(heading).toHaveAttribute("aria-expanded", "true");
      expect(within(heading).queryByTitle(label)).toBeNull();
      expect(heading.textContent).toBe(projectName);
      const idleHeading = workspaceHeading(workspaces[1]);
      const idleName = idleHeading.querySelector("strong")!.textContent!;
      fireEvent.click(idleHeading);
      expect(idleHeading).toHaveAttribute("aria-expanded", "false");
      expect(idleHeading.textContent).toBe(idleName);
      expect(idleHeading.querySelector("i[title]")).toBeNull();
      initializeI18n("en-US");
    },
  );

  it("opens a session details card from keyboard focus without selecting the session", async () => {
    const user = userEvent.setup();
    render(<SessionDirectory />);
    const entry = screen.getByRole("button", { name: /Check sidebar selection/ });
    await focusByKeyboard(user, entry);
    await waitFor(() =>
      expect(screen.getByRole("tooltip")).toHaveTextContent("Check sidebar selection"),
    );
    const card = screen.getByRole("tooltip");
    expect(card).toHaveTextContent("Check sidebar selection");
    expect(card).toHaveTextContent("Codex");
    expect(card).toHaveTextContent(workspaces[0].path);
    expect(hub.select).not.toHaveBeenCalled();
  });

  it("marks a Project Agent and names it on each of its Workers", async () => {
    const user = userEvent.setup();
    hub.sessions = [
      {
        ...first,
        agent: "claude-code",
        title: "Release plan",
        orchestration: { role: "lead", workers: 1, paused: false },
      },
      { ...second, orchestration: { role: "worker", leadId: first.id, name: "api" } },
    ];
    render(<SessionDirectory />);
    const workerOf = tr("sessions.workerOf", { lead: "Release plan" });
    expect(workerOf).not.toContain("api");
    expect(workerOf).not.toContain("{{");
    // Marks to be seen, not only read out: outside the row's screen-reader-only details.
    expect(
      screen.getByRole("img", { name: tr("sessions.projectAgent") }).closest(".sr-only"),
    ).toBeNull();
    expect(screen.getByRole("img", { name: workerOf }).closest(".sr-only")).toBeNull();
    // The Worker's details card says whom it works for.
    await focusByKeyboard(user, screen.getByRole("button", { name: /Inspect token layout/ }));
    await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent(workerOf));
    cleanup();
    hub.sessions = [
      { ...first, orchestration: { role: "lead", workers: 1, paused: true } },
      // Its Project Agent is not in this list.
      { ...second, orchestration: { role: "worker", leadId: "elsewhere", name: "api" } },
    ];
    render(<SessionDirectory />);
    expect(
      screen.getByRole("img", { name: tr("sessions.projectAgentPaused") }),
    ).toBeInTheDocument();
    const unlistedLeadWorkerOf = tr("sessions.workerOf", { lead: tr("sessions.projectAgent") });
    expect(unlistedLeadWorkerOf).not.toContain("api");
    expect(screen.getByRole("img", { name: unlistedLeadWorkerOf })).toBeInTheDocument();
  });

  it("moves same-workspace workers into the bottom drawer and removes the upper vertical worker tree", () => {
    hub.sessions = [
      {
        ...first,
        agent: "claude-code",
        title: "Release lead",
        orchestration: { role: "lead", workers: 1, paused: false },
      },
      {
        ...first,
        id: "nested-worker",
        agent: "codex",
        title: "Frontend worker task",
        orchestration: { role: "worker", leadId: first.id, name: "frontend" },
      },
    ];
    hub.selected = hub.sessions[0];
    useSessionViewStore.setState({ workerDrawerOpen: true });
    const { container } = render(<SessionDirectory />);
    expect(screen.getByRole("img", { name: tr("sessions.projectAgent") })).toBeInTheDocument();
    expect(container.querySelector('[data-nested-worker="true"]')).toBeNull();
    expect(container.querySelector("[data-lead-workers-group]")).toBeNull();
    expect(container.querySelector('[data-lead-worker-count="1"]')).not.toBeNull();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(within(drawer).getByText("Frontend worker task")).toBeVisible();
  });

  it("marks a Project Agent whose delegation is recovering", () => {
    hub.sessions = [
      {
        ...first,
        orchestration: { role: "lead", workers: 1, paused: true, recovering: true },
      },
    ];
    render(<SessionDirectory />);
    expect(
      screen.getByRole("img", { name: tr("sessions.projectAgentRecovering") }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("img", { name: tr("sessions.projectAgentPaused") }),
    ).not.toBeInTheDocument();
  });

  it("shows program-started sessions only after the directory option is turned on", async () => {
    const user = userEvent.setup();
    const pen = { ...second, id: "pen", title: "Pen design run", origin: "execution" as const };
    hub.sessions = [first, pen];
    vi.mocked(useSessionHub).mockImplementation(() => {
      const visibility = { execution: useSessionViewStore.getState().execution };
      const sessions = hub.sessions.filter(
        (session) => session.origin !== "execution" || visibility.execution,
      );
      return {
        ...hub,
        visibility,
        sessions,
        filtered: filterSessions(sessions, hub.workspaces, {
          ...useSessionViewStore.getState(),
          query: "",
        }),
      };
    });
    const { rerender } = render(<SessionDirectory />);
    expect(screen.queryByText("Pen design run")).toBeNull();
    await user.click(screen.getByRole("button", { name: tr("sessions.directoryOptions") }));
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: tr("sessions.showExecution") }),
    );
    rerender(<SessionDirectory />);
    expect(useSessionViewStore.getState().execution).toBe(true);
    expect(screen.getByRole("button", { name: /Pen design run/ })).toBeInTheDocument();
    expect(
      screen.getAllByRole("img", { name: tr("sessions.executionSession") }).length,
    ).toBeGreaterThan(0);
    await user.click(
      screen.getByRole("button", {
        name: `${tr("sessions.hideExecution")}: ${tr("sessions.executionSession")}`,
      }),
    );
    rerender(<SessionDirectory />);
    expect(useSessionViewStore.getState().execution).toBe(false);
    expect(screen.queryByText("Pen design run")).toBeNull();
  });

  it("moves the single-select Agent filter above the directory and keeps other filters in its menu", async () => {
    const user = userEvent.setup();
    const onMenuOpenChange = vi.fn();
    const { container } = render(<SessionDirectory onMenuOpenChange={onMenuOpenChange} />);
    const agents = within(screen.getByRole("group", { name: tr("conversations.agentFilter") }));
    const all = agents.getByRole("button", { name: tr("sessions.allAgents") });
    const codex = agents.getByRole("button", { name: "Codex" });
    const claude = agents.getByRole("button", { name: "Claude Code" });
    const toolbar = container.querySelector("[data-session-directory-toolbar]")!;
    const newSession = screen.getByRole("button", { name: tr("sessions.newConversation") });
    expect(all.compareDocumentPosition(newSession) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      newSession.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(newSession).toHaveAttribute("aria-keyshortcuts", "Control+N");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText("Local history")).toBeNull();
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Inspect token layout/ })).toBeTruthy();
    expect(all).toHaveAttribute("aria-pressed", "true");
    claude.focus();
    await user.keyboard("{Enter}");
    expect(claude).toHaveAttribute("aria-pressed", "true");
    expect(codex).toHaveAttribute("aria-pressed", "false");
    expect(all).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: /Check sidebar selection/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Inspect token layout/ })).toBeTruthy();
    screen.getByRole("button", { name: tr("sessions.directoryOptions") }).focus();
    await user.keyboard("{ArrowDown}");
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true, expect.anything());
    expect(screen.getByRole("menu").parentElement).toHaveClass("z-80");
    expect(
      screen.queryByRole("menuitem", { name: tr("conversations.agentFilter") }),
    ).not.toBeInTheDocument();
    (await screen.findByRole("menuitemradio", { name: "No history content 1" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: /Inspect token layout/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Missing transcript/ })).toBeTruthy();
    screen.getByRole("button", { name: tr("sessions.directoryOptions") }).focus();
    await user.keyboard("{ArrowDown}");
    (await screen.findByRole("menuitem", { name: "Reset filters" })).focus();
    await user.keyboard("{Enter}");
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false, expect.anything());
    expect(useSessionViewStore.getState().agent).toBe("all");
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(useSessionViewStore.getState().filter).toBe("current");
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toBeTruthy();
  });

  it.each([
    { kind: "no Agent", sessions: [] },
    { kind: "one Agent", sessions: [first, archived] },
  ])("hides the Agent strip with $kind in the directory", ({ sessions }) => {
    hub.sessions = sessions;
    render(<SessionDirectory />);
    expect(screen.getByRole("button", { name: tr("sessions.directoryOptions") })).toBeVisible();
    expect(
      screen.queryByRole("group", { name: tr("conversations.agentFilter") }),
    ).not.toBeInTheDocument();
  });

  it("resets the hidden Agent filter when its last conversation disappears", () => {
    useSessionViewStore.setState({ agent: "claude-code" });
    const { rerender } = render(<SessionDirectory />);
    expect(screen.queryByRole("button", { name: /Check sidebar selection/ })).toBeNull();
    hub.sessions = [first];
    rerender(<SessionDirectory onMenuOpenChange={vi.fn()} />);
    expect(useSessionViewStore.getState().agent).toBe("all");
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toBeVisible();
  });

  it("clears the Agent independently using the strip and keeps the history filter chip", async () => {
    useSessionViewStore.setState({ agent: "claude-code", filter: "metadata" });
    const user = userEvent.setup();
    render(<SessionDirectory />);
    expect(
      screen.queryByRole("button", { name: `${tr("sessions.clearAgentFilter")}: Claude Code` }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: tr("sessions.allAgents") }));
    expect(useSessionViewStore.getState().agent).toBe("all");
    expect(useSessionViewStore.getState().filter).toBe("metadata");
    expect(screen.getByRole("button", { name: /Missing transcript/ })).toBeTruthy();
    await user.click(
      screen.getByRole("button", {
        name: `${tr("sessions.clearRecordFilter")}: No history content`,
      }),
    );
    expect(useSessionViewStore.getState().filter).toBe("current");
    expect(screen.queryByRole("button", { name: /Missing transcript/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toBeTruthy();
  });

  it("compacts a folder in order and reverses an interrupted Agent filter from its current progress", async () => {
    hub.sessions = [first, first, second, first].map((session, index) => ({
      ...session,
      workspace_id: first.workspace_id,
      id: `entry-${index + 1}`,
      title: `Entry ${index + 1}`,
    }));
    vi.stubGlobal("CSS", { supports: () => true });
    const originalBounds = HTMLElement.prototype.getBoundingClientRect;
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches(".session-workspace-heading, .session-directory-row")) {
          const slot = this.parentElement;
          const start =
            Number.parseFloat(slot?.style.getPropertyValue("--directory-agent-fold-from") ?? "") ||
            0;
          const delta =
            Number.parseFloat(slot?.style.getPropertyValue("--directory-agent-fold-delta") ?? "") ||
            0;
          const tree = this.closest<HTMLElement>(".session-directory-tree");
          const progress = Number(
            tree?.style.getPropertyValue("--directory-agent-filter-progress"),
          );
          return new DOMRect(0, start + delta * progress, 200, 32);
        }
        return originalBounds.call(this);
      });
    try {
      const { container } = render(<SessionDirectory />);
      const tree = container.querySelector<HTMLElement>(".session-directory-tree")!;
      const animate = vi.fn(() => {
        let resolve!: () => void;
        const finished = new Promise<void>((done) => {
          resolve = done;
        });
        return { finished, cancel: vi.fn(), resolve };
      });
      Object.defineProperty(tree, "animate", { value: animate });
      const rows = () => Array.from(tree.querySelectorAll<HTMLElement>(".session-directory-row"));

      fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(rows().map((row) => row.dataset.directoryAnchor)).toEqual([
        "session:entry-1",
        "session:entry-2",
        "session:entry-3",
        "session:entry-4",
      ]);
      expect(rows()[2].parentElement).not.toHaveAttribute("data-directory-agent-slot");
      expect(rows()[3].parentElement).toHaveAttribute("inert");
      expect(rows()[3].parentElement).toHaveStyle("--directory-agent-slot-delta: -1");
      expect(rows()[0].parentElement).toHaveStyle("--directory-agent-fold-delta: -16px");
      expect(rows()[3].parentElement).toHaveStyle("--directory-agent-fold-delta: -48px");
      expect(screen.queryByRole("button", { name: /^Entry 4/ })).not.toBeInTheDocument();

      tree.style.setProperty("--directory-agent-filter-progress", "0.5");
      fireEvent.click(screen.getByRole("button", { name: tr("sessions.allAgents") }));
      expect(animate).toHaveBeenCalledTimes(2);
      expect(animate.mock.results[0].value.cancel).toHaveBeenCalledOnce();
      expect(rows()[3].parentElement).toHaveStyle("--directory-agent-slot-start: 0.5");
      expect(rows()[3].parentElement).toHaveStyle("--directory-agent-slot-delta: 0.5");
      expect(rows()[3].parentElement).toHaveStyle("--directory-agent-fold-from: -24px");
      await act(async () => animate.mock.results[0].value.resolve());
      expect(tree).toHaveAttribute("data-directory-agent-motion");
      await act(async () => animate.mock.results[1].value.resolve());
      expect(tree).not.toHaveAttribute("data-directory-agent-motion");
      expect(rows()).toHaveLength(4);
    } finally {
      bounds.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("limits project roots, keeps a selected worker's lead, and keeps expansion across remounts", () => {
    const roots: NamedSession[] = Array.from({ length: 8 }, (_, index) => ({
      ...first,
      id: `project-${index + 1}`,
      title: `Project session ${index + 1}`,
    }));
    const lead = roots[6];
    lead.orchestration = { role: "lead", workers: 2, paused: false };
    const worker = {
      ...first,
      id: "hidden-worker",
      title: "Eighth worker",
      orchestration: { role: "worker" as const, leadId: lead.id, name: "review" },
    };
    const otherWorker = {
      ...worker,
      id: "waiting-worker",
      title: "Approval worker",
      continuation: {
        status: "awaiting-approval" as const,
        executionLocation: "agentkib" as const,
      },
    };
    hub.sessions = [...roots, worker, otherWorker, second];
    hub.selected = roots[0];
    const { container, rerender, unmount } = render(<SessionDirectory />);
    const more = () => screen.getByRole("button", { name: /^Show more/ });
    expect(screen.getAllByRole("button", { name: /^Project session/ })).toHaveLength(5);
    expect(more()).toHaveAccessibleName(
      `Show more, ${sessionContinuationCopy("en-US").groupWaiting(1)}`,
    );

    hub.selected = worker;
    act(() => useSessionViewStore.getState().revealSession(worker));
    rerender(<SessionDirectory />);
    expect(screen.getByRole("button", { name: /^Project session 7/ })).toBeVisible();
    const drawer = container.querySelector<HTMLElement>("[data-worker-drawer]")!;
    expect(within(drawer).getByRole("button", { name: /^Eighth worker$/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.queryByRole("button", { name: /^Project session 6/ })).not.toBeInTheDocument();

    fireEvent.click(more());
    expect(screen.getAllByRole("button", { name: /^Project session/ })).toHaveLength(8);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    unmount();
    hub.selected = second;
    render(<SessionDirectory />);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getAllByRole("button", { name: /^Project session/ })).toHaveLength(5);
  });

  it("keeps collapsed reordering inside the visible prefix and lists every unread result", () => {
    const rows = Array.from({ length: 8 }, (_, index) => ({
      ...first,
      id: `root-${index + 1}`,
      title: `Root ${index + 1}`,
      readState: unreadState,
    }));
    hub.sessions = rows;
    hub.selected = rows[7];
    const { container } = render(<SessionDirectory />);
    const fifth = screen.getByRole("button", { name: /^Root 5/ });
    const selected = screen.getByRole("button", { name: /^Root 8/ });
    expect(selected).toHaveAttribute("draggable", "false");
    act(() => fifth.focus());
    fireEvent.keyDown(fifth, { altKey: true, key: "ArrowDown" });
    expect(fifth).toHaveFocus();
    dragEntry(fifth, selected, true);
    expect(useSessionViewStore.getState().sessionOrder).toEqual({});
    fireEvent.keyDown(fifth, { altKey: true, key: "ArrowUp" });
    expect(useSessionViewStore.getState().sessionOrder["workspace-a"]).toEqual([
      "root-1",
      "root-2",
      "root-3",
      "root-5",
      "root-4",
      "root-6",
      "root-7",
      "root-8",
    ]);
    act(() => useSessionViewStore.getState().setUnreadOnly(true));
    expect(container.querySelectorAll(".session-directory-row")).toHaveLength(8);
    expect(screen.queryByRole("button", { name: /^Show more/ })).not.toBeInTheDocument();
  });

  it("keeps pending and running signals on Show more even in a manually ordered group", () => {
    const rows = Array.from({ length: 7 }, (_, index) => ({
      ...first,
      id: "row-" + index,
      title: "Row " + index,
    }));
    hub.sessions = rows;
    hub.selected = rows[0];
    useSessionViewStore.setState({
      sessionOrder: { [first.workspace_id]: rows.map((row) => row.id) },
    });
    const { rerender } = render(<SessionDirectory />);
    const copy = sessionContinuationCopy("en-US");
    for (const [status, label] of [
      ["running", copy.groupRunning(1)],
      ["awaiting-approval", copy.groupWaiting(1)],
    ] as const) {
      hub.sessions = [
        ...rows.slice(0, 6),
        {
          ...rows[6],
          updated_at: "2026-12-14",
          continuation: { status, executionLocation: "agentkib" },
        },
      ];
      rerender(<SessionDirectory />);
      expect(screen.getByRole("button", { name: /^Show more/ })).toHaveAccessibleName(
        "Show more, " + label,
      );
      expect(screen.queryByRole("button", { name: /^Row 6/ })).toBeNull();
    }
  });

  it("keeps a focused row visible when an incoming session pushes it past five", () => {
    hub.sessions = Array.from({ length: 5 }, (_, index) => ({
      ...first,
      id: `row-${index + 1}`,
      title: `Focus row ${index + 1}`,
    }));
    const { rerender } = render(<SessionDirectory />);
    const focused = screen.getByRole("button", { name: /^Focus row 5/ });
    act(() => focused.focus());
    hub.sessions = [{ ...first, id: "incoming", title: "Incoming row" }, ...hub.sessions];
    rerender(<SessionDirectory />);
    expect(focused).toHaveFocus();
    const more = screen.getByRole("button", { name: "Show more" });
    act(() => more.focus());
    expect(screen.queryByRole("button", { name: /^Focus row 5/ })).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });

  it("animates only rows visible on either side of the project limit", async () => {
    hub.sessions = Array.from({ length: 8 }, (_, index) => ({
      ...first,
      id: `entry-${index + 1}`,
      title: `Entry ${index + 1}`,
      agent: index === 6 ? second.agent : first.agent,
    }));
    hub.selected = undefined;
    vi.stubGlobal("CSS", { supports: () => true });
    try {
      const { container } = render(<SessionDirectory />);
      const tree = container.querySelector<HTMLElement>(".session-directory-tree")!;
      let finish!: () => void;
      Object.defineProperty(tree, "animate", {
        value: () => ({
          finished: new Promise<void>((resolve) => (finish = resolve)),
          cancel: vi.fn(),
        }),
      });
      const ids = () =>
        Array.from(tree.querySelectorAll<HTMLElement>(".session-directory-row")).map(
          (row) => row.dataset.directoryAnchor,
        );

      expect(ids()).toEqual([1, 2, 3, 4, 5].map((id) => `session:entry-${id}`));
      fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
      expect(tree).toHaveAttribute("data-directory-agent-motion");
      expect(ids()).toEqual([1, 2, 3, 4, 5, 7].map((id) => `session:entry-${id}`));
      expect(screen.getByRole("button", { name: /^Entry 7/ })).toBeVisible();
      await act(async () => finish());
      expect(ids()).toEqual(["session:entry-7"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies Agent filtering directly when reduced motion is enabled", () => {
    vi.stubGlobal("CSS", { supports: () => true });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      const { container } = render(<SessionDirectory />);
      const tree = container.querySelector(".session-directory-tree")!;
      const animate = vi.fn();
      Object.defineProperty(tree, "animate", { value: animate });

      fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));

      expect(animate).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /Check sidebar selection/ })).toBeNull();
      expect(screen.getByRole("button", { name: /Inspect token layout/ })).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("crossfades direct Agent switches in the same folder and applies the latest choice", () => {
    hub.sessions = [
      first,
      { ...second, workspace_id: first.workspace_id },
      { ...first, id: "devin-only", agent: "devin", title: "Devin conversation" },
    ];
    useSessionViewStore.setState({ agent: "codex" });
    const { container } = render(<SessionDirectory />);
    const tree = container.querySelector(".session-directory-tree")!;
    const heading = workspaceHeading(workspaces[0]);
    const startViewTransition = vi.fn((_options: StartViewTransitionOptions) => ({
      ready: Promise.resolve(),
    }));
    Object.defineProperty(tree, "startViewTransition", { value: startViewTransition });

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    fireEvent.click(screen.getByRole("button", { name: "Devin" }));
    expect(startViewTransition).toHaveBeenCalledTimes(2);
    const firstUpdate = startViewTransition.mock.calls[0][0];
    const lastUpdate = startViewTransition.mock.calls[1][0];
    expect(lastUpdate.types).toEqual(["directory-agent-switch"]);
    act(() => {
      void lastUpdate.update?.();
      void firstUpdate.update?.();
    });

    expect(workspaceHeading(workspaces[0])).toBe(heading);
    expect(useSessionViewStore.getState().agent).toBe("devin");
    expect(tree).not.toHaveAttribute("data-directory-agent-motion");
    expect(tree.querySelectorAll(".session-directory-row")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Devin conversation/ })).toBeVisible();
  });

  it("shows the arrows for hidden Agents and scrolls without changing the selected Agent", () => {
    const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");
    const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get");
    let contentWidth = 120;
    clientWidth.mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-agent-filter-viewport") ? 120 : 0;
    });
    scrollWidth.mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-agent-filter-viewport") ? contentWidth : 0;
    });
    try {
      const onChange = vi.fn();
      const { container } = render(
        <SessionDirectoryAgentFilter
          agents={["codex", "claude-code", "antigravity", "devin"]}
          unreadAgents={new Set()}
          value="all"
          onChange={onChange}
        />,
      );
      const group = within(screen.getByRole("group", { name: tr("conversations.agentFilter") }));
      const viewport = container.querySelector<HTMLElement>("[data-agent-filter-viewport]")!;
      const scrollBy = vi.fn<(options: ScrollToOptions) => void>();
      Object.defineProperty(viewport, "scrollBy", { value: scrollBy });
      const all = group.getByRole("button", { name: tr("sessions.allAgents") });
      expect(within(viewport).getAllByRole("button")[0]).toBe(all);
      expect(group.queryByRole("button", { name: "Scroll agents left" })).not.toBeInTheDocument();
      expect(group.queryByRole("button", { name: "Scroll agents right" })).not.toBeInTheDocument();

      contentWidth = 240;
      fireEvent.scroll(viewport);
      expect(group.queryByRole("button", { name: "Scroll agents left" })).not.toBeInTheDocument();
      fireEvent.click(group.getByRole("button", { name: "Scroll agents right" }));
      expect(scrollBy.mock.calls[0]?.[0].left).toBeGreaterThan(0);

      fireEvent.scroll(viewport, { target: { scrollLeft: 64 } });
      fireEvent.click(group.getByRole("button", { name: "Scroll agents left" }));
      expect(scrollBy.mock.calls[1]?.[0].left).toBeLessThan(0);
      expect(group.getByRole("button", { name: "Scroll agents right" })).toBeVisible();

      fireEvent.scroll(viewport, { target: { scrollLeft: 120 } });
      expect(group.queryByRole("button", { name: "Scroll agents right" })).not.toBeInTheDocument();
      expect(group.getByRole("button", { name: "Scroll agents left" })).toBeVisible();
      expect(all).toHaveAttribute("aria-pressed", "true");
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      clientWidth.mockRestore();
      scrollWidth.mockRestore();
    }
  });

  it("collapses one workspace independently and preserves expansion across remounts", () => {
    const { unmount } = render(<SessionDirectory />);
    const heading = workspaceHeading(workspaces[0]);
    expect(heading.querySelector(".lucide-folder-open")).not.toBeNull();
    fireEvent.click(heading);
    expect(heading).toHaveAttribute("aria-expanded", "false");
    expect(heading.querySelector(".lucide-folder")).not.toBeNull();
    expect(heading.querySelector(".lucide-folder-open")).toBeNull();
    expect(screen.queryByRole("button", { name: /Check sidebar selection/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Inspect token layout/ })).toBeTruthy();
    expect(useSessionViewStore.getState().collapsed).toEqual({ "workspace-a": true });
    unmount();
    render(<SessionDirectory />);
    expect(workspaceHeading(workspaces[0])).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(workspaceHeading(workspaces[0]));
    expect(workspaceHeading(workspaces[0]).querySelector(".lucide-folder-open")).not.toBeNull();
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toBeTruthy();
  });

  it("supports keyboard collapse and rapid reversal without losing the selected session", async () => {
    const user = userEvent.setup();
    render(<SessionDirectory />);
    const heading = workspaceHeading(workspaces[0]);
    const panelId = heading.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    heading.focus();
    await user.keyboard("{Enter}");
    expect(heading).toHaveAttribute("aria-expanded", "false");
    expect(heading).toHaveFocus();
    expect(screen.queryByRole("button", { name: /Check sidebar selection/ })).toBeNull();
    const closingPanel = document.getElementById(panelId!);
    if (closingPanel) {
      expect(closingPanel).toHaveAttribute("inert");
      expect(closingPanel).toHaveAttribute("aria-hidden", "true");
    }
    fireEvent.click(heading);
    fireEvent.click(heading);
    fireEvent.click(heading);
    expect(heading).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(panelId!)).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: /Check sidebar selection/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(hub.select).not.toHaveBeenCalled();
  });

  it("restores the directory scroll position and records subsequent scrolling", () => {
    useSessionViewStore.setState({ scrollTop: 180 });
    const { container, unmount } = render(<SessionDirectory />);
    const tree = container.querySelector<HTMLDivElement>(".session-directory-tree")!;
    const header = container.querySelector(".session-directory-header")!;
    expect(tree.scrollTop).toBe(180);
    expect(header).toHaveAttribute("data-scrolled", "true");
    fireEvent.scroll(tree, { target: { scrollTop: 240 } });
    expect(useSessionViewStore.getState().scrollTop).toBe(240);
    unmount();
    const remount = render(<SessionDirectory />);
    expect(
      remount.container.querySelector<HTMLDivElement>(".session-directory-tree")?.scrollTop,
    ).toBe(240);
    expect(remount.container.querySelector(".session-directory-header")).toHaveAttribute(
      "data-scrolled",
      "true",
    );
  });

  it("shows the header divider only while the directory is away from the top", () => {
    const { container } = render(<SessionDirectory />);
    const tree = container.querySelector<HTMLDivElement>(".session-directory-tree")!;
    const header = container.querySelector(".session-directory-header")!;
    expect(header).toHaveAttribute("data-scrolled", "false");
    fireEvent.scroll(tree, { target: { scrollTop: 1 } });
    expect(header).toHaveAttribute("data-scrolled", "true");
    fireEvent.scroll(tree, { target: { scrollTop: 0 } });
    expect(header).toHaveAttribute("data-scrolled", "false");
    fireEvent.scroll(tree, { target: { scrollTop: -1 } });
    expect(header).toHaveAttribute("data-scrolled", "false");
  });

  it("preserves the saved scroll position until the directory is ready", () => {
    hub = { ...hub, ready: false, usable: false };
    useSessionViewStore.setState({ scrollTop: 180 });
    const { container, rerender } = render(<SessionDirectory />);
    const tree = container.querySelector<HTMLDivElement>(".session-directory-tree")!;
    const header = container.querySelector(".session-directory-header")!;
    expect(tree.scrollTop).toBe(0);
    expect(header).toHaveAttribute("data-scrolled", "false");
    fireEvent.scroll(tree);
    expect(useSessionViewStore.getState().scrollTop).toBe(180);
    hub = { ...hub, ready: true, usable: true };
    rerender(<SessionDirectory />);
    expect(tree.scrollTop).toBe(180);
    expect(header).toHaveAttribute("data-scrolled", "true");
  });

  it("restores cached scroll and expansion before the background scan completes", () => {
    hub = { ...hub, ready: false, usable: true, refreshing: true, loading: false };
    useSessionViewStore.setState({ scrollTop: 180, collapsed: { [workspaces[1].id]: true } });
    const { container, rerender } = render(<SessionDirectory />);
    const tree = container.querySelector<HTMLDivElement>(".session-directory-tree")!;
    const firstRow = screen.getByRole("button", { name: first.title });
    expect(tree.scrollTop).toBe(180);
    expect(workspaceHeading(workspaces[1])).toHaveAttribute("aria-expanded", "false");
    hub = { ...hub, ready: true, refreshing: false };
    rerender(<SessionDirectory />);
    expect(screen.getByRole("button", { name: first.title })).toBe(firstRow);
    expect(tree.scrollTop).toBe(180);
    expect(workspaceHeading(workspaces[1])).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a visible conversation anchored when new records arrive above it", () => {
    let insertedHeight = 0;
    let tree: HTMLDivElement;
    const original = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("session-directory-tree"))
          return {
            top: 0,
            bottom: 400,
            left: 0,
            right: 300,
            width: 300,
            height: 400,
            x: 0,
            y: 0,
            toJSON() {},
          };
        if (this.dataset.directoryAnchor === `session:${first.id}`) {
          const top = 20 + insertedHeight - ((tree?.scrollTop ?? 180) - 180);
          return {
            top,
            bottom: top + 32,
            left: 0,
            right: 300,
            width: 300,
            height: 32,
            x: 0,
            y: top,
            toJSON() {},
          };
        }
        return original.call(this);
      });
    useSessionViewStore.setState({ scrollTop: 180 });
    const { container, rerender } = render(<SessionDirectory />);
    tree = container.querySelector<HTMLDivElement>(".session-directory-tree")!;
    fireEvent.scroll(tree);
    const row = screen.getByRole("button", { name: first.title });
    insertedHeight = 32;
    const newer = {
      ...first,
      id: "newer",
      title: "A newly arrived conversation",
      updated_at: "2026-11-03T18:00:00Z",
    };
    hub = { ...hub, sessions: [newer, ...hub.sessions], filtered: [newer, ...hub.filtered] };
    rerender(<SessionDirectory />);
    expect(screen.getByRole("button", { name: first.title })).toBe(row);
    expect(tree.scrollTop).toBe(212);
    expect(row.closest("[data-directory-anchor]")!.getBoundingClientRect().top).toBe(20);
    geometry.mockRestore();
  });

  it("disables filtering when indexing is disabled", () => {
    hub = { ...hub, enabled: false, sessions: [], selected: undefined };
    render(<SessionDirectory />);
    expect(screen.getByRole("button", { name: tr("sessions.directoryOptions") })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Refresh history" })).toBeNull();
    expect(hub.refresh).not.toHaveBeenCalled();
    expect(screen.queryByText("No session history found")).toBeNull();
  });

  it("does not show a directory refresh action", () => {
    const { rerender } = render(<SessionDirectory />);
    expect(screen.queryByRole("button", { name: "Refresh history" })).toBeNull();
    hub = { ...hub, refreshing: true };
    rerender(<SessionDirectory />);
    expect(screen.queryByRole("button", { name: /Refresh history|Scanning/ })).toBeNull();
    expect(hub.refresh).not.toHaveBeenCalled();
  });

  it("keeps host groups contiguous when an unrecorded workspace appears", () => {
    const orderedWorkspaces = [
      { id: "local-a", name: "Local A", path: "/local/a" },
      {
        id: "remote-x",
        name: "Remote X",
        path: "/remote/x",
        remote: {
          host_id: "host-x",
          host_name: "Remote host",
          online: true,
          original_id: "x",
          last_synced_at: "",
        },
      },
      { id: "local-b", name: "Local B", path: "/local/b" },
    ] as WorkspaceSummary[];
    const sessions = orderedWorkspaces.map((workspace) => ({
      ...first,
      id: `session-${workspace.id}`,
      workspace_id: workspace.id,
      title: workspace.name,
    }));
    useSessionViewStore.setState({ workspaceOrder: ["local-a", "remote-x"] });
    hub = {
      ...hub,
      remoteHosts: [
        {
          id: "host-x",
          name: "Remote host",
          address: "http://remote.test",
          status: "online",
          last_seen: null,
          error: null,
        },
      ],
      workspaces: orderedWorkspaces,
      sessions,
      selected: sessions[0],
      selectedWorkspace: orderedWorkspaces[0],
    };

    const { container } = render(<SessionDirectory />);

    expect(orderedWorkspacePaths(container)).toEqual(["/local/a", "/local/b", "/remote/x"]);
    expect(
      Array.from(container.querySelectorAll(".session-host-heading strong")).map(
        (heading) => heading.textContent,
      ),
    ).toEqual(["This device", "Remote host"]);
  });

  it("keeps hidden workspace order entries when reordering a filtered view", () => {
    const thirdWorkspace = {
      id: "workspace-c",
      name: "API kit",
      path: "/projects/api",
    } as WorkspaceSummary;
    const thirdSession = {
      ...first,
      id: "third",
      workspace_id: thirdWorkspace.id,
      title: "API work",
    };
    useSessionViewStore.setState({
      agent: "codex",
      workspaceOrder: ["workspace-a", "workspace-b", thirdWorkspace.id],
    });
    hub = {
      ...hub,
      workspaces: [...workspaces, thirdWorkspace],
      sessions: [...hub.sessions, thirdSession],
    };
    const { container } = render(<SessionDirectory />);
    dragEntry(workspaceHeading(thirdWorkspace), workspaceHeading(workspaces[0]));

    expect(useSessionViewStore.getState().workspaceOrder).toEqual([
      thirdWorkspace.id,
      "workspace-a",
      "workspace-b",
    ]);
    act(() => useSessionViewStore.getState().setAgent("all"));
    expect(orderedWorkspacePaths(container)).toEqual([
      "/projects/api",
      workspaces[0].path,
      workspaces[1].path,
    ]);
  });

  it("preserves an ordered workspace while its sessions have not loaded yet", () => {
    const pendingWorkspace = {
      id: "workspace-pending",
      name: "Pending workspace",
      path: "/projects/pending",
    } as WorkspaceSummary;
    const loadedWorkspace = {
      id: "workspace-loaded",
      name: "Loaded workspace",
      path: "/projects/loaded",
    } as WorkspaceSummary;
    const thirdWorkspace = {
      id: "workspace-third",
      name: "Third workspace",
      path: "/projects/third",
    } as WorkspaceSummary;
    const loadedSession = {
      ...first,
      id: "loaded-session",
      workspace_id: loadedWorkspace.id,
    };
    const thirdSession = {
      ...first,
      id: "third-session",
      workspace_id: thirdWorkspace.id,
    };
    useSessionViewStore.setState({
      workspaceOrder: [pendingWorkspace.id, loadedWorkspace.id, thirdWorkspace.id],
    });
    hub = {
      ...hub,
      workspaces: [pendingWorkspace, loadedWorkspace, thirdWorkspace],
      sessions: [loadedSession, thirdSession],
      selected: loadedSession,
      selectedWorkspace: loadedWorkspace,
    };

    const { container, rerender } = render(<SessionDirectory />);
    dragEntry(workspaceHeading(thirdWorkspace), workspaceHeading(loadedWorkspace));

    expect(useSessionViewStore.getState().workspaceOrder).toEqual([
      pendingWorkspace.id,
      thirdWorkspace.id,
      loadedWorkspace.id,
    ]);

    hub = {
      ...hub,
      sessions: [
        { ...first, id: "pending-session", workspace_id: pendingWorkspace.id },
        ...hub.sessions,
      ],
    };
    rerender(<SessionDirectory />);
    expect(orderedWorkspacePaths(container)).toEqual([
      pendingWorkspace.path,
      thirdWorkspace.path,
      loadedWorkspace.path,
    ]);
  });

  it("does not reorder workspaces across remote hosts", () => {
    const remoteWorkspace = {
      id: "remote-workspace",
      name: "Remote workspace",
      path: "/remote/workspace",
      remote: {
        host_id: "host-x",
        host_name: "Remote host",
        online: true,
        original_id: "remote-workspace",
        last_synced_at: "",
      },
    } as WorkspaceSummary;
    const remoteSession = { ...first, id: "remote-session", workspace_id: remoteWorkspace.id };
    hub = {
      ...hub,
      remoteHosts: [
        {
          id: "host-x",
          name: "Remote host",
          address: "http://remote.test",
          status: "online",
          last_seen: null,
          error: null,
        },
      ],
      workspaces: [...workspaces, remoteWorkspace],
      sessions: [...hub.sessions, remoteSession],
    };
    useSessionViewStore.setState({ workspaceOrder: ["workspace-a", "workspace-b"] });
    const { container } = render(<SessionDirectory />);
    const beforeOrder = [...useSessionViewStore.getState().workspaceOrder];
    dragEntry(workspaceHeading(workspaces[0]), workspaceHeading(remoteWorkspace), true);

    expect(useSessionViewStore.getState().workspaceOrder).toEqual(beforeOrder);
    expect(orderedWorkspacePaths(container)).toEqual([
      workspaces[0].path,
      workspaces[1].path,
      "/remote/workspace",
    ]);
  });

  it("keeps real remote directory order and collapse in memory when opening a peer session", () => {
    const host = "fixture-peer-host";
    const peerWorkspace = (id: string) => ({
      host_id: host,
      host_name: "Fixture peer",
      online: true,
      original_id: id,
      last_synced_at: "",
    });
    const remoteWorkspace: WorkspaceSummary = {
      ...workspaces[0],
      id: remoteRecordId(host, "peer-folder"),
      name: "Peer folder",
      path: "/peer/folder",
      remote: peerWorkspace("peer-folder"),
    };
    const remoteWorktree: WorkspaceSummary = {
      ...remoteWorkspace,
      id: remoteRecordId(host, "peer-checkout"),
      name: "Peer checkout",
      path: "/peer/checkout",
      remote: peerWorkspace("peer-checkout"),
      checkout: {
        repository_group_id: "peer-repo",
        kind: "worktree",
        primary_path: null,
        name: "checkout",
        branch: null,
        status: "present",
      },
    };
    const remoteSession = (id: string, workspace: WorkspaceSummary): NamedSession => ({
      ...first,
      id: remoteRecordId(host, id),
      workspace_id: workspace.id,
      title: id,
      remote: peerWorkspace(id),
    });
    const lead: NamedSession = {
      ...remoteSession("Peer lead", remoteWorktree),
      orchestration: { role: "lead", workers: 1, paused: false },
    };
    const worker: NamedSession = {
      ...remoteSession("Peer worker", remoteWorktree),
      orchestration: { role: "worker", leadId: lead.id, name: "worker" },
    };
    const other = remoteSession("Peer chat", remoteWorktree);
    hub = {
      ...hub,
      workspaces: [...workspaces, remoteWorkspace, remoteWorktree],
      sessions: [
        ...hub.sessions,
        remoteSession("Peer folder chat", remoteWorkspace),
        lead,
        worker,
        other,
      ],
    };

    const local = useSessionViewStore.getState();
    local.setSessionOrder(workspaces[0].id, [first.id]);
    const { container } = render(<SessionDirectory />);
    const repositoryId = `repository:${JSON.stringify([host, "peer-repo"])}`;
    const repositoryHeading = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-directory-anchor]"),
    ).find(({ dataset }) => dataset.directoryAnchor === `workspace:${repositoryId}`)!;
    fireEvent.keyDown(repositoryHeading, { altKey: true, key: "ArrowUp" });
    const leadButton = screen.getByRole("button", { name: /Peer lead/ });
    dragEntry(leadButton, screen.getByRole("button", { name: /Peer chat/ }), true);
    expect(container.querySelector("[data-lead-workers-toggle]")).toBeNull();
    fireEvent.click(leadButton);
    expect(hub.select).toHaveBeenCalledWith(lead.id);
    fireEvent.click(repositoryHeading);

    const view = useSessionViewStore.getState();
    expect(view.workspaceOrder.indexOf(repositoryId)).toBeLessThan(
      view.workspaceOrder.indexOf(remoteWorkspace.id),
    );
    expect(view.sessionOrder[repositoryId]).toContain(lead.id);
    expect(view.collapsed[repositoryId]).toBe(true);
    expect(JSON.parse(localStorage.getItem("agentkib.session-directory-order")!)).toEqual({
      workspaceOrder: workspaces.map(({ id }) => id),
      sessionOrder: { [workspaces[0].id]: [first.id] },
    });
    fireEvent.contextMenu(repositoryHeading);
    const reset = screen.getByRole("menuitem", { name: "Reset to activity order" });
    expect(screen.getAllByRole("menuitem")).toEqual([reset]);
    fireEvent.click(reset);
    expect(useSessionViewStore.getState().sessionOrder).toEqual({ [workspaces[0].id]: [first.id] });
    expect(
      repositoryHeading
        .closest(".session-workspace-row")
        ?.querySelector("[data-workspace-menu-trigger]"),
    ).toBeNull();
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(host);
  });

  it("keeps activity ordering after drops that leave the visible order unchanged", () => {
    const middle = { ...first, id: "middle", title: "Middle session" };
    const last = { ...first, id: "last", title: "Last session" };
    hub.sessions = [first, middle, last];
    const { rerender } = render(<SessionDirectory />);
    const a = screen.getByRole("button", { name: first.title });
    const b = screen.getByRole("button", { name: middle.title });
    const c = screen.getByRole("button", { name: last.title });

    dragEntry(a, b);
    dragEntry(b, a, true);
    dragEntry(b, b);
    fireEvent.keyDown(a, { altKey: true, key: "ArrowUp" });
    fireEvent.keyDown(c, { altKey: true, key: "ArrowDown" });
    expect(useSessionViewStore.getState().sessionOrder).toEqual({});
    expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();

    hub.sessions = [first, middle, { ...last, updated_at: "2026-12-14T00:00:00Z" }];
    rerender(<SessionDirectory />);
    expect(
      screen.getAllByRole("button", {
        name: /Check sidebar selection|Middle session|Last session/,
      }),
    ).toEqual([c, a, b]);
  });

  it("checks visible neighbors before saving the full group under an Agent filter", () => {
    const hidden = { ...second, workspace_id: first.workspace_id };
    const last = { ...first, id: "last", title: "Last session" };
    hub.sessions = [first, hidden, last];
    useSessionViewStore.setState({ agent: "codex" });
    render(<SessionDirectory />);
    const a = screen.getByRole("button", { name: first.title });
    const b = screen.getByRole("button", { name: last.title });
    expect(screen.queryByRole("button", { name: hidden.title })).toBeNull();
    dragEntry(a, b);
    dragEntry(b, a, true);
    expect(useSessionViewStore.getState().sessionOrder).toEqual({});
    expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();

    fireEvent.keyDown(a, { altKey: true, key: "ArrowDown" });
    expect(useSessionViewStore.getState().sessionOrder[first.workspace_id]).toEqual([
      hidden.id,
      last.id,
      first.id,
    ]);
  });

  it("keeps newly discovered sessions ahead of manually ordered sessions", () => {
    const recent = { ...first, id: "recent", title: "Newly discovered transcript" };
    hub = { ...hub, sessions: [recent, first, second, archived, metadata] };
    useSessionViewStore.setState({ sessionOrder: { "workspace-a": [first.id] } });
    render(<SessionDirectory />);

    const entries = screen.getAllByRole("button", {
      name: /Newly discovered transcript|Check sidebar selection/,
    });
    expect(entries.map((entry) => entry.textContent?.trim())).toEqual([
      expect.stringContaining("Newly discovered transcript"),
      expect.stringContaining("Check sidebar selection"),
    ]);
  });

  it("keeps pinned sessions ahead of manual order and rejects crossing that boundary", () => {
    const pin = { ...first, id: "pin", title: "Pinned session", pinned: true };
    const normal = { ...first, id: "normal", title: "Unpinned session" };
    hub = { ...hub, sessions: [normal, pin, first] };
    const prior = [normal.id, first.id, pin.id];
    useSessionViewStore.setState({ sessionOrder: { "workspace-a": prior } });
    render(<SessionDirectory />);
    const buttons = screen.getAllByRole("button", {
      name: /Pinned session|Unpinned session|Check sidebar selection/,
    });
    expect(buttons[0]).toHaveTextContent("Pinned session");
    expect(buttons[1]).toHaveTextContent("Unpinned session");
    dragEntry(buttons[0]!, buttons[1]!, true);
    fireEvent.keyDown(buttons[0]!, { altKey: true, key: "ArrowDown" });
    expect(useSessionViewStore.getState().sessionOrder["workspace-a"]).toEqual(prior);
    expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();
  });

  it("normalizes saved workspace and session IDs before persisting a drag order", () => {
    expect(
      normalizeDirectoryOrder(
        ["deleted", "workspace-a", "workspace-a"],
        ["workspace-a", "workspace-b"],
      ),
    ).toEqual(["workspace-a", "workspace-b"]);
    useSessionViewStore.setState({
      filter: "all",
      workspaceOrder: ["deleted", "workspace-a", "workspace-a"],
      sessionOrder: { "workspace-a": ["deleted", archived.id, archived.id] },
    });
    const { getByRole } = render(<SessionDirectory />);
    dragEntry(workspaceHeading(workspaces[1]), workspaceHeading(workspaces[0]));
    dragEntry(
      getByRole("button", { name: /Previous icon review/ }),
      getByRole("button", { name: /Check sidebar selection/ }),
    );

    expect(useSessionViewStore.getState().workspaceOrder).toEqual(["workspace-b", "workspace-a"]);
    expect(useSessionViewStore.getState().sessionOrder["workspace-a"]).toEqual([
      "archived",
      "first",
    ]);
    expect(JSON.parse(localStorage.getItem("agentkib.session-directory-order") ?? "{}")).toEqual({
      workspaceOrder: ["workspace-b", "workspace-a"],
      sessionOrder: { "workspace-a": ["archived", "first"] },
    });
  });
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "labels a verified old Codex runtime in the actual sidebar in %s",
    (locale) => {
      initializeI18n(locale);
      hub.sessions = [
        { ...first, continuation: { status: "unsupported", reason: "codex-cli-version-too-old" } },
      ];
      render(<SessionDirectory />);
      expect(screen.getByText(sessionContinuationCopy(locale).viewOnly)).toBeVisible();
      initializeI18n("en-US");
    },
  );
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows runtime status in recent sessions and distinct sidebar dots in %s",
    (locale) => {
      initializeI18n(locale);
      const copy = sessionContinuationCopy(locale);
      hub.sessions = [
        { ...first, id: "idle", title: "Idle" },
        {
          ...first,
          id: "running",
          title: "Running",
          continuation: { status: "starting", executionLocation: "agentkib" },
        },
        {
          ...second,
          id: "terminal",
          title: "Connected",
          continuation: { status: "idle", executionLocation: "terminal" },
        },
        {
          ...second,
          id: "busy",
          title: "External",
          continuation: {
            status: "idle",
            executionLocation: "external",
            ownershipReason: "claude-owner-busy",
          },
        },
        {
          ...second,
          id: "unsupported",
          title: "Unsupported",
          continuation: { status: "unsupported", reason: "platform-unsupported" },
        },
      ];
      render(<SessionDirectory />);
      const runningSession = screen.getByRole("button", { name: /^Running/ });
      // A running turn turns, as on the phone.
      expect(within(runningSession).getByTitle(copy.running)).toHaveClass("animate-spin");
      const terminalSession = screen.getByRole("button", { name: /^Connected/ });
      const terminalDot = within(terminalSession).getByTitle(copy.terminalBadge);
      expect(terminalDot).toHaveAttribute("data-terminal", "true");
      expect(terminalDot).toHaveClass("border-emerald-600/80");
      expect(screen.queryByRole("status", { name: copy.busy("Claude Code") })).toBeNull();
      expect(screen.queryByRole("status", { name: copy.viewOnly })).toBeNull();
      initializeI18n("en-US");
    },
  );

  it("shows New session and Inbox / Overview with a capped amber badge and switches right pane without remounting", async () => {
    const client = new WebClient(undefined, { type: "same-origin" });
    const empty = { count: 0, entries: [] };
    const approvals = Array.from({ length: 100 }, (_, index) => ({
      sessionId: `approval-${index}`,
      workspaceId: "workspace-a",
      time: null,
      summary: `Approval ${index}`,
      agent: "codex" as const,
    }));
    const snapshot: ConversationTaskSummary = {
      version: "1",
      groups: {
        pendingApproval: { count: approvals.length, entries: approvals },
        pendingAnswer: empty,
        running: empty,
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      coverage: { complete: true, sources: [] },
      userTodos: { count: 2, entries: [] },
    };
    const summaryRequest = deferred<ConversationTaskSummary>();
    vi.spyOn(client, "taskSummary").mockReturnValue(summaryRequest.promise);
    const openWorkbenchOverview = vi.fn();
    const appNav = {
      app: {
        route: { kind: "global", page: "home" },
        openWorkbenchOverview,
        openWorkspace: vi.fn(),
      },
    } as unknown as AppNavigationContextValue;
    hub.selected = undefined;
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    try {
      const { container } = render(
        <AppNavigationProvider value={appNav}>
          <UserTodoProvider
            client={client}
            access={
              {
                status: "approved",
                csrfToken: "csrf",
                bootId: "boot",
                experimentalEnabled: true,
                taskSummaryVersion: 1,
                device: { id: "owner", name: "Desktop", send: true, approve: true },
              } as Access
            }
          >
            <SessionDirectory />
          </UserTodoProvider>
        </AppNavigationProvider>,
      );
      const newSessionBtn = screen.getByRole("button", { name: tr("sessions.newConversation") });
      const overviewBtn = screen.getByRole("button", { name: tr("workbench.inboxOverview") });
      expect(overviewBtn).toHaveAttribute("aria-current", "page");
      expect(newSessionBtn).not.toHaveAttribute("aria-current", "page");
      await act(async () => {
        summaryRequest.resolve(snapshot);
        await summaryRequest.promise;
      });
      expect(overviewBtn.querySelector("em")?.textContent).toBe("99+");
      expect(overviewBtn.querySelector("em")).toHaveClass("workbench-overview-badge");

      const treeBefore = container.querySelector(".session-directory-tree");
      fireEvent.click(overviewBtn);
      expect(openWorkbenchOverview).toHaveBeenCalledOnce();
      expect(container.querySelector(".session-directory-tree")).toBe(treeBefore);

      fireEvent.click(newSessionBtn);
      expect(useSessionViewStore.getState().creatingConversation).toBe(true);
      expect(hub.select).toHaveBeenCalledWith();
    } finally {
      delete (window as { desktopConversation?: unknown }).desktopConversation;
    }
  });

  it("resets only the chosen group to activity order and allows reordering it again", async () => {
    const user = userEvent.setup();
    const a = { ...first, updated_at: "2026-12-10" };
    const b = { ...first, id: "b", title: "Older", updated_at: "2026-12-09" };
    const pin = { ...first, id: "pin", title: "Pinned", pinned: true, updated_at: "2026-12-08" };
    hub.sessions = [a, b, pin, second];
    const other = {
      [second.workspace_id]: [second.id],
      [SESSION_COLLECTIONS.projectless]: ["x", "y"],
    };
    const workspaceOrder = [second.workspace_id, first.workspace_id];
    useSessionViewStore.setState({ sessionOrder: other, workspaceOrder });
    const { container } = render(<SessionDirectory />);
    const ids = () =>
      Array.from(container.querySelectorAll('[data-directory-anchor^="session:"]'), (el) =>
        el.getAttribute("data-directory-anchor")!.slice(8),
      );
    const move = () =>
      dragEntry(
        screen.getByRole("button", { name: /^Older/ }),
        screen.getByRole("button", { name: /^Check sidebar/ }),
      );
    const menuButton = () =>
      container.querySelector<HTMLElement>('[data-workspace-menu-trigger="workspace-a"]')!;
    const reset = { name: "Reset to activity order" };
    expect(ids()).toEqual([second.id, pin.id, a.id, b.id]);
    move();
    expect(ids()).toEqual([second.id, pin.id, b.id, a.id]);
    fireEvent.contextMenu(workspaceHeading(workspaces[0]));
    await user.click(await screen.findByRole("menuitem", reset));
    expect(ids()).toEqual([second.id, pin.id, a.id, b.id]);
    expect(useSessionViewStore.getState().sessionOrder).toEqual(other);
    expect(useSessionViewStore.getState().workspaceOrder).toEqual(workspaceOrder);
    await user.click(menuButton());
    expect(await screen.findByRole("menu")).toBeVisible();
    expect(screen.queryByRole("menuitem", reset)).toBeNull();
    await user.keyboard("{Escape}");
    move();
    expect(ids()).toEqual([second.id, pin.id, b.id, a.id]);
  });

  it.each([
    ["en-US", "Reset to activity order"],
    ["zh-CN", "恢复按活动排序"],
    ["zh-Hant", "恢復依活動排序"],
    ["ja-JP", "アクティビティ順に戻す"],
  ] as const)(
    "only offers reset for a manually ordered collection in %s",
    async (locale, label) => {
      await initializeI18n(locale);
      const user = userEvent.setup();
      const id = SESSION_COLLECTIONS.projectless;
      const a = { ...first, workspace_id: id };
      const b = { ...second, workspace_id: id };
      hub.sessions = [a, b];
      hub.selected = a;
      hub.workspaces = [{ ...workspaces[0], id, name: "Projectless", path: "" }];
      useSessionViewStore.setState({ collections: true });
      const { container } = render(<SessionDirectory />);
      const trigger = () => container.querySelector<HTMLElement>("[data-workspace-menu-trigger]");
      expect(trigger()).toBeNull();
      const buttons = container.querySelectorAll(".session-directory-row button[draggable=true]");
      dragEntry(buttons[1], buttons[0]);
      expect(useSessionViewStore.getState().sessionOrder[id]).toEqual([b.id, a.id]);
      await user.click(trigger()!);
      const menu = await screen.findByRole("menu");
      expect(within(menu).getAllByRole("menuitem")).toHaveLength(1);
      await user.click(within(menu).getByRole("menuitem", { name: label }));
      expect(trigger()).toBeNull();
      expect(useSessionViewStore.getState().sessionOrder).toEqual({});
    },
  );

  it("exposes a project folder menu only for local workspaces without toggling collapse", async () => {
    const user = userEvent.setup();
    const openWorkspace = vi.fn().mockResolvedValue(true);
    const openStorage = vi.spyOn(api, "openWorkspaceStoragePath").mockResolvedValue(undefined);
    const appNav = {
      app: {
        route: { kind: "global", page: "sessions" },
        openWorkbenchOverview: vi.fn(),
        openWorkspace,
      },
    } as unknown as AppNavigationContextValue;
    const remoteWorkspace: WorkspaceSummary = {
      ...workspaces[0],
      id: "remote-workspace",
      name: "Remote kit",
      path: "/remote/kit",
      remote: {
        host_id: "peer-1",
        host_name: "Peer Mac",
        original_id: "kit",
        online: true,
        last_synced_at: "",
      },
    };
    const collectionWorkspace: WorkspaceSummary = {
      ...workspaces[0],
      id: SESSION_COLLECTIONS.projectless,
      name: "Projectless",
      path: "",
    };
    hub.workspaces = [workspaces[0], remoteWorkspace, collectionWorkspace];
    hub.sessions = [
      first,
      {
        ...first,
        id: "remote-s",
        workspace_id: remoteWorkspace.id,
        remote: remoteWorkspace.remote,
      },
      { ...first, id: "col-s", workspace_id: collectionWorkspace.id },
    ];
    useSessionViewStore.setState({ collections: true });
    Object.defineProperty(window, "desktopConversation", { configurable: true, value: {} });
    try {
      render(
        <AppNavigationProvider value={appNav}>
          <SessionDirectory />
        </AppNavigationProvider>,
      );
      const heading = workspaceHeading(workspaces[0]);
      expect(heading).toHaveAttribute("aria-expanded", "true");
      const menuTriggers = screen.getAllByRole("button", { name: tr("common.moreActions") });
      expect(menuTriggers).toHaveLength(1);

      await user.click(menuTriggers[0]);
      expect(heading).toHaveAttribute("aria-expanded", "true");
      const menu = await screen.findByRole("menu");
      await user.click(
        within(menu).getByRole("menuitem", { name: tr("workbench.projectSettingsDiagnostics") }),
      );
      expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(workspaces[0]);

      await user.click(menuTriggers[0]);
      const menu2 = await screen.findByRole("menu");
      await user.click(
        within(menu2).getByRole("menuitem", { name: tr("sessions.newConversation") }),
      );
      expect(useSessionViewStore.getState()).toMatchObject({
        creatingConversation: true,
        creatingFrom: { workspaceId: workspaces[0].id },
      });
      expect(hub.select).toHaveBeenCalledWith();

      await user.click(menuTriggers[0]);
      const menu3 = await screen.findByRole("menu");
      await user.click(within(menu3).getByRole("menuitem", { name: tr("storage.openLocation") }));
      expect(openStorage).toHaveBeenCalledExactlyOnceWith(workspaces[0].id, "");

      const toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
      const failedReveal = deferred<void>();
      openStorage.mockReturnValueOnce(failedReveal.promise);
      await user.click(menuTriggers[0]);
      const menu4 = await screen.findByRole("menu");
      await user.click(within(menu4).getByRole("menuitem", { name: tr("storage.openLocation") }));
      await act(async () => {
        failedReveal.reject(new Error("Folder unavailable"));
        await failedReveal.promise.catch(() => undefined);
      });
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Folder unavailable"));
      toastError.mockRestore();
    } finally {
      openStorage.mockRestore();
      delete (window as { desktopConversation?: unknown }).desktopConversation;
    }
  });

  it("disables project folder menu New session when local session creation is unavailable", async () => {
    const user = userEvent.setup();
    useSessionViewStore.setState({ creatingConversation: false });
    const appNav = {
      app: {
        route: { kind: "global", page: "sessions" },
        openWorkbenchOverview: vi.fn(),
        openWorkspace: vi.fn(),
      },
    } as unknown as AppNavigationContextValue;
    hub.workspaces = [workspaces[0]];
    hub.sessions = [first];
    hub.enabled = false;
    render(
      <AppNavigationProvider value={appNav}>
        <SessionDirectory />
      </AppNavigationProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>(
      `[data-workspace-menu-trigger="${workspaces[0].id}"]`,
    )!;
    await user.click(trigger);
    const menu = await screen.findByRole("menu");
    const newSessionItem = within(menu).getByRole("menuitem", {
      name: tr("sessions.newConversation"),
    });
    expect(newSessionItem).toHaveAttribute("aria-disabled", "true");
    await user.click(newSessionItem);
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
    expect(hub.select).not.toHaveBeenCalled();
  });
});
