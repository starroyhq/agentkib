import {
  createContext,
  createElement,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { InteractionDockItem, InteractionStaleState } from "./interaction-card";

/** How long a request whose submission was terminally refused stays visible and locked. */
export const TERMINAL_GONE_DURATION_MS = 5000;

export type TerminalGoneState = Extract<InteractionStaleState, "expired" | "handled-elsewhere">;

const MAX_RETAINED_SCOPES = 16;

interface ActiveBadgeRecord {
  item: InteractionDockItem;
  index: number;
  stale: TerminalGoneState;
  timer: ReturnType<typeof setTimeout>;
}

export interface TerminalGoneBucketSnapshot {
  activeGhosts: ReadonlyArray<{ item: InteractionDockItem; index: number }>;
  dismissedKeys: ReadonlySet<string>;
  focusKey?: string;
  lastStale?: TerminalGoneState;
  hadGone: boolean;
  expirationSeq: number;
}

const EMPTY_BUCKET_SNAPSHOT: TerminalGoneBucketSnapshot = Object.freeze({
  activeGhosts: Object.freeze([]),
  dismissedKeys: new Set<string>(),
  focusKey: undefined,
  lastStale: undefined,
  hadGone: false,
  expirationSeq: 0,
});

interface SessionBucket {
  authScope: string;
  /** Active 5-second locked badges; entries and their heavy items are freed as soon as they expire. */
  activeBadges: Map<string, ActiveBadgeRecord>;
  /** Lightweight request keys locked for the lifetime of this authorization scope. */
  dismissedKeys: Set<string>;
  focusKey?: string;
  lastStale?: TerminalGoneState;
  hadGone: boolean;
  deferredAnswered: boolean;
  expirationSeq: number;
  cachedSnapshot: TerminalGoneBucketSnapshot;
}

export interface TerminalGoneStore {
  subscribe: (listener: () => void) => () => void;
  snapshot: (authScope: string, sessionId: string) => TerminalGoneBucketSnapshot;
  markGone: (
    authScope: string,
    sessionId: string,
    item: InteractionDockItem,
    stale: TerminalGoneState,
    index: number,
    durationMs?: number,
  ) => void;
  isGone: (authScope: string, sessionId: string, key: string) => boolean;
  hasActiveGone: (authScope: string, sessionId: string) => boolean;
  deferAnswered: (authScope: string, sessionId: string) => void;
  consumeDeferredAnswered: (authScope: string, sessionId: string) => boolean;
  onBucketExpire: (authScope: string, sessionId: string, listener: () => void) => () => void;
  dispose: () => void;
}

/**
 * Authorization scope separating terminal-gone records across different origins, paired devices,
 * and host boot generations.
 */
export function terminalGoneAuthScope(
  origin: string | undefined,
  access:
    | { status?: string; bootId?: string | null; device?: { id?: string } | null }
    | null
    | undefined,
): string {
  const deviceId = access?.status === "approved" ? (access.device?.id ?? "") : "";
  const bootId = access?.bootId ?? "";
  return JSON.stringify([origin ?? "", deviceId, bootId]);
}

function bucketKeyOf(authScope: string, sessionId: string): string {
  return JSON.stringify([authScope, sessionId]);
}

function buildBucketSnapshot(bucket: SessionBucket): TerminalGoneBucketSnapshot {
  const activeGhosts: Array<{ item: InteractionDockItem; index: number }> = [];
  for (const badge of bucket.activeBadges.values()) {
    activeGhosts.push({ item: badge.item, index: badge.index });
  }
  return {
    activeGhosts,
    dismissedKeys: new Set(bucket.dismissedKeys),
    focusKey: bucket.focusKey,
    lastStale: bucket.lastStale,
    hadGone: bucket.hadGone,
    expirationSeq: bucket.expirationSeq,
  };
}

/**
 * Long-lived per-(authScope, sessionId, requestKey) store for terminally refused interactions.
 * Survives card unmounts when rows collapse/reopen or popovers close/reopen.
 * The 5-second timer only governs when the locked badge hides (freeing the item payload);
 * the lightweight request key lock stays retained for the authorization scope so stale
 * snapshots can never re-enable submission.
 */
export function createTerminalGoneStore(): TerminalGoneStore {
  const buckets = new Map<string, SessionBucket>();
  const scopeLastTouched = new Map<string, number>();
  const listeners = new Set<() => void>();
  const expireListeners = new Map<string, Set<() => void>>();
  let touchClock = 0;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const emitExpire = (bucketKey: string) => {
    const callbacks = expireListeners.get(bucketKey);
    if (!callbacks) return;
    for (const callback of [...callbacks]) callback();
  };

  const pruneRetiredScopes = (protectedScope: string) => {
    while (scopeLastTouched.size > MAX_RETAINED_SCOPES) {
      let oldestScope: string | undefined;
      let oldestTouch = Infinity;
      for (const [scope, touched] of scopeLastTouched) {
        if (scope === protectedScope || touched >= oldestTouch) continue;
        let hasActiveBadge = false;
        for (const bucket of buckets.values()) {
          if (bucket.authScope === scope && bucket.activeBadges.size > 0) {
            hasActiveBadge = true;
            break;
          }
        }
        if (!hasActiveBadge) {
          oldestTouch = touched;
          oldestScope = scope;
        }
      }
      if (oldestScope === undefined) break;
      scopeLastTouched.delete(oldestScope);
      for (const [key, bucket] of buckets) {
        if (bucket.authScope === oldestScope) buckets.delete(key);
      }
    }
  };

  const getOrCreateBucket = (authScope: string, bucketKey: string): SessionBucket => {
    scopeLastTouched.set(authScope, ++touchClock);
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        authScope,
        activeBadges: new Map(),
        dismissedKeys: new Set(),
        hadGone: false,
        deferredAnswered: false,
        expirationSeq: 0,
        cachedSnapshot: EMPTY_BUCKET_SNAPSHOT,
      };
      buckets.set(bucketKey, bucket);
      pruneRetiredScopes(authScope);
    }
    return bucket;
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    snapshot(authScope, sessionId) {
      return (
        buckets.get(bucketKeyOf(authScope, sessionId))?.cachedSnapshot ?? EMPTY_BUCKET_SNAPSHOT
      );
    },

    markGone(authScope, sessionId, item, stale, index, durationMs = TERMINAL_GONE_DURATION_MS) {
      const bucketKey = bucketKeyOf(authScope, sessionId);
      const bucket = getOrCreateBucket(authScope, bucketKey);
      const existingBadge = bucket.activeBadges.get(item.key);
      if (existingBadge) clearTimeout(existingBadge.timer);
      bucket.dismissedKeys.delete(item.key);
      const locked: InteractionDockItem = {
        ...item,
        enabled: false,
        stale,
        notice: undefined,
      };
      const badge: ActiveBadgeRecord = {
        item: locked,
        index: existingBadge?.index ?? index,
        stale,
        timer: setTimeout(() => {
          if (bucket.activeBadges.get(item.key) !== badge) return;
          bucket.activeBadges.delete(item.key);
          bucket.dismissedKeys.add(item.key);
          if (bucket.focusKey === item.key) bucket.focusKey = undefined;
          bucket.expirationSeq += 1;
          scopeLastTouched.set(authScope, ++touchClock);
          bucket.cachedSnapshot = buildBucketSnapshot(bucket);
          emit();
          emitExpire(bucketKey);
        }, durationMs),
      };
      bucket.activeBadges.set(item.key, badge);
      bucket.focusKey = item.key;
      bucket.lastStale = stale;
      bucket.hadGone = true;
      bucket.cachedSnapshot = buildBucketSnapshot(bucket);
      emit();
    },

    isGone(authScope, sessionId, key) {
      const bucket = buckets.get(bucketKeyOf(authScope, sessionId));
      return (
        bucket !== undefined && (bucket.activeBadges.has(key) || bucket.dismissedKeys.has(key))
      );
    },

    hasActiveGone(authScope, sessionId) {
      const bucket = buckets.get(bucketKeyOf(authScope, sessionId));
      return bucket !== undefined && bucket.activeBadges.size > 0;
    },

    deferAnswered(authScope, sessionId) {
      const bucket = getOrCreateBucket(authScope, bucketKeyOf(authScope, sessionId));
      bucket.deferredAnswered = true;
    },

    consumeDeferredAnswered(authScope, sessionId) {
      const bucket = buckets.get(bucketKeyOf(authScope, sessionId));
      if (!bucket || !bucket.deferredAnswered) return false;
      bucket.deferredAnswered = false;
      return true;
    },

    onBucketExpire(authScope, sessionId, listener) {
      const bucketKey = bucketKeyOf(authScope, sessionId);
      let set = expireListeners.get(bucketKey);
      if (!set) {
        set = new Set();
        expireListeners.set(bucketKey, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) expireListeners.delete(bucketKey);
      };
    },

    dispose() {
      for (const bucket of buckets.values()) {
        for (const badge of bucket.activeBadges.values()) {
          clearTimeout(badge.timer);
        }
        bucket.activeBadges.clear();
      }
    },
  };
}

