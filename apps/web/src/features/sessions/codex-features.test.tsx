import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerAddCopy, SendWhileRunningProvider } from "@agentkib/session-ui";
import {
  sessionProviderCapabilities,
  WebClient,
  type SessionCapabilities,
  type SessionSettings,
  type SessionQueue,
  type UploadedAttachment,
} from "@agentkib/web-client";
import { SessionTools } from "@/features/conversation/features/sessions/web-session-operations";
import { render } from "@/features/conversation/web-reader-test-utils";
import { SessionComposer } from "@/features/conversation/web-session-composer";
import { useSession } from "@/features/conversation/web-session-context";
import { dictionaries } from "@/features/conversation/i18n";
import { sessionCopyForSurface, sessionReason } from "@/features/conversation/session-copy";
import { webLayoutCopy } from "@agentkib/session-ui";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import {
  nextQueueObservationOrder,
  recordCapabilityRead,
} from "../../../../../packages/session-ui/src/conversation/sessions/queue-read-order";
import { useSessionResourceDraft } from "../../../../../packages/session-ui/src/conversation/sessions/session-resource-draft";
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: vi.fn(),
}));
const sessionMock = vi.mocked(useSession);
let state: ReturnType<typeof useSession>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { resolve, promise };
}
const uploaded: UploadedAttachment = {
  id: "opaque-id",
  name: "image.png",
  mime: "image/png",
  size: 3,
  version: "v1",
};
beforeEach(() => {
  const request = vi.fn().mockResolvedValue({});
  state = {
    selected: "s",
    access: {
      status: "approved",
      protocolVersion: 2,
      device: { attachments: true, advancedControl: true },
    },
    live: { status: "idle" },
    client: {
      codexQueue: vi.fn().mockResolvedValue({ data: [] }),
      sessionQueue: WebClient.prototype.sessionQueue,
      uploadAttachment: vi.fn().mockResolvedValue(uploaded),
      request,
      sessionSettings: vi.fn((sessionId: string) =>
        request(`managed/settings?sessionId=${sessionId}&agent=codex`),
      ),
      codexGoals: vi.fn((sessionId: string) => request(`codex/goals?sessionId=${sessionId}`)),
      codexContextOptions: vi.fn((sessionId: string) =>
        request(`codex/context-options?sessionId=${sessionId}`),
      ),
    },
    locale: "zh-CN",
    t: dictionaries["zh-CN"],
    message: "",
    setMessage: vi.fn(),
    control: vi.fn().mockResolvedValue(true),
    runSessionAction: vi.fn().mockResolvedValue({ accepted: true }),
    capabilities: {
      sessionId: "s",
      features: {
        attachments: { available: true },
        steer: { available: true },
        "queue-add": { available: true },
      },
    } as SessionCapabilities,
    canSend: true,
    canStop: false,
    busy: false,
    online: true,
    controlReady: true,
  } as unknown as ReturnType<typeof useSession>;
  sessionMock.mockImplementation(() => ({
    ...state,
    resourceDraft: useSessionResourceDraft(
      state.client,
      state.access,
      state.selected,
      state.current?.workspace_id,
    ),
  }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("keeps a same-binding queue read-only after handback and clears it on a workspace change", async () => {
  state.current = { id: "s", agent: "codex", workspace_id: "w" } as typeof state.current;
  state.access!.experimentalEnabled = true;
  state.capabilities = {
    ...state.capabilities!,
    features: { "queue-list": { available: true }, "queue-delete": { available: true } },
  };
  const read = vi.mocked(state.client.codexQueue);
  const firstRead = deferred<SessionQueue>();
  read.mockReturnValue(firstRead.promise);
  const view = render(<SessionTools open />);
  await act(async () =>
    firstRead.resolve({
      sessionId: "s",
      paused: true,
      data: [{ id: "q", text: "Visible before handback" }],
    }),
  );
  expect(screen.getByText("Visible before handback")).toBeVisible();

  state.capabilities = {
    ...state.capabilities!,
    features: {
      ...state.capabilities!.features,
      "queue-list": { available: false, reason: "session-released" },
    },
  };
  view.rerender(<SessionTools open />);
  expect(screen.getByText(/已交还，当前无法查看完整队列/)).toBeVisible();
  expect(screen.getByText("Visible before handback")).toBeVisible();
  expect(screen.getByText("排队已暂停")).toBeVisible();
  expect(screen.getByRole("button", { name: "移除" })).toBeDisabled();
  act(() => publishSessionInvalidation(state.client, "s", ["queue", "receipts", "ownership"]));
  expect(read).toHaveBeenCalledOnce();

  const refreshed = deferred<SessionQueue>();
  read.mockReturnValueOnce(refreshed.promise);
  const recovered = {
    ...state.capabilities,
    features: { "queue-list": { available: true }, "queue-delete": { available: true } },
  };
  recordCapabilityRead(recovered, nextQueueObservationOrder());
  state.capabilities = recovered;
  view.rerender(<SessionTools open />);
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/上次读取/)).toBeVisible();
  const remove = screen.getByRole("button", { name: "移除" });
  expect(remove).toBeDisabled();
  fireEvent.click(remove);
  expect(state.runSessionAction).not.toHaveBeenCalled();

  state.current = { ...state.current!, workspace_id: "other" };
  state.capabilities = {
    ...recovered,
    features: { "queue-list": { available: false, reason: "session-released" } },
  };
  view.rerender(<SessionTools open />);
  await act(async () =>
    refreshed.resolve({
      sessionId: "s",
      data: [{ id: "late", text: "Late previous workspace item" }],
    }),
  );
  expect(screen.queryByText("Visible before handback")).not.toBeInTheDocument();
  expect(screen.queryByText("Late previous workspace item")).not.toBeInTheDocument();
  expect(screen.queryByText("队列为空")).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads a personal waiting item once when both queue surfaces are open during recovery", async () => {
  state.current = { id: "s", agent: "codex", workspace_id: "w" } as typeof state.current;
  state.live = {
    ...state.live!,
    sessionId: "s",
    executionMode: "codex-managed",
    status: "idle",
  };
  state.access!.experimentalEnabled = true;
  state.access!.device = {
    ...state.access!.device!,
    accessMode: "full",
    advancedControl: true,
    send: true,
  };
  state.capabilities = {
    ...state.capabilities!,
    features: { "queue-list": { available: false, reason: "session-released" } },
  };
  const read = vi.mocked(state.client.codexQueue);
  const recovered = deferred<SessionQueue>();
  read.mockReturnValue(recovered.promise);
  const view = () => (
    <>
      <SessionComposer />
      <SessionTools open />
    </>
  );
  const { rerender } = render(view());
  expect(read).not.toHaveBeenCalled();

  const waiting = {
    ...state.capabilities,
    features: { "queue-list": { available: true } },
  };
  recordCapabilityRead(waiting, nextQueueObservationOrder());
  state.capabilities = waiting;
  rerender(view());
  expect(read).toHaveBeenCalledOnce();
  await act(async () =>
    recovered.resolve({
      sessionId: "s",
      data: [
        {
          id: "q",
          status: "pending",
          text: "Wait for the external owner",
          reason: "codex-waiting-for-owner",
        },
      ],
    }),
  );
  expect(screen.getByText("Wait for the external owner")).toBeVisible();

  for (let i = 0; i < 3; i += 1) {
    act(() => publishSessionInvalidation(state.client, "s", ["capabilities", "ownership"]));
    state.capabilities = { ...waiting };
    recordCapabilityRead(state.capabilities, nextQueueObservationOrder());
    rerender(view());
  }
  expect(read).toHaveBeenCalledOnce();
  expect(screen.getByText("Wait for the external owner")).toBeVisible();
});

it("describes an empty partial response when the device has no composer", async () => {
  state.current = { id: "s", agent: "codex", workspace_id: "w" } as typeof state.current;
  state.live = { ...state.live!, sessionId: "s", executionMode: "codex-managed" };
  state.access!.experimentalEnabled = true;
  state.access!.device = {
    ...state.access!.device!,
    advancedControl: true,
    send: false,
  };
  state.capabilities!.features["queue-list"] = { available: true };
  const read = vi.mocked(state.client.codexQueue);
  const listed = deferred<SessionQueue>();
  read.mockReturnValue(listed.promise);
  render(<SessionTools open />);
  expect(read).toHaveBeenCalledOnce();
  expect(screen.queryByText("队列为空")).not.toBeInTheDocument();
  await act(async () => listed.resolve({ sessionId: "s", data: [] }));
  expect(screen.getByText("暂时无法查看完整队列。")).toBeVisible();
  expect(screen.queryByText("队列为空")).not.toBeInTheDocument();
});

describe("Codex composer", () => {
  it("keeps limited-device model changes in operations and Plan out of the panel", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.live = { ...state.live!, sessionId: "s", revision: 1 };
    state.access!.experimentalEnabled = true;
    state.capabilities!.features.settings = { available: true };
    vi.mocked(state.client.request).mockImplementation(async (path: string) =>
      path === "managed/options"
        ? {
            available: true,
            workspaces: [],
            models: [{ id: "native-model", name: "Native model", efforts: ["low"] }],
          }
        : {},
    );
    render(<SessionTools open />);
    const modelPicker = await screen.findByRole("button", { name: "模型设置" });
    fireEvent.click(modelPicker);
    const overview = within(await screen.findByRole("dialog", { name: "模型设置" }));
    expect(overview.queryByRole("button", { name: "Native model" })).not.toBeInTheDocument();
    fireEvent.click(overview.getByRole("button", { name: "选择模型" }));
    fireEvent.click(await screen.findByRole("button", { name: "Native model" }));
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledWith("settings", {
        model: "native-model",
        effort: "low",
      }),
    );
    fireEvent.click(modelPicker);
    expect(screen.queryByRole("button", { name: "计划模式" })).not.toBeInTheDocument();
  });

  it("shows the paired follower's reported model without offering changes", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.live = {
      ...state.live!,
      sessionId: "s",
      revision: 1,
      executionMode: "codex-follower",
      model: "native-model",
    };
    state.access!.experimentalEnabled = true;
    state.capabilities!.features.settings = { available: true };
    vi.mocked(state.client.request).mockImplementation(async (path: string) =>
      path === "managed/options"
        ? {
            available: true,
            workspaces: [],
            models: [{ id: "native-model", name: "Native model", efforts: ["low"] }],
          }
        : {},
    );
    render(<SessionTools open />);

    const picker = await screen.findByRole("button", { name: /模型设置: Native model/ });
    fireEvent.click(picker);
    const overview = within(await screen.findByRole("dialog", { name: "Native model" }));
    expect(overview.getByText("Native model")).toBeVisible();
    expect(overview.queryByRole("button", { name: "选择模型" })).not.toBeInTheDocument();
    expect(state.runSessionAction).not.toHaveBeenCalled();
  });

  it("offers restricted Codex Plan only in Add, without requiring attachments", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.live = { ...state.live!, sessionId: "s", revision: 1, sendEnabled: true };
    state.access!.experimentalEnabled = true;
    state.access!.device = {
      ...state.access!.device!,
      send: true,
      settings: true,
      attachments: false,
    };
    state.capabilities!.features.settings = { available: true };
    const view = render(<SessionComposer />);
    const add = screen.getByRole("button", { name: "添加上下文" });
    expect(add).toBeEnabled();
    expect(screen.queryByRole("button", { name: "计划模式" })).not.toBeInTheDocument();
    fireEvent.click(add);
    const plan = await screen.findByRole("button", { name: "计划模式" });
    expect(plan).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(plan);
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledWith("settings", { mode: "plan" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "添加上下文" })).not.toBeInTheDocument(),
    );
    state.live = {
      ...state.live!,
      settings: { selected: { mode: "plan" } } as typeof state.live.settings,
    };
    view.rerender(<SessionComposer />);
    fireEvent.click(add);
    const activePlan = await screen.findByRole("button", { name: "计划模式" });
    expect(activePlan).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(activePlan);
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledWith("settings", { mode: "default" }),
    );
    state.capabilities!.features.settings = { available: false };
    view.rerender(<SessionComposer />);
    expect(add).toBeDisabled();
    fireEvent.click(add);
    expect(state.runSessionAction).toHaveBeenCalledTimes(2);
  });

  it("keeps native stop available during compaction and allows queueing via the alternate shortcut", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.message = "next";
    state.live = {
      ...state.live!,
      sessionId: "s",
      status: "running",
      turnId: "turn",
      activity: "compacting",
    };
    state.canSend = false;
    state.canStop = true;
    const source = {
      sendWhileRunningPreference: async () => ({ preference: "steer" as const }),
      onSendWhileRunningChanged: () => () => {},
    };
    render(
      <SendWhileRunningProvider source={source}>
        <SessionComposer />
      </SendWhileRunningProvider>,
    );
    await act(async () => {});
    expect(screen.getByRole("button", { name: state.t.stop })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "更多操作" })).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: state.t.message });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(state.runSessionAction).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", { text: "next" });
  });

  it("shows and manages an accepted running Codex send above the composer", async () => {
    const copy = sessionCopyForSurface("zh-CN", "web");
    const preference = "agentkib.send-while-running";
    const previousPreference = localStorage.getItem(preference);
    localStorage.setItem(preference, "queue");
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.access!.experimentalEnabled = true;
    state.live = {
      ...state.live!,
      sessionId: "s",
      executionMode: "codex-managed",
      status: "running",
      turnId: "turn",
      activity: "compacting",
    };
    state.canSend = false;
    state.canStop = true;
    state.message = "next";
    for (const action of ["queue-list", "queue-update", "queue-delete"] as const)
      state.capabilities!.features[action] = { available: true };
    let items: { id: string; text: string }[] = [];
    const read = vi.mocked(state.client.codexQueue);
    read.mockImplementation(async () => ({ sessionId: "s", data: items }));
    vi.mocked(state.runSessionAction).mockImplementation(async (action, body) => {
      items =
        action === "queue-delete" || typeof body?.text !== "string"
          ? []
          : [{ id: "queued", text: body.text }];
      publishSessionInvalidation(state.client, "s", ["queue"]);
      return { accepted: true };
    });

    try {
      render(<SessionComposer />);
      const editor = screen.getByRole("textbox", { name: state.t.message });
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(state.runSessionAction).toHaveBeenCalledWith("queue-add", { text: "next" });
      const queue = await screen.findByRole("list", { name: copy.queue });
      expect(within(queue).getByText("next")).toBeVisible();
      expect(screen.queryByText(copy.queue)).not.toBeInTheDocument();
      expect(queue.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(queue).queryByRole("button", { name: copy.queueSteerItem })).toBeNull();

      fireEvent.click(within(queue).getByRole("button", { name: copy.queueEditItem }));
      const revised = "revised\nsecond line";
      fireEvent.change(within(queue).getByRole("textbox", { name: copy.text }), {
        target: { value: revised },
      });
      fireEvent.click(within(queue).getByRole("button", { name: copy.queueSave }));
      expect(state.runSessionAction).toHaveBeenCalledWith("queue-update", {
        queuedSubmissionId: "queued",
        text: revised,
      });
      expect(
        await within(queue).findByTitle(revised, { normalizer: (title) => title }),
      ).toBeVisible();
      fireEvent.click(within(queue).getByRole("button", { name: copy.queueDelete }));
      expect(state.runSessionAction).toHaveBeenCalledWith("queue-delete", {
        queuedSubmissionId: "queued",
      });
      await waitFor(() => expect(queue).not.toBeInTheDocument());
    } finally {
      if (previousPreference === null) localStorage.removeItem(preference);
      else localStorage.setItem(preference, previousPreference);
    }
  });

  it.each([
    "follower",
    "no queue capability",
    "no advanced control",
    "queue capability denied",
  ] as const)("does not start an inline queue read for Codex with %s", async (stateMissing) => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.live = {
      ...state.live!,
      sessionId: "s",
      executionMode: stateMissing === "follower" ? "codex-follower" : "codex-managed",
    };
    if (stateMissing !== "no queue capability")
      state.capabilities!.features["queue-list"] = {
        available: stateMissing !== "queue capability denied",
      };
    if (stateMissing === "no advanced control") state.access!.device!.advancedControl = false;
    render(<SessionComposer />);
    await act(async () => {});
    expect(state.client.codexQueue).not.toHaveBeenCalled();
    const label = sessionCopyForSurface("zh-CN", "web").queue;
    expect(screen.queryByRole("list", { name: label })).toBeNull();
    const queue = screen.queryByRole("button", { name: label });
    expect(queue).toBeNull();
    if (stateMissing === "queue capability denied") {
      expect(screen.getByRole("status")).toHaveTextContent("待发队列暂时无法读取");
      expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    } else expect(screen.queryByRole("status")).toBeNull();
  });

  it("refreshes settings and goals from native invalidation without scanning resources", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state.access!.device!.accessMode = "full";
    state.capabilities!.features["settings-state"] = { available: true };
    state.capabilities!.features.goal = { available: true };
    state.capabilities!.features.resources = { available: true };
    vi.mocked(state.client.request).mockResolvedValue({
      sessionId: "s",
      available: false,
      revision: 1,
      resources: [],
      current: {},
      defaults: {},
      options: {},
      writable: {},
    });
    render(<SessionComposer />);
    await waitFor(() => expect(state.client.sessionSettings).toHaveBeenCalledOnce());
    act(() => {
      publishSessionInvalidation(state.client, "s", ["settings", "goal"]);
    });
    await waitFor(() => expect(state.client.sessionSettings).toHaveBeenCalledTimes(2));
    expect(state.client.codexGoals).toHaveBeenCalledTimes(2);
    expect(state.client.codexContextOptions).toHaveBeenCalledOnce();
  });
  it("stages an attachment and sends only opaque IDs, allowing an attachment-only turn", async () => {
    render(<SessionComposer />);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("添加附件", { selector: "input" }), {
      target: { files: [new File(["abc"], "image.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(screen.queryByText("100%")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(state.control).toHaveBeenCalledWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        { attachmentIds: ["opaque-id"] },
      ),
    );
    expect(JSON.stringify(vi.mocked(state.control).mock.calls)).not.toContain("image.png");
    await waitFor(() => expect(screen.queryByText("image.png")).not.toBeInTheDocument());
  });
  it("blocks submission while uploading and aborts transfers on unmount", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(state.client.uploadAttachment).mockImplementation(
      (_id, _file, progress, nextSignal) => {
        signal = nextSignal;
        progress(50);
        return new Promise(() => {});
      },
    );
    const view = render(<SessionComposer />);
    fireEvent.change(screen.getByLabelText("添加附件", { selector: "input" }), {
      target: { files: [new File(["abc"], "image.png")] },
    });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(await screen.findByRole("progressbar", { name: "上传中" })).toHaveAttribute(
      "aria-valuenow",
      "50",
    );
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });
  it("rejects pasted files when the host has not verified attachment support", () => {
    state = { ...state, capabilities: undefined };
    render(<SessionComposer />);
    fireEvent.paste(screen.getByLabelText("发送消息"), {
      clipboardData: { files: [new File(["x"], "file.txt")] },
    });
    expect(state.client.uploadAttachment).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "添加上下文" })).toBeDisabled();
  });

  it("shows host-confirmed settings and context usage only to a full-access browser", async () => {
    state = {
      ...state,
      current: { id: "s", agent: "codex" } as typeof state.current,
      access: {
        ...state.access!,
        device: { ...state.access!.device!, accessMode: "full" },
      },
      live: { ...state.live!, revision: 4 },
      capabilities: {
        ...state.capabilities!,
        features: {
          ...state.capabilities!.features,
          settings: { available: true },
          context: { available: true },
        },
      } as SessionCapabilities,
    };
    vi.mocked(state.client.request).mockImplementation(async (path: string) => {
      if (path.startsWith("managed/settings?"))
        return {
          sessionId: "s",
          available: true,
          revision: 4,
          executionMode: "codex-managed",
          status: "idle",
          current: {
            modelId: "gpt-6-sol",
            effort: "high",
            mode: "default",
            policyId: "workspace",
            serviceTierId: "fast",
          },
          defaults: { modelId: "gpt-6-sol", effort: "medium", serviceTierId: "standard" },
          writable: {
            model: { available: true },
            effort: { available: true },
            mode: { available: true },
            policy: { available: true },
            serviceTier: { available: true },
            restoreDefaults: { available: true },
          },
          options: {
            models: [
              {
                id: "gpt-6-sol",
                name: "GPT-6 Sol",
                efforts: ["medium", "high"],
                serviceTierIds: ["standard", "fast"],
              },
            ],
            policies: [{ id: "workspace", name: "工作区写入" }],
            serviceTiers: [
              { id: "standard", name: "标准" },
              { id: "fast", name: "加速", description: "由主机提供" },
            ],
          },
          usage: { available: true, usedTokens: 50, contextWindow: 100 },
        };
      if (path.startsWith("codex/goals?"))
        return { sessionId: "s", revision: 4, available: false, actions: {} };
      if (path.startsWith("codex/context-options?"))
        return { sessionId: "s", revision: 4, resources: [] };
      return {};
    });
    render(<SessionComposer />);
    const picker = await screen.findByRole("button", { name: /GPT-6 Sol.*Fast/ });
    expect(picker).toHaveTextContent(/^GPT-6 Sol 高$/);
    const usage = screen.getByRole("img", { name: "上下文用量" });
    expect(usage).toHaveAccessibleDescription(expect.stringContaining("50%"));
    expect(usage).toHaveAccessibleDescription(/已使用 50%（剩余 50%）.*50 \/ 100/);
    fireEvent.click(picker);
    expect(await screen.findByRole("heading", { name: /高/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fast 模式" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "恢复默认模型" }));
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledWith("settings", { restoreDefaults: true }),
    );
  });

  it("edits an offered Devin tier against the current revision and shows only reported usage", async () => {
    const available = { available: true };
    const unavailable = { available: false };
    const copy = sessionCopyForSurface("zh-CN", "web");
    const settings: SessionSettings = {
      sessionId: "s",
      revision: 4,
      provider: sessionProviderCapabilities("devin"),
      available: true,
      applicationStatus: "confirmed",
      current: {
        modelId: "opus",
        effort: "high",
        permissionMode: "accept-edits",
        maxContextTokens: 100_000,
      },
      defaults: {},
      writable: {
        model: available,
        effort: available,
        serviceTier: available,
        permissionMode: available,
        restoreDefaults: available,
        mode: unavailable,
        policy: unavailable,
      },
      options: {
        models: [
          {
            id: "opus",
            name: "Claude Opus",
            efforts: ["low", "high"],
            serviceTierIds: ["fast"],
            variants: [
              { id: "opus-low", effort: "low" },
              { id: "opus-high", effort: "high" },
              { id: "opus-high-fast", effort: "high", serviceTierId: "fast" },
            ],
          },
        ],
        serviceTiers: [{ id: "fast", name: "Fast" }],
        permissionModes: [{ id: "accept-edits", name: "Accept edits" }],
        policies: [],
      },
    };
    state.current = { id: "s", agent: "devin" } as typeof state.current;
    state.access!.device!.accessMode = "full";
    state.live = { ...state.live!, sessionId: "s", revision: 4 };
    state.capabilities!.features.settings = available;
    state.client.sessionSettings = vi.fn(async (): Promise<SessionSettings> => settings);
    const view = render(<SessionComposer />);
    const picker = await screen.findByRole("button", { name: /Claude Opus/ });
    const gauge = screen.getByRole("img", { name: copy.contextUsage });
    const user = userEvent.setup();
    await user.hover(gauge);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("模型上下文上限 100,000 Token");
    expect(screen.getByRole("tooltip")).not.toHaveTextContent("%");
    await user.unhover(gauge);
    fireEvent.click(picker);
    expect(picker.querySelector('svg[fill="currentColor"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Fast 模式" }));
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("settings", {
        serviceTierId: "fast",
      }),
    );
    expect(screen.queryByText("设置已由这台电脑确认")).not.toBeInTheDocument();
    vi.mocked(state.client.sessionSettings).mockResolvedValue({
      ...settings,
      revision: 5,
      current: { ...settings.current, serviceTierId: "fast" },
      applicationStatus: "confirmed",
      usage: {
        available: true,
        state: "stale",
        historical: true,
        usedTokens: 25_000,
        contextWindow: 100_000,
      },
    });
    state.live = { ...state.live, revision: 5 };
    view.rerender(<SessionComposer />);
    const fastPicker = await screen.findByRole("button", { name: /Claude Opus.*Fast/ });
    expect(fastPicker).toHaveTextContent(/^Claude Opus 高$/);
    await user.hover(await screen.findByRole("img", { name: copy.contextUsage }));
    expect(screen.queryByText("设置已由这台电脑确认")).not.toBeInTheDocument();
    const usage = await screen.findByRole("tooltip");
    expect(usage).toHaveTextContent("25%");
    expect(usage).not.toHaveTextContent("这是上次模型请求的输入用量。");
    state.access = {
      ...state.access!,
      device: { ...state.access!.device!, advancedControl: false },
    };
    view.rerender(<SessionComposer />);
    expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain("25%");
    expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain("100,000");
  });

  it("sends opaque host resource IDs and never exposes the control to a legacy credential", async () => {
    const fullAccess = {
      ...state.access!,
      device: { ...state.access!.device!, id: "device", send: true, accessMode: "full" as const },
    };
    state = {
      ...state,
      access: fullAccess,
      current: { ...state.current!, workspace_id: "workspace" },
      capabilities: {
        ...state.capabilities!,
        features: {
          ...state.capabilities!.features,
          context: { available: true },
        },
      } as SessionCapabilities,
    };
    vi.mocked(state.client.request).mockImplementation(async (path: string) => {
      if (path.startsWith("managed/settings?")) throw new Error("unavailable");
      if (path.startsWith("codex/goals?")) throw new Error("unavailable");
      if (path.startsWith("codex/context-options?"))
        return {
          sessionId: "s",
          available: true,
          revision: 1,
          resources: [
            {
              id: "opaque-resource-id",
              kind: "file",
              name: "notes.md",
              available: true,
            },
          ],
        };
      return {};
    });
    const view = render(<SessionComposer />);
    fireEvent.click(await screen.findByRole("button", { name: "添加上下文" }));
    fireEvent.click(
      await screen.findByRole("button", { name: composerAddCopy("zh-CN").filesAndFolders }),
    );
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.queryByText("请先输入消息再发送")).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(screen.getByText("请先输入消息再发送")).toBeVisible();
    expect(state.control).not.toHaveBeenCalled();
    state = { ...state, message: "Use these references" };
    view.rerender(<SessionComposer />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(state.control).toHaveBeenCalledWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        {
          attachmentIds: [],
          resourceIds: ["opaque-resource-id"],
          resourceSelections: [expect.any(Symbol)],
        },
      ),
    );
    expect(JSON.stringify(vi.mocked(state.control).mock.calls)).not.toContain("notes.md");

    state = {
      ...state,
      access: { ...fullAccess, device: { ...fullAccess.device!, accessMode: undefined } },
    };
    view.rerender(<SessionComposer />);
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const add = await screen.findByRole("dialog", { name: "添加上下文" });
    expect(
      within(add).queryByRole("button", { name: composerAddCopy("zh-CN").filesAndFolders }),
    ).not.toBeInTheDocument();
  });

  it("disables setting changes when a running executor does not grant settings", async () => {
    state = {
      ...state,
      access: { ...state.access!, device: { ...state.access!.device!, accessMode: "full" } },
      current: { id: "s", agent: "codex", availability: "readable" } as typeof state.current,
      live: { ...state.live!, sessionId: "s", status: "running", revision: 2 },
      capabilities: {
        ...state.capabilities!,
        features: {
          ...state.capabilities!.features,
          "settings-state": { available: true },
          settings: { available: false, reason: "session-busy" },
        },
      } as SessionCapabilities,
    };
    vi.mocked(state.client.request).mockImplementation(async (path: string) => {
      if (path.startsWith("managed/settings?"))
        return {
          sessionId: "s",
          available: true,
          revision: 2,
          executionMode: "codex-managed",
          status: "running",
          current: { modelId: "model" },
          defaults: {},
          writable: {
            model: { available: true },
            mode: { available: false },
            policy: { available: true },
            serviceTier: { available: true },
            effort: { available: true },
            restoreDefaults: { available: true },
          },
          options: {
            models: [{ id: "model", name: "Model", efforts: [] }],
            serviceTiers: [],
            policies: [],
          },
        };
      if (path.startsWith("codex/goals?"))
        return { sessionId: "s", revision: 2, available: false, actions: {} };
      return { sessionId: "s", revision: 2, resources: [] };
    });
    render(<SessionComposer />);
    const trigger = await screen.findByRole("button", { name: /Model/ });
    await act(async () => fireEvent.click(trigger));
    const modelList = within(screen.getByRole("dialog"));
    await act(async () =>
      fireEvent.click(modelList.getByRole("button", { name: "选择模型: Model" })),
    );
    const option = modelList.getByRole("button", { name: "Model" });
    expect(option).toBeDisabled();
    fireEvent.click(option);
    expect(state.runSessionAction).not.toHaveBeenCalled();
  });

  it("uses the durable Codex action path for goal changes", async () => {
    state.current = { id: "s", agent: "codex" } as typeof state.current;
    state = {
      ...state,
      access: { ...state.access!, device: { ...state.access!.device!, accessMode: "full" } },
      live: { ...state.live!, revision: 8 },
      capabilities: {
        ...state.capabilities!,
        features: {
          ...state.capabilities!.features,
          "goal-set": { available: true },
          "goal-pause": { available: true },
          "goal-clear": { available: true },
        },
      } as SessionCapabilities,
    };
    vi.mocked(state.client.request).mockImplementation(async (path: string) => {
      if (path.startsWith("codex/goals?"))
        return {
          sessionId: "s",
          revision: 8,
          available: true,
          goal: { objective: "finish QA", status: "active", tokensUsed: 12, elapsedMs: 2000 },
          actions: {
            set: { available: true },
            pause: { available: true },
            resume: { available: false },
            clear: { available: true },
          },
        };
      if (path.startsWith("codex/context-options?"))
        return { sessionId: "s", revision: 8, resources: [] };
      throw new Error("settings unavailable");
    });
    render(<SessionComposer />);
    fireEvent.click(await screen.findByRole("button", { name: "持续目标" }));
    expect(screen.getByDisplayValue("finish QA")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(state.runSessionAction).toHaveBeenCalledWith("goal-pause", {}));
  });
});
it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
  "keeps Codex operations focused on session management and automatic queues in %s",
  async (locale) => {
    state = {
      ...state,
      locale,
      current: {
        id: "s",
        agent: "codex",
        title: "Codex",
        workspace_id: "w",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
      access: { ...state.access!, experimentalEnabled: true },
      capabilities: {
        sessionId: "s",
        executionMode: "codex-managed",
        status: "idle",
        features: { resume: { available: true }, "queue-start": { available: true } },
      },
      client: Object.assign(state.client, {
        codexQueue: vi.fn().mockResolvedValue({ data: [{ id: "queued", text: "Pending turn" }] }),
        request: vi.fn().mockResolvedValue({ available: true, workspaces: [] }),
      }),
      refresh: vi.fn(),
    };
    const view = render(<SessionTools open ownership={<span>Legacy ownership controls</span>} />);
    await screen.findByText("Pending turn");
    const copy = sessionCopyForSurface(locale, "web");
    const obsoleteResume = {
      "zh-CN": "恢复执行",
      "zh-Hant": "恢復執行",
      "en-US": "Resume execution",
      "ja-JP": "実行を再開",
    }[locale];
    expect(screen.getByRole("heading", { name: copy.queue })).toBeVisible();
    expect(screen.queryByRole("button", { name: copy.queueStart })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: obsoleteResume })).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        /我已处理待审批事项|我已處理待審批事項|我已處理待核准事項|I have handled pending|保留中のリクエストとバックグラウンド/,
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Legacy ownership controls")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(webLayoutCopy[locale].diagnostics));
    expect(screen.queryByText(/codex-managed/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.inspect })).toBeInTheDocument();
    state = {
      ...state,
      capabilities: {
        ...state.capabilities!,
        features: { resume: { available: false }, "queue-start": { available: false } },
      },
    };
    view.rerender(<SessionTools open />);
    expect(
      screen.queryByText(new RegExp(`${obsoleteResume}|${copy.queueStart}`)),
    ).not.toBeInTheDocument();
  },
);

