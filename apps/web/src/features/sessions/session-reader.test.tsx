import { claimSourceSessionInput } from "../../../../../packages/session-ui/src/session-continuation-drafts";
import {
  SessionHeaderStatus,
  SessionPanelsContext,
  SessionSendQueue,
  sessionDegradationMemory,
  useSessionCapabilities,
} from "@agentkib/session-ui";
import { useState } from "react";
import { NewSessionEntryContext } from "./new-session/new-session-pane";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/features/conversation/web-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type Access,
  type ConversationEvent,
  type SessionCapabilities,
  type SessionQueue,
} from "@agentkib/web-client";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { dictionaries } from "@/features/conversation/i18n";
import { SessionReader } from "@/features/conversation/features/sessions/web-session-reader";
import { useSession } from "@/features/conversation/web-session-context";
import { webLayoutCopy } from "@agentkib/session-ui";
import { claudeConnectionReason } from "@agentkib/session-ui";
import { sessionReason } from "@/features/conversation/session-copy";
import { sessionDisplayState } from "@/features/conversation/web-session-display";

vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: vi.fn(),
}));
vi.mock("@/features/conversation/features/sessions/session-operations", () => ({
  SessionOperations: () => null,
}));

let state: ReturnType<typeof useSession>;
function message(id: string, content: string): ConversationEvent {
  return { id, content, kind: "agent-message", attachment_count: 0, truncated: false };
}
const latest = webLayoutCopy["zh-CN"].jumpToLatest;

function complete<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  state = {
    selected: "first",
    client: new WebClient(vi.fn()),
    liveContentVersion: 0,
    access: { protocolVersion: 2, experimentalEnabled: false },
    current: { id: "first", agent: "codex" },
    t: dictionaries["zh-CN"],
    locale: "zh-CN",
    page: { events: [message("tail", "First answer")], warnings: [], next_cursor: "older" },
    message: "first line",
    setMessage: vi.fn(),
    scroll: { current: null },
    earlier: vi.fn(),
    setModal: vi.fn(),
  } as unknown as ReturnType<typeof useSession>;
  vi.mocked(useSession).mockImplementation(() => state);
});
afterEach(cleanup);

it("marks a partially cached Antigravity history and keeps the known read-only composer closed", () => {
  state = {
    ...state,
    current: { ...state.current!, agent: "antigravity" },
    message: "",
    page: { ...state.page!, warnings: ["history.warning.partial"] },
    live: {
      sessionId: state.selected,
      status: "unsupported",
      revision: 1,
      sendEnabled: false,
      reason: "session-read-only",
      approvals: [],
      questions: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByText("First answer")).toBeVisible();
  expect(screen.getByText("仅显示本地已缓存记录")).toBeVisible();
  expect(screen.getByText("仅可查看")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps a fenced Antigravity draft available without reopening the editor", () => {
  state = {
    ...state,
    online: true,
    controlReady: true,
    current: { ...state.current!, agent: "antigravity", workspace_id: "project" },
    message: "Saved draft",
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      csrfToken: "fixture",
      bootId: "boot",
      device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
    },
    capabilities: {
      sessionId: "first",
      supportTier: "shallow",
      executionMode: "acp-managed",
      status: "unsupported",
      features: { send: { available: false, reason: "session-read-only" } },
    },
    live: {
      sessionId: state.selected,
      status: "unsupported",
      revision: 1,
      sendEnabled: false,
      reason: "session-read-only",
      approvals: [],
      questions: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByRole("textbox")).toHaveValue("Saved draft");
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(screen.getAllByText("草稿已保留").length).toBeGreaterThan(0);
});

it("keeps shallow direct send while fencing unsupported composer controls", () => {
  state = {
    ...state,
    online: true,
    controlReady: true,
    canSend: true,
    busy: false,
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      csrfToken: "fixture",
      bootId: "boot",
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        send: true,
        approve: false,
        attachments: true,
      },
    },
    current: { ...state.current!, agent: "antigravity" },
    capabilitiesLoading: false,
    capabilities: {
      sessionId: "first",
      supportTier: "shallow",
      status: "idle",
      executionMode: "acp-managed",
      features: {
        send: { available: true },
        stop: { available: false, reason: "shallow-support-operation-disabled" },
        attachments: { available: false, reason: "shallow-support-operation-disabled" },
        settings: { available: false, reason: "shallow-support-operation-disabled" },
      },
    },
    live: {
      sessionId: "first",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByRole("textbox")).toBeEnabled();
  expect(screen.getByRole("button", { name: /发送|send/i })).toBeEnabled();
  expect(screen.queryByText("shallow-support-operation-disabled")).toBeNull();
});

it("keeps direct send disabled while shallow capabilities are still being read", () => {
  state = {
    ...state,
    online: true,
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      csrfToken: "fixture",
      bootId: "boot",
      device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
    },
    current: { ...state.current!, agent: "antigravity" },
    capabilities: undefined,
    capabilitiesLoading: true,
    live: {
      sessionId: "first",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByRole("textbox")).toHaveValue("first line");
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(screen.queryByRole("button", { name: /send/i })).toBeNull();
  expect(screen.getByText("状态未确认")).toBeVisible();
});

it("explains the shallow operation refusal without exposing its code", () => {
  state = {
    ...state,
    online: true,
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      csrfToken: "fixture",
      bootId: "boot",
      device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
    },
    current: { ...state.current!, agent: "antigravity" },
    notice: "notDispatched",
    noticeSource: "send",
    noticeReason: "shallow-support-operation-disabled",
    capabilities: {
      sessionId: "first",
      status: "idle",
      executionMode: "acp-managed",
      features: { send: { available: true } },
    },
    live: {
      sessionId: "first",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByText(/此 Antigravity 会话只支持直接对话/)).toBeVisible();
  expect(screen.queryByText("shallow-support-operation-disabled")).toBeNull();
});

it("does not turn an empty Antigravity cache projection into an empty new session", () => {
  state = {
    ...state,
    current: { ...state.current!, agent: "antigravity" },
    message: "",
    page: { events: [], warnings: ["history.warning.partial"] },
    live: {
      sessionId: state.selected,
      status: "unsupported",
      revision: 1,
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
      approvals: [],
      questions: [],
    },
  };
  render(<SessionReader />);
  expect(screen.getByText("为防唤醒未确认的旧任务，暂未加载此记录")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText(/暂无消息/)).toBeNull();
});

it.each(["notDispatched", "uncertain"] as const)(
  "keeps confirmed Antigravity read-only evidence above an earlier %s receipt",
  (notice) => {
    state = {
      ...state,
      online: true,
      current: { ...state.current!, agent: "antigravity" },
      notice,
      message: "original draft",
      noticeSource: "send",
      noticeReason: notice === "notDispatched" ? "control_preflight_rejected" : undefined,
      live: {
        sessionId: state.selected,
        status: "unsupported",
        revision: 2,
        sendEnabled: false,
        reason: "session-read-only",
        approvals: [],
      },
    };
    render(<SessionReader />);
    expect(screen.getByText("仅可查看")).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("original draft");
    expect(screen.getByRole("textbox")).toBeDisabled();
    if (notice === "uncertain") {
      expect(screen.getByText("本次发送结果未确认 · 不会自动重发")).toBeVisible();
      expect(screen.queryByRole("button", { name: /开新会话/ })).not.toBeInTheDocument();
    }
  },
);

it.each([false, true])(
  "keeps a known Antigravity refusal actionable after a failed capability read (pending outcome: %s)",
  (unknown) => {
    const client = new WebClient(vi.fn());
    const current = { ...state.current!, agent: "antigravity" as const, workspace_id: "project" };
    const access: Access = {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      csrfToken: "fixture",
      bootId: "boot",
      device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
    };
    const observed = { runtimeBootId: "runtime", revision: 1 };
    const draft = { text: "Keep the original draft", files: [], references: [] };
    const requestId = "confirmed-refusal";
    const memory = sessionDegradationMemory(client);
    memory.accept(access);
    const claim = claimSourceSessionInput(client, current, access, draft)!;
    expect(claim.bind({ requestId, current, access, observed, draft })).toBe(true);
    memory.settleInput(client, current, access, requestId, {
      kind: "refused",
      reason: "control_preflight_rejected",
    });
    claim.finish();
    state = {
      ...state,
      online: true,
      client,
      access,
      current,
      message: "Other editor content",
      historyReferences: [],
      live: {
        sessionId: state.selected,
        status: "idle",
        revision: 1,
        sendEnabled: true,
        approvals: [],
      },
      capabilities: undefined,
      writeRefusal: memory.parked(current)?.refusal,
      ...(unknown && { notice: "uncertain" as const, noticeSource: "send" as const }),
    };
    const start = vi.fn();
    render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession: start }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(screen.getByRole("textbox")).toHaveValue("Other editor content");
    expect(screen.getByRole("textbox")).toBeDisabled();
    if (unknown) {
      expect(screen.getByText("本次发送结果未确认 · 不会自动重发")).toBeVisible();
      expect(screen.queryByRole("button", { name: "开新会话继续" })).not.toBeInTheDocument();
    } else {
      expect(screen.getByText("会话状态暂无法确认 · 本次未发送")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "开新会话继续" }));
      expect(start).toHaveBeenCalledExactlyOnceWith(draft, requestId);
    }
  },
);

