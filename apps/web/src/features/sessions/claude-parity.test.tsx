import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerAddCopy, composerGoalCopy, planModeCopy } from "@agentkib/session-ui";
import {
  sessionMessageLimit,
  sessionProviderCapabilities,
  WebClient,
  type Access,
  type ConversationEvent,
  type Live,
  type SessionQueue,
  type SessionSettings,
} from "@agentkib/web-client";
import { WebApplication } from "@/router";
import { sessionCopyForSurface } from "@/features/conversation/session-copy";
import { composerLayoutCopy } from "@agentkib/session-ui";
import { webLayoutCopy } from "@agentkib/session-ui";
import { useSessionController } from "@/features/conversation/web-session-controller";
import { TestSseConnection } from "@/sse-test-fixture";

// Exercise the real provider, controller and WebClient against the public API,
// including revision fencing and the follow-up reads after an accepted mutation.
class ClaudeConnection extends TestSseConnection {
  static instances: ClaudeConnection[] = [];
  private seq = 0;

  constructor(signal: AbortSignal | null | undefined, initial: () => Live) {
    super(signal);
    ClaudeConnection.instances.push(this);
    queueMicrotask(() => {
      if (!this.closed) this.snapshot(initial());
    });
  }

  snapshot(live: Live) {
    this.seq++;
    this.emit("session-event", {
      protocolVersion: 2,
      subscriptionId: "claude-stream",
      sessionId: "session",
      runtimeBootId: "runtime",
      epoch: "claude",
      seq: this.seq,
      cursor: `claude-${this.seq}`,
      type: "snapshot",
      payload: { live },
    });
  }
}

