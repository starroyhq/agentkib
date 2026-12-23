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
import { StrictMode, useState } from "react";
import {
  ApiError,
  decodeApiError,
  WebClient,
  type Approval,
  type ConversationCatalog,
  type ConversationClientBridge,
  type ConversationEvent,
  type ConversationEventPage,
  type ConversationSessionSummary,
  type Live,
  type SessionStreamHandlers,
  type HistorySearchStatus,
  type ResolvedHistoryReference,
} from "@agentkib/web-client";
import { useQueueReadBoundary } from "../../../packages/session-ui/src/conversation/sessions/queue-read-access";
import {
  bindQueueAction,
  queueWriteGrant,
} from "../../../packages/session-ui/src/conversation/sessions/queue-write-grant";
import { EmbeddedConversation } from "@/features/conversation/web-embedded-conversation";
import { agentName } from "@agentkib/agent-identity";
import { dictionaries } from "@/features/conversation/i18n";
import { TestSseConnection } from "@/sse-test-fixture";
import { useSessionController } from "@/features/conversation/web-session-controller";
import { render as renderReader } from "@/features/conversation/web-reader-test-utils";
import {
  HistoryCoverageStatus,
  SessionDetail,
  UserTodoHome,
  UserTodoProvider,
  pendingScope,
  readPending,
  rememberPending,
  subscribePending,
  catalogCopy,
  webLayoutCopy,
} from "@agentkib/session-ui";
import {
  publishSessionInvalidation,
  subscribeSessionInvalidation,
} from "@agentkib/conversation-state";

afterEach(cleanup);
beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});
function fixture(lan = false, initialLive: Partial<Live> = {}) {
  const host = { bootId: "boot", deviceId: "local" };
  const sessions: ConversationSessionSummary[] = ["first", "second"].map((id) => ({
    id,
    workspace_id: "workspace",
    agent: "claude-code",
    availability: "readable",
    archived: false,
    sidechain: false,
  }));
  const streams = new Map<string, SessionStreamHandlers>();
  const live = (id: string) => ({
    sessionId: id,
    status: "idle",
    revision: 1,
    sendEnabled: true,
    approvals: [],
    questions: [],
    ...initialLive,
  });
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string) {
      const operation = path.split("?")[0];
      const id = new URLSearchParams(path.split("?")[1]).get("sessionId") ?? "";
      if (operation === "info")
        return {
          protocolVersion: 1,
          conversationProtocolVersion: 2,
          transport: "lan",
          capabilities: { read: true, send: true, approve: true },
        } as Result;
      const result =
        operation === "access"
          ? {
              protocolVersion: 2,
              status: "approved",
              csrfToken: "local",
              ...(lan ? { bearerToken: "isolated-test-token" } : {}),
              bootId: host.bootId,
              experimentalEnabled: true,
              device: {
                id: host.deviceId,
                name: "Desktop",
                send: true,
                approve: true,
                manage: true,
              },
            }
          : operation === "catalog"
            ? { indexEnabled: true, sessions: sessions.map((session) => ({ ...session })) }
            : operation === "events"
              ? {
                  events: [
                    {
                      id: `${id}-history`,
                      kind: "agent-message",
                      content: `${id} history`,
                      attachment_count: 0,
                      truncated: false,
                    },
                  ],
                  warnings: [],
                }
              : operation === "live"
                ? live(id)
                : operation === "managed/options"
                  ? {
                      available: true,
                      workspaces: [{ id: "workspace", name: "Project" }],
                      models: [],
                    }
                  : operation === "managed/capabilities"
                    ? {
                        sessionId: id,
                        executionMode: "codex-managed",
                        status: "idle",
                        features: { archive: { available: true } },
                      }
                    : operation === "codex/queue"
                      ? { sessionId: id, data: [] }
                      : operation === "managed/action"
                        ? { accepted: true }
                        : { available: false };
      return result as Result;
    },
    stream(id, handlers) {
      streams.set(id, handlers);
      let closed = false;
      queueMicrotask(() => {
        if (closed) return;
        handlers.open();
        if (id)
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: id,
              sessionId: id,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor",
              type: "snapshot",
              payload: { live: live(id) },
            }),
          );
      });
      return () => {
        closed = true;
      };
    },
    uploadAttachment: vi.fn(),
  };
  return {
    host,
    sessions,
    streams,
    bridge,
    client: new WebClient(
      undefined,
      lan ? { type: "lan-http", origin: "http://192.168.1.2:1421" } : { type: "same-origin" },
      bridge,
    ),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function holdCatalogAdmission(client: WebClient) {
  const nativeRead = client.catalog.bind(client);
  let held = true;
  const catalog = vi
    .spyOn(client, "catalog")
    .mockImplementation((...args) =>
      held
        ? Promise.reject(new ApiError(409, "operation_busy", "not-dispatched"))
        : nativeRead(...args),
    );
  return {
    catalog,
    release: () => {
      held = false;
    },
  };
}

function emitSession(stream: SessionStreamHandlers, seq: number, type: string, payload: unknown) {
  act(() =>
    stream.event(
      "session-event",
      JSON.stringify({
        protocolVersion: 2,
        subscriptionId: "first",
        sessionId: "first",
        runtimeBootId: "runtime",
        epoch: "epoch",
        seq,
        cursor: `recovery-${seq}`,
        type,
        payload,
      }),
    ),
  );
}

describe("active control receipt ownership", () => {
  it.each([
    ["codex", "settings"],
    ["claude-code", "settings"],
    ["deepseek-harness", "settings"],
    ["devin", "settings"],
    ["claude-code", "open-model-picker"],
  ] as const)(
    "settles %s %s without marking the active request unknown or reloading the chat",
    async (agent, action) => {
      const { bridge, client, sessions, streams } = fixture();
      sessions[0].agent = agent;
      const pending = deferred<unknown>();
      const request = client.request.bind(client);
      const path = "managed/action";
      const sending = vi
        .spyOn(client, "request")
        .mockImplementation((route, body, signal) =>
          route === path ? pending.promise : request(route, body, signal),
        );
      vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
        sessionId,
        executionMode: action === "open-model-picker" ? "claude-follower" : "codex-managed",
        status: "idle",
        features: { [action]: { available: true } },
      }));
      const receipt = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: false,
        requestId,
      }));
      const catalog = vi.spyOn(client, "catalog");
      const events = vi.spyOn(client, "events");
      const subscribe = vi.spyOn(bridge, "stream");
      const live = vi.spyOn(client, "live");
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() =>
        expect(view.result.current.capabilities?.features[action]?.available).toBe(true),
      );
      expect(view.result.current.controlReady).toBe(true);
      const loadedPage = view.result.current.page;
      catalog.mockClear();
      events.mockClear();
      subscribe.mockClear();
      let control!: ReturnType<typeof view.result.current.runSessionAction>;
      act(() => {
        control = view.result.current.runSessionAction(
          action,
          action === "settings" ? { model: "test-model" } : {},
        );
      });
      await waitFor(() => expect(sending.mock.calls.some(([route]) => route === path)).toBe(true));
      const scope = pendingScope("", "local");
      const [own] = readPending(scope);
      await act(async () =>
        streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
      );
      expect(receipt).not.toHaveBeenCalledWith(own.requestId);
      expect(view.result.current.notice).toBeUndefined();
      expect(view.result.current.settingsNotice).toMatchObject({
        target: "model",
        status: "writing",
      });
      expect(view.result.current.controlReady).toBe(true);
      expect(view.result.current.canSend).toBe(false);
      live.mockResolvedValueOnce({ ...view.result.current.live!, revision: 2 });
      await act(async () => {
        pending.resolve({ accepted: true, requestId: own.requestId, sessionId: "first" });
        await control;
      });
      expect(readPending(scope)).toEqual([]);
      expect(view.result.current.notice).toBeUndefined();
      expect(view.result.current.settingsNotice).toBeUndefined();
      expect(view.result.current.live?.revision).toBe(2);
      expect(view.result.current.controlReady).toBe(true);
      expect(view.result.current.page).toBe(loadedPage);
      expect(events).not.toHaveBeenCalled();
      expect(catalog).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect(sending.mock.calls.filter(([route]) => route === path)).toHaveLength(1);
    },
  );

  it.each(["accepted", "not-dispatched", "wrong-revision", "missing-ack"] as const)(
    "checks the exact settings receipt after a lost response (%s)",
    async (status) => {
      const { client, sessions } = fixture();
      sessions[0].agent = "codex";
      vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
        sessionId,
        executionMode: "codex-managed",
        status: "idle",
        features: { settings: { available: true } },
      }));
      const write = vi.spyOn(client, "sessionAction").mockRejectedValue(new Error("response lost"));
      const unconfirmed = status === "wrong-revision" || status === "missing-ack";
      const receipt = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "settings",
        expectedRevision: status === "wrong-revision" ? 0 : 1,
        status: status === "not-dispatched" ? status : "accepted",
        ack:
          status === "missing-ack"
            ? undefined
            : {
                accepted: status !== "not-dispatched",
                requestId,
                sessionId: "first",
              },
        completionObserved: false,
      }));
      const events = vi.spyOn(client, "events");
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() =>
        expect(view.result.current.capabilities?.features.settings?.available).toBe(true),
      );
      events.mockClear();
      await act(async () =>
        view.result.current.runSessionAction(
          "settings",
          status === "not-dispatched" ? { policyId: "read-only" } : { model: "test-model" },
        ),
      );
      const own = write.mock.calls[0][1];
      expect(receipt).toHaveBeenCalledWith(own.requestId);
      expect(receipt.mock.calls.every(([requestId]) => requestId === own.requestId)).toBe(true);
      expect(write).toHaveBeenCalledExactlyOnceWith("settings", own, "codex");
      expect(events).not.toHaveBeenCalled();
      expect(view.result.current.notice).toBeUndefined();
      if (unconfirmed || status === "not-dispatched")
        expect(view.result.current.settingsNotice).toMatchObject({
          target: unconfirmed ? "model" : "permissions",
          status: unconfirmed ? "uncertain" : "notDispatched",
        });
      else expect(view.result.current.settingsNotice).toBeUndefined();
      expect(view.result.current.controlReady).toBe(true);
      expect(view.result.current.blocksOutcome("settings")).toBe(false);
      expect(readPending(pendingScope("", "local")).map((entry) => entry.requestId)).toEqual(
        unconfirmed ? [own.requestId] : [],
      );
      if (unconfirmed) {
        const live = vi.spyOn(client, "live").mockResolvedValueOnce({
          ...view.result.current.live!,
          revision: 2,
        });
        const invalidation = vi.fn();
        const unsubscribe = subscribeSessionInvalidation(client, invalidation);
        expect(view.result.current.canSend).toBe(true);
        receipt.mockResolvedValue({
          found: true,
          requestId: own.requestId,
          sessionId: "first",
          operation: "settings",
          expectedRevision: 1,
          status: "accepted",
          ack: { accepted: true, requestId: own.requestId, sessionId: "first" },
          completionObserved: true,
        });
        await act(async () => publishSessionInvalidation(client, "first", ["receipts"]));
        unsubscribe();
        await waitFor(() => expect(view.result.current.settingsNotice).toBeUndefined());
        expect(live).toHaveBeenCalledExactlyOnceWith("first");
        expect(view.result.current.live?.revision).toBe(2);
        expect(invalidation).toHaveBeenCalledWith("first", ["settings"]);
        expect(view.result.current.controlReady).toBe(true);
        expect(readPending(pendingScope("", "local"))).toEqual([]);
        expect(events).not.toHaveBeenCalled();
        expect(write).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("rechecks the original settings receipt when its change event precedes a lost response", async () => {
    const { client, sessions, streams } = fixture();
    sessions[0].agent = "codex";
    vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "codex-managed",
      status: "idle",
      features: { settings: { available: true } },
    }));
    const pending = deferred<never>();
    const write = vi.spyOn(client, "sessionAction").mockReturnValue(pending.promise);
    const receipt = vi.spyOn(client, "receipt");
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() =>
      expect(view.result.current.capabilities?.features.settings?.available).toBe(true),
    );
    const initial = view.result.current.live!;
    const live = vi.spyOn(client, "live").mockResolvedValue(initial);
    const events = vi.spyOn(client, "events");
    let control!: ReturnType<typeof view.result.current.runSessionAction>;
    act(() => {
      control = view.result.current.runSessionAction("settings", { model: "test-model" });
    });
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    const { requestId } = write.mock.calls[0][1];
    const scope = pendingScope("", "local");
    expect(readPending(scope)).toMatchObject([{ requestId }]);
    await act(async () =>
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );
    expect(receipt).not.toHaveBeenCalled();
    expect(view.result.current.settingsNotice?.status).toBe("writing");
    receipt.mockResolvedValueOnce({ found: false, requestId }).mockImplementationOnce(async () => {
      live.mockResolvedValue({ ...initial, revision: 2 });
      return {
        found: true,
        requestId,
        sessionId: "first",
        operation: "settings",
        expectedRevision: 1,
        status: "accepted",
        ack: { accepted: true, requestId, sessionId: "first" },
        completionObserved: true,
      };
    });

    await act(async () => {
      pending.reject(new Error("response lost"));
      await control;
    });

    expect(receipt.mock.calls).toEqual([[requestId], [requestId]]);
    expect(write).toHaveBeenCalledOnce();
    expect(readPending(scope)).toEqual([]);
    expect(view.result.current.settingsNotice).toBeUndefined();
    expect(view.result.current.live?.revision).toBe(2);
    expect(view.result.current.controlReady).toBe(true);
    expect(events).not.toHaveBeenCalled();
  });

  it("keeps a pending send distinct from an unknown receipt", async () => {
    const { client } = fixture();
    const pending = deferred<unknown>();
    const request = client.request.bind(client);
    const sending = vi
      .spyOn(client, "request")
      .mockImplementation((path, body, signal) =>
        path === "send" ? pending.promise : request(path, body, signal),
      );
    const receipts = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
      found: true,
      requestId,
      sessionId: "first",
      operation: "send",
      status: "unknown",
      completionObserved: false,
    }));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    act(() => view.result.current.setMessage("Keep this startup draft"));
    let control!: Promise<boolean | undefined>;
    act(() => {
      control = view.result.current.control("send");
    });
    await waitFor(() => expect(sending.mock.calls.some(([path]) => path === "send")).toBe(true));
    const own = readPending(pendingScope("", "local"))[0];
    expect(own).toBeDefined();
    await act(async () => view.result.current.refresh());
    expect(view.result.current.notice).toBeUndefined();
    expect(receipts.mock.calls.some(([id]) => id === own.requestId)).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.canSend).toBe(false);
    await act(async () => {
      pending.reject(new ApiError(409, "startup_failed", "not-dispatched"));
      await control;
    });
    expect(view.result.current.notice).toBe("notDispatched");
    expect(view.result.current.message).toBe("Keep this startup draft");
    expect(view.result.current.canSend).toBe(true);
    expect(sending.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
  });

  it.each(["accepted", "retired"] as const)(
    "accepts fresh input while an old transport receipt is unresolved, then %s",
    async (settlement) => {
      const { client, streams } = fixture();
      const scope = pendingScope("", "local");
      const originalText = "First user message";
      const reply = "Native Claude reply";
      let delivered = false;
      let confirmed: string | undefined;
      const request = client.request.bind(client);
      const sending = vi.spyOn(client, "request").mockImplementation(async (path, body, signal) => {
        if (path !== "send") return request(path, body, signal);
        if (delivered) return { accepted: true, status: "running" };
        delivered = true;
        throw new ApiError(504, "outcome_unknown", "unknown");
      });
      const events = client.events.bind(client);
      vi.spyOn(client, "events").mockImplementation(async (id, ...args) => {
        const result = await events(id, ...args);
        if (id !== "first" || !delivered) return result;
        return {
          ...result,
          events: [
            ...result.events,
            {
              id: "user-event",
              kind: "user-message",
              content: originalText,
              attachment_count: 0,
              truncated: false,
            },
            {
              id: "reply-event",
              kind: "agent-message",
              content: reply,
              attachment_count: 0,
              truncated: false,
            },
          ],
        };
      });
      const receipts = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: requestId === confirmed && settlement === "accepted" ? "accepted" : "unknown",
        completionObserved: requestId === confirmed && settlement === "accepted",
        executionMode: "claude-managed",
        ...(requestId === confirmed && settlement === "retired"
          ? { ack: { recovery: "orphaned-claude-command", accepted: false, completed: false } }
          : {}),
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      act(() => view.result.current.setMessage(originalText));
      await act(async () => view.result.current.control("send"));
      const original = readPending(scope)[0];
      expect(original).toBeDefined();
      expect(view.result.current.notice).toBe("uncertain");
      expect(view.result.current.page?.events.map((event) => event.content)).toContain(reply);
      expect(view.result.current.canSend).toBe(true);
      expect(view.result.current.message).toBe("");

      act(() => view.result.current.setMessage("New user message"));
      await act(async () => view.result.current.control("send"));
      expect(view.result.current.selectedOutcomes).toEqual([original]);
      act(() => view.result.current.setMessage(originalText));
      confirmed = original.requestId;
      act(() =>
        streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
      );
      await waitFor(() => expect(view.result.current.selectedOutcomes).toEqual([]));
      expect(view.result.current.canSend).toBe(true);
      expect(view.result.current.message).toBe(originalText);
      expect(receipts).toHaveBeenCalledWith(original.requestId);
      const inputs = sending.mock.calls.filter(([path]) => path === "send").map(([, body]) => body);
      expect(inputs).toEqual([
        expect.objectContaining({ requestId: original.requestId, text: originalText }),
        expect.objectContaining({
          requestId: expect.not.stringContaining(original.requestId),
          text: "New user message",
        }),
      ]);
    },
  );

  it.each([
    { action: "settings", fields: { effort: "high" } },
    { action: "queue-update", fields: { queuedSubmissionId: "entry-2", text: "Updated" } },
  ] as const)(
    "allows $action to use fresh authority while its old receipt is unknown",
    async ({ action, fields }) => {
      const { client, sessions } = fixture();
      sessions[0].agent = "codex";
      const sessionId = "first";
      const scope = pendingScope("", "local");
      const previous = { requestId: crypto.randomUUID(), sessionId, kind: action };
      rememberPending(scope, previous);
      const receipts = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId,
        operation: action,
        status: "unknown",
        completionObserved: false,
      }));
      vi.spyOn(client, "sessionCapabilities").mockResolvedValue({
        sessionId,
        executionMode: "codex-managed",
        status: "idle",
        features: { [action]: { available: true } },
      });
      const perform = vi.spyOn(client, "sessionAction").mockImplementation(async (_, body) => ({
        accepted: true,
        requestId: body.requestId,
        sessionId,
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose(sessionId));
      await waitFor(() =>
        expect(view.result.current.capabilities?.features[action]?.available).toBe(true),
      );
      if (action === "queue-update") {
        await act(async () => view.result.current.runSessionAction(action, fields));
        expect(perform).not.toHaveBeenCalled();
        const { result } = renderHook(() => useQueueReadBoundary(view.result.current));
        const signal = new AbortController().signal;
        vi.spyOn(client, "sessionQueue").mockResolvedValue({
          sessionId,
          data: [{ id: fields.queuedSubmissionId, status: "pending", text: "Original" }],
        });
        const page = await client.sessionQueue(sessionId, "codex", signal);
        const grant = queueWriteGrant(result.current, sessionId, 0, 1, signal, page);
        await act(async () =>
          view.result.current.runSessionAction(action, bindQueueAction(action, grant, fields)),
        );
      } else await act(async () => view.result.current.runSessionAction(action, fields));
      expect(perform).toHaveBeenCalledExactlyOnceWith(
        action,
        expect.objectContaining({
          ...fields,
          sessionId,
          expectedRevision: 1,
          requestId: expect.not.stringContaining(previous.requestId),
        }),
        "codex",
      );
      expect(view.result.current.selectedOutcomes).toMatchObject([previous]);
      expect(receipts).toHaveBeenCalledWith(previous.requestId);
    },
  );
  it("uses the current approval target while the previous approval receipt is unknown", async () => {
    const { client, streams } = fixture();
    const sessionId = "first";
    const scope = pendingScope("", "local");
    const previous = { requestId: crypto.randomUUID(), sessionId, kind: "approve" as const };
    rememberPending(scope, previous);
    vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
      found: true,
      requestId,
      sessionId,
      operation: "approve",
      status: "unknown",
      completionObserved: false,
    }));
    const request = client.request.bind(client);
    const controls = vi
      .spyOn(client, "request")
      .mockImplementation(async (path, body, signal) =>
        path === "approve" ? { status: "running" } : request(path, body, signal),
      );
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose(sessionId));
    const current: Approval = {
      requestId: "current-approval",
      turnId: "current-turn",
      method: "approval",
      supported: true,
      availableDecisions: ["deny"],
    };
    emitSession(streams.get(sessionId)!, 1, "state", { approvals: [current], revision: 2 });
    await act(async () =>
      view.result.current.control("approve", { ...current, requestId: "old-approval" }, "deny"),
    );
    expect(controls.mock.calls.filter(([path]) => path === "approve")).toEqual([]);
    await act(async () => view.result.current.control("approve", current, "deny"));
    expect(controls.mock.calls.filter(([path]) => path === "approve")).toEqual([
      [
        "approve",
        expect.objectContaining({
          requestId: expect.not.stringContaining(previous.requestId),
          turnId: current.turnId,
          approvalId: current.requestId,
          expectedRevision: 2,
        }),
      ],
    ]);
    expect(view.result.current.selectedOutcomes).toMatchObject([previous]);
  });
  it.each([
    { scenario: "same approval", attempts: 2 },
    { scenario: "second stale refusal", attempts: 2 },
    { scenario: "unknown outcome", attempts: 1 },
    { scenario: "busy host", attempts: 1 },
    { scenario: "approval already resolved", attempts: 1 },
    { scenario: "approval contents changed", attempts: 1 },
    { scenario: "turn changed", attempts: 1 },
    { scenario: "runtime restarted", attempts: 1 },
    { scenario: "writer changed", attempts: 1 },
    { scenario: "grant revoked", attempts: 1 },
  ])(
    "retries a managed Claude approval only with current proof ($scenario)",
    async ({ scenario, attempts }) => {
      const approval: Approval = {
        requestId: "approval-native",
        turnId: "turn",
        method: "claude/can_use_tool",
        toolName: "Bash",
        input: { command: "echo fixture" },
        supported: true,
        availableDecisions: ["allow", "deny"],
      };
      const { client } = fixture(false, {
        executionMode: "claude-managed",
        executionLocation: "agentkib",
        runtimeBootId: "runtime",
        status: "waiting-approval",
        turnId: approval.turnId,
        sendEnabled: false,
        approvals: [approval],
      });
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      const shown = view.result.current.live!;
      expect(shown.approvals).toEqual([approval]);
      const next: Live = { ...shown, revision: shown.revision + 1 };
      if (scenario === "approval already resolved") next.approvals = [];
      if (scenario === "approval contents changed")
        next.approvals = [{ ...approval, input: { command: "different fixture" } }];
      if (scenario === "turn changed") next.turnId = "another-turn";
      if (scenario === "runtime restarted") next.runtimeBootId = "another-runtime";
      if (scenario === "writer changed") {
        next.executionMode = "claude-follower";
        next.executionLocation = "terminal";
      }
      const read = vi.spyOn(client, "live").mockResolvedValue(next);
      if (scenario === "grant revoked") {
        const access = await client.access();
        vi.spyOn(client, "access").mockResolvedValue({
          ...access,
          device: { ...access.device!, approve: false },
        });
      }
      const request = client.request.bind(client);
      const scope = pendingScope("", "local");
      const writes: { requestId: string; expectedRevision: number }[] = [];
      const native: unknown[] = [];
      const stale = new ApiError(409, "stale_state", "not-dispatched");
      vi.spyOn(client, "request").mockImplementation(async (path, body, signal) => {
        if (path !== "approve") return request(path, body, signal);
        writes.push(body as (typeof writes)[number]);
        expect(readPending(scope).map(({ requestId }) => requestId)).toEqual([
          writes.at(-1)!.requestId,
        ]);
        if (writes.length === 1) {
          if (scenario === "unknown outcome") throw new ApiError(409, "stale_state", "unknown");
          if (scenario === "busy host") throw new ApiError(409, "operation_busy", "not-dispatched");
          throw stale;
        }
        if (scenario === "second stale refusal") throw stale;
        native.push(body);
        return { accepted: true };
      });
      await act(async () => view.result.current.control("approve", approval, "allow"));

      expect(writes).toHaveLength(attempts);
      expect(writes[0]).toMatchObject({ expectedRevision: shown.revision });
      if (attempts === 2) {
        expect(writes[1]).toMatchObject({
          approvalId: approval.requestId,
          turnId: approval.turnId,
          decision: "allow",
          bootId: "boot",
          sessionId: "first",
          expectedRevision: next.revision,
        });
        expect(writes[1]!.requestId).not.toBe(writes[0]!.requestId);
        expect(read).toHaveBeenCalledWith("first", expect.any(AbortSignal));
      }
      expect(native).toHaveLength(scenario === "same approval" ? 1 : 0);
      expect(readPending(scope).map(({ requestId }) => requestId)).toEqual(
        scenario === "unknown outcome" ? [writes[0]!.requestId] : [],
      );
    },
  );

  it("keeps each interaction card unconfirmed after its own receipt is missing", async () => {
    const nativeId = 7;
    const turnId = "shared-turn";
    const { client, bridge, streams } = fixture(false, {
      executionMode: "claude-managed",
      executionLocation: "agentkib",
      status: "awaiting-approval",
      turnId,
      approvals: [
        {
          requestId: nativeId,
          turnId,
          method: "claude/can_use_tool",
          toolName: "Bash",
          input: { command: "echo fixture" },
          supported: true,
          availableDecisions: ["allow", "deny"],
        },
      ],
      questions: [
        {
          requestId: nativeId,
          turnId,
          supported: true,
          questions: [
            {
              id: "question",
              question: "Which fixture?",
              options: [{ label: "Fixture B" }],
              multiSelect: false,
              allowCustom: false,
            },
          ],
        },
      ],
    });
    const operation = () => ({
      posted: deferred<string>(),
      response: deferred<never>(),
      receiptRequested: deferred<string>(),
      receipt: deferred<{ found: false; requestId: string }>(),
    });
    const attempts = { approve: operation(), answer: operation() };
    const byRequestId = new Map<string, ReturnType<typeof operation>>();
    const writes: { operation: string; body: Record<string, unknown> }[] = [];
    const reads: string[] = [];
    const original = bridge.request.bind(bridge);
    vi.spyOn(bridge, "request").mockImplementation(
      async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
        if (path === "approve" || path === "answer") {
          const payload = body as { requestId: string };
          writes.push({ operation: path, body: payload });
          const attempt = attempts[path];
          byRequestId.set(payload.requestId, attempt);
          attempt.posted.resolve(payload.requestId);
          return attempt.response.promise;
        }
        if (path.startsWith("requests/")) {
          const requestId = path.slice("requests/".length);
          const attempt = byRequestId.get(requestId);
          reads.push(requestId);
          if (attempt) {
            attempt.receiptRequested.resolve(requestId);
            return (await attempt.receipt.promise) as T;
          }
        }
        return original<T>(path, body, signal);
      },
    );
    await act(async () => {
      render(
        <EmbeddedConversation
          client={client}
          sessionId="first"
          locale="en-US"
          onSessionChange={vi.fn()}
        />,
      );
    });
    const approval = () => within(screen.getByRole("region", { name: "Approval required" }));
    const question = () => within(screen.getByRole("region", { name: "Question waiting" }));
    const settleMissing = async (kind: keyof typeof attempts, button: HTMLElement) => {
      const attempt = attempts[kind];
      expect(button).toBeEnabled();
      await act(async () => {
        fireEvent.click(button);
        await attempt.posted.promise;
      });
      const requestId = await attempt.posted.promise;
      await act(async () =>
        attempt.response.reject(new ApiError(504, "outcome_unknown", "unknown")),
      );
      await act(async () => {
        streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
        expect(await attempt.receiptRequested.promise).toBe(requestId);
        attempt.receipt.resolve({ found: false, requestId });
      });
      return requestId;
    };
    const outcome = (card: ReturnType<typeof within>, action: string) => ({
      status: card.queryByText("Outcome unconfirmed")?.textContent,
      canSubmit: card
        .queryAllByRole("button", { name: action })
        .some((button: HTMLElement) => !button.hasAttribute("disabled")),
    });

    const firstId = await settleMissing(
      "approve",
      approval().getByRole("button", { name: "Allow" }),
    );
    const firstBefore = outcome(approval(), "Allow");
    fireEvent.click(approval().getByRole("button", { name: "Next" }));

    const secondId = await settleMissing(
      "answer",
      question().getByRole("button", { name: "Fixture B" }),
    );
    const second = outcome(question(), "Fixture B");
    fireEvent.click(question().getByRole("button", { name: "Previous" }));
    const firstAfter = outcome(approval(), "Allow");

    expect(firstId).not.toBe(secondId);
    expect(new Set(reads)).toEqual(new Set([firstId, secondId]));
    expect(writes).toEqual([
      {
        operation: "approve",
        body: expect.objectContaining({ requestId: firstId, approvalId: nativeId, turnId }),
      },
      {
        operation: "answer",
        body: expect.objectContaining({ requestId: secondId, questionId: nativeId, turnId }),
      },
    ]);
    const unconfirmed = { status: "Outcome unconfirmed", canSubmit: false };
    expect([firstBefore, second, firstAfter]).toEqual([unconfirmed, unconfirmed, unconfirmed]);
  });
});