const TerminalGoneStoreContext = createContext<TerminalGoneStore | undefined>(undefined);

/** Provides a long-lived `TerminalGoneStore` shared across nested home and menu bar surfaces. */
export function TerminalGoneStoreProvider({
  store,
  children,
}: {
  store?: TerminalGoneStore;
  children: ReactNode;
}) {
  const [localStore] = useState(() => (store ? undefined : createTerminalGoneStore()));
  const activeStore = store ?? localStore!;
  useEffect(() => {
    if (!localStore) return;
    return () => localStore.dispose();
  }, [localStore]);
  return createElement(TerminalGoneStoreContext, { value: activeStore }, children);
}

export function useOptionalTerminalGoneStore(): TerminalGoneStore | undefined {
  return use(TerminalGoneStoreContext);
}

/** Uses an explicit store, an ancestor provider's store, or a store owned by the calling host. */
export function useTerminalGoneStore(provided?: TerminalGoneStore): TerminalGoneStore {
  const contextStore = useOptionalTerminalGoneStore();
  const [localStore] = useState(() =>
    provided || contextStore ? undefined : createTerminalGoneStore(),
  );
  useEffect(() => {
    if (!localStore) return;
    return () => localStore.dispose();
  }, [localStore]);
  return provided ?? contextStore ?? localStore!;
}

