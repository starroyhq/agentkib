import type {
  SessionActivity,
  SessionOrchestration,
  SessionSchedule,
  UsageLimitNotice,
} from "@agentkib/web-client";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { SessionWorkspace } from "./session-workspace";
import { ArtifactWorkspace, useSessionPanels, webLayoutCopy } from "@agentkib/session-ui";
import { SessionComposer } from "@/features/conversation/web-session-composer";
import { render as renderWeb } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "@/features/conversation/i18n";
const fixture = vi.hoisted(() => ({
  pathname: "/sessions",
  selected: "",
  mounts: 0,
  client: { request: vi.fn(async () => ({ artifacts: [] })) },
  files: true,
  offline: false,
  modal: null as string | null,
  agent: undefined as "codex" | "antigravity" | undefined,
  liveSessionId: undefined as string | undefined,
  activities: [] as SessionActivity[],
  orchestration: undefined as SessionOrchestration | undefined,
  schedule: undefined as SessionSchedule | undefined,
  usageLimit: undefined as UsageLimitNotice | undefined,
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { select: (v: { pathname: string }) => unknown }) =>
    select({ pathname: fixture.pathname }),
  useRouter: () => ({ state: { location: { pathname: fixture.pathname } } }),
  useNavigate: () => vi.fn(),
  Outlet: () => {
    const panels = useSessionPanels();
    if (fixture.offline) return <SessionComposer />;
    const content = (
      <div data-testid="panels">{panels?.filesOpen ? "files-open" : "files-closed"}</div>
    );
    return fixture.activities.length ? (
      <ArtifactWorkspace browser={null}>{content}</ArtifactWorkspace>
    ) : (
      content
    );
  },
}));
vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: () => ({
    t: dictionaries["zh-CN"],
    locale: "zh-CN",
    selected: fixture.selected,
    modal: fixture.modal,
    currentTitle: "测试会话",
    currentWorkspace: { name: "测试工作区" },
    online: !fixture.offline,
    controlReady: !fixture.offline,
    canSend: !fixture.offline,
    live: {
      sessionId: fixture.liveSessionId ?? fixture.selected,
      status: "idle",
      approvals: [],
      activities: fixture.activities,
      schedule: fixture.schedule,
      usageLimit: fixture.usageLimit,
    },
    current: fixture.agent
      ? {
          id: fixture.selected,
          agent: fixture.agent,
          workspace_id: "workspace",
          availability: "readable",
          orchestration: fixture.orchestration,
        }
      : undefined,
    client: fixture.client,
    message: "",
    setMessage: vi.fn(),
    access: {
      status: "approved",
      experimentalEnabled: true,
      device: { send: true, files: fixture.files },
    },
    sessions: [],
    workspaces: [],
    pendingSessions: {},
    setModal: vi.fn(),
    refresh: vi.fn(),
    post: vi.fn(),
    leaveSession: vi.fn(),
  }),
}));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  PendingCenter: () => {
    useEffect(() => {
      fixture.mounts++;
    }, []);
    return <button>pending-center</button>;
  },
}));
vi.mock("@/features/conversation/features/catalog/session-catalog", () => ({
  SessionCatalog: () => null,
}));
afterEach(() => {
  cleanup();
  fixture.pathname = "/sessions";
  fixture.selected = "";
  fixture.mounts = 0;
  fixture.files = true;
  fixture.offline = false;
  fixture.modal = null;
  fixture.agent = undefined;
  fixture.liveSessionId = undefined;
  fixture.activities = [];
  fixture.orchestration = undefined;
  fixture.schedule = undefined;
  fixture.usageLimit = undefined;
});
describe("workspace navigation", () => {
  it("keeps one pending center mounted when entering and leaving a session", () => {
    const view = render(<SessionWorkspace />);
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    view.rerender(<SessionWorkspace />);
    expect(screen.getAllByRole("button", { name: "pending-center" })).toHaveLength(1);
    expect(fixture.mounts).toBe(1);
    fixture.pathname = "/sessions";
    fixture.selected = "";
    view.rerender(<SessionWorkspace />);
    expect(fixture.mounts).toBe(1);
  });
  it("keeps the Project Agent identity and the three independent statuses in the fixed title", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    fixture.agent = "codex";
    fixture.orchestration = { role: "lead", workers: 2, paused: true, reason: "manual" };
    fixture.schedule = { paused: true, reason: "cancelled", revision: 3 };
    fixture.usageLimit = {
      agent: "codex",
      kind: "weekly",
      scope: null,
      message: "usage limit",
      resetsAt: null,
      manual: "off",
      continueAt: null,
      autoContinues: 0,
    };
    const view = renderWeb(<SessionWorkspace />);
    expect(screen.getByRole("heading", { name: "测试会话" }).parentElement).toHaveTextContent(
      "项目 Agent",
    );
    expect(screen.getByText("会话队列已暂停")).toBeVisible();
    expect(screen.getByText("项目 Agent 委派已暂停")).toBeVisible();
    expect(screen.getByText("额度已用完")).toBeVisible();

    fixture.offline = true;
    view.rerender(<SessionWorkspace />);
    expect(screen.getByText("项目 Agent")).toBeVisible();
    expect(screen.getByText(webLayoutCopy["zh-CN"].offline)).toBeVisible();

    fixture.pathname = "/sessions/next";
    view.rerender(<SessionWorkspace />);
    expect(screen.queryByText("项目 Agent")).not.toBeInTheDocument();
    expect(screen.queryByText("项目 Agent 委派已暂停")).not.toBeInTheDocument();
    expect(screen.queryByText("额度已用完")).not.toBeInTheDocument();

    fixture.selected = "next";
    fixture.orchestration = undefined;
    view.rerender(<SessionWorkspace />);
    expect(screen.queryByText("项目 Agent")).not.toBeInTheDocument();
  });

  it("shows the disconnect once when the workspace header already has the status", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    fixture.offline = true;
    fixture.agent = "codex";
    renderWeb(<SessionWorkspace />);
    expect(screen.getAllByText(webLayoutCopy["zh-CN"].offline)).toHaveLength(1);
    expect(screen.getByRole("button", { name: dictionaries["zh-CN"].send })).toBeDisabled();
  });

  it("keeps the panel for the next session only once its route matches the selection", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    const view = render(<SessionWorkspace />);
    fireEvent.click(screen.getByRole("button", { name: "文件与产物" }));
    expect(screen.getByTestId("panels")).toHaveTextContent("files-open");
    fixture.selected = "other";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-closed");
    fixture.pathname = "/sessions/other";
    fixture.agent = "antigravity";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-open");
    expect(screen.getByRole("button", { name: "文件与产物" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fixture.pathname = "/sessions/s";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-closed");
    fixture.selected = "s";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-open");
  });
  it.each(["new", "home", "revoked"])("does not reopen an old file panel after %s", (next) => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    const view = render(<SessionWorkspace />);
    fireEvent.click(screen.getByRole("button", { name: "文件与产物" }));
    if (next === "revoked") fixture.files = false;
    else fixture.pathname = next === "new" ? "/sessions/new" : "/sessions";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-closed");
    fixture.files = true;
    fixture.pathname = "/sessions/s";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-closed");
  });
  it("does not expose file browsing without the existing permission", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    fixture.files = false;
    render(<SessionWorkspace />);
    expect(screen.queryByRole("button", { name: "文件与产物" })).not.toBeInTheDocument();
  });
  it("releases the fullscreen file panel when a global approval opens", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    const view = render(<SessionWorkspace />);
    fireEvent.click(screen.getByRole("button", { name: "文件与产物" }));
    expect(screen.getByTestId("panels")).toHaveTextContent("files-open");
    fixture.modal = "approval";
    view.rerender(<SessionWorkspace />);
    expect(screen.getByTestId("panels")).toHaveTextContent("files-closed");
  });

  it("keeps the shared activity control in the header and uses only the selected session's activity", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    fixture.agent = "codex";
    fixture.liveSessionId = "s";
    fixture.activities = [
      { id: "research", kind: "subagent", title: "Research subagent", status: "running" },
    ];
    const view = renderWeb(<SessionWorkspace />);
    const button = screen.getByRole("button", { name: "会话活动" });
    expect(button.closest("header")).toContainElement(
      screen.getByRole("heading", { name: "测试会话" }),
    );
    const divider = button.closest("header")?.querySelector("[data-session-panel-divider]");
    expect(divider).toHaveAttribute("aria-hidden", "true");
    const files = screen.getByRole("button", { name: "文件与产物" });
    expect(button.compareDocumentPosition(divider!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(divider?.compareDocumentPosition(files)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(button).toHaveClass("size-11");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-description", expect.stringContaining("1 个子代理"));
    fireEvent.click(button);
    fireEvent.click(screen.getByTestId("panels"));
    expect(button).toHaveAttribute("aria-expanded", "false");

    fixture.pathname = "/sessions/other";
    view.rerender(<SessionWorkspace />);
    expect(screen.queryByRole("button", { name: "会话活动" })).toBeNull();
    fixture.selected = "other";
    view.rerender(<SessionWorkspace />);
    expect(screen.queryByRole("button", { name: "会话活动" })).toBeNull();

    fixture.agent = "antigravity";
    view.rerender(<SessionWorkspace />);
    expect(screen.queryByRole("button", { name: "会话活动" })).toBeNull();
  });

  it("constrains the session main pane so only the transcript scroller owns vertical overflow", () => {
    fixture.pathname = "/sessions/s";
    fixture.selected = "s";
    const { container } = render(<SessionWorkspace />);
    const main = container.querySelector("main");
    expect(main).toHaveClass("min-h-0", "overflow-hidden");
  });
});
