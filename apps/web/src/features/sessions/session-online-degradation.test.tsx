// @vitest-environment jsdom
import { useLayoutEffect } from "react";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationEventPage,
  type Live,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { SessionReader, webLayoutCopy } from "@agentkib/session-ui";
import { render } from "@/features/conversation/web-reader-test-utils";
import {
  useSessionController,
  type SessionController,
} from "@/features/conversation/web-session-controller";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const page = (text: string, id = text): ConversationEventPage => ({
  events: [{ id, kind: "agent-message", content: text, attachment_count: 0, truncated: false }],
  warnings: [],
});

const live = (sessionId = "first", revision = 1): Live => ({
  sessionId,
  revision,
  status: "idle",
  executionMode: "claude-managed",
  sendEnabled: true,
  approvals: [],
  questions: [],
});

async function mountPairedWebConversation() {
  const streams = new Map<string, SessionStreamHandlers>();
  const closeStream = vi.fn<(id: string) => void>();
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string) {
      const operation = path.split("?")[0];
      const id = new URLSearchParams(path.split("?")[1]).get("sessionId") ?? "";
      const result =
        operation === "access"
          ? {
              status: "approved",
              protocolVersion: 2,
              csrfToken: "synthetic",
              bootId: "boot",
              experimentalEnabled: true,
              device: { id: "paired-browser", send: true, approve: true, manage: true },
            }
          : operation === "catalog"
            ? {
                indexEnabled: true,
                sessions: ["first", "second"].map((sessionId) => ({
                  id: sessionId,
                  agent: "claude-code",
                  workspace_id: "workspace",
                  availability: "readable",
                  archived: false,
                  sidechain: false,
                })),
              }
            : operation === "events"
              ? page(`${id} history`)
              : operation === "live"
                ? live(id)
                : {};
      return result as Result;
    },
    stream(id, handlers) {
      streams.set(id, handlers);
      return () => {
        closeStream(id);
        if (streams.get(id) === handlers) streams.delete(id);
      };
    },
    uploadAttachment: vi.fn(),
  };

  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  const currentRef: { current: SessionController | undefined } = { current: undefined };

  function Harness() {
    const controller = useSessionController({ client, embedded: true });
    useLayoutEffect(() => {
      currentRef.current = controller;
    });
    return (
      <SessionReader
        session={controller}
        agent="Claude Code"
        addContextLabel="Add context"
        explainReason={(reason) => reason}
        composerBanner={false}
        queue={{}}
        Transcript={() => null}
        Operations={() => null}
        Composer={() => null}
        ContextUsage={() => null}
      />
    );
  }

  render(<Harness />);
  const controller = () => currentRef.current!;
  await waitFor(() => expect(controller().sessions).toHaveLength(2));

  const emit = (
    seq: number,
    type = "snapshot",
    payload: unknown = { live: live() },
    sessionId = "first",
  ) =>
    act(() => {
      streams.get(sessionId)!.event(
        "session-event",
        JSON.stringify({
          protocolVersion: 2,
          subscriptionId: sessionId,
          sessionId,
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq,
          cursor: `cursor-${seq}`,
          type,
          payload,
        }),
      );
    });

  const ready = (seq: number, sessionId = "first") =>
    act(() => {
      streams.get(sessionId)!.event("session-ready", JSON.stringify({ cursor: `cursor-${seq}` }));
    });

  const disconnect = (sessionId = "first") =>
    act(() => {
      streams.get(sessionId)!.error();
    });

  const openFirstOnline = async () => {
    await act(async () => {
      await controller().choose("first");
    });
    emit(0, "snapshot", { live: live("first") }, "first");
    ready(0, "first");
    expect(controller().online).toBe(true);
    expect(controller().streamReconnecting).toBe(false);
  };

  const bannerText = () => webLayoutCopy[controller().locale].connectionLost;

  return {
    client,
    streams,
    closeStream,
    controller,
    emit,
    ready,
    disconnect,
    openFirstOnline,
    bannerText,
  };
}

