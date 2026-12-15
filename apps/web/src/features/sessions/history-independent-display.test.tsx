// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  decodeApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationEventPage,
  type Live,
  type ResolvedHistoryReference,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { duplicateConversationBlocks } from "@agentkib/conversation-state";
import { openSessionContinuation } from "@agentkib/session-ui";
import { useSessionController } from "@/features/conversation/web-session-controller";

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

async function fixture(execution = false, agent = "claude-code", historySearch = false) {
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
              ...(historySearch && { historySearch: true, historySearchScope: "workspace" }),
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
                  ...(execution && id === "first" && { origin: "execution" }),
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
  const view = renderHook(() => useSessionController({ client, embedded: true }));
  await waitFor(() => expect(view.result.current.sessions).toHaveLength(execution ? 1 : 2));
  const emit = (
    seq: number,
    type = "snapshot",
    payload: unknown = { live: live() },
    sessionId = "first",
    runtimeBootId = "runtime",
  ) =>
    act(() => {
      streams.get(sessionId)!.event(
        "session-event",
        JSON.stringify({
          protocolVersion: 2,
          subscriptionId: sessionId,
          sessionId,
          runtimeBootId,
          epoch: "epoch",
          seq,
          cursor: `cursor-${seq}`,
          type,
          payload,
        }),
      );
    });
  const ready = (seq: number, sessionId = "first") =>
    act(() =>
      streams.get(sessionId)!.event("session-ready", JSON.stringify({ cursor: `cursor-${seq}` })),
    );
  const disconnect = (sessionId: string) => act(() => streams.get(sessionId)!.error());
  const changeAccess = (sessionId: string) =>
    act(() => streams.get(sessionId)!.event("access-changed", "{}"));
  return { client, ...view, emit, ready, disconnect, changeAccess, closeStream };
}