describe("Session delete", () => {
  const copy = sessionCopyForSurface("zh-CN", "web");
  function prepare(features: Record<string, { available: boolean; reason?: string }>) {
    state = {
      ...state,
      current: {
        id: "s",
        agent: "codex",
        title: "Codex",
        workspace_id: "w",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
      access: { ...state.access!, experimentalEnabled: true },
      capabilities: { sessionId: "s", executionMode: "codex-managed", status: "idle", features },
      client: Object.assign(state.client, {
        codexQueue: vi.fn().mockResolvedValue({ data: [] }),
        request: vi.fn().mockResolvedValue({ available: true, workspaces: [] }),
      }),
      refresh: vi.fn(),
    } as ReturnType<typeof useSession>;
  }
  const forkReason = sessionReason("zh-CN", "session-busy", "web").text;
  it.each([
    ["session-busy", forkReason],
    ["codex-owner-busy", copy.deleteOwnerBusy],
  ])("disables unavailable management actions without explanatory titles (%s)", (reason, text) => {
    prepare({
      fork: { available: false, reason: "session-busy" },
      delete: { available: false, reason },
    });
    render(<SessionTools open />);
    const management = within(
      screen.getByRole("region", { name: webLayoutCopy["zh-CN"].management }),
    );
    const fork = management.getByRole("button", { name: copy.fork });
    const remove = management.getByRole("button", { name: copy.delete });
    expect(fork).toBeDisabled();
    expect(fork).not.toHaveAttribute("title");
    expect(remove).toBeDisabled();
    expect(remove).not.toHaveAttribute("title");
    expect(management.queryByText(forkReason)).not.toBeInTheDocument();
    expect(management.queryByText(text)).not.toBeInTheDocument();
  });
  it("offers no delete where the computer reports none", () => {
    prepare({ rename: { available: true } });
    render(<SessionTools open />);
    expect(screen.queryByRole("button", { name: copy.delete })).not.toBeInTheDocument();
  });
  it("offers archive only where the agent archives natively, as Codex does", () => {
    prepare({ archive: { available: true }, delete: { available: true } });
    const view = render(<SessionTools open />);
    expect(screen.getByRole("button", { name: copy.archive })).toBeEnabled();
    // A Claude session reports no archive: AgentKib keeps none of its own.
    state = {
      ...state,
      current: { ...state.current!, agent: "claude-code" },
      capabilities: { ...state.capabilities!, features: { delete: { available: true } } },
    } as ReturnType<typeof useSession>;
    view.rerender(<SessionTools open />);
    expect(screen.queryByRole("button", { name: copy.archive })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.unarchive })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.delete })).toBeEnabled();
  });
});