describe("direct send draft", () => {
  async function openIdleSession(
    sendAdmissionVersion?: number,
    liveSendAdmissionVersion: number | null | undefined = sendAdmissionVersion,
    agent: ConversationSessionSummary["agent"] = "claude-code",
    executionMode: Live["executionMode"] = "claude-managed",
  ) {
    const { client, host, sessions } = fixture(false, {
      executionMode,
      sendAdmissionVersion: liveSendAdmissionVersion ?? undefined,
      runtimeBootId: "runtime",
      executionLocation: "agentkib",
      model: "haiku",
    });
    sessions[0]!.agent = agent;
    const readAccess = client.access.bind(client);
    vi.spyOn(client, "access").mockImplementation(async (...args) => {
      const access = await readAccess(...args);
      return access.device
        ? { ...access, sendAdmissionVersion, device: { ...access.device, attachments: true } }
        : access;
    });
    vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode,
      status: "idle",
      features: { send: { available: true }, attachments: { available: true } },
    }));
    const request = client.request.bind(client);
    const writes: { requestId: string; text: string; expectedRevision: number }[] = [];
    const send = vi.fn(async () => ({ accepted: true }));
    vi.spyOn(client, "request").mockImplementation(
      async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
        if (path !== "send") return request<T>(path, body, signal);
        writes.push(body as (typeof writes)[number]);
        return (await send()) as T;
      },
    );
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => {
      expect(view.result.current.controlReady).toBe(true);
      expect(view.result.current.capabilities?.features.send?.available).toBe(true);
    });
    act(() => view.result.current.setMessage("First message after takeover"));
    const perform = () =>
      view.result.current.control("send", undefined, undefined, undefined, undefined, {
        attachmentIds: ["staged-screenshot"],
      });
    return { client, host, view, writes, send, perform };
  }

  it("clears the composer after an accepted Devin send", async () => {
    const { view, perform, writes } = await openIdleSession(
      undefined,
      undefined,
      "devin",
      "devin-print",
    );
    const draft = {
      attachmentNames: [],
      attachmentFiles: [],
      resources: [],
      restore: () => true,
    };
    act(() =>
      view.result.current.registerSendDraft({
        hasContext: true,
        take: () => draft,
        restore: () => {},
        focus: () => {},
      }),
    );
    await act(async () =>
      view.result.current.control("send", undefined, undefined, undefined, undefined, {
        draft: {
          message: view.result.current.message,
          references: [],
          take: () => draft,
          preserveText: false,
        },
      }),
    );
    expect(writes).toHaveLength(1);
    expect(view.result.current.message).toBe("");
  });

  async function openImageDraft(text = "Send both images") {
    const { client, sessions, bridge } = fixture(false, {
      executionMode: "codex-managed",
      executionLocation: "agentkib",
      workspaceId: "workspace",
      runtimeBootId: "runtime",
    });
    sessions[0]!.agent = "codex";
    vi.mocked(bridge.uploadAttachment).mockImplementation(async (_id, file) => ({
      id: file.name,
      name: file.name,
      mime: file.type,
      size: file.size,
      version: "v1",
    }));
    const access = client.access.bind(client);
    vi.spyOn(client, "access").mockImplementation(async (...args) => {
      const current = await access(...args);
      return { ...current, device: { ...current.device!, attachments: true, accessMode: "full" } };
    });
    vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "codex-managed",
      status: "idle",
      features: { send: { available: true }, attachments: { available: true } },
    }));
    const request = client.request.bind(client);
    const posted = deferred<void>();
    const reply = deferred<unknown>();
    const writes: { requestId: string; text: string; attachmentIds: string[] }[] = [];
    vi.spyOn(client, "request").mockImplementation(
      async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
        if (path !== "send") return request<T>(path, body, signal);
        writes.push(body as (typeof writes)[number]);
        posted.resolve();
        return (writes.length === 1 ? await reply.promise : { accepted: true }) as T;
      },
    );
    const scope = pendingScope(client.origin, "local");
    const receipts = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
      found: false,
      requestId,
    }));
    const onSessionChange = vi.fn();
    const conversation = (sessionId: string) => (
      <EmbeddedConversation
        client={client}
        sessionId={sessionId}
        locale="en-US"
        onSessionChange={onSessionChange}
      />
    );
    const view = render(conversation("first"));
    await screen.findByText("first history");
    const input = screen.getByRole("textbox", { name: dictionaries["en-US"].message });
    const ids = ["first.png", "second.png"];
    const chip = (name: string) => screen.queryByLabelText(name, { selector: "li" });
    const sendButton = () => screen.getByRole("button", { name: "Send" });
    await waitFor(() =>
      expect(screen.getByLabelText("Add attachments", { selector: "input" })).toBeEnabled(),
    );
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.paste(input, {
        clipboardData: { files: ids.map((name) => new File([name], name, { type: "image/png" })) },
      });
    });
    expect(bridge.uploadAttachment).toHaveBeenCalledTimes(ids.length);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => {
      fireEvent.click(sendButton());
      await posted.promise;
    });
    const requestId = writes[0]!.requestId;
    expect(writes).toEqual([expect.objectContaining({ text, attachmentIds: ids })]);
    expect(readPending(scope)).toMatchObject([{ requestId, kind: "send" }]);
    expect(input).toHaveValue(text);
    for (const name of ids) expect(chip(name)).toBeVisible();

    return {
      client,
      bridge,
      scope,
      receipts,
      reply,
      input,
      text,
      ids,
      chip,
      sendButton,
      requestId,
      writes,
      async choose(sessionId: string) {
        await act(async () => view.rerender(conversation(sessionId)));
        expect(screen.getByText(sessionId + " history")).toBeVisible();
      },
      async confirmNotDispatched(reason?: "attachment-unavailable") {
        receipts.mockResolvedValue({
          found: true,
          requestId,
          sessionId: "first",
          operation: "send",
          status: "not-dispatched",
          completionObserved: false,
          ack: { accepted: false, requestId, sessionId: "first", reason },
        });
        await act(async () => publishSessionInvalidation(client, "first", ["receipts"]));
      },
    };
  }

  it.each(["direct", "host-queued"])(
    "clears the actual image chips at %s acceptance before history returns",
    async (mode) => {
      const f = await openImageDraft();
      const reading = deferred<void>();
      const history = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      vi.spyOn(f.client, "events").mockImplementation(() => {
        reading.resolve();
        return history.promise;
      });
      try {
        await act(async () => {
          f.reply.resolve(
            mode === "direct"
              ? { accepted: true }
              : {
                  accepted: true,
                  requestId: f.requestId,
                  sessionId: "first",
                  operation: "send",
                  completed: false,
                  status: "queued",
                  queuedSubmission: {
                    id: "queued",
                    clientUserMessageId: f.requestId,
                    status: "pending",
                  },
                },
          );
          await reading.promise;
        });
        expect(f.input).toHaveValue("");
        for (const name of f.ids) expect(f.chip(name)).toBeNull();
        expect(readPending(f.scope)).toEqual([]);
        expect(f.writes).toHaveLength(1);
      } finally {
        await act(async () => history.resolve({ events: [], warnings: [] }));
      }
    },
  );

  it.each([
    ["direct refusal", "Send both images"],
    ["disconnected", "Send both images"],
    ["unknown response", ""],
    ["missing outcome field", "Send both images"],
  ])("retries the complete draft by hand after %s", async (failure, text) => {
    const f = await openImageDraft(text);
    await act(async () => {
      f.reply.reject(
        failure === "direct refusal"
          ? new ApiError(409, "operation_unavailable", "not-dispatched")
          : failure === "unknown response"
            ? new ApiError(504, "outcome_unknown", "unknown")
            : failure === "missing outcome field"
              ? new ApiError(500, "request_failed")
              : new TypeError("connection closed"),
      );
    });
    if (failure !== "direct refusal") {
      expect(readPending(f.scope)).toMatchObject([{ requestId: f.requestId }]);
      expect(f.writes).toHaveLength(1);
      await f.confirmNotDispatched();
    }
    expect(readPending(f.scope)).toEqual([]);
    expect(f.writes).toHaveLength(1);
    expect(f.input).toHaveValue(text);
    for (const name of f.ids) expect(f.chip(name)).toBeVisible();
    await act(async () => {
      expect(f.sendButton()).toBeEnabled();
      fireEvent.click(f.sendButton());
    });
    expect(f.writes).toHaveLength(2);
    expect(f.writes[1]).toMatchObject({ text, attachmentIds: f.ids });
    expect(f.writes[1]?.requestId).not.toBe(f.requestId);
    expect(f.bridge.uploadAttachment).toHaveBeenCalledTimes(2);
  });

  it("keeps the submitted draft cleared after a late accepted receipt", async () => {
    const f = await openImageDraft();
    await act(async () => f.reply.reject(new TypeError("connection closed")));
    expect(readPending(f.scope)).toMatchObject([{ requestId: f.requestId }]);
    f.receipts.mockResolvedValue({
      found: true,
      requestId: f.requestId,
      sessionId: "first",
      operation: "send",
      status: "accepted",
      completionObserved: false,
      ack: { accepted: true, requestId: f.requestId, sessionId: "first" },
    });
    await act(async () => publishSessionInvalidation(f.client, "first", ["receipts"]));
    expect(readPending(f.scope)).toEqual([]);
    expect(f.input).toHaveValue("");
    for (const name of f.ids) expect(f.chip(name)).toBeNull();
    expect(f.writes).toHaveLength(1);
  });

  it("recovers a refused image draft after leaving before the transport fails", async () => {
    const f = await openImageDraft();
    await f.choose("second");
    const next = screen.getByRole("textbox", { name: dictionaries["en-US"].message });
    fireEvent.change(next, { target: { value: "Other conversation draft" } });
    await act(async () => f.reply.reject(new TypeError("connection closed")));
    await f.confirmNotDispatched();
    expect(next).toHaveValue("Other conversation draft");
    for (const name of f.ids) expect(f.chip(name)).toBeNull();
    await f.choose("first");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(screen.getByRole("textbox", { name: dictionaries["en-US"].message })).toHaveValue(
      f.text,
    );
    for (const name of f.ids) expect(f.chip(name)).toBeVisible();
    expect(f.writes).toHaveLength(1);
  });

  it("offers recovery without replacing a newer draft", async () => {
    const f = await openImageDraft();
    await act(async () => f.reply.reject(new TypeError("connection closed")));
    fireEvent.change(f.input, { target: { value: "Next draft" } });
    await f.confirmNotDispatched();
    expect(f.input).toHaveValue("Next draft");
    const recover = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(recover);
    expect(f.input).toHaveValue("Next draft");
    fireEvent.change(f.input, { target: { value: "" } });
    fireEvent.click(recover);
    expect(f.input).toHaveValue(f.text);
    for (const name of f.ids) expect(f.chip(name)).toBeVisible();
    expect(f.writes).toHaveLength(1);
  });

  it("keeps original files available to upload again after the host loses their references", async () => {
    const f = await openImageDraft();
    await act(async () => f.reply.reject(new TypeError("connection closed")));
    await f.confirmNotDispatched("attachment-unavailable");
    expect(f.input).toHaveValue(f.text);
    expect(f.sendButton()).toBeDisabled();
    const failed = f.ids.map((name) =>
      screen.getByLabelText(new RegExp(name + ".*upload failed", "i"), { selector: "li" }),
    );
    vi.mocked(f.bridge.uploadAttachment).mockImplementation(async (_id, file) => ({
      id: "new-" + file.name,
      name: file.name,
      mime: file.type,
      size: file.size,
      version: "v2",
    }));
    await act(async () => {
      for (const item of failed)
        fireEvent.click(within(item).getByRole("button", { name: "Retry" }));
    });
    await act(async () => {
      expect(f.sendButton()).toBeEnabled();
      fireEvent.click(f.sendButton());
    });
    expect(f.writes).toHaveLength(2);
    expect(f.writes[1]).toMatchObject({
      text: f.text,
      attachmentIds: f.ids.map((name) => "new-" + name),
    });
  });

  it.each([
    { requestId: "other" },
    { sessionId: "second" },
    { operation: "stop" },
    { controlOutcome: "not-dispatched" },
    { runtimeBootId: "old-runtime" },
    { workspaceId: "other-workspace" },
    {
      status: "queued",
      completed: false,
      queuedSubmission: { id: "queued", clientUserMessageId: "other", status: "pending" },
    },
  ])("keeps the original receipt pending when acceptance conflicts with %o", async (patch) => {
    const f = await openImageDraft();
    await act(async () => f.reply.resolve({ accepted: true, ...patch }));
    expect(readPending(f.scope)).toMatchObject([{ requestId: f.requestId }]);
    expect(f.writes).toHaveLength(1);
    await f.confirmNotDispatched();
    expect(f.input).toHaveValue(f.text);
    for (const name of f.ids) expect(f.chip(name)).toBeVisible();
    expect(f.writes).toHaveLength(1);
  });

  it("keeps the send preflight when only access advertises admission", async () => {
    const { client, writes, perform, view } = await openIdleSession(1, null);
    const shown = view.result.current.live!;
    const read = vi
      .spyOn(client, "live")
      .mockResolvedValue({ ...shown, revision: shown.revision + 1 });
    const capability = vi.spyOn(client, "sessionCapabilities").mockClear();

    await act(async () => perform());

    expect(read).toHaveBeenCalled();
    expect(capability).toHaveBeenCalled();
    expect(writes).toMatchObject([{ expectedRevision: shown.revision + 1 }]);
    expect(view.result.current.message).toBe("");
  });

  it("sends the displayed revision directly to a host with send admission", async () => {
    const { client, send, writes, perform, view } = await openIdleSession(1);
    const shownRevision = view.result.current.live!.revision;
    const read = vi.spyOn(client, "live");
    const capability = vi.spyOn(client, "sessionCapabilities").mockClear();
    const response = deferred<{ accepted: boolean }>();
    send.mockReturnValueOnce(response.promise);

    let operation: ReturnType<typeof perform>;
    act(() => {
      operation = perform();
    });
    expect(writes).toEqual([
      expect.objectContaining({
        expectedRevision: shownRevision,
        text: "First message after takeover",
        attachmentIds: ["staged-screenshot"],
      }),
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(capability).not.toHaveBeenCalled();
    await act(async () => {
      response.reject(new ApiError(409, "stale_state", "not-dispatched", "turn-interleaved"));
      await operation!;
    });
    expect(writes).toHaveLength(1);
    expect(view.result.current.message).toBe("First message after takeover");
    expect(view.result.current.notice).toBe("notDispatched");
  });

  it("clears the submitted text while the send is in flight and preserves the next draft", async () => {
    const { send, writes, perform, view } = await openIdleSession();
    const response = deferred<{ accepted: boolean }>();
    send.mockReturnValueOnce(response.promise);
    let sending: ReturnType<typeof perform>;
    act(() => {
      sending = perform();
    });
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(view.result.current.message).toBe("");
    act(() => view.result.current.setMessage("Next draft"));
    await act(async () => {
      response.resolve({ accepted: true });
      await sending;
    });
    expect(view.result.current.message).toBe("Next draft");
  });

  it("keeps an accepted send visible while native history is delayed and after a revisit", async () => {
    const { writes, perform, view } = await openIdleSession();
    await act(async () => expect(await perform()).toBe(true));
    const requestId = writes[0]!.requestId;
    expect(view.result.current.pendingMessagePreviews).toEqual([
      expect.objectContaining({ requestId, text: "First message after takeover" }),
    ]);
    await act(async () => view.result.current.choose("second"));
    expect(view.result.current.pendingMessagePreviews).toBeUndefined();
    await act(async () => view.result.current.choose("first"));
    expect(view.result.current.pendingMessagePreviews).toEqual([
      expect.objectContaining({ requestId }),
    ]);
    expect(writes).toHaveLength(1);
  });

  it("ends only the acknowledged command preview before history refresh returns", async () => {
    const { client, writes, perform, send, view } = await openIdleSession();
    const response = deferred<{ accepted: boolean; nativeMessageId: null }>();
    const history = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    send.mockReturnValueOnce(response.promise);
    vi.spyOn(client, "events").mockReturnValue(history.promise);
    let sending: ReturnType<typeof perform>;
    act(() => {
      sending = perform();
    });
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(view.result.current.pendingMessagePreviews).toHaveLength(1);
    await act(async () => response.resolve({ accepted: true, nativeMessageId: null }));
    expect(view.result.current.pendingMessagePreviews).toBeUndefined();
    expect(view.result.current.pendingSend).toBeUndefined();
    await act(async () => {
      history.resolve({ events: [], warnings: [] });
      await sending;
    });
    expect(writes).toHaveLength(1);
  });

  it.each(["native-first", "receipt-first", "unknown"] as const)(
    "separates the native projection from receipt completion (%s)",
    async (order) => {
      const { client, writes, perform, send, view } = await openIdleSession();
      const response = deferred<{ accepted: boolean }>();
      const native = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      send.mockReturnValueOnce(response.promise);
      const reads = vi.spyOn(client, "events").mockReturnValue(native.promise);
      let sending: ReturnType<typeof perform>;
      act(() => {
        sending = perform();
      });
      await waitFor(() => expect(writes).toHaveLength(1));
      const user = {
        id: writes[0]!.requestId,
        kind: "user-message" as const,
        content: writes[0]!.text,
        turn_id: "ow",
        attachment_count: 0,
        truncated: false,
      };
      const history = {
        warnings: [],
        events: [
          user,
          {
            ...user,
            id: "response",
            kind: "agent-message" as const,
            content: "Reply",
          },
        ],
      };
      if (order === "native-first") {
        await act(async () => {
          native.resolve(history);
          await view.result.current.refresh(true);
        });
        expect(view.result.current.page?.events).toContainEqual(user);
      }
      await act(async () => {
        if (order === "unknown") response.reject(new ApiError(504, "outcome_unknown", "unknown"));
        else response.resolve({ accepted: true });
      });
      if (order !== "native-first") {
        await waitFor(() => expect(reads).toHaveBeenCalled());
        expect(view.result.current.pendingMessagePreviews).toEqual([
          expect.objectContaining({ requestId: user.id, sending: false }),
        ]);
      }
      await act(async () => {
        native.resolve(history);
        await sending;
      });
      expect(view.result.current.page?.events.filter(({ id }) => id === user.id)).toEqual([user]);
      expect(writes).toHaveLength(1);
    },
  );

  it("keeps a refused message available without overwriting a newer draft", async () => {
    const { send, writes, perform, view } = await openIdleSession();
    const response = deferred<{ accepted: boolean }>();
    send.mockReturnValueOnce(response.promise);
    let sending: ReturnType<typeof perform>;
    act(() => {
      sending = perform();
    });
    await waitFor(() => expect(writes).toHaveLength(1));
    act(() => view.result.current.setMessage("New draft"));
    await act(async () => {
      response.reject(new ApiError(409, "operation_unavailable", "not-dispatched"));
      await sending;
    });
    expect(view.result.current.message).toBe("New draft");
    expect(view.result.current.pendingSend).toMatchObject({ text: "First message after takeover" });
    act(() => view.result.current.pendingSend?.recover?.());
    expect(view.result.current.message).toBe("New draft");
    act(() => view.result.current.setMessage(""));
    act(() => view.result.current.pendingSend?.recover?.());
    expect(view.result.current.message).toBe("First message after takeover");
    expect(view.result.current.pendingSend).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  it.each(["refused while away", "reconciled while away", "refused with a new draft"] as const)(
    "keeps the original text, image and references (%s)",
    async (mode) => {
      const { client, send, writes, perform, view } = await openIdleSession();
      const response = deferred<{ accepted: boolean }>();
      const restore = vi.fn(() => false);
      const reattach = vi.fn();
      const focus = vi.fn();
      const files = [new File(["fixture"], "capture.png", { type: "image/png" })];
      const reference = {
        reference: {
          sessionId: "first",
          recordId: "source",
          chunkId: "chunk",
          sourceRevision: "fixture",
          start: 0,
          end: 18,
          contentHash: "a".repeat(64),
        },
        title: null,
        agent: "claude-code",
        kind: "user",
        toolName: null,
        content: "Selected reference",
      } satisfies Parameters<typeof view.result.current.setHistoryReferences>[0][number];
      const draft = {
        attachmentFiles: files,
        attachmentNames: ["capture.png"],
        resources: [],
        restore,
      };
      const receipt = vi
        .spyOn(client, "receipt")
        .mockImplementation(async (requestId) => ({ found: false, requestId }));
      act(() => {
        view.result.current.registerSendDraft({
          hasContext: true,
          take: () => draft,
          restore: reattach,
          focus,
        });
        view.result.current.setHistoryReferences([reference]);
      });
      send.mockReturnValueOnce(response.promise);
      let sending: ReturnType<typeof perform>;
      act(() => {
        sending = perform();
      });
      await waitFor(() => expect(writes).toHaveLength(1));
      if (mode === "refused with a new draft")
        act(() => view.result.current.setMessage("New draft"));
      else await act(async () => view.result.current.choose("second"));
      await act(async () => {
        response.reject(
          mode === "reconciled while away"
            ? new ApiError(504, "outcome_unknown", "unknown")
            : new ApiError(409, "operation_unavailable", "not-dispatched"),
        );
        await sending;
      });
      if (mode === "reconciled while away") {
        const { requestId } = writes[0];
        receipt.mockResolvedValue({
          found: true,
          requestId,
          operation: "send",
          sessionId: "first",
          status: "not-dispatched",
          completionObserved: false,
          ack: { accepted: false, requestId, sessionId: "first" },
        });
        await act(async () => publishSessionInvalidation(client, "first", ["receipts"]));
        expect(receipt).toHaveBeenCalled();
      }
      if (mode === "refused with a new draft")
        await act(async () => view.result.current.choose("second"));
      expect(view.result.current.pendingSend).toBeUndefined();
      await act(async () => view.result.current.choose("first"));
      act(() => {
        view.result.current.registerSendDraft({
          hasContext: false,
          take: () => draft,
          restore: reattach,
          focus,
        });
        view.result.current.setMessage("New draft in original session");
      });
      expect(view.result.current.pendingSend).toMatchObject({
        text: "First message after takeover",
        attachmentNames: ["capture.png"],
      });
      act(() => view.result.current.pendingSend?.recover?.());
      expect(view.result.current.message).toBe("New draft in original session");
      expect(focus).toHaveBeenCalledOnce();
      act(() => view.result.current.setMessage(""));
      act(() => view.result.current.pendingSend?.recover?.());
      expect(reattach).toHaveBeenCalledExactlyOnceWith(draft);
      expect(view.result.current.message).toBe("First message after takeover");
      expect(view.result.current.historyReferences).toEqual([reference]);
      expect(view.result.current.pendingMessagePreviews).toBeUndefined();
      expect(writes).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "keeps the new draft when continuing the original explicit send (%s)",
    async (settingsRefused) => {
      const { view, writes } = await openIdleSession();
      act(() => view.result.current.setMessage("Typed after clicking Send"));
      await act(async () =>
        view.result.current.control("send", undefined, undefined, undefined, undefined, {
          draft: {
            message: "Original text",
            references: [],
            preserveText: true,
            settingsRefused,
          },
        }),
      );
      expect(view.result.current.message).toBe("Typed after clicking Send");
      if (settingsRefused) {
        expect(writes).toHaveLength(0);
        expect(view.result.current.pendingSend).toMatchObject({ text: "Original text" });
        expect(view.result.current.pendingSend?.recover).toBeTypeOf("function");
      } else {
        expect(writes).toHaveLength(1);
        expect(writes[0]?.text).toBe("Original text");
      }
    },
  );

  it("classifies model settings declined before dispatch while another write is busy", async () => {
    const { client, view, send, writes, perform } = await openIdleSession();
    const response = deferred<{ accepted: boolean }>();
    send.mockReturnValueOnce(response.promise);
    const settingsWrite = vi.spyOn(client, "sessionAction");
    let pending: ReturnType<typeof perform>;
    act(() => {
      pending = perform();
    });
    await waitFor(() => expect(writes).toHaveLength(1));
    await expect(
      view.result.current.writeModelSettings({ model: "explicit" }, { detached: false }),
    ).rejects.toMatchObject({ controlOutcome: "not-dispatched" });
    expect(settingsWrite).not.toHaveBeenCalled();
    await act(async () => {
      response.resolve({ accepted: true });
      await pending;
    });
  });

  it("sends once to the original session after leaving during the live read", async () => {
    const { client, view, writes } = await openIdleSession();
    const original = view.result.current.live!;
    const response = deferred<Live>();
    vi.spyOn(client, "live").mockReturnValueOnce(response.promise);
    let sending: ReturnType<typeof view.result.current.control>;
    act(() => {
      sending = view.result.current.control("send");
    });
    await act(async () => view.result.current.choose("second"));
    expect(writes).toHaveLength(0);
    await act(async () => {
      response.resolve({ ...original, revision: original.revision + 1 });
      await sending;
    });
    expect(view.result.current.selected).toBe("second");
    expect(writes).toEqual([
      expect.objectContaining({
        sessionId: "first",
        text: "First message after takeover",
        expectedRevision: original.revision + 1,
      }),
    ]);
  });

  it("uses the click-time revision when the live transport ignores its deadline", async () => {
    const { client, view, writes } = await openIdleSession();
    const revision = view.result.current.live!.revision;
    vi.spyOn(client, "live").mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let sending: ReturnType<typeof view.result.current.control>;
      act(() => {
        sending = view.result.current.control("send");
      });
      await act(async () => vi.advanceTimersByTimeAsync(3999));
      expect(writes).toHaveLength(0);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(writes).toEqual([expect.objectContaining({ expectedRevision: revision })]);
      await act(async () => sending);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["host restart", "boot-2", "local", true],
    ["host restart and reconciliation", "boot-2", "local", true],
    ["device replacement", "boot", "other-device", false],
  ] as const)(
    "keeps the pre-dispatch draft only for its device after %s",
    async (scenario, boot, device, retained) => {
      const { client, host, view, send, writes, perform } = await openIdleSession();
      const response = deferred<{ accepted: boolean }>();
      send.mockReturnValueOnce(response.promise);
      let sending: ReturnType<typeof perform>;
      act(() => {
        sending = perform();
      });
      await waitFor(() => expect(writes).toHaveLength(1));
      const reconciled = scenario === "host restart and reconciliation";
      const receipts = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        requestId,
        found: false,
      }));
      if (reconciled) {
        await act(async () => {
          response.reject(new ApiError(504, "outcome_unknown", "unknown"));
          await sending;
        });
        const { requestId } = writes[0];
        receipts.mockResolvedValue({
          found: true,
          requestId,
          operation: "send",
          sessionId: "first",
          status: "not-dispatched",
          completionObserved: false,
          ack: { accepted: false, requestId, sessionId: "first" },
        });
      }
      host.bootId = boot;
      host.deviceId = device;
      await act(async () => view.result.current.refresh());
      expect(view.result.current.access?.bootId).toBe(boot);
      expect(view.result.current.access?.device?.id).toBe(device);
      if (!reconciled) {
        await act(async () => {
          response.reject(new ApiError(409, "operation_unavailable", "not-dispatched"));
          await sending;
        });
      }
      await act(async () => view.result.current.choose("first"));
      if (reconciled)
        await act(async () => publishSessionInvalidation(client, "first", ["receipts"]));
      if (retained) {
        const original = view.result.current.pendingSend?.text || view.result.current.message;
        expect(original).toBe("First message after takeover");
      } else {
        expect(view.result.current.pendingSend).toBeUndefined();
        expect(view.result.current.message).toBe("");
      }
      expect(writes).toHaveLength(1);
    },
  );

  it.each([" later", ""] as const)(
    "removes the already sent prefix when typing during settings (%j)",
    async (suffix) => {
      const { view, writes } = await openIdleSession();
      const text = "First message after takeover";
      act(() => view.result.current.setMessage(text + suffix));
      await act(async () =>
        view.result.current.control("send", undefined, undefined, undefined, undefined, {
          draft: { message: text, references: [], preserveText: true },
        }),
      );
      expect(writes).toEqual([expect.objectContaining({ text })]);
      expect(view.result.current.message).toBe(suffix.trimStart());
    },
  );

  it.each(["unchanged", "unknown", "another turn", "changed settings", "changed device"] as const)(
    "keeps the original managed send outcome without a second write (%s)",
    async (mode) => {
      const { client, host, view, send, writes, perform } = await openIdleSession();
      const original = view.result.current.live!;
      const reread = deferred<Live>();
      const readStarted = deferred<void>();
      vi.spyOn(client, "live")
        .mockResolvedValueOnce(original)
        .mockImplementationOnce(() => {
          readStarted.resolve();
          return reread.promise;
        });
      const first = deferred<{ accepted: boolean }>();
      send.mockReturnValueOnce(first.promise);
      const scope = pendingScope("", "local");
      let sending: ReturnType<typeof perform>;
      act(() => {
        sending = perform();
      });
      await waitFor(() => expect(writes).toHaveLength(1));
      const firstId = writes[0]!.requestId;
      if (mode === "unknown") {
        // The unknown path can refresh the UI, but must not dispatch again.
        await act(async () => {
          reread.resolve(original);
          first.reject(new ApiError(409, "stale_state", "unknown"));
          await sending;
        });
        expect(writes).toHaveLength(1);
        expect(readPending(scope)).toMatchObject([{ requestId: firstId }]);
        return;
      }
      if (mode === "changed device") host.deviceId = "different-device";
      await act(async () => {
        first.reject(new ApiError(409, "stale_state", "not-dispatched"));
        await readStarted.promise;
      });
      expect(view.result.current.pendingMessagePreviews).toEqual([
        expect.objectContaining({ requestId: firstId, sending: true }),
      ]);
      await act(async () =>
        reread.resolve({
          ...original,
          revision: original.revision + 1,
          ...(mode === "another turn" && { turnId: "from-another-device" }),
          ...(mode === "changed settings" && { model: "fable" }),
        }),
      );
      await act(async () => sending);
      expect(writes).toHaveLength(1);
      expect(readPending(scope)).toEqual([]);
      if (mode === "changed device") {
        expect(view.result.current.pendingMessagePreviews).toBeUndefined();
        expect(view.result.current.message).toBe("");
      } else {
        expect(view.result.current.notice).toBe("notDispatched");
        expect(view.result.current.noticeReason).toBe("send-workspace-unverified");
        expect(view.result.current.message).toBe("First message after takeover");
      }
    },
  );

  it("restores an empty draft after a different refusal and waits for an explicit retry", async () => {
    const { send, perform, view, writes } = await openIdleSession();
    send.mockRejectedValueOnce(new ApiError(409, "operation_unavailable", "not-dispatched"));
    await act(async () => perform());
    expect(writes).toHaveLength(1);
    expect(view.result.current.notice).toBe("notDispatched");
    expect(view.result.current.message).toBe("First message after takeover");
    expect(view.result.current.pendingSend).toBeUndefined();
  });
});