describe("independent history display", () => {
  it("keeps the selected execution detail when the directory hides its row", async () => {
    const host = await fixture(true);
    act(() => host.result.current.setShowExecution(true));
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    act(() => host.result.current.setShowExecution(false));
    expect(host.result.current.selected).toBe("first");
    expect(host.result.current.current?.id).toBe("first");
    expect(host.result.current.page?.events[0].content).toBe("first history");
    expect(host.closeStream).not.toHaveBeenCalledWith("first");
  });

  it("keeps cached history readable and transport offline when an HTTP refresh succeeds", async () => {
    const host = await fixture();
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    expect(host.result.current.online).toBe(true);
    host.disconnect("first");
    await act(async () => host.result.current.refresh(false));
    expect(host.result.current.page?.events[0].content).toBe("first history");
    expect(host.result.current.online).toBe(false);
    expect(host.result.current.canSend).toBe(false);
  });

  it("retains a healthy stream when the independent HTTP access refresh fails", async () => {
    const host = await fixture();
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    vi.spyOn(host.client, "access").mockRejectedValueOnce(new ApiError(503, "request_failed"));
    await act(async () => host.result.current.refresh(false));
    expect(host.closeStream).not.toHaveBeenCalledWith("first");
    expect(host.result.current.streamReconnecting).toBe(false);
    expect(host.result.current.page?.events[0].content).toBe("first history");
  });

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

  it("keeps the Antigravity refusal bound across edits until a newer writable state arrives", async () => {
    const host = await fixture(false, "antigravity");
    const initial = { ...live(), executionMode: "acp-managed" as const };
    vi.spyOn(host.client, "live").mockResolvedValue(initial);
    const capabilities = vi.spyOn(host.client, "sessionCapabilities").mockResolvedValue({
      sessionId: "first",
      status: "idle",
      executionMode: "acp-managed",
      features: { send: { available: true } },
    });
    const request = host.client.request.bind(host.client);
    const write = vi.fn(async () => {
      throw new ApiError(409, "control_preflight_rejected", "not-dispatched");
    });
    vi.spyOn(host.client, "request").mockImplementation((path, ...args) =>
      path === "send" ? write() : request(path, ...args),
    );
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { live: initial });
    host.ready(0);
    act(() => host.result.current.setMessage("keep this draft"));
    await act(async () => host.result.current.control("send"));
    expect(write).toHaveBeenCalledOnce();
    expect(host.result.current.writeRefusal?.reason).toBe("control_preflight_rejected");
    act(() => host.result.current.setMessage("keep this draft!"));
    expect(host.result.current.message).toBe("keep this draft!");
    expect(host.result.current.writeRefusal?.reason).toBe("control_preflight_rejected");
    host.emit(1, "state", { ...initial, revision: 2, sendEnabled: false });
    expect(host.result.current.writeRefusal?.reason).toBe("control_preflight_rejected");
    const currentCapability = deferred<Awaited<ReturnType<WebClient["sessionCapabilities"]>>>();
    const capabilityStarted = deferred<void>();
    capabilities.mockImplementationOnce(() => {
      capabilityStarted.resolve();
      return currentCapability.promise;
    });
    host.emit(2, "state", { ...initial, revision: 3 });
    await capabilityStarted.promise;
    expect(host.result.current.writeRefusal?.reason).toBe("control_preflight_rejected");
    await act(async () => host.result.current.control("send"));
    expect(write).toHaveBeenCalledOnce();
    await act(async () => {
      currentCapability.resolve({
        sessionId: "first",
        status: "idle",
        executionMode: "acp-managed",
        features: { send: { available: true } },
      });
      await currentCapability.promise;
    });
    expect(host.result.current.writeRefusal).toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([
    "before leaving",
    "while away",
    "after returning",
    "after editing again",
    "unknown",
    "new authority",
  ] as const)(
    "handles a prior Antigravity send receipt %s without mixing drafts or granting a write",
    async (arrival) => {
      const host = await fixture(false, "antigravity", true);
      const initial = { ...live(), executionMode: "acp-managed" as const };
      vi.spyOn(host.client, "live").mockResolvedValue(initial);
      vi.spyOn(host.client, "sessionCapabilities").mockResolvedValue({
        sessionId: "first",
        status: "idle",
        executionMode: "acp-managed",
        features: { send: { available: true } },
      });
      const request = host.client.request.bind(host.client);
      const sent = deferred<void>();
      const response = deferred<never>();
      const send = vi.fn(() => {
        sent.resolve();
        return response.promise;
      });
      vi.spyOn(host.client, "request").mockImplementation((path, ...args) =>
        path === "send" ? send() : request(path, ...args),
      );
      const create = vi.spyOn(host.client, "managedAction");
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", { live: initial });
      host.ready(0);
      const text = "  first line\n\tsecond line　 ";
      const file = new File(["local bytes"], "saved.png", { type: "image/png" });
      const quoted: ResolvedHistoryReference = {
        agent: "antigravity",
        title: "Quoted reply",
        content: "Original",
        kind: "assistant",
        toolName: null,
        reference: {
          sessionId: "first",
          recordId: "answer",
          chunkId: "text",
          sourceRevision: "one",
          start: 0,
          end: 8,
          contentHash: "hash",
        },
      };
      let unregister!: () => void;
      act(() => {
        host.result.current.setMessage(text);
        host.result.current.setHistoryReferences([quoted]);
        unregister = host.result.current.registerSendDraft({
          hasContext: true,
          peekFiles: () => [file],
          take: () => ({
            attachmentNames: [file.name],
            attachmentFiles: [file],
            resources: [],
            restore: () => true,
          }),
          restore: vi.fn(),
          focus: vi.fn(),
        });
      });
      let sending!: ReturnType<typeof host.result.current.control>;
      await act(async () => {
        sending = host.result.current.control("send");
        await sent.promise;
      });
      const leave = () =>
        act(() => {
          host.result.current.leaveSession();
          unregister();
        });
      const reopen = () => act(async () => host.result.current.choose("first"));
      if (arrival !== "before leaving") leave();
      if (arrival === "new authority") {
        const access = host.result.current.access!;
        const accessRead = vi.spyOn(host.client, "access");
        await act(async () => {
          accessRead.mockResolvedValue({
            ...access,
            device: { ...access.device!, id: "other-device" },
          });
          await host.result.current.refresh();
        });
        // Re-entering the original authority must not revive its previous in-flight request.
        await act(async () => {
          accessRead.mockResolvedValue(access);
          await host.result.current.refresh();
        });
      }
      if (arrival === "after returning" || arrival === "after editing again") await reopen();
      const nextText = "A newer local edit";
      if (arrival === "after editing again") act(() => host.result.current.setMessage(nextText));
      await act(async () => {
        response.reject(
          arrival === "unknown"
            ? new ApiError(409, "outcome_unknown", "unknown")
            : new ApiError(409, "control_preflight_rejected", "not-dispatched"),
        );
        await sending;
      });
      if (arrival === "before leaving") leave();
      if (!host.result.current.selected) await reopen();

      const { current, access, message, historyReferences, writeRefusal } = host.result.current;
      const empty = { text: "", files: [], references: [] };
      const draft = writeRefusal?.requestId
        ? openSessionContinuation(
            host.client,
            current,
            access,
            empty,
            writeRefusal.requestId,
          )?.read().draft
        : undefined;
      if (arrival === "unknown" || arrival === "new authority") {
        expect(draft).toBeUndefined();
        expect(writeRefusal).toBeUndefined();
        expect(message).toBe(arrival === "unknown" ? text : "");
        if (arrival === "unknown") {
          const continuation = openSessionContinuation(host.client, current, access, {
            text: message,
            files: [file],
            references: historyReferences,
          });
          expect(continuation?.read().draft.text).toBe("");
          await act(async () => host.result.current.control("send"));
        }
      } else {
        const expectedText = arrival === "after editing again" ? nextText : text;
        expect(message).toBe(expectedText);
        expect(historyReferences[0]).toBe(quoted);
        expect(draft?.text).toBe(text);
        expect(draft?.files[0]).toBe(file);
        expect(draft?.historyReferences?.[0]).toBe(quoted);
        expect(writeRefusal).toMatchObject({ reason: "control_preflight_rejected", revision: 1 });
        await act(async () => host.result.current.control("send"));
      }
      expect(
        openSessionContinuation(
          host.client,
          current,
          access,
          { ...empty, text: "Never fall back to a different draft" },
          "not-the-refused-request",
        ),
      ).toBeUndefined();
      if (writeRefusal?.requestId)
        expect(
          openSessionContinuation(
            host.client,
            { ...current!, workspace_id: "another" },
            access,
            empty,
            writeRefusal.requestId,
          ),
        ).toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
    },
  );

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
      host.emit(0, "snapshot", { live: live("second") }, "second");
      host.ready(0, "second");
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

  it("rebases an older-page request when a moved transcript keeps its legacy HTTP error", async () => {
    const host = await fixture();
    const current = { ...page("Current history", "current"), next_cursor: "previous-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(current);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    events
      .mockClear()
      .mockRejectedValueOnce(
        decodeApiError(
          500,
          { error: "request_failed", reason: "TRANSCRIPT_CURSOR_STALE" },
          "events",
        ),
      )
      .mockResolvedValueOnce({ ...current, next_cursor: "current-source" })
      .mockResolvedValueOnce(page("Older history", "older"));
    await act(async () => host.result.current.earlier());
    expect(events.mock.calls).toEqual([
      ["first", "previous-source"],
      ["first", undefined],
      ["first", "current-source"],
    ]);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual(["older", "current"]);
    expect(host.result.current.historyFailure).toBeUndefined();
  });

  it("ignores a stale pagination recovery that finishes after changing sessions", async () => {
    const host = await fixture();
    const initial = { ...page("Current history", "current"), next_cursor: "previous-source" };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(initial);
    await act(async () => host.result.current.choose("first"));
    host.emit(0);
    const releaseLatest = deferred<ConversationEventPage>();
    events
      .mockClear()
      .mockRejectedValueOnce(new ApiError(409, "stale_cursor"))
      .mockReturnValueOnce(releaseLatest.promise);
    let loading!: Promise<void>;
    act(() => {
      loading = host.result.current.earlier();
    });
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await act(async () => host.result.current.choose("second"));
    expect(host.result.current.page?.events[0]?.content).toBe("second history");
    await act(async () => {
      releaseLatest.resolve({ ...initial, next_cursor: "current-source" });
      await loading;
    });
    expect(host.result.current.page?.events[0]?.content).toBe("second history");
    expect(events).not.toHaveBeenCalledWith("first", "current-source");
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

  it("keeps a tool seen only in the live stream before the next turn during a latest-page refresh", async () => {
    const host = await fixture();
    const fields = { attachment_count: 0, truncated: false };
    const previousInput = {
      ...fields,
      id: "turn-b",
      kind: "user-message" as const,
      turn_id: "turn-b",
    };
    const nativeTool = {
      ...fields,
      id: "main-tool",
      kind: "tool-summary" as const,
      turn_id: "turn-b",
      tool_name: "Read",
      tool_status: "running",
    };
    const previousReply = {
      ...fields,
      id: "reply-b",
      kind: "agent-message" as const,
      turn_id: "turn-b",
      content: "Old reply",
    };
    const backgroundTool = { ...nativeTool, id: "background-tool", tool_name: "Bash" };
    const newInput = { ...previousInput, id: "turn-c", turn_id: "turn-c" };
    const preview = {
      ...previousReply,
      id: "preview-c",
      turn_id: "turn-c",
      content: "Reply in progress",
      ephemeral: true,
    };
    const history = { events: [previousInput, nativeTool, previousReply], warnings: [] };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(history);
    const ids = () => host.result.current.page?.events.map(({ id }) => id);
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", {
      live: live(),
      items: [...history.events, backgroundTool],
      preserveItemsOutsideCoverage: true,
    });
    host.emit(1, "snapshot", {
      live: live(),
      items: history.events,
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    });
    expect(ids()).toEqual(["turn-b", "main-tool", "reply-b", "background-tool"]);

    const started = deferred<void>();
    const pending = deferred<ConversationEventPage>();
    events.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = host.result.current.refresh();
    });
    await act(async () => started.promise);
    host.emit(2, "item-upsert", { ...nativeTool, tool_status: "completed" });
    host.emit(3, "item-upsert", preview);
    await act(async () => {
      pending.resolve({ ...history, events: [...history.events, newInput] });
      await refreshing;
    });

    expect(ids()).toEqual([
      "turn-b",
      "main-tool",
      "reply-b",
      "background-tool",
      "turn-c",
      "preview-c",
    ]);
    expect(host.result.current.page?.events[1]).toMatchObject({ tool_status: "completed" });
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

  it.each(["event-offset", "native-item"])(
    "keeps display address %s while the Codex wire changes during an earlier read",
    async (firstAddress) => {
      const replacement = firstAddress === "event-offset" ? "native-item" : "event-offset";
      const host = await fixture(false, "codex");
      const original = {
        ...page("Synthetic user input", firstAddress).events[0],
        kind: "user-message" as const,
        turn_id: "turn",
        block_identity: {
          scope: "a".repeat(22),
          message: "b".repeat(22),
          index: 0,
          kind: "text" as const,
        },
      };
      const pending = page("Live and not yet recorded", "pending").events[0];
      const older = deferred<ConversationEventPage>();
      const started = deferred<void>();
      const events = vi
        .spyOn(host.client, "events")
        .mockResolvedValueOnce({ events: [original], warnings: [], next_cursor: "older" })
        .mockImplementationOnce(() => {
          started.resolve();
          return older.promise;
        });
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", {
        live: { ...live(), executionMode: "codex-managed" },
        items: [],
        preserveItemsOutsideCoverage: true,
      });
      host.emit(1, "item-upsert", pending);

      let loadOlder!: Promise<void>;
      await act(async () => {
        loadOlder = host.result.current.earlier();
        await started.promise;
      });
      expect(events).toHaveBeenLastCalledWith("first", "older");
      host.emit(2, "item-upsert", { ...original, id: replacement });
      expect(host.result.current.page?.next_cursor).toBe("older");
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
        firstAddress,
        "pending",
      ]);

      await act(async () => {
        older.resolve({ ...page("Previous page", "previous"), next_cursor: "even-older" });
        await loadOlder;
      });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
        "previous",
        firstAddress,
        "pending",
      ]);
      expect(host.result.current.page?.next_cursor).toBe("even-older");
    },
  );

  it("keeps a newly recovered older tool before a retained later reply during a Codex ID switch", async () => {
    const host = await fixture(false, "codex");
    const original = {
      ...page("Synthetic user input", "event-offset").events[0],
      kind: "user-message" as const,
      turn_id: "earlier",
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text" as const,
      },
    };
    const pending = {
      ...page("A newer reply absent from the bounded snapshot", "pending").events[0],
      turn_id: "later",
    };
    const recovered = {
      ...page("A tool result recovered with the older input", "recovered").events[0],
      kind: "tool-summary" as const,
      turn_id: "earlier",
      tool_name: "shell",
      tool_status: "completed",
    };
    const snapshot = {
      live: { ...live(), executionMode: "codex-managed" },
      items: [],
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    };
    vi.spyOn(host.client, "events").mockResolvedValueOnce({ events: [original], warnings: [] });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", snapshot);
    host.emit(1, "item-upsert", pending);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "pending",
    ]);
    host.emit(2, "snapshot", {
      ...snapshot,
      items: [{ ...original, id: "native-item" }, recovered],
      removedItemIds: [original.id],
    });
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "recovered",
      "pending",
    ]);
    expect(host.result.current.page?.events[1]).toMatchObject(recovered);
    expect(host.result.current.page?.events[2]?.content).toBe(pending.content);

    // The next sparse update must retain the snapshot's old tool and the still
    // unrecorded reply that was outside the snapshot window.
    const later = {
      ...page("A subsequent live reply", "subsequent").events[0],
      turn_id: "subsequent-turn",
    };
    host.emit(3, "item-upsert", later);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "recovered",
      "pending",
      "subsequent",
    ]);
  });

  it("keeps two verified messages when the stream reuses a wire address", async () => {
    const host = await fixture(false, "codex");
    const first = {
      ...page("Same text", "shared-wire").events[0],
      turn_id: "first",
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text" as const,
      },
    };
    const second = {
      ...first,
      turn_id: "second",
      block_identity: { ...first.block_identity, message: "c".repeat(22) },
    };
    vi.spyOn(host.client, "events").mockResolvedValueOnce({ events: [first], warnings: [] });
    await act(async () => host.result.current.choose("first"));
    const snapshot = {
      live: { ...live(), executionMode: "codex-managed" },
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    };
    host.emit(0, "snapshot", { ...snapshot, items: [first] });
    host.emit(1, "item-upsert", second);
    const displayed = host.result.current.page?.events ?? [];
    expect(displayed).toMatchObject([
      { ...first, id: "shared-wire" },
      { ...second, id: expect.not.stringMatching(/^shared-wire$/) },
    ]);
    host.emit(2, "snapshot", {
      ...snapshot,
      items: [],
      removedItemIds: ["shared-wire"],
      removedTurnIds: ["second"],
    });
    expect(host.result.current.page?.events).toEqual([first]);
  });
  it("retains older rows and cursor while retiring an alias and a genuinely deleted row", async () => {
    const host = await fixture(false, "codex");
    const original = {
      ...page("Synthetic user input", "event-offset").events[0],
      kind: "user-message" as const,
      turn_id: "earlier",
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text" as const,
      },
    };
    const pending = {
      ...page("A newer reply absent from the bounded snapshot", "pending").events[0],
      turn_id: "later",
    };
    const recovered = {
      ...page("A tool result recovered with the older input", "recovered").events[0],
      kind: "tool-summary" as const,
      turn_id: "earlier",
      tool_name: "shell",
      tool_status: "completed",
    };
    const snapshot = {
      live: { ...live(), executionMode: "codex-managed" },
      items: [],
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    };
    const retained = page("An already loaded older row", "previous").events[0];
    const deleted = {
      ...page("An actually deleted row", "deleted").events[0],
      turn_id: "earlier",
    };
    vi.spyOn(host.client, "events").mockResolvedValueOnce({
      events: [retained, original, deleted],
      warnings: [],
      next_cursor: "older",
    });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...snapshot, items: [original] });
    host.emit(1, "item-upsert", pending);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "previous",
      "event-offset",
      "deleted",
      "pending",
    ]);
    host.emit(2, "snapshot", {
      ...snapshot,
      items: [{ ...original, id: "native-item" }, recovered],
      removedItemIds: [original.id, deleted.id],
    });
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "previous",
      "event-offset",
      "recovered",
      "pending",
    ]);
    expect(host.result.current.page?.events[2]).toMatchObject(recovered);
    expect(host.result.current.page?.events[3]?.content).toBe(pending.content);
    expect(host.result.current.page?.next_cursor).toBe("older");

    // The next sparse update must retain the snapshot's old tool and the still
    // unrecorded reply that was outside the snapshot window.
    const later = {
      ...page("A subsequent live reply", "subsequent").events[0],
      turn_id: "subsequent-turn",
    };
    host.emit(3, "item-upsert", later);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "previous",
      "event-offset",
      "recovered",
      "pending",
      "subsequent",
    ]);
  });

  it("updates an already displayed old tool in place when a Codex snapshot also rebinds a message", async () => {
    const host = await fixture(false, "codex");
    const original = {
      ...page("Old input", "event-offset").events[0],
      kind: "user-message" as const,
      turn_id: "earlier",
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text" as const,
      },
    };
    const tool = {
      ...page("Running tool", "background-tool").events[0],
      kind: "tool-summary" as const,
      turn_id: "earlier",
      tool_name: "shell",
      tool_status: "running",
    };
    const next = {
      ...page("Next input", "next").events[0],
      kind: "user-message" as const,
      turn_id: "later",
    };
    const snapshot = {
      live: { ...live(), executionMode: "codex-managed" },
      items: [],
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    };
    vi.spyOn(host.client, "events").mockResolvedValueOnce({ events: [original], warnings: [] });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", snapshot);
    host.emit(1, "item-upsert", tool);
    host.emit(2, "item-upsert", next);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "background-tool",
      "next",
    ]);
    const late = { ...tool, content: "Tool completed", tool_status: "completed" };
    host.emit(3, "snapshot", {
      ...snapshot,
      items: [{ ...original, id: "native-item" }, next, late],
    });
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "background-tool",
      "next",
    ]);
    expect(host.result.current.page?.events[1]).toMatchObject(late);
  });

  it("updates an already displayed old tool in place when a partial snapshot also contains a verified message", async () => {
    const host = await fixture();
    const original = {
      ...page("Old input", "event-offset").events[0],
      kind: "user-message" as const,
      turn_id: "earlier",
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text" as const,
      },
    };
    const tool = {
      ...page("Running tool", "background-tool").events[0],
      kind: "tool-summary" as const,
      turn_id: "earlier",
      tool_name: "shell",
      tool_status: "running",
    };
    const next = {
      ...page("Next input", "next").events[0],
      kind: "user-message" as const,
      turn_id: "later",
    };
    const snapshot = {
      live: { ...live(), executionMode: "claude-managed" },
      items: [],
      replaceItems: true,
      preserveItemsOutsideCoverage: true,
    };
    vi.spyOn(host.client, "events").mockResolvedValueOnce({ events: [original], warnings: [] });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", snapshot);
    host.emit(1, "item-upsert", tool);
    host.emit(2, "item-upsert", next);
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "background-tool",
      "next",
    ]);
    const late = { ...tool, content: "Tool completed", tool_status: "completed" };
    host.emit(3, "snapshot", {
      ...snapshot,
      items: [original, next, late],
    });
    expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
      "event-offset",
      "background-tool",
      "next",
    ]);
    expect(host.result.current.page?.events[1]).toMatchObject(late);
  });
  it.each([
    "metadata added on read",
    "image reference refreshed",
    "attachment no longer available",
    "explicit clear on read",
  ])(
    "preserves verified media freshness across a refresh and its concurrent live row (%s)",
    async (scenario) => {
      const host = await fixture(false, "codex");
      const media = [{ id: "synthetic-image", mimeType: "image/png" }];
      const original = {
        ...page("Synthetic image input", "event-offset").events[0],
        kind: "user-message" as const,
        turn_id: "earlier",
        attachment_count: 1,
        block_identity: {
          scope: "a".repeat(22),
          message: "b".repeat(22),
          index: 0,
          kind: "text" as const,
        },
      };
      const refreshed = [{ id: "fresh-synthetic-image", mimeType: "image/png" }];
      const oldAttachment = {
        name: "synthetic.png",
        kind: "image" as const,
        mimeType: "image/png",
        size: 12,
        available: true,
        imageId: "cached-image",
      };
      const unavailable = {
        name: oldAttachment.name,
        kind: oldAttachment.kind,
        mimeType: oldAttachment.mimeType,
        size: oldAttachment.size,
        available: false,
      };
      const first =
        scenario === "metadata added on read"
          ? original
          : scenario === "attachment no longer available"
            ? { ...original, attachments: [oldAttachment] }
            : { ...original, images: media };
      const explicit =
        scenario === "attachment no longer available"
          ? { attachments: [unavailable] }
          : {
              images:
                scenario === "metadata added on read"
                  ? media
                  : scenario === "image reference refreshed"
                    ? refreshed
                    : [],
            };
      const events = vi
        .spyOn(host.client, "events")
        .mockResolvedValueOnce({ events: [first], warnings: [] });
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", {
        live: { ...live(), executionMode: "codex-managed" },
        items: [],
        preserveItemsOutsideCoverage: true,
      });
      const started = deferred<void>();
      const pending = deferred<ConversationEventPage>();
      events.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      let refreshing!: Promise<void>;
      act(() => {
        refreshing = host.result.current.refresh();
      });
      await act(async () => started.promise);
      host.emit(1, "item-upsert", { ...original, id: "native-item" });
      await act(async () => {
        pending.resolve({
          warnings: [],
          events: [
            {
              ...original,
              id: "native-item",
              ...explicit,
            },
          ],
        });
        await refreshing;
      });
      const [row] = host.result.current.page?.events ?? [];
      expect(host.result.current.page?.events).toHaveLength(1);
      expect(row).toMatchObject({ id: "event-offset", ...explicit });
    },
  );
});

