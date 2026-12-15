// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionStreamEvent } from "@agentkib/conversation-state";
import type { ConversationCatalogPatch, ConversationReadState, Live } from "@agentkib/web-client";
import type {
  DesktopConversationBridge,
  DesktopConversationResponse,
} from "@/core/conversation-bridge";
import {
  applyDesktopReadState,
  cachedConversationCatalog,
  refreshConversationCatalog,
  useConversationCatalog,
} from "./conversation-catalog";
import { desktopReadScope } from "./read-state-scope";

function catalog(id: string, readState?: ConversationReadState): DesktopConversationResponse {
  return {
    status: 200,
    body: {
      ...(readState ? { indexEnabled: true } : {}),
      workspaces: [],
      sessions: [
        {
          id,
          workspace_id: "workspace",
          agent: "codex",
          title: id,
          availability: "readable",
          archived: false,
          sidechain: false,
          ...(readState ? { readState } : {}),
        },
      ],
    },
  };
}

function snapshot(ids: string[], extra: Record<string, unknown> = {}): DesktopConversationResponse {
  return {
    status: 200,
    body: {
      workspaces: [],
      sessions: ids.map((id) => (catalog(id).body as { sessions: object[] }).sessions[0]),
      ...extra,
    },
  };
}

function catalogInvalidation(
  seq: number,
  payload: Extract<SessionStreamEvent<Live>, { type: "invalidate" }>["payload"] & {
    catalogPatch?: ConversationCatalogPatch;
  } = {
    domains: ["catalog"],
  },
): SessionStreamEvent<Live> {
  return {
    protocolVersion: 2,
    sessionId: "",
    subscriptionId: "catalog",
    runtimeBootId: "boot",
    epoch: "epoch",
    seq,
    cursor: `epoch:${seq}`,
    type: "invalidate",
    payload,
  };
}