describe("stale queue append", () => {
  async function openRunningSession(queueAppendScope: string | null = "a".repeat(64)) {
    const { client, host } = fixture(false, {
      status: "running",
      executionMode: "claude-managed",
      runtimeBootId: "runtime",
      queueAppendScope,
      executionLocation: "agentkib",
    });
    vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "claude-managed",
      status: "running",
      features: { "queue-add": { available: true } },
    }));
    const nativeLive = client.live.bind(client);
    const live = vi.spyOn(client, "live");
    const write = vi.spyOn(client, "sessionAction");
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => {
      expect(view.result.current.controlReady).toBe(true);
      expect(view.result.current.capabilities?.features["queue-add"]?.available).toBe(true);
    });
    return { client, host, live, nativeLive, view, write };
  }

  it.each([
    new ApiError(409, "stale_state", "not-dispatched"),
    new ApiError(500, "request_failed", "not-dispatched", "stale-Claude-revision"),
  ])("refreshes and retries a proven refusal with the same queue input (%s)", async (error) => {
    const { client, live, nativeLive, view, write } = await openRunningSession();
    const receipt = vi.spyOn(client, "receipt");
    const scope = pendingScope("", "local");
    const fields = { text: "Keep this message", attachmentIds: ["attachment"] };
    write.mockRejectedValueOnce(error).mockImplementationOnce(async (action, body) => {
      expect(action).toBe("queue-add");
      expect(readPending(scope).map((entry) => entry.requestId)).toEqual([body.requestId]);
      return { accepted: true, requestId: body.requestId };
    });
    // The turn may finish in the interim. Its retry still appends and never sends directly.
    live.mockImplementation(async (id) => ({
      ...(await nativeLive(id)),
      status: "idle",
      revision: 2,
    }));
    act(() => view.result.current.setMessage(fields.text));
    await act(async () =>
      expect(await view.result.current.runSessionAction("queue-add", fields)).toMatchObject({
        accepted: true,
      }),
    );
    expect(write.mock.calls).toHaveLength(2);
    const [first, second] = write.mock.calls.map(([, body]) => body);
    expect(first).toMatchObject({
      ...fields,
      sessionId: "first",
      expectedRevision: 1,
      expectedQueueAppendScope: "a".repeat(64),
    });
    expect(second).toEqual({ ...first, requestId: expect.any(String), expectedRevision: 2 });
    expect(second.requestId).not.toBe(first.requestId);
    expect(receipt).not.toHaveBeenCalled();
    expect(readPending(scope)).toEqual([]);
  });

  it("keeps a stale request with an unknown outcome fenced for receipt lookup", async () => {
    const { client, view, write } = await openRunningSession();
    const receipt = vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
      found: false,
      requestId,
    }));
    write.mockRejectedValue(new ApiError(409, "stale_state", "unknown"));
    await act(async () => view.result.current.runSessionAction("queue-add", { text: "Queued" }));
    expect(write).toHaveBeenCalledTimes(1);
    const { requestId } = write.mock.calls[0][1];
    expect(receipt).toHaveBeenCalledWith(requestId);
    expect(readPending(pendingScope("", "local"))).toMatchObject([
      { requestId, kind: "queue-add" },
    ]);
    expect(view.result.current.notice).toBe("uncertain");
  });

  it("keeps one strict attempt when an older host provides no queue binding", async () => {
    const { view, write } = await openRunningSession(null);
    write.mockRejectedValueOnce(new ApiError(409, "stale_state", "not-dispatched"));
    await act(async () => view.result.current.runSessionAction("queue-add", { text: "Queued" }));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][1]).toMatchObject({ expectedRevision: 1 });
    expect(write.mock.calls[0][1]).not.toHaveProperty("expectedQueueAppendScope");
    expect(readPending(pendingScope("", "local"))).toEqual([]);
  });

  it.each([
    "host",
    "device",
    "runtime",
    "unconfirmed",
    "changed-queue",
    "missing-queue",
    "external",
  ] as const)("does not retry after observing a changed %s binding", async (change) => {
    const { host, live, nativeLive, view, write } = await openRunningSession();
    write.mockImplementationOnce(async () => {
      if (change === "host") host.bootId = "new-host";
      if (change === "device") host.deviceId = "new-device";
      if (change !== "host" && change !== "device")
        live.mockImplementation(async (id) => ({
          ...(await nativeLive(id)),
          ...(change === "runtime" && { runtimeBootId: "new-runtime" }),
          ...(change === "unconfirmed" && { status: "outcome-unknown" }),
          ...(change === "changed-queue" && { queueAppendScope: "b".repeat(64) }),
          ...(change === "missing-queue" && { queueAppendScope: null }),
          ...(change === "external" && { executionLocation: "external" }),
          revision: 2,
        }));
      throw new ApiError(409, "stale_state", "not-dispatched");
    });
    await act(async () => view.result.current.runSessionAction("queue-add", { text: "Queued" }));
    expect(write).toHaveBeenCalledTimes(1);
    expect(readPending(pendingScope("", "local"))).toEqual([]);
  });

  it("does not send the retry while the user is visiting another conversation", async () => {
    const { live, nativeLive, view, write } = await openRunningSession();
    const read = deferred<Live>();
    live.mockImplementation((id) => (id === "first" ? read.promise : nativeLive(id)));
    write.mockRejectedValueOnce(new ApiError(409, "stale_state", "not-dispatched"));
    const previous = await nativeLive("first");
    let sending: ReturnType<typeof view.result.current.runSessionAction>;
    live.mockClear();
    act(() => {
      sending = view.result.current.runSessionAction("queue-add", { text: "Queued" });
    });
    await waitFor(() => expect(live).toHaveBeenCalledWith("first"));
    await act(async () => view.result.current.choose("second"));
    await act(async () => {
      read.resolve({ ...previous, revision: 2 });
      await sending;
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(view.result.current.selected).toBe("second");
    expect(view.result.current.notice).toBeUndefined();
  });

  it("does not make a third request if the refreshed append is also stale", async () => {
    const { view, write } = await openRunningSession();
    const scope = pendingScope("", "local");
    write.mockRejectedValue(new ApiError(409, "stale_state", "not-dispatched"));
    await act(async () => view.result.current.runSessionAction("queue-add", { text: "Queued" }));
    expect(write).toHaveBeenCalledTimes(2);
    expect(view.result.current.notice).toBe("notDispatched");
    expect(readPending(scope)).toEqual([]);
  });
});

describe("ordinary conversation directory", () => {
  it("uses the shared desktop directory's new scope without restoring the previous activity time", async () => {
    const { client, sessions } = fixture();
    const { promise, resolve } = deferred<(catalog: ConversationCatalog) => void>();
    const observeCatalog = (receive: (catalog: ConversationCatalog) => void) => {
      resolve(receive);
      return () => {};
    };
    const view = renderHook(() => useSessionController({ client, embedded: true, observeCatalog }));
    const receive = await promise;
    const publish = (title: string, updated_at?: string) =>
      act(() => {
        receive({ indexEnabled: true, sessions: [{ ...sessions[0]!, title, updated_at }] });
      });
    publish("Previous", "2026-12-14T09:00:00Z");
    expect(view.result.current.sessions[0]?.updated_at).toBe("2026-12-14T09:00:00Z");
    publish("Local");
    publish("Current", "2026-12-14T01:00:00Z");
    expect(view.result.current.sessions[0]).toMatchObject({
      title: "Current",
      updated_at: "2026-12-14T01:00:00Z",
    });
  });

  it("drops disabled records from the catalog while retaining read-only sources", async () => {
    const { client, sessions } = fixture();
    sessions[0]!.agent = "antigravity";
    sessions[1]!.agent = "devin";
    const readAccess = client.access.bind(client);
    let disabled = false;
    vi.spyOn(client, "access").mockImplementation(async (...args) => ({
      ...(await readAccess(...args)),
      disabledSessionProviders: {
        antigravity: "antigravity-acp-disabled",
        ...(disabled && { devin: "session-unavailable" }),
      },
    }));
    const { result } = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() =>
      expect(result.current.sessions.map(({ agent }) => agent)).toEqual(["antigravity", "devin"]),
    );

    disabled = true;
    await act(async () => result.current.refresh(false, true));
    await waitFor(() =>
      expect(result.current.sessions.map(({ agent }) => agent)).toEqual(["antigravity"]),
    );
  });

  it.each(["auxiliary", "execution"] as const)(
    "rejects a saved %s selection before reading or observing it",
    async (origin) => {
      const { client, sessions } = fixture();
      sessions[0].origin = origin;
      const events = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const stream = vi.spyOn(client, "stream");
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.excludedSessionIds.has("first")).toBe(true));

      await act(async () => view.result.current.choose("first"));

      expect(view.result.current.sessions.map((session) => session.id)).toEqual(["second"]);
      expect(view.result.current.selected).toBe("");
      expect(view.result.current.catalogNotice).toBe(true);
      expect(events).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      expect(stream.mock.calls.every(([id]) => id === "")).toBe(true);
      expect(view.result.current.canSend).toBe(false);
    },
  );

  it.each(["refresh", "notification"] as const)(
    "detaches a newly excluded selection during %s without stopping it or losing unknown receipts",
    async (update) => {
      const { client, sessions, streams, bridge } = fixture();
      const close = vi.fn();
      const originalStream = bridge.stream;
      bridge.stream = (id, handlers) => {
        const dispose = originalStream(id, handlers);
        return () => {
          if (id === "first") close();
          dispose();
        };
      };
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(streams.has("first")).toBe(true));
      const staleChoose = view.result.current.choose;
      const staleControl = view.result.current.control;
      const pending = { requestId: crypto.randomUUID(), sessionId: "first", kind: "send" as const };
      const scope = pendingScope(client.origin, "local");
      rememberPending(scope, pending);
      vi.spyOn(client, "receipt").mockResolvedValue({ found: false, requestId: pending.requestId });
      const events = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const request = vi.spyOn(client, "request");
      sessions[0].origin = "execution";

      if (update === "refresh") await act(async () => view.result.current.refresh());
      else act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(view.result.current.selected).toBe(""));
      await act(async () => {
        await staleChoose("first");
        await staleControl("send");
      });

      expect(view.result.current.page).toBeUndefined();
      expect(view.result.current.live).toBeUndefined();
      expect(view.result.current.catalogNotice).toBe(true);
      expect(view.result.current.canSend).toBe(false);
      expect(close).toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      expect(request.mock.calls.some(([path]) => /^(send|stop|codex\/release)/.test(path))).toBe(
        false,
      );
      expect(readPending(scope)).toContainEqual({ ...pending, createdAt: expect.any(Number) });
    },
  );

  it.each(
    (["refresh-first", "notification-first"] as const).flatMap((order) =>
      (["auxiliary", "execution"] as const).flatMap((origin) =>
        (["", "second"] as const).map((selected) => ({ order, origin, selected })),
      ),
    ),
  )(
    "does not restore an unselected $origin from an obsolete $order catalog (selection: '$selected')",
    async ({ order, origin, selected }) => {
      const { client, sessions, streams, bridge } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      if (selected) {
        await act(async () => view.result.current.choose(selected));
        await waitFor(() => expect(view.result.current.controlReady).toBe(true));
      }
      await act(async () => {});
      const staleChoose = view.result.current.choose;
      const oldCatalog = {
        indexEnabled: true,
        sessions: sessions.map((session) => ({ ...session })),
      };
      const obsolete = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
      const catalog = vi.spyOn(client, "catalog").mockReturnValueOnce(obsolete.promise);
      const events = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const stream = vi.spyOn(bridge, "stream");
      let refreshing!: Promise<void>;
      act(() => {
        if (order === "refresh-first") refreshing = view.result.current.refresh();
        else streams.get("")!.event("catalog-invalidated", "{}");
      });
      await waitFor(() => expect(catalog).toHaveBeenCalledOnce());
      sessions[0].origin = origin;
      act(() => {
        if (order === "refresh-first") streams.get("")!.event("catalog-invalidated", "{}");
        else refreshing = view.result.current.refresh();
      });
      await waitFor(() => expect(view.result.current.excludedSessionIds.has("first")).toBe(true));
      await act(async () => {
        obsolete.resolve(oldCatalog);
        await refreshing;
      });
      expect(view.result.current.sessions.map((session) => session.id)).toEqual(["second"]);
      expect(view.result.current.excludedSessionIds.has("first")).toBe(true);
      expect(view.result.current.selected).toBe(selected);
      if (selected) expect(view.result.current.controlReady).toBe(true);
      await act(async () => staleChoose("first"));
      expect(view.result.current.selected).toBe("");
      expect(events.mock.calls.some(([id]) => id === "first")).toBe(false);
      expect(live.mock.calls.some(([id]) => id === "first")).toBe(false);
      expect(stream.mock.calls.some(([id]) => id === "first")).toBe(false);
    },
  );

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "returns an embedded hidden deep link to the directory with a %s explanation",
    async (locale) => {
      const { client, sessions } = fixture();
      sessions[0].origin = "execution";
      const events = vi.spyOn(client, "events");
      const onSessionChange = vi.fn();
      render(
        <EmbeddedConversation
          client={client}
          locale={locale}
          sessionId="first"
          onSessionChange={onSessionChange}
        />,
      );
      await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith(undefined));
      expect(screen.getByText(catalogCopy[locale].excludedSession)).toBeVisible();
      expect(events).not.toHaveBeenCalled();
    },
  );
});

