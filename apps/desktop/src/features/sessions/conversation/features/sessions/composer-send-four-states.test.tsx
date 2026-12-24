// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_ERROR_CODES,
  WebClient,
  type Access,
  type ConversationClientBridge,
  type ConversationSessionSummary,
  type Live,
  type ResolvedHistoryReference,
  type SessionResource,
  type UploadedAttachment,
} from "@agentkib/web-client";
import {
  ALL_COMPOSER_SEND_SUBSTATES,
  SendWhileRunningProvider,
  composerSendStateCopy,
  type ComposerDegradation,
  type ComposerSendState,
  type ComposerSendSubstate,
  type InteractionLocale,
  type SendAdmissionPhase,
  type SendWhileRunning,
  type SessionPlatform,
} from "@agentkib/session-ui";
import { claimSourceSessionInput } from "../../../../../../../../packages/session-ui/src/session-continuation-drafts";
import { useDeferredSessionRefresh } from "../../../../../../../../packages/session-ui/src/conversation/sessions/use-deferred-session-refresh";
import { SessionComposer } from "@/features/sessions/conversation/desktop-session-composer";
import { sessionCopy } from "../../session-copy";
import { useSessionController, type SessionController } from "../../desktop-session-controller";

type WorkspaceResumeConfirmation = NonNullable<
  NonNullable<SessionPlatform["desktop"]>["confirmWorkspaceResume"]
>;

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
  control: vi.fn(),
  runSessionAction: vi.fn(),
  upload: vi.fn(),
  open: vi.fn(),
  confirmWorkspaceResume: undefined as WorkspaceResumeConfirmation | undefined,
  flushModelDraft: undefined as (() => Promise<boolean> | undefined) | undefined,
  setResources: undefined as ((resources: SessionResource[]) => void) | undefined,
}));

