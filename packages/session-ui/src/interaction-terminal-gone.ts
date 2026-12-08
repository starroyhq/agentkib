import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InteractionDockItem, InteractionStaleState } from "./interaction-card";

/** How long a request whose submission was terminally refused stays visible and locked. */
export const TERMINAL_GONE_DURATION_MS = 5000;

export type TerminalGoneState = Extract<InteractionStaleState, "expired" | "handled-elsewhere">;

interface TerminalGhostEntry<T extends InteractionDockItem> {
  scope?: string;
  item: T;
  index: number;
}

interface DismissedEntry {
  scope?: string;
  key: string;
}

export interface TerminalGoneInteractionsOptions {
  /** Resets tracked terminal state when switching to a different session. */
  resetKey?: string;
  durationMs?: number;
  /** Called once when the last locked terminal item finishes its countdown and nothing else waits. */
  onEmpty?: () => void;
}

export interface TerminalGoneInteractions<T extends InteractionDockItem> {
  /**
   * Current waiting items merged with per-request terminal locks:
   * - Requests inside their terminal window stay visible with `enabled: false`, `stale` set,
   *   and `notice` cleared, whether the latest snapshot still lists them or dropped them.
   * - Requests whose terminal window already finished stay excluded even if a stale snapshot
   *   still lists them, so they never become clickable again.
   */
  items: T[];
  /** Key of the most recently locked request while its terminal card is active. */
  focusKey?: string;
  /** True while at least one submitted request is held in its terminal lock window. */
  hasActiveGone: boolean;
  /** True once at least one submitted request in the current scope was marked terminally gone. */
  hadGone: boolean;
  /** Lock a submitted request with its terminal stale state for `durationMs` (default 5s). */
  markGone: (item: T, stale: TerminalGoneState) => void;
  /** True when `key` is currently locked or already dismissed after a terminal refusal. */
  isGone: (key: string) => boolean;
}

/**
 * Shared per-request terminal-refusal state for surfaces outside the session dock
 * (Desktop Home, Web Home, and Desktop Menu Bar).
 */
export function useTerminalGoneInteractions<T extends InteractionDockItem>(
  items: readonly T[],
  options: TerminalGoneInteractionsOptions = {},
): TerminalGoneInteractions<T> {
  const { resetKey, durationMs = TERMINAL_GONE_DURATION_MS, onEmpty } = options;
  const [ghosts, setGhosts] = useState<Array<TerminalGhostEntry<T>>>([]);
  const [dismissed, setDismissed] = useState<DismissedEntry[]>([]);
  const [focusState, setFocusState] = useState<{ scope?: string; key: string }>();
  const [goneScope, setGoneScope] = useState<{ scope?: string; active: boolean }>({
    scope: resetKey,
    active: false,
  });
  const [expiration, setExpiration] = useState<{ scope?: string; seq: number }>({
    scope: resetKey,
    seq: 0,
  });

  const itemsRef = useRef(items);
  const resetKeyRef = useRef(resetKey);
  const onEmptyRef = useRef(onEmpty);
  const goneKeysRef = useRef(new Set<string>());
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const handledExpirationRef = useRef(0);

  useEffect(() => {
    itemsRef.current = items;
    resetKeyRef.current = resetKey;
    onEmptyRef.current = onEmpty;
  });

  const clearTimers = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const previousResetKey = useRef(resetKey);
  useEffect(() => {
    if (previousResetKey.current === resetKey) return;
    previousResetKey.current = resetKey;
    clearTimers();
    goneKeysRef.current.clear();
    handledExpirationRef.current = 0;
  }, [resetKey, clearTimers]);

  const markGone = useCallback(
    (item: T, stale: TerminalGoneState) => {
      const scope = resetKeyRef.current;
      const key = item.key;
      const recordedIndex = itemsRef.current.findIndex((entry) => entry.key === key);
      const locked = {
        ...item,
        enabled: false,
        stale,
        notice: undefined,
      } as T;
      goneKeysRef.current.add(key);
      setGoneScope({ scope, active: true });
      setFocusState({ scope, key });
      setDismissed((list) => list.filter((entry) => entry.scope === scope && entry.key !== key));
      setGhosts((list) => {
        const scoped = list.filter((entry) => entry.scope === scope);
        const existing = scoped.find((entry) => entry.item.key === key);
        const index = existing?.index ?? (recordedIndex >= 0 ? recordedIndex : scoped.length);
        return [
          ...scoped.filter((entry) => entry.item.key !== key),
          { scope, item: locked, index },
        ];
      });
      clearTimeout(timersRef.current.get(key));
      timersRef.current.set(
        key,
        setTimeout(() => {
          timersRef.current.delete(key);
          setGhosts((list) =>
            list.filter((entry) => !(entry.scope === scope && entry.item.key === key)),
          );
          setDismissed((list) =>
            list.some((entry) => entry.scope === scope && entry.key === key)
              ? list
              : [...list, { scope, key }],
          );
          setFocusState((current) =>
            current && current.scope === scope && current.key === key ? undefined : current,
          );
          setExpiration((current) => ({
            scope,
            seq: current.scope === scope ? current.seq + 1 : 1,
          }));
        }, durationMs),
      );
    },
    [durationMs],
  );

  const isGone = useCallback((key: string) => goneKeysRef.current.has(key), []);

  const scopedGhosts = useMemo(
    () => ghosts.filter((entry) => entry.scope === resetKey),
    [ghosts, resetKey],
  );

  const mergedItems = useMemo(() => {
    const dismissedSet = new Set(
      dismissed.filter((entry) => entry.scope === resetKey).map((entry) => entry.key),
    );
    const ghostByKey = new Map(scopedGhosts.map((entry) => [entry.item.key, entry]));
    const present = new Set<string>();
    const result: T[] = [];
    for (const item of items) {
      if (dismissedSet.has(item.key)) continue;
      present.add(item.key);
      const ghost = ghostByKey.get(item.key);
      result.push(ghost ? ghost.item : item);
    }
    const vanishedGhosts = scopedGhosts
      .filter((entry) => !present.has(entry.item.key))
      .sort((a, b) => a.index - b.index);
    for (const entry of vanishedGhosts) {
      const targetIndex = Math.min(Math.max(0, entry.index), result.length);
      result.splice(targetIndex, 0, entry.item);
    }
    return result;
  }, [items, scopedGhosts, dismissed, resetKey]);

  const scopedExpiration = expiration.scope === resetKey ? expiration.seq : 0;
  useEffect(() => {
    if (scopedExpiration === handledExpirationRef.current || scopedGhosts.length > 0) return;
    handledExpirationRef.current = scopedExpiration;
    if (mergedItems.length === 0) onEmptyRef.current?.();
  }, [scopedExpiration, scopedGhosts.length, mergedItems.length]);

  return {
    items: mergedItems,
    focusKey: focusState && focusState.scope === resetKey ? focusState.key : undefined,
    hasActiveGone: scopedGhosts.length > 0,
    hadGone: goneScope.scope === resetKey && goneScope.active,
    markGone,
    isGone,
  };
}
