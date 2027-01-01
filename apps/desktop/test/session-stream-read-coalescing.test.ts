import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createConversationStore,
  mergeNativeCoverage,
  type ConversationEvent,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import { REMOTE_ERROR_CODES, type ScopeStamp } from "@agentkib/runtime-protocol";
import { claudeAssistantSnapshot } from "../../../packages/backend/src/agents/claude/claude-managed-io";
import * as activity from "../../../packages/backend/src/local-runtime-activity";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { bindHistoryDelivery } from "../../../packages/backend/src/sessions/history-delivery";
import { ClaudeReconciliationState } from "../../../packages/backend/src/agents/claude/claude-reconciliation-state";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import {
  afterCatalogMutation,
  nextCatalogActivityVersion,
  SessionCatalogRead,
  SessionCatalogStream,
} from "../../../packages/backend/src/session-catalog-stream";

type Snapshot = {
  live: Record<string, unknown>;
  items: Record<string, unknown>[];
  completeItems: boolean;
};

const hubs: SessionStreamHub[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function snapshot(sessionId = "session"): Snapshot {
  return {
    live: { sessionId, status: "idle" },
    items: [{ id: "history", content: "saved history" }],
    completeItems: true,
  };
}

function catalogSnapshot(sessions: unknown[]): Snapshot {
  return { live: { sessions }, items: [], completeItems: true };
}

function createHub(read: (sessionId: string) => Promise<Snapshot>, scopeStamp?: () => ScopeStamp) {
  const notify = vi.fn();
  const observed = vi.fn();
  const hub = new SessionStreamHub("boot", read, notify, observed, scopeStamp);
  hubs.push(hub);
  return { hub, notify, observed };
}

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  vi.useRealTimers();
});