vi.mock("../../desktop-session-navigation", () => ({ useSessionNavigate: () => vi.fn() }));
vi.mock("../../desktop-session-context", () => ({
  useSession: () => {
    const [message, setMessage] = useState("");
    return { ...doubles.session, message, setMessage } as SessionController;
  },
}));
vi.mock("@agentkib/session-ui", async (importOriginal) => {
  const original = await importOriginal<typeof import("@agentkib/session-ui")>();
  return {
    ...original,
    SessionPlatformProvider: ({
      platform,
      children,
    }: Parameters<typeof original.SessionPlatformProvider>[0]) => (
      <original.SessionPlatformProvider
        platform={
          platform.kind === "desktop" && doubles.confirmWorkspaceResume
            ? {
                ...platform,
                desktop: {
                  ...(platform.desktop ?? {
                    isMacOS: false,
                    requestBridge: vi.fn(),
                    openExternal: vi.fn(),
                    components: {
                      Badge: () => null,
                      DialogDescription: () => null,
                      Switch: () => null,
                    },
                  }),
                  confirmWorkspaceResume: doubles.confirmWorkspaceResume,
                },
              }
            : platform
        }
      >
        {children}
      </original.SessionPlatformProvider>
    ),
    useSessionPanels: () => null,
    SessionContextUsageGauge: () => null,
    SessionComposerControls: ({
      action,
      controlsRef,
      setResources,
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
      doubles.setResources = setResources;
      if (controlsRef) {
        controlsRef.current = {
          open: (target?: string) => doubles.open(target),
          plan: () => false,
          flushModelDraft: () => doubles.flushModelDraft?.(),
        };
      }
      return <>{action}</>;
    },
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  await act(async () => {
    for (let index = 0; index < turns; index++) {
      await Promise.resolve();
    }
  });
}

const mountedSubstates = new Set<ComposerSendSubstate>();

function expectMountedState(
  form: HTMLFormElement,
  expectedState: ComposerSendState,
  expectedSubstate: ComposerSendSubstate,
) {
  expect(form).toHaveAttribute("data-send-state", expectedState);
  expect(form).toHaveAttribute("data-send-substate", expectedSubstate);
  mountedSubstates.add(expectedSubstate);
}

function renderComposer(
  message = "",
  options?: {
    mode?: SendWhileRunning;
    preferencePromise?: Promise<{ preference: SendWhileRunning }>;
    connectionStatusInBanner?: boolean;
    connectionNoticeInToolbar?: boolean;
    writeLockLabel?: string;
    degradation?: ComposerDegradation;
  },
) {
  const source =
    options?.mode || options?.preferencePromise
      ? {
          sendWhileRunningPreference: () =>
            options.preferencePromise ?? Promise.resolve({ preference: options.mode! }),
          onSendWhileRunningChanged: () => () => {},
        }
      : undefined;
  const node = (
    <SessionComposer
      connectionStatusInBanner={options?.connectionStatusInBanner}
      connectionNoticeInToolbar={options?.connectionNoticeInToolbar}
      writeLockLabel={options?.writeLockLabel}
      degradation={options?.degradation}
    />
  );
  const view = render(
    source ? <SendWhileRunningProvider source={source}>{node}</SendWhileRunningProvider> : node,
  );
  const input = screen.getByRole("textbox", { name: doubles.session.t?.message ?? "Message" });
  if (message) fireEvent.change(input, { target: { value: message } });
  const form = input.closest("form")!;
  return {
    ...view,
    input,
    form,
    statusBar: () => document.querySelector<HTMLElement>('[data-slot="composer-send-state"]'),
    primaryButton: () =>
      document.querySelector<HTMLButtonElement>('[data-slot="composer-primary-action"]'),
    primaryShell: () =>
      document.querySelector<HTMLElement>('[data-slot="composer-primary-action-shell"]'),
  };
}

function localeWords(locale: InteractionLocale): SessionController["t"] {
  const map: Record<InteractionLocale, { message: string; send: string; stop: string }> = {
    "zh-CN": { message: "输入消息", send: "发送", stop: "停止" },
    "zh-Hant": { message: "輸入訊息", send: "傳送", stop: "停止" },
    "en-US": { message: "Message", send: "Send", stop: "Stop" },
    "ja-JP": { message: "メッセージを入力", send: "送信", stop: "停止" },
  };
  return map[locale] as SessionController["t"];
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
    t: localeWords(locale),
    online: true,
    busy: false,
    controlReady: true,
    canSend: true,
    canStop: false,
    sendAdmissionPhase: "allowed",
    sendAdmissionWaitingForStream: false,
    historyReferences: [],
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
      bootId: "host-1",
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
        settings: { available: true },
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

function makeHistoryReference(
  content: string,
  overrides?: Partial<ResolvedHistoryReference>,
): ResolvedHistoryReference {
  return {
    reference: {
      sessionId: "source-session",
      eventId: "event-1",
    },
    agent: "codex",
    sessionTitle: "Source Session",
    kind: "message",
    role: "user",
    toolName: null,
    content,
    ...overrides,
  } as ResolvedHistoryReference;
}

describe("composer send four-state presentation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.removeItem("agentkib.send-while-running");
    doubles.confirmWorkspaceResume = undefined;
    doubles.flushModelDraft = undefined;
    doubles.setResources = undefined;
    doubles.open.mockReset().mockReturnValue(false);
    doubles.control.mockResolvedValue(true);
    doubles.runSessionAction.mockResolvedValue({ accepted: true });
    doubles.session = defaultSession("zh-CN");
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem("agentkib.send-while-running");
    vi.useRealTimers();
  });

  describe("state 1: ready (ready-empty, ready-direct, ready-command, ready-handoff)", () => {
    it("C-01: empty text dispatches nothing via Enter, alternate Enter, click or submit", async () => {
      const { form, input, primaryButton } = renderComposer("   ");
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
        fireEvent.click(primaryButton()!);
        fireEvent.submit(form);
      });
      expect(doubles.control).not.toHaveBeenCalled();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(primaryButton()).toBeDisabled();
    });

    it.each(["Enter", "click"] as const)(
      "C-03: Codex owner handoff dispatches send via %s",
      async (gesture) => {
        doubles.session.live = { ...doubles.session.live!, ownerHandoff: true };
        const { form, input, primaryButton } = renderComposer("接管并发送");
        expectMountedState(form, "ready", "ready-handoff");
        await act(async () => {
          if (gesture === "Enter") fireEvent.keyDown(input, { key: "Enter" });
          else fireEvent.click(primaryButton()!);
        });
        expect(doubles.control).toHaveBeenCalledTimes(1);
        expect(doubles.control.mock.calls[0]?.[0]).toBe("send");
        expect(doubles.runSessionAction).not.toHaveBeenCalled();
      },
    );

    it("C-03: workspace resume forwards the confirmation for the selected Codex session", async () => {
      const confirmWorkspaceResume = vi
        .fn<WorkspaceResumeConfirmation>()
        .mockResolvedValue({ session: "resume-ticket" });
      doubles.confirmWorkspaceResume = confirmWorkspaceResume;
      doubles.session.canSend = false;
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        sendDisabledReason: REMOTE_ERROR_CODES.nativePolicySandboxTmpdirMismatch,
      };
      const view = renderComposer("在工作区内继续");
      expectMountedState(view.form, "ready", "ready-handoff");
      await act(async () => fireEvent.click(view.primaryButton()!));
      expect(doubles.control).toHaveBeenCalledTimes(1);
      expect(doubles.control.mock.calls[0]?.[0]).toBe("send");
      const context = doubles.control.mock.calls[0]?.[5];
      const intent = { operation: "send", sessionId: "session" };
      const stillCurrent = vi.fn(() => true);
      expect(await context.confirmWorkspaceResume(intent, stillCurrent)).toEqual({
        session: "resume-ticket",
      });
      expect(confirmWorkspaceResume).toHaveBeenCalledExactlyOnceWith(
        intent,
        [{ id: "session" }],
        "zh-CN",
        expect.any(Function),
      );
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
    });

    it("stays quiet on ready-empty, ready-direct, ready-command, and ready-handoff with ArrowUp icon", () => {
      const { form, input, statusBar, primaryButton } = renderComposer("");
      expectMountedState(form, "ready", "ready-empty");
      expect(statusBar()).toBeNull();
      expect(input).not.toHaveAttribute("aria-describedby");
      expect(primaryButton()).toBeDisabled();
      expect(primaryButton()).toHaveAttribute("data-send-state", "ready");
      expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();

      // Direct ready draft uses ArrowUp (never ListPlus or CornerDownRight)
      fireEvent.change(input, { target: { value: "准备发送" } });
      expectMountedState(form, "ready", "ready-direct");
      expect(statusBar()).toBeNull();
      expect(primaryButton()).toBeEnabled();
      expect(primaryButton()).not.toHaveAttribute("data-send-mode");
      expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
      expect(primaryButton()?.querySelector("svg.lucide-list-plus")).toBeNull();
      expect(primaryButton()?.querySelector("svg.lucide-corner-down-right")).toBeNull();

      // Local slash panel command (/model) enters ready-command
      fireEvent.change(input, { target: { value: "/model" } });
      expectMountedState(form, "ready", "ready-command");
      expect(statusBar()).toBeNull();
      expect(primaryButton()).toBeEnabled();
      expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
      cleanup();

      // Owner-handoff draft enters ready-handoff with handoff tooltip
      doubles.session.live = {
        ...doubles.session.live!,
        ownerHandoff: true,
      };
      const handoff = renderComposer("接管并发送");
      expectMountedState(handoff.form, "ready", "ready-handoff");
      expect(handoff.statusBar()).toBeNull();
      expect(handoff.primaryButton()).toBeEnabled();
      expect(handoff.primaryButton()).toHaveAttribute(
        "title",
        composerSendStateCopy["zh-CN"].handoffTitle,
      );
      expect(handoff.primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
    });
  });

  describe("state 2: queue / follow-up and F1 continuous same-session regressions", () => {
    it.each([
      ["queue", "C-13"],
      ["steer", "C-17"],
    ] as const)("%s preference, %s: empty draft only stops on click", async (mode, _cell) => {
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        turnId: "turn-1",
        sendEnabled: false,
        stopEnabled: true,
        executionLocation: "agentkib",
      };
      const preference = deferred<{ preference: SendWhileRunning }>();
      const { input, statusBar, primaryButton } = renderComposer("", {
        preferencePromise: preference.promise,
      });
      await act(async () => {
        preference.resolve({ preference: mode });
        await preference.promise;
      });
      expect(statusBar()).toHaveTextContent(
        mode === "queue"
          ? composerSendStateCopy["zh-CN"].queueEmptyQueue
          : composerSendStateCopy["zh-CN"].queueEmptySteer,
      );
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      });
      expect(doubles.control).not.toHaveBeenCalled();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(primaryButton()!));
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
    });

    it("C-18: active queue uses the steer preference for Enter and click, and queues on alternate Enter", async () => {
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
      const queueRead = deferred<{
        sessionId: string;
        paused: boolean;
        data: { id: string; status: string; text: string }[];
      }>();
      doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
      const pref = deferred<{ preference: SendWhileRunning }>();

      const { form, input, statusBar, primaryButton } = renderComposer("", {
        preferencePromise: pref.promise,
      });
      await act(async () => {
        pref.resolve({ preference: "queue" });
        queueRead.resolve({
          sessionId: "session",
          paused: false,
          data: [
            { id: "q1", status: "pending", text: "First" },
            { id: "q2", status: "pending", text: "Second" },
          ],
        });
        await Promise.all([pref.promise, queueRead.promise]);
      });
      await flushMicrotasks();

      expectMountedState(form, "queue", "queue-empty-running");
      expect(primaryButton()).toHaveAttribute("data-kind", "stop");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueEmptyQueue);
      expect(statusBar()?.querySelector('[data-slot="composer-send-state-dot"]')).toHaveAttribute(
        "data-pulse",
        "",
      );

      // Typing switches to queue-auto with ListPlus icon
      fireEvent.change(input, { target: { value: "下一条消息" } });
      expectMountedState(form, "queue", "queue-auto");
      expect(primaryButton()).toHaveAttribute("data-kind", "send");
      expect(primaryButton()).toHaveAttribute("data-send-state", "queue");
      expect(primaryButton()).toHaveAttribute("data-send-mode", "queue-add");
      expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy["zh-CN"].queueAdd);
      expect(primaryButton()?.querySelector("svg.lucide-list-plus")).not.toBeNull();
      expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).toBeNull();
      expect(statusBar()).toHaveAttribute("data-tone", "info");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueAutoCount(2));
      expect(
        statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
      ).toHaveTextContent(composerSendStateCopy["zh-CN"].shortSteer);
      cleanup();

      // Steer preference uses CornerDownRight icon and teal tone
      const steerPref = deferred<{ preference: SendWhileRunning }>();
      doubles.session.client!.sessionQueue = vi.fn().mockResolvedValue({
        sessionId: "session",
        paused: false,
        data: [],
      });
      const steerView = renderComposer("追加指令", { preferencePromise: steerPref.promise });
      await act(async () => {
        steerPref.resolve({ preference: "steer" });
        await steerPref.promise;
      });
      await flushMicrotasks();

      expectMountedState(steerView.form, "queue", "queue-steer");
      expect(steerView.primaryButton()).toHaveAttribute("data-send-mode", "steer");
      expect(steerView.primaryButton()).toHaveAttribute("aria-label", sessionCopy["zh-CN"].steer);
      expect(
        steerView.primaryButton()?.querySelector("svg.lucide-corner-down-right"),
      ).not.toBeNull();
      expect(steerView.primaryButton()?.querySelector("svg.lucide-arrow-up")).toBeNull();
      expect(steerView.statusBar()).toHaveAttribute("data-tone", "teal");
      expect(steerView.statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueSteer);
      expect(
        steerView.statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
      ).toHaveTextContent(composerSendStateCopy["zh-CN"].shortQueue);

      await act(async () => fireEvent.keyDown(steerView.input, { key: "Enter" }));
      fireEvent.change(steerView.input, { target: { value: "点击追加" } });
      await act(async () => fireEvent.click(steerView.primaryButton()!));
      fireEvent.change(steerView.input, { target: { value: "快捷键加入" } });
      await act(async () => fireEvent.keyDown(steerView.input, { key: "Enter", ctrlKey: true }));
      expect(doubles.runSessionAction.mock.calls).toEqual([
        ["steer", { text: "追加指令", turnId: "turn-1" }],
        ["steer", { text: "点击追加", turnId: "turn-1" }],
        ["queue-add", { text: "快捷键加入" }],
      ]);
      expect(doubles.control).not.toHaveBeenCalled();
    });

    it("F1: keeps idle paused Claude copy factual and dispatches direct send on Enter in one continuous session (user-paused & cancelled)", async () => {
      for (const pauseReason of ["user-paused", "cancelled"] as const) {
        cleanup();
        vi.clearAllMocks();
        doubles.control.mockResolvedValue(true);
        doubles.runSessionAction.mockResolvedValue({ accepted: true });
        doubles.session = defaultSession("zh-CN");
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
          schedule: { paused: true, reason: pauseReason, revision: 2 },
        };
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          features: {
            ...doubles.session.capabilities!.features,
            "stop-pauses-queue": { available: true },
            "queue-resume": { available: true },
          },
        };
        const queueRead = deferred<{
          sessionId: string;
          paused: boolean;
          requiresResume: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);

        // Single continuous mount: empty draft -> typing -> Enter -> cleared back to empty.
        const { form, input, statusBar, primaryButton } = renderComposer("");
        await act(async () => {
          queueRead.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q1", status: "pending", text: "Pending item" }],
          });
          await queueRead.promise;
        });
        await flushMicrotasks();

        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute("data-kind", "resume");
        expect(statusBar()).toHaveAttribute("data-tone", "amber");
        expect(statusBar()).toHaveTextContent("队列已暂停 · 恢复后继续处理待发消息");
        expect(statusBar()).not.toHaveTextContent(/排队|加入队列/);

        // Typing in the SAME composer switches directly to ready-direct (no queue promise broken)
        fireEvent.change(input, { target: { value: `直接发送(${pauseReason})` } });
        expectMountedState(form, "ready", "ready-direct");
        expect(statusBar()).toBeNull();
        expect(primaryButton()).toHaveAttribute("data-kind", "send");
        expect(primaryButton()).toHaveAttribute("aria-label", "发送");
        expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();

        // Pressing Enter dispatches direct control("send"), never queue-add
        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.control).toHaveBeenCalledTimes(1);
        expect(doubles.control.mock.calls[0]?.[0]).toBe("send");
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        // Clearing back to empty restores paused resume state immediately
        fireEvent.change(input, { target: { value: "" } });
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute("data-kind", "resume");
      }
    });

    it.each([
      ["claude-code", "claude-managed"],
      ["codex", "codex-managed"],
    ] as const)(
      "F1: aligns paused running %s queue-add button label with paused status bar and dispatches queue-add on Enter",
      async (agent, executionMode) => {
        doubles.session.current = {
          id: "session",
          agent,
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.canSend = false;
        doubles.session.canStop = true;
        doubles.session.sendAdmissionPhase = "denied";
        doubles.session.live = {
          ...doubles.session.live!,
          status: "running",
          executionMode,
          executionLocation: "agentkib",
          turnId: "turn-paused",
          sendEnabled: false,
          stopEnabled: true,
          schedule: { paused: true, reason: "user-paused", revision: 3 },
        };
        const queueRead = deferred<{
          sessionId: string;
          paused: boolean;
          requiresResume: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
        const pref = deferred<{ preference: SendWhileRunning }>();

        const { form, input, statusBar, primaryButton } = renderComposer("", {
          preferencePromise: pref.promise,
        });
        await act(async () => {
          pref.resolve({ preference: "queue" });
          queueRead.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q1", status: "pending", text: "Existing" }],
          });
          await Promise.all([pref.promise, queueRead.promise]);
        });
        await flushMicrotasks();

        // Empty while running+paused: stop remains usable, status explains queue is paused
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute("data-kind", "stop");

        // Typing in the SAME session enters paused queue-add with aligned non-auto button label
        fireEvent.change(input, { target: { value: "暂停队列内追加" } });
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute("data-kind", "send");
        expect(primaryButton()).toHaveAttribute("data-send-mode", "queue-add");
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["zh-CN"].queueAddPaused,
        );
        expect(primaryButton()?.getAttribute("aria-label")).not.toMatch(/自动执行/);
        expect(primaryButton()?.querySelector("svg.lucide-list-plus")).not.toBeNull();
        expect(statusBar()).toHaveAttribute("data-tone", "amber");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queuePausedDraft);
        expect(
          statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
        ).toHaveTextContent(composerSendStateCopy["zh-CN"].shortSteer);

        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
        expect(doubles.runSessionAction.mock.calls[0]?.[0]).toBe("queue-add");
        expect(doubles.control).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        locale: "zh-CN" as const,
        steerEmptyMatch: /追加到当前轮次.*队列已暂停/,
        steerEmptyForbid: /恢复队列才会发送|再開するまで送信されません/,
        pausedDraftSubject: /队列已暂停.*加入队列后需恢复队列才会发送/,
        pausedAltHint: /加入暂停队列/,
      },
      {
        locale: "zh-Hant" as const,
        steerEmptyMatch: /追加到目前輪次.*佇列已暫停/,
        steerEmptyForbid: /恢復佇列才會傳送|再開するまで送信されません/,
        pausedDraftSubject: /佇列已暫停.*加入佇列後需恢復佇列才會傳送/,
        pausedAltHint: /加入暫停佇列/,
      },
      {
        locale: "en-US" as const,
        steerEmptyMatch: /add to this turn.*queue paused/i,
        steerEmptyForbid: /wait until resumed/i,
        pausedDraftSubject: /Queue paused.*Queued messages wait until resumed/,
        pausedAltHint: /Queue \(paused\)/,
      },
      {
        locale: "ja-JP" as const,
        steerEmptyMatch: /現在のターンに追加できます.*キューは一時停止中/,
        steerEmptyForbid: /再開するまで送信されません/,
        pausedDraftSubject:
          /キュー一時停止.*キューに追加したメッセージは再開するまで送信されません/,
        pausedAltHint: /一時停止中キューへ/,
      },
    ])(
      "F1a (C-15/16/19/20): aligns running paused queue copy, entries (Enter/mouse/shortcut), and subject across $locale for steer vs queue",
      async ({ locale, steerEmptyMatch, steerEmptyForbid, pausedDraftSubject, pausedAltHint }) => {
        for (const [agent, executionMode] of [
          ["claude-code", "claude-managed"],
          ["codex", "codex-managed"],
          ["deepseek-harness", undefined],
        ] as const) {
          for (const preference of ["steer", "queue"] as const) {
            cleanup();
            vi.clearAllMocks();
            doubles.control.mockResolvedValue(true);
            doubles.runSessionAction.mockResolvedValue({ accepted: true });
            doubles.session = defaultSession(locale);
            doubles.session.current = {
              id: "session",
              agent,
              availability: "readable",
              workspace_id: "workspace",
            } as SessionController["current"];
            doubles.session.canSend = false;
            doubles.session.canStop = true;
            doubles.session.sendAdmissionPhase = "denied";
            doubles.session.live = {
              ...doubles.session.live!,
              status: "running",
              executionMode,
              executionLocation: "agentkib",
              turnId: "turn-f1a",
              sendEnabled: false,
              stopEnabled: true,
              schedule: { paused: true, reason: "user-paused", revision: 4 },
            };
            const queueRead = deferred<{
              sessionId: string;
              paused: boolean;
              requiresResume: boolean;
              data: { id: string; status: string; text: string }[];
            }>();
            doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
            const pref = deferred<{ preference: SendWhileRunning }>();

            const { form, input, statusBar, primaryButton } = renderComposer("", {
              preferencePromise: pref.promise,
            });
            await act(async () => {
              pref.resolve({ preference });
              queueRead.resolve({
                sessionId: "session",
                paused: true,
                requiresResume: true,
                data: [{ id: "q1", status: "pending", text: "Old paused item" }],
              });
              await Promise.all([pref.promise, queueRead.promise]);
            });
            await flushMicrotasks();

            // 1. Empty draft in running + paused state
            expect(primaryButton()).toHaveAttribute("data-kind", "stop");
            if (preference === "steer") {
              expectMountedState(form, "queue", "queue-empty-running");
              expect(statusBar()).toHaveAttribute("data-tone", "teal");
              expect(statusBar()).toHaveTextContent(steerEmptyMatch);
              expect(statusBar()).not.toHaveTextContent(steerEmptyForbid);
            } else {
              expectMountedState(form, "queue", "queue-paused");
              expect(statusBar()).toHaveAttribute("data-tone", "amber");
              expect(statusBar()).toHaveTextContent(pausedDraftSubject);
            }

            // 2. Type into SAME mounted form -> check primary copy, button label/title, hint, Enter, Mouse, Alternate shortcut
            fireEvent.change(input, { target: { value: "first-entry" } });
            if (preference === "steer") {
              expectMountedState(form, "queue", "queue-steer");
              expect(primaryButton()).toHaveAttribute("data-send-mode", "steer");
              expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy[locale].steer);
              expect(primaryButton()?.getAttribute("title")).toContain(
                composerSendStateCopy[locale].queueAddPaused,
              );
              expect(
                statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
              ).toHaveTextContent(pausedAltHint);

              // Enter -> steer
              fireEvent.keyDown(input, { key: "Enter" });
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(1, "steer", {
                text: "first-entry",
                turnId: "turn-f1a",
              });

              // Mouse click -> steer
              fireEvent.change(input, { target: { value: "mouse-steer" } });
              fireEvent.click(primaryButton()!);
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(2, "steer", {
                text: "mouse-steer",
                turnId: "turn-f1a",
              });

              // Alternate shortcut -> queue-add into paused queue
              fireEvent.change(input, { target: { value: "alt-queue" } });
              fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(3, "queue-add", {
                text: "alt-queue",
              });
            } else {
              expectMountedState(form, "queue", "queue-paused");
              expect(primaryButton()).toHaveAttribute("data-send-mode", "queue-add");
              expect(primaryButton()).toHaveAttribute(
                "aria-label",
                composerSendStateCopy[locale].queueAddPaused,
              );
              expect(primaryButton()?.getAttribute("title")).toContain(sessionCopy[locale].steer);
              expect(
                statusBar()?.querySelector('[data-slot="composer-send-state-hint"]'),
              ).toHaveTextContent(composerSendStateCopy[locale].shortSteer);

              // Enter -> queue-add
              fireEvent.keyDown(input, { key: "Enter" });
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(1, "queue-add", {
                text: "first-entry",
              });

              // Mouse click -> queue-add
              fireEvent.change(input, { target: { value: "mouse-queue" } });
              fireEvent.click(primaryButton()!);
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(2, "queue-add", {
                text: "mouse-queue",
              });

              // Alternate shortcut -> steer
              fireEvent.change(input, { target: { value: "alt-steer" } });
              fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
              await flushMicrotasks();
              expect(doubles.runSessionAction).toHaveBeenNthCalledWith(3, "steer", {
                text: "alt-steer",
                turnId: "turn-f1a",
              });
            }
            expect(doubles.control).not.toHaveBeenCalled();
          }
        }
      },
    );

    it.each([
      ["devin", "devin-print"],
      ["antigravity", "acp-managed"],
    ] as const)(
      "C-10: %s resumes only on empty click and queues typed text while paused",
      async (agent, executionMode) => {
        doubles.session.current = { ...doubles.session.current!, agent };
        doubles.session.live = { ...doubles.session.live!, executionMode };
        doubles.session.capabilities!.features["stop-pauses-queue"] = { available: true };
        const list = deferred<{
          sessionId: string;
          paused: boolean;
          requiresResume: boolean;
          data: { id: string; status: "pending"; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn(() => list.promise);
        const view = renderComposer("");
        await act(async () => {
          list.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q1", status: "pending", text: "待发旧项" }],
          });
          await list.promise;
        });
        expect(view.primaryButton()).toHaveAttribute("data-kind", "resume");
        await act(async () => {
          fireEvent.keyDown(view.input, { key: "Enter" });
          fireEvent.keyDown(view.input, { key: "Enter", ctrlKey: true });
        });
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        for (const [index, entry] of ["Enter", "click", "alternate Enter"].entries()) {
          const text = `保留暂停并入队 (${entry})`;
          fireEvent.change(view.input, { target: { value: text } });
          expect(view.primaryButton()).toHaveAttribute("data-send-mode", "queue-add");
          expect(view.primaryButton()).toHaveAccessibleName(
            composerSendStateCopy["zh-CN"].queueAddPaused,
          );
          await act(async () => {
            if (entry === "click") fireEvent.click(view.primaryButton()!);
            else
              fireEvent.keyDown(view.input, { key: "Enter", ctrlKey: entry === "alternate Enter" });
          });
          expect(doubles.runSessionAction).toHaveBeenCalledTimes(index + 1);
          expect(doubles.runSessionAction.mock.calls[index]?.slice(0, 2)).toEqual([
            "queue-add",
            { text },
          ]);
          expect(view.primaryButton()).toHaveAttribute("data-kind", "resume");
        }
        await act(async () => fireEvent.click(view.primaryButton()!));
        expect(doubles.runSessionAction).toHaveBeenNthCalledWith(4, "queue-resume", {});
        expect(doubles.control).not.toHaveBeenCalled();
      },
    );

    it("F1b (C-11/12/21) & M-04 (C-07): keeps unverified serial queue re-reads out of automatic-execution promises and keeps idle unpaused backlog out of running copy", async () => {
      for (const [agent, executionMode] of [
        ["devin", "devin-print"],
        ["antigravity", "acp-managed"],
      ] as const) {
        cleanup();
        vi.clearAllMocks();
        doubles.control.mockResolvedValue(true);
        doubles.runSessionAction.mockResolvedValue({ accepted: true });
        doubles.session = defaultSession("en-US");
        doubles.session.current = {
          id: "session",
          agent,
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.live = {
          ...doubles.session.live!,
          status: "idle",
          executionMode,
          sendEnabled: true,
        };

        type QueueResponse = {
          sessionId: string;
          paused: boolean;
          data: {
            id: string;
            status: "pending" | "claimed" | "dispatched" | "unknown";
            text: string;
          }[];
        };
        const read1 = deferred<QueueResponse>();
        let nextQueueRead: Promise<QueueResponse> = read1.promise;
        doubles.session.client!.sessionQueue = vi.fn(() => nextQueueRead);

        const { form, input, statusBar, primaryButton, rerender } = renderComposer("");
        // 1. Fresh paused read
        await act(async () => {
          read1.resolve({
            sessionId: "session",
            paused: true,
            data: [{ id: "q1", status: "pending", text: "Already waiting" }],
          });
          await read1.promise;
        });
        await flushMicrotasks();

        fireEvent.change(input, { target: { value: "Queued follow-up" } });
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["en-US"].queueAddPaused,
        );

        // 2. Trigger queue invalidation -> second read PENDING (hangs)
        const read2Pending = deferred<QueueResponse>();
        nextQueueRead = read2Pending.promise;
        act(() => {
          publishSessionInvalidation(doubles.session.client!, "session", ["queue"]);
        });
        await flushMicrotasks();
        expectMountedState(form, "queue", "queue-unverified");
        expect(statusBar()).toHaveAttribute("data-tone", "amber");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["en-US"].queueUnverifiedDraft);
        expect(statusBar()).not.toHaveTextContent(/Queue active/);
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["en-US"].queueAddUnverified,
        );
        expect(primaryButton()?.getAttribute("aria-label")).not.toMatch(/automatic execution/i);

        // Empty draft during unverified re-read must also stay queue-unverified
        fireEvent.change(input, { target: { value: "" } });
        expectMountedState(form, "queue", "queue-unverified");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["en-US"].queueUnverifiedEmpty);

        // Enter during pending re-read still queues once without claiming auto-execution
        fireEvent.change(input, { target: { value: "During pending re-read" } });
        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
        expect(doubles.runSessionAction.mock.calls[0]?.[0]).toBe("queue-add");

        // 3. Trigger invalidation -> third read FAILS (rejects)
        const read3Fail = deferred<QueueResponse>();
        nextQueueRead = read3Fail.promise;
        act(() => {
          publishSessionInvalidation(doubles.session.client!, "session", ["queue"]);
        });
        await act(async () => {
          read3Fail.reject(new Error("Queue reload failed"));
          await read3Fail.promise.catch(() => {});
        });
        await flushMicrotasks();
        fireEvent.change(input, { target: { value: "During failed re-read" } });
        expectMountedState(form, "queue", "queue-unverified");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["en-US"].queueUnverifiedDraft);
        expect(statusBar()).not.toHaveTextContent(/Queue active/);
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["en-US"].queueAddUnverified,
        );
        expect(primaryButton()?.getAttribute("aria-label")).not.toMatch(/automatic execution/i);
        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledTimes(2);
        expect(doubles.runSessionAction.mock.calls[1]?.[0]).toBe("queue-add");

        // 4. Positive control: independent fresh paused schedule overrides failed queue read
        const readOnSchedule = deferred<QueueResponse>();
        nextQueueRead = readOnSchedule.promise;
        doubles.session.live = {
          ...doubles.session.live!,
          schedule: { paused: true, reason: "user-paused", revision: 5 },
        };
        rerender(<SessionComposer />);
        fireEvent.change(input, { target: { value: "Schedule confirms pause" } });
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["en-US"].queueAddPaused,
        );

        await act(async () => fireEvent.click(primaryButton()!));
        expect(doubles.runSessionAction.mock.calls[2]?.slice(0, 2)).toEqual([
          "queue-add",
          { text: "Schedule confirms pause" },
        ]);

        // Clear schedule and confirm fresh fourth read (paused=true)
        const read4Paused = deferred<QueueResponse>();
        nextQueueRead = read4Paused.promise;
        doubles.session.live = { ...doubles.session.live!, schedule: undefined };
        rerender(<SessionComposer />);
        fireEvent.change(input, { target: { value: "Fresh queue read" } });
        await act(async () => {
          read4Paused.resolve({
            sessionId: "session",
            paused: true,
            data: [{ id: "q1", status: "pending", text: "Already waiting" }],
          });
          await read4Paused.promise;
        });
        await flushMicrotasks();
        expectMountedState(form, "queue", "queue-paused");
        expect(primaryButton()).toHaveAttribute(
          "aria-label",
          composerSendStateCopy["en-US"].queueAddPaused,
        );

        // 5. Negative control + M-04 (C-07): fresh fifth read confirms unpaused backlog -> active copy, empty draft must NOT say "Turn running"
        const read5Active = deferred<QueueResponse>();
        nextQueueRead = read5Active.promise;
        act(() => {
          publishSessionInvalidation(doubles.session.client!, "session", ["queue"]);
        });
        await act(async () => {
          read5Active.resolve({
            sessionId: "session",
            paused: false,
            data: [{ id: "q1", status: "pending", text: "Already waiting" }],
          });
          await read5Active.promise;
        });
        await flushMicrotasks();
        expectMountedState(form, "queue", "queue-auto");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["en-US"].queueHeldAuto);
        expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy["en-US"].queueAdd);

        // M-04: idle unpaused backlog with empty draft -> "Queue active", NOT "Turn running", no pulse dot
        fireEvent.change(input, { target: { value: "" } });
        expectMountedState(form, "queue", "queue-empty-running");
        expect(statusBar()).toHaveTextContent(composerSendStateCopy["en-US"].queueEmptyHeld);
        expect(statusBar()).not.toHaveTextContent(/Turn running|本轮运行中|実行中/);
        expect(
          statusBar()?.querySelector('[data-slot="composer-send-state-dot"]'),
        ).not.toHaveAttribute("data-pulse");
        expect(doubles.control).not.toHaveBeenCalled();
      }
    });

    it("M-05 & M-06 (C-23/24): surfaces single-side follow-up shortcut honestly instead of falling into running-no-queue or lying on empty draft", async () => {
      // C-23: preference=steer, steer unavailable, queue-add granted -> Enter no-op, Ctrl+Enter queues (across active/paused/unverified)
      for (const mode of ["active", "paused", "unverified"] as const) {
        cleanup();
        vi.clearAllMocks();
        doubles.runSessionAction.mockResolvedValue({ accepted: true });
        doubles.session = defaultSession("zh-CN");
        doubles.session.current = {
          id: "session",
          agent: "claude-code",
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.canSend = false;
        doubles.session.canStop = true;
        doubles.session.sendAdmissionPhase = "denied";
        doubles.session.live = {
          ...doubles.session.live!,
          status: "running",
          executionMode: "claude-managed",
          executionLocation: "agentkib",
          turnId: "turn-c23",
          sendEnabled: false,
          stopEnabled: true,
          schedule:
            mode === "paused" ? { paused: true, reason: "user-paused", revision: 2 } : undefined,
        };
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          features: {
            ...doubles.session.capabilities!.features,
            steer: { available: false },
            "queue-add": { available: true },
          },
        };
        if (mode === "unverified") {
          doubles.session.client!.sessionQueue = vi
            .fn()
            .mockRejectedValue(new Error("queue read error"));
        }
        const pref = deferred<{ preference: SendWhileRunning }>();
        const { form, input, statusBar } = renderComposer("", { preferencePromise: pref.promise });
        await act(async () => {
          pref.resolve({ preference: "steer" });
          await pref.promise;
        });
        await flushMicrotasks();

        const expectedSubstate =
          mode === "paused"
            ? "queue-paused"
            : mode === "unverified"
              ? "queue-unverified"
              : "queue-empty-running";
        expectMountedState(form, "queue", expectedSubstate);
        expect(statusBar()).toHaveTextContent(/暂不可追加/);
        expect(statusBar()).not.toHaveTextContent(composerSendStateCopy["zh-CN"].queueEmptyQueue);

        fireEvent.change(input, { target: { value: "shortcut-queue" } });
        expectMountedState(form, "queue", mode === "active" ? "queue-auto" : expectedSubstate);
        expect(statusBar()).toHaveTextContent(/暂不可追加/);
        expect(statusBar()).not.toHaveTextContent(
          composerSendStateCopy["zh-CN"].blockedRunningNoQueue,
        );

        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
          text: "shortcut-queue",
        });
      }

      // C-24: preference=queue, queue-add unavailable, steer granted -> Enter no-op, Ctrl+Enter steers
      cleanup();
      vi.clearAllMocks();
      doubles.runSessionAction.mockResolvedValue({ accepted: true });
      doubles.session = defaultSession("zh-CN");
      doubles.session.current = {
        id: "session",
        agent: "codex",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionMode: "codex-managed",
        executionLocation: "agentkib",
        turnId: "turn-c24",
        sendEnabled: false,
        stopEnabled: true,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: false },
          steer: { available: true },
        },
      };
      const prefQueue = deferred<{ preference: SendWhileRunning }>();
      const c24 = renderComposer("", { preferencePromise: prefQueue.promise });
      await act(async () => {
        prefQueue.resolve({ preference: "queue" });
        await prefQueue.promise;
      });
      await flushMicrotasks();
      expectMountedState(c24.form, "queue", "queue-empty-running");
      expect(c24.statusBar()).toHaveTextContent(/暂不可排队/);
      expect(c24.statusBar()).not.toHaveTextContent(composerSendStateCopy["zh-CN"].queueEmptyQueue);

      fireEvent.change(c24.input, { target: { value: "shortcut-steer" } });
      expectMountedState(c24.form, "queue", "queue-steer");
      expect(c24.statusBar()).toHaveTextContent(/暂不可排队/);
      fireEvent.keyDown(c24.input, { key: "Enter" });
      await flushMicrotasks();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();

      fireEvent.keyDown(c24.input, { key: "Enter", ctrlKey: true });
      await flushMicrotasks();
      expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("steer", {
        text: "shortcut-steer",
        turnId: "turn-c24",
      });
    });

    it("M-07 (C-25/26): aligns compacting empty & non-empty copy across steer/queue preferences and all 3 pause states", async () => {
      // C-25: compacting + queue preference + empty draft -> queueEmptyCompacting (not "本轮运行中")
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        activity: "compacting",
        executionLocation: "agentkib",
        turnId: "turn-compact",
        sendEnabled: false,
        stopEnabled: true,
      };
      const prefQ = deferred<{ preference: SendWhileRunning }>();
      const compactQueue = renderComposer("", { preferencePromise: prefQ.promise });
      await act(async () => {
        prefQ.resolve({ preference: "queue" });
        await prefQ.promise;
      });
      await flushMicrotasks();
      expectMountedState(compactQueue.form, "queue", "queue-empty-running");
      expect(compactQueue.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].queueEmptyCompacting,
      );
      expect(compactQueue.statusBar()).not.toHaveTextContent(/本轮运行中/);

      // C-26: compacting + steer preference across active/paused/unverified -> Enter no-op, Ctrl+Enter queues
      for (const mode of ["active", "paused", "unverified"] as const) {
        cleanup();
        vi.clearAllMocks();
        doubles.runSessionAction.mockResolvedValue({ accepted: true });
        doubles.session = defaultSession("zh-CN");
        doubles.session.canSend = false;
        doubles.session.canStop = true;
        doubles.session.sendAdmissionPhase = "denied";
        doubles.session.live = {
          ...doubles.session.live!,
          status: "running",
          activity: "compacting",
          executionLocation: "agentkib",
          turnId: "turn-compact-steer",
          sendEnabled: false,
          stopEnabled: true,
          schedule:
            mode === "paused" ? { paused: true, reason: "user-paused", revision: 6 } : undefined,
        };
        if (mode === "unverified") {
          doubles.session.client!.sessionQueue = vi
            .fn()
            .mockRejectedValue(new Error("queue unavailable"));
        }
        const prefS = deferred<{ preference: SendWhileRunning }>();
        const view = renderComposer("", { preferencePromise: prefS.promise });
        await act(async () => {
          prefS.resolve({ preference: "steer" });
          await prefS.promise;
        });
        await flushMicrotasks();

        const expectedEmptySubstate =
          mode === "paused"
            ? "queue-paused"
            : mode === "unverified"
              ? "queue-unverified"
              : "queue-empty-running";
        expectMountedState(view.form, "queue", expectedEmptySubstate);
        expect(view.statusBar()).toHaveTextContent(/正在整理上下文.*暂不可追加/);
        if (mode === "paused") {
          expect(view.statusBar()).toHaveAttribute("data-tone", "amber");
          expect(view.statusBar()).toHaveTextContent(/已暂停队列/);
        } else if (mode === "unverified") {
          expect(view.statusBar()).toHaveAttribute("data-tone", "amber");
          expect(view.statusBar()).toHaveTextContent(/状态待确认/);
        }

        fireEvent.change(view.input, { target: { value: "compact-alt" } });
        expectMountedState(
          view.form,
          "queue",
          mode === "active" ? "queue-auto" : expectedEmptySubstate,
        );
        fireEvent.keyDown(view.input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        fireEvent.keyDown(view.input, { key: "Enter", ctrlKey: true });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", {
          text: "compact-alt",
        });
      }
    });

    it("F1: keeps Devin serial backlog behavior distinct for unpaused vs paused queues in continuous flow", async () => {
      for (const paused of [false, true]) {
        cleanup();
        vi.clearAllMocks();
        doubles.control.mockResolvedValue(true);
        doubles.runSessionAction.mockResolvedValue({ accepted: true });
        doubles.session = defaultSession("zh-CN");
        doubles.session.current = {
          id: "session",
          agent: "devin",
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.live = {
          ...doubles.session.live!,
          status: "idle",
          executionMode: "devin-print",
          sendEnabled: true,
        };
        const queueRead = deferred<{
          sessionId: string;
          paused: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);

        const { form, input, statusBar, primaryButton } = renderComposer("Devin 积压排队");
        await act(async () => {
          queueRead.resolve({
            sessionId: "session",
            paused,
            data: [{ id: "q1", status: "pending", text: "Backlog item" }],
          });
          await queueRead.promise;
        });
        await flushMicrotasks();

        if (paused) {
          expectMountedState(form, "queue", "queue-paused");
          expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queuePausedDraft);
          expect(primaryButton()).toHaveAttribute(
            "aria-label",
            composerSendStateCopy["zh-CN"].queueAddPaused,
          );
        } else {
          expectMountedState(form, "queue", "queue-auto");
          expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].queueHeldAuto);
          expect(primaryButton()).toHaveAttribute("aria-label", sessionCopy["zh-CN"].queueAdd);
        }
        expect(primaryButton()?.querySelector("svg.lucide-list-plus")).not.toBeNull();

        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
        expect(doubles.runSessionAction.mock.calls[0]?.[0]).toBe("queue-add");
        expect(doubles.control).not.toHaveBeenCalled();
      }
    });

    it("enforces the 800ms stop-to-resume cooldown guard (Mutation 10)", async () => {
      vi.useFakeTimers();
      doubles.session.current = {
        id: "session",
        agent: "claude-code",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionMode: "claude-managed",
        executionLocation: "agentkib",
        turnId: "turn-cool",
        sendEnabled: false,
        stopEnabled: true,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "stop-pauses-queue": { available: true },
          "queue-resume": { available: true },
        },
      };
      const initialQueueRead = deferred<{
        sessionId: string;
        paused: boolean;
        requiresResume: boolean;
        data: { id: string; status: string; text: string }[];
      }>();
      const settledQueueRead = deferred<{
        sessionId: string;
        paused: boolean;
        requiresResume: boolean;
        data: { id: string; status: string; text: string }[];
      }>();
      doubles.session.client!.sessionQueue = vi
        .fn()
        .mockReturnValueOnce(initialQueueRead.promise)
        .mockReturnValue(settledQueueRead.promise);

      const view = renderComposer("");
      await act(async () => {
        initialQueueRead.resolve({
          sessionId: "session",
          paused: false,
          requiresResume: false,
          data: [{ id: "q1", status: "pending", text: "Waiting after stop" }],
        });
        await initialQueueRead.promise;
      });
      await flushMicrotasks();
      expect(view.primaryButton()).toHaveAttribute("data-kind", "stop");

      // Click Stop to arm the 800ms stop-to-resume guard
      await act(async () => {
        fireEvent.click(view.primaryButton()!);
        await Promise.resolve();
      });

      // Turn settles into paused queue with empty draft
      doubles.session = {
        ...doubles.session,
        canSend: true,
        canStop: false,
        sendAdmissionPhase: "allowed",
        live: {
          ...doubles.session.live!,
          status: "idle",
          revision: 4,
          turnId: undefined,
          sendEnabled: true,
          stopEnabled: false,
          schedule: { paused: true, reason: "cancelled", revision: 4 },
        },
        capabilities: {
          ...doubles.session.capabilities!,
          features: {
            ...doubles.session.capabilities!.features,
            stop: { available: false },
            "queue-resume": { available: true },
          },
        },
      };
      view.rerender(<SessionComposer />);
      await act(async () => {
        settledQueueRead.resolve({
          sessionId: "session",
          paused: true,
          requiresResume: true,
          data: [{ id: "q1", status: "pending", text: "Waiting after stop" }],
        });
        await settledQueueRead.promise;
      });
      await flushMicrotasks();

      expectMountedState(view.form, "queue", "queue-paused");
      expect(view.primaryButton()).toHaveAttribute("data-kind", "resume");

      // At 10ms and 799ms the guard MUST still be cooling and reject clicks
      act(() => {
        vi.advanceTimersByTime(10);
      });
      expect(view.primaryButton()).toHaveAttribute("data-guard", "cooling");
      expect(view.primaryButton()).toBeDisabled();
      fireEvent.click(view.primaryButton()!);
      expect(doubles.runSessionAction).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(789);
      });
      expect(view.primaryButton()).toHaveAttribute("data-guard", "cooling");
      expect(view.primaryButton()).toBeDisabled();

      // At 800ms cooldown ends and fresh click dispatches queue-resume
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.primaryButton()).not.toHaveAttribute("data-guard");
      expect(view.primaryButton()).toBeEnabled();
      fireEvent.mouseDown(view.primaryButton()!);
      fireEvent.click(view.primaryButton()!);
      await flushMicrotasks();
      expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
      expect(doubles.runSessionAction.mock.calls[0]?.[0]).toBe("queue-resume");
    });
  });

  describe("state 3: in-progress, F3 detached send, F4 button/bar sync, and S3 settingsOnlyBlocked", () => {
    it("synchronizes U44 300ms reveal between status bar and disabled submit button for sending and resuming-queue", async () => {
      vi.useFakeTimers();
      const pending = deferred<boolean>();
      doubles.control.mockReturnValueOnce(pending.promise);

      const { form, statusBar, primaryButton } = renderComposer("提交一条消息");
      act(() => {
        fireEvent.submit(form);
      });

      expectMountedState(form, "in-progress", "sending");
      expect(primaryButton()).toBeDisabled();
      expect(primaryButton()).not.toHaveAttribute("aria-busy");
      expect(primaryButton()?.querySelector("svg.lucide-loader-circle")).toBeNull();
      expect(statusBar()).toBeNull();

      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(primaryButton()).not.toHaveAttribute("aria-busy");
      expect(statusBar()).toBeNull();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(primaryButton()?.querySelector("svg.lucide-loader-circle")).not.toBeNull();
      expect(statusBar()).toHaveAttribute("data-send-substate", "sending");
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].progressSending);

      await act(async () => {
        pending.resolve(true);
        await pending.promise;
      });
      expectMountedState(form, "ready", "ready-empty");
      expect(statusBar()).toBeNull();
      cleanup();

      // resuming-queue: 0-299ms silent, 300ms status bar + resume spinner appear together
      doubles.session = defaultSession("zh-CN");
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
        schedule: { paused: true, reason: "user-paused", revision: 2 },
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "stop-pauses-queue": { available: true },
          "queue-resume": { available: true },
        },
      };
      const queueRead = deferred<{
        sessionId: string;
        paused: boolean;
        requiresResume: boolean;
        data: { id: string; status: string; text: string }[];
      }>();
      doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
      const pendingResume = deferred<{ accepted: boolean }>();
      doubles.runSessionAction.mockReturnValueOnce(pendingResume.promise);

      const resumeView = renderComposer("");
      await act(async () => {
        queueRead.resolve({
          sessionId: "session",
          paused: true,
          requiresResume: true,
          data: [{ id: "q1", status: "pending", text: "Queued" }],
        });
        await queueRead.promise;
      });
      await flushMicrotasks();

      expect(resumeView.primaryButton()).toHaveAttribute("data-kind", "resume");
      fireEvent.mouseDown(resumeView.primaryButton()!);
      fireEvent.click(resumeView.primaryButton()!);

      expectMountedState(resumeView.form, "in-progress", "resuming-queue");
      expect(resumeView.statusBar()).toBeNull();
      expect(resumeView.primaryButton()).not.toHaveAttribute("aria-busy");

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(resumeView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressResumingQueue,
      );
      expect(resumeView.primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(resumeView.primaryButton()?.querySelector("svg.lucide-loader-circle")).not.toBeNull();

      await act(async () => {
        pendingResume.resolve({ accepted: true });
        await pendingResume.promise;
      });
    });

    it("F3: keeps detached managed Claude slow send in sending (not other-busy), keeps editor editable, and yields text bar when transcript owns receipt", () => {
      vi.useFakeTimers();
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
      };
      doubles.session.registerSendDraft = vi.fn(() => () => {});
      doubles.session.busy = true;
      doubles.session.pendingSend = {
        sessionId: "session",
        requestId: "req-detached-1",
        text: "慢路径直发消息",
        sending: true,
      };

      // Case A: no transcript receipt preview yet -> 300ms reveals sending bar + button spinner
      const withoutReceipt = renderComposer("");
      expectMountedState(withoutReceipt.form, "in-progress", "sending");
      expect(withoutReceipt.input).toBeEnabled();
      expect(withoutReceipt.statusBar()).toBeNull();
      expect(withoutReceipt.primaryButton()).not.toHaveAttribute("aria-busy");

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(withoutReceipt.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressSending,
      );
      expect(withoutReceipt.statusBar()).not.toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedOtherBusy,
      );
      expect(withoutReceipt.primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(withoutReceipt.input).toBeEnabled();
      cleanup();

      // Case B: transcript preview already owns in-flight receipt -> text bar yields, button spins at 300ms
      doubles.session.pendingMessagePreviews = [
        {
          requestId: "req-detached-1",
          text: "慢路径直发消息",
          sending: true,
        },
      ];
      const withReceipt = renderComposer("起草下一条");
      expectMountedState(withReceipt.form, "in-progress", "sending");
      expect(withReceipt.input).toBeEnabled();
      expect(withReceipt.statusBar()).toBeNull();
      expect(withReceipt.primaryButton()).not.toHaveAttribute("aria-busy");

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(withReceipt.statusBar()).toBeNull();
      expect(withReceipt.primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(withReceipt.primaryButton()?.querySelector("svg.lucide-loader-circle")).not.toBeNull();
      expect(withReceipt.input).toBeEnabled();
    });

    it("shows immediate progress for flushing-settings, uploading, and stopping", async () => {
      // 1. flushing-settings
      const flush = deferred<boolean>();
      doubles.flushModelDraft = () => flush.promise;
      const settingsView = renderComposer("先应用设置再发");
      act(() => {
        fireEvent.submit(settingsView.form);
      });
      expectMountedState(settingsView.form, "in-progress", "flushing-settings");
      expect(settingsView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressSettings,
      );
      expect(settingsView.primaryButton()).toHaveAttribute("aria-busy", "true");
      await act(async () => {
        fireEvent.submit(settingsView.form);
        fireEvent.keyDown(settingsView.input, { key: "Enter" });
      });
      expect(doubles.control).not.toHaveBeenCalled();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      await act(async () => {
        flush.resolve(false);
        await flush.promise;
      });
      expect(settingsView.input).toHaveValue("先应用设置再发");
      expect(doubles.control).not.toHaveBeenCalled();
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      cleanup();

      // 2. uploading
      const upload = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(upload.promise);
      const uploadView = renderComposer("带附件");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["hello"], "report.txt", { type: "text/plain" })] },
      });
      expectMountedState(uploadView.form, "in-progress", "uploading");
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
      expectMountedState(uploadView.form, "ready", "ready-direct");
      expect(uploadView.statusBar()).toBeNull();
      cleanup();

      // 3. stopping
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
      expectMountedState(stopView.form, "in-progress", "stopping");
      expect(stopView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressStopping,
      );
    });

    it.each([
      [
        "unverified",
        {
          sendAdmissionPhase: "unverified" as SendAdmissionPhase,
          controlReady: false,
          canSend: false,
        },
        "verifying" as ComposerSendSubstate,
        composerSendStateCopy["zh-CN"].progressVerifying,
      ],
      [
        "verifying-busy",
        { sendAdmissionPhase: "busy" as SendAdmissionPhase, controlReady: false, canSend: false },
        "verifying-busy" as ComposerSendSubstate,
        composerSendStateCopy["zh-CN"].progressVerifyingBusy,
      ],
      [
        "waiting-stream",
        {
          sendAdmissionPhase: "busy" as SendAdmissionPhase,
          sendAdmissionWaitingForStream: true,
          controlReady: false,
          canSend: false,
        },
        "waiting-stream" as ComposerSendSubstate,
        composerSendStateCopy["zh-CN"].progressWaitingStream,
      ],
      [
        "settingsOnlyBlocked (S3)",
        {
          sendAdmissionPhase: "allowed" as SendAdmissionPhase,
          settingsOnlyBlocked: true,
          busy: true,
        },
        "verifying" as ComposerSendSubstate,
        composerSendStateCopy["zh-CN"].progressSettingsWait,
      ],
    ])(
      "F4 + S3: reveals status bar and disabled submit spinner together at 300ms for %s",
      (_label, overrides, expectedSubstate, expectedText) => {
        vi.useFakeTimers();
        Object.assign(doubles.session, overrides);
        const { form, statusBar, primaryButton } = renderComposer("等待核验");

        expectMountedState(form, "in-progress", expectedSubstate);
        expect(statusBar()).toBeNull();
        expect(primaryButton()).toBeDisabled();
        expect(primaryButton()).not.toHaveAttribute("aria-busy");
        expect(primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();

        act(() => {
          vi.advanceTimersByTime(299);
        });
        expect(statusBar()).toBeNull();
        expect(primaryButton()).not.toHaveAttribute("aria-busy");

        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(statusBar()).toHaveTextContent(expectedText);
        expect(primaryButton()).toHaveAttribute("aria-busy", "true");
        expect(primaryButton()?.querySelector("svg.lucide-loader-circle")).not.toBeNull();
      },
    );

    it("F4 (C-27): can stop, but cannot send, while the follow-up preference is pending", async () => {
      vi.useFakeTimers();
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-check",
        sendEnabled: false,
        stopEnabled: true,
      };
      const neverSettledPref = deferred<{ preference: SendWhileRunning }>();
      const { form, input, statusBar, primaryButton } = renderComposer("正在核对偏好", {
        preferencePromise: neverSettledPref.promise,
      });

      expectMountedState(form, "in-progress", "verifying");
      expect(primaryButton()).toHaveAttribute("data-kind", "stop");
      expect(primaryButton()).toBeEnabled();

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].progressVerifying);
      expect(primaryButton()).toHaveAttribute("data-kind", "stop");
      expect(primaryButton()).toBeEnabled();
      expect(primaryButton()).not.toHaveAttribute("aria-busy");

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      });
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(doubles.control).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(primaryButton()!));
      expect(doubles.control).toHaveBeenCalledExactlyOnceWith("stop");
      expect(doubles.runSessionAction).not.toHaveBeenCalled();
      expect(input).toHaveValue("正在核对偏好");
    });

    it("F4a (C-28/29/30) & M-08 (C-31): keeps permitted /model mouse & Enter clickable at 0/299/300/301ms during settingsOnlyBlocked & checkingFollowUp, and blocks /model during compacting", () => {
      vi.useFakeTimers();
      doubles.open.mockReturnValue(true);
      doubles.session.canSend = false;
      doubles.session.settingsOnlyBlocked = true;
      doubles.session.busy = false;
      doubles.session.sendAdmissionPhase = "allowed";

      // Check 0ms, 299ms, 300ms, 301ms for mouse click & Enter on /model
      for (const elapsed of [0, 299, 300, 301] as const) {
        cleanup();
        doubles.open.mockClear().mockReturnValue(true);
        doubles.control.mockClear();
        doubles.runSessionAction.mockClear();

        const view = renderComposer("/model");
        if (elapsed > 0) {
          act(() => {
            vi.advanceTimersByTime(elapsed);
          });
        }
        expectMountedState(view.form, "ready", "ready-command");
        expect(view.statusBar()).toBeNull();
        expect(view.primaryButton()).toBeEnabled();
        expect(view.primaryButton()).not.toHaveAttribute("aria-busy");
        expect(view.primaryButton()?.querySelector("svg.lucide-arrow-up")).not.toBeNull();

        fireEvent.click(view.primaryButton()!);
        expect(doubles.open).toHaveBeenCalledExactlyOnceWith("models");
        expect(view.input).toHaveValue("");
        expect(doubles.control).not.toHaveBeenCalled();
        expect(doubles.runSessionAction).not.toHaveBeenCalled();

        // Enter also opens the panel at the exact same timestamp
        doubles.open.mockClear();
        fireEvent.change(view.input, { target: { value: "/model" } });
        fireEvent.keyDown(view.input, { key: "Enter" });
        expect(doubles.open).toHaveBeenCalledExactlyOnceWith("models");
        expect(view.input).toHaveValue("");
        expect(doubles.control).not.toHaveBeenCalled();
      }

      // Contrast: ordinary text during settingsOnlyBlocked still disables button & shows spinner at 301ms
      cleanup();
      doubles.session = defaultSession("en-US");
      doubles.session.canSend = false;
      doubles.session.settingsOnlyBlocked = true;
      doubles.session.busy = false;
      const ordinary = renderComposer("Ordinary draft during settings save");
      act(() => {
        vi.advanceTimersByTime(301);
      });
      expectMountedState(ordinary.form, "in-progress", "verifying");
      expect(ordinary.primaryButton()).toBeDisabled();
      expect(ordinary.primaryButton()).toHaveAttribute("aria-busy", "true");
      expect(ordinary.statusBar()).toHaveTextContent("Saving settings · Ready to send when done");
      expect(ordinary.statusBar()).not.toHaveTextContent(/Sending resumes/);

      // After settings save completes, ordinary text returns to ready-direct
      doubles.session.settingsOnlyBlocked = false;
      doubles.session.canSend = true;
      ordinary.rerender(<SessionComposer />);
      expectMountedState(ordinary.form, "ready", "ready-direct");
      expect(ordinary.primaryButton()).toBeEnabled();
      expect(ordinary.primaryButton()).not.toHaveAttribute("aria-busy");

      // C-29: checkingFollowUp + /model stays ready-command and clickable at 301ms
      cleanup();
      doubles.open.mockClear().mockReturnValue(true);
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-cmd-check",
        sendEnabled: false,
        stopEnabled: true,
      };
      const neverSettledPref = deferred<{ preference: SendWhileRunning }>();
      const checkingCmd = renderComposer("/model", {
        preferencePromise: neverSettledPref.promise,
      });
      act(() => {
        vi.advanceTimersByTime(301);
      });
      expectMountedState(checkingCmd.form, "ready", "ready-command");
      expect(checkingCmd.primaryButton()).toBeEnabled();
      fireEvent.click(checkingCmd.primaryButton()!);
      expect(doubles.open).toHaveBeenCalledExactlyOnceWith("models");

      // C-29b: passive verifying-busy (301ms) must never disable an enabled local /model button (V-13b)
      cleanup();
      doubles.open.mockClear().mockReturnValue(true);
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.controlReady = false;
      doubles.session.sendAdmissionPhase = "busy";
      const busyCmd = renderComposer("/model");
      act(() => {
        vi.advanceTimersByTime(301);
      });
      expectMountedState(busyCmd.form, "in-progress", "verifying-busy");
      expect(busyCmd.primaryButton()).toBeEnabled();
      expect(busyCmd.primaryButton()).not.toHaveAttribute("aria-busy");
      fireEvent.click(busyCmd.primaryButton()!);
      expect(doubles.open).toHaveBeenCalledExactlyOnceWith("models");

      // C-31 (M-08): compacting + /model must NOT falsely light up as ready-command
      cleanup();
      doubles.open.mockClear().mockReturnValue(true);
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        activity: "compacting",
        executionLocation: "agentkib",
        turnId: "turn-cmd-compact",
        sendEnabled: false,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: false },
        },
      };
      const compactCmd = renderComposer("/model");
      expectMountedState(compactCmd.form, "blocked", "compacting-no-queue");
      expect(compactCmd.primaryButton()).toBeDisabled();
      fireEvent.click(compactCmd.primaryButton()!);
      expect(doubles.open).not.toHaveBeenCalled();
    });

    it("M-10 (C-35): aligns uploading status copy with steer preference vs queue vs no follow-up grant", async () => {
      // 1. Running + steer preference -> progressUploadingSteer
      const upload1 = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(upload1.promise);
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-upload-steer",
        sendEnabled: false,
        stopEnabled: true,
      };
      const prefSteer = deferred<{ preference: SendWhileRunning }>();
      const steerUpload = renderComposer("带图追加", { preferencePromise: prefSteer.promise });
      await act(async () => {
        prefSteer.resolve({ preference: "steer" });
        await prefSteer.promise;
      });
      await flushMicrotasks();
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["img"], "a.png", { type: "image/png" })] },
      });
      expectMountedState(steerUpload.form, "in-progress", "uploading");
      expect(steerUpload.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressUploadingSteer,
      );
      cleanup();

      // 2. Running + no queue/steer grant -> progressUploadingPending (never falsely promises queueing)
      const upload2 = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(upload2.promise);
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.canStop = true;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionLocation: "agentkib",
        turnId: "turn-upload-noq",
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
      const noQueueUpload = renderComposer("无队列上传");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["img"], "b.png", { type: "image/png" })] },
      });
      expectMountedState(noQueueUpload.form, "in-progress", "uploading");
      expect(noQueueUpload.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].progressUploadingPending,
      );
      expect(noQueueUpload.statusBar()).not.toHaveTextContent(/可加入队列/);
    });
  });

  describe("state 4: complete blocked matrix, F2 length/references, and F5 access permission", () => {
    it.each([
      [
        "unlisted",
        { sendAdmissionPhase: "unlisted" as SendAdmissionPhase, canSend: false },
        "unlisted" as ComposerSendSubstate,
        "red",
        composerSendStateCopy["zh-CN"].blockedUnlisted,
      ],
      [
        "workspace",
        { sendAdmissionPhase: "workspace" as SendAdmissionPhase, canSend: false },
        "workspace" as ComposerSendSubstate,
        "amber",
        composerSendStateCopy["zh-CN"].blockedWorkspace,
      ],
      [
        "authority",
        { sendAdmissionPhase: "authority" as SendAdmissionPhase, canSend: false },
        "authority" as ComposerSendSubstate,
        "amber",
        composerSendStateCopy["zh-CN"].blockedAuthority,
      ],
      [
        "inconsistent",
        { sendAdmissionPhase: "inconsistent" as SendAdmissionPhase, canSend: false },
        "inconsistent" as ComposerSendSubstate,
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
        "disconnected" as ComposerSendSubstate,
        "amber",
        composerSendStateCopy["zh-CN"].blockedDisconnected,
      ],
    ])(
      "renders send-admission fence %s with reason copy and hover tooltip on disabled send shell",
      (_name, overrides, expectedSubstate, expectedTone, expectedCopy) => {
        Object.assign(doubles.session, overrides);
        const { form, statusBar, primaryButton, primaryShell } = renderComposer("被阻塞的草稿");
        expectMountedState(form, "blocked", expectedSubstate);
        expect(statusBar()).toHaveAttribute("data-tone", expectedTone);
        expect(statusBar()).toHaveTextContent(expectedCopy);
        expect(primaryButton()).toBeDisabled();
        expect(primaryShell()).toHaveAttribute("title", expectedCopy);
      },
    );

    it("mounts all remaining blocked substates: degraded, provider-disabled, external-owner, waiting-interaction, compacting-no-queue, running-no-queue, queue-draft-unsupported, queue-unavailable, access-denied, other-busy, and read-only", async () => {
      // 1. degraded (deduplicated against SessionDegradationSlot)
      const degradedView = renderComposer("降级受阻", {
        degradation: {
          state: { kind: "refused", reason: "write_refused" },
          copy: {
            refusedTitle: "无法发送",
            refusedBody: "请在新会话继续",
            continueAction: "在新会话继续",
          },
          rejectedDrafts: [],
        } as unknown as ComposerDegradation,
      });
      expectMountedState(degradedView.form, "blocked", "degraded");
      expect(degradedView.statusBar()).toBeNull();
      cleanup();

      // 2. provider-disabled
      doubles.session = defaultSession("zh-CN");
      doubles.session.access = {
        ...doubles.session.access!,
        disabledSessionProviders: { codex: "session_unavailable" },
      };
      const providerView = renderComposer("停用提供方");
      expectMountedState(providerView.form, "blocked", "provider-disabled");
      expect(providerView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedProviderDisabled,
      );
      expect(providerView.statusBar()).not.toHaveTextContent("session_unavailable");
      cleanup();

      // 3. external-owner
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        ownershipReason: "codex-owner-busy",
        reason: "codex-owner-busy",
      };
      const externalView = renderComposer("外部占用草稿");
      expectMountedState(externalView.form, "blocked", "external-owner");
      expect(externalView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedExternalOwner,
      );
      cleanup();

      // 4. waiting-interaction
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "awaiting-approval",
        executionLocation: "agentkib",
        sendEnabled: false,
      };
      const waitView = renderComposer("");
      expectMountedState(waitView.form, "blocked", "waiting-interaction");
      expect(waitView.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(waitView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedWaitingInteraction,
      );
      cleanup();

      // 5. compacting-no-queue
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        activity: "compacting",
        executionLocation: "agentkib",
        sendEnabled: false,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: false },
          steer: { available: false },
        },
      };
      const compactView = renderComposer("压缩期无队列");
      expectMountedState(compactView.form, "blocked", "compacting-no-queue");
      expect(compactView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedCompacting,
      );
      cleanup();

      // 6. running-no-queue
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
      const runningView = renderComposer("不能排队的运行态");
      expectMountedState(runningView.form, "blocked", "running-no-queue");
      expect(runningView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedRunningNoQueue,
      );
      expect(runningView.primaryButton()).toHaveAttribute("data-kind", "stop");
      cleanup();

      // 7. queue-draft-unsupported (serial queue running with draft attachment not permitted by queue-add)
      doubles.session = defaultSession("zh-CN");
      doubles.session.current = {
        id: "session",
        agent: "devin",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        status: "running",
        executionMode: "devin-print",
        executionLocation: "agentkib",
        turnId: "t-qdraft",
        sendEnabled: false,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: true, attachmentKinds: { files: false, image: false } },
          steer: { available: false },
        },
      };
      const upload = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(upload.promise);
      const unsupportedQueue = renderComposer("带图排队");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["img"], "shot.png", { type: "image/png" })] },
      });
      await act(async () => {
        upload.resolve({
          id: "att-q",
          name: "shot.png",
          mime: "image/png",
          size: 3,
          version: "1",
        });
        await upload.promise;
      });
      await flushMicrotasks();
      expectMountedState(unsupportedQueue.form, "blocked", "queue-draft-unsupported");
      expect(unsupportedQueue.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(unsupportedQueue.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedQueueDraftUnsupported,
      );
      cleanup();

      // 8. queue-unavailable (Devin serial backlog exists while queue-add is unavailable)
      doubles.session = defaultSession("zh-CN");
      doubles.session.current = {
        id: "session",
        agent: "devin",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.live = {
        ...doubles.session.live!,
        status: "idle",
        executionMode: "devin-print",
        sendEnabled: true,
      };
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          "queue-add": { available: false },
        },
      };
      const backlog = deferred<{
        sessionId: string;
        paused: boolean;
        data: { id: string; status: string; text: string }[];
      }>();
      doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(backlog.promise);
      const unavailableQueue = renderComposer("积压但入队关闭");
      await act(async () => {
        backlog.resolve({
          sessionId: "session",
          paused: false,
          data: [{ id: "q1", status: "pending", text: "Existing backlog" }],
        });
        await backlog.promise;
      });
      await flushMicrotasks();
      expectMountedState(unavailableQueue.form, "blocked", "queue-unavailable");
      expect(unavailableQueue.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedQueueUnavailable,
      );
      cleanup();

      // 9. access-denied
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.access = {
        ...doubles.session.access!,
        device: { ...doubles.session.access!.device!, send: false },
      };
      const accessView = renderComposer("");
      expectMountedState(accessView.form, "blocked", "access-denied");
      expect(accessView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedAccessNoSend,
      );
      cleanup();

      // 10. other-busy (delayed 300ms)
      vi.useFakeTimers();
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.busy = true;
      doubles.session.sendAdmissionPhase = "denied";
      const busyView = renderComposer("互斥操作中");
      expectMountedState(busyView.form, "blocked", "other-busy");
      expect(busyView.statusBar()).toBeNull();
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(busyView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedOtherBusy,
      );
      vi.useRealTimers();
      cleanup();

      // 11. read-only (unknown reason code never leaks raw string; generic read-only; terminal-watch)
      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "denied";
      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        reason: "internal-unregistered-reason-xyz",
      };
      const unknownReasonView = renderComposer("");
      expectMountedState(unknownReasonView.form, "blocked", "read-only");
      expect(unknownReasonView.statusBar()).toHaveTextContent(sessionCopy["zh-CN"].unavailable);
      expect(unknownReasonView.statusBar()).not.toHaveTextContent(
        "internal-unregistered-reason-xyz",
      );
      cleanup();

      doubles.session.live = {
        ...doubles.session.live!,
        sendEnabled: false,
        reason: undefined,
      };
      const genericReadOnly = renderComposer("");
      expectMountedState(genericReadOnly.form, "blocked", "read-only");
      expect(genericReadOnly.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedReadOnly,
      );
    });

    it("F5: reports access-denied instead of running-no-queue on idle full-access Devin and Antigravity sessions without send permission", () => {
      for (const [agent, executionMode] of [
        ["devin", "devin-print"],
        ["antigravity", "acp-managed"],
      ] as const) {
        for (const draft of ["", "无发送权限草稿"]) {
          cleanup();
          doubles.session = defaultSession("zh-CN");
          doubles.session.current = {
            id: "session",
            agent,
            availability: "readable",
            workspace_id: "workspace",
          } as SessionController["current"];
          doubles.session.canSend = false;
          doubles.session.sendAdmissionPhase = "allowed";
          doubles.session.live = {
            ...doubles.session.live!,
            status: "idle",
            executionMode,
            sendEnabled: true,
          };
          doubles.session.access = {
            ...doubles.session.access!,
            device: {
              ...doubles.session.access!.device!,
              accessMode: "full",
              advancedControl: true,
              send: false,
            },
          };
          doubles.session.capabilities = {
            ...doubles.session.capabilities!,
            features: {
              ...doubles.session.capabilities!.features,
              "queue-add": { available: false },
              steer: { available: false },
            },
          };

          const { form, statusBar, primaryButton } = renderComposer(draft);
          expectMountedState(form, "blocked", "access-denied");
          expect(statusBar()).toHaveTextContent(composerSendStateCopy["zh-CN"].blockedAccessNoSend);
          expect(statusBar()).not.toHaveTextContent(
            composerSendStateCopy["zh-CN"].blockedRunningNoQueue,
          );
          expect(primaryButton()).toBeDisabled();
        }
      }
    });

    it("F2: matches 16 KiB character cap, combined history reference budget, and all draft-level blocked substates", async () => {
      // 1. Restricted 16 KiB route (omitted messageTextLimitBytes -> 16,000 char / 16,384 byte cap)
      const sixteenKibCharCap = 16_000;
      const exact16k = "a".repeat(sixteenKibCharCap);
      const view16k = renderComposer(exact16k);
      expectMountedState(view16k.form, "ready", "ready-direct");
      expect(view16k.primaryButton()).toBeEnabled();

      // 16,001 ASCII chars -> draft-too-long
      const over16k = "a".repeat(sixteenKibCharCap + 1);
      fireEvent.change(view16k.input, { target: { value: over16k } });
      expectMountedState(view16k.form, "blocked", "draft-too-long");
      expect(view16k.statusBar()).toHaveAttribute("data-tone", "red");
      expect(view16k.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedDraftTooLong,
      );
      expect(view16k.input).toHaveValue(over16k);
      expect(view16k.primaryButton()).toBeDisabled();
      cleanup();

      // 2. 15,999 ASCII chars + 480-char history reference exceeds 16 KiB cap -> draft-too-long
      const longRef = makeHistoryReference("r".repeat(480));
      doubles.session.historyReferences = [longRef];
      const refBudgetView = renderComposer("a".repeat(15999));
      expectMountedState(refBudgetView.form, "blocked", "draft-too-long");
      expect(refBudgetView.statusBar()).toHaveAttribute("data-tone", "red");
      expect(refBudgetView.primaryButton()).toBeDisabled();

      // Removing reference restores ready-direct
      doubles.session.historyReferences = [];
      refBudgetView.rerender(<SessionComposer />);
      expectMountedState(refBudgetView.form, "ready", "ready-direct");
      expect(refBudgetView.primaryButton()).toBeEnabled();
      cleanup();

      // 3. Invalid history reference (unreferenceable private archive tool output) -> draft-resource-invalid with visible bar
      doubles.session = defaultSession("zh-CN");
      doubles.session.historyReferences = [
        makeHistoryReference("已省略内部调度回执。", {
          agent: "codex",
          kind: "tool-output",
          toolName: "mcp__agentkib__session_read_chunk",
        }),
      ];
      const invalidHistoryRefView = renderComposer("引用了不可引用历史");
      expectMountedState(invalidHistoryRefView.form, "blocked", "draft-resource-invalid");
      expect(invalidHistoryRefView.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(invalidHistoryRefView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedResourceInvalid,
      );
      cleanup();

      // 4. Unavailable workspace resource -> draft-resource-invalid deduplicated with ComposerFloatingNotices
      doubles.session = defaultSession("zh-CN");
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          context: { available: true },
        },
      };
      doubles.session.resourceDraft = {
        resources: [
          {
            id: "res-1",
            name: "gone.ts",
            path: "gone.ts",
            available: false,
          } as unknown as SessionResource,
        ],
        setResources: vi.fn(),
        settleResources: vi.fn(),
      } as unknown as SessionController["resourceDraft"];
      const invalidWorkspaceResource = renderComposer("引用了失效文件");
      expectMountedState(invalidWorkspaceResource.form, "blocked", "draft-resource-invalid");
      expect(invalidWorkspaceResource.statusBar()).toBeNull();
      cleanup();

      // 5. draft-attachment-failed
      doubles.session = defaultSession("zh-CN");
      doubles.upload.mockRejectedValueOnce(new Error("boom"));
      const failedView = renderComposer("附带失败文件");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["x"], "broken.png", { type: "image/png" })] },
      });
      await flushMicrotasks();
      expectMountedState(failedView.form, "blocked", "draft-attachment-failed");
      expect(failedView.statusBar()).toHaveAttribute("data-tone", "red");
      expect(failedView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedAttachmentFailed,
      );
      cleanup();

      // 6. draft-capability-blocked (uploaded attachment present when attachments capability turns off)
      doubles.session = defaultSession("zh-CN");
      const capUpload = deferred<UploadedAttachment>();
      doubles.upload.mockReturnValueOnce(capUpload.promise);
      const capView = renderComposer("能力受限草稿");
      fireEvent.change(screen.getByLabelText(sessionCopy["zh-CN"].attachment), {
        target: { files: [new File(["ok"], "doc.txt", { type: "text/plain" })] },
      });
      await act(async () => {
        capUpload.resolve({
          id: "att-cap",
          name: "doc.txt",
          mime: "text/plain",
          size: 2,
          version: "1",
        });
        await capUpload.promise;
      });
      doubles.session.capabilities = {
        ...doubles.session.capabilities!,
        features: {
          ...doubles.session.capabilities!.features,
          attachments: { available: false, reason: "unsupported" },
        },
      };
      capView.rerender(<SessionComposer />);
      expectMountedState(capView.form, "blocked", "draft-capability-blocked");
      expect(capView.statusBar()).toHaveAttribute("data-tone", "amber");
      expect(capView.statusBar()).not.toBeNull();
      cleanup();

      // 7. draft-occupied (source session input currently claimed in flight on a degradation-registered agent)
      doubles.session = defaultSession("zh-CN");
      doubles.session.current = {
        id: "session",
        agent: "antigravity",
        availability: "readable",
        workspace_id: "workspace",
      } as SessionController["current"];
      doubles.session.live = {
        ...doubles.session.live!,
        executionMode: "acp-managed",
      };
      const occupiedText = "正在交接占用的草稿";
      const claim = claimSourceSessionInput(
        doubles.session.client!,
        doubles.session.current!,
        doubles.session.access!,
        { text: occupiedText, files: [], references: [] },
      );
      expect(claim).toBeDefined();
      const bound = claim!.bind({
        requestId: "req-occupied-1",
        current: doubles.session.current!,
        access: doubles.session.access!,
        observed: { revision: 1, runtimeBootId: "boot-1" },
        draft: { text: occupiedText, files: [], references: [] },
      });
      expect(bound).toBe(true);
      const occupiedView = renderComposer(occupiedText);
      expectMountedState(occupiedView.form, "blocked", "draft-occupied");
      expect(occupiedView.statusBar()).toHaveTextContent(
        composerSendStateCopy["zh-CN"].blockedDraftOccupied,
      );
      claim!.finish();
    });

    it("deduplicates write-lock, banner disconnect, and U118 outcome-blocked surfaces", () => {
      const locked = renderComposer("锁定中", { writeLockLabel: "写入锁定" });
      expectMountedState(locked.form, "blocked", "write-lock");
      expect(locked.statusBar()).toBeNull();
      cleanup();

      doubles.session = defaultSession("zh-CN");
      doubles.session.online = false;
      doubles.session.canSend = false;
      doubles.session.sendAdmissionPhase = "disconnected";
      const bannerOffline = renderComposer("离线草稿", { connectionStatusInBanner: true });
      expectMountedState(bannerOffline.form, "blocked", "disconnected");
      expect(bannerOffline.statusBar()).toBeNull();
      cleanup();

      doubles.session = defaultSession("zh-CN");
      doubles.session.canSend = false;
      doubles.session.blocksOutcome = (kind) => kind === "send";
      const outcomeBlocked = renderComposer("结果未确认");
      expectMountedState(outcomeBlocked.form, "blocked", "outcome-blocked");
      expect(outcomeBlocked.statusBar()).toBeNull();
      expect(document.body).not.toHaveTextContent("结果未确认提示");
    });
  });

  describe("state machine & hook projection integration (Mutation 4 & Mutation 7)", () => {
    it("wires real useDeferredSessionRefresh waitingForStream output into mounted SessionComposer DOM (Mutation 7)", () => {
      vi.useFakeTimers();
      const hookApiRef: { current?: ReturnType<typeof useDeferredSessionRefresh> } = {};

      function LiveAdmissionHarness() {
        const generation = useRef(1);
        const selection = useRef("session");
        const accessRef = useRef<Access | undefined>(doubles.session.access);
        const catalog = useRef<ConversationSessionSummary[]>([
          doubles.session.current as ConversationSessionSummary,
        ]);
        const [controlReady, setControlReady] = useState(true);
        const refresh = useDeferredSessionRefresh(
          generation,
          selection,
          accessRef,
          setControlReady,
          catalog,
        );
        useLayoutEffect(() => {
          hookApiRef.current = refresh;
        });
        doubles.session = {
          ...doubles.session,
          controlReady,
          canSend: controlReady && refresh.sendAdmissionProjection.sendAdmissionPhase === "allowed",
          sendAdmissionPhase: refresh.sendAdmissionProjection.sendAdmissionPhase,
          sendAdmissionWaitingForStream:
            refresh.sendAdmissionProjection.sendAdmissionWaitingForStream,
        };
        return <SessionComposer />;
      }

      render(<LiveAdmissionHarness />);
      const input = screen.getByRole("textbox", { name: "输入消息" });
      fireEvent.change(input, { target: { value: "等待实时流配对" } });
      const form = input.closest("form")!;

      // First establish live evidence, then busy fence + verified({ waitForStream: true }) must project waitingForStream=true to DOM
      act(() => {
        hookApiRef.current!.observeLive(
          {
            sessionId: "session",
            status: "idle",
            revision: 1,
            sendEnabled: true,
            workspaceId: "workspace",
            executionMode: "codex-managed",
            approvals: [],
            questions: [],
          },
          undefined,
          true,
          "stream",
          true,
        );
        hookApiRef.current!.invalidateControlEvidence("busy");
        hookApiRef.current!.finishControlRefresh(true, true);
      });
      expectMountedState(form, "in-progress", "waiting-stream");
      expect(document.querySelector('[data-slot="composer-send-state"]')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(300);
      });
      const statusBar = document.querySelector<HTMLElement>('[data-slot="composer-send-state"]');
      const button = document.querySelector<HTMLButtonElement>(
        '[data-slot="composer-primary-action"]',
      );
      expect(statusBar).toHaveTextContent(composerSendStateCopy["zh-CN"].progressWaitingStream);
      expect(button).toHaveAttribute("aria-busy", "true");
      expect(button?.querySelector("svg.lucide-loader-circle")).not.toBeNull();

      // Stream ready + live snapshot unlocks ready-direct
      act(() => {
        hookApiRef.current!.observeLive(
          {
            sessionId: "session",
            status: "idle",
            revision: 2,
            sendEnabled: true,
            workspaceId: "workspace",
            executionMode: "codex-managed",
            approvals: [],
            questions: [],
          },
          undefined,
          true,
          "stream",
          true,
        );
        hookApiRef.current!.noteTransport(true);
        hookApiRef.current!.finishControlRefresh(true, false);
      });
      expectMountedState(form, "ready", "ready-direct");
      expect(document.querySelector('[data-slot="composer-send-state"]')).toBeNull();
      expect(button).toBeEnabled();
    });

    it("projects disconnected -> allowed -> unlisted transitions from useSessionController without mutating drafts or auto-resending (Mutation 4)", async () => {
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

      act(() => {
        emitEvent?.("unavailable", "{}");
      });
      await flushMicrotasks();
      expect(result.current.sendAdmissionPhase).toBe("disconnected");
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);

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
      await flushMicrotasks();
      expect(result.current.sendAdmissionPhase).toBe("allowed");
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);

      act(() => {
        receiveCatalog?.({
          indexEnabled: true,
          complete: true,
          sessions: [],
        });
      });
      await flushMicrotasks();
      expect(result.current.sendAdmissionPhase).toBe("unlisted");
      expect(result.current.canSend).toBe(false);
      expect(result.current.message).toBe("断连保护草稿");
      expect(sendCalls).toBe(0);
    });
    it("S2: contrasts idle Claude personal send with allowQueue:true for unpaused backlog (queued receipt) vs paused backlog (direct send)", async () => {
      const sentBodies: Record<string, unknown>[] = [];
      let queuePausedOnHost = false;

      const access: Access = {
        status: "approved",
        protocolVersion: 2,
        bootId: "host-1",
        csrfToken: "csrf",
        experimentalEnabled: true,
        sendQueueVersion: 1,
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

      const currentLive = (): Live => ({
        sessionId: "claude-s1",
        status: "idle",
        revision: 1,
        sendEnabled: true,
        executionMode: "claude-managed",
        runtimeBootId: "boot-1",
        schedule: queuePausedOnHost
          ? { paused: true, reason: "user-paused", revision: 2 }
          : undefined,
        approvals: [],
        questions: [],
      });

      const bridge: ConversationClientBridge = {
        async request<T>(path: string, body?: unknown) {
          const op = path.split("?")[0];
          if (op === "access") return access as T;
          if (op === "catalog")
            return {
              indexEnabled: true,
              complete: true,
              sessions: [
                {
                  id: "claude-s1",
                  agent: "claude-code",
                  availability: "readable",
                  workspace_id: "ws-1",
                  archived: false,
                  sidechain: false,
                },
              ],
            } as T;
          if (op === "events") return { events: [], warnings: [] } as T;
          if (op === "live") return currentLive() as T;
          if (op === "managed/capabilities")
            return {
              sessionId: "claude-s1",
              status: "idle",
              executionMode: "claude-managed",
              features: {
                send: { available: true },
                stop: { available: true },
                "queue-list": { available: true },
                "queue-add": { available: true },
                "queue-resume": { available: queuePausedOnHost },
                "stop-pauses-queue": { available: true },
              },
            } as T;
          if (op === "send") {
            const payload = (body ?? {}) as Record<string, unknown>;
            sentBodies.push(payload);
            // Mirrors packages/backend/src/sessions/queue-personal-send.ts:
            // unpaused pending backlog -> status:"queued", paused -> direct dispatch
            return (
              queuePausedOnHost
                ? { accepted: true, status: "accepted", controlOutcome: "accepted" }
                : {
                    accepted: true,
                    completed: false,
                    status: "queued",
                    controlOutcome: "accepted",
                    queuedSubmission: { id: "queued-2", status: "pending", text: payload.text },
                  }
            ) as T;
          }
          return {} as T;
        },
        stream(id, handlers) {
          queueMicrotask(() => {
            handlers.open();
            if (id === "claude-s1") {
              handlers.event(
                "session-event",
                JSON.stringify({
                  protocolVersion: 2,
                  subscriptionId: "claude-s1",
                  sessionId: "claude-s1",
                  runtimeBootId: "boot-1",
                  epoch: "e-1",
                  seq: 0,
                  cursor: "c-0",
                  type: "snapshot",
                  payload: { live: currentLive() },
                }),
              );
              handlers.event("session-ready", JSON.stringify({ cursor: "c-0" }));
            }
          });
          return () => {};
        },
        uploadAttachment: vi.fn(),
      };

      const client = new WebClient(undefined, { type: "same-origin" }, bridge);
      const { result } = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(result.current.sessions).toHaveLength(1));
      await act(async () => {
        await result.current.choose("claude-s1");
      });
      await waitFor(() => expect(result.current.sendAdmissionPhase).toBe("allowed"));

      // 1. Unpaused backlog: personal send carries allowQueue:true and receives queued outcome
      act(() => {
        result.current.setMessage("Unpaused backlog send");
      });
      let unpausedOutcome: unknown;
      await act(async () => {
        unpausedOutcome = await result.current.control("send");
      });
      expect(unpausedOutcome).toBeTruthy();
      expect(sentBodies[0]).toMatchObject({
        sessionId: "claude-s1",
        text: "Unpaused backlog send",
        allowQueue: true,
      });

      // 2. Paused backlog: same request shape with allowQueue:true dispatches directly on host
      queuePausedOnHost = true;
      act(() => {
        result.current.setMessage("Paused backlog direct send");
      });
      let pausedOutcome: unknown;
      await act(async () => {
        pausedOutcome = await result.current.control("send");
      });
      expect(pausedOutcome).toBeTruthy();
      expect(sentBodies[1]).toMatchObject({
        sessionId: "claude-s1",
        text: "Paused backlog direct send",
        allowQueue: true,
      });
    });
  });

  describe("four-locale rendered DOM semantics (Mutation 3 & Mutation 9)", () => {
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

    it.each([
      {
        locale: "zh-CN" as const,
        workspaceMatch: /会话工作区已变更/,
        pausedEmptyMatch: /队列已暂停.*恢复后继续/,
        pausedEmptyForbid: /排队|已恢复/,
        pausedButtonMatch: /加入队列（队列已暂停）/,
        pausedButtonForbid: /自动执行/,
        pausedDraftSubject: /加入队列后需恢复队列才会发送/,
        unverifiedButtonMatch: /加入队列（状态待确认）/,
      },
      {
        locale: "zh-Hant" as const,
        workspaceMatch: /工作區已變更/,
        pausedEmptyMatch: /佇列已暫停.*恢復後繼續/,
        pausedEmptyForbid: /排隊|已恢復/,
        pausedButtonMatch: /加入佇列（佇列已暫停）/,
        pausedButtonForbid: /自動執行/,
        pausedDraftSubject: /加入佇列後需恢復佇列才會傳送/,
        unverifiedButtonMatch: /加入佇列（狀態待確認）/,
      },
      {
        locale: "en-US" as const,
        workspaceMatch: /Workspace changed/,
        pausedEmptyMatch: /Queue paused.*Resume to continue/,
        pausedEmptyForbid: /type to queue|Queue resumed/i,
        pausedButtonMatch: /Add to paused queue/,
        pausedButtonForbid: /runs automatically|automatic execution/i,
        pausedDraftSubject: /Queued messages wait until resumed/,
        unverifiedButtonMatch: /Add to queue \(status unconfirmed\)/,
      },
      {
        locale: "ja-JP" as const,
        workspaceMatch: /ワークスペースが変更されました/,
        pausedEmptyMatch: /キュー一時停止.*再開すると/,
        pausedEmptyForbid: /キューに追加|再開済み|再開しました/,
        pausedButtonMatch: /一時停止中のキューに追加/,
        pausedButtonForbid: /自動実行/,
        pausedDraftSubject: /キューに追加したメッセージは再開するまで送信されません/,
        unverifiedButtonMatch: /キューに追加（状態未確認）/,
      },
    ])(
      "renders real SessionComposer DOM with independent semantic copy checks in $locale",
      async ({
        locale,
        workspaceMatch,
        pausedEmptyMatch,
        pausedEmptyForbid,
        pausedButtonMatch,
        pausedButtonForbid,
        pausedDraftSubject,
        unverifiedButtonMatch,
      }) => {
        // 1. Workspace blocked rendered in SessionComposer
        doubles.session = defaultSession(locale);
        doubles.session.canSend = false;
        doubles.session.sendAdmissionPhase = "workspace";
        const wsView = renderComposer("draft");
        expect(wsView.statusBar()).toHaveTextContent(workspaceMatch);
        cleanup();

        // 2. Idle paused queue empty draft (P31) rendered in SessionComposer
        doubles.session = defaultSession(locale);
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
          schedule: { paused: true, reason: "user-paused", revision: 2 },
        };
        doubles.session.capabilities = {
          ...doubles.session.capabilities!,
          features: {
            ...doubles.session.capabilities!.features,
            "stop-pauses-queue": { available: true },
            "queue-resume": { available: true },
          },
        };
        const queueRead = deferred<{
          sessionId: string;
          paused: boolean;
          requiresResume: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(queueRead.promise);
        const pausedEmpty = renderComposer("");
        await act(async () => {
          queueRead.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q1", status: "pending", text: "Waiting" }],
          });
          await queueRead.promise;
        });
        await flushMicrotasks();
        expect(pausedEmpty.statusBar()).toHaveTextContent(pausedEmptyMatch);
        expect(pausedEmpty.statusBar()).not.toHaveTextContent(pausedEmptyForbid);
        cleanup();

        // 3. Running paused queue draft enqueue rendered in SessionComposer
        doubles.session = defaultSession(locale);
        doubles.session.current = {
          id: "session",
          agent: "claude-code",
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.canSend = false;
        doubles.session.sendAdmissionPhase = "denied";
        doubles.session.live = {
          ...doubles.session.live!,
          status: "running",
          executionMode: "claude-managed",
          executionLocation: "agentkib",
          turnId: "turn-i18n",
          sendEnabled: false,
          schedule: { paused: true, reason: "user-paused", revision: 3 },
        };
        const pausedRead = deferred<{
          sessionId: string;
          paused: boolean;
          requiresResume: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi.fn().mockReturnValue(pausedRead.promise);
        const pausedRunning = renderComposer("follow up", { mode: "queue" });
        await act(async () => {
          pausedRead.resolve({
            sessionId: "session",
            paused: true,
            requiresResume: true,
            data: [{ id: "q1", status: "pending", text: "Waiting" }],
          });
          await pausedRead.promise;
        });
        await flushMicrotasks();
        expect(pausedRunning.primaryButton()?.getAttribute("aria-label")).toMatch(
          pausedButtonMatch,
        );
        expect(pausedRunning.primaryButton()?.getAttribute("aria-label")).not.toMatch(
          pausedButtonForbid,
        );
        expect(pausedRunning.statusBar()).toHaveTextContent(pausedDraftSubject);
        cleanup();

        // 4. Unverified queue read (F1b) rendered in SessionComposer across all 4 locales
        doubles.session = defaultSession(locale);
        doubles.session.current = {
          id: "session",
          agent: "devin",
          availability: "readable",
          workspace_id: "workspace",
        } as SessionController["current"];
        doubles.session.live = {
          ...doubles.session.live!,
          status: "idle",
          executionMode: "devin-print",
          sendEnabled: true,
        };
        const devinRead1 = deferred<{
          sessionId: string;
          paused: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        const devinRead2 = deferred<{
          sessionId: string;
          paused: boolean;
          data: { id: string; status: string; text: string }[];
        }>();
        doubles.session.client!.sessionQueue = vi
          .fn()
          .mockReturnValueOnce(devinRead1.promise)
          .mockReturnValueOnce(devinRead2.promise);
        const unverifiedView = renderComposer("check unverified");
        await act(async () => {
          devinRead1.resolve({
            sessionId: "session",
            paused: true,
            data: [{ id: "q1", status: "pending", text: "Waiting" }],
          });
          await devinRead1.promise;
        });
        await flushMicrotasks();
        act(() => {
          publishSessionInvalidation(doubles.session.client!, "session", ["queue"]);
        });
        await flushMicrotasks();
        expect(unverifiedView.primaryButton()?.getAttribute("aria-label")).toMatch(
          unverifiedButtonMatch,
        );
        expect(unverifiedView.primaryButton()?.getAttribute("aria-label")).not.toMatch(
          pausedButtonForbid,
        );
      },
    );
  });

  describe("exhaustive 40/40 mounted substate coverage guard", () => {
    it("verifies that every single ComposerSendSubstate was mounted in real SessionComposer DOM", () => {
      const missing = ALL_COMPOSER_SEND_SUBSTATES.filter(
        (substate) => !mountedSubstates.has(substate),
      );
      expect(missing).toEqual([]);
      expect(mountedSubstates.size).toBe(ALL_COMPOSER_SEND_SUBSTATES.length);
      expect(ALL_COMPOSER_SEND_SUBSTATES.length).toBe(40);
    });
  });
});
