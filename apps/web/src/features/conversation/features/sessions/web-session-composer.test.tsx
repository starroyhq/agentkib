// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { SESSION_MESSAGE_LIMITS, sessionMessageLimit } from "@agentkib/web-client";
import { useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/features/conversation/web-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PreferencesDialog,
  SendWhileRunningProvider,
  composerSendStateCopy,
  type SendWhileRunning,
} from "@agentkib/session-ui";
import { dictionaries } from "@/features/conversation/i18n";
import { SessionComposer } from "@/features/conversation/web-session-composer";
import { sessionCopy, sessionReason } from "../../session-copy";
import type { SessionResource } from "@agentkib/web-client";
import type { SessionController } from "../../web-session-controller";

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
  control: vi.fn(),
  runSessionAction: vi.fn(),
  navigate: vi.fn(),
  upload: vi.fn(),
  resumeCommand: vi.fn(),
}));
vi.mock("../../web-session-navigation", () => ({ useSessionNavigate: () => doubles.navigate }));
vi.mock("../../web-session-context", () => ({
  useSession: () => {
    const [message, setMessage] = useState("");
    return { ...doubles.session, message, setMessage } as SessionController;
  },
}));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  useSessionPanels: () => null,
  SessionContextUsageGauge: () => null,
  SessionComposerControls: ({
    action,
    setResources,
  }: {
    action: ReactNode;
    setResources: (resources: SessionResource[]) => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() =>
          setResources([{ id: "file", kind: "file", name: "README", available: true }])
        }
      >
        Reference file
      </button>
      {action}
    </>
  ),
}));

function renderComposer(message = "Draft message", mode?: SendWhileRunning) {
  const source = mode
    ? {
        sendWhileRunningPreference: async () => ({ preference: mode }),
        onSendWhileRunningChanged: () => () => {},
      }
    : undefined;
  const view = render(
    source ? (
      <SendWhileRunningProvider source={source}>
        <SessionComposer />
      </SendWhileRunningProvider>
    ) : (
      <SessionComposer />
    ),
  );
  const input = screen.getByRole("textbox", { name: doubles.session.t?.message ?? "Message" });
  fireEvent.change(input, { target: { value: message } });
  return { ...view, input, form: input.closest("form")! };
}

const followUpStorageKey = "agentkib.send-while-running";