describe("history pagination refresh compatibility", () => {
  const row = (index: number): ConversationEvent => ({
    id: `history-${index}`,
    kind: "agent-message",
    content: `History ${index}`,
    attachment_count: 0,
    truncated: false,
  });
  const readPage = (history: ConversationEvent[], cursor?: string) => {
    const end = cursor ? Number(cursor.slice("history-".length)) : history.length;
    const start = Math.max(0, end - 50);
    return {
      events: history.slice(start, end),
      next_cursor: start ? `history-${start}` : undefined,
      warnings: [],
    };
  };

  it("seeks a to-do source after a cached visit refreshes with the same history cursor", async () => {
    const { client, streams } = fixture();
    const access = client.access.bind(client);
    vi.spyOn(client, "access").mockImplementation(async (...args) => ({
      ...(await access(...args)),
      taskSummaryVersion: 1,
    }));
    const empty = { count: 0, entries: [] };
    vi.spyOn(client, "taskSummary").mockResolvedValue({
      version: "todo-version",
      coverage: { complete: true, sources: [] },
      groups: {
        pendingApproval: empty,
        pendingAnswer: empty,
        running: empty,
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      userTodos: {
        count: 1,
        entries: [
          {
            id: "decision",
            number: 1,
            workspaceId: "workspace",
            revision: 1,
            title: "Confirm a cached source",
            kind: "decision",
            body: "Read an older turn",
            source: { state: "active", sessionId: "first", turnId: "older-turn" },
            state: "open",
            deferred: false,
            urgency: "blocking",
            createdAt: "2026-12-05T01:00:00Z",
            updatedAt: "2026-12-05T01:00:00Z",
          },
        ],
      },
    });
    const initial = { events: [row(1)], next_cursor: "older-cursor", warnings: [] };
    const old = { ...row(0), turn_id: "older-turn", kind: "user-message" as const };
    const latestStarted = deferred<void>();
    const latest = deferred<ConversationEventPage>();
    const olderCalls = vi.fn();
    let returning = false;
    vi.spyOn(client, "events").mockImplementation(async (id, cursor) => {
      if (id === "second") return { events: [row(2)], warnings: [] };
      if (cursor) {
        olderCalls(cursor);
        return { events: [old], warnings: [] };
      }
      if (!returning) return initial;
      latestStarted.resolve();
      return latest.promise;
    });
    let open: Promise<void> | undefined;
    function Harness() {
      const session = useSessionController({ client, embedded: true });
      const choose = (id: string) => {
        open = session.choose(id);
      };
      return (
        <UserTodoProvider client={client} access={session.access}>
          {session.sessions.length > 0 && (
            <>
              <button onClick={() => choose("first")}>Open first</button>
              <button onClick={() => choose("second")}>Open second</button>
            </>
          )}
          <UserTodoHome locale="en-US" workspaces={[]} onNavigate={choose} />
          {session.selected && (
            <SessionDetail
              layout="web"
              sessionId={session.selected}
              sourceJumpEnabled
              locale="en-US"
              labels={dictionaries["en-US"]}
              viewportRef={session.scroll}
              jumpLabel="Back to bottom"
              composer={null}
              history={{
                page: session.page,
                loadEarlier: session.earlier,
                loadingEarlier: session.loadingEarlier,
                paginationReady: session.historyPaginationReady,
              }}
            />
          )}
        </UserTodoProvider>
      );
    }
    renderReader(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Open first" }));
    await act(() => open!);
    expect(screen.getByText("History 1")).toBeVisible();
    // Make the next visit a cold stream while preserving the transcript cache.
    act(() => streams.get("first")!.error(new Error("stream disconnected")));
    fireEvent.click(screen.getByRole("button", { name: "Open second" }));
    await act(() => open!);

    returning = true;
    fireEvent.click(screen.getByRole("button", { name: "View thread" }));
    await act(() => latestStarted.promise);
    expect(screen.getByText("History 1")).toBeVisible();
    expect(olderCalls).not.toHaveBeenCalled();

    await act(async () => {
      latest.resolve({ ...initial, events: [row(3)] });
      await open;
    });
    expect(olderCalls.mock.calls).toEqual([["older-cursor"]]);
    expect(screen.getByText("History 0")).toBeVisible();
  });

  it("loads past tool-only windows and keeps earlier pages when a continuation fails", async () => {
    const { client } = fixture();
    const final = { ...row(5), turn_id: "current", message_phase: "final_answer" as const };
    const tool = { ...row(4), turn_id: "current", kind: "tool-summary" as const };
    const older = { ...row(3), turn_id: "older", message_phase: "final_answer" as const };
    const events = vi
      .spyOn(client, "events")
      .mockResolvedValueOnce({ events: [final], next_cursor: "page-1", warnings: [] })
      .mockResolvedValueOnce({ events: [tool], next_cursor: "page-2", warnings: [] })
      .mockRejectedValueOnce(new Error("History page failed"))
      .mockResolvedValueOnce({ events: [older], warnings: [] });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));

    await act(async () => view.result.current.earlier());
    expect(events.mock.calls.slice(1)).toEqual([
      ["first", "page-1"],
      ["first", "page-2"],
    ]);
    expect(view.result.current.page?.events).toEqual([tool, final]);
    expect(view.result.current.page?.next_cursor).toBe("page-2");
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.loadingEarlier).toBe(false);

    await act(async () => view.result.current.earlier());
    expect(events).toHaveBeenLastCalledWith("first", "page-2");
    expect(view.result.current.page?.events).toEqual([older, tool, final]);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
  });

  it.each([
    { exhausted: false, strict: false },
    { exhausted: true, strict: false },
    { exhausted: false, strict: true },
    { exhausted: true, strict: true },
  ])(
    "retains the oldest loaded cursor after an overlapping ordinary refresh (exhausted: $exhausted, strict: $strict)",
    async ({ exhausted, strict }) => {
      const { client } = fixture();
      const history = Array.from({ length: exhausted ? 100 : 150 }, (_, index) => row(index));
      const events = vi
        .spyOn(client, "events")
        .mockImplementation(async (_id, cursor) => readPage(history, cursor));
      const view = renderHook(() => useSessionController({ client, embedded: true }), {
        wrapper: strict ? ({ children }) => <StrictMode>{children}</StrictMode> : undefined,
      });
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await act(async () => view.result.current.earlier());
      const oldest = exhausted ? undefined : "history-50";
      expect(view.result.current.page?.events).toEqual(history.slice(-100));
      expect(view.result.current.page?.next_cursor).toBe(oldest);

      await act(async () => view.result.current.refresh());

      expect(view.result.current.page?.events).toEqual(history.slice(-100));
      expect(view.result.current.page?.next_cursor).toBe(oldest);
      if (!exhausted) {
        await act(async () => view.result.current.earlier());
        expect(events).toHaveBeenLastCalledWith("first", "history-50");
        expect(view.result.current.page?.events).toEqual(history);
        expect(view.result.current.page?.next_cursor).toBeUndefined();
      }
      expect(view.result.current.error).toBe(false);
    },
  );

  it("clears static loaded history and its cursor when an ordinary refresh returns an empty page", async () => {
    const { client } = fixture();
    let history = Array.from({ length: 150 }, (_, index) => row(index));
    vi.spyOn(client, "events").mockImplementation(async (_id, cursor) => readPage(history, cursor));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual(history.slice(-100));
    expect(view.result.current.page?.next_cursor).toBe("history-50");

    history = [];
    await act(async () => view.result.current.refresh());

    expect(view.result.current.page?.events).toEqual([]);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
  });

  it("replaces static disjoint history and keeps the replacement's older pages reachable", async () => {
    const { client } = fixture();
    let history = Array.from({ length: 100 }, (_, index) => row(index));
    vi.spyOn(client, "events").mockImplementation(async (_id, cursor) => readPage(history, cursor));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual(history);
    expect(view.result.current.page?.next_cursor).toBeUndefined();

    history = Array.from({ length: 100 }, (_, index) => row(index + 100));
    await act(async () => view.result.current.refresh());

    expect(view.result.current.page?.events).toEqual(history.slice(-50));
    expect(view.result.current.page?.next_cursor).toBe("history-50");
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual(history);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
  });

  it("keeps all history reachable when pagination finishes before a disjoint ordinary refresh", async () => {
    const { client } = fixture();
    const initial = Array.from({ length: 150 }, (_, index) => row(index));
    const complete = Array.from({ length: 200 }, (_, index) => row(index));
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi
      .spyOn(client, "events")
      .mockResolvedValueOnce(readPage(initial))
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async (_id, cursor) => readPage(complete, cursor));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = view.result.current.refresh();
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual(initial.slice(50));
    expect(view.result.current.page?.next_cursor).toBe("history-50");
    await act(async () => {
      pending.resolve(readPage(complete));
      await refreshing;
    });

    // A full refresh may replace its visible window. Every omitted page must
    // still be reachable rather than skipped using coverage from that window.
    for (let read = 0; read < 6 && view.result.current.page?.next_cursor; read++)
      await act(async () => view.result.current.earlier());

    expect(view.result.current.page?.events).toEqual(complete);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.canSend).toBe(true);
  });

  it("places a delayed initial page before a newer disjoint invalidation page", async () => {
    const { client, streams } = fixture();
    const initial = Array.from({ length: 50 }, (_, index) => row(index));
    const complete = Array.from({ length: 150 }, (_, index) => row(index));
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi
      .spyOn(client, "events")
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async (_id, cursor) => readPage(complete, cursor));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "invalidate", { domains: ["history"] });
    await waitFor(() => expect(view.result.current.page?.events).toEqual(complete.slice(-50)));
    await act(async () => {
      pending.resolve(readPage(initial));
      await choosing;
    });

    expect(view.result.current.page?.events).toEqual([...initial, ...complete.slice(-50)]);
    for (let read = 0; read < 4 && view.result.current.page?.next_cursor; read++)
      await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual(complete);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
  });

  it("preserves newer full-refresh content, cursor and warnings when an older refresh settles", async () => {
    const { client } = fixture();
    const initial = Array.from({ length: 150 }, (_, index) => row(index));
    const complete = Array.from({ length: 200 }, (_, index) => row(index));
    const current = { ...readPage(complete), warnings: ["current-history-warning"] };
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi
      .spyOn(client, "events")
      .mockResolvedValueOnce(readPage(initial))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(current);
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    let olderRefresh!: Promise<void>;
    act(() => {
      olderRefresh = view.result.current.refresh();
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => view.result.current.refresh());
    expect(view.result.current.page).toEqual(current);

    await act(async () => {
      pending.resolve({ ...readPage(initial), warnings: ["obsolete-history-warning"] });
      await olderRefresh;
    });

    expect(view.result.current.page).toEqual(current);
    expect(view.result.current.canSend).toBe(true);
    expect(view.result.current.error).toBe(false);
  });

  it.each(["history invalidation", "native item"] as const)(
    "appends a cache recovery retry after a full refresh establishes history (%s)",
    async (supersedingEvent) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));

      const baseline = Array.from({ length: 100 }, (_, index) => row(index));
      const complete = Array.from({ length: 200 }, (_, index) => row(index));
      const nativeItem = { ...row(99), content: "Newer native content" };
      const visibleBaseline = baseline.slice(-50);
      if (supersedingEvent === "native item") visibleBaseline[49] = nativeItem;
      const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi
        .spyOn(client, "events")
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(readPage(baseline))
        .mockImplementation(async (_id, cursor) => readPage(complete, cursor));
      const stream = streams.get("first")!;
      emitSession(stream, 1, "snapshot", {
        live: view.result.current.live!,
        items: [],
        historyCacheEpoch: "replacement-cache",
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());

      await act(async () => view.result.current.refresh());
      expect(view.result.current.page?.events).toEqual(baseline.slice(-50));
      expect(view.result.current.page?.next_cursor).toBe("history-50");

      if (supersedingEvent === "history invalidation")
        emitSession(stream, 2, "invalidate", { domains: ["history"] });
      else emitSession(stream, 2, "item-upsert", nativeItem);
      await act(async () => pending.resolve(readPage(baseline)));
      await waitFor(() => expect(view.result.current.page?.events).toHaveLength(100));

      expect(events).toHaveBeenCalledTimes(3);
      expect(view.result.current.page?.events).toEqual([
        ...visibleBaseline,
        ...complete.slice(-50),
      ]);
      expect(view.result.current.page?.next_cursor).toBe("history-150");

      await act(async () => view.result.current.earlier());
      expect(events).toHaveBeenLastCalledWith("first", "history-150");
      expect(view.result.current.page?.events).toEqual([
        ...visibleBaseline,
        ...complete.slice(100),
      ]);
      expect(view.result.current.page?.next_cursor).toBe("history-100");
      await act(async () => view.result.current.earlier());
      expect(events).toHaveBeenLastCalledWith("first", "history-100");
      expect(view.result.current.page?.next_cursor).toBe("history-50");
      await act(async () => view.result.current.earlier());
      expect(events).toHaveBeenLastCalledWith("first", "history-50");
      expect(view.result.current.page?.events).toEqual([
        ...complete.slice(0, 50),
        ...visibleBaseline,
        ...complete.slice(100),
      ]);
      expect(view.result.current.page?.next_cursor).toBeUndefined();
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.canSend).toBe(true);
    },
  );

  it.each([
    { removal: "items", retainHistory: false },
    { removal: "turn", retainHistory: false },
    { removal: "items", retainHistory: true },
    { removal: "turn", retainHistory: true },
  ] as const)(
    "orders a cache recovery retry around surviving raw history and native content after $removal removal (retain history: $retainHistory)",
    async ({ removal, retainHistory }) => {
      const { client, sessions, streams } = fixture();
      sessions[0].agent = "codex";
      vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      }));
      const request = client.request.bind(client);
      const requests = vi
        .spyOn(client, "request")
        .mockImplementation((path, body, signal) =>
          path === "send"
            ? Promise.reject(new Error("send response lost"))
            : request(path, body, signal),
        );
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      act(() => view.result.current.setMessage("Send once"));
      await act(async () => view.result.current.control("send"));
      expect(view.result.current.notice).toBe("uncertain");
      const pendingControl = readPending(pendingScope("", "local"));

      const retained = retainHistory ? [{ ...row(0), turn_id: "retained-turn" }] : [];
      const removed = [
        { ...row(10), turn_id: "removed-turn" },
        { ...row(11), turn_id: "removed-turn" },
      ];
      const recovered = [
        { ...row(1), turn_id: "recovered-turn" },
        { ...row(2), turn_id: "recovered-turn" },
      ];
      const nativeTail = {
        ...row(20),
        id: "native-tail",
        turn_id: "new-turn",
        ephemeral: true,
      };
      const oldest = { ...row(-1), turn_id: "oldest-turn" };
      const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi
        .spyOn(client, "events")
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({
          events: [...retained, ...removed],
          next_cursor: "older-baseline",
          warnings: [],
        })
        .mockResolvedValueOnce({
          events: [...retained, ...recovered],
          next_cursor: "older-surviving",
          warnings: [],
        })
        .mockResolvedValue({ events: [oldest, ...retained], warnings: [] });
      const stream = streams.get("first")!;
      emitSession(stream, 1, "snapshot", {
        live: view.result.current.live!,
        items: [],
        historyCacheEpoch: "replacement-cache",
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());
      await act(async () => view.result.current.refresh());
      expect(view.result.current.page?.events).toEqual([...retained, ...removed]);

      const nativeLive = { ...view.result.current.live!, revision: 2 };
      emitSession(stream, 2, "snapshot", {
        live: nativeLive,
        items: [nativeTail],
        replaceItems: true,
        preserveItemsOutsideCoverage: true,
        ...(removal === "items"
          ? { removedItemIds: removed.map((item) => item.id) }
          : { removedTurnIds: ["removed-turn"] }),
        historyCacheEpoch: "replacement-cache",
      });
      expect(view.result.current.page?.events).toEqual([...retained, nativeTail]);
      await act(async () => pending.resolve({ events: removed, warnings: [] }));
      await waitFor(() => expect(events).toHaveBeenCalledTimes(3));
      await waitFor(() =>
        expect(view.result.current.page?.events).toEqual([...retained, ...recovered, nativeTail]),
      );
      const cursor = retainHistory ? "older-baseline" : "older-surviving";
      expect(view.result.current.page?.next_cursor).toBe(cursor);

      await act(async () => view.result.current.earlier());
      expect(events).toHaveBeenLastCalledWith("first", cursor);
      expect(view.result.current.page?.events).toEqual([
        oldest,
        ...retained,
        ...recovered,
        nativeTail,
      ]);
      expect(view.result.current.page?.next_cursor).toBeUndefined();
      expect(view.result.current.live?.revision).toBe(2);
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.canSend).toBe(true);
      expect(readPending(pendingScope("", "local"))).toEqual(pendingControl);
      expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    },
  );

  it("places a delayed initial page before a native tail with no shared history IDs", async () => {
    const { client, streams } = fixture();
    const initial = Array.from({ length: 50 }, (_, index) => row(index));
    const tail = { ...row(50), id: "native-tail" };
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi.spyOn(client, "events").mockReturnValueOnce(pending.promise);
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "item-upsert", tail);
    expect(view.result.current.page?.events).toEqual([tail]);
    await act(async () => {
      pending.resolve(readPage(initial));
      await choosing;
    });

    expect(view.result.current.page?.events).toEqual([...initial, tail]);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    expect(view.result.current.error).toBe(false);
  });

  it("shows history while the selected session's write receipt is still pending", async () => {
    const { client } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    const requestId = crypto.randomUUID();
    rememberPending(pendingScope(client.origin, "local"), {
      requestId,
      sessionId: "first",
      kind: "send",
    });
    const pending = deferred<Awaited<ReturnType<WebClient["receipt"]>>>();
    vi.spyOn(client, "receipt").mockReturnValue(pending.promise);
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });

    await waitFor(() => expect(view.result.current.page?.events[0]?.id).toBe("first-history"));
    expect(view.result.current.selectedOutcomes).toMatchObject([{ requestId }]);
    expect(view.result.current.canSend).toBe(true);
    await act(async () => {
      pending.resolve({ found: false, requestId });
      await choosing;
    });
  });

  it("places the first successful busy-selection baseline before an already delivered native tail", async () => {
    const { client, streams } = fixture();
    const history = Array.from({ length: 50 }, (_, index) => row(index));
    const tail = { ...row(50), id: "native-tail" };
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi
      .spyOn(client, "events")
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"))
      .mockImplementation(async (_id, cursor) => readPage(history, cursor));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "item-upsert", tail);
    await act(async () => {
      pending.reject(new ApiError(409, "operation_busy", "not-dispatched"));
      await choosing;
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    expect(view.result.current.page?.events).toEqual([tail]);
    expect(view.result.current.canSend).toBe(false);

    await act(async () =>
      streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );

    await waitFor(() => expect(view.result.current.page?.events).toEqual([...history, tail]));
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(events).toHaveBeenCalledTimes(3);
    expect(view.result.current.error).toBe(false);
  });
});

describe("busy full-refresh recovery", () => {
  it("applies a valid running read alongside receipt-only stream activity", async () => {
    const { client, streams } = fixture(false, { executionMode: "claude-managed" });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const idle = view.result.current.live!;
    expect(idle.status).toBe("idle");

    const liveStarted = deferred<void>(),
      reply = deferred<Live>();
    vi.spyOn(client, "live").mockImplementationOnce(() => {
      liveStarted.resolve();
      return reply.promise;
    });
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = view.result.current.refresh(true);
      await liveStarted.promise;
    });
    const stream = streams.get("first")!;
    emitSession(stream, 1, "invalidate", { domains: ["receipts"] });
    emitSession(stream, 2, "state", { reconciliation: { phase: "unconfirmed" } });
    await act(async () => {
      reply.resolve({
        ...idle,
        status: "running",
        revision: idle.revision + 1,
        sendEnabled: false,
        stopEnabled: true,
        turnId: "external-turn",
      });
      await refresh;
    });
    expect(view.result.current.live).toMatchObject({ status: "running", turnId: "external-turn" });
    expect(view.result.current.canStop).toBe(true);
  });

  it("inserts empty-scan history before the native tail and restores the original cursor", async () => {
    const { client, streams } = fixture();
    const row = (id: string): ConversationEvent => ({
      id,
      kind: "agent-message",
      content: id,
      attachment_count: 0,
      truncated: false,
    });
    const [a, b, e, f, g] = ["a", "b", "e", "f", "g"].map(row);
    const events = vi
      .spyOn(client, "events")
      .mockResolvedValueOnce({ events: [a, b], next_cursor: "oldest", warnings: [] })
      .mockImplementation(async (_id, cursor) => {
        if (cursor === "scan") return { events: [e, f], next_cursor: "connect-old", warnings: [] };
        if (cursor === "connect-old")
          return { events: [a, b], next_cursor: "provider-older", warnings: [] };
        // A bounded transcript scan can return no visible records and still
        // have a continuation. The native tail has not reached persistence yet.
        return { events: [], next_cursor: "scan", warnings: ["TRANSCRIPT_SCAN_BUDGET"] };
      });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    emitSession(streams.get("first")!, 1, "item-upsert", g);
    events.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
    await act(async () => view.result.current.refresh());
    await act(async () =>
      streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );
    await waitFor(() => expect(view.result.current.page?.next_cursor).toBe("scan"));
    expect(view.result.current.page?.events).toEqual([a, b, g]);
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual([a, b, e, f, g]);
    expect(view.result.current.page?.next_cursor).toBe("connect-old");
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toEqual([a, b, e, f, g]);
    expect(view.result.current.page?.next_cursor).toBe("oldest");
    expect(view.result.current.error).toBe(false);
  });

  it.each([
    { toolCount: 2, exhausted: false },
    { toolCount: 26, exhausted: true },
    { toolCount: 76, exhausted: false },
  ])(
    "recovers ordered ACP history across a busy refresh ($toolCount tools, exhausted: $exhausted)",
    async ({ toolCount, exhausted }) => {
      const { client, streams } = fixture();
      const row = (id: string): ConversationEvent => ({
        id,
        kind: "agent-message",
        content: id,
        attachment_count: 0,
        truncated: false,
      });
      const old = Array.from({ length: exhausted ? 100 : 150 }, (_, index) => row(`old-${index}`));
      const loaded = old.slice(-100);
      const previousCursor = exhausted ? undefined : "old-50";
      const tools = Array.from({ length: toolCount }, (_, index): ConversationEvent => ({
        ...row(`call-${index}`),
        kind: "tool-summary",
        tool_name: "read",
        tool_status: "completed",
      }));
      const final = row("final-answer");
      const appended = [
        ...tools.flatMap((item) => [item, { ...item, id: `${item.id}-result` }]),
        final,
      ];
      const complete = [...old, ...appended];
      const events = vi
        .spyOn(client, "events")
        .mockResolvedValueOnce({
          events: old.slice(-50),
          next_cursor: `old-${old.length - 50}`,
          warnings: [],
        })
        .mockResolvedValueOnce({
          events: loaded.slice(0, 50),
          next_cursor: previousCursor,
          warnings: [],
        })
        .mockImplementation(async (_id, cursor) => {
          const end = cursor ? Number(cursor.split("-")[1]) : complete.length;
          const start = Math.max(0, end - 50);
          return {
            events: complete.slice(start, end),
            next_cursor: start ? `new-${start}` : undefined,
            warnings: [],
          };
        });
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await act(async () => view.result.current.earlier());
      expect(view.result.current.page?.events).toEqual(loaded);
      let seq = 1;
      for (const item of [...tools, final])
        emitSession(streams.get("first")!, seq++, "item-upsert", item);
      events.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
      await act(async () => view.result.current.refresh());
      await act(async () =>
        streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
      );
      await waitFor(() =>
        expect(
          view.result.current.page?.events.some(
            (item) => item.id === `call-${toolCount - 1}-result`,
          ),
        ).toBe(true),
      );
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      // A bounded latest page may omit early results. They must be backfilled
      // automatically or remain reachable from the returned historical cursor.
      for (
        let page = 0;
        page < 5 && !view.result.current.page?.events.some((item) => item.id === "call-0-result");
        page++
      ) {
        if (!view.result.current.page?.next_cursor) break;
        await act(async () => view.result.current.earlier());
      }
      const ids = view.result.current.page!.events.map((item) => item.id);
      const expected = [...loaded, ...appended].map((item) => item.id);
      expect(ids.filter((id) => expected.includes(id))).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
      expect(view.result.current.page?.next_cursor).toBe(previousCursor);
      expect(view.result.current.error).toBe(false);
    },
  );

  it.each(["cache-reset", "selection"] as const)(
    "discards an in-flight history gap after %s replaces its scope",
    async (replacement) => {
      const { client, streams } = fixture();
      const row = (id: string): ConversationEvent => ({
        id,
        kind: "agent-message",
        content: id,
        attachment_count: 0,
        truncated: false,
      });
      const old = Array.from({ length: 100 }, (_, index) => row(`old-${index}`));
      const tools = Array.from({ length: 26 }, (_, index): ConversationEvent => ({
        ...row(`call-${index}`),
        kind: "tool-summary",
        tool_name: "read",
        tool_status: "completed",
      }));
      const final = row("final-answer");
      const complete = [
        ...old,
        ...tools.flatMap((item) => [item, { ...item, id: `${item.id}-result` }]),
        final,
      ];
      const gap = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const fresh = row("replacement-history");
      let gapStarted = false;
      let replaced = false;
      const events = vi
        .spyOn(client, "events")
        .mockResolvedValueOnce({ events: old.slice(50), next_cursor: "old-50", warnings: [] })
        .mockResolvedValueOnce({ events: old.slice(0, 50), warnings: [] })
        .mockImplementation(async (id, cursor) => {
          if (replaced || id === "second") return { events: [fresh], warnings: [] };
          if (cursor?.startsWith("new-")) {
            gapStarted = true;
            return gap.promise;
          }
          return { events: complete.slice(-50), next_cursor: "new-103", warnings: [] };
        });
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await act(async () => view.result.current.earlier());
      let seq = 1;
      for (const item of [...tools, final])
        emitSession(streams.get("first")!, seq++, "item-upsert", item);
      events.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
      await act(async () => view.result.current.refresh());
      await act(async () =>
        streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
      );
      await waitFor(() =>
        expect(gapStarted || view.result.current.page?.next_cursor?.startsWith("new-")).toBe(true),
      );
      let paging: Promise<void> | undefined;
      if (!gapStarted)
        act(() => {
          paging = view.result.current.earlier();
        });
      await waitFor(() => expect(gapStarted).toBe(true));
      replaced = true;
      if (replacement === "selection") await act(async () => view.result.current.choose("second"));
      else
        emitSession(streams.get("first")!, seq, "snapshot", {
          live: view.result.current.live!,
          items: [],
          historyCacheEpoch: "replacement-cache",
        });
      await waitFor(() => expect(view.result.current.page?.events).toEqual([fresh]));
      await act(async () => {
        gap.resolve({ events: complete.slice(53, 103), next_cursor: "new-53", warnings: [] });
        await paging;
      });
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(view.result.current.selected).toBe(replacement === "selection" ? "second" : "first");
      expect(view.result.current.page?.events).toEqual([fresh]);
      expect(view.result.current.page?.next_cursor).toBeUndefined();
      expect(view.result.current.error).toBe(false);
    },
  );

  it.each([
    { coverage: "overlap", exhausted: false, trigger: "invalidation" },
    { coverage: "disjoint", exhausted: false, trigger: "invalidation" },
    { coverage: "native-tools", exhausted: false, trigger: "invalidation" },
    { coverage: "disjoint", exhausted: true, trigger: "invalidation" },
    { coverage: "disjoint", exhausted: false, trigger: "direct-refresh" },
  ] as const)(
    "preserves loaded pages during busy history recovery ($coverage, exhausted: $exhausted, $trigger)",
    async ({ coverage, exhausted, trigger }) => {
      const { client, streams } = fixture();
      const row = (index: number): ConversationEvent => ({
        id: `history-${index}`,
        kind: "agent-message",
        content: `History ${index}`,
        attachment_count: 0,
        truncated: false,
      });
      const older = Array.from({ length: 50 }, (_, index) => row(index - 50));
      const initial = Array.from({ length: 50 }, (_, index) => row(index));
      const tools = Array.from({ length: 25 }, (_, index): ConversationEvent => ({
        ...row(index),
        id: `call-${index}`,
        kind: "tool-summary",
        tool_name: "read",
        tool_status: "completed",
      }));
      const final = { ...row(100), id: "final-answer" };
      const latest =
        coverage === "native-tools"
          ? [...tools.flatMap((tool) => [tool, { ...tool, id: `${tool.id}-result` }]), final].slice(
              1,
            )
          : Array.from({ length: 50 }, (_, index) =>
              row(index + (coverage === "overlap" ? 25 : 50)),
            );
      const events = vi
        .spyOn(client, "events")
        .mockResolvedValueOnce({ events: initial, next_cursor: "older", warnings: [] })
        .mockResolvedValueOnce({
          events: older,
          next_cursor: exhausted ? undefined : "oldest",
          warnings: [],
        })
        .mockImplementation(async (_id, cursor) =>
          cursor === "new-window"
            ? {
                events: coverage === "native-tools" ? [...initial.slice(1), tools[0]] : initial,
                next_cursor: "older",
                warnings: [],
              }
            : { events: latest, next_cursor: "new-window", warnings: [] },
        );
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await act(async () => view.result.current.earlier());
      expect(view.result.current.page?.events).toHaveLength(100);
      const stream = streams.get("first")!;
      let seq = 1;
      if (coverage === "native-tools") {
        // ACP streams publish toolCallId, while persisted history additionally
        // contains toolCallId-result. Deliver every live item before the read.
        for (const item of [...tools, final]) emitSession(stream, seq++, "item-upsert", item);
        expect(view.result.current.page?.events.some((item) => item.id === "final-answer")).toBe(
          true,
        );
        expect(view.result.current.page?.events.some((item) => item.id === "call-0-result")).toBe(
          false,
        );
      }
      events.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
      if (trigger === "direct-refresh") {
        await act(async () => view.result.current.refresh());
        expect(view.result.current.page?.events).toEqual([...older, ...initial]);
        expect(view.result.current.page?.next_cursor).toBe("oldest");
        expect(view.result.current.canSend).toBe(false);
        // This recovery waits for settlement instead of immediately entering
        // through a selected history invalidation's readBusy fallback.
        await act(async () =>
          streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
        );
      } else emitSession(stream, seq, "invalidate", { domains: ["history"] });
      await waitFor(() =>
        expect(view.result.current.page?.events).toEqual(expect.arrayContaining(latest)),
      );
      expect(view.result.current.page?.events).toEqual(
        expect.arrayContaining([...older, ...initial]),
      );
      // A disjoint latest window has an unverified gap even if the old history
      // reached its beginning. Bridge that window before restoring its cursor.
      if (view.result.current.page?.next_cursor === "new-window")
        await act(async () => view.result.current.earlier());
      expect(view.result.current.page?.events).toEqual(
        expect.arrayContaining([...older, ...initial, ...latest]),
      );
      expect(view.result.current.page?.next_cursor).toBe(exhausted ? undefined : "oldest");
      const ids = view.result.current.page!.events.map((item) => item.id);
      expect(new Set(ids).size).toBe(ids.length);
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(view.result.current.error).toBe(false);
    },
  );

  it("keeps the first history cursor when busy selection already has native items", async () => {
    const { client, streams } = fixture();
    const item: ConversationEvent = {
      id: "native-reply",
      kind: "agent-message",
      content: "Live reply before history loads",
      attachment_count: 0,
      truncated: false,
    };
    const initial = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi
      .spyOn(client, "events")
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValue({ events: [item], next_cursor: "first-history-older", warnings: [] });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "item-upsert", item);
    expect(view.result.current.page?.events).toEqual([item]);
    expect(view.result.current.page?.next_cursor).toBeUndefined();
    await act(async () => {
      initial.reject(new ApiError(409, "operation_busy", "not-dispatched"));
      await choosing;
    });
    await waitFor(() => expect(view.result.current.page?.next_cursor).toBe("first-history-older"));
    expect(view.result.current.page?.events).toEqual([item]);
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(view.result.current.error).toBe(false);
  });

  it("discards loaded pages and an in-flight busy recovery when the history cache changes", async () => {
    const { client, streams } = fixture();
    const row = (id: string): ConversationEvent => ({
      id,
      kind: "agent-message",
      content: id,
      attachment_count: 0,
      truncated: false,
    });
    const expired = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const fresh = row("fresh-cache-item");
    const events = vi
      .spyOn(client, "events")
      .mockResolvedValueOnce({ events: [row("initial")], next_cursor: "older", warnings: [] })
      .mockResolvedValueOnce({ events: [row("old-page")], next_cursor: "oldest", warnings: [] })
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"))
      .mockReturnValueOnce(expired.promise)
      .mockResolvedValue({ events: [fresh], next_cursor: "fresh-older", warnings: [] });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await act(async () => view.result.current.earlier());
    expect(view.result.current.page?.events).toHaveLength(2);
    emitSession(streams.get("first")!, 1, "invalidate", { domains: ["history"] });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(4));
    emitSession(streams.get("first")!, 2, "snapshot", {
      live: view.result.current.live!,
      items: [],
      historyCacheEpoch: "fresh-cache",
    });
    await waitFor(() => expect(view.result.current.page?.events).toEqual([fresh]));
    await act(async () => {
      expired.resolve({ events: [row("expired-response")], next_cursor: "expired", warnings: [] });
    });
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(view.result.current.page?.events).toEqual([fresh]);
    expect(view.result.current.page?.next_cursor).toBe("fresh-older");
    expect(view.result.current.error).toBe(false);
  });

  it.each(["turn", "item"] as const)(
    "honors native %s removal while busy recovery preserves surviving pages",
    async (removal) => {
      const { client, streams } = fixture();
      const row = (id: string, turn: string): ConversationEvent => ({
        id,
        turn_id: turn,
        kind: "agent-message",
        content: id,
        attachment_count: 0,
        truncated: false,
      });
      const removed = [row("removed-old", "removed-turn"), row("removed-current", "removed-turn")];
      const retained = [row("retained-old", "kept-turn"), row("retained-current", "kept-turn")];
      const fresh = row("new-result", "new-turn");
      vi.spyOn(client, "events")
        .mockResolvedValueOnce({
          events: [removed[1], retained[1]],
          next_cursor: "older",
          warnings: [],
        })
        .mockResolvedValueOnce({
          events: [removed[0], retained[0]],
          next_cursor: "oldest",
          warnings: [],
        })
        .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"))
        // Persistence can still contain a row already removed by native state.
        .mockResolvedValue({
          events: [...removed, fresh],
          next_cursor: "new-window",
          warnings: [],
        });
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await act(async () => view.result.current.earlier("removed-turn"));
      expect(view.result.current.page?.events).toHaveLength(4);
      emitSession(streams.get("first")!, 1, "snapshot", {
        live: view.result.current.live!,
        items: [],
        replaceItems: true,
        preserveItemsOutsideCoverage: true,
        ...(removal === "turn"
          ? { removedTurnIds: ["removed-turn"] }
          : { removedItemIds: removed.map((item) => item.id) }),
      });
      expect(view.result.current.page?.events).toEqual(retained);
      emitSession(streams.get("first")!, 2, "invalidate", { domains: ["history"] });
      await waitFor(() => expect(view.result.current.page?.events).toContainEqual(fresh));
      expect(view.result.current.page?.events).toEqual([...retained, fresh]);
      expect(view.result.current.page?.next_cursor).toBe("oldest");
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
    },
  );

  it("recovers the selected conversation when a different conversation settles", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const admission = holdCatalogAdmission(client);
    await act(async () => view.result.current.refresh());
    expect(admission.catalog).toHaveBeenCalledTimes(3);
    expect(view.result.current.canSend).toBe(false);
    const history = vi.spyOn(client, "events");
    const live = vi
      .spyOn(client, "live")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
    admission.release();
    await act(async () =>
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );
    expect(live).toHaveBeenCalledOnce();
    expect(view.result.current.canSend).toBe(false);
    // The shared admission is now held by a command on another conversation.
    // Its settlement has no matching notification on the selected stream.
    await act(async () =>
      streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "second" })),
    );
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(history).toHaveBeenCalledOnce();
    expect(live).toHaveBeenCalledTimes(2);
    expect(view.result.current.selected).toBe("first");
    expect(view.result.current.error).toBe(false);
  });

  it("silently recovers one transient busy catalog read without a host event or command replay", async () => {
    const { client } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const requests = vi.spyOn(client, "request");
    const catalog = vi
      .spyOn(client, "catalog")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
    await act(async () => view.result.current.refresh());
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(view.result.current.canSend).toBe(true);
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.selected).toBe("first");
    expect(
      requests.mock.calls.filter(([path]) =>
        ["send", "stop", "approve", "answer", "managed/action"].includes(path),
      ),
    ).toEqual([]);
  });

  it("recovers from a delayed busy calibration after another conversation wakes a fresh refresh", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const admission = holdCatalogAdmission(client);
    await act(async () => view.result.current.refresh());
    expect(admission.catalog).toHaveBeenCalledTimes(3);
    expect(view.result.current.canSend).toBe(false);
    const delayedBusy = deferred<never>();
    const live = vi.spyOn(client, "live").mockReturnValueOnce(delayedBusy.promise);
    const history = vi.spyOn(client, "events");
    admission.release();
    await act(async () =>
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );
    expect(live).toHaveBeenCalledOnce();
    // The selected HTTP response is delayed in transit. The other command
    // settles, and the subsequent complete refresh can already read fresh idle.
    await act(async () =>
      streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "second" })),
    );
    await waitFor(() => expect(history).toHaveBeenCalledOnce());
    expect(live).toHaveBeenCalledTimes(2);
    await act(async () =>
      delayedBusy.reject(new ApiError(409, "operation_busy", "not-dispatched")),
    );
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(view.result.current.error).toBe(false);
    const settledReads = { history: history.mock.calls.length, live: live.mock.calls.length };
    await act(async () => {});
    expect(history).toHaveBeenCalledTimes(settledReads.history);
    expect(live).toHaveBeenCalledTimes(settledReads.live);
  });

  it("retains full-refresh recovery when settlement collides with another busy command", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const access = vi.spyOn(client, "access");
    const history = vi.spyOn(client, "events");
    const admission = holdCatalogAdmission(client);
    await act(async () => view.result.current.refresh());
    expect(admission.catalog).toHaveBeenCalledTimes(3);
    expect(view.result.current.canSend).toBe(false);
    const nativeLive = client.live.bind(client);
    let nextCommandBusy = true;
    const live = vi
      .spyOn(client, "live")
      .mockImplementation((id) =>
        nextCommandBusy
          ? Promise.reject(new ApiError(409, "operation_busy", "not-dispatched"))
          : nativeLive(id),
      );
    const settle = () => {
      const data = JSON.stringify({ sessionId: "first" });
      streams.get("")!.event("control-changed", data);
      streams.get("first")!.event("control-changed", data);
    };
    admission.release();
    await act(async () => settle());
    await waitFor(() => expect(live).toHaveBeenCalled());
    expect(view.result.current.canSend).toBe(false);
    const busyReads = { history: history.mock.calls.length, live: live.mock.calls.length };
    await act(async () => {});
    expect(history).toHaveBeenCalledTimes(busyReads.history);
    expect(live).toHaveBeenCalledTimes(busyReads.live);
    const accessBefore = access.mock.calls.length;
    nextCommandBusy = false;
    await act(async () => settle());
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(access.mock.calls.length).toBeGreaterThan(accessBefore);
    expect(history.mock.calls.length).toBeGreaterThan(busyReads.history);
    expect(live.mock.calls.length).toBeGreaterThan(busyReads.live);
    expect(view.result.current.error).toBe(false);
    const settledReads = { history: history.mock.calls.length, live: live.mock.calls.length };
    await act(async () => {});
    expect(history).toHaveBeenCalledTimes(settledReads.history);
    expect(live).toHaveBeenCalledTimes(settledReads.live);
  });

  it("does not enable from an old refresh after selected control calibration becomes busy", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const oldHistory = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const history = vi.spyOn(client, "events").mockReturnValueOnce(oldHistory.promise);
    const live = vi.spyOn(client, "live");
    const access = vi.spyOn(client, "access");
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = view.result.current.refresh();
    });
    await waitFor(() => {
      expect(history).toHaveBeenCalledOnce();
      expect(live).toHaveBeenCalledOnce();
    });
    await act(async () => {});
    // The old full refresh already received idle. A newer admission-busy
    // control read invalidates that evidence before its history read completes.
    live.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
    await act(async () =>
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
    );
    expect(live).toHaveBeenCalledTimes(2);
    await act(async () => {
      oldHistory.resolve({ events: [], warnings: [] });
      await refreshing;
    });
    expect(view.result.current.canSend).toBe(false);
    expect(history).toHaveBeenCalledOnce();
    const accessBefore = access.mock.calls.length;
    await act(async () => {
      const data = JSON.stringify({ sessionId: "first" });
      streams.get("")!.event("control-changed", data);
      streams.get("first")!.event("control-changed", data);
    });
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(access.mock.calls.length).toBeGreaterThan(accessBefore);
    expect(history).toHaveBeenCalledTimes(2);
    expect(view.result.current.error).toBe(false);
  });

  it.each(["live", "events"] as const)(
    "does not conceal a real sibling failure after the %s refresh read is busy",
    async (blockedStage) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const failure = deferred<never>();
      const history = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const reads = { events: history, live };
      reads[blockedStage].mockRejectedValueOnce(
        new ApiError(409, "operation_busy", "not-dispatched"),
      );
      reads[blockedStage === "live" ? "events" : "live"].mockReturnValueOnce(failure.promise);
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = view.result.current.refresh();
      });
      await waitFor(() => {
        expect(history).toHaveBeenCalledOnce();
        expect(live).toHaveBeenCalledOnce();
      });
      await act(async () => {
        failure.reject(new Error("genuine sibling read failure"));
        await refreshing;
      });
      expect(view.result.current.error).toBe(true);
      await act(async () => streams.get("")!.event("control-changed", "{}"));
      expect(history).toHaveBeenCalledOnce();
      expect(live).toHaveBeenCalledOnce();
      expect(view.result.current.error).toBe(true);
      expect(view.result.current.canSend).toBe(false);
    },
  );

  it.each(["catalog-invalidated", "reconnect"])(
    "rechecks access, history and live after a busy refresh receives %s",
    async (trigger) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const access = vi.spyOn(client, "access");
      const history = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const admission = holdCatalogAdmission(client);
      await act(async () => view.result.current.refresh());
      expect(admission.catalog).toHaveBeenCalledTimes(3);
      expect(view.result.current.canSend).toBe(false);
      admission.release();
      act(() => {
        if (trigger === "reconnect") streams.get("")!.open();
        else streams.get("")!.event(trigger, "{}");
      });
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(access.mock.calls.length).toBeGreaterThan(1);
      expect(history).toHaveBeenCalled();
      expect(live).toHaveBeenCalled();
      expect(view.result.current.error).toBe(false);
    },
  );

  it.each(["catalog", "live", "events"] as const)(
    "does not consume settlement arriving before the busy %s response",
    async (stage) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const pending = deferred<never>();
      const blocked = vi.spyOn(client, stage).mockReturnValueOnce(pending.promise);
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = view.result.current.refresh();
      });
      await waitFor(() => expect(blocked).toHaveBeenCalledOnce());
      await act(async () => {
        streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
      });
      expect(view.result.current.canSend).toBe(false);
      await act(async () => {
        pending.reject(new ApiError(409, "operation_busy", "not-dispatched"));
        await refreshing;
      });
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(view.result.current.error).toBe(false);
      expect(blocked.mock.calls.length).toBeGreaterThan(1);
    },
  );

  it("waits for another event if full-refresh recovery is still busy", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const history = vi
      .spyOn(client, "events")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"))
      .mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
    await act(async () => view.result.current.refresh());
    act(() => streams.get("")!.event("catalog-invalidated", "{}"));
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(history).toHaveBeenCalledTimes(2);
    expect(view.result.current.canSend).toBe(false);
    act(() => streams.get("")!.event("control-changed", "{}"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    expect(history).toHaveBeenCalledTimes(3);
    expect(view.result.current.error).toBe(false);
  });

  it.each(["selection", "refresh"] as const)(
    "does not release a newer %s while the previous busy refresh waits for settlement",
    async (replacement) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const admission = holdCatalogAdmission(client);
      await act(async () => view.result.current.refresh(true));
      expect(admission.catalog).toHaveBeenCalledTimes(3);
      expect(view.result.current.canSend).toBe(false);
      admission.release();
      if (replacement === "selection") await act(async () => view.result.current.choose("second"));
      const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const history = vi.spyOn(client, "events").mockReturnValueOnce(pending.promise);
      let replacementRead!: Promise<void>;
      act(() => {
        replacementRead = view.result.current.refresh();
      });
      await waitFor(() => expect(history).toHaveBeenCalledOnce());
      await act(async () => {
        streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
      });
      expect(history).toHaveBeenCalledOnce();
      expect(view.result.current.canSend).toBe(false);
      await act(async () => {
        pending.resolve({ events: [], warnings: [] });
        await replacementRead;
      });
      expect(view.result.current.selected).toBe(replacement === "selection" ? "second" : "first");
      expect(view.result.current.canSend).toBe(true);
    },
  );

  it.each(["revocation", "boot change"])(
    "does not recover the previous scope after %s",
    async (change) => {
      const { client, streams, host } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const admission = holdCatalogAdmission(client);
      await act(async () => view.result.current.refresh());
      expect(admission.catalog).toHaveBeenCalledTimes(3);
      expect(view.result.current.canSend).toBe(false);
      const access = vi.spyOn(client, "access");
      const history = vi.spyOn(client, "events");
      const oldGlobal = streams.get("")!;
      admission.release();
      await act(async () => {
        if (change === "revocation") oldGlobal.event("access-ended", "{}");
        else {
          host.bootId = "replacement-boot";
          oldGlobal.event("access-changed", "{}");
        }
      });
      await waitFor(() => expect(view.result.current.selected).toBe(""));
      await act(async () => oldGlobal.event("control-changed", "{}"));
      expect(history).not.toHaveBeenCalled();
      expect(view.result.current.canSend).toBe(false);
      if (change === "revocation") {
        expect(view.result.current.access?.status).toBe("ended");
        expect(access).not.toHaveBeenCalled();
      } else expect(view.result.current.access?.bootId).toBe("replacement-boot");
    },
  );

  it.each([false, true])(
    "only releases the read fence after a complete automatic read (durable: %s)",
    async (durable) => {
      const { client, streams, sessions } = fixture();
      sessions[0].agent = durable ? "codex" : "cursor";
      vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const sending = deferred<never>();
      const request = client.request.bind(client);
      const requests = vi
        .spyOn(client, "request")
        .mockImplementation((path, body, signal) =>
          path === "send" ? sending.promise : request(path, body, signal),
        );
      act(() => view.result.current.setMessage("Dispatch once"));
      let sent!: ReturnType<typeof view.result.current.control>;
      act(() => {
        sent = view.result.current.control("send");
      });
      await waitFor(() =>
        expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1),
      );
      const admission = holdCatalogAdmission(client);
      await act(async () => view.result.current.refresh(true));
      expect(admission.catalog).toHaveBeenCalledTimes(3);
      expect(view.result.current.canSend).toBe(false);
      await act(async () => {
        sending.reject(new Error("send response lost after manual refresh"));
        await sent;
      });
      expect(view.result.current.notice).toBe("uncertain");
      const pending = readPending(pendingScope("", "local"));
      expect(pending).toHaveLength(durable ? 1 : 0);
      admission.release();
      await act(async () => {
        streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
        streams.get("")!.event("catalog-invalidated", "{}");
      });
      emitSession(streams.get("first")!, 1, "state", { revision: 2 });
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(view.result.current.blocksOutcome("send")).toBe(false);
      expect(readPending(pendingScope("", "local"))).toEqual(pending);
      expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    },
  );

  it.each([
    { stage: "catalog", manual: false },
    { stage: "catalog", manual: true },
    { stage: "live", manual: false },
    { stage: "live", manual: true },
    { stage: "events", manual: false },
    { stage: "events", manual: true },
  ] as const)(
    "recalibrates a busy $stage read after control settlement (manual: $manual)",
    async ({ stage, manual }) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const access = vi.spyOn(client, "access");
      const history = vi.spyOn(client, "events");
      const live = vi.spyOn(client, "live");
      const admission = stage === "catalog" ? holdCatalogAdmission(client) : undefined;
      const catalog = admission?.catalog ?? vi.spyOn(client, "catalog");
      const blocked = { catalog, live, events: history }[stage];
      if (!admission)
        blocked.mockRejectedValueOnce(new ApiError(409, "operation_busy", "not-dispatched"));
      await act(async () => view.result.current.refresh(manual));
      const expectedReads = stage === "catalog" ? 3 : 1;
      expect(blocked).toHaveBeenCalledTimes(expectedReads);
      expect(view.result.current.canSend).toBe(false);
      await act(async () => {});
      // Exhausted catalog retries must wait for a host event, never spin on
      // the same admission. History/live reads retain their event-only recovery.
      expect(blocked).toHaveBeenCalledTimes(expectedReads);
      const readsBefore = {
        access: access.mock.calls.length,
        history: history.mock.calls.length,
        live: live.mock.calls.length,
      };
      admission?.release();
      act(() => streams.get("")!.event("control-changed", JSON.stringify({ sessionId: "first" })));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      expect(access.mock.calls.length).toBeGreaterThan(readsBefore.access);
      expect(history.mock.calls.length).toBeGreaterThan(readsBefore.history);
      expect(live.mock.calls.length).toBeGreaterThan(readsBefore.live);
      expect(view.result.current.page?.events[0].content).toBe("first history");
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.online).toBe(true);
    },
  );
});

