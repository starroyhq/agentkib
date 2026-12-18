// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationEventPage,
  type Live,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { sessionInteractionItems } from "@agentkib/session-ui";
import { useSessionController } from "../../desktop-session-controller";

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

async function fixture(
  agent: "claude-code" | "deepseek-harness" | "antigravity" = "claude-code",
  initial: Partial<Live> = {},
) {
  const streams = new Map<string, SessionStreamHandlers>();
  const closeStream = vi.fn<(id: string) => void>();
  const sessionLive = (id?: string): Live =>
    agent === "deepseek-harness"
      ? { ...live(id), executionMode: "dsh-follower" }
      : { ...live(id), ...initial };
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
                sessions: ["first", "second"].map((id) => ({
                  id,
                  agent,
                  workspace_id: "workspace",
                  availability: "readable",
                  archived: false,
                  sidechain: false,
                })),
              }
            : operation === "events"
              ? page(`${id} history`)
              : operation === "live"
                ? sessionLive(id)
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
  const view = renderHook(() => useSessionController({ client, embedded: true }));
  await waitFor(() => expect(view.result.current.sessions).toHaveLength(2));
  const emit = (
    seq: number,
    type = "snapshot",
    payload: unknown = { live: sessionLive() },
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
  const controlChanged = () =>
    act(() => {
      streams.get("first")!.event("control-changed", JSON.stringify({ sessionId: "first" }));
    });
  const ready = (seq: number, sessionId = "first") =>
    act(() =>
      streams.get(sessionId)!.event("session-ready", JSON.stringify({ cursor: `cursor-${seq}` })),
    );
  const disconnect = (sessionId: string) => act(() => streams.get(sessionId)!.error());
  const changeAccess = (sessionId: string) =>
    act(() => streams.get(sessionId)!.event("access-changed", "{}"));
  return { client, ...view, emit, controlChanged, ready, disconnect, changeAccess, closeStream };
}

