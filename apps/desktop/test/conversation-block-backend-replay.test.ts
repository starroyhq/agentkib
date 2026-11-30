import {
  createConversationStore,
  createHistoryPagination,
  applyHistoryPagination,
  beginHistoryPagination,
  historyPaginationCursor,
  groupConversationEvents,
  mergeNativeCoverage,
  mergeOrderedPersistedHistory,
  recordLatestHistoryPage,
  reconcileHistoryCoverage,
  rememberNativeBlockScopes,
  retainHistoryForSource,
  shouldRereadHistorySource,
  type HistoryPaginationTicket,
  type ConversationEvent,
  type ConversationEventPage,
  type NativeCoverage,
  type SessionStreamEvent as ConversationStreamEvent,
} from "@agentkib/conversation-state";
import {
  conversationBlockSourceScope,
  duplicateConversationBlocks,
  type SessionStreamEvent,
} from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import replay from "../../../packages/runtime-protocol/test/fixtures/conversation-block-replay.json";

type Frame = Pick<SessionStreamEvent, "type" | "payload"> & { sessionId?: string };
type Step =
  | { kind: "frame"; frame: Frame }
  | { kind: "history"; page: ConversationEventPage; older?: boolean; read?: number }
  | { kind: "page-read"; cursor: string; read: number }
  | { kind: "resume"; after: number }
  | { kind: "select"; sessionId: string }
  | {
      kind: "check";
      items: Partial<ConversationEvent>[];
      segments?: Array<{ kind: string; ids: string[] }>;
      cursor?: string;
      historyReads?: number;
    };
type Scenario = { name: string; sessionId: string; steps: Step[] };
type ReadSnapshot = {
  live: Record<string, unknown>;
  items: Record<string, unknown>[];
  completeItems: boolean;
  authoritativeTurnIds?: string[];
  blockSourceScope?: string;
};
type Coverage = Omit<NativeCoverage, "items">;

function emptyCoverage(): Coverage {
  return { authoritativeTurnIds: [], removedTurnIds: [] };
}

function coverageOf(event: Extract<ConversationStreamEvent, { type: "snapshot" }>): Coverage {
  const payload = event.payload;
  return {
    authoritativeTurnIds: payload.authoritativeTurnIds ?? [],
    authoritativeBlockScopes: rememberNativeBlockScopes(undefined, payload.items ?? []),
    snapshotBlockSourceScope: payload.blockSourceScope,
    removedTurnIds: payload.removedTurnIds ?? [],
    removedItemIds: payload.removedItemIds,
    preserveItemsOutsideCoverage: payload.preserveItemsOutsideCoverage,
    historyCacheEpoch: payload.historyCacheEpoch,
  };
}