describe("event-driven refresh completion", () => {
  it("recovers catalog and controls after an admission-busy read and final invalidation", async () => {
    const { client, sessions, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    await waitFor(() => expect(view.result.current.canSend).toBe(true));
    const { catalog, release } = holdCatalogAdmission(client);
    act(() => streams.get("")!.event("catalog-invalidated", "{}"));
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(catalog).toHaveBeenCalledTimes(3);
    sessions.push({ ...sessions[0], id: "created-elsewhere", title: "New conversation" });
    release();
    await act(async () => {
      streams.get("")!.event("catalog-invalidated", "{}");
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
    });
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(3));
    expect(view.result.current.sessions[2].id).toBe("created-elsewhere");
    expect(view.result.current.online).toBe(true);
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.canSend).toBe(true);
    expect(catalog).toHaveBeenCalledTimes(4);
  });

  it.each([
    { manual: false, cacheReset: false },
    { manual: true, cacheReset: false },
    { manual: false, cacheReset: true },
    { manual: true, cacheReset: true },
  ])(
    "finishes a refresh superseded by successful event history (manual: $manual, cache reset: $cacheReset)",
    async ({ manual, cacheReset }) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = view.result.current.refresh(manual);
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());
      const originalStream = streams.get("first")!;
      if (cacheReset)
        emitSession(originalStream, 1, "snapshot", {
          live: view.result.current.live!,
          items: [],
          historyCacheEpoch: "fresh-cache",
        });
      else emitSession(originalStream, 1, "invalidate", { domains: ["history"] });
      await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
      await act(async () => {});
      await act(async () => {
        old.reject(new Error("superseded history failure"));
        await refreshing;
      });
      const currentStream = streams.get("first")!;
      emitSession(currentStream, currentStream === originalStream ? 2 : 1, "state", {
        revision: 2,
      });
      expect(view.result.current.page?.events[0].content).toBe("first history");
      expect(view.result.current.online).toBe(true);
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.canSend).toBe(true);
    },
  );

  it.each([false, true])(
    "does not clear an unknown send while recovering a busy catalog (durable: %s)",
    async (durable) => {
      const { client, sessions, streams } = fixture();
      if (durable) sessions[0].agent = "codex";
      vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      }));
      const request = client.request.bind(client);
      const requests = vi
        .spyOn(client, "request")
        .mockImplementation((path, body, signal) =>
          path === "send"
            ? Promise.reject(new Error("send response lost"))
            : request(path, body, signal),
        );
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      act(() => view.result.current.setMessage("Send once"));
      await act(async () => view.result.current.control("send"));
      expect(view.result.current.notice).toBe("uncertain");
      const pending = readPending(pendingScope("", "local"));
      const { catalog, release } = holdCatalogAdmission(client);
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(catalog).toHaveBeenCalledTimes(3));
      await act(async () => {});
      expect(catalog).toHaveBeenCalledTimes(3);
      sessions[1].title = "Updated elsewhere";
      release();
      await act(async () => {
        streams.get("")!.event("catalog-invalidated", "{}");
        streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
      });
      await waitFor(() => expect(view.result.current.sessions[1].title).toBe("Updated elsewhere"));
      expect(view.result.current.notice).toBe("uncertain");
      expect(view.result.current.canSend).toBe(true);
      expect(readPending(pendingScope("", "local"))).toEqual(pending);
      expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    },
  );

  it.each([
    { manual: false, durable: false },
    { manual: false, durable: true },
    { manual: true, durable: true },
  ])(
    "retains unknown sends through superseded history recovery (manual: $manual, durable: $durable)",
    async ({ manual, durable }) => {
      const { client, sessions, streams } = fixture();
      if (durable) sessions[0].agent = "codex";
      vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      }));
      const request = client.request.bind(client);
      const requests = vi
        .spyOn(client, "request")
        .mockImplementation((path, body, signal) =>
          path === "send"
            ? Promise.reject(new Error("send response lost"))
            : request(path, body, signal),
        );
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      act(() => view.result.current.setMessage("Send once"));
      await act(async () => view.result.current.control("send"));
      expect(view.result.current.notice).toBe("uncertain");
      const pending = readPending(pendingScope("", "local"));
      const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = view.result.current.refresh(manual);
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());
      const originalStream = streams.get("first")!;
      emitSession(originalStream, 1, "invalidate", { domains: ["history"] });
      await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
      await act(async () => {});
      await act(async () => {
        old.reject(new Error("superseded history failure"));
        await refreshing;
      });
      const currentStream = streams.get("first")!;
      emitSession(currentStream, currentStream === originalStream ? 2 : 1, "state", {
        revision: 2,
      });
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.notice).toBe("uncertain");
      expect(view.result.current.canSend).toBe(true);
      expect(readPending(pendingScope("", "local"))).toEqual(pending);
      expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    },
  );

  it("does not release a newer same-session refresh when the older history read is superseded", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
    let olderRefresh!: Promise<void>;
    act(() => {
      olderRefresh = view.result.current.refresh();
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "invalidate", { domains: ["history"] });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => {});
    const newer = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    events.mockReturnValueOnce(newer.promise);
    let newerRefresh!: Promise<void>;
    act(() => {
      newerRefresh = view.result.current.refresh();
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(3));
    await act(async () => {
      old.reject(new Error("superseded history failure"));
      await olderRefresh;
    });
    emitSession(streams.get("first")!, 2, "state", { revision: 2 });
    expect(view.result.current.canSend).toBe(false);
    await act(async () => {
      newer.resolve({ events: [], warnings: [] });
      await newerRefresh;
    });
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.canSend).toBe(true);
  });

  it("does not retry a cache-invalidated refresh after a send outcome becomes unknown", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const request = client.request.bind(client);
    const sending = deferred<never>();
    const requests = vi
      .spyOn(client, "request")
      .mockImplementation((path, body, signal) =>
        path === "send" ? sending.promise : request(path, body, signal),
      );
    act(() => view.result.current.setMessage("Send once"));
    let sent!: ReturnType<typeof view.result.current.control>;
    act(() => {
      sent = view.result.current.control("send");
    });
    const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = view.result.current.refresh(true);
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "snapshot", {
      live: view.result.current.live!,
      items: [],
      historyCacheEpoch: "fresh-cache",
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => {});
    await act(async () => {
      sending.reject(new Error("send response lost"));
      await sent;
    });
    expect(view.result.current.notice).toBe("uncertain");
    const readsAfterAutomaticRecovery = events.mock.calls.length;
    await act(async () => {
      old.reject(new Error("old cache history failure"));
      await refreshing;
    });
    emitSession(streams.get("first")!, 2, "state", { revision: 2 });
    expect(view.result.current.notice).toBe("uncertain");
    expect(view.result.current.canSend).toBe(true);
    expect(events).toHaveBeenCalledTimes(readsAfterAutomaticRecovery);
    expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
  });

  it.each([false, true])(
    "preserves a newer host control fence when old refresh history settles (failed: %s)",
    async (failed) => {
      const { client, streams } = fixture();
      const originalEvents = client.events.bind(client);
      const events = vi.spyOn(client, "events").mockImplementation(async (id, cursor) => ({
        ...(await originalEvents(id, cursor)),
        next_cursor: "older",
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      events.mockClear().mockReturnValueOnce(old.promise);
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = view.result.current.refresh();
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());
      // Pagination satisfies the history read without advancing native delivery.
      await act(async () => view.result.current.earlier());
      expect(events).toHaveBeenCalledTimes(2);
      const unknown = {
        ...view.result.current.live!,
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
        sendEnabled: false,
        stopEnabled: false,
      };
      const live = vi.spyOn(client, "live").mockResolvedValue(unknown);
      act(() =>
        streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" })),
      );
      await waitFor(() => expect(view.result.current.live?.status).toBe("outcome-unknown"));
      expect(view.result.current.canSend).toBe(false);
      await act(async () => {
        if (failed) old.reject(new Error("superseded history failure"));
        else old.resolve({ events: [], warnings: [] });
        await refreshing;
      });
      expect(view.result.current.live).toMatchObject(unknown);
      expect(view.result.current.canSend).toBe(false);
      expect(live).toHaveBeenCalledOnce();
      expect(events).toHaveBeenCalledTimes(2);
    },
  );

  it("retains a newer history failure when a superseded refresh settles", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = view.result.current.refresh();
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    emitSession(streams.get("first")!, 1, "invalidate", { domains: ["history"] });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => {});
    events.mockRejectedValueOnce(new Error("latest history unavailable"));
    emitSession(streams.get("first")!, 2, "invalidate", { domains: ["history"] });
    await waitFor(() => expect(view.result.current.error).toBe(true));
    await act(async () => {
      old.reject(new Error("superseded history failure"));
      await refreshing;
    });
    emitSession(streams.get("first")!, 3, "state", { revision: 2 });
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.canSend).toBe(false);
  });
});

describe("session refresh ownership", () => {
  it.each(["selection", "refresh"] as const)(
    "rejects a mismatched live response during session %s",
    async (read) => {
      const { client } = fixture();
      vi.spyOn(client, "stream").mockImplementation(() => () => undefined);
      const live = vi.spyOn(client, "live");
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      if (read === "refresh") await act(async () => view.result.current.choose("first"));
      live.mockResolvedValueOnce({
        sessionId: "second",
        status: "idle",
        revision: 2,
        sendEnabled: true,
        approvals: [],
      });

      await act(async () =>
        read === "selection" ? view.result.current.choose("first") : view.result.current.refresh(),
      );

      expect(view.result.current.selected).toBe("first");
      expect(view.result.current.live?.sessionId).not.toBe("second");
      expect(view.result.current.controlReady).toBe(false);
    },
  );

  it.each([
    { lan: false, failed: false },
    { lan: false, failed: true },
    { lan: true, failed: false },
    { lan: true, failed: true },
  ])(
    "ignores an old refresh after a rapid session round trip ($lan, $failed)",
    async ({ lan, failed }) => {
      const { client } = fixture(lan);
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      await waitFor(() => expect(view.result.current.canSend).toBe(true));
      const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
      let refresh!: Promise<void>;
      act(() => {
        refresh = view.result.current.refresh(true);
      });
      await waitFor(() => expect(events).toHaveBeenCalledOnce());
      await act(async () => view.result.current.choose("second"));
      expect(view.result.current.canSend).toBe(true);
      await act(async () => view.result.current.choose("first"));
      expect(view.result.current.canSend).toBe(true);
      await act(async () => {
        if (failed) old.reject(new Error("old history read failed"));
        else old.resolve({ events: [], warnings: [] });
        await refresh;
      });
      expect(view.result.current.selected).toBe("first");
      expect(view.result.current.page?.events[0].content).toBe("first history");
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.canSend).toBe(true);
    },
  );

  it("keeps the new session's refresh fence when an obsolete refresh settles", async () => {
    const { client } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const old = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    const events = vi.spyOn(client, "events").mockReturnValueOnce(old.promise);
    let oldRefresh!: Promise<void>;
    act(() => {
      oldRefresh = view.result.current.refresh(true);
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    await act(async () => view.result.current.choose("second"));
    const next = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    events.mockReturnValueOnce(next.promise);
    let nextRefresh!: Promise<void>;
    act(() => {
      nextRefresh = view.result.current.refresh(true);
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(3));
    await act(async () => {
      old.resolve({ events: [], warnings: [] });
      await oldRefresh;
    });
    expect(view.result.current.canSend).toBe(false);
    await act(async () => {
      next.reject(new Error("current history read failed"));
      await nextRefresh;
    });
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.canSend).toBe(false);
    await act(async () => view.result.current.refresh(true));
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.canSend).toBe(true);
  });

  it.each([false, true])(
    "retains only a durable receipt across navigation (durable %s)",
    async (durable) => {
      const { client, sessions } = fixture();
      sessions[0].agent = durable ? "codex" : "cursor";
      vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
        found: true,
        requestId,
        sessionId: "first",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      }));
      const request = client.request.bind(client);
      const requests = vi.spyOn(client, "request").mockImplementation((path, body, signal) => {
        if (path === "send") return Promise.reject(new Error("lost send response"));
        return request(path, body, signal);
      });
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      act(() => view.result.current.setMessage("Send exactly once"));
      await act(async () => view.result.current.control("send"));
      expect(view.result.current.notice).toBe(durable ? "uncertain" : undefined);
      const scope = pendingScope("", "local");
      const pending = readPending(scope);
      expect(pending).toHaveLength(durable ? 1 : 0);
      await act(async () => view.result.current.choose("second"));
      expect(view.result.current.canSend).toBe(true);
      await act(async () => view.result.current.choose("first"));
      expect(view.result.current.canSend).toBe(true);
      expect(view.result.current.selectedOutcomes).toHaveLength(durable ? 1 : 0);
      await act(async () => view.result.current.refresh());
      expect(view.result.current.canSend).toBe(true);
      expect(view.result.current.selectedOutcomes).toHaveLength(durable ? 1 : 0);
      await act(async () => view.result.current.refresh(true));
      expect(view.result.current.canSend).toBe(true);
      expect(view.result.current.selectedOutcomes).toHaveLength(durable ? 1 : 0);
      expect(readPending(scope)).toEqual(pending);
      expect(requests.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    },
  );

  it("reloads the same device's unresolved actions after the host restarts", async () => {
    const { client, sessions } = fixture();
    sessions[0].agent = "codex";
    const access = await client.access();
    const requestId = crypto.randomUUID();
    rememberPending(pendingScope("", "local"), { requestId, sessionId: "first", kind: "send" });
    vi.spyOn(client, "receipt").mockResolvedValue({ found: false, requestId });
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    expect(view.result.current.selectedOutcomes).toMatchObject([{ requestId }]);

    vi.spyOn(client, "access").mockResolvedValue({ ...access, bootId: "restarted" });
    await act(async () => view.result.current.refresh());
    await act(async () => view.result.current.choose("first"));
    expect(view.result.current.access?.bootId).toBe("restarted");
    expect(view.result.current.selectedOutcomes).toMatchObject([{ requestId }]);
    expect(view.result.current.blocksOutcome("send")).toBe(false);
    expect(view.result.current.blocksOutcome("stop")).toBe(false);
  });

  it("restores index availability when a scope reconnect returns an enabled catalog", async () => {
    const { client, streams, sessions } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    const catalog = vi
      .spyOn(client, "catalog")
      .mockResolvedValue({ indexEnabled: false, sessions: [] });
    act(() => streams.get("")!.open());
    await waitFor(() => expect(view.result.current.indexEnabled).toBe(false));
    expect(view.result.current.sessions).toHaveLength(0);
    catalog.mockResolvedValue({ indexEnabled: true, sessions });
    act(() => streams.get("")!.open());
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    expect(view.result.current.indexEnabled).toBe(true);
  });
});

