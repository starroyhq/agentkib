// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_MESSAGE_LIMITS,
  WebClient,
  type Access,
  type ConversationClientBridge,
  type Live,
  type SessionResource,
  type UploadedAttachment,
} from "@agentkib/web-client";
import {
  SendWhileRunningProvider,
  composerSendStateCopy,
  resolveComposerSendState,
  type InteractionLocale,
  type SendAdmissionPhase,
  type SendWhileRunning,
} from "@agentkib/session-ui";
import { SessionComposer } from "@/features/sessions/conversation/desktop-session-composer";
import { sessionCopy } from "../../session-copy";
import { useSessionController, type SessionController } from "../../desktop-session-controller";

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
  control: vi.fn(),
  runSessionAction: vi.fn(),
  upload: vi.fn(),
  flushModelDraft: undefined as (() => Promise<boolean> | undefined) | undefined,
}));

vi.mock("../../desktop-session-navigation", () => ({ useSessionNavigate: () => vi.fn() }));
vi.mock("../../desktop-session-context", () => ({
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
    controlsRef,
  }: {
    action: ReactNode;
    controlsRef?: {
      current: {
        open: () => boolean;
        plan: () => boolean;
        flushModelDraft?: () => Promise<boolean> | undefined;
      } | null;
    };
    setResources: (resources: SessionResource[]) => void;
  }) => {
    if (controlsRef) {
      controlsRef.current = {
        open: () => false,
        plan: () => false,
        flushModelDraft: () => doubles.flushModelDraft?.(),
      };
    }
    return <>{action}</>;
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

function renderComposer(
  message = "",
  options?: {
    mode?: SendWhileRunning;
    connectionStatusInBanner?: boolean;
    connectionNoticeInToolbar?: boolean;
    writeLockLabel?: string;
  },
) {
  const source = options?.mode
    ? {
        sendWhileRunningPreference: async () => ({ preference: options.mode! }),
        onSendWhileRunningChanged: () => () => {},
      }
    : undefined;
  const node = (
    <SessionComposer
      connectionStatusInBanner={options?.connectionStatusInBanner}
      connectionNoticeInToolbar={options?.connectionNoticeInToolbar}
      writeLockLabel={options?.writeLockLabel}
    />
  );
  const view = render(
    source ? <SendWhileRunningProvider source={source}>{node}</SendWhileRunningProvider> : node,
  );
  const input = screen.getByRole("textbox", { name: doubles.session.t?.message ?? "Message" });
  if (message) fireEvent.change(input, { target: { value: message } });
  return {
    ...view,
    input,
    form: input.closest("form")!,
    statusBar: () => document.querySelector<HTMLElement>('[data-slot="composer-send-state"]'),
    primaryButton: () =>
      document.querySelector<HTMLButtonElement>('[data-slot="composer-primary-action"]'),
    primaryShell: () =>
      document.querySelector<HTMLElement>('[data-slot="composer-primary-action-shell"]'),
  };
}

function defaultSession(locale: InteractionLocale = "zh-CN"): Partial<SessionController> {
  return {
    selected: "session",
    current: {
      id: "session",
      agent: "codex",
      availability: "readable",
      workspace_id: "workspace",
    } as SessionController["current"],
    locale,
    t: {
      message: locale === "en-US" ? "Message" : "输入消息",
      send: locale === "en-US" ? "Send" : "发送",
      stop: locale === "en-US" ? "Stop" : "停止",
    } as SessionController["t"],
    online: true,
    busy: false,
    controlReady: true,
    canSend: true,
    canStop: false,
    sendAdmissionPhase: "allowed",
    sendAdmissionWaitingForStream: false,
    live: {
      sessionId: "session",
      revision: 1,
      sendEnabled: true,
      status: "idle",
      executionMode: "codex-managed",
      approvals: [],
      questions: [],
    } as SessionController["live"],
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: {
        id: "desktop-local",
        name: "Desktop",
        accessMode: "full",
        send: true,
        attachments: true,
        advancedControl: true,
      },
    } as SessionController["access"],
    capabilities: {
      sessionId: "session",
      features: {
        send: { available: true },
        stop: { available: true },
        attachments: { available: true },
        steer: { available: true },
        "queue-add": { available: true },
        "queue-list": { available: true },
        "queue-resume": { available: true },
      },
    } as SessionController["capabilities"],
    control: doubles.control,
    runSessionAction: doubles.runSessionAction,
    client: {
      uploadAttachment: doubles.upload,
      sessionQueue: vi.fn().mockResolvedValue({ sessionId: "session", paused: false, data: [] }),
      request: vi.fn(),
    } as unknown as SessionController["client"],
  };
}

describe("composer send four-state presentation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.removeItem("agentkib.send-while-running");
    doubles.flushModelDraft = undefined;
    doubles.control.mockResolvedValue(true);
    doubles.runSessionAction.mockResolvedValue({ accepted: true });
    doubles.session = defaultSession("zh-CN");
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem("agentkib.send-while-running");
    vi.useRealTimers();
  });

  describe("state 1: ready", () => {
    it("stays visually quiet on empty and direct-ready drafts without adding aria-describedby", () => {
      const { form, input, statusBar, primaryButton } = renderComposer("");
      expect(form).toHaveAttribute("data-send-state", "ready");
      expect(form).toHaveAttribute("data-send-substate", "ready-empty");
      expect(statusBar()).toBeNull();
      expect(input).not.toHaveAttribute("aria-describedby");
      expect(primaryButton()).toBeDisabled();
      expect(primaryButton()).toHaveAttribute("data-send-state", "ready");

      fireEvent.change(input, { target: { value: "准备发送" } });
      expect(form).toHaveAttribute("data-send-state", "ready");
      expect(form).toHaveAttribute("data-send-substate", "ready-direct");
      expect(statusBar()).toBeNull();
      expect(primaryButton()).toBeEnabled();
      expect(primaryButton()).not.toHaveAttribute("data-send-mode");
    });

    it("annotates owner-handoff sends with a handoff tooltip while staying quiet", () => {
      doubles.session.live = {
        ...doubles.session.live!,
        ownerHandoff: true,
      };
      const { form, statusBar, primaryButton } = renderComposer("接管并发送");
      expect(form).toHaveAttribute("data-send-state", "ready");
      expect(form).toHaveAttribute("data-send-substate", "ready-handoff");
      expect(statusBar()).toBeNull();
      expect(primaryButton()).toBeEnabled();
      expect(primaryButton()).toHaveAttribute("title", composerSendStateCopy["zh-CN"].handoffTitle);
    });
  });

  describe("state 2: queue / follow-up", () => {
    it("shows queue-auto button mode, queue count, and alternate shortcut during a running turn", async () => {
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        turnId: "turn-1",
        sendEnabled: false,
        stopEnabled: true,
        executionLocation: "agentkib",
      };
      doubles.session.client!.sessionQueue = vi.fn().mockResolvedValue({
        sessionId: "session",
        paused: false,
        data: [
          { id: "q1", status: "pending", text: "First" },
          { id: "q2", status: "pending", text: "Second" },
        ],
      });

      const { form, input, statusBar, primaryButton } = renderComposer("", { mode: "queue" });

      // Empty draft while running: Stop stays available, status bar explains typing queues.
      await waitFor(() => {
        expect(form).toHaveAttribute("data-send-state", "queue");
        expect(form).toHaveAttribute("data-send-substate", "queue-empty-running");
      });
      expect(primaryButton()).toHaveAttribute("data-kind", "stop");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueEmptyQueue);
      expect(statusBar()?.querySelector('[data-slot="composer-send-state-dot"]')).toHaveAttribute(
        "data-pulse",
        "",
      );

      // Typing switches primary action to queue-add mode with queue count + steer shortcut hint.
      fireEvent.change(input, { target: { value: "下一条消息" } });
      await waitFor(() => {
        expect(form).toHaveAttribute("data-send-substate", "queue-auto");
      });
      expect(primaryButton()).toHaveAttribute("data-kind", "send");
      expect(primaryButton()).toHaveAttribute("data-send-state", "queue");
      expect(primaryButton()).toHaveAttribute("data-send-mode", "queue-add");
      expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy["zh-CN"].queueAdd);
      expect(statusBar()).toHaveAttribute("data-tone", "info");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueAutoCount(2));
      expect(
        statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
      ).toHaveTextContent(composerSendStateCopy["zh-CN"].shortSteer);
    });

    it("switches to steer mode and teal visual identity when follow-up preference is steer", async () => {
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        turnId: "turn-1",
        sendEnabled: false,
        stopEnabled: true,
        executionLocation: "agentkib",
      };

      const { form, statusBar, primaryButton } = renderComposer("追加指令", { mode: "steer" });
      await waitFor(() => {
        expect(form).toHaveAttribute("data-send-state", "queue");
        expect(form).toHaveAttribute("data-send-substate", "queue-steer");
      });
      expect(primaryButton()).toHaveAttribute("data-send-mode", "steer");
      expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy["zh-CN"].steer);
      expect(statusBar()).toHaveAttribute("data-tone", "teal");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueSteer);
      expect(
        statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
      ).toHaveTextContent(composerSendStateCopy["zh-CN"].shortQueue);
    });

    it("explains compacting queue behavior for both queue and steer preferences", async () => {
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        activity: "compacting",
        sendEnabled: false,
        executionLocation: "agentkib",
      };

      const { form, statusBar } = renderComposer("压缩后继续", { mode: "queue" });
      await waitFor(() => {
        expect(form).toHaveAttribute("data-send-state", "queue");
        expect(form).toHaveAttribute("data-send-substate", "queue-auto");
      });
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueCompacting);

      cleanup();
      const steerView = renderComposer("压缩中偏好追加", { mode: "steer" });
      await waitFor(() => {
        expect(steerView.form).toHaveAttribute("data-send-state", "queue");
      });
      expect(steerView.statusBar()).toHaveTextContent(/暂不可追加/);
    });

    it("distinguishes paused queue empty-draft Resume (P31) vs paused queue draft enqueue", async () => {
      doubles.session.current = {
        id: "session",
        agent: "claude-code",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.live = {
        ...doubles.session.live!,
        status: "idle",
        executionMode: "claude-managed",
        sendEnabled: true,
        schedule: { paused: true, reason: "cancelled", revision: 2 },
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "stop-pauses-queue": { available: true },
          "queue-resume": { available: true },
        },
      };
      doubles.session.client!.sessionQueue = vi.fn().mockResolvedValue({
        sessionId: "session",
        paused: true,
        requiresResume: true,
        data: [{ id: "q1", status: "pending", text: "Pending task" }],
      });

      const { form, statusBar, primaryButton } = renderComposer("");
      await waitFor(() => {
        expect(primaryButton()).toHaveAttribute("data-kind", "resume");
      });
      expect(form).toHaveAttribute("data-send-state", "queue");
      expect(form).toHaveAttribute("data-send-substate", "queue-paused");
      expect(statusBar()).toHaveAttribute("data-tone", "amber");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queuePausedEmpty);

      // Running with a paused queue and a non-empty draft tells the user the queued item waits for resume.
      cleanup();
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-2",
        sendEnabled: false,
        schedule: { paused: true, reason: "user-paused", revision: 3 },
      };
      const pausedDraft = renderComposer("暂停时排入", { mode: "queue" });
      await waitFor(() => {
        expect(pausedDraft.form).toHaveAttribute("data-send-substate", "queue-paused");
      });
      expect(pausedDraft.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(pausedDraft.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].queuePausedDraft,
      );
    });
  });

  describe("state 3: in-progress", () => {
    it("respects the U44 300ms delay threshold during sending and verifies each phase", async () => {
      vi.useFakeTimers();
      const pending = deferred<boolean>();
      doubles.control.mockReturnValueOnce(pending.promise);

      const { form, statusBar, primaryButton } = renderComposer("提交一条消息");
      act(() => {
        fireEvent.submit(form);
      });

      expect(form).toHaveAttribute("data-send-state", "in-progress");
      expect(form).toHaveAttribute("data-send-substate", "sending");
      expect(primaryButton()).toBeDisabled();
      expect(primaryButton()).not.toHaveAttribute("aria-busy");
      expect(statusBar()).toBeNull();

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(statusBar()).toHaveAttribute("data-send-substate", "sending");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].progressSending);

      await act(async () => {
        pending.resolve(true);
        await pending.promise;
      });
      expect(form).toHaveAttribute("data-send-state", "ready");
      expect(statusBar()).toBeNull();
    });

    it("shows immediate progress for flushing settings, uploading attachments, and stopping", async () => {
      // 1. Flushing model settings before send
      const flush = deferred<boolean>();
      doubles.flushModelDraft = () => flush.promise;
      const settingsView = renderComposer("先应用设置再发");
      act(() => {
        fireEvent.submit(settingsView.form);
      });
      expect(settingsView.form).toHaveAttribute("data-send-state", "in-progress");
      expect(settingsView.form).toHaveAttribute("data-send-substate", "flushing-settings");
      expect(settingsView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressSettings,
      );
      await act(async () => {
        flush.resolve(false);
        await flush.promise;
      });
      cleanup();

      // 2. Uploading attachments
      const upload = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(upload.promise);
      const uploadView = renderComposer("带附件");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["hello"], "report.txt", { type: "text/plain" })] },
      });
      expect(uploadView.form).toHaveAttribute("data-send-state", "in-progress");
      expect(uploadView.form).toHaveAttribute("data-send-substate", "uploading");
      expect(uploadView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressUploading,
      );
      await act(async () => {
        upload.resolve({
          id: "att-1",
          name: "report.txt",
          mime: "text/plain",
          size: 5,
          version: "1",
        });
        await upload.promise;
      });
      expect(uploadView.form).toHaveAttribute("data-send-state", "ready");
      expect(uploadView.statusBar()).toBeNull();
      cleanup();

      // 3. Stopping current turn
      doubles.session.canSend = false;
      doubles.session.canStop = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-stop",
        cancelling: true,
        sendEnabled: false,
      };
      const stopView = renderComposer("");
      expect(stopView.form).toHaveAttribute("data-send-state", "in-progress");
      expect(stopView.form).toHaveAttribute("data-send-substate", "stopping");
      expect(stopView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressStopping,
      );
    });

    it.each([
      ["unverified", false, "verifying", composerSendStateCopy["zh-CN"].progressVerifying],
      ["busy", false, "verifying-busy", composerSendStateCopy["zh-CN"].progressVerifyingBusy],
      ["busy", true, "waiting-stream", composerSendStateCopy["zh-CN"].progressWaitingStream],
    ] as const)(
      "delays %s (waitingForStream=%s) verification bar by 300ms (U44)",
      (phase, waitingForStream, expectedSubstate, expectedText) => {
        vi.useFakeTimers();
        doubles.session.canSend = false;
        doubles.session.controlReady = false;
        doubles.session.sendAdmissionPhase = phase;
        doubles.session.sendAdmissionWaitingForStream = waitingForStream;
        const { form, statusBar } = renderComposer("等待核验");

        expect(form).toHaveAttribute("data-send-state", "in-progress");
        expect(form).toHaveAttribute("data-send-substate", expectedSubstate);
        expect(statusBar()).toBeNull();

        act(() => {
          vi.advanceTimersByTime(300);
        });
        expect(statusBar()).toHaveTextContent(expectedText);
      },
    );
  });

  describe("state 4: blocked reason-family matrix", () => {
    it.each([
      [
        "unlisted",
        { sendAdmissionPhase: "unlisted" as SendAdmissionPhase, canSend: false },
        "unlisted",
        "red",
        composerSendStateCopy["zh-CN"].blockedUnlisted,
      ],
      [
        "workspace",
        { sendAdmissionPhase: "workspace" as SendAdmissionPhase, canSend: false },
        "workspace",
        "amber",
        composerSendStateCopy["zh-CN"].blockedWorkspace,
      ],
      [
        "authority",
        { sendAdmissionPhase: "authority" as SendAdmissionPhase, canSend: false },
        "authority",
        "amber",
        composerSendStateCopy["zh-CN"].blockedAuthority,
      ],
      [
        "inconsistent",
        { sendAdmissionPhase: "inconsistent" as SendAdmissionPhase, canSend: false },
        "inconsistent",
        "amber",
        composerSendStateCopy["zh-CN"].blockedInconsistent,
      ],
      [
        "disconnected",
        {
          sendAdmissionPhase: "disconnected" as SendAdmissionPhase,
          online: false,
          canSend: false,
        },
        "disconnected",
        "amber",
        composerSendStateCopy["zh-CN"].blockedDisconnected,
      ],
    ])(
      "renders send-admission fence %s with reason copy and hover tooltip on disabled send shell",
      (_name, overrides, expectedSubstate, expectedTone, expectedCopy) => {
        Object.assign(doubles.session, overrides);
        const { form, statusBar, primaryButton, primaryShell } = renderComposer("被阻塞的草稿");
        expect(form).toHaveAttribute("data-send-state", "blocked");
        expect(form).toHaveAttribute("data-send-substate", expectedSubstate);
        expect(statusBar()).toHaveAttribute("data-tone", expectedTone);
        expect(statusBar()).toHaveTextContent(expectedCopy);
        expect(primaryButton()).toBeDisabled();
        expect(primaryShell()).toHaveAttribute("title", expectedCopy);
      },
    );

    it("renders external-owner, waiting-interaction, no-queue running, access-denied, and read-only families", () => {
      // External owner
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        ownershipReason: "codex-owner-busy",
        reason: "codex-owner-busy",
      };
      let view = renderComposer("外部占用草稿");
      expect(view.form).toHaveAttribute("data-send-substate", "external-owner");
      expect(view.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedExternalOwner,
      );
      cleanup();

      // Waiting interaction (approval)
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "awaiting-approval",
        executionLocation: "agentkib",
        sendEnabled: false,
      };
      view = renderComposer("");
      expect(view.form).toHaveAttribute("data-send-substate", "waiting-interaction");
      expect(view.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(view.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedWaitingInteraction,
      );
      cleanup();

      // Running without queue support (e.g. follower without queue-add / steer)
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        turnId: "t-follow",
        executionMode: "codex-follower",
        executionLocation: "external",
        sendEnabled: false,
        stopEnabled: true,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: false },
          steer: { available: false },
        },
      };
      view = renderComposer("不能排队的运行态");
      expect(view.form).toHaveAttribute("data-send-substate", "running-no-queue");
      expect(view.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedRunningNoQueue,
      );
      expect(view.primaryButton()).toHaveAttribute("data-kind", "stop");
      cleanup();

      // Access denied (no send permission)
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.access = {
        ...doubles.session.access!,
        device: { ...doubles.session.access!.device!, send: false },
      };
      view = renderComposer("");
      expect(view.form).toHaveAttribute("data-send-substate", "access-denied");
      expect(view.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedAccessNoSend,
      );
      cleanup();

      // Unknown raw reason code never leaks raw code string (keep composer mounted via settings read capability)
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          settings: { available: true },
        },
      };
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        reason: "internal-unregistered-reason-xyz",
      };
      view = renderComposer("");
      expect(view.form).toHaveAttribute("data-send-substate", "read-only");
      expect(view.statusBar()).toHaveTextContent(sessionCopy["zh-CN"].unavailable);
      expect(view.statusBar()).not.toHaveTextContent("internal-unregistered-reason-xyz");
      cleanup();

      // View-only without an explicit reason code uses generic read-only copy
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        reason: undefined,
      };
      view = renderComposer("");
      expect(view.form).toHaveAttribute("data-send-substate", "read-only");
      expect(view.statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].blockedReadOnly);
    });

    it("surfaces draft errors (oversized message and failed attachment) and keeps draft intact", async () => {
      // Oversized message (exceeds SESSION_MESSAGE_LIMITS.bytes)
      doubles.session.access = {
        ...doubles.session.access!,
        messageTextLimitBytes: SESSION_MESSAGE_LIMITS.bytes,
      };
      const tooLong = "中".repeat(Math.floor(SESSION_MESSAGE_LIMITS.bytes / 3) + 1);
      const { form, input, statusBar, primaryButton } = renderComposer(tooLong);
      expect(form).toHaveAttribute("data-send-state", "blocked");
      expect(form).toHaveAttribute("data-send-substate", "draft-too-long");
      expect(statusBar()).toHaveAttribute("data-tone", "red");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].blockedDraftTooLong);
      expect(input).toHaveValue(tooLong);
      expect(primaryButton()).toBeDisabled();
      cleanup();

      // Failed attachment
      doubles.session = defaultSession("zh-CN");
      doubles.upload.mockRejectedValueOnce(new Error("boom"));
      const failedView = renderComposer("附带失败文件");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["x"], "broken.png", { type: "image/png" })] },
      });
      await waitFor(() => {
        expect(failedView.form).toHaveAttribute("data-send-substate", "draft-attachment-failed");
      });
      expect(failedView.statusBar()).toHaveAttribute("data-tone", "red");
      expect(failedView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedAttachmentFailed,
      );
    });

    it("deduplicates against writeLockLabel, banner disconnect, and U118 outcome blocks", () => {
      // writeLockLabel already owns primary status
      const locked = renderComposer("锁定中", { writeLockLabel: "写入锁定" });
      expect(locked.form).toHaveAttribute("data-send-substate", "write-lock");
      expect(locked.statusBar()).toBeNull();
      cleanup();

      // connectionStatusInBanner suppresses duplicate disconnect bar
      doubles.session = defaultSession("zh-CN");
      doubles.session.online = false;
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "disconnected";
      const bannerOffline = renderComposer("离线草稿", { connectionStatusInBanner: true });
      expect(bannerOffline.form).toHaveAttribute("data-send-substate", "disconnected");
      expect(bannerOffline.statusBar()).toBeNull();
      cleanup();

      // U118 outcome block renders no duplicate text or unconfirmed banner
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.blocksOutcome = (kind) => kind === "send";
      const outcomeBlocked = renderComposer("结果未确认");
      expect(outcomeBlocked.form).toHaveAttribute("data-send-substate", "outcome-blocked");
      expect(outcomeBlocked.statusBar()).toBeNull();
    });
  });

  describe("state machine controller projection integration", () => {
    it("projects sendAdmissionPhase transitions from useSessionController without mutating drafts or auto-resending", async () => {
      let currentLive: Live = {
        sessionId: "s-1",
        status: "idle",
        revision: 1,
        sendEnabled: true,
        executionMode: "codex-managed",
        runtimeBootId: "boot-1",
        approvals: [],
        questions: [],
      };
      let emitEvent: ((type: string, data: string) => void) | undefined;
      let sendCalls = 0;

      const access: Access = {
        status: "approved",
        protocolVersion: 2,
        bootId: "host-1",
        csrfToken: "csrf",
        experimentalEnabled: true,
        device: {
          id: "desktop-local",
          name: "Desktop",
          accessMode: "full",
          send: true,
          approve: true,
          attachments: true,
          advancedControl: true,
        },
      };

      const bridge: ConversationClientBridge = {
        async request<T>(path: string) {
          const op = path.split("?")[0];
          if (op === "access") return access as T;
          if (op === "catalog")
            return {
              indexEnabled: true,
              complete: true,
              sessions: [
                {
                  id: "s-1",
                  agent: "codex",
                  availability: "readable",
                  workspace_id: "ws-1",
                  archived: false,
                  sidechain: false,
                },
              ],
            } as T;
          if (op === "events") return { events: [], warnings: [] } as T;
          if (op === "live") return currentLive as T;
          if (op === "managed/capabilities")
            return {
              sessionId: "s-1",
              status: currentLive.status,
              executionMode: currentLive.executionMode,
              features: { send: { available: true }, stop: { available: true } },
            } as T;
          if (op === "send") {
            sendCalls++;
            return { status: "accepted" } as T;
          }
          return {} as T;
        },
        stream(id, handlers) {
          if (id === "s-1") {
            emitEvent = handlers.event;
            queueMicrotask(() => {
              handlers.open();
              handlers.event(
                "session-event",
                JSON.stringify({
                  protocolVersion: 2,
                  subscriptionId: "s-1",
                  sessionId: "s-1",
                  runtimeBootId: "boot-1",
                  epoch: "e-1",
                  seq: 0,
                  cursor: "c-0",
                  type: "snapshot",
                  payload: { live: currentLive },
                }),
              );
              handlers.event("session-ready", JSON.stringify({ cursor: "c-0" }));
            });
          } else {
            queueMicrotask(() => handlers.open());
          }
          return () => {};
        },
        uploadAttachment: vi.fn(),
      };

      let receiveCatalog:
        | ((catalog: {
            indexEnabled: boolean;
            complete: boolean;
            sessions: {
              id: string;
              agent: "codex";
              availability: "readable";
              workspace_id: string;
              archived: boolean;
              sidechain: boolean;
            }[];
          }) => void)
        | undefined;
      const observeCatalog = (receive: NonNullable<typeof receiveCatalog>) => {
        receiveCatalog = receive;
        return () => {
          receiveCatalog = undefined;
        };
      };
      const client = new WebClient(undefined, { type: "same-origin" }, bridge);
      const { result } = renderHook(() =>
        useSessionController({
          client,
          embedded: true,
          observeCatalog,
        }),
      );

      await waitFor(() => expect(result.current.sessions).toHaveLength(1));
      await act(async () => {
        await result.current.choose("s-1");
      });
      await waitFor(() => expect(result.current.sendAdmissionPhase).toBe("allowed"));
      expect(result.current.canSend).toBe(true);

      act(() => {
        result.current.setMessage("断连保护草稿");
      });

      // Stream drops -> phase becomes disconnected, draft kept, no auto send.
      act(() => {
        emitEvent?.("unavailable", "{}");
      });
      await waitFor(() => expect(result.current.sendAdmissionPhase).toBe("disconnected"));
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);

      // Stream recovers with snapshot -> phase returns to allowed, draft preserved, still zero auto sends.
      currentLive = { ...currentLive, revision: 2 };
      act(() => {
        emitEvent?.(
          "session-event",
          JSON.stringify({
            protocolVersion: 2,
            subscriptionId: "s-1",
            sessionId: "s-1",
            runtimeBootId: "boot-1",
            epoch: "e-1",
            seq: 1,
            cursor: "c-1",
            type: "snapshot",
            payload: { live: currentLive },
          }),
        );
        emitEvent?.("session-ready", JSON.stringify({ cursor: "c-1" }));
      });
      await waitFor(() => expect(result.current.sendAdmissionPhase).toBe("allowed"));
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);

      // Session disappears from directory -> phase projects hard unlisted fence.
      act(() => {
        receiveCatalog?.({
          indexEnabled: true,
          complete: true,
          sessions: [],
        });
      });
      await waitFor(() => expect(result.current.sendAdmissionPhase).toBe("unlisted"));
      expect(result.current.canSend).toBe(false);
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);
    });
  });

  describe("four-locale copy integrity", () => {
    const locales: readonly InteractionLocale[] = ["zh-CN", "zh-Hant", "en-US", "ja-JP"];

    it("provides non-empty localized copy without trailing sentence periods or host jargon across all four locales", () => {
      for (const locale of locales) {
        const dict = composerSendStateCopy[locale];
        for (const [key, value] of Object.entries(dict)) {
          const text =
            typeof value === "function"
              ? key === "queueAutoCount"
                ? value(2)
                : key === "shortcutAlternate"
                  ? value("⌘Enter", dict.shortSteer)
                  : value("⌘Enter")
              : value;
          expect(text.trim().length, `${locale}.${key} must be non-empty`).toBeGreaterThan(0);
          expect(text, `${locale}.${key} must omit trailing period`).not.toMatch(/[。．.]$/);
          expect(text, `${locale}.${key} must avoid host jargon`).not.toMatch(/主机|主機/);
        }
      }
    });

    it.each(locales)("renders blocked, queue, and progress states cleanly in %s", (locale) => {
      const base = {
        locale,
        online: true,
        directSendReady: true,
        controlReady: true,
        canSend: false,
        canSubmit: false,
        canStop: false,
        busy: false,
        submitted: false,
        waitingForSettings: false,
        resumingQueue: false,
        cancelling: false,
        lastSendAction: "send" as const,
        followUp: false,
        followUpRequired: false,
        checkingFollowUp: false,
        runningReady: false,
        runningAction: "queue-add" as const,
        alternateAction: "steer" as const,
        alternateAvailable: false,
        queueAddGranted: false,
        queueAddReady: false,
        queueDraftAllowed: true,
        steerReady: false,
        queueHeld: false,
        queuePaused: false,
        queuePendingCount: 0,
        showResumePrimary: false,
        compacting: false,
        draftEmpty: false,
        draftTooLong: false,
        occupiedDraft: false,
        hasUploadingAttachments: false,
        hasFailedAttachments: false,
        hasUnavailableResources: false,
        localCommandReady: false,
        providerDisabled: false,
        degradedWriteBlocked: false,
        blocksSendOutcome: false,
        hasTerminalInteractionNotice: false,
        connectionReasonShown: false,
        workspaceResume: false,
        selected: "session",
      };

      const workspaceBlocked = resolveComposerSendState({
        ...base,
        admissionPhase: "workspace",
      });
      expect(workspaceBlocked).toMatchObject({
        state: "blocked",
        substate: "workspace",
        label: composerSendStateCopy[locale].blockedWorkspace,
      });

      const queued = resolveComposerSendState({
        ...base,
        admissionPhase: "denied",
        followUp: true,
        followUpRequired: true,
        runningReady: true,
        queueAddGranted: true,
        queueAddReady: true,
      });
      expect(queued).toMatchObject({
        state: "queue",
        substate: "queue-auto",
        primaryMode: "queue-add",
        label: composerSendStateCopy[locale].queueAuto,
      });

      const waitingStream = resolveComposerSendState({
        ...base,
        admissionPhase: "busy",
        waitingForStream: true,
      });
      expect(waitingStream).toMatchObject({
        state: "in-progress",
        substate: "waiting-stream",
        delayed: true,
        label: composerSendStateCopy[locale].progressWaitingStream,
      });
    });
  });
});
