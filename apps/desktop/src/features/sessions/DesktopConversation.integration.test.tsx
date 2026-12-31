// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EmbeddedConversation as Conversation,
  type EmbeddedConversationProps,
  type EmbeddedConversationHandle,
} from "./conversation/desktop-embedded-conversation";

import {
  WebClient,
  type Access,
  type ConversationCatalog,
  type Live,
  type ManagedActionBody,
} from "@agentkib/web-client";
import {
  sessionContinuationCopy,
  claudeConnectionCopy,
  claudeConnectionReason,
  pendingScope,
  readPending,
  rememberPending,
  subscribePending,
} from "@agentkib/session-ui";
import { conversationWords } from "@/core/i18n";
import { deferred } from "@/test/deferred";
import type { ConversationSubscription, SessionStreamEvent } from "@agentkib/conversation-state";
import { webLayoutCopy } from "@agentkib/session-ui";
import {
  DesktopConversationWindowProvider,
  useDesktopConversationWindow,
} from "./DesktopConversationWindow";
import {
  createDesktopConversationAdapter,
  type DesktopConversationBridge,
  type DesktopConversationResponse,
} from "@/core/conversation-bridge";

function EmbeddedConversation(props: EmbeddedConversationProps) {
  return (
    <>
      <header data-session-window-session={props.sessionId}>
        <div data-session-window-status-slot />
        <div data-session-window-files-slot />
        <div data-session-window-pending-slot />
      </header>
      <Conversation {...props} />
    </>
  );
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("desktop embedded conversation", () => {
  it.each([false, true])(
    "shows local history from the directory while switching sessions (observe shared directory=%s)",
    async (shareDirectory) => {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      const catalog: ConversationCatalog = {
        indexEnabled: true,
        sessions: ["first", "second"].map((id) => ({
          id,
          agent: "codex",
          workspace_id: "project",
          availability: "readable",
          archived: false,
          sidechain: false,
        })),
      };
      const catalogResolvers: Array<(response: DesktopConversationResponse) => void> = [];
      const historyResolvers = new Map<string, (response: DesktopConversationResponse) => void>();
      const bridge: DesktopConversationBridge = {
        request: vi.fn(async (path: string): Promise<DesktopConversationResponse> => {
          const url = new URL(path, "https://desktop.invalid/");
          if (url.pathname === "/access")
            return {
              status: 200,
              body: {
                protocolVersion: 2,
                status: "approved",
                csrfToken: "local",
                bootId: "boot",
                device: { id: "desktop", name: "Desktop", send: false, approve: false },
              },
            };
          if (url.pathname === "/catalog")
            return new Promise((resolve) => catalogResolvers.push(resolve));
          if (url.pathname === "/events")
            return new Promise((resolve) =>
              historyResolvers.set(url.searchParams.get("sessionId")!, resolve),
            );
          if (url.pathname === "/live")
            return {
              status: 200,
              body: {
                sessionId: url.searchParams.get("sessionId"),
                status: "idle",
                revision: 0,
                sendEnabled: false,
                approvals: [],
                questions: [],
              },
            };
          return { status: 200, body: {} };
        }),
        upload: vi.fn(async () => ({ status: 400, body: {} })),
        subscribe: vi.fn(async () => ({ subscriptionId: "local", events: [] })),
        acknowledge: vi.fn(async () => {}),
        unsubscribe: vi.fn(async () => {}),
        onEvent: () => () => {},
        onUnavailable: () => () => {},
        onControlChanged: () => () => {},
      };
      const client = new WebClient(
        undefined,
        { type: "same-origin" },
        createDesktopConversationAdapter(() => bridge),
      );
      const readInitialCatalog = vi.fn(() => catalog);
      const observeCatalog = vi.fn((receive: (catalog: ConversationCatalog) => void) => {
        receive(catalog);
        return () => {};
      });
      const onSessionChange = vi.fn();
      const view = (sessionId: string) => (
        <EmbeddedConversation
          client={client}
          sessionId={sessionId}
          readInitialCatalog={readInitialCatalog}
          observeCatalog={shareDirectory ? observeCatalog : undefined}
          locale="en-US"
          onSessionChange={onSessionChange}
        />
      );
      const response = (content: string) => ({
        status: 200,
        body: {
          events: [{ id: content, kind: "agent-message", content, attachment_count: 0 }],
          next_cursor: null,
          warnings: [],
        },
      });
      const rendered = render(view("first"));
      await waitFor(() => expect(historyResolvers.has("first")).toBe(true));
      expect(readInitialCatalog).toHaveBeenCalledWith("first");
      rendered.rerender(view("second"));
      await waitFor(() => expect(historyResolvers.has("second")).toBe(true));
      await act(async () => historyResolvers.get("second")!(response("Second history")));
      expect(await screen.findByText("Second history")).toBeVisible();
      await act(async () => historyResolvers.get("first")!(response("Obsolete history")));
      expect(screen.queryByText("Obsolete history")).not.toBeInTheDocument();
      if (shareDirectory) {
        expect(observeCatalog).toHaveBeenCalledOnce();
        expect(catalogResolvers).toHaveLength(0);
      } else {
        await waitFor(() => expect(catalogResolvers.length).toBeGreaterThan(0));
        await act(async () => {
          for (const finish of catalogResolvers) finish({ status: 200, body: catalog });
        });
      }
      expect(screen.getByText("Second history")).toBeVisible();
    },
  );

  it("rechecks Claude safety through the trusted bridge and continues without a handoff while retaining the draft", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    sessionStorage.clear();
    const state: { live: Live; owned: boolean } = {
      owned: false,
      live: {
        sessionId: "claude-session",
        status: "idle",
        revision: 1,
        sendEnabled: true,
        approvals: [],
        questions: [],
        executionMode: "claude-managed",
        executionLocation: null,
        cliVersion: "2.1.296 (Claude Code)",
      },
    };
    const access: Access = {
      protocolVersion: 2,
      status: "approved",
      csrfToken: "local",
      bootId: "boot",
      experimentalEnabled: true,
      device: {
        id: "local",
        name: "Desktop",
        accessMode: "full",
        send: true,
        approve: true,
        advancedControl: true,
        manage: true,
      },
    };
    const listeners = new Set<(event: SessionStreamEvent<Live>) => void>();
    const bridge: DesktopConversationBridge = {
      request: vi.fn(async (path, body) => {
        const operation = path.split("?")[0];
        if (operation === "access") return { status: 200, body: access };
        if (operation === "catalog")
          return {
            status: 200,
            body: {
              indexEnabled: true,
              workspaces: [{ id: "workspace", name: "Project", path: "/isolated/project" }],
              sessions: [
                {
                  id: "claude-session",
                  workspace_id: "workspace",
                  agent: "claude-code",
                  title: "Native Claude conversation",
                  availability: "readable",
                  archived: false,
                  sidechain: false,
                },
              ],
            },
          };
        if (operation === "events")
          return {
            status: 200,
            body: {
              events: [
                {
                  id: "history",
                  kind: "agent-message",
                  content: "Existing Claude history",
                  attachment_count: 0,
                  truncated: false,
                },
              ],
              warnings: [],
            },
          };
        if (operation === "live") return { status: 200, body: state.live };
        if (operation === "managed/capabilities")
          return {
            status: 200,
            body: {
              sessionId: "claude-session",
              executionMode: state.live.executionMode,
              status: "idle",
              features: {
                send: { available: state.live.sendEnabled },
                adopt: { available: !state.owned },
                inspect: { available: true },
              },
            },
          };
        if (operation === "managed/options")
          return {
            status: 200,
            body: {
              available: true,
              workspaces: [{ id: "workspace", name: "Project" }],
              models: [],
            },
          };
        if (operation === "managed/inspect")
          return {
            status: 200,
            body: { sessionId: "claude-session", handoffFingerprint: "verified-history" },
          };
        if (operation === "send") {
          state.owned = true;
          state.live = {
            ...state.live,
            revision: state.live.revision + 1,
            executionMode: "claude-managed",
            executionLocation: "agentkib",
            reason: undefined,
            sendEnabled: true,
          };
          return {
            status: 200,
            body: {
              accepted: true,
              sessionId: "claude-session",
              requestId:
                body && typeof body === "object" && "requestId" in body ? body.requestId : "",
            },
          };
        }
        return { status: 200, body: {} };
      }),
      upload: vi.fn(async () => ({ status: 400, body: { error: "not-used" } })),
      subscribe: vi.fn(async (sessionId): Promise<ConversationSubscription<Live>> => ({
        subscriptionId: "claude-subscription",
        events: [
          {
            protocolVersion: 2,
            sessionId,
            subscriptionId: "claude-subscription",
            runtimeBootId: "runtime",
            epoch: "epoch",
            seq: 0,
            cursor: "cursor-0",
            type: "snapshot",
            payload: { live: { ...state.live, sessionId } },
          },
        ],
        cursor: "cursor-0",
      })),
      acknowledge: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onUnavailable: () => () => {},
      onControlChanged: () => () => {},
    };
    const mutations = () =>
      vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined);
    const client = new WebClient(
      undefined,
      { type: "same-origin" },
      createDesktopConversationAdapter(() => bridge),
    );
    render(
      <EmbeddedConversation
        client={client}
        sessionId="claude-session"
        locale="zh-CN"
        onSessionChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Existing Claude history")).toBeVisible();
    const draft = screen.getByRole("textbox", { name: "发送消息" });
    fireEvent.change(draft, { target: { value: "保留桌面草稿" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /我已结束当前轮次/ })).not.toBeInTheDocument();
    expect(mutations()).toEqual([]);
    function emitLive(seq: number) {
      for (const listener of listeners)
        listener({
          protocolVersion: 2,
          sessionId: "claude-session",
          subscriptionId: "claude-subscription",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq,
          cursor: `cursor-${seq}`,
          type: "snapshot",
          payload: { live: { ...state.live } },
        });
    }
    state.live = {
      ...state.live,
      revision: 2,
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    };
    act(() => emitLive(1));
    expect(
      await screen.findByText("写入锁定", { selector: '[data-slot="composer-primary-status"]' }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();
    fireEvent.submit(screen.getByRole("textbox", { name: "发送消息" }).closest("form")!);
    expect(mutations()).toEqual([]);
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("保留桌面草稿");
    expect(screen.queryByText(claudeConnectionCopy["zh-CN"].managedUnconfirmed)).toBeNull();
    expect(screen.queryByText(claudeConnectionCopy["zh-CN"].connectionUnconfirmed)).toBeNull();
    state.live = {
      ...state.live,
      revision: 3,
      status: "idle",
      sendEnabled: true,
      reason: undefined,
    };
    act(() => emitLive(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("保留桌面草稿");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(mutations()[0]).toEqual([
      "send",
      expect.objectContaining({
        sessionId: "claude-session",
        text: "保留桌面草稿",
        requestId: expect.any(String),
      }),
    ]);
    expect(mutations()[0][1]).not.toHaveProperty("handoffConfirmed");
    expect(mutations()[0][1]).not.toHaveProperty("handoffFingerprint");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue(""));
    state.live = { ...state.live, status: "running", revision: state.live.revision + 1 };
    act(() => emitLive(3));
    const running = await screen.findByRole("button", {
      name: sessionContinuationCopy("zh-CN").running,
    });
    expect(running).toBeVisible();
    expect(running.querySelector("svg")).toHaveClass("motion-safe:animate-spin");
    expect(running.closest("[data-session-window-status-slot]")).not.toBeNull();
    expect(vi.mocked(bridge.request).mock.calls.some(([path]) => path === "managed/adopt")).toBe(
      false,
    );
    expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    state.live = { ...state.live, status: "idle", revision: state.live.revision + 1 };
    act(() => emitLive(4));
    fireEvent.change(draft, { target: { value: "下一条消息" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(screen.queryByText(/正在发送|上次操作结果尚未确认/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /待处理中心/ })).not.toBeInTheDocument();
    expect(mutations()).toHaveLength(1);
  });

  it("uses the trusted bridge for history, streaming and sends without pairing or a second application shell", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const live: Live = {
      sessionId: "session",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
      executionMode: "codex-managed",
    };
    const access: Access = {
      protocolVersion: 2,
      status: "approved",
      csrfToken: "local",
      bootId: "boot",
      experimentalEnabled: true,
      device: {
        id: "local",
        name: "Desktop",
        accessMode: "full",
        send: true,
        approve: true,
        advancedControl: true,
        manage: true,
      },
    };
    const listeners = new Set<(event: SessionStreamEvent<Live>) => void>();
    const subscriptions = new Map<string, string>();
    const bridge: DesktopConversationBridge = {
      request: vi.fn(async (path, body) => {
        const operation = path.split("?")[0];
        if (operation === "access") return { status: 200, body: access };
        if (operation === "catalog")
          return {
            status: 200,
            body: {
              indexEnabled: true,
              workspaces: [{ id: "workspace", name: "Project", path: "/isolated/project" }],
              sessions: [
                {
                  id: "session",
                  workspace_id: "workspace",
                  agent: "codex",
                  title: "Native conversation",
                  availability: "readable",
                  archived: false,
                  sidechain: false,
                },
              ],
            },
          };
        if (operation === "events")
          return {
            status: 200,
            body: {
              events: [
                {
                  id: "history",
                  kind: "agent-message",
                  content: "Existing history",
                  attachment_count: 0,
                  truncated: false,
                },
              ],
              warnings: [],
            },
          };
        if (operation === "live") return { status: 200, body: live };
        if (operation === "codex/capabilities")
          return {
            status: 200,
            body: {
              sessionId: "session",
              executionMode: "codex-managed",
              status: "idle",
              features: { send: { available: true } },
            },
          };
        if (operation === "codex/session-settings")
          return {
            status: 200,
            body: {
              sessionId: "session",
              available: false,
              revision: 1,
              current: {},
              defaults: {},
              writable: {
                model: { available: false },
                effort: { available: false },
                mode: { available: false },
                policy: { available: false },
                serviceTier: { available: false },
              },
              options: { models: [], policies: [], serviceTiers: [] },
            },
          };
        if (operation === "codex/goals")
          return {
            status: 200,
            body: { sessionId: "session", available: false, revision: 1, actions: {} },
          };
        if (operation === "codex/context-options")
          return { status: 200, body: { sessionId: "session", available: false, resources: [] } };
        if (operation === "send")
          return {
            status: 200,
            body: {
              accepted: true,
              requestId:
                typeof body === "object" && body && "requestId" in body ? body.requestId : "",
              sessionId: "session",
              turnId: "new-turn",
            },
          };
        return { status: 200, body: {} };
      }),
      upload: vi.fn(async () => ({ status: 400, body: { error: "not-used" } })),
      subscribe: vi.fn(async (sessionId: string): Promise<ConversationSubscription<Live>> => {
        const subscriptionId = `sub-${subscriptions.size}`;
        subscriptions.set(sessionId, subscriptionId);
        return {
          subscriptionId,
          events: [
            {
              protocolVersion: 2,
              sessionId,
              subscriptionId,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor-0",
              type: "snapshot",
              payload: { live: { ...live, sessionId } },
            },
          ],
          cursor: "cursor-0",
        };
      }),
      acknowledge: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      onUnavailable: () => () => {},
      onControlChanged: () => () => {},
    };
    const client = new WebClient(
      undefined,
      { type: "same-origin" },
      createDesktopConversationAdapter(() => bridge),
    );
    render(
      <EmbeddedConversation
        client={client}
        sessionId="session"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Existing history")).toBeVisible();
    expect(screen.queryByText(/pairing code/i)).toBeNull();
    await waitFor(() => expect(subscriptions.has("session")).toBe(true));
    act(() => {
      const event: SessionStreamEvent<Live> = {
        protocolVersion: 2,
        subscriptionId: subscriptions.get("session")!,
        sessionId: "session",
        runtimeBootId: "runtime",
        epoch: "epoch",
        seq: 1,
        cursor: "cursor-1",
        type: "item-upsert",
        payload: {
          id: "live-reply",
          turn_id: "turn",
          kind: "agent-message",
          content: "Live reply in desktop",
          attachment_count: 0,
          truncated: false,
        },
      };
      for (const listener of listeners) listener(event);
    });
    expect(await screen.findByText("Live reply in desktop")).toBeVisible();
    const durations: number[] = [];
    let reply = "Live reply in desktop";
    // Measure the actual shared reader DOM, including the IPC adapter, store and
    // React commit. Native generation and OS IPC latency are outside this fixture.
    for (let batch = 0; batch < 40; batch++) {
      const text = ` · ${batch}🙂`;
      const event: SessionStreamEvent<Live> = {
        protocolVersion: 2,
        subscriptionId: subscriptions.get("session")!,
        sessionId: "session",
        runtimeBootId: "runtime",
        epoch: "epoch",
        seq: batch + 2,
        cursor: `cursor-${batch + 2}`,
        type: "text-delta",
        payload: { itemId: "live-reply", turnId: "turn", text, offset: reply.length },
      };
      reply += text;
      const started = performance.now();
      await act(async () => {
        for (const listener of listeners) listener(event);
      });
      expect(document.querySelector('[data-event-id="live-reply"]')).toHaveTextContent(reply);
      durations.push(performance.now() - started);
    }
    const p95 = [...durations].sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
    console.info(
      `Desktop Embedded event→DOM P95: ${p95.toFixed(2)}ms (${durations.length} batches; ${process.platform}/${process.arch}, Node ${process.version}, jsdom, real React reader)`,
    );
    expect(p95).toBeLessThanOrEqual(150);
    expect(document.querySelectorAll('[data-event-id="live-reply"]')).toHaveLength(1);
    expect(screen.getByText("Existing history")).toBeVisible();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Continue this conversation" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(bridge.request).toHaveBeenCalledWith(
        "send",
        expect.objectContaining({ sessionId: "session", text: "Continue this conversation" }),
      ),
    );
    expect(vi.mocked(bridge.request).mock.calls.filter(([path]) => path === "send")).toHaveLength(
      1,
    );
  });

  describe("Claude permission mode notice", () => {
    // Hand-built bridge for a managed Claude session; no real session data is involved.
    function claudeBridge(initial: Live, adoptAvailable = false) {
      if (initial.executionMode === "claude-follower" && initial.executionLocation === undefined)
        initial = { ...initial, executionLocation: "terminal" };
      // Terminal cases model the experimental plugin that accepts messages unless told otherwise.
      if (initial.executionMode === "claude-follower" && initial.terminalSend === undefined)
        initial = { ...initial, terminalSend: true };
      const listeners = new Set<(event: SessionStreamEvent<Live>) => void>();
      const unavailableListeners = new Set<() => void>();
      const controlListeners = new Set<(sessionId: string) => void>();
      let catalogRow: ConversationCatalog["sessions"][number] = {
        id: "claude-session",
        workspace_id: "workspace",
        agent: "claude-code",
        title: "Native Claude conversation",
        availability: "readable",
        archived: false,
        sidechain: false,
      };
      const access: Access = {
        protocolVersion: 2,
        status: "approved",
        csrfToken: "local",
        bootId: "boot",
        experimentalEnabled: true,
        sendAdmissionVersion: initial.sendAdmissionVersion,
        device: {
          id: "local",
          name: "Desktop",
          accessMode: "full",
          send: true,
          approve: true,
          advancedControl: true,
          manage: true,
        },
      };
      const bridge: DesktopConversationBridge = {
        request: vi.fn(async (path) => {
          const operation = path.split("?")[0];
          if (operation === "access") return { status: 200, body: access };
          if (operation === "catalog")
            return {
              status: 200,
              body: {
                indexEnabled: true,
                workspaces: [{ id: "workspace", name: "Project", path: "/isolated/project" }],
                sessions: [catalogRow],
              },
            };
          if (operation === "events")
            return {
              status: 200,
              body: {
                events: [
                  {
                    id: "history",
                    kind: "agent-message",
                    content: "Existing Claude history",
                    attachment_count: 0,
                    truncated: false,
                  },
                ],
                warnings: [],
              },
            };
          if (operation === "live") return { status: 200, body: initial };
          if (operation === "managed/capabilities")
            return {
              status: 200,
              body: {
                sessionId: "claude-session",
                executionMode: initial.executionMode,
                status: "idle",
                features: {
                  send: { available: initial.sendEnabled },
                  adopt: { available: adoptAvailable },
                },
              },
            };
          return { status: 200, body: {} };
        }),
        upload: vi.fn(async () => ({ status: 400, body: { error: "not-used" } })),
        subscribe: vi.fn(async (sessionId): Promise<ConversationSubscription<Live>> => ({
          subscriptionId: "claude-subscription",
          events: [
            {
              protocolVersion: 2,
              sessionId,
              subscriptionId: "claude-subscription",
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor-0",
              type: "snapshot",
              payload: { live: { ...initial, sessionId } },
            },
          ],
          cursor: "cursor-0",
        })),
        acknowledge: vi.fn(async () => {}),
        unsubscribe: vi.fn(async () => {}),
        onEvent: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        onUnavailable: (listener) => {
          unavailableListeners.add(listener);
          return () => {
            unavailableListeners.delete(listener);
          };
        },
        onControlChanged: (listener) => {
          controlListeners.add(listener);
          return () => {
            controlListeners.delete(listener);
          };
        },
      };
      let seq = 0;
      let catalogSeq = 0;
      const publish = (
        change:
          | { type: "state"; payload: Partial<Live> }
          | { type: "snapshot"; payload: { live: Live } },
      ) =>
        act(() => {
          seq += 1;
          const event: SessionStreamEvent<Live> = {
            protocolVersion: 2,
            sessionId: "claude-session",
            subscriptionId: "claude-subscription",
            runtimeBootId: "runtime",
            epoch: "epoch",
            seq,
            cursor: `cursor-${seq}`,
            ...change,
          };
          for (const listener of listeners) listener(event);
        });
      return {
        bridge,
        patch: (payload: Partial<Live>) => publish({ type: "state", payload }),
        snapshot: (live: Live) => publish({ type: "snapshot", payload: { live } }),
        setAgent(agent: "codex" | "claude-code") {
          catalogRow = { ...catalogRow, agent };
        },
        disconnect: () => act(() => unavailableListeners.forEach((listener) => listener())),
        controlChanged: () => controlListeners.forEach((listener) => listener(initial.sessionId)),
        changeAvailability(availability: "readable" | "metadata-only") {
          catalogRow = { ...catalogRow, availability };
          const payload = {
            domains: ["catalog"],
            catalogPatch: {
              updates: [
                {
                  sessionId: catalogRow.id,
                  workspaceId: catalogRow.workspace_id,
                  auxiliary: false,
                  row: catalogRow,
                },
              ],
            },
          };
          const event: SessionStreamEvent<Live> = {
            protocolVersion: 2,
            sessionId: "",
            subscriptionId: "claude-subscription",
            runtimeBootId: "runtime",
            epoch: "epoch",
            seq: ++catalogSeq,
            cursor: `catalog-${catalogSeq}`,
            type: "invalidate",
            payload,
          };
          listeners.forEach((listener) => listener(event));
        },
      };
    }
    const live = (permission?: Live["permission"]): Live => ({
      sessionId: "claude-session",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
      questions: [],
      executionMode: "claude-managed",
      cliVersion: "2.1.296 (Claude Code)",
      ...(permission ? { permission } : {}),
    });

    it("keeps an unconfirmed Claude session free of manual verify buttons without replaying the pending settings command", async () => {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      sessionStorage.clear();
      const current = {
        ...live(),
        status: "outcome-unknown",
        sendEnabled: false,
        reason: "control-outcome-unconfirmed",
      };
      const { bridge } = claudeBridge(current);
      const original = vi.mocked(bridge.request).getMockImplementation()!;
      const requestId = crypto.randomUUID();
      const scope = pendingScope("", "local");
      const sessionId = current.sessionId;
      rememberPending(scope, { agent: "claude-code", kind: "settings", requestId, sessionId });
      vi.mocked(bridge.request).mockImplementation(async (path, body) => {
        const operation = path.split("?")[0];
        if (operation === "managed/capabilities")
          return {
            status: 200,
            body: {
              sessionId,
              executionMode: "claude-managed",
              status: current.status,
              features: {
                reconcile: { available: true },
                send: { available: current.sendEnabled },
              },
            },
          };
        if (operation === "live") return { status: 200, body: current };
        if (operation === `requests/${requestId}`)
          return {
            status: 200,
            body: {
              found: true,
              sessionId,
              requestId,
              operation: "settings",
              executionMode: "claude-managed",
              status: "unknown",
              completionObserved: false,
            },
          };
        return original(path, body);
      });
      const client = new WebClient(
        undefined,
        { type: "same-origin" },
        createDesktopConversationAdapter(() => bridge),
      );
      await act(async () => {
        render(
          <EmbeddedConversation
            client={client}
            sessionId={sessionId}
            locale="zh-CN"
            onSessionChange={vi.fn()}
          />,
        );
      });
      expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
      expect(
        screen.getByText("写入锁定", { selector: '[data-slot="composer-primary-status"]' }),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();
      expect(readPending(scope)).toContainEqual(expect.objectContaining({ requestId }));
      const mutations = vi
        .mocked(bridge.request)
        .mock.calls.filter(([, body]) => body !== undefined);
      expect(mutations).toEqual([]);
      sessionStorage.clear();
    });

    it.each([
      {
        reason: "claude-owner-check-unavailable",
        liveReason: "claude-owner-check-unavailable",
        label: "写入锁定",
        manage: true,
      },
      {
        reason: "claude-owner-check-unavailable",
        liveReason: "writer-unconfirmed",
        label: "占用中",
        manage: true,
      },
      {
        reason: "claude-owner-check-unavailable",
        liveReason: "writer-unconfirmed",
        label: "占用中",
        canEnd: true,
        manage: true,
      },
      { reason: "claude-protocol-violation", label: "写入锁定", manage: true },
      { reason: undefined, label: "写入锁定", manage: true },
      { reason: undefined, label: "写入锁定", manage: false },
    ])(
      "renders a host write fence with manage=$manage and end-process=$canEnd (liveReason=$liveReason)",
      async ({ reason, liveReason, label, canEnd, manage }) => {
        vi.spyOn(window, "scrollTo").mockImplementation(() => {});
        const current = {
          ...live(),
          status: "outcome-unknown",
          sendEnabled: false,
          reason: liveReason ?? "control-outcome-unconfirmed",
        };
        const { bridge } = claudeBridge(current);
        const original = vi.mocked(bridge.request).getMockImplementation()!;
        const available = !manage;
        vi.mocked(bridge.request).mockImplementation(async (path, body) => {
          const response = await original(path, body);
          switch (path.split("?")[0]) {
            case "access": {
              const access = response.body as Access;
              return { ...response, body: { ...access, device: { ...access.device, manage } } };
            }
            case "managed/capabilities":
              return {
                status: 200,
                body: {
                  sessionId: current.sessionId,
                  executionMode: "claude-managed",
                  status: current.status,
                  features: {
                    ...(available || reason ? { reconcile: { available, reason } } : {}),
                    ...(canEnd ? { "end-process": { available: true } } : {}),
                  },
                },
              };
            default:
              return response;
          }
        });
        const client = new WebClient(
          undefined,
          { type: "same-origin" },
          createDesktopConversationAdapter(() => bridge),
        );
        await act(async () => {
          render(
            <EmbeddedConversation
              client={client}
              sessionId={current.sessionId}
              locale="zh-CN"
              onSessionChange={vi.fn()}
            />,
          );
        });
        const slot = document.querySelector('[data-session-status-slot="B"]');
        const primaryStatus = document.querySelector('[data-slot="composer-primary-status"]');
        if (canEnd) {
          expect(slot).toHaveTextContent(label);
          expect(slot).toHaveTextContent("后台进程");
          expect(screen.getByRole("button", { name: "结束进程" })).toBeEnabled();
          expect(primaryStatus).toBeNull();
          expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
        } else {
          expect(slot).toBeNull();
          expect(primaryStatus).toHaveTextContent(label);
          expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
          expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();
        }
        expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined),
        ).toEqual([]);
      },
    );

    function mountClaude(
      initial: Live,
      locale: "zh-CN" | "en-US" | "zh-Hant" | "ja-JP" = "zh-CN",
      adoptAvailable = false,
      configure?: (fixture: ReturnType<typeof claudeBridge>) => void,
      initialPanel?: "terminal" | "actions",
      controlsRef?: { current: EmbeddedConversationHandle | null },
    ) {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      sessionStorage.clear();
      const fixture = claudeBridge(initial, adoptAvailable);
      configure?.(fixture);
      render(
        <EmbeddedConversation
          client={
            new WebClient(
              undefined,
              { type: "same-origin" },
              createDesktopConversationAdapter(() => fixture.bridge),
            )
          }
          sessionId="claude-session"
          initialPanel={initialPanel}
          controlsRef={controlsRef}
          locale={locale}
          onSessionChange={vi.fn()}
        />,
      );
      return fixture;
    }

    async function open(...args: Parameters<typeof mountClaude>) {
      const fixture = mountClaude(...args);
      expect(await screen.findByText("Existing Claude history")).toBeVisible();
      return fixture;
    }

    it.each([false, true])(
      "keeps Claude host admission and the send button in agreement during a focus read (busy=%s)",
      async (busy) => {
        const locale = "en-US";
        const words = conversationWords(locale);
        const current: Live = { ...live(), sendAdmissionVersion: 1 };
        const historyEntered = deferred<void>();
        const liveEntered = deferred<void>();
        const finishHistory = deferred<void>();
        const finishLive = deferred<void>();
        let foreground = false;
        let fixture!: ReturnType<typeof mountClaude>;
        await act(async () => {
          fixture = mountClaude(current, locale, false, ({ bridge }) => {
            const request = vi.mocked(bridge.request);
            const original = request.getMockImplementation()!;
            request.mockImplementation(async (path, body) => {
              const operation = path.split("?")[0];
              if (foreground && operation === "events") {
                historyEntered.resolve();
                await finishHistory.promise;
              }
              if (foreground && operation === "live") {
                liveEntered.resolve();
                await finishLive.promise;
                if (busy) return { status: 409, body: { error: "operation_busy" } };
              }
              if (operation === "send")
                return {
                  status: 200,
                  body: {
                    accepted: true,
                    requestId: (body as { requestId: string }).requestId,
                    sessionId: current.sessionId,
                    turnId: "fresh-turn",
                  },
                };
              return original(path, body);
            });
          });
        });
        expect(screen.getByText("Existing Claude history")).toBeVisible();
        const { bridge } = fixture;
        const sent = () => vi.mocked(bridge.request).mock.calls.filter(([path]) => path === "send");
        const draft = screen.getByRole("textbox", { name: words.message });
        const text = "Keep the Claude draft while checking the connection";
        act(() => fireEvent.change(draft, { target: { value: text } }));
        const send = screen.getByRole("button", { name: words.send });
        expect(send).toBeEnabled();

        foreground = true;
        try {
          await act(async () => window.dispatchEvent(new Event("focus")));
          await Promise.all([historyEntered.promise, liveEntered.promise]);
          await act(async () => finishLive.resolve());
          const disabled = send.hasAttribute("disabled");
          await act(async () => fireEvent.click(send));
          if (busy) {
            expect(sent()).toHaveLength(0);
            expect(draft).toHaveValue(text);
            expect(disabled).toBe(true);
          } else {
            expect(disabled).toBe(false);
            expect(sent()).toEqual([
              ["send", expect.objectContaining({ sessionId: current.sessionId, text })],
            ]);
          }
        } finally {
          foreground = false;
          await act(async () => {
            finishLive.resolve();
            finishHistory.resolve();
          });
        }
      },
    );

    it("disables Claude send while a background workspace rebind awaits verification", async () => {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      sessionStorage.clear();
      const locale = "en-US";
      const words = conversationWords(locale);
      const current: Live = { ...live(), workspaceId: "workspace", sendAdmissionVersion: 1 };
      const { bridge } = claudeBridge(current);
      const request = vi.mocked(bridge.request);
      const original = request.getMockImplementation()!;
      let catalog = (await original("catalog")).body as ConversationCatalog;
      let receiveCatalog!: (next: ConversationCatalog) => void;
      const subscribedToMoved = deferred<void>();
      const verificationEntered = deferred<void>();
      const verification = deferred<void>();
      const subscribe = vi.mocked(bridge.subscribe);
      const originalSubscribe = subscribe.getMockImplementation()!;
      subscribe.mockImplementation(async (...args) => {
        const subscription = await originalSubscribe(...args);
        if (args[0] === current.sessionId && current.workspaceId === "moved")
          subscribedToMoved.resolve();
        return subscription;
      });
      request.mockImplementation(async (path, body) => {
        const operation = path.split("?")[0];
        if (operation === "catalog") return { status: 200, body: catalog };
        if (operation === "live" && current.workspaceId === "moved") {
          verificationEntered.resolve();
          await verification.promise;
        }
        return original(path, body);
      });
      await act(async () => {
        render(
          <EmbeddedConversation
            client={
              new WebClient(
                undefined,
                { type: "same-origin" },
                createDesktopConversationAdapter(() => bridge),
              )
            }
            sessionId={current.sessionId}
            locale={locale}
            observeCatalog={(receive) => {
              receiveCatalog = receive;
              return () => {};
            }}
            onSessionChange={vi.fn()}
          />,
        );
      });
      expect(screen.getByText("Existing Claude history")).toBeVisible();
      const draft = screen.getByRole("textbox", { name: words.message });
      const send = screen.getByRole("button", { name: words.send });
      const text = "Keep the message while the session moves";
      act(() => fireEvent.change(draft, { target: { value: text } }));
      expect(send).toBeEnabled();

      try {
        await act(async () => {
          current.workspaceId = "moved";
          current.revision = 11;
          catalog = {
            ...catalog,
            workspaces: [{ id: "moved", name: "Moved project", path: "/isolated/moved" }],
            sessions: catalog.sessions.map((row) => ({ ...row, workspace_id: "moved" })),
          };
          receiveCatalog(catalog);
        });
        await Promise.all([subscribedToMoved.promise, verificationEntered.promise]);
        expect(
          subscribe.mock.calls.filter(([sessionId]) => sessionId === current.sessionId),
        ).toHaveLength(2);
        await act(async () => fireEvent.click(send));
        expect(request.mock.calls.filter(([path]) => path === "send")).toHaveLength(0);
        expect(draft).toHaveValue(text);
        expect(send).toBeDisabled();
      } finally {
        await act(async () => verification.resolve());
      }
    });

    it("moves a locked draft and attachment out of the original desktop session", async ({
      onTestFinished,
    }) => {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      const initial = { ...live(), runtimeBootId: "runtime" };
      const source = initial.sessionId;
      const branch = "claude-branch";
      const { bridge } = claudeBridge(initial);
      let forked = false;
      let revision = 1;
      const stateFor = (id: string): Live => ({
        ...initial,
        sessionId: id,
        revision: id === source ? revision : 1,
        ...(id === source && revision === 2
          ? { status: "outcome-unknown", sendEnabled: false }
          : {}),
      });
      const request = vi.mocked(bridge.request).getMockImplementation()!;
      vi.mocked(bridge.request).mockImplementation(async (path, body) => {
        const { pathname, searchParams } = new URL(path, "https://desktop.invalid");
        const id = searchParams.get("sessionId") ?? source;
        const state = stateFor(id);
        const locked = state.status === "outcome-unknown";
        if (pathname === "/live") return { status: 200, body: state };
        if (pathname === "/managed/capabilities")
          return {
            status: 200,
            body: {
              sessionId: id,
              executionMode: state.executionMode,
              status: state.status,
              features: {
                send: { available: state.sendEnabled },
                attachments: { available: true },
                fork: { available: locked },
                "writer-cleanup-restart": { available: locked },
                "recovery-fork": { available: locked },
              },
            },
          };
        if (
          pathname === "/managed/action" &&
          (body as { operation?: unknown })?.operation === "fork"
        ) {
          forked = true;
          return { status: 200, body: { accepted: true, sessionId: branch } };
        }
        const response = await request(path, body);
        if (pathname === "/access") {
          const access = response.body as Access;
          return {
            ...response,
            body: { ...access, device: { ...access.device, attachments: true } },
          };
        }
        if (pathname === "/catalog" && forked) {
          const catalog = response.body as ConversationCatalog;
          return {
            ...response,
            body: {
              ...catalog,
              sessions: [...catalog.sessions, { ...catalog.sessions[0]!, id: branch }],
            },
          };
        }
        return response;
      });
      const subscribe = vi.mocked(bridge.subscribe).getMockImplementation()!;
      vi.mocked(bridge.subscribe).mockImplementation(async (id) => {
        const subscription = await subscribe(id);
        const subscriptionId = `stream-${id}`;
        return {
          ...subscription,
          subscriptionId,
          events: subscription.events.map((event) =>
            event.type === "snapshot"
              ? { ...event, subscriptionId, payload: { ...event.payload, live: stateFor(id) } }
              : event,
          ),
        };
      });
      vi.mocked(bridge.upload).mockImplementation(async ({ sessionId, name, mime, data }) => ({
        status: 200,
        body: { id: `attachment-${sessionId}`, name, mime, size: data.byteLength, version: "1" },
      }));
      vi.stubGlobal("desktopConversation", bridge);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });

      const onSessionChange = vi.fn();
      function WindowConversation({
        sessionId,
        refreshRevision,
      }: {
        sessionId: string;
        refreshRevision: number;
      }) {
        const { client } = useDesktopConversationWindow()!;
        return (
          <EmbeddedConversation
            client={client}
            sessionId={sessionId}
            refreshRevision={refreshRevision}
            locale="en-US"
            onSessionChange={onSessionChange}
          />
        );
      }
      const conversation = (sessionId: string, refreshRevision = revision) => (
        <DesktopConversationWindowProvider>
          <WindowConversation sessionId={sessionId} refreshRevision={refreshRevision} />
        </DesktopConversationWindowProvider>
      );
      const view = render(conversation(source));
      const activeEditor = async () => {
        await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeEnabled());
        return screen.getByRole("textbox", { name: "Send a message" });
      };
      const editor = await activeEditor();
      const draft = "Unsent desktop draft";
      const attachment = {
        name: "draft.txt",
        mime: "text/plain",
        data: new Uint8Array([1, 2]).buffer,
      };
      const file = Object.assign(
        new File([attachment.data], attachment.name, { type: attachment.mime }),
        {
          arrayBuffer: async () => attachment.data,
        },
      );
      const removeAttachment = { name: "Remove attachment: draft.txt" };
      fireEvent.change(editor, { target: { value: draft } });
      fireEvent.paste(editor, { clipboardData: { files: [file] } });
      expect(await screen.findByRole("button", removeAttachment)).toBeVisible();
      await waitFor(() =>
        expect(bridge.upload).toHaveBeenNthCalledWith(1, { ...attachment, sessionId: source }),
      );

      revision = 2;
      view.rerender(conversation(source));
      fireEvent.click(await screen.findByRole("button", { name: "Fork session" }));
      await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith(branch));
      view.rerender(conversation(branch));
      expect(await activeEditor()).toHaveValue(draft);
      expect(await screen.findByRole("button", removeAttachment)).toBeVisible();
      await waitFor(() =>
        expect(bridge.upload).toHaveBeenNthCalledWith(2, { ...attachment, sessionId: branch }),
      );
      expect(bridge.request).toHaveBeenCalledWith("attachments/delete", {
        sessionId: source,
        attachmentId: `attachment-${source}`,
        version: "1",
      });

      view.rerender(conversation(source));
      await screen.findByRole("button", { name: "Fork session" });
      revision = 3;
      view.rerender(conversation(source));
      expect(await activeEditor()).toHaveValue("");
      expect(screen.queryByRole("button", removeAttachment)).not.toBeInTheDocument();

      view.rerender(conversation(branch));
      expect(await activeEditor()).toHaveValue(draft);
      expect(await screen.findByRole("button", removeAttachment)).toBeVisible();
      expect(bridge.upload).toHaveBeenCalledTimes(2);
    });

    it.each(["answer", "approve"] as const)(
      "keeps a missing approval receipt on its card after a second %s receipt goes missing",
      async (secondKind) => {
        const approval = (requestId: string | number): Live["approvals"][number] => ({
          requestId,
          turnId: "shared-turn",
          method: "claude/can_use_tool",
          toolName: "Bash",
          input: { command: "echo fixture" },
          availableDecisions: ["allow", "deny"],
          supported: true,
        });
        const data: Live = {
          ...live(),
          executionLocation: "agentkib",
          status: "awaiting-approval",
          turnId: "shared-turn",
          approvals: secondKind === "approve" ? [approval(17), approval("17")] : [approval(17)],
          questions:
            secondKind === "answer"
              ? [
                  {
                    requestId: 17,
                    turnId: "shared-turn",
                    supported: true,
                    questions: [
                      {
                        id: "question",
                        question: "Which fixture option?",
                        options: [{ label: "Option B" }],
                        multiSelect: false,
                        allowCustom: false,
                      },
                    ],
                  },
                ]
              : [],
        };
        const writes: { kind: string; body: Record<string, unknown> }[] = [];
        const reads: string[] = [];
        const posted = [deferred<void>(), deferred<void>()];
        const reading = [deferred<void>(), deferred<void>()];
        const replies = [
          deferred<DesktopConversationResponse>(),
          deferred<DesktopConversationResponse>(),
        ];
        const fixture = await open(data, "en-US", false, ({ bridge }) => {
          const original = vi.mocked(bridge.request).getMockImplementation()!;
          vi.mocked(bridge.request).mockImplementation(async (path, body) => {
            if (path === "approve" || path === "answer") {
              const index = writes.length;
              writes.push({ kind: path, body: body as Record<string, unknown> });
              posted[index]?.resolve();
              return { status: 504, body: { error: "outcome_unknown", controlOutcome: "unknown" } };
            }
            if (path.startsWith("requests/")) {
              const requestId = path.slice("requests/".length);
              reads.push(requestId);
              const index = writes.findIndex((entry) => entry.body.requestId === requestId);
              if (index >= 0) {
                reading[index]?.resolve();
                return replies[index]!.promise;
              }
            }
            return original(path, body);
          });
        });
        const card = () => screen.getByRole("region");
        const action = (label: string) => within(card()).getByRole("button", { name: label });
        async function missingReceipt(index: number, label: string) {
          expect(action(label)).toBeEnabled();
          await act(async () => {
            fireEvent.click(action(label));
            await posted[index]!.promise;
          });
          await act(async () => {
            fixture.controlChanged();
            await reading[index]!.promise;
            replies[index]!.resolve({
              status: 200,
              body: { found: false, requestId: writes[index]!.body.requestId },
            });
          });
          expect(within(card()).getByText("Outcome unconfirmed")).toBeVisible();
          expect(
            within(card())
              .queryAllByRole("button", { name: label })
              .every((button) => button.hasAttribute("disabled")),
          ).toBe(true);
        }
        await missingReceipt(0, "Allow");
        fireEvent.click(action("Next"));
        await missingReceipt(1, secondKind === "answer" ? "Option B" : "Allow");
        fireEvent.click(action("Previous"));
        expect(within(card()).getByText("Outcome unconfirmed")).toBeVisible();
        expect(within(card()).getByRole("button", { name: "Allow" })).toBeDisabled();
        expect(writes.map(({ kind, body }) => [kind, body.approvalId ?? body.questionId])).toEqual([
          ["approve", 17],
          [secondKind, secondKind === "answer" ? 17 : "17"],
        ]);
        const originalIds = writes.map(({ body }) => body.requestId);
        expect(new Set(originalIds).size).toBe(2);
        expect(new Set(reads)).toEqual(new Set(originalIds));
      },
    );

    async function returnToTerminal(
      available: boolean | undefined,
      release: (body: ManagedActionBody) => Promise<DesktopConversationResponse>,
      receipt?: DesktopConversationBridge["request"],
    ) {
      document.documentElement.dataset.platform = "macos";
      const initial: Live = {
        ...live(),
        revision: 7,
        runtimeBootId: "runtime",
        executionLocation: "external",
        ownershipReason: "claude-owner-busy",
        sendEnabled: false,
      };
      const fixture = await open(
        initial,
        "zh-CN",
        false,
        ({ bridge }) => {
          const original = vi.mocked(bridge.request).getMockImplementation()!;
          vi.mocked(bridge.request).mockImplementation(async (path, body) => {
            if (path === "managed/release") return release(body as ManagedActionBody);
            if (receipt && path.startsWith("requests/")) return receipt(path);
            if (path.startsWith("managed/capabilities?"))
              return {
                status: 200,
                body: {
                  sessionId: initial.sessionId,
                  executionMode: initial.executionMode,
                  status: initial.status,
                  ...(available === undefined ? {} : { returnToTerminal: true }),
                  features: { release: { available: available ?? true } },
                },
              };
            return original(path, body);
          });
        },
        "terminal",
      );
      await screen.findByRole("dialog", { name: "连接终端" });
      return fixture;
    }

    it("ends only the host-confirmed owned process for the displayed revision", async () => {
      const initial: Live = {
        ...live(),
        revision: 7,
        status: "outcome-unknown",
        reason: "writer-unconfirmed",
        sendEnabled: false,
      };
      const recover = vi.fn(async (_body: ManagedActionBody) => ({
        status: 200,
        body: { reconciled: true },
      }));
      await open(initial, "zh-CN", false, ({ bridge }) => {
        const original = vi.mocked(bridge.request).getMockImplementation()!;
        vi.mocked(bridge.request).mockImplementation(async (path, body) => {
          if (path === "managed/reconcile") return recover(body as ManagedActionBody);
          if (path.startsWith("managed/capabilities?"))
            return {
              status: 200,
              body: {
                sessionId: initial.sessionId,
                executionMode: initial.executionMode,
                status: initial.status,
                features: {
                  reconcile: { available: false, reason: "claude-owner-check-unavailable" },
                  "end-process": { available: true },
                },
              },
            };
          return original(path, body);
        });
      });
      const stop = await screen.findByRole("button", { name: "结束进程" });
      expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();
      await act(async () => fireEvent.click(stop));
      expect(recover).toHaveBeenCalledExactlyOnceWith({
        agent: "claude-code",
        sessionId: initial.sessionId,
        bootId: "boot",
        endOwnedProcess: true,
        expectedRevision: 7,
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      });
    });

    it("does not block sending or settings writes on ordinary outcome-unknown and hides process-recovery actions", async () => {
      const initial: Live = {
        ...live(),
        revision: 7,
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
        sendEnabled: true,
      };
      const writes: Array<{ path: string; body: unknown }> = [];
      await open(initial, "zh-CN", false, ({ bridge }) => {
        const original = vi.mocked(bridge.request).getMockImplementation()!;
        vi.mocked(bridge.request).mockImplementation(async (path, body) => {
          if (path === "send" || path === "managed/action") {
            writes.push({ path, body });
            return { status: 200, body: { accepted: true } };
          }
          if (path.startsWith("managed/settings?")) {
            return {
              status: 200,
              body: {
                sessionId: initial.sessionId,
                available: true,
                revision: 7,
                applicationStatus: "confirmed",
                current: { permissionMode: "default", modelId: "claude-sonnet-4-6" },
                selected: { permissionMode: "default", modelId: "claude-sonnet-4-6" },
                defaults: { permissionMode: "default", modelId: "claude-sonnet-4-6" },
                options: {
                  models: [
                    {
                      id: "claude-sonnet-4-6",
                      displayName: "Sonnet 4.6",
                      efforts: [],
                    },
                  ],
                  policies: [],
                  permissionModes: [{ id: "default" }, { id: "acceptEdits" }, { id: "auto" }],
                },
                writable: {
                  model: { available: true },
                  effort: { available: true },
                  permissionMode: { available: true },
                  policy: { available: false },
                },
              },
            };
          }
          if (path.startsWith("managed/capabilities?")) {
            return {
              status: 200,
              body: {
                sessionId: initial.sessionId,
                executionMode: initial.executionMode,
                status: initial.status,
                reason: initial.reason,
                features: {
                  send: { available: true },
                  settings: { available: true },
                  "settings-state": { available: true },
                  reconcile: { available: true },
                  "end-process": { available: true },
                  "recovery-fork": { available: true },
                },
              },
            };
          }
          return original(path, body);
        });
      });

      expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();

      // Permission change dispatches a real settings write despite ordinary outcome-unknown.
      const permissionTrigger = await screen.findByRole("button", { name: /工具权限/ });
      expect(permissionTrigger).toBeEnabled();
      fireEvent.click(permissionTrigger);
      fireEvent.click(await screen.findByRole("menuitem", { name: /自动接受编辑/ }));
      await waitFor(() =>
        expect(writes).toContainEqual(
          expect.objectContaining({
            path: "managed/action",
            body: expect.objectContaining({
              operation: "settings",
              permissionMode: "acceptEdits",
            }),
          }),
        ),
      );

      // Typing and clicking Send dispatches a real send despite ordinary outcome-unknown.
      const input = screen.getByRole("textbox");
      expect(input).not.toHaveAttribute("readonly");
      fireEvent.change(input, { target: { value: "Next message while outcome unknown" } });
      const sendBtn = screen.getByRole("button", { name: "发送" });
      expect(sendBtn).toBeEnabled();
      fireEvent.click(sendBtn);
      await waitFor(() =>
        expect(writes).toContainEqual(
          expect.objectContaining({
            path: "send",
            body: expect.objectContaining({
              text: "Next message while outcome unknown",
            }),
          }),
        ),
      );
    });

    it("allows a follow-up explicit settings write with a new requestId after a 504 unknown settings receipt", async () => {
      let permissionMode = "default";
      const initial: Live = {
        ...live(),
        revision: 7,
        status: "idle",
        sendEnabled: true,
      };
      const settingsRequests: Array<{
        operation?: string;
        permissionMode?: string;
        requestId?: string;
      }> = [];
      let attempt = 0;
      await open(initial, "zh-CN", false, ({ bridge }) => {
        const original = vi.mocked(bridge.request).getMockImplementation()!;
        vi.mocked(bridge.request).mockImplementation(async (path, body) => {
          if (path === "managed/action") {
            const payload = body as {
              operation?: string;
              permissionMode?: string;
              requestId?: string;
            };
            if (payload.operation === "settings") {
              settingsRequests.push(payload);
              attempt += 1;
              if (attempt === 1) {
                return { status: 504, body: { error: "gateway_timeout" } };
              }
              permissionMode = payload.permissionMode ?? permissionMode;
              return {
                status: 200,
                body: {
                  accepted: true,
                  completed: true,
                  requestId: payload.requestId,
                  sessionId: initial.sessionId,
                },
              };
            }
          }
          if (path.startsWith("managed/settings?")) {
            return {
              status: 200,
              body: {
                sessionId: initial.sessionId,
                available: true,
                revision: 7,
                applicationStatus: "confirmed",
                current: { permissionMode, modelId: "claude-sonnet-4-6" },
                selected: { permissionMode, modelId: "claude-sonnet-4-6" },
                defaults: { permissionMode: "default", modelId: "claude-sonnet-4-6" },
                options: {
                  models: [
                    {
                      id: "claude-sonnet-4-6",
                      displayName: "Sonnet 4.6",
                      efforts: [],
                    },
                  ],
                  policies: [],
                  permissionModes: [{ id: "default" }, { id: "acceptEdits" }, { id: "auto" }],
                },
                writable: {
                  model: { available: true },
                  effort: { available: true },
                  permissionMode: { available: true },
                  policy: { available: false },
                },
              },
            };
          }
          if (path.startsWith("managed/capabilities?")) {
            return {
              status: 200,
              body: {
                sessionId: initial.sessionId,
                executionMode: initial.executionMode,
                status: initial.status,
                features: {
                  send: { available: true },
                  settings: { available: true },
                  "settings-state": { available: true },
                },
              },
            };
          }
          return original(path, body);
        });
      });

      const permissionTrigger = await screen.findByRole("button", { name: /工具权限/ });
      fireEvent.click(permissionTrigger);
      fireEvent.click(await screen.findByRole("menuitem", { name: /自动接受编辑/ }));

      // A settings write has no user message to label.
      await waitFor(() => expect(settingsRequests).toHaveLength(1));
      expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "重新载入" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "刷新" })).not.toBeInTheDocument();

      // Second explicit settings write is NOT blocked by the prior unknown receipt and uses a fresh requestId.
      fireEvent.click(screen.getByRole("button", { name: /工具权限/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /自动批准/ }));

      await waitFor(() => expect(settingsRequests).toHaveLength(2));
      expect(settingsRequests[1].permissionMode).toBe("auto");
      expect(settingsRequests[1].requestId).toBeTruthy();
      expect(settingsRequests[1].requestId).not.toBe(settingsRequests[0].requestId);
      await waitFor(() => expect(screen.queryByText("结果未确认")).not.toBeInTheDocument());
    });

    it.each([false, true])(
      "keeps the refused removal tied to its queue read after the dialog closes (invalidated: %s)",
      async (invalidated) => {
        const initial: Live = {
          ...live(),
          revision: 7,
          status: "running",
          turnId: "turn-1",
          sendEnabled: true,
        };
        const actions: Array<{ operation: string; body: Record<string, unknown> }> = [];
        let deleteAttempts = 0;
        const fixture = await open(
          initial,
          "zh-CN",
          false,
          ({ bridge }) => {
            const original = vi.mocked(bridge.request).getMockImplementation()!;
            vi.mocked(bridge.request).mockImplementation(async (path, body) => {
              if (path.startsWith("managed/capabilities?")) {
                return {
                  status: 200,
                  body: {
                    sessionId: initial.sessionId,
                    executionMode: initial.executionMode,
                    status: initial.status,
                    features: {
                      send: { available: true },
                      steer: { available: true },
                      queue: { available: true },
                      "queue-list": { available: true },
                      "queue-delete": { available: true },
                    },
                  },
                };
              }
              if (path.startsWith("managed/queue?")) {
                return {
                  status: 200,
                  body: {
                    paused: false,
                    requiresResume: false,
                    data: [
                      {
                        id: "q-42",
                        text: "Queued follow-up to remove",
                        status: "pending",
                        actions: { delete: { available: true } },
                      },
                    ],
                  },
                };
              }
              if (path === "managed/action") {
                const payload = body as Record<string, unknown>;
                actions.push({ operation: String(payload.operation), body: payload });
                if (payload.operation === "queue-delete" && deleteAttempts === 0) {
                  deleteAttempts++;
                  return {
                    status: 409,
                    body: { error: "stale_state", controlOutcome: "not-dispatched" },
                  };
                }
                return { status: 200, body: { accepted: true } };
              }
              return original(path, body);
            });
          },
          "actions",
        );

        // Keep an unrelated draft in the composer while Session operations is open.
        const input = document.querySelector("textarea") as HTMLTextAreaElement;
        expect(input).not.toBeNull();
        fireEvent.change(input, { target: { value: "Unrelated composer draft" } });

        // Delete queue item q-42 from the Session operations dialog.
        fireEvent.click(await screen.findByRole("button", { name: "移除" }));
        fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });

        // Slot B must show 未执行 + 重试 (never 未发送), and keep the unrelated draft intact.
        expect(await screen.findByText("未执行")).toBeVisible();
        expect(screen.queryByText("未发送")).not.toBeInTheDocument();
        expect(input.value).toBe("Unrelated composer draft");

        const retry = screen.getByRole("button", { name: "重试" });
        await act(async () => {
          if (invalidated) fixture.controlChanged();
          fireEvent.click(retry);
        });
        if (invalidated) {
          expect(actions.map(({ operation }) => operation)).toEqual(["queue-delete"]);
          expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
          expect(input.value).toBe("Unrelated composer draft");
          return;
        }
        expect(actions).toHaveLength(2);
        expect(actions.map((entry) => entry.operation)).toEqual(["queue-delete", "queue-delete"]);
        expect(actions[1].body).toMatchObject({
          operation: "queue-delete",
          queuedSubmissionId: "q-42",
        });
        expect(input.value).toBe("Unrelated composer draft");
      },
    );

    it("labels the submitted message only after checking for 300ms and keeps Slot B empty", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const initial: Live = {
          ...live(),
          revision: 7,
          status: "idle",
          sendEnabled: true,
        };
        let rejectSend!: (value: { status: number; body: Record<string, unknown> }) => void;
        await open(initial, "zh-CN", false, ({ bridge }) => {
          const original = vi.mocked(bridge.request).getMockImplementation()!;
          vi.mocked(bridge.request).mockImplementation(async (path, body) => {
            if (path === "send") {
              return new Promise((resolve) => {
                rejectSend = resolve;
              });
            }
            if (path.startsWith("requests/")) {
              return { status: 200, body: { found: false } };
            }
            return original(path, body);
          });
        });

        const input = screen.getByRole("textbox");
        fireEvent.change(input, { target: { value: "Wait for first ack silently" } });
        fireEvent.click(screen.getByRole("button", { name: "发送" }));

        // The initial send is not a receipt check.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(screen.queryByText("核对中")).not.toBeInTheDocument();

        // Once the initial send fails with 504, auto-reconciliation begins: stay silent <300ms.
        await act(async () => {
          rejectSend({ status: 504, body: { error: "outcome_unknown" } });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(screen.queryByText("核对中")).not.toBeInTheDocument();

        // After 300ms of checking, only the exact submitted message carries the label.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(150);
        });
        const status = screen.getByText("核对中");
        expect(status).toHaveAttribute("data-message-receipt-status");
        expect(status.closest('[data-message-role="user"]')).toHaveTextContent(
          "Wait for first ack silently",
        );
        expect(document.querySelector('[data-session-status-slot="B"]')).toBeNull();
        expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps draft B text and screenshot intact when a delayed receipt for earlier request A settles as accepted", async () => {
      const createObjectURL = vi.fn((file: Blob) => `blob:${(file as File).name}`);
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const initial: Live = {
          ...live(),
          revision: 7,
          status: "idle",
          sendEnabled: true,
        };
        let reqA: string | undefined;
        let acceptA = false;
        await open(initial, "zh-CN", false, ({ bridge }) => {
          const original = vi.mocked(bridge.request).getMockImplementation()!;
          vi.mocked(bridge.upload).mockImplementation(async () => ({
            status: 200,
            body: {
              id: "att-b",
              name: "b.png",
              mime: "image/png",
              size: 3,
              version: "v1",
            },
          }));
          vi.mocked(bridge.request).mockImplementation(async (path, body) => {
            if (path.split("?")[0] === "access") {
              const res = await original(path, body);
              const resBody = res.body as { device?: Record<string, unknown> };
              return {
                ...res,
                body: {
                  ...resBody,
                  device: { ...(resBody.device ?? {}), attachments: true },
                },
              };
            }
            if (path.startsWith("managed/capabilities")) {
              const res = await original(path, body);
              const resBody = res.body as { features?: Record<string, unknown> };
              return {
                ...res,
                body: {
                  ...resBody,
                  features: {
                    ...(resBody.features ?? {}),
                    attachments: { available: true },
                  },
                },
              };
            }
            if (path === "send") {
              const payload = body as { requestId?: string };
              reqA = payload.requestId;
              return { status: 504, body: { error: "outcome_unknown" } };
            }
            if (reqA && path === `requests/${reqA}`) {
              return acceptA
                ? {
                    status: 200,
                    body: {
                      found: true,
                      requestId: reqA,
                      sessionId: initial.sessionId,
                      operation: "send",
                      status: "accepted",
                      ack: { accepted: true, requestId: reqA, sessionId: initial.sessionId },
                    },
                  }
                : { status: 200, body: { found: false } };
            }
            return original(path, body);
          });
        });

        // Send draft A and receive 504 (outcome unknown).
        const input = screen.getByRole("textbox");
        fireEvent.change(input, { target: { value: "Draft A" } });
        fireEvent.click(screen.getByRole("button", { name: "发送" }));
        await waitFor(() => expect(reqA).toBeTruthy());

        await act(async () => {
          await vi.advanceTimersByTimeAsync(301);
        });
        expect(document.querySelector("[data-message-receipt-status]")).toHaveTextContent("核对中");

        // User writes draft B and attaches screenshot b.png while A is still unresolved.
        fireEvent.change(input, { target: { value: "Draft B" } });
        const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
        expect(fileInput).not.toBeNull();
        fireEvent.change(fileInput, {
          target: { files: [new File(["bbb"], "b.png", { type: "image/png" })] },
        });
        expect(await screen.findByRole("button", { name: "预览附件: b.png" })).toBeVisible();

        // Delayed receipt for A now settles as accepted on the next automatic poll.
        acceptA = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });

        expect(document.querySelector("[data-message-receipt-status]")).toBeNull();
        // B's draft text and screenshot preview must remain intact after A settles.
        expect(screen.getByRole("textbox")).toHaveValue("Draft B");
        const previewB = screen.getByRole("button", { name: "预览附件: b.png" });
        expect(previewB).toBeVisible();
        expect(previewB.querySelector("img")).toHaveAttribute("src", "blob:b.png");
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });

    it.each([false, true])(
      "keeps reselected draft items when an earlier send settles (reader remount: %s)",
      async (remount) => {
        const initial = { ...live(), revision: 7, status: "idle", sendEnabled: true };
        const controlsRef: { current: EmbeddedConversationHandle | null } = { current: null };
        const content = "probe body";
        const ref = {
          sessionId: "claude-session",
          recordId: "history",
          chunkId: "chunk",
          sourceRevision: "rev",
          start: 0,
          end: content.length,
          contentHash: "hash",
        };
        const located = {
          location: ref,
          workspaceId: "workspace",
          agent: "claude-code" as const,
          title: "Probe history",
          timestamp: null,
          kind: "assistant" as const,
          toolName: null,
          content,
          contentHash: "hash",
          before: null,
          after: null,
        };
        const coverage = {
          total: 1,
          ready: 1,
          building: 0,
          partial: 0,
          stale: 0,
          unavailable: 0,
          limitations: [],
        };
        const status = {
          enabled: true,
          generation: "index",
          bytes: 0,
          limitBytes: 10000,
          budgetExceeded: false,
          coverage,
          sources: [
            {
              agent: "claude-code" as const,
              body: "supported" as const,
              tools: "supported" as const,
              coverage,
            },
          ],
        };
        vi.spyOn(WebClient.prototype, "historyStatus").mockResolvedValue(status);
        vi.spyOn(WebClient.prototype, "historySearch").mockResolvedValue({
          status,
          hits: [
            {
              ...located,
              snippet: content,
              matchRanges: [[0, 5]],
              stale: false,
              indexedAt: "2026-11-30T04:00:00Z",
            },
          ],
          nextCursor: null,
          limited: false,
        });
        vi.spyOn(WebClient.prototype, "historyLocate").mockResolvedValue(located);
        vi.spyOn(WebClient.prototype, "historyReferences").mockImplementation(async (refs) => ({
          references: refs.map((reference) => ({ ...located, reference })),
          text: content,
        }));
        const posted = deferred<void>();
        const nextPosted = deferred<void>();
        const unknownReply = deferred<DesktopConversationResponse>();
        const receiptRequested = deferred<void>();
        const receiptReply = deferred<DesktopConversationResponse>();
        let settling = false;
        let uploads = 0;
        const sends: Array<{ requestId: string }> = [];
        const resource = {
          id: "resource-fixture",
          name: "parity.md",
          kind: "file",
          available: true,
        };
        const fixture = await open(
          initial,
          "en-US",
          false,
          ({ bridge }) => {
            const original = vi.mocked(bridge.request).getMockImplementation()!;
            vi.mocked(bridge.upload).mockImplementation(async () => ({
              status: 200,
              body: {
                id: `attachment-${++uploads}`,
                name: "same.png",
                mime: "image/png",
                size: 3,
                version: "v1",
              },
            }));
            vi.mocked(bridge.request).mockImplementation(async (path, body) => {
              const operation = path.split("?")[0];
              if (operation === "access") {
                const response = await original(path, body);
                const access = response.body as Access;
                return {
                  status: 200,
                  body: {
                    ...access,
                    device: { ...access.device, attachments: true },
                    historySearch: true,
                    historySearchScope: "scope",
                  },
                };
              }
              if (operation === "managed/capabilities")
                return {
                  status: 200,
                  body: {
                    sessionId: initial.sessionId,
                    executionMode: initial.executionMode,
                    status: "idle",
                    features: {
                      send: { available: true },
                      resources: { available: true },
                      context: { available: true },
                      attachments: { available: true },
                    },
                  },
                };
              if (operation === "managed/resources")
                return {
                  status: 200,
                  body: {
                    sessionId: initial.sessionId,
                    revision: 7,
                    available: true,
                    resources: [resource],
                  },
                };
              if (path === "send") {
                sends.push(body as { requestId: string });
                if (sends.length === 2) {
                  nextPosted.resolve();
                  return { status: 200, body: { accepted: true } };
                }
                posted.resolve();
                return unknownReply.promise;
              }
              if (sends[0] && path === `requests/${sends[0].requestId}`) {
                if (!settling) return { status: 200, body: { found: false } };
                receiptRequested.resolve();
                return receiptReply.promise;
              }
              return original(path, body);
            });
          },
          undefined,
          controlsRef,
        );
        async function pickReference() {
          await act(async () => controlsRef.current!.openPanel("search"));
          const search = screen.getByRole<HTMLInputElement>("textbox", {
            name: "Search messages and tool records",
          });
          fireEvent.change(search, { target: { value: "probe" } });
          await act(async () => fireEvent.submit(search.form!));
          await act(async () =>
            fireEvent.click(screen.getByRole("button", { name: /Probe history/ })),
          );
          expect(screen.getByRole("region", { name: "Source" })).toBeVisible();
          await act(async () =>
            fireEvent.click(
              screen.getByRole("button", { name: "Reference in current conversation" }),
            ),
          );
          expect(screen.getByTitle("Reference added to the current draft")).toBeVisible();
          fireEvent.click(screen.getByRole("button", { name: /^Close$/ }));
        }
        async function pickResource() {
          await act(async () =>
            fireEvent.click(screen.getByRole("button", { name: "Add context" })),
          );
          const panel = within(screen.getByRole("dialog", { name: "Add context" }));
          await act(async () =>
            fireEvent.click(panel.getByRole("button", { name: "Files and folders" })),
          );
          const checkbox = panel.getByRole<HTMLInputElement>("checkbox", { name: /parity\.md/ });
          if (!checkbox.checked) fireEvent.click(checkbox);
          fireEvent.click(panel.getByRole("button", { name: "Done" }));
        }
        const editor = { name: "Send a message" };
        const preview = { name: "Preview attachment: same.png" };
        const removeResource = { name: /Remove.*parity\.md/ };
        async function attachScreenshot() {
          if (screen.queryByRole("button", preview)) return;
          const screenshot = Object.assign(new File(["png"], "same.png", { type: "image/png" }), {
            arrayBuffer: async () => new TextEncoder().encode("png").buffer,
          });
          await act(async () =>
            fireEvent.change(document.querySelector('input[type="file"]')!, {
              target: { files: [screenshot] },
            }),
          );
          expect(screen.getByRole("button", preview)).toBeVisible();
        }
        async function remountReader(resourceStillAvailable = true) {
          await act(async () => fixture.changeAvailability("metadata-only"));
          expect(screen.queryByRole("textbox", editor)).toBeNull();
          await act(async () => fixture.changeAvailability("readable"));
          expect(screen.getByRole("textbox", editor)).toBeVisible();
          expect(!!screen.queryByRole("button", removeResource)).toBe(resourceStillAvailable);
        }

        await pickReference();
        await pickResource();
        if (remount) {
          await remountReader();
          expect(sends).toHaveLength(0);
        }
        await attachScreenshot();
        const textbox = screen.getByRole("textbox", editor);
        const send = screen.getByRole("button", { name: "Send" });
        fireEvent.change(textbox, { target: { value: "Draft A" } });
        expect(send).toBeEnabled();
        const scope = pendingScope("", "local");
        await act(async () => {
          fireEvent.click(send);
          await posted.promise;
        });
        expect(readPending(scope)).toHaveLength(1);
        expect(sends[0]).toMatchObject({
          text: "Draft A",
          historyReferences: [ref],
          resourceIds: [resource.id],
          attachmentIds: ["attachment-1"],
        });
        expect(sends[0]).not.toHaveProperty("resourceSelections");
        await act(async () =>
          unknownReply.resolve({
            status: 504,
            body: { error: "outcome_unknown", controlOutcome: "unknown" },
          }),
        );
        expect(screen.getByRole("region", { name: "History references" })).toBeVisible();
        expect(screen.getByRole("button", removeResource)).toBeVisible();
        expect(screen.getByRole("button", preview)).toBeVisible();
        expect(textbox).toBeEnabled();
        fireEvent.change(textbox, { target: { value: "Draft B" } });
        await pickReference();
        await pickResource();
        await attachScreenshot();
        expect(screen.getByRole("region", { name: "History references" })).toBeVisible();
        expect(screen.getByRole("button", removeResource)).toBeVisible();
        if (remount) {
          await remountReader();
          await attachScreenshot();
        }
        const { requestId } = sends[0]!;
        const settled = deferred<void>();
        const unsubscribe = subscribePending(() => {
          if (!readPending(scope).some((entry) => entry.requestId === requestId)) settled.resolve();
        });
        try {
          await act(async () => {
            settling = true;
            fixture.controlChanged();
            await receiptRequested.promise;
            receiptReply.resolve({
              status: 200,
              body: {
                found: true,
                requestId,
                sessionId: initial.sessionId,
                operation: "send",
                status: "accepted",
                ack: { accepted: true, requestId, sessionId: initial.sessionId },
              },
            });
            await settled.promise;
          });
        } finally {
          unsubscribe();
        }
        expect(readPending(scope)).toHaveLength(0);
        expect(screen.getByRole("textbox", editor)).toHaveValue("Draft B");
        expect(screen.getByRole("region", { name: "History references" })).toBeVisible();
        expect(screen.getByRole("button", removeResource)).toBeVisible();
        expect(screen.getByRole("button", preview)).toBeVisible();
        expect(sends).toHaveLength(1);
        if (remount) {
          // Once the directory confirms this ID is no longer available, the
          // recovered composer must no longer include it in a new request.
          resource.available = false;
          await remountReader(false);
          await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Send" }));
            await nextPosted.promise;
          });
          expect(sends).toHaveLength(2);
          expect(sends[1]).toMatchObject({ text: "Draft B" });
          expect(sends[1]).not.toHaveProperty("resourceIds");
        }
      },
    );

    it.each([undefined, false])(
      "does not release an old or unavailable Claude terminal handover (%s)",
      async (available) => {
        const release = vi.fn(async () => ({ status: 200, body: {} }));
        const { bridge } = await returnToTerminal(available, release);
        await waitFor(() =>
          expect(
            vi
              .mocked(bridge.request)
              .mock.calls.some(([path]) => path.startsWith("managed/capabilities?")),
          ).toBe(true),
        );
        if (available === undefined)
          expect(screen.queryByRole("button", { name: "交还终端" })).not.toBeInTheDocument();
        else {
          const button = await screen.findByRole("button", { name: "交还终端" });
          expect(button).toBeDisabled();
          fireEvent.click(button);
        }
        expect(release).not.toHaveBeenCalled();
      },
    );

    it("returns an idle adopted Claude session to its resumed terminal once with the live revision", async () => {
      let finish!: () => void;
      const waiting = new Promise<void>((resolve) => (finish = resolve));
      const release = vi.fn(async ({ sessionId, requestId }: ManagedActionBody) => {
        await waiting;
        return {
          status: 200,
          body: {
            sessionId,
            requestId,
            accepted: true,
            completed: true,
            controlOutcome: "accepted",
          },
        };
      });
      await returnToTerminal(true, release);
      const button = await screen.findByRole("button", { name: "交还终端" });
      expect(button).toBeEnabled();
      act(() => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      expect(button).toBeDisabled();
      expect(release).toHaveBeenCalledExactlyOnceWith({
        agent: "claude-code",
        sessionId: "claude-session",
        expectedRevision: 7,
        bootId: "boot",
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      });
      await act(async () => finish());
      expect(await screen.findByText("已交还终端")).toBeVisible();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it("offers terminal handback only while the connection panel is open", async () => {
      const release = vi.fn(async () => ({ status: 200, body: {} }));
      await returnToTerminal(true, release);
      const panel = screen.getByRole("dialog", { name: "连接终端" });
      expect(await within(panel).findByRole("button", { name: "交还终端" })).toBeVisible();
      fireEvent.click(within(panel).getByRole("button", { name: "关闭" }));
      expect(screen.queryByRole("button", { name: "交还终端" })).not.toBeInTheDocument();
      expect(release).not.toHaveBeenCalled();
    });

    it("automatically reconciles only the original receipt without a manual check button when return to terminal response is lost", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const release = vi.fn(async (_body: ManagedActionBody) => ({
          status: 504,
          body: { error: "outcome_unknown", controlOutcome: "unknown" },
        }));
        let correct = false;
        const receipt = vi.fn(async () => {
          const { sessionId, requestId, expectedRevision } = release.mock.calls[0]![0];
          return {
            status: 200,
            body: {
              found: true,
              requestId,
              sessionId,
              operation: "release",
              executionMode: "claude-managed",
              runtimeBootId: "runtime",
              expectedRevision: correct ? expectedRevision : 6,
              status: "accepted",
              completionObserved: false,
              ack: { accepted: true, completed: true, requestId, sessionId },
            },
          };
        });
        await returnToTerminal(true, release, receipt);
        fireEvent.click(await screen.findByRole("button", { name: "交还终端" }));

        // No manual check button; automatic receipt check runs for the original request ID.
        await waitFor(() => expect(receipt).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("交还结果未确认")).toBeVisible();
        expect(screen.queryByRole("button", { name: "核对交还结果" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "交还终端" })).not.toBeInTheDocument();
        expect(release).toHaveBeenCalledTimes(1);

        // Next automatic poll confirms the original request without re-sending release.
        correct = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
        expect(await screen.findByText("已交还终端")).toBeVisible();
        const path = `requests/${release.mock.calls[0]![0].requestId}`;
        expect(receipt.mock.calls).toEqual([[path], [path]]);
        expect(release).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps host-only idle reconciliation out of Slot B and leaves the composer enabled", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const unconfirmedReconciliation: NonNullable<Live["reconciliation"]> = {
          phase: "unconfirmed",
        };
        const initial: Live = {
          ...live(),
          status: "idle",
          sendEnabled: true,
          reconciliation: { phase: "reconciling" },
        };
        const { patch } = await open(initial, "zh-CN", false);

        // Controls stay enabled immediately and no Retry button appears on a cold-opened peer.
        const input = screen.getByRole("textbox");
        expect(input).toBeEnabled();
        fireEvent.change(input, { target: { value: "Peer can still type" } });
        expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

        // Host-only reconciliation has no identified outbound message.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(screen.queryByText("核对中")).not.toBeInTheDocument();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(150);
        });
        expect(screen.queryByText("核对中")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();

        // Host transitions idle reconciliation phase -> unconfirmed.
        act(() => {
          patch({
            status: "idle",
            sendEnabled: true,
            reconciliation: unconfirmedReconciliation,
          });
        });
        await act(async () => vi.advanceTimersByTimeAsync(301));
        expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
        expect(screen.queryByText("核对中")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();

        // Clearing the host phase does not change the independent composer.
        act(() => {
          patch({
            status: "idle",
            sendEnabled: true,
            reconciliation: null,
          });
        });
        await waitFor(() => expect(screen.queryByText("结果未确认")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [false, false],
      [false, true],
      [true, false],
    ])(
      "opens a requested terminal wizard only after matching ready state (leave before ready: %s, terminal owner: %s)",
      async (leaveBeforeReady, terminalOwner) => {
        const previousPlatform = document.documentElement.dataset.platform;
        document.documentElement.dataset.platform = "macos";
        try {
          vi.spyOn(window, "scrollTo").mockImplementation(() => {});
          sessionStorage.clear();
          const initial = terminalOwner
            ? {
                ...live(),
                executionLocation: "external" as const,
                reason: "claude-owner-busy",
                ownershipReason: "claude-owner-busy",
                sendEnabled: false,
              }
            : live();
          const { bridge, patch } = claudeBridge(initial);
          const original = vi.mocked(bridge.request).getMockImplementation()!;
          let releaseLive!: () => void;
          const pendingLive = new Promise<void>((resolve) => {
            releaseLive = resolve;
          });
          const originalSubscribe = vi.mocked(bridge.subscribe).getMockImplementation()!;
          vi.mocked(bridge.subscribe).mockImplementation(async (id, after) => {
            if (id === "claude-session") await pendingLive;
            return originalSubscribe(id, after);
          });
          vi.mocked(bridge.request).mockImplementation(async (path, body) => {
            const url = new URL(path, "http://local/");
            const operation = url.pathname.slice(1);
            const id = url.searchParams.get("sessionId");
            if (operation === "live" && id === "claude-session") await pendingLive;
            if (operation === "live" && id === "second-session")
              return { status: 200, body: { ...initial, sessionId: id } };
            if (operation === "managed/capabilities" && id === "second-session")
              return {
                status: 200,
                body: {
                  sessionId: id,
                  status: "idle",
                  executionMode: "claude-managed",
                  features: { send: { available: true } },
                },
              };
            const result = await original(path, body);
            if (operation === "catalog") {
              const catalog = result.body as { sessions: object[] };
              return {
                ...result,
                body: {
                  ...catalog,
                  sessions: [
                    ...catalog.sessions,
                    { ...catalog.sessions[0], id: "second-session", title: "Second session" },
                  ],
                },
              };
            }
            return result;
          });
          const consumed = vi.fn();
          const client = new WebClient(
            undefined,
            { type: "same-origin" },
            createDesktopConversationAdapter(() => bridge),
          );
          const props = {
            client,
            locale: "zh-CN" as const,
            onSessionChange: vi.fn(),
            onInitialPanelConsumed: consumed,
          };
          const view = render(
            <EmbeddedConversation {...props} sessionId="claude-session" initialPanel="terminal" />,
          );
          await waitFor(() =>
            expect(
              vi.mocked(bridge.request).mock.calls.some(([path]) => path.startsWith("live?")),
            ).toBe(true),
          );
          expect(screen.queryByRole("dialog", { name: "连接终端" })).toBeNull();
          expect(consumed).not.toHaveBeenCalled();
          if (leaveBeforeReady) {
            view.rerender(<EmbeddedConversation {...props} sessionId="second-session" />);
            await screen.findByText("Existing Claude history");
          }
          await act(async () => {
            releaseLive();
            await pendingLive;
          });
          if (leaveBeforeReady) {
            await waitFor(() =>
              expect(
                vi
                  .mocked(bridge.request)
                  .mock.calls.some(([path]) => path.includes("second-session")),
              ).toBe(true),
            );
            expect(screen.queryByRole("dialog", { name: "连接终端" })).toBeNull();
            expect(consumed).not.toHaveBeenCalled();
          } else {
            expect(await screen.findByRole("dialog", { name: "连接终端" })).toBeVisible();
            expect(consumed).toHaveBeenCalledTimes(1);
            fireEvent.click(screen.getByRole("button", { name: "关闭" }));
            patch({
              revision: 2,
              status: "running",
              executionLocation: "agentkib",
              sendEnabled: false,
            });
            await waitFor(() =>
              expect(screen.queryByRole("dialog", { name: "连接终端" })).toBeNull(),
            );
            expect(consumed).toHaveBeenCalledTimes(1);
          }
        } finally {
          if (previousPlatform === undefined) delete document.documentElement.dataset.platform;
          else document.documentElement.dataset.platform = previousPlatform;
        }
      },
    );

    it("does not consume a requested terminal wizard while the native outcome remains unknown", async () => {
      const previousPlatform = document.documentElement.dataset.platform;
      document.documentElement.dataset.platform = "macos";
      try {
        vi.spyOn(window, "scrollTo").mockImplementation(() => {});
        sessionStorage.clear();
        const { bridge, patch } = claudeBridge({
          ...live(),
          status: "outcome-unknown",
          sendEnabled: false,
          reason: "control-outcome-unconfirmed",
        });
        const consumed = vi.fn();
        render(
          <EmbeddedConversation
            client={
              new WebClient(
                undefined,
                { type: "same-origin" },
                createDesktopConversationAdapter(() => bridge),
              )
            }
            sessionId="claude-session"
            initialPanel="terminal"
            onInitialPanelConsumed={consumed}
            locale="zh-CN"
            onSessionChange={vi.fn()}
          />,
        );
        expect(await screen.findByRole("button", { name: "发送" })).toBeDisabled();
        expect(screen.queryByText(claudeConnectionCopy["zh-CN"].managedUnconfirmed)).toBeNull();
        expect(screen.queryByText(claudeConnectionCopy["zh-CN"].connectionUnconfirmed)).toBeNull();
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined),
        ).toEqual([]);
        expect(screen.queryByRole("dialog", { name: "连接终端" })).toBeNull();
        expect(consumed).not.toHaveBeenCalled();
        patch({ revision: 2, status: "idle", sendEnabled: true, reason: "" });
        expect(await screen.findByRole("dialog", { name: "连接终端" })).toBeVisible();
        expect(consumed).toHaveBeenCalledTimes(1);
      } finally {
        if (previousPlatform === undefined) delete document.documentElement.dataset.platform;
        else document.documentElement.dataset.platform = previousPlatform;
      }
    });

    it("keeps an original-terminal connection outside managed handoff with stale adoption capabilities", async () => {
      const { bridge } = await open(
        {
          ...live(),
          executionMode: "claude-follower",
          sendEnabled: false,
          reason: "handoff-required",
        },
        "zh-CN",
        true,
      );
      const draft = screen.getByRole("textbox", { name: "发送消息" });
      fireEvent.change(draft, { target: { value: "Keep original terminal draft" } });
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
      expect(draft).toHaveValue("Keep original terminal draft");
      expect(vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined)).toEqual(
        [],
      );
    });

    const toolbarStatus = () =>
      document.querySelector<HTMLElement>("[data-session-window-status-slot]")!;
    const toolbarTone = () =>
      toolbarStatus()
        .querySelector("[data-connection-tone]")
        ?.getAttribute("data-connection-tone") ??
      (toolbarStatus().querySelector("svg.motion-safe\\:animate-spin") ? "spinner" : "none");

    it.each([
      ["codex-managed", "awaiting-approval", "approval"],
      ["codex-managed", "waiting-input", "question"],
      ["claude-managed", "awaiting-approval", "approval"],
      ["claude-managed", "waiting-input", "question"],
      ["claude-follower", "awaiting-approval", "approval"],
      ["claude-follower", "waiting-input", "question"],
    ] as const)("marks %s %s without a details array", async (executionMode, status, label) => {
      const { patch } = await open(
        {
          ...live(),
          executionMode,
          executionLocation: executionMode === "claude-follower" ? "terminal" : "agentkib",
        },
        "en-US",
        false,
        (fixture) => fixture.setAgent(executionMode === "codex-managed" ? "codex" : "claude-code"),
      );
      await act(async () => {});
      expect(toolbarTone()).toBe("none");
      patch({ revision: 2, status: "running", turnId: "turn", sendEnabled: false });
      await waitFor(() => expect(toolbarTone()).toBe("spinner"));
      patch({ revision: 3, status });
      await waitFor(() => expect(toolbarTone()).toEqual("warning"));
      expect(
        within(toolbarStatus()).getByRole("button", { name: webLayoutCopy["en-US"][label] }),
      ).toBeVisible();
      patch({ revision: 4, status: "running" });
      await waitFor(() => expect(toolbarTone()).toBe("spinner"));
      patch({ revision: 5, status: "idle", sendEnabled: true });
      await waitFor(() => expect(toolbarStatus()).toBeEmptyDOMElement());
    });

    it("gives actionable waits priority over the current Codex compaction", async () => {
      const { patch } = await open(
        { ...live(), executionMode: "codex-managed", executionLocation: "agentkib" },
        "en-US",
        false,
        (fixture) => fixture.setAgent("codex"),
      );
      await act(async () => {});
      patch({ revision: 2, activity: "compacting" });
      await waitFor(() => expect(toolbarTone()).toBe("spinner"));
      patch({
        revision: 3,
        turnId: "turn",
        approvals: [
          {
            requestId: "approve",
            turnId: "turn",
            method: "item/commandExecution/requestApproval",
            availableDecisions: ["allow", "deny"],
            supported: true,
          },
        ],
      });
      await waitFor(() => expect(toolbarTone()).toBe("warning"));
      expect(
        within(toolbarStatus()).getByRole("button", { name: webLayoutCopy["en-US"].approval }),
      ).toBeVisible();
      patch({
        revision: 4,
        questions: [
          {
            requestId: "question",
            turnId: "turn",
            supported: true,
            questions: [
              {
                id: "question",
                question: "Which fixture option?",
                options: [{ label: "Option A" }],
                multiSelect: false,
                allowCustom: false,
              },
            ],
          },
        ],
      });
      await waitFor(() =>
        expect(
          within(toolbarStatus()).getByRole("button", { name: webLayoutCopy["en-US"].question }),
        ).toBeVisible(),
      );
      patch({ revision: 5, approvals: [], questions: [] });
      await waitFor(() => expect(toolbarTone()).toBe("spinner"));
      patch({ revision: 6, activity: null });
      await waitFor(() => expect(toolbarStatus()).toBeEmptyDOMElement());
    });

    it.each([240, 300])("keeps the first capability read quiet for %s ms", async (duration) => {
      vi.useFakeTimers();
      const capabilities = deferred<void>();
      const capabilityRead = vi.fn();
      await act(async () => {
        mountClaude({ ...live(), executionLocation: "agentkib" }, "en-US", false, ({ bridge }) => {
          const request = vi.mocked(bridge.request);
          const original = request.getMockImplementation()!;
          request.mockImplementation(async (path, body) => {
            if (path.startsWith("managed/capabilities?")) {
              capabilityRead();
              await capabilities.promise;
            }
            return original(path, body);
          });
        });
      });
      expect(capabilityRead).toHaveBeenCalled();
      expect(screen.getByText("Existing Claude history")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(duration === 300 ? 299 : duration));
      expect(toolbarTone()).toBe("none");
      if (duration === 300) {
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(toolbarTone()).toBe("spinner");
        const loading = within(toolbarStatus()).getByRole("button", {
          name: webLayoutCopy["en-US"].verifying,
        });
        expect(loading.querySelector("svg")).toHaveClass("text-muted-foreground");
      }
      await act(async () => capabilities.resolve());
      expect(toolbarStatus()).toBeEmptyDOMElement();
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(toolbarStatus()).toBeEmptyDOMElement();
    });

    it.each([200, 503])(
      "shows confirmed external ownership before the first capability response (%s)",
      async (status) => {
        vi.useFakeTimers();
        const capabilities = deferred<void>();
        const capabilityRead = vi.fn();
        const ownerBusy = {
          ...live(),
          executionLocation: "external",
          ownershipReason: "claude-owner-busy",
          reason: "claude-owner-busy",
          sendEnabled: false,
          stopEnabled: false,
        } satisfies Live;
        const label = sessionContinuationCopy("en-US").busy("Claude Code");
        function expectOwnerWarning(at: number) {
          expect(toolbarTone(), `busy-${at}`).toBe("warning");
          const mark = within(toolbarStatus()).getByRole("button", { name: label });
          const dot = mark.querySelector("[data-connection-tone]");
          expect(dot).toHaveClass("bg-warning");
          expect(dot).not.toHaveClass("motion-safe:animate-pulse");
        }

        const { patch } = mountClaude(ownerBusy, "en-US", false, ({ bridge }) => {
          const request = vi.mocked(bridge.request);
          const original = request.getMockImplementation()!;
          request.mockImplementation(async (path, body) => {
            if (path.startsWith("managed/capabilities?")) {
              capabilityRead();
              await capabilities.promise;
              if (status === 503) return { status, body: { error: "runtime_unavailable" } };
            }
            return original(path, body);
          });
        });
        await act(async () => {});
        expect(capabilityRead).toHaveBeenCalled();
        expect(screen.getByText("Existing Claude history")).toBeVisible();
        const initialTone = toolbarTone();
        const initialLabel =
          within(toolbarStatus()).queryByRole("button", { name: label }) !== null;
        await act(async () => vi.advanceTimersByTimeAsync(1_500));
        expectOwnerWarning(1_500);
        expect(initialTone, "busy-0").toBe("warning");
        expect(initialLabel, "busy-0 label").toBe(true);
        await act(async () => capabilities.resolve());
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expectOwnerWarning(3_500);
        patch({
          revision: 2,
          executionLocation: null,
          ownershipReason: null,
          reason: "",
          sendEnabled: true,
        });
        expect(within(toolbarStatus()).queryByRole("button", { name: label })).toBeNull();
      },
    );

    it.each(["both", "top-only", "send-only", "next-503", "old-in-flight", "instant"] as const)(
      "withdraws external occupancy when the same-revision live snapshot releases it (%s)",
      async (scenario) => {
        vi.useFakeTimers();
        const previous = deferred<void>();
        const next = deferred<void>();
        const oldRead = vi.fn();
        const newRead = vi.fn();
        const free = {
          ...live(),
          revision: 0,
          runtimeBootId: "runtime",
          executionLocation: null,
          ownershipReason: null,
          sendEnabled: true,
          stopEnabled: false,
        } satisfies Live;
        const occupied = {
          ...free,
          executionLocation: "external",
          ownershipReason: "claude-owner-busy",
          reason: "claude-owner-busy",
          sendEnabled: false,
        } satisfies Live;
        const label = sessionContinuationCopy("en-US").busy("Claude Code");
        const badge = () => within(toolbarStatus()).queryByRole("button", { name: label });
        let released = false;
        const { snapshot } = mountClaude(occupied, "en-US", false, ({ bridge }) => {
          const request = vi.mocked(bridge.request);
          const original = request.getMockImplementation()!;
          request.mockImplementation(async (path, body) => {
            if (path.split("?")[0] === "live")
              return { status: 200, body: released ? free : occupied };
            if (!path.startsWith("managed/capabilities?")) return original(path, body);
            const isNew = released;
            if (isNew) {
              newRead();
              await next.promise;
              if (scenario === "next-503")
                return { status: 503, body: { error: "runtime_unavailable" } };
            } else {
              oldRead();
              await previous.promise;
            }
            return {
              status: 200,
              body: {
                sessionId: free.sessionId,
                executionMode: free.executionMode,
                status: free.status,
                ...(!isNew && scenario !== "send-only" && { reason: occupied.reason }),
                features: {
                  send: {
                    available: isNew,
                    ...(!isNew && scenario !== "top-only" && { reason: occupied.reason }),
                  },
                },
              },
            };
          });
        });
        await act(async () => {});
        expect(oldRead).toHaveBeenCalled();
        if (scenario !== "old-in-flight") await act(async () => previous.resolve());
        expect(badge()).toBeVisible();
        expect(toolbarTone()).toBe("warning");
        if (scenario === "instant") next.resolve();

        released = true;
        snapshot(free);
        const markerAfterRelease = { tone: toolbarTone(), occupied: badge() !== null };
        await act(async () => {});
        expect(newRead).toHaveBeenCalled();
        if (scenario === "old-in-flight") await act(async () => previous.resolve());
        await act(async () => vi.advanceTimersByTimeAsync(1_500));
        expect(toolbarTone(), "released+1500ms").not.toBe("warning");
        expect(badge()).toBeNull();
        if (scenario !== "instant") {
          expect(markerAfterRelease.occupied).toBe(false);
          expect(markerAfterRelease.tone).not.toBe("warning");
        }
        await act(async () => next.resolve());
        expect(toolbarTone()).not.toBe("warning");
        expect(badge()).toBeNull();
        if (scenario !== "next-503") expect(toolbarStatus()).toBeEmptyDOMElement();

        if (scenario === "both") {
          released = false;
          snapshot(occupied);
          expect(badge()).toBeVisible();
          expect(toolbarTone()).toBe("warning");
        }
      },
    );

    it("connects the original Claude session without handoff and retains the draft after disconnect", async () => {
      const { bridge, patch } = await open({
        ...live(),
        executionMode: "claude-follower",
        connectionGeneration: "lease-a",
      });
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
      const draft = screen.getByRole("textbox", { name: "发送消息" });
      fireEvent.change(draft, { target: { value: "保留原终端草稿" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
      expect(document.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();
      patch({
        revision: 2,
        status: "unsupported",
        sendEnabled: false,
        stopEnabled: false,
        reason: "claude-bridge-disconnected",
        executionLocation: null,
        connectionGeneration: "revoked-a",
        approvals: [],
        questions: [],
        streamText: "",
      });
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument(),
      );
      const copy = claudeConnectionCopy["zh-CN"];
      const dot = await screen.findByRole("button", { name: copy.lostTitle });
      expect(dot.closest("[data-session-window-status-slot]")).not.toBeNull();
      expect(dot.querySelector('[data-connection-tone="warning"]')).toHaveClass("bg-warning");
      expect(screen.queryByText(copy.lostTitle)).toBeNull();
      expect(screen.queryByText(copy.lost)).toBeNull();
      dot.focus();
      await userEvent.setup().keyboard("{Enter}");
      const details = await screen.findByRole("dialog", { name: copy.lostTitle });
      expect(within(details).getByText(copy.lost)).toBeVisible();
      patch({
        revision: 3,
        status: "idle",
        executionMode: "claude-managed",
        executionLocation: null,
        reason: "",
        sendEnabled: true,
      });
      await waitFor(() =>
        expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("保留原终端草稿"),
      );
      expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
      expect(
        vi
          .mocked(bridge.request)
          .mock.calls.filter(
            ([path, body]) =>
              body !== undefined && ["send", "managed/adopt", "managed/create"].includes(path),
          ),
      ).toEqual([]);
    });

    it("keeps the transport disconnect and reconnect action in the toolbar dot", async () => {
      const locale = "en-US";
      const words = conversationWords(locale);
      const { bridge, disconnect } = await open(
        {
          ...live(),
          executionMode: "claude-follower",
          connectionGeneration: "lease-a",
        },
        locale,
      );
      const send = screen.getByRole("button", { name: words.send });
      const draft = screen.getByRole("textbox", { name: words.message });
      fireEvent.change(draft, { target: { value: "Keep my draft through reconnect" } });
      await waitFor(() => expect(send).toBeEnabled());
      const request = vi.mocked(bridge.request);
      const original = request.getMockImplementation()!;
      const subscribe = vi.mocked(bridge.subscribe);
      const originalSubscribe = subscribe.getMockImplementation()!;
      let unavailable = true;
      request.mockClear();
      request.mockImplementation(async (path, body) =>
        unavailable
          ? { status: 503, body: { error: "runtime_unavailable" } }
          : original(path, body),
      );
      subscribe.mockImplementation(async (...args) => {
        if (unavailable) throw new Error("runtime unavailable");
        return originalSubscribe(...args);
      });

      disconnect();
      const offline = webLayoutCopy[locale].offline;
      const dot = await screen.findByRole("button", { name: offline });
      await waitFor(() => expect(request).toHaveBeenCalledWith("access", undefined));
      expect(dot.closest("[data-session-window-status-slot]")).not.toBeNull();
      expect(dot.querySelector('[data-connection-tone="error"]')).toHaveClass(
        "bg-destructive-icon",
      );
      expect(screen.queryByText(offline)).toBeNull();
      expect(screen.queryByText(words.error)).toBeNull();
      expect(screen.queryByRole("button", { name: words.retry })).toBeNull();
      expect(send).toBeDisabled();
      expect(draft).toHaveValue("Keep my draft through reconnect");

      await userEvent.setup().hover(dot);
      const popup = await screen.findByRole("dialog", { name: offline });
      expect(within(popup).getByText(offline)).toBeVisible();
      expect(screen.getAllByText(offline)).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: words.retry })).toHaveLength(1);
      request.mockClear();
      await act(async () => {
        fireEvent.click(within(popup).getByRole("button", { name: words.retry }));
      });
      expect(request).toHaveBeenCalledWith("access", undefined);
      const terminalNote = claudeConnectionCopy[locale].hostDisconnectedInfo;
      expect(within(popup).getByText(terminalNote)).toBeVisible();
      expect(screen.getAllByText(terminalNote)).toHaveLength(1);
      expect(screen.queryByText(words.error)).not.toBeInTheDocument();
      expect(screen.getAllByText(offline)).toHaveLength(1);
      request.mockClear();
      unavailable = false;
      fireEvent.click(within(popup).getByRole("button", { name: words.retry }));
      await waitFor(() => {
        expect(send).toBeEnabled();
        expect(document.querySelector("[data-session-window-status-slot]")).toBeEmptyDOMElement();
      });
      expect(
        request.mock.calls.some(([path]) => path.startsWith("live?sessionId=claude-session")),
      ).toBe(true);
      expect(screen.queryByText(offline)).toBeNull();
      expect(draft).toHaveValue("Keep my draft through reconnect");
    });

    it("keeps an editable draft while following a terminal that cannot take messages", async () => {
      const { bridge } = await open({
        ...live(),
        executionMode: "claude-follower",
        connectionGeneration: "lease-a",
        sendEnabled: false,
        terminalSend: false,
        reason: "claude-follower-send-unverified",
      });
      expect(
        screen.queryByText(sessionContinuationCopy("zh-CN").terminalWatch),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(claudeConnectionCopy["zh-CN"].sendUnverified)).toBeNull();
      const editor = screen.getByRole("textbox", { name: "发送消息" });
      expect(editor).toBeEnabled();
      fireEvent.change(editor, { target: { value: "Keep terminal draft" } });
      expect(editor).toHaveValue("Keep terminal draft");
      const send = screen.getByRole("button", { name: "发送" });
      expect(send).toBeDisabled();
      fireEvent.click(send);
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
      expect(vi.mocked(bridge.request).mock.calls.filter(([path]) => path === "send")).toHaveLength(
        0,
      );
    });

    it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
      "shows authenticated reconnect failures in the status popup in %s without enabling terminal controls",
      async (locale) => {
        const reason = "bridge-cli-too-old";
        const { bridge, patch } = await open(
          {
            ...live(),
            executionMode: "claude-follower",
            executionLocation: null,
            status: "unsupported",
            sendEnabled: false,
            stopEnabled: false,
            terminalSend: false,
            reason,
            bridgeConnectionFailure: { reason, cliVersion: "2.1.300" },
          },
          locale,
        );
        const title = claudeConnectionCopy[locale].lostTitle;
        const dot = await screen.findByRole("button", { name: title });
        await userEvent.setup().click(dot);
        const details = await screen.findByRole("dialog", { name: title });
        for (const failureReason of [
          reason,
          "bridge-cli-unsupported",
          "bridge-capabilities-missing",
          "bridge-plugin-update-required",
        ]) {
          const failure = { reason: failureReason, cliVersion: "2.1.300" };
          patch({ reason: failureReason, bridgeConnectionFailure: failure });
          const text = claudeConnectionReason(locale, failureReason, "desktop", failure)!;
          expect(await within(details).findByText(text)).toBeVisible();
          expect(screen.getAllByText(text)).toHaveLength(1);
          expect(screen.queryByRole("textbox")).toBeNull();
          patch({ bridgeConnectionFailure: null });
          await waitFor(() => expect(screen.queryByText(text)).toBeNull());
          patch({ reason: "claude-bridge-disconnected" });
        }
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([path]) => ["send", "stop"].includes(path)),
        ).toHaveLength(0);
      },
    );

    it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
      "keeps unverified native version details out of the session page in %s without enabling controls",
      async (locale) => {
        const { bridge, patch } = await open(
          {
            ...live(),
            executionMode: "claude-follower",
            connectionGeneration: "lease-a",
            sendEnabled: false,
            terminalSend: false,
            reason: "claude-follower-send-unverified",
            bridgeCompatibility: { cliVersion: "2.1.307", status: "unverified" },
          },
          locale,
        );
        // No version note anywhere on the session page.
        expect(
          screen.queryByText(sessionContinuationCopy(locale).terminalWatch),
        ).not.toBeInTheDocument();
        expect(screen.queryByText(/2\.1\.307/)).toBeNull();
        expect(document.querySelector("[data-terminal-compatibility]")).toBeNull();
        expect(
          screen.getByPlaceholderText(sessionContinuationCopy(locale).placeholder),
        ).toBeEnabled();
        expect(screen.getByRole("button", { name: conversationWords(locale).send })).toBeDisabled();
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([path]) => path === "send"),
        ).toHaveLength(0);
        patch({ bridgeCompatibility: null });
        await waitFor(() => expect(screen.queryByText(/2\.1\.307/)).toBeNull());
        patch({ bridgeCompatibility: { cliVersion: "2.1.301", status: "verified" } });
        await waitFor(() => expect(screen.queryByText(/2\.1\.30[17]/)).toBeNull());
        patch({
          executionMode: "claude-managed",
          bridgeCompatibility: { cliVersion: "2.1.307", status: "unverified" },
        });
        expect(screen.queryByText(/2\.1\.307/)).toBeNull();
      },
    );

    it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
      "shows unconfirmed native turn state in %s without handoff",
      async (locale) => {
        const { bridge } = await open(
          {
            ...live(),
            executionMode: "claude-follower",
            status: "running",
            sendEnabled: false,
            stopEnabled: false,
            reason: "claude-follower-turn-unconfirmed",
          },
          locale,
        );
        expect(await screen.findByText(claudeConnectionCopy[locale].turnUnconfirmed)).toBeVisible();
        expect(
          vi
            .mocked(bridge.request)
            .mock.calls.filter(([path]) => ["send", "stop", "managed/adopt"].includes(path)),
        ).toHaveLength(0);
      },
    );

    it("explains follower approvals in the original terminal without offering a local decision", async () => {
      await open({
        ...live(),
        executionMode: "claude-follower",
        connectionGeneration: "lease-a",
        status: "awaiting-approval",
        sendEnabled: false,
        reason: "claude-terminal-approval",
      });
      expect(await screen.findByText(claudeConnectionCopy["zh-CN"].approval)).toBeVisible();
      expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "交给 AgentKib" })).not.toBeInTheDocument();
    });

    it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
      "keeps a normal background end silent in %s",
      async (locale) => {
        const copy = sessionContinuationCopy(locale);
        const { bridge, patch } = await open({ ...live(), executionLocation: "agentkib" }, locale);
        const editor = screen.getByPlaceholderText(copy.placeholder);
        fireEvent.change(editor, { target: { value: "Keep this draft" } });
        const send = await screen.findByRole("button", { name: conversationWords(locale).send });
        expect(send).toBeEnabled();
        const status = document.querySelector("[data-session-window-status-slot]");
        expect(status).toBeEmptyDOMElement();
        await act(async () => {
          patch({ revision: 2, executionLocation: null, continuationNotice: "background-ended" });
        });
        expect(status).toBeEmptyDOMElement();
        expect(screen.queryByText(copy.backgroundEnded)).not.toBeInTheDocument();
        expect(send).toBeEnabled();
        expect(editor).toHaveValue("Keep this draft");
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined),
        ).toEqual([]);
      },
    );
    it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
      "shows one conflict notice and restores the preserved draft when its owner leaves in %s",
      async (locale) => {
        const copy = sessionContinuationCopy(locale);
        const { bridge, patch } = await open({ ...live(), executionLocation: "agentkib" }, locale);
        const editor = screen.getByPlaceholderText(copy.placeholder);
        fireEvent.change(editor, { target: { value: "Keep conflict draft" } });
        patch({
          revision: 2,
          sendEnabled: false,
          executionLocation: "external",
          ownershipReason: "owner-opened-elsewhere",
          reason: "owner-opened-elsewhere",
          continuationNotice: "owner-opened-elsewhere",
        });
        await waitFor(() => expect(screen.getAllByText(copy.ownerOpenedElsewhere)).toHaveLength(1));
        expect(screen.getByPlaceholderText(copy.placeholder)).toBe(editor);
        expect(editor).toBeEnabled();
        expect(editor).toHaveValue("Keep conflict draft");
        const send = screen.getByRole("button", { name: conversationWords(locale).send });
        expect(send).toBeDisabled();
        expect(screen.queryByText(/请选择：|請選擇：|choose:|操作を選んでください/)).toBeNull();
        fireEvent.change(editor, { target: { value: "Edited conflict draft" } });
        fireEvent.click(send);
        fireEvent.keyDown(editor, { key: "Enter" });
        patch({
          revision: 3,
          sendEnabled: true,
          executionLocation: null,
          ownershipReason: null,
          reason: "",
        });
        await waitFor(() => expect(send).toBeEnabled());
        expect(screen.getByPlaceholderText(copy.placeholder)).toBe(editor);
        expect(editor).toHaveValue("Edited conflict draft");
        expect(screen.queryByText(/请选择：|請選擇：|choose:|操作を選んでください/)).toBeNull();
        expect(
          vi.mocked(bridge.request).mock.calls.filter(([, body]) => body !== undefined),
        ).toEqual([]);
      },
    );

    const forbiddenNotice =
      /auto[:：]|dontAsk[:：]|don't-ask|分类器审批|分類器審批|分類器核准|classifier approves|不弹出审批|不彈出審批|不彈出核准|no approval prompts|权限模式未确认|權限模式未確認|Mode unconfirmed|権限モード未確認|権限チェックを省略/i;

    function expectNoPermissionNotice() {
      for (const status of screen.queryAllByRole("status")) {
        expect(status.textContent ?? "").not.toMatch(forbiddenNotice);
        expect(status.textContent ?? "").not.toContain("跳过权限检查");
        expect(status.textContent ?? "").not.toContain("略過權限檢查");
        expect(status.textContent ?? "").not.toContain("Permission checks bypassed");
      }
      expect(screen.queryByText(forbiddenNotice)).toBeNull();
    }

    it.each([
      ["zh-CN", "auto", { mode: "auto" }],
      ["en-US", "dontAsk", { mode: "dontAsk" }],
      ["zh-Hant", "bypassPermissions", { mode: "bypassPermissions" }],
      ["ja-JP", "possiblyAuto", { mode: null, possiblyAuto: true }],
      ["zh-CN", "default", { mode: "default" }],
      ["zh-CN", "an unknown mode without a hint", { mode: null }],
      ["zh-CN", "no permission field", undefined],
    ] as const)(
      "shows no permission notice bar above the desktop composer for %s %s",
      async (locale, _label, permission) => {
        await open(live(permission), locale);
        await act(async () => {});
        expectNoPermissionNotice();
      },
    );

    it("keeps the composer free of permission notice bars across live permission patches", async () => {
      const fixture = await open(live({ mode: null, possiblyAuto: true }), "en-US");
      await act(async () => {});
      expectNoPermissionNotice();
      fixture.patch({ revision: 2, permission: { mode: "auto" } });
      await act(async () => {});
      expectNoPermissionNotice();
      fixture.patch({ revision: 3, permission: { mode: "bypassPermissions" } });
      await act(async () => {});
      expectNoPermissionNotice();
      fixture.patch({ revision: 4, permission: { mode: "auto", previous: true } });
      await act(async () => {});
      expectNoPermissionNotice();
      fixture.patch({ revision: 5, permission: { mode: null } });
      await act(async () => {});
      expectNoPermissionNotice();
    });
  });
});