describe("shared embedded conversation", () => {
  it.each([
    {
      agent: "devin",
      executionMode: "devin-print",
      paused: false,
      status: "running",
      draft: "text",
    },
    {
      agent: "devin",
      executionMode: "devin-print",
      paused: true,
      status: "running",
      draft: "text",
    },
    { agent: "devin", executionMode: "devin-print", paused: true, status: "idle", draft: "text" },
    { agent: "devin", executionMode: "devin-print", paused: true, status: "idle", draft: "image" },
    {
      agent: "antigravity",
      executionMode: "acp-managed",
      paused: true,
      status: "idle",
      draft: "image and text",
    },
    {
      agent: "devin",
      executionMode: "devin-print",
      paused: false,
      status: "running",
      draft: "image",
    },
    {
      agent: "antigravity",
      executionMode: "acp-managed",
      paused: false,
      status: "running",
      draft: "image and text",
    },
    {
      agent: "antigravity",
      executionMode: "acp-managed",
      paused: false,
      status: "running",
      draft: "reference",
    },
  ] as const)(
    "labels a refused $agent send ($status, paused=$paused, draft=$draft)",
    async ({ agent, executionMode, paused, status, draft: content }) => {
      const live: Partial<Live> = {
        executionMode,
        runtimeBootId: "runtime",
        executionLocation: "agentkib",
      };
      const reference = content === "reference";
      const image = content === "image" || content === "image and text";
      const message =
        content === "text" || content === "image and text" ? "Follow up on the report" : "";
      const { client, sessions, bridge } = reference
        ? historyFixture({ initialLive: live })
        : fixture(false, live);
      sessions[0].agent = agent;
      vi.mocked(bridge.uploadAttachment).mockImplementation(async (_sessionId, file) => ({
        id: "fixture-image",
        name: file.name,
        mime: file.type,
        size: file.size,
        version: "v1",
      }));
      const access = client.access.bind(client);
      vi.spyOn(client, "access").mockImplementation(async (...args) => {
        const current = await access(...args);
        return {
          ...current,
          device: {
            ...current.device!,
            accessMode: "full",
            attachments: true,
            advancedControl: true,
          },
        };
      });
      let changed = false;
      const readLive = client.live.bind(client);
      vi.spyOn(client, "live").mockImplementation(async (...args) => {
        const shown = await readLive(...args);
        return changed
          ? {
              ...shown,
              status,
              revision: 2,
              turnId: status === "running" ? "report" : undefined,
              sendEnabled: status === "idle",
            }
          : shown;
      });
      vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
        sessionId,
        runtimeBootId: "runtime",
        executionMode,
        status: changed ? status : "idle",
        features: {
          context: { available: reference },
          attachments: { available: !changed },
          send: { available: !changed || status === "idle" },
          "queue-add": { available: true },
          "queue-list": { available: true },
        },
      }));
      vi.spyOn(client, "sessionQueue").mockImplementation(async (sessionId) => ({
        sessionId,
        data: [],
        paused: changed && paused,
        requiresResume: changed && paused,
      }));
      const first = deferred<never>();
      const entered = deferred<void>();
      const historyRead = deferred<void>();
      const writes: Array<{ path: string; body: unknown }> = [];
      const perform = client.request.bind(client);
      vi.spyOn(client, "request").mockImplementation(
        async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
          if (path === "send") {
            writes.push({ path, body });
            if (writes.length > 1) return { accepted: true } as T;
            entered.resolve();
            return first.promise;
          }
          if (
            path === "managed/action" &&
            (body as { operation?: string })?.operation === "queue-add"
          ) {
            writes.push({ path, body });
            return { accepted: true } as T;
          }
          const result = await perform<T>(path, body, signal);
          if (path.startsWith("events?")) historyRead.resolve();
          return result;
        },
      );
      await act(async () => {
        render(
          <EmbeddedConversation
            client={client}
            sessionId="first"
            locale="en-US"
            onSessionChange={vi.fn()}
          />,
        );
      });
      await act(async () => historyRead.promise);
      expect(screen.getByText("first history")).toBeVisible();
      const draft = screen.getByRole("textbox", { name: dictionaries["en-US"].message });
      fireEvent.change(draft, { target: { value: message } });
      if (reference) {
        await act(async () => {
          fireEvent.click(
            screen.getAllByRole("button", { name: "Search conversation content" })[0],
          );
        });
        const query = screen.getByRole<HTMLInputElement>("textbox", {
          name: "Search messages and tool records",
        });
        await act(async () => {
          fireEvent.change(query, { target: { value: "private" } });
        });
        await act(async () => {
          fireEvent.submit(query.form!);
        });
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: /Read-only history/ }));
        });
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", { name: "Reference in current conversation" }),
          );
        });
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Close" }));
        });
      }
      if (image)
        await act(async () => {
          fireEvent.paste(draft, {
            clipboardData: {
              files: [new File(["preview"], "collision.png", { type: "image/png" })],
            },
          });
        });
      const send = screen.getByRole("button", { name: "Send" });
      expect(send).toBeEnabled();
      fireEvent.click(send);
      await entered.promise;
      await act(async () => {
        changed = true;
        first.reject(new ApiError(409, "stale_state", "not-dispatched"));
        await first.promise.catch(() => undefined);
      });
      if (image || reference) {
        expect(writes).toMatchObject([
          {
            path: "send",
            body: {
              expectedRevision: 1,
              text: message,
              ...(image && { attachmentIds: ["fixture-image"] }),
              ...(reference && { historyReferences: [historyReference.reference] }),
            },
          },
        ]);
        expect(draft).toHaveValue(message);
        if (image)
          expect(
            screen.getByRole("button", { name: "Preview attachment: collision.png" }),
          ).toBeVisible();
        if (reference)
          expect(screen.getByRole("region", { name: "History references" })).toHaveTextContent(
            "Read-only history",
          );
        expect(
          screen.getByText(
            paused
              ? "The queue only accepts plain text. Your draft is kept. Resume the queue before sending."
              : "The queue only accepts plain text. Your draft is kept. Send it after this turn.",
            { selector: "p" },
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
        return;
      }
      expect(
        screen.getByText("Draft kept. Confirm the workspace before sending again", {
          selector: "p",
        }),
      ).toBeVisible();
      expect(draft).toHaveValue(message);
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(writes).toMatchObject([{ path: "send", body: { expectedRevision: 1 } }]);
    },
  );

  it("prioritizes Antigravity degradation refusal over send-workspace-unverified", async () => {
    const live: Partial<Live> = {
      executionMode: "acp-managed",
      runtimeBootId: "runtime",
      executionLocation: "agentkib",
    };
    const { client, sessions } = fixture(false, live);
    sessions[0].agent = "antigravity";
    const access = client.access.bind(client);
    vi.spyOn(client, "access").mockImplementation(async (...args) => {
      const current = await access(...args);
      return {
        ...current,
        device: {
          ...current.device!,
          accessMode: "full",
          attachments: true,
          advancedControl: true,
        },
      };
    });
    vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
      sessionId,
      runtimeBootId: "runtime",
      executionMode: "acp-managed",
      status: "idle",
      features: {
        send: { available: true },
        "queue-add": { available: true },
        "queue-list": { available: true },
      },
    }));
    vi.spyOn(client, "sessionQueue").mockImplementation(async (sessionId) => ({
      sessionId,
      data: [],
      paused: false,
      requiresResume: false,
    }));
    const first = deferred<never>();
    const entered = deferred<void>();
    const historyRead = deferred<void>();
    const perform = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(
      async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
        if (path === "send") {
          entered.resolve();
          return first.promise;
        }
        const result = await perform<T>(path, body, signal);
        if (path.startsWith("events?")) historyRead.resolve();
        return result;
      },
    );
    await act(async () => {
      render(
        <EmbeddedConversation
          client={client}
          sessionId="first"
          locale="en-US"
          onSessionChange={vi.fn()}
        />,
      );
    });
    await act(async () => historyRead.promise);
    const draft = screen.getByRole("textbox", { name: dictionaries["en-US"].message });
    fireEvent.change(draft, { target: { value: "Keep this draft for new session" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await entered.promise;
    await act(async () => {
      first.reject(new ApiError(409, "control_preflight_rejected", "not-dispatched"));
      await first.promise.catch(() => undefined);
    });
    expect(screen.getByText("Can't verify session state · Not sent")).toBeVisible();
    expect(
      screen.queryByText("Draft kept. Confirm the workspace before sending again"),
    ).not.toBeInTheDocument();
  });

  it("clears the host selection after archive and can reopen that same record", async () => {
    const { client, sessions } = fixture();
    sessions[0].agent = "codex";
    const changed = vi.fn();
    function Host() {
      const [id, setId] = useState<string | undefined>("first");
      return (
        <>
          <button onClick={() => setId("first")}>Select original</button>
          <EmbeddedConversation
            client={client}
            sessionId={id}
            locale="en-US"
            onSessionChange={(next) => {
              changed(next);
              setId(next);
            }}
          />
        </>
      );
    }
    render(<Host />);
    await screen.findByText("first history");
    fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
    const archive = await screen.findByRole("button", { name: "Archive" });
    await waitFor(() => expect(archive).toBeEnabled());
    fireEvent.click(archive);
    await waitFor(() => expect(changed).toHaveBeenCalledWith(undefined));
    expect(screen.queryByText("first history")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Select original" }));
    expect(await screen.findByText("first history")).toBeVisible();
  });

  it("does not bounce an external selection back to the previous memory-router route", async () => {
    const { client } = fixture();
    const onSessionChange = vi.fn();
    const view = render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={onSessionChange}
      />,
    );
    await screen.findByText("first history");
    view.rerender(
      <EmbeddedConversation
        client={client}
        sessionId="second"
        locale="en-US"
        onSessionChange={onSessionChange}
      />,
    );
    await screen.findByText("second history");
    expect(onSessionChange).not.toHaveBeenCalled();
  });
  it("shows one disconnect notice when a host refresh fails after the stream disconnects", async () => {
    const { client, sessions, streams } = fixture();
    sessions[0].agent = "codex";
    const locale = "en-US";
    const words = dictionaries[locale];
    const { offline } = webLayoutCopy[locale];
    const props = {
      client,
      sessionId: "first",
      locale,
      onSessionChange: vi.fn(),
    } as const;
    const view = render(<EmbeddedConversation {...props} refreshRevision={0} />);
    await screen.findByText("first history");
    const send = screen.getByRole("button", { name: "Send" });
    const draft = screen.getByRole("textbox", { name: words.message });
    fireEvent.change(draft, { target: { value: "Keep the draft after disconnect" } });
    await waitFor(() => expect(send).toBeEnabled());
    act(() => streams.get("first")!.error(new ApiError(503, "runtime_unavailable")));
    expect(screen.queryByText(offline)).not.toBeInTheDocument();
    expect(screen.queryByText(words.error)).not.toBeInTheDocument();
    expect(send).toBeDisabled();

    const access = vi
      .spyOn(client, "access")
      .mockRejectedValue(new ApiError(503, "runtime_unavailable"));
    view.rerender(<EmbeddedConversation {...props} refreshRevision={1} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(words.error);
    expect(within(alert).getByRole("button", { name: words.retry })).toBeVisible();
    expect(screen.queryByText(offline)).not.toBeInTheDocument();

    access.mockRestore();
    fireEvent.click(within(alert).getByRole("button", { name: words.retry }));
    await waitFor(() => expect(send).toBeEnabled());
    expect(screen.queryByText(words.error)).not.toBeInTheDocument();
    expect(screen.queryByText(offline)).not.toBeInTheDocument();
    expect(draft).toHaveValue("Keep the draft after disconnect");
  });

  it("keeps one action panel and the composer draft through a host refresh", async ({
    onTestFinished,
  }) => {
    const { client, sessions } = fixture();
    sessions[0].agent = "codex";
    const errors = vi.spyOn(console, "error");
    onTestFinished(() => errors.mockRestore());
    const events = vi.spyOn(client, "events");
    const props = {
      client,
      sessionId: "first",
      locale: "en-US" as const,
      onSessionChange: vi.fn(),
    };
    const view = render(<EmbeddedConversation {...props} refreshRevision={0} />);
    await screen.findByText("first history");
    const input = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(input, { target: { value: "Keep this unsent draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
    const panel = await screen.findByRole("dialog", { name: "Session actions" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Archive" })).toBeEnabled());
    events.mockResolvedValue({
      events: [
        {
          id: "refreshed",
          kind: "agent-message",
          content: "Refreshed while actions are open",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: [],
    });
    view.rerender(<EmbeddedConversation {...props} refreshRevision={1} />);
    await screen.findByText("Refreshed while actions are open");
    expect(screen.getAllByRole("dialog")).toEqual([panel]);
    expect(screen.getAllByRole("textbox", { name: "Send a message", hidden: true })).toEqual([
      input,
    ]);
    expect(input).toHaveValue("Keep this unsent draft");
    expect(screen.getByRole("button", { name: "Archive" })).toBeEnabled();
    expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toEqual(
      [],
    );
  });
  it("refreshes from an explicit host revision without rereading on mount or losing the draft", async () => {
    const { client } = fixture();
    const events = vi.spyOn(client, "events");
    const props = {
      client,
      sessionId: "first",
      locale: "en-US" as const,
      onSessionChange: vi.fn(),
    };
    const view = render(<EmbeddedConversation {...props} refreshRevision={4} />);
    await screen.findByText("first history");
    await act(async () => {});
    expect(events).toHaveBeenCalledOnce();
    const input = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(input, { target: { value: "Keep this unsent draft" } });
    events.mockResolvedValue({
      events: [
        {
          id: "refreshed",
          kind: "agent-message",
          content: "Explicitly refreshed history",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: [],
    });
    view.rerender(<EmbeddedConversation {...props} refreshRevision={5} />);
    expect(await screen.findByText("Explicitly refreshed history")).toBeVisible();
    expect(input).toHaveValue("Keep this unsent draft");
    expect(events).toHaveBeenCalledTimes(2);
    view.rerender(<EmbeddedConversation {...props} refreshRevision={5} />);
    await act(async () => {});
    expect(events).toHaveBeenCalledTimes(2);
  });
  it("ignores an old host refresh after the selected conversation changes", async () => {
    const { client } = fixture();
    const events = vi.spyOn(client, "events");
    const props = { client, locale: "en-US" as const, onSessionChange: vi.fn() };
    const view = render(<EmbeddedConversation {...props} sessionId="first" refreshRevision={0} />);
    await screen.findByText("first history");
    let finish!: (page: Awaited<ReturnType<WebClient["events"]>>) => void;
    events.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    view.rerender(<EmbeddedConversation {...props} sessionId="first" refreshRevision={1} />);
    await waitFor(() => expect(finish).toEqual(expect.any(Function)));
    view.rerender(<EmbeddedConversation {...props} sessionId="second" refreshRevision={1} />);
    await screen.findByText("second history");
    await act(async () => {
      finish({
        events: [
          {
            id: "late-first",
            kind: "agent-message",
            content: "Late first conversation refresh",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      });
    });
    expect(screen.getByText("second history")).toBeVisible();
    expect(screen.queryByText("Late first conversation refresh")).not.toBeInTheDocument();
    expect(events.mock.calls.map(([id]) => id)).toEqual(["first", "first", "second"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Send a message" }), {
      target: { value: "Send in the new conversation" },
    });
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("applies a simultaneous host selection and refresh to the newly selected conversation", async () => {
    const { client } = fixture();
    const events = vi.spyOn(client, "events");
    const props = { client, locale: "en-US" as const, onSessionChange: vi.fn() };
    const view = render(<EmbeddedConversation {...props} sessionId="first" refreshRevision={0} />);
    await screen.findByText("first history");
    view.rerender(<EmbeddedConversation {...props} sessionId="second" refreshRevision={1} />);
    await screen.findByText("second history");
    await waitFor(() => expect(events).toHaveBeenCalledTimes(3));
    expect(events.mock.calls.map(([id]) => id)).toEqual(["first", "second", "second"]);
  });
  it("retains unknown control receipts and never resends them during a host refresh", async () => {
    const { client, sessions, bridge } = fixture();
    sessions[0].agent = "codex";
    const requestId = crypto.randomUUID();
    const scope = pendingScope("", "local");
    rememberPending(scope, { requestId, sessionId: "first", kind: "send" });
    vi.spyOn(client, "receipt").mockResolvedValue({
      found: true,
      requestId,
      sessionId: "first",
      operation: "send",
      status: "unknown",
      completionObserved: false,
    });
    const request = vi.spyOn(bridge, "request");
    const events = vi.spyOn(client, "events");
    const props = {
      client,
      sessionId: "first",
      locale: "en-US" as const,
      onSessionChange: vi.fn(),
    };
    const view = render(<EmbeddedConversation {...props} refreshRevision={0} />);
    await screen.findByText("first history");
    view.rerender(<EmbeddedConversation {...props} refreshRevision={1} />);
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(readPending(scope)).toEqual([
      { requestId, sessionId: "first", kind: "send", createdAt: expect.any(Number) },
    ]);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(request.mock.calls.some(([path, body]) => path === "send" && body !== undefined)).toBe(
      false,
    );
  });
  it("updates nonselected pending badges from a catalog notification without detail polling", async () => {
    const { client, sessions, streams } = fixture();
    const detailRead = vi.spyOn(client, "live");
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    sessions[1].pendingInteraction = true;
    act(() => {
      streams.get("")!.event("catalog-invalidated", "{}");
    });
    await waitFor(() => expect(view.result.current.pendingSessions.second).toBe(true));
    delete sessions[1].pendingInteraction;
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 3_001);
    act(() => {
      streams.get("")!.event("catalog-invalidated", "{}");
    });
    await waitFor(() => expect(view.result.current.sessions[1].pendingInteraction).toBeUndefined());
    expect(view.result.current.pendingSessions.second).toBe(true);
    sessions[1].pendingInteraction = false;
    clock.mockReturnValue(Date.now() + 3_001);
    act(() => {
      streams.get("")!.event("catalog-invalidated", "{}");
    });
    await waitFor(() => expect(view.result.current.pendingSessions.second).toBe(false));
    expect(detailRead).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it.each(["removed", "metadata-only"] as const)(
    "clears a nonselected pending reminder when its catalog entry is %s",
    async (change) => {
      const { client, sessions, streams } = fixture();
      sessions[1].title = "Pending second task";
      sessions[1].pendingInteraction = true;
      const detailRead = vi.spyOn(client, "live");
      render(<EmbeddedConversation client={client} locale="en-US" onSessionChange={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Pending actions (1)" }));
      const dialog = await screen.findByRole("dialog", { name: "Pending actions" });
      expect(within(dialog).getByRole("button", { name: "Pending second task" })).toBeVisible();

      if (change === "removed") sessions.splice(1, 1);
      else sessions[1].availability = "metadata-only";
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));

      expect(await within(dialog).findByText("No pending actions")).toBeVisible();
      expect(
        within(dialog).queryByRole("button", { name: "Pending second task" }),
      ).not.toBeInTheDocument();
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("button", { name: "Pending actions" })).not.toBeInTheDocument();
      expect(detailRead).not.toHaveBeenCalled();
    },
  );

  it.each(["removed", "metadata-only", "cleared"] as const)(
    "only lists the real interaction when an unknown receipt exists and the catalog interaction is %s",
    async (change) => {
      const { client, sessions, streams, bridge } = fixture();
      sessions[1].title = "Unconfirmed second task";
      sessions[1].pendingInteraction = true;
      const pending = {
        requestId: crypto.randomUUID(),
        sessionId: "second",
        kind: "send" as const,
      };
      const scope = pendingScope("", "local");
      rememberPending(scope, pending);
      const receipt = vi.spyOn(client, "receipt").mockResolvedValue({
        found: true,
        requestId: pending.requestId,
        sessionId: "second",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      });
      const request = vi.spyOn(bridge, "request");
      const onCatalogChange = vi.fn();
      render(
        <EmbeddedConversation
          client={client}
          locale="en-US"
          onSessionChange={vi.fn()}
          onCatalogChange={onCatalogChange}
        />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Pending actions (1)" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Pending actions" }));
      expect(dialog.getByRole("button", { name: "Unconfirmed second task" })).toBeVisible();
      expect(dialog.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
      await waitFor(() => expect(receipt).toHaveBeenCalledWith(pending.requestId));
      onCatalogChange.mockClear();

      if (change === "removed") sessions.splice(1, 1);
      else if (change === "metadata-only") sessions[1].availability = "metadata-only";
      else sessions[1].pendingInteraction = false;
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(onCatalogChange).toHaveBeenCalled());

      expect(await dialog.findByText("No pending actions")).toBeVisible();
      expect(
        dialog.queryByText(
          "The last outcome is unconfirmed. Checking the request status without sending it again.",
        ),
      ).not.toBeInTheDocument();
      expect(readPending(scope)).toMatchObject([pending]);
      expect(request.mock.calls.some(([path, body]) => path === "send" && body !== undefined)).toBe(
        false,
      );
    },
  );

  it.each(["removed", "metadata-only"] as const)(
    "does not restore a selected live reminder after its catalog entry is %s",
    async (change) => {
      const { client, sessions, streams } = fixture();
      const onCatalogChange = vi.fn();
      render(
        <EmbeddedConversation
          client={client}
          sessionId="first"
          locale="en-US"
          onSessionChange={vi.fn()}
          onCatalogChange={onCatalogChange}
        />,
      );
      await screen.findByText("first history");
      await waitFor(() => expect(streams.get("first")).toBeDefined());
      const stream = streams.get("first")!;
      const pendingLive: Awaited<ReturnType<WebClient["live"]>> = {
        sessionId: "first",
        status: "awaiting-approval",
        revision: 2,
        sendEnabled: false,
        approvals: [
          {
            requestId: "approval-first",
            turnId: "turn-first",
            method: "tools/call",
            availableDecisions: [],
            supported: false,
          },
        ],
        questions: [],
      };
      vi.spyOn(client, "live").mockResolvedValue(pendingLive);
      emitSession(stream, 1, "state", pendingLive);
      fireEvent.click(await screen.findByRole("button", { name: "Pending actions (1)" }));
      const dialog = await screen.findByRole("dialog", { name: "Pending actions" });
      onCatalogChange.mockClear();

      if (change === "removed") sessions.splice(0, 1);
      else sessions[0].availability = "metadata-only";
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(onCatalogChange).toHaveBeenCalled());
      expect(await within(dialog).findByText("No pending actions")).toBeVisible();

      emitSession(stream, 2, "state", { revision: 3 });
      expect(
        within(dialog).queryByRole("button", { name: /approval-first/ }),
      ).not.toBeInTheDocument();
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("button", { name: "Pending actions" })).not.toBeInTheDocument();
    },
  );

  it.each([
    ["refresh-first", "approved", false],
    ["notification-first", "approved", false],
    ["refresh-first", "ended", false],
    ["notification-first", "ended", false],
    ["refresh-first", "approved", true],
    ["notification-first", "approved", true],
  ] as const)(
    "finishes a concurrent %s refresh using the latest %s access response (obsolete read failed: %s)",
    async (order, status, obsoleteFailed) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => {
        await view.result.current.choose("first");
      });
      await waitFor(() => expect(view.result.current.controlReady).toBe(true));
      const approved = view.result.current.access!;
      const completions: ((value: typeof approved) => void)[] = [];
      const failures: ((error: Error) => void)[] = [];
      vi.spyOn(client, "access").mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            completions.push(resolve);
            failures.push(reject);
          }),
      );
      let refreshing!: Promise<void>;
      act(() => {
        const notify = () => streams.get("")!.event("catalog-invalidated", "{}");
        if (order === "notification-first") notify();
        refreshing = view.result.current.refresh();
        if (order === "refresh-first") notify();
      });
      expect(completions).toHaveLength(2);
      await act(async () => {
        if (obsoleteFailed) failures[0](new Error("obsolete access response"));
        else completions[0](approved);
      });
      expect(view.result.current.controlReady).toBe(false);
      await act(async () => {
        completions[1]({ ...approved, status });
        await refreshing;
      });
      expect(view.result.current.access?.status).toBe(status);
      expect(view.result.current.controlReady).toBe(status === "approved");
      if (status === "approved") {
        expect(view.result.current.online).toBe(true);
        expect(view.result.current.error).toBe(false);
        expect(view.result.current.selected).toBe("first");
      } else {
        expect(view.result.current.selected).toBe("");
        expect(view.result.current.sessions).toEqual([]);
      }
    },
  );

  it("delivers the latest access response to a catalog invalidation after send recovery expires", async () => {
    const { client, streams, sessions } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => {
      await view.result.current.choose("first");
    });
    await waitFor(() => expect(view.result.current.controlReady).toBe(true));
    const approved = view.result.current.access!;
    const reads: ((value: typeof approved) => void)[] = [];
    vi.spyOn(client, "access").mockImplementation(
      () =>
        new Promise((resolve) => {
          reads.push(resolve);
        }),
    );
    const catalog = vi.spyOn(client, "catalog");
    const deadline = new AbortController();
    let recovery!: Promise<void>;
    act(() => {
      streams.get("")!.event("catalog-invalidated", "{}");
      recovery = view.result.current.refresh(false, false, false, deadline.signal);
    });
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!({ ...approved }));
    await act(async () => {
      deadline.abort();
      await recovery;
    });
    expect(view.result.current.controlReady).toBe(false);
    expect(catalog).not.toHaveBeenCalled();

    sessions[1] = { ...sessions[1], title: "Updated during send recovery" };
    await act(async () => reads[1]!({ ...approved, csrfToken: "latest" }));
    expect(view.result.current.access?.csrfToken).toBe("latest");
    expect(catalog).toHaveBeenCalledOnce();
    expect(view.result.current.sessions[1]?.title).toBe("Updated during send recovery");
    expect(view.result.current.controlReady).toBe(false);
  });

  it.each([
    ["access", false],
    ["catalog", false],
    ["access", true],
    ["catalog", true],
  ] as const)(
    "retries a global %s invalidation after switching sessions (obsolete read failed: %s)",
    async (phase, failed) => {
      const { client, sessions, streams, bridge } = fixture();
      const subscriptions = vi.spyOn(bridge, "stream");
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => {
        await view.result.current.choose("first");
      });
      const access = vi.spyOn(client, "access");
      const catalog = vi.spyOn(client, "catalog");
      let finish!: () => void;
      if (phase === "access") {
        const obsolete = { ...view.result.current.access!, bootId: "obsolete-boot" };
        const pending = deferred<typeof obsolete>();
        access.mockReturnValueOnce(pending.promise);
        finish = () =>
          failed ? pending.reject(new Error("obsolete access failed")) : pending.resolve(obsolete);
      } else {
        const pending = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
        catalog.mockReturnValueOnce(pending.promise);
        finish = () =>
          failed
            ? pending.reject(new Error("obsolete catalog failed"))
            : pending.resolve({ indexEnabled: true, sessions: [] });
      }
      sessions.push({ ...sessions[0], id: "created-elsewhere", title: "New task" });
      const globalStream = streams.get("")!;
      act(() => globalStream.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(phase === "access" ? access : catalog).toHaveBeenCalledOnce());
      await act(async () => {
        await view.result.current.choose("second");
      });
      await act(async () => {
        finish();
      });
      await waitFor(() =>
        expect(view.result.current.sessions.map((session) => session.id)).toContain(
          "created-elsewhere",
        ),
      );
      expect(view.result.current.selected).toBe("second");
      expect(view.result.current.access?.bootId).toBe("boot");
      expect(view.result.current.sessions).toHaveLength(3);
      expect(view.result.current.page?.events[0].content).toBe("second history");
      expect(view.result.current.error).toBe(false);
      expect(access).toHaveBeenCalledTimes(2);
      expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 1 : 2);
      expect(streams.get("")).toBe(globalStream);
      expect(subscriptions.mock.calls.filter(([id]) => id === "")).toHaveLength(1);
    },
  );

  it.each(["access", "catalog"] as const)(
    "coalesces catalog notifications while a global %s read crosses navigation",
    async (phase) => {
      const { client, sessions, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      const accepted = view.result.current.access!;
      const access = vi.spyOn(client, "access");
      const catalog = vi.spyOn(client, "catalog");
      let finish!: () => void;
      if (phase === "access") {
        const pending = deferred<typeof accepted>();
        access.mockReturnValueOnce(pending.promise);
        finish = () => pending.resolve(accepted);
      } else {
        const pending = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
        catalog.mockReturnValueOnce(pending.promise);
        finish = () => pending.resolve({ indexEnabled: true, sessions: [] });
      }
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(phase === "access" ? access : catalog).toHaveBeenCalledOnce());
      await act(async () => view.result.current.choose("second"));
      const followup = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
      catalog.mockReturnValueOnce(followup.promise);
      act(() => {
        for (let index = 0; index < 20; index++)
          streams.get("")!.event("catalog-invalidated", "{}");
      });
      expect(access).toHaveBeenCalledOnce();
      expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 0 : 1);
      await act(async () => finish());
      await waitFor(() => expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 1 : 2));
      expect(access).toHaveBeenCalledTimes(2);
      sessions[1].pendingInteraction = true;
      act(() => {
        for (let index = 0; index < 20; index++)
          streams.get("")!.event("catalog-invalidated", "{}");
      });
      await act(async () => followup.resolve({ indexEnabled: true, sessions: [] }));
      await waitFor(() => expect(view.result.current.pendingSessions.second).toBe(true));
      expect(view.result.current.sessions).toHaveLength(2);
      expect(access).toHaveBeenCalledTimes(3);
      expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 2 : 3);
    },
  );

  it.each([
    ["access", "revocation"],
    ["catalog", "revocation"],
    ["access", "unmount"],
    ["catalog", "unmount"],
  ] as const)("does not retry a global %s read after %s", async (phase, ending) => {
    const { client, sessions, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    const accepted = view.result.current.access!;
    const access = vi.spyOn(client, "access");
    const catalog = vi.spyOn(client, "catalog");
    let finish!: () => void;
    if (phase === "access") {
      const pending = deferred<typeof accepted>();
      access.mockReturnValueOnce(pending.promise);
      finish = () => pending.resolve(accepted);
    } else {
      const pending = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
      catalog.mockReturnValueOnce(pending.promise);
      finish = () => pending.resolve({ indexEnabled: true, sessions });
    }
    const globalStream = streams.get("")!;
    act(() => globalStream.event("catalog-invalidated", "{}"));
    await waitFor(() => expect(phase === "access" ? access : catalog).toHaveBeenCalledOnce());
    if (ending === "unmount") view.unmount();
    else act(() => globalStream.event("access-ended", "{}"));
    await act(async () => {
      finish();
      globalStream.open();
      globalStream.event("catalog-invalidated", "{}");
    });
    expect(access).toHaveBeenCalledOnce();
    expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 0 : 1);
    if (ending === "revocation") {
      expect(view.result.current.access?.status).toBe("ended");
      expect(view.result.current.selected).toBe("");
      expect(view.result.current.sessions).toEqual([]);
    }
  });

  it.each([
    ["access", "boot"],
    ["catalog", "boot"],
    ["access", "device"],
    ["catalog", "device"],
  ] as const)(
    "retries a stale global %s read only under the new %s identity",
    async (phase, changed) => {
      const { client, sessions, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => view.result.current.choose("first"));
      const previous = view.result.current.access!;
      const access = vi.spyOn(client, "access");
      const catalog = vi.spyOn(client, "catalog");
      let finish!: () => void;
      if (phase === "access") {
        const pending = deferred<typeof previous>();
        access.mockReturnValueOnce(pending.promise);
        finish = () => pending.resolve(previous);
      } else {
        const pending = deferred<Awaited<ReturnType<WebClient["catalog"]>>>();
        catalog.mockReturnValueOnce(pending.promise);
        finish = () => pending.resolve({ indexEnabled: true, sessions: [] });
      }
      act(() => streams.get("")!.event("catalog-invalidated", "{}"));
      await waitFor(() => expect(phase === "access" ? access : catalog).toHaveBeenCalledOnce());
      const current = {
        ...previous,
        ...(changed === "boot"
          ? { bootId: "new-boot" }
          : { device: { ...previous.device!, id: "new-device" } }),
      };
      access.mockResolvedValue(current);
      sessions[0].title = "Current identity catalog";
      await act(async () => view.result.current.refresh());
      expect(view.result.current.access).toEqual(current);
      expect(view.result.current.selected).toBe("");
      await act(async () => finish());
      expect(view.result.current.access).toEqual(current);
      expect(view.result.current.sessions[0].title).toBe("Current identity catalog");
      expect(view.result.current.sessions).toHaveLength(2);
      expect(access).toHaveBeenCalledTimes(3);
      expect(catalog).toHaveBeenCalledTimes(phase === "access" ? 2 : 3);
      expect(view.result.current.error).toBe(false);
    },
  );

  it("accepts a verified active approval snapshot despite a failed history read on reopen and refresh", async () => {
    const approval: Approval = {
      requestId: "900",
      turnId: "5",
      method: "session/request_permission",
      supported: true,
      availableDecisions: ["deny"],
    };
    const { client, sessions } = fixture(false, {
      status: "waiting-approval",
      turnId: "5",
      runtimeBootId: "runtime",
      sendEnabled: false,
      stopEnabled: true,
      executionMode: "acp-managed",
      approvals: [approval],
    });
    sessions[0].agent = "antigravity";
    const events = vi
      .spyOn(client, "events")
      .mockRejectedValue(new ApiError(500, "history-read-failed"));
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    expect(view.result.current.live?.status).toBe("waiting-approval");
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.controlReady).toBe(true);
    await act(async () => view.result.current.refresh(true));
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.live?.approvals).toEqual([approval]);
    expect(view.result.current.controlReady).toBe(true);
    const verified = view.result.current.live!;
    const live = vi.spyOn(client, "live");
    for (const changed of [
      { turnId: "6", approvals: [{ ...approval, turnId: "6" }] },
      { runtimeBootId: "new-runtime" },
      { approvals: [{ ...approval, requestId: "901" }] },
      { status: "outcome-unknown", approvals: [] },
    ]) {
      live.mockResolvedValueOnce({ ...verified, ...changed });
      await act(async () => view.result.current.refresh(true));
      expect(view.result.current.controlReady).toBe(false);
      await act(async () => view.result.current.refresh(true));
      expect(view.result.current.controlReady).toBe(true);
    }
    events.mockRejectedValueOnce(new ApiError(403, "workspace_not_authorized"));
    await act(async () => view.result.current.refresh(true));
    expect(view.result.current.controlReady).toBe(false);
  });

  it.each(["choose", "refresh", "earlier"])(
    "rejects a %s history read captured before a cache epoch reset",
    async (operation) => {
      const { client, streams } = fixture();
      const originalEvents = client.events.bind(client);
      const events = vi.spyOn(client, "events").mockImplementation(async (id) => ({
        ...(await originalEvents(id)),
        next_cursor: "older",
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      if (operation !== "choose")
        await act(async () => {
          await view.result.current.choose("first");
        });
      const fresh = {
        id: "fresh",
        kind: "agent-message" as const,
        content: "fresh cache",
        attachment_count: 0,
        truncated: false,
      };
      let finish!: (page: Awaited<ReturnType<WebClient["events"]>>) => void;
      events.mockClear();
      events
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue({ events: [fresh], warnings: [] });
      let pending!: Promise<void>;
      act(() => {
        pending =
          operation === "choose"
            ? view.result.current.choose("first")
            : operation === "refresh"
              ? view.result.current.refresh()
              : view.result.current.earlier();
      });
      await waitFor(() => expect(finish).toEqual(expect.any(Function)));
      await waitFor(() => expect(view.result.current.live?.sessionId).toBe("first"));
      act(() =>
        streams.get("first")!.event(
          "session-event",
          JSON.stringify({
            protocolVersion: 2,
            subscriptionId: "first",
            sessionId: "first",
            runtimeBootId: "runtime",
            epoch: "epoch",
            seq: 1,
            cursor: "cache-reset",
            type: "snapshot",
            payload: { live: view.result.current.live!, items: [], historyCacheEpoch: "cache-1" },
          }),
        ),
      );
      await waitFor(() => expect(view.result.current.page?.events).toEqual([fresh]));
      await act(async () => {
        finish({
          events: [{ ...fresh, id: "obsolete", content: "old cache" }],
          warnings: [],
          next_cursor: "obsolete-cursor",
        });
        await pending;
      });
      expect(view.result.current.page?.events).toEqual([fresh]);
      expect(view.result.current.page?.next_cursor).toBeUndefined();
      // A refresh owns a control fence, so crossing cache epochs requires a new
      // complete baseline before releasing it. Other readers only discard A.
      expect(events).toHaveBeenCalledTimes(operation === "refresh" ? 3 : 2);
      expect(view.result.current.canSend).toBe(true);
    },
  );

  it.each(["history", "manual"])(
    "keeps a cache recovery error visible through native state until %s recovery succeeds",
    async (recovery) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      await act(async () => {
        await view.result.current.choose("first");
      });
      const events = vi
        .spyOn(client, "events")
        .mockRejectedValueOnce(new Error("history unavailable"));
      const emit = (seq: number, type: string, payload: unknown) =>
        act(() =>
          streams.get("first")!.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: "first",
              sessionId: "first",
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq,
              cursor: `cache-${seq}`,
              type,
              payload,
            }),
          ),
        );
      emit(1, "snapshot", {
        live: view.result.current.live!,
        items: [],
        historyCacheEpoch: "cache-1",
      });
      await waitFor(() => expect(view.result.current.error).toBe(true));
      emit(2, "state", { revision: 12 });
      expect(view.result.current.error).toBe(true);
      expect(events).toHaveBeenCalledOnce();
      if (recovery === "manual") {
        await act(async () => {
          await view.result.current.refresh(true);
        });
      } else emit(3, "invalidate", { domains: ["history"] });
      await waitFor(() => expect(view.result.current.error).toBe(false));
      expect(view.result.current.page?.events[0].content).toBe("first history");
      expect(events).toHaveBeenCalledTimes(2);
    },
  );

  it("ignores an old session's cache recovery after switching conversations", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => {
      await view.result.current.choose("first");
    });
    let finish!: (page: Awaited<ReturnType<WebClient["events"]>>) => void;
    vi.spyOn(client, "events").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    act(() =>
      streams.get("first")!.event(
        "session-event",
        JSON.stringify({
          protocolVersion: 2,
          subscriptionId: "first",
          sessionId: "first",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq: 1,
          cursor: "cache-reset",
          type: "snapshot",
          payload: { live: view.result.current.live!, items: [], historyCacheEpoch: "cache-1" },
        }),
      ),
    );
    await act(async () => {
      await view.result.current.choose("second");
    });
    await act(async () => {
      finish({ events: [], warnings: [], next_cursor: "old-session" });
    });
    expect(view.result.current.selected).toBe("second");
    expect(view.result.current.page?.events[0].content).toBe("second history");
    expect(view.result.current.page?.next_cursor).toBeUndefined();
  });
});

