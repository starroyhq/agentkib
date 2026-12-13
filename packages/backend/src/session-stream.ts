import { createHash, randomUUID } from "node:crypto";
import {
  CLAUDE_FOLLOWER_TOOL_PREFIX,
  CONVERSATION_PROTOCOL_VERSION,
  conversationBlockIdentity,
  conversationBlockKey,
  nativeIdOfClaudeFollowerTool,
  orderConversationBlocks,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SESSION_EVENT_NOTIFICATION,
  type ScopeStamp,
  type SessionStreamEvent,
  type SessionSubscription,
} from "@agentkib/runtime-protocol";
import {
  bindNativeBlockRemovals,
  checkBlockFrame,
  mergePublishedSnapshotItems,
  occupiedBlockAddress,
  retainSnapshotBlockSource,
  retainedCoverage,
  SessionBlockProjection,
} from "./session-block-projection";
import {
  isReconciling,
  mergeReconciliationPhase,
  reconcilingSessionSnapshot,
  type SessionStreamSnapshot as Snapshot,
} from "./session-stream-reconciliation";
import {
  CATALOG_RECONCILE_MS,
  type CatalogContinuationUpdate,
  SessionCatalogStream,
  type SessionCatalogChange,
} from "./session-catalog-stream";
import { invalidatesContent } from "./session-history-invalidation";
import {
  SessionSnapshotCapacityError,
  SessionSnapshotReads,
  unavailableSessionSnapshot,
} from "./session-snapshot-reads";
import { openingInputId, readOpeningHistory } from "./session-stream-opening-history";

const MAX_SUBSCRIPTIONS = 128;
const MAX_REPLAY_EVENTS = 256;
const MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BATCH_BYTES = 32 * 1024;
const MAX_ITEM_COUNT = 4096;
const MAX_ITEM_BYTES = 1024 * 1024;
const MAX_REMOVED_IDENTITIES = 4096;
const MAX_REMOVED_BYTES = 256 * 1024;
const TEXT_BATCH_DELAY_MS = 20;
const SNAPSHOT_INTERVAL_MS = 250;
const SCOPE_RECHECK_INTERVAL_MS = 5_000;
const MAX_SNAPSHOT_RETRY_MS = 8_000;

interface HistoryPrefix {
  length: number;
  fingerprint: string;
}

interface CompleteHistoryCoverage {
  omitted?: HistoryPrefix;
  retained: Map<string | Record<string, unknown>, HistoryPrefix>;
}

type SourceKey = string | symbol;

export interface SessionSubscriptionScope {
  workspaceId: string;
  check(): Promise<boolean>;
  /** Captures any change to the admitted binding, even when it later changes back. */
  current(): boolean;
  release?(): void;
}

interface PendingScope {
  guard: SessionSubscriptionScope;
  key: symbol;
  moved?: boolean;
}

interface ScopedSource {
  readonly guard: SessionSubscriptionScope;
  revision: number;
  nextCheck: number;
  checking?: boolean;
  needsSnapshot?: boolean;
}

interface Source {
  key: SourceKey;
  sessionId: string;
  scope?: ScopedSource;
  subscribers: Set<string>;
  epoch: string;
  seq: number;
  historyRevision: number;
  snapshot: Snapshot;
  replay: SessionStreamEvent[];
  replayBytes: number;
  nextPollAt: number;
  catalog?: SessionCatalogStream;
  catalogActivityTimer?: ReturnType<typeof setTimeout>;
  polling?: boolean;
  waitingForReadSlotSince?: number;
  pollFailures?: number;
  removedItemIds: Set<string>;
  removedTurnIds: Set<string>;
  nativeRemovalScope?: string;
  blocks: SessionBlockProjection;
  completeHistory?: CompleteHistoryCoverage;
  historyCacheEpoch?: string;
  pendingProgress?: {
    text?: Record<string, unknown>;
    followerState?: Record<string, unknown>;
    timer: ReturnType<typeof setTimeout>;
  };
}

interface OpeningSource {
  readers: number;
  inputId?: string;
  reconciliationLive?: Record<string, unknown>;
  capabilitiesChanged?: true;
  baseline?: SessionStreamEvent;
}

interface Subscription {
  source: Source;
  delivered: number;
}

export function scopeTerminated(event: unknown): boolean {
  return (
    isRecord(event) &&
    event.type === "invalidate" &&
    isRecord(event.payload) &&
    event.payload.terminal === true &&
    event.payload.reason === REMOTE_ERROR_CODES.sessionScopeChanged
  );
}

export function isScopedSubscriptionRequest(value: unknown): boolean {
  if (!isRecord(value) || value.method !== RUNTIME_METHODS.sessionRequest) return false;
  const params = value.params;
  if (!isRecord(params) || !isRecord(params.host)) return false;
  const { scope, request } = params.host;
  return scope !== undefined && isRecord(request) && request.operation === "subscribe";
}

/** Catch scope changes after RPC fulfillment but before the transport can send its first frame. */
export function finalizeScopedSubscriptionReply(
  value: unknown,
  finalize: (result: SessionSubscription) => { result: SessionSubscription; stamp: ScopeStamp },
): unknown {
  if (!isRecord(value) || !isRecord(value.scope) || !isRecord(value.result)) return value;
  const { scope, result } = value;
  if (
    !isRecord(scope.session) ||
    typeof result.subscriptionId !== "string" ||
    typeof result.cursor !== "string" ||
    !Array.isArray(result.events) ||
    !result.events.length
  )
    return value;
  const { result: settled, stamp } = finalize(result as unknown as SessionSubscription);
  const changed = scopeTerminated(settled.events[0]);
  if (
    !changed &&
    stamp.boot === scope.boot &&
    stamp.registry === scope.registry &&
    stamp.attribution === scope.attribution
  )
    return value;
  return {
    ...value,
    scope: { ...scope, ...stamp, ...(changed && { session: { ...scope.session, changed: true } }) },
    result: settled,
  };
}