it("shows the current Antigravity attachment refusal ahead of earlier quota feedback", () => {
  state = {
    ...state,
    online: true,
    current: { ...state.current!, agent: "antigravity" },
    notice: "notDispatched",
    noticeSource: "send",
    noticeReason: "invalid_attachment_image",
    capabilities: {
      sessionId: "first",
      status: "idle",
      executionMode: "acp-managed",
      features: { send: { available: true } },
    },
    live: {
      sessionId: state.selected,
      status: "idle",
      revision: 2,
      sendEnabled: true,
      reason: "antigravity-usage-limited",
      approvals: [],
    },
  };
  render(<SessionReader />);
  expect(screen.queryByText("额度可用后发消息继续")).not.toBeInTheDocument();
  expect(
    screen.getByText(sessionReason("zh-CN", "invalid_attachment_image", "web").text),
  ).toBeVisible();
});

it("clears a transcript line range when the file panel closes or changes scope", async () => {
  const artifact = {
    id: "report",
    name: "report.txt",
    kind: "file",
    mime: "text/plain",
    previewKind: "text",
    revision: "revision",
    size: 13,
  };
  const request = vi.fn(async (path: string) => {
    if (path === "files/workspaces") return { workspaces: [{ id: "workspace", name: "Project" }] };
    if (path.startsWith("artifacts/resolve?")) return { artifact };
    if (path.startsWith("artifacts?")) return { artifacts: [artifact] };
    if (path.startsWith("files/text?")) return { text: "first\nsecond\n" };
    throw new Error(`unexpected path ${path}`);
  });
  state = {
    ...state,
    online: true,
    access: {
      ...state.access!,
      status: "approved",
      bootId: "boot-1",
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        files: true,
        send: false,
        approve: false,
        attachments: false,
      },
    },
    current: { ...state.current!, workspace_id: "workspace" },
    client: { request } as never,
    page: {
      ...state.page!,
      events: [message("tail", "[Referenced line](file:///project/report.txt#L2)")],
    },
  };
  function Conversation() {
    const [filesOpen, setFilesOpen] = useState(false);
    return (
      <SessionPanelsContext
        value={{ filesOpen, setFilesOpen, actionsOpen: false, setActionsOpen: () => {} }}
      >
        <button onClick={() => setFilesOpen(true)}>Open file list</button>
        <SessionReader />
      </SessionPanelsContext>
    );
  }
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    const view = render(<Conversation />);
    const link = () => screen.getByRole("button", { name: "Referenced line" });
    fireEvent.click(link());
    expect(await screen.findByText("second", { selector: "mark" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭文件面板" }));
    expect(await screen.findByRole("button", { name: "Referenced line" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Open file list" }));
    expect(await screen.findByRole("button", { name: "report.txt" })).toBeVisible();
    expect(screen.queryByText("second", { selector: "mark" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭文件面板" }));

    fireEvent.click(link());
    expect(await screen.findByText("second", { selector: "mark" })).toBeVisible();
    state.access = { ...state.access!, bootId: "boot-2" };
    view.rerender(<Conversation />);
    fireEvent.click(await screen.findByRole("button", { name: "report.txt" }));
    expect(await screen.findByText("first second", { selector: "pre" })).toBeVisible();
    expect(screen.queryByText("second", { selector: "mark" })).toBeNull();
    expect(
      request.mock.calls.filter(([path]) => path.startsWith("artifacts/resolve?")),
    ).toHaveLength(2);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

it("replaces the Web composer during a verified restart and restores text and attachments", async () => {
  state = {
    ...state,
    online: true,
    controlReady: true,
    busy: false,
    canSend: true,
    canStop: false,
    message: "Saved draft",
    setMessage: vi.fn(),
    control: vi.fn(),
    client: {
      uploadAttachment: vi.fn(async (_: string, file: File) => ({
        id: "staged-file",
        name: file.name,
        mime: file.type,
        size: file.size,
        version: "1",
      })),
    } as never,
    capabilities: {
      sessionId: "first",
      executionMode: "claude-managed",
      status: "idle",
      features: { attachments: { available: true } },
    },
    current: { ...state.current!, agent: "claude-code" },
    access: {
      ...state.access!,
      status: "approved",
      experimentalEnabled: true,
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        send: true,
        approve: false,
        attachments: true,
      },
    },
    live: {
      sessionId: "first",
      executionMode: "claude-managed",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
    },
  };
  const view = render(<SessionReader />);
  const editor = screen.getByRole("textbox", { name: state.t.message });
  expect(editor).toHaveValue("Saved draft");
  const attachment = new File(["notes"], "notes.txt", { type: "text/plain" });
  fireEvent.paste(editor, { clipboardData: { files: [attachment] } });
  const staged = await screen.findByRole("button", { name: "移除附件: notes.txt" });
  (editor as HTMLTextAreaElement).setSelectionRange(1, 4);
  state.live = { ...state.live!, status: "outcome-unknown", revision: 2, sendEnabled: false };
  state.capabilities = {
    sessionId: "first",
    executionMode: "claude-managed",
    status: "outcome-unknown",
    features: { ...state.capabilities?.features, "writer-cleanup-restart": { available: true } },
  };
  view.rerender(<SessionReader />);
  const lock = screen.getByText("写入锁定 · 需重启电脑");
  expect(lock.closest("[data-session-composer-lock]")).toBeVisible();
  expect(lock.closest(".reader-composer")).not.toBeNull();
  expect(editor).not.toBeVisible();
  expect(screen.queryByRole("textbox", { name: state.t.message })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "草稿已保留" }));
  const draftPreview = screen.getByRole("dialog", { name: "草稿已保留" });
  expect(draftPreview).toHaveTextContent("Saved draft");
  expect(draftPreview).toHaveTextContent("notes.txt");
  expect(staged).not.toBeVisible();

  // The live snapshot can clear the lock before the capabilities refresh arrives.
  state.live = { ...state.live, status: "idle", revision: 3, sendEnabled: true };
  view.rerender(<SessionReader />);
  expect(screen.queryByText("写入锁定 · 需重启电脑")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: state.t.message })).toBe(editor);
  expect(editor).toHaveValue("Saved draft");
  expect(editor).toHaveProperty("selectionStart", 1);
  expect(editor).toHaveProperty("selectionEnd", 4);
  expect(staged).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "草稿已保留" })).not.toBeInTheDocument();
});

it.each([false, true])(
  "keeps a device without send permission read-only during a write lock (advanced control: %s)",
  (advancedControl) => {
    state = {
      ...state,
      online: true,
      controlReady: true,
      busy: false,
      canSend: false,
      message: "",
      client: {} as ReturnType<typeof useSession>["client"],
      access: {
        ...state.access!,
        status: "approved",
        experimentalEnabled: true,
        device: {
          id: "browser",
          name: "Browser",
          accessMode: "full",
          send: false,
          approve: false,
          advancedControl,
        },
      },
      current: { ...state.current!, agent: "claude-code" },
      live: {
        sessionId: "first",
        executionMode: "claude-managed",
        status: "outcome-unknown",
        revision: 2,
        sendEnabled: false,
        approvals: [],
      },
      capabilities: {
        sessionId: "first",
        executionMode: "claude-managed",
        status: "outcome-unknown",
        features: { "writer-cleanup-restart": { available: true } },
      },
    };
    render(
      <>
        <header>
          <SessionHeaderStatus
            locale={state.locale}
            reconnecting={false}
            status={sessionDisplayState(state, "web")}
          />
        </header>
        <SessionReader />
      </>,
    );
    expect(screen.getByText("仅可查看").closest(".reader-composer")).toBeVisible();
    expect(screen.getByRole("banner")).toHaveTextContent("需重启电脑");
    expect(screen.getAllByText("需重启电脑")).toHaveLength(1);
    expect(document.querySelector("[data-session-composer-lock]")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: state.t.message })).not.toBeInTheDocument();
  },
);

it("keeps the queue visible outside the writer lock and lets only pending items be removed", async () => {
  const statuses = ["pending", "claimed", "dispatched", "unknown"] as const;
  const queue = statuses.map((status) => ({
    id: status,
    status,
    text: `Queued ${status}`,
    actions: { delete: { available: true } },
  }));
  const runSessionAction = vi.fn(async () => ({ accepted: true }));
  state = {
    ...state,
    online: true,
    controlReady: false,
    message: "",
    access: {
      ...state.access!,
      status: "approved",
      experimentalEnabled: true,
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        send: true,
        approve: false,
        advancedControl: true,
        manage: true,
      },
    },
    current: { ...state.current!, agent: "claude-code" },
    live: {
      sessionId: "first",
      executionMode: "claude-managed",
      status: "outcome-unknown",
      revision: 2,
      sendEnabled: false,
      approvals: [],
      questions: [],
    },
    capabilities: {
      sessionId: "first",
      executionMode: "claude-managed",
      status: "outcome-unknown",
      features: {
        "writer-cleanup-restart": { available: true },
        "end-process": { available: true },
        "queue-list": { available: true },
        "queue-delete": { available: true },
        "queue-reorder": { available: true },
        "queue-update": { available: true },
      },
    },
    runSessionAction,
    client: {
      sessionQueue: vi.fn(async () => ({ sessionId: "first", data: queue, paused: true })),
    } as never,
  };
  render(<SessionReader />);
  const lock = screen.getByText("写入锁定 · 需重启电脑").closest("[data-session-composer-lock]")!;
  const list = await screen.findByRole("list");
  expect(list).toBeVisible();
  expect(lock).not.toContainElement(list);
  expect(screen.queryByRole("textbox", { name: state.t.message })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
  const rows = within(list).getAllByRole("listitem");
  for (const [index, status] of statuses.entries()) {
    const row = within(rows[index]!);
    expect(row.getByText(`Queued ${status}`)).toBeVisible();
    if (status === "unknown") {
      // D-3 A: writer-locked unknown entries are structurally unremovable and hide the remove action.
      expect(rows[index]).toHaveAttribute("data-queue-item-state", "unverified-locked");
      expect(row.queryByRole("button", { name: "移除" })).not.toBeInTheDocument();
      continue;
    }
    const remove = row.getByRole("button", { name: "移除" });
    if (status === "pending") expect(remove).toBeEnabled();
    else {
      expect(remove).toBeDisabled();
      expect(remove).not.toHaveAttribute("title");
    }
    expect(row.getAllByRole("button")).toEqual([remove]);
  }
  await act(async () => fireEvent.click(within(rows[0]!).getByRole("button", { name: "移除" })));
  expect(runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
    queuedSubmissionId: "pending",
  });
});

