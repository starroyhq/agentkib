// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";
import { projectSettings } from "../../../../../../electron/main/web/session-projection";
import { SessionComposerControls } from "@agentkib/session-ui";
import { SessionReader } from "./desktop-session-reader";
import type { SessionController } from "../../desktop-session-controller";
const capturedInput = expect.objectContaining({ continuationInput: expect.any(Object) });
const state = vi.hoisted(() => ({ session: {} as SessionController, control: vi.fn() }));
vi.mock("../../desktop-session-context", () => ({
  useSession: () => {
    const [message, setMessage] = useState("first line");
    return { ...state.session, message, setMessage };
  },
}));
vi.mock("./desktop-session-operations", () => ({ DesktopSessionOperations: () => null }));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  useSessionPanels: () => null,
  SessionTranscript: () => null,
}));
vi.mock("../../context-usage", () => ({ ContextUsageGauge: () => null }));
beforeEach(() => {
  state.control.mockReset().mockResolvedValue(true);
  state.session = {
    selected: "s",
    current: { id: "s", agent: "antigravity", workspace_id: "workspace" },
    client: {},
    locale: "en-US",
    online: true,
    controlReady: true,
    canSend: true,
    busy: false,
    scroll: { current: null },
    t: { message: "Message", send: "Send", stop: "Stop" },
    control: state.control,
    page: { events: [], warnings: [] },
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      bootId: "host",
      device: { id: "desktop", send: true },
    },
    live: { sessionId: "s", status: "idle", approvals: [], questions: [] },
    capabilities: { sessionId: "s", status: "idle", features: { send: { available: true } } },
  } as unknown as SessionController;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
describe("Antigravity composer shortcuts", () => {
  it("replaces the editor for a host-confirmed read-only session without guessing its source", () => {
    state.session = {
      ...state.session,
      live: { ...state.session.live!, status: "unsupported", reason: "session-read-only" },
    };
    render(<SessionReader />);
    expect(screen.getByText("View only")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByText(/Antigravity app/)).toBeNull();
  });

  it("keeps shallow direct send while fencing queue, steer, stop, and attachments", () => {
    state.session = {
      ...state.session,
      capabilities: {
        sessionId: "s",
        supportTier: "shallow",
        status: "idle",
        executionMode: "acp-managed",
        features: {
          send: { available: true },
          stop: { available: false, reason: "shallow-support-operation-disabled" },
          attachments: { available: false, reason: "shallow-support-operation-disabled" },
          "queue-add": { available: false, reason: "shallow-support-operation-disabled" },
          steer: { available: false, reason: "shallow-support-operation-disabled" },
        },
      } as SessionController["capabilities"],
    };
    render(<SessionReader />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add context|添加上下文/ })).toBeDisabled();
    expect(screen.queryByText("shallow-support-operation-disabled")).toBeNull();
  });

  it("keeps a shallow fenced draft visible, disabled, and copyable", () => {
    state.session = {
      ...state.session,
      live: { ...state.session.live!, status: "unsupported", reason: "session-read-only" },
      capabilities: {
        sessionId: "s",
        supportTier: "shallow",
        status: "unsupported",
        executionMode: "acp-managed",
        features: { send: { available: false, reason: "session-read-only" } },
      } as SessionController["capabilities"],
    };
    render(<SessionReader />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("first line");
    expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
    expect(screen.getAllByText("Draft saved").length).toBeGreaterThan(0);
  });

  it("copies a shallow draft through the production Copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    state.session = {
      ...state.session,
      live: { ...state.session.live!, status: "unsupported", reason: "session-read-only" },
      capabilities: {
        sessionId: "s",
        supportTier: "shallow",
        status: "unsupported",
        executionMode: "acp-managed",
        features: { send: { available: false, reason: "session-read-only" } },
      } as SessionController["capabilities"],
    };
    render(<SessionReader />);
    fireEvent.click(screen.getAllByRole("button", { name: "Draft saved" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("first line");
  });

  it("keeps a pending shallow draft visible and copyable while disabling the composer", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    state.session = {
      ...state.session,
      capabilities: undefined,
      capabilitiesLoading: true,
    };
    render(<SessionReader />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
    expect(screen.getAllByText("Draft saved").length).toBeGreaterThan(0);
    expect(screen.getByText("State unverified")).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "Draft saved" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("first line");
  });

  it.each([
    ["session-open-elsewhere", "Can't verify session state · Not sent"],
    ["writer-ownership-unverified", "Can’t verify write ownership"],
  ] as const)("keeps a verified zero-write refusal (%s) in Slot B", (reason, copy) => {
    state.session = {
      ...state.session,
      notice: "notDispatched",
      noticeSource: "send",
      noticeReason: reason,
    };
    render(<SessionReader />);
    const notice = screen.getByText(copy);
    expect(notice.closest('[data-session-status-slot="B"]')).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("first line");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.submit(screen.getByRole("textbox", { name: "Message" }).closest("form")!);
    expect(state.control).not.toHaveBeenCalled();
  });

  it("shows the short outcome notice without a resend offer or a Slot B entry", () => {
    state.session = {
      ...state.session,
      notice: "uncertain",
      noticeSource: "send",
      live: {
        ...state.session.live!,
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
      },
    };
    render(<SessionReader onContinueInNewSession={vi.fn()} />);
    const notice = screen.getByText("Send outcome unconfirmed · Won't retry");
    expect(notice.closest('[data-session-status-slot="B"]')).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /new session/i })).toBeNull();
  });

  it("withholds the draft transfer while a send receipt is still being checked", () => {
    state.session = {
      ...state.session,
      notice: "notDispatched",
      noticeSource: "send",
      noticeReason: "session-open-elsewhere",
      selectedOutcomes: [{ sessionId: "s", kind: "send", requestId: "earlier" }],
      canContinueOutcome: () => false,
    };
    render(<SessionReader onContinueInNewSession={vi.fn()} />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("first line");
    expect(screen.queryByRole("button", { name: /new session/i })).toBeNull();
    expect(screen.queryByText(/Not sent/)).toBeNull();
  });

  it.each(
    (
      [
        ["zh-CN", "上次结果待核。请先查看原会话记录。人工恢复尚未开放。"],
        ["zh-Hant", "上次結果尚待確認。請先查看原對話記錄。暫不提供手動復原。"],
        [
          "ja-JP",
          "前回の結果は未確認です。元の会話履歴を確認してください。手動での再開はできません。",
        ],
        [
          "en-US",
          "Previous result unconfirmed. Check the original conversation. Manual recovery is unavailable.",
        ],
      ] as const
    ).flatMap(([locale, label]) => [false, true].map((backlog) => ({ locale, label, backlog }))),
  )(
    "explains the quota hold in $locale with backlog=$backlog",
    async ({ locale, label, backlog }) => {
      const sessionQueue = vi.fn().mockResolvedValue({
        sessionId: "s",
        data: backlog ? [{ id: "queued", status: "pending", text: "Preserved draft" }] : [],
      });
      const heldLive = {
        ...state.session.live!,
        reason: "antigravity-usage-limited",
        sendEnabled: false,
        explicitNewIntentAvailable: false,
        usageLimit: {
          agent: "antigravity",
          kind: "quota",
          scope: null,
          resetsAt: null,
          continueAt: null,
          manual: "reset-unknown",
          message: "Antigravity reported a usage limit.",
          autoContinues: 0,
        },
      } satisfies NonNullable<SessionController["live"]> & { explicitNewIntentAvailable: false };
      state.session = {
        ...state.session,
        locale,
        client: { sessionQueue } as unknown as SessionController["client"],
        canSend: false,
        access: {
          ...state.session.access!,
          device: { ...state.session.access!.device!, advancedControl: true },
        },
        live: heldLive,
        capabilities: {
          ...state.session.capabilities!,
          executionMode: "acp-managed",
          features: {
            send: { available: false, reason: "antigravity-usage-limited" },
            "queue-list": { available: true },
            "queue-add": { available: true },
          },
        },
      };
      render(<SessionReader onContinueInNewSession={vi.fn()} />);
      await waitFor(() =>
        expect(sessionQueue).toHaveBeenCalledWith("s", "antigravity", expect.any(AbortSignal)),
      );
      if (backlog) expect(await screen.findByText("Preserved draft")).toBeVisible();
      else expect(screen.queryByText("Preserved draft")).toBeNull();
      const notice = screen.getByText(label);
      const slot = notice.closest('[data-session-status-slot="B"]');
      expect(slot).not.toBeNull();
      expect(notice).toBeVisible();
      expect(slot?.querySelector("button")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("first line");
    },
  );

  it("shows the manual recovery limit for a legacy live reason and clears it on writable state", () => {
    const writable = state.session;
    state.session = {
      ...writable,
      canSend: false,
      live: { ...writable.live!, reason: "antigravity-usage-limited", sendEnabled: false },
      capabilities: {
        ...writable.capabilities!,
        features: { send: { available: false, reason: "antigravity-usage-limited" } },
      },
    };
    const { rerender } = render(<SessionReader />);
    const label =
      "Previous result unconfirmed. Check the original conversation. Manual recovery is unavailable.";
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    state.session = writable;
    rerender(<SessionReader />);
    expect(screen.queryByText(label)).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("keeps an older usage failure out of a statically blocked composer", () => {
    state.session.live = {
      ...state.session.live!,
      status: "unsupported",
      reason: "control-outcome-unconfirmed",
      feedback: [{ code: "antigravity-usage-limited" }],
    } as SessionController["live"];
    render(<SessionReader />);
    expect(
      screen.getByText("Can't confirm the last task stopped · Paused in this session"),
    ).toBeVisible();
    expect(screen.queryByText(/Manual recovery is unavailable/)).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  });

  it("disables the composer while keeping the draft and its send control visible", async () => {
    state.session = {
      ...state.session,
      access: {
        ...state.session.access!,
        disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
      },
      live: { ...state.session.live!, reason: "antigravity-acp-disabled" },
    };
    render(<SessionReader />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveValue("first line");
    expect(input).toBeDisabled();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeVisible();
    expect(send).toBeDisabled();
    expect(screen.queryByText("antigravity-acp-disabled")).toBeNull();
    await act(async () => {
      fireEvent.click(send);
      fireEvent.submit(input.closest("form")!);
    });
    expect(state.control).not.toHaveBeenCalled();
  });

  it("queues from the primary action and restores Stop when the draft clears", async () => {
    const runSessionAction = vi.fn().mockResolvedValue({ queuedSubmission: { id: "queued" } });
    const sessionQueue = vi.fn().mockResolvedValue({ sessionId: "s", data: [] });
    state.session = {
      ...state.session,
      runSessionAction,
      client: { sessionQueue },
      canSend: false,
      canStop: true,
      live: { ...state.session.live!, status: "running" },
      access: {
        ...state.session.access!,
        device: { ...state.session.access!.device!, advancedControl: true },
      },
      capabilities: {
        sessionId: "s",
        features: {
          send: { available: true },
          "queue-list": { available: true },
          "queue-add": { available: true },
        },
      },
    } as unknown as SessionController;
    render(<SessionReader />);
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    const queue = await screen.findByRole("button", { name: "Queue for automatic execution" });
    expect(queue).toBeEnabled();
    await act(async () => {
      fireEvent.click(queue);
    });
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith(
      "queue-add",
      { text: "first line" },
      capturedInput,
    );
    expect(state.control).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(sessionQueue).toHaveBeenCalledWith("s", "antigravity", expect.any(AbortSignal));
  });

  it("appends both the queue shortcut and ordinary Enter to a paused queue while idle", async () => {
    const runSessionAction = vi.fn().mockResolvedValue({ queuedSubmission: { id: "queued" } });
    const sessionQueue = vi.fn().mockResolvedValue({ sessionId: "s", paused: true, data: [] });
    state.session = {
      ...state.session,
      runSessionAction,
      client: { sessionQueue },
      access: {
        ...state.session.access!,
        device: { ...state.session.access!.device!, advancedControl: true },
      },
      capabilities: {
        sessionId: "s",
        features: {
          send: { available: true },
          "queue-list": { available: true },
          "queue-add": { available: true },
        },
      },
    } as unknown as SessionController;
    render(<SessionReader />);
    await screen.findByRole("button", { name: "Add to paused queue" });
    const input = screen.getByRole("textbox", { name: "Message" });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    });
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith(
      "queue-add",
      { text: "first line" },
      capturedInput,
    );
    expect(state.control).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "second line" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(runSessionAction.mock.calls).toEqual([
      ["queue-add", { text: "first line" }, capturedInput],
      ["queue-add", { text: "second line" }, capturedInput],
    ]);
    expect(state.control).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
  });

  it("sends with desktop Enter and keeps Shift+Enter and IME input as text", async () => {
    render(<SessionReader />);
    const input = screen.getByRole("textbox", { name: "Message" });
    for (const extra of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }])
      expect(fireEvent.keyDown(input, { key: "Enter", ...extra })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    fireEvent.compositionEnd(input);
    expect(state.control).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    await act(async () => {});
    expect(state.control).toHaveBeenCalledOnce();
    expect(state.control.mock.calls[0]?.[0]).toBe("send");
  });
  it("keeps coarse-pointer Enter as a newline and uses the send button", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    render(<SessionReader />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(state.control).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "first line\nsecond line" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {});
    expect(state.control).toHaveBeenCalledOnce();
    expect(state.control.mock.calls[0]?.[0]).toBe("send");
  });
  it("keeps submission locks scoped to the selected session", async () => {
    let finishFirst!: (value: boolean) => void;
    let finishSecond!: (value: boolean) => void;
    state.control
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          finishFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          finishSecond = resolve;
        }),
      );
    const view = render(<SessionReader />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
    state.session = {
      ...state.session,
      selected: "second",
      current: { ...state.session.current!, id: "second" },
      live: { ...state.session.live!, sessionId: "second" },
      capabilities: { ...state.session.capabilities!, sessionId: "second" },
    };
    view.rerender(<SessionReader />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
    expect(state.control).toHaveBeenCalledTimes(2);
    await act(async () => finishFirst(true));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
    expect(state.control).toHaveBeenCalledTimes(2);
    await act(async () => finishSecond(true));
  });
  it.each([
    { online: false },
    { canSend: false },
    { busy: true },
    {
      live: {
        sessionId: "s",
        status: "idle",
        activity: "compacting",
        approvals: [],
        questions: [],
      },
    },
  ])("preserves the existing send gate %j", (override) => {
    state.session = { ...state.session, ...override } as SessionController;
    render(<SessionReader />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
    expect(state.control).not.toHaveBeenCalled();
  });
});