describe("session online degradation and remote disconnect retention (paired web)", () => {
  it("preserves immediate offline detection and 2s banner on real paired-web stream disconnect", async () => {
    const host = await mountPairedWebConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Real remote SSE disconnect flips online=false immediately without waiting for the 8s window.
    host.disconnect("first");
    expect(host.controller().online).toBe(false);
    expect(host.controller().streamReconnecting).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Existing 2s debounce shows the connection-lost banner promptly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Even if an independent HTTP refresh succeeds while the stream is still down, transport stays offline.
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(false);
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Stream reconnect + session-ready restores online immediately and clears the banner.
    host.emit(1, "snapshot", { live: live("first", 2) }, "first");
    host.ready(1, "first");
    expect(host.controller().online).toBe(true);
    expect(host.controller().streamReconnecting).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("does not flash offline on a single transient paired-web HTTP read error while the stream stays healthy", async () => {
    const host = await mountPairedWebConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(host.client, "access").mockRejectedValueOnce(new ApiError(503, "request_failed"));
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().streamReconnecting).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });
});

interface WireSseStream {
  push: (chunk: string) => void;
  close: () => void;
}

async function mountWiredWebConversation(connection: "same-origin" | "lan-http") {
  const encoder = new TextEncoder();
  const sseStreams: WireSseStream[] = [];
  let failLiveCount = 0;
  let failLiveMode: "none" | "reject-once" | "reject-always" | "hang" = "none";

  const jsonResponse = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });

  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/web/v1/info")) {
      return jsonResponse({
        protocolVersion: 1,
        conversationProtocolVersion: 2,
        transport: "lan",
        capabilities: { read: true, send: true, approve: true },
      });
    }
    if (url.includes("/api/web/v1/access")) {
      return jsonResponse({
        status: "approved",
        protocolVersion: 2,
        csrfToken: "synthetic",
        bootId: "boot",
        bearerToken: "synthetic-lan-token",
        experimentalEnabled: true,
        device: { id: "paired-browser", send: true, approve: true, manage: true },
      });
    }
    if (url.includes("/api/web/v1/catalog")) {
      return jsonResponse({
        indexEnabled: true,
        sessions: ["first", "second"].map((sessionId) => ({
          id: sessionId,
          agent: "claude-code",
          workspace_id: "workspace",
          availability: "readable",
          archived: false,
          sidechain: false,
        })),
      });
    }
    if (url.includes("/api/web/v1/events")) {
      return jsonResponse(page("first history"));
    }
    if (url.includes("/api/web/v1/live")) {
      if (failLiveMode === "reject-once") {
        failLiveMode = "none";
        failLiveCount++;
        return jsonResponse({ error: "request_failed" }, 503);
      }
      if (failLiveMode === "reject-always") {
        failLiveCount++;
        return jsonResponse({ error: "request_failed" }, 503);
      }
      if (failLiveMode === "hang") {
        failLiveCount++;
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return jsonResponse(live("first"));
    }
    if (url.includes("/api/web/v1/stream")) {
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamController = ctrl;
        },
      });
      sseStreams.push({
        push: (chunk) => streamController.enqueue(encoder.encode(chunk)),
        close: () => streamController.close(),
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return jsonResponse({});
  });

  const client = new WebClient(
    transport,
    connection === "lan-http"
      ? { type: "lan-http", origin: "http://192.168.1.25:4321" }
      : { type: "same-origin" },
  );
  const currentRef: { current: SessionController | undefined } = { current: undefined };

  function Harness() {
    const controller = useSessionController({ client, embedded: true });
    useLayoutEffect(() => {
      currentRef.current = controller;
    });
    return (
      <SessionReader
        session={controller}
        agent="Claude Code"
        addContextLabel="Add context"
        explainReason={(reason) => reason}
        composerBanner={false}
        queue={{}}
        Transcript={() => null}
        Operations={() => null}
        Composer={() => null}
        ContextUsage={() => null}
      />
    );
  }

  render(<Harness />);
  const controller = () => currentRef.current!;
  await waitFor(() => expect(controller().sessions).toHaveLength(2));

  await act(async () => {
    await controller().choose("first");
  });
  await waitFor(() => expect(sseStreams.length).toBeGreaterThanOrEqual(1));

  const sessionStream = () => sseStreams[sseStreams.length - 1]!;
  const pushSnapshotAndReady = async (seq: number) => {
    const eventData = JSON.stringify({
      protocolVersion: 2,
      subscriptionId: "first",
      sessionId: "first",
      runtimeBootId: "runtime",
      epoch: "epoch",
      seq,
      cursor: `cursor-${seq}`,
      type: "snapshot",
      payload: { live: live("first", seq + 1) },
    });
    await act(async () => {
      sessionStream().push(
        `event: session-event\ndata: ${eventData}\n\nevent: session-ready\ndata: ${JSON.stringify({ cursor: `cursor-${seq}` })}\n\n`,
      );
      await Promise.resolve();
    });
  };

  await pushSnapshotAndReady(0);
  await waitFor(() => expect(controller().online).toBe(true));

  return {
    client,
    controller,
    sessionStream,
    setLiveFailureMode(mode: typeof failLiveMode) {
      failLiveMode = mode;
    },
    getLiveFailures: () => failLiveCount,
    bannerText: () => webLayoutCopy[controller().locale].connectionLost,
  };
}