describe("composer sending shortcuts", () => {
  beforeEach(() => {
    localStorage.removeItem(followUpStorageKey);
    vi.resetAllMocks();
    doubles.control.mockResolvedValue(true);
    doubles.resumeCommand.mockResolvedValue({
      available: true,
      command: "CODEX_HOME='/host/codex' codex resume '00000000-0000-4000-8000-000000000001'",
      shell: "posix",
      runOn: "host",
    });
    doubles.runSessionAction.mockResolvedValue({ accepted: true });
    doubles.session = {
      selected: "session",
      current: { id: "session", agent: "codex" } as SessionController["current"],
      locale: "en-US",
      t: { message: "Message", send: "Send", stop: "Stop" } as SessionController["t"],
      online: true,
      busy: false,
      controlReady: true,
      canSend: true,
      canStop: false,
      live: {
        sessionId: "session",
        revision: 1,
        sendEnabled: true,
        status: "idle",
        approvals: [],
        questions: [],
      } as SessionController["live"],
      access: {
        protocolVersion: 2,
        experimentalEnabled: true,
        device: { send: true, attachments: true },
      } as SessionController["access"],
      capabilities: {
        sessionId: "session",
        features: {
          attachments: { available: true },
          steer: { available: true },
          "queue-add": { available: true },
        },
      } as SessionController["capabilities"],
      control: doubles.control,
      runSessionAction: doubles.runSessionAction,
      client: {
        uploadAttachment: doubles.upload,
        codexResumeCommand: doubles.resumeCommand,
        claudeResumeCommand: doubles.resumeCommand,
        request: vi.fn(),
      } as unknown as SessionController["client"],
    };
  });

  it("keeps the paired composer from giving a blocked draft its own status row", () => {
    doubles.session.sendAdmissionPhase = "workspace";
    doubles.session.canSend = false;
    const { form, input } = renderComposer("");
    const statusRow = () => form.querySelector('[data-slot="composer-send-state"]');
    expect(statusRow()).toBeNull();

    fireEvent.change(input, { target: { value: "保留的草稿" } });
    expect(form).toHaveAttribute("data-send-substate", "workspace");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(form.querySelector('[data-slot="composer-primary-action-shell"]')).toHaveAttribute(
      "title",
      composerSendStateCopy["en-US"].blockedWorkspace,
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("保留的草稿");
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(statusRow()).toBeNull();

    fireEvent.change(input, { target: { value: "" } });
    expect(statusRow()).toBeNull();
  });

  it("keeps shallow direct send while fencing queue, steer, stop, and attachments", () => {
    doubles.session = {
      ...doubles.session,
      current: { id: "session", agent: "antigravity" } as SessionController["current"],
      canStop: true,
      capabilities: {
        sessionId: "session",
        supportTier: "shallow",
        executionMode: "acp-managed",
        status: "idle",
        features: {
          send: { available: true },
          stop: { available: false },
          attachments: { available: false },
          "queue-add": { available: false },
          steer: { available: false },
        },
      } as SessionController["capabilities"],
    };
    renderComposer("Draft");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Queue|steer/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: sessionCopy["en-US"].addContext })).toBeDisabled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });

  function shallowRunningFixture() {
    doubles.session = {
      ...doubles.session,
      current: { id: "session", agent: "antigravity" } as SessionController["current"],
      canSend: false,
      canStop: true,
      access: {
        ...doubles.session.access!,
        device: { ...doubles.session.access?.device, advancedControl: true },
      } as SessionController["access"],
      live: {
        ...doubles.session.live!,
        status: "running",
        sendEnabled: false,
        turnId: "turn",
        executionLocation: "agentkib",
      },
      capabilities: {
        sessionId: "session",
        supportTier: "shallow",
        executionMode: "acp-managed",
        status: "running",
        features: {
          send: { available: true },
          stop: { available: true },
          attachments: { available: false },
          "queue-list": { available: true },
          "queue-add": { available: true },
          steer: { available: true },
        },
      } as SessionController["capabilities"],
    };
  }

  it("does not dispatch queue-add from a real running shallow composer", () => {
    shallowRunningFixture();
    const { input } = renderComposer("Queue me");
    expect(screen.queryByRole("button", { name: /Queue|steer/i })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(doubles.runSessionAction).not.toHaveBeenCalledWith("queue-add", expect.anything());
  });

  it("does not dispatch steer from a real running shallow composer", () => {
    shallowRunningFixture();
    const { input } = renderComposer("Steer me");
    expect(screen.queryByRole("button", { name: /Queue|steer/i })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.runSessionAction).not.toHaveBeenCalledWith("steer", expect.anything());
  });

  it("does not dispatch stop from a real running shallow composer", () => {
    shallowRunningFixture();
    const { input } = renderComposer("Keep this draft");
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(doubles.control).not.toHaveBeenCalledWith("stop");
  });

  it("rejects a real pasted attachment in a shallow composer", async () => {
    doubles.session = {
      ...doubles.session,
      current: { id: "session", agent: "antigravity" } as SessionController["current"],
      access: {
        ...doubles.session.access!,
        device: { ...doubles.session.access?.device, attachments: true },
      } as SessionController["access"],
      capabilities: {
        sessionId: "session",
        supportTier: "shallow",
        executionMode: "acp-managed",
        status: "idle",
        features: { send: { available: true }, attachments: { available: true } },
      } as SessionController["capabilities"],
    };
    const { input } = renderComposer("Draft");
    const file = new File(["attachment"], "blocked.txt", { type: "text/plain" });
    doubles.upload.mockResolvedValue({
      id: file.name,
      name: file.name,
      mime: file.type,
      size: file.size,
      version: "1",
    });
    expect(fireEvent.paste(input, { clipboardData: { files: [file] } })).toBe(false);
    await waitFor(() => expect(screen.queryByRole("listitem", { name: /blocked.txt/ })).toBeNull());
    expect(doubles.upload).not.toHaveBeenCalled();
  });
  afterEach(() => {
    cleanup();
    localStorage.removeItem(followUpStorageKey);
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    "keeps a long Chinese draft and checks the host's message limit (%s)",
    async (advertised) => {
      doubles.session.current = { ...doubles.session.current!, agent: "claude-code" };
      if (advertised)
        doubles.session.access = {
          ...doubles.session.access!,
          messageTextLimitBytes: SESSION_MESSAGE_LIMITS.bytes,
        };
      const report = "长篇报告".repeat(50_000);
      const { input } = renderComposer(report);
      expect(input).not.toHaveAttribute("maxlength");
      expect(input).toHaveValue(report);
      const send = screen.getByRole("button", { name: "Send" });
      if (advertised) expect(send).toBeEnabled();
      else expect(send).toBeDisabled();
      await act(async () => fireEvent.click(send));
      expect(doubles.control).toHaveBeenCalledTimes(advertised ? 1 : 0);
      expect(input).toHaveValue(advertised ? "" : report);
    },
  );

  it("submits Enter through the same form path as the send button", async () => {
    const { input, form } = renderComposer();
    expect(screen.getByRole("button", { name: "Send" })).toHaveClass(
      "size-8",
      "pointer-coarse:size-11",
    );
    expect(screen.getByRole("button", { name: sessionCopy["en-US"].addContext })).toHaveClass(
      "size-8",
      "pointer-coarse:size-11",
    );
    const requestSubmit = vi.spyOn(form, "requestSubmit");
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(input).toHaveValue(""));
    expect(requestSubmit).toHaveBeenCalledTimes(1);
    expect(doubles.control).toHaveBeenCalledExactlyOnceWith(
      "send",
      undefined,
      undefined,
      undefined,
      undefined,
      { attachmentIds: [] },
    );
    expect(doubles.runSessionAction).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "Second message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(2));
  });

  it("keeps the send control visible and disables writing to Antigravity", async () => {
    doubles.session.current = {
      ...doubles.session.current!,
      agent: "antigravity",
    } as SessionController["current"];
    doubles.session.access = {
      ...doubles.session.access!,
      disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
    };
    doubles.session.live = { ...doubles.session.live!, reason: "antigravity-acp-disabled" };
    const { form, input } = renderComposer();
    expect(input).toBeDisabled();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeVisible();
    expect(send).toBeDisabled();
    expect(screen.queryByText("antigravity-acp-disabled")).toBeNull();
    await act(async () => {
      fireEvent.click(send);
      fireEvent.submit(form);
    });
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it.each(["codex", "claude-code", "deepseek-harness", "devin", "antigravity"] as const)(
    "pastes screenshots and copied files and accepts a file drop for an attachment-capable %s session",
    async (agent) => {
      doubles.session.current = { id: "session", agent } as SessionController["current"];
      doubles.upload.mockImplementation(async (_sessionId: string, file: File) => ({
        id: file.name,
        name: file.name,
        mime: file.type,
        size: file.size,
        version: "1",
      }));
      const { input, form } = renderComposer();
      const screenshot = new File(["image"], "Screenshot.png", { type: "image/png" });
      const copied = new File(["content"], "Finder copy.txt", { type: "text/plain" });
      const dropped = new File(["data"], "Dropped.txt", { type: "text/plain" });
      const imageItem = { kind: "file", getAsFile: () => screenshot };
      expect(
        fireEvent.paste(input, {
          clipboardData: { files: [], items: [imageItem], types: ["Files"] },
        }),
      ).toBe(false);
      expect(fireEvent.paste(input, { clipboardData: { files: [copied] } })).toBe(false);
      const dataTransfer = { files: [dropped], types: ["Files"], dropEffect: "none" };
      expect(fireEvent.dragOver(form, { dataTransfer })).toBe(false);
      expect(dataTransfer.dropEffect).toBe("copy");
      expect(fireEvent.drop(input, { dataTransfer })).toBe(false);

      await screen.findByText(dropped.name);
      expect(doubles.upload.mock.calls.map(([, file]) => file)).toEqual([
        screenshot,
        copied,
        dropped,
      ]);
      expect(form).not.toHaveAttribute("data-attachment-rejected");
    },
  );

  it("briefly highlights the disabled add button without inserting dropped or pasted files", () => {
    doubles.session.capabilities!.features.attachments = {
      available: false,
      reason: "session-busy",
    };
    const { input, form } = renderComposer();
    const add = screen.getByRole("button", { name: sessionCopy["en-US"].addContext });
    const file = new File(["attachment"], "file.txt");
    vi.useFakeTimers();
    try {
      expect(add).toBeDisabled();
      const text = { files: [], types: ["text/plain"], getData: () => "Normal text" };
      expect(fireEvent.paste(input, { clipboardData: text })).toBe(true);
      expect(form).not.toHaveAttribute("data-attachment-rejected");
      expect(fireEvent.paste(input, { clipboardData: { files: [file] } })).toBe(false);
      expect(form).toHaveAttribute("data-attachment-rejected");
      act(() => vi.advanceTimersByTime(600));
      expect(form).not.toHaveAttribute("data-attachment-rejected");
      expect(fireEvent.drop(form, { dataTransfer: { files: [file] } })).toBe(false);
      expect(form).toHaveAttribute("data-attachment-rejected");
      expect(add).toBeDisabled();
      expect(doubles.upload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains an unavailable attachment button in words, not its reason code", () => {
    doubles.session = {
      ...doubles.session,
      capabilities: {
        ...doubles.session.capabilities!,
        features: { attachments: { available: false, reason: "session-busy" } },
      },
    };
    renderComposer();
    const button = screen.getByRole("button", { name: sessionCopy["en-US"].addContext });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", sessionCopy["en-US"].addContext);
  });

  function runningFixture(agent = "codex") {
    doubles.session.current = {
      id: "session",
      agent,
    } as SessionController["current"];
    doubles.session.access = {
      ...doubles.session.access,
      status: "approved",
      device: { ...doubles.session.access?.device, advancedControl: true },
    } as SessionController["access"];
    doubles.session.canSend = false;
    doubles.session.canStop = true;
    doubles.session.live = {
      ...doubles.session.live!,
      sendEnabled: false,
      status: "running",
      executionLocation: "agentkib",
      turnId: "turn",
    };
    if (agent !== "codex") {
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: { "queue-add": { available: true } },
      };
    }
  }

  it.each([undefined, SESSION_MESSAGE_LIMITS.bytes])(
    "keeps stop available and preserves an oversized draft (host limit %s)",
    async (hostLimit) => {
      runningFixture("claude-code");
      doubles.session.access = { ...doubles.session.access!, messageTextLimitBytes: hostLimit };
      doubles.session.live = { ...doubles.session.live!, executionMode: "claude-managed" };
      const report = "中".repeat(Math.floor(sessionMessageLimit(hostLimit) / 3) + 1);
      const { input } = renderComposer(report);

      expect(input).toHaveValue(report);
      const stop = screen.getByRole("button", { name: "Stop" });
      expect(stop).toBeEnabled();
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(doubles.control).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(stop));
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(input).toHaveValue(report);
    },
  );

  it("honors the host steering preference and queues one follow-up with Ctrl+Enter", async () => {
    runningFixture();
    const { input } = renderComposer("", "steer");
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    fireEvent.change(input, { target: { value: "First follow-up" } });
    expect(await screen.findByRole("button", { name: sessionCopy["en-US"].steer })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
    expect(
      screen.queryByText("Queued messages run automatically after the current turn."),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("steer", {
      text: "First follow-up",
      turnId: "turn",
    });

    fireEvent.change(input, { target: { value: "Alternate follow-up" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledTimes(2);
    expect(doubles.runSessionAction).toHaveBeenLastCalledWith("queue-add", {
      text: "Alternate follow-up",
    });
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("queues on a fresh install and steers one follow-up with Command+Enter", async () => {
    runningFixture();
    const { input } = renderComposer("First follow-up");
    fireEvent.click(
      screen.getByRole("button", { name: composerSendStateCopy["en-US"].queueAddUnverified }),
    );
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
      text: "First follow-up",
    });

    fireEvent.change(input, { target: { value: "Alternate follow-up" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledTimes(2);
    expect(doubles.runSessionAction).toHaveBeenLastCalledWith("steer", {
      text: "Alternate follow-up",
      turnId: "turn",
    });
    expect(localStorage.getItem(followUpStorageKey)).toBeNull();
  });

  it.each([
    ["devin", false],
    ["antigravity", true],
  ] as const)("only queues while %s is running", async (agent, settledDraft) => {
    runningFixture(agent);
    if (settledDraft) {
      doubles.session.current = { ...doubles.session.current!, workspace_id: "workspace" };
      doubles.session.access = {
        ...doubles.session.access!,
        bootId: "boot",
        device: { ...doubles.session.access!.device!, id: "device" },
      };
    }
    const ledgerArguments = settledDraft
      ? [expect.objectContaining({ continuationInput: expect.any(Object) })]
      : [];
    const { input } = renderComposer("First follow-up");
    expect(
      screen.queryByRole("button", { name: sessionCopy["en-US"].steer }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: composerSendStateCopy["en-US"].queueAddUnverified }),
    );
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith(
      "queue-add",
      {
        text: "First follow-up",
      },
      ...ledgerArguments,
    );

    fireEvent.change(input, { target: { value: "Alternate follow-up" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledTimes(2);
    expect(doubles.runSessionAction).toHaveBeenLastCalledWith(
      "queue-add",
      {
        text: "Alternate follow-up",
      },
      ...ledgerArguments,
    );
  });

  it.each(["queue", "steer"] as const)(
    "keeps the draft after an invalidation read fails, then uses the new %s mode",
    async (preference) => {
      runningFixture();
      const previous = preference === "queue" ? "steer" : "queue";
      const read = vi
        .fn<() => Promise<{ preference: SendWhileRunning }>>()
        .mockResolvedValueOnce({ preference: previous })
        .mockRejectedValueOnce(new Error("502"))
        .mockResolvedValue({ preference });
      let notify!: () => void;
      const source = {
        sendWhileRunningPreference: read,
        onSendWhileRunningChanged(listener: () => void) {
          notify = listener;
          return () => {};
        },
      };
      render(
        <SendWhileRunningProvider source={source}>
          <SessionComposer />
        </SendWhileRunningProvider>,
      );
      const copy = sessionCopy["en-US"];
      const input = screen.getByRole("textbox", { name: doubles.session.t?.message ?? "Message" });
      const label =
        preference === "queue" ? composerSendStateCopy["en-US"].queueAddUnverified : copy.steer;
      fireEvent.change(input, { target: { value: "Keep this draft through the failed read" } });
      expect(
        await screen.findByRole("button", {
          name:
            previous === "queue" ? composerSendStateCopy["en-US"].queueAddUnverified : copy.steer,
        }),
      ).toBeEnabled();

      vi.useFakeTimers();
      try {
        await act(async () => {
          notify();
          fireEvent.keyDown(input, { key: "Enter" });
        });
        expect(read).toHaveBeenCalledTimes(2);
        await act(async () => {
          fireEvent.keyDown(input, { key: "Enter" });
          fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
        });
        expect(doubles.runSessionAction).not.toHaveBeenCalled();
        expect(input).toHaveValue("Keep this draft through the failed read");
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        expect(read).toHaveBeenCalledTimes(3);
        expect(doubles.runSessionAction).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: label })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }

      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith(
        preference === "queue" ? "queue-add" : "steer",
        {
          text: "Keep this draft through the failed read",
          ...(preference === "steer" && { turnId: "turn" }),
        },
      );
      fireEvent.change(input, { target: { value: "Reverse once" } });
      await act(async () => fireEvent.keyDown(input, { key: "Enter", ctrlKey: true }));
      expect(doubles.runSessionAction).toHaveBeenCalledTimes(2);
      expect(doubles.runSessionAction).toHaveBeenLastCalledWith(
        preference === "queue" ? "steer" : "queue-add",
        { text: "Reverse once", ...(preference === "queue" && { turnId: "turn" }) },
      );
    },
  );

  it("drops the failed preference read's retry when the host scope changes", async () => {
    runningFixture();
    const read = vi
      .fn<() => Promise<{ preference: SendWhileRunning }>>()
      .mockResolvedValueOnce({ preference: "steer" })
      .mockRejectedValueOnce(new Error("502"))
      .mockResolvedValue({ preference: "queue" });
    let notify!: () => void;
    const source = {
      sendWhileRunningPreference: read,
      onSendWhileRunningChanged(listener: () => void) {
        notify = listener;
        return () => {};
      },
    };
    const conversation = (scopeKey: string) => (
      <SendWhileRunningProvider scopeKey={scopeKey} source={source}>
        <SessionComposer />
      </SendWhileRunningProvider>
    );
    const view = render(conversation("old-boot"));
    const input = screen.getByRole("textbox", { name: doubles.session.t?.message ?? "Message" });
    fireEvent.change(input, { target: { value: "Follow-up" } });
    expect(await screen.findByRole("button", { name: sessionCopy["en-US"].steer })).toBeEnabled();

    vi.useFakeTimers();
    try {
      await act(async () => notify());
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => view.rerender(conversation("new-boot")));
      expect(read).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(8000));
      expect(read).toHaveBeenCalledTimes(3);
      expect(
        screen.getByRole("button", { name: composerSendStateCopy["en-US"].queueAddUnverified }),
      ).toBeEnabled();
      expect(input).toHaveValue("Follow-up");
    } finally {
      vi.useRealTimers();
    }
  });

  function preferences() {
    return (
      <PreferencesDialog
        labels={dictionaries["en-US"]}
        locale="en-US"
        theme="system"
        accent="blue"
        onLocaleChange={vi.fn()}
        onThemeChange={vi.fn()}
        onAccentChange={vi.fn()}
        onClose={vi.fn()}
      />
    );
  }

  it.each(["queue", "steer"] as const)(
    "blocks both follow-up choices until a %s save and its readback complete",
    async (next) => {
      runningFixture();
      let hostMode: SendWhileRunning = next === "queue" ? "steer" : "queue";
      let finishSave!: (value: { preference: SendWhileRunning }) => void;
      const pendingSave = new Promise<{ preference: SendWhileRunning }>((resolve) => {
        finishSave = resolve;
      });
      const request = vi.fn((update?: { preference: SendWhileRunning }) =>
        update ? pendingSave : Promise.resolve({ preference: hostMode }),
      );
      const source = {
        sendWhileRunningPreference: request,
        onSendWhileRunningChanged: () => () => {},
      };
      function Harness({ showSettings }: { showSettings: boolean }) {
        return (
          <SendWhileRunningProvider source={source}>
            <SessionComposer />
            {showSettings && preferences()}
          </SendWhileRunningProvider>
        );
      }
      const view = render(<Harness showSettings />);
      const select = await screen.findByRole("combobox", {
        name: dictionaries["en-US"].sendWhileRunning,
      });
      fireEvent.change(select, { target: { value: next } });
      expect(request).toHaveBeenCalledWith({ preference: next }, expect.any(AbortSignal));

      await act(async () => {
        view.rerender(<Harness showSettings={false} />);
        fireEvent(window, new Event("focus"));
      });
      const editor = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(editor, { target: { value: "Keep the draft until host confirmation" } });
      // The host has saved the change, with both the receipt and notification unavailable.
      hostMode = next;
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter", ctrlKey: next === "steer" });
        fireEvent.submit(editor.closest("form")!);
      });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(editor).toHaveValue("Keep the draft until host confirmation");

      await act(async () => finishSave({ preference: next }));
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      await act(async () => fireEvent.keyDown(editor, { key: "Enter", ctrlKey: next === "steer" }));
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
        text: "Keep the draft until host confirmation",
      });
    },
  );

  it("keeps the draft on directory loss and waits for a fresh read after recovery", async () => {
    runningFixture();
    type Result = { preference: SendWhileRunning };
    let deliverOld!: (result: Result) => void;
    let deliverFresh!: (result: Result) => void;
    const read = vi
      .fn<() => Promise<Result>>()
      .mockResolvedValueOnce({ preference: "steer" })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deliverOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deliverFresh = resolve;
          }),
      );
    let observed = true;
    let notify!: () => void;
    const source = {
      observed: () => observed,
      sendWhileRunningPreference: read,
      onSendWhileRunningChanged(listener: () => void) {
        notify = listener;
        return () => {};
      },
    };
    render(
      <SendWhileRunningProvider source={source}>
        <SessionComposer />
      </SendWhileRunningProvider>,
    );
    const editor = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(editor, { target: { value: "Keep the draft on disconnect" } });
    expect(await screen.findByRole("button", { name: sessionCopy["en-US"].steer })).toBeEnabled();
    await act(async () => fireEvent(window, new Event("focus")));
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => {
      observed = false;
      notify();
      deliverOld({ preference: "steer" });
      fireEvent(window, new Event("focus"));
      fireEvent.keyDown(editor, { key: "Enter" });
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(editor).toHaveValue("Keep the draft on disconnect");

    await act(async () => {
      observed = true;
      notify();
      fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    await act(async () => deliverFresh({ preference: "queue" }));
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
      text: "Keep the draft on disconnect",
    });
  });

  it("retains the focussed setting in place and blocks changes while saving or re-reading", async () => {
    let finishSave!: (value: { preference: SendWhileRunning }) => void;
    let finishRead!: (value: { preference: SendWhileRunning }) => void;
    let notify!: () => void;
    const request = vi
      .fn<
        (update?: { preference: SendWhileRunning }) => Promise<{ preference: SendWhileRunning }>
      >()
      .mockResolvedValueOnce({ preference: "steer" })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSave = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
    const source = {
      sendWhileRunningPreference: request,
      onSendWhileRunningChanged(listener: () => void) {
        notify = listener;
        return () => {};
      },
    };
    render(<SendWhileRunningProvider source={source}>{preferences()}</SendWhileRunningProvider>);
    const name = dictionaries["en-US"].sendWhileRunning;
    const select = await screen.findByRole("combobox", { name });
    select.focus();
    fireEvent.change(select, { target: { value: "queue" } });
    expect(screen.getByRole("combobox", { name })).toBe(select);
    expect(select).toHaveFocus();
    expect(select).toHaveAttribute("aria-disabled", "true");
    await act(async () => notify());
    expect(request).toHaveBeenCalledTimes(2);
    await act(async () => finishSave({ preference: "queue" }));
    expect(screen.getByRole("combobox", { name })).toBe(select);
    expect(select).toHaveFocus();
    expect(select).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(select, { target: { value: "queue" } });
    expect(request).toHaveBeenCalledTimes(3);
    await act(async () => finishRead({ preference: "queue" }));
    expect(select).toHaveFocus();
    expect(select).toHaveValue("queue");
    expect(select).not.toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the authorized stop available with a draft while preference is unverified", async () => {
    runningFixture();
    doubles.session.capabilities!.features.steer = { available: false };
    doubles.session.capabilities!.features["queue-add"] = { available: false };
    doubles.session.capabilities!.features.stop = { available: true };
    let notify!: () => void;
    const source = {
      sendWhileRunningPreference: vi
        .fn()
        .mockResolvedValueOnce({ preference: "steer" })
        .mockRejectedValue(new Error("502")),
      onSendWhileRunningChanged(listener: () => void) {
        notify = listener;
        return () => {};
      },
    };
    render(
      <SendWhileRunningProvider source={source}>
        <SessionComposer />
      </SendWhileRunningProvider>,
    );
    const editor = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(editor, { target: { value: "Keep the draft when stopping" } });
    expect(await screen.findByRole("button", { name: "Stop" })).toBeEnabled();
    await act(async () => notify());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));
    expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(editor).toHaveValue("Keep the draft when stopping");
  });

  it("updates paired Web settings from the host and saves changes there", async () => {
    localStorage.setItem(followUpStorageKey, "steer");
    let preference: SendWhileRunning = "queue";
    let notify = () => {};
    const request = vi.fn(async (update?: { preference: SendWhileRunning; ifUnset?: true }) => {
      if (update) preference = update.preference;
      return { preference };
    });
    const source = {
      sendWhileRunningPreference: request,
      onSendWhileRunningChanged: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
    };
    const labels = dictionaries["en-US"];
    const preferences = (
      <PreferencesDialog
        labels={labels}
        locale="en-US"
        theme="system"
        accent="blue"
        onLocaleChange={vi.fn()}
        onThemeChange={vi.fn()}
        onAccentChange={vi.fn()}
        onClose={vi.fn()}
      />
    );
    const wrapped = (
      <SendWhileRunningProvider source={source}>{preferences}</SendWhileRunningProvider>
    );
    const first = render(wrapped);
    const sessionPreferences = within(
      await screen.findByRole("group", { name: labels.sessionPreferences }),
    );
    const followUp = sessionPreferences.getByRole("combobox", { name: labels.sendWhileRunning });
    expect(followUp).toHaveValue("queue");
    const shortcuts = within(screen.getByRole("group", { name: labels.keyboardShortcuts }));
    expect(shortcuts.getByText(labels.alternateFollowUp)).toBeVisible();
    expect(shortcuts.getByText(/^(?:⌘|Ctrl\+)Enter$/)).toBeVisible();

    expect(request).toHaveBeenCalledTimes(1);
    preference = "steer";
    await act(async () => notify());
    expect(followUp).toHaveValue("steer");
    fireEvent.change(followUp, { target: { value: "queue" } });
    await waitFor(() => expect(followUp).toHaveValue("queue"));
    expect(request).toHaveBeenCalledWith({ preference: "queue" }, expect.any(AbortSignal));
    expect(localStorage.getItem(followUpStorageKey)).toBe("steer");
    first.unmount();
    render(wrapped);
    expect(await screen.findByRole("combobox", { name: labels.sendWhileRunning })).toHaveValue(
      "queue",
    );
  });

  function continuationFixture() {
    doubles.session.access!.status = "approved";
    doubles.session.access!.device!.id = "device";
    doubles.session.access!.device!.manage = true;
    doubles.session.capabilities!.features.fork = { available: true };
    doubles.session.capabilities!.features.send = { available: true };
    Object.assign(doubles.session.live!, {
      executionMode: "codex-managed",
      executionLocation: null,
      ownershipReason: null,
      reason: undefined,
    });
  }
  it("keeps the Codex follower composer enabled without a hint line and hides the busy bar and advanced menu", () => {
    continuationFixture();
    Object.assign(doubles.session.live!, {
      executionMode: "codex-follower",
      executionLocation: "external",
      sendEnabled: true,
    });
    doubles.session.capabilities!.features.steer = {
      available: false,
      reason: "follower-operation-unverified",
    };
    doubles.session.capabilities!.features["queue-add"] = {
      available: false,
      reason: "follower-operation-unverified",
    };
    const { input } = renderComposer();
    // The header already says where it runs; no explanatory line sits over the composer.
    expect(screen.queryByText(/Messages run in Codex/)).not.toBeInTheDocument();
    expect(input).toBeEnabled();
    expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
    expect(screen.queryByText(/in use in Codex/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("shows only the objective read-only reason for an unsupported Codex version on Web", () => {
    continuationFixture();
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      sendEnabled: false,
      reason: "codex-cli-version-too-old",
    });
    render(<SessionComposer />);
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    expect(
      screen.getAllByText("Your Codex version is too old. Update it to continue here."),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Copy resume command" })).not.toBeInTheDocument();
    expect(screen.queryByText(/On the computer running AgentKib/)).not.toBeInTheDocument();
    expect(doubles.resumeCommand).not.toHaveBeenCalled();
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(doubles.navigate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps Devin's composer usable without quota controls (%s)",
    (scheduled) => {
      const resetsAt = scheduled ? Date.now() + 3_600_000 : null;
      const usageLimit = {
        agent: "devin",
        resetsAt,
        kind: "weekly",
        scope: null,
        message: "Your weekly usage quota has been exhausted.",
        continueAt: resetsAt,
        manual: scheduled ? null : "reset-unknown",
        autoContinues: 0,
      };
      doubles.session.current = { id: "session", agent: "devin" } as SessionController["current"];
      doubles.session.live = {
        ...doubles.session.live,
        executionMode: "devin-print",
        usageLimit,
      } as SessionController["live"];
      renderComposer();
      expect(screen.queryByText(/limit|continue.*reset/i)).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /continue automatically/i }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
    },
  );

  it("explains a Devin turn whose CLI process was ended", () => {
    doubles.session.current = { id: "session", agent: "devin" } as SessionController["current"];
    doubles.session.live = {
      ...doubles.session.live,
      executionMode: "devin-print",
      status: "idle",
      reason: "devin-run-stopped",
    } as SessionController["live"];
    render(<SessionComposer />);
    expect(screen.getByRole("status")).toHaveTextContent(
      sessionReason("en-US", "devin-run-stopped", "web").text,
    );
  });

  it("F1a (paired Web): keeps Japanese running paused steer copy truthful from empty draft through Enter (steer) and Ctrl+Enter (queue-add)", async () => {
    doubles.session.locale = "ja-JP";
    doubles.session.t = {
      ...doubles.session.t!,
      message: "メッセージを入力",
      send: "送信",
      stop: "停止",
    };
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    doubles.session.canSend = false;
    doubles.session.canStop = true;
    doubles.session.access = {
      ...doubles.session.access!,
      status: "approved",
      experimentalEnabled: true,
      bootId: "boot-web",
      device: {
        ...doubles.session.access!.device!,
        id: "web-1",
        accessMode: "full",
        send: true,
        advancedControl: true,
      },
    };
    doubles.session.live = {
      sessionId: "session",
      revision: 1,
      sendEnabled: false,
      stopEnabled: true,
      status: "running",
      executionMode: "claude-managed",
      executionLocation: "agentkib",
      turnId: "turn-web-ja",
      schedule: { paused: true, reason: "user-paused", revision: 2 },
      approvals: [],
      questions: [],
    } as SessionController["live"];
    doubles.session.capabilities = {
      sessionId: "session",
      features: {
        send: { available: true },
        stop: { available: true },
        steer: { available: true },
        "queue-add": { available: true },
        "queue-list": { available: true },
        "queue-resume": { available: true },
      },
    } as SessionController["capabilities"];
    doubles.session.client = {
      sessionQueue: vi.fn().mockResolvedValue({
        sessionId: "session",
        paused: true,
        requiresResume: true,
        data: [{ id: "q1", status: "pending", text: "待機中" }],
      }),
    } as unknown as SessionController["client"];

    const { input } = renderComposer("", "steer");
    await waitFor(() =>
      expect(document.querySelector('[data-slot="composer-send-state"]')).toBeNull(),
    );

    fireEvent.change(input, { target: { value: "今すぐ追加" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(doubles.runSessionAction).toHaveBeenNthCalledWith(1, "steer", {
        text: "今すぐ追加",
        turnId: "turn-web-ja",
      }),
    );

    fireEvent.change(input, { target: { value: "一時停止キューへ" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(doubles.runSessionAction).toHaveBeenNthCalledWith(2, "queue-add", {
        text: "一時停止キューへ",
      }),
    );
    expect(doubles.control).not.toHaveBeenCalled();
  });
});