export interface TerminalGoneInteractionsOptions {
  /** Long-lived store holding terminal-gone records across card mount/unmount cycles. */
  store?: TerminalGoneStore;
  /** Authorization scope separating different origins, paired devices, and host boot generations. */
  authScope?: string;
  /** Session identifier separating per-session request keys. */
  sessionId?: string;
  durationMs?: number;
  /** Called once when the last locked terminal item finishes its 5s badge countdown and nothing else waits. */
  onEmpty?: (info: { deferredAnswered: boolean }) => void;
}

export interface TerminalGoneInteractions<T extends InteractionDockItem> {
  /**
   * Current waiting items merged with per-request terminal locks:
   * - Requests inside their 5s terminal window stay visible with `enabled: false`, `stale` set,
   *   and `notice` cleared, whether the latest snapshot still lists them or dropped them.
   * - Requests whose 5s badge window already finished stay excluded even if a stale snapshot
   *   still lists them or the card unmounts and remounts, so they never become clickable again.
   */
  items: T[];
  /** Key of the most recently locked request while its terminal badge is active. */
  focusKey?: string;
  /** True while at least one submitted request is held in its 5s terminal badge window. */
  hasActiveGone: boolean;
  /** True when the last active badge expired on this mount and left nothing actionable. */
  closedAfterExpiry: boolean;
  /** Most recent terminal refusal state recorded for this session in the active auth scope. */
  lastStale?: TerminalGoneState;
  /** Lock a submitted request with its terminal stale state for `durationMs` (default 5s). */
  markGone: (item: T, stale: TerminalGoneState) => void;
  /** True when `key` is currently locked or already dismissed after a terminal refusal. */
  isGone: (key: string) => boolean;
  /** Synchronous check against the live store for whether any 5s badge window is still open. */
  isActiveGone: () => boolean;
  /** Defer marking the session answered until active 5s terminal badges finish. */
  deferAnswered: () => void;
}