describe.each(["same-origin", "lan-http"] as const)(
  "production WebClient SSE wire path (%s)",
  (connection) => {
    it("preserves immediate offline and exact 2s banner on real SSE stream EOF", async () => {
      const host = await mountWiredWebConversation(connection);
      vi.useFakeTimers();

      await act(async () => {
        host.sessionStream().close();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(host.controller().online).toBe(false);
      expect(host.controller().streamReconnecting).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
      });
      expect(screen.queryByText(host.bannerText())).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByText(host.bannerText())).toBeVisible();
    });

    it("keeps healthy idle paired-web connection online after one transient 503 while SSE delivers heartbeats", async () => {
      const host = await mountWiredWebConversation(connection);
      vi.useFakeTimers();

      host.setLiveFailureMode("reject-once");
      await act(async () => {
        await host.controller().refresh(false);
      });
      expect(host.controller().online).toBe(true);

      // SSE delivers valid heartbeat comments, but no user actions or session events occur.
      await act(async () => {
        host.sessionStream().push(": heartbeat\n\n");
        await vi.advanceTimersByTimeAsync(12_000);
      });

      expect(host.controller().online).toBe(true);
      expect(host.controller().streamReconnecting).toBe(false);
      expect(screen.queryByText(host.bannerText())).toBeNull();
    });

    it("confirms silent SSE unreachability promptly via bounded probes when remote stays down", async () => {
      const host = await mountWiredWebConversation(connection);
      vi.useFakeTimers();

      // SSE hangs silently (no EOF), remote HTTP starts rejecting persistently.
      host.setLiveFailureMode("reject-always");
      await act(async () => {
        await host.controller().refresh(false);
      });
      // First 503 is still treated as transient (no single-fail immediate flip).
      expect(host.controller().online).toBe(true);

      // Bounded active confirmation probes confirm persistent failure at 2s (far faster than 8s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      expect(host.controller().online).toBe(false);
      expect(host.getLiveFailures()).toBeGreaterThanOrEqual(3);

      // 2s SessionReader debounce surfaces the connection-lost banner.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByText(host.bannerText())).toBeVisible();

      // Recovery restores online immediately and clears banner.
      host.setLiveFailureMode("none");
      await act(async () => {
        await host.controller().refresh(false);
      });
      expect(host.controller().online).toBe(true);
      expect(screen.queryByText(host.bannerText())).toBeNull();
    });

    it("degrades within the 8s window even when silent SSE is followed by hanging HTTP probes", async () => {
      const host = await mountWiredWebConversation(connection);
      vi.useFakeTimers();

      // First refresh fails, then every subsequent HTTP probe hangs without rejecting.
      host.setLiveFailureMode("reject-once");
      await act(async () => {
        await host.controller().refresh(false);
      });
      expect(host.controller().online).toBe(true);

      host.setLiveFailureMode("hang");
      // Probe #1 aborts at 1s+3.5s=4.5s (never waiting 15s/25s); 8s window completes degradation.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_100);
      });
      expect(host.controller().online).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByText(host.bannerText())).toBeVisible();
    });
  },
);