function viewport(height = 1200) {
  const node = state.scroll.current!;
  Object.defineProperties(node, {
    scrollHeight: { value: height, configurable: true },
    clientHeight: { value: 300, configurable: true },
  });
  return node;
}
function moveTo(top: number) {
  const node = viewport();
  node.scrollTop = node.scrollHeight - node.clientHeight;
  fireEvent.wheel(node, { deltaY: top - node.scrollTop });
  node.scrollTop = top;
  fireEvent.scroll(node);
  return node;
}

it("shows the host's temporary-directory status only on the matching Codex session", () => {
  state.live = {
    sessionId: "first",
    revision: 4,
    status: "idle",
    executionMode: "codex-managed",
    sendEnabled: false,
    approvals: [],
    workspaceResumeRestriction: "temporary-directory",
  };
  const view = render(<SessionReader />);
  expect(screen.getByText("临时目录受限")).toBeVisible();
  expect(screen.queryByRole("button", { name: "在工作区内续接" })).not.toBeInTheDocument();
  state.live = { ...state.live, sessionId: "second" };
  view.rerender(<SessionReader />);
  expect(screen.queryByText("临时目录受限")).not.toBeInTheDocument();
});

it("shows legacy tool details inline and leaves empty rows static", () => {
  const first: ConversationEvent = {
    id: "mcp-tool",
    kind: "tool-summary",
    content: "  saved tool output  ",
    tool_name: "mcp__agentkib-bridge__worker_send",
    tool_status: "completed",
    attachment_count: 0,
    truncated: true,
  };
  const empty: ConversationEvent = {
    ...first,
    id: "empty-tool",
    tool_name: "Bash",
    content: "   ",
    tool: { kind: "execute", content: [], truncated: true },
  };
  state.page = { events: [first, empty], warnings: [] };
  const { container } = render(<SessionReader />);
  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  const button = screen.getByRole("button", { name: /展开详情.*worker_send/ });
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(button).toHaveAttribute("title", "agentkib-bridge");
  expect(screen.queryByRole("button", { name: /Bash/ })).not.toBeInTheDocument();
  const emptyRow = container.querySelector('[data-event-id="empty-tool"]');
  expect(emptyRow).toHaveTextContent("Bash");
  expect(emptyRow).toHaveTextContent("部分内容已截断");
  expect(emptyRow?.querySelector("svg, [aria-expanded]")).toBeNull();
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "true");
  const details = button.nextElementSibling! as HTMLElement;
  expect(details.querySelector("pre")).toBeNull();
  fireEvent.click(within(details).getByRole("button", { name: "原始参数" }));
  expect(details.querySelector("pre")?.textContent).toBe(first.content);
  expect(screen.getByText("预览已截断")).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText(/没有可显示的详情/)).not.toBeInTheDocument();
});

it.each([
  { reason: "user-paused", reads: "pending", visible: true, resume: true },
  { reason: "user-paused", reads: "empty", visible: false, resume: false },
  { reason: "user-paused", reads: "failed", visible: true, resume: false },
  { reason: "user-paused", reads: "denied", visible: false, resume: false },
  {
    reason: "scheduled-outcome-unknown",
    reads: "skipped",
    reconcile: true,
    visible: false,
    resume: false,
  },
  { reason: "scheduled-input-unconfirmed", reads: "pending", visible: true, resume: true },
  { reason: "scheduled-input-unconfirmed", reads: "empty", visible: true, resume: true },
  {
    reason: "scheduled-input-unconfirmed",
    reads: "skipped",
    reconcile: true,
    visible: false,
    resume: false,
  },
  { reason: "usage-limit", reads: "skipped", visible: false, resume: false },
])(
  "uses queue evidence for $reason ($reads)",
  async ({ reason, reads, reconcile, visible, resume }) => {
    const queue = vi.fn(async () => {
      if (reads === "failed") throw new Error("queue unavailable");
      return { sessionId: "first", data: reads === "pending" ? [{ status: "pending" }] : [] };
    });
    const schedule = { paused: true, revision: 3, reason, requiresReconcile: reconcile };
    state = {
      ...state,
      online: true,
      controlReady: true,
      access: {
        ...state.access!,
        status: "approved",
        experimentalEnabled: true,
        bootId: "boot",
        device: { id: "device", advancedControl: reads !== "denied" },
      },
      current: { ...state.current!, agent: "claude-code" },
      live: {
        sessionId: "first",
        executionMode: "claude-managed",
        status: "idle",
        approvals: [],
        revision: 3,
        schedule,
        usageLimit: {
          agent: "claude-code",
          message: "",
          kind: "weekly",
          scope: null,
          autoContinues: 0,
          resetsAt: 1000,
          continueAt: 2000,
          manual: null,
        },
      },
      capabilities: {
        sessionId: "first",
        features: { "queue-resume": { available: reads !== "denied" } },
      },
      client: { sessionQueue: queue },
      runSessionAction: vi.fn(),
    } as unknown as ReturnType<typeof useSession>;
    await act(async () => {
      render(<SessionReader />);
    });
    if (reads === "skipped" || reads === "denied") expect(queue).not.toHaveBeenCalled();
    else expect(queue).toHaveBeenCalledWith("first", "claude-code", expect.any(AbortSignal));
    const button = screen.queryByRole("button", { name: /^恢复$/ });
    if (visible) {
      expect(screen.getByText("排队已暂停")).toBeVisible();
      if (resume) expect(button).toBeEnabled();
      else expect(button).not.toBeInTheDocument();
    } else {
      expect(screen.queryByText("排队已暂停")).not.toBeInTheDocument();
      expect(button).not.toBeInTheDocument();
    }
  },
);

it("previews the assigned task in the Web queue without its project notice", async () => {
  const session = {
    selected: "first",
    locale: "en-US",
    online: true,
    controlReady: true,
    busy: false,
    access: {
      status: "approved",
      experimentalEnabled: true,
      device: { id: "device", advancedControl: true, send: true },
    },
    live: { sessionId: "first" },
    capabilities: { sessionId: "first", features: { "queue-list": { available: true } } },
    client: {
      sessionQueue: vi.fn(async () => ({
        sessionId: "first",
        data: [
          {
            id: "queued",
            status: "pending",
            text: "Project Agent notice:\nRelease status.\n\nTask from your Project Agent:\nRun tests.",
          },
        ],
      })),
    },
  } as unknown as Parameters<typeof SessionSendQueue>[0]["session"];
  render(<SessionSendQueue session={session} agent="devin" />);
  expect(await screen.findByText("Run tests.")).toHaveAttribute("title", "Run tests.");
  expect(screen.queryByText(/Release status/)).not.toBeInTheDocument();
});

it.each([false, true])(
  "offers one queue recovery action when inline items are visible: %s",
  async (hasItems) => {
    const queue = vi.fn(async () => ({
      sessionId: "first",
      paused: true,
      requiresResume: true,
      data: hasItems ? [{ id: "pending", status: "pending", text: "Queued task" }] : [],
    }));
    const runSessionAction = vi.fn(async () => ({ accepted: true }));
    state = {
      ...state,
      online: true,
      controlReady: true,
      busy: false,
      canSend: true,
      message: "",
      setMessage: vi.fn(),
      current: { ...state.current!, agent: "claude-code" },
      access: {
        ...state.access!,
        status: "approved",
        experimentalEnabled: true,
        device: { id: "device", advancedControl: true, send: true },
      },
      live: {
        sessionId: "first",
        executionMode: "claude-managed",
        status: "idle",
        revision: 3,
        approvals: [],
        schedule: { paused: true, reason: "scheduled-input-unconfirmed", revision: 3 },
      },
      capabilities: {
        sessionId: "first",
        features: { "queue-list": { available: true }, "queue-resume": { available: true } },
      },
      client: { sessionQueue: queue },
      runSessionAction,
    } as unknown as ReturnType<typeof useSession>;
    render(<SessionReader />);
    const resumeName = hasItems ? "恢复队列" : "恢复";
    const resume = await screen.findByRole("button", { name: resumeName });
    expect(resume).toBeEnabled();
    if (hasItems) {
      const list = screen.getByRole("list", { name: "待发队列" });
      expect(list).toHaveTextContent("Queued task");
      expect(list).not.toContainElement(resume);
      expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
      queue.mockRejectedValueOnce(new Error("queue read failed"));
      act(() => publishSessionInvalidation(state.client, state.selected, ["queue"]));
      const retry = await screen.findByRole("button", { name: "重试" });
      expect(list).toHaveTextContent("Queued task");
      expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
      await act(async () => fireEvent.click(retry));
      await screen.findByRole("button", { name: resumeName });
    } else {
      expect(screen.queryByRole("list", { name: "待发队列" })).not.toBeInTheDocument();
    }
    await act(async () => fireEvent.click(screen.getByRole("button", { name: resumeName })));
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
  },
);

