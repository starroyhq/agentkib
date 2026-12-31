// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useSessionHub } from "./SessionHubContext";
import { SessionWindowToolbar } from "./SessionWindowToolbar";
import { useSessionViewStore } from "./session-view-store";

vi.mock("@/core/conversation-bridge", async (original) => ({
  ...(await original<typeof import("@/core/conversation-bridge")>()),
  hasDesktopConversation: () => true,
}));
vi.mock("@/features/home/home-query", async (original) => ({
  ...(await original<typeof import("@/features/home/home-query")>()),
  useHomeInstallations: () => ({ data: [] }),
}));
vi.mock("./SessionHubContext", () => ({
  useSessionHub: vi.fn(),
}));
vi.mock("./useHistoryContinuation", () => ({
  useHistoryContinuation: () => ({
    canContinue: false,
    continueSession: vi.fn(),
    checking: false,
  }),
}));

const workspace = { id: "ws-1", name: "northstar", path: "/northstar" } as WorkspaceSummary;
const session: ConversationSessionSummary = {
  id: "session-1",
  workspace_id: workspace.id,
  agent: "claude-code",
  title: "Refactor auth refresh queue",
  availability: "readable",
  archived: false,
  sidechain: false,
};

describe("SessionWindowToolbar", () => {
  beforeAll(async () => {
    await initializeI18n("zh-CN");
  });

  beforeEach(() => {
    useSessionViewStore.getState().setCreatingConversation(false);
    vi.mocked(useSessionHub).mockReturnValue({
      localEnabled: true,
      enabled: true,
      runtimeReady: true,
      workspaces: [workspace],
      selected: undefined,
      selectedWorkspace: undefined,
      historyRevision: 0,
      select: vi.fn(),
    } as unknown as ReturnType<typeof useSessionHub>);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("offers the toolbar button only when reading and the sidebar is out of view", () => {
    const label = tr("sessions.newConversation");
    const view = render(<SessionWindowToolbar sidebarVisible={false} />);
    expect(screen.getByText(tr("workbench.inboxOverview"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    useSessionViewStore.getState().setCreatingConversation(true);
    view.rerender(<SessionWindowToolbar sidebarVisible={false} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    useSessionViewStore.getState().setCreatingConversation(false);
    const hub = vi.mocked(useSessionHub)();
    vi.mocked(useSessionHub).mockReturnValue({ ...hub, selected: session });
    view.rerender(<SessionWindowToolbar sidebarVisible={false} />);
    expect(screen.getByRole("button", { name: label })).toBeEnabled();

    view.rerender(<SessionWindowToolbar sidebarVisible />);
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    vi.mocked(useSessionHub).mockReturnValue({ ...hub, selected: session, localEnabled: false });
    view.rerender(<SessionWindowToolbar sidebarVisible={false} />);
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
  });

  it("keeps collapsed-sidebar and conversation actions on the conversation side of the divider", () => {
    const hub = vi.mocked(useSessionHub)();
    vi.mocked(useSessionHub).mockReturnValue({ ...hub, selected: session });
    const { container } = render(<SessionWindowToolbar sidebarVisible={false} />);
    const divider = container.querySelector<HTMLElement>("[data-session-panel-divider]");
    expect(divider).toHaveAttribute("aria-hidden", "true");
    const end = container.querySelector("[data-session-window-files-slot]");
    expect(end).toContainElement(divider);
    const newBtn = screen.getByRole("button", { name: tr("sessions.newConversation") });
    const pendingSlot = container.querySelector("[data-session-window-pending-slot]");
    const moreBtn = screen.getByRole("button", { name: tr("common.moreActions") });
    const activitySlot = container.querySelector("[data-session-window-activity-slot]");
    const capsule = container.querySelector('[data-toolbar-action-capsule="conversation"]');
    expect(capsule).not.toBeNull();
    expect(capsule).toContainElement(pendingSlot as HTMLElement);
    expect(capsule).toContainElement(moreBtn);
    expect(capsule).toContainElement(activitySlot as HTMLElement);
    expect(capsule).not.toContainElement(newBtn);
    expect(newBtn).toHaveClass("session-toolbar-circle");
    for (const control of [newBtn, pendingSlot, moreBtn, activitySlot]) {
      expect(control?.compareDocumentPosition(end!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it("shows verified Worker identity on a read-only title without exposing a hidden team", () => {
    const hub = vi.mocked(useSessionHub)();
    vi.mocked(useSessionHub).mockReturnValue({
      ...hub,
      selected: {
        ...session,
        availability: "metadata-only",
        orchestration: { role: "worker", name: "lane-7", leadId: "hidden-lead" },
      },
    });
    const view = render(<SessionWindowToolbar />);
    expect(screen.getByRole("heading").parentElement).toHaveTextContent("Worker");
    expect(view.container).not.toHaveTextContent(/lane-7|hidden-lead/);
    vi.mocked(useSessionHub).mockReturnValue({ ...hub, selected: { ...session, id: "other" } });
    view.rerender(<SessionWindowToolbar />);
    expect(screen.queryByText("Worker")).not.toBeInTheDocument();
  });

  it("places the connection status slot directly beside the session title", () => {
    vi.mocked(useSessionHub).mockReturnValue({
      localEnabled: true,
      enabled: true,
      runtimeReady: true,
      workspaces: [workspace],
      selected: session,
      selectedWorkspace: workspace,
      historyRevision: 0,
      select: vi.fn(),
    } as unknown as ReturnType<typeof useSessionHub>);

    const { container } = render(<SessionWindowToolbar />);
    const heading = screen.getByRole("heading", { name: "Refactor auth refresh queue" });
    const statusSlot = container.querySelector("[data-session-window-status-slot]");
    expect(statusSlot).not.toBeNull();
    expect(statusSlot?.parentElement).toBe(heading.parentElement);
    expect(heading.nextElementSibling).toBe(statusSlot);
  });
});
