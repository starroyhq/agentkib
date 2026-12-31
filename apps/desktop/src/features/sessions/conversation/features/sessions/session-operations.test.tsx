// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "../../desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopSessionOperations } from "./desktop-session-operations";
import { SessionPanelsContext } from "@agentkib/session-ui";
import { claudeConnectionCopy } from "@agentkib/session-ui";
import { sessionProviderDeclaration } from "@agentkib/web-client";
import { conversationWords } from "@/core/i18n";
import { useSessionViewStore } from "../../../session-view-store";
import type { SessionController } from "../../desktop-session-controller";
let session: SessionController;
vi.mock("../../desktop-session-context", () => ({ useSession: () => session }));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  SessionTools: ({
    open,
    shortcuts,
    sessionInfo,
  }: {
    open: boolean;
    shortcuts: ReactNode;
    sessionInfo?: ReactNode;
  }) =>
    open ? (
      <section>
        {shortcuts}
        {sessionInfo}
      </section>
    ) : null,
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("../../desktop-session-navigation", () => ({ useSessionNavigate: () => navigate }));
const requestBridge = vi.fn();
const backgroundLabel = "Let Claude Code run tasks in the background";
const dshTitle = "DeepSeek Harness connection";
function terminalWizard() {
  return screen.queryByRole("dialog", { name: claudeConnectionCopy[session.locale].title });
}
function View({ revision = 0 }: { revision?: number }) {
  const [open, setOpen] = useState(true);
  const [terminalOpen, setTerminalOpen] = useState(false);
  return (
    <SessionPanelsContext
      value={{
        actionsOpen: open,
        setActionsOpen: setOpen,
        filesOpen: false,
        setFilesOpen: vi.fn(),
        terminalOpen,
        setTerminalOpen,
      }}
    >
      <button onClick={() => setTerminalOpen(true)}>Open terminal directly</button>
      <button onClick={() => setOpen((value) => !value)}>Toggle actions panel</button>
      <DesktopSessionOperations
        open={open}
        onOpenChange={(value) => {
          if (revision >= 0) setOpen(value);
        }}
      />
    </SessionPanelsContext>
  );
}
function setManage(manage: boolean) {
  session = {
    ...session,
    access: { ...session.access!, device: { ...session.access!.device!, manage } },
  };
}
beforeEach(() => {
  document.documentElement.dataset.platform = "macos";
  useSessionViewStore.setState({
    workerDrawerOpen: false,
    workerDrawerFocusTick: 0,
    workerDrawerAvailability: undefined,
    activeSessionProjectAgent: undefined,
  });
  vi.stubGlobal("agentkibDesktop", { claude: { request: requestBridge } });
  requestBridge.mockReset();
  navigate.mockReset();
  requestBridge.mockImplementation(async ({ operation }: { operation: string }) => {
    if (operation === "background-tasks")
      return { backgroundTasks: { available: true, enabled: true, minimumVersion: "2.1.299" } };
    if (operation === "dsh-bridge-status")
      return { supported: true, autoStart: { available: true }, runtimes: [] };
    return {};
  });
  session = {
    selected: "session",
    current: { id: "session", agent: "claude-code" },
    locale: "zh-CN",
    t: conversationWords("zh-CN"),
    online: false,
    access: { status: "approved", device: { manage: true, id: "test-device" } },
    choose: vi.fn(),
    formatCatalogTime: vi.fn(),
    setModal: vi.fn(),
    refresh: vi.fn(),
  } as unknown as SessionController;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("closes session actions and navigates the desktop route to a review participant", async () => {
  requestBridge.mockResolvedValue({
    lead: {
      sessionId: session.selected,
      paused: false,
      scope: { approvals: [], answers: false },
      workers: [],
      pendingReports: 0,
      reviews: [
        {
          exchange: "review",
          subject: "Check export",
          author: "Alex",
          authorSessionId: "worker-1",
          reviewer: "Sam",
          reviewerSessionId: "worker-2",
          waitingFor: "Sam",
          round: 1,
          maxRounds: 3,
          status: "reviewing",
          createdAt: "2026-12-02T08:00:00Z",
        },
      ],
    },
  });
  render(<View />);
  fireEvent.click(await screen.findByRole("button", { name: "Alex" }));

  expect(navigate).toHaveBeenCalledWith({
    to: "/sessions/$sessionId",
    params: { sessionId: "worker-1" },
  });
  expect(session.choose).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

describe("Claude terminal setup entry", () => {
  it.each(["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const)(
    "keeps the terminal dialog independent of session actions in %s",
    (locale) => {
      session.locale = locale;
      session.t = conversationWords(locale);
      render(<View />);
      expect(terminalWizard()).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: `${claudeConnectionCopy[locale].title}…` }),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open terminal directly" }));
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(terminalWizard()).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: session.t.close }));
      expect(terminalWizard()).not.toBeInTheDocument();
    },
  );
  it.each(["linux", "win32", undefined] as const)(
    "keeps terminal setup absent when the host is %s",
    (hostPlatform) => {
      if (hostPlatform) document.documentElement.dataset.platform = hostPlatform;
      else delete document.documentElement.dataset.platform;
      render(<View />);
      expect(screen.queryByRole("button", { name: "连接终端…" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open terminal directly" }));
      expect(terminalWizard()).not.toBeInTheDocument();
    },
  );
  it("opens directly from the occupied choice signal and closes on session changes", () => {
    const view = render(<View />);
    fireEvent.click(screen.getByRole("button", { name: "Open terminal directly" }));
    expect(terminalWizard()).toBeVisible();
    session.selected = "another";
    session.current = { ...session.current!, id: "another" };
    view.rerender(<View revision={1} />);
    expect(terminalWizard()).not.toBeInTheDocument();
  });
  it("does not expose local terminal setup for Codex or devices without management access", () => {
    const view = render(<View />);
    setManage(false);
    view.rerender(<View revision={1} />);
    expect(screen.queryByRole("button", { name: "连接终端…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open terminal directly" }));
    expect(terminalWizard()).not.toBeInTheDocument();
    setManage(true);
    session.current = { ...session.current!, agent: "codex" };
    view.rerender(<View revision={2} />);
    expect(screen.queryByRole("button", { name: "连接终端…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open terminal directly" }));
    expect(terminalWizard()).not.toBeInTheDocument();
  });
});

describe("registered host settings", () => {
  it.each(["devin", "antigravity"] as const)(
    "shows the existing %s Project Agent outside execution controls",
    async (agent) => {
      session.locale = "en-US";
      session.t = conversationWords("en-US");
      session.current = { ...session.current!, agent };
      requestBridge.mockResolvedValue({
        capable: true,
        lead: {
          sessionId: session.selected,
          paused: false,
          scope: { approvals: [], maxAutoTurns: 25 },
          workers: [],
          pendingReports: 0,
        },
      });
      render(<View />);
      expect(await screen.findByRole("heading", { name: "Project Agent" })).toBeVisible();
      expect(requestBridge).toHaveBeenCalledWith({
        operation: "lead-status",
        sessionId: session.selected,
      });
    },
  );

  it("omits the DSH switch and gates copying installation information on management access", async () => {
    session.locale = "en-US";
    session.current = { ...session.current!, agent: "deepseek-harness" };
    const view = render(<View />);
    // The full actions come from SessionTools (mocked here as its header).
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: dshTitle })).toBeInTheDocument();
    await waitFor(() =>
      expect(requestBridge).toHaveBeenCalledWith({ operation: "dsh-bridge-status" }),
    );
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    requestBridge.mockClear();
    setManage(false);
    view.rerender(<View revision={1} />);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Install the AgentKib plugin"));
    for (const name of ["Copy directory", "Copy command"]) {
      const copy = screen.getByRole("button", { name });
      expect(copy).toBeDisabled();
      expect(copy).not.toHaveAttribute("title");
    }
    expect(requestBridge).not.toHaveBeenCalled();
  });

  it("keeps the Claude background setting disabled without a management grant", async () => {
    session.locale = "en-US";
    const view = render(<View />);
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: backgroundLabel })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    );
    requestBridge.mockClear();
    setManage(false);
    view.rerender(<View revision={1} />);
    const toggle = screen.getByRole("switch", { name: backgroundLabel });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).not.toHaveAttribute("title");
    fireEvent.click(toggle);
    expect(requestBridge).not.toHaveBeenCalled();

    setManage(true);
    session.current = { ...session.current!, agent: "codex" };
    view.rerender(<View revision={2} />);
    expect(screen.queryByRole("switch", { name: backgroundLabel })).not.toBeInTheDocument();
  });

  it("uses the selected session's declared connection and ignores another session's declaration", () => {
    session.locale = "en-US";
    session.capabilities = {
      sessionId: session.selected,
      features: {},
      provider: {
        ...sessionProviderDeclaration("claude-code")!,
        connection: { kind: "plugin-bridge" },
      },
    } as SessionController["capabilities"];
    const view = render(<View />);
    expect(screen.getByRole("heading", { name: dshTitle })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: backgroundLabel })).not.toBeInTheDocument();

    session.capabilities = { ...session.capabilities!, sessionId: "other" };
    view.rerender(<View revision={1} />);
    expect(screen.getByRole("switch", { name: backgroundLabel })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: dshTitle })).not.toBeInTheDocument();
  });

  it("omits Project Agent panel in Desktop session operations when host projectAgent.lead is false, including existing Leads (sidebar keeps the sole release entry)", async () => {
    session.locale = "en-US";
    session.t = conversationWords("en-US");
    session.current = {
      ...session.current!,
      agent: "antigravity",
      projectAgent: { lead: false, worker: false },
    };
    session.capabilities = {
      sessionId: session.selected,
      features: {},
      provider: {
        ...sessionProviderDeclaration("antigravity")!,
        projectAgent: { lead: false, worker: false },
      },
    } as SessionController["capabilities"];
    requestBridge.mockImplementation(async ({ operation }: { operation: string }) => {
      if (operation === "lead-status") {
        return {
          lead: {
            sessionId: session.selected,
            paused: true,
            reason: "platform-unsupported",
            scope: { approvals: [], answers: false, maxAutoTurns: 25 },
            workers: [],
            pendingReports: 0,
          },
        };
      }
      return {};
    });

    const regularView = render(<View />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop being a Project Agent" }),
    ).not.toBeInTheDocument();
    expect(requestBridge).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-status" }),
    );
    regularView.unmount();

    // Existing Lead on unsupported platform: Desktop keeps the sole release entry in the sidebar menu,
    // so Session Operations must not render a duplicate release-only panel.
    session.current = {
      ...session.current!,
      orchestration: { role: "lead", workers: 1, paused: true },
    };
    render(<View />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop being a Project Agent" }),
    ).not.toBeInTheDocument();
    expect(requestBridge).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-status" }),
    );
  });

  it("replaces the orphan info button with an inlined Session info group and collapsed More details", async () => {
    session.locale = "zh-CN";
    session.t = conversationWords("zh-CN");
    session.current = {
      id: "sess_01j9k8m4p2x7",
      agent: "claude-code",
      git_branch: "main",
      workspace_id: "ws-1",
      created_at: "2026-12-07T08:00:00Z",
      updated_at: "2026-12-07T09:00:00Z",
      origin: "interactive",
    } as SessionController["current"];
    session.selected = "sess_01j9k8m4p2x7";
    session.currentWorkspace = {
      id: "ws-1",
      name: "agentkib",
      path: "/workspace/agentkib",
    } as SessionController["currentWorkspace"];
    session.live = {
      sessionId: "sess_01j9k8m4p2x7",
      executionMode: "claude-managed",
      cliVersion: "2.1.325",
      model: "Opus 5.5",
    } as SessionController["live"];
    session.formatCatalogTime = (value) => value ?? "";
    render(<View />);
    expect(screen.queryByRole("button", { name: session.t.details })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "运行与控制" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "会话信息" })).toBeVisible();
    expect(screen.getByText("Claude Code · 2.1.325")).toBeVisible();
    expect(screen.getByText("Opus 5.5")).toBeVisible();
    expect(screen.getByText("/workspace/agentkib")).toBeVisible();
    expect(screen.getByText("main")).toBeVisible();
    expect(screen.getByText("sess_01j9k8m4p2x7")).toBeVisible();
    const more = screen.getByRole("button", { name: "更多详情" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("ws-1")).toBeVisible();
    expect(screen.queryByText(session.t.scope)).not.toBeInTheDocument();
  });

  it("derives resident Claude managed status from live through SessionOperations when toggling background tasks", async () => {
    session.locale = "en-US";
    session.t = conversationWords("en-US");
    session.live = {
      sessionId: session.selected,
      executionMode: "claude-managed",
    } as SessionController["live"];
    requestBridge.mockImplementation(
      async ({ operation, enabled }: { operation: string; enabled?: boolean }) => {
        if (operation === "background-tasks") {
          return {
            backgroundTasks: {
              available: true,
              enabled: enabled ?? true,
              minimumVersion: "2.1.299",
            },
          };
        }
        return {};
      },
    );

    const managedView = render(<View />);
    const toggle = screen.getByRole("switch", { name: backgroundLabel });
    await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.queryByText("Applies on next start")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(await screen.findByText("Applies on next start")).toBeVisible();
    managedView.unmount();

    session.live = {
      sessionId: session.selected,
      executionMode: "claude-follower",
    } as SessionController["live"];
    render(<View />);
    const followerToggle = screen.getByRole("switch", { name: backgroundLabel });
    await waitFor(() => expect(followerToggle).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(followerToggle);
    await waitFor(() =>
      expect(requestBridge).toHaveBeenCalledWith({
        operation: "background-tasks",
        enabled: false,
      }),
    );
    expect(screen.queryByText("Applies on next start")).not.toBeInTheDocument();
  });

  it("requests managed/context for Claude only when More details is expanded", async () => {
    const clientRequest = vi.fn(async () => ({
      available: true,
      sourceFile: "/home/user/.claude/projects/demo/session.jsonl",
    }));
    session.locale = "en-US";
    session.t = conversationWords("en-US");
    session.current = {
      id: "session",
      agent: "claude-code",
      git_branch: "main",
    } as SessionController["current"];
    session.client = { request: clientRequest } as unknown as SessionController["client"];

    render(<View />);
    expect(screen.getByRole("heading", { name: "Session info" })).toBeVisible();
    expect(clientRequest).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "More details" }));
    await waitFor(() =>
      expect(clientRequest).toHaveBeenCalledWith(
        "managed/context?sessionId=session",
        undefined,
        expect.any(AbortSignal),
      ),
    );
    expect(clientRequest).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("/home/user/.claude/projects/demo/session.jsonl")).toBeVisible();
    expect(screen.queryByText(session.t.scope)).not.toBeInTheDocument();
  });

  it("requests managed/context once for Codex on open, keeps it at one across More details toggles, and stops after closing", async () => {
    const clientRequest = vi.fn(async () => ({
      available: true,
      branchAtCreation: "feat/codex-branch",
      cwd: "/repo/worktree",
      projectId: "proj-codex-1",
      sourceFile: "/home/user/.codex/session.jsonl",
    }));
    session.locale = "en-US";
    session.t = conversationWords("en-US");
    session.current = { id: "session", agent: "codex" } as SessionController["current"];
    session.client = { request: clientRequest } as unknown as SessionController["client"];

    render(<View />);
    await waitFor(() => expect(clientRequest).toHaveBeenCalledTimes(1));
    expect(clientRequest).toHaveBeenCalledWith(
      "managed/context?sessionId=session",
      undefined,
      expect.any(AbortSignal),
    );
    expect(await screen.findByText("Branch at creation")).toBeVisible();
    expect(screen.getByText("feat/codex-branch")).toBeVisible();

    const more = screen.getByRole("button", { name: "More details" });
    fireEvent.click(more);
    expect(await screen.findByText("/repo/worktree")).toBeVisible();
    expect(screen.getByText("proj-codex-1")).toBeVisible();
    expect(screen.queryByText(/native Codex thread metadata/i)).not.toBeInTheDocument();
    expect(screen.queryByText(session.t.scope)).not.toBeInTheDocument();
    expect(clientRequest).toHaveBeenCalledTimes(1);

    fireEvent.click(more);
    fireEvent.click(more);
    expect(clientRequest).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Toggle actions panel" }));
    expect(screen.queryByRole("heading", { name: "Session info" })).not.toBeInTheDocument();
    expect(clientRequest).toHaveBeenCalledTimes(1);
  });

  it.each(["unavailable", "rejected"] as const)(
    "omits the Codex creation-branch row without error copy or retry when managed/context is %s",
    async (failureKind) => {
      const clientRequest = vi.fn(async () => {
        if (failureKind === "rejected") throw new Error("busy");
        return { available: false };
      });
      session.locale = "en-US";
      session.t = conversationWords("en-US");
      session.current = { id: "session", agent: "codex" } as SessionController["current"];
      session.client = { request: clientRequest } as unknown as SessionController["client"];

      render(<View />);
      await waitFor(() => expect(clientRequest).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText("Branch at creation")).not.toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "More details" }));
      expect(screen.queryByText("Branch at creation")).not.toBeInTheDocument();
      expect(screen.queryByText(/native Codex thread metadata/i)).not.toBeInTheDocument();
      expect(clientRequest).toHaveBeenCalledTimes(1);
    },
  );

  it("disables workspace and session ID copy buttons without throwing when Clipboard API is unavailable, and ignores write rejections", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const restoreClipboard = () => {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    };
    session.locale = "en-US";
    session.t = conversationWords("en-US");
    session.selected = "sess_copy_01";
    session.current = {
      id: "sess_copy_01",
      agent: "claude-code",
      workspace_id: "ws-1",
    } as SessionController["current"];
    session.currentWorkspace = {
      id: "ws-1",
      name: "agentkib",
      path: "/workspace/agentkib",
    } as SessionController["currentWorkspace"];

    try {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      const unavailableView = render(<View />);
      expect(screen.getByText("/workspace/agentkib")).toBeVisible();
      expect(screen.getByText("sess_copy_01")).toBeVisible();

      const copyWorkspace = screen.getByRole("button", { name: "Copy Workspace" });
      const copySessionId = screen.getByRole("button", { name: "Copy Session ID" });
      expect(copyWorkspace).toBeDisabled();
      expect(copySessionId).toBeDisabled();
      expect(copyWorkspace).not.toHaveAttribute("title");
      expect(copySessionId).not.toHaveAttribute("title");
      expect(() => fireEvent.click(copyWorkspace)).not.toThrow();
      expect(() => fireEvent.click(copySessionId)).not.toThrow();
      expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
      unavailableView.unmount();

      const writeText = vi.fn().mockRejectedValueOnce(new Error("Clipboard permission denied"));
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      render(<View />);
      const activeCopySessionId = screen.getByRole("button", { name: "Copy Session ID" });
      expect(activeCopySessionId).toBeEnabled();
      fireEvent.click(activeCopySessionId);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("sess_copy_01"));
      expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
    } finally {
      restoreClipboard();
    }
  });
});

