// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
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
import {
  ONLINE_DEGRADATION_FAILURE_THRESHOLD,
  ONLINE_DEGRADATION_WINDOW_MS,
  ONLINE_FAILURE_COALESCE_MS,
  SessionReader,
  createOnlineDegradationTracker,
  pendingScope,
  rememberPending,
  webLayoutCopy,
} from "@agentkib/session-ui";
import { render } from "../../desktop-reader-test-utils";
import { useSessionController, type SessionController } from "../../desktop-session-controller";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const page = (text: string, id = text, nextCursor?: string): ConversationEventPage => ({
  events: [{ id, kind: "agent-message", content: text, attachment_count: 0, truncated: false }],
  warnings: [],
  ...(nextCursor ? { next_cursor: nextCursor } : {}),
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

async function mountDesktopConversation() {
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
              device: { id: "test", send: true, approve: true, manage: true },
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
    expect(controller().controlReady).toBe(true);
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

describe("session online sustained-evidence degradation (desktop)", () => {
  it("keeps online true with zero banner flash on a 9ms fast-fail followed by 500ms retry recovery", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(host.client, "live").mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ApiError(500, "transient_read_error")), 9);
        }),
    );

    let firstRefresh!: Promise<void>;
    act(() => {
      firstRefresh = host.controller().refresh(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9);
      await firstRefresh;
    });

    // Transient single failure must not immediately flip online to false.
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Retry succeeds within 500ms: failure evidence clears and banner never appears.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().error).toBe(false);

    // Advancing well beyond both the 2s banner delay and 8s degradation window stays online.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("coalesces truly concurrent in-flight rejections across interleaved reads without degrading online", async () => {
    const host = await mountDesktopConversation();
    vi.spyOn(host.client, "events").mockResolvedValueOnce(
      page("first history", "first-msg", "older-cursor"),
    );
    await host.openFirstOnline();
    const interleavedRequestId = "11111111-1111-4111-8111-111111111111";
    rememberPending(pendingScope("", "test"), {
      requestId: interleavedRequestId,
      sessionId: "first",
      kind: "send",
    });
    vi.useFakeTimers();

    const pendingLive = deferred<Live>();
    const pendingEarlier = deferred<ConversationEventPage>();
    const pendingOutcome = deferred<{
      found: boolean;
      requestId: string;
      sessionId: string;
      operation: string;
      status: "unknown";
      completionObserved: boolean;
    }>();
    const liveSpy = vi.spyOn(host.client, "live").mockReturnValueOnce(pendingLive.promise);
    const eventsSpy = vi.spyOn(host.client, "events").mockImplementation((_sessionId, cursor) => {
      if (cursor) return pendingEarlier.promise;
      return Promise.resolve(page("first history", "first-msg", "older-cursor"));
    });
    const outcomeSpy = vi.spyOn(host.client, "receipt").mockReturnValueOnce(pendingOutcome.promise);

    // Launch two overlapping read flows simultaneously so live, earlier history, and receipt
    // reconciliation are all concurrently in flight under the same generation.
    let refreshFlight!: Promise<void>;
    let earlierFlight!: Promise<void>;
    act(() => {
      refreshFlight = host.controller().refresh(false);
      earlierFlight = host.controller().earlier();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(liveSpy).toHaveBeenCalledTimes(1);
    expect(eventsSpy.mock.calls.some(([, cursor]) => cursor === "older-cursor")).toBe(true);
    expect(outcomeSpy).toHaveBeenCalledTimes(1);

    // Reject all three concurrently in-flight requests interleaved within 9ms.
    await act(async () => {
      pendingOutcome.reject(new ApiError(503, "interleaved_receipt_503"));
      await vi.advanceTimersByTimeAsync(4);
      pendingLive.reject(new ApiError(503, "interleaved_live_503"));
      await vi.advanceTimersByTimeAsync(5);
      pendingEarlier.reject(new ApiError(503, "interleaved_earlier_503"));
      await Promise.all([refreshFlight, earlierFlight]);
    });

    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Recovery within 500ms clears failure evidence and keeps online indefinitely.
    outcomeSpy.mockResolvedValue({
      found: false,
      requestId: interleavedRequestId,
      sessionId: "first",
      operation: "send",
      status: "unknown",
      completionObserved: false,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("keeps a healthy idle connection online after a single transient 503 via bounded confirmation probe", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Inject ONE transient 503 and then perform NO user actions, NO refreshes, and NO SSE events.
    vi.spyOn(host.client, "live").mockRejectedValueOnce(new ApiError(503, "single_transient_503"));

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Even with complete idle silence past the 8s degradation window and 2s banner debounce,
    // the bounded active confirmation probe verifies host liveness and cancels degradation.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("isolates degradation timers and wave counts across cold session switches", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Session A hits a transient failure at t = 0 and subsequent probes hang silently so
    // session A's 8s degradation timer remains armed right up to t = 7,900ms.
    const neverSettles = () => new Promise<never>(() => {});
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "session_a_transient"))
      .mockImplementation(neverSettles);

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Advance to 7,900ms (100ms before session A's 8s window expires).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
    });
    expect(host.controller().online).toBe(true);

    // Cold-switch to healthy session B whose read takes 3,000ms.
    const slowEventsB = deferred<ConversationEventPage>();
    const slowLiveB = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEventsB.promise);
    liveSpy.mockReset();
    liveSpy.mockReturnValueOnce(slowLiveB.promise);

    let switching!: Promise<void>;
    act(() => {
      switching = host.controller().choose("second");
    });

    // Crossing session A's old 8,000ms mark (+100ms) and waiting 3,000ms for healthy B must
    // NEVER degrade session B or flash the banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.controller().selected).toBe("second");
    expect(host.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_900);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      slowEventsB.resolve(page("second history"));
      slowLiveB.resolve(live("second", 2));
      await switching;
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Also verify session A's failure waves never stack into session B: after 2 waves on A,
    // switching to B and seeing 1 transient failure on B starts fresh at wave 1 (stays online).
    liveSpy
      .mockRejectedValueOnce(new ApiError(503, "second_wave_1"))
      .mockRejectedValueOnce(new ApiError(503, "second_wave_2"));
    await act(async () => {
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    liveSpy.mockRejectedValueOnce(new ApiError(503, "first_fresh_wave_1"));
    await act(async () => {
      await host.controller().choose("first");
    });
    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("degrades online after sustained blackhole unreachability past the window, shows the banner, and recovers immediately", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // First read fails immediately, then backend silently blackholes subsequent probe requests.
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "backend_unreachable"))
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Still inside the sustained window -> stays online.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_500);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Crossing the 8s window without any successful read degrades online to false.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(host.controller().online).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Existing 2s SessionReader debounce surfaces the connection-lost banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Backend recovers -> single successful read flips online back to true immediately.
    liveSpy.mockRestore();
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("degrades online when three distinct spaced failure waves occur without intervening recovery", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValue(new ApiError(503, "sustained_503"));

    // Wave 1 (t = 0)
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Wave 2 (t = 600ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Wave 3 (t = 1200ms) -> threshold reached
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(false);

    // Banner appears after 2s debounce.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Recovery immediately clears offline state and banner.
    liveSpy.mockRestore();
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("keeps online true with zero banner flash during a slow 3s onCold warm-stream revalidation", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    // Switch to second session so "first" is parked in warmStreams.
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    const slowEvents = deferred<ConversationEventPage>();
    const slowLive = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEvents.promise);
    vi.spyOn(host.client, "live").mockReturnValueOnce(slowLive.promise);

    // Return to "first" while parked stream is still warm at peek(), then evict the parked
    // stream before useSessionLive's passive effect claims it so warmReturn.onCold() triggers.
    const parkedFirst = host.streams.get("first")!;
    expect(parkedFirst).toBeDefined();
    act(() => {
      void host.controller().choose("first");
      parkedFirst.event("unavailable", "{}");
    });

    // onCold clears stale live projection, but must NOT preemptively flip online to false.
    expect(host.controller().selected).toBe("first");
    expect(host.controller().live).toBeUndefined();
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    // Simulate a healthy 3s slow re-read (exceeds the 2s banner debounce).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Complete the slow re-read and confirm normal settled state.
    await act(async () => {
      slowEvents.resolve(page("first revalidated history"));
      slowLive.resolve(live("first", 2));
      await Promise.resolve();
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.revision).toBe(2);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("never lets a parked warm revisit resurrect confirmed offline state when revalidation hangs silently", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    // Park session A by switching to session B.
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    // Session B explicitly disconnects -> confirmed offline.
    host.disconnect("second");
    expect(host.controller().online).toBe(false);

    // Returning to parked session A while offline must NOT let warmStreams.peek() resurrect
    // online=true even when A's parked stream is evicted right before claim and reads hang.
    vi.spyOn(host.client, "events").mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.spyOn(host.client, "live").mockImplementationOnce(() => new Promise<never>(() => {}));
    const parkedFirst = host.streams.get("first");
    act(() => {
      void host.controller().choose("first");
      parkedFirst?.event("unavailable", "{}");
    });

    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(false);

    // Existing 2s debounce surfaces the banner instead of staying falsely online for 60s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();
  });

  it("degrades to offline and shows the banner when an online onCold revalidation hangs silently past the deadline", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    // Trigger onCold while previously online, then hang both events/live and the fresh stream.
    vi.spyOn(host.client, "events").mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.spyOn(host.client, "live").mockImplementationOnce(() => new Promise<never>(() => {}));
    const parkedFirst = host.streams.get("first")!;
    act(() => {
      void host.controller().choose("first");
      parkedFirst.event("unavailable", "{}");
    });

    expect(host.controller().selected).toBe("first");
    expect(host.controller().live).toBeUndefined();
    expect(host.controller().online).toBe(true);

    // Still online during healthy slow window (3s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Past the 8s revalidation deadline with zero response from either read or stream -> offline.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(host.controller().online).toBe(false);

    // 2s debounce -> banner visible (never stuck fake-online for 60s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();
  });

  it("keeps online true with zero banner flash during a slow 3s cold session switch after already being online", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const slowEvents = deferred<ConversationEventPage>();
    const slowLive = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEvents.promise);
    vi.spyOn(host.client, "live").mockReturnValueOnce(slowLive.promise);

    let choosing!: Promise<void>;
    act(() => {
      choosing = host.controller().choose("second");
    });

    expect(host.controller().selected).toBe("second");
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      slowEvents.resolve(page("second slow history"));
      slowLive.resolve(live("second", 2));
      await choosing;
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.sessionId).toBe("second");
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("preserves access_ended full reset, operation_busy refreshRequired-only, protocol mismatch, and AbortError semantics verbatim", async () => {
    // 1. operation_busy: stays online, no error, no degradation timer, fences controlReady
    const busyHost = await mountDesktopConversation();
    await busyHost.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(new ApiError(409, "operation_busy"));
    await act(async () => {
      await busyHost.controller().refresh(false);
    });
    expect(busyHost.controller().online).toBe(true);
    expect(busyHost.controller().error).toBe(false);
    expect(busyHost.controller().controlReady).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(busyHost.controller().online).toBe(true);
    expect(screen.queryByText(busyHost.bannerText())).toBeNull();

    // 2. AbortError: ignored without touching online or arming degradation
    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(
      new DOMException("aborted", "AbortError"),
    );
    await act(async () => {
      await busyHost.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(busyHost.controller().online).toBe(true);

    // 3. Protocol mismatch: immediately flags unsupported protocol and flips offline
    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(
      new ApiError(426, "incompatible_protocol"),
    );
    await act(async () => {
      await busyHost.controller().refresh(false);
    });
    expect(busyHost.controller()["incompatible"]).toBe(true);
    expect(busyHost.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // 4. access_ended: immediate full reset + ended access
    const endedHost = await mountDesktopConversation();
    await endedHost.openFirstOnline();
    vi.spyOn(endedHost.client, "access").mockRejectedValueOnce(new ApiError(401, "access_ended"));
    await act(async () => {
      await endedHost.controller().refresh(false);
    });
    expect(endedHost.controller().access?.status).toBe("ended");
    expect(endedHost.controller().online).toBe(false);
    expect(endedHost.controller().selected).toBe("");
    expect(endedHost.controller().sessions).toEqual([]);
  });
});

describe("online degradation state machine and single-fail mutation guard", () => {
  function runTransientBlipWithRecovery(failureThreshold?: number) {
    let online = true;
    const tracker = createOnlineDegradationTracker({
      ...(failureThreshold !== undefined ? { failureThreshold } : {}),
      onDegrade: () => {
        online = false;
      },
    });
    const first = tracker.recordFailure(1_000);
    if (first.degraded) online = false;
    const onlineAfterSingleFailure = online;
    // Retry succeeds 500ms later and resets pending evidence.
    tracker.reset();
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS + 1_000);
    return {
      degradedOnSingleFailure: first.degraded,
      onlineAfterSingleFailure,
      onlineAfterRecoveryAndWindow: online,
      pendingAfterReset: tracker.isPending(),
    };
  }

  it("enforces coalescing, sustained window, failure threshold, and instant reset invariants", () => {
    vi.useFakeTimers();
    const onDegrade = vi.fn();
    const tracker = createOnlineDegradationTracker({ onDegrade });

    // First failure arms window without degrading.
    expect(tracker.recordFailure(10_000)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });
    expect(tracker.isPending()).toBe(true);

    // Failures inside the coalesce window count as the same failure wave.
    expect(tracker.recordFailure(10_009)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });
    expect(tracker.recordFailure(10_000 + ONLINE_FAILURE_COALESCE_MS - 1)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });

    // Resetting on a healthy read cancels the armed degradation timer.
    tracker.reset();
    expect(tracker.isPending()).toBe(false);
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS * 2);
    expect(onDegrade).not.toHaveBeenCalled();

    // Reaching ONLINE_DEGRADATION_FAILURE_THRESHOLD distinct waves degrades immediately.
    let degraded = false;
    for (let wave = 0; wave < ONLINE_DEGRADATION_FAILURE_THRESHOLD; wave++) {
      const outcome = tracker.recordFailure(20_000 + wave * ONLINE_FAILURE_COALESCE_MS);
      degraded = outcome.degraded;
      if (wave < ONLINE_DEGRADATION_FAILURE_THRESHOLD - 1) expect(degraded).toBe(false);
    }
    expect(degraded).toBe(true);
    expect(tracker.isPending()).toBe(false);
    // Timer was cancelled on threshold degradation so onDegrade does not double-fire.
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS * 2);
    expect(onDegrade).not.toHaveBeenCalled();

    // Time-window expiry without recovery triggers onDegrade once.
    tracker.recordFailure(30_000);
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS - 1);
    expect(onDegrade).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    expect(tracker.isPending()).toBe(false);
  });

  it("mutation guard: default sustained policy passes while mutated single-fail policy is caught", () => {
    vi.useFakeTimers();

    const productionPolicy = runTransientBlipWithRecovery();
    expect(productionPolicy).toEqual({
      degradedOnSingleFailure: false,
      onlineAfterSingleFailure: true,
      onlineAfterRecoveryAndWindow: true,
      pendingAfterReset: false,
    });

    // Mutating back to single-fail immediate offline (failureThreshold: 1) violates the invariant.
    const singleFailMutant = runTransientBlipWithRecovery(1);
    expect(singleFailMutant.degradedOnSingleFailure).toBe(true);
    expect(singleFailMutant.onlineAfterSingleFailure).toBe(false);
  });
});