/** Bounded runtime event stream for native sessions; native history remains authoritative. */
export class SessionStreamHub {
  #sources = new Map<SourceKey, Source>();
  #subscriptions = new Map<string, Subscription>();
  #snapshotReads: SessionSnapshotReads;
  #opening = new Map<SourceKey, OpeningSource>();
  #pendingSubscriptions = 0;
  #pendingScopes = new Map<string, Set<PendingScope>>();
  #scopeRevision = 0;
  #timer: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(
    private readonly bootId: string,
    readSnapshot: (sessionId: string, signal: AbortSignal) => Promise<Snapshot>,
    private readonly notify: (event: SessionStreamEvent, continuationOnly?: true) => void,
    private readonly onSubscribed?: (sessionId: string) => void,
    private readonly catalogScope?: () => ScopeStamp,
    private readonly patchCatalog?: (
      updates: readonly CatalogContinuationUpdate[] | null,
      scope?: ScopeStamp,
    ) => void,
  ) {
    this.#snapshotReads = new SessionSnapshotReads(readSnapshot);
    this.#timer = setInterval(() => this.#poll(), SNAPSHOT_INTERVAL_MS);
    this.#timer.unref();
  }

  async subscribe(
    sessionId: string,
    afterCursor?: string,
    scope?: SessionSubscriptionScope,
  ): Promise<SessionSubscription> {
    let retained = false;
    try {
      if (this.#closed) throw new Error("session-stream-unavailable");
      if (sessionId.length > 256 || (scope && !sessionId)) throw new Error("invalid-session-id");
      if (this.#subscriptions.size + this.#pendingSubscriptions >= MAX_SUBSCRIPTIONS)
        throw new Error("session-subscription-limit");

      this.#pendingSubscriptions += 1;
      const pending = scope ? { guard: scope, key: Symbol(sessionId) } : undefined;
      const seeds = pending && (this.#pendingScopes.get(sessionId) ?? new Set<PendingScope>());
      if (seeds && pending) {
        seeds.add(pending);
        this.#pendingScopes.set(sessionId, seeds);
      }
      try {
        const result = await this.#subscribe(sessionId, afterCursor, pending);
        retained = !scopeTerminated(result.events[0]);
        return result;
      } finally {
        this.#pendingSubscriptions -= 1;
        if (seeds && pending) {
          seeds.delete(pending);
          if (!seeds.size) this.#pendingScopes.delete(sessionId);
        }
      }
    } finally {
      if (!retained) scope?.release?.();
    }
  }

  async #subscribe(
    sessionId: string,
    afterCursor: string | undefined,
    pending: PendingScope | undefined,
  ): Promise<SessionSubscription> {
    // A newly authorized stream cannot replay or reconcile a snapshot from an
    // earlier workspace binding, or reuse an unscoped subscriber's pending read.
    const guard = pending?.guard;
    const key = pending?.key ?? sessionId;
    const previousSource = this.#sources.get(key);
    const previousHistoryRevision = previousSource?.historyRevision;
    const scope = sessionId ? undefined : this.catalogScope?.();
    const opening = sessionId && !previousSource ? this.#beginOpening(key) : undefined;
    let seed;
    try {
      seed = await readOpeningHistory(opening, async () => {
        let seedError: unknown;
        // A running catalog subscription maintains one baseline for all observers.
        const read =
          previousSource && !sessionId
            ? Promise.resolve(previousSource.snapshot)
            : this.#snapshotReads.read(sessionId, previousSource, key);
        const snapshot = guard
          ? await read.catch((error: unknown) => {
              seedError = error;
              return undefined;
            })
          : await read;
        const valid =
          !guard || (!outsideWorkspace(guard, snapshot?.live) && (await this.#checkScope(guard)));
        return { snapshot, seedError, valid };
      });
    } finally {
      if (opening && --opening.readers === 0) this.#opening.delete(key);
    }
    let { snapshot } = seed;
    const { valid, seedError } = seed;
    if (this.#closed) throw new Error("session-stream-unavailable");
    if (!valid || pending?.moved || (guard && !this.#currentScope(guard)))
      return this.#terminatedSeed(sessionId);
    if (!snapshot) throw seedError;
    let source = this.#sources.get(key);
    if (!source) {
      // The reconciliation may settle before the read awakened by its start installs a source.
      if (opening?.reconciliationLive)
        snapshot = { ...snapshot, live: { ...snapshot.live, ...opening.reconciliationLive } };
      const blocks = new SessionBlockProjection(MAX_REMOVED_IDENTITIES);
      const removedItemIds = new Set<string>();
      const accepted = checkBlockFrame([], snapshot.items);
      if (accepted)
        snapshot = { ...snapshot, items: accepted, completeItems: false, authoritativeTurnIds: [] };
      const initialItems = blocks.project([], [...snapshot.items], removedItemIds);
      const retainedAll = this.#retainItems(initialItems);
      const completeItems = snapshot.completeItems && retainedAll;
      source = {
        key,
        sessionId,
        ...(guard && {
          scope: {
            guard,
            revision: this.#scopeRevision,
            nextCheck: Date.now() + SCOPE_RECHECK_INTERVAL_MS,
          },
        }),
        subscribers: new Set(),
        epoch: randomUUID(),
        seq: 0,
        historyRevision: 0,
        snapshot: {
          ...snapshot,
          items: initialItems,
          completeItems,
          authoritativeTurnIds: retainedCoverage(
            snapshot.authoritativeTurnIds,
            snapshot.items,
            initialItems,
          ),
        },
        replay: [],
        replayBytes: 0,
        nextPollAt: Date.now() + (sessionId ? SNAPSHOT_INTERVAL_MS : CATALOG_RECONCILE_MS),
        ...(!sessionId && {
          catalog: new SessionCatalogStream(snapshot.live, scope, () => this.patchCatalog?.(null)),
        }),
        removedItemIds,
        removedTurnIds: new Set(),
        nativeRemovalScope: snapshot.blockSourceScope,
        blocks,
        ...(snapshot.completeItems && !retainedAll ? { historyCacheEpoch: randomUUID() } : {}),
      };
      this.#recordCompleteCoverage(source, snapshot.items, snapshot.completeItems, initialItems);
      this.#boundRemoved(source);
      this.#sources.set(key, source);
      if (opening?.capabilitiesChanged) {
        opening.baseline = this.#event(
          sessionId,
          "",
          source,
          "snapshot",
          this.#snapshotPayload(source),
        );
        this.#append(sessionId, source, "invalidate", { domains: ["capabilities"] });
      }
    } else if (sessionId) {
      this.#flushProgress(sessionId, source);
      const previousCacheEpoch = source.historyCacheEpoch;
      const reconciled =
        source !== previousSource || source.historyRevision !== previousHistoryRevision
          ? source.snapshot
          : this.#reconcileSnapshot(source, snapshot);
      if (
        previousCacheEpoch === source.historyCacheEpoch &&
        JSON.stringify(source.snapshot) === JSON.stringify(reconciled)
      ) {
        // Keep the live object fresh even when its JSON projection is equal.
        source.snapshot = reconciled;
      } else this.#publishReadSnapshot(sessionId, source, reconciled);
      // A completed read replaces the history projection even when its JSON
      // happens to match. In-flight older reads must not be allowed to commit.
      source.historyRevision += 1;
    }

    const subscriptionId = randomUUID();
    const previousSequence = this.#sequence(afterCursor, source.epoch);
    const baseline =
      previousSequence === undefined && opening?.baseline?.epoch === source.epoch
        ? opening.baseline
        : undefined;
    const cursorSequence = previousSequence ?? baseline?.seq;
    const earliest = source.replay[0]?.seq ?? source.seq;
    const replayIsAvailable =
      cursorSequence !== undefined &&
      cursorSequence <= source.seq &&
      cursorSequence + 1 >= earliest;
    const events = replayIsAvailable
      ? [
          ...(baseline ? [baseline] : []),
          ...source.replay.filter((event) => event.seq > cursorSequence),
        ].map((event) => ({ ...event, subscriptionId }))
      : [
          this.#event(sessionId, subscriptionId, source, "snapshot", {
            ...this.#snapshotPayload(source),
          }),
        ];
    this.#subscriptions.set(subscriptionId, {
      source,
      delivered: source.seq,
    });
    source.subscribers.add(subscriptionId);
    if (sessionId) this.onSubscribed?.(sessionId);
    const last = events.at(-1);
    return {
      subscriptionId,
      events,
      cursor: last?.cursor ?? this.#cursor(source.epoch, source.seq),
    };
  }

  unsubscribe(subscriptionId: string): { removed: boolean } {
    const subscription = this.#subscriptions.get(subscriptionId);
    if (!subscription) return { removed: false };
    this.#subscriptions.delete(subscriptionId);
    const { source } = subscription;
    source.subscribers.delete(subscriptionId);
    if (!source.subscribers.size) {
      if (source.pendingProgress) clearTimeout(source.pendingProgress.timer);
      if (source.catalogActivityTimer) clearTimeout(source.catalogActivityTimer);
      this.#sources.delete(source.key);
      source.scope?.guard.release?.();
    }
    return { removed: true };
  }

  hasSubscribers(sessionId: string): boolean {
    return [...this.#sources.values()].some((source) => source.sessionId === sessionId);
  }

  scopeChanged(): void {
    this.#scopeRevision += 1;
    for (const source of this.#sources.values()) this.#recheckScope(source);
  }

  /** The local transport calls this synchronously immediately before returning the seed. */
  finalizeScopedSubscription(result: SessionSubscription): SessionSubscription {
    if (scopeTerminated(result.events[0])) return result;
    const source = this.#subscriptions.get(result.subscriptionId)?.source;
    if (source?.scope && this.#currentScope(source.scope.guard)) return result;
    this.unsubscribe(result.subscriptionId);
    const seed = result.events[0]!;
    const event = this.#terminalEvent(seed);
    return { subscriptionId: result.subscriptionId, events: [event], cursor: event.cursor };
  }

  #available(source: Source): boolean {
    return (
      !source.scope || (!source.scope.checking && source.scope.revision === this.#scopeRevision)
    );
  }

  #acceptPublication(
    source: Source,
    live?: Record<string, unknown>,
    payloadLive?: Record<string, unknown>,
  ): boolean {
    const scope = source.scope;
    if (!scope) return true;
    // A provider can announce a move before the next indexed attribution update.
    if (outsideWorkspace(scope.guard, live) || outsideWorkspace(scope.guard, payloadLive)) {
      this.#terminateSource(source);
      return false;
    }
    if (this.#available(source)) return true;
    scope.needsSnapshot = true;
    return false;
  }

  async #checkScope(guard: SessionSubscriptionScope): Promise<boolean> {
    try {
      return guard.current() && (await guard.check()) && guard.current();
    } catch {
      return false;
    }
  }

  #currentScope(guard: SessionSubscriptionScope): boolean {
    try {
      return guard.current();
    } catch {
      return false;
    }
  }

  #recheckScope(source: Source): void {
    const scope = source.scope;
    if (!scope) return;
    if (!this.#currentScope(scope.guard)) {
      this.#terminateSource(source);
      return;
    }
    if (scope.checking) return;
    const revision = this.#scopeRevision;
    scope.checking = true;
    // Drop queued frames and reject in-flight reads while attribution is uncertain.
    if (source.pendingProgress) {
      clearTimeout(source.pendingProgress.timer);
      source.pendingProgress = undefined;
      scope.needsSnapshot = true;
    }
    source.historyRevision++;
    void this.#checkScope(scope.guard).then((valid) => {
      if (this.#sources.get(source.key) !== source) return;
      scope.checking = false;
      if (!valid) {
        this.#terminateSource(source);
        return;
      }
      if (revision !== this.#scopeRevision) {
        this.#recheckScope(source);
        return;
      }
      scope.revision = revision;
      scope.nextCheck = Date.now() + SCOPE_RECHECK_INTERVAL_MS;
      source.nextPollAt = 0;
    });
  }

  #terminateSource(source: Source): void {
    for (const id of source.subscribers) {
      this.unsubscribe(id);
      this.notify(this.#terminate(source.sessionId, id, source.epoch, source.seq + 1));
    }
  }

  #terminalEvent(seed: SessionStreamEvent): SessionStreamEvent {
    return this.#terminate(seed.sessionId, seed.subscriptionId, seed.epoch, seed.seq);
  }

  #terminate(
    sessionId: string,
    subscriptionId: string,
    epoch: string,
    seq: number,
  ): SessionStreamEvent {
    return this.#event(sessionId, subscriptionId, { epoch, seq }, "invalidate", {
      reason: REMOTE_ERROR_CODES.sessionScopeChanged,
      terminal: true,
    });
  }

  #terminatedSeed(sessionId: string): SessionSubscription {
    const subscriptionId = randomUUID();
    const event = this.#terminate(sessionId, subscriptionId, randomUUID(), 0);
    return { subscriptionId, events: [event], cursor: event.cursor };
  }

  invalidateCatalog(full: boolean | "read-state" = true): void {
    this.#sources.get("")?.catalog?.invalidate(undefined, full);
  }

  catalogContinuation(sessionId: string, live: Record<string, unknown>): boolean {
    const source = this.#sources.get("");
    if (!source) {
      this.patchCatalog?.(null);
      return false;
    }
    const transition = source.catalog?.update(
      source.snapshot.live,
      sessionId,
      live,
      this.catalogScope?.(),
    );
    if (transition) this.#publishCatalogChange(source, transition, true);
    const pending = this.#scheduleCatalogActivity(source);
    return !!transition || pending;
  }

  #scheduleCatalogActivity(source: Source): boolean {
    const dueAt = source.catalog?.fastDueAt;
    if (dueAt === undefined) return false;
    if (source.catalogActivityTimer) return true;
    source.catalogActivityTimer = setTimeout(
      () => {
        source.catalogActivityTimer = undefined;
        if (this.#sources.get("") !== source) return;
        const ready = source.catalog?.takeFast(
          source.snapshot.live,
          Math.max(Date.now(), dueAt),
          this.catalogScope?.(),
        );
        if (ready) this.#publishCatalogChange(source, ready, true);
        this.#scheduleCatalogActivity(source);
      },
      Math.max(0, dueAt - Date.now()),
    );
    source.catalogActivityTimer.unref();
    return true;
  }

  publish(
    sessionId: string,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
    textItem?: Record<string, unknown>,
    reconciliationOnly = false,
  ): void {
    const payloadLive =
      type === "state"
        ? payload
        : type === "snapshot" && isRecord(payload.live)
          ? payload.live
          : undefined;
    const state = live ?? payload;
    this.#updateOpening(sessionId, type, payload, state, reconciliationOnly);
    for (const pending of this.#pendingScopes.get(sessionId) ?? []) {
      if (outsideWorkspace(pending.guard, live) || outsideWorkspace(pending.guard, payloadLive))
        pending.moved = true;
      if (!pending.moved && this.#currentScope(pending.guard))
        this.#updateOpening(pending.key, type, payload, state, reconciliationOnly);
    }
    for (const source of this.#sources.values()) {
      if (source.sessionId !== sessionId) continue;
      if (!this.#acceptPublication(source, live, payloadLive)) continue;
      const current = reconciliationOnly
        ? mergeReconciliationPhase(source.snapshot.live, state, payload)
        : live;
      if (reconciliationOnly && !current) continue;
      const checking = type === "state" && reconcilingSessionSnapshot(current ?? state);
      if (source.scope && checking) this.#snapshotReads.complete(source.key, checking);
      this.#publishSource(sessionId, source, type, payload, current, textItem);
    }
  }

  #updateOpening(
    key: SourceKey,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
    state: Record<string, unknown>,
    reconciliationOnly: boolean,
  ): void {
    const opening = this.#opening.get(key);
    const known = this.#sources.get(key)?.snapshot.live ?? opening?.reconciliationLive;
    const observed = reconciliationOnly ? mergeReconciliationPhase(known, state, payload) : state;
    if (!observed) return;
    if (opening && !this.#sources.has(key)) {
      if (type === "item-upsert") opening.inputId = openingInputId(payload) ?? opening.inputId;
      if (type === "state" && Object.hasOwn(state, "reconciliation"))
        opening.reconciliationLive = observed;
      if (
        type === "invalidate" &&
        Array.isArray(payload.domains) &&
        payload.domains.includes("capabilities")
      )
        opening.capabilitiesChanged = true;
    }
    const checking = type === "state" && reconcilingSessionSnapshot(observed);
    if (checking) this.#snapshotReads.complete(key, checking);
  }

  #publishSource(
    sessionId: string,
    source: Source,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
    textItem?: Record<string, unknown>,
  ): void {
    if (type === "text-delta") {
      this.#queueText(sessionId, source, payload, live, textItem);
      return;
    }
    const nativeId = type === "item-upsert" ? nativeToolIdOfPreview(payload) : undefined;
    if (
      nativeId &&
      source.snapshot.items.some((item) => item.id === nativeId && isNativeTool(item))
    )
      return;
    if (type === "state" && this.#queueFollowerProgress(sessionId, source, payload, live)) return;
    this.#flushProgress(sessionId, source);
    if (type === "snapshot" && Array.isArray(payload.items)) {
      source.historyRevision += 1;
      const rows = payload.items.filter(isRecord);
      const accepted = checkBlockFrame(source.snapshot.items, rows);
      const incoming = accepted ?? rows;
      const incomingIds = new Set(incoming.map((item) => item.id).filter(isString));
      const complete =
        payload.completeItems === true && !accepted && rows.length === payload.items.length;
      const replaceIds = new Set(
        !accepted && Array.isArray(payload.replaceItemIds)
          ? payload.replaceItemIds.filter(isString)
          : [],
      );
      // The bounded snapshot may already have evicted a preview that a client still holds.
      for (const id of replaceIds)
        if (id.startsWith(CLAUDE_FOLLOWER_TOOL_PREFIX)) source.removedItemIds.add(id);
      const previousItems = source.snapshot.items.filter((item) => isString(item.id));
      if (complete || replaceIds.size)
        for (const item of previousItems) {
          if (!complete && !replaceIds.has(item.id as string)) continue;
          if (incomingIds.has(item.id as string)) continue;
          source.removedItemIds.add(item.id as string);
          if (complete && isString(item.turn_id) && !nativeToolIdOfPreview(item))
            source.removedTurnIds.add(item.turn_id);
        }
      const publication = mergePublishedSnapshotItems(source, incoming, replaceIds, complete);
      const { blockSourceScope } = publication;
      const items = source.blocks.project(previousItems, publication.items, source.removedItemIds);
      for (const item of items) {
        if (isString(item.id)) source.removedItemIds.delete(item.id);
        if (isString(item.turn_id)) source.removedTurnIds.delete(item.turn_id);
      }
      const beforeRetention = [...items];
      const retainedAll = this.#retainItems(items);
      source.snapshot = {
        live: live ?? (isRecord(payload.live) ? payload.live : source.snapshot.live),
        items,
        completeItems: complete && retainedAll,
        ...(blockSourceScope && { blockSourceScope }),
        authoritativeTurnIds: retainedCoverage(
          source.snapshot.authoritativeTurnIds,
          beforeRetention,
          items,
        ),
      };
      this.#recordCompleteCoverage(source, complete ? incoming : beforeRetention, complete, items);
      this.#boundRemoved(source);
      this.#append(sessionId, source, "snapshot", this.#snapshotPayload(source));
      this.#broadcastLatest(source);
      return;
    }
    if (live) {
      source.snapshot = { ...source.snapshot, live };
      source.historyRevision += 1;
    }
    if (type === "item-upsert" && typeof payload.id === "string") {
      const block = conversationBlockKey(payload);
      if (occupiedBlockAddress(source.snapshot.items, payload.id, block)) return;
      if (payload.ephemeral === true && source.blocks.hasConfirmed(block)) return;
      source.historyRevision += 1;
      const previous = source.snapshot.items;
      const removedBefore = source.removedItemIds.size;
      let items: Record<string, unknown>[];
      if (block) {
        items = source.blocks.project(previous, [...previous, payload], source.removedItemIds);
      } else {
        items = [...previous];
        const index = items.findIndex((item) => item.id === payload.id);
        if (index >= 0) items[index] = payload;
        else items.push(payload);
      }
      const retainedAll = this.#retainItems(items, source.completeHistory);
      source.snapshot = {
        ...source.snapshot,
        items,
        completeItems: false,
        blockSourceScope: retainSnapshotBlockSource(source.snapshot.blockSourceScope, [payload]),
        authoritativeTurnIds: retainedAll ? source.snapshot.authoritativeTurnIds : [],
      };
      source.removedItemIds.delete(payload.id);
      if (typeof payload.turn_id === "string") source.removedTurnIds.delete(payload.turn_id);
      if (block && source.removedItemIds.size > removedBefore) {
        this.#boundRemoved(source);
        this.#append(sessionId, source, "snapshot", this.#snapshotPayload(source));
        this.#broadcastLatest(source);
        return;
      }
    }
    this.#append(sessionId, source, type, payload);
    this.#broadcastLatest(source);
  }

  aliasItem(
    sessionId: string,
    previousId: string,
    itemId: string,
    live: Record<string, unknown>,
  ): void {
    for (const source of this.#sources.values()) {
      if (source.sessionId !== sessionId) continue;
      if (!this.#acceptPublication(source, live)) continue;
      this.#aliasSource(sessionId, source, previousId, itemId, live);
    }
  }

  #aliasSource(
    sessionId: string,
    source: Source,
    previousId: string,
    itemId: string,
    live: Record<string, unknown>,
  ): void {
    if (previousId === itemId) return;
    const previous = source.snapshot.items.find((item) => item.id === previousId);
    if (!previous) return;
    source.historyRevision += 1;
    this.#flushProgress(sessionId, source);
    const replacement: Record<string, unknown> = { ...previous, id: itemId, ephemeral: false };
    const items = [...source.snapshot.items];
    const previousIndex = items.findIndex((item) => item.id === previousId);
    const targetIndex = items.findIndex((item) => item.id === itemId);
    // An old stdout alias confirms the address, but cannot prove the original API index.
    delete replacement.block_identity;
    const native = items[targetIndex];
    if (previousIndex >= 0)
      items[previousIndex] =
        native && native.ephemeral !== true && conversationBlockKey(native) ? native : replacement;
    if (targetIndex >= 0 && targetIndex !== previousIndex) items.splice(targetIndex, 1);
    const retainedAll = this.#retainItems(items, source.completeHistory);
    source.snapshot = {
      ...source.snapshot,
      live,
      completeItems: false,
      authoritativeTurnIds: retainedAll ? source.snapshot.authoritativeTurnIds : [],
      items,
    };
    source.removedItemIds.add(previousId);
    source.removedItemIds.delete(itemId);
    if (typeof replacement.turn_id === "string") source.removedTurnIds.delete(replacement.turn_id);
    this.#boundRemoved(source);
    this.#append(sessionId, source, "snapshot", this.#snapshotPayload(source));
    this.#broadcastLatest(source);
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
    for (const source of this.#sources.values()) {
      if (source.pendingProgress) clearTimeout(source.pendingProgress.timer);
      if (source.catalogActivityTimer) clearTimeout(source.catalogActivityTimer);
      source.scope?.guard.release?.();
    }
    this.#subscriptions.clear();
    this.#sources.clear();
    this.#snapshotReads.close();
    this.#opening.clear();
  }

  #beginOpening(key: SourceKey): OpeningSource {
    const opening = this.#opening.get(key) ?? { readers: 0 };
    opening.readers += 1;
    this.#opening.set(key, opening);
    return opening;
  }

  #poll(): void {
    if (this.#closed) return;
    const now = Date.now();
    // A view waiting for a session slot keeps its place across polls and scope rechecks.
    const sources = [...this.#sources.values()].sort(
      (a, b) => (a.waitingForReadSlotSince ?? now) - (b.waitingForReadSlotSince ?? now),
    );
    for (const source of sources) {
      const { sessionId, scope } = source;
      if (scope && scope.nextCheck <= now) this.#recheckScope(source);
      if (source.polling || !this.#available(source)) continue;
      const pending = source.catalog?.take(source.snapshot.live, now, this.catalogScope?.());
      if (pending && typeof pending === "object") this.#publishCatalogChange(source, pending);
      if (typeof pending !== "string" && source.nextPollAt > now) continue;
      // A slow provider read occupies only its own session's poll slot.
      void this.#pollSource(sessionId, source, now, pending === "refresh");
    }
  }

  #publishCatalogChange(
    source: Source,
    change: SessionCatalogChange,
    continuationOnly?: true,
  ): void {
    source.snapshot = { ...source.snapshot, live: change.live };
    this.patchCatalog?.(change.continuations, this.catalogScope?.());
    if (!change.payload) return;
    source.historyRevision += 1;
    this.#append("", source, "invalidate", change.payload);
    this.#broadcastLatest(source, continuationOnly);
  }

  async #pollSource(
    sessionId: string,
    source: Source,
    now: number,
    forceCatalog: boolean,
  ): Promise<void> {
    const started = performance.now();
    const historyRevision = source.historyRevision;
    let retryDelay = 0;
    source.nextPollAt = now + (sessionId ? SNAPSHOT_INTERVAL_MS : CATALOG_RECONCILE_MS);
    source.polling = true;
    source.catalog?.beginRead(this.catalogScope?.());
    try {
      const read = await this.#snapshotReads.read(sessionId, source);
      source.waitingForReadSlotSince = undefined;
      if (this.#sources.get(source.key) !== source || !this.#available(source)) return;
      source.pollFailures = 0;
      if (source.catalog) {
        const live = source.catalog.finishRead(
          read.live,
          source.snapshot.live,
          this.catalogScope?.(),
        );
        if (!live) {
          source.catalog.invalidate(undefined, forceCatalog);
          return;
        }
        const payload = source.catalog.reconcile(source.snapshot.live, live, forceCatalog);
        source.snapshot = { ...read, live };
        source.historyRevision += 1;
        if (payload) {
          this.#append(sessionId, source, "invalidate", payload);
          this.#broadcastLatest(source);
        }
        return;
      }
      if (source.historyRevision !== historyRevision) return;
      if (!this.#acceptPublication(source, read.live)) return;
      const previousCacheEpoch = source.historyCacheEpoch;
      const snapshot = this.#reconcileSnapshot(source, read);
      const unchanged =
        !source.scope?.needsSnapshot &&
        previousCacheEpoch === source.historyCacheEpoch &&
        JSON.stringify(source.snapshot) === JSON.stringify(snapshot);
      if (unchanged) return;
      if (source.scope) source.scope.needsSnapshot = false;
      this.#flushProgress(sessionId, source);
      source.historyRevision += 1;
      this.#publishReadSnapshot(sessionId, source, snapshot);
    } catch (error) {
      if (error instanceof SessionSnapshotCapacityError) {
        if (error.scope === "session") {
          source.waitingForReadSlotSince ??= now;
          source.nextPollAt = Math.min(source.nextPollAt, now);
        } else retryDelay = MAX_SNAPSHOT_RETRY_MS;
        return;
      }
      source.waitingForReadSlotSince = undefined;
      // Persistent provider errors should not spend a poll every 250 ms.
      const failures = (source.pollFailures ?? 0) + 1;
      source.pollFailures = failures;
      retryDelay = Math.min(
        MAX_SNAPSHOT_RETRY_MS,
        (sessionId ? SNAPSHOT_INTERVAL_MS : 2_000) * 2 ** (failures - 1),
      );
      if (!sessionId) {
        source.nextPollAt = Date.now() + retryDelay;
        if (forceCatalog) source.catalog?.invalidate(source.nextPollAt);
      } else if (
        failures >= 3 &&
        this.#sources.get(source.key) === source &&
        source.historyRevision === historyRevision &&
        this.#available(source) &&
        (!source.scope || this.#currentScope(source.scope.guard))
      ) {
        const unavailable = unavailableSessionSnapshot(source.snapshot);
        if (unavailable) this.#publishReadSnapshot(sessionId, source, unavailable);
      }
    } finally {
      // A scope recheck or a waiting view can keep the source due for the next poll.
      if (sessionId && source.nextPollAt > now) {
        const elapsedDelay = Math.min(2_000, Math.ceil((performance.now() - started) * 4));
        const nextPollAt = Date.now() + Math.max(elapsedDelay, retryDelay);
        source.nextPollAt = Math.max(source.nextPollAt, nextPollAt);
      }
      source.catalog?.cancelRead();
      source.polling = false;
    }
  }

  #publishReadSnapshot(sessionId: string, source: Source, snapshot: Snapshot): void {
    // A cold subscriber can miss the transition while its first snapshot is being installed.
    const missedReconcileEnd =
      source.snapshot.stateOnly &&
      !snapshot.stateOnly &&
      isReconciling(source.snapshot.live) &&
      !isReconciling(snapshot.live);
    source.snapshot = snapshot;
    this.#append(sessionId, source, "snapshot", this.#snapshotPayload(source));
    this.#broadcastLatest(source);
    if (missedReconcileEnd) {
      this.#append(sessionId, source, "invalidate", { domains: ["capabilities"] });
      this.#broadcastLatest(source);
    }
  }

  #append(
    sessionId: string,
    source: Source,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
  ): void {
    source.seq += 1;
    const event = this.#event(sessionId, "", source, type, payload);
    const bytes = Buffer.byteLength(JSON.stringify(event));
    source.replay.push(event);
    source.replayBytes += bytes;
    while (source.replay.length > MAX_REPLAY_EVENTS || source.replayBytes > MAX_REPLAY_BYTES) {
      const removed = source.replay.shift();
      if (removed) source.replayBytes -= Buffer.byteLength(JSON.stringify(removed));
    }
  }

  #progressBatch(sessionId: string, source: Source): NonNullable<Source["pendingProgress"]> {
    if (source.pendingProgress) return source.pendingProgress;
    const timer = setTimeout(() => this.#flushProgress(sessionId, source), TEXT_BATCH_DELAY_MS);
    timer.unref();
    return (source.pendingProgress = { timer });
  }

  #queueFollowerProgress(
    sessionId: string,
    source: Source,
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
  ): boolean {
    if (
      !live ||
      payload.executionMode !== "codex-follower" ||
      source.snapshot.live.executionMode !== "codex-follower"
    )
      return false;
    const previous = source.snapshot.live;
    if (JSON.stringify(previous) === JSON.stringify(live)) return true;
    if (followerControlState(previous) !== followerControlState(live)) return false;
    source.snapshot = { ...source.snapshot, live };
    source.historyRevision += 1;
    this.#progressBatch(sessionId, source).followerState = payload;
    return true;
  }

  #queueText(
    sessionId: string,
    source: Source,
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
    textItem?: Record<string, unknown>,
  ): void {
    const itemId = payload.itemId;
    const text = payload.text;
    const offset = payload.offset;
    const identity =
      payload.block_identity === undefined ? textItem?.block_identity : payload.block_identity;
    const block = conversationBlockKey({ kind: "agent-message", block_identity: identity });
    if (
      source.blocks.hasConfirmed(block) ||
      (identity === null && typeof itemId === "string" && source.removedItemIds.has(itemId))
    )
      return;
    if (
      typeof itemId !== "string" ||
      typeof text !== "string" ||
      !text ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      this.#flushProgress(sessionId, source);
      this.#append(sessionId, source, "snapshot", {
        live: live ?? source.snapshot.live,
        items: source.snapshot.items,
        replaceItems: true,
      });
      this.#broadcastLatest(source);
      return;
    }

    let items = [...source.snapshot.items];
    // Check both witnesses in the same bounded pass, even if the block is
    // encountered before the occupied address.
    let existingIndex = -1;
    for (const [index, candidate] of items.entries()) {
      if (candidate.id === itemId) {
        const key = conversationBlockKey(candidate);
        if (block && key && key !== block) return;
        if (existingIndex < 0) existingIndex = index;
        break;
      }
      if (existingIndex < 0 && block && conversationBlockKey(candidate) === block)
        existingIndex = index;
    }
    source.removedItemIds.delete(itemId);
    if (typeof payload.turnId === "string") source.removedTurnIds.delete(payload.turnId);
    const prior = existingIndex >= 0 ? items[existingIndex] : undefined;
    const priorBlock = prior && conversationBlockKey(prior);
    if (identity === null && priorBlock && prior?.ephemeral !== true) return;
    const sameItem = prior && (priorBlock === block || (identity === null && prior.id === itemId));
    const existing = sameItem ? prior : undefined;
    const content = typeof existing?.content === "string" ? existing.content : "";
    if (content.length !== offset) {
      // A history read can already contain bytes that arrived on the native
      // socket just before this delta. Keep that agreeing, fuller copy.
      if (
        textItem?.id === itemId &&
        typeof textItem.content === "string" &&
        content.startsWith(textItem.content)
      )
        return;
      if (identity !== undefined && textItem?.id !== itemId) {
        // A scoped block's offset cannot be recovered from the turn's aggregate text.
        if (identity === null && existing?.ephemeral === true)
          this.#publishSource(
            sessionId,
            source,
            "item-upsert",
            { ...existing, block_identity: null },
            live,
          );
        return;
      }
      this.#flushProgress(sessionId, source);
      const replacement =
        textItem?.id === itemId
          ? textItem
          : {
              id: itemId,
              kind: "agent-message",
              turn_id: payload.turnId ?? null,
              content: typeof live?.streamText === "string" ? live.streamText : content,
              attachment_count: 0,
              truncated: false,
              ephemeral: payload.ephemeral === true,
              ...(identity !== undefined && { block_identity: identity }),
            };
      if (existingIndex >= 0) items[existingIndex] = replacement;
      else items.push(replacement);
      if (block) items = orderConversationBlocks(items);
      const retainedAll = this.#retainItems(items, source.completeHistory);
      source.snapshot = {
        ...source.snapshot,
        live: live ?? source.snapshot.live,
        items,
        completeItems: false,
        blockSourceScope: retainSnapshotBlockSource(source.snapshot.blockSourceScope, [
          replacement,
        ]),
        authoritativeTurnIds: retainedAll ? source.snapshot.authoritativeTurnIds : [],
      };
      source.historyRevision += 1;
      this.#append(sessionId, source, "item-upsert", replacement);
      this.#broadcastLatest(source);
      return;
    }

    const item = {
      ...existing,
      ...(textItem?.id === itemId ? textItem : {}),
      id: itemId,
      kind: "agent-message",
      turn_id: payload.turnId ?? existing?.turn_id ?? null,
      content: content + text,
      attachment_count: 0,
      truncated: textItem?.truncated ?? existing?.truncated ?? false,
      ephemeral: payload.ephemeral === true,
      ...(identity !== undefined && { block_identity: identity }),
    };
    if (existingIndex >= 0) items[existingIndex] = item;
    else items.push(item);
    if (block) items = orderConversationBlocks(items);
    const retainedAll = this.#retainItems(items, source.completeHistory);
    source.snapshot = {
      ...source.snapshot,
      live: live ?? source.snapshot.live,
      items,
      completeItems: false,
      blockSourceScope: retainSnapshotBlockSource(source.snapshot.blockSourceScope, [item]),
      authoritativeTurnIds: retainedAll ? source.snapshot.authoritativeTurnIds : [],
    };
    source.historyRevision += 1;

    const pending = source.pendingProgress;
    const pendingPayload = pending?.text;
    const pendingText = typeof pendingPayload?.text === "string" ? pendingPayload.text : "";
    const contiguous =
      pendingPayload?.itemId === itemId &&
      pendingPayload?.turnId === payload.turnId &&
      pendingPayload?.ephemeral === payload.ephemeral &&
      conversationBlockKey({
        kind: "agent-message",
        block_identity: pendingPayload.block_identity,
      }) === block &&
      (pendingPayload.block_identity === null) === (identity === null) &&
      typeof pendingPayload.offset === "number" &&
      pendingPayload.offset + pendingText.length === offset;
    if (
      pending &&
      contiguous &&
      Buffer.byteLength(pendingText + text, "utf8") <= MAX_TEXT_BATCH_BYTES
    ) {
      pending.text = { ...pendingPayload, text: pendingText + text };
      return;
    }

    if (pendingPayload) this.#flushProgress(sessionId, source);
    this.#progressBatch(sessionId, source).text =
      identity !== payload.block_identity ? { ...payload, block_identity: identity } : payload;
    if (Buffer.byteLength(text, "utf8") >= MAX_TEXT_BATCH_BYTES)
      this.#flushProgress(sessionId, source);
  }

  #flushProgress(sessionId: string, source: Source): void {
    const pending = source.pendingProgress;
    if (!pending) return;
    clearTimeout(pending.timer);
    source.pendingProgress = undefined;
    if (pending.followerState) {
      this.#append(sessionId, source, "state", pending.followerState);
      this.#broadcastLatest(source);
    }
    if (pending.text) {
      this.#append(sessionId, source, "text-delta", pending.text);
      this.#broadcastLatest(source);
    }
  }

  #broadcastLatest(source: Source, continuationOnly?: true): void {
    const event = source.replay.at(-1);
    if (!event || !this.#available(source)) return;
    for (const subscriptionId of source.subscribers) {
      const subscription = this.#subscriptions.get(subscriptionId);
      if (!subscription || event.seq <= subscription.delivered) continue;
      const update = { ...event, subscriptionId };
      if (continuationOnly) this.notify(update, true);
      else this.notify(update);
      subscription.delivered = event.seq;
    }
  }

  #reconcileSnapshot(source: Source, next: Snapshot): Snapshot {
    if (next.stateOnly) return { ...source.snapshot, live: next.live };
    const blockScope = next.blockSourceScope;
    const replacedSource =
      blockScope && source.nativeRemovalScope && blockScope !== source.nativeRemovalScope;
    // Native snapshots own a whole transcript generation, including previews
    // without block IDs. A replacement cannot borrow an old live prefix.
    const previousItems = replacedSource ? [] : source.snapshot.items;
    const accepted = checkBlockFrame(previousItems, next.items);
    if (accepted)
      next = {
        ...next,
        items: [...previousItems, ...accepted],
        completeItems: false,
        authoritativeTurnIds: [],
      };
    bindNativeBlockRemovals(source, blockScope);
    const covered = new Set(next.authoritativeTurnIds ?? []);
    const previousRemovalCount = source.removedItemIds.size;
    const previous = new Map(previousItems.map((item) => [item.id, item]));
    let items = next.items.map((item) => {
      const live = previous.get(item.id);
      // A file can lag behind a live prefix even when no notification arrived
      // during this read. Verified native coverage still permits real rewrites.
      if (
        !covered.has(String(item.turn_id)) &&
        (item.ephemeral === true || !conversationBlockKey(item)) &&
        next.live.status !== "idle" &&
        item.turn_id === next.live.turnId &&
        live?.ephemeral === true &&
        live.kind === item.kind &&
        live.turn_id === item.turn_id &&
        typeof live.content === "string" &&
        typeof item.content === "string" &&
        live.content.length > item.content.length &&
        live.content.startsWith(item.content)
      )
        return { ...item, ...live };
      return item;
    });
    const ids = new Set(items.map((item) => item.id));
    let nativeToolIds: Set<unknown> | undefined;
    const activeTurn =
      next.live.status !== "idle" && typeof next.live.turnId === "string" ? next.live.turnId : null;
    const activeTranscriptTurn =
      next.live.status !== "idle" && typeof next.live.transcriptTurnId === "string"
        ? next.live.transcriptTurnId
        : null;
    for (const item of previousItems) {
      const previewScope =
        item.ephemeral === true && blockScope !== undefined
          ? conversationBlockIdentity(item.block_identity)?.scope
          : undefined;
      if (previewScope && previewScope !== blockScope && isString(item.id)) {
        source.removedItemIds.add(item.id);
        continue;
      }
      const nativeId = nativeToolIdOfPreview(item);
      if (nativeId && isString(item.id)) {
        nativeToolIds ??= new Set(next.items.filter(isNativeTool).map((item) => item.id));
        if (nativeToolIds.has(nativeId)) {
          source.removedItemIds.add(item.id);
          continue;
        }
      }
      if (
        item.ephemeral === true &&
        typeof item.id === "string" &&
        !ids.has(item.id) &&
        !covered.has(String(item.turn_id)) &&
        (!next.completeItems ||
          (activeTurn !== null && item.turn_id === activeTurn) ||
          (nativeId && activeTranscriptTurn !== null && item.turn_id === activeTranscriptTurn))
      )
        items.push(item);
    }
    items = source.blocks.project(previousItems, items, source.removedItemIds);
    const coveredIds = new Set(items.map((item) => item.id));
    let completeItems = next.completeItems;
    if (next.completeItems || covered.size) {
      const missingTurns = new Set<string>();
      for (const item of source.snapshot.items) {
        const authoritative = next.completeItems || covered.has(String(item.turn_id));
        if (authoritative && isString(item.id) && !coveredIds.has(item.id))
          source.removedItemIds.add(item.id);
        if (
          isString(item.turn_id) &&
          !nativeToolIdOfPreview(item) &&
          (next.completeItems || covered.has(item.turn_id)) &&
          !items.some((candidate) => candidate.turn_id === item.turn_id)
        )
          missingTurns.add(item.turn_id);
      }
      for (const turnId of missingTurns) source.removedTurnIds.add(turnId);
      for (const item of items) {
        if (typeof item.id === "string") source.removedItemIds.delete(item.id);
        if (typeof item.turn_id === "string") source.removedTurnIds.delete(item.turn_id);
      }
    }
    if (next.completeItems || covered.size || source.removedItemIds.size !== previousRemovalCount)
      this.#boundRemoved(source);
    const retainedAll = this.#retainItems(items);
    if (!retainedAll) completeItems = false;
    this.#recordCompleteCoverage(source, next.items, next.completeItems, items);
    return {
      ...next,
      items,
      completeItems,
      authoritativeTurnIds: retainedCoverage(next.authoritativeTurnIds, next.items, items),
    };
  }

  #recordCompleteCoverage(
    source: Source,
    items: Record<string, unknown>[],
    complete: boolean,
    retained: Record<string, unknown>[],
  ): void {
    const retainedIds = new Set(retained.map(historyItemIdentity));
    if (!complete) {
      const coverage = source.completeHistory;
      if (coverage)
        for (const [id, prefix] of coverage.retained)
          if (!retainedIds.has(id)) rememberOmittedHistory(coverage, prefix);
      return;
    }
    // Kept rows can be corrected or removed by ID. For rows no longer retained, verify the
    // corresponding ordered prefix, so appending to an unchanged history keeps older pages valid.
    const previous = source.completeHistory?.omitted;
    let omittedLength = items.length;
    while (omittedLength > 0 && retainedIds.has(historyItemIdentity(items[omittedLength - 1])))
      omittedLength -= 1;
    const coverage: CompleteHistoryCoverage = { retained: new Map() };
    const hash = createHash("sha256");
    let incompatible = !!previous && previous.length > items.length;
    for (const [index, item] of items.entries()) {
      hash.update(JSON.stringify(item));
      const length = index + 1;
      if (length === previous?.length || length >= omittedLength) {
        const fingerprint = hash.copy().digest("hex");
        if (length === previous?.length) incompatible = previous.fingerprint !== fingerprint;
        if (length === omittedLength) coverage.omitted = { length, fingerprint };
        else if (length > omittedLength)
          coverage.retained.set(historyItemIdentity(item), { length, fingerprint });
      }
    }
    if (incompatible) {
      source.historyCacheEpoch = randomUUID();
      source.removedItemIds.clear();
      source.removedTurnIds.clear();
    }
    source.completeHistory = coverage;
  }

  #retainItems(items: Record<string, unknown>[], coverage?: CompleteHistoryCoverage): boolean {
    const originalCount = items.length;
    let bytes = 0;
    let first = 0;
    const bounded: Array<{ item: Record<string, unknown>; size: number }> = [];
    const omit = (item: Record<string, unknown>) => {
      if (coverage)
        rememberOmittedHistory(coverage, coverage.retained.get(historyItemIdentity(item)));
    };
    if (coverage && originalCount > MAX_ITEM_COUNT)
      for (const item of items.slice(0, -MAX_ITEM_COUNT)) omit(item);
    for (const item of items.slice(-MAX_ITEM_COUNT)) {
      const size = Buffer.byteLength(JSON.stringify(item), "utf8");
      if (size > MAX_ITEM_BYTES) {
        omit(item);
        continue;
      }
      while (first < bounded.length && bytes + size > MAX_ITEM_BYTES) {
        const removed = bounded[first++];
        bytes -= removed.size;
        omit(removed.item);
      }
      bounded.push({ item, size });
      bytes += size;
    }
    items.splice(0, items.length, ...bounded.slice(first).map(({ item }) => item));
    return items.length === originalCount;
  }

  #boundRemoved(source: Source): void {
    const bytes = Buffer.byteLength(
      JSON.stringify([[...source.removedItemIds], [...source.removedTurnIds]]),
      "utf8",
    );
    if (
      source.removedItemIds.size + source.removedTurnIds.size > MAX_REMOVED_IDENTITIES ||
      bytes > MAX_REMOVED_BYTES
    ) {
      source.historyCacheEpoch = randomUUID();
      source.removedItemIds.clear();
      source.removedTurnIds.clear();
    }
  }

  #snapshotPayload(source: Source): Record<string, unknown> {
    return {
      live: source.snapshot.live,
      items: source.snapshot.items,
      replaceItems: !source.snapshot.stateOnly,
      preserveItemsOutsideCoverage: !source.snapshot.completeItems,
      authoritativeTurnIds: [
        ...new Set([
          ...(source.snapshot.authoritativeTurnIds ?? []),
          ...(source.snapshot.completeItems
            ? [
                ...new Set(
                  source.snapshot.items.flatMap((item) =>
                    typeof item.turn_id === "string" && !nativeToolIdOfPreview(item)
                      ? [item.turn_id]
                      : [],
                  ),
                ),
              ]
            : []),
        ]),
      ],
      removedItemIds: [...source.removedItemIds],
      removedTurnIds: [...source.removedTurnIds],
      ...(source.snapshot.blockSourceScope && {
        blockSourceScope: source.snapshot.blockSourceScope,
      }),
      ...(source.historyCacheEpoch ? { historyCacheEpoch: source.historyCacheEpoch } : {}),
    };
  }

  #event(
    sessionId: string,
    subscriptionId: string,
    source: Pick<Source, "epoch" | "seq">,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
  ): SessionStreamEvent {
    return {
      protocolVersion: CONVERSATION_PROTOCOL_VERSION,
      subscriptionId,
      sessionId,
      runtimeBootId: this.bootId,
      epoch: source.epoch,
      seq: source.seq,
      cursor: this.#cursor(source.epoch, source.seq),
      type,
      payload,
    };
  }

  #cursor(epoch: string, seq: number): string {
    return `${this.bootId}:${epoch}:${seq}`;
  }

  #sequence(cursor: string | undefined, epoch: string): number | undefined {
    if (!cursor || cursor.length > 1024) return undefined;
    const prefix = `${this.bootId}:${epoch}:`;
    if (!cursor.startsWith(prefix)) return undefined;
    const sequence = Number(cursor.slice(prefix.length));
    return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined;
  }
}