it("retains Claude's existing ownership content", () => {
  state = {
    ...state,
    current: {
      id: "s",
      agent: "claude-code",
      title: "Claude",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
  };
  render(<SessionTools open ownership={<span>Claude ownership controls</span>} />);
  expect(screen.getByText("Claude ownership controls")).toBeVisible();
});

it("keeps native inspection available while write outcome is unconfirmed", async () => {
  state = {
    ...state,
    current: {
      id: "s",
      agent: "codex",
      title: "Codex",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: { ...state.access!, experimentalEnabled: true },
    online: false,
    controlReady: false,
    capabilities: {
      sessionId: "s",
      executionMode: "codex-managed",
      status: "unknown",
      features: { inspect: { available: true }, rename: { available: true } },
    },
    client: Object.assign(state.client, {
      codexQueue: vi.fn().mockResolvedValue({ data: [] }),
      request: vi.fn().mockResolvedValue({ available: true, workspaces: [] }),
    }),
    refresh: vi.fn(),
  };
  render(<SessionTools />);
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  const inspect = screen.getByRole("button", { name: "检查会话状态" });
  expect(inspect).toBeEnabled();
  expect(screen.getByRole("button", { name: "重命名" })).toBeDisabled();
  fireEvent.click(inspect);
  await waitFor(() =>
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("inspect", {}),
  );
});

it("does not delete a staged attachment while its send outcome is unknown", async () => {
  vi.mocked(state.control).mockResolvedValue(undefined);
  const view = render(<SessionComposer />);
  fireEvent.change(screen.getByLabelText("添加附件", { selector: "input" }), {
    target: { files: [new File(["abc"], "image.png")] },
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  expect(screen.queryByText("100%")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(state.control).toHaveBeenCalled());
  state = { ...state, notice: "uncertain" };
  view.rerender(<SessionComposer />);
  expect(screen.getByRole("button", { name: "移除附件: image.png" })).toBeEnabled();
  expect(state.client.request).not.toHaveBeenCalled();
  state = { ...state, notice: "accepted" };
  view.rerender(<SessionComposer />);
  await waitFor(() => expect(screen.queryByText("image.png")).not.toBeInTheDocument());
  expect(state.client.request).not.toHaveBeenCalled();
});

it("keeps attachments read-only and honors the host's per-item queue grants", async () => {
  state = {
    ...state,
    current: {
      id: "s",
      agent: "codex",
      title: "Codex",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: { ...state.access!, experimentalEnabled: true },
    capabilities: {
      sessionId: "s",
      executionMode: "codex-managed",
      status: "running",
      features: { "queue-update": { available: true }, "queue-delete": { available: true } },
    },
    client: Object.assign(state.client, {
      codexQueue: vi.fn().mockResolvedValue({
        data: [
          { id: "queued", text: "Image description", hasAttachments: true },
          {
            id: "protected",
            text: "Protected turn",
            actions: {
              update: { available: false, reason: "session-busy" },
              delete: { available: false, reason: "session-busy" },
            },
          },
        ],
      }),
      request: vi.fn().mockResolvedValue({ available: true, workspaces: [] }),
    }),
    refresh: vi.fn(),
  };
  render(<SessionTools />);
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  await screen.findByText("Image description");
  const [attachmentEdit, protectedEdit] = screen.getAllByRole("button", { name: "修改" });
  const [attachmentDelete, protectedDelete] = screen.getAllByRole("button", { name: "移除" });
  expect(attachmentEdit).toBeDisabled();
  expect(screen.getByText("含附件的待发消息暂不支持编辑正文，可删除后重新添加。")).toBeVisible();
  expect(attachmentDelete).toBeEnabled();
  expect(protectedEdit).toBeDisabled();
  expect(protectedDelete).toBeDisabled();
  expect(protectedDelete).not.toHaveAttribute("title");
  fireEvent.click(protectedDelete!);
  expect(state.runSessionAction).not.toHaveBeenCalled();
});

it("keeps unavailable queue actions visible and omits protected items from sorting", async () => {
  const copy = sessionCopyForSurface("zh-CN", "web");
  state = {
    ...state,
    current: {
      id: "s",
      agent: "codex",
      title: "Codex",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: { ...state.access!, experimentalEnabled: true },
    capabilities: {
      sessionId: "s",
      executionMode: "codex-managed",
      status: "idle",
      features: {
        "queue-reorder": { available: true },
        "queue-steer": { available: true },
      },
    },
    client: Object.assign(state.client, {
      codexQueue: vi.fn().mockResolvedValue({
        data: [
          { id: "first", text: "First queued turn" },
          {
            id: "protected",
            status: "pending",
            text: "Waiting for the owner",
            actions: { reorder: { available: false } },
          },
          { id: "second", text: "Second queued turn" },
        ],
      }),
      request: vi.fn().mockResolvedValue({ available: true, workspaces: [] }),
    }),
    refresh: vi.fn(),
  };
  render(<SessionTools open />);
  const queue = within(await screen.findByRole("region", { name: copy.queue }));
  await queue.findByText("Second queued turn");
  const [first, protectedItem, second] = queue.getAllByRole("button", { name: copy.queueUp });
  expect(first).toBeDisabled();
  expect(protectedItem).toBeDisabled();
  expect(second).toBeEnabled();
  expect(queue.getAllByRole("button", { name: copy.queueSteerItem })[0]).toBeDisabled();
  expect(queue.getByRole("button", { name: "暂停队列" })).toBeDisabled();
  fireEvent.click(second!);
  expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-reorder", {
    queuedSubmissionIds: ["second", "first"],
  });
});

it.each(["same-origin", "lan-http"] as const)(
  "labels a message waiting for ChatGPT and keeps removal available over %s",
  async (transport) => {
    const lan = transport === "lan-http";
    const reason = "codex-waiting-for-owner";
    const initialRead = deferred<SessionQueue>();
    const refreshRead = deferred<SessionQueue>();
    const deleteAction = deferred<Awaited<ReturnType<typeof state.runSessionAction>>>();
    vi.mocked(state.runSessionAction).mockReturnValueOnce(deleteAction.promise);
    state = {
      ...state,
      current: {
        id: "s",
        agent: "codex",
        title: "Codex",
        workspace_id: "w",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
      access: {
        ...state.access!,
        experimentalEnabled: true,
        device: { ...state.access!.device!, send: true, advancedControl: !lan },
      },
      capabilities: {
        sessionId: "s",
        executionMode: "codex-managed",
        status: "idle",
        features: {
          "queue-list": { available: true },
          "queue-update": { available: true },
          "queue-delete": { available: true },
        },
      },
      client: Object.assign(state.client, {
        connection: lan
          ? { type: transport, origin: "http://192.168.1.20:1422" }
          : { type: transport },
        codexQueue: vi
          .fn()
          .mockReturnValueOnce(initialRead.promise)
          .mockReturnValueOnce(refreshRead.promise),
      }),
      refresh: vi.fn(),
    };
    render(<SessionTools open />);
    await act(async () =>
      initialRead.resolve({
        sessionId: "s",
        data: [
          {
            id: "waiting",
            text: "Next message",
            status: "pending",
            reason,
            actions: { update: { available: false, reason }, delete: { available: true } },
          },
        ],
      }),
    );
    const waiting = screen.getByText("等待 ChatGPT 放开会话");
    expect(waiting).toHaveAttribute("role", "status");
    expect(screen.getByText("Next message")).toBeVisible();
    expect(screen.getByRole("button", { name: "修改" })).toBeDisabled();
    const remove = screen.getByRole("button", { name: "移除" });
    expect(remove).toBeEnabled();
    await act(async () => {
      fireEvent.click(remove);
      deleteAction.resolve({ accepted: true });
    });
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
      queuedSubmissionId: "waiting",
    });
    expect(vi.mocked(state.client.codexQueue)).toHaveBeenCalledTimes(2);
    await act(async () => refreshRead.resolve({ sessionId: "s", data: [] }));
    expect(screen.queryByText("Next message")).not.toBeInTheDocument();
    expect(screen.queryByText("队列为空")).not.toBeInTheDocument();
    const partial = screen.queryByText("暂时无法查看完整队列。");
    if (lan) expect(partial).not.toBeInTheDocument();
    else expect(partial).toBeVisible();
  },
);

it("drains a queue invalidation received while an older queue read is pending", async () => {
  let finish!: (value: { sessionId: string; data: { id: string; text: string }[] }) => void;
  const codexQueue = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ sessionId: "s", data: [{ id: "new", text: "Current queue" }] });
  state = {
    ...state,
    current: {
      id: "s",
      agent: "codex",
      title: "Codex",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: { ...state.access!, experimentalEnabled: true },
    client: Object.assign(state.client, { codexQueue }),
    refresh: vi.fn(),
  };
  render(<SessionTools open />);
  expect(codexQueue).toHaveBeenCalledOnce();
  await act(async () => {
    publishSessionInvalidation(state.client, "s", ["queue"]);
    finish({ sessionId: "s", data: [{ id: "old", text: "Outdated queue" }] });
  });
  expect(await screen.findByText("Current queue")).toBeVisible();
  expect(screen.queryByText("Outdated queue")).not.toBeInTheDocument();
  expect(codexQueue).toHaveBeenCalledTimes(2);
});

it.each(["queue-first", "title-first"])(
  "retains the manageable queue when another client renames the session (%s)",
  async (order) => {
    const queue = { sessionId: "s", data: [{ id: "queued", text: "Pending message" }] };
    let finish!: (value: typeof queue) => void;
    const codexQueue = vi
      .fn()
      .mockResolvedValueOnce(queue)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(queue);
    state = {
      ...state,
      current: {
        id: "s",
        agent: "codex",
        title: "Original conversation",
        workspace_id: "w",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
      access: { ...state.access!, experimentalEnabled: true },
      capabilities: {
        sessionId: "s",
        executionMode: "codex-managed",
        status: "idle",
        features: { "queue-update": { available: true }, "queue-delete": { available: true } },
      },
      client: Object.assign(state.client, { codexQueue }),
      refresh: vi.fn(),
    };
    const view = render(<SessionTools open />);
    await screen.findByText("Pending message");
    // The remote rename invalidates both reads, which can finish in either order.
    act(() => publishSessionInvalidation(state.client, "s", ["queue", "catalog"]));
    const rename = () => {
      state = { ...state, current: { ...state.current!, title: "Renamed conversation" } };
      view.rerender(<SessionTools open />);
    };
    if (order === "title-first") rename();
    await act(async () =>
      finish({ ...queue, data: [{ id: "queued", text: "Updated pending message" }] }),
    );
    if (order === "queue-first") rename();

    expect(screen.getByDisplayValue("Renamed conversation")).toBeVisible();
    expect(screen.getByText("Updated pending message")).toBeVisible();
    expect(screen.getByRole("button", { name: "修改" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "移除" })).toBeEnabled();
    expect(codexQueue).toHaveBeenCalledTimes(2);
    expect(state.client.request).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() =>
      expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
        queuedSubmissionId: "queued",
      }),
    );
  },
);