async function advanceTime(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function fixture() {
  let receive = (_event: SessionStreamEvent<Live>) => {};
  let controlChanged = (_sessionId: string) => {};
  const bridge: DesktopConversationBridge = {
    request: vi.fn(async () => catalog("initial")),
    upload: vi.fn(async () => ({ status: 400, body: {} })),
    subscribe: vi.fn(async () => ({
      subscriptionId: "catalog",
      cursor: "epoch:0",
      events: [
        {
          protocolVersion: 2 as const,
          sessionId: "",
          subscriptionId: "catalog",
          runtimeBootId: "boot",
          epoch: "epoch",
          seq: 0,
          cursor: "epoch:0",
          type: "snapshot" as const,
          payload: {
            live: { sessionId: "", status: "idle", revision: 0, sendEnabled: false, approvals: [] },
          },
        },
      ],
    })),
    acknowledge: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
    onEvent: (listener) => {
      receive = listener;
      return () => {
        receive = () => {};
      };
    },
    onUnavailable: () => () => {},
    onControlChanged: (listener) => {
      controlChanged = listener;
      return () => {
        controlChanged = () => {};
      };
    },
  };
  window.desktopConversation = bridge;
  return {
    bridge,
    emit: (event: SessionStreamEvent<Live>) => receive(event),
    settled: () => controlChanged("session"),
  };
}

afterEach(() => {
  cleanup();
  delete window.desktopConversation;
  vi.useRealTimers();
});

describe("desktop conversation catalog", () => {
  it("only seeds history from a readable row on the current desktop bridge", async () => {
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValue(snapshot(["selected"], { indexEnabled: true }));
    renderHook(() => useConversationCatalog(true));
    await waitFor(() =>
      expect(cachedConversationCatalog("selected")).toMatchObject({
        indexEnabled: true,
        sessions: [{ id: "selected", availability: "readable" }],
      }),
    );
    expect(cachedConversationCatalog("missing")).toBeUndefined();
    const denied = { status: 403, body: { error: "permission_denied" } };
    vi.mocked(bridge.request).mockResolvedValue(denied);
    await act(async () => {
      await expect(refreshConversationCatalog()).rejects.toMatchObject({ status: 403 });
    });
    expect(cachedConversationCatalog("selected")).toBeUndefined();
    vi.mocked(bridge.request).mockResolvedValue(snapshot(["selected"], { indexEnabled: true }));
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(cachedConversationCatalog("selected")).toBeDefined();
    window.desktopConversation = { ...bridge };
    expect(cachedConversationCatalog("selected")).toBeUndefined();
  });

  it("shares an active directory refresh with a passive reader without issuing another read", async () => {
    const { bridge } = fixture();
    let finish!: (response: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const flight = refreshConversationCatalog();
    expect(refreshConversationCatalog({ joinPending: true })).toBe(flight);
    finish(snapshot(["selected"], { indexEnabled: true }));
    await expect(flight).resolves.toMatchObject([{ id: "selected" }]);
    expect(bridge.request).toHaveBeenCalledOnce();
  });

  it("applies a confirmed read immediately and discards a directory response started before it", async () => {
    const { bridge } = fixture();
    const unread: ConversationReadState = {
      source: "agentkib",
      freshness: "current",
      status: "unread",
      version: "before",
      firstUnread: { type: "threadStart" },
      latestResult: null,
    };
    const read: ConversationReadState = {
      ...unread,
      status: "read",
      firstUnread: null,
      version: "confirmed",
    };
    vi.mocked(bridge.request).mockResolvedValue(catalog("selected", unread));
    await refreshConversationCatalog();
    const scopeKey = desktopReadScope().key;
    const row = () => cachedConversationCatalog("selected")?.sessions[0];
    expect(row()?.readState).toEqual(unread);

    let settlePrior!: (response: DesktopConversationResponse) => void;
    let settleFresh!: (response: DesktopConversationResponse) => void;
    const freshRequested = new Promise<void>((started) => {
      vi.mocked(bridge.request)
        .mockImplementationOnce(() => new Promise((resolve) => (settlePrior = resolve)))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              settleFresh = resolve;
              started();
            }),
        );
    });
    const refresh = refreshConversationCatalog({ background: true });
    applyDesktopReadState(scopeKey + ":old", "selected", read, unread.version);
    expect(row()?.readState).toEqual(unread);
    applyDesktopReadState(scopeKey, "selected", read, unread.version);
    expect(row()?.readState).toEqual(read);
    settlePrior(catalog("selected", unread));
    await freshRequested;
    expect(row()?.readState).toEqual(read);
    settleFresh(catalog("selected", read));
    await expect(refresh).resolves.toMatchObject([{ id: "selected", readState: read }]);
    expect(row()?.readState).toEqual(read);
  });

  it("keeps another device's newer catalog state when a desktop acknowledgement arrives late", async () => {
    const { bridge } = fixture();
    const unread: ConversationReadState = {
      source: "agentkib",
      freshness: "current",
      status: "unread",
      version: "original",
      firstUnread: { type: "threadStart" },
      latestResult: null,
    };
    vi.mocked(bridge.request).mockResolvedValue(catalog("selected", unread));
    await refreshConversationCatalog();

    const row = () => cachedConversationCatalog("selected")?.sessions[0]?.readState;
    const scopeKey = desktopReadScope().key;
    const catalogVersionAtDispatch = row()?.version;
    expect(catalogVersionAtDispatch).toBe(unread.version);
    let settle!: (state: ConversationReadState) => void;
    const acknowledgement = new Promise<ConversationReadState>(
      (resolve) => (settle = resolve),
    ).then((state) => applyDesktopReadState(scopeKey, "selected", state, catalogVersionAtDispatch));

    const peer = { ...unread, version: "peer-marked-unread" };
    vi.mocked(bridge.request).mockResolvedValue(catalog("selected", peer));
    await refreshConversationCatalog();
    expect(row()).toEqual(peer);

    settle({ ...unread, status: "read", firstUnread: null, version: "old-ack" });
    await acknowledgement;
    expect(row()).toEqual(peer);
  });

  it("does not overwrite a row with version=null when manualVersion differs", async () => {
    const { bridge } = fixture();
    const newReaderUnread: ConversationReadState = {
      source: "agentkib",
      freshness: "current",
      status: "unread",
      version: null,
      manualVersion: "new-reader-v1",
      canAcknowledge: false,
      firstUnread: { type: "threadStart" },
      latestResult: null,
    };
    vi.mocked(bridge.request).mockResolvedValue(catalog("selected", newReaderUnread));
    await refreshConversationCatalog();

    const scopeKey = desktopReadScope().key;
    const oldReceipt: ConversationReadState = {
      ...newReaderUnread,
      status: "read",
      firstUnread: null,
      manualVersion: "old-reader-v2",
    };
    applyDesktopReadState(scopeKey, "selected", oldReceipt, null, "old-reader-v1");
    expect(cachedConversationCatalog("selected")?.sessions[0]?.readState).toEqual(newReaderUnread);
  });

  it("keeps the catalog's verified global CLI floor alongside its controlled rows", async () => {
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValue({
      ...catalog("initial"),
      body: {
        ...(catalog("initial").body as object),
        codexRuntimeReason: "codex-cli-version-too-old",
      },
    });
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() =>
      expect(view.result.current.codexRuntimeReason).toBe("codex-cli-version-too-old"),
    );
  });

  it("silently retries bounded read contention without replacing the loaded catalog", async () => {
    const { bridge } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("initial"));
    vi.mocked(bridge.request)
      .mockResolvedValueOnce({ status: 409, body: { error: "operation_busy" } })
      .mockResolvedValueOnce(catalog("recovered"));
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.error).toBeUndefined();
    expect(view.result.current.sessions[0]?.id).toBe("recovered");
  });

  it.each(["catalog_read_timeout", "outcome_unknown"])(
    "retains the directory and applies stream patches while backing off 504 %s",
    async (code) => {
      const { bridge, emit } = fixture();
      const workspaces = [{ id: "workspace", name: "Synthetic workspace" }];
      const initial = snapshot(["initial", "another"], { workspaces, indexEnabled: true });
      vi.mocked(bridge.request).mockResolvedValue(initial);
      const errors: unknown[] = [];
      const view = renderHook(() => {
        const value = useConversationCatalog(true);
        errors.push(value.error);
        return value;
      });
      await act(async () => {
        await refreshConversationCatalog({ joinPending: true });
      });
      expect(view.result.current.ready).toBe(true);
      vi.useFakeTimers();
      const reads = vi.mocked(bridge.request).mock.calls.length;
      vi.mocked(bridge.request)
        .mockResolvedValueOnce({ status: 504, body: { error: code } })
        .mockResolvedValueOnce({ status: 504, body: { error: code } })
        .mockResolvedValueOnce(initial);
      act(() => emit(catalogInvalidation(1)));
      await advanceTime(40);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
      act(() => {
        emit(catalogInvalidation(2));
        emit(
          catalogInvalidation(3, {
            domains: ["catalog"],
            catalogPatch: {
              updates: [
                {
                  sessionId: "initial",
                  workspaceId: "workspace",
                  continuation: { status: "running" },
                },
              ],
            },
          }),
        );
      });
      expect(view.result.current.sessions).toHaveLength(2);
      expect(view.result.current.sessions.find(({ id }) => id === "initial")).toMatchObject({
        continuation: { status: "running" },
      });
      await act(async () => {
        await refreshConversationCatalog({ respectBackoff: true });
      });
      await advanceTime(1_999);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
      await advanceTime(1);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 2);
      await advanceTime(3_999);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 2);
      expect(view.result.current.sessions).toHaveLength(2);
      await advanceTime(1);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 3);
      expect(view.result.current.ready).toBe(true);
      expect(view.result.current.sessions).toHaveLength(2);
      expect(errors.filter(Boolean)).toEqual([]);
    },
  );

  it("reports persistent failure at 60 seconds, caps backoff at 30 seconds, and allows immediate retry", async () => {
    const { bridge, emit } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await act(async () => {
      await refreshConversationCatalog({ joinPending: true });
    });
    expect(view.result.current.ready).toBe(true);
    vi.useFakeTimers();
    const reads = vi.mocked(bridge.request).mock.calls.length;
    const timeout = {
      status: 504,
      body: { error: "catalog_read_timeout" },
    };
    vi.mocked(bridge.request).mockResolvedValue(timeout);
    act(() => emit(catalogInvalidation(1)));
    await advanceTime(40);
    let finish!: (response: DesktopConversationResponse) => void;
    let retries = 0;
    for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
      await advanceTime(delay - 1);
      expect(view.result.current.error).toBeUndefined();
      expect(view.result.current.sessions[0]?.id).toBe("initial");
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1 + retries);
      if (delay === 30_000)
        vi.mocked(bridge.request).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      await advanceTime(1);
      retries++;
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1 + retries);
    }
    expect(view.result.current.error).toMatchObject({ code: "catalog_read_timeout" });
    expect(view.result.current.usable).toBe(true);
    expect(view.result.current.refreshing).toBe(true);
    await act(async () => finish(timeout));
    await advanceTime(29_999);
    expect(bridge.request).toHaveBeenCalledTimes(reads + 6);
    await advanceTime(1);
    expect(bridge.request).toHaveBeenCalledTimes(reads + 7);
    vi.mocked(bridge.request).mockResolvedValueOnce(catalog("manual-recovery"));
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(bridge.request).toHaveBeenCalledTimes(reads + 8);
    expect(view.result.current.sessions[0]?.id).toBe("manual-recovery");
    expect(view.result.current.ready).toBe(true);
    expect(view.result.current.error).toBeUndefined();
    await advanceTime(60_000);
    expect(bridge.request).toHaveBeenCalledTimes(reads + 8);
  });

  it("reports the first failure with no usable directory and still backs off automatic recovery", async () => {
    vi.useFakeTimers();
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValueOnce({
      status: 504,
      body: { error: "catalog_read_timeout" },
    });
    const view = renderHook(() => useConversationCatalog(true));
    await act(async () => {
      await expect(refreshConversationCatalog({ joinPending: true })).rejects.toMatchObject({
        status: 504,
      });
    });
    expect(bridge.request).toHaveBeenCalledTimes(1);
    expect(view.result.current.sessions).toHaveLength(0);
    expect(view.result.current.usable).toBe(false);
    expect(view.result.current.error).toMatchObject({ code: "catalog_read_timeout" });
    await advanceTime(1_999);
    expect(bridge.request).toHaveBeenCalledTimes(1);
    await advanceTime(1);
    expect(bridge.request).toHaveBeenCalledTimes(2);
    expect(view.result.current.ready).toBe(true);
    expect(view.result.current.error).toBeUndefined();
  });

  it("does not automatically retry a directory that exceeds the read limit", async () => {
    vi.useFakeTimers();
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValueOnce({
      status: 413,
      body: { error: "response_too_large" },
    });
    const view = renderHook(() => useConversationCatalog(true));
    await act(async () => {
      await expect(refreshConversationCatalog({ joinPending: true })).rejects.toMatchObject({
        status: 413,
      });
    });
    expect(view.result.current.error).toMatchObject({ status: 413 });
    await advanceTime(60_000);
    expect(bridge.request).toHaveBeenCalledTimes(1);
  });

  it("clears the failure deadline and pending retry when the runtime boot changes", async () => {
    const { bridge, emit } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await act(async () => {
      await refreshConversationCatalog({ joinPending: true });
    });
    expect(view.result.current.ready).toBe(true);
    const baseline = await bridge.subscribe("", undefined);
    vi.useFakeTimers();
    const reads = vi.mocked(bridge.request).mock.calls.length;
    vi.mocked(bridge.request)
      .mockResolvedValueOnce({ status: 504, body: { error: "catalog_read_timeout" } })
      .mockResolvedValue(catalog("new-runtime"));
    act(() => emit(catalogInvalidation(1)));
    await advanceTime(40);
    expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    const next = {
      ...baseline.events[0],
      runtimeBootId: "new-boot",
      epoch: "new-epoch",
      cursor: "new-epoch:0",
    };
    vi.mocked(bridge.subscribe).mockResolvedValue({
      ...baseline,
      cursor: "new-epoch:0",
      events: [next],
    });
    await act(async () => emit(next));
    expect(view.result.current.sessions).toEqual([]);
    await advanceTime(40);
    expect(view.result.current.sessions[0]?.id).toBe("new-runtime");
    await advanceTime(60_000);
    expect(view.result.current.error).toBeUndefined();
    expect(bridge.request).toHaveBeenCalledTimes(reads + 2);
  });

  it("stops after three busy reads and retains the previous rows", async () => {
    const { bridge } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("initial"));
    const reads = vi.mocked(bridge.request).mock.calls.length;
    vi.mocked(bridge.request).mockResolvedValue({ status: 409, body: { error: "operation_busy" } });
    await act(async () => {
      await expect(refreshConversationCatalog()).rejects.toMatchObject({ code: "operation_busy" });
    });
    expect(bridge.request).toHaveBeenCalledTimes(reads + 3);
    expect(view.result.current.sessions[0]?.id).toBe("initial");
    expect(view.result.current.ready).toBe(false);
    expect(view.result.current.usable).toBe(true);
    expect(view.result.current.error).toBeUndefined();
  });
  it.each(["control", "catalog"] as const)(
    "waits for %s settlement after exhausted contention without pretending the initial catalog is ready",
    async (source) => {
      const { bridge, settled, emit } = fixture();
      vi.mocked(bridge.request).mockResolvedValue({
        status: 409,
        body: { error: "operation_busy" },
      });
      const view = renderHook(() => useConversationCatalog(true));
      await act(async () => {
        await expect(refreshConversationCatalog()).rejects.toMatchObject({
          code: "operation_busy",
        });
      });
      const reads = vi.mocked(bridge.request).mock.calls.length;
      expect(view.result.current.ready).toBe(false);
      expect(view.result.current.error).toBeUndefined();
      expect(view.result.current.sessions).toEqual([]);
      await act(async () => {});
      expect(bridge.request).toHaveBeenCalledTimes(reads);
      vi.mocked(bridge.request).mockResolvedValue(catalog("settled"));
      act(() => {
        if (source === "control") settled();
        else
          emit({
            protocolVersion: 2,
            sessionId: "",
            subscriptionId: "catalog",
            runtimeBootId: "boot",
            epoch: "epoch",
            seq: 1,
            cursor: "epoch:1",
            type: "invalidate",
            payload: { domains: ["catalog"] },
          });
      });
      await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("settled"));
      expect(view.result.current.ready).toBe(true);
      expect(view.result.current.error).toBeUndefined();
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
      act(() => settled());
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    },
  );

  it("does not lose settlement delivered before the final busy response", async () => {
    const { bridge, settled } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("initial"));
    const reads = vi.mocked(bridge.request).mock.calls.length;
    let reject!: (error: Error) => void;
    vi.mocked(bridge.request)
      .mockResolvedValueOnce({ status: 409, body: { error: "operation_busy" } })
      .mockResolvedValueOnce({ status: 409, body: { error: "operation_busy" } })
      .mockReturnValueOnce(new Promise((_resolve, fail) => (reject = fail)))
      .mockResolvedValue(catalog("settled-before-response"));
    const refresh = refreshConversationCatalog();
    void refresh.catch(() => {});
    await waitFor(() => expect(bridge.request).toHaveBeenCalledTimes(reads + 3));
    await act(async () => {
      settled();
      reject(new Error("operation_busy"));
      await refresh;
    });
    expect(view.result.current.sessions[0]?.id).toBe("settled-before-response");
    expect(view.result.current.error).toBeUndefined();
  });

  it("keeps a real catalog failure visible when a later read only encounters contention", async () => {
    const { bridge } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("initial"));
    vi.mocked(bridge.request).mockResolvedValueOnce({
      status: 413,
      body: { error: "response_too_large" },
    });
    await act(async () => {
      await expect(refreshConversationCatalog()).rejects.toMatchObject({ status: 413 });
    });
    const failure = view.result.current.error;
    expect(failure).toMatchObject({ status: 413 });
    vi.mocked(bridge.request).mockResolvedValue({ status: 409, body: { error: "operation_busy" } });
    await act(async () => {
      await expect(refreshConversationCatalog()).rejects.toMatchObject({ code: "operation_busy" });
    });
    expect(view.result.current.error).toBe(failure);
    expect(view.result.current.sessions[0]?.id).toBe("initial");
  });
  it("shares one observation across consumers and keeps it alive when another consumer is disabled", async () => {
    const { bridge, emit } = fixture();
    const first = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(first.result.current.sessions[0]?.id).toBe("initial"));
    const second = renderHook(({ enabled }) => useConversationCatalog(enabled), {
      initialProps: { enabled: true },
    });
    const disabled = renderHook(() => useConversationCatalog(false));
    await waitFor(() => expect(second.result.current.sessions[0]?.id).toBe("initial"));
    expect(bridge.subscribe).toHaveBeenCalledTimes(1);
    expect(disabled.result.current.sessions).toEqual([]);
    first.unmount();
    expect(bridge.unsubscribe).not.toHaveBeenCalled();
    vi.mocked(bridge.request).mockResolvedValue(catalog("updated"));
    act(() =>
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload: { domains: ["catalog"] },
      }),
    );
    await waitFor(() => expect(second.result.current.sessions[0]?.id).toBe("updated"));
    second.rerender({ enabled: false });
    expect(bridge.unsubscribe).toHaveBeenCalledTimes(1);
    second.rerender({ enabled: true });
    await waitFor(() => expect(bridge.subscribe).toHaveBeenCalledTimes(2));
    disabled.unmount();
    expect(second.result.current.sessions[0]?.id).toBe("updated");
  });

  it("normalizes Claude's verified history alias for desktop links and continuation", async () => {
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValue({
      status: 200,
      body: {
        sessions: [
          {
            id: "managed-claude",
            indexedSessionId: "indexed-claude",
            workspace_id: "workspace",
            agent: "claude-code",
            availability: "readable",
            archived: false,
            sidechain: false,
          },
        ],
      },
    });
    expect(await refreshConversationCatalog()).toEqual([
      expect.objectContaining({
        id: "managed-claude",
        indexedSessionIds: ["indexed-claude"],
      }),
    ]);
  });

  it("keeps transport errors visible across successful reads until the stream recovers", async () => {
    const { bridge } = fixture();
    const disconnected = new Error("runtime_unavailable");
    vi.mocked(bridge.subscribe).mockRejectedValueOnce(disconnected);
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.error).toBe(disconnected));
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.error).toBe(disconnected);
    await waitFor(() => expect(view.result.current.error).toBeUndefined());
    expect(bridge.subscribe).toHaveBeenCalledTimes(2);
  });

  it("reports exhausted recovery and reconnects on explicit refresh without remounting", async () => {
    const { bridge, emit } = fixture();
    const successful = await bridge.subscribe("", undefined);
    vi.mocked(bridge.subscribe)
      .mockClear()
      .mockResolvedValue({
        ...successful,
        events: [
          { ...successful.events[0], type: "resync-required", payload: { reason: "overflow" } },
        ],
      });
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.error).toBeInstanceOf(Error));
    expect(bridge.subscribe).toHaveBeenCalledTimes(4);
    expect(view.result.current.sessions[0]?.id).toBe("initial");
    expect(bridge.unsubscribe).toHaveBeenCalledTimes(4);

    // The fetch succeeds before the new baseline. It must not hide the broken stream.
    let baseline!: (value: typeof successful) => void;
    vi.mocked(bridge.subscribe).mockReturnValueOnce(new Promise((done) => (baseline = done)));
    vi.mocked(bridge.request).mockResolvedValue(catalog("refreshed"));
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(bridge.subscribe).toHaveBeenCalledTimes(5);
    expect(view.result.current.sessions[0]?.id).toBe("refreshed");
    expect(view.result.current.error).toBeInstanceOf(Error);
    await act(async () => baseline(successful));
    await waitFor(() => expect(view.result.current.error).toBeUndefined());

    vi.mocked(bridge.request).mockResolvedValue(catalog("live-again"));
    act(() =>
      emit({
        ...successful.events[0],
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload: { domains: ["catalog"] },
      }),
    );
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("live-again"));
    view.unmount();
    await refreshConversationCatalog();
    expect(bridge.subscribe).toHaveBeenCalledTimes(5);
  });

  it("subscribes to catalog invalidations even with no open live conversation", async () => {
    const { bridge, emit } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("initial"));
    expect(bridge.subscribe).toHaveBeenCalledWith("", undefined);
    vi.mocked(bridge.request).mockResolvedValue(catalog("created"));
    act(() =>
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload: { domains: ["catalog"] },
      }),
    );
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("created"));
    view.unmount();
    expect(bridge.unsubscribe).toHaveBeenCalledWith("catalog");
  });

  it("applies pushed fields only to matching rows, including during a slower full read", async () => {
    const { bridge, emit } = fixture();
    const initial = snapshot(["first", "second"], { indexEnabled: true });
    vi.mocked(bridge.request).mockResolvedValue(initial);
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    const unchanged = view.result.current.sessions[1];
    const reads = vi.mocked(bridge.request).mock.calls.length;
    let finish!: (response: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockReturnValueOnce(new Promise((done) => (finish = done)));
    let refresh!: Promise<unknown>;
    act(() => {
      refresh = refreshConversationCatalog();
    });
    const patch = (seq: number, values: object) => ({
      protocolVersion: 2 as const,
      sessionId: "",
      subscriptionId: "catalog",
      runtimeBootId: "boot",
      epoch: "epoch",
      seq,
      cursor: `epoch:${seq}`,
      type: "invalidate" as const,
      payload: {
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            { sessionId: "first", workspaceId: "workspace", ...values },
            { sessionId: "second", workspaceId: "elsewhere", ...values },
          ],
        },
      },
    });
    act(() => {
      emit(patch(1, { continuation: { status: "running" } }));
      emit(patch(2, { updatedAt: "2026-11-27T00:01:00Z" }));
    });
    const expectRows = () => {
      expect(view.result.current.sessions[0]).toMatchObject({
        id: "first",
        continuation: { status: "running" },
        updated_at: "2026-11-27T00:01:00Z",
      });
      expect(view.result.current.sessions[1]).toBe(unchanged);
      expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    };
    expectRows();
    await act(async () => {
      finish(initial);
      await refresh;
    });
    expectRows();
  });

  it.each(["continuous", "recreated", "reclassified"])(
    "replays activity against a slow desktop snapshot only for a continuous identity (%s)",
    async (change) => {
      const { bridge, emit } = fixture();
      const early = "2026-12-14T01:00:00Z";
      const late = "2026-12-14T09:00:00Z";
      const scope = { sessionId: "s", workspaceId: "workspace", auxiliary: false };
      const row = {
        id: "s",
        workspace_id: "workspace",
        title: "Current",
        agent: "codex" as const,
        availability: "readable" as const,
        archived: false,
        sidechain: false,
        updated_at: early,
      };
      const response = (record: typeof row) =>
        snapshot([], { workspaces: [{ id: "workspace" }], sessions: [record], indexEnabled: true });
      const original = {
        ...row,
        title: "Original",
        origin: change === "reclassified" ? "auxiliary" : "interactive",
        updated_at: change === "recreated" ? late : early,
      };
      vi.mocked(bridge.request).mockResolvedValue(response(original));
      const view = renderHook(() => useConversationCatalog(true));
      await act(async () => {
        await refreshConversationCatalog({ joinPending: true });
      });
      let finish!: (response: DesktopConversationResponse) => void;
      vi.mocked(bridge.request).mockReturnValueOnce(new Promise((done) => (finish = done)));
      let read!: Promise<unknown>;
      act(() => {
        read = refreshConversationCatalog();
      });
      const publish = (seq: number, update: ConversationCatalogPatch["updates"][number]) =>
        act(() =>
          emit(
            catalogInvalidation(seq, {
              domains: ["catalog"],
              catalogPatch: { updates: [update] },
            }),
          ),
        );
      if (change === "recreated") {
        publish(1, { ...scope, removed: true });
        expect(view.result.current.sessions).toEqual([]);
        publish(2, { ...scope, row });
        expect(view.result.current.sessions[0]).toMatchObject(row);
      } else {
        publish(1, { ...scope, auxiliary: change === "reclassified", updatedAt: late });
        expect(view.result.current.sessions[0]?.updated_at).toBe(late);
      }
      await act(async () => {
        finish(response(change === "recreated" ? original : row));
        await read;
      });
      const expected = { ...row, updated_at: change === "continuous" ? late : early };
      expect(view.result.current.sessions[0]).toMatchObject(expected);
      vi.mocked(bridge.request).mockResolvedValue(response(row));
      await act(async () => {
        await refreshConversationCatalog();
      });
      expect(view.result.current.sessions[0]).toMatchObject(expected);
    },
  );

  it("keeps scoped upserts and tombstones across an older partial snapshot", async () => {
    const { bridge, emit } = fixture();
    const workspaces = [{ id: "workspace", name: "Workspace", path: "/workspace" }];
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot(["old"], { workspaces, indexEnabled: true }),
    );
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    let finish!: (response: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockReturnValueOnce(new Promise((done) => (finish = done)));
    let refresh!: Promise<unknown>;
    act(() => {
      refresh = refreshConversationCatalog();
    });
    const newRow = (sessionId: string, workspaceId: string) => ({
      sessionId,
      workspaceId,
      auxiliary: false,
      row: {
        id: sessionId,
        workspace_id: workspaceId,
        agent: "codex",
        title: sessionId,
        availability: "readable",
        archived: false,
        sidechain: false,
      },
    });
    const payload = {
      domains: ["catalog"],
      catalogPatch: {
        updates: [
          { sessionId: "old", workspaceId: "workspace", auxiliary: false, removed: true },
          newRow("added", "workspace"),
          newRow("outside", "unregistered"),
        ],
      },
    };
    act(() =>
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload,
      }),
    );
    const sessions = () => view.result.current.sessions.map(({ id }) => id);
    expect(sessions()).toEqual(["added"]);
    await act(async () => {
      finish(
        snapshot(["old"], {
          workspaces,
          indexEnabled: true,
          complete: false,
          incompleteSources: [{ workspaceId: "workspace", agent: "codex" }],
        }),
      );
      await refresh;
    });
    expect(sessions()).toEqual(["added"]);
    expect(bridge.request).toHaveBeenCalledTimes(2);
  });

  it("coalesces sustained broad invalidations without overlapping a catalog read", async () => {
    const { bridge, emit } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    vi.useFakeTimers();
    const reads = vi.mocked(bridge.request).mock.calls.length;
    let finish!: (response: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockReturnValueOnce(new Promise((done) => (finish = done)));
    const invalidate = (seq: number) =>
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq,
        cursor: `epoch:${seq}`,
        type: "invalidate",
        payload: { domains: ["catalog"] },
      });
    act(() => invalidate(1));
    await act(async () => vi.advanceTimersByTimeAsync(40));
    expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    act(() => {
      for (let seq = 2; seq <= 20; seq++) invalidate(seq);
    });
    await act(async () => finish(catalog("accepted")));
    expect(view.result.current.sessions[0]?.id).toBe("accepted");
    expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    await act(async () => vi.advanceTimersByTimeAsync(2_999));
    expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(bridge.request).toHaveBeenCalledTimes(reads + 2);
  });

  it("does not lose a mutation refresh that arrives during an older catalog request", async () => {
    const { bridge } = fixture();
    let resolve!: (response: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    vi.mocked(bridge.request).mockResolvedValue(catalog("after-fork"));
    const old = refreshConversationCatalog();
    const afterFork = refreshConversationCatalog();
    resolve(catalog("before-fork"));
    expect((await afterFork)[0].id).toBe("after-fork");
    expect((await old)[0].id).toBe("after-fork");
    expect(bridge.request).toHaveBeenCalledTimes(2);
  });

  it("allows later independent gaps after successful baseline recovery", async () => {
    const { bridge, emit } = fixture();
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(bridge.subscribe).toHaveBeenCalledTimes(1));
    for (let attempt = 1; attempt <= 5; attempt++) {
      await act(async () => {
        emit({
          protocolVersion: 2,
          sessionId: "",
          subscriptionId: "catalog",
          runtimeBootId: "boot",
          epoch: "epoch",
          seq: 2,
          cursor: "epoch:2",
          type: "invalidate",
          payload: { domains: ["catalog"] },
        });
      });
      await waitFor(() => expect(bridge.subscribe).toHaveBeenCalledTimes(attempt + 1));
    }
    vi.mocked(bridge.request).mockResolvedValue(catalog("recovered"));
    await act(async () => {
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload: { domains: ["catalog"] },
      });
    });
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("recovered"));
  });

  it("shows the same cached objects immediately on re-entry and retains them after read failure", async () => {
    const { bridge } = fixture();
    const first = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    const rows = first.result.current.sessions;
    first.unmount();
    let reject!: (error: Error) => void;
    vi.mocked(bridge.request).mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const second = renderHook(() => useConversationCatalog(true, true));
    expect(second.result.current.sessions).toBe(rows);
    expect(second.result.current.usable).toBe(true);
    expect(second.result.current.ready).toBe(false);
    await act(async () => reject(new Error("storage unavailable")));
    expect(second.result.current.error).toBeUndefined();
    expect(second.result.current.refreshing).toBe(false);
    expect(second.result.current.sessions).toBe(rows);
    expect(second.result.current.usable).toBe(true);
    expect(second.result.current.ready).toBe(false);
  });

  it("retains only incomplete sources and accepts a later authoritative empty snapshot", async () => {
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot(["old-codex"], {
        sessions: [
          ...(snapshot(["old-codex"]).body as { sessions: object[] }).sessions,
          {
            ...(catalog("old-claude").body as { sessions: object[] }).sessions[0],
            agent: "claude-code",
          },
        ],
        complete: true,
      }),
    );
    const view = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    const oldCodex = view.result.current.sessions.find(({ id }) => id === "old-codex");
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot([], {
        sessions: [
          {
            ...(catalog("new-claude").body as { sessions: object[] }).sessions[0],
            agent: "claude-code",
          },
        ],
        complete: false,
        incompleteSources: [{ workspaceId: "workspace", agent: "codex" }],
      }),
    );
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.sessions.map(({ id }) => id)).toEqual(["new-claude", "old-codex"]);
    expect(view.result.current.sessions[1]).toBe(oldCodex);
    expect(view.result.current).toMatchObject({ usable: true, ready: true, complete: false });
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot([], { complete: false, incompleteSources: [] }),
    );
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.sessions).toHaveLength(2);
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot([], { complete: true, incompleteSources: [] }),
    );
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.sessions).toEqual([]);
    expect(view.result.current).toMatchObject({ usable: true, ready: true, complete: true });
  });

  it("does not treat an initial partial empty response as a trusted empty directory", async () => {
    const { bridge } = fixture();
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot([], {
        complete: false,
        incompleteSources: [{ workspaceId: "workspace", agent: "codex", progressOnly: true }],
      }),
    );
    const view = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(view.result.current.refreshing).toBe(false));
    expect(view.result.current).toMatchObject({ sessions: [], usable: false, ready: false });
  });

  it("clears partial metadata on a settlement invalidation with the same directory rows", async () => {
    const { bridge, emit } = fixture();
    vi.mocked(bridge.request).mockResolvedValue(
      snapshot(["existing"], {
        complete: false,
        incompleteSources: [{ workspaceId: "workspace", agent: "codex", progressOnly: true }],
      }),
    );
    const view = renderHook(() => useConversationCatalog(true));
    await waitFor(() => expect(view.result.current.progressOnly).toBe(true));
    const rows = view.result.current.sessions;
    vi.useFakeTimers();
    vi.mocked(bridge.request).mockResolvedValue(snapshot(["existing"], { complete: true }));
    act(() => emit(catalogInvalidation(1)));
    await advanceTime(3_000);
    expect(view.result.current).toMatchObject({ complete: true, progressOnly: false });
    expect(view.result.current.sessions).toBe(rows);
  });

  it("keeps record identity across reorder and coalesces a burst of directory invalidations", async () => {
    const { bridge, emit } = fixture();
    vi.mocked(bridge.request).mockResolvedValue(snapshot(["a", "b"]));
    const view = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    const [a, b] = view.result.current.sessions;
    const original = view.result.current.sessions;
    await act(async () => {
      await refreshConversationCatalog();
    });
    expect(view.result.current.sessions).toBe(original);
    const reads = vi.mocked(bridge.request).mock.calls.length;
    vi.mocked(bridge.request).mockResolvedValue(snapshot(["b", "a"]));
    act(() => {
      for (let seq = 1; seq <= 8; seq++)
        emit({
          protocolVersion: 2,
          sessionId: "",
          subscriptionId: "catalog",
          runtimeBootId: "boot",
          epoch: "epoch",
          seq,
          cursor: `epoch:${seq}`,
          type: "invalidate",
          payload: { domains: ["catalog"] },
        });
    });
    expect(bridge.request).toHaveBeenCalledTimes(reads);
    await waitFor(() => expect(view.result.current.sessions[0]?.id).toBe("b"));
    expect(bridge.request).toHaveBeenCalledTimes(reads + 1);
    expect(view.result.current.sessions).toEqual([b, a]);
    expect(view.result.current.sessions[0]).toBe(b);
    expect(view.result.current.sessions[1]).toBe(a);
  });

  it("retries stale catalog reads without clearing usable rows or surfacing a storage error", async () => {
    const { bridge } = fixture();
    const view = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    const previous = view.result.current.sessions;
    vi.mocked(bridge.request)
      .mockResolvedValueOnce({ status: 409, body: { error: "catalog_stale" } })
      .mockResolvedValueOnce(catalog("fresh"));
    let read!: Promise<unknown>;
    act(() => {
      read = refreshConversationCatalog();
    });
    expect(view.result.current.sessions).toBe(previous);
    await act(async () => {
      await read;
    });
    expect(view.result.current.sessions[0]?.id).toBe("fresh");
    expect(view.result.current.error).toBeUndefined();
  });

  it.each([401, 403])(
    "clears cached directory authority after a %s access rejection",
    async (status) => {
      const { bridge } = fixture();
      const view = renderHook(() => useConversationCatalog(true, true));
      await waitFor(() => expect(view.result.current.ready).toBe(true));
      vi.useFakeTimers();
      vi.mocked(bridge.request).mockResolvedValueOnce({
        status: 504,
        body: { error: "catalog_read_timeout" },
      });
      await act(async () => {
        await expect(refreshConversationCatalog()).rejects.toMatchObject({ status: 504 });
      });
      vi.mocked(bridge.request).mockResolvedValue({ status, body: { error: "forbidden" } });
      await act(async () => {
        await expect(refreshConversationCatalog()).rejects.toMatchObject({ status });
      });
      expect(view.result.current).toMatchObject({
        sessions: [],
        usable: false,
        ready: false,
        accessDenied: true,
      });
      const deniedReads = vi.mocked(bridge.request).mock.calls.length;
      await advanceTime(60_000);
      expect(bridge.request).toHaveBeenCalledTimes(deniedReads);
      vi.mocked(bridge.request).mockResolvedValue(catalog("authorized-again"));
      await act(async () => {
        await refreshConversationCatalog();
      });
      expect(view.result.current.accessDenied).toBe(false);
      expect(view.result.current.sessions[0]?.id).toBe("authorized-again");
    },
  );

  it("never commits a complete empty response invalidated while the read was running", async () => {
    const { bridge, emit } = fixture();
    const frames: string[][] = [];
    const view = renderHook(() => {
      const catalog = useConversationCatalog(true, true);
      frames.push(catalog.sessions.map(({ id }) => id));
      return catalog;
    });
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    frames.length = 0;
    let oldReply!: (value: DesktopConversationResponse) => void;
    let newReply!: (value: DesktopConversationResponse) => void;
    vi.mocked(bridge.request)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            oldReply = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            newReply = resolve;
          }),
      );
    let refresh!: Promise<unknown>;
    act(() => {
      refresh = refreshConversationCatalog();
    });
    act(() =>
      emit({
        protocolVersion: 2,
        sessionId: "",
        subscriptionId: "catalog",
        runtimeBootId: "boot",
        epoch: "epoch",
        seq: 1,
        cursor: "epoch:1",
        type: "invalidate",
        payload: { domains: ["catalog"] },
      }),
    );
    await act(async () => oldReply(snapshot([], { complete: true })));
    await waitFor(() => expect(newReply).toBeTypeOf("function"));
    expect(frames.every((rows) => rows.includes("initial"))).toBe(true);
    expect(view.result.current.sessions[0]?.id).toBe("initial");
    await act(async () => {
      newReply(snapshot(["initial", "new"]));
      await refresh;
    });
    expect(view.result.current.sessions.map(({ id }) => id)).toEqual(["initial", "new"]);
  });

  it("discards old-boot rows before merging a new partial snapshot and fences the old read", async () => {
    const { bridge, emit } = fixture();
    const baseline = await bridge.subscribe("", undefined);
    const view = renderHook(() => useConversationCatalog(true, true));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    let finish!: (value: DesktopConversationResponse) => void;
    vi.mocked(bridge.request)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(
        snapshot([], {
          complete: false,
          incompleteSources: [{ workspaceId: "workspace", agent: "codex" }],
        }),
      );
    let old!: Promise<unknown>;
    act(() => {
      old = refreshConversationCatalog();
    });
    const next = {
      ...baseline.events[0],
      runtimeBootId: "new-boot",
      epoch: "new-epoch",
      cursor: "new-epoch:0",
    };
    vi.mocked(bridge.subscribe).mockResolvedValue({
      ...baseline,
      cursor: "new-epoch:0",
      events: [next],
    });
    act(() => emit(next));
    expect(view.result.current.sessions).toEqual([]);
    expect(view.result.current.usable).toBe(false);
    await act(async () => {
      finish(catalog("obsolete"));
      await old;
    });
    await waitFor(() => expect(view.result.current.refreshing).toBe(false));
    expect(view.result.current.sessions).toEqual([]);
    expect(view.result.current.usable).toBe(false);
  });
});