describe("LAN probe abort isolation from user refreshes", () => {
  async function mountControllableLanConversation() {
    const encoder = new TextEncoder();
    const sseStreams: WireSseStream[] = [];
    let liveShouldRejectOnce = false;
    let accessDelayMs = 0;
    let accessAbortedCount = 0;
    let accessResolvedCount = 0;
    const accessSignals: Array<AbortSignal | undefined> = [];

    const jsonResponse = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });

    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/web/v1/info")) {
        return jsonResponse({
          protocolVersion: 1,
          conversationProtocolVersion: 2,
          transport: "lan",
          capabilities: { read: true, send: true, approve: true },
        });
      }
      if (url.includes("/api/web/v1/access")) {
        const signal = init?.signal ?? undefined;
        accessSignals.push(signal);
        if (accessDelayMs > 0) {
          const delay = accessDelayMs;
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              accessAbortedCount++;
              reject(new DOMException("aborted", "AbortError"));
              return;
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, delay);
            const onAbort = () => {
              clearTimeout(timer);
              accessAbortedCount++;
              reject(new DOMException("aborted", "AbortError"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        accessResolvedCount++;
        return jsonResponse({
          status: "approved",
          protocolVersion: 2,
          csrfToken: "synthetic",
          bootId: "boot",
          bearerToken: "synthetic-lan-token",
          experimentalEnabled: true,
          device: { id: "paired-browser", send: true, approve: true, manage: true },
        });
      }
      if (url.includes("/api/web/v1/catalog")) {
        return jsonResponse({
          indexEnabled: true,
          sessions: ["first", "second"].map((sessionId) => ({
            id: sessionId,
            agent: "claude-code",
            workspace_id: "workspace",
            availability: "readable",
            archived: false,
            sidechain: false,
          })),
        });
      }
      if (url.includes("/api/web/v1/events")) {
        const id = new URL(url).searchParams.get("sessionId") ?? "first";
        return jsonResponse(page(`${id} history`));
      }
      if (url.includes("/api/web/v1/live")) {
        if (liveShouldRejectOnce) {
          liveShouldRejectOnce = false;
          return jsonResponse({ error: "request_failed" }, 503);
        }
        const id = new URL(url).searchParams.get("sessionId") ?? "first";
        return jsonResponse(live(id));
      }
      if (url.includes("/api/web/v1/stream")) {
        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            streamController = ctrl;
          },
        });
        sseStreams.push({
          push: (chunk) => streamController.enqueue(encoder.encode(chunk)),
          close: () => streamController.close(),
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({});
    });

    const client = new WebClient(transport, {
      type: "lan-http",
      origin: "http://192.168.1.25:4321",
    });
    const currentRef: { current: SessionController | undefined } = { current: undefined };

    function Harness() {
      const controller = useSessionController({ client, embedded: true });
      useLayoutEffect(() => {
        currentRef.current = controller;
      });
      return (
        <SessionReader
          session={controller}
          agent="Claude Code"
          addContextLabel="Add context"
          explainReason={(reason) => reason}
          composerBanner={false}
          queue={{}}
          Transcript={() => null}
          Operations={() => null}
          Composer={() => null}
          ContextUsage={() => null}
        />
      );
    }

    render(<Harness />);
    const controller = () => currentRef.current!;
    await waitFor(() => expect(controller().sessions).toHaveLength(2));
    await act(async () => {
      await controller().choose("first");
    });
    await waitFor(() => expect(sseStreams.length).toBeGreaterThanOrEqual(1));
    const eventData = JSON.stringify({
      protocolVersion: 2,
      subscriptionId: "first",
      sessionId: "first",
      runtimeBootId: "runtime",
      epoch: "epoch",
      seq: 0,
      cursor: "cursor-0",
      type: "snapshot",
      payload: { live: live("first", 1) },
    });
    await act(async () => {
      sseStreams[sseStreams.length - 1]!.push(
        `event: session-event\ndata: ${eventData}\n\nevent: session-ready\ndata: ${JSON.stringify({ cursor: "cursor-0" })}\n\n`,
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(controller().online).toBe(true));

    return {
      controller,
      setLiveRejectOnce: () => {
        liveShouldRejectOnce = true;
      },
      setAccessDelayMs: (ms: number) => {
        accessDelayMs = ms;
      },
      getAccessAbortedCount: () => accessAbortedCount,
      getAccessResolvedCount: () => accessResolvedCount,
      resetAccessCounters: () => {
        accessAbortedCount = 0;
        accessResolvedCount = 0;
        accessSignals.length = 0;
      },
    };
  }

  it("probe starting before a slow LAN user refresh does not abort the user refresh on probe timeout", async () => {
    const host = await mountControllableLanConversation();
    vi.useFakeTimers();

    host.setLiveRejectOnce();
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    // Slow 4,000ms /access: probe starts at t=1,000ms, user refresh starts at t=1,100ms.
    host.resetAccessCounters();
    host.setAccessDelayMs(4_000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    let userRefresh!: Promise<void>;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      userRefresh = host.controller().refresh(false);
    });

    // At t=4,500ms probe times out (3.5s) and aborts ONLY its own signal.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_400);
    });
    expect(host.getAccessAbortedCount()).toBe(1);

    // At t=5,100ms user refresh completes cleanly and restores controlReady=true.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
      await userRefresh;
    });
    expect(host.getAccessResolvedCount()).toBeGreaterThanOrEqual(1);
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(true);
  });

  it("user refresh starting before a LAN probe and session-switch cancellation keep signals isolated", async () => {
    const host = await mountControllableLanConversation();
    vi.useFakeTimers();

    host.setLiveRejectOnce();
    await act(async () => {
      await host.controller().refresh(false);
    });

    // Order B: user refresh starts at t=900ms, probe starts at t=1,000ms, probe aborts at t=4,500ms.
    host.resetAccessCounters();
    host.setAccessDelayMs(4_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    let userRefresh!: Promise<void>;
    act(() => {
      userRefresh = host.controller().refresh(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_100);
      await userRefresh;
    });
    expect(host.getAccessAbortedCount()).toBe(1);
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(true);

    // Session switch cancellation: probe starts at t=1,000ms, user refresh at t=1,100ms,
    // switching sessions at t=1,200ms aborts ONLY the probe's signal, not the user's access read.
    host.setAccessDelayMs(0);
    host.setLiveRejectOnce();
    await act(async () => {
      await host.controller().refresh(false);
    });
    host.resetAccessCounters();
    host.setAccessDelayMs(4_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    let userRefreshDuringSwitch!: Promise<void>;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      userRefreshDuringSwitch = host.controller().refresh(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      void host.controller().choose("second");
    });
    expect(host.getAccessAbortedCount()).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      await userRefreshDuringSwitch;
    });
    expect(host.getAccessAbortedCount()).toBe(1);
    expect(host.getAccessResolvedCount()).toBeGreaterThanOrEqual(1);
  });

  it("P2-1 (real WebClient LAN): probe downgrade ahead of a hanging LAN business refresh finishes with one /catalog, one /live, and no rollback", async () => {
    const encoder = new TextEncoder();
    const sseStreams: Array<{ push: (chunk: string) => void; close: () => void }> = [];
    let catalogCalls = 0;
    let liveCalls = 0;
    let sendCalls = 0;
    let liveRejectOnce = false;
    let interceptAccess = false;
    let accessCount = 0;
    let resolveFirstAccess!: (response: Response) => void;
    let resolveSecondAccess!: (response: Response) => void;

    const accessPayload = (send: boolean) => ({
      status: "approved",
      protocolVersion: 2,
      csrfToken: send ? "lan-csrf-1" : "lan-csrf-2",
      bootId: "boot",
      bearerToken: "synthetic-lan-token",
      experimentalEnabled: true,
      device: { id: "paired-browser", send, approve: true, manage: true },
    });

    const jsonResponse = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });

    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/web/v1/info")) {
        return jsonResponse({
          protocolVersion: 1,
          conversationProtocolVersion: 2,
          transport: "lan",
          capabilities: { read: true, send: true, approve: true },
        });
      }
      if (url.includes("/api/web/v1/access")) {
        if (!interceptAccess) return jsonResponse(accessPayload(true));
        accessCount += 1;
        const idx = accessCount;
        return await new Promise<Response>((resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          if (idx === 1) resolveFirstAccess = resolve;
          else if (idx === 2) resolveSecondAccess = resolve;
          else resolve(jsonResponse(accessPayload(false)));
        });
      }
      if (url.includes("/api/web/v1/catalog")) {
        catalogCalls += 1;
        return jsonResponse({
          indexEnabled: true,
          sessions: ["first", "second"].map((sessionId) => ({
            id: sessionId,
            agent: "claude-code",
            workspace_id: "workspace",
            availability: "readable",
            archived: false,
            sidechain: false,
          })),
        });
      }
      if (url.includes("/api/web/v1/events")) {
        const id = new URL(url).searchParams.get("sessionId") ?? "first";
        return jsonResponse(page(`${id} history`));
      }
      if (url.includes("/api/web/v1/send")) sendCalls++;
      if (url.includes("/api/web/v1/live")) {
        liveCalls += 1;
        if (liveRejectOnce) {
          liveRejectOnce = false;
          return jsonResponse({ error: "request_failed" }, 503);
        }
        const id = new URL(url).searchParams.get("sessionId") ?? "first";
        return jsonResponse(live(id));
      }
      if (url.includes("/api/web/v1/stream")) {
        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            streamController = ctrl;
          },
        });
        sseStreams.push({
          push: (chunk) => streamController.enqueue(encoder.encode(chunk)),
          close: () => streamController.close(),
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({});
    });

    const client = new WebClient(transport, {
      type: "lan-http",
      origin: "http://192.168.1.25:4321",
    });
    const currentRef: { current: SessionController | undefined } = { current: undefined };
    function Harness() {
      const controller = useSessionController({ client, embedded: true });
      useLayoutEffect(() => {
        currentRef.current = controller;
      });
      return (
        <SessionReader
          session={controller}
          agent="Claude Code"
          addContextLabel="Add context"
          explainReason={(reason) => reason}
          composerBanner={false}
          queue={{}}
          Transcript={() => null}
          Operations={() => null}
          Composer={() => null}
          ContextUsage={() => null}
        />
      );
    }

    render(<Harness />);
    const controller = () => currentRef.current!;
    await waitFor(() => expect(controller().sessions).toHaveLength(2));
    await act(async () => {
      await controller().choose("first");
    });
    await waitFor(() => expect(sseStreams.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      sseStreams[sseStreams.length - 1]!.push(
        `event: session-event\ndata: ${JSON.stringify({
          protocolVersion: 2,
          subscriptionId: "first",
          sessionId: "first",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq: 0,
          cursor: "cursor-0",
          type: "snapshot",
          payload: { live: live("first", 1) },
        })}\n\nevent: session-ready\ndata: ${JSON.stringify({ cursor: "cursor-0" })}\n\n`,
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(controller().online).toBe(true));

    vi.useFakeTimers();
    liveRejectOnce = true;
    await act(async () => {
      await controller().refresh(false);
    });

    // Now arm LAN interception: business refresh starts at t=500ms (access #1), probe starts at t=1,000ms (access #2).
    interceptAccess = true;
    catalogCalls = 0;
    liveCalls = 0;
    let businessRefresh!: Promise<void>;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      businessRefresh = controller().refresh(false);
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(accessCount).toBe(2);

    // Probe (#2) delivers downgrade send:false FIRST; then hung business LAN read (#1) delivers old send:true.
    await act(async () => {
      resolveSecondAccess(jsonResponse(accessPayload(false)));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      resolveFirstAccess(jsonResponse(accessPayload(true)));
      await businessRefresh;
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => controller().setMessage("keep this draft after the downgrade"));
    await act(async () => void (await controller().control("send")));
    expect(sendCalls).toBe(0);
    expect(controller().message).toBe("keep this draft after the downgrade");
    expect(controller().access?.device?.send).toBe(false);
    expect(catalogCalls).toBe(1);
    expect(liveCalls).toBe(1);
  });

  it("P2-2 (real WebClient LAN): older-protocol host without protocolVersion degrades on sustained /live 503 instead of looping", async () => {
    let catalogCalls = 0;
    let liveCalls = 0;
    let liveAlwaysFail = false;

    const jsonResponse = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });

    const transport = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/web/v1/info")) {
        return jsonResponse({
          protocolVersion: 1,
          transport: "lan",
          capabilities: { read: true, send: true, approve: true },
        });
      }
      if (url.includes("/api/web/v1/access")) {
        return jsonResponse({
          status: "approved",
          csrfToken: "old-proto-csrf",
          bootId: "old-boot",
          bearerToken: "synthetic-lan-token",
          experimentalEnabled: false,
          device: { id: "paired-browser", send: true, approve: true, manage: true },
        });
      }
      if (url.includes("/api/web/v1/catalog")) {
        catalogCalls += 1;
        return jsonResponse({
          indexEnabled: true,
          sessions: [
            {
              id: "first",
              agent: "claude-code",
              workspace_id: "workspace",
              availability: "readable",
              archived: false,
              sidechain: false,
            },
          ],
        });
      }
      if (url.includes("/api/web/v1/events")) {
        return jsonResponse(page("first history"));
      }
      if (url.includes("/api/web/v1/live")) {
        liveCalls += 1;
        if (liveAlwaysFail) return jsonResponse({ error: "request_failed" }, 503);
        return jsonResponse(live("first"));
      }
      return jsonResponse({});
    });

    const client = new WebClient(transport, {
      type: "lan-http",
      origin: "http://192.168.1.25:4321",
    });
    const currentRef: { current: SessionController | undefined } = { current: undefined };
    function Harness() {
      const controller = useSessionController({ client, embedded: true });
      useLayoutEffect(() => {
        currentRef.current = controller;
      });
      return (
        <SessionReader
          session={controller}
          agent="Claude Code"
          addContextLabel="Add context"
          explainReason={(reason) => reason}
          composerBanner={false}
          queue={{}}
          Transcript={() => null}
          Operations={() => null}
          Composer={() => null}
          ContextUsage={() => null}
        />
      );
    }

    render(<Harness />);
    const controller = () => currentRef.current!;
    await waitFor(() => expect(controller().sessions).toHaveLength(1));
    await act(async () => {
      await controller().choose("first");
    });
    expect(controller().online).toBe(true);

    vi.useFakeTimers();
    catalogCalls = 0;
    liveCalls = 0;
    liveAlwaysFail = true;

    await act(async () => {
      await controller().refresh(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(controller().online).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(18_000);
    });
    expect(controller().online).toBe(false);
    expect(catalogCalls).toBeLessThanOrEqual(2);
    expect(liveCalls).toBeLessThanOrEqual(4);
  });
});