describe("history read error ownership", () => {
  function emit(stream: SessionStreamHandlers, seq: number, type: string, payload: unknown) {
    act(() =>
      stream.event(
        "session-event",
        JSON.stringify({
          protocolVersion: 2,
          subscriptionId: "first",
          sessionId: "first",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq,
          cursor: `history-${seq}`,
          type,
          payload,
        }),
      ),
    );
  }

  it.each(["choose", "refresh", "earlier"])(
    "keeps a failed %s history read visible through live updates and retry until success",
    async (operation) => {
      const { client, streams } = fixture();
      const original = client.events.bind(client);
      const events = vi.spyOn(client, "events").mockImplementation(async (id, cursor) => ({
        ...(await original(id, cursor)),
        next_cursor: "older",
      }));
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      if (operation !== "choose") await act(async () => view.result.current.choose("first"));
      const failed = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      events.mockReturnValueOnce(failed.promise);
      let reading!: Promise<void>;
      act(() => {
        reading =
          operation === "choose"
            ? view.result.current.choose("first")
            : operation === "refresh"
              ? view.result.current.refresh()
              : view.result.current.earlier();
      });
      await waitFor(() => expect(view.result.current.live?.sessionId).toBe("first"));
      await act(async () => {
        failed.reject(new Error("history unavailable"));
        await reading;
      });
      expect(view.result.current.error).toBe(true);
      if (operation === "choose") expect(view.result.current.page).toBeUndefined();
      const stream = streams.get("first")!;
      emit(stream, 1, "state", { revision: 2 });
      expect(view.result.current.error).toBe(true);
      const completedReads = events.mock.calls.length;
      const retry = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      events.mockReturnValueOnce(retry.promise);
      let retrying!: Promise<void>;
      act(() => {
        retrying =
          operation === "earlier"
            ? view.result.current.earlier()
            : view.result.current.refresh(true);
      });
      await waitFor(() => expect(events).toHaveBeenCalledTimes(completedReads + 1));
      emit(stream, 2, "state", { revision: 3 });
      expect(view.result.current.error).toBe(true);
      await act(async () => {
        retry.resolve({
          events: [
            {
              id: "recovered",
              kind: "agent-message",
              content: "Recovered history",
              attachment_count: 0,
              truncated: false,
            },
          ],
          warnings: [],
        });
        await retrying;
      });
      expect(view.result.current.error).toBe(false);
      expect(
        view.result.current.page?.events.some((item) => item.content === "Recovered history"),
      ).toBe(true);
    },
  );

  it("keeps active history busy separate from live approval and clears it on retry", async () => {
    const approval: Approval = {
      requestId: "900",
      turnId: "5",
      method: "session/request_permission",
      supported: true,
      availableDecisions: ["deny"],
    };
    const { client, sessions } = fixture(false, {
      status: "waiting-approval",
      turnId: "5",
      runtimeBootId: "runtime",
      sendEnabled: false,
      stopEnabled: true,
      executionMode: "acp-managed",
      approvals: [approval],
    });
    sessions[0].agent = "antigravity";
    const events = vi
      .spyOn(client, "events")
      .mockRejectedValueOnce(
        decodeApiError(500, { error: "request_failed", reason: "session-busy" }, "events"),
      );
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    expect(view.result.current.historyFailure?.reason).toBe("session-busy");
    expect(view.result.current.live?.approvals).toEqual([approval]);
    expect(view.result.current.canStop).toBe(true);
    const reads = events.mock.calls.length;
    await act(async () => view.result.current.refresh(true));
    expect(events).toHaveBeenCalledTimes(reads + 1);
    expect(view.result.current.page?.events[0].content).toBe("first history");
    expect(view.result.current.historyFailure).toBeUndefined();
    expect(view.result.current.canStop).toBe(true);
  });

  it("retains a late history failure after the concurrent live request has failed", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
    vi.spyOn(client, "events").mockReturnValueOnce(pending.promise);
    vi.spyOn(client, "live").mockRejectedValueOnce(new Error("live unavailable"));
    await act(async () => view.result.current.choose("first"));
    emit(streams.get("first")!, 1, "state", { revision: 2 });
    await act(async () => pending.reject(new Error("late history failure")));
    expect(view.result.current.error).toBe(true);
    emit(streams.get("first")!, 2, "state", { revision: 3 });
    expect(view.result.current.error).toBe(true);
    const currentStream = streams.get("first");
    await act(async () => view.result.current.refresh(true));
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.page?.events[0].content).toBe("first history");
    expect(streams.get("first")).toBe(currentStream);
  });

  it("does not turn a live-only refresh failure into a persistent history error", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    vi.spyOn(client, "live").mockRejectedValueOnce(new Error("live unavailable"));
    await act(async () => view.result.current.refresh());
    expect(view.result.current.error).toBe(true);
    emit(streams.get("first")!, 1, "state", { revision: 2 });
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.page?.events[0].content).toBe("first history");
  });

  it.each(["session", "cache", "newer history"])(
    "ignores an old history failure after %s replacement",
    async (replacement) => {
      const { client, streams } = fixture();
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
      const pending = deferred<Awaited<ReturnType<WebClient["events"]>>>();
      const events = vi.spyOn(client, "events").mockReturnValueOnce(pending.promise);
      let choosing!: Promise<void>;
      act(() => {
        choosing = view.result.current.choose("first");
      });
      await waitFor(() => expect(view.result.current.live?.sessionId).toBe("first"));
      if (replacement === "session") await act(async () => view.result.current.choose("second"));
      else if (replacement === "cache")
        emit(streams.get("first")!, 1, "snapshot", {
          live: view.result.current.live!,
          items: [],
          historyCacheEpoch: "new-cache",
        });
      else emit(streams.get("first")!, 1, "invalidate", { domains: ["history"] });
      await waitFor(() =>
        expect(view.result.current.page?.events[0].content).toBe(
          replacement === "session" ? "second history" : "first history",
        ),
      );
      expect(events).toHaveBeenCalledTimes(2);
      await act(async () => {
        pending.reject(new Error("obsolete history failure"));
        await choosing;
      });
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.selected).toBe(replacement === "session" ? "second" : "first");
    },
  );

  it("ignores a live failure from before a history cache replacement", async () => {
    const { client, streams } = fixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    const live = deferred<Awaited<ReturnType<WebClient["live"]>>>();
    vi.spyOn(client, "live").mockReturnValueOnce(live.promise);
    let choosing!: Promise<void>;
    act(() => {
      choosing = view.result.current.choose("first");
    });
    await waitFor(() => expect(view.result.current.live?.sessionId).toBe("first"));
    emit(streams.get("first")!, 1, "snapshot", {
      live: view.result.current.live!,
      items: [],
      historyCacheEpoch: "new-cache",
    });
    await waitFor(() => expect(view.result.current.page?.events[0].content).toBe("first history"));
    await act(async () => {
      live.reject(new Error("obsolete live failure"));
      await choosing;
    });
    expect(view.result.current.error).toBe(false);
  });
});