it("clears account read cursors immediately and refuses an old catalog after switching account", async () => {
  const originalApi = window.agentkibDesktop;
  const profile = (id: string) => ({
    phase: "signed-in" as const,
    secureStorage: true,
    account: {
      id,
      username: id,
      status: "active",
      deviceLimit: 3,
      deviceCount: 1,
      totpEnabled: false,
    },
  });
  let status = profile("account-a");
  let receive!: (
    value: ReturnType<typeof profile> | { phase: "signing-in"; secureStorage: boolean },
  ) => void;
  Object.defineProperty(window, "agentkibDesktop", {
    configurable: true,
    value: {
      ...originalApi,
      account: {
        request: async () => status,
        onStatus: (listener: typeof receive) => {
          receive = listener;
          return () => {};
        },
      },
    },
  });
  const { bridge } = fixture();
  const response = (version: string): DesktopConversationResponse => ({
    status: 200,
    body: {
      workspaces: [],
      sessions: [
        {
          id: "s",
          workspace_id: "w",
          agent: "codex",
          title: version,
          updated_at: version.startsWith("account-a")
            ? "2026-12-14T09:00:00Z"
            : "2026-12-14T01:00:00Z",
          availability: "readable",
          archived: false,
          sidechain: false,
          readState: {
            source: "agentkib",
            status: "unread",
            freshness: "current",
            version,
            firstUnread: { type: "threadStart" },
            latestResult: null,
          },
        },
      ],
    },
  });
  vi.mocked(bridge.request).mockImplementation(async () => response(status.account.id));
  const view = renderHook(() => useConversationCatalog(true));
  try {
    await waitFor(() =>
      expect(view.result.current.sessions[0]?.readState?.version).toBe("account-a"),
    );
    let finish!: (value: DesktopConversationResponse) => void;
    vi.mocked(bridge.request).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let prior!: Promise<unknown>;
    act(() => {
      prior = refreshConversationCatalog();
    });
    act(() => receive({ phase: "signing-in", secureStorage: true }));
    expect(view.result.current.sessions[0]?.readState).toBeUndefined();
    act(() => {
      status = profile("account-b");
      receive(status);
    });
    await waitFor(() =>
      expect(view.result.current.sessions[0]?.readState?.version).toBe("account-b"),
    );
    await act(async () => {
      finish(response("account-a-late"));
      await prior;
    });
    expect(view.result.current.sessions[0]).toMatchObject({
      title: "account-b",
      readState: { version: "account-b" },
      updated_at: "2026-12-14T01:00:00Z",
    });
    view.unmount();
    act(() => {
      status = profile("account-c");
      receive(status);
    });
    const reentered = renderHook(() => useConversationCatalog(true, true));
    expect(reentered.result.current.sessions[0]?.id).toBe("s");
    expect(reentered.result.current.sessions[0]?.readState).toBeUndefined();
    await waitFor(() =>
      expect(reentered.result.current.sessions[0]?.readState?.version).toBe("account-c"),
    );
    reentered.unmount();
  } finally {
    view.unmount();
    Object.defineProperty(window, "agentkibDesktop", { configurable: true, value: originalApi });
  }
});