it("clears the previous queue on session change and ignores its pending response", async () => {
  const oldQueue = { sessionId: "s", data: [{ id: "old", text: "Previous session message" }] };
  let finishOld!: (value: typeof oldQueue) => void;
  let finishNew!: (value: typeof oldQueue) => void;
  const codexQueue = vi
    .fn()
    .mockResolvedValueOnce(oldQueue)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishNew = resolve;
        }),
    );
  state = {
    ...state,
    current: {
      id: "s",
      agent: "codex",
      title: "Original conversation",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: { ...state.access!, experimentalEnabled: true },
    client: Object.assign(state.client, { codexQueue }),
    refresh: vi.fn(),
  };
  const view = render(<SessionTools open />);
  await screen.findByText("Previous session message");
  act(() => publishSessionInvalidation(state.client, "s", ["queue"]));
  state = {
    ...state,
    selected: "next",
    current: { ...state.current!, id: "next" },
  };
  view.rerender(<SessionTools open />);
  expect(screen.queryByText("Previous session message")).not.toBeInTheDocument();
  expect(codexQueue).toHaveBeenCalledTimes(2);
  state = { ...state, capabilities: { ...state.capabilities!, sessionId: "next" } };
  view.rerender(<SessionTools open />);
  expect(codexQueue).toHaveBeenLastCalledWith("next", expect.any(AbortSignal));

  await act(async () => finishOld(oldQueue));
  expect(screen.queryByText("Previous session message")).not.toBeInTheDocument();
  await act(async () =>
    finishNew({ sessionId: "next", data: [{ id: "new", text: "New session message" }] }),
  );
  expect(screen.getByText("New session message")).toBeVisible();
  expect(screen.queryByText("Previous session message")).not.toBeInTheDocument();
  act(() => publishSessionInvalidation(state.client, "s", ["queue"]));
  expect(codexQueue).toHaveBeenCalledTimes(3);
});