describe("session stream snapshot reads", () => {
  it("does not publish a disproved history projection on a live stream poll", async () => {
    vi.useFakeTimers();
    const stale = bindHistoryDelivery({ ...snapshot(), items: [{ id: "stale" }] }, () => {
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    });
    const fresh = { ...snapshot(), items: [{ id: "fresh" }] };
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValue(stale);
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
    read.mockResolvedValue(fresh);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[0].payload.items).toEqual(fresh.items);
  });

  it("refuses a disproved initial snapshot before installing a stream source", async () => {
    const stale = bindHistoryDelivery(snapshot(), () => {
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    });
    const read = vi.fn().mockResolvedValueOnce(stale).mockResolvedValue(snapshot());
    const { hub } = createHub(read);
    await expect(hub.subscribe("session")).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
    expect(hub.hasSubscribers("session")).toBe(false);
    expect((await hub.subscribe("session")).events[0]?.payload).toMatchObject({
      items: snapshot().items,
    });
  });

  it("bounds a hung read, traces its age, and ignores its late snapshot after recovery", async () => {
    vi.useFakeTimers();
    const trace = vi.spyOn(activity, "recordSessionSnapshotRead");
    const stuck = deferred<Snapshot>();
    const fresh = { ...snapshot(), items: [{ id: "new" }] };
    const read = vi
      .fn<(sessionId: string, signal: AbortSignal) => Promise<Snapshot>>()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(stuck.promise)
      .mockResolvedValue(fresh);
    const notify = vi.fn();
    const hub = new SessionStreamHub("boot", read, notify);
    hubs.push(hub);
    try {
      await hub.subscribe("session");
      await vi.advanceTimersByTimeAsync(2_250);
      expect(read).toHaveBeenCalledTimes(2);
      expect(trace).toHaveBeenCalledWith(
        "session",
        expect.objectContaining({ phase: "slow", consecutiveFailures: 0 }),
      );
      await vi.advanceTimersByTimeAsync(8_000);
      expect(read.mock.calls[1]?.[1].aborted).toBe(true);
      expect(trace).toHaveBeenCalledWith(
        "session",
        expect.objectContaining({
          phase: "failed",
          consecutiveFailures: 1,
          reason: REMOTE_ERROR_CODES.deadlineExceeded,
        }),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(notify).toHaveBeenCalledOnce();
      expect(notify.mock.calls[0]?.[0].payload.items).toEqual(fresh.items);
      expect(trace).toHaveBeenCalledWith(
        "session",
        expect.objectContaining({ phase: "recovered", consecutiveFailures: 1 }),
      );
      stuck.resolve(snapshot());
      await vi.advanceTimersByTimeAsync(500);
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      trace.mockRestore();
    }
  });

  it("publishes one unavailable snapshot after three failures and restores the next healthy one", async () => {
    vi.useFakeTimers();
    const before = {
      ...snapshot(),
      live: {
        status: "running",
        turnId: "old-turn",
        sendEnabled: true,
        stopEnabled: true,
        streamText: "old preview",
      },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(before)
      .mockRejectedValue(new Error(REMOTE_ERROR_CODES.sessionUnavailable));
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(999);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      type: "snapshot",
      payload: {
        items: before.items,
        live: {
          status: "outcome-unknown",
          reason: REMOTE_ERROR_CODES.sessionUnavailable,
          turnId: null,
          sendEnabled: false,
          stopEnabled: false,
          streamText: "",
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notify).toHaveBeenCalledOnce();
    read.mockResolvedValue(before);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[0].payload.live).toEqual(before.live);
  });

  it("bounds abandoned reads even if the provider never honors cancellation", async () => {
    vi.useFakeTimers();
    const first = deferred<Snapshot>();
    const second = deferred<Snapshot>();
    const fresh = { ...snapshot(), items: [{ id: "fresh" }] };
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(fresh);
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[0].payload.live.reason).toBe(
      REMOTE_ERROR_CODES.sessionUnavailable,
    );
    first.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(8_000);
    expect(read.mock.calls.length).toBeGreaterThan(3);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[0].payload.items).toEqual(fresh.items);
    second.resolve(snapshot());
  });

  it("shares two live read slots across independently authorized views of one session", async () => {
    vi.useFakeTimers();
    const first = deferred<Snapshot>();
    const second = deferred<Snapshot>();
    const blocked = vi
      .fn<(signal: AbortSignal) => Promise<Snapshot>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(snapshot("blocked"));
    const hub = new SessionStreamHub("boot", (id, signal) =>
      id === "blocked" ? blocked(signal) : Promise.resolve(snapshot(id)),
    );
    hubs.push(hub);
    const open = () =>
      hub.subscribe("blocked", undefined, {
        workspaceId: "approved-workspace",
        current: () => true,
        check: async () => true,
      });
    const expired = [open(), open()].map((opening) =>
      expect(opening).rejects.toThrow(REMOTE_ERROR_CODES.deadlineExceeded),
    );
    await expect(open()).rejects.toThrow(REMOTE_ERROR_CODES.queueFull);
    expect(blocked).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(expired);
    expect(blocked.mock.calls.map(([signal]) => signal.aborted)).toEqual([true, true]);
    await expect(open()).rejects.toThrow(REMOTE_ERROR_CODES.queueFull);
    const healthy = await hub.subscribe("healthy");
    expect(healthy.events[0]?.payload.live).toEqual(snapshot("healthy").live);

    first.resolve(snapshot("blocked"));
    await first.promise;
    const recovered = await open();
    expect(recovered.events[0]?.payload.live).toEqual(snapshot("blocked").live);
    expect(blocked).toHaveBeenCalledTimes(3);
    second.resolve(snapshot("blocked"));
  });

  it.each([0, 2_000])(
    "refreshes all three independent views without reporting contention as a failure (%i ms)",
    async (delay) => {
      vi.useFakeTimers();
      const trace = vi.spyOn(activity, "recordSessionSnapshotRead");
      let refreshing = false;
      let revision = 0;
      const { hub, notify } = createHub(async () => {
        const next = {
          ...snapshot(),
          live: { ...snapshot().live, revision: ++revision, sendEnabled: true },
        };
        if (refreshing && delay) await new Promise((resolve) => setTimeout(resolve, delay));
        return next;
      });
      try {
        const subscriptions = [];
        for (let view = 0; view < 3; view++)
          subscriptions.push(
            await hub.subscribe("session", undefined, {
              workspaceId: "approved-workspace",
              current: () => true,
              check: async () => true,
            }),
          );
        refreshing = true;
        await vi.advanceTimersByTimeAsync(20_000);

        const snapshots = notify.mock.calls
          .map(([event]) => event)
          .filter((event) => event.type === "snapshot");
        expect(snapshots.every(({ payload }) => payload.live.sendEnabled === true)).toBe(true);
        expect(trace).not.toHaveBeenCalledWith(
          "session",
          expect.objectContaining({ phase: "failed" }),
        );
        for (const { subscriptionId } of subscriptions)
          expect(
            snapshots.filter((event) => event.subscriptionId === subscriptionId).length,
          ).toBeGreaterThan(1);
      } finally {
        trace.mockRestore();
      }
    },
  );

  it("backs off a healthy poll during global read exhaustion without publishing unavailability", async () => {
    vi.useFakeTimers();
    const stuck = deferred<Snapshot>();
    const healthy = vi.fn().mockResolvedValue(snapshot("healthy"));
    const { hub, notify } = createHub((id) => (id === "healthy" ? healthy() : stuck.promise));
    const first = expect(hub.subscribe("first")).rejects.toThrow(
      REMOTE_ERROR_CODES.deadlineExceeded,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    await hub.subscribe("healthy");
    const stale = Array.from({ length: 127 }, (_, i) =>
      expect(hub.subscribe(`stuck-${i}`)).rejects.toThrow(REMOTE_ERROR_CODES.deadlineExceeded),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all(stale);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    healthy.mockResolvedValue({ ...snapshot("healthy"), items: [{ id: "recovered" }] });
    stuck.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "snapshot",
        payload: expect.objectContaining({ items: [{ id: "recovered" }] }),
      }),
    );
  });

  it.each(["history", "scope validation", "input in first page"])(
    "keeps a delivered queued Codex input before its tools and reply during %s",
    async (phase) => {
      const sessionId = "managed-codex";
      const live = {
        sessionId,
        executionMode: "codex-managed",
        status: "running",
        turnId: "queued-turn",
      };
      const row = (
        id: string,
        kind: ConversationEvent["kind"],
        turn_id: string,
      ): ConversationEvent => ({
        id,
        kind,
        turn_id,
        content: id,
        attachment_count: 0,
        truncated: false,
      });
      const prior = row("prior-answer", "agent-message", "prior-turn");
      const input = row("native-queued-input-id", "user-message", live.turnId);
      const tool = row("native-tool-id", "tool-summary", live.turnId);
      const reply = row("native-answer-id", "agent-message", live.turnId);
      const opening = deferred<Snapshot>();
      const read = vi
        .fn(async (): Promise<Snapshot> => ({
          live,
          items: [prior, input],
          completeItems: true,
        }))
        .mockReturnValueOnce(opening.promise);
      const { hub, notify } = createHub(read);
      const page = {
        live,
        items: phase === "input in first page" ? [prior, input] : [prior],
        completeItems: true,
      };
      const admission = deferred<boolean>();
      const checking = deferred<void>();
      const check = vi
        .fn(async () => true)
        .mockImplementationOnce(() => {
          checking.resolve();
          return admission.promise;
        });
      const scope = { workspaceId: "workspace", check, current: () => true };
      const starting = hub.subscribe(
        sessionId,
        undefined,
        phase === "scope validation" ? scope : undefined,
      );
      if (phase === "scope validation") {
        opening.resolve(page);
        await checking.promise;
      }
      // Codex commits and publishes the input before the subscription source is installed.
      hub.publish(sessionId, "item-upsert", { ...input }, live);
      opening.resolve(page);
      admission.resolve(true);
      const subscription = await starting;
      expect(read).toHaveBeenCalledTimes(phase === "input in first page" ? 1 : 2);
      hub.publish(sessionId, "item-upsert", { ...tool }, live);
      hub.publish(sessionId, "item-upsert", { ...reply }, live);

      const client = createConversationStore(sessionId);
      for (const event of [...subscription.events, ...notify.mock.calls.map(([event]) => event)])
        client.dispatch(event);
      const items = client.getSnapshot().items;
      const merged = mergeNativeCoverage([prior, input], {
        items,
        authoritativeTurnIds: [],
        removedTurnIds: [],
      });
      expect(merged.map(({ id }) => id)).toEqual([prior.id, input.id, tool.id, reply.id]);
      expect(items.map(({ id }) => id)).toEqual([prior.id, input.id, tool.id, reply.id]);
    },
  );

  it("keeps an unproved delta relative to its original wire item for older clients", async () => {
    vi.useFakeTimers();
    const sessionId = "session";
    const live = { sessionId, status: "running", turnId: "fixture-turn" };
    const native = { id: "previous-reply", kind: "agent-message", content: "Prior native answer." };
    const preview = {
      id: "preview",
      kind: "agent-message",
      turn_id: live.turnId,
      content: "New",
      ephemeral: true,
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text",
      },
    };
    const { hub, notify } = createHub(async () => ({
      live,
      items: [native, preview],
      completeItems: false,
    }));
    const subscription = await hub.subscribe(sessionId);
    const delta = {
      itemId: preview.id,
      turnId: live.turnId,
      offset: preview.content.length,
      text: " text",
      ephemeral: true,
      block_identity: null,
    };
    const aggregate = { ...live, streamText: "Prior native answer. New text" };
    hub.publish(sessionId, "text-delta", delta, aggregate);
    await vi.advanceTimersByTimeAsync(20);

    const client = createConversationStore(sessionId);
    const withoutIdentity = (event: unknown): SessionStreamEvent =>
      JSON.parse(
        JSON.stringify(event, (key, value) => (key === "block_identity" ? undefined : value)),
      );
    for (const event of [...subscription.events, ...notify.mock.calls.map(([event]) => event)])
      client.dispatch(withoutIdentity(event));
    expect(client.getSnapshot().items.map(({ content }) => content)).toEqual([
      "Prior native answer.",
      "New text",
    ]);

    hub.publish(sessionId, "snapshot", { live, items: [native], completeItems: true });
    notify.mockClear();
    hub.publish(sessionId, "text-delta", delta, aggregate);
    await vi.advanceTimersByTimeAsync(20);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["new source", "unscoped replacement", "explicit abort", "removed turn", "active turn"])(
    "retires Codex completion evidence on %s",
    async (change) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const turnId = "turn";
      const scope = change === "unscoped replacement" ? undefined : "a".repeat(22);
      const live = {
        sessionId,
        executionMode: scope ? "codex-managed" : "codex-follower",
        status: "idle",
      };
      const input = { id: "input", turn_id: turnId, kind: "user-message", content: "Question" };
      const marker = {
        id: `codex-turn-end:${turnId}`,
        turn_id: turnId,
        kind: "agent-message",
        content: null,
        turn_meta: { outcome: "completed" },
      };
      const read = vi
        .fn()
        .mockResolvedValue({ live, items: [input], completeItems: true, blockSourceScope: scope });
      const { hub, notify } = createHub(read);
      await hub.subscribe(sessionId);
      hub.publish(sessionId, "item-upsert", marker, live);
      const current = {
        live: change === "active turn" ? { ...live, status: "running", turnId } : live,
        items:
          change === "removed turn"
            ? []
            : change === "explicit abort"
              ? [{ ...input, turn_meta: { outcome: "aborted" } }]
              : change === "unscoped replacement"
                ? [{ ...input, content: "Replaced text" }]
                : [input],
        completeItems: true,
        blockSourceScope: change === "new source" ? "b".repeat(22) : scope,
      };
      read.mockResolvedValue(current);
      await vi.advanceTimersByTimeAsync(250);
      const last = notify.mock.lastCall?.[0];
      expect(last).toMatchObject({
        type: "snapshot",
        payload: {
          items: current.items,
          removedTurnIds: change === "removed turn" ? [turnId] : [],
        },
      });
      const removed = new Set(last?.payload.removedItemIds);
      expect(removed).toEqual(
        new Set(change === "removed turn" ? [input.id, marker.id] : [marker.id]),
      );
    },
  );

  const imageA = { id: "registered-image-a", mimeType: "image/png" };
  const imageB = { id: "registered-image-b", mimeType: "image/png" };
  const imageC = { id: "registered-image-c", mimeType: "image/png" };
  const photo = { attachment_count: 2, images: [imageA, imageB] };
  it.each([
    { evidence: "matching text", retained: true },
    { evidence: "missing time", current: { timestamp: null }, original: { timestamp: null } },
    {
      evidence: "changed tool detail",
      original: { kind: "tool-summary", content: null, tool: { content: "Previous output" } },
      current: { tool: { content: "Different output" } },
    },
    { evidence: "matching ordered images", original: photo, retained: true },
    {
      evidence: "changed image with the same count",
      original: photo,
      current: { images: [imageA, imageC] },
    },
    { evidence: "reordered images", original: photo, current: { images: [imageB, imageA] } },
    { evidence: "missing image proof", original: photo, current: { images: [imageA] } },
    {
      evidence: "missing image identity",
      original: { ...photo, images: [{ mimeType: "image/png" }, imageB] },
    },
    { evidence: "image-only input", original: { ...photo, content: null } },
    { evidence: "images without time", original: { ...photo, timestamp: null } },
  ])(
    "requires substantive persisted evidence for an unscoped turn (%s)",
    async ({ original, current, retained = false }) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const turnId = "turn";
      const live = { sessionId, executionMode: "codex-follower", status: "idle", revision: 1 };
      const anchor = {
        id: "rollout-anchor",
        turn_id: turnId,
        kind: "user-message",
        timestamp: "2026-12-24T01:01:00Z",
        content: "User prompt",
        ...original,
      };
      const newAnchor = { ...anchor, ...current };
      const read = vi.fn().mockResolvedValue({ live, items: [anchor], completeItems: false });
      const { hub, notify } = createHub(read);
      await hub.subscribe(sessionId);
      const markerId = `codex-turn-end:${turnId}`;
      hub.publish(
        sessionId,
        "item-upsert",
        {
          id: markerId,
          kind: "agent-message",
          turn_id: turnId,
          content: null,
          turn_meta: { outcome: "completed" },
        },
        live,
      );
      const fileReply = {
        id: "rollout-reply",
        kind: "agent-message",
        turn_id: turnId,
        content: "Response",
      };
      read.mockResolvedValue({
        live: { ...live, revision: 2 },
        items: [newAnchor, fileReply],
        completeItems: false,
      });
      await vi.advanceTimersByTimeAsync(250);
      const payload = notify.mock.lastCall?.[0].payload;
      expect(payload?.items?.some((item) => item.id === markerId)).toBe(retained);
      expect(payload?.removedItemIds?.includes(markerId)).toBe(!retained);
    },
  );

  it.each(["stable images", "reordered images", "replacement image", "missing image"] as const)(
    "keeps an unscoped completion bound to its original image evidence across reads (%s)",
    async (change) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const turnId = "turn";
      const live = { sessionId, executionMode: "codex-follower", status: "idle", revision: 1 };
      const prompt = {
        id: "prompt",
        kind: "user-message",
        turn_id: turnId,
        content: "Look at these images",
        timestamp: "2026-12-24T01:01:00Z",
        ...photo,
      };
      const reply = {
        id: "reply",
        kind: "agent-message",
        turn_id: turnId,
        content: "Response",
        timestamp: "2026-12-24T01:01:02Z",
      };
      const page = { live, items: [prompt], completeItems: false };
      const read = vi.fn().mockResolvedValue(page);
      const { hub, notify } = createHub(read);
      await hub.subscribe(sessionId);
      const markerId = "codex-turn-end:turn";
      hub.publish(
        sessionId,
        "item-upsert",
        {
          id: markerId,
          kind: "agent-message",
          turn_id: turnId,
          content: null,
          turn_meta: { outcome: "completed", duration_ms: 2312 },
        },
        live,
      );

      read.mockResolvedValue({ ...page, live: { ...live, revision: 2 }, items: [prompt, reply] });
      await vi.advanceTimersByTimeAsync(250);
      expect(notify.mock.lastCall?.[0].payload.items).toContainEqual(
        expect.objectContaining({
          id: markerId,
          turn_meta: { outcome: "completed", duration_ms: 2312 },
        }),
      );

      const images = {
        "stable images": [{ ...imageA, name: "display-only.png" }, imageB],
        "reordered images": [imageB, imageA],
        "replacement image": [imageA, imageC],
        "missing image": [imageA],
      }[change];
      read.mockResolvedValue({
        ...page,
        live: { ...live, revision: 3 },
        items: [{ ...prompt, images }, reply],
      });
      await vi.advanceTimersByTimeAsync(250);
      const retained = change === "stable images";
      const payload = notify.mock.lastCall?.[0].payload;
      expect(payload?.items?.some((item) => item.id === markerId)).toBe(retained);
      expect(payload?.removedItemIds?.includes(markerId)).toBe(!retained);
    },
  );

  it("retires an inherited completion after an intervening partial page omits its turn", async () => {
    vi.useFakeTimers();
    const sessionId = "session";
    const live = { sessionId, executionMode: "codex-managed", status: "idle" };
    const blockSourceScope = "a".repeat(22);
    const reply = { id: "reply", kind: "agent-message", turn_id: "turn", content: "Progress" };
    const markerId = "codex-turn-end:turn";
    const read = vi.fn().mockResolvedValue({
      live,
      items: [reply],
      completeItems: false,
      blockSourceScope,
    });
    const { hub, notify } = createHub(read);
    await hub.subscribe(sessionId);
    hub.publish(sessionId, "item-upsert", { ...reply, turn_meta: { outcome: "completed" } }, live);
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload.items).toContainEqual(
      expect.objectContaining({ id: markerId }),
    );

    read.mockResolvedValue({
      live,
      items: [{ ...reply, id: "other-reply", turn_id: "other-turn" }],
      completeItems: false,
      blockSourceScope,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload.removedItemIds).not.toContain(markerId);

    read.mockResolvedValue({
      live,
      items: [{ ...reply, turn_meta: { outcome: "aborted", duration_ms: 9531 } }],
      completeItems: false,
      blockSourceScope,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload).toMatchObject({
      items: [{ id: reply.id, turn_meta: { outcome: "aborted", duration_ms: 9531 } }],
      preserveItemsOutsideCoverage: true,
      authoritativeTurnIds: [],
      removedItemIds: [markerId],
    });
  });

  it.each(["native", "inherited"] as const)(
    "keeps page-out %s completions through the tracking limit and retires only a proven replacement",
    async (source) => {
      vi.useFakeTimers();
      const sessionId = "session";
      const live = { sessionId, executionMode: "codex-managed", status: "idle" };
      const blockSourceScope = "a".repeat(22);
      const reply = (turnId: string) => ({
        id: `reply:${turnId}`,
        kind: "agent-message",
        turn_id: turnId,
        content: "Progress",
      });
      const end = (turnId: string) => ({
        id: `codex-turn-end:${turnId}`,
        kind: "agent-message",
        content: null,
        turn_id: turnId,
        turn_meta: { outcome: "completed" },
      });
      const read = vi
        .fn()
        .mockResolvedValue({ live, items: [], completeItems: false, blockSourceScope });
      const { hub, notify } = createHub(read);
      await hub.subscribe(sessionId);

      for (let i = 1; i <= 131; i++) {
        const turnId = `turn-${i}`;
        const observation = { ...live, revision: i };
        if (source === "inherited")
          hub.publish(
            sessionId,
            "item-upsert",
            { ...reply(turnId), turn_meta: end(turnId).turn_meta },
            observation,
          );
        read.mockResolvedValue({
          live: observation,
          items: [source === "native" ? end(turnId) : reply(turnId)],
          completeItems: false,
          blockSourceScope,
        });
        await vi.advanceTimersByTimeAsync(250);
        const payload = notify.mock.lastCall?.[0].payload;
        expect(payload?.items).toContainEqual(expect.objectContaining({ id: end(turnId).id }));
        expect(payload?.removedItemIds).toEqual([]);
      }

      // The native terminal either replaces the most recently seen native marker
      // or reaches an inherited marker whose tracking entry already aged out.
      const target = source === "native" ? "turn-131" : "turn-1";
      read.mockResolvedValue({
        live: { ...live, revision: 132 },
        items: [{ ...reply(target), turn_meta: { outcome: "aborted", duration_ms: 9531 } }],
        completeItems: false,
        blockSourceScope,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(notify.mock.lastCall?.[0].payload).toMatchObject({
        items: [{ id: reply(target).id, turn_meta: { outcome: "aborted", duration_ms: 9531 } }],
        preserveItemsOutsideCoverage: true,
        removedItemIds: [end(target).id],
        removedTurnIds: [],
      });
    },
  );

  it("retires an old-generation preview when a bounded provider page proves a replacement", async () => {
    vi.useFakeTimers();
    const live = {
      sessionId: "session",
      status: "running",
      turnId: "fixture-turn",
      blockIdentityProjection: true,
    };
    const provisional = {
      id: "old-preview",
      kind: "agent-message",
      content: "Synthetic old preview",
      ephemeral: true,
      turn_id: live.turnId,
      block_identity: {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text",
      },
    };
    const authoritative = {
      ...provisional,
      id: "new-native",
      content: "Synthetic replacement",
      ephemeral: false,
      block_identity: { ...provisional.block_identity, scope: "c".repeat(22) },
    };
    const read = vi.fn().mockResolvedValue({ live, items: [provisional], completeItems: false });
    const { hub, notify } = createHub(read);
    const subscription = await hub.subscribe(live.sessionId);
    expect(subscription.events[0]?.payload).not.toHaveProperty("blockSourceScope");
    read.mockResolvedValue({
      live,
      items: [authoritative],
      completeItems: false,
      blockSourceScope: authoritative.block_identity.scope,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.calls[0]?.[0].payload).toMatchObject({
      items: [authoritative],
      removedItemIds: [provisional.id],
      blockSourceScope: authoritative.block_identity.scope,
    });
  });

  it("drops old blockless preview text on a new verified native snapshot", async () => {
    vi.useFakeTimers();
    const sessionId = "session";
    const live = { sessionId, status: "running", turnId: "turn" };
    const originalScope = "a".repeat(22);
    const newScope = "b".repeat(22);
    const original = {
      id: "reused",
      turn_id: live.turnId,
      kind: "agent-message",
      content: "Current text, followed by obsolete live text",
      ephemeral: true,
    };
    const unrelated = { ...original, id: "old-only" };
    const current = { ...original, content: "Current text", ephemeral: false };
    const read = vi.fn().mockResolvedValue({
      live,
      items: [original, unrelated],
      completeItems: false,
      blockSourceScope: originalScope,
    });
    const { hub, notify } = createHub(read);
    const subscription = await hub.subscribe(sessionId);
    expect(subscription.events[0]?.payload.items).toEqual([original, unrelated]);
    read.mockResolvedValue({
      live,
      items: [current],
      completeItems: false,
      blockSourceScope: newScope,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload).toMatchObject({
      items: [current],
      blockSourceScope: newScope,
    });
  });

  it("keeps the verified transcript scope and row order in a managed assistant update", async () => {
    vi.useFakeTimers();
    const live = { sessionId: "session", status: "running", turnId: "turn" };
    const blockSourceScope = "a".repeat(22);
    const input = { id: "native-input", kind: "user-message", turn_id: "turn" };
    const first = { id: "native-reply", kind: "agent-message", turn_id: "turn" };
    const second = { ...first, id: "second-reply" };
    const { hub, notify } = createHub(async () => ({
      live,
      items: [input, first, second],
      completeItems: false,
      blockSourceScope,
    }));
    await hub.subscribe(live.sessionId);

    const update = claudeAssistantSnapshot(
      [{ index: 0, temporaryId: "", id: first.id, text: "Confirmed reply" }],
      [],
      live.turnId,
      {},
      () => undefined,
    );
    hub.publish(live.sessionId, "snapshot", update, live);
    expect(notify.mock.lastCall?.[0].payload).toMatchObject({
      blockSourceScope,
      items: [input, { ...first, content: "Confirmed reply" }, second],
    });
  });

  it.each(["snapshot", "item-upsert", "text-delta"] as const)(
    "clears old transcript proof after a different scope arrives as %s",
    async (type) => {
      vi.useFakeTimers();
      const live = { sessionId: "session", status: "running", turnId: "turn" };
      const originalScope = "a".repeat(22);
      const newScope = "b".repeat(22);
      const previous = { id: "old-input", kind: "user-message", turn_id: "turn" };
      const replacement = {
        id: "new-reply",
        kind: "agent-message",
        turn_id: "turn",
        block_identity: { scope: newScope, message: "c".repeat(22), index: 0, kind: "text" },
      };
      const read = vi.fn().mockResolvedValue({
        live,
        items: [previous],
        completeItems: false,
        blockSourceScope: originalScope,
      });
      const { hub, notify } = createHub(read);
      await hub.subscribe(live.sessionId);

      const patch = {
        snapshot: { items: [replacement], completeItems: false },
        "item-upsert": replacement,
        "text-delta": {
          itemId: replacement.id,
          turnId: live.turnId,
          offset: 0,
          text: "Synthetic text",
          block_identity: replacement.block_identity,
        },
      }[type];
      hub.publish(live.sessionId, type, patch, live);
      hub.publish(live.sessionId, "snapshot", { items: [], completeItems: false }, live);
      expect(notify.mock.lastCall?.[0].payload).not.toHaveProperty("blockSourceScope");
      read.mockResolvedValue({
        live,
        items: [replacement],
        completeItems: false,
        blockSourceScope: newScope,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(notify.mock.lastCall?.[0].payload).toMatchObject({
        blockSourceScope: newScope,
        items: [replacement],
      });
      hub.publish(live.sessionId, "snapshot", { items: [], completeItems: false }, live);
      expect(notify.mock.lastCall?.[0].payload.blockSourceScope).toBe(newScope);
    },
  );

  it("stamps an empty native snapshot and does not carry its removals into a new bounded scope", async () => {
    vi.useFakeTimers();
    const sessionId = "session";
    const live = { sessionId, status: "idle", blockIdentityProjection: true };
    const initialScope = "c".repeat(22);
    const oldScope = "a".repeat(22);
    const newScope = "b".repeat(22);
    const old = { id: "reused-native", turn_id: "reused-turn", kind: "agent-message" };
    const replacement = { id: "new-tail", turn_id: "new-turn", kind: "agent-message" };
    const previewId = "claude-follower-tool:fixture";
    const page = (scope: string, events: unknown[], next_cursor: string | null = null) => ({
      live,
      ...snapshotHistoryFromPage({ events, next_cursor, block_source_scope: scope }, "", sessionId),
    });
    const read = vi.fn().mockResolvedValue(page(initialScope, [old]));
    const { hub, notify } = createHub(read);
    const initial = await hub.subscribe(sessionId);
    expect(initial.events[0]?.payload.blockSourceScope).toBe(initialScope);
    read.mockResolvedValue(page(oldScope, []));
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload).toMatchObject({
      blockSourceScope: oldScope,
      items: [],
      replaceItems: true,
      preserveItemsOutsideCoverage: false,
      removedItemIds: [old.id],
      removedTurnIds: [old.turn_id],
    });

    hub.publish(sessionId, "snapshot", {
      live,
      items: [],
      replaceItemIds: [previewId],
      completeItems: false,
    });
    expect(notify.mock.lastCall?.[0].payload.blockSourceScope).toBe(oldScope);
    expect(notify.mock.lastCall?.[0].payload.removedItemIds).toContain(previewId);
    read.mockResolvedValue(page(newScope, [replacement], "older-native"));
    await vi.advanceTimersByTimeAsync(250);
    expect(notify.mock.lastCall?.[0].payload).toMatchObject({
      blockSourceScope: newScope,
      items: [replacement],
      preserveItemsOutsideCoverage: true,
      removedItemIds: [previewId],
      removedTurnIds: [],
    });
  });

  it("shares one catalog baseline and coalesces known sessions without reading the catalog again", async () => {
    vi.useFakeTimers();
    const workers = Array.from({ length: 5 }, (_, index) => ({
      id: `worker-${index}`,
      workspace_id: "approved-workspace",
      origin: index === 0 ? "auxiliary" : "interactive",
      continuation: { status: "idle" },
    }));
    const read = vi.fn().mockResolvedValue({
      live: { sessions: workers },
      items: [],
      completeItems: true,
    });
    const { hub, notify } = createHub(read);
    const first = await hub.subscribe("");
    const second = await hub.subscribe("");
    expect(read).toHaveBeenCalledTimes(1);

    for (const worker of workers) {
      hub.catalogContinuation(worker.id, { status: "starting", content: "never forwarded" });
      hub.catalogContinuation(worker.id, {
        status: "running",
        executionLocation: "agentkib",
      });
    }
    hub.catalogContinuation("undiscovered-worker", { status: "running" });
    await vi.advanceTimersByTimeAsync(2_499);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls.map(([event]) => event.subscriptionId)).toEqual([
      first.subscriptionId,
      second.subscriptionId,
    ]);
    expect(notify.mock.calls[0]?.[0].payload).toMatchObject({
      domains: ["catalog"],
      catalogPatch: {
        updates: workers.map(({ id, workspace_id, origin }) => ({
          sessionId: id,
          workspaceId: workspace_id,
          auxiliary: origin === "auxiliary",
          continuation: { status: "running", executionLocation: "agentkib" },
        })),
      },
    });
    const reopened = await hub.subscribe("");
    expect(reopened.events[0]?.payload.live).toMatchObject({
      sessions: workers.map((worker) => ({
        ...worker,
        continuation: { status: "running", executionLocation: "agentkib" },
      })),
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads a current first page for a new catalog subscriber during the existing batch", async () => {
    vi.useFakeTimers();
    let version = 0;
    const row = {
      id: "managed",
      workspace_id: "workspace",
      updated_at: "2026-12-15T00:00:01Z",
    };
    const updated = { ...row, updated_at: "2026-12-15T00:00:02Z" };
    const read = vi
      .fn()
      .mockResolvedValueOnce(catalogSnapshot([row]))
      .mockResolvedValue(catalogSnapshot([updated]));
    const notify = vi.fn();
    const hub = new SessionStreamHub(
      "boot",
      read,
      notify,
      undefined,
      undefined,
      undefined,
      () => version,
    );
    hubs.push(hub);
    const first = await hub.subscribe("");
    version++;
    hub.invalidateCatalog(false);
    const second = await hub.subscribe("");
    expect(second.events[0]?.payload.live).toEqual({ sessions: [updated] });
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
    const reconnected = await hub.subscribe("", first.cursor);
    expect(reconnected.events[0]).toMatchObject({
      type: "snapshot",
      payload: { live: { sessions: [updated] } },
    });

    await vi.advanceTimersByTimeAsync(2_500);
    expect(notify.mock.calls.map(([event]) => event.subscriptionId)).toContain(
      first.subscriptionId,
    );
    expect((await hub.subscribe("")).events[0]?.payload.live).toEqual({ sessions: [updated] });
  });

  it("does not deliver a first catalog page invalidated during its read", async () => {
    let version = 0;
    const old = deferred<Snapshot>();
    const read = vi.fn().mockReturnValue(old.promise);
    const hub = new SessionStreamHub(
      "boot",
      read,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      () => version,
    );
    hubs.push(hub);
    const pending = expect(hub.subscribe("")).rejects.toThrow("catalog-stale");
    expect(read).toHaveBeenCalledOnce();
    version++;
    old.resolve(catalogSnapshot([]));
    await pending;
  });

  it("batches read-state invalidations without recomputing the shared catalog", async () => {
    vi.useFakeTimers();
    const scope = { boot: "boot", registry: 1, attribution: 1 };
    const result = { sessions: [{ id: "session", workspace_id: "workspace" }] };
    const load = vi.fn().mockResolvedValue(result);
    const read = new SessionCatalogRead(() => scope);
    const { hub, notify } = createHub(async () =>
      catalogSnapshot((await read.read(load)).sessions),
    );
    const first = await hub.subscribe("");
    const second = await hub.subscribe("");
    const readStates = new Map<string, string>();
    const project = (rows: unknown[], readerScope: string) =>
      rows.map((row) => ({ row, status: readStates.get(readerScope) ?? "unread" }));

    readStates.set("local", "read");
    for (let update = 0; update < 30; update++) hub.invalidateCatalog("read-state");
    await vi.advanceTimersByTimeAsync(2_500);

    expect(notify.mock.calls.map(([event]) => event.subscriptionId)).toEqual([
      first.subscriptionId,
      second.subscriptionId,
    ]);
    expect(notify.mock.calls.map(([event]) => event.payload)).toEqual([
      { domains: ["catalog"] },
      { domains: ["catalog"] },
    ]);
    for (let request = 0; request < 10; request++) {
      const readerScope = request % 2 === 0 ? "local" : "account:fixture";
      await expect(
        read.readProjection(
          load,
          { catalogDisplay: true, catalogProof: true, assignmentScopeCheck: false, readerScope },
          project,
        ),
      ).resolves.toEqual({
        result: {
          sessions: [{ row: result.sessions[0], status: request % 2 === 0 ? "read" : "unread" }],
        },
        scope,
      });
    }
    expect(load).toHaveBeenCalledTimes(1);

    read.invalidate();
    hub.invalidateCatalog(false);
    hub.invalidateCatalog("read-state");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(load).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(4);
  });

  it("coalesces structural invalidations and retains a slow audit for external catalog changes", async () => {
    vi.useFakeTimers();
    const catalog = (sessions: unknown[]) => ({
      live: { sessions },
      items: [],
      completeItems: true,
    });
    const read = vi.fn().mockResolvedValue(catalog([]));
    const { hub, notify } = createHub(read);
    await hub.subscribe("");
    for (let index = 0; index < 30; index++) hub.invalidateCatalog();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]?.[0].payload).toEqual({ domains: ["catalog"] });

    await vi.advanceTimersByTimeAsync(14_750);
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(catalog([{ id: "new", workspace_id: "workspace" }]));
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[1]?.[0].payload).toEqual({
      domains: ["catalog"],
      catalogPatch: {
        updates: [
          {
            sessionId: "new",
            workspaceId: "workspace",
            auxiliary: false,
            row: { id: "new", workspace_id: "workspace" },
          },
        ],
      },
    });
  });

  it("immediately publishes managed starts and ends while a directory reconciliation is pending", async () => {
    vi.useFakeTimers();
    const rows = ["codex", "claude-code"].map((agent) => ({
      id: `${agent}-managed`,
      agent,
      workspace_id: "approved-workspace",
      origin: "interactive",
      continuation: { status: "idle", executionLocation: "agentkib" },
    }));
    const read = vi.fn().mockResolvedValue(catalogSnapshot(rows));
    const { hub, notify } = createHub(read, () => ({ boot: "boot", registry: 1, attribution: 1 }));
    const subscribed = await hub.subscribe("");
    hub.invalidateCatalog(false);

    for (const row of rows) {
      for (const status of ["running", "idle"]) {
        const live = {
          status,
          workspaceId: row.workspace_id,
          executionLocation: "agentkib",
          content: "discarded by the catalog projection",
        };
        const delivered = notify.mock.calls.length;
        hub.catalogContinuation(row.id, live);
        expect(notify).toHaveBeenCalledTimes(delivered + 1);
        expect(notify.mock.lastCall?.[0]).toMatchObject({
          subscriptionId: subscribed.subscriptionId,
          seq: delivered + 1,
          type: "invalidate",
        });
        expect(notify.mock.lastCall?.[1]).toBe(true);
        expect(notify.mock.lastCall?.[0].payload).toEqual({
          domains: ["catalog"],
          catalogPatch: {
            updates: [
              {
                sessionId: row.id,
                workspaceId: row.workspace_id,
                auxiliary: false,
                activityVersion: expect.any(Number),
                continuation: { status, executionLocation: "agentkib" },
                externalTurn: null,
              },
            ],
          },
        });
        hub.catalogContinuation(row.id, live);
        expect(notify).toHaveBeenCalledTimes(delivered + 1);
        await vi.advanceTimersByTimeAsync(100);
      }
    }
    await vi.advanceTimersByTimeAsync(2_099);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(4);
  });

  it("sends the first status immediately and coalesces a same-session storm into its last status", async () => {
    vi.useFakeTimers();
    const row = {
      id: "managed",
      workspace_id: "workspace",
      continuation: { status: "idle" },
    };
    const read = vi.fn().mockResolvedValue(catalogSnapshot([row]));
    const { hub, notify } = createHub(read);
    const first = await hub.subscribe("");
    const publish = (status: string) =>
      hub.catalogContinuation(row.id, { status, workspaceId: row.workspace_id });

    publish("running");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.lastCall?.[0]).toMatchObject({
      subscriptionId: first.subscriptionId,
      seq: 1,
      payload: {
        catalogPatch: {
          updates: [{ sessionId: row.id, continuation: { status: "running" } }],
        },
      },
    });

    for (let i = 0; i < 1_000; i++) publish(i % 2 ? "running" : "idle");
    publish("outcome-unknown");
    await vi.advanceTimersByTimeAsync(99);
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.lastCall?.[0]).toMatchObject({
      subscriptionId: first.subscriptionId,
      seq: 2,
      payload: {
        catalogPatch: {
          updates: [{ sessionId: row.id, continuation: { status: "outcome-unknown" } }],
        },
      },
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("streams changes to approval availability while the session is still waiting", async () => {
    vi.useFakeTimers();
    const row = {
      id: "waiting",
      agent: "antigravity",
      workspace_id: "workspace",
      continuation: { status: "awaiting-approval", reason: null },
    };
    const { hub, notify } = createHub(async () => catalogSnapshot([row]));
    await hub.subscribe("");
    const publish = (reason: string | null) =>
      hub.catalogContinuation(row.id, {
        status: "waiting-approval",
        workspaceId: row.workspace_id,
        reason,
      });
    for (const reason of ["interaction-not-actionable", null]) {
      publish(reason);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(notify.mock.lastCall?.[0].payload.catalogPatch).toMatchObject({
        updates: [{ sessionId: row.id, continuation: { status: "awaiting-approval", reason } }],
      });
    }
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("sends the final fast batch even when the previous timer fires late", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const time = vi.spyOn(Date, "now").mockImplementation(() => now);
    const row = { id: "running", workspace_id: "workspace", continuation: { status: "idle" } };
    const { hub, notify } = createHub(async () => catalogSnapshot([row]));
    const publish = (status: string) =>
      hub.catalogContinuation(row.id, { status, workspaceId: row.workspace_id });
    const statuses = () =>
      notify.mock.calls.map(([event]) => event.payload.catalogPatch.updates[0].continuation.status);
    try {
      await hub.subscribe("");
      publish("starting");
      publish("running");
      // Cross the first deadline without giving its timer a turn.
      now += 125;
      publish("idle");
      publish("running");
      expect(statuses()).toEqual(["starting", "idle"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(statuses()).toEqual(["starting", "idle"]);
      now += 100;
      await vi.advanceTimersByTimeAsync(100);
      expect(statuses()).toEqual(["starting", "idle", "running"]);
    } finally {
      time.mockRestore();
    }
  });

  it("batches a burst across sessions and keeps only the last observation for each row", async () => {
    vi.useFakeTimers();
    const rows = Array.from({ length: 32 }, (_, i) => ({
      id: `worker-${i}`,
      workspace_id: "workspace",
      continuation: { status: "idle" },
    }));
    const read = vi.fn().mockResolvedValue(catalogSnapshot(rows));
    const { hub, notify } = createHub(read);
    await hub.subscribe("");
    const publish = (row: (typeof rows)[number], status: string) =>
      hub.catalogContinuation(row.id, { status, workspaceId: row.workspace_id });

    publish(rows[0]!, "running");
    expect(notify).toHaveBeenCalledTimes(1);
    for (const row of rows.slice(1)) {
      publish(row, "running");
      publish(row, "idle");
      publish(row, "starting");
    }
    publish(rows[0]!, "idle");
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(notify).toHaveBeenCalledTimes(2);
    const trailing = notify.mock.lastCall?.[0].payload.catalogPatch.updates;
    expect(trailing).toHaveLength(rows.length);
    expect(trailing).toEqual(
      expect.arrayContaining(
        rows.map(({ id }, i) =>
          expect.objectContaining({
            sessionId: id,
            continuation: { status: i === 0 ? "idle" : "starting" },
          }),
        ),
      ),
    );
    const current = await hub.subscribe("");
    expect(current.events[0]?.payload.live).toMatchObject({
      sessions: rows.map((row, i) => ({
        ...row,
        continuation: { status: i === 0 ? "idle" : "starting" },
      })),
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("retains a fast status across an older directory read, reconnect, and a fresh subscription", async () => {
    vi.useFakeTimers();
    const row = {
      id: "known-managed",
      agent: "codex",
      workspace_id: "workspace",
      title: "Old title",
      continuation: { status: "idle" },
      activityVersion: nextCatalogActivityVersion(),
    };
    const oldRead = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(catalogSnapshot([row]))
      .mockReturnValueOnce(oldRead.promise);
    const { hub, notify } = createHub(read, () => ({ boot: "boot", registry: 1, attribution: 1 }));
    const first = await hub.subscribe("");
    hub.invalidateCatalog(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();

    hub.catalogContinuation(row.id, { status: "running", workspaceId: row.workspace_id });
    const firstPatch = notify.mock.calls[0]?.[0].payload.catalogPatch;
    const newerVersion = firstPatch?.updates[0].activityVersion;
    expect(newerVersion).toBeGreaterThan(row.activityVersion);
    expect(firstPatch?.updates).toEqual([
      {
        sessionId: row.id,
        workspaceId: row.workspace_id,
        auxiliary: false,
        activityVersion: newerVersion,
        continuation: { status: "running" },
        externalTurn: null,
      },
    ]);
    oldRead.resolve(catalogSnapshot([{ ...row, title: "New title" }]));
    await vi.advanceTimersByTimeAsync(0);

    const replay = await hub.subscribe("", first.cursor);
    expect(replay.events.map((event) => [event.seq, event.payload.catalogPatch])).toEqual([
      [1, firstPatch],
      [
        2,
        {
          updates: [
            {
              sessionId: row.id,
              workspaceId: row.workspace_id,
              auxiliary: false,
              title: "New title",
            },
          ],
        },
      ],
    ]);
    const fresh = await hub.subscribe("");
    expect(fresh.events[0]?.payload.live).toEqual({
      sessions: [
        {
          ...row,
          title: "New title",
          activityVersion: newerVersion,
          continuation: { status: "running" },
        },
      ],
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps a status sampled later during a directory read ahead of immediate and buffered patches", async () => {
    vi.useFakeTimers();
    const row = {
      id: "managed",
      agent: "claude-code",
      workspace_id: "workspace",
      title: "Old title",
      continuation: { status: "idle" },
      activityVersion: nextCatalogActivityVersion(),
    };
    const pending = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(catalogSnapshot([row]))
      .mockReturnValueOnce(pending.promise);
    const { hub, notify } = createHub(read, () => ({ boot: "boot", registry: 1, attribution: 1 }));
    await hub.subscribe("");
    hub.invalidateCatalog(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(2);

    hub.catalogContinuation(row.id, { status: "running", workspaceId: row.workspace_id });
    hub.catalogContinuation(row.id, { status: "idle", workspaceId: row.workspace_id });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0].payload.catalogPatch.updates[0].continuation).toEqual({
      status: "running",
    });

    const later = {
      ...row,
      title: "New title",
      activityVersion: nextCatalogActivityVersion(),
      continuation: { status: "outcome-unknown", reason: "control-outcome-unconfirmed" },
    };
    pending.resolve(catalogSnapshot([later]));
    await vi.advanceTimersByTimeAsync(0);
    expect(notify.mock.calls[1]?.[0].payload.catalogPatch.updates).toEqual([
      {
        sessionId: row.id,
        workspaceId: row.workspace_id,
        auxiliary: false,
        activityVersion: later.activityVersion,
        title: later.title,
        continuation: later.continuation,
        externalTurn: null,
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(notify).toHaveBeenCalledTimes(2);
    const fresh = await hub.subscribe("");
    expect(fresh.events[0]?.payload.live).toEqual({ sessions: [later] });
  });

  it("requests a fresh directory sample when an unversioned status races with a fast update", async () => {
    vi.useFakeTimers();
    const row = {
      id: "managed",
      agent: "claude-code",
      workspace_id: "workspace",
      continuation: { status: "idle" },
    };
    const pending = deferred<Snapshot>();
    const recovered = {
      ...row,
      title: "New title",
      continuation: { status: "outcome-unknown" },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(catalogSnapshot([row]))
      .mockReturnValueOnce(pending.promise)
      .mockImplementationOnce(async () =>
        catalogSnapshot([{ ...recovered, activityVersion: nextCatalogActivityVersion() }]),
      );
    const { hub, notify } = createHub(read);
    await hub.subscribe("");
    hub.invalidateCatalog(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(2);
    hub.catalogContinuation(row.id, { status: "running", workspaceId: row.workspace_id });
    pending.resolve(catalogSnapshot([row]));
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await hub.subscribe("")).events[0]?.payload.live).toMatchObject({
      sessions: [{ ...row, continuation: { status: "running" } }],
    });

    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(3);
    expect((await hub.subscribe("")).events[0]?.payload.live).toMatchObject({
      sessions: [recovered],
    });
  });

  it.each([
    { workspace_id: "another-workspace" },
    { agent: "claude-code" },
    { origin: "auxiliary" },
    { externalTurn: { status: "running", startedAt: null, turnId: "native-turn" } },
  ])(
    "keeps an incoming catalog row authoritative when its identity changes (%j)",
    async (changes) => {
      vi.useFakeTimers();
      const before = {
        id: "known-managed",
        agent: "codex",
        workspace_id: "workspace",
        origin: "interactive",
        continuation: { status: "idle" },
      };
      const after = { ...before, ...changes };
      const pending = deferred<Snapshot>();
      const read = vi
        .fn()
        .mockResolvedValueOnce(catalogSnapshot([before]))
        .mockReturnValueOnce(pending.promise);
      const { hub, notify } = createHub(read, () => ({
        boot: "boot",
        registry: 1,
        attribution: 1,
      }));
      await hub.subscribe("");
      hub.invalidateCatalog(false);
      await vi.advanceTimersByTimeAsync(2_500);

      hub.catalogContinuation(before.id, { status: "running", workspaceId: before.workspace_id });
      expect(notify.mock.calls[0]?.[0].payload.catalogPatch.updates[0].continuation).toEqual({
        status: "running",
      });
      pending.resolve(catalogSnapshot([after]));
      await vi.advanceTimersByTimeAsync(0);
      const fresh = await hub.subscribe("");
      expect(fresh.events[0]?.payload.live).toEqual({ sessions: [after] });
    },
  );

  it("uses the directory read after a scope change and never promotes an unverified running hint", async () => {
    vi.useFakeTimers();
    const row = {
      id: "known-managed",
      agent: "codex",
      workspace_id: "workspace",
      continuation: { status: "idle" },
    };
    let attribution = 1;
    const read = vi.fn().mockResolvedValue(catalogSnapshot([row]));
    const { hub, notify } = createHub(read, () => ({ boot: "boot", registry: 1, attribution }));
    await hub.subscribe("");
    hub.catalogContinuation(row.id, { status: "running", workspaceId: "another-workspace" });
    hub.catalogContinuation("unknown-session", {
      status: "running",
      workspaceId: row.workspace_id,
    });
    expect(notify).not.toHaveBeenCalled();

    const moved = { ...row, workspace_id: "another-workspace" };
    read.mockResolvedValue(catalogSnapshot([moved]));
    attribution++;
    hub.invalidateCatalog(false);
    hub.catalogContinuation(row.id, { status: "running", workspaceId: row.workspace_id });
    hub.catalogContinuation(row.id, { status: "running", workspaceId: moved.workspace_id });
    await vi.advanceTimersByTimeAsync(2_499);
    expect(notify).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    const fresh = await hub.subscribe("");
    expect(fresh.events[0]?.payload.live).toEqual({ sessions: [moved] });

    notify.mockClear();
    hub.catalogContinuation(row.id, { status: "running", workspaceId: moved.workspace_id });
    expect(notify.mock.calls[0]?.[0].payload.catalogPatch.updates).toEqual([
      {
        sessionId: row.id,
        workspaceId: moved.workspace_id,
        auxiliary: false,
        activityVersion: expect.any(Number),
        continuation: { status: "running" },
        externalTurn: null,
      },
    ]);
  });

  it("discards an in-flight catalog snapshot made before the scope changed", async () => {
    vi.useFakeTimers();
    const row = { id: "managed", workspace_id: "old-workspace", continuation: { status: "idle" } };
    const moved = { ...row, workspace_id: "new-workspace" };
    const stale = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(catalogSnapshot([row]))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(catalogSnapshot([moved]));
    let registry = 1;
    const { hub, notify } = createHub(read, () => ({ boot: "boot", registry, attribution: 1 }));
    await hub.subscribe("");
    hub.invalidateCatalog(false);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(2);
    hub.catalogContinuation(row.id, { status: "running", workspaceId: row.workspace_id });
    expect(notify).toHaveBeenCalledTimes(1);

    registry++;
    stale.resolve(catalogSnapshot([{ ...row, title: "Stale title" }]));
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(read).toHaveBeenCalledTimes(3);
    expect((await hub.subscribe("")).events[0]?.payload.live).toEqual({ sessions: [moved] });
  });

  it("coalesces title, archive and removal into scoped row changes", async () => {
    vi.useFakeTimers();
    const row = { id: "changed", workspace_id: "workspace", agent: "claude-code", archived: false };
    const removed = { ...row, id: "removed" };
    const catalog = (sessions: unknown[], complete = true) => ({
      live: { sessions, complete },
      items: [],
      completeItems: true,
    });
    const read = vi.fn().mockResolvedValue(catalog([row, removed]));
    const { hub, notify } = createHub(read);
    await hub.subscribe("");
    read.mockResolvedValue(catalog([{ ...row, title: "New title", archived: true }]));
    hub.invalidateCatalog(false);
    await vi.advanceTimersByTimeAsync(2500);
    expect(notify.mock.calls[0]?.[0].payload).toEqual({
      domains: ["catalog"],
      catalogPatch: {
        updates: [
          {
            sessionId: "changed",
            workspaceId: "workspace",
            auxiliary: false,
            title: "New title",
            archived: true,
          },
          { sessionId: "removed", workspaceId: "workspace", auxiliary: false, removed: true },
        ],
      },
    });
  });

  it.each(["removed", "moved", "detached"] as const)(
    "invalidates scoped summaries when a Worker is %s",
    (change) => {
      const lead = { id: "lead", workspace_id: "workspace", orchestration: { role: "lead" } };
      const worker = {
        id: "worker",
        workspace_id: "workspace",
        orchestration: { role: "worker", leadId: "lead" },
      };
      const next =
        change === "removed"
          ? []
          : change === "moved"
            ? [{ ...worker, workspace_id: "other" }]
            : [{ ...worker, orchestration: undefined }];
      const before = { sessions: [lead, worker] };
      expect(
        new SessionCatalogStream(before).reconcile(before, { sessions: [lead, ...next] }, false),
      ).toEqual({ domains: ["catalog"] });
    },
  );

  it("invalidates scoped summaries when a deletion-protected assignment appears", () => {
    const lead = { id: "lead", workspace_id: "workspace", orchestration: { role: "lead" } };
    const before = { sessions: [lead] };
    const worker = {
      id: "worker",
      workspace_id: "workspace",
      orchestrationDeleteProtected: true,
    };
    expect(
      new SessionCatalogStream(before).reconcile(before, { sessions: [lead, worker] }, false),
    ).toEqual({ domains: ["catalog"] });
  });

  it("audits indexed activity by identity so a newer timestamp and native turn update only one row", async () => {
    vi.useFakeTimers();
    const previousTime = "2026-11-26T01:00:00.000Z";
    const updatedAt = "2026-11-26T02:00:00.000Z";
    const idle = { id: "idle", workspace_id: "workspace", updated_at: previousTime };
    const worker = {
      id: "worker",
      workspace_id: "workspace",
      updated_at: previousTime,
      continuation: { status: "idle" },
    };
    const externalTurn = { status: "running", startedAt: updatedAt, turnId: "native-turn" };
    const catalog = (sessions: unknown[]) => ({
      live: { sessions },
      items: [],
      completeItems: true,
    });
    const read = vi.fn().mockResolvedValue(catalog([idle, worker]));
    const { hub, notify } = createHub(read);
    await hub.subscribe("");
    read.mockResolvedValue(
      catalog([{ ...worker, updated_at: updatedAt, continuation: null, externalTurn }, idle]),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(notify.mock.calls[0]?.[0].payload).toEqual({
      domains: ["catalog"],
      catalogPatch: {
        updates: [
          {
            sessionId: "worker",
            workspaceId: "workspace",
            auxiliary: false,
            continuation: null,
            updatedAt,
            externalTurn,
          },
        ],
      },
    });
    read.mockResolvedValue(catalog([{ ...worker, updated_at: updatedAt }, idle]));
    hub.catalogContinuation(worker.id, { status: "idle" });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(notify.mock.calls[1]?.[0].payload.catalogPatch.updates).toEqual([
      {
        sessionId: "worker",
        workspaceId: "workspace",
        auxiliary: false,
        continuation: worker.continuation,
        externalTurn: null,
      },
    ]);
  });

  it("reuses one reconciled projection for display, while authorization still reads fresh", async () => {
    vi.useFakeTimers();
    const first = { sessions: [{ id: "one", title: "Original" }] };
    const second = { sessions: [{ id: "one", title: "Changed" }] };
    const reader = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
    const catalog = new SessionCatalogRead();
    await expect(catalog.read(reader)).resolves.toBe(first);
    await expect(catalog.read(reader, { display: true })).resolves.toBe(first);
    expect(reader).toHaveBeenCalledOnce();

    await expect(catalog.read(reader)).resolves.toBe(second);
    await expect(catalog.read(reader, { display: true, fresh: true })).resolves.toBe(second);
    expect(reader).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(14_999);
    await expect(catalog.read(reader, { display: true })).resolves.toBe(second);
    expect(reader).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    await expect(catalog.read(reader, { display: true })).resolves.toBe(second);
    expect(reader).toHaveBeenCalledTimes(4);
  });

  it("proves a reused projection and computes read state separately for each reader", async () => {
    const scope = { boot: "boot", registry: 2, attribution: 3 };
    const catalog = new SessionCatalogRead(() => scope);
    const result = { sessions: [{ id: "session" }] };
    const load = vi.fn().mockResolvedValue(result);
    const project = (rows: unknown[], readerScope: string) =>
      rows.map((row) => ({ row, readerScope }));
    await catalog.read(load);
    for (const readerScope of ["local", "account:fixture"]) {
      await expect(
        catalog.readProjection(
          load,
          { catalogDisplay: true, catalogProof: true, assignmentScopeCheck: false, readerScope },
          project,
        ),
      ).resolves.toEqual({
        result: { sessions: [{ row: result.sessions[0], readerScope }] },
        scope,
      });
    }
    expect(load).toHaveBeenCalledOnce();
    await expect(catalog.read(load, { display: true })).resolves.toBe(result);
  });

  it.each(["registry", "attribution"] as const)(
    "rejects a marked projection whose %s changes before it completes",
    async (key) => {
      let scope = { boot: "boot", registry: 1, attribution: 1 };
      const catalog = new SessionCatalogRead(() => scope);
      const started = deferred<void>();
      const pending = deferred<{ sessions: unknown[] }>();
      const result = catalog.readProjection(
        () => {
          started.resolve();
          return pending.promise;
        },
        { catalogProof: true, assignmentScopeCheck: false },
        (rows) => rows,
      );
      await started.promise;
      scope = { ...scope, [key]: scope[key] + 1 };
      pending.resolve({ sessions: [] });
      await expect(result).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
    },
  );

  it("proves a catalog projection even when its directory revision changed during the read", async () => {
    const scope = { boot: "boot", registry: 1, attribution: 1 };
    const catalog = new SessionCatalogRead(() => scope);
    const started = deferred<void>();
    const pending = deferred<{ sessions: unknown[] }>();
    const result = catalog.readProjection(
      () => {
        started.resolve();
        return pending.promise;
      },
      { catalogProof: true, assignmentScopeCheck: false },
      (rows) => rows,
    );
    await started.promise;
    catalog.invalidate();
    pending.resolve({ sessions: [] });
    await expect(result).resolves.toEqual({ result: { sessions: [] }, scope });
  });

  it.each(["registry", "attribution", "index", "mutation"] as const)(
    "drops the completed projection and retires older reads when %s advances",
    async (change) => {
      let stamp = { boot: "boot", registry: 1, attribution: 1 };
      let index = 1n;
      const catalog = new SessionCatalogRead(
        () => stamp,
        () => index,
      );
      const first = { sessions: [{ id: "one" }] };
      const current = { sessions: [] };
      const pending = deferred<{ sessions: { id: string }[] }>();
      const reader = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(current);
      await catalog.read(reader);
      const earlier = catalog.read(reader);
      if (change === "index") index += 1n;
      else if (change === "mutation") catalog.invalidate();
      else stamp = { ...stamp, [change]: stamp[change] + 1 };
      const after = catalog.read(reader, { display: true });
      pending.resolve({ sessions: [{ id: "retired" }] });
      await earlier;
      await expect(after).resolves.toBe(current);
      await expect(catalog.read(reader, { display: true })).resolves.toBe(current);
      expect(reader).toHaveBeenCalledTimes(3);
    },
  );

  it("patches the cached activity without prolonging the full projection's lifetime", async () => {
    vi.useFakeTimers();
    const row = {
      id: "session",
      workspace_id: "workspace",
      agent: "claude-code",
      activityVersion: nextCatalogActivityVersion(),
      continuation: { status: "idle" },
    };
    const reader = vi.fn().mockResolvedValue({ sessions: [row] });
    const read = new SessionCatalogRead();
    await read.read(reader);
    vi.advanceTimersByTime(14_999);
    read.continuationChanged([
      {
        sessionId: row.id,
        workspaceId: row.workspace_id,
        agent: row.agent,
        auxiliary: false,
        activityVersion: nextCatalogActivityVersion(),
        continuation: { status: "running" },
      },
    ]);
    await expect(read.read(reader, { display: true })).resolves.toMatchObject({
      sessions: [{ continuation: { status: "running" } }],
    });
    expect(reader).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await read.read(reader, { display: true });
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("retires a cached projection when there is no subscribed catalog to reconcile the activity", async () => {
    const catalog = new SessionCatalogRead();
    const reader = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [{ id: "one", continuation: { status: "idle" } }] })
      .mockResolvedValueOnce({ sessions: [{ id: "one", continuation: { status: "running" } }] });
    const notify = vi.fn();
    const hub = new SessionStreamHub(
      "boot",
      async () => catalogSnapshot([]),
      notify,
      undefined,
      undefined,
      (updates, scope) => catalog.continuationChanged(updates, scope),
    );
    hubs.push(hub);
    await catalog.read(reader, { display: true });
    hub.catalogContinuation("one", { status: "running" });
    await expect(catalog.read(reader, { display: true })).resolves.toMatchObject({
      sessions: [{ continuation: { status: "running" } }],
    });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["scope", "workspace", "external turn", "overflow"])(
    "retires a cached projection before activity reconciliation for %s",
    async (change) => {
      vi.useFakeTimers();
      let scope = { boot: "boot", registry: 1, attribution: 1 };
      const rows = Array.from({ length: change === "overflow" ? 258 : 1 }, (_, index) => ({
        id: `session-${index}`,
        agent: "claude-code",
        workspace_id: "workspace",
        continuation: { status: "idle" },
        ...(change === "external turn" && { externalTurn: { turnId: "native" } }),
      }));
      const catalog = new SessionCatalogRead();
      const reader = vi.fn().mockResolvedValue({ sessions: rows });
      const hub = new SessionStreamHub(
        "boot",
        async () => catalogSnapshot(rows),
        vi.fn(),
        undefined,
        () => scope,
        (updates) => catalog.continuationChanged(updates),
      );
      hubs.push(hub);
      await hub.subscribe("");
      await catalog.read(reader);
      await catalog.read(reader, { display: true });
      expect(reader).toHaveBeenCalledOnce();
      if (change === "scope") scope = { ...scope, attribution: 2 };
      for (const row of rows) {
        hub.catalogContinuation(row.id, {
          status: "running",
          workspaceId: change === "workspace" ? "moved" : row.workspace_id,
        });
      }
      await catalog.read(reader, { display: true });
      expect(reader).toHaveBeenCalledTimes(2);
    },
  );

  it("shares a catalog read until a mutation, then waits for a fresh serialized projection", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const reader = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const catalog = new SessionCatalogRead();
    const before = catalog.read(reader);
    expect(catalog.read(reader)).toBe(before);
    const fenced = vi.fn(() => catalog.invalidate());
    await afterCatalogMutation("rename", { accepted: false }, true, fenced);
    await afterCatalogMutation("send", { accepted: true }, true, fenced);
    expect(fenced).not.toHaveBeenCalled();
    const accepted = { accepted: true };
    await expect(afterCatalogMutation("rename", accepted, true, fenced)).resolves.toBe(accepted);
    expect(fenced).toHaveBeenCalledOnce();
    const after = catalog.read(reader);
    const other = catalog.read(reader);
    await Promise.resolve();
    expect(reader).toHaveBeenCalledTimes(1);
    first.resolve("old");
    expect(await before).toBe("old");
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(2));
    second.resolve("new");
    expect(await Promise.all([after, other])).toEqual(["new", "new"]);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("replaces an in-flight catalog observation after newer managed activity", async () => {
    const started = deferred<void>();
    const first = deferred<{ sessions: { updated_at: string }[] }>();
    const newRow = { sessions: [{ updated_at: "2026-12-15T14:00:02Z" }] };
    const reader = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return first.promise;
      })
      .mockResolvedValueOnce(newRow);
    const catalog = new SessionCatalogRead();
    const earlier = catalog.read(reader, { display: true });
    const stale = expect(earlier).rejects.toThrow("catalog-stale");
    await started.promise;
    catalog.invalidate(true);
    const current = catalog.read(reader, { display: true });
    first.resolve({ sessions: [{ updated_at: "2026-12-15T14:00:01Z" }] });
    await stale;
    await expect(current).resolves.toEqual(newRow);
    await expect(catalog.read(reader, { display: true })).resolves.toEqual(newRow);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("uses a new projection for a scope check even without a known catalog mutation", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const checking = deferred<void>();
    const reader = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockImplementationOnce(() => {
        checking.resolve();
        return second.promise;
      });
    const catalog = new SessionCatalogRead();
    const earlier = catalog.read(reader);
    const firstCheck = catalog.read(reader, { fresh: true });
    const secondCheck = catalog.read(reader, { fresh: true });
    first.resolve("stale scope");
    await expect(earlier).resolves.toBe("stale scope");
    await checking.promise;
    second.resolve("current");
    await expect(Promise.all([firstCheck, secondCheck])).resolves.toEqual(["current", "current"]);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("updates one in-flight catalog projection for readers on both sides of a fast patch", async () => {
    const row = {
      id: "session",
      workspace_id: "workspace",
      agent: "claude-code",
      activityVersion: nextCatalogActivityVersion(),
      continuation: { status: "idle" },
    };
    const pending = deferred<Snapshot["live"]>();
    const reader = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ sessions: [] });
    const read = new SessionCatalogRead();
    const notify = vi.fn();
    const hub = new SessionStreamHub(
      "boot",
      async () => catalogSnapshot([row]),
      notify,
      undefined,
      undefined,
      (updates, scope) => updates && read.continuationChanged(updates, scope),
    );
    hubs.push(hub);
    await hub.subscribe("");
    await hub.subscribe("");
    const before = read.read(reader, { fresh: true });
    await Promise.resolve();
    hub.catalogContinuation(row.id, { workspaceId: row.workspace_id, status: "running" });
    expect(notify).toHaveBeenCalledTimes(2);
    const after = read.read(reader);
    pending.resolve({ sessions: [{ ...row, title: "New title from the full read" }] });

    const results = await Promise.all([before, after]);
    expect(reader).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toMatchObject({
        sessions: [{ title: "New title from the full read", continuation: { status: "running" } }],
      });
    }
  });

  it.each(["newer observation", "different workspace", "ambiguous id", "new scope"] as const)(
    "does not apply a fast patch to a full read with %s",
    async (scenario) => {
      const row = {
        id: "session",
        workspace_id: "workspace",
        agent: "claude-code",
        activityVersion: nextCatalogActivityVersion(),
        continuation: { status: "idle" },
      };
      const pending = deferred<Snapshot["live"]>();
      const reader = vi.fn(() => pending.promise);
      let scope = { boot: "boot", registry: 1, attribution: 1 };
      const read = new SessionCatalogRead(() => scope);
      const first = read.read(reader);
      await Promise.resolve();
      read.continuationChanged(
        [
          {
            sessionId: row.id,
            workspaceId: row.workspace_id,
            agent: row.agent,
            auxiliary: false,
            activityVersion: nextCatalogActivityVersion(),
            continuation: { status: "running" },
          },
        ],
        scope,
      );
      const newer = { ...row, activityVersion: nextCatalogActivityVersion() };
      const sessions = {
        "newer observation": [newer],
        "different workspace": [{ ...row, workspace_id: "other" }],
        "ambiguous id": [row, { ...row }],
        "new scope": [row],
      }[scenario];
      if (scenario === "new scope") scope = { ...scope, attribution: 2 };
      pending.resolve({ sessions });
      await expect(first).resolves.toEqual({ sessions });
      expect(reader).toHaveBeenCalledOnce();
    },
  );

  it("rejects a scope projection when the catalog was invalidated during the read", async () => {
    const stale = deferred<string>();
    const checking = deferred<void>();
    const reader = vi
      .fn()
      .mockImplementationOnce(() => {
        checking.resolve();
        return stale.promise;
      })
      .mockResolvedValueOnce("current");
    const catalog = new SessionCatalogRead();
    const verified = catalog.read(reader, { fresh: true });
    const normal = catalog.read(reader);
    await checking.promise;
    catalog.invalidate();
    stale.resolve("stale scope");
    await expect(verified).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
    await expect(normal).resolves.toBe("stale scope");
    await expect(catalog.read(reader, { fresh: true })).resolves.toBe("current");
  });

  it("shares only the in-flight read while keeping concurrent subscriptions independent", async () => {
    const firstRead = deferred<Snapshot>();
    const read = vi.fn(() => firstRead.promise);
    const { hub, notify, observed } = createHub(read);
    const firstPromise = hub.subscribe("session");
    const secondPromise = hub.subscribe("session");
    expect(read).toHaveBeenCalledTimes(1);

    firstRead.resolve(snapshot());
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.subscriptionId).not.toBe(second.subscriptionId);
    expect(first.events[0]?.subscriptionId).toBe(first.subscriptionId);
    expect(second.events[0]?.subscriptionId).toBe(second.subscriptionId);
    expect(observed).toHaveBeenCalledTimes(2);

    hub.unsubscribe(first.subscriptionId);
    hub.publish("session", "state", { status: "running" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0].subscriptionId).toBe(second.subscriptionId);

    await hub.subscribe("session");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "delivers reconciliation while a snapshot read is blocked (existing subscriber: %s)",
    async (existing) => {
      const history = deferred<Snapshot>();
      const read = vi.fn(() => history.promise);
      if (existing) read.mockResolvedValueOnce(snapshot());
      const { hub } = createHub(read);
      if (existing) await hub.subscribe("session");

      const opened = hub.subscribe("session");
      expect(read).toHaveBeenCalledTimes(existing ? 2 : 1);
      const checking = {
        sessionId: "session",
        status: "outcome-unknown",
        reconciliation: { phase: "reconciling" },
      };
      hub.publish("session", "state", checking, checking);

      expect((await opened).events).toMatchObject([
        {
          type: "snapshot",
          payload: {
            live: checking,
            items: existing ? snapshot().items : [],
            replaceItems: existing,
            preserveItemsOutsideCoverage: !existing,
          },
        },
      ]);
      history.resolve(snapshot());
    },
  );

  it("opens a guarded reconciliation seed without reading or sharing an unscoped baseline", async () => {
    const history = deferred<Snapshot>();
    const read = vi.fn(() => history.promise).mockResolvedValueOnce(snapshot());
    const { hub } = createHub(read);
    const inherited = await hub.subscribe("session");
    const guard = {
      workspaceId: "approved-workspace",
      current: vi.fn(() => true),
      check: vi.fn(async () => true),
    };
    const opened = hub.subscribe("session", inherited.cursor, guard);
    const state = { status: "idle", reconciliation: { phase: "reconciling" } };
    hub.publish("session", "state", {
      ...state,
      sessionId: "another",
      workspaceId: guard.workspaceId,
    });
    hub.publish("session", "state", { ...state, sessionId: "session" });
    await Promise.resolve();
    expect(guard.check).not.toHaveBeenCalled();
    const checking = { ...state, sessionId: "session", workspaceId: guard.workspaceId };
    hub.publish("session", "state", checking);
    const subscription = await opened;
    expect(read).toHaveBeenCalledTimes(2);
    expect(guard.check).toHaveBeenCalledOnce();
    expect(subscription.events).toMatchObject([
      { type: "snapshot", payload: { live: checking, items: [], replaceItems: false } },
    ]);
    expect(subscription.events[0]?.epoch).not.toBe(inherited.events[0]?.epoch);
    history.resolve(snapshot());
  });

  it("keeps a new running turn when an older reconciliation starts or settles", async () => {
    const idle = {
      sessionId: "session",
      workspaceId: "workspace",
      runtimeBootId: "boot",
      executionMode: "claude-managed",
      status: "idle",
      revision: 10,
      stopEnabled: false,
      reconciliation: null,
    };
    const history = deferred<Snapshot>();
    const read = vi.fn(() => history.promise).mockResolvedValueOnce({ ...snapshot(), live: idle });
    const { hub, notify } = createHub(read);
    const current = await hub.subscribe("session");
    const phase = (reconciliation: unknown) =>
      hub.publish(
        "session",
        "state",
        { reconciliation },
        { ...idle, reconciliation },
        undefined,
        true,
      );

    phase({ phase: "reconciling" });
    const running = { ...idle, status: "running", stopEnabled: true, revision: 12, turnId: "next" };
    hub.publish("session", "state", running, running);
    const opening = hub.subscribe("session");
    phase({ phase: "reconciling" });
    phase(null);
    expect(notify.mock.calls.map(([event]) => event.payload)).toEqual([
      { reconciliation: { phase: "reconciling" } },
      running,
      { reconciliation: { phase: "reconciling" } },
      { reconciliation: null },
    ]);
    expect((await opening).events[0]?.payload.live).toEqual(running);
    expect(hub.hasSubscribers(current.events[0]!.sessionId)).toBe(true);
    history.resolve({ ...snapshot(), live: idle });
  });

  it("publishes the new controls after verified cold recovery without a history reread", async () => {
    let live: Record<string, unknown> = {
      ...snapshot().live,
      executionMode: "claude-managed",
      executionLocation: null,
      status: "outcome-unknown",
      sendEnabled: false,
      reconciliation: null,
    };
    const read = vi.fn().mockResolvedValueOnce({ ...snapshot(), live });
    read.mockRejectedValue(new Error("history temporarily unavailable"));
    const { hub, notify } = createHub(read);
    const stream = await hub.subscribe("session");
    const state = new ClaudeReconciliationState();
    expect(
      await state.automatic(
        "session",
        async () => live,
        async () => {
          live = { ...live, status: "idle", sendEnabled: true };
          return true;
        },
        (id, type, patch, seed, phaseOnly) =>
          hub.publish(id, type, patch, seed, undefined, phaseOnly),
      ),
    ).toBe(true);
    expect(
      notify.mock.calls.filter(([event]) => event.type === "state").map(([event]) => event),
    ).toMatchObject([
      {
        subscriptionId: stream.subscriptionId,
        payload: { reconciliation: { phase: "reconciling" } },
      },
      {
        subscriptionId: stream.subscriptionId,
        payload: { status: "idle", sendEnabled: true, reconciliation: null },
      },
    ]);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(["revoked", "moved"] as const)(
    "does not expose a guarded reconciliation seed when scope is %s during recheck",
    async (change) => {
      const history = deferred<Snapshot>();
      const validating = deferred<void>();
      const check = deferred<boolean>();
      const { hub, observed } = createHub(() => history.promise);
      const guard = {
        workspaceId: "approved-workspace",
        current: vi.fn(() => true),
        release: vi.fn(),
        check: vi.fn(() => {
          validating.resolve();
          return check.promise;
        }),
      };
      const opened = hub.subscribe("session", undefined, guard);
      const state = {
        sessionId: "session",
        workspaceId: guard.workspaceId,
        reconciliation: { phase: "reconciling" },
      };
      hub.publish("session", "state", state);
      await validating.promise;
      if (change === "moved") {
        hub.publish("session", "state", { ...state, workspaceId: "unapproved" });
        hub.publish("session", "state", state);
      } else guard.current.mockReturnValue(false);
      check.resolve(true);
      expect((await opened).events).toMatchObject([
        {
          type: "invalidate",
          payload: { terminal: true, reason: REMOTE_ERROR_CODES.sessionScopeChanged },
        },
      ]);
      expect(guard.release).toHaveBeenCalledOnce();
      expect(observed).not.toHaveBeenCalled();
      history.resolve(snapshot());
    },
  );

  it("includes a guarded reconciliation ending that arrives while its scope is checked", async () => {
    const history = deferred<Snapshot>();
    const validating = deferred<void>();
    const validated = deferred<boolean>();
    const { hub } = createHub(() => history.promise);
    const guard = {
      workspaceId: "approved-workspace",
      current: () => true,
      check: () => {
        validating.resolve();
        return validated.promise;
      },
    };
    const opened = hub.subscribe("session", undefined, guard);
    const identity = { sessionId: "session", workspaceId: guard.workspaceId };
    hub.publish("session", "state", { ...identity, reconciliation: { phase: "reconciling" } });
    await validating.promise;
    const settled = { ...identity, reconciliation: { phase: "unconfirmed" } };
    hub.publish("session", "state", settled);
    hub.publish("session", "invalidate", { domains: ["capabilities"] });
    validated.resolve(true);
    const subscription = await opened;
    expect(subscription.events).toMatchObject([
      { type: "snapshot", payload: { live: settled, items: [], replaceItems: false } },
      { type: "invalidate", payload: { domains: ["capabilities"] } },
    ]);
    history.reject(new Error("transcript unavailable"));
  });

  it.each([{ phase: "unconfirmed" }, null])(
    "delivers the end of reconciliation to concurrent cold subscribers with broken history (%j)",
    async (reconciliation) => {
      vi.useFakeTimers();
      const history = deferred<Snapshot>();
      const checking = { ...snapshot().live, reconciliation: { phase: "reconciling" } };
      const settled = { ...snapshot().live, reconciliation };
      const broken = new Error("transcript unavailable");
      const read = vi.fn().mockRejectedValue(broken).mockReturnValueOnce(history.promise);
      const { hub, notify } = createHub(read);
      const first = hub.subscribe("session");
      const second = hub.subscribe("session");
      hub.publish("session", "state", checking, checking);
      hub.publish("session", "invalidate", { domains: ["capabilities"] });
      hub.publish("session", "state", settled, settled);
      hub.publish("session", "invalidate", { domains: ["capabilities"] });

      for (const opened of await Promise.all([first, second])) {
        expect(opened.events).toMatchObject([
          {
            type: "snapshot",
            seq: 0,
            subscriptionId: opened.subscriptionId,
            payload: { live: settled, items: [], replaceItems: false },
          },
          {
            type: "invalidate",
            seq: 1,
            cursor: opened.cursor,
            subscriptionId: opened.subscriptionId,
            payload: { domains: ["capabilities"] },
          },
        ]);
      }
      expect(read).toHaveBeenCalledTimes(1);
      history.reject(broken);
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(2);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("does not share reads across different sessions", async () => {
    const a = deferred<Snapshot>();
    const b = deferred<Snapshot>();
    const read = vi.fn((sessionId: string) => (sessionId === "a" ? a.promise : b.promise));
    const { hub } = createHub(read);
    const first = hub.subscribe("a");
    const second = hub.subscribe("b");
    b.resolve(snapshot("b"));
    expect((await second).events[0]?.sessionId).toBe("b");
    a.resolve(snapshot("a"));
    expect((await first).events[0]?.sessionId).toBe("a");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("immediately retries a failed shared read without retaining a failed subscription", async () => {
    const failed = deferred<Snapshot>();
    const read = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValue(snapshot());
    const { hub, observed } = createHub(read);
    const first = hub.subscribe("session");
    const second = hub.subscribe("session");
    const failures = Promise.allSettled([first, second]);
    failed.reject(new Error("temporary-owner-check-failure"));
    expect((await failures).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(hub.hasSubscribers("session")).toBe(false);
    expect(observed).not.toHaveBeenCalled();

    await hub.subscribe("session");
    expect(read).toHaveBeenCalledTimes(2);
    expect(hub.hasSubscribers("session")).toBe(true);
  });

  it("shares a poll with a concurrent subscription and preserves a newer published item", async () => {
    vi.useFakeTimers();
    const delayed = deferred<Snapshot>();
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValue(delayed.promise);
    const { hub, notify } = createHub(read);
    const first = await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(2);
    const secondPromise = hub.subscribe("session");
    hub.publish("session", "item-upsert", { id: "new", content: "newer event" });
    delayed.resolve(snapshot());
    const second = await secondPromise;
    expect(read).toHaveBeenCalledTimes(2);
    expect(second.events[0]?.payload.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "new", content: "newer event" })]),
    );
    expect(notify.mock.calls[0]?.[0].subscriptionId).toBe(first.subscriptionId);
  });

  it.each([
    { readMs: 200, delayMs: 800 },
    { readMs: 750, delayMs: 2_000 },
  ])("waits $delayMs ms after a successful $readMs ms detail poll", async ({ readMs, delayMs }) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    const started = deferred<void>();
    const delayed = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockImplementationOnce(() => {
        started.resolve();
        return delayed.promise;
      })
      .mockResolvedValue(snapshot());
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");

    await vi.advanceTimersByTimeAsync(250);
    await started.promise;
    await vi.advanceTimersByTimeAsync(readMs);
    expect(read).toHaveBeenCalledTimes(2);
    delayed.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["item-upsert", "state"] as const)(
    "keeps the poll delay when %s supersedes an in-flight detail read",
    async (type) => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
      const delayed = deferred<Snapshot>();
      const read = vi
        .fn()
        .mockResolvedValueOnce(snapshot())
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValue(snapshot());
      const { hub, notify } = createHub(read);
      await hub.subscribe("session");
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(2);

      const live = { status: "running", revision: 2 };
      if (type === "state") hub.publish("session", type, live, live);
      else hub.publish("session", type, { id: "new", content: "newer event" });
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type }));
      await vi.advanceTimersByTimeAsync(750);
      delayed.resolve(snapshot());
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_749);
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(3);
    },
  );

  it("uses the longer of the elapsed delay and the failure backoff", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    const delayed = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(delayed.promise)
      .mockRejectedValue(new Error("provider-read-failed"));
    const { hub } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(2);

    delayed.reject(new Error("slow provider read failed"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(499);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("publishes direct state and preserves a scope wake during an in-flight poll", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    const delayed = deferred<Snapshot>();
    const rechecking = deferred<void>();
    const rechecked = deferred<boolean>();
    const snapshotAfterScopeChange = { ...snapshot(), live: { status: "idle", revision: 3 } };
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue(snapshotAfterScopeChange);
    const { hub, notify } = createHub(read);
    const subscription = await hub.subscribe("session", undefined, {
      workspaceId: "approved-workspace",
      current: () => true,
      check: vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(() => {
          rechecking.resolve();
          return rechecked.promise;
        }),
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(750);
    const live = { status: "running", revision: 2 };
    hub.publish("session", "state", live, live);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subscriptionId: subscription.subscriptionId,
        type: "state",
        payload: live,
      }),
    );
    expect(read).toHaveBeenCalledTimes(2);

    hub.scopeChanged();
    await rechecking.promise;
    rechecked.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    delayed.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subscriptionId: subscription.subscriptionId,
        type: "snapshot",
        payload: expect.objectContaining({ live: snapshotAfterScopeChange.live }),
      }),
    );
  });

  it("keeps polling other sessions while a provider read stalls and then fails", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    const stalled = deferred<Snapshot>();
    const blocked = vi
      .fn()
      .mockResolvedValueOnce(snapshot("blocked"))
      .mockReturnValue(stalled.promise);
    let healthyRevision = 0;
    const read = (id: string) =>
      id === "blocked"
        ? blocked()
        : Promise.resolve({ ...snapshot(id), live: { revision: ++healthyRevision } });
    const { hub, notify } = createHub(read);
    await hub.subscribe("blocked");
    const healthy = await hub.subscribe("healthy");

    await vi.advanceTimersByTimeAsync(500);
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([event]) => [event.subscriptionId, event.payload.live])).toEqual([
      [healthy.subscriptionId, { revision: 2 }],
      [healthy.subscriptionId, { revision: 3 }],
    ]);

    blocked.mockResolvedValue(snapshot("blocked"));
    stalled.reject(new Error("provider-read-failed"));
    await vi.advanceTimersByTimeAsync(250);
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subscriptionId: healthy.subscriptionId,
        payload: expect.objectContaining({ live: { revision: 4 } }),
      }),
    );
    await vi.advanceTimersByTimeAsync(749);
    expect(blocked).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(blocked).toHaveBeenCalledTimes(3);
  });

  it("backs off repeated failures for only the affected source", async () => {
    vi.useFakeTimers();
    const failing = vi.fn().mockResolvedValueOnce(snapshot("failing"));
    failing.mockRejectedValue(new Error("provider-read-failed"));
    const healthy = vi.fn().mockResolvedValue(snapshot("healthy"));
    const { hub } = createHub((id) => (id === "failing" ? failing() : healthy()));
    await hub.subscribe("failing");
    await hub.subscribe("healthy");

    await vi.advanceTimersByTimeAsync(750);
    expect(failing).toHaveBeenCalledTimes(3);
    expect(healthy).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(250);
    expect(failing).toHaveBeenCalledTimes(4);
    expect(healthy).toHaveBeenCalledTimes(5);
  });

  it("starts a fresh read after the last subscriber leaves instead of reviving its pending poll", async () => {
    vi.useFakeTimers();
    const oldPoll = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(oldPoll.promise)
      .mockResolvedValueOnce(snapshot("fresh"));
    const { hub } = createHub(read);
    const first = await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(250);
    hub.unsubscribe(first.subscriptionId);
    const next = await hub.subscribe("session");
    expect(read).toHaveBeenCalledTimes(3);
    expect(next.events[0]?.payload.live).toEqual(expect.objectContaining({ sessionId: "fresh" }));
    oldPoll.resolve(snapshot("stale"));
  });

  it("does not join an older read after a published live state changes its revision", async () => {
    vi.useFakeTimers();
    const oldPoll = deferred<Snapshot>();
    const freshRead = deferred<Snapshot>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(oldPoll.promise)
      .mockReturnValueOnce(freshRead.promise);
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(250);
    hub.publish("session", "state", { status: "running" }, { status: "running" });
    const subscriptionPromise = hub.subscribe("session");
    expect(read).toHaveBeenCalledTimes(3);
    oldPoll.resolve(snapshot("old"));
    freshRead.resolve({ ...snapshot(), live: { status: "running", turnId: "active" } });
    const subscription = await subscriptionPromise;
    expect(subscription.events[0]?.payload.live).toEqual({ status: "running", turnId: "active" });
    expect(notify.mock.calls.map(([event]) => event.payload.live?.sessionId)).not.toContain("old");
  });

  it("replays the same cursor independently for concurrent subscribers", async () => {
    const secondRead = deferred<Snapshot>();
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValue(secondRead.promise);
    const { hub, notify } = createHub(read);
    const first = await hub.subscribe("session");
    hub.publish("session", "state", { status: "waiting" });
    const secondPromise = hub.subscribe("session", first.cursor);
    const thirdPromise = hub.subscribe("session", first.cursor);
    secondRead.resolve(snapshot());
    const [second, third] = await Promise.all([secondPromise, thirdPromise]);
    expect(read).toHaveBeenCalledTimes(2);
    for (const subscription of [second, third]) {
      expect(subscription.events).toEqual([
        expect.objectContaining({
          type: "state",
          subscriptionId: subscription.subscriptionId,
          payload: { status: "waiting" },
        }),
      ]);
    }
    hub.publish("session", "state", { status: "running" });
    expect(notify.mock.calls.map(([event]) => event.subscriptionId)).toEqual([
      first.subscriptionId,
      first.subscriptionId,
      second.subscriptionId,
      third.subscriptionId,
    ]);
  });

  it("continues fresh 250 ms polls when history is unchanged and recovers after read failure", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue(snapshot());
    const { hub, notify } = createHub(read);
    await hub.subscribe("session");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(5);
    expect(notify).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(new Error("temporary-owner-check-failure"));
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(6);
    expect(hub.hasSubscribers("session")).toBe(true);
    read.mockResolvedValue({ ...snapshot(), live: { status: "blocked" } });
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(7);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0].payload.live).toEqual({ status: "blocked" });
  });

  it.each(["native history", "live preview"])(
    "keeps one persisted tool row when %s arrives first",
    async (first) => {
      vi.useFakeTimers();
      const live = { status: "running", turnId: "bridge-turn", transcriptTurnId: "turn" };
      const native = {
        id: "toolu_shared",
        kind: "tool-summary",
        turn_id: "turn",
        tool_status: "completed",
      };
      const preview = {
        ...native,
        id: "claude-follower-tool:toolu_shared",
        tool_status: "running",
        ephemeral: true,
      };
      let items = first === "native history" ? [native] : [];
      const { hub, notify } = createHub(async () => ({ live, items, completeItems: false }));
      await hub.subscribe("session");
      hub.publish("session", "item-upsert", preview, live);
      if (first === "live preview") {
        expect(notify.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "item-upsert",
          payload: preview,
        });
        items = [native];
        await vi.advanceTimersByTimeAsync(250);
        expect(notify.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "snapshot",
          payload: { items: [native], removedItemIds: [preview.id], removedTurnIds: [] },
        });
      } else expect(notify).not.toHaveBeenCalled();

      hub.publish("session", "snapshot", {
        items: [],
        completeItems: false,
        replaceItemIds: [preview.id],
      });
      const event = notify.mock.calls.at(-1)?.[0];
      expect(event?.type).toBe("snapshot");
      expect(event?.payload.items).toEqual([native]);
      expect(event?.payload.removedItemIds).toEqual([preview.id]);
      expect(event?.payload.removedTurnIds).toEqual([]);
    },
  );

  it.each(["preview retirement", "native snapshot"])(
    "clears unpersisted tool previews without tombstoning their native IDs during %s",
    async (removal) => {
      vi.useFakeTimers();
      let status = "running";
      const { hub, notify } = createHub(async () => ({
        live: { status, turnId: "bridge-turn", transcriptTurnId: "turn" },
        items: [],
        completeItems: true,
      }));
      const subscription = await hub.subscribe("session");
      const preview = {
        id: "claude-follower-tool:toolu_unpersisted",
        kind: "tool-summary",
        turn_id: "turn",
        ephemeral: true,
      };
      hub.publish("session", "item-upsert", preview);
      await vi.advanceTimersByTimeAsync(250);
      expect(notify.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "snapshot",
        payload: { items: [preview], authoritativeTurnIds: [] },
      });

      if (removal === "preview retirement")
        hub.publish("session", "snapshot", { items: [], replaceItemIds: [preview.id] });
      else {
        status = "idle";
        await vi.advanceTimersByTimeAsync(250);
      }

      const retired = notify.mock.calls.at(-1)?.[0];
      expect(retired).toMatchObject({
        type: "snapshot",
        payload: {
          items: [],
          removedItemIds: [preview.id],
          removedTurnIds: [],
        },
      });
      const replay = await hub.subscribe("session", subscription.cursor);
      expect(replay.events.find((event) => event.cursor === retired.cursor)?.payload).toEqual(
        retired.payload,
      );
      const reset = await hub.subscribe("session", "outside-the-replay-window");
      expect(reset.events[0]?.payload.removedItemIds).toEqual([preview.id]);
    },
  );

  it("lets old Web retire an evicted preview without overwriting HTTP-only native history", async () => {
    const live = { status: "running", turnId: "bridge-turn", transcriptTurnId: "native-turn" };
    const native = {
      id: "toolu_http",
      kind: "tool-summary",
      turn_id: "native-turn",
      tool_status: "completed",
      attachment_count: 0,
      truncated: false,
    } satisfies ConversationEvent;
    const preview = {
      ...native,
      id: "claude-follower-tool:toolu_http",
      tool_status: "running",
      ephemeral: true,
    };
    const { hub, notify } = createHub(async () => ({ live, items: [], completeItems: false }));
    await hub.subscribe("session");
    hub.publish("session", "item-upsert", preview);
    const upsert = notify.mock.calls.at(-1)?.[0];
    // The released Web merge reads the wire IDs as-is and knows only
    // removedItemIds / removedTurnIds. Native history may be HTTP-only.
    const seen = mergeNativeCoverage([native], {
      items: [upsert?.payload],
      authoritativeTurnIds: [],
      removedTurnIds: [],
    });
    expect(seen).toEqual([native, preview]);

    hub.publish("session", "item-upsert", { id: "large-first", content: "x".repeat(600_000) });
    hub.publish("session", "item-upsert", { id: "large-second", content: "x".repeat(600_000) });
    hub.publish("session", "snapshot", { items: [] });
    expect(notify.mock.calls.at(-1)?.[0].payload.items).not.toContainEqual(preview);
    hub.publish("session", "snapshot", { items: [], replaceItemIds: [preview.id] });
    const retirement = notify.mock.calls.at(-1)?.[0].payload;
    expect(retirement).toMatchObject({
      preserveItemsOutsideCoverage: true,
      removedItemIds: [preview.id],
      removedTurnIds: [],
    });
    expect(
      mergeNativeCoverage(seen, {
        items: [],
        authoritativeTurnIds: retirement.authoritativeTurnIds,
        removedItemIds: retirement.removedItemIds,
        removedTurnIds: retirement.removedTurnIds,
        preserveItemsOutsideCoverage: retirement.preserveItemsOutsideCoverage,
      }),
    ).toEqual([native]);
  });

  it("keeps older pages through appends, and invalidates them when unretained history changes", async () => {
    vi.useFakeTimers();
    const row = (index: number) => ({
      id: String(index),
      turn_id: String(index),
      content: "x".repeat(16 * 1024),
    });
    let items = Array.from({ length: 75 }, (_, index) => row(index));
    const { hub, notify } = createHub(async () => ({ ...snapshot(), items }));
    const first = (await hub.subscribe("session")).events[0];
    const epoch = first.payload.historyCacheEpoch;
    expect(epoch).toEqual(expect.any(String));
    expect(first.payload.items).not.toContainEqual(row(0));

    items = [...items, row(75)];
    await vi.advanceTimersByTimeAsync(250);
    const appended = notify.mock.calls.at(-1)?.[0];
    expect(appended.payload.historyCacheEpoch).toBe(epoch);
    expect(appended.payload.items.at(-1)).toEqual(row(75));

    const ending = { ...row(75), turn_meta: { duration_ms: 40 } };
    items = [...items.slice(0, -1), ending, row(76)];
    hub.publish("session", "item-upsert", ending);
    hub.publish("session", "item-upsert", row(76));
    await vi.advanceTimersByTimeAsync(250);
    const afterLiveAppend = (await hub.subscribe("session")).events[0];
    expect(afterLiveAppend.payload.historyCacheEpoch).toBe(epoch);

    // This rewrite is outside the retained window. The tail can be unchanged,
    // but subscribers still need the new history epoch to drop the older copy.
    items = items.map((item) => (item.id === "0" ? { ...item, content: "rewritten" } : item));
    notify.mockClear();
    await vi.advanceTimersByTimeAsync(250);
    expect(notify).toHaveBeenCalled();
    const replaced = notify.mock.calls.at(-1)?.[0];
    expect(replaced.type).toBe("snapshot");
    expect(replaced.payload.historyCacheEpoch).not.toBe(epoch);
    expect(replaced.payload.items.at(-1)).toEqual(row(76));
  });

  it("cannot recreate a subscription after the hub closes during a read", async () => {
    const delayed = deferred<Snapshot>();
    const { hub, observed } = createHub(() => delayed.promise);
    const subscription = hub.subscribe("session");
    const rejection = expect(subscription).rejects.toThrow("session-stream-unavailable");
    hub.close();
    delayed.resolve(snapshot());
    await rejection;
    expect(hub.hasSubscribers("session")).toBe(false);
    expect(observed).not.toHaveBeenCalled();
  });

  it("counts pending subscribers toward the bounded subscription limit", async () => {
    const delayed = deferred<Snapshot>();
    const read = vi.fn(() => delayed.promise);
    const { hub } = createHub(read);
    const subscriptions = Array.from({ length: 128 }, () => hub.subscribe("session"));
    const overflow = hub.subscribe("session");
    const rejection = expect(overflow).rejects.toThrow("session-subscription-limit");
    delayed.resolve(snapshot());
    await rejection;
    await Promise.all(subscriptions);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