it.each(replay.cases as Scenario[])(
  "projects the shared replay through the backend: $name",
  async ({ sessionId: initialSessionId, steps }) => {
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    const snapshots = new Map<string, ReadSnapshot>();
    let sessionId = initialSessionId;
    let store = createConversationStore(sessionId);
    let coverage = emptyCoverage();
    let history: ConversationEvent[] = [];
    let pagination = createHistoryPagination();
    const pageReads = new Map<number, HistoryPaginationTicket>();
    let subscription: string | undefined;
    const detachedEvents: SessionStreamEvent[] = [];
    let delivered: SessionStreamEvent[] = [];
    let historyReads = 0;
    type Checkpoint = {
      state: ReturnType<typeof store.getSnapshot>;
      coverage: Coverage;
      delivered: number;
    };
    const checkpoints: Checkpoint[] = [];
    const rewritesUnretainedHistory = steps.some(
      (step) => step.kind === "frame" && typeof step.frame.payload.historyCacheEpoch === "string",
    );

    const dispatch = (raw: SessionStreamEvent) => {
      const event = raw as ConversationStreamEvent;
      if (event.type === "snapshot" && event.payload.items)
        expect(duplicateConversationBlocks(event.payload.items)).toBe(0);
      const previous = store.getSnapshot();
      delivered.push(raw);
      const next = store.dispatch(event, pagination.nativeBlockScopes, pagination.blockSourceScope);
      expect(next.resyncRequired).toBeUndefined();
      if (event.type === "snapshot") {
        if (
          shouldRereadHistorySource(
            pagination,
            event.payload.blockSourceScope,
            next.blockSourceScope,
          )
        )
          historyReads++;
        const advertised = conversationBlockSourceScope(event.payload.blockSourceScope);
        if (next.items === previous.items || (advertised && advertised !== next.blockSourceScope))
          return;
        const updated = coverageOf(event);
        if (updated.historyCacheEpoch && updated.historyCacheEpoch !== coverage.historyCacheEpoch) {
          history = [];
          pagination = createHistoryPagination();
        }
        coverage = updated;
      }
    };
    const hub = new SessionStreamHub(
      "fixture-runtime",
      async (id) => {
        const snapshot = snapshots.get(id);
        if (!snapshot) throw new Error("Replay requires a provider snapshot before subscribing");
        return snapshot;
      },
      (event) => {
        if (event.subscriptionId === subscription) dispatch(event);
        else detachedEvents.push(event);
      },
    );

    try {
      for (const step of steps) {
        switch (step.kind) {
          case "frame": {
            const { type, payload, sessionId: target = sessionId } = step.frame;
            if (target !== sessionId) {
              const before = store.getSnapshot();
              const start = detachedEvents.length;
              hub.publish(target, type, payload);
              expect(detachedEvents.length).toBeGreaterThan(start);
              for (const event of detachedEvents.slice(start)) {
                expect(event.sessionId).toBe(target);
                expect(store.dispatch(event as ConversationStreamEvent)).toBe(before);
              }
              break;
            }
            if (type === "snapshot") {
              const generation = payload.historyCacheEpoch;
              const previousGeneration = coverage.historyCacheEpoch;
              const items = payload.items as Record<string, unknown>[];
              const completeItems = payload.completeItems === true;
              // Force a prefix outside the real hub's bounded snapshot. The
              // fixture's cache generation names stand for changes to that prefix.
              const omitted =
                rewritesUnretainedHistory && sessionId === initialSessionId
                  ? [
                      {
                        id: "fixture-omitted-row",
                        content: String(generation) + "x".repeat(1024 ** 2),
                      },
                    ]
                  : [];
              const snapshot = {
                live: payload.live as Record<string, unknown>,
                items: [...omitted, ...items],
                completeItems,
                authoritativeTurnIds: payload.authoritativeTurnIds as string[] | undefined,
                blockSourceScope: payload.blockSourceScope as string | undefined,
              };
              snapshots.set(sessionId, snapshot);
              if (subscription) {
                if (snapshot.blockSourceScope) {
                  // A verified scope comes from the provider read, not from a push.
                  await vi.advanceTimersByTimeAsync(250);
                  expect(delivered.at(-1)?.payload.blockSourceScope).toBe(
                    snapshot.blockSourceScope,
                  );
                } else hub.publish(sessionId, type, { ...payload, ...snapshot });
              } else {
                const opened = await hub.subscribe(sessionId);
                subscription = opened.subscriptionId;
                for (const event of opened.events) dispatch(event);
              }
              if (generation) {
                expect(previousGeneration).toEqual(expect.any(String));
                expect(coverage.historyCacheEpoch).toEqual(expect.any(String));
                expect(coverage.historyCacheEpoch).not.toBe(previousGeneration);
              }
            } else {
              expect(subscription).toBeDefined();
              hub.publish(sessionId, type, payload);
              if (type === "text-delta") await vi.advanceTimersByTimeAsync(20);
            }
            checkpoints.push({ state: store.getSnapshot(), coverage, delivered: delivered.length });
            break;
          }
          case "page-read": {
            const ticket = beginHistoryPagination(pagination, step.cursor);
            expect(ticket).toBeDefined();
            pageReads.set(step.read, ticket!);
            break;
          }
          case "history": {
            if (step.older) {
              const ticket = pageReads.get(step.read!);
              expect(ticket).toBeDefined();
              pageReads.delete(step.read!);
              if (applyHistoryPagination(pagination, ticket!, step.page))
                history = mergeOrderedPersistedHistory(
                  history,
                  step.page.events,
                  "older",
                  false,
                  ticket!.beforeItemIds,
                  ticket!.afterItemIds,
                );
              break;
            }
            const previousSource = pagination.blockSourceScope;
            recordLatestHistoryPage(pagination, step.page);
            const nextCoverage = {
              ...coverage,
              historyPagination: pagination,
              items: store.getSnapshot().items,
            };
            const replacedSource = reconcileHistoryCoverage(nextCoverage, previousSource);
            coverage = nextCoverage;
            history = mergeOrderedPersistedHistory(
              replacedSource ? [] : retainHistoryForSource(history, pagination),
              step.page.events,
              "latest",
            );
            store.reconcileNativeBlockScopes(
              pagination.nativeBlockScopes,
              pagination.blockSourceScope,
              replacedSource,
            );
            store.rememberNativeBlocks(step.page.events);
            break;
          }
          case "resume": {
            const checkpoint = checkpoints[step.after - 1];
            expect(checkpoint?.state.cursor).toEqual(expect.any(String));
            const previousSubscription = subscription!;
            const expected = delivered.slice(checkpoint.delivered).map(({ cursor }) => cursor);
            expect(expected.length).toBeGreaterThan(0);
            subscription = undefined;
            const resumed = await hub.subscribe(sessionId, checkpoint.state.cursor);
            hub.unsubscribe(previousSubscription);
            subscription = resumed.subscriptionId;
            store = createConversationStore(sessionId, checkpoint.state);
            coverage = checkpoint.coverage;
            expect(resumed.events.map(({ cursor }) => cursor)).toEqual(expected);
            for (const event of resumed.events) dispatch(event);
            break;
          }
          case "select":
            // Keep the old stream open so a late notification can reach this
            // client after it has selected a separate session with reused IDs.
            subscription = undefined;
            sessionId = step.sessionId;
            store = createConversationStore(sessionId);
            coverage = emptyCoverage();
            history = [];
            pagination = createHistoryPagination();
            pageReads.clear();
            delivered = [];
            checkpoints.length = 0;
            break;
          case "check": {
            const items = mergeNativeCoverage(history, {
              ...coverage,
              historyPagination: pagination,
              items: store.getSnapshot().items,
            });
            expect(duplicateConversationBlocks(items)).toBe(0);
            expect(items).toEqual(step.items.map((item) => expect.objectContaining(item)));
            if (step.cursor !== undefined)
              expect(historyPaginationCursor(pagination)).toBe(step.cursor);
            if (step.historyReads !== undefined) expect(historyReads).toBe(step.historyReads);
            if (step.segments)
              expect(
                groupConversationEvents(items).flatMap(({ segments }) =>
                  segments.map(({ kind, events }) => ({ kind, ids: events.map(({ id }) => id) })),
                ),
              ).toEqual(step.segments);
            break;
          }
        }
      }
    } finally {
      hub.close();
      vi.useRealTimers();
    }
  },
);
