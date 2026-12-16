import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";

/**
 * Sustained-evidence degradation tracker for session `online` state.
 *
 * Transient single read failures or slow healthy revalidations must not flip
 * `online` to `false` and lock the session surface. Instead, transient failures
 * accumulate evidence and degrade `online` only when unreachability persists
 * across either the time window without a successful read or repeated spaced
 * failure waves. Any successful read immediately resets the tracker.
 */

export const ONLINE_DEGRADATION_WINDOW_MS = 8_000;
export const ONLINE_DEGRADATION_FAILURE_THRESHOLD = 3;
export const ONLINE_FAILURE_COALESCE_MS = 500;

export interface OnlineDegradationOptions {
  windowMs?: number;
  failureThreshold?: number;
  coalesceMs?: number;
  onDegrade: () => void;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface OnlineDegradationFailureResult {
  degraded: boolean;
  consecutiveFailures: number;
  firstFailedAt: number;
}

export interface OnlineDegradationTracker {
  recordFailure: (now?: number) => OnlineDegradationFailureResult;
  reset: () => void;
  isPending: () => boolean;
}

export function createOnlineDegradationTracker({
  windowMs = ONLINE_DEGRADATION_WINDOW_MS,
  failureThreshold = ONLINE_DEGRADATION_FAILURE_THRESHOLD,
  coalesceMs = ONLINE_FAILURE_COALESCE_MS,
  onDegrade,
  setTimer = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimer = (handle) => globalThis.clearTimeout(handle),
}: OnlineDegradationOptions): OnlineDegradationTracker {
  let firstFailedAt: number | undefined;
  let lastCountedAt: number | undefined;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearPendingTimer = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const reset = () => {
    clearPendingTimer();
    firstFailedAt = undefined;
    lastCountedAt = undefined;
    consecutiveFailures = 0;
  };

  const recordFailure = (now = Date.now()): OnlineDegradationFailureResult => {
    if (firstFailedAt === undefined) {
      firstFailedAt = now;
      lastCountedAt = now;
      consecutiveFailures = 1;
      if (failureThreshold <= 1 || windowMs <= 0) {
        const result = { degraded: true, consecutiveFailures, firstFailedAt };
        reset();
        return result;
      }
      timer = setTimer(() => {
        reset();
        onDegrade();
      }, windowMs);
      return { degraded: false, consecutiveFailures, firstFailedAt };
    }

    if (now - firstFailedAt >= windowMs) {
      const result = {
        degraded: true,
        consecutiveFailures: consecutiveFailures + 1,
        firstFailedAt,
      };
      reset();
      return result;
    }

    if (lastCountedAt === undefined || now - lastCountedAt >= coalesceMs) {
      consecutiveFailures += 1;
      lastCountedAt = now;
    }

    if (consecutiveFailures >= failureThreshold) {
      const result = { degraded: true, consecutiveFailures, firstFailedAt };
      reset();
      return result;
    }

    return { degraded: false, consecutiveFailures, firstFailedAt };
  };

  return {
    recordFailure,
    reset,
    isPending: () => firstFailedAt !== undefined,
  };
}

export function useOnlineDegradation<T extends { online: boolean; reason?: unknown }>(
  retention: { publishLive: (live: undefined) => void } | undefined,
  setConnectionNotice: Dispatch<SetStateAction<T>>,
) {
  const onlineRef = useRef(false);
  const degradeRef = useRef<() => void>(() => {});
  const trackerRef = useRef<OnlineDegradationTracker | undefined>(undefined);
  const setOnline = useCallback(
    (next: SetStateAction<boolean>) => {
      const resolved = typeof next === "function" ? next(onlineRef.current) : next;
      onlineRef.current = resolved;
      trackerRef.current?.reset();
      if (resolved === false) retention?.publishLive(undefined);
      setConnectionNotice((value) => {
        const online = typeof next === "function" ? next(value.online) : next;
        return { ...value, online, reason: online ? value.reason : undefined };
      });
    },
    [retention, setConnectionNotice],
  );
  const recordTransientFailure = useCallback(() => {
    if (!onlineRef.current) {
      setOnline(false);
      return;
    }
    setConnectionNotice((value) => (value.reason ? { ...value, reason: undefined } : value));
    const tracker = (trackerRef.current ??= createOnlineDegradationTracker({
      onDegrade: () => degradeRef.current(),
    }));
    if (tracker.recordFailure(Date.now()).degraded) setOnline(false);
  }, [setConnectionNotice, setOnline]);
  useEffect(() => {
    degradeRef.current = () => {
      if (onlineRef.current) setOnline(false);
    };
  }, [setOnline]);
  useEffect(() => () => trackerRef.current?.reset(), []);
  return { setOnline, recordTransientFailure };
}
