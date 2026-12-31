// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  SESSION_MESSAGE_LIMITS,
  sessionMessageLimit,
  sessionProviderDeclaration,
} from "@agentkib/runtime-protocol";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { useImperativeHandle, useState, type ReactNode, type Ref } from "react";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadedAttachment } from "@agentkib/web-client";
import {
  composerAddCopy,
  composerSendStateCopy,
  ComposerSendStatusBar,
  SendWhileRunningProvider,
  type ComposerSendPresentation,
  type SendWhileRunning,
  createComposerAttachmentDrafts,
  sessionContinuationCopy,
  SessionUnavailableSlot,
  offerNewSessionDraft,
  pendingScope,
  takeNewSessionDraft,
} from "@agentkib/session-ui";
import {
  InlineQueueRecoveryContext,
  InlineQueueSnapshotContext,
} from "../../../../../../../../packages/session-ui/src/conversation/sessions/inline-queue-context";
import type { InlineQueueSnapshot } from "../../../../../../../../packages/session-ui/src/conversation/sessions/inline-queue-state";
import { SessionComposer } from "@/features/sessions/conversation/desktop-session-composer";
import { composerLayoutCopy } from "@agentkib/session-ui";
import { sessionCopy } from "../../session-copy";
import type { SessionResource } from "@agentkib/web-client";
import type { SessionPanels } from "@agentkib/session-ui";
import type { SessionController } from "../../desktop-session-controller";
import { useSessionResourceDraft } from "../../../../../../../../packages/session-ui/src/conversation/sessions/session-resource-draft";
import { useOutcomeDrafts } from "../../../../../../../../packages/session-ui/src/conversation/sessions/outcome-drafts";
import type { ComposerControlsHandle } from "../../../../../../../../packages/session-ui/src/conversation/sessions/session-composer-controls";

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
  panels: null as SessionPanels | null,
  control: vi.fn(),
  runSessionAction: vi.fn(),
  navigate: vi.fn(),
  upload: vi.fn(),
  flushModelDraft: vi.fn<NonNullable<ComposerControlsHandle["flushModelDraft"]>>(),
  resumeCommand: vi.fn(),
}));
vi.mock("../../desktop-session-navigation", () => ({ useSessionNavigate: () => doubles.navigate }));
vi.mock("../../desktop-session-context", () => ({
  useSession: () => {
    const [message, setMessage] = useState("");
    const { client, access, selected, current } = doubles.session;
    const resourceDraft = useSessionResourceDraft(
      client!,
      access,
      selected ?? "",
      current?.workspace_id,
    );
    return { ...doubles.session, message, setMessage, resourceDraft } as SessionController;
  },
}));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  useSessionPanels: () => doubles.panels,
  SessionContextUsageGauge: () => null,
  SessionComposerControls: ({
    action,
    controlsRef,
    setResources,
  }: {
    action: ReactNode;
    controlsRef: Ref<ComposerControlsHandle>;
    setResources: (resources: SessionResource[]) => void;
  }) => {
    useImperativeHandle(controlsRef, () => ({
      open: () => false,
      plan: () => false,
      flushModelDraft: doubles.flushModelDraft,
    }));
    return (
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
    );
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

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
  const input = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(input, { target: { value: message } });
  return { ...view, input, form: input.closest("form")! };
}

function existingDevinQueue(paused: boolean) {
  doubles.session.current = { id: "session", agent: "devin" } as SessionController["current"];
  doubles.session.access = {
    ...doubles.session.access!,
    status: "approved",
    device: { ...doubles.session.access?.device, advancedControl: true },
  } as SessionController["access"];
  doubles.session.capabilities!.features["queue-list"] = { available: true };
  const read = vi.fn().mockResolvedValue({
    sessionId: "session",
    paused,
    data: [{ id: "first", status: "pending", text: "Already waiting" }],
  });
  doubles.session.client!.sessionQueue = read;
  return read;
}

const attachment: UploadedAttachment = {
  id: "attachment",
  name: "note.txt",
  mime: "text/plain",
  size: 3,
  version: "1",
};

it("removes the blocked-state dot when the composer draft is empty", () => {
  const presentation: ComposerSendPresentation = {
    state: "blocked",
    substate: "draft-occupied",
    primaryMode: "send",
    tone: "amber",
    label: "Draft is held",
    delayed: false,
    showBar: true,
    showSpinner: false,
    showDot: true,
    pulseDot: false,
  };
  const view = render(
    <ComposerSendStatusBar presentation={presentation} hideWhenDraftEmpty={true} />,
  );
  expect(view.container.querySelector('[data-slot="composer-send-state"]')).toBeNull();
});

async function expectUploadedFile(name: string) {
  const row = (await screen.findByText(name)).closest("li")!;
  await waitFor(() => expect(row).not.toHaveAttribute("aria-busy"));
  expect(within(row).queryByText("100%")).not.toBeInTheDocument();
}