it.each(["success", "failure"])(
  "reads settings once per observation for a projected catalog row (%s)",
  async (result) => {
    const response = {
      sessionId: "s",
      ...projectSettings(
        {
          revision: 4,
          available: true,
          executionMode: "acp-managed",
          current: { model: "a" },
          defaults: {},
          models: [{ id: "a", name: "Alpha", efforts: [] }],
          applicationStatus: "confirmed",
        },
        undefined,
        true,
      ),
    };
    const first = deferred<typeof response>();
    const second = deferred<typeof response>();
    const sessionSettings = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValue(deferred<typeof response>().promise);
    const finish = (read: typeof first) =>
      act(async () => {
        if (result === "failure") read.reject(new Error("unavailable"));
        else read.resolve(response);
      });
    const session = {
      ...state.session,
      current: { ...state.session.current, projectAgent: { lead: true, worker: true } },
      client: { sessionSettings },
      settingsObservation: 2,
      capabilities: {
        sessionId: "s",
        features: { send: { available: true }, "settings-state": { available: true } },
      },
      access: {
        ...state.session.access,
        bootId: "boot",
        device: {
          id: "desktop-local",
          accessMode: "full",
          advancedControl: true,
          settings: true,
          send: true,
        },
      },
      live: {
        ...state.session.live,
        revision: 4,
        runtimeBootId: "boot",
        executionMode: "acp-managed",
        sendEnabled: true,
      },
    } as unknown as SessionController;
    const props = {
      resources: [],
      setResources: vi.fn(),
      openPhoneFiles: vi.fn(),
      disabled: false,
    };
    const view = render(<SessionComposerControls session={session} {...props} />);
    await act(async () => {});
    expect(sessionSettings).toHaveBeenCalledTimes(1);
    await finish(first);
    expect(sessionSettings).toHaveBeenCalledTimes(1);
    view.rerender(
      <SessionComposerControls
        session={{
          ...session,
          settingsObservation: 3,
          live: result === "success" ? { ...session.live!, revision: 5 } : session.live,
        }}
        {...props}
      />,
    );
    await act(async () => {});
    expect(sessionSettings).toHaveBeenCalledTimes(2);
    await finish(second);
    expect(sessionSettings).toHaveBeenCalledTimes(2);
  },
);
