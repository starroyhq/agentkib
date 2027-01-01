// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { sessionContinuationCopy, webLayoutCopy } from "@agentkib/session-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { ConversationWindowTools } from "./conversation-window-tools";
import type { SessionController } from "./conversation/desktop-session-controller";

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
}));

vi.mock("./conversation/desktop-session-context", () => ({
  useSession: () => doubles.session as SessionController,
}));

function mountToolbar() {
  const host = document.createElement("div");
  host.dataset.sessionWindowSession = "session";
  const status = document.createElement("div");
  status.dataset.sessionWindowStatusSlot = "";
  host.appendChild(status);
  document.body.appendChild(host);
  return { host, status };
}

function tools() {
  return (
    <ConversationWindowTools
      filesOpen={false}
      onFilesOpenChange={vi.fn()}
      onStatusInToolbarChange={vi.fn()}
    />
  );
}

describe("ConversationWindowTools connection status indicator", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = mountToolbar().host;
    doubles.session = {
      selected: "session",
      current: {
        id: "session",
        agent: "claude-code",
        orchestration: { role: "lead", workers: 1, paused: false },
      } as SessionController["current"],
      locale: "zh-CN",
      t: { error: "连接失败", retry: "重试" } as SessionController["t"],
      online: true,
      error: undefined,
      streamReconnecting: false,
      controlReady: true,
      access: {
        status: "approved",
        bootId: "boot",
        csrfToken: "csrf",
        protocolVersion: 2,
        experimentalEnabled: true,
        device: { id: "desktop", name: "Desktop", send: true, approve: true },
      },
      capabilities: {
        sessionId: "session",
        executionMode: "claude-managed",
        status: "idle",
        features: { send: { available: true } },
      },
      live: {
        sessionId: "session",
        revision: 1,
        status: "idle",
        sendEnabled: true,
        approvals: [],
        questions: [],
      },
      refresh: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("leaves the Project Agent title slot empty while a healthy local process is idle", () => {
    doubles.session.live = { ...doubles.session.live!, executionLocation: "agentkib" };
    render(tools());
    expect(host.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();
  });

  it("animates only while the selected session has an actual turn", () => {
    doubles.session.live = {
      ...doubles.session.live!,
      status: "running",
      executionLocation: "agentkib",
    };
    const view = render(tools());
    const activity = screen.getByRole("button", { name: sessionContinuationCopy("zh-CN").running });
    expect(activity.querySelector("svg")).toHaveClass("motion-safe:animate-spin");
    expect(host.querySelector("[data-connection-tone]")).not.toBeInTheDocument();

    doubles.session.live = { ...doubles.session.live!, status: "idle" };
    view.rerender(tools());
    expect(host.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();
  });

  it("shows a muted permission restriction as amber instead of a healthy connection", () => {
    const access = doubles.session.access!;
    doubles.session.access = { ...access, device: { ...access.device!, send: false } };
    render(tools());
    const warning = screen.getByRole("button", { name: webLayoutCopy["zh-CN"].permissionRequired });
    expect(warning.querySelector('[data-connection-tone="warning"]')).toHaveClass("bg-warning");
  });

  it("shows amber only for a sustained reconnect and clears it after recovery", () => {
    vi.useFakeTimers();
    doubles.session.streamReconnecting = true;
    const view = render(tools());
    act(() => vi.advanceTimersByTime(1_999));
    expect(host.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();

    act(() => vi.advanceTimersByTime(1));
    const warning = screen.getByRole("button", { name: webLayoutCopy["zh-CN"].streamReconnecting });
    expect(warning.querySelector('[data-connection-tone="warning"]')).toHaveClass("bg-warning");

    doubles.session.streamReconnecting = false;
    view.rerender(tools());
    expect(host.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();
  });

  it("does not show a connection warning for an uncertain operation outcome", () => {
    doubles.session.live = {
      ...doubles.session.live!,
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    };
    render(
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />,
    );
    expect(host.querySelector("[data-connection-tone]")).toBeNull();
  });

  it("shows the restart badge for the selected session's lock and clears it for another session", () => {
    doubles.session.access = {
      status: "approved",
      bootId: "boot",
      csrfToken: "csrf",
      protocolVersion: 2,
      experimentalEnabled: true,
    };
    doubles.session.live = {
      ...doubles.session.live!,
      executionMode: "claude-managed",
      status: "outcome-unknown",
      sendEnabled: false,
    };
    doubles.session.capabilities = {
      sessionId: "session",
      executionMode: "claude-managed",
      status: "outcome-unknown",
      features: { "writer-cleanup-restart": { available: true } },
    };
    const tools = () => (
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />
    );
    const view = render(tools());
    expect(screen.getByText("需重启 Mac")).toBeVisible();
    expect(screen.getByRole("status").closest("[data-session-window-status-slot]")).not.toBeNull();
    doubles.session = {
      ...doubles.session,
      capabilities: { ...doubles.session.capabilities, sessionId: "previous" },
    };
    view.rerender(tools());
    expect(screen.queryByText("需重启 Mac")).not.toBeInTheDocument();
  });

  it("renders a red error dot when the session connection is offline", () => {
    doubles.session.online = false;
    doubles.session.error = true;
    render(
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />,
    );
    const dot = host.querySelector<HTMLElement>("[data-connection-tone]");
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute("data-connection-tone", "error");
    expect(dot?.className).toContain("bg-destructive-icon");
    expect(screen.getByRole("button", { name: "已断线" })).toBeInTheDocument();
  });

  it("shows a manual queue pause and delegation pause alongside quota", () => {
    doubles.session.current = {
      ...doubles.session.current!,
      orchestration: { role: "lead", workers: 2, paused: true, reason: "cancelled" },
    };
    doubles.session.live = {
      ...doubles.session.live!,
      schedule: { paused: true, reason: "cancelled", revision: 1 },
      usageLimit: {
        agent: "claude-code",
        resetsAt: null,
        kind: "weekly",
        scope: null,
        message: "private detail",
        continueAt: null,
        manual: "off",
        autoContinues: 0,
      },
    };
    render(
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />,
    );
    expect(screen.getByText("会话队列已暂停")).toBeVisible();
    expect(screen.getByText("项目 Agent 委派已暂停")).toBeVisible();
    expect(screen.getByText("额度已用完")).toBeVisible();
    expect(host.querySelector("[data-connection-tone]")).not.toBeInTheDocument();
  });

  it("shows a still-held quota after a missed reservation survives restart", () => {
    doubles.session.live = {
      ...doubles.session.live!,
      status: "idle",
      schedule: { paused: false, reason: null, revision: 4, workerQueueRequiresResume: true },
      usageLimit: {
        agent: "claude-code",
        resetsAt: Date.now() - 31 * 60_000,
        kind: "five-hour",
        scope: null,
        message: "Native quota detail",
        continueAt: null,
        manual: "stale",
        autoContinues: 0,
      },
    };
    const tools = () => (
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />
    );
    const view = render(tools());

    expect(screen.getByRole("status")).toHaveTextContent(/^用量受限$/);
    expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();
    expect(doubles.session.refresh).not.toHaveBeenCalled();

    doubles.session.live = {
      ...doubles.session.live,
      revision: 5,
      schedule: { ...doubles.session.live.schedule!, revision: 5 },
    };
    view.rerender(tools());
    expect(screen.getByRole("status")).toHaveTextContent(/^用量受限$/);

    doubles.session.live = { ...doubles.session.live, usageLimit: null };
    view.rerender(tools());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("renders the quota status and clears it on session change", () => {
    doubles.session.live = {
      ...doubles.session.live!,
      status: "idle",
      usageLimit: {
        agent: "claude-code",
        resetsAt: null,
        kind: "weekly",
        scope: null,
        message: "private detail",
        continueAt: null,
        manual: "off",
        autoContinues: 0,
      },
    };
    const tools = () => (
      <ConversationWindowTools
        filesOpen={false}
        onFilesOpenChange={vi.fn()}
        onStatusInToolbarChange={vi.fn()}
      />
    );
    const view = render(tools());
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/^额度已用完$/);
    expect(status.closest("[data-session-window-status-slot]")).not.toBeNull();
    expect(host.querySelector("[data-connection-tone]")).not.toBeInTheDocument();

    doubles.session.live = { ...doubles.session.live!, sessionId: "previous-session" };
    view.rerender(tools());
    expect(screen.queryByText("额度已用完")).not.toBeInTheDocument();
  });
});