describe("composer sending shortcuts", () => {
  beforeEach(() => {
    localStorage.removeItem("agentkib.send-while-running");
    vi.resetAllMocks();
    doubles.panels = null;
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
  afterEach(() => {
    cleanup();
    localStorage.removeItem("agentkib.send-while-running");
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

  it.each([undefined, SESSION_MESSAGE_LIMITS.bytes])(
    "keeps stop available and preserves an oversized draft (host limit %s)",
    async (hostLimit) => {
      doubles.session.current = { ...doubles.session.current!, agent: "claude-code" };
      doubles.session.access = {
        ...doubles.session.access!,
        status: "approved",
        device: { ...doubles.session.access!.device, advancedControl: true },
        messageTextLimitBytes: hostLimit,
      } as SessionController["access"];
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        status: "running",
        executionMode: "claude-managed",
        executionLocation: "agentkib",
        turnId: "turn",
      };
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

  it.each(
    ["/effort", "/model", "/goal"].flatMap((draft) =>
      [true, false].map((queueAvailable) => ({ draft, queueAvailable })),
    ),
  )(
    "keeps a compacting panel command out of all follow-up inputs ($draft, queue=$queueAvailable)",
    async ({ draft, queueAvailable }) => {
      doubles.session.access = {
        ...doubles.session.access!,
        status: "approved",
        device: { ...doubles.session.access!.device, advancedControl: true },
      } as SessionController["access"];
      doubles.session.canSend = false;
      doubles.session.live = {
        ...doubles.session.live!,
        activity: "compacting",
        status: "running",
        executionMode: "codex-managed",
        executionLocation: "agentkib",
        turnId: "turn",
        sendEnabled: false,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "settings-state": { available: true },
          goal: { available: true },
          "queue-add": { available: queueAvailable },
        },
      };

      const view = renderComposer(draft, "queue");
      await act(async () => {});
      const primary = () =>
        view.form.querySelector<HTMLButtonElement>('[data-slot="composer-primary-action"]')!;
      fireEvent.keyDown(view.input, { key: "Escape" });
      // Test normal submit, reverse follow-up, and the rendered main action.
      await act(async () => {
        fireEvent.keyDown(view.input, { key: "Enter" });
        fireEvent.keyDown(view.input, { key: "Enter", ctrlKey: true });
        fireEvent.click(primary());
      });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(doubles.control).not.toHaveBeenCalled();
      expect(view.input).toHaveValue(draft);
      expect(view.form).toHaveAttribute("data-send-state", "blocked");
      expect(primary()).toBeDisabled();

      fireEvent.change(view.input, { target: { value: "Ordinary follow-up" } });
      await act(async () => fireEvent.keyDown(view.input, { key: "Enter" }));
      if (queueAvailable) {
        expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
          text: "Ordinary follow-up",
        });
        expect(view.input).toHaveValue("");
      } else {
        expect(doubles.runSessionAction).not.toHaveBeenCalled();
        expect(view.input).toHaveValue("Ordinary follow-up");
      }
    },
  );

  it("submits Enter through the same form path as the send button", async () => {
    const { input, form } = renderComposer();
    expect(screen.getByRole("button", { name: "Send" })).toHaveClass("pointer-coarse:size-11");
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

  it("keeps coarse-pointer Enter as a newline and sends only with the button", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    const { input } = renderComposer();
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(doubles.control).not.toHaveBeenCalled();
    expect(screen.queryByText(composerLayoutCopy["en-US"].sendShortcut)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "Line one\nLine two" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(1));
  });

  it("shows terminal guidance only for the pending interaction and keeps the draft intact", () => {
    continuationFixture();
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    Object.assign(doubles.session.live!, {
      executionMode: "claude-follower",
      executionLocation: "terminal",
    });
    const approval = "Terminal awaiting approval";
    const question = "Terminal awaiting an answer";
    const { rerender, input } = renderComposer();
    expect(screen.queryByText("Handle approvals and questions in the terminal")).toBeNull();
    expect(screen.queryByText(approval)).toBeNull();
    Object.assign(doubles.session.live!, {
      reason: "claude-terminal-approval",
      status: "awaiting-approval",
    });
    rerender(<SessionComposer />);
    expect(screen.getByText(approval)).toBeVisible();
    Object.assign(doubles.session.live!, {
      reason: "claude-terminal-question",
      status: "waiting-input",
    });
    rerender(<SessionComposer />);
    expect(screen.queryByText(approval)).toBeNull();
    expect(screen.getByText(question)).toBeVisible();
    // A stale reason can outlast the live status on reconnect.
    Object.assign(doubles.session.live!, { status: "idle" });
    rerender(<SessionComposer />);
    expect(screen.queryByText(question)).toBeNull();
    expect(input).toHaveValue("Draft message");
    expect(
      screen.queryByRole("button", { name: /Connect.*terminal|Manage terminal/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("leaves Shift+Enter available for the browser's newline input", () => {
    const { input } = renderComposer();
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
    fireEvent.change(input, { target: { value: "Draft message\n" } });
    expect(input).toHaveValue("Draft message\n");
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "metaKey", "altKey"])("leaves %s combinations unchanged", (modifier) => {
    const { input } = renderComposer();
    expect(fireEvent.keyDown(input, { key: "Enter", [modifier]: true })).toBe(true);
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("does not submit native IME composition or keyCode 229", async () => {
    const { input } = renderComposer("中文草稿");
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 13 })).toBe(true);
    expect(doubles.control).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    // WebKit may clear isComposing before the confirming key's keydown.
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 229 })).toBe(true);
    expect(doubles.control).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(1));
  });

  it("does not send a held Enter key repeatedly", async () => {
    const { input } = renderComposer();
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
    expect(doubles.control).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["not permitted", { canSend: false }],
    ["offline", { online: false, canSend: false }],
    ["busy", { busy: true, canSend: false }],
    [
      "compacting",
      {
        canSend: false,
        live: {
          sessionId: "session",
          status: "idle",
          activity: "compacting",
          approvals: [],
          questions: [],
        },
      },
    ],
    [
      "running",
      {
        canSend: false,
        canStop: true,
        live: { sessionId: "session", status: "running", approvals: [], questions: [] },
      },
    ],
  ] as [string, Partial<SessionController>][])("preserves the %s send gate", (_name, overrides) => {
    doubles.session = { ...doubles.session, ...overrides };
    const { input } = renderComposer();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(screen.queryByText(composerLayoutCopy["en-US"].sendShortcut)).not.toBeInTheDocument();
  });

  it.each(["", " \n "])("does not send an empty text draft (%j)", (message) => {
    const { input } = renderComposer(message);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("opens the native attachment picker from the shared menu only with scoped access", async () => {
    const copy = sessionCopy["en-US"];
    doubles.session.capabilities!.sessionId = "another-session";
    const { rerender } = renderComposer();
    const addContext = screen.getByRole("button", { name: copy.addContext });
    const fileInput = screen.getByLabelText(copy.attachment);
    const pickFiles = vi.spyOn(fileInput, "click");

    expect(addContext).toBeDisabled();
    expect(fileInput).toBeDisabled();
    expect(pickFiles).not.toHaveBeenCalled();

    doubles.session.capabilities!.sessionId = "session";
    rerender(<SessionComposer />);
    expect(addContext).toBeEnabled();
    fireEvent.click(addContext);
    const menu = await screen.findByRole("dialog", { name: copy.addContext });
    expect(pickFiles).not.toHaveBeenCalled();
    fireEvent.click(
      within(menu).getByRole("button", { name: composerAddCopy("en-US").attachment }),
    );
    expect(pickFiles).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(menu).not.toBeVisible());

    doubles.session.access!.device!.attachments = false;
    rerender(<SessionComposer />);
    expect(addContext).toBeDisabled();
    expect(fileInput).toBeDisabled();
  });

  it("uses the same attachment intake for desktop paste and drop as the file picker", async () => {
    const { input, form } = renderComposer();
    doubles.upload.mockImplementation(async (_sessionId: string, file: File) => ({
      ...attachment,
      id: file.name,
      name: file.name,
      mime: file.type,
      size: file.size,
    }));
    const screenshot = new File(["png"], "Screenshot.png", { type: "image/png" });
    const copied = new File(["pdf"], "Finder copy.pdf", { type: "application/pdf" });
    expect(
      fireEvent.paste(input, {
        clipboardData: { files: [], items: [{ kind: "file", getAsFile: () => screenshot }] },
      }),
    ).toBe(false);
    expect(fireEvent.drop(form, { dataTransfer: { files: [copied], types: ["Files"] } })).toBe(
      false,
    );

    await screen.findByText(copied.name);
    expect(doubles.upload.mock.calls.map(([, file]) => file)).toEqual([screenshot, copied]);
    expect(form).not.toHaveAttribute("data-attachment-rejected");
  });

  it("waits for uploads and permits an attachment-only message once ready", async () => {
    const upload = deferred<UploadedAttachment>();
    doubles.upload.mockReturnValue(upload.promise);
    const { input } = renderComposer("");
    fireEvent.change(screen.getByLabelText(sessionCopy["en-US"].attachment), {
      target: { files: [new File(["abc"], "note.txt", { type: "text/plain" })] },
    });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
    await act(async () => upload.resolve(attachment));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(doubles.control).toHaveBeenCalledWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        { attachmentIds: [attachment.id] },
      ),
    );
  });

  it("restores pasted images and files only in the original conversation without uploading again", async () => {
    const original = { ...doubles.session, attachmentDrafts: createComposerAttachmentDrafts() };
    doubles.session = original;
    const files = [
      new File(["png"], "draft.png", { type: "image/png" }),
      new File(["abc"], "draft.txt", { type: "text/plain" }),
    ];
    const received = files.map((file) => ({ ...attachment, name: file.name, id: file.name }));
    received.forEach((file) => doubles.upload.mockResolvedValueOnce(file));
    const view = renderComposer("");
    fireEvent.paste(view.input, { clipboardData: { files } });
    for (const file of files) await screen.findByLabelText(file.name, { selector: "li" });

    doubles.session = {
      ...original,
      selected: "other",
      current: { ...original.current!, id: "other" },
      live: { ...original.live!, sessionId: "other" },
      capabilities: { ...original.capabilities!, sessionId: "other" },
    };
    view.rerender(<SessionComposer />);
    for (const file of files)
      expect(screen.queryByLabelText(file.name, { selector: "li" })).not.toBeInTheDocument();
    view.unmount();

    doubles.session = original;
    const returned = renderComposer("");
    for (const file of files)
      expect(screen.getByLabelText(file.name, { selector: "li" })).toBeVisible();
    expect(doubles.upload.mock.calls.map(([, file]) => file)).toEqual(files);
    fireEvent.submit(returned.form);
    await waitFor(() =>
      expect(doubles.control.mock.lastCall?.[5]).toEqual({
        attachmentIds: received.map(({ id }) => id),
      }),
    );
  });

  it("keeps an interrupted paste retryable and discards retained files on access invalidation", async () => {
    const attachmentDrafts = createComposerAttachmentDrafts();
    doubles.session.attachmentDrafts = attachmentDrafts;
    const upload = deferred<UploadedAttachment>();
    doubles.upload.mockReturnValueOnce(upload.promise);
    const file = new File(["abc"], "note.txt", { type: "text/plain" });
    const view = renderComposer("");
    fireEvent.paste(view.input, { clipboardData: { files: [file] } });
    const signal = doubles.upload.mock.calls[0]?.[3] as AbortSignal;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => upload.resolve(attachment));

    const returned = renderComposer("");
    const item = screen.getByLabelText(/note.txt.*upload failed/i, { selector: "li" });
    doubles.upload.mockResolvedValueOnce(attachment);
    await act(async () => fireEvent.click(within(item).getByRole("button", { name: /retry/i })));
    expect(doubles.upload.mock.calls.map(([, file]) => file)).toEqual([file, file]);
    expect(screen.getByLabelText(file.name, { selector: "li" })).toBeVisible();
    attachmentDrafts.clear();
    returned.unmount();
    renderComposer("");
    expect(screen.queryByLabelText(file.name, { selector: "li" })).not.toBeInTheDocument();
  });

  it("removes sent attachments on return after detaching sends in two different sessions", async () => {
    const original = { ...doubles.session, attachmentDrafts: createComposerAttachmentDrafts() };
    const outcomes = renderHook(
      ({ selected }) =>
        useOutcomeDrafts(
          { selected, messageValue: { current: "" } },
          { current: [] },
          vi.fn(),
          vi.fn(),
          vi.fn(),
        ),
      { initialProps: { selected: "a" } },
    );
    const view = renderComposer("");
    const choose = (id: string, loaded = true) => {
      outcomes.rerender({ selected: id });
      doubles.session = {
        ...original,
        selected: id,
        current: loaded ? { ...original.current!, id } : undefined,
        live: { ...original.live!, sessionId: id },
        capabilities: { ...original.capabilities!, sessionId: id },
        ...outcomes.result.current.projection,
      };
      view.rerender(<SessionComposer />);
    };
    const paste = async (name: string) => {
      const file = new File(["png"], name, { type: "image/png" });
      doubles.upload.mockResolvedValueOnce({ ...attachment, name, id: name });
      fireEvent.paste(screen.getByRole("textbox", { name: "Message" }), {
        clipboardData: { files: [file] },
      });
      await screen.findByLabelText(name, { selector: "li" });
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    };
    for (const [id, next] of [
      ["a", "b"],
      ["b", "c"],
    ]) {
      choose(id);
      const reply = deferred<boolean>();
      doubles.control.mockReturnValueOnce(reply.promise);
      const name = `${id}.png`;
      await paste(name);
      fireEvent.submit(screen.getByRole("textbox", { name: "Message" }).closest("form")!);
      await waitFor(() =>
        expect(doubles.control.mock.lastCall?.[5]).toEqual({ attachmentIds: [name] }),
      );
      act(() => {
        outcomes.result.current.keep(id, `send-${id}`, "scope", "", { attachmentIds: [name] });
        outcomes.result.current.detach(id, `send-${id}`);
      });
      choose(next);
      await act(async () => reply.resolve(true));
    }

    await paste("c-unsent.png");
    choose("a", false);
    expect(outcomes.result.current.projection.detachedOutcomeDraft?.sessionId).toBe("a");
    for (const id of ["a", "b"]) {
      choose(id);
      expect(screen.queryByLabelText(`${id}.png`, { selector: "li" })).not.toBeInTheDocument();
    }
    choose("c");
    expect(screen.getByLabelText("c-unsent.png", { selector: "li" })).toBeVisible();
    expect(doubles.upload).toHaveBeenCalledTimes(3);
  });

  it("keeps failed attachments from dispatching a text message", async () => {
    doubles.upload.mockRejectedValue(new Error("upload failed"));
    const { input } = renderComposer();
    fireEvent.change(screen.getByLabelText(sessionCopy["en-US"].attachment), {
      target: { files: [new File(["abc"], "note.txt")] },
    });
    const error = await screen.findByText(sessionCopy["en-US"].uploadFailed, {
      selector: '[role="status"]',
    });
    expect(within(error.closest("li")!).getByRole("button", { name: "Retry" })).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("does not send file references without message text or attachments", () => {
    grantWorkspaceReferences();
    const { input } = renderComposer("");
    fireEvent.click(screen.getByRole("button", { name: "Reference file" }));
    expect(screen.queryByText(composerLayoutCopy["en-US"].resourceNeedsMessage)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(composerLayoutCopy["en-US"].resourceNeedsMessage)).toBeVisible();
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("keeps resource references on the existing send path when text is present", async () => {
    grantWorkspaceReferences();
    doubles.session.access = {
      ...doubles.session.access,
      device: { ...doubles.session.access?.device, accessMode: "full" },
    } as SessionController["access"];
    const { input } = renderComposer();
    fireEvent.click(screen.getByRole("button", { name: "Reference file" }));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(doubles.control).toHaveBeenCalledWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        { attachmentIds: [], resourceIds: ["file"], resourceSelections: [expect.any(Symbol)] },
      ),
    );
  });

  it.each([
    ["steer", "steer", "queue-add", { metaKey: true }],
    [undefined, "queue-add", "steer", { ctrlKey: true }],
  ] as const)(
    "uses the stored preference %s for Send and alternates for one message",
    async (preference, action, alternate, modifier) => {
      doubles.session.access = {
        ...doubles.session.access,
        status: "approved",
        device: { ...doubles.session.access?.device, advancedControl: true },
      } as SessionController["access"];
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.live = {
        sessionId: "session",
        revision: 1,
        sendEnabled: false,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn",
        approvals: [],
        questions: [],
      } as SessionController["live"];
      const { input } = renderComposer("Draft message", preference);
      const label =
        action === "steer"
          ? sessionCopy["en-US"].steer
          : composerSendStateCopy["en-US"].queueAddUnverified;
      const send = await screen.findByRole("button", { name: label });
      expect(send).toBeEnabled();
      expect(screen.queryByRole("button", { name: sessionCopy["en-US"].advanced })).toBeNull();
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();

      if (preference) fireEvent.click(send);
      else fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith(action, {
          text: "Draft message",
          ...(action === "steer" ? { turnId: "turn" } : {}),
        }),
      );
      await waitFor(() => expect(input).toHaveValue(""));
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

      fireEvent.change(input, { target: { value: "Another follow-up" } });
      fireEvent.keyDown(input, { key: "Enter", ...modifier, repeat: true });
      fireEvent.keyDown(input, { key: "Enter", ...modifier, isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", ...modifier, shiftKey: true });
      expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(input, { key: "Enter", ...modifier });
      await waitFor(() =>
        expect(doubles.runSessionAction).toHaveBeenNthCalledWith(2, alternate, {
          text: "Another follow-up",
          ...(alternate === "steer" ? { turnId: "turn" } : {}),
        }),
      );
      await waitFor(() => expect(input).toHaveValue(""));
      expect(localStorage.getItem("agentkib.send-while-running")).toBeNull();
      expect(doubles.control).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "queues an ordinary Devin message behind the visible backlog (paused %s)",
    async (paused) => {
      existingDevinQueue(paused);
      const { input } = renderComposer();
      await screen.findByText("Already waiting");
      expect(
        screen.getByRole("button", {
          name: paused
            ? composerSendStateCopy["en-US"].queueAddPaused
            : sessionCopy["en-US"].queueAdd,
        }),
      ).toBeEnabled();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(input).toHaveValue(""));
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
        text: "Draft message",
      });
      expect(doubles.control).not.toHaveBeenCalled();
    },
  );

  it("preserves the draft while queueing is unavailable and restores Send when the queue drains", async () => {
    const read = existingDevinQueue(false);
    doubles.session.capabilities!.features["queue-add"] = { available: false };
    const { input } = renderComposer();
    await screen.findByText("Already waiting");
    expect(input).toHaveAttribute("placeholder", sessionCopy["en-US"].queuePlaceholder);
    expect(screen.getByRole("button", { name: sessionCopy["en-US"].queueAdd })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("Draft message");
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();

    read.mockResolvedValue({ sessionId: "session", paused: false, data: [] });
    act(() => publishSessionInvalidation(doubles.session.client!, "session", ["queue"]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    expect(input).toHaveAttribute("placeholder", "Message");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(1));
  });

  it("queues into a paused schedule even when reading the first queue preview fails", async () => {
    existingDevinQueue(false).mockRejectedValue(new Error("Queue preview unavailable"));
    doubles.session.live = {
      ...doubles.session.live!,
      schedule: { paused: true, reason: "user-paused", revision: 3 },
    };
    const { input } = renderComposer();
    await screen.findByText(sessionCopy["en-US"].unavailableQueue);
    expect(input).toHaveAttribute("placeholder", sessionCopy["en-US"].queuePlaceholder);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveValue(""));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
      text: "Draft message",
    });
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("keeps the running Devin turn visible while stop controls are refreshing", () => {
    doubles.session.current = { id: "session", agent: "devin" } as SessionController["current"];
    doubles.session.live = {
      ...doubles.session.live!,
      status: "running",
      turnId: "turn",
      stopEnabled: true,
    };
    doubles.session.controlReady = false;
    doubles.session.canSend = false;
    const { input, rerender } = renderComposer("");
    expect(input).toHaveAttribute("placeholder", sessionCopy["en-US"].queuePlaceholder);
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(doubles.control).not.toHaveBeenCalled();

    Object.assign(doubles.session.live!, {
      status: "stopping",
      cancelling: true,
      stopEnabled: false,
    });
    rerender(<SessionComposer />);
    expect(screen.getByRole("button", { name: "Stop" })).toHaveAttribute("aria-busy", "true");
    Object.assign(doubles.session.live!, {
      status: "idle",
      turnId: null,
      cancelling: false,
      stopEnabled: false,
    });
    rerender(<SessionComposer />);
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(input).toHaveAttribute("placeholder", "Message");
  });

  it.each(["devin", "antigravity"])(
    "only queues follow-ups for %s even with the steering preference",
    async (agent) => {
      doubles.session.current = { id: "session", agent } as SessionController["current"];
      doubles.session.access = {
        ...doubles.session.access,
        status: "approved",
        device: { ...doubles.session.access?.device, advancedControl: true },
      } as SessionController["access"];
      doubles.session.canSend = false;
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        turnId: "turn",
      };
      const { input } = renderComposer("Draft message", "steer");
      await act(async () => {});
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(input).toHaveValue(""));
      fireEvent.change(input, { target: { value: "Another follow-up" } });
      fireEvent.keyDown(input, { key: "Enter", metaKey: true });
      await waitFor(() => expect(input).toHaveValue(""));
      expect(doubles.runSessionAction.mock.calls).toEqual([
        ["queue-add", { text: "Draft message" }],
        ["queue-add", { text: "Another follow-up" }],
      ]);
      expect(doubles.control).not.toHaveBeenCalled();
    },
  );

  it("keeps queueing available during compaction without sending or steering", async () => {
    doubles.session.access = {
      ...doubles.session.access,
      status: "approved",
      device: { ...doubles.session.access?.device, advancedControl: true },
    } as SessionController["access"];
    doubles.session.canSend = false;
    doubles.session.live = {
      sessionId: "session",
      revision: 1,
      sendEnabled: false,
      status: "running",
      executionLocation: "agentkib",
      activity: "compacting",
      approvals: [],
      questions: [],
    } as SessionController["live"];
    const { input } = renderComposer("Draft message", "steer");
    await act(async () => {});
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
        text: "Draft message",
      }),
    );
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("locks concurrent Enter and form submissions before React rerenders", async () => {
    const request = deferred<boolean>();
    doubles.control.mockReturnValueOnce(request.promise);
    const { input, form } = renderComposer();
    act(() => {
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.submit(form);
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(doubles.control).toHaveBeenCalledTimes(1);
    expect(input).toBeDisabled();
    await act(async () => request.resolve(true));
    expect(input).toBeEnabled();
    expect(input).toHaveValue("");
  });

  it("preserves a draft without locking the composer when the outcome is unknown and never auto-resends", async () => {
    doubles.control.mockResolvedValueOnce(undefined);
    const { input, rerender } = renderComposer();
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(doubles.control).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("Draft message");
    expect(input).toBeEnabled();
    doubles.session.notice = "notDispatched";
    rerender(<SessionComposer />);
    expect(input).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(2));
  });

  it("does not let a previous session's response clear a newer pending draft", async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    doubles.control.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { input, rerender } = renderComposer();
    fireEvent.keyDown(input, { key: "Enter" });
    doubles.session.selected = "second-session";
    rerender(<SessionComposer />);
    fireEvent.change(input, { target: { value: "New session draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve(true));
    expect(input).toBeDisabled();
    expect(input).toHaveValue("New session draft");
    await act(async () => second.resolve(true));
    expect(input).toBeEnabled();
    expect(input).toHaveValue("");
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "omits the removed shortcut instruction in %s",
    (locale) => {
      doubles.session.locale = locale;
      const { input } = renderComposer();
      expect(screen.queryByText(composerLayoutCopy[locale].sendShortcut)).not.toBeInTheDocument();
      expect(input).not.toHaveAttribute("aria-describedby");
    },
  );
  function grantWorkspaceReferences() {
    doubles.session.access!.status = "approved";
    doubles.session.current!.workspace_id = "workspace";
    Object.assign(doubles.session.access!.device!, {
      id: "device",
      accessMode: "full",
      advancedControl: true,
    });
    doubles.session.capabilities!.features.context = { available: true };
  }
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
  function externalOwner() {
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      sendEnabled: false,
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      reason: "codex-owner-busy",
    });
  }
  it.each([
    ["zh-CN", "这条会话正在 Codex 中使用。"],
    ["zh-Hant", "這段對話正在 Codex 中使用。"],
    ["en-US", "This session is in use in Codex."],
    ["ja-JP", "この会話は Codex で使用中です。"],
  ] as const)("keeps an editable composer without an ownership line in %s", (locale, busyHint) => {
    continuationFixture();
    externalOwner();
    doubles.session.locale = locale;
    const { input } = renderComposer("Keep the draft");
    expect(input).toBeEnabled();
    expect(screen.queryByText(busyHint)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });

  it("keeps the Codex follower composer enabled without the explanatory hint or busy bar", () => {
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
    expect(
      screen.queryByText("Messages run in Codex, using the model and permissions set there"),
    ).not.toBeInTheDocument();
    expect(input).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: sessionCopy["en-US"].advanced }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/in use in Codex/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("shows stop and keeps unavailable follow-ups unsent during a followed turn", () => {
    continuationFixture();
    doubles.session.canStop = true;
    Object.assign(doubles.session.live!, {
      executionMode: "codex-follower",
      executionLocation: "external",
      status: "running",
      turnId: "followed-turn",
      sendEnabled: false,
      stopEnabled: true,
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
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(input).toHaveValue("Draft message");
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(screen.queryByText(/in use in Codex/i)).not.toBeInTheDocument();
  });
  it("checks Claude on focus and keeps the composer directly available after background retirement", () => {
    continuationFixture();
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    Object.assign(doubles.session.live!, { executionMode: "claude-managed", status: "released" });
    doubles.session.checkContinuation = vi.fn(async () => {});
    const { input } = renderComposer();
    expect(input).toHaveAttribute("placeholder", "Continue this session…");
    fireEvent.focus(input);
    expect(doubles.session.checkContinuation).toHaveBeenCalledOnce();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("preserves a Claude draft and uploaded attachment through an owner conflict", async () => {
    continuationFixture();
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    Object.assign(doubles.session.live!, { executionMode: "claude-managed" });
    doubles.upload.mockResolvedValue(attachment);
    doubles.control.mockResolvedValue(false);
    const { input, form, rerender } = renderComposer("Claude draft");
    fireEvent.change(
      screen.getByLabelText(sessionCopy["en-US"].attachment, { selector: "input" }),
      {
        target: { files: [new File(["abc"], "note.txt", { type: "text/plain" })] },
      },
    );
    await expectUploadedFile("note.txt");
    fireEvent.submit(form);
    await act(async () => {});
    doubles.session.notice = "notDispatched";
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      sendEnabled: false,
      executionLocation: "external",
      ownershipReason: "claude-owner-busy",
      reason: "claude-owner-busy",
    });
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
    expect(input).toHaveValue("Claude draft");
    expect(input).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.queryByText("This session is in use in Claude Code.")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue in Claude Code" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("note.txt")).toBeVisible();
    expect(input.isConnected).toBe(true);
    Object.assign(doubles.session.live!, {
      sendEnabled: true,
      executionLocation: null,
      ownershipReason: null,
      reason: undefined,
    });
    doubles.session.canSend = true;
    doubles.session.notice = "notDispatched";
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Claude draft");
    expect(screen.getByText("note.txt")).toBeVisible();
    fireEvent.submit(screen.getByRole("textbox", { name: "Message" }).closest("form")!);
    await act(async () => {});
    expect(doubles.control).toHaveBeenCalledTimes(2);
    expect(doubles.control.mock.lastCall?.[5]).toEqual({ attachmentIds: ["attachment"] });
  });
  it("checks continuation on focus without presenting resume or handoff confirmation", () => {
    continuationFixture();
    doubles.session.checkContinuation = vi.fn(async () => {});
    const { input } = renderComposer();
    expect(input).toHaveAttribute("placeholder", "Continue this session…");
    fireEvent.focus(input);
    expect(doubles.session.checkContinuation).toHaveBeenCalledOnce();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Resume execution")).not.toBeInTheDocument();
  });
  it("keeps the input mounted and editable through external ownership, then restores only explicit sending", async () => {
    continuationFixture();
    const pending = deferred<boolean>();
    doubles.control.mockReturnValue(pending.promise);
    const { input, form, rerender } = renderComposer("Keep this draft");
    fireEvent.submit(form);
    await act(async () => pending.resolve(false));
    doubles.session.notice = "notDispatched";
    externalOwner();
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
    expect(input).toHaveValue("Keep this draft");
    expect(input).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Fork and continue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue in Codex" })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "Draft edited while occupied" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.submit(form);
    expect(doubles.control).toHaveBeenCalledTimes(1);
    doubles.session.canSend = true;
    Object.assign(doubles.session.live!, {
      sendEnabled: true,
      executionLocation: null,
      ownershipReason: null,
      reason: undefined,
    });
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
    expect(input).toHaveValue("Draft edited while occupied");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(doubles.control).toHaveBeenCalledTimes(1);
  });

  it("offers the host Claude command for unsupported platforms without dispatching", async () => {
    continuationFixture();
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      executionMode: "claude-managed",
      sendEnabled: false,
      reason: "platform-unsupported",
    });
    render(<SessionComposer />);
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    expect(
      screen.getAllByText("Continuing Claude Code sessions here isn't supported on Windows yet"),
    ).toHaveLength(1);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Copy resume command" })).toBeEnabled(),
    );
    expect(doubles.resumeCommand).toHaveBeenCalledExactlyOnceWith(
      "session",
      expect.any(AbortSignal),
    );
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });
  it("offers a verified host command for an unsupported Codex version without dispatching", async () => {
    continuationFixture();
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      sendEnabled: false,
      reason: "codex-cli-version-too-old",
    });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<SessionComposer />);
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    expect(
      screen.getAllByText("Your Codex version is too old. Update it to continue here."),
    ).toHaveLength(1);
    const button = screen.getByRole("button", { name: "Copy resume command" });
    await waitFor(() => expect(button).toBeEnabled());
    expect(doubles.resumeCommand).toHaveBeenCalledWith("session", expect.any(AbortSignal));
    fireEvent.click(button);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "CODEX_HOME='/host/codex' codex resume '00000000-0000-4000-8000-000000000001'",
      ),
    );
    // The desktop app runs on the host, so the help does not point at another computer.
    expect(screen.getByText(/^Open a terminal \(use PowerShell on Windows\)/)).toBeVisible();
    expect(screen.queryByText(/On the computer running AgentKib/)).not.toBeInTheDocument();
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(doubles.navigate).not.toHaveBeenCalled();
  });
  it("keeps ownership passive across selection changes without opening or copying another resume", () => {
    continuationFixture();
    externalOwner();
    const { input, rerender } = renderComposer("Keep owner draft");
    expect(input).toBeEnabled();
    expect(
      screen.queryByRole("button", {
        name: /Continue in Codex|Copy resume command|Fork and continue/,
      }),
    ).not.toBeInTheDocument();
    doubles.session.selected = "next-session";
    doubles.session.current = {
      id: "next-session",
      agent: "codex",
    } as SessionController["current"];
    Object.assign(doubles.session.live!, { sessionId: "next-session" });
    doubles.session.capabilities!.sessionId = "next-session";
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(doubles.resumeCommand).not.toHaveBeenCalled();
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });

  it("keeps a watch-only connected terminal on the ordinary composer without dispatching", () => {
    continuationFixture();
    doubles.session.current = {
      id: "session",
      agent: "claude-code",
    } as SessionController["current"];
    doubles.session.canSend = false;
    Object.assign(doubles.session.live!, {
      executionMode: "claude-follower",
      executionLocation: "terminal",
      terminalSend: false,
      sendEnabled: false,
      reason: undefined,
    });
    const { input, form } = renderComposer("Prepare the next message");
    expect(input).toBeEnabled();
    expect(
      screen.queryByText(sessionContinuationCopy("en-US").terminalWatch),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.submit(form);
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(doubles.resumeCommand).not.toHaveBeenCalled();
  });

  it("keeps the draft editable and send disabled while Claude's terminal model picker is open", () => {
    continuationFixture();
    doubles.session.current = { ...doubles.session.current!, agent: "claude-code" };
    Object.assign(doubles.session.live!, {
      executionMode: "claude-follower",
      executionLocation: "terminal",
      status: "idle",
      reason: "claude-model-picker-open",
      terminalSend: false,
      sendEnabled: false,
    });
    doubles.session.capabilities!.features.send = { available: false };
    doubles.session.canSend = false;
    const { input, form, rerender } = renderComposer("Keep this draft");
    expect(input).toBeEnabled();
    expect(
      screen.queryByText(sessionContinuationCopy("en-US").terminalWatch),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.submit(form);
    expect(doubles.control).not.toHaveBeenCalled();

    Object.assign(doubles.session.live!, {
      reason: undefined,
      terminalSend: true,
      sendEnabled: true,
    });
    doubles.session.capabilities!.features.send = { available: true };
    doubles.session.canSend = true;
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Keep this draft");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("does not offer a forced ownership action even when management permission is absent", () => {
    continuationFixture();
    externalOwner();
    doubles.session.access!.device!.manage = false;
    doubles.session.forkContinuation = vi.fn();
    const { input } = renderComposer();
    expect(input).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /Fork and continue|Continue in Codex/ }),
    ).not.toBeInTheDocument();
    expect(doubles.session.forkContinuation).not.toHaveBeenCalled();
  });

  it("keeps a staged goal when the executor cannot apply it and verifies it on explicit send", async () => {
    grantWorkspaceReferences();
    doubles.session.current = { ...doubles.session.current!, agent: "claude-code" };
    Object.assign(doubles.session.live!, {
      executionMode: "claude-follower",
      executionLocation: "terminal",
    });
    doubles.session.capabilities!.features["goal-set"] = { available: false };
    offerNewSessionDraft("session", {
      text: "Start work",
      files: [],
      goal: { objective: "Finish review" },
    });
    const { rerender } = render(<SessionComposer />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveValue("Start work");
    fireEvent.change(input, { target: { value: "Review the final changes" } });
    fireEvent.submit(input.closest("form")!);
    expect(doubles.control).not.toHaveBeenCalled();
    Object.assign(doubles.session.live!, {
      executionMode: "claude-managed",
      executionLocation: "agentkib",
    });
    doubles.session.capabilities!.features["goal-draft"] = { available: true };
    rerender(<SessionComposer />);
    expect(input).toHaveValue("Review the final changes");
    expect(doubles.control).not.toHaveBeenCalled();
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(doubles.control).toHaveBeenCalledOnce());
    expect(doubles.control.mock.lastCall?.[5]).toEqual({ attachmentIds: [], requiresGoal: true });
  });

  it("retains prepared attachments and references when the terminal accepts only text", async () => {
    continuationFixture();
    grantWorkspaceReferences();
    doubles.session.current = { ...doubles.session.current!, agent: "claude-code" };
    doubles.upload.mockResolvedValue(attachment);
    const { input, form, rerender } = renderComposer();
    fireEvent.change(
      screen.getByLabelText(sessionCopy["en-US"].attachment, { selector: "input" }),
      {
        target: { files: [new File(["abc"], "note.txt", { type: "text/plain" })] },
      },
    );
    await expectUploadedFile("note.txt");
    fireEvent.click(screen.getByRole("button", { name: "Reference file" }));
    Object.assign(doubles.session.live!, {
      executionMode: "claude-follower",
      executionLocation: "terminal",
    });
    Object.assign(doubles.session.capabilities!.features, {
      attachments: { available: false },
      context: { available: false },
      resources: { available: true },
    });
    rerender(<SessionComposer />);
    expect(screen.getByText("note.txt")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.submit(form);
    expect(doubles.control).not.toHaveBeenCalled();
    Object.assign(doubles.session.live!, {
      executionMode: "claude-managed",
      executionLocation: "agentkib",
    });
    Object.assign(doubles.session.capabilities!.features, {
      attachments: { available: true },
      context: { available: true },
    });
    rerender(<SessionComposer />);
    expect(input).toHaveValue("Draft message");
    expect(doubles.control).not.toHaveBeenCalled();
    fireEvent.submit(form);
    await waitFor(() => expect(doubles.control).toHaveBeenCalledOnce());
    expect(doubles.control.mock.lastCall?.[5]).toEqual({
      attachmentIds: ["attachment"],
      resourceIds: ["file"],
      resourceSelections: [expect.any(Symbol)],
    });
  });

  it("retains existing files and resource selections in the same composer while occupied", async () => {
    grantWorkspaceReferences();
    continuationFixture();
    doubles.session.forkContinuation = vi.fn();
    doubles.session.access!.device!.accessMode = "full";
    doubles.upload.mockResolvedValue(attachment);
    const file = new File(["abc"], "branch.txt", { type: "text/plain" });
    const { input, form, rerender } = renderComposer("Draft with context");
    fireEvent.change(
      screen.getByLabelText(sessionCopy["en-US"].attachment, { selector: "input" }),
      {
        target: { files: [file] },
      },
    );
    await expectUploadedFile("branch.txt");
    fireEvent.click(screen.getByRole("button", { name: "Reference file" }));
    externalOwner();
    rerender(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
    expect(screen.getByText("branch.txt")).toBeVisible();
    expect(screen.getByRole("button", { name: "Reference file" })).toBeVisible();
    fireEvent.submit(form);
    expect(doubles.session.forkContinuation).not.toHaveBeenCalled();
    expect(doubles.control).not.toHaveBeenCalled();
    doubles.session.canSend = true;
    Object.assign(doubles.session.live!, {
      sendEnabled: true,
      executionLocation: null,
      ownershipReason: null,
      reason: undefined,
    });
    rerender(<SessionComposer />);
    fireEvent.submit(form);
    await waitFor(() => expect(doubles.control).toHaveBeenCalledTimes(1));
    expect(doubles.control.mock.lastCall?.[5]).toEqual({
      attachmentIds: ["attachment"],
      resourceIds: ["file"],
      resourceSelections: [expect.any(Symbol)],
    });
  });

  it("uploads a transferred attachment to the branch once and permits an attachment-only draft after completion", async () => {
    const file = new File(["abc"], "branch.txt", { type: "text/plain" });
    const upload = deferred<UploadedAttachment>();
    doubles.upload.mockReturnValue(upload.promise);
    doubles.session.takeContinuationDraft = vi
      .fn()
      .mockReturnValueOnce({ files: [file], resources: [], historyReferences: [] });
    const { input, rerender } = renderComposer("");
    expect(doubles.upload).toHaveBeenCalledExactlyOnceWith(
      "session",
      file,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(screen.getByText("branch.txt")).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
    await act(async () => upload.resolve({ ...attachment, id: "branch-attachment" }));
    rerender(<SessionComposer />);
    expect(doubles.upload).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(doubles.control).toHaveBeenCalledWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        { attachmentIds: ["branch-attachment"] },
      ),
    );
  });
  it("keeps a transferred file visible and blocks sending after target upload failure", async () => {
    const file = new File(["abc"], "branch.txt");
    doubles.upload.mockRejectedValue(new Error("upload failed"));
    doubles.session.takeContinuationDraft = vi
      .fn()
      .mockReturnValueOnce({ files: [file], resources: [], historyReferences: [] });
    const { input } = renderComposer("Keep accompanying text");
    expect(
      await screen.findByText(sessionCopy["en-US"].uploadFailed, { selector: '[role="status"]' }),
    ).toBeVisible();
    expect(screen.getByText("branch.txt")).toBeVisible();
    expect(input).toHaveValue("Keep accompanying text");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: `${sessionCopy["en-US"].remove}: branch.txt` }),
    ).toBeEnabled();
  });
  it.each(["codex", "claude-code"] as const)(
    "retains failed transferred files through a %s ownership change, including duplicate names",
    async (agent) => {
      continuationFixture();
      doubles.session.current = { ...doubles.session.current!, agent };
      Object.assign(doubles.session.live!, {
        executionMode: agent === "claude-code" ? "claude-managed" : "codex-managed",
      });
      const files = [new File(["first"], "branch.txt"), new File(["second"], "branch.txt")];
      doubles.upload.mockRejectedValue(new Error("upload failed"));
      doubles.session.takeContinuationDraft = vi
        .fn()
        .mockReturnValueOnce({ files, resources: [], historyReferences: [] });
      doubles.session.forkContinuation = vi.fn(async () => "next-branch");
      const { input, rerender } = renderComposer("Keep accompanying text");
      await waitFor(() =>
        expect(
          screen.getAllByText(sessionCopy["en-US"].uploadFailed, { selector: '[role="status"]' }),
        ).toHaveLength(2),
      );
      expect(screen.getAllByText("branch.txt")).toHaveLength(2);
      expect(input).toHaveValue("Keep accompanying text");
      externalOwner();
      const reason = agent === "claude-code" ? "claude-owner-busy" : "codex-owner-busy";
      Object.assign(doubles.session.live!, { reason, ownershipReason: reason });
      rerender(<SessionComposer />);
      expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
      expect(screen.getAllByText("branch.txt")).toHaveLength(2);
      expect(input).toHaveValue("Keep accompanying text");
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      expect(doubles.session.forkContinuation).not.toHaveBeenCalled();
      expect(doubles.control).not.toHaveBeenCalled();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
    },
  );
  it("retains transferred resource descriptors for reselection and never dispatches source context IDs", () => {
    grantWorkspaceReferences();
    const take = vi.fn().mockReturnValueOnce({
      files: [],
      resources: [
        {
          id: "source-resource",
          kind: "file",
          name: "README",
          available: true,
          navigationId: "source-directory",
        },
      ],
      historyReferences: [],
    });
    doubles.session.takeContinuationDraft = take;
    const { input, rerender } = renderComposer("Keep resource draft");
    expect(screen.getByText(sessionCopy["en-US"].resourceRemoved)).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(doubles.control).not.toHaveBeenCalled();
    rerender(<SessionComposer />);
    expect(take).toHaveBeenCalledTimes(1);
  });
  it("ignores a transferred upload completing after another session is selected", async () => {
    const file = new File(["abc"], "old-branch.txt");
    const upload = deferred<UploadedAttachment>();
    doubles.upload.mockReturnValue(upload.promise);
    doubles.session.takeContinuationDraft = vi
      .fn()
      .mockReturnValueOnce({ files: [file], resources: [], historyReferences: [] });
    const { input, rerender } = renderComposer("Original branch draft");
    expect(screen.getByText("old-branch.txt")).toBeVisible();
    doubles.session.selected = "other";
    doubles.session.current = { ...doubles.session.current!, id: "other" };
    doubles.session.capabilities = { ...doubles.session.capabilities!, sessionId: "other" };
    rerender(<SessionComposer />);
    fireEvent.change(input, { target: { value: "New selection draft" } });
    await act(async () => upload.resolve(attachment));
    expect(screen.queryByText("old-branch.txt")).not.toBeInTheDocument();
    expect(input).toHaveValue("New selection draft");
    expect(doubles.control).not.toHaveBeenCalled();
  });
  it("waits for other controls to finish before consuming and uploading the branch draft", async () => {
    const file = new File(["abc"], "waiting.txt");
    const take = vi
      .fn()
      .mockReturnValueOnce({ files: [file], resources: [], historyReferences: [] });
    doubles.session.takeContinuationDraft = take;
    doubles.session.busy = true;
    doubles.upload.mockResolvedValue(attachment);
    const { rerender } = renderComposer("");
    expect(take).not.toHaveBeenCalled();
    expect(doubles.upload).not.toHaveBeenCalled();
    doubles.session.busy = false;
    rerender(<SessionComposer />);
    await screen.findByText("waiting.txt");
    expect(doubles.upload).toHaveBeenCalledExactlyOnceWith(
      "session",
      file,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(doubles.control).not.toHaveBeenCalled();
  });
  it("sends a new session's first message with workspace references once, after its files upload", async () => {
    grantWorkspaceReferences();
    const file = new File(["abc"], "spec.md", { type: "text/markdown" });
    const upload = deferred<UploadedAttachment>();
    doubles.upload.mockReturnValue(upload.promise);
    offerNewSessionDraft("session", {
      text: "Add rate limiting",
      files: [file],
      resources: [{ id: "draft-resource", kind: "file", name: "README.md", available: true }],
    });
    const { rerender } = render(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Add rate limiting");
    expect(screen.getByText("spec.md")).toBeVisible();
    expect(doubles.control).not.toHaveBeenCalled();
    await act(async () => upload.resolve({ ...attachment, id: "spec" }));
    rerender(<SessionComposer />);
    await waitFor(() =>
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        {
          attachmentIds: ["spec"],
          resourceIds: ["draft-resource"],
          resourceSelections: [expect.any(Symbol)],
        },
      ),
    );
    rerender(<SessionComposer />);
    expect(doubles.control).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("session")).toBeUndefined();
  });
  it("leaves a new session's first message as the draft once it is edited before it can go", async () => {
    doubles.session.canSend = false;
    offerNewSessionDraft("session", { text: "Add rate limiting", files: [] });
    const { rerender } = render(<SessionComposer />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveValue("Add rate limiting");
    fireEvent.change(input, { target: { value: "Add rate limiting per IP" } });
    doubles.session.canSend = true;
    rerender(<SessionComposer />);
    await act(async () => {});
    expect(doubles.control).not.toHaveBeenCalled();
    expect(input).toHaveValue("Add rate limiting per IP");
  });
  it("gives a first message opened long after it was written back unsent", async () => {
    offerNewSessionDraft("session", { text: "Add rate limiting", files: [] }, Date.now() - 120_000);
    render(<SessionComposer />);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Add rate limiting");
    await act(async () => {});
    expect(doubles.control).not.toHaveBeenCalled();
  });

  it("keeps a freshly handed-off manual first draft for an explicit send", async () => {
    grantWorkspaceReferences();
    offerNewSessionDraft(
      "session",
      { text: "Send only by hand", files: [] },
      Date.now(),
      pendingScope("", "device"),
    );
    render(<SessionComposer />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveValue("Send only by hand");
    expect(doubles.control).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(doubles.control).toHaveBeenCalledOnce();
    expect(input).toHaveValue("");
  });

  it("does not carry a first-send grant into a new host boot", async () => {
    doubles.session.access = { ...doubles.session.access!, bootId: "old-boot" };
    doubles.session.canSend = false;
    offerNewSessionDraft("session", { text: "Draft from old boot", files: [] });
    const { rerender } = render(<SessionComposer />);
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveValue("Draft from old boot");

    doubles.session.access = { ...doubles.session.access, bootId: "new-boot" };
    doubles.session.canSend = true;
    await act(async () => rerender(<SessionComposer />));
    expect(doubles.control).not.toHaveBeenCalled();
    expect(input).toHaveValue("Draft from old boot");
  });

  it.each([false, true])(
    "revokes an automatic first send when history is added, even if removed (%s)",
    async (removed) => {
      grantWorkspaceReferences();
      Object.assign(doubles.session.access!, { historySearch: true, historySearchScope: "quotes" });
      doubles.session.canSend = false;
      offerNewSessionDraft("session", { text: "First message with later context", files: [] });
      const { rerender } = render(<SessionComposer />);
      const input = screen.getByRole("textbox", { name: "Message" });
      expect(input).toHaveValue("First message with later context");
      expect(doubles.control).not.toHaveBeenCalled();

      doubles.session.historyReferences = [
        {
          title: "Earlier thread",
          agent: "codex",
          kind: "assistant",
          toolName: null,
          content: "A later quote",
          reference: {
            sessionId: "source",
            recordId: "message",
            chunkId: "chunk",
            sourceRevision: "1",
            start: 0,
            end: 13,
            contentHash: "fixture-hash",
          },
        },
      ];
      await act(async () => rerender(<SessionComposer />));
      expect(
        screen.getByRole("button", { name: "Remove reference: Earlier thread" }),
      ).toBeVisible();
      if (removed) doubles.session.historyReferences = [];
      doubles.session.canSend = true;
      await act(async () => rerender(<SessionComposer />));

      expect(doubles.control).not.toHaveBeenCalled();
      expect(input).toHaveValue("First message with later context");
      if (!removed)
        expect(screen.getByLabelText("Message preview")).toHaveTextContent("A later quote");
      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(doubles.control).toHaveBeenCalledOnce();
    },
  );

  it.each([59_999, 60_000, 70_000])(
    "checks the original first-send expiry when delivery first becomes possible (%d ms)",
    async (elapsed) => {
      const writtenAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(writtenAt);
      try {
        doubles.session.canSend = false;
        offerNewSessionDraft("session", { text: "First message", files: [] });
        const { rerender } = render(<SessionComposer />);
        const input = screen.getByRole("textbox", { name: "Message" });
        expect(takeNewSessionDraft("session")).toBeUndefined();
        expect(input).toHaveValue("First message");
        expect(doubles.control).not.toHaveBeenCalled();

        clock.mockReturnValue(writtenAt + elapsed);
        doubles.session.canSend = true;
        await act(async () => rerender(<SessionComposer />));
        expect(doubles.control).toHaveBeenCalledTimes(elapsed < 60_000 ? 1 : 0);
        if (elapsed >= 60_000) {
          expect(input).toHaveValue("First message");
          await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
        }
        expect(doubles.control).toHaveBeenCalledTimes(1);
        expect(input).toHaveValue("");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("preserves the first draft and its uploaded attachment after its grant expires", async () => {
    const writtenAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(writtenAt);
    const upload = deferred<UploadedAttachment>();
    try {
      const file = new File(["abc"], "first.png", { type: "image/png" });
      doubles.upload.mockReturnValue(upload.promise);
      offerNewSessionDraft("session", { text: "First image", files: [file] });
      render(<SessionComposer />);
      const input = screen.getByRole("textbox", { name: "Message" });
      expect(input).toHaveValue("First image");
      expect(doubles.control).not.toHaveBeenCalled();
      clock.mockReturnValue(writtenAt + 60_000);
      await act(async () => upload.resolve({ ...attachment, id: "written-image" }));
      expect(doubles.control).not.toHaveBeenCalled();
      expect(input).toHaveValue("First image");
      expect(screen.getByRole("listitem", { name: "first.png" })).toBeVisible();

      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith(
        "send",
        undefined,
        undefined,
        undefined,
        undefined,
        { attachmentIds: ["written-image"] },
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each([59_999, 60_000])(
    "rechecks first-send expiry after waiting for settings (%d ms)",
    async (elapsed) => {
      grantWorkspaceReferences();
      const writtenAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(writtenAt);
      const settings = deferred<boolean>();
      doubles.flushModelDraft.mockReturnValueOnce(settings.promise);
      try {
        offerNewSessionDraft("session", { text: "First message after settings", files: [] });
        render(<SessionComposer />);
        const input = screen.getByRole("textbox", { name: "Message" });
        expect(doubles.flushModelDraft).toHaveBeenCalledOnce();
        expect(doubles.control).not.toHaveBeenCalled();

        clock.mockReturnValue(writtenAt + elapsed);
        await act(async () => settings.resolve(true));
        if (elapsed < 60_000) {
          expect(doubles.control).toHaveBeenCalledExactlyOnceWith(
            "send",
            undefined,
            undefined,
            undefined,
            undefined,
            expect.objectContaining({
              draft: expect.objectContaining({
                message: "First message after settings",
                preserveText: false,
              }),
            }),
          );
        } else {
          expect(doubles.control).not.toHaveBeenCalled();
          expect(input).toHaveValue("First message after settings");
          await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
          expect(doubles.control).toHaveBeenCalledOnce();
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("shows a delayed in-place spinner on the send button when sending takes over 300ms", async () => {
    const pendingSend = deferred<boolean>();
    doubles.control.mockReturnValueOnce(pendingSend.promise);
    const { form } = renderComposer("Slow send");
    const sendButton = screen.getByRole("button", { name: "Send" });
    fireEvent.submit(form);
    expect(sendButton).not.toHaveAttribute("aria-busy", "true");
    await waitFor(() => expect(sendButton).toHaveAttribute("aria-busy", "true"));
    await act(async () => pendingSend.resolve(true));
    await waitFor(() => expect(sendButton).not.toHaveAttribute("aria-busy", "true"));
  });

  it("never locks input or send and omits any send outcome notice when a pending receipt exists", () => {
    const receipt = {
      requestId: "req-unconfirmed",
      sessionId: "session",
      kind: "send",
    } as const;
    doubles.session.locale = "zh-CN";
    doubles.session.t = {
      message: "输入消息",
      send: "发送",
      stop: "停止",
    } as SessionController["t"];
    doubles.session.message = "待发草稿";
    doubles.session.selectedOutcomes = [receipt];
    doubles.session.blocksOutcome = () => false;
    doubles.session.canContinueOutcome = () => false;

    const { rerender } = render(<SessionComposer />);
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "待发草稿" } });
    expect(input).not.toHaveAttribute("readonly");
    expect(input).toBeEnabled();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    expect(document.querySelector('[data-slot="send-outcome-notice"]')).toBeNull();
    expect(screen.queryByText(/不会自动重发|上次发送结果尚未确认/)).not.toBeInTheDocument();

    doubles.session.canContinueOutcome = () => true;
    rerender(<SessionComposer />);
    expect(document.querySelector('[data-slot="send-outcome-notice"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "已核对，解锁输入" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });
});

describe("P31 four-state composer primary action, stop-to-resume guard, and Slot B deduplication", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    doubles.panels = null;
    doubles.control.mockResolvedValue(true);
    doubles.runSessionAction.mockResolvedValue({ accepted: true });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  type QueueFixture = {
    sessionId: string;
    paused?: boolean;
    requiresResume?: boolean;
    data: Array<{ id: string; status: "pending" | "dispatched" | "unknown"; text: string }>;
  };

  function setupManagedQueueSession({
    selected = "session",
    agent = "claude-code",
    executionMode = "claude-managed",
    status = "idle",
    paused = true,
    reason = "user-paused",
    includeSchedule = true,
    continueAt = null,
    features = {},
    locale = "en-US",
    queueData = [{ id: "q-1", status: "pending" as const, text: "Next queued prompt" }],
  }: {
    selected?: string;
    agent?: "claude-code" | "codex" | "devin" | "deepseek-harness";
    executionMode?: string;
    status?: string;
    paused?: boolean;
    reason?: string;
    includeSchedule?: boolean;
    continueAt?: number | null;
    features?: Record<
      string,
      {
        available: boolean;
        reason?: string;
        attachmentKinds?: { image?: boolean; files?: boolean };
      }
    >;
    locale?: "zh-CN" | "zh-Hant" | "ja-JP" | "en-US";
    queueData?: QueueFixture["data"];
  } = {}) {
    const queueRead = deferred<QueueFixture>();
    const sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
    const labels = {
      "zh-CN": { message: "输入消息", send: "发送", stop: "停止" },
      "zh-Hant": { message: "輸入訊息", send: "傳送", stop: "停止" },
      "ja-JP": { message: "メッセージ", send: "送信", stop: "停止" },
      "en-US": { message: "Message", send: "Send", stop: "Stop" },
    }[locale];
    doubles.session = {
      selected,
      locale,
      online: true,
      busy: false,
      controlReady: true,
      t: labels as SessionController["t"],
      current: {
        id: selected,
        agent,
        workspace_id: "workspace",
      } as SessionController["current"],
      canSend: status === "idle",
      canStop: status === "running",
      control: doubles.control,
      runSessionAction: doubles.runSessionAction,
      access: {
        protocolVersion: 2,
        status: "approved",
        experimentalEnabled: true,
        device: {
          id: "dev-1",
          accessMode: "full",
          send: true,
          attachments: true,
          advancedControl: true,
        },
      } as SessionController["access"],
      live: {
        sessionId: selected,
        revision: 4,
        status,
        executionMode,
        executionLocation: "agentkib",
        turnId: status === "running" ? "turn-1" : undefined,
        sendEnabled: status === "idle",
        approvals: [],
        questions: [],
        ...(includeSchedule
          ? paused
            ? { schedule: { paused: true, reason, revision: 4 } }
            : { schedule: { paused: false, revision: 4 } }
          : {}),
        ...(continueAt !== null
          ? {
              usageLimit: {
                agent,
                message: "Usage limit",
                kind: "weekly",
                scope: null,
                resetsAt: continueAt,
                continueAt,
                manual: null,
                autoContinues: 0,
              },
            }
          : {}),
      } as unknown as SessionController["live"],
      capabilities: {
        sessionId: selected,
        status,
        ...(!includeSchedule && {
          schedule: { paused, reason: paused ? reason : null, revision: 4 },
        }),
        features: {
          attachments: { available: true },
          context: { available: true },
          steer: { available: true },
          "queue-add": { available: true },
          "queue-list": { available: true },
          "queue-delete": { available: true },
          "queue-resume": { available: paused },
          "stop-pauses-queue": { available: true },
          stop: { available: status === "running" },
          ...features,
        },
      } as unknown as SessionController["capabilities"],
      client: {
        sessionQueue,
        uploadAttachment: doubles.upload,
        request: vi.fn(),
      } as unknown as SessionController["client"],
    };
    const resolveQueue = async (override?: Partial<QueueFixture>) => {
      await act(async () => {
        queueRead.resolve({
          sessionId: selected,
          paused,
          requiresResume: paused,
          data: queueData,
          ...override,
        });
        await queueRead.promise;
      });
    };
    return { sessionQueue, resolveQueue };
  }

  it("keeps a first draft manual while a serial backlog owns the send action", async () => {
    const { resolveQueue } = setupManagedQueueSession({
      agent: "devin",
      executionMode: "devin-print",
      status: "idle",
      paused: false,
      queueData: [{ id: "existing", text: "Earlier work", status: "pending" }],
    });
    doubles.session.access = { ...doubles.session.access!, bootId: "boot" };
    doubles.session.canSend = false;
    offerNewSessionDraft("session", { text: "First message", files: [] });
    const { rerender } = render(<SessionComposer />);
    await resolveQueue();
    doubles.session.canSend = true;
    await act(async () => rerender(<SessionComposer />));

    const input = screen.getByRole("textbox", { name: "Message" });
    expect(doubles.control).not.toHaveBeenCalled();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    expect(input).toHaveValue("First message");

    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
      text: "First message",
    });
  });

  it.each([
    ["zh-CN", "恢复队列", "发送"],
    ["zh-Hant", "恢復佇列", "傳送"],
    ["ja-JP", "キューを再開", "送信"],
    ["en-US", "Resume queue", "Send"],
  ] as const)(
    "shows amber ▶ (%s) on idle paused empty draft, switches immediately on draft/attachment/resource/reference, never triggers on Enter, and restores ▶ at 0ms when cleared",
    async (locale, resumeLabel, sendLabel) => {
      const { resolveQueue } = setupManagedQueueSession({ locale });
      const { rerender } = render(<SessionComposer />);
      await resolveQueue();

      const resumeBtn = screen.getByRole("button", { name: resumeLabel });
      expect(resumeBtn).toHaveAttribute("data-kind", "resume");
      expect(resumeBtn).toHaveAttribute("type", "button");
      expect(resumeBtn).toBeEnabled();
      expect(resumeBtn).not.toHaveAttribute("data-guard");

      // Empty draft Enter inside textarea must NEVER trigger queue-resume.
      const input = screen.getByRole("textbox");
      act(() => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();

      // Typing immediately switches ▶ -> ↑ Send; clearing returns to ▶ at 0ms (no cooling guard).
      act(() => {
        fireEvent.change(input, { target: { value: "Hello" } });
      });
      expect(screen.getByRole("button", { name: sendLabel })).toHaveAttribute("data-kind", "send");
      expect(screen.queryByRole("button", { name: resumeLabel })).not.toBeInTheDocument();

      act(() => {
        fireEvent.change(input, { target: { value: "" } });
      });
      const restored = screen.getByRole("button", { name: resumeLabel });
      expect(restored).toBeEnabled();
      expect(restored).not.toHaveAttribute("data-guard");

      // Attaching a resource switches ▶ -> ↑ (draft is no longer empty).
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Reference file" }));
      });
      expect(screen.queryByRole("button", { name: resumeLabel })).not.toBeInTheDocument();

      // Adding a history reference also makes draft non-empty (after resetting resources via new session).
      const next = setupManagedQueueSession({ selected: "session-ref", locale });
      doubles.session.historyReferences = [
        {
          id: "ref-1",
          content: "Quoted message",
          reference: { kind: "message", sessionId: "session-ref", messageId: "m-1" },
        },
      ] as unknown as SessionController["historyReferences"];
      rerender(<SessionComposer />);
      await next.resolveQueue();
      expect(screen.queryByRole("button", { name: resumeLabel })).not.toBeInTheDocument();

      // Removing history references restores ▶; explicit click triggers queue-resume.
      doubles.session.historyReferences = [];
      rerender(<SessionComposer />);
      const finalResume = screen.getByRole("button", { name: resumeLabel });
      expect(finalResume).toBeEnabled();
      await act(async () => {
        fireEvent.click(finalResume);
        await Promise.resolve();
      });
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
    },
  );

  it.each([
    ["codex", "codex-managed"],
    ["claude-code", "claude-managed"],
  ] as const)(
    "keeps the %s submit control safe during upload failure and retry",
    async (agent, executionMode) => {
      const first = deferred<UploadedAttachment>();
      const retry = deferred<UploadedAttachment>();
      const second = deferred<UploadedAttachment>();
      const image = new File(["image"], "image.png", { type: "image/png" });
      const extra = new File(["extra"], "extra.png", { type: "image/png" });
      const uploaded = {
        ...attachment,
        id: "image-id",
        name: image.name,
        mime: image.type,
        size: image.size,
      };
      doubles.upload
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(retry.promise)
        .mockReturnValueOnce(second.promise);
      const { resolveQueue } = setupManagedQueueSession({
        agent,
        executionMode,
        status: "running",
        paused: false,
        queueData: [],
        features: {
          "queue-add": { available: true, attachmentKinds: { image: true, files: false } },
        },
      });
      render(<SessionComposer />);
      await resolveQueue();
      const editor = screen.getByRole("textbox", { name: "Message" });
      const form = editor.closest("form")!;
      const queueButton = () =>
        screen.getByRole("button", { name: "Queue for automatic execution" });
      const select = (file: File) =>
        fireEvent.change(screen.getByLabelText("Add attachments", { selector: "input" }), {
          target: { files: [file] },
        });
      const assertBlocked = () => {
        const submit = within(form).getByRole("button", { name: "Send" });
        expect(submit).toHaveAttribute("type", "submit");
        expect(submit).toBeDisabled();
        fireEvent.click(submit);
        fireEvent.keyDown(editor, { key: "Enter" });
        fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
        fireEvent.submit(form);
        expect(doubles.control).not.toHaveBeenCalled();
        expect(doubles.runSessionAction).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
      };

      fireEvent.change(editor, { target: { value: "Draft" } });
      expect(queueButton()).toBeEnabled();
      select(image);
      expect(doubles.upload).toHaveBeenCalledExactlyOnceWith(
        "session",
        image,
        expect.any(Function),
        expect.any(AbortSignal),
      );
      // The main control was submit before the upload, and remains submit before any response.
      expect(within(form).getByRole("button", { name: "Send" })).toBeDisabled();
      await act(async () => first.reject(new Error("upload failed")));
      assertBlocked();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
      expect(doubles.upload.mock.calls[1]?.[1]).toBe(image);
      assertBlocked();
      await act(async () => retry.resolve(uploaded));
      expect(queueButton()).toBeEnabled();

      select(extra);
      await act(async () => second.reject(new Error("upload failed")));
      assertBlocked();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Remove attachment: extra.png" })),
      );
      expect(queueButton()).toBeEnabled();
      await act(async () => fireEvent.click(queueButton()));
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
        text: "Draft",
        attachmentIds: [uploaded.id],
      });
      expect(doubles.control).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      label: "Claude with live.schedule",
      agent: "claude-code" as const,
      executionMode: "claude-managed" as const,
      includeSchedule: true,
    },
    {
      label: "Codex with schedule from capabilities",
      agent: "codex" as const,
      executionMode: "codex-managed" as const,
      includeSchedule: false,
    },
  ])(
    "enforces the 800ms ■ → ▶ cooldown guard on $label, requires a fresh press after cooldown, ignores keyboard repeat, and resets on session switch",
    async ({ agent, executionMode, includeSchedule }) => {
      vi.useFakeTimers();
      try {
        const { resolveQueue } = setupManagedQueueSession({
          agent,
          executionMode,
          includeSchedule,
          status: "running",
          paused: false,
          features: { "queue-resume": { available: false } },
        });
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          provider: sessionProviderDeclaration(agent),
        } as unknown as SessionController["capabilities"];
        const stopDone = deferred<boolean>();
        doubles.control.mockReturnValueOnce(stopDone.promise);
        const { rerender } = render(<SessionComposer />);
        await resolveQueue({ paused: false, requiresResume: false });

        const stopBtn = screen.getByRole("button", { name: "Stop" });
        expect(stopBtn).toHaveAttribute("data-kind", "stop");

        // Keyboard repeat on ■ must be ignored.
        act(() => {
          fireEvent.keyDown(stopBtn, { key: "Enter", repeat: true });
        });
        expect(doubles.control).not.toHaveBeenCalled();

        // Clicking ■ arms the stop-to-resume guard.
        await act(async () => {
          fireEvent.click(stopBtn);
          stopDone.resolve(true);
          await stopDone.promise;
        });
        expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");

        // Host settles to idle paused queue -> frame 0 immediately renders cooling ▶ (disabled, no title, ring shown).
        const pausedRead = deferred<QueueFixture>();
        vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(pausedRead.promise);
        doubles.session = {
          ...doubles.session,
          canSend: true,
          canStop: false,
          live: {
            ...doubles.session.live!,
            status: "idle",
            revision: 5,
            turnId: undefined,
            sendEnabled: true,
            ...(includeSchedule
              ? { schedule: { paused: true, reason: "user-paused", revision: 5 } }
              : {}),
          } as unknown as SessionController["live"],
          capabilities: {
            ...doubles.session.capabilities!,
            status: "idle",
            ...(!includeSchedule && {
              schedule: { paused: true, reason: "user-paused", revision: 5 },
            }),
            features: {
              ...doubles.session.capabilities!.features,
              stop: { available: false },
              "queue-resume": { available: true },
            },
          } as unknown as SessionController["capabilities"],
        };
        rerender(<SessionComposer />);
        await act(async () => {
          pausedRead.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q-1", status: "pending", text: "Next queued prompt" }],
          });
          await pausedRead.promise;
        });

        const coolingResume = screen.getByRole("button", { name: "Resume queue" });
        expect(coolingResume).toHaveAttribute("data-kind", "resume");
        expect(coolingResume).toHaveAttribute("data-guard", "cooling");
        expect(coolingResume).toBeDisabled();
        expect(coolingResume).not.toHaveAttribute("title");
        expect(
          document.querySelector('[data-slot="composer-resume-guard-ring"]'),
        ).toBeInTheDocument();

        // Immediate click and rapid clicks at 200ms and 500ms are blocked.
        act(() => {
          fireEvent.click(coolingResume);
          vi.advanceTimersByTime(200);
          fireEvent.click(coolingResume);
          vi.advanceTimersByTime(300);
          fireEvent.click(coolingResume);
        });
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        // Pointer pressed at 500ms and released AFTER 800ms must still NOT trigger ▶.
        const shell = coolingResume.parentElement!;
        act(() => {
          fireEvent.pointerDown(shell);
          vi.advanceTimersByTime(350);
        });
        expect(coolingResume).toBeEnabled();
        expect(coolingResume).not.toHaveAttribute("data-guard");
        expect(coolingResume).toHaveAttribute("title", "Resume queue");
        await act(async () => {
          fireEvent.pointerUp(shell);
          fireEvent.click(coolingResume);
          await Promise.resolve();
        });
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        // Fresh press and release after cooldown triggers queue-resume once.
        const resumeDone = deferred<{ accepted: boolean }>();
        doubles.runSessionAction.mockReturnValueOnce(resumeDone.promise);
        await act(async () => {
          fireEvent.pointerDown(shell);
          fireEvent.pointerUp(shell);
          fireEvent.click(coolingResume);
          resumeDone.resolve({ accepted: true });
          await resumeDone.promise;
        });
        expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});

        // Switching sessions during cooling immediately clears cooldown on the next already-paused session.
        const s2 = setupManagedQueueSession({
          selected: "session-2",
          agent,
          executionMode,
          includeSchedule,
          status: "running",
          paused: false,
          features: { "queue-resume": { available: false } },
        });
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          provider: sessionProviderDeclaration(agent),
        } as unknown as SessionController["capabilities"];
        const stop2Done = deferred<boolean>();
        doubles.control.mockReturnValueOnce(stop2Done.promise);
        rerender(<SessionComposer />);
        await s2.resolveQueue({ paused: false, requiresResume: false });
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Stop" }));
          stop2Done.resolve(true);
          await stop2Done.promise;
        });
        const s2Paused = deferred<QueueFixture>();
        vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(s2Paused.promise);
        doubles.session = {
          ...doubles.session,
          canSend: true,
          canStop: false,
          live: {
            ...doubles.session.live!,
            status: "idle",
            revision: 6,
            turnId: undefined,
            ...(includeSchedule
              ? { schedule: { paused: true, reason: "user-paused", revision: 6 } }
              : {}),
          } as unknown as SessionController["live"],
          capabilities: {
            ...doubles.session.capabilities!,
            status: "idle",
            ...(!includeSchedule && {
              schedule: { paused: true, reason: "user-paused", revision: 6 },
            }),
            features: {
              ...doubles.session.capabilities!.features,
              stop: { available: false },
              "queue-resume": { available: true },
            },
          } as unknown as SessionController["capabilities"],
        };
        rerender(<SessionComposer />);
        await act(async () => {
          s2Paused.resolve({
            sessionId: "session-2",
            paused: true,
            requiresResume: true,
            data: [{ id: "q-2", status: "pending", text: "S2 item" }],
          });
          await s2Paused.promise;
        });
        expect(screen.getByRole("button", { name: "Resume queue" })).toHaveAttribute(
          "data-guard",
          "cooling",
        );

        const s3 = setupManagedQueueSession({
          selected: "session-3",
          agent,
          executionMode,
          includeSchedule,
          status: "idle",
          paused: true,
        });
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          provider: sessionProviderDeclaration(agent),
        } as unknown as SessionController["capabilities"];
        rerender(<SessionComposer />);
        await s3.resolveQueue();
        const s3Resume = screen.getByRole("button", { name: "Resume queue" });
        expect(s3Resume).toBeEnabled();
        expect(s3Resume).not.toHaveAttribute("data-guard");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retires an explicit live pause end before the queue and capabilities can catch up", async () => {
    const { resolveQueue, sessionQueue } = setupManagedQueueSession({ includeSchedule: true });
    const { rerender } = render(<SessionComposer />);
    await resolveQueue();

    const oldResume = screen.getByRole("button", { name: "Resume queue" });
    expect(oldResume).toBeEnabled();
    fireEvent.mouseDown(oldResume);
    const pending = deferred<QueueFixture>();
    sessionQueue.mockReturnValue(pending.promise);
    doubles.session.live = {
      ...doubles.session.live!,
      revision: 5,
      schedule: { paused: false, reason: null, revision: 5 },
    };
    rerender(<SessionComposer />);
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    fireEvent.click(oldResume);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();

    doubles.session.live = {
      ...doubles.session.live!,
      revision: 6,
      schedule: { paused: true, reason: "user-paused", revision: 6 },
    };
    rerender(<SessionComposer />);
    await act(async () => {
      pending.resolve({
        sessionId: "session",
        paused: true,
        requiresResume: true,
        data: [{ id: "q-2", status: "pending", text: "New paused batch" }],
      });
      await pending.promise;
    });
    const nextResume = screen.getByRole("button", { name: "Resume queue" });
    expect(nextResume).toBeEnabled();
    fireEvent.mouseUp(nextResume);
    fireEvent.click(nextResume);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
    fireEvent.mouseDown(nextResume);
    await act(async () => fireEvent.click(nextResume));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
  });

  it("preserves the first press when the same paused schedule briefly disappears", async () => {
    const { resolveQueue } = setupManagedQueueSession({ includeSchedule: true });
    const { rerender } = render(<SessionComposer />);
    await resolveQueue();

    const schedule = doubles.session.live!.schedule;
    fireEvent.mouseDown(screen.getByRole("button", { name: "Resume queue" }));
    doubles.session.live = { ...doubles.session.live!, schedule: undefined };
    rerender(<SessionComposer />);
    doubles.session.live = { ...doubles.session.live!, schedule };
    rerender(<SessionComposer />);
    await resolveQueue();

    const resume = screen.getByRole("button", { name: "Resume queue" });
    expect(resume).toBeEnabled();
    fireEvent.mouseUp(resume);
    await act(async () => fireEvent.click(resume));
    expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
  });

  it("withdraws queue resume when the live writer is explicitly read-only", async () => {
    const { resolveQueue } = setupManagedQueueSession({ includeSchedule: true });
    const { rerender } = render(<SessionComposer />);
    await resolveQueue();

    expect(screen.getByRole("button", { name: "Resume queue" })).toBeEnabled();
    doubles.session.live = {
      ...doubles.session.live!,
      reason: "session-read-only",
      sendEnabled: false,
    };
    rerender(<SessionComposer />);

    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });

  it("keeps full 800ms cooling across an intermediate idle frame with stale snapshot and delayed capabilities or delayed queue re-read", async () => {
    vi.useFakeTimers();
    try {
      // 1. Claude real-host order: ■ -> busy disabled ↑ -> idle with stale unpaused schedule & capabilities -> paused read arrives -> capabilities arrive later -> ▶ starts full 800ms cooling from zero.
      const claude = setupManagedQueueSession({
        selected: "claude-delayed",
        agent: "claude-code",
        executionMode: "claude-managed",
        includeSchedule: true,
        status: "running",
        paused: false,
        features: { "queue-resume": { available: false } },
      });
      const stopClaude = deferred<boolean>();
      doubles.control.mockReturnValueOnce(stopClaude.promise);
      const { rerender } = render(<SessionComposer />);
      await claude.resolveQueue({ paused: false, requiresResume: false });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
        stopClaude.resolve(true);
        await stopClaude.promise;
      });

      // Busy intermediate frame before idle arrives: button switches to disabled ↑.
      doubles.session = {
        ...doubles.session,
        busy: true,
        canStop: false,
      };
      rerender(<SessionComposer />);
      expect(document.querySelector('[data-slot="composer-primary-action"]')).toHaveAttribute(
        "data-kind",
        "send",
      );

      // Idle frame arrives before paused schedule and before queue-resume capability updates; post-stop queue read is in flight.
      const claudePausedRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(claudePausedRead.promise);
      doubles.session = {
        ...doubles.session,
        busy: false,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 5,
          turnId: undefined,
          sendEnabled: true,
          schedule: { paused: false, revision: 4 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "running",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: false, reason: "operation-unavailable" },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      act(() => {
        vi.advanceTimersByTime(120);
      });

      // Post-stop queue read returns paused BEFORE capabilities catch up.
      await act(async () => {
        claudePausedRead.resolve({
          sessionId: "claude-delayed",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-c1", status: "pending", text: "Queued Claude step" }],
        });
        await claudePausedRead.promise;
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();

      // Capabilities and paused schedule arrive -> ▶ appears for the first time and must count a full 800ms from zero.
      const claudeScheduleRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(
        claudeScheduleRead.promise,
      );
      doubles.session = {
        ...doubles.session,
        live: {
          ...doubles.session.live!,
          revision: 6,
          schedule: { paused: true, reason: "user-paused", revision: 6 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          features: {
            ...doubles.session.capabilities!.features,
            "queue-resume": { available: true },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        claudeScheduleRead.resolve({
          sessionId: "claude-delayed",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-c1", status: "pending", text: "Queued Claude step" }],
        });
        await claudeScheduleRead.promise;
      });

      const claudeResume = screen.getByRole("button", { name: "Resume queue" });
      expect(claudeResume).toHaveAttribute("data-guard", "cooling");
      expect(claudeResume).toBeDisabled();
      act(() => {
        vi.advanceTimersByTime(799);
      });
      expect(claudeResume).toHaveAttribute("data-guard", "cooling");
      expect(claudeResume).toBeDisabled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(claudeResume).toBeEnabled();
      expect(claudeResume).not.toHaveAttribute("data-guard");

      // 2. The pause arrives through capabilities while the post-stop queue read is pending.
      for (const [id, agent, executionMode] of [
        ["dsh-delayed", "deepseek-harness", "dsh-follower"],
        ["codex-delayed", "codex", "codex-managed"],
      ] as const) {
        const host = setupManagedQueueSession({
          selected: id,
          agent,
          executionMode,
          includeSchedule: false,
          status: "running",
          paused: false,
          features: { "queue-resume": { available: false } },
        });
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          provider: sessionProviderDeclaration(agent),
        } as unknown as SessionController["capabilities"];
        const stopHost = deferred<boolean>();
        doubles.control.mockReturnValueOnce(stopHost.promise);
        rerender(<SessionComposer />);
        await host.resolveQueue({ paused: false, requiresResume: false });

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Stop" }));
          stopHost.resolve(true);
          await stopHost.promise;
        });

        const delayedRead = deferred<QueueFixture>();
        vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(delayedRead.promise);
        doubles.session = {
          ...doubles.session,
          canSend: true,
          canStop: false,
          live: {
            ...doubles.session.live!,
            status: "idle",
            revision: 5,
            turnId: undefined,
            sendEnabled: true,
          } as unknown as SessionController["live"],
          capabilities: {
            ...doubles.session.capabilities!,
            status: "idle",
            features: {
              ...doubles.session.capabilities!.features,
              stop: { available: false },
              "queue-resume": { available: true },
            },
          } as unknown as SessionController["capabilities"],
        };
        rerender(<SessionComposer />);
        // Pre-stop snapshot must not clear the guard while the post-stop read is pending.
        act(() => {
          vi.advanceTimersByTime(250);
        });
        expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();

        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          schedule: { paused: true, reason: "user-paused", revision: 5 },
        };
        vi.mocked(doubles.session.client!.sessionQueue).mockReturnValue(delayedRead.promise);
        rerender(<SessionComposer />);
        await act(async () => {
          delayedRead.resolve({
            sessionId: id,
            paused: true,
            requiresResume: true,
            data: [{ id: `q-${id}`, status: "pending", text: "Delayed paused item" }],
          });
          await delayedRead.promise;
        });

        const resumeBtn = screen.getByRole("button", { name: "Resume queue" });
        expect(resumeBtn).toHaveAttribute("data-guard", "cooling");
        expect(resumeBtn).toBeDisabled();
        act(() => {
          vi.advanceTimersByTime(799);
        });
        expect(resumeBtn).toHaveAttribute("data-guard", "cooling");
        expect(resumeBtn).toBeDisabled();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(resumeBtn).toBeEnabled();
        expect(resumeBtn).not.toHaveAttribute("data-guard");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears an armed stop guard when a new turn starts before ▶ appears so a later explicit pause is immediately clickable", async () => {
    vi.useFakeTimers();
    try {
      const { resolveQueue } = setupManagedQueueSession({
        selected: "new-turn-clears-guard",
        agent: "codex",
        executionMode: "codex-managed",
        includeSchedule: false,
        status: "running",
        paused: false,
        features: { "queue-resume": { available: false } },
      });
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        provider: sessionProviderDeclaration("codex"),
      } as unknown as SessionController["capabilities"];
      const stopDone = deferred<boolean>();
      doubles.control.mockReturnValueOnce(stopDone.promise);
      const { rerender } = render(<SessionComposer />);
      await resolveQueue({ paused: false, requiresResume: false });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
        stopDone.resolve(true);
        await stopDone.promise;
      });

      // Settles idle with paused pending queue, but queue-resume is unavailable so ▶ does not appear and guard stays armed.
      const unconfirmedPaused = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(
        unconfirmedPaused.promise,
      );
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 5,
          turnId: undefined,
          sendEnabled: true,
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: false, reason: "control-outcome-unconfirmed" },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        unconfirmedPaused.resolve({
          sessionId: "new-turn-clears-guard",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-1", status: "pending", text: "Paused while unconfirmed" }],
        });
        await unconfirmedPaused.promise;
      });
      expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();

      // A new turn starts -> startedNewTurn clears the armed stop guard.
      const runningAgainRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(runningAgainRead.promise);
      doubles.session = {
        ...doubles.session,
        canSend: false,
        canStop: true,
        live: {
          ...doubles.session.live!,
          status: "running",
          revision: 6,
          turnId: "turn-2",
          sendEnabled: false,
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "running",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: true },
            "queue-resume": { available: false },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        runningAgainRead.resolve({
          sessionId: "new-turn-clears-guard",
          paused: false,
          requiresResume: false,
          data: [{ id: "q-1", status: "pending", text: "Still queued" }],
        });
        await runningAgainRead.promise;
      });

      // The new turn ends in a system auto-pause (without clicking ■) -> ▶ is immediately clickable at 0ms.
      const laterSystemPause = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(laterSystemPause.promise);
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 7,
          turnId: undefined,
          sendEnabled: true,
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          schedule: { paused: true, reason: "user-paused", revision: 7 },
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: true },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        laterSystemPause.resolve({
          sessionId: "new-turn-clears-guard",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-1", status: "pending", text: "Paused by host limit" }],
        });
        await laterSystemPause.promise;
      });

      const resumeNow = screen.getByRole("button", { name: "Resume queue" });
      expect(resumeNow).toBeEnabled();
      expect(resumeNow).not.toHaveAttribute("data-guard");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never shows ▶ on older hosts without stop-pauses-queue, native queues without queue-resume, unconfirmed host queues, or usage-limit auto-continue", async () => {
    // 1. Older host (no stop-pauses-queue) -> composer stays disabled ↑, queue card keeps its standalone Resume button.
    const older = setupManagedQueueSession({
      selected: "older",
      features: { "stop-pauses-queue": { available: false }, "queue-resume": { available: true } },
    });
    const { rerender } = render(<SessionComposer />);
    await older.resolveQueue();
    const olderPrimary = document.querySelector<HTMLButtonElement>(
      '[data-slot="composer-primary-action"]',
    )!;
    expect(olderPrimary).toHaveAttribute("data-kind", "send");
    expect(olderPrimary).toBeDisabled();
    expect(
      within(screen.getByRole("region", { name: "Queued messages" })).getByRole("button", {
        name: "Resume queue",
      }),
    ).toBeEnabled();

    // 2. Native queues (Codex follower / DSH native / Claude terminal) without queue-resume -> disabled ↑.
    for (const [id, agent, executionMode] of [
      ["codex-native", "codex", "codex-follower"],
      ["dsh-native", "deepseek-harness", "dsh-follower"],
      ["claude-term", "claude-code", "claude-follower"],
    ] as const) {
      setupManagedQueueSession({
        selected: id,
        agent,
        executionMode,
        features: {
          "stop-pauses-queue": { available: false },
          "queue-resume": { available: false },
        },
      });
      rerender(<SessionComposer />);
      expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    }

    // 3. Unconfirmed host queue (stop-pauses-queue true, queue-resume false) -> disabled ↑.
    const unconfirmed = setupManagedQueueSession({
      selected: "unconfirmed",
      reason: "control-outcome-unconfirmed",
      features: {
        "stop-pauses-queue": { available: true },
        "queue-resume": { available: false, reason: "control-outcome-unconfirmed" },
      },
    });
    rerender(<SessionComposer />);
    await unconfirmed.resolveQueue();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    // 4. Usage-limit with continueAt != null -> disabled ↑ (queue card stays amber).
    const quotaWait = setupManagedQueueSession({
      selected: "quota-wait",
      reason: "usage-limit",
      includeSchedule: true,
      continueAt: Date.now() + 60_000,
      features: { "stop-pauses-queue": { available: true }, "queue-resume": { available: true } },
    });
    rerender(<SessionComposer />);
    await quotaWait.resolveQueue();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("keeps Slot B deduplicated steadily while typing and restores Slot B Resume only when the composer is replaced", async () => {
    const { resolveQueue } = setupManagedQueueSession({
      locale: "zh-CN",
      reason: "user-paused",
      includeSchedule: true,
    });
    function Harness({ locked = false }: { locked?: boolean }) {
      const [inlineRecovery, setInlineRecovery] = useState<string>();
      const s = doubles.session as SessionController;
      return (
        <div>
          <SessionUnavailableSlot
            sessionId={s.selected}
            access={s.access!}
            live={s.live}
            capabilities={s.capabilities}
            client={s.client}
            online={s.online}
            controlReady={s.controlReady}
            hasPendingQueue
            inlineQueueRecovery={inlineRecovery === s.selected}
            busy={s.busy}
            locale={s.locale}
            refresh={async () => undefined}
            runSessionAction={s.runSessionAction}
          />
          <InlineQueueRecoveryContext value={setInlineRecovery}>
            <SessionComposer
              renderWriteLock={
                locked ? () => <div data-testid="lock-card">写入锁定</div> : undefined
              }
            />
          </InlineQueueRecoveryContext>
        </div>
      );
    }

    const { rerender } = render(<Harness />);
    await resolveQueue();

    // Composer visible + paused -> ▶ in composer, NO Slot B Resume button.
    expect(screen.getByRole("button", { name: "恢复队列" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();

    // Typing switches ▶ -> ↑, but Slot B MUST NOT pop out a duplicate Resume button.
    const input = screen.getByRole("textbox", { name: "输入消息" });
    act(() => {
      fireEvent.change(input, { target: { value: "Typing a draft" } });
    });
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();

    // Composer replaced by write-lock card -> Slot B immediately surfaces its single Resume button.
    rerender(<Harness locked />);
    expect(screen.getByTestId("lock-card")).toBeVisible();
    expect(screen.getByRole("button", { name: "恢复" })).toBeEnabled();

    // Special pause reason with composer visible keeps Slot B reason copy without a duplicate Resume button.
    act(() => {
      fireEvent.change(input, { target: { value: "" } });
    });
    const authPaused = setupManagedQueueSession({
      selected: "auth-paused",
      locale: "zh-CN",
      reason: "claude-auth-failed",
      includeSchedule: true,
    });
    doubles.session.live = {
      ...doubles.session.live!,
      reason: "claude-auth-failed",
    } as unknown as SessionController["live"];
    rerender(<Harness locked={false} />);
    await authPaused.resolveQueue();
    expect(screen.queryByRole("button", { name: "恢复队列" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(screen.getByText("未登录")).toBeVisible();
  });

  it("lets Slot B consume the composer queue snapshot instead of stale fallback evidence", async () => {
    const { resolveQueue } = setupManagedQueueSession({ queueData: [] });
    function Harness() {
      const [inlineRecovery, setInlineRecovery] = useState<string>();
      const [queueSnapshot, setQueueSnapshot] = useState<InlineQueueSnapshot>();
      const s = doubles.session as SessionController;
      return (
        <InlineQueueRecoveryContext value={setInlineRecovery}>
          <InlineQueueSnapshotContext value={setQueueSnapshot}>
            <SessionUnavailableSlot
              sessionId={s.selected}
              access={s.access!}
              live={s.live}
              capabilities={s.capabilities}
              client={s.client}
              online={s.online}
              controlReady={s.controlReady}
              hasPendingQueue
              queueSnapshot={queueSnapshot}
              inlineQueueRecovery={inlineRecovery === s.selected}
              busy={s.busy}
              locale={s.locale}
              refresh={async () => undefined}
              runSessionAction={s.runSessionAction}
            />
            <SessionComposer renderWriteLock={() => <div data-testid="lock-card">写入锁定</div>} />
          </InlineQueueSnapshotContext>
        </InlineQueueRecoveryContext>
      );
    }

    render(<Harness />);
    expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
    await resolveQueue();

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
    });
  });

  it("shows the delayed busy spinner on ▶ only when queue-resume stays in flight for 300ms (U44)", async () => {
    vi.useFakeTimers();
    try {
      const { resolveQueue } = setupManagedQueueSession({ selected: "busy-resume" });
      const pending = deferred<{ accepted: boolean }>();
      doubles.runSessionAction.mockReturnValueOnce(pending.promise);
      render(<SessionComposer />);
      await resolveQueue();

      const btn = screen.getByRole("button", { name: "Resume queue" });
      act(() => {
        fireEvent.click(btn);
      });
      expect(btn).toBeDisabled();
      expect(btn).not.toHaveAttribute("aria-busy");

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(btn).toHaveAttribute("aria-busy", "true");

      await act(async () => {
        pending.resolve({ accepted: true });
        await pending.promise;
      });
      expect(btn).not.toHaveAttribute("aria-busy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the stop-to-resume guard when ■ settles to idle without pausing (or stop returns false) so a a later explicit pause opens Resume immediately", async () => {
    vi.useFakeTimers();
    try {
      // 1. Running with empty queue -> click ■ -> settles idle unpaused -> 60s later a person pauses the queue -> ▶ is 0ms clickable.
      const { resolveQueue } = setupManagedQueueSession({
        selected: "empty-stop",
        status: "running",
        paused: false,
        queueData: [],
        features: { "queue-resume": { available: false } },
      });
      const stopDone = deferred<boolean>();
      doubles.control.mockReturnValueOnce(stopDone.promise);
      const { rerender } = render(<SessionComposer />);
      await resolveQueue({ paused: false, requiresResume: false, data: [] });

      const stopBtn = screen.getByRole("button", { name: "Stop" });
      await act(async () => {
        fireEvent.click(stopBtn);
        stopDone.resolve(true);
        await stopDone.promise;
      });

      const emptyIdleRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(emptyIdleRead.promise);
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 5,
          turnId: undefined,
          sendEnabled: true,
          schedule: { paused: false, revision: 5 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: false },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        emptyIdleRead.resolve({
          sessionId: "empty-stop",
          paused: false,
          requiresResume: false,
          data: [],
        });
        await emptyIdleRead.promise;
      });

      act(() => {
        vi.advanceTimersByTime(60_000);
      });

      // Another device enqueues one item and explicitly pauses the queue.
      const autoPauseRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(autoPauseRead.promise);
      doubles.session = {
        ...doubles.session,
        live: {
          ...doubles.session.live!,
          revision: 6,
          schedule: { paused: true, reason: "user-paused", revision: 6 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          features: {
            ...doubles.session.capabilities!.features,
            "queue-resume": { available: true },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        autoPauseRead.resolve({
          sessionId: "empty-stop",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-remote", status: "pending", text: "Enqueued from phone" }],
        });
        await autoPauseRead.promise;
      });

      const resumeNow = screen.getByRole("button", { name: "Resume queue" });
      expect(resumeNow).toBeEnabled();
      expect(resumeNow).not.toHaveAttribute("data-guard");

      // 2. Rejected stop (control("stop") resolves false) also disarms immediately.
      const rejected = setupManagedQueueSession({
        selected: "rejected-stop",
        status: "running",
        paused: false,
        features: { "queue-resume": { available: false } },
      });
      const rejectStop = deferred<boolean>();
      doubles.control.mockReturnValueOnce(rejectStop.promise);
      rerender(<SessionComposer />);
      await rejected.resolveQueue({ paused: false, requiresResume: false });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
        rejectStop.resolve(false);
        await rejectStop.promise;
      });
      const laterPause = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(laterPause.promise);
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 7,
          turnId: undefined,
          sendEnabled: true,
          schedule: { paused: true, reason: "user-paused", revision: 7 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: true },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        laterPause.resolve({
          sessionId: "rejected-stop",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-later", status: "pending", text: "Queued item" }],
        });
        await laterPause.promise;
      });
      const resumeAfterRejected = screen.getByRole("button", { name: "Resume queue" });
      expect(resumeAfterRejected).toBeEnabled();
      expect(resumeAfterRejected).not.toHaveAttribute("data-guard");
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks Chromium touch-hold across cooldown end including synthesized mouse events, then allows a fresh touch tap", async () => {
    vi.useFakeTimers();
    try {
      const { resolveQueue } = setupManagedQueueSession({
        selected: "touch-guard",
        status: "running",
        paused: false,
        features: { "queue-resume": { available: false } },
      });
      const stopDone = deferred<boolean>();
      doubles.control.mockReturnValueOnce(stopDone.promise);
      const { rerender } = render(<SessionComposer />);
      await resolveQueue({ paused: false, requiresResume: false });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
        stopDone.resolve(true);
        await stopDone.promise;
      });

      const pausedRead = deferred<QueueFixture>();
      vi.mocked(doubles.session.client!.sessionQueue).mockReturnValueOnce(pausedRead.promise);
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 5,
          turnId: undefined,
          sendEnabled: true,
          schedule: { paused: true, reason: "user-paused", revision: 5 },
        } as unknown as SessionController["live"],
        capabilities: {
          ...doubles.session.capabilities!,
          status: "idle",
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: true },
          },
        } as unknown as SessionController["capabilities"],
      };
      rerender(<SessionComposer />);
      await act(async () => {
        pausedRead.resolve({
          sessionId: "touch-guard",
          paused: true,
          requiresResume: true,
          data: [{ id: "q-1", status: "pending", text: "Touch guarded prompt" }],
        });
        await pausedRead.promise;
      });

      const resumeBtn = screen.getByRole("button", { name: "Resume queue" });
      const shell = resumeBtn.parentElement!;
      expect(resumeBtn).toHaveAttribute("data-guard", "cooling");

      // Exact Chromium touch sequence: pointerdown(touch) + touchstart during cooling -> unlock -> pointerup + touchend -> synthesized mousedown/mouseup/click on button.
      act(() => {
        vi.advanceTimersByTime(44);
        fireEvent.pointerDown(shell, { pointerType: "touch" });
        fireEvent.touchStart(shell);
        vi.advanceTimersByTime(780);
      });
      expect(resumeBtn).toBeEnabled();
      expect(resumeBtn).not.toHaveAttribute("data-guard");

      act(() => {
        fireEvent.pointerUp(shell, { pointerType: "touch" });
        fireEvent.touchEnd(shell);
        fireEvent.mouseDown(resumeBtn);
        fireEvent.mouseUp(resumeBtn);
        fireEvent.click(resumeBtn);
      });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();

      // Fresh touch tap after release dispatches queue-resume once.
      const resumeDone = deferred<{ accepted: boolean }>();
      doubles.runSessionAction.mockReturnValueOnce(resumeDone.promise);
      await act(async () => {
        fireEvent.pointerDown(shell, { pointerType: "touch" });
        fireEvent.touchStart(shell);
        fireEvent.pointerUp(shell, { pointerType: "touch" });
        fireEvent.touchEnd(shell);
        fireEvent.mouseDown(resumeBtn);
        fireEvent.mouseUp(resumeBtn);
        fireEvent.click(resumeBtn);
        resumeDone.resolve({ accepted: true });
        await resumeDone.promise;
      });
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-resume", {});
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents default on repeated Enter and Space keyDown directly on ▶ and ■", async () => {
    const { resolveQueue } = setupManagedQueueSession({ selected: "repeat-keys" });
    render(<SessionComposer />);
    await resolveQueue();

    const resumeBtn = screen.getByRole("button", { name: "Resume queue" });
    const enterRepeat = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const spaceRepeat = new KeyboardEvent("keydown", {
      key: " ",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      resumeBtn.dispatchEvent(enterRepeat);
      resumeBtn.dispatchEvent(spaceRepeat);
    });
    expect(enterRepeat.defaultPrevented).toBe(true);
    expect(spaceRepeat.defaultPrevented).toBe(true);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();
  });

  it.each([
    ["codex", "codex-managed"],
    ["deepseek-harness", "dsh-follower"],
  ] as const)(
    "shows enabled amber ▶ for host-managed %s queue (%s) using actual provider declarations even without static resume action",
    async (agent, executionMode) => {
      const { resolveQueue } = setupManagedQueueSession({
        selected: `host-${agent}`,
        agent,
        executionMode,
      });
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        provider: sessionProviderDeclaration(agent),
      } as unknown as SessionController["capabilities"];
      render(<SessionComposer />);
      await resolveQueue();

      const primary = document.querySelector<HTMLButtonElement>(
        '[data-slot="composer-primary-action"]',
      )!;
      expect(primary).toHaveAttribute("data-kind", "resume");
      expect(primary).toBeEnabled();
    },
  );

  it("never shows ▶ on non-managed surfaces even when host capabilities include stop-pauses-queue and queue-resume", async () => {
    setupManagedQueueSession({
      selected: "codex-ops-only",
      agent: "codex",
      executionMode: "codex-follower",
      features: { "stop-pauses-queue": { available: true }, "queue-resume": { available: true } },
    });
    doubles.session.capabilities = {
      ...doubles.session.capabilities!,
      provider: sessionProviderDeclaration("codex"),
    } as unknown as SessionController["capabilities"];
    render(<SessionComposer />);

    const primary = document.querySelector<HTMLButtonElement>(
      '[data-slot="composer-primary-action"]',
    )!;
    expect(primary).toHaveAttribute("data-kind", "send");
    expect(primary).toBeDisabled();
  });

  it("does not dispatch ▶ while the first queue read is pending or after invalidation until the fresh read resolves", async () => {
    const firstRead = deferred<QueueFixture>();
    const secondRead = deferred<QueueFixture>();
    const sessionQueue = vi
      .fn()
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise);
    setupManagedQueueSession({ selected: "freshness-guard" });
    doubles.session.client = {
      ...doubles.session.client,
      sessionQueue,
    } as unknown as SessionController["client"];

    render(<SessionComposer />);

    // 1. Before first queue read settles, ▶ is not clickable and clicking primary cannot dispatch queue-resume.
    const beforeRead = document.querySelector<HTMLButtonElement>(
      '[data-slot="composer-primary-action"]',
    )!;
    expect(beforeRead).toBeDisabled();
    fireEvent.click(beforeRead);
    expect(doubles.runSessionAction).not.toHaveBeenCalled();

    // 2. First read resolves -> ▶ becomes enabled.
    await act(async () => {
      firstRead.resolve({
        sessionId: "freshness-guard",
        paused: true,
        requiresResume: true,
        data: [{ id: "q-1", status: "pending", text: "Fresh item" }],
      });
      await firstRead.promise;
    });
    const freshBtn = screen.getByRole("button", { name: "Resume queue" });
    expect(freshBtn).toBeEnabled();

    // 3. Queue invalidation marks snapshot stale while re-read is in flight -> ▶ is disabled until re-read finishes.
    act(() => {
      publishSessionInvalidation(doubles.session.client!, "freshness-guard", ["queue"]);
    });
    expect(screen.getByRole("button", { name: "Resume queue" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
    expect(doubles.runSessionAction).not.toHaveBeenCalled();

    await act(async () => {
      secondRead.resolve({
        sessionId: "freshness-guard",
        paused: true,
        requiresResume: true,
        data: [{ id: "q-1", status: "pending", text: "Fresh item" }],
      });
      await secondRead.promise;
    });
    expect(screen.getByRole("button", { name: "Resume queue" })).toBeEnabled();
  });
});