it("hides the standalone Pause queue button in SessionTools when stop-pauses-queue is available", async () => {
  const copy = sessionCopyForSurface("zh-CN", "web");
  const queueData = {
    sessionId: "s",
    paused: false,
    requiresResume: false,
    data: [{ id: "q-1", status: "pending", text: "Queued turn" }],
  };
  let resolveQueue!: (value: typeof queueData) => void;
  const sessionQueue = vi.fn().mockImplementation(
    () =>
      new Promise<typeof queueData>((resolve) => {
        resolveQueue = resolve;
      }),
  );
  state = {
    ...state,
    current: {
      id: "s",
      agent: "claude-code",
      title: "Claude managed",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: {
      ...state.access!,
      status: "approved",
      experimentalEnabled: true,
      device: {
        ...state.access!.device!,
        id: "device",
        accessMode: "full",
        advancedControl: true,
        send: true,
      },
    },
    capabilities: {
      ...state.capabilities!,
      sessionId: "s",
      features: {
        ...state.capabilities!.features,
        "queue-list": { available: true },
        "queue-pause": { available: true },
        "queue-resume": { available: false },
        "stop-pauses-queue": { available: true },
      },
    } as typeof state.capabilities,
    client: Object.assign(state.client, { sessionQueue }),
    refresh: vi.fn(),
  };
  render(<SessionTools open />);
  await act(async () => {
    resolveQueue(queueData);
    await Promise.resolve();
  });
  const queue = within(screen.getByRole("region", { name: copy.queue }));
  expect(queue.getByText("Queued turn")).toBeVisible();
  expect(queue.queryByRole("button", { name: "暂停队列" })).not.toBeInTheDocument();
});

it("omits whole-queue Resume from SessionTools on B1 hosts for both managed and operations queues", async () => {
  const copy = sessionCopyForSurface("zh-CN", "web");
  const pausedData = {
    sessionId: "s",
    paused: true,
    requiresResume: true,
    data: [{ id: "q-1", status: "pending", text: "Paused queued turn" }],
  };
  let resolveQueue!: (value: typeof pausedData) => void;
  const queuePromise = new Promise<typeof pausedData>((resolve) => {
    resolveQueue = resolve;
  });
  const sessionQueue = vi.fn().mockReturnValue(queuePromise);

  // 1. Managed Claude with B1: SessionTools matches executionMode ("claude-managed") and offers NO queue Resume/Pause button.
  state = {
    ...state,
    current: {
      id: "s",
      agent: "claude-code",
      title: "Claude managed",
      workspace_id: "w",
      archived: false,
      sidechain: false,
      availability: "readable",
    },
    access: {
      ...state.access!,
      status: "approved",
      experimentalEnabled: true,
      device: {
        ...state.access!.device!,
        id: "device",
        accessMode: "full",
        advancedControl: true,
        send: true,
      },
    },
    live: {
      ...state.live!,
      sessionId: "s",
      executionMode: "claude-managed",
      status: "idle",
      schedule: { paused: true, reason: "cancelled", revision: 3 },
    },
    capabilities: {
      ...state.capabilities!,
      sessionId: "s",
      features: {
        ...state.capabilities!.features,
        "queue-list": { available: true },
        "queue-pause": { available: true },
        "queue-resume": { available: true },
        "stop-pauses-queue": { available: true },
      },
    } as typeof state.capabilities,
    client: Object.assign(state.client, { sessionQueue }),
    refresh: vi.fn(),
  };
  const view = render(<SessionTools open />);
  expect(screen.queryByRole("region", { name: copy.queue })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "暂停队列" })).not.toBeInTheDocument();

  // 2. Even if executionMode is absent/operations on a B1 host, SessionTools hides the standalone Resume button.
  state = {
    ...state,
    live: {
      ...state.live!,
      sessionId: "s",
      executionMode: undefined,
      status: "idle",
      schedule: { paused: true, reason: "cancelled", revision: 3 },
    },
  };
  view.rerender(<SessionTools open />);
  await act(async () => {
    resolveQueue(pausedData);
    await queuePromise;
  });
  const queue = within(screen.getByRole("region", { name: copy.queue }));
  expect(queue.getByText("Paused queued turn")).toBeVisible();
  expect(queue.getByText("排队已暂停")).toBeVisible();
  expect(queue.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
  expect(queue.queryByRole("button", { name: "暂停队列" })).not.toBeInTheDocument();
});
