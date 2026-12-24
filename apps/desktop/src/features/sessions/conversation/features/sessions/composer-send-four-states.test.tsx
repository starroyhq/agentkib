// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
} from "@agentkib/session-ui";
import { claimSourceSessionInput } from "../../../../../../../../packages/session-ui/src/session-continuation-drafts";
import { useDeferredSessionRefresh } from "../../../../../../../../packages/session-ui/src/conversation/sessions/use-deferred-session-refresh";
import { SessionComposer } from "@/features/sessions/conversation/desktop-session-composer";
import { sessionCopy } from "../../session-copy";
import { useSessionController, type SessionController } from "../../desktop-session-controller";

const doubles = vi.hoisted(() => ({
  session: {} as Partial<SessionController>,
  control: vi.fn(),
  runSessionAction: vi.fn(),
  upload: vi.fn(),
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
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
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
    doubles.flushModelDraft = undefined;
    doubles.setResources = undefined;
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
    it("uses ListPlus icon for queue-auto and CornerDownRight icon for queue-steer during a running turn", async () => {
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

        fireEvent.keyDown(input, { key: "Enter" });
        await flushMicrotasks();
        expect(doubles.runSessionAction).toHaveBeenCalledTimes(1);
        expect(doubles.runSessionAction.mock.calls[0]?.[0]).toBe("queue-add");
        expect(doubles.control).not.toHaveBeenCalled();
      },
    );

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
        flush.resolve(false);
        await flush.promise;
      });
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

    it("F4: keeps Stop enabled when running turn is checking follow-up preference", () => {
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
      const { form, statusBar, primaryButton } = renderComposer("正在核对偏好", {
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
      },
      {
        locale: "zh-Hant" as const,
        workspaceMatch: /工作區已變更/,
        pausedEmptyMatch: /佇列已暫停.*恢復後繼續/,
        pausedEmptyForbid: /排隊|已恢復/,
        pausedButtonMatch: /加入佇列（佇列已暫停）/,
        pausedButtonForbid: /自動執行/,
      },
      {
        locale: "en-US" as const,
        workspaceMatch: /Workspace changed/,
        pausedEmptyMatch: /Queue paused.*Resume to continue/,
        pausedEmptyForbid: /type to queue|Queue resumed/i,
        pausedButtonMatch: /Add to paused queue/,
        pausedButtonForbid: /runs automatically/i,
      },
      {
        locale: "ja-JP" as const,
        workspaceMatch: /ワークスペースが変更されました/,
        pausedEmptyMatch: /キュー一時停止.*再開すると/,
        pausedEmptyForbid: /キューに追加|再開済み|再開しました/,
        pausedButtonMatch: /一時停止中のキューに追加/,
        pausedButtonForbid: /自動実行/,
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
      },
    );
  });

  describe("exhaustive 39/39 mounted substate coverage guard", () => {
    it("verifies that every single ComposerSendSubstate was mounted in real SessionComposer DOM", () => {
      const missing = ALL_COMPOSER_SEND_SUBSTATES.filter(
        (substate) => !mountedSubstates.has(substate),
      );
      expect(missing).toEqual([]);
      expect(mountedSubstates.size).toBe(ALL_COMPOSER_SEND_SUBSTATES.length);
      expect(ALL_COMPOSER_SEND_SUBSTATES.length).toBe(39);
    });
  });
});