function captureSendDeadline() {
  const realTimeout = globalThis.setTimeout;
  let deadline: (() => void) | undefined;
  const timers = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args) => {
      if (delay === 4000 && !deadline) deadline = () => callback(...args);
      return realTimeout(callback, delay, ...args);
    });
  return {
    expire() {
      timers.mockRestore();
      if (!deadline) throw new Error("The send did not start its admission deadline");
      deadline();
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const available = { available: true };
const unavailable = { available: false };
const copy = sessionCopyForSurface("zh-CN", "web");
const history: ConversationEvent[] = [
  {
    id: "reply",
    kind: "agent-message",
    content: "Claude history",
    attachment_count: 0,
    truncated: false,
  },
];
function createHost({
  staleSettingsAfterMutation = false,
  unmanaged = false,
  follower = false,
  legacySettingsReceipt = false,
  sendAdmissionVersion = undefined as number | undefined,
  events = history,
  holdSettings = undefined as Promise<"accepted" | "not-dispatched"> | undefined,
  onMutation = undefined as ((request: Record<string, unknown>) => void) | undefined,
} = {}) {
  const settings: SessionSettings = {
    sessionId: "session",
    revision: 1,
    available: true,
    applicationStatus: "confirmed",
    current: { modelId: "host-model", effort: "medium", permissionMode: "default" },
    defaults: { modelId: "host-model", effort: "medium", permissionMode: "default" },
    writable: {
      model: available,
      effort: available,
      permissionMode: available,
      restoreDefaults: available,
      mode: unavailable,
      policy: unavailable,
      serviceTier: unavailable,
    },
    options: {
      models: [
        { id: "host-model", name: "Host Claude", efforts: ["medium", "high"], serviceTierIds: [] },
        { id: "second-model", name: "Second Claude", efforts: ["low", "high"], serviceTierIds: [] },
      ],
      policies: [],
      serviceTiers: [],
      permissionModes: [
        { id: "default", name: "默认权限" },
        { id: "plan", name: "计划权限" },
        { id: "acceptEdits", name: "允许编辑" },
      ],
    },
  };
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    csrfToken: "csrf",
    bootId: "boot",
    experimentalEnabled: true,
    device: {
      id: "browser",
      name: "Phone",
      accessMode: "full",
      send: true,
      approve: true,
      manage: true,
      advancedControl: true,
      organize: true,
      settings: true,
      files: true,
      attachments: true,
    },
  };
  const state = {
    settings,
    live: {
      sessionId: "session",
      status: "idle",
      revision: 1,
      executionMode: "claude-managed",
      sendAdmissionVersion,
      executionLocation: null,
      sendEnabled: true,
      approvals: [],
      questions: [],
    } as Live,
    features: Object.fromEntries(
      [
        "settings",
        "settings-state",
        "goal",
        "goal-set",
        "goal-pause",
        "goal-resume",
        "goal-clear",
        "queue-list",
        "queue-add",
        "queue-update",
        "queue-delete",
        "queue-reorder",
        "queue-pause",
        "queue-resume",
        "context",
        "resources",
        "rename",
        "fork",
        "send",
        "inspect",
      ].map((key) => [key, available]),
    ),
    queue: {
      sessionId: "session",
      paused: true,
      requiresResume: true,
      data: [
        { id: "queued-1", text: "Queued follow-up", status: "pending" },
        { id: "queued-2", text: "Later work", status: "pending" },
      ],
    } as SessionQueue,
    goal: {
      sessionId: "session",
      revision: 1,
      available: true,
      goal: { objective: "Finish the task", status: "paused", tokensUsed: 10, tokenBudget: 1000 },
      actions: { set: available, pause: unavailable, resume: available, clear: available },
    },
    mutations: [] as Record<string, unknown>[],
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname.replace("/api/web/v1/", "");
    if (path === "stream")
      return url.searchParams.has("sessionId")
        ? new ClaudeConnection(init?.signal, () => state.live).response
        : new TestSseConnection(init?.signal).response;
    if (path === "managed/settings-prepare") return Response.json(state.settings);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const request = { path, ...body };
      state.mutations.push(request);
      onMutation?.(request);
      if (path === "managed/adopt") {
        state.live = {
          ...state.live,
          executionMode: "claude-managed",
          reason: undefined,
          sendEnabled: true,
        };
        state.features.send = available;
        state.features.adopt = unavailable;
      }
      if (
        body.operation === "settings" &&
        holdSettings &&
        (await holdSettings) === "not-dispatched"
      )
        return Response.json(
          {
            error: "request_failed",
            reason: "unsupported-model",
            controlOutcome: "not-dispatched",
          },
          { status: 409 },
        );
      if (body.operation === "settings" && !staleSettingsAfterMutation) {
        const selected = { ...state.settings.selected };
        if (body.effort === null) delete selected.effort;
        state.settings = {
          ...state.settings,
          revision: state.settings.revision + 1,
          applicationStatus: "pending",
          selected: {
            ...selected,
            ...(typeof body.model === "string" ? { modelId: body.model } : {}),
            ...(typeof body.effort === "string" ? { effort: body.effort } : {}),
            ...(body.permissionMode
              ? { permissionMode: body.permissionMode as "acceptEdits" }
              : {}),
          },
        };
        state.live.revision = Math.max(state.live.revision, state.settings.revision);
      }
      if (body.operation === "queue-resume") {
        state.queue.paused = false;
        state.queue.requiresResume = false;
        state.live.schedule = { paused: false, reason: null, revision: 2 };
      }
      if (body.operation === "goal-resume") state.goal.goal.status = "active";
      if (body.operation === "queue-update") {
        const item = state.queue.data.find(({ id }) => id === body.queuedSubmissionId);
        if (item) item.text = String(body.text);
      }
      if (body.operation === "queue-delete")
        state.queue.data = state.queue.data.filter(({ id }) => id !== body.queuedSubmissionId);
      return Response.json({
        accepted: true,
        sessionId: "session",
        requestId: body.requestId,
        ...(body.operation === "settings" &&
          holdSettings &&
          !legacySettingsReceipt && {
            appliesTo: "next-turn",
            revision: state.settings.revision,
            settings: {
              model: state.settings.selected?.modelId,
              effort: state.settings.selected?.effort,
            },
          }),
      });
    }
    if (path === "access") return Response.json({ ...access, sendAdmissionVersion });
    if (path === "catalog")
      return Response.json({
        indexEnabled: true,
        workspaces: [{ id: "workspace", name: "Project", path: "/project" }],
        sessions: [
          {
            id: "session",
            workspace_id: "workspace",
            agent: "claude-code",
            title: "Claude parity session",
            availability: "readable",
            archived: false,
            sidechain: false,
          },
        ],
      });
    if (path === "events") return Response.json({ events, warnings: [] });
    if (path === "live") return Response.json(state.live);
    if (path === "managed/capabilities")
      return Response.json({
        sessionId: "session",
        ...(state.live.execution && {
          execution: state.live.execution,
          executionMode: state.live.executionMode,
        }),
        features: state.features,
      });
    if (path === "managed/settings") return Response.json(state.settings);
    if (path === "managed/inspect")
      return Response.json({ sessionId: "session", handoffFingerprint: "verified-history" });
    if (path === "managed/queue") return Response.json(state.queue);
    if (path === "managed/goals") return Response.json(state.goal);
    if (path === "managed/options")
      return Response.json({
        available: true,
        workspaces: [{ id: "workspace", name: "Project" }],
        models: settings.options.models,
      });
    if (path === "managed/resources")
      return Response.json({
        sessionId: "session",
        revision: 1,
        resources: [{ id: "scoped-file", kind: "file", name: "notes.md", available: true }],
      });
    if (path.startsWith("requests/"))
      return Response.json({ found: false, requestId: path.split("/").at(-1) });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetcher);
  if (unmanaged) {
    state.live = { ...state.live, executionMode: "claude-managed", sendEnabled: true };
    state.features.adopt = available;
  }
  if (follower) {
    state.live = {
      ...state.live,
      executionMode: "claude-follower",
      executionLocation: "terminal",
      // These cases cover the experimental plugin that accepts messages sent from here.
      terminalSend: true,
      connectionGeneration: "lease-a",
    };
    for (const key of Object.keys(state.features)) state.features[key] = unavailable;
    state.features.send = available;
    state.features.inspect = available;
  }
  return { state, fetcher, access };
}
async function openSession() {
  render(<WebApplication />);
  fireEvent.click(await screen.findByRole("button", { name: /Claude parity session/ }));
  await screen.findByText("Claude history");
  await waitFor(() => expect(screen.getByRole("button", { name: "会话操作" })).toBeEnabled());
}
async function openEffort(model = "Host Claude") {
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp(`^选择推理强度: ${model}`) }),
  );
  return within(await screen.findByRole("dialog"));
}
async function chooseModel(model: string) {
  const picker = await openEffort();
  fireEvent.click(picker.getByRole("button", { name: "选择模型: Host Claude" }));
  const choice = await screen.findByRole("button", { name: model });
  await waitFor(() => expect(choice).toBeEnabled());
  fireEvent.click(choice);
}
async function chooseHighEffort(picker?: ReturnType<typeof within>) {
  const slider = await (picker ?? (await openEffort())).findByRole("slider", {
    name: "选择推理强度",
  });
  await waitFor(() => expect(slider).not.toHaveAttribute("disabled"));
  fireEvent.keyDown(slider, { key: "End" });
}
async function choosePermission(permission: string) {
  fireEvent.click(await screen.findByRole("button", { name: /^工具权限(?::|$)/ }));
  const item = await screen.findByRole("menuitem", { name: new RegExp(`^${permission}`) });
  await waitFor(() => expect(item).not.toHaveAttribute("aria-disabled", "true"));
  fireEvent.click(item);
}
async function openAddContext() {
  fireEvent.click(await screen.findByRole("button", { name: copy.addContext }));
  return within(await screen.findByRole("dialog", { name: copy.addContext }));
}
async function reportNativeSettings(state: ReturnType<typeof createHost>["state"]) {
  await act(async () => {
    for (const source of ClaudeConnection.instances)
      source.snapshot({ ...state.live, settings: state.settings });
  });
}
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => {
  cleanup();
  ClaudeConnection.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("idle Claude settings and retirement", () => {
  it("shows the live tool permission without inferring it from defaults or a previous run", async () => {
    const { state } = createHost();
    state.settings.current.permissionMode = undefined;
    state.settings.options.permissionModes = [];
    state.settings.writable.permissionMode = unavailable;
    state.live = { ...state.live, permission: { mode: "default", previous: true } };
    await openSession();
    await screen.findByRole("button", { name: /^选择推理强度: Host Claude/ });
    const unknown = screen.getByRole("button", { name: "工具权限" });
    expect(unknown).toBeDisabled();
    expect(unknown).toHaveTextContent("工具权限");

    state.live = { ...state.live, permission: { mode: "acceptEdits" } };
    await reportNativeSettings(state);
    const observed = await screen.findByRole("button", { name: "工具权限: 自动接受编辑" });
    expect(within(observed).getByText("自动接受编辑")).toBeVisible();
    expect(observed).toBeDisabled();
    fireEvent.click(observed);
    expect(screen.queryByRole("menu", { name: "工具权限" })).not.toBeInTheDocument();
    expect(state.mutations).toHaveLength(0);
  });

  it.each([false, true])(
    "clears managed settings until the new terminal snapshot (external owner observed: %s)",
    async (externalOwnerObserved) => {
      const { state, fetcher } = createHost();
      state.settings.executionMode = "claude-managed";
      state.live.execution = { owner: "agentkib", observed: true, confidence: "live" };
      await openSession();
      expect(
        await screen.findByRole("button", { name: "选择推理强度: Host Claude · 中" }),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "工具权限: 手动审批" })).toBeVisible();

      const respond = fetcher.getMockImplementation()!;
      const writable = {
        model: unavailable,
        effort: unavailable,
        permissionMode: unavailable,
        restoreDefaults: unavailable,
        mode: unavailable,
        policy: unavailable,
        serviceTier: unavailable,
      };
      async function checkUnobservedSettings(observation: Partial<Live>) {
        let signalRead!: () => void;
        const readStarted = new Promise<void>((resolve) => (signalRead = resolve));
        let finishRead!: (response: Response) => void;
        const heldRead = new Promise<Response>((resolve) => (finishRead = resolve));
        const revision = state.live.revision + 1;
        fetcher.mockImplementation((...args) => {
          if (
            state.live.revision === revision &&
            new URL(String(args[0]), "http://localhost").pathname.endsWith("/managed/settings")
          ) {
            signalRead();
            return heldRead.then((response) => response.clone());
          }
          return respond(...args);
        });
        state.settings = {
          ...state.settings,
          executionMode: observation.executionMode ?? state.live.executionMode,
          revision,
          available: false,
          applicationStatus: "unknown",
          current: {},
          defaults: {},
          options: { models: [], permissionModes: [], policies: [], serviceTiers: [] },
          writable,
        };
        state.live = {
          ...state.live,
          ...observation,
          revision,
          settings: state.settings,
          permission: { mode: null },
          sendEnabled: false,
          stopEnabled: false,
          terminalSend: false,
        };
        await reportNativeSettings(state);
        await readStarted;
        const expectUnavailable = () => {
          expect(screen.queryByRole("button", { name: /Host Claude|推理强度:.*· 中/ })).toBeNull();
          expect(screen.queryByRole("button", { name: "工具权限: 手动审批" })).toBeNull();
          expect(
            screen.getByRole("button", { name: /^(模型设置|选择模型|模型)(?::|$)/ }),
          ).toBeDisabled();
          expect(screen.getByRole("button", { name: "工具权限" })).toBeDisabled();
        };
        expectUnavailable();
        fetcher.mockImplementation(respond);
        await act(async () => finishRead(Response.json(state.settings)));
        expectUnavailable();
      }
      if (externalOwnerObserved)
        await checkUnobservedSettings({
          executionLocation: "external",
          execution: { owner: "external", observed: false, confidence: "inferred" },
          reason: "claude-owner-busy",
        });

      const lease = "terminal-lease";
      state.features.settings = unavailable;
      state.features.send = unavailable;
      await checkUnobservedSettings({
        status: "unsupported",
        executionMode: "claude-follower",
        executionLocation: null,
        execution: { owner: null, observed: false, confidence: "unknown" },
        connectionGeneration: lease,
        reason: "claude-bridge-disconnected",
      });

      state.settings = {
        ...state.settings,
        revision: state.live.revision + 1,
        available: true,
        executionMode: "claude-follower",
        applicationStatus: "confirmed",
        current: { modelId: "claude-fable-5-2", permissionMode: "acceptEdits" },
      };
      state.live = {
        ...state.live,
        revision: state.settings.revision,
        status: "idle",
        settings: state.settings,
        executionMode: "claude-follower",
        executionLocation: "terminal",
        execution: { owner: "terminal", observed: true, confidence: "live" },
        connectionGeneration: lease,
        permission: { mode: "acceptEdits" },
        reason: undefined,
        terminalSend: true,
        sendEnabled: true,
      };
      state.features.send = available;
      await reportNativeSettings(state);
      expect(screen.getByRole("button", { name: "模型: Fable 5.2" })).toBeVisible();
      expect(screen.getByRole("button", { name: "工具权限: 自动接受编辑" })).toBeVisible();
      expect(state.mutations).toHaveLength(0);
    },
  );

  it("reuses the loaded native catalog when the user opens the model picker", async () => {
    const { fetcher } = createHost();
    await openSession();
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).endsWith("/managed/settings-prepare")),
    ).toHaveLength(0);
    await openEffort();
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).endsWith("/managed/settings-prepare")),
    ).toHaveLength(0);
  });

  it("does not replay another client's old retirement notice but shows the next retirement in this visit", async () => {
    const { state } = createHost();
    state.live = {
      ...state.live,
      continuationNotice: "background-ended",
      continuationNoticeId: "old-client-retirement",
    };
    const { result } = renderHook(() => useSessionController({}));
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await act(async () => result.current.choose("session"));
    expect(result.current.live?.continuationNotice).toBeNull();
    state.live = { ...state.live, continuationNoticeId: "new-retirement" };
    act(() => {
      for (const source of ClaudeConnection.instances) source.snapshot(state.live);
    });
    await waitFor(() => expect(result.current.live?.continuationNotice).toBe("background-ended"));
    expect(result.current.live?.continuationNoticeId).toBe("new-retirement");
  });
});