const scope = "matrix-history-scope01";
const replacementScope = "matrix-history-scope02";
const matrixLive = { ...live(), executionMode: "codex-managed" as const };
const bounded = { live: matrixLive, replaceItems: true, preserveItemsOutsideCoverage: true };
const matrixImage = [{ id: "original-image", mimeType: "image/png" }];
const matrixAttachment = [
  {
    name: "retained.txt",
    kind: "file" as const,
    mimeType: "text/plain",
    size: 17,
    available: true,
  },
];

function verifiedRow(id: string, symbol: string, turn: string, content: string) {
  return {
    ...page(content, id).events[0],
    turn_id: turn,
    block_identity: { scope, message: symbol.repeat(22), index: 0, kind: "text" as const },
  };
}

describe("Codex conversation identity invariants by delivery order", () => {
  it("retains full observed cached text during a sparse update on reopening", async () => {
    const host = await fixture(false, "codex");
    const complete = verifiedRow(
      "event-original",
      "Z",
      "turn",
      "Complete reply with earlier details",
    );
    const persisted = { events: [complete], block_source_scope: scope, warnings: [] };
    const calls = vi.spyOn(host.client, "events").mockResolvedValueOnce(persisted);
    await act(async () => host.result.current.choose("first"));
    await act(async () => host.result.current.choose("second"));
    const pending = deferred<ConversationEventPage>();
    calls.mockReturnValueOnce(pending.promise);
    let reopened!: Promise<void>;
    act(() => {
      reopened = host.result.current.choose("first");
    });
    expect(host.result.current.page?.events[0]).toMatchObject(complete);
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    host.emit(1, "item-upsert", {
      ...complete,
      id: "actual-native-id",
      content: "Complete reply",
      truncated: true,
    });
    expect.soft(host.result.current.page?.events[0]).toMatchObject(complete);
    await act(async () => {
      pending.resolve({
        ...persisted,
        events: [verifiedRow("latest", "W", "next", "Newest history window")],
      });
      await reopened;
    });
    expect(host.result.current.page?.events?.find((item) => item.id === complete.id)).toMatchObject(
      complete,
    );
  });

  it.each([
    { reportedEpoch: "original-epoch", keepsOriginal: true },
    { reportedEpoch: "replacement-epoch", keepsOriginal: false },
  ])(
    "checks cached text on cold return when the host reports $reportedEpoch",
    async ({ reportedEpoch, keepsOriginal }) => {
      const host = await fixture(false, "codex");
      const complete = verifiedRow("event-original", "Z", "turn", "Complete reply with details");
      const retired = verifiedRow("old-row", "X", "turn", "Only in the cached history");
      const persisted = { events: [complete, retired], block_source_scope: scope, warnings: [] };
      const calls = vi
        .spyOn(host.client, "events")
        .mockResolvedValueOnce(persisted)
        .mockResolvedValueOnce(persisted);
      await act(async () => host.result.current.choose("first"));
      const snapshot = { ...bounded, items: [], blockSourceScope: scope };
      await act(async () => {
        host.emit(0, "snapshot", { ...snapshot, historyCacheEpoch: "original-epoch" });
      });
      expect(calls).toHaveBeenCalledTimes(2);
      expect(host.result.current.page?.events).toEqual([complete, retired]);
      await act(async () => host.result.current.choose("second"));

      const pending = deferred<ConversationEventPage>();
      calls.mockReturnValue(pending.promise);
      let reopened!: Promise<void>;
      act(() => {
        reopened = host.result.current.choose("first");
      });
      expect(host.result.current.page?.events).toEqual([complete, retired]);

      const partial = { ...complete, id: "native-id", content: "Complete reply", truncated: true };
      host.emit(0, "snapshot", { ...snapshot, historyCacheEpoch: reportedEpoch });
      host.emit(1, "item-upsert", partial);
      const expected = keepsOriginal ? complete : { ...partial, id: complete.id };
      const observed = () =>
        host.result.current.page?.events.find((item) => item.id === complete.id);
      expect.soft(observed()).toMatchObject(expected);

      await act(async () => {
        pending.resolve({
          ...persisted,
          events: [verifiedRow("latest", "W", "next", "Newest history window")],
        });
        await reopened;
      });
      expect(observed()).toMatchObject(expected);
      expect(host.result.current.page?.events.some((row) => row.id === retired.id)).toBe(
        keepsOriginal,
      );
    },
  );

  it("keeps an observed commentary phase across an equal history body without phase", async () => {
    const host = await fixture(false, "codex");
    const original = verifiedRow("event-original", "Z", "turn", "Complete commentary text");
    const calls = vi
      .spyOn(host.client, "events")
      .mockResolvedValueOnce({ events: [], block_source_scope: scope, warnings: [] });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    host.emit(1, "item-upsert", { ...original, message_phase: "commentary" });
    expect(host.result.current.page?.events[0]?.message_phase).toBe("commentary");
    calls.mockResolvedValueOnce({
      events: [{ ...original, id: "persisted-native" }],
      block_source_scope: scope,
      warnings: [],
    });
    await act(async () => host.result.current.refresh());
    expect(host.result.current.page?.events[0]).toMatchObject({
      ...original,
      message_phase: "commentary",
    });
  });

  it("keeps an explicit history phase across missing and conflicting live phases", async () => {
    const host = await fixture(false, "codex");
    const original = verifiedRow("event-original", "Z", "turn", "Complete final text");
    vi.spyOn(host.client, "events").mockResolvedValueOnce({
      events: [{ ...original, message_phase: "final_answer" }],
      block_source_scope: scope,
      warnings: [],
    });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    host.emit(1, "item-upsert", { ...original, id: "native-id" });
    const expected = [{ ...original, message_phase: "final_answer" }];
    expect(host.result.current.page?.events).toEqual(expected);
    host.emit(2, "item-upsert", { ...original, id: "native-id", message_phase: "commentary" });
    expect(host.result.current.page?.events).toEqual(expected);
  });

  it("prefers explicit history media to images backfilled onto a live row", async () => {
    const host = await fixture(false, "codex");
    const row = {
      ...verifiedRow("history-input", "A", "turn", "Synthetic input"),
      kind: "user-message" as const,
    };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce({
      events: [{ ...row, images: [], attachments: matrixAttachment }],
      warnings: [],
      block_source_scope: scope,
    });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    host.emit(1, "item-upsert", {
      ...row,
      id: "native-input",
      images: matrixImage,
      attachments: [],
    });
    expect(host.result.current.page?.events).toEqual([
      { ...row, images: [], attachments: matrixAttachment, attachment_count: 1 },
    ]);
    const newImage = [{ id: "current-image", mimeType: "image/png" }];
    events.mockResolvedValueOnce({
      events: [{ ...row, images: newImage }],
      warnings: [],
      block_source_scope: scope,
    });
    await act(async () => host.result.current.refresh());
    expect(host.result.current.page?.events[0]).toMatchObject({
      images: newImage,
      attachments: matrixAttachment,
    });
  });

  it.each([
    ["seen", "complete"],
    ["unseen", "complete"],
    ["unseen", "turn"],
  ] as const)(
    "fences a %s identity from an in-flight page on a %s snapshot until a fresh read verifies it",
    async (observation, proof) => {
      const host = await fixture(false, "codex");
      const removed = verifiedRow("old-first", "A", "old-only-turn", "A missing reply");
      const retained = verifiedRow("retained", "B", "another-turn", "A retained reply");
      const events = vi.spyOn(host.client, "events").mockResolvedValueOnce({
        events: observation === "seen" ? [removed, retained] : [retained],
        warnings: [],
        next_cursor: "older",
        block_source_scope: scope,
      });
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", { ...bounded, items: [retained], blockSourceScope: scope });
      const stale = deferred<ConversationEventPage>();
      const entered = deferred<void>();
      events.mockImplementationOnce(() => {
        entered.resolve(undefined);
        return stale.promise;
      });
      let read!: Promise<void>;
      await act(async () => {
        read = host.result.current.earlier();
        await entered.promise;
      });
      expect(events).toHaveBeenLastCalledWith("first", "older");
      host.emit(1, "snapshot", {
        ...bounded,
        items: [retained],
        blockSourceScope: scope,
        preserveItemsOutsideCoverage: proof === "turn",
        authoritativeTurnIds: [proof === "turn" ? removed.turn_id : retained.turn_id],
      });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([retained.id]);
      await act(async () => {
        stale.resolve({
          events: [removed],
          warnings: [],
          next_cursor: "next",
          block_source_scope: scope,
        });
        // Gate the automatic second read in this earlier batch without retaining any rows.
        events.mockResolvedValueOnce({
          events: [],
          warnings: [],
          next_cursor: "next",
          block_source_scope: scope,
        });
        await read;
      });
      expect.soft(host.result.current.page?.events.map(({ id }) => id)).toEqual([retained.id]);
      expect(host.result.current.page?.next_cursor).toBe("next");

      events.mockResolvedValueOnce({ events: [removed], warnings: [], block_source_scope: scope });
      await act(async () => host.result.current.earlier());
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
        removed.id,
        retained.id,
      ]);
    },
  );

  const orders = [
    "history before live",
    "live before history",
    "history before turn start",
    "offset to native and a retired wire",
    "native to offset and a retired wire",
    "bounded recovery with an older tool",
    "refresh with a concurrent sparse update",
    "preview queued after confirmed history",
    "delta queued after confirmed history",
  ] as const;

  it.each(orders)("preserves rows, order, cursor and field authority for %s", async (order) => {
    const host = await fixture(false, "codex");
    const older = page("An earlier persisted entry", "old-page").events[0];
    const answer = verifiedRow("event-answer", "B", "main", "The complete recorded reply");
    const native = { ...answer, id: "native-answer" };
    const sameText = verifiedRow("same-text", "C", "main", answer.content!);
    const pending = verifiedRow("pending", "D", "next", "A live reply not yet on disk");
    const tool = {
      ...verifiedRow("tool", "E", "main", "Recovered result"),
      kind: "tool-summary" as const,
      block_identity: {
        ...verifiedRow("tool", "E", "main", "").block_identity,
        kind: "tool-use" as const,
      },
      tool_name: "shell",
      tool_status: "completed",
    };
    const useNativeFirst =
      order === "live before history" || order === "native to offset and a retired wire";
    const first = useNativeFirst ? native : answer;
    const other = useNativeFirst ? answer : native;
    const media = { images: matrixImage, attachments: matrixAttachment, attachment_count: 2 };
    const initial = {
      events: [{ ...first, ...media }, sameText],
      next_cursor: "older",
      warnings: [],
      block_source_scope: scope,
    };
    const events = vi.spyOn(host.client, "events");
    let opening = Promise.resolve();
    if (order === "live before history") {
      const pendingPage = deferred<ConversationEventPage>();
      const started = deferred<void>();
      events.mockImplementationOnce(() => {
        started.resolve();
        return pendingPage.promise;
      });
      await act(async () => {
        opening = host.result.current.choose("first");
        await started.promise;
      });
      expect(events).toHaveBeenCalledOnce();
      host.emit(0, "snapshot", { ...bounded, items: [first], blockSourceScope: scope });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([first.id]);
      await act(async () => {
        pendingPage.resolve({ ...initial, events: [{ ...other, ...media }, sameText] });
        await opening;
      });
    } else {
      events.mockResolvedValueOnce(initial);
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    }

    events.mockResolvedValueOnce({
      events: [older],
      next_cursor: "earliest",
      warnings: [],
      block_source_scope: scope,
    });
    await act(async () => host.result.current.earlier());
    expect(events).toHaveBeenLastCalledWith("first", "older");
    let seq = 0;
    const emit = (type: string, payload: unknown) => host.emit(++seq, type, payload);
    if (order === "history before turn start") emit("state", { status: "running", turnId: "main" });
    emit("item-upsert", pending);

    const explicit = {
      images: [],
      attachments: [{ ...matrixAttachment[0], available: false }],
    };
    let withTool = false;
    if (order === "preview queued after confirmed history") {
      emit("item-upsert", { ...other, content: "The complete", ephemeral: true });
    } else if (order === "delta queued after confirmed history") {
      emit("text-delta", {
        itemId: other.id,
        turnId: "main",
        block_identity: other.block_identity,
        text: "The complete",
        offset: 0,
        ephemeral: true,
      });
    } else if (order === "bounded recovery with an older tool") {
      withTool = true;
      emit("snapshot", { ...bounded, items: [pending, other, tool], removedItemIds: [first.id] });
      emit("item-upsert", { ...tool, tool_status: "running" });
    } else if (order === "refresh with a concurrent sparse update") {
      const started = deferred<void>();
      const result = deferred<ConversationEventPage>();
      events.mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      });
      let refresh = Promise.resolve();
      act(() => {
        refresh = host.result.current.refresh();
      });
      await act(async () => started.promise);
      emit("item-upsert", { ...other, truncated: true, content: "The complete" });
      await act(async () => {
        result.resolve({ ...initial, events: [{ ...other, ...explicit }, sameText] });
        await refresh;
      });
    } else {
      emit("item-upsert", { ...other, truncated: true, content: "The complete" });
    }
    // A retirement is not a deletion, a sparse frame cannot erase media, and
    // equal text in distinct native blocks cannot merge the two source rows.
    emit("snapshot", { ...bounded, items: [], removedItemIds: [first.id] });
    expect(host.result.current.page?.next_cursor).toBe("earliest");
    const rows = host.result.current.page?.events ?? [];
    expect(rows.map(({ id }) => id)).toEqual([
      older.id,
      first.id,
      sameText.id,
      ...(withTool ? [tool.id] : []),
      pending.id,
    ]);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(rows.length);
    expect(duplicateConversationBlocks(rows)).toBe(0);
    expect(rows[1]).toMatchObject({
      ...first,
      ...media,
      ...(order === "refresh with a concurrent sparse update" ? explicit : {}),
    });
    expect(rows[1]?.ephemeral).not.toBe(true);
    if (withTool) expect(rows[3]).toMatchObject({ tool_status: "completed" });
    expect(rows.at(-1)?.content).toBe(pending.content);
  });

  it("shows one accepted input when a bounded window replays its native address after an edit", async () => {
    const host = await fixture(false, "codex");
    const older = page("Earlier page", "old-page").events[0];
    const answered = {
      ...verifiedRow("previous-answer", "A", "previous", "A completed reply"),
      message_phase: "final_answer" as const,
    };
    const edit: ConversationEventPage["events"][number] = {
      id: "file-edit",
      kind: "tool-summary",
      turn_id: answered.turn_id,
      tool_name: "apply_patch",
      tool_status: "completed",
      tool: {
        kind: "edit",
        title: "synthetic.txt",
        content: [{ type: "diff", path: "synthetic.txt", change: "update", added: 1, removed: 0 }],
      },
      attachment_count: 0,
      truncated: false,
    };
    const input = {
      ...verifiedRow("event-input", "B", "current", "Activate this synthetic session"),
      kind: "user-message" as const,
      images: matrixImage,
    };
    const nativeInput = { ...input, id: "native-input", images: undefined };
    const pending = verifiedRow("pending", "C", "current", "Live reply still outside history");
    const events = vi.spyOn(host.client, "events");
    events.mockResolvedValueOnce({
      events: [edit, answered, input],
      next_cursor: "previous",
      warnings: [],
      block_source_scope: scope,
    });
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    events.mockResolvedValueOnce({
      events: [older],
      next_cursor: "earliest",
      warnings: [],
      block_source_scope: scope,
    });
    await act(async () => host.result.current.earlier());

    // Only the accepted request creates a native input. The same item reaches
    // the stream after its rollout row, and a bounded replay uses arrival order.
    host.emit(1, "item-upsert", nativeInput);
    host.emit(2, "item-upsert", pending);
    host.emit(3, "snapshot", {
      ...bounded,
      items: [pending, answered, nativeInput, edit],
      removedItemIds: [input.id],
    });
    const rows = host.result.current.page?.events ?? [];
    expect(rows.map(({ id }) => id)).toEqual([
      older.id,
      edit.id,
      answered.id,
      input.id,
      pending.id,
    ]);
    expect(duplicateConversationBlocks(rows)).toBe(0);
    expect(rows.filter(({ kind }) => kind === "user-message")).toEqual([
      { ...input, attachment_count: 1 },
    ]);
    expect(rows[1]).toMatchObject(edit);
    expect(rows[2]).toMatchObject(answered);
    expect(rows.at(-1)?.content).toBe(pending.content);
    expect(host.result.current.page?.next_cursor).toBe("earliest");
  });

  it.each(["complete baseline", "authoritative turn", "removed turn"])(
    "retires a verified row only on identity-level evidence (%s)",
    async (reason) => {
      const host = await fixture(false, "codex");
      const current = verifiedRow("event-current", "A", "main", "Discarded reply");
      const pending = verifiedRow("pending", "B", "next", "Unpersisted reply");
      const oldPage = verifiedRow("old-page", "C", "previous", "Older history");
      const items = [oldPage, pending];
      vi.spyOn(host.client, "events").mockResolvedValueOnce({
        events: [oldPage, { ...current, images: matrixImage }],
        next_cursor: "older",
        warnings: [],
        block_source_scope: scope,
      });
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", { ...bounded, blockSourceScope: scope, items: [] });
      host.emit(1, "item-upsert", pending);
      host.emit(2, "snapshot", {
        ...bounded,
        items,
        removedItemIds: [current.id, "unknown-id"],
      });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([
        oldPage.id,
        current.id,
        pending.id,
      ]);
      host.emit(3, "snapshot", {
        ...bounded,
        items,
        ...(reason === "complete baseline"
          ? { preserveItemsOutsideCoverage: false }
          : reason === "authoritative turn"
            ? { authoritativeTurnIds: ["main"] }
            : { removedTurnIds: ["main"] }),
      });
      expect(host.result.current.page?.events).toEqual(items);
      expect(host.result.current.page?.next_cursor).toBe("older");
    },
  );

  it.each(["reconciliation", "ordinary"] as const)(
    "rejects pending first history after reconnect from an unscoped %s snapshot",
    async (baseline) => {
      const host = await fixture(false, "codex");
      const old = verifiedRow("old-id", "A", "old-turn", "Old boot");
      const fresh = {
        ...verifiedRow("new-id", "B", "new-turn", "New boot"),
        block_identity: { ...old.block_identity, message: "B".repeat(22), scope: replacementScope },
      };
      const pending = deferred<ConversationEventPage>();
      const started = deferred<void>();
      const events = vi
        .spyOn(host.client, "events")
        .mockImplementationOnce(() => {
          started.resolve();
          return pending.promise;
        })
        .mockResolvedValue({ events: [fresh], warnings: [], block_source_scope: replacementScope });
      let opening!: Promise<void>;
      await act(async () => {
        opening = host.result.current.choose("first");
        await started.promise;
      });
      host.emit(0, "snapshot", {
        ...bounded,
        replaceItems: baseline === "ordinary",
        preserveItemsOutsideCoverage: false,
        items: [],
        ...(baseline === "reconciliation" && {
          live: { ...bounded.live, reconciliation: { phase: "reconciling" } },
        }),
      });
      host.disconnect("first");
      await act(async () => {
        host.emit(
          0,
          "snapshot",
          { ...bounded, items: [fresh], blockSourceScope: replacementScope },
          "first",
          "second-runtime",
        );
      });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([fresh.id]);
      await act(async () => {
        pending.resolve({
          events: [old],
          warnings: [],
          next_cursor: "old-cursor",
          block_source_scope: scope,
        });
        await opening;
      });
      expect(host.result.current.page?.events.map(({ id }) => id)).toEqual([fresh.id]);
      expect(host.result.current.page?.next_cursor).toBeUndefined();
      expect(events).toHaveBeenCalledTimes(2);
    },
  );

  it("retires loaded tool history after a new runtime first sends an unscoped snapshot", async () => {
    const host = await fixture(false, "codex");
    const old = verifiedRow("old-id", "A", "old-turn", "Old boot");
    const oldTool = {
      id: "old-tool",
      kind: "tool-summary" as const,
      turn_id: old.turn_id,
      tool_name: "apply_patch",
      tool_status: "completed" as const,
      attachment_count: 0,
      truncated: false,
    };
    const fresh = {
      ...verifiedRow("fresh-id", "B", "fresh-turn", "New boot"),
      block_identity: { ...old.block_identity, message: "B".repeat(22), scope: replacementScope },
    };
    const firstPage = {
      events: [old, oldTool],
      warnings: [],
      block_source_scope: scope,
      next_cursor: "old-cursor",
    };
    const latestPage = { events: [fresh], warnings: [], block_source_scope: replacementScope };
    const events = vi.spyOn(host.client, "events").mockResolvedValueOnce(firstPage);
    const shownIds = () => host.result.current.page?.events.map(({ id }) => id);
    await act(async () => host.result.current.choose("first"));
    host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
    expect(shownIds()).toEqual([old.id, oldTool.id]);

    const stale = deferred<ConversationEventPage>();
    const staleStarted = deferred<void>();
    const latest = deferred<ConversationEventPage>();
    const latestStarted = deferred<void>();
    const scoped = deferred<ConversationEventPage>();
    const scopedStarted = deferred<void>();
    events
      .mockImplementationOnce(() => {
        staleStarted.resolve();
        return stale.promise;
      })
      .mockImplementationOnce(() => {
        latestStarted.resolve();
        return latest.promise;
      })
      .mockImplementationOnce(() => {
        scopedStarted.resolve();
        return scoped.promise;
      });
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = host.result.current.refresh(false);
      await staleStarted.promise;
    });
    host.disconnect("first");
    await act(async () => {
      host.emit(
        0,
        "snapshot",
        {
          ...bounded,
          items: [],
          live: { ...bounded.live, reconciliation: { phase: "reconciling" } },
        },
        "first",
        "second-runtime",
      );
      await latestStarted.promise;
    });
    expect(shownIds()).toEqual([old.id, oldTool.id]);

    await act(async () => {
      stale.resolve({
        ...firstPage,
        events: [...firstPage.events, { ...oldTool, id: "stale-response" }],
        next_cursor: "stale-response-cursor",
      });
      await refreshing;
    });
    expect(shownIds()).toEqual([old.id, oldTool.id]);
    expect(host.result.current.page?.next_cursor).toBe("old-cursor");

    await act(async () => {
      host.emit(
        1,
        "snapshot",
        { ...bounded, items: [fresh], blockSourceScope: replacementScope },
        "first",
        "second-runtime",
      );
      latest.resolve(latestPage);
      await scopedStarted.promise;
      scoped.resolve(latestPage);
      await scoped.promise;
    });
    expect(events).toHaveBeenCalledTimes(4);
    expect(shownIds()).toEqual([fresh.id]);
    expect(host.result.current.page?.next_cursor).toBeUndefined();
  });

  it("keeps independent subscriber addresses and resets only a replaced source", async () => {
    const left = await fixture(false, "codex");
    const right = await fixture(false, "codex");
    const current = verifiedRow("event-first", "A", "main", "Read by both subscribers");
    const native = { ...current, id: "native-first" };
    const pending = verifiedRow("pending", "B", "next", "Still live");
    const oldPage = verifiedRow("old-page", "C", "previous", "Older history");
    const replacement = {
      ...current,
      content: "Different transcript",
      block_identity: { ...current.block_identity, scope: replacementScope },
    };
    const cards = [
      { host: left, initial: current, later: native },
      { host: right, initial: native, later: current },
    ];
    for (const { host, initial, later } of cards) {
      vi.spyOn(host.client, "events").mockResolvedValueOnce({
        events: [oldPage, { ...initial, images: matrixImage }],
        next_cursor: "older",
        warnings: [],
        block_source_scope: scope,
      });
      await act(async () => host.result.current.choose("first"));
      host.emit(0, "snapshot", { ...bounded, items: [], blockSourceScope: scope });
      host.emit(1, "item-upsert", pending);
      host.emit(2, "snapshot", {
        ...bounded,
        items: [later],
        removedItemIds: [initial.id],
      });
      expect(host.result.current.page?.events).toEqual([
        oldPage,
        { ...initial, images: matrixImage, attachment_count: 1 },
        pending,
      ]);
      expect(host.result.current.page?.next_cursor).toBe("older");
    }

    vi.mocked(left.client.events).mockResolvedValueOnce({
      events: [replacement],
      warnings: [],
      block_source_scope: replacementScope,
    });
    await act(async () => {
      left.emit(
        0,
        "snapshot",
        { ...bounded, items: [replacement], blockSourceScope: replacementScope },
        "first",
        "second-runtime",
      );
    });
    expect(left.result.current.page?.events).toEqual([replacement]);
    expect(left.result.current.page?.next_cursor).toBeUndefined();
    expect(right.result.current.page?.events.map(({ id }) => id)).toEqual([
      oldPage.id,
      native.id,
      pending.id,
    ]);
    expect(right.result.current.page?.next_cursor).toBe("older");
  });
});