const historyStatus: HistorySearchStatus = {
  enabled: true,
  generation: "generation",
  bytes: 100,
  limitBytes: 10000,
  budgetExceeded: false,
  sources: [
    {
      agent: "cursor",
      body: "supported",
      tools: "unsupported",
      coverage: {
        total: 1,
        ready: 0,
        building: 0,
        partial: 1,
        stale: 0,
        unavailable: 0,
        limitations: ["cursor-tools-unsupported"],
      },
    },
  ],
  coverage: {
    total: 2,
    ready: 1,
    building: 0,
    partial: 1,
    stale: 0,
    unavailable: 0,
    limitations: ["cursor-tools-unsupported"],
  },
};
describe("history coverage status", () => {
  it("separates complete Cursor messages from unsupported tools and overall coverage", () => {
    render(<HistoryCoverageStatus agentName={agentName} status={historyStatus} locale="en-US" />);

    const sources = screen.getByRole("list", { name: "Source coverage" });
    expect(sources.textContent).toBe("Cursor: Messages Supported · Tool records Not supported");
    expect(sources).not.toHaveTextContent("0/1");
    expect(
      screen.getByText(
        "Index coverage: Ready 1/2 · Building 0 · Partial 1 · Stale 0 · Unavailable 0",
      ),
    ).toBeVisible();
  });

  it.each(["damaged-record", "source-record-limit", "source-byte-limit"])(
    "preserves partial Cursor messages and overall counts for %s",
    (limitation) => {
      const coverage = {
        ...historyStatus.coverage,
        total: 1,
        ready: 0,
        limitations: ["cursor-tools-unsupported", limitation],
      };
      render(
        <HistoryCoverageStatus
          agentName={agentName}
          status={{
            ...historyStatus,
            coverage,
            sources: [{ agent: "cursor", body: "partial", tools: "unsupported", coverage }],
          }}
          locale="en-US"
        />,
      );

      const sources = screen.getByRole("list", { name: "Source coverage" });
      expect(sources.textContent).toBe("Cursor: Messages Partial · Tool records Not supported");
      expect(sources).not.toHaveTextContent("0/1");
      expect(
        screen.getByText(
          "Index coverage: Ready 0/1 · Building 0 · Partial 1 · Stale 0 · Unavailable 0",
        ),
      ).toBeVisible();
      expect(screen.getByRole("status")).toHaveTextContent(limitation);
    },
  );
});
const historyReference: ResolvedHistoryReference = {
  reference: {
    sessionId: "readonly-source",
    recordId: "record",
    chunkId: "chunk",
    sourceRevision: "revision",
    start: 0,
    end: 15,
    contentHash: "hash",
  },
  title: "Read-only history",
  agent: "openclaw",
  kind: "tool-output",
  toolName: "read",
  content: "private excerpt",
};
function historyFixture(
  options: {
    references?: Array<ResolvedHistoryReference & { workspaceId?: string }>;
    workspaces?: Array<{ id: string; name: string }>;
    initialLive?: Partial<Live>;
  } = {},
) {
  const f = fixture(false, options.initialLive);
  const references: Array<ResolvedHistoryReference & { workspaceId?: string }> =
    options.references ?? [historyReference];
  const grant = { scope: "allowed", send: true, search: true };
  const original = f.bridge.request.bind(f.bridge);
  const request = vi
    .spyOn(f.bridge, "request")
    .mockImplementation(
      async <T,>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
        if (path === "access")
          return {
            ...(await original<Record<string, unknown>>(path, body, signal)),
            ...(grant.search ? { historySearch: true, historySearchScope: grant.scope } : {}),
            device: { id: "local", name: "Desktop", send: grant.send, approve: true, manage: true },
          } as T;
        if (path === "catalog")
          return {
            ...(await original<Awaited<ReturnType<WebClient["catalog"]>>>(path, body, signal)),
            workspaces: options.workspaces ?? [{ id: "workspace", name: "Project" }],
          } as T;
        if (path === "history/status") return historyStatus as T;
        if (path === "history/search")
          return {
            status: historyStatus,
            nextCursor: null,
            limited: false,
            hits: references.map((item) => ({
              location: item.reference,
              workspaceId: item.workspaceId ?? "workspace",
              agent: item.agent,
              title: item.title,
              timestamp: null,
              kind: item.kind,
              toolName: item.toolName,
              indexedAt: "2026-10-08T00:00:00.000Z",
              snippet: item.content,
              matchRanges: [[0, 7]],
              stale: false,
            })),
          } as T;
        if (path === "history/locate") {
          const item =
            references.find(
              (reference) =>
                reference.reference.recordId === (body as { recordId: string }).recordId,
            ) ?? references[0];
          return {
            ...item,
            location: item.reference,
            workspaceId: item.workspaceId ?? "workspace",
            timestamp: null,
            contentHash: item.reference.contentHash,
            before: null,
            after: null,
          } as T;
        }
        if (path === "history/references") {
          const requested = (body as { references: ResolvedHistoryReference["reference"][] })
            .references;
          const resolved = requested.map((reference) => {
            const item = references.find((item) => item.reference.recordId === reference.recordId);
            if (!item) throw new Error("history_reference_unavailable");
            return {
              ...item,
              reference,
              content: item.content.slice(reference.start, reference.end),
            };
          });
          return {
            references: resolved,
            text: resolved.map((item) => item.content).join("\n\n"),
          } as T;
        }
        if (path === "send") return { accepted: true } as T;
        return original<T>(path, body, signal);
      },
    );
  return { ...f, grant, request };
}
async function openHistorySearch() {
  fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
  fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
    target: { value: "private" },
  });
  await screen.findByRole("button", { name: /Read-only history/ });
}
async function quoteHistoryResult(title = "Read-only history") {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(title) }));
  await screen.findByRole("region", { name: "Source" });
  fireEvent.click(screen.getByRole("button", { name: "Reference in current conversation" }));
  await screen.findByTitle("Reference added to the current draft");
}
describe("history references through the shared conversation provider", () => {
  it.each([false, true])(
    "preserves reselected draft items when an earlier send settles (reader remount: %s)",
    async (remount) => {
      const independent = {
        ...historyReference,
        title: "Independent history item",
        reference: { ...historyReference.reference, recordId: "independent" },
      };
      const { client, request, sessions, bridge } = historyFixture({
        references: [historyReference, independent],
      });
      sessions[0].agent = "codex";
      const original = request.getMockImplementation()!;
      const sends: Array<{ requestId: string }> = [];
      const resource = { id: "resource", kind: "file", name: "workspace.md", available: true };
      const sendRequested = deferred<void>();
      const nextRequested = deferred<void>();
      const sendResponse = deferred<never>();
      const receiptReturned = deferred<void>();
      let catalogReturned: ReturnType<typeof deferred<void>> | undefined;
      let settled = false;
      let uploads = 0;
      vi.mocked(bridge.uploadAttachment).mockImplementation(async (_sessionId, file) => ({
        id: `attachment-${++uploads}`,
        name: file.name,
        mime: file.type,
        size: file.size,
        version: "v1",
      }));
      request.mockImplementation(async <T,>(path: string, body?: unknown, signal?: AbortSignal) => {
        const route = path.split("?")[0];
        if (route === "access") {
          const access = (await original(path, body, signal)) as Awaited<
            ReturnType<WebClient["access"]>
          >;
          return {
            ...access,
            device: {
              ...access.device,
              accessMode: "full",
              advancedControl: true,
              attachments: true,
            },
          } as T;
        }
        if (route === "codex/capabilities" || route === "managed/capabilities")
          return {
            sessionId: "first",
            executionMode: "codex-managed",
            status: "idle",
            features: { context: { available: true }, attachments: { available: true } },
          } as T;
        if (route === "codex/context-options")
          return { sessionId: "first", revision: 1, resources: [resource], available: true } as T;
        if (route === "send") {
          sends.push(body as { requestId: string });
          if (sends.length === 2) {
            nextRequested.resolve();
            return { accepted: true } as T;
          }
          sendRequested.resolve(undefined);
          return sendResponse.promise;
        }
        if (route === `requests/${sends[0]?.requestId}`) {
          if (settled) receiptReturned.resolve(undefined);
          return {
            found: settled,
            requestId: sends[0].requestId,
            ...(settled && {
              sessionId: "first",
              operation: "send",
              status: "accepted",
              completionObserved: true,
            }),
          } as T;
        }
        const response = await original(path, body, signal);
        if (route === "catalog") catalogReturned?.resolve(undefined);
        return response as T;
      });
      function whenRendered<T>(read: () => T | null): Promise<T> {
        return new Promise((resolve) => {
          const observer = new MutationObserver(check);
          function check() {
            const value = read();
            if (value === null) return;
            observer.disconnect();
            resolve(value);
          }
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          check();
        });
      }
      async function pickReference(title = historyReference.title!) {
        fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
        const query = screen.getByRole<HTMLInputElement>("textbox", {
          name: "Search messages and tool records",
        });
        fireEvent.change(query, { target: { value: "private" } });
        const form = query.form!;
        await whenRendered(() => {
          const submit = within(form).queryByRole<HTMLButtonElement>("button", { name: "Search" });
          return submit && !submit.disabled ? submit : null;
        });
        fireEvent.submit(form);
        const hit = await whenRendered(() =>
          screen.queryByRole("button", { name: new RegExp(title) }),
        );
        fireEvent.click(hit);
        await whenRendered(() => screen.queryByRole("region", { name: "Source" }));
        fireEvent.click(screen.getByRole("button", { name: "Reference in current conversation" }));
        await whenRendered(() => screen.queryByTitle("Reference added to the current draft"));
        fireEvent.click(screen.getByRole("button", { name: /^Close$/ }));
      }
      async function pickResource() {
        fireEvent.click(screen.getByRole("button", { name: "Add context" }));
        const add = within(
          await whenRendered(() => screen.queryByRole("dialog", { name: "Add context" })),
        );
        fireEvent.click(add.getByRole("button", { name: "Files and folders" }));
        fireEvent.click(
          await whenRendered(() => add.queryByRole("checkbox", { name: /workspace\.md/ })),
        );
        fireEvent.click(add.getByRole("button", { name: "Done" }));
      }
      const editorOptions = { name: "Send a message" };
      const editor = () => screen.getByRole("textbox", editorOptions);
      const references = () => screen.getByRole("region", { name: "History references" });
      const removeResource = { name: /Remove.*workspace\.md/ };
      const previewAttachment = { name: /Preview attachment.*same\.png/i };
      async function pickAttachment() {
        fireEvent.paste(editor(), {
          clipboardData: { files: [new File(["same bytes"], "same.png", { type: "image/png" })] },
        });
        await whenRendered(() => screen.queryByRole("button", previewAttachment));
      }
      const onSessionChange = vi.fn();
      const conversation = (refreshRevision: number) => (
        <EmbeddedConversation
          client={client}
          sessionId="first"
          locale="en-US"
          onSessionChange={onSessionChange}
          refreshRevision={refreshRevision}
        />
      );
      const view = render(conversation(0));
      async function refreshCatalog(availability: "readable" | "metadata-only", revision: number) {
        const returned = deferred<void>();
        const reader = whenRendered(() => {
          const input = screen.queryByRole("textbox", editorOptions);
          return !!input === (availability === "readable") ? true : null;
        });
        catalogReturned = returned;
        sessions[0].availability = availability;
        view.rerender(conversation(revision));
        await act(async () => {
          await returned.promise;
        });
        await reader;
        catalogReturned = undefined;
      }
      await whenRendered(() => screen.queryByText("first history"));
      await pickReference();
      await pickResource();
      if (remount) {
        await refreshCatalog("metadata-only", 1);
        await refreshCatalog("readable", 2);
        expect(screen.getByRole("button", removeResource)).toBeVisible();
        expect(sends).toHaveLength(0);
      }
      await pickAttachment();
      fireEvent.change(editor(), { target: { value: "Draft A" } });
      const send = await whenRendered(() => {
        const button = screen.queryByRole<HTMLButtonElement>("button", { name: "Send" });
        return button && !button.disabled ? button : null;
      });
      await act(async () => {
        fireEvent.click(send);
        await sendRequested.promise;
      });
      const scope = pendingScope("", "local");
      expect(readPending(scope).map(({ requestId }) => requestId)).toEqual([sends[0]?.requestId]);
      expect(sends).toEqual([
        expect.objectContaining({
          text: "Draft A",
          historyReferences: [historyReference.reference],
          resourceIds: [resource.id],
          attachmentIds: ["attachment-1"],
        }),
      ]);
      const detached = whenRendered(() => {
        const input = screen.queryByRole<HTMLTextAreaElement>("textbox", editorOptions);
        return input &&
          !input.disabled &&
          !screen.queryByRole("region", { name: "History references" }) &&
          !screen.queryByRole("button", removeResource) &&
          !screen.queryByRole("button", previewAttachment)
          ? true
          : null;
      });
      await act(async () => {
        sendResponse.reject(new ApiError(504, "outcome_unknown", "unknown"));
      });
      await detached;
      expect(screen.queryByRole("button", removeResource)).not.toBeInTheDocument();

      fireEvent.change(editor(), { target: { value: "Draft B" } });
      await pickReference();
      await pickResource();
      await pickAttachment();
      expect(references()).toHaveTextContent("Read-only history");
      expect(screen.getByRole("button", removeResource)).toBeVisible();

      if (remount) {
        await pickReference(independent.title);
        // A transient metadata-only catalog entry removes the reader, but the same
        // session and history-search scope remain selected in the controller.
        await refreshCatalog("metadata-only", 3);
        expect(readPending(scope)).toHaveLength(1);
        await refreshCatalog("readable", 4);
        expect(screen.getByRole("button", removeResource)).toBeVisible();
        expect(screen.queryByRole("button", previewAttachment)).not.toBeInTheDocument();
        await pickAttachment();
      }
      const receiptApplied = deferred<void>();
      const unsubscribe = subscribePending(() => {
        if (!readPending(scope).length) receiptApplied.resolve(undefined);
      });
      try {
        settled = true;
        await act(async () => {
          publishSessionInvalidation(client, "first", ["receipts"]);
          await receiptReturned.promise;
          await receiptApplied.promise;
        });
      } finally {
        unsubscribe();
      }
      expect(sends).toHaveLength(1);
      expect(editor()).toHaveValue("Draft B");
      if (remount) expect(references()).toHaveTextContent(independent.title);
      expect(screen.getByRole("button", removeResource)).toBeVisible();
      expect(screen.getByRole("button", previewAttachment)).toBeVisible();
      expect(uploads).toBe(remount ? 3 : 2);
      expect(references()).toHaveTextContent("Read-only history");
      if (remount) {
        const sendB = await whenRendered(() => {
          const button = screen.queryByRole<HTMLButtonElement>("button", { name: "Send" });
          return button && !button.disabled ? button : null;
        });
        await act(async () => {
          fireEvent.click(sendB);
          await nextRequested.promise;
        });
        expect(sends).toHaveLength(2);
        expect(sends[1]).toMatchObject({ text: "Draft B", resourceIds: [resource.id] });
        expect(sends[1]).not.toHaveProperty("resourceSelections");
        expect(screen.queryByRole("button", removeResource)).not.toBeInTheDocument();
      }
    },
  );

  it.each([
    {
      name: "CRLF before the selected line",
      content: "first\r\nsecond\r\nthird",
      selected: "second",
      expected: "second",
    },
    {
      name: "multiple selected CRLF lines",
      content: "first\r\nsecond\r\nthird\r\nlast",
      selected: "second\nthird",
      expected: "second\r\nthird",
    },
    {
      name: "standalone CR lines",
      content: "first\rsecond\rthird",
      selected: "second\nthird",
      expected: "second\rthird",
    },
    {
      name: "Unicode after mixed line endings",
      content: "🙂头\r\nprivate🙂\r尾\nend",
      selected: "private🙂\n尾",
      expected: "private🙂\r尾",
    },
    {
      name: "a trailing CRLF",
      content: "first\r\nsecond\r\n",
      selected: "second\n",
      expected: "second\r\n",
    },
  ])("quotes and sends the exact source selection with $name", async (example) => {
    const { client, request } = historyFixture({
      references: [{ ...historyReference, content: example.content }],
    });
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    await openHistorySearch();
    fireEvent.click(await screen.findByRole("button", { name: /Read-only history/ }));
    await screen.findByRole("region", { name: "Source" });
    const excerpt = screen.getByRole("textbox", {
      name: "Reference excerpt",
    }) as HTMLTextAreaElement;
    const displayed = example.content.replace(/\r\n?/g, "\n");
    expect(excerpt.value).toBe(displayed);
    const start = displayed.indexOf(example.selected);
    expect(start).toBeGreaterThanOrEqual(0);
    act(() => {
      excerpt.focus();
      excerpt.setSelectionRange(start, start + example.selected.length);
      fireEvent.select(excerpt);
    });
    fireEvent.click(screen.getByRole("button", { name: "Reference in current conversation" }));
    await screen.findByTitle("Reference added to the current draft");
    const sourceStart = example.content.indexOf(example.expected);
    const expectedReference = {
      ...historyReference.reference,
      start: sourceStart,
      end: sourceStart + example.expected.length,
    };
    expect(request).toHaveBeenCalledWith(
      "history/references",
      { references: [expectedReference] },
      expect.any(AbortSignal),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("textbox", { name: "Send a message" })).toHaveValue("");
    expect(screen.getByLabelText("Message preview").textContent).toBe(
      `[History reference: Read-only history · openclaw · tool-output · read]\n${example.expected}\n[/History reference]`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(request.mock.calls.some(([path]) => path === "send")).toBe(true));
    expect(request.mock.calls.filter(([path]) => path === "send")).toHaveLength(1);
    expect(request.mock.calls.find(([path]) => path === "send")?.[1]).toMatchObject({
      sessionId: "first",
      text: "",
      historyReferences: [expectedReference],
    });
  });
  it.each([
    { content: "İstanbul", query: "i", highlighted: ["İ"] },
    { content: "ſcript s", query: "s", highlighted: ["s"] },
    { content: "UPPER upper", query: "UpPeR", highlighted: ["UPPER", "upper"] },
    { content: "x[a.*] [A.*]", query: "[a.*]", highlighted: ["[a.*]", "[A.*]"] },
    { content: "😀İx😀i", query: "i", highlighted: ["İ", "i"] },
    { content: "𐐀 x 𐐨", query: "𐐨", highlighted: ["𐐀", "𐐨"] },
    { content: "ΟΣΑ", query: "ΟΣ", highlighted: ["ΟΣ"] },
    { content: "ΚΟΣΜΟΣ", query: "κος", highlighted: ["ΚΟΣ"] },
    { content: "Σςσ İ🙂Σ", query: "σ", highlighted: ["Σ", "ς", "σ", "Σ"] },
    { content: "x".repeat(120), query: "x", highlighted: Array<string>(100).fill("x") },
  ])("uses literal lowercase matching in the source window for $content", async (example) => {
    const { client } = historyFixture({
      references: [{ ...historyReference, content: example.content }],
    });
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
      target: { value: example.query },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Read-only history/ }));
    const source = await screen.findByRole("region", { name: "Source" });
    expect(source.querySelector("pre")?.textContent).toBe(example.content);
    expect(Array.from(source.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual(
      example.highlighted,
    );
  });
  it("opens a read-only tool hit without changing the target or draft, then sends descriptors only", async () => {
    const { client, request } = historyFixture();
    const changed = vi.fn();
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={changed}
      />,
    );
    await screen.findByText("first history");
    const draft = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(draft, { target: { value: "Keep my draft" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
      target: { value: "private" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Messages and tools" }), {
      target: { value: "tools" },
    });
    expect(await screen.findByText("Partially indexed")).toHaveAccessibleDescription(
      expect.stringContaining("Cursor: Messages Supported · Tool records Not supported"),
    );
    const indexedAt = "2026-10-08T00:00:00.000Z";
    const expectedTime = new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(indexedAt));
    const indexedTime = await screen.findByText(expectedTime, {
      selector: "time",
      exact: true,
      normalizer: (value) => value,
    });
    expect(indexedTime).toHaveAttribute("datetime", indexedAt);
    expect(indexedTime.parentElement).toHaveTextContent("Indexed:");
    expect(indexedTime).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: /Read-only history/ }));
    expect(await screen.findByRole("region", { name: "Source" })).toBeVisible();
    expect(document.querySelector("mark")?.textContent).toBe("private");
    fireEvent.click(screen.getByRole("button", { name: "Reference in current conversation" }));
    await screen.findByTitle("Reference added to the current draft");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(draft).toHaveValue("Keep my draft");
    expect(changed).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "History references" })).toHaveTextContent(
      "Read-only history",
    );
    const preview = screen.getByLabelText("Message preview");
    const referenceText =
      "[History reference: Read-only history · openclaw · tool-output · read]\nprivate excerpt\n[/History reference]";
    expect(preview.textContent).toBe(`Keep my draft\n\n${referenceText}`);
    expect(preview.closest("details")).toHaveAttribute("open");
    expect(request).toHaveBeenCalledWith(
      "history/search",
      expect.objectContaining({ query: "private", kinds: ["tool-input", "tool-output"] }),
      expect.any(AbortSignal),
    );
    fireEvent.change(draft, { target: { value: "" } });
    expect(preview.textContent).toBe(referenceText);
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(request.mock.calls.some(([path]) => path === "send")).toBe(true));
    const body = request.mock.calls.find(([path]) => path === "send")?.[1];
    expect(body).toMatchObject({
      sessionId: "first",
      text: "",
      historyReferences: [historyReference.reference],
    });
    expect(JSON.stringify(body)).not.toContain("private excerpt");
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "History references" })).not.toBeInTheDocument(),
    );
  });
  it("previews the draft and every source label, and updates immediately after editing or removing references", async () => {
    const reply: ResolvedHistoryReference = {
      ...historyReference,
      reference: { ...historyReference.reference, recordId: "reply", contentHash: "reply-hash" },
      title: "Earlier reply",
      agent: "claude-code",
      kind: "assistant",
      toolName: null,
      content: "another excerpt",
    };
    const { client } = historyFixture({ references: [historyReference, reply] });
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    const draft = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(draft, { target: { value: "  Review both sources  " } });
    expect(screen.queryByLabelText("Message preview")).not.toBeInTheDocument();
    await openHistorySearch();
    await quoteHistoryResult();
    fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    await quoteHistoryResult("Earlier reply");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const referenceText =
      "[History reference: Read-only history · openclaw · tool-output · read]\nprivate excerpt\n[/History reference]";
    const replyText =
      "[History reference: Earlier reply · claude-code · assistant]\nanother excerpt\n[/History reference]";
    const preview = screen.getByLabelText("Message preview");
    expect(preview.textContent).toBe(`Review both sources\n\n${referenceText}\n\n${replyText}`);
    expect(preview.closest("details")).toHaveAttribute("open");
    fireEvent.change(draft, { target: { value: "Changed draft" } });
    expect(preview.textContent).toBe(`Changed draft\n\n${referenceText}\n\n${replyText}`);
    fireEvent.click(screen.getByRole("button", { name: "Remove reference: Read-only history" }));
    expect(preview.textContent).toBe(`Changed draft\n\n${replyText}`);
    fireEvent.click(screen.getByRole("button", { name: "Remove reference: Earlier reply" }));
    expect(screen.queryByLabelText("Message preview")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "History references" })).not.toBeInTheDocument();
    expect(draft).toHaveValue("Changed draft");
  });
  it("identifies same-title results and their source windows by authorized workspace names or IDs", async () => {
    const { client } = historyFixture({
      references: [
        { ...historyReference, workspaceId: "workspace" },
        {
          ...historyReference,
          reference: { ...historyReference.reference, recordId: "other-record" },
          workspaceId: "workspace-other",
        },
        {
          ...historyReference,
          reference: { ...historyReference.reference, recordId: "unnamed-record" },
          workspaceId: "workspace-unnamed",
        },
        {
          ...historyReference,
          reference: { ...historyReference.reference, recordId: "unmapped-record" },
          workspaceId: "workspace-unmapped",
        },
      ],
      workspaces: [
        { id: "workspace", name: "Project Alpha" },
        { id: "workspace-other", name: "Project Beta" },
        { id: "workspace-unnamed", name: " " },
      ],
    });
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
      target: { value: "private" },
    });
    const results = await screen.findAllByRole("button", { name: /Read-only history/ });
    expect(results).toHaveLength(4);
    const workspaceLabels = [
      "Project Alpha",
      "Project Beta",
      "workspace-unnamed",
      "workspace-unmapped",
    ];
    for (const [index, label] of workspaceLabels.entries()) {
      expect(results[index]).toHaveTextContent(`Workspace: ${label}`);
      fireEvent.click(screen.getAllByRole("button", { name: /Read-only history/ })[index]);
      expect(await screen.findByRole("region", { name: "Source" })).toHaveTextContent(
        `Workspace: ${label}`,
      );
      fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    }
  });
  it.each(["scope", "send", "search", "session"] as const)(
    "clears the sensitive preview after %s changes",
    async (change) => {
      const { client, grant } = historyFixture();
      const props = {
        client,
        sessionId: "first",
        locale: "en-US" as const,
        onSessionChange: vi.fn(),
      };
      const view = render(<EmbeddedConversation {...props} />);
      await screen.findByText("first history");
      fireEvent.change(screen.getByRole("textbox", { name: "Send a message" }), {
        target: { value: "Keep my draft" },
      });
      await openHistorySearch();
      await quoteHistoryResult();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByLabelText("Message preview")).toHaveTextContent("private excerpt");
      if (change === "scope") grant.scope = "narrowed";
      if (change === "send") grant.send = false;
      if (change === "search") grant.search = false;
      view.rerender(
        <EmbeddedConversation
          {...props}
          sessionId={change === "session" ? "second" : "first"}
          refreshRevision={1}
        />,
      );
      await waitFor(() =>
        expect(screen.queryByLabelText("Message preview")).not.toBeInTheDocument(),
      );
      expect(screen.queryByText("private excerpt")).not.toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "History references" })).not.toBeInTheDocument();
      if (change === "session") await screen.findByText("second history");
      else if (change !== "send")
        expect(screen.getByRole("textbox", { name: "Send a message" })).toHaveValue(
          "Keep my draft",
        );
    },
  );
  it.each(["results", "source"] as const)(
    "clears workspace attribution and private %s on a grant change",
    async (visible) => {
      const { client, grant } = historyFixture();
      const props = {
        client,
        sessionId: "first",
        locale: "en-US" as const,
        onSessionChange: vi.fn(),
      };
      const view = render(<EmbeddedConversation {...props} />);
      await screen.findByText("first history");
      await openHistorySearch();
      const hit = screen.getByRole("button", { name: /Read-only history/ });
      expect(hit).toHaveTextContent("Workspace: Project");
      if (visible === "source") {
        fireEvent.click(hit);
        expect(await screen.findByRole("region", { name: "Source" })).toHaveTextContent(
          "Workspace: Project",
        );
      }
      grant.scope = "narrowed";
      view.rerender(<EmbeddedConversation {...props} refreshRevision={1} />);
      await waitFor(() =>
        expect(
          screen.queryByRole("textbox", { name: "Search messages and tool records" }),
        ).not.toBeInTheDocument(),
      );
      expect(screen.queryByText("Workspace: Project")).not.toBeInTheDocument();
      expect(screen.queryByText("private excerpt")).not.toBeInTheDocument();
    },
  );
  it("counts query Unicode code points and never silently truncates longer input", async () => {
    const { client } = historyFixture();
    const search = vi.spyOn(client, "historySearch");
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    const input = screen.getByRole("textbox", { name: "Search messages and tool records" });
    fireEvent.change(input, { target: { value: "🙂".repeat(256) } });
    await screen.findByRole("button", { name: /Read-only history/ });
    expect(search.mock.calls.at(-1)?.[0].query).toBe("🙂".repeat(256));
    fireEvent.change(input, { target: { value: " OR " } });
    await waitFor(() => expect(search.mock.calls.at(-1)?.[0].query).toBe(" OR "));
    const count = search.mock.calls.length;
    fireEvent.change(input, { target: { value: "🙂".repeat(257) } });
    expect(input).toHaveValue("🙂".repeat(257));
    expect(screen.getByRole("alert")).toHaveTextContent("Use at most 256 Unicode characters.");
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(search).toHaveBeenCalledTimes(count);
    fireEvent.change(input, { target: { value: " ".repeat(256) + "a" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Use at most 256 Unicode characters.");
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
  });
  it("includes active and archived histories together when requested", async () => {
    const { client } = historyFixture();
    const original = client.historySearch.bind(client);
    const search = vi.spyOn(client, "historySearch").mockImplementation(async (query, signal) => {
      const result = await original(query, signal);
      const active = result.hits[0];
      return {
        ...result,
        hits:
          query.archived === true
            ? [{ ...active, title: "Archived history" }]
            : query.archived === false
              ? [active]
              : [active, { ...active, title: "Archived history" }],
      };
    });
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
      target: { value: "private" },
    });
    await screen.findByRole("button", { name: /Read-only history/ });
    expect(screen.queryByRole("button", { name: /Archived history/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Include archived conversations" }));
    await screen.findByRole("button", { name: /Archived history/ });
    expect(screen.getByRole("button", { name: /Read-only history/ })).toBeVisible();
    expect(search.mock.calls.at(-1)?.[0]).not.toHaveProperty("archived");
  });
  it("discards search content that arrives after the grant scope changed", async () => {
    const { client, grant } = historyFixture();
    const oldSearch = client.historySearch.bind(client);
    const pending = deferred<Awaited<ReturnType<WebClient["historySearch"]>>>();
    const search = vi.spyOn(client, "historySearch").mockReturnValueOnce(pending.promise);
    render(
      <EmbeddedConversation
        client={client}
        sessionId="first"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
    await screen.findByText("first history");
    const draft = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(draft, { target: { value: "Keep my draft" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Search conversation content" })[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search messages and tool records" }), {
      target: { value: "private" },
    });
    await waitFor(() => expect(search).toHaveBeenCalledOnce());
    grant.scope = "narrowed";
    await act(async () => pending.resolve(await oldSearch({ query: "private" })));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Search messages and tool records" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("private excerpt")).not.toBeInTheDocument();
    expect(draft).toHaveValue("Keep my draft");
  });
  it("drops references on grant narrowing while retaining text and rejects a reference for the old target", async () => {
    const { client, grant } = historyFixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    act(() => {
      view.result.current.setMessage("Keep my draft");
      view.result.current.addHistoryReference(historyReference, "first");
    });
    expect(view.result.current.historyReferences).toHaveLength(1);
    grant.scope = "narrowed";
    await act(async () => view.result.current.refresh());
    expect(view.result.current.historyReferences).toHaveLength(0);
    expect(view.result.current.message).toBe("Keep my draft");
    await act(async () => view.result.current.choose("second"));
    expect(() => view.result.current.addHistoryReference(historyReference, "first")).toThrow(
      "history_reference_unavailable",
    );
  });
  it.each([
    { status: 409, code: "history-source-owner-changed", retained: 0 },
    { status: 500, code: "request_failed", retained: 1 },
  ])(
    "revalidates reference ownership over HTTP and retains $retained quotes after $status",
    async ({ status, code, retained }) => {
      const { bridge } = historyFixture();
      let sourceFailure = false;
      const transport = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const path = String(url).replace("/api/web/v1/", "");
        if (path.startsWith("stream?")) return new TestSseConnection(init?.signal).response;
        if (sourceFailure && path === "history/references")
          return new Response(JSON.stringify({ error: code }), { status });
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        return new Response(
          JSON.stringify(await bridge.request(path, body, init?.signal ?? undefined)),
          {
            status: 200,
          },
        );
      });
      const client = new WebClient(transport);
      const view = renderHook(() => useSessionController({ client, embedded: true }));
      try {
        await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
        await act(async () => view.result.current.choose("first"));
        const preview = await client.historyReferences([historyReference.reference]);
        vi.useFakeTimers();
        act(() => {
          view.result.current.setMessage("Keep my draft");
          view.result.current.addHistoryReference(preview.references[0], "first");
        });
        expect(view.result.current.historyReferences).toHaveLength(1);
        sourceFailure = true;
        transport.mockClear();

        await act(async () => vi.advanceTimersByTimeAsync(5000));

        expect(
          transport.mock.calls.filter(([url]) => String(url).endsWith("/history/references")),
        ).toHaveLength(1);
        expect(view.result.current.historyReferences).toHaveLength(retained);
        expect(view.result.current.message).toBe("Keep my draft");
        expect(transport.mock.calls.some(([url]) => String(url).endsWith("/send"))).toBe(false);
      } finally {
        view.unmount();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );
  it("rejects reference byte and count overflow, and does not send an oversized expanded message", async () => {
    const { client, request } = historyFixture();
    const view = renderHook(() => useSessionController({ client, embedded: true }));
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
    await act(async () => view.result.current.choose("first"));
    expect(() =>
      view.result.current.addHistoryReference(
        { ...historyReference, content: "界".repeat(2731) },
        "first",
      ),
    ).toThrow("history_reference_limit");
    act(() => {
      for (let i = 0; i < 5; i++)
        view.result.current.addHistoryReference(
          {
            ...historyReference,
            reference: { ...historyReference.reference, recordId: String(i) },
          },
          "first",
        );
    });
    expect(() => view.result.current.addHistoryReference(historyReference, "first")).toThrow(
      "history_reference_limit",
    );
    act(() => view.result.current.setMessage("a".repeat(15990)));
    await act(async () => view.result.current.control("send"));
    expect(request.mock.calls.some(([path]) => path === "send")).toBe(false);
  });
});