describe("late ACP approval after sending", () => {
  const running: Live = {
    ...live("first", 2),
    executionMode: "acp-managed",
    runtimeBootId: "runtime",
    status: "running",
    turnId: "5",
    sendEnabled: false,
    stopEnabled: true,
  };
  const waiting: Live = {
    ...running,
    revision: 3,
    status: "waiting-approval",
    approvals: [
      {
        requestId: "900",
        turnId: "5",
        method: "session/request_permission",
        presentation: "tool",
        supported: true,
        toolCall: { name: "read_file", kind: "read", rawInput: { path: "/fixture/README.md" } },
        availableDecisions: ["allow", "deny"],
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    ],
  };
  const historyError = new ApiError(500, "request_failed", undefined, "history-read-failed");

  async function openTurn() {
    const host = await fixture("antigravity", {
      executionMode: "acp-managed",
      runtimeBootId: "runtime",
    });
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    const request = host.client.request.bind(host.client);
    const writes: { path: string; body: unknown }[] = [];
    vi.spyOn(host.client, "request").mockImplementation(async (path, body, signal) => {
      if (!["send", "approve", "stop"].includes(path)) return request(path, body, signal);
      writes.push({ path, body });
      return {
        status: "running",
        ...(path === "send" && {
          ...(body as { requestId: string; sessionId: string }),
          accepted: true,
        }),
      };
    });
    const events = vi.spyOn(host.client, "events");
    const reads = vi
      .spyOn(host.client, "live")
      .mockResolvedValueOnce(running)
      .mockResolvedValue(waiting);
    act(() => host.result.current.setMessage("Check the file"));
    return { ...host, events, reads, writes };
  }

  it.each([
    ["blocked", "approve"],
    ["blocked", "stop"],
    ["available", "approve"],
    ["available", "stop"],
  ] as const)("with history %s, enables %s without reopening", async (history, action) => {
    const { result, emit, events, reads, writes } = await openTurn();
    if (history === "blocked") events.mockRejectedValue(historyError);
    await act(async () => {
      expect(await result.current.control("send")).toBe(true);
    });
    expect(events).toHaveBeenCalledTimes(1);
    emit(1, "state", running);
    expect(result.current.controlReady).toBe(history === "available");
    await act(async () => {
      emit(2, "state", waiting);
    });
    const session = result.current;
    expect(session.live?.approvals).toEqual(waiting.approvals);
    const { items } = sessionInteractionItems(session.live!, session.access!, {
      sessionId: session.selected,
      locale: "en-US",
      surface: "desktop",
      agent: "Antigravity",
      connection: "acp",
      canStop: session.canStop,
      ready: session.online && session.controlReady,
      blocked: session.blocksOutcome,
      uncertain: false,
    });
    expect(items[0]).toMatchObject({ kind: "approval", enabled: true });
    expect(result.current.controlReady).toBe(true);
    expect(result.current.canStop).toBe(true);
    expect(result.current.historyFailure?.reason).toBe(
      history === "blocked" ? "history-read-failed" : undefined,
    );
    await act(async () => {
      emit(3, "snapshot", { live: waiting, replaceItems: false });
    });
    expect(reads).toHaveBeenCalledTimes(history === "blocked" ? 2 : 1);
    expect(writes.map(({ path }) => path)).toEqual(["send"]);
    await act(async () => {
      if (action === "approve")
        await result.current.control("approve", waiting.approvals[0], "allow");
      else await result.current.control("stop");
    });
    expect(writes.map(({ path }) => path)).toEqual(["send", action]);
    expect(writes[1].body).toMatchObject({
      sessionId: "first",
      turnId: "5",
      expectedRevision: 3,
      ...(action === "approve" && { approvalId: "900", decision: "allow" }),
    });
  });

  it("waits for the matching stream when the live read already saw the approval", async () => {
    const { result, emit, events, reads } = await openTurn();
    reads.mockReset().mockResolvedValue(waiting);
    events.mockRejectedValue(historyError);
    await act(async () => {
      await result.current.control("send");
    });
    expect(result.current.controlReady).toBe(false);
    await act(async () => {
      emit(1, "state", waiting);
    });
    expect(result.current.canStop).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["changed boot", { ...waiting, runtimeBootId: "other" }],
    [
      "changed turn",
      { ...waiting, turnId: "6", approvals: [{ ...waiting.approvals[0], turnId: "6" }] },
    ],
    [
      "different request",
      { ...waiting, approvals: [{ ...waiting.approvals[0], requestId: "901" }] },
    ],
    ["unknown outcome", { ...waiting, status: "outcome-unknown", approvals: [] }],
    ["cancellation", { ...waiting, cancelling: true }],
    ["still running", running],
  ] satisfies [string, Live][])(
    "keeps both controls fenced after a recheck reports %s",
    async (_, response) => {
      const { result, emit, events, reads, writes } = await openTurn();
      events.mockRejectedValue(historyError);
      reads.mockResolvedValue(response);
      await act(async () => {
        await result.current.control("send");
      });
      await act(async () => {
        emit(1, "state", waiting);
      });
      await act(async () => {
        emit(2, "snapshot", { live: waiting, replaceItems: false });
      });
      expect(reads).toHaveBeenCalledTimes(2);
      expect(result.current.controlReady).toBe(false);
      expect(result.current.canStop).toBe(false);
      expect(writes.map(({ path }) => path)).toEqual(["send"]);
    },
  );

  it("does not recheck a different turn or override an access refusal", async () => {
    const { result, emit, events, reads } = await openTurn();
    events
      .mockRejectedValueOnce(historyError)
      .mockRejectedValue(new ApiError(403, "workspace_not_authorized"));
    await act(async () => {
      await result.current.control("send");
    });
    await act(async () => {
      emit(1, "state", {
        ...waiting,
        turnId: "6",
        approvals: [{ ...waiting.approvals[0], turnId: "6" }],
      });
    });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(result.current.controlReady).toBe(false);
    await act(async () => result.current.refresh());
    await act(async () => {
      emit(2, "state", waiting);
    });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(result.current.canStop).toBe(false);
    expect(result.current.controlReady).toBe(false);
  });

  it("does not transfer the recheck to a replacement request mid-flight", async () => {
    const { result, emit, events, reads } = await openTurn();
    events.mockRejectedValue(historyError);
    await act(async () => {
      await result.current.control("send");
    });
    const reading = deferred<Live>();
    const changed = {
      ...waiting,
      revision: 4,
      approvals: [{ ...waiting.approvals[0], requestId: "901" }],
    };
    reads.mockReturnValueOnce(reading.promise);
    await act(async () => {
      emit(1, "state", waiting);
    });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(result.current.controlReady).toBe(false);
    emit(2, "state", changed);
    await act(async () => {
      reading.resolve(changed);
    });
    expect(result.current.controlReady).toBe(false);
    expect(result.current.canStop).toBe(false);
  });

  it("rechecks when the approval stream overtakes the failing history read", async () => {
    const { result, emit, events, reads } = await openTurn();
    const history = deferred<ConversationEventPage>();
    const started = deferred<void>();
    events.mockReturnValueOnce(history.promise).mockRejectedValue(historyError);
    reads
      .mockReset()
      .mockImplementationOnce(async () => {
        started.resolve();
        return running;
      })
      .mockResolvedValue(waiting);
    let sending!: ReturnType<typeof result.current.control>;
    await act(async () => {
      sending = result.current.control("send");
      await started.promise;
    });
    emit(1, "state", waiting);
    expect(result.current.controlReady).toBe(false);
    await act(async () => {
      history.reject(historyError);
      await sending;
    });
    expect(result.current.canStop).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe("independent history display", () => {
  it("displays initial history while live checks are pending and keeps controls fenced", async () => {
    const host = await fixture();
    const pending = deferred<Live>();
    vi.spyOn(host.client, "live").mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = host.result.current.choose("first");
    });
    await waitFor(() => expect(host.result.current.page?.events[0].content).toBe("first history"));
    expect(host.result.current.live).toBeUndefined();
    expect(host.result.current.canSend).toBe(false);
    await act(async () => {
      pending.resolve(live());
      await opening;
    });
    expect(host.result.current.canSend).toBe(false);
    host.emit(0);
    expect(host.result.current.canSend).toBe(true);
  });

  it("keeps a 20 ms history display independent from a 2 s ownership check", async () => {
    const host = await fixture();
    vi.useFakeTimers();
    vi.spyOn(host.client, "events").mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(page("Fast history")), 20)),
    );
    vi.spyOn(host.client, "live").mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(live()), 2_000)),
    );
    let completed = false;
    let opening!: Promise<void>;
    const startedAt = Date.now();
    await act(async () => {
      opening = host.result.current.choose("first").then(() => {
        completed = true;
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(20));
    expect(host.result.current.page?.events[0].content).toBe("Fast history");
    expect(Date.now() - startedAt).toBe(20);
    expect(completed).toBe(false);
    expect(host.result.current.canSend).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_980);
      await opening;
    });
    expect(completed).toBe(true);
    expect(host.result.current.page?.events[0].content).toBe("Fast history");
  });

  it("reuses a healthy recent session and applies the reply that arrived while away", async () => {
    const host = await fixture();
    const history = vi.spyOn(host.client, "events");
    const liveReads = vi.spyOn(host.client, "live");
    const receipts = vi.spyOn(host.client, "receipt");
    const streams = vi.spyOn(host.client, "stream");
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    host.ready(0);
    host.emit(1, "text-delta", { itemId: "reply", turnId: "turn", offset: 0, text: "Hello" });
    await act(async () => host.result.current.choose("second"));
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.closeStream).not.toHaveBeenCalledWith("first");

    host.emit(2, "text-delta", { itemId: "reply", turnId: "turn", offset: 5, text: " world" });
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "second history",
    ]);
    expect(host.result.current.live?.sessionId).toBe("second");
    history.mockClear();
    liveReads.mockClear();
    receipts.mockClear();
    streams.mockClear();

    await act(async () => host.result.current.choose("first"));
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "first history",
      "Hello world",
    ]);
    expect(host.result.current.live?.sessionId).toBe("first");
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);
    expect(history).not.toHaveBeenCalled();
    expect(liveReads).not.toHaveBeenCalled();
    expect(receipts).not.toHaveBeenCalled();
    expect(streams).not.toHaveBeenCalled();

    host.emit(3, "text-delta", { itemId: "reply", turnId: "turn", offset: 11, text: "!" });
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "first history",
      "Hello world!",
    ]);

    host.emit(
      1,
      "text-delta",
      { itemId: "second-reply", turnId: "turn", offset: 0, text: "Buffered in the second session" },
      "second",
    );
    await act(async () => host.result.current.choose("second"));
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "second history",
      "Buffered in the second session",
    ]);
    expect(streams).not.toHaveBeenCalled();
  });

  it.each(["disconnects", "expires", "receives a gap", "loses its access binding"] as const)(
    "validates the session again when its retained stream %s",
    async (reason) => {
      const host = await fixture();
      const history = vi.spyOn(host.client, "events");
      const liveReads = vi.spyOn(host.client, "live");
      const streams = vi.spyOn(host.client, "stream");
      await act(async () => host.result.current.choose("first"));
      host.emit(0);
      host.ready(0);
      if (reason === "expires") vi.useFakeTimers();
      await act(async () => host.result.current.choose("second"));
      expect(host.closeStream).not.toHaveBeenCalledWith("first");
      if (reason === "disconnects") host.disconnect("first");
      else if (reason === "receives a gap") host.emit(2, "text-delta", { offset: 0, text: "gap" });
      else if (reason === "loses its access binding") host.changeAccess("first");
      else {
        await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000 - 1));
        expect(host.closeStream).not.toHaveBeenCalledWith("first");
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(host.closeStream).toHaveBeenCalledWith("first");
      }
      expect(host.result.current.live?.sessionId).toBe("second");
      expect(host.result.current.online).toBe(true);

      const fresh = deferred<ConversationEventPage>();
      history.mockClear().mockReturnValueOnce(fresh.promise);
      liveReads.mockClear();
      streams.mockClear();
      let reopening!: Promise<void>;
      act(() => {
        reopening = host.result.current.choose("first");
      });
      expect(host.result.current.page?.events[0].content).toBe("first history");
      expect(host.result.current.canSend).toBe(false);
      expect(history).toHaveBeenCalledWith("first", undefined);
      expect(liveReads).toHaveBeenCalledWith("first");
      expect(streams.mock.calls.map(([id]) => id)).toEqual(["first"]);
      await act(async () => {
        fresh.resolve({
          events: [...page("first history").events, ...page("Fresh history").events],
          warnings: [],
        });
        await reopening;
      });
      expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
        "first history",
        "Fresh history",
      ]);
    },
  );

  it("shows cached history while rereading a session without a stream baseline", async () => {
    const host = await fixture();
    const events = vi.spyOn(host.client, "events");
    await act(async () => void (await host.result.current.choose("first")));
    await waitFor(() => expect(host.result.current.page?.events[0].content).toBe("first history"));
    await act(async () => void (await host.result.current.choose("second")));
    await waitFor(() => expect(host.result.current.page?.events[0].content).toBe("second history"));
    const readsBeforeReopen = events.mock.calls.length;

    // Reopening "first" shows its cached transcript synchronously; it never clears to undefined
    // (which is what renders the loading spinner).
    const revalidation = deferred<ConversationEventPage>();
    events.mockReturnValueOnce(revalidation.promise);
    let reopening!: Promise<void>;
    act(() => {
      reopening = host.result.current.choose("first");
    });
    expect(host.result.current.page?.events[0].content).toBe("first history");

    // It still reads fresh history in the background rather than trusting the cache forever.
    await waitFor(() => expect(events.mock.calls.length).toBeGreaterThan(readsBeforeReopen));
    await act(async () => {
      revalidation.resolve(page("first history", "first history"));
      await reopening;
    });
    expect(host.result.current.page?.events[0].content).toBe("first history");
  });

  it("restarts stale pagination without dropping loaded rows or checking live state", async () => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "previous-source-1" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events.mockResolvedValueOnce({
      ...page("Already loaded history", "already-loaded"),
      next_cursor: "previous-source-2",
    });
    await act(async () => host.result.current.earlier());
    expect(host.result.current.page?.next_cursor).toBe("previous-source-2");
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);

    const liveReads = vi.spyOn(host.client, "live");
    const catalogReads = vi.spyOn(host.client, "catalog");
    const releaseLatest = deferred<ConversationEventPage>();
    events
      .mockClear()
      .mockRejectedValueOnce(new ApiError(409, "stale_cursor"))
      .mockReturnValueOnce(releaseLatest.promise)
      .mockResolvedValueOnce({
        events: [
          page("Newly loaded history", "new-earlier").events[0]!,
          page("Already loaded history", "already-loaded").events[0]!,
        ],
        warnings: [],
      });
    let loading!: Promise<void>;
    act(() => {
      loading = host.result.current.earlier();
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    expect(host.result.current.page?.events.map((event) => event.id)).toEqual([
      "already-loaded",
      "current",
    ]);
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);
    await act(async () => {
      releaseLatest.resolve({ ...initial, next_cursor: "current-source" });
      await loading;
    });
    expect(events.mock.calls).toEqual([
      ["first", "previous-source-2"],
      ["first", undefined],
      ["first", "current-source"],
    ]);
    expect(host.result.current.page?.events.map((event) => event.id)).toEqual([
      "new-earlier",
      "already-loaded",
      "current",
    ]);
    expect(host.result.current.page?.next_cursor).toBeUndefined();
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);
    expect(liveReads).not.toHaveBeenCalled();
    expect(catalogReads).not.toHaveBeenCalled();
  });

  it("retains a latest DSH warning across older pages until a fresh latest page is applied", async () => {
    const host = await fixture("deepseek-harness");
    const latest = {
      ...page("Current history"),
      warnings: ["retained diagnostic", "dsh-history-unavailable"],
      next_cursor: "previous-source-1",
    };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(latest);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events.mockResolvedValueOnce({ ...page("Older history"), next_cursor: "previous-source-2" });
    await act(async () => host.result.current.earlier());
    expect(host.result.current.page?.warnings).toEqual(latest.warnings);

    events
      .mockRejectedValueOnce(new ApiError(409, "stale_cursor"))
      .mockResolvedValueOnce({ ...latest, warnings: [], next_cursor: "current-source" })
      .mockResolvedValueOnce({ events: [], warnings: [] });
    await act(async () => host.result.current.earlier());
    expect(host.result.current.page?.events.map((event) => event.id)).toEqual([
      "Older history",
      "Current history",
    ]);
    expect(host.result.current.page?.warnings).toEqual(["retained diagnostic"]);
  });

  it.each([
    [new ApiError(409, "stale_cursor"), "stale_cursor"],
    [new Error("TRANSCRIPT_CURSOR_STALE"), "TRANSCRIPT_CURSOR_STALE"],
  ])("rebases only once when the history source changes again (%s)", async (stale, reason) => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "previous-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events
      .mockClear()
      .mockRejectedValueOnce(stale)
      .mockResolvedValueOnce({ ...initial, next_cursor: "current-source" })
      .mockRejectedValueOnce(stale);
    await act(async () => host.result.current.earlier());
    expect(events.mock.calls).toEqual([
      ["first", "previous-source"],
      ["first", undefined],
      ["first", "current-source"],
    ]);
    expect(host.result.current.page?.events.map((event) => event.id)).toEqual(["current"]);
    expect(host.result.current.page?.next_cursor).toBe("current-source");
    expect(host.result.current.historyFailure).toEqual({
      reason,
      retry: "after-refresh",
    });
    expect(host.result.current.loadingEarlier).toBe(false);
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);

    events.mockResolvedValueOnce(page("Earlier readable history", "earlier"));
    await act(async () => host.result.current.earlier());
    expect(host.result.current.historyFailure).toBeUndefined();
    expect(host.result.current.canSend).toBe(true);
  });

  it("keeps cached history and live controls when an earlier read fails for another reason", async () => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "earlier-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events.mockClear().mockRejectedValueOnce(new ApiError(503, "history-source-unavailable"));

    await act(async () => host.result.current.earlier());
    expect(events.mock.calls).toEqual([["first", "earlier-source"]]);
    expect(host.result.current.page).toMatchObject(initial);
    expect(host.result.current.historyFailure?.reason).toBe("history-source-unavailable");
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(true);
  });

  it("honors lost access before using a stale-cursor detail", async () => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "earlier-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events
      .mockClear()
      .mockRejectedValueOnce(new ApiError(401, "access_ended", undefined, "stale_cursor"));

    await act(async () => host.result.current.earlier());
    expect(events.mock.calls).toEqual([["first", "earlier-source"]]);
    expect(host.result.current.access?.status).toBe("ended");
    expect(host.result.current.page).toBeUndefined();
  });

  it("keeps healthy live checks when a full refresh cannot read the transcript", async () => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "earlier-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);

    events.mockRejectedValueOnce(new Error("Path /private/fixture.jsonl is unavailable"));
    await act(async () => host.result.current.refresh());
    expect(host.result.current.page).toMatchObject(initial);
    expect(host.result.current.historyFailure).toEqual({
      reason: "history-read-failed",
      retry: "after-backoff",
    });
    expect(host.result.current.online).toBe(true);
    expect(host.result.current.canSend).toBe(false);
    await act(async () => host.result.current.refresh());
    expect(host.result.current.historyFailure).toBeUndefined();
    expect(host.result.current.canSend).toBe(true);
  });

  it("keeps oversized active history intact without retaining it after leaving", async () => {
    const host = await fixture();
    const content = "x".repeat(17 * 1024 * 1024);
    const oversized = { ...page(content, "long-result"), next_cursor: "earlier-turn" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(oversized);
    await act(async () => host.result.current.choose("first"));
    await waitFor(() =>
      expect(host.result.current.page?.events[0].content).toHaveLength(content.length),
    );
    expect(host.result.current.page?.next_cursor).toBe("earlier-turn");
    await act(async () => host.result.current.choose("second"));
    await waitFor(() => expect(host.result.current.page?.events[0].content).toBe("second history"));

    const fresh = deferred<ConversationEventPage>();
    events.mockReturnValueOnce(fresh.promise);
    let reopening!: Promise<void>;
    act(() => {
      reopening = host.result.current.choose("first");
    });
    expect(host.result.current.page).toBeUndefined();
    await act(async () => {
      fresh.resolve(page("Fresh history", "fresh-result"));
      await reopening;
    });
    expect(host.result.current.page?.events[0].content).toBe("Fresh history");
  });

  it.each(["choose", "refresh"] as const)(
    "keeps readable history when %s live checks fail before history completes",
    async (operation) => {
      const host = await fixture();
      if (operation === "refresh") await act(async () => host.result.current.choose("first"));
      const pending = deferred<ConversationEventPage>();
      vi.spyOn(host.client, "events").mockReturnValueOnce(pending.promise);
      vi.spyOn(host.client, "live").mockRejectedValueOnce(new Error("ownership check failed"));
      await act(async () =>
        operation === "choose"
          ? host.result.current.choose("first")
          : host.result.current.refresh(),
      );
      expect(host.result.current.error).toBe(true);
      await act(async () => pending.resolve(page("Readable despite unavailable live state")));
      expect(host.result.current.page?.events[0].content).toBe(
        "Readable despite unavailable live state",
      );
      expect(host.result.current.error).toBe(true);
      expect(host.result.current.canSend).toBe(false);
    },
  );

  it("displays refreshed history before live checks settle without releasing refresh controls", async () => {
    const host = await fixture();
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    expect(host.result.current.canSend).toBe(true);
    const pending = deferred<Live>();
    vi.spyOn(host.client, "live").mockReturnValueOnce(pending.promise);
    vi.spyOn(host.client, "events").mockResolvedValueOnce(page("Refreshed history"));
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = host.result.current.refresh();
    });
    await waitFor(() =>
      expect(host.result.current.page?.events[0].content).toBe("Refreshed history"),
    );
    expect(host.result.current.canSend).toBe(false);
    host.emit(1, "state", { revision: 2 });
    expect(host.result.current.canSend).toBe(false);
    await act(async () => {
      pending.resolve(live());
      await refreshing;
    });
    expect(host.result.current.live?.revision).toBe(2);
    expect(host.result.current.canSend).toBe(true);
  });

  it("does not replace the new session with a late history response", async () => {
    const host = await fixture();
    const pending = deferred<ConversationEventPage>();
    const events = vi.spyOn(host.client, "events").mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = host.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    host.emit(0);
    host.ready(0);
    await act(async () => host.result.current.choose("second"));
    expect(host.closeStream).toHaveBeenCalledWith("first");
    await act(async () => {
      pending.resolve(page("Obsolete first history"));
      await opening;
    });
    expect(host.result.current.selected).toBe("second");
    expect(host.result.current.page?.events[0].content).toBe("second history");
  });

  it("retains the error and empty reader when initial history fails", async () => {
    const host = await fixture();
    vi.spyOn(host.client, "events").mockRejectedValueOnce(new Error("history unavailable"));
    await act(async () => host.result.current.choose("first"));
    expect(host.result.current.page).toBeUndefined();
    expect(host.result.current.error).toBe(true);
    expect(host.result.current.canSend).toBe(false);
  });

  it("does not let an older initial history overwrite a newer refresh projection", async () => {
    const host = await fixture();
    const pending = deferred<ConversationEventPage>();
    const events = vi.spyOn(host.client, "events").mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = host.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    events.mockResolvedValueOnce({
      ...page("Newer refresh history", "shared"),
      next_cursor: "newer-cursor",
    });
    await act(async () => host.result.current.refresh());
    await act(async () => {
      pending.resolve(page("Obsolete initial history", "shared"));
      await opening;
    });
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "Newer refresh history",
    ]);
    expect(host.result.current.page?.next_cursor).toBe("newer-cursor");
  });

  it("does not let an older initial history overwrite stream-invalidated history", async () => {
    const host = await fixture();
    const pending = deferred<ConversationEventPage>();
    const events = vi.spyOn(host.client, "events").mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = host.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    host.emit(0);
    events.mockResolvedValueOnce({
      ...page("Native updated history", "shared"),
      next_cursor: "native-cursor",
    });
    host.emit(1, "invalidate", { domains: ["history"] });
    await waitFor(() =>
      expect(host.result.current.page?.events[0].content).toBe("Native updated history"),
    );
    await act(async () => {
      pending.resolve(page("Obsolete initial history", "shared"));
      await opening;
    });
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "Native updated history",
    ]);
    expect(host.result.current.page?.next_cursor).toBe("native-cursor");
  });

  it.each([true, false])(
    "retries only DSH history after settings admission settles (notification first: %s)",
    async (notificationFirst) => {
      const host = await fixture("deepseek-harness");
      vi.spyOn(host.client, "sessionCapabilities").mockResolvedValue({
        sessionId: "first",
        executionMode: "dsh-follower",
        status: "idle",
        features: { settings: { available: true } },
      });
      await act(async () => host.result.current.choose("first"));
      host.emit(0);
      await waitFor(() =>
        expect(host.result.current.capabilities?.features.settings).toBeDefined(),
      );

      const settingsResponse = deferred<void>();
      const settings = vi
        .spyOn(host.client, "sessionAction")
        .mockImplementation(async (_, body) => {
          await settingsResponse.promise;
          return { accepted: true, requestId: body.requestId, sessionId: body.sessionId };
        });
      let action!: ReturnType<typeof host.result.current.runSessionAction>;
      await act(async () => {
        action = host.result.current.runSessionAction("settings", { mode: "plan" });
      });
      expect(settings).toHaveBeenCalledOnce();

      vi.useFakeTimers();
      const historyRead = deferred<ConversationEventPage>();
      const events = vi
        .spyOn(host.client, "events")
        .mockReturnValueOnce(historyRead.promise)
        .mockResolvedValueOnce(page("Native Plan command result"));
      const catalog = vi.spyOn(host.client, "catalog");
      host.emit(1, "invalidate", { domains: ["history"] });
      if (notificationFirst) host.controlChanged();
      await act(async () => {
        historyRead.reject(new ApiError(409, "operation_busy"));
      });
      expect(host.result.current.page?.events[0].content).toBe("first history");
      if (!notificationFirst) {
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(events).toHaveBeenCalledOnce();
        host.controlChanged();
      }
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(events).toHaveBeenCalledTimes(2);
      expect(
        host.result.current.page?.events.some(
          (row) => row.content === "Native Plan command result",
        ),
      ).toBe(true);

      await act(async () => {
        settingsResponse.resolve();
        await action;
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(catalog).not.toHaveBeenCalled();
      expect(events).toHaveBeenCalledTimes(2);
      expect(settings).toHaveBeenCalledOnce();
    },
  );

  it("does not restore a pre-reset history after the stream replaces its cache epoch", async () => {
    const host = await fixture();
    const pending = deferred<ConversationEventPage>();
    const events = vi.spyOn(host.client, "events").mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = host.result.current.choose("first");
    });
    await waitFor(() => expect(events).toHaveBeenCalledOnce());
    host.emit(0, "snapshot", { live: live(), items: [], historyCacheEpoch: "replacement" });
    await waitFor(() => expect(host.result.current.page?.events[0].content).toBe("first history"));
    await act(async () => {
      pending.resolve(page("Deleted cache rows"));
      await opening;
    });
    expect(host.result.current.page?.events.map((event) => event.content)).toEqual([
      "first history",
    ]);
  });
});