/**
 * Shared per-request terminal-refusal hook for surfaces outside the session dock
 * (Desktop Home, Web Home, and Desktop Menu Bar).
 */
export function useTerminalGoneInteractions<T extends InteractionDockItem>(
  items: readonly T[],
  options: TerminalGoneInteractionsOptions = {},
): TerminalGoneInteractions<T> {
  const {
    store: explicitStore,
    authScope = "",
    sessionId = "",
    durationMs = TERMINAL_GONE_DURATION_MS,
    onEmpty,
  } = options;
  const store = useTerminalGoneStore(explicitStore);
  const bucketKey = bucketKeyOf(authScope, sessionId);
  const [closedBucketKey, setClosedBucketKey] = useState<string>();

  const itemsRef = useRef(items);
  const onEmptyRef = useRef(onEmpty);
  useEffect(() => {
    itemsRef.current = items;
    onEmptyRef.current = onEmpty;
  });

  const snapshot = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot(authScope, sessionId),
    () => EMPTY_BUCKET_SNAPSHOT,
  );

  useEffect(() => {
    return store.onBucketExpire(authScope, sessionId, () => {
      if (store.hasActiveGone(authScope, sessionId)) return;
      const hasActionable = itemsRef.current.some(
        (entry) => !store.isGone(authScope, sessionId, entry.key),
      );
      if (hasActionable) return;
      const deferredAnswered = store.consumeDeferredAnswered(authScope, sessionId);
      setClosedBucketKey(bucketKey);
      onEmptyRef.current?.({ deferredAnswered });
    });
  }, [store, authScope, sessionId, bucketKey]);

  const markGone = useCallback(
    (item: T, stale: TerminalGoneState) => {
      const recordedIndex = itemsRef.current.findIndex((entry) => entry.key === item.key);
      const index = recordedIndex >= 0 ? recordedIndex : snapshot.activeGhosts.length;
      setClosedBucketKey(undefined);
      store.markGone(authScope, sessionId, item, stale, index, durationMs);
    },
    [store, authScope, sessionId, durationMs, snapshot.activeGhosts.length],
  );

  const isGone = useCallback(
    (key: string) => store.isGone(authScope, sessionId, key),
    [store, authScope, sessionId],
  );

  const isActiveGone = useCallback(
    () => store.hasActiveGone(authScope, sessionId),
    [store, authScope, sessionId],
  );

  const deferAnswered = useCallback(
    () => store.deferAnswered(authScope, sessionId),
    [store, authScope, sessionId],
  );

  const mergedItems = useMemo(() => {
    const ghostByKey = new Map(snapshot.activeGhosts.map((entry) => [entry.item.key, entry]));
    const present = new Set<string>();
    const result: T[] = [];
    for (const item of items) {
      if (snapshot.dismissedKeys.has(item.key)) continue;
      present.add(item.key);
      const ghost = ghostByKey.get(item.key);
      result.push((ghost ? ghost.item : item) as T);
    }
    const vanishedGhosts = snapshot.activeGhosts
      .filter((entry) => !present.has(entry.item.key))
      .sort((a, b) => a.index - b.index);
    for (const entry of vanishedGhosts) {
      const targetIndex = Math.min(Math.max(0, entry.index), result.length);
      result.splice(targetIndex, 0, entry.item as T);
    }
    return result;
  }, [items, snapshot]);

  return {
    items: mergedItems,
    focusKey: snapshot.focusKey,
    hasActiveGone: snapshot.activeGhosts.length > 0,
    closedAfterExpiry: closedBucketKey === bucketKey,
    lastStale: snapshot.lastStale,
    markGone,
    isGone,
    isActiveGone,
    deferAnswered,
  };
}