describe("conversation reading position", () => {
  it("shows the source of an observed DSH turn and removes the spinner when observation ends", () => {
    state = {
      ...state,
      current: { ...state.current!, agent: "deepseek-harness" },
      online: true,
      live: {
        sessionId: "first",
        status: "running",
        revision: 1,
        approvals: [],
        executionMode: "dsh-follower",
        executionLocation: "external",
        reason: "dsh-native-turn-observed",
        sendEnabled: false,
        stopEnabled: false,
      },
    };
    const view = render(<SessionReader />);
    expect(screen.getByText("在 DeepSeek Harness 中运行 · 来自会话记录")).toHaveAttribute(
      "data-session-turn-status",
      "running",
    );
    state.live = {
      ...state.live!,
      status: "unsupported",
      executionLocation: null,
      reason: "dsh-native-status-unknown",
    };
    view.rerender(<SessionReader />);
    expect(screen.queryByText(/来自会话记录/)).not.toBeInTheDocument();
    expect(view.container.querySelector("[data-session-turn-status]")).toBeNull();
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "renders authenticated reconnect failures in %s and clears the prior reason",
    (locale) => {
      state = {
        ...state,
        locale,
        t: dictionaries[locale],
        online: true,
        controlReady: true,
        canSend: false,
        canStop: false,
        busy: false,
        message: "",
        setMessage: vi.fn(),
        control: vi.fn(),
        access: {
          ...state.access!,
          status: "approved",
          experimentalEnabled: true,
          device: {
            id: "device",
            name: "Test browser",
            accessMode: "full",
            send: true,
            approve: false,
            advancedControl: false,
          },
        },
        current: { ...state.current!, agent: "claude-code" },
        capabilities: {
          sessionId: "first",
          executionMode: "claude-follower",
          status: "unsupported",
          features: { send: { available: false } },
        },
        live: {
          sessionId: "first",
          status: "unsupported",
          revision: 1,
          approvals: [],
          executionMode: "claude-follower",
          executionLocation: null,
          sendEnabled: false,
          stopEnabled: false,
          terminalSend: false,
        },
      };
      const view = render(<SessionReader />);
      for (const reason of [
        "bridge-cli-too-old",
        "bridge-cli-unsupported",
        "bridge-capabilities-missing",
        "bridge-plugin-update-required",
      ]) {
        const failure = { reason, cliVersion: "2.1.300" };
        state.live = { ...state.live!, reason, bridgeConnectionFailure: failure };
        view.rerender(<SessionReader />);
        const text = claudeConnectionReason(locale, reason, "web", failure)!;
        expect(screen.getAllByText(text)[0]).toBeVisible();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(screen.queryByRole("button", { name: state.t.send })).toBeNull();
        expect(screen.queryByRole("button", { name: state.t.stop })).toBeNull();
        state.live = { ...state.live!, bridgeConnectionFailure: null };
        view.rerender(<SessionReader />);
        expect(screen.queryByText(text)).toBeNull();
        state.live = { ...state.live!, reason: "claude-bridge-disconnected" };
      }
    },
  );
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "keeps unverified native version details out of the session page in %s without enabling controls",
    (locale) => {
      state = {
        ...state,
        locale,
        t: dictionaries[locale],
        online: true,
        current: { ...state.current!, agent: "claude-code" },
        live: {
          sessionId: "first",
          status: "idle",
          revision: 1,
          approvals: [],
          executionMode: "claude-follower",
          sendEnabled: false,
          stopEnabled: false,
          terminalSend: false,
          reason: "claude-follower-send-unverified",
          bridgeCompatibility: { cliVersion: "2.1.307", status: "unverified" },
        },
      };
      const view = render(<SessionReader />);
      // No version note anywhere on the session page.
      expect(screen.queryByText(/2\.1\.307/)).toBeNull();
      expect(view.container.querySelector("[data-terminal-compatibility]")).toBeNull();
      expect(screen.getByText("First answer")).toBeVisible();
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      state.live = { ...state.live!, bridgeCompatibility: null };
      view.rerender(<SessionReader />);
      expect(view.container.querySelector("[data-terminal-compatibility]")).toBeNull();
      state.live = {
        ...state.live!,
        bridgeCompatibility: { cliVersion: "2.1.301", status: "verified" },
      };
      view.rerender(<SessionReader />);
      expect(view.container.querySelector("[data-terminal-compatibility]")).toBeNull();
      state.live = {
        ...state.live!,
        executionMode: "claude-managed",
        bridgeCompatibility: { cliVersion: "2.1.307", status: "unverified" },
      };
      view.rerender(<SessionReader />);
      expect(view.container.querySelector("[data-terminal-compatibility]")).toBeNull();
    },
  );

  it("anchors a pending user before a reply that arrives ahead of native persistence", () => {
    state.pendingSend = { sessionId: "first", text: "next question", afterEventId: "tail" };
    state.page!.events.push(message("new-answer", "New answer"));
    const view = render(<SessionReader />);
    const roles = [...view.container.querySelectorAll("[data-message-role]")];
    expect(roles.map((node) => node.textContent)).toEqual([
      "First answer",
      "next question",
      "New answer",
    ]);
  });

  it("keeps a repeated pending prompt until its native user arrives after the anchor", () => {
    state.page!.events = [
      { ...message("old-user", "repeat"), kind: "user-message" },
      message("anchor", "old reply"),
      message("reply", "new reply"),
    ];
    state.pendingSend = { sessionId: "first", text: "repeat", afterEventId: "anchor" };
    const view = render(<SessionReader />);
    expect(view.container.querySelectorAll('[data-message-role="user"]')).toHaveLength(2);
    const nativeUser = { ...message("new-user", "repeat"), kind: "user-message" as const };
    state.page = {
      ...state.page!,
      events: [state.page!.events[0], state.page!.events[1], nativeUser, state.page!.events[2]],
    };
    view.rerender(<SessionReader />);
    expect(view.container.querySelectorAll('[data-message-role="user"]')).toHaveLength(2);
    expect(view.container.querySelector('[data-event-id="session-pending:user"]')).toBeNull();
  });

  it("labels only the identified outbound message and clears its receipt status immediately", () => {
    vi.useFakeTimers();
    try {
      const userMessage = (id: string) => ({
        ...message(id, "Repeated text"),
        kind: "user-message" as const,
      });
      state.page = {
        events: [userMessage("old-user"), message("anchor", "Answer")],
        warnings: [],
      };
      const pending = { sessionId: "first", requestId: "submission", kind: "send" as const };
      state.pendingMessagePreviews = [
        { requestId: pending.requestId, text: "Repeated text", afterEventId: "anchor" },
      ];
      state.selectedOutcomes = [
        pending,
        { ...pending, requestId: "old-user", sessionId: "second" },
        { ...pending, requestId: "anchor" },
        { ...pending, requestId: "settings", kind: "settings" },
      ];
      state.canContinueOutcome = () => false;
      const view = render(<SessionReader />);
      const status = () => view.container.querySelector("[data-message-receipt-status]");
      act(() => vi.advanceTimersByTime(299));
      expect(status()).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(status()).toHaveTextContent("核对中");
      expect(status()?.closest('[data-message-role="user"]')).toContainElement(
        view.container.querySelector('[data-event-id="submission"]'),
      );
      expect(view.container.querySelectorAll("[data-message-receipt-status]")).toHaveLength(1);
      expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();

      state.canContinueOutcome = () => true;
      state.page = {
        ...state.page,
        events: [...state.page.events, { ...userMessage("submission"), content: "Native text" }],
      };
      view.rerender(<SessionReader />);
      expect(view.container.querySelectorAll('[data-event-id="submission"]')).toHaveLength(1);
      expect(status()).toHaveTextContent("结果未确认");

      state.selectedOutcomes = state.selectedOutcomes.filter((entry) => entry !== pending);
      state.pendingMessagePreviews = [];
      view.rerender(<SessionReader />);
      expect(status()).toBeNull();
      expect(screen.getByText("Native text")).toBeVisible();
      expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "hands off the exact preview with a native turn id and optional batched reply (%s)",
    (withReply) => {
      const sent = {
        requestId: "submission",
        text: "/init",
        afterEventId: "tail",
        attachmentNames: ["screenshot.png"],
      };
      state.pendingMessagePreviews = [sent];
      const view = render(<SessionReader />);
      const user = () => view.container.querySelector('[data-event-id="submission"]');
      const original = user();
      expect(original).toBeInTheDocument();
      expect(original).toHaveTextContent("screenshot.png");
      const native = {
        ...message(sent.requestId, sent.text),
        kind: "user-message" as const,
        turn_id: "new-native-turn",
      };
      state.page = {
        events: [...state.page!.events, native, ...(withReply ? [message("reply", "Ready")] : [])],
        warnings: [],
      };
      view.rerender(<SessionReader />);
      expect(view.container.querySelectorAll('[data-event-id="submission"]')).toHaveLength(1);
      expect(user()).toBe(original);
      expect(user()).toHaveTextContent("/init");
    },
  );

  it("keeps the same bubble while replacing a refused submission ID", () => {
    const preview = {
      requestId: "refused",
      text: "Send once",
      afterEventId: "tail",
      sending: true,
    };
    state.pendingMessagePreviews = [preview];
    const view = render(<SessionReader />);
    const row = () => view.container.querySelector('[data-event-id="refused"]');
    const mounted = row();
    expect(mounted).toHaveTextContent("Send once");
    state.pendingMessagePreviews = [
      { ...preview, requestId: "retried", presentationId: "refused" },
    ];
    view.rerender(<SessionReader />);
    expect(row()).toBe(mounted);
    expect(screen.getAllByText("Send once")).toHaveLength(1);

    state.page = {
      warnings: [],
      events: [
        ...state.page!.events,
        { ...message("retried", "Send once"), kind: "user-message", turn_id: "native" },
      ],
    };
    view.rerender(<SessionReader />);
    expect(row()).toBeNull();
    expect(screen.getAllByText("Send once")).toHaveLength(1);
  });

  it.each(["input source", "receipt alias", "same UUID"] as const)(
    "replaces an authoritative %s in place and anchors the next send",
    (evidence) => {
      const requestId = "request-a";
      const nativeId = evidence === "same UUID" ? requestId : "native-a";
      const first = {
        requestId,
        text: "Repeated",
        afterEventId: "tail",
        ...(evidence === "receipt alias" && { nativeMessageId: nativeId }),
      };
      const second = {
        requestId: "request-b",
        text: "Repeated",
        afterEventId: "tail",
        precedingRequestIds: [requestId],
      };
      state.pendingMessagePreviews = [first, second];
      const view = render(<SessionReader />);
      const original = view.container.querySelector('[data-message-role="user"]');
      const base = state.page!.events;
      const event = {
        ...message(nativeId, "Repeated"),
        kind: "user-message" as const,
        turn_id: "new-turn",
        ...(evidence === "input source" && { clientUserMessageId: requestId }),
      };
      const ids = () =>
        [...view.container.querySelectorAll('[data-message-role="user"] [data-event-id]')].map(
          (element) => element.getAttribute("data-event-id"),
        );
      state.page = { events: [...base, { ...event, ephemeral: true }], warnings: [] };
      view.rerender(<SessionReader />);
      expect(ids()).toEqual([requestId, "request-b"]);
      state.page = { events: [...base, event, message("reply", " reply")], warnings: [] };
      view.rerender(<SessionReader />);
      expect(ids()).toEqual([nativeId, "request-b"]);
      expect(view.container.querySelector('[data-message-role="user"]')).toBe(original);
      state.page = { events: [], warnings: [] };
      view.rerender(<SessionReader />);
      expect(ids()).toEqual([requestId, "request-b"]);
      state.page = { events: [...base, event], warnings: [] };
      view.rerender(<SessionReader />);
      expect(ids()).toEqual([nativeId, "request-b"]);
    },
  );

  it("keeps same-text submissions in send order and settles each receipt independently", () => {
    vi.useFakeTimers();
    try {
      const text = "Identical message";
      const previewA = { requestId: "request-a", text, afterEventId: "tail" };
      const previewB = {
        requestId: "request-b",
        text,
        afterEventId: "tail",
        precedingRequestIds: [previewA.requestId],
      };
      const outcomeA = { sessionId: "first", requestId: previewA.requestId, kind: "send" as const };
      const outcomeB = { ...outcomeA, requestId: previewB.requestId };
      const nativeB = { ...message("native-b", text), kind: "user-message" as const };

      state.pendingMessagePreviews = [previewA];
      state.pendingSend = { ...previewB, sessionId: "first" };
      state.selectedOutcomes = [outcomeA];
      state.canContinueOutcome = (outcome) => outcome.requestId === outcomeA.requestId;
      const view = render(<SessionReader />);
      const userRows = () =>
        Array.from(view.container.querySelectorAll('[data-message-role="user"] [data-event-id]'));
      const rowIds = () => userRows().map((row) => row.getAttribute("data-event-id"));
      const status = (id: string) =>
        userRows()
          .find((row) => row.getAttribute("data-event-id") === id)
          ?.parentElement?.querySelector(
            ":scope > [data-message-actions] > [data-message-receipt-status]",
          ) ?? null;

      act(() => vi.advanceTimersByTime(300));
      expect(rowIds()).toEqual(["request-a", "request-b"]);
      expect(status("request-a")).toHaveTextContent("结果未确认");
      expect(status("request-b")).toBeNull();

      const initialEvents = state.page!.events;
      state.page = { ...state.page!, events: [...initialEvents, nativeB] };
      view.rerender(<SessionReader />);
      expect(rowIds()).toEqual(["request-a", "request-b", "native-b"]);
      expect(status("request-a")).toHaveTextContent("结果未确认");
      expect(status("request-b")).toBeNull();
      expect(status("native-b")).toBeNull();

      state.pendingSend = undefined;
      state.pendingMessagePreviews = [previewA, previewB];
      state.selectedOutcomes = [outcomeA, outcomeB];
      view.rerender(<SessionReader />);
      act(() => vi.advanceTimersByTime(300));
      expect(rowIds()).toEqual(["request-a", "request-b", "native-b"]);
      expect(status("request-a")).toHaveTextContent("结果未确认");
      expect(status("request-b")).toHaveTextContent("核对中");
      expect(status("native-b")).toBeNull();

      const nativeA = {
        ...message("request-a", "Recorded message A"),
        kind: "user-message" as const,
      };
      state.page = { ...state.page, events: [...initialEvents, nativeA, nativeB] };
      view.rerender(<SessionReader />);
      expect(rowIds()).toEqual(["request-a", "request-b", "native-b"]);
      expect(screen.getByText("Recorded message A")).toBeVisible();
      expect(status("request-a")).toHaveTextContent("结果未确认");
      expect(status("request-b")).toHaveTextContent("核对中");
      expect(status("native-b")).toBeNull();

      state.pendingMessagePreviews = [previewB];
      state.selectedOutcomes = [outcomeB];
      view.rerender(<SessionReader />);
      expect(rowIds()).toEqual(["request-a", "request-b", "native-b"]);
      expect(status("request-a")).toBeNull();
      expect(status("request-b")).toHaveTextContent("核对中");
      expect(status("native-b")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an older host's unbound send and history row free of receipt labels", () => {
    vi.useFakeTimers();
    try {
      const text = "Older host text";
      state.pendingSend = { sessionId: "first", text, afterEventId: "tail" };
      state.selectedOutcomes = [
        { sessionId: "first", requestId: "original-request", kind: "send" },
      ];
      state.canContinueOutcome = () => true;
      const view = render(<SessionReader />);
      act(() => vi.advanceTimersByTime(301));
      expect(screen.getByText(text)).toBeVisible();
      expect(view.container.querySelector("[data-message-receipt-status]")).toBeNull();

      const storedUser = { ...message("legacy-native-id", text), kind: "user-message" as const };
      state.page = { ...state.page!, events: [...state.page!.events, storedUser] };
      view.rerender(<SessionReader />);
      act(() => vi.advanceTimersByTime(301));
      expect(view.container.querySelector('[data-event-id="session-pending:user"]')).toBeNull();
      expect(view.container.querySelector('[data-event-id="legacy-native-id"]')).toHaveTextContent(
        text,
      );
      expect(view.container.querySelector("[data-message-receipt-status]")).toBeNull();
      expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("places an empty-history pending user before the live stream fallback", () => {
    state.page = { events: [], warnings: [] };
    state.pendingSend = { sessionId: "first", text: "question" };
    state.live = {
      sessionId: "first",
      status: "running",
      revision: 1,
      sendEnabled: false,
      turnId: "turn",
      streamText: "answer",
      approvals: [],
    };
    const view = render(<SessionReader />);
    const roles = [...view.container.querySelectorAll("[data-message-role]")].map((node) =>
      node.getAttribute("data-message-role"),
    );
    expect(roles).toEqual(["user", "assistant"]);
  });
  it.each(["native-model-unconfirmed", "native-effort-unconfirmed"] as const)(
    "shows the source-settings recovery instruction for %s even without a composer",
    (reason) => {
      state = { ...state, notice: "notDispatched", noticeReason: reason };
      render(<SessionReader />);
      expect(screen.getByText(sessionReason("zh-CN", reason).text)).toBeVisible();
      expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
    },
  );
  it("does not repeat the generic rejection beside Codex settings recovery", () => {
    state = {
      ...state,
      notice: "notDispatched",
      noticeSource: "send",
      noticeReason: "unsupported-model",
    };
    const view = render(<SessionReader />);
    expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
    state = { ...state, noticeReason: undefined };
    view.rerender(<SessionReader />);
    expect(screen.getByText(dictionaries["zh-CN"].notDispatched)).toBeVisible();
    state = { ...state, noticeSource: "queue-delete" };
    view.rerender(<SessionReader />);
    expect(screen.getByText("未执行")).toBeVisible();
    expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
  });
  it.each(["claude-model-unsupported", "claude-effort-unsupported"] as const)(
    "leaves %s to the composer's controls on a full-access device and explains it otherwise",
    (reason) => {
      const text = sessionReason("zh-CN", reason, "web").text;
      state = {
        ...state,
        current: { ...state.current!, agent: "claude-code" },
        notice: "notDispatched",
        noticeReason: reason,
        access: { ...state.access!, device: { id: "device", accessMode: "full" } },
      } as unknown as typeof state;
      const view = render(<SessionReader />);
      expect(screen.queryByText(text)).not.toBeInTheDocument();
      expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
      // A device without full access has no composer controls to show it.
      state = {
        ...state,
        access: { ...state.access!, device: { id: "device" } },
      } as unknown as typeof state;
      view.rerender(<SessionReader />);
      expect(screen.getByText(text)).toBeVisible();
      expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
    },
  );
  it.each(["claude-command-owner-only", "claude-command-clear"] as const)(
    "explains a Claude message refused as %s instead of the generic rejection",
    (reason) => {
      state = {
        ...state,
        current: { ...state.current!, agent: "claude-code" },
        notice: "notDispatched",
        noticeReason: reason,
      };
      render(<SessionReader />);
      expect(screen.getByText(sessionReason("zh-CN", reason, "web").text)).toBeVisible();
      expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
    },
  );

  it.each(["model-images-unsupported", "attachment-invalid"] as const)(
    "explains an image DeepSeek Harness refused as %s, as for every agent",
    (reason) => {
      state = {
        ...state,
        current: { ...state.current!, agent: "deepseek-harness" },
        notice: "notDispatched",
        noticeReason: reason,
      };
      render(<SessionReader />);
      expect(screen.getByText(sessionReason("zh-CN", reason, "web").text)).toBeVisible();
      expect(screen.queryByText(dictionaries["zh-CN"].notDispatched)).not.toBeInTheDocument();
    },
  );

  it("uses the same live usage gauge for an ACP composer without settings", () => {
    state = {
      ...state,
      online: true,
      busy: false,
      canSend: true,
      canStop: false,
      message: "hello",
      setMessage: vi.fn(),
      control: vi.fn(),
      // Antigravity has the managed composer, whose settings controls follow the session's client.
      client: {} as never,
      current: { ...state.current!, agent: "antigravity" },
      capabilities: {
        sessionId: "first",
        status: "idle",
        executionMode: "acp-managed",
        features: { send: { available: true } },
      },
      access: {
        ...state.access!,
        status: "approved",
        experimentalEnabled: true,
        device: {
          id: "device",
          name: "Test browser",
          approve: false,
          send: true,
          accessMode: "full",
          advancedControl: true,
        },
      },
      live: {
        sessionId: "first",
        status: "idle",
        revision: 1,
        sendEnabled: true,
        approvals: [],
        usage: { available: true, state: "ready", reportId: 1, usedTokens: 0, contextWindow: 100 },
      },
    };
    const view = render(<SessionReader />);
    expect(screen.getByRole("button", { name: "添加上下文" })).toBeDisabled();
    expect(screen.getByRole("img", { name: "上下文用量" })).toHaveAccessibleDescription(
      expect.stringContaining("0%"),
    );
    state.live = { ...state.live!, activity: "compacting" };
    view.rerender(<SessionReader />);
    const sendDuringCompaction = screen.getByRole("button", { name: state.t.send });
    expect(sendDuringCompaction).toBeDisabled();
    expect(screen.queryByRole("button", { name: state.t.stop })).not.toBeInTheDocument();
    fireEvent.submit(sendDuringCompaction.closest("form")!);
    expect(state.control).not.toHaveBeenCalled();

    const idle = state.live;
    state.live = { ...idle, status: "running", turnId: "acp-turn", stopEnabled: true };
    state.canStop = true;
    view.rerender(<SessionReader />);
    expect(screen.getByRole("button", { name: state.t.stop })).toBeEnabled();

    state = {
      ...state,
      canStop: false,
      access: { ...state.access!, device: { ...state.access!.device!, send: false } },
      live: {
        ...idle,
        activity: null,
        usage: { available: true, state: "ready", reportId: 2, usedTokens: 5, contextWindow: 100 },
      },
    };
    view.rerender(<SessionReader />);
    expect(screen.getByRole("img", { name: "上下文用量" })).toHaveAccessibleDescription(
      expect.stringContaining("5%"),
    );
    // The managed composer keeps a read-only device's draft local: its Send stays disabled.
    const send = screen.queryByRole("button", { name: state.t.send });
    if (send) expect(send).toBeDisabled();
  });
  it("keeps the reading position and offers an accessible jump for an appended reply", async () => {
    const view = render(<SessionReader />);
    const node = moveTo(250);
    state = {
      ...state,
      page: { ...state.page!, events: [...state.page!.events, message("new", "New answer")] },
      liveContentVersion: state.liveContentVersion + 1,
    };
    view.rerender(<SessionReader />);
    expect(node.scrollTop).toBe(250);
    const jump = screen.getByRole("button", { name: latest });
    expect(jump.closest('[role="status"]')).not.toBeNull();
    jump.focus();
    expect(jump).toHaveFocus();
    fireEvent.click(jump);
    await waitFor(() => expect(node.scrollTop).toBe(node.scrollHeight - node.clientHeight));
    expect(screen.queryByRole("button", { name: latest })).not.toBeInTheDocument();
    state = {
      ...state,
      page: { ...state.page!, events: [...state.page!.events, message("newer", "Next answer")] },
      liveContentVersion: state.liveContentVersion + 1,
    };
    viewport(1500);
    view.rerender(<SessionReader />);
    await waitFor(() => expect(node.scrollTop).toBe(1200));
  });

  it("preserves the reading position and keeps the return-to-bottom control after prepending history", async () => {
    vi.useFakeTimers();
    const view = render(<SessionReader />);
    const node = moveTo(100);
    expect(screen.queryByRole("button", { name: dictionaries["zh-CN"].earlier })).toBeNull();
    fireEvent.wheel(node, { deltaY: -100 });
    node.scrollTop = 0;
    fireEvent.scroll(node);
    await act(async () => vi.advanceTimersByTimeAsync(180));
    vi.useRealTimers();
    // The host history controller restores the prepended message's anchor.
    node.scrollTop = 100;
    fireEvent.scroll(node);
    expect(state.earlier).toHaveBeenCalledOnce();
    state = {
      ...state,
      page: {
        ...state.page!,
        events: [message("older", "Old answer"), message("tail", "First answer")],
      },
    };
    view.rerender(<SessionReader />);
    expect(node.scrollTop).toBe(100);
    expect(screen.getByRole("button", { name: latest })).toBeVisible();
  });

  it("notifies once for incremental text and clears the notice near the bottom", async () => {
    const view = render(<SessionReader />);
    const node = moveTo(100);
    state = {
      ...state,
      page: { ...state.page!, events: [message("tail", "First answer continues")] },
      liveContentVersion: state.liveContentVersion + 1,
    };
    view.rerender(<SessionReader />);
    expect(screen.getAllByRole("button", { name: latest })).toHaveLength(1);
    expect(node.scrollTop).toBe(100);
    fireEvent.wheel(node, { deltaY: 750 });
    node.scrollTop = 850;
    fireEvent.scroll(node);
    expect(screen.queryByRole("button", { name: latest })).not.toBeInTheDocument();
    viewport(1400);
    state = {
      ...state,
      page: { ...state.page!, events: [message("tail", "First answer continues again")] },
      liveContentVersion: state.liveContentVersion + 1,
    };
    view.rerender(<SessionReader />);
    await waitFor(() => expect(node.scrollTop).toBe(1100));
  });

  it("notifies for a text delta even when another tool follows that message", () => {
    const tool: ConversationEvent = {
      ...message("tool", ""),
      kind: "tool-summary",
      tool_name: "shell",
    };
    state = { ...state, page: { ...state.page!, events: [...state.page!.events, tool] } };
    const view = render(<SessionReader />);
    const node = moveTo(100);
    state = {
      ...state,
      page: { ...state.page!, events: [message("tail", "First answer continues"), tool] },
      liveContentVersion: state.liveContentVersion + 1,
    };
    view.rerender(<SessionReader />);
    expect(screen.getByRole("button", { name: latest })).toBeVisible();
    expect(node.scrollTop).toBe(100);
  });

  it("handles fallback streaming and resets following when switching conversations", async () => {
    const view = render(<SessionReader />);
    const node = moveTo(100);
    state = {
      ...state,
      live: {
        sessionId: "first",
        status: "running",
        revision: 1,
        sendEnabled: false,
        approvals: [],
        streamText: "Live answer",
      },
      liveContentVersion: state.liveContentVersion + 1,
    };
    view.rerender(<SessionReader />);
    expect(screen.getByRole("button", { name: latest })).toBeVisible();
    expect(node.scrollTop).toBe(100);
    state = {
      ...state,
      selected: "second",
      live: undefined,
      page: { events: [message("second-tail", "Another conversation")], warnings: [] },
    };
    view.rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: latest })).not.toBeInTheDocument();
    await waitFor(() => expect(node.scrollTop).toBe(900));
  });
});

it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
  "renders Claude visible updates as ordinary replies without a summary label in %s",
  (locale) => {
    const turnId = "claude-turn";
    state = {
      ...state,
      locale,
      t: dictionaries[locale],
      current: { ...state.current!, agent: "claude-code" },
      page: {
        events: [
          {
            id: "prompt",
            kind: "user-message",
            content: "Check the workspace",
            turn_id: turnId,
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "first-tool",
            kind: "tool-summary",
            content: "",
            turn_id: turnId,
            tool_name: "Read",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "claude-update",
            kind: "agent-message",
            content: "Checked the configuration files and moving to tests.",
            turn_id: turnId,
            message_phase: "commentary",
            claude_update_summary: true,
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "second-tool",
            kind: "tool-summary",
            content: "",
            turn_id: turnId,
            tool_name: "Write",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "final-answer",
            kind: "agent-message",
            content: "All checks are complete.",
            turn_id: turnId,
            message_phase: "final_answer",
            turn_meta: { outcome: "completed" },
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: undefined,
      },
    };
    const { container } = render(<SessionReader />);
    const update = container.querySelector<HTMLElement>('[data-event-id="claude-update"]')!;
    const answer = container.querySelector<HTMLElement>('[data-event-id="final-answer"]')!;
    expect(update).toHaveTextContent("Checked the configuration files and moving to tests.");
    expect(container.querySelector("[data-claude-update-summary]")).toBeNull();
    expect(update.className).toBe(answer.className);
    expect(update.className).not.toContain("text-muted-foreground");
    expect(screen.queryByText(/·\s*(Summary|摘要|要約)/)).not.toBeInTheDocument();
    expect(
      update.parentElement?.querySelector('[data-message-actions="true"]'),
    ).toBeInTheDocument();
    const order = Array.from(container.querySelectorAll("[data-process-tools], [data-event-id]"));
    expect(
      order.map(
        (node) => node.getAttribute("data-process-tools") ?? node.getAttribute("data-event-id"),
      ),
    ).toEqual(["prompt", "Read", "claude-update", "Write", "final-answer"]);
  },
);

it("resolves authorized Worker titles in Web SessionReader and quietly falls back to worker-N when missing from the catalog", () => {
  state = {
    ...state,
    selected: "lead-1",
    current: {
      id: "lead-1",
      agent: "codex",
      workspace_id: "w-1",
      orchestration: { role: "lead", workers: 2, paused: false },
    },
    sessions: [
      {
        id: "lead-1",
        workspace_id: "w-1",
        agent: "codex",
        title: "主控计划",
        availability: "readable",
        archived: false,
        sidechain: false,
        orchestration: { role: "lead", workers: 2, paused: false },
      },
      {
        id: "worker-sess-8f2a",
        workspace_id: "w-1",
        agent: "codex",
        title: "接口联调",
        availability: "readable",
        archived: false,
        sidechain: false,
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
      },
    ],
    sourceTitle: (id: string) => (id === "lead-1" ? "主控计划" : id),
    page: {
      events: [
        {
          id: "report-authorized",
          kind: "user-message",
          content: "",
          attachment_count: 0,
          truncated: false,
          worker_reports: {
            reportId: "rep-1",
            parts: [
              {
                kind: "turn-ended",
                workerSessionId: "worker-sess-8f2a",
                workerName: "worker-1",
                workerRoleLabel: "接口联调",
                agent: "codex",
                outcome: "completed",
                occurredAt: "2026-12-08T10:00:00Z",
                requiresUser: false,
                reply: "接口联调完成",
              },
              {
                kind: "turn-ended",
                workerSessionId: "worker-outside-scope",
                workerName: "worker-2",
                agent: "claude-code",
                outcome: "completed",
                occurredAt: "2026-12-08T10:01:00Z",
                requiresUser: false,
                reply: "跨工作区汇报",
              },
            ],
          },
        },
      ],
      warnings: [],
      next_cursor: undefined,
    },
  } as unknown as ReturnType<typeof useSession>;

  const { container } = render(<SessionReader />);
  const items = container.querySelectorAll<HTMLElement>("[data-worker-report-item]");
  expect(items).toHaveLength(2);
  expect(within(items[0]).getByText("接口联调")).toBeVisible();
  expect(within(items[0]).queryByText("worker-1")).not.toBeInTheDocument();
  // Role badge omitted because title matches workerRoleLabel.
  expect(items[0].querySelector("[data-worker-role-label]")).toBeNull();
  // Unauthorized / absent Worker quietly keeps worker-2 without "已删除".
  expect(within(items[1]).getByText("worker-2")).toBeVisible();
  expect(items[1].textContent).not.toContain("已删除");
});

it("resolves singular indexedSessionId on Web Claude rows and keeps separate-batch unauthorized worker-N free of suffixes", () => {
  state = {
    ...state,
    selected: "lead-1",
    current: {
      id: "lead-1",
      agent: "codex",
      workspace_id: "w-1",
      orchestration: { role: "lead", workers: 1, paused: false },
    },
    sessions: [
      {
        id: "lead-1",
        workspace_id: "w-1",
        agent: "codex",
        title: "主控计划",
        availability: "readable",
        archived: false,
        sidechain: false,
        orchestration: { role: "lead", workers: 1, paused: false },
      },
      {
        id: "claude-canon-55aa",
        indexedSessionId: "claude-native-old",
        workspace_id: "w-1",
        agent: "claude-code",
        title: "Claude 联调",
        availability: "readable",
        archived: false,
        sidechain: false,
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
      },
    ],
    sourceTitle: (id: string) => (id === "lead-1" ? "主控计划" : id),
    page: {
      events: [
        {
          id: "rep-claude-alias",
          kind: "user-message",
          content: "",
          attachment_count: 0,
          truncated: false,
          worker_reports: {
            reportId: "rep-claude-alias",
            parts: [
              {
                kind: "turn-ended",
                workerSessionId: "claude-native-old",
                workerName: "worker-1",
                agent: "claude-code",
                outcome: "completed",
                occurredAt: "2026-12-08T10:00:00Z",
                requiresUser: false,
              },
            ],
          },
        },
        {
          id: "mid-user",
          kind: "user-message",
          content: "继续",
          attachment_count: 0,
          truncated: false,
        },
        {
          id: "rep-unauth-1",
          kind: "user-message",
          content: "",
          attachment_count: 0,
          truncated: false,
          worker_reports: {
            reportId: "rep-unauth-1",
            parts: [
              {
                kind: "turn-ended",
                workerSessionId: "unauth-12aa",
                workerName: "worker-2",
                agent: "codex",
                outcome: "completed",
                occurredAt: "2026-12-08T10:01:00Z",
                requiresUser: false,
              },
            ],
          },
        },
        {
          id: "mid-user-2",
          kind: "user-message",
          content: "再继续",
          attachment_count: 0,
          truncated: false,
        },
        {
          id: "rep-unauth-2",
          kind: "user-message",
          content: "",
          attachment_count: 0,
          truncated: false,
          worker_reports: {
            reportId: "rep-unauth-2",
            parts: [
              {
                kind: "turn-ended",
                workerSessionId: "unauth-41bb",
                workerName: "worker-2",
                agent: "codex",
                outcome: "completed",
                occurredAt: "2026-12-08T10:02:00Z",
                requiresUser: false,
              },
            ],
          },
        },
      ],
      warnings: [],
      next_cursor: undefined,
    },
  } as unknown as ReturnType<typeof useSession>;

  const { container } = render(<SessionReader />);
  expect(screen.getByRole("region", { name: "Worker 汇报：Claude 联调" })).toBeInTheDocument();
  expect(screen.getAllByRole("region", { name: "Worker 汇报：worker-2" })).toHaveLength(2);
  expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);
  expect(container.textContent).not.toContain("12aa");
  expect(container.textContent).not.toContain("41bb");
});

describe("P31 paired Web inline queue and four-state composer primary action", () => {
  it("moves whole-queue resume into the composer ▶, removes the queue left bay, keeps Slot B deduplicated while typing, and hands off to Slot B when read-only", async () => {
    let resolveResume!: (value: { accepted: boolean }) => void;
    const resumePromise = new Promise<{ accepted: boolean }>((resolve) => {
      resolveResume = resolve;
    });
    const runSessionAction = vi.fn(() => resumePromise);
    let draftMessage = "";
    const queueItems = [{ id: "web-q-1", status: "pending", text: "Deploy paired web build" }];
    const queueRead = vi.fn(async () => ({
      sessionId: "first",
      paused: true,
      requiresResume: true,
      data: queueItems,
    }));
    const webClient = { sessionQueue: queueRead };

    function buildState(overrides: Record<string, unknown> = {}) {
      return {
        ...state,
        online: true,
        controlReady: true,
        busy: false,
        canSend: true,
        canStop: false,
        message: draftMessage,
        setMessage: (next: string) => {
          draftMessage = next;
        },
        current: { ...state.current!, agent: "claude-code" },
        access: {
          ...state.access!,
          status: "approved",
          experimentalEnabled: true,
          device: { id: "device", accessMode: "full", advancedControl: true, send: true },
        },
        live: {
          sessionId: "first",
          executionMode: "claude-managed",
          status: "idle",
          revision: 4,
          sendEnabled: true,
          approvals: [],
          schedule: { paused: true, reason: "cancelled", revision: 4 },
        },
        capabilities: {
          sessionId: "first",
          status: "idle",
          features: {
            "queue-list": { available: true },
            "queue-delete": { available: true },
            "queue-pause": { available: false },
            "queue-resume": { available: true },
            "stop-pauses-queue": { available: true },
          },
        },
        client: webClient,
        runSessionAction,
        ...overrides,
      } as unknown as ReturnType<typeof useSession>;
    }

    state = buildState();
    const { container, rerender } = render(<SessionReader />);
    const resumeBtn = await screen.findByRole("button", { name: "恢复队列" });
    expect(resumeBtn).toHaveAttribute("data-kind", "resume");
    expect(resumeBtn).toHaveAttribute("type", "button");
    expect(resumeBtn).toBeEnabled();

    // Queue card has NO left control bay and NO whole-queue Pause/Resume button; amber paused tone + index 1.
    const queueRegion = screen.getByRole("region", { name: "待发队列" });
    expect(queueRegion).toHaveAttribute("data-tone", "paused");
    expect(queueRegion.querySelector(".inline-queue-control")).toBeNull();
    expect(within(queueRegion).queryByRole("button", { name: "恢复队列" })).not.toBeInTheDocument();
    expect(within(queueRegion).queryByRole("button", { name: "暂停队列" })).not.toBeInTheDocument();
    expect(queueRegion.querySelector(".inline-queue-number")).toHaveTextContent("1");

    // Slot B does NOT render a duplicate Resume button.
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();

    // Empty draft Enter inside textarea does NOT trigger queue-resume.
    const editor = screen.getByRole("textbox");
    act(() => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });
    expect(runSessionAction).not.toHaveBeenCalled();

    // Typing switches ▶ -> ↑ without Slot B popping out a Resume button.
    draftMessage = "New web message";
    state = buildState();
    rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: "恢复队列" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(container.querySelector('[data-slot="composer-primary-action"]')).toHaveAttribute(
      "data-kind",
      "send",
    );

    // Clearing draft restores ▶; clicking ▶ calls queue-resume.
    draftMessage = "";
    state = buildState();
    rerender(<SessionReader />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "恢复队列" }));
      resolveResume({ accepted: true });
      await resumePromise;
    });
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});

    // When the paired Web composer is replaced by read-only footer, Slot B shows the single Resume button.
    state = buildState({
      access: {
        ...state.access!,
        status: "approved",
        experimentalEnabled: true,
        device: { id: "device", accessMode: "limited", advancedControl: true, send: false },
      },
    });
    let finishReadOnlyQueue!: (value: Awaited<ReturnType<typeof queueRead>>) => void;
    const readOnlyQueue = new Promise<Awaited<ReturnType<typeof queueRead>>>((resolve) => {
      finishReadOnlyQueue = resolve;
    });
    queueRead.mockReturnValueOnce(readOnlyQueue);
    rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    await act(async () =>
      finishReadOnlyQueue({
        sessionId: "first",
        paused: true,
        requiresResume: true,
        data: queueItems,
      }),
    );
    expect(screen.getByRole("button", { name: "恢复" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复队列" })).not.toBeInTheDocument();

    state = buildState({
      access: state.access,
      live: { ...state.live, revision: 5, reason: "session-read-only", sendEnabled: false },
    });
    rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复队列" })).not.toBeInTheDocument();
    expect(runSessionAction).toHaveBeenCalledTimes(1);
  });

  it("cannot remove or resume a previous pause after a second regain or a same-tick invalidation", async () => {
    const failedRetry = complete<SessionQueue>();
    const pageA = complete<SessionQueue>();
    const pageB = complete<SessionQueue>();
    const refreshB = complete<SessionQueue>();
    const list = vi
      .fn()
      .mockReturnValueOnce(failedRetry.promise)
      .mockReturnValueOnce(pageA.promise)
      .mockReturnValueOnce(pageB.promise)
      .mockReturnValueOnce(refreshB.promise);
    const capabilities = vi.fn();
    const runSessionAction = vi.fn().mockResolvedValue(undefined);
    state = {
      ...state,
      online: true,
      canSend: true,
      canStop: false,
      controlReady: true,
      busy: false,
      message: "",
      setMessage: vi.fn(),
      current: {
        ...state.current!,
        workspace_id: "w",
        availability: "readable",
      },
      access: {
        status: "approved",
        protocolVersion: 2,
        experimentalEnabled: true,
        bootId: "host",
        csrfToken: "fixture",
        device: {
          id: "device",
          name: "Queue fixture",
          accessMode: "full",
          advancedControl: true,
          approve: false,
          send: true,
        },
      },
      live: {
        sessionId: "first",
        executionMode: "codex-managed",
        status: "idle",
        revision: 4,
        sendEnabled: true,
        approvals: [],
      },
      client: { sessionQueue: list, sessionCapabilities: capabilities } as unknown as WebClient,
      runSessionAction,
    };
    const available = { available: true };
    const busy = { available: false, reason: "codex-owner-busy" };
    const pausedQueue = (id: string, text: string): SessionQueue => ({
      sessionId: "first",
      paused: true,
      requiresResume: true,
      data: [{ id, text, status: "pending" }],
    });
    const grant = (queue: typeof available): SessionCapabilities => ({
      sessionId: "first",
      executionMode: "codex-managed",
      status: "idle",
      features: {
        "queue-list": queue,
        "queue-delete": queue,
        "queue-resume": queue,
        "stop-pauses-queue": available,
      },
    });
    function Reader({ epoch }: { epoch: number }) {
      const { capabilityView } = useSessionCapabilities({
        client: state.client,
        selected: "first",
        agent: "codex",
        workspaceId: "w",
        live: state.live,
        access: state.access,
        epoch,
      });
      state = { ...state, ...capabilityView };
      return <SessionReader />;
    }
    let epoch = 0;
    let result = complete<SessionCapabilities>();
    capabilities.mockReturnValue(result.promise);
    const view = render(<Reader epoch={epoch} />);
    await act(async () => result.resolve(grant(busy)));
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await act(async () => failedRetry.reject(new ApiError(500, "request_failed")));

    const update = async (queue: typeof available) => {
      result = complete<SessionCapabilities>();
      capabilities.mockReturnValue(result.promise);
      view.rerender(<Reader epoch={++epoch} />);
      await act(async () => result.resolve(grant(queue)));
    };
    await update(available);
    await act(async () => pageA.resolve(pausedQueue("A", "First paused item")));
    expect(screen.getByRole("button", { name: "恢复队列" })).toBeEnabled();

    await update(busy);
    expect(list).toHaveBeenCalledTimes(2);
    await update(available);
    expect(list).toHaveBeenCalledTimes(3);
    for (const button of screen.queryAllByRole("button", { name: /^(移除|恢复队列|恢复)$/ })) {
      fireEvent.click(button);
      expect(button).toBeDisabled();
    }
    expect(runSessionAction).not.toHaveBeenCalled();

    await act(async () => pageB.resolve(pausedQueue("B", "Second paused item")));
    expect(screen.queryByText("First paused item")).not.toBeInTheDocument();
    expect(screen.getByText("Second paused item")).toBeVisible();
    const resume = screen.getByRole("button", { name: "恢复队列" });
    expect(resume).toBeEnabled();
    act(() => {
      publishSessionInvalidation(state.client, "first", ["queue"]);
      fireEvent.click(resume);
    });
    expect(runSessionAction).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(4);

    await act(async () => refreshB.resolve(pausedQueue("B", "Second paused item")));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "恢复队列" })));
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
  });

  it("handles Slot B cleanly for queue-resume refusal, first queue read failure, and usage-limit pause without continueAt", async () => {
    const baseState = (overrides: Record<string, unknown> = {}) =>
      ({
        ...state,
        online: true,
        controlReady: true,
        busy: false,
        canSend: true,
        canStop: false,
        message: "",
        setMessage: vi.fn(),
        current: { ...state.current!, agent: "claude-code" },
        access: {
          ...state.access!,
          status: "approved",
          experimentalEnabled: true,
          device: { id: "device", accessMode: "full", advancedControl: true, send: true },
        },
        live: {
          sessionId: "first",
          executionMode: "claude-managed",
          status: "idle",
          revision: 4,
          sendEnabled: true,
          approvals: [],
          schedule: { paused: true, reason: "cancelled", revision: 4 },
        },
        capabilities: {
          sessionId: "first",
          status: "idle",
          features: {
            "queue-list": { available: true },
            "queue-delete": { available: true },
            "queue-resume": { available: true },
            "stop-pauses-queue": { available: true },
          },
        },
        runSessionAction: vi.fn(async () => ({ accepted: false })),
        ...overrides,
      }) as unknown as ReturnType<typeof useSession>;

    // 1. Deterministic queue-resume refusal: Slot B shows short "恢复失败" WITHOUT a duplicate Retry/Resume button; ▶ stays clickable.
    let resolveOk!: (value: {
      sessionId: string;
      paused: boolean;
      requiresResume: boolean;
      data: Array<{ id: string; status: "pending"; text: string }>;
    }) => void;
    const okRead = new Promise<{
      sessionId: string;
      paused: boolean;
      requiresResume: boolean;
      data: Array<{ id: string; status: "pending"; text: string }>;
    }>((resolve) => {
      resolveOk = resolve;
    });
    const okClient = { sessionQueue: vi.fn(() => okRead) };
    state = baseState({
      notice: "notDispatched",
      noticeSource: "queue-resume",
      canRetryNotDispatchedAction: true,
      retryNotDispatchedAction: vi.fn(),
      client: okClient,
    });
    const view = render(<SessionReader />);
    await act(async () => {
      resolveOk({
        sessionId: "first",
        paused: true,
        requiresResume: true,
        data: [{ id: "q-1", status: "pending", text: "Paused web task" }],
      });
      await okRead;
    });
    expect(screen.getByRole("button", { name: "恢复队列" })).toBeEnabled();
    expect(screen.getByText("恢复失败")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();

    // 2. usage-limit pause without continueAt: Slot B shows short "用量受限" WITHOUT a Resume button while ▶ stays enabled.
    state = baseState({
      notice: undefined,
      noticeSource: undefined,
      canRetryNotDispatchedAction: false,
      live: {
        sessionId: "first",
        executionMode: "claude-managed",
        status: "idle",
        revision: 5,
        sendEnabled: true,
        approvals: [],
        schedule: { paused: true, reason: "usage-limit", revision: 5 },
      },
      client: okClient,
    });
    view.rerender(<SessionReader />);
    await act(async () => {
      await okRead;
    });
    expect(screen.getByRole("button", { name: "恢复队列" })).toBeEnabled();
    expect(screen.getByText("用量受限")).toBeVisible();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    view.unmount();

    // 3. First queue read fails with retryable 503 (no cached rows): inline queue shows Retry and Slot B does NOT show Resume.
    let rejectRetryable!: (error: Error) => void;
    const retryableRead = new Promise<never>((_, reject) => {
      rejectRetryable = reject;
    });
    state = baseState({
      client: { sessionQueue: vi.fn(() => retryableRead) },
    });
    const retryView = render(<SessionReader />);
    await act(async () => {
      rejectRetryable(new ApiError(503, "unavailable"));
      await retryableRead.catch(() => undefined);
    });
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    retryView.unmount();

    // 4. First queue read fails with non-retryable 409 queue_too_large: composer stays disabled ↑ and Slot B MUST NOT expose Resume.
    let rejectOversized!: (error: Error) => void;
    const oversizedRead = new Promise<never>((_, reject) => {
      rejectOversized = reject;
    });
    state = baseState({
      client: { sessionQueue: vi.fn(() => oversizedRead) },
    });
    const oversizedView = render(<SessionReader />);
    await act(async () => {
      rejectOversized(new ApiError(409, "queue_too_large"));
      await oversizedRead.catch(() => undefined);
    });
    const oversizedPrimary = oversizedView.container.querySelector<HTMLButtonElement>(
      '[data-slot="composer-primary-action"]',
    )!;
    expect(oversizedPrimary).toHaveAttribute("data-kind", "send");
    expect(oversizedPrimary).toBeDisabled();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(screen.queryByText("排队已暂停")).not.toBeInTheDocument();
  });
});