describe("P28 compactDrawerMode drawer-visibility gate (P29 Row E / U140)", () => {
  const leadWithWorker = {
    lead: {
      sessionId: "session",
      paused: true,
      reason: "user-paused",
      scope: { approvals: [], answers: false, maxAutoTurns: 25, stallMinutes: 10 },
      pendingReports: 0,
      workers: [
        {
          sessionId: "w-1",
          name: "worker-1",
          title: "存量 Worker 任务",
          status: "idle",
        },
      ],
    },
  };

  it("enables compactDrawerMode and shows drawer jump row only when the bottom drawer is visible", async () => {
    requestBridge.mockResolvedValue(leadWithWorker);
    render(<View />);
    const jump = await screen.findByRole("button", { name: /左侧抽屉查看/ });
    expect(document.querySelector('[data-project-agent-narrowed="true"]')).not.toBeNull();
    expect(document.querySelector('[data-worker-row="w-1"]')).toBeNull();

    fireEvent.click(jump);
    expect(useSessionViewStore.getState().workerDrawerOpen).toBe(true);
    expect(useSessionViewStore.getState().workerDrawerFocusTick).toBe(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  async function renderLoadedLeadPanel() {
    let resolveLead!: (value: typeof leadWithWorker) => void;
    const leadPromise = new Promise<typeof leadWithWorker>((resolve) => {
      resolveLead = resolve;
    });
    requestBridge.mockImplementation((input: { operation?: string }) =>
      input?.operation === "lead-status" ? leadPromise : Promise.resolve({}),
    );
    render(<View />);
    await act(async () => {
      resolveLead(leadWithWorker);
      await leadPromise;
    });
  }

  async function expectFullWorkerRowWithRemoveAction() {
    const workerRow = screen.getByRole("button", { name: "worker-1" });
    expect(workerRow).toBeVisible();
    expect(workerRow).toHaveAttribute("data-worker-row", "w-1");
    expect(workerRow.querySelector("[data-worker-status-slot]")).toHaveTextContent("空闲");
    expect(document.querySelector('[data-project-agent-narrowed="true"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /左侧抽屉查看/ })).toBeNull();

    const moreActions = screen.getByRole("button", { name: "worker-1 更多操作" });
    expect(moreActions).toBeVisible();
    await act(async () => {
      fireEvent.click(moreActions);
    });
    const removeItem = screen.getByRole("menuitem", { name: "移出" });
    expect(removeItem).toBeVisible();
    expect(removeItem).not.toHaveAttribute("aria-disabled", "true");
  }

  it("hides the desktop panel when the catalog projects lead: false for an existing Lead", async () => {
    session.current = {
      ...session.current!,
      agent: "antigravity",
      projectAgent: { lead: false, worker: false },
      orchestration: { role: "lead", paused: true, workers: 1 },
    } as SessionController["current"];

    await renderLoadedLeadPanel();
    expect(screen.queryByRole("heading", { name: "项目 Agent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "worker-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /左侧抽屉查看/ })).toBeNull();
    expect(requestBridge).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-status" }),
    );
  });

  it("omits compactDrawerMode and drawer jump row when activeSessionProjectAgent reports lead === false", async () => {
    session.current = { ...session.current!, agent: "antigravity" };
    useSessionViewStore.setState({
      activeSessionProjectAgent: { sessionId: session.selected, lead: false, worker: false },
    });

    await renderLoadedLeadPanel();
    await expectFullWorkerRowWithRemoveAction();
  });

  it("omits compactDrawerMode and drawer jump row when SessionDirectory reports drawer is hidden", async () => {
    useSessionViewStore.setState({
      workerDrawerAvailability: { sessionId: session.selected, visible: false },
    });

    await renderLoadedLeadPanel();
    await expectFullWorkerRowWithRemoveAction();
  });
});