export function sessionStreamNotifier(
  notify: (method: string, event: SessionStreamEvent) => void,
  refreshHistory: (sessionId: string) => void,
) {
  return (event: SessionStreamEvent, continuationOnly?: true) => {
    notify(SESSION_EVENT_NOTIFICATION, event);
    if (!continuationOnly && invalidatesContent(event.type, event.payload.domains))
      refreshHistory(event.sessionId);
  };
}

function outsideWorkspace(
  scope: SessionSubscriptionScope,
  live: Record<string, unknown> | undefined,
): boolean {
  return live?.workspaceId !== undefined && live.workspaceId !== scope.workspaceId;
}

function isNativeTool(item: Record<string, unknown>): boolean {
  return item.kind === "tool-summary" && item.ephemeral !== true;
}

function nativeToolIdOfPreview(item: Record<string, unknown>): string | undefined {
  if (item.kind === "tool-summary" && item.ephemeral === true && isString(item.id))
    return nativeIdOfClaudeFollowerTool(item.id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function followerControlState(live: Record<string, unknown>): string {
  const { revision: _revision, usage: _usage, tokenUsage: _tokenUsage, ...control } = live;
  return JSON.stringify(control);
}

function historyItemIdentity(item: Record<string, unknown>): string | Record<string, unknown> {
  return isString(item.id) ? item.id : item;
}

function rememberOmittedHistory(coverage: CompleteHistoryCoverage, prefix?: HistoryPrefix): void {
  if (prefix && (!coverage.omitted || prefix.length > coverage.omitted.length))
    coverage.omitted = prefix;
}