describe("Claude history continuation", () => {
  it.each([
    ["managed", false],
    ["terminal", true],
  ])("renders a saved %s follow-up between its tool and reply", async (_mode, follower) => {
    const base = { attachment_count: 0, truncated: false };
    createHost({
      follower,
      events: [
        { ...base, id: "prompt", kind: "user-message", content: "Read the notes" },
        { ...base, id: "tool", kind: "tool-summary", tool_name: "Read", tool_status: "completed" },
        { ...base, id: "follow-up", kind: "user-message", content: "Include the examples" },
        { ...base, id: "reply", kind: "agent-message", content: "Claude history" },
      ],
    });
    await openSession();
    fireEvent.click(document.querySelector<HTMLButtonElement>("button[data-history-anchor]")!);
    expect(
      [...document.querySelectorAll("[data-event-id]")].map((row) =>
        row.getAttribute("data-event-id"),
      ),
    ).toEqual(["prompt", "tool", "follow-up", "reply"]);
    expect(
      screen.getByText("Include the examples").closest("[data-user-message-bubble]"),
    ).toBeVisible();
  });

  it("continues directly and rechecks an unknown outcome without losing the draft", async () => {
    const { state } = createHost({ unmanaged: true });
    await openSession();
    const draft = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
    state.live = {
      ...state.live,
      revision: 2,
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    };
    act(() => {
      for (const source of ClaudeConnection.instances) source.snapshot(state.live);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeDisabled());
    expect(draft).toHaveValue("Keep this draft");
    state.live = { ...state.live, revision: 3, reason: undefined, sendEnabled: true };
    act(() => {
      for (const source of ClaudeConnection.instances) source.snapshot(state.live);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(state.mutations).toHaveLength(1));
    expect(state.mutations[0]).toMatchObject({
      path: "send",
      sessionId: "session",
      text: "Keep this draft",
      expectedRevision: 3,
    });
    expect(state.mutations[0]).not.toHaveProperty("handoffConfirmed");
    expect(state.mutations.some((request) => request.path === "managed/adopt")).toBe(false);
  });

  it.each(["manage", "capability", "unknown"])(
    "does not offer handoff with %s unavailable",
    async (reason) => {
      const { state, access } = createHost({ unmanaged: true });
      if (reason === "manage") access.device!.manage = false;
      if (reason === "capability") state.features.adopt = unavailable;
      if (reason === "unknown") state.live.reason = "control-outcome-unconfirmed";
      await openSession();
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
      expect(state.mutations).toEqual([]);
    },
  );
});

describe("original Claude terminal over Web", () => {
  it("keeps an original-terminal connection outside managed handoff even with stale adoption capabilities", async () => {
    const { state } = createHost({ follower: true });
    state.live = { ...state.live, sendEnabled: false, reason: "handoff-required" };
    state.features.adopt = available;
    await openSession();
    const draft = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(draft, { target: { value: "Keep original terminal draft" } });
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(draft).toHaveValue("Keep original terminal draft");
    expect(state.mutations).toEqual([]);
  });

  it("keeps an editable draft while a connected terminal cannot take messages", async () => {
    const { state } = createHost({ follower: true });
    state.live = {
      ...state.live,
      sendEnabled: false,
      terminalSend: false,
      reason: "claude-follower-send-unverified",
    };
    await openSession();
    expect(screen.queryByText("在终端中继续这条会话，这里会同步显示")).not.toBeInTheDocument();
    expect(screen.getByText("在终端中运行 · 已连接")).toBeVisible();
    // The limitation is explained once, by the bar, not again in a banner.
    expect(
      screen.queryByText("会话发送尚未开放，请在终端发送；AgentKib 可同步观察并取消当前轮次。"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "发送消息" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });

  it("observes a terminal turn without offering an unverified stop", async () => {
    const { state } = createHost({ follower: true });
    state.live = {
      ...state.live,
      status: "running",
      turnId: "turn-terminal",
      sendEnabled: false,
      stopEnabled: true,
      terminalSend: false,
    };
    state.features.stop = unavailable;
    await openSession();
    expect(screen.queryByText("在终端中继续这条会话，这里会同步显示")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "发送消息" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "停止当前轮次" })).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });

  it("invalidates the old form when the terminal binding changes and keeps unsent text", async () => {
    const { state } = createHost({ follower: true });
    const { result } = renderHook(() => useSessionController({}));
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await act(async () => result.current.choose("session"));
    await waitFor(() => expect(result.current.live?.connectionGeneration).toBe("lease-a"));
    act(() => {
      result.current.setMessage("Keep binding draft");
      result.current.setModal("metadata");
      result.current.setHistorySearchOpen(true);
    });
    expect(result.current.modal).toBe("metadata");
    state.live = { ...state.live, revision: 2, connectionGeneration: "lease-b" };
    act(() => {
      for (const source of ClaudeConnection.instances) source.snapshot(state.live);
    });
    await waitFor(() => expect(result.current.modal).toBeUndefined());
    expect(result.current.historySearchOpen).toBe(false);
    expect(result.current.message).toBe("Keep binding draft");
    expect(state.mutations).toEqual([]);
  });
  it("sends directly to a connected session once without exposing local pairing or handoff", async () => {
    const { state } = createHost({ follower: true });
    await openSession();
    expect(await screen.findByText("在终端中运行 · 已连接")).toBeVisible();
    expect(screen.queryByText("审批和提问在终端中处理")).not.toBeInTheDocument();
    expect(document.querySelector("aside.info")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成连接码" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "Continue original terminal" },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(state.mutations).toHaveLength(1));
    expect(state.mutations[0]).toMatchObject({
      path: "send",
      sessionId: "session",
      text: "Continue original terminal",
    });
    expect(state.mutations.some((request) => request.path === "managed/adopt")).toBe(false);
  });

  it("keeps the draft but disables sending after the original terminal disconnects", async () => {
    const { state } = createHost({ follower: true });
    await openSession();
    const draft = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(draft, { target: { value: "Unsent terminal draft" } });
    state.live = {
      ...state.live,
      revision: 2,
      status: "unsupported",
      sendEnabled: false,
      reason: "claude-bridge-disconnected",
      connectionGeneration: "revoked-a",
      streamText: "",
    };
    act(() => {
      for (const source of ClaudeConnection.instances) source.snapshot(state.live);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeDisabled());
    expect(draft).toHaveValue("Unsent terminal draft");
    expect(screen.getByText("终端连接已断开", { selector: "aside strong" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });

  it.each([
    ["claude-terminal-approval", "awaiting-approval", "等待工具审批"],
    ["claude-terminal-question", "waiting-input", "等待回答"],
    [
      "claude-bridge-event-gap",
      "unsupported",
      "事件同步出现缺口，正在重新读取快照和原生历史；恢复前暂停控制。",
    ],
    ["claude-follower-turn-unconfirmed", "running", "当前轮次尚未核实。"],
    ["claude-terminal-permission-unconfirmed", "running", "当前审批状态尚未核实。"],
  ])("shows %s without directing the user back to the terminal", async (reason, status, text) => {
    const { state } = createHost({ follower: true });
    state.live = { ...state.live, reason, status, sendEnabled: false };
    await openSession();
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.queryByText(/请(?:在|查看)终端/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });

  it("displays the native terminal approval and its risk with disabled decisions", async () => {
    const { state } = createHost({ follower: true });
    state.live = {
      ...state.live,
      runtimeBootId: "runtime",
      turnId: "terminal-turn",
      status: "awaiting-approval",
      reason: "claude-terminal-approval",
      sendEnabled: false,
      approvals: [
        {
          requestId: "native-tool",
          turnId: "terminal-turn",
          method: "claude/can_use_tool",
          toolName: "Bash",
          input: { command: "git push origin main" },
          availableDecisions: ["allow", "deny"],
          supported: false,
        },
      ],
      pendingInteractions: [
        {
          version: 1,
          kind: "approval",
          binding: {
            sessionId: "session",
            runtimeBootId: "runtime",
            turnId: "terminal-turn",
            requestId: "native-tool",
            revision: state.live.revision,
          },
          risk: { level: "high", reason: "git-push" },
          decisions: [],
        },
      ],
    };
    await openSession();
    expect(await screen.findByText("git push origin main")).toBeVisible();
    expect(screen.getByText("高风险")).toBeVisible();
    expect(screen.getByRole("button", { name: "允许" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeDisabled();
    expect(screen.queryByText(/请在终端处理/)).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });

  it.each(["pending", "answered"] as const)(
    "shows one read-only terminal question with %s native history",
    async (status) => {
      const question = {
        id: "mode",
        header: "显示模式",
        question: "选哪种布局？",
        multiSelect: false,
        options: [{ label: "紧凑", description: "留出更多空间" }, { label: "宽松" }],
      };
      const toolId = "toolu_terminal_question";
      const { state } = createHost({
        follower: true,
        events: [
          ...history,
          {
            id: toolId,
            kind: "tool-summary",
            attachment_count: 0,
            truncated: false,
            questionnaire: {
              status,
              questions: [
                {
                  ...question,
                  ...(status === "answered" ? { answer: { selected: ["紧凑"] } } : {}),
                },
              ],
            },
          },
        ],
      });
      state.live = {
        ...state.live,
        turnId: "terminal-turn",
        status: "waiting-input",
        reason: "claude-terminal-question",
        sendEnabled: false,
        questions: [
          {
            requestId: toolId,
            turnId: "terminal-turn",
            supported: false,
            questions: [{ ...question, allowCustom: false }],
          },
        ],
      };
      await openSession();
      const card = await screen.findByRole("region", {
        name: status === "pending" ? "有问题待回答" : "问题已回答",
      });
      if (status === "pending") {
        const choice = within(card).getByRole("button", { name: "紧凑" });
        expect(choice).toBeDisabled();
        expect(choice).toHaveAttribute("aria-pressed", "false");
        const customInput = within(card).getByRole("textbox");
        expect(customInput).toBeDisabled();
        expect(customInput).toHaveAttribute("tabindex", "-1");
        const send = within(card).getByRole("button", { name: "发送" });
        expect(send).toBeDisabled();
        expect(send).toHaveAttribute("tabindex", "-1");
      } else {
        const disclosure = within(card).getByRole("button", { name: /问题已回答.*紧凑/ });
        expect(disclosure).toHaveAttribute("aria-expanded", "false");
        expect(within(card).queryByText("留出更多空间")).not.toBeInTheDocument();
        expect(within(card).queryByText("宽松")).not.toBeInTheDocument();
        fireEvent.click(disclosure);
        expect(disclosure).toHaveAttribute("aria-expanded", "true");
        expect(within(card).getByText("紧凑").closest("li")).toHaveAttribute("data-selected");
        expect(within(card).getByText("宽松").closest("li")).not.toHaveAttribute("data-selected");
        expect(within(card).queryByRole("textbox")).not.toBeInTheDocument();
        expect(within(card).queryByRole("button", { name: "发送" })).not.toBeInTheDocument();
      }
      expect(within(card).getByText("显示模式")).toBeVisible();
      expect(within(card).getByRole("heading", { name: "选哪种布局？" })).toBeVisible();
      expect(within(card).getByText("留出更多空间")).toBeVisible();
      expect(screen.queryByText("等待回答")).not.toBeInTheDocument();
      expect(screen.queryByText(/请(?:在|查看)终端/)).not.toBeInTheDocument();
      expect(screen.getAllByText("选哪种布局？", { exact: false })).toHaveLength(1);
      expect(state.mutations).toEqual([]);
    },
  );
});

describe("remote terminal handover", () => {
  it("uses one ordinary send once the host has verified the terminal has exited", async () => {
    const { state } = createHost();
    state.live = {
      ...state.live,
      terminalHandover: { available: true },
    };
    await openSession();
    expect(
      screen.queryByRole("button", {
        name: /在 AgentKib 中继续|转到 AgentKib 继续|结束终端并接管/,
      }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "Continue after terminal exit" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(state.mutations).toHaveLength(1));
    expect(state.mutations[0]).toMatchObject({
      path: "send",
      sessionId: "session",
      text: "Continue after terminal exit",
    });
  });

  it("omits both handover buttons for an unverified terminal", async () => {
    const { state } = createHost({ follower: true });
    state.live = {
      ...state.live,
      status: "waiting-input",
      reason: "claude-terminal-question",
      sendEnabled: false,
      terminalHandover: { available: false, reason: "claude-owner-busy" },
    };
    await openSession();
    expect(
      screen.queryByRole("button", { name: /在 AgentKib 中继续|转到 AgentKib 继续/ }),
    ).not.toBeInTheDocument();
  });

  it("does not offer a foreground terminal exit even when the host supports it", async () => {
    const { state } = createHost({ follower: true });
    state.features["handover-terminal"] = available;
    state.live = {
      ...state.live,
      turnId: "terminal-turn",
      status: "awaiting-approval",
      reason: "claude-terminal-approval",
      terminalHandover: { available: false, remoteAvailable: true },
    };
    await openSession();
    expect(
      screen.queryByRole("button", {
        name: /在 AgentKib 中继续|转到 AgentKib 继续|结束终端并接管/,
      }),
    ).not.toBeInTheDocument();
    expect(state.mutations).toEqual([]);
  });
});

describe("Claude Remote parity", () => {
  beforeEach(() => {
    // Base UI exposes the slider thumb after measuring it. jsdom has no layout.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const width = this.hasAttribute("data-index") ? 28 : 240;
        return new DOMRect(0, 0, width, 28);
      },
    );
  });

  it("unlocks adopted Claude model and effort choices and locks them for the next turn", async () => {
    const { state, fetcher } = createHost();
    const idleSettings: SessionSettings = {
      ...state.settings,
      executionMode: "claude-managed",
      applicationStatus: "confirmed",
      current: { modelId: "claude-fable-5-2", effort: "high" },
      options: {
        ...state.settings.options,
        models: [
          {
            id: "fable",
            resolvedModel: "claude-fable-5-2",
            name: "Fable 5.2",
            efforts: ["high", "max"],
            serviceTierIds: [],
          },
          { id: "second", name: "Second Claude", efforts: ["high", "max"], serviceTierIds: [] },
        ],
      },
    };
    state.live.execution = { owner: null, observed: false, confidence: "unknown" };
    state.settings = {
      ...idleSettings,
      available: false,
      applicationStatus: "unknown",
      current: {},
      defaults: {},
    };
    state.features.settings = unavailable;
    await openSession();
    expect(await screen.findByRole("button", { name: "模型设置" })).toBeDisabled();

    // Adoption changes the executor before any turn or revision change.
    const published = () =>
      act(async () => {
        for (const source of ClaudeConnection.instances) source.snapshot(state.live);
      });
    state.live = {
      ...state.live,
      execution: { owner: "agentkib", observed: false, confidence: "inferred" },
    };
    state.settings = idleSettings;
    state.features.settings = available;
    await published();

    const model = await screen.findByRole("button", { name: "选择推理强度: Fable 5.2 · 高" });
    await waitFor(() => expect(model).toBeEnabled());
    fireEvent.click(model);
    const panel = within(await screen.findByRole("dialog"));
    fireEvent.click(panel.getByRole("button", { name: "选择模型: Fable 5.2" }));
    const fable = await panel.findByRole("button", { name: "Fable 5.2" });
    expect(fable).toBeEnabled();
    expect(fable).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(panel.getByRole("button", { name: "Second Claude" }));
    await waitFor(() => expect(state.mutations[0]).toMatchObject({ model: "second" }));

    await chooseHighEffort(panel);
    await waitFor(() => expect(state.mutations[1]).toMatchObject({ effort: "max" }));
    state.settings = {
      ...state.settings,
      current: { modelId: "second", effort: "max" },
      applicationStatus: "confirmed",
    };
    state.live = { ...state.live, status: "running", revision: state.settings.revision };
    await published();
    expect(
      await screen.findByRole("button", { name: "选择推理强度: Second Claude · 最高" }),
    ).toBeEnabled();
    expect(panel.getByRole("slider")).toBeDisabled();
    expect(state.mutations).toHaveLength(2);
    expect(
      fetcher.mock.calls.some(([url]) => String(url).endsWith("/managed/settings-prepare")),
    ).toBe(false);
  });

  it("does not write another effort against stale settings while the native revision advances", async () => {
    const host = createHost({ staleSettingsAfterMutation: true });
    host.state.settings.writable.restoreDefaults = unavailable;
    host.state.settings.selected = { effort: "high" };
    host.state.settings.current.effort = "high";
    await openSession();
    const picker = await openEffort();
    const clear = picker.getByRole("button", { name: "使用默认强度" });
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    expect(host.state.mutations[0]).toMatchObject({
      operation: "settings",
      expectedRevision: 1,
      effort: null,
    });
    await waitFor(() =>
      expect(
        host.fetcher.mock.calls.filter(([url]) => String(url).includes("/managed/settings?"))
          .length,
      ).toBeGreaterThan(1),
    );
    host.state.live.revision = 2;
    await reportNativeSettings(host.state);
    const slider = await picker.findByRole("slider");
    await waitFor(() => expect(slider).toBeDisabled());
    fireEvent.keyDown(slider, { key: "End" });
    expect(host.state.mutations).toHaveLength(1);
    host.state.settings = {
      ...host.state.settings,
      revision: 2,
      selected: {},
      current: { ...host.state.settings.current, effort: "medium" },
    };
    await reportNativeSettings(host.state);
    await waitFor(() => expect(picker.getByRole("slider")).toHaveAttribute("aria-valuetext", "中"));
    await chooseHighEffort(picker);
    await waitFor(() => expect(host.state.mutations).toHaveLength(2));
    expect(host.state.mutations[1]).toMatchObject({ effort: "high", expectedRevision: 2 });
  });

  it("does not send Claude effort clearing semantics through the Codex API", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new WebClient(fetcher);
    const body = {
      sessionId: "session",
      requestId: "request",
      bootId: "boot",
      expectedRevision: 1,
      effort: null,
    };
    await expect(client.codexAction("settings", body)).rejects.toMatchObject({
      status: 400,
      code: "invalid_effort",
      controlOutcome: "not-dispatched",
    });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.sessionAction("settings", body, "codex")).rejects.toMatchObject({
      status: 400,
      code: "invalid_effort",
      controlOutcome: "not-dispatched",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([undefined, "low"])(
    "replaces an incompatible effort with the new model default %s",
    async (defaultEffort) => {
      const host = createHost();
      host.state.settings.selected = { effort: "high", permissionMode: "plan" };
      host.state.settings.current.effort = "high";
      host.state.settings.current.permissionMode = "plan";
      host.state.settings.options.models[1]!.efforts = ["low"];
      host.state.settings.options.models[1]!.defaultEffort = defaultEffort;
      await openSession();
      await chooseModel("Second Claude");
      await waitFor(() => expect(host.state.mutations).toHaveLength(1));
      expect(host.state.mutations[0]).toMatchObject({
        operation: "settings",
        model: "second-model",
        effort: "low",
      });
      expect(host.state.mutations[0]).not.toHaveProperty("permissionMode");
    },
  );

  it("clears only the effort override and waits for native confirmation of its default", async () => {
    const host = createHost();
    host.state.settings.provider = sessionProviderCapabilities("claude-code");
    host.state.settings.writable.restoreDefaults = unavailable;
    host.state.settings.selected = { effort: "high", permissionMode: "plan" };
    host.state.settings.current.effort = "high";
    host.state.settings.current.permissionMode = "plan";
    await openSession();
    const picker = await openEffort();
    const clear = picker.getByRole("button", { name: "使用默认强度" });
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    expect(host.state.mutations[0]).toMatchObject({ operation: "settings", effort: null });
    expect(host.state.mutations[0]).not.toHaveProperty("model");
    expect(host.state.mutations[0]).not.toHaveProperty("permissionMode");
    expect(host.state.mutations[0]).not.toHaveProperty("serviceTierId");
    host.state.settings = {
      ...host.state.settings,
      applicationStatus: "confirmed",
      current: { ...host.state.settings.current, effort: "medium" },
    };
    await reportNativeSettings(host.state);
    await waitFor(() => expect(picker.getByRole("slider")).toHaveAttribute("aria-valuetext", "中"));
    expect(host.state.settings.selected?.effort).toBeUndefined();
    expect(host.state.settings.selected?.permissionMode).toBe("plan");
  });

  it("uses a resolved inherited model to show its effort options without selecting a model override", async () => {
    const host = createHost();
    host.state.settings.selected = {};
    host.state.settings.current.modelId = "claude-sonnet-fixture";
    Object.assign(host.state.settings.options.models[0]!, {
      id: "sonnet",
      resolvedModel: "claude-sonnet-fixture",
    });
    await openSession();
    await chooseHighEffort();
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    expect(host.state.mutations[0]).toMatchObject({ operation: "settings", effort: "high" });
    expect(host.state.mutations[0]).not.toHaveProperty("model");
  });

  it("confirms the selected alias when multiple aliases resolve to the same native model", async () => {
    const host = createHost();
    Object.assign(host.state.settings.options.models[1]!, {
      id: "sonnet",
      resolvedModel: "claude-sonnet-fixture",
      efforts: ["medium", "high"],
    });
    host.state.settings.options.models.unshift({
      id: "default",
      name: "Default Claude",
      resolvedModel: "claude-sonnet-fixture",
      efforts: ["medium", "high"],
      serviceTierIds: [],
    });
    await openSession();
    await chooseModel("Second Claude");
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    host.state.settings = {
      ...host.state.settings,
      applicationStatus: "confirmed",
      current: { ...host.state.settings.current, modelId: "claude-sonnet-fixture" },
    };
    await reportNativeSettings(host.state);
    const picker = within(await screen.findByRole("dialog"));
    fireEvent.click(await picker.findByRole("button", { name: "选择模型: Second Claude" }));
    const choice = await screen.findByRole("button", { name: "Second Claude" });
    await waitFor(() => expect(choice).toBeEnabled());
    expect(choice).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Default Claude" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(host.state.mutations[0]).toMatchObject({ model: "sonnet" });
    expect(host.state.mutations[0]).not.toHaveProperty("effort");
    expect(host.state.mutations[0]).not.toHaveProperty("permissionMode");
  });

  it("keeps an unknown native setting result quiet without retrying the model change", async () => {
    const host = createHost();
    host.state.settings.options.models[1]!.efforts = ["medium", "high"];
    await openSession();
    await chooseModel("Second Claude");
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    host.state.settings = { ...host.state.settings, applicationStatus: "unknown" };
    await reportNativeSettings(host.state);
    const picker = within(await screen.findByRole("dialog"));
    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(picker.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(host.state.mutations).toHaveLength(1);
  });

  it.each(["default", "plan", "acceptEdits", undefined] as const)(
    "preserves inherited %s permission when only the model is changed",
    async (permissionMode) => {
      const host = createHost();
      host.state.settings.current.permissionMode = permissionMode;
      host.state.settings.selected = {};
      host.state.settings.defaults = {};
      host.state.settings.options.models[1]!.efforts = ["medium", "high"];
      await openSession();
      const permission =
        permissionMode === "default"
          ? "手动审批"
          : permissionMode === "acceptEdits"
            ? "自动接受编辑"
            : undefined;
      expect(
        await screen.findByRole("button", {
          name:
            permissionMode === "plan"
              ? "退出计划模式"
              : permission
                ? `工具权限: ${permission}`
                : "工具权限",
        }),
      ).toBeVisible();
      if (permissionMode === undefined) {
        fireEvent.click(screen.getByRole("button", { name: "工具权限" }));
        const menu = within(await screen.findByRole("menu"));
        const defaultChoice = menu.getByRole("menuitem", { name: /^手动审批/ });
        expect(menu.getAllByRole("menuitem")).toHaveLength(2);
        expect(defaultChoice).not.toHaveAttribute("aria-current");
        expect(menu.getByRole("menuitem", { name: /^自动接受编辑/ })).not.toHaveAttribute(
          "aria-current",
        );
        fireEvent.keyDown(defaultChoice, { key: "Escape" });
        expect(host.state.mutations).toHaveLength(0);
      }
      await chooseModel("Second Claude");
      await waitFor(() => expect(host.state.mutations).toHaveLength(1));
      expect(host.state.mutations[0]).toMatchObject({
        path: "managed/action",
        operation: "settings",
        model: "second-model",
      });
      expect(host.state.mutations[0]).not.toHaveProperty("permissionMode");
      expect(host.state.mutations[0]).not.toHaveProperty("effort");
      expect(host.state.settings.current.permissionMode).toBe(permissionMode);
    },
  );

  it("does not resend a previously selected permission mode when editing effort", async () => {
    const host = createHost();
    host.state.settings.selected = { permissionMode: "plan" };
    host.state.settings.current.permissionMode = "plan";
    await openSession();
    await chooseHighEffort();
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    expect(host.state.mutations[0]).toMatchObject({ operation: "settings", effort: "high" });
    expect(host.state.mutations[0]).not.toHaveProperty("permissionMode");
    expect(host.state.mutations[0]).not.toHaveProperty("model");
  });

  it.each([
    ["accepted", undefined],
    ["accepted", 1],
    ["not-dispatched", undefined],
  ] as const)(
    "keeps the draft editable and sends only after a revisioned settings receipt (%s, v%s)",
    async (outcome, sendAdmissionVersion) => {
      let reply!: (value: typeof outcome) => void;
      const host = createHost({
        sendAdmissionVersion,
        holdSettings: new Promise((resolve) => {
          reply = resolve;
        }),
      });
      await openSession();
      const input = screen.getByRole("textbox", { name: "发送消息" });
      fireEvent.change(input, { target: { value: "Use the selected model" } });
      await chooseModel("Second Claude");
      const panel = within(screen.getByRole("dialog"));
      await chooseHighEffort(panel);
      // The send click flushes the staged settings without waiting for the debounce.
      fireEvent.keyDown(panel.getByRole("slider"), { key: "Escape" });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
      await waitFor(() => expect(host.state.mutations).toHaveLength(1));
      expect(host.state.mutations[0]).toMatchObject({
        operation: "settings",
        model: "second-model",
        effort: "high",
        expectedRevision: 1,
      });
      const reads = host.fetcher.mock.calls.filter(([url]) =>
        String(url).includes("/managed/settings?"),
      ).length;
      expect(input).toBeEnabled();
      expect(screen.getByRole("button", { name: "发送" })).toHaveAttribute("aria-busy", "true");
      await act(async () => reply(outcome));
      if (outcome === "accepted") {
        await waitFor(() => expect(host.state.mutations).toHaveLength(2));
        expect(host.state.mutations[1]).toMatchObject({
          text: "Use the selected model",
          expectedRevision: sendAdmissionVersion ? 1 : 2,
        });
        expect(
          host.fetcher.mock.calls.filter(([url]) => String(url).includes("/managed/settings?")),
        ).toHaveLength(reads);
      } else {
        await waitFor(() => expect(host.state.mutations).toHaveLength(2));
        expect(host.state.mutations[1]).toMatchObject({
          operation: "settings",
          model: "second-model",
          effort: "high",
        });
        expect(host.state.mutations[1]?.requestId).not.toBe(host.state.mutations[0]?.requestId);
        expect(input).toHaveValue("Use the selected model");
        expect(screen.getByRole("alert")).toHaveTextContent("模型不可用");
        expect(screen.getByRole("button", { name: /^选择推理强度: Host Claude/ })).toBeEnabled();
      }
    },
  );

  it("keeps the original send revoked when live admission recovers during a model write", async () => {
    const settingsReply = deferred<"accepted">();
    const settingsEntered = deferred<void>();
    const sendEntered = deferred<void>();
    const host = createHost({
      sendAdmissionVersion: 1,
      holdSettings: settingsReply.promise,
      onMutation(request) {
        if (request.operation === "settings") settingsEntered.resolve();
        if (request.path === "send") sendEntered.resolve();
      },
    });
    await openSession();
    const stream = [...ClaudeConnection.instances].reverse().find((item) => !item.closed)!;
    const input = screen.getByRole("textbox", { name: "发送消息" });
    const send = () => screen.getByRole("button", { name: "发送" });
    const draft = "Keep this draft after checking the model";
    fireEvent.change(input, { target: { value: draft } });
    await chooseModel("Second Claude");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await act(async () => {
      fireEvent.click(send());
      await settingsEntered.promise;
    });
    expect(host.state.mutations).toEqual([
      expect.objectContaining({ operation: "settings", model: "second-model" }),
    ]);
    const waitingButton = send();
    expect(waitingButton).toHaveAttribute("aria-busy", "true");
    const modelWriteFinished = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (waitingButton.getAttribute("aria-busy") === "true") return;
        observer.disconnect();
        resolve();
      });
      observer.observe(waitingButton, { attributes: true, attributeFilter: ["aria-busy"] });
    });

    try {
      await act(async () => {
        host.state.live = { ...host.state.live, revision: 2, sendEnabled: false };
        stream.snapshot(host.state.live);
      });
      await act(async () => {
        host.state.live = { ...host.state.live, revision: 3, sendEnabled: true };
        stream.snapshot(host.state.live);
      });
    } finally {
      await act(async () => settingsReply.resolve("accepted"));
    }
    await modelWriteFinished;
    expect(send()).not.toHaveAttribute("aria-busy", "true");
    expect(host.state.mutations).toHaveLength(1);
    expect(input).toHaveValue(draft);

    expect(send()).toBeEnabled();
    await act(async () => {
      fireEvent.click(send());
      await sendEntered.promise;
    });
    expect(host.state.mutations).toHaveLength(2);
    expect(host.state.mutations[1]).toMatchObject({ path: "send", text: draft });
  });

  it("gets the host's current revision just before sending without a settings edit", async () => {
    const host = createHost();
    await openSession();
    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "Follow the completed reply" } });
    // The host finished reading the preceding reply before its live frame reaches this view.
    host.state.live = { ...host.state.live, revision: 3 };
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    expect(host.state.mutations[0]).toMatchObject({
      path: "send",
      text: "Follow the completed reply",
      expectedRevision: 3,
    });
  });

  it.each(["same", "legacy", "owner", "turn", "settings", "cannot-send"] as const)(
    "uses the newest compatible live after waiting for settings (%s)",
    async (change) => {
      let resolveSettings!: (value: "accepted") => void;
      const held = new Promise<"accepted">((resolve) => {
        resolveSettings = resolve;
      });
      const host = createHost({
        holdSettings: held,
        legacySettingsReceipt: change === "legacy",
      });
      await openSession();
      const input = screen.getByRole("textbox", { name: "发送消息" });
      fireEvent.change(input, { target: { value: "With these settings" } });
      await chooseModel("Second Claude");
      const panel = within(screen.getByRole("dialog"));
      await chooseHighEffort(panel);
      fireEvent.keyDown(panel.getByRole("slider"), { key: "Escape" });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
      await waitFor(() => expect(host.state.mutations).toHaveLength(1));

      host.state.live = {
        ...host.state.live,
        revision: 3,
        ...(change === "owner" && { connectionGeneration: "different-owner" }),
        ...(change === "turn" && { turnId: "another-turn" }),
        ...(change === "cannot-send" && { sendEnabled: false }),
        ...(change === "settings" && {
          settings: {
            ...host.state.settings,
            revision: 3,
            selected: { modelId: "different-model", effort: "low" },
          },
        }),
      };
      if (change === "same") {
        await act(async () =>
          [...ClaudeConnection.instances]
            .reverse()
            .find((item) => !item.closed)
            ?.snapshot(host.state.live),
        );
      }
      await act(async () => resolveSettings("accepted"));

      if (change === "same" || change === "legacy") {
        await waitFor(() => expect(host.state.mutations).toHaveLength(2));
        expect(host.state.mutations[1]).toMatchObject({
          path: "send",
          expectedRevision: 3,
          text: "With these settings",
        });
      } else {
        expect(await screen.findByText("未发送")).toBeVisible();
        expect(input).toHaveValue("With these settings");
        expect(host.state.mutations).toHaveLength(1);
      }
    },
  );

  it.each([
    "idle",
    "running",
    "same-revision-fence",
    "snapshot",
    "timeout",
    "replaced",
    "left",
  ] as const)("waits for a control invalidation during send admission (%s)", async (status) => {
    let releaseSettings!: (value: "accepted") => void;
    const host = createHost({
      holdSettings: new Promise((resolve) => {
        releaseSettings = resolve;
      }),
    });
    await openSession();
    const stream = [...ClaudeConnection.instances].reverse().find((item) => !item.closed)!;
    stream.snapshot(host.state.live);

    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    let releaseLive!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      releaseLive = resolve;
    });
    const fetcher = host.fetcher.getMockImplementation()!;
    let liveReads = 0;
    host.fetcher.mockImplementation(async (input, init) => {
      if (String(input).includes("/live?") && liveReads++ === 0) {
        started();
        return pending;
      }
      return fetcher(input, init);
    });
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "Send after settings and a control change" },
    });
    await chooseModel("Second Claude");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const deadline = status === "timeout" ? captureSendDeadline() : undefined;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));

    await act(async () => {
      releaseSettings("accepted");
      await reading;
    });
    let reconciling!: () => void;
    const reconciliationStarted = new Promise<void>((resolve) => {
      reconciling = resolve;
    });
    let finishReconciliation!: (value: Response) => void;
    const reconciliation = new Promise<Response>((resolve) => {
      finishReconciliation = resolve;
    });
    host.fetcher.mockImplementation(async (input, init) => {
      if (String(input).includes("/live?")) {
        reconciling();
        return reconciliation;
      }
      return fetcher(input, init);
    });
    await act(async () => {
      stream.emit("control-changed", { sessionId: "session" });
      await reconciliationStarted;
      releaseLive(Response.json(host.state.live));
    });
    expect(host.state.mutations).toHaveLength(1);
    if (status === "running")
      host.state.live = { ...host.state.live, revision: 3, status, turnId: "another-turn" };
    if (status === "same-revision-fence")
      host.state.live = { ...host.state.live, sendEnabled: false };
    if (status === "timeout") {
      await act(async () => deadline?.expire());
      expect(await screen.findByText("未发送")).toBeVisible();
      expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
      expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue(
        "Send after settings and a control change",
      );
      const retries: AbortController[] = [];
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
        if (milliseconds !== 4000) return timeout(milliseconds);
        const deadline = new AbortController();
        retries.push(deadline);
        return deadline.signal;
      });
      const readsBefore = host.fetcher.mock.calls.filter(([url]) =>
        String(url).includes("/live?"),
      ).length;
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试" })));
      await waitFor(() =>
        expect(
          host.fetcher.mock.calls.filter(([url]) => String(url).includes("/live?")).length,
        ).toBeGreaterThan(readsBefore),
      );
      expect(retries).toHaveLength(1);
      await act(async () => retries[0]!.abort());
      expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
      expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue(
        "Send after settings and a control change",
      );
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试" })));
      expect(retries).toHaveLength(2);
      await act(async () => retries[1]!.abort());
      expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
      await act(async () => finishReconciliation(Response.json(host.state.live)));
      expect(host.state.mutations).toHaveLength(1);
      return;
    }
    if (status === "replaced") {
      let finishReplacement!: (value: Response) => void;
      const replacement = new Promise<Response>((resolve) => {
        finishReplacement = resolve;
      });
      host.fetcher.mockImplementationOnce(() => replacement);
      await act(async () => {
        stream.emit("control-changed", { sessionId: "session" });
        finishReconciliation(Response.json(host.state.live));
      });
      expect(host.state.mutations).toHaveLength(1);
      host.fetcher.mockImplementation(fetcher);
      await act(async () => finishReplacement(Response.json(host.state.live)));
      await waitFor(() => expect(host.state.mutations).toHaveLength(2));
      expect(host.state.mutations[1]).toMatchObject({
        path: "send",
        sessionId: "session",
        expectedRevision: 2,
        text: "Send after settings and a control change",
      });
      return;
    }
    if (status === "left") {
      host.fetcher.mockImplementation(fetcher);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "返回会话" })));
      await waitFor(() => expect(host.state.mutations).toHaveLength(2));
      expect(host.state.mutations[1]).toMatchObject({
        path: "send",
        sessionId: "session",
        expectedRevision: 2,
        text: "Send after settings and a control change",
      });
      expect(screen.queryByRole("textbox", { name: "发送消息" })).toBeNull();
      await act(async () => finishReconciliation(Response.json(host.state.live)));
      expect(host.state.mutations).toHaveLength(2);
      return;
    }
    if (status === "snapshot") {
      host.state.live = { ...host.state.live, revision: 3 };
      // A new authoritative snapshot settles the fence even if the older HTTP read is lost.
      await act(async () => stream.snapshot(host.state.live));
    } else {
      await act(async () => finishReconciliation(Response.json(host.state.live)));
    }
    if (status === "running" || status === "same-revision-fence") {
      expect(await screen.findByText("未发送")).toBeVisible();
      expect(host.state.mutations).toHaveLength(1);
      expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue(
        "Send after settings and a control change",
      );
    } else {
      await waitFor(() => expect(host.state.mutations).toHaveLength(2));
      expect(host.state.mutations[1]).toMatchObject({
        path: "send",
        expectedRevision: status === "snapshot" ? 3 : 2,
        text: "Send after settings and a control change",
      });
      if (status === "snapshot") {
        await act(async () => finishReconciliation(Response.json(host.state.live)));
        expect(host.state.mutations).toHaveLength(2);
      }
    }
  });

  it("clears submitted fields before the next settings edit", async () => {
    const host = createHost();
    await openSession();
    const add = await openAddContext();
    const plan = await add.findByRole("button", { name: planModeCopy("zh-CN").title });
    await waitFor(() => expect(plan).toBeEnabled());
    fireEvent.click(plan);
    await waitFor(() => expect(host.state.settings.selected?.permissionMode).toBe("plan"));
    await chooseHighEffort();
    await waitFor(() => expect(host.state.mutations).toHaveLength(2));
    expect(host.state.mutations[0]).toMatchObject({
      operation: "settings",
      permissionMode: "plan",
      expectedRevision: 1,
    });
    expect(host.state.mutations[1]).toMatchObject({
      operation: "settings",
      effort: "high",
      expectedRevision: 2,
    });
    expect(host.state.mutations[1]).not.toHaveProperty("permissionMode");
    expect(host.state.mutations[1]).not.toHaveProperty("model");
  });

  it("applies only the changed models and permissions through the generic action", async () => {
    const host = createHost();
    await openSession();
    expect(
      screen.queryByRole("button", { name: new RegExp(`^${copy.executionPolicy}:`) }),
    ).not.toBeInTheDocument();
    await chooseModel("Second Claude");
    await screen.findByRole("button", { name: /^选择推理强度: Second Claude/ });
    const picker = within(await screen.findByRole("dialog"));
    expect(picker.queryByRole("button", { name: "Fast 模式" })).not.toBeInTheDocument();
    await chooseHighEffort(picker);
    await waitFor(() => expect(host.state.mutations).toHaveLength(1));
    fireEvent.keyDown(picker.getByRole("slider"), { key: "Escape" });
    await choosePermission("自动接受编辑");
    await waitFor(() => expect(host.state.mutations).toHaveLength(2));
    const [model, permission] = host.state.mutations;
    expect(model).toMatchObject({
      path: "managed/action",
      operation: "settings",
      agent: "claude-code",
      model: "second-model",
      effort: "high",
      expectedRevision: 1,
    });
    expect(permission).toMatchObject({ permissionMode: "acceptEdits", expectedRevision: 2 });
    expect(model).not.toHaveProperty("permissionMode");
    expect(permission).not.toHaveProperty("model");
    expect(permission).not.toHaveProperty("effort");
    expect(host.state.settings.current.modelId).toBe("host-model");
    expect(host.fetcher.mock.calls.some(([url]) => String(url).includes("/codex/"))).toBe(false);
  });

  it("keeps recovered queues paused until an explicit resume and edits the queued item by ID", async () => {
    const host = createHost();
    const envelope = "Project Agent notice:\nRelease note\n\nTask from your Project Agent:\n";
    host.state.queue.data[0]!.text = envelope + "Queued follow-up";
    host.state.live.schedule = { paused: true, reason: "user-paused", revision: 1 };
    await openSession();
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    const actions = within(await screen.findByRole("dialog", { name: "会话操作" }));
    await actions.findByText("Queued follow-up");
    expect(host.state.mutations).toHaveLength(0);
    fireEvent.click(actions.getByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(host.state.mutations[0]).toMatchObject({
        operation: "queue-resume",
        path: "managed/action",
        agent: "claude-code",
      }),
    );
    await actions.findByRole("button", { name: "暂停队列" });
    const edits = actions.getAllByRole("button", { name: copy.queueUpdate });
    await waitFor(() => expect(edits[0]).toBeEnabled());
    fireEvent.click(edits[0]!);
    const input = actions.getByLabelText(copy.text);
    const save = actions.getAllByRole("button", { name: copy.queueUpdate })[0]!;
    const oversized = "中".repeat(Math.floor(sessionMessageLimit(undefined) / 3) + 1);
    fireEvent.change(input, { target: { value: oversized } });
    expect(input).toHaveValue(oversized);
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(host.state.mutations).toHaveLength(1);
    expect(input).toHaveValue(oversized);
    const revised = envelope + "Revised follow-up\nKeep both lines.";
    fireEvent.change(input, { target: { value: revised } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() =>
      expect(host.state.mutations[1]).toMatchObject({
        operation: "queue-update",
        queuedSubmissionId: "queued-1",
        text: revised,
      }),
    );
    expect(
      await actions.findByText("Revised follow-up Keep both lines.", { selector: "p" }),
    ).toBeVisible();
    expect(actions.queryByText(/Release note/)).not.toBeInTheDocument();
  });

  it("edits and removes the selected pending row from the inline queue", async () => {
    const host = createHost();
    await openSession();
    const queue = within(await screen.findByRole("list", { name: copy.queue }));
    const first = await queue.findByText("Queued follow-up");
    const target = within((await queue.findByText("Later work")).closest("li")!);
    const edit = target.getByRole("button", { name: copy.queueEditItem });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    const revised = "Edited later work\nKeep both lines.";
    fireEvent.change(target.getByLabelText(copy.text), { target: { value: revised } });
    fireEvent.click(target.getByRole("button", { name: copy.queueSave }));
    expect(
      await target.findByText("Edited later work Keep both lines.", { selector: "span" }),
    ).toBeVisible();
    expect(host.state.mutations[0]).toMatchObject({
      operation: "queue-update",
      queuedSubmissionId: "queued-2",
      text: revised,
    });
    const remove = target.getByRole("button", { name: copy.queueDelete });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);
    await waitFor(() =>
      expect(queue.queryByText("Edited later work Keep both lines.")).not.toBeInTheDocument(),
    );
    expect(host.state.mutations[1]).toMatchObject({
      operation: "queue-delete",
      queuedSubmissionId: "queued-2",
    });
    expect(first).toBeVisible();
  });

  it.each(["inline", "operations"] as const)(
    "joins the current turn with the selected queued item only when the host allows it (%s)",
    async (surface) => {
      const host = createHost();
      host.state.features["queue-steer"] = available;
      host.state.live = {
        ...host.state.live,
        status: "running",
        sendEnabled: false,
        turnId: "native-turn",
      };
      host.state.queue.paused = false;
      host.state.queue.requiresResume = false;
      host.state.queue.data[0]!.actions = { steer: available };
      await openSession();
      if (surface === "operations")
        fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
      const queue = within(
        surface === "inline"
          ? await screen.findByRole("list", { name: copy.queue })
          : await screen.findByRole("dialog", { name: "会话操作" }),
      );
      await queue.findByText("Queued follow-up");
      const [join, unverified] = queue.getAllByRole("button", {
        name: copy.queueSteerItem,
      });
      await waitFor(() => expect(join).toBeEnabled());
      expect(unverified).toBeDisabled();
      fireEvent.click(join!);
      await waitFor(() =>
        expect(host.state.mutations[0]).toMatchObject({
          path: "managed/action",
          operation: "queue-steer",
          agent: "claude-code",
          queuedSubmissionId: "queued-1",
          expectedRevision: 1,
        }),
      );
    },
  );

  it.each(
    (["claimed", "dispatched", "unknown"] as const).flatMap((status) =>
      (["inline", "operations"] as const).map((surface) => ({ status, surface })),
    ),
  )(
    "keeps $status entries immutable and reorders only pending entries ($surface)",
    async ({ status, surface }) => {
      const host = createHost();
      host.state.live = {
        ...host.state.live,
        status: "running",
        sendEnabled: false,
        stopEnabled: true,
        turnId: "native-turn",
      };
      host.state.queue = {
        sessionId: "session",
        paused: false,
        requiresResume: false,
        data: [
          { id: "active-work", text: "Active work", status },
          { id: "next-work", text: "Next work", status: "pending" },
          { id: "last-work", text: "Last work", status: "pending" },
        ],
      };
      await openSession();
      if (surface === "operations")
        fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
      const queue = within(
        surface === "inline"
          ? await screen.findByRole("list", { name: copy.queue })
          : await screen.findByRole("dialog", { name: "会话操作" }),
      );
      await queue.findByText("Next work");
      const hidesDispatched = status === "dispatched" && surface === "inline";
      const hidesLockedUnknown = status === "unknown";
      const edits = queue.getAllByRole("button", {
        name: surface === "inline" ? copy.queueEditItem : copy.queueUpdate,
      });
      const deletes = queue.getAllByRole("button", { name: copy.queueDelete });
      const moveUp = queue.getAllByRole("button", { name: copy.queueUp });
      if (hidesDispatched) {
        expect(queue.queryByText("Active work")).not.toBeInTheDocument();
        expect(edits).toHaveLength(2);
        expect(deletes).toHaveLength(2);
        expect(moveUp).toHaveLength(2);
      } else if (hidesLockedUnknown) {
        // D-3 A: structurally unremovable unknown items hide edit/delete/reorder actions.
        expect(queue.getByText("Active work")).toBeInTheDocument();
        expect(edits).toHaveLength(2);
        expect(deletes).toHaveLength(2);
        expect(moveUp).toHaveLength(2);
      } else {
        expect(queue.getByText("Active work")).toBeInTheDocument();
        expect(edits[0]).toBeDisabled();
        expect(deletes[0]).toBeDisabled();
        expect(moveUp[0]).toBeDisabled();
        fireEvent.click(edits[0]!);
        fireEvent.click(deletes[0]!);
      }
      expect(host.state.mutations).toHaveLength(0);
      expect(queue.queryByLabelText(copy.text)).not.toBeInTheDocument();
      const firstPending = hidesDispatched || hidesLockedUnknown ? 0 : 1;
      await waitFor(() => {
        for (const button of [...edits.slice(firstPending), ...deletes.slice(firstPending)]) {
          expect(button).toBeEnabled();
        }
      });
      const [first, reorder] = moveUp.slice(firstPending);
      expect(first).toBeDisabled();
      expect(first).not.toHaveAttribute("title");
      await waitFor(() => expect(reorder).toBeEnabled());
      fireEvent.click(reorder!);
      await waitFor(() =>
        expect(host.state.mutations[0]).toMatchObject({
          path: "managed/action",
          operation: "queue-reorder",
          queuedSubmissionIds: ["last-work", "next-work"],
        }),
      );
    },
  );

  it.each(["paused", "budget-exhausted"])(
    "resumes a %s persistent goal only on user action",
    async (status) => {
      const host = createHost();
      host.state.goal.goal.status = status;
      await openSession();
      fireEvent.click(await screen.findByRole("button", { name: copy.goals }));
      expect(host.state.mutations).toHaveLength(0);
      fireEvent.click(
        screen.getByRole("button", {
          name: status === "paused" ? copy.goalResume : composerLayoutCopy["zh-CN"].tryResume,
        }),
      );
      await waitFor(() =>
        expect(host.state.mutations[0]).toMatchObject({
          operation: "goal-resume",
          path: "managed/action",
          agent: "claude-code",
          expectedRevision: 1,
        }),
      );
    },
  );

  it("applies an imported Claude goal draft after the first confirmed message and a newer idle revision", async () => {
    const host = createHost();
    Object.assign(host.state.features, {
      "goal-draft": available,
      goal: unavailable,
      "goal-set": unavailable,
      "goal-pause": unavailable,
      "goal-resume": unavailable,
      "goal-clear": unavailable,
    });
    const fetchHost = host.fetcher.getMockImplementation()!;
    host.fetcher.mockImplementation(async (input, init) => {
      if (String(input).includes("/managed/goals?"))
        return Response.json({
          ...host.state.goal,
          revision: host.state.live.revision,
          goal: undefined,
        });
      return fetchHost(input, init);
    });
    await openSession();
    const goalCopy = composerGoalCopy("zh-CN");
    const add = await openAddContext();
    fireEvent.click(await add.findByRole("button", { name: goalCopy.title }));
    const editor = within(await screen.findByRole("dialog", { name: goalCopy.title }));
    fireEvent.change(editor.getByRole("textbox", { name: goalCopy.objective }), {
      target: { value: "Review the old session" },
    });
    const save = editor.getByRole("button", { name: goalCopy.saveDraft });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await screen.findByRole("button", { name: goalCopy.clearDraft })).toBeVisible();
    expect(host.fetcher.mock.calls.some(([url]) => String(url).includes("/managed/goals?"))).toBe(
      false,
    );
    expect(host.state.mutations).toHaveLength(0);

    const input = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(input, { target: { value: "Continue reviewing" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(host.state.mutations).toHaveLength(1);
    expect(host.state.mutations[0]).toMatchObject({ path: "send", text: "Continue reviewing" });

    host.state.features["goal-draft"] = unavailable;
    host.state.features.goal = available;
    host.state.features["goal-set"] = available;
    host.state.live = { ...host.state.live, status: "running", revision: 2, sendEnabled: false };
    await reportNativeSettings(host.state);
    expect(host.state.mutations).toHaveLength(1);
    host.state.live = { ...host.state.live, status: "idle", revision: 3, sendEnabled: true };
    await reportNativeSettings(host.state);
    await waitFor(() => expect(host.state.mutations).toHaveLength(2));
    expect(host.state.mutations[1]).toMatchObject({
      path: "managed/action",
      operation: "goal-set",
      agent: "claude-code",
      expectedRevision: 3,
      objective: "Review the old session",
      intent: "start",
    });
  });

  it("sends selected scoped resources through the regular Claude send contract", async () => {
    const host = createHost();
    await openSession();
    const add = await openAddContext();
    fireEvent.click(
      await add.findByRole("button", { name: composerAddCopy("zh-CN").filesAndFolders }),
    );
    const resource = await add.findByRole("checkbox", { name: /notes.md/ });
    fireEvent.click(resource);
    fireEvent.click(add.getByRole("button", { name: "完成" }));
    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "Read this file" },
    });
    const send = screen.getByRole("button", { name: "发送" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() =>
      expect(host.state.mutations[0]).toMatchObject({
        path: "send",
        text: "Read this file",
        resourceIds: ["scoped-file"],
      }),
    );
  });

  it("renames Claude through the shared operations panel without a Codex request", async () => {
    const host = createHost();
    await openSession();
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    fireEvent.change(await screen.findByLabelText(copy.name), {
      target: { value: "Reviewed title" },
    });
    const rename = screen.getByRole("button", { name: copy.rename });
    await waitFor(() => expect(rename).toBeEnabled());
    fireEvent.click(rename);
    await waitFor(() =>
      expect(host.state.mutations[0]).toMatchObject({
        operation: "rename",
        name: "Reviewed title",
        agent: "claude-code",
        path: "managed/action",
      }),
    );
    expect(host.fetcher.mock.calls.some(([url]) => String(url).includes("/codex/"))).toBe(false);
  });

  it("does not read or mutate unsupported advanced Claude features", async () => {
    const host = createHost();
    host.state.features = {};
    await openSession();
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    await screen.findByRole("button", { name: copy.rename });
    expect(screen.getByRole("button", { name: copy.rename })).toBeDisabled();
    expect(
      host.fetcher.mock.calls.some(([url]) =>
        /managed\/(settings|goals|resources|queue)\?/.test(String(url)),
      ),
    ).toBe(false);
    expect(host.state.mutations).toHaveLength(0);
  });

  it("inspects Claude through the existing read endpoint without creating a command", async () => {
    const host = createHost();
    await openSession();
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    fireEvent.click(await screen.findByText(webLayoutCopy["zh-CN"].diagnostics));
    fireEvent.click(screen.getByRole("button", { name: copy.inspect }));
    await screen.findByText(/verified-history/);
    expect(host.state.mutations).toHaveLength(0);
    expect(
      host.fetcher.mock.calls.some(([url]) =>
        String(url).includes("/managed/inspect?sessionId=session&agent=claude-code"),
      ),
    ).toBe(true);
  });
});
