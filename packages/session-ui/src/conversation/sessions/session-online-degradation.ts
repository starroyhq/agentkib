import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { ApiError, type WebClient } from "@agentkib/web-client";

/**
 * Sustained-evidence degradation tracker for session `online` state.
 *
 * Transient single read failures or slow healthy revalidations must not flip
 * `online` to `false` and lock the session surface. Instead, transient failures
 * accumulate evidence per selection generation and run bounded active
 * confirmation probes so healthy idle connections clear pending degradation
 * while genuinely unreachable hosts confirm offline promptly.
 */

export const ONLINE_DEGRADATION_WINDOW_MS = 8_000;
export const ONLINE_DEGRADATION_FAILURE_THRESHOLD = 3;
export const ONLINE_FAILURE_COALESCE_MS = 500;
export const ONLINE_PROBE_DELAY_MS = 1_000;
export const ONLINE_PROBE_TIMEOUT_MS = 3_500;
export const ONLINE_MAX_PROBES_PER_WINDOW = 2;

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
  client: Pick<WebClient, "access" | "live">,
  selection: MutableRefObject<string>,
  generation: MutableRefObject<number>,
  retention: { publishLive: (live: undefined) => void } | undefined,
  setConnectionNotice: Dispatch<SetStateAction<T>>,
) {
  const onlineRef = useRef(false);
  const armedGenerationRef = useRef<number | undefined>(undefined);
  const degradeRef = useRef<() => void>(() => {});
  const trackerRef = useRef<OnlineDegradationTracker | undefined>(undefined);
  const revalidationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const revalidationGenRef = useRef<number | undefined>(undefined);
  const probeDelayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const probeCancelRef = useRef<(() => void) | undefined>(undefined);
  const probesUsedRef = useRef(0);
  const fatalErrorRef = useRef<((error: unknown, g: number) => void) | undefined>(undefined);
  const recordFailureRef = useRef<(g: number) => void>(() => {});

  const cancelProbe = useCallback(() => {
    if (probeDelayTimerRef.current !== undefined) {
      globalThis.clearTimeout(probeDelayTimerRef.current);
      probeDelayTimerRef.current = undefined;
    }
    probeCancelRef.current?.();
    probeCancelRef.current = undefined;
    probesUsedRef.current = 0;
  }, []);

  const cancelRevalidationWatch = useCallback(() => {
    if (revalidationTimerRef.current !== undefined) {
      globalThis.clearTimeout(revalidationTimerRef.current);
      revalidationTimerRef.current = undefined;
    }
    revalidationGenRef.current = undefined;
  }, []);

  const clearDegradationEvidence = useCallback(() => {
    trackerRef.current?.reset();
    armedGenerationRef.current = undefined;
    cancelProbe();
    cancelRevalidationWatch();
  }, [cancelProbe, cancelRevalidationWatch]);

  const setOnline = useCallback(
    (next: SetStateAction<boolean>) => {
      const resolved = typeof next === "function" ? next(onlineRef.current) : next;
      onlineRef.current = resolved;
      clearDegradationEvidence();
      if (resolved === false) retention?.publishLive(undefined);
      setConnectionNotice((value) => {
        const online = typeof next === "function" ? next(value.online) : next;
        return { ...value, online, reason: online ? value.reason : undefined };
      });
    },
    [clearDegradationEvidence, retention, setConnectionNotice],
  );

  const runActiveProbe = useCallback(
    async (g: number) => {
      if (!onlineRef.current || generation.current !== g || armedGenerationRef.current !== g)
        return;
      const probedSession = selection.current;
      const abort = new AbortController();
      let cancelled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        cancelled = true;
        if (timeoutId !== undefined) {
          globalThis.clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        abort.abort();
      };
      probeCancelRef.current = cancel;

      const probeRead = (async () => {
        const access = await client.access(abort.signal);
        if (access.status === "ended") throw new ApiError(401, "access_ended");
        if (
          access.status === "approved" &&
          access.protocolVersion !== undefined &&
          access.protocolVersion !== 2
        )
          throw new ApiError(409, "incompatible_protocol");
        if (access.status !== "approved") throw new Error("access_not_approved");
        if (probedSession) {
          try {
            await client.live(probedSession, abort.signal);
          } catch (error) {
            if (!(error instanceof ApiError && error.code === "operation_busy")) throw error;
          }
        }
      })();

      const outcome = await new Promise<"ok" | "timeout" | { error: unknown }>((resolve) => {
        timeoutId = globalThis.setTimeout(() => {
          timeoutId = undefined;
          abort.abort();
          resolve("timeout");
        }, ONLINE_PROBE_TIMEOUT_MS);
        probeRead.then(
          () => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve("ok");
          },
          (error: unknown) => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve({ error });
          },
        );
      });

      if (probeCancelRef.current === cancel) probeCancelRef.current = undefined;
      if (
        cancelled ||
        !onlineRef.current ||
        generation.current !== g ||
        armedGenerationRef.current !== g ||
        selection.current !== probedSession
      )
        return;

      if (outcome === "ok") {
        clearDegradationEvidence();
        return;
      }

      if (outcome !== "timeout") {
        const { error } = outcome;
        if (error instanceof DOMException && error.name === "AbortError") return;
        const fatal =
          error instanceof ApiError &&
          (error.code === "access_ended" || error.code === "incompatible_protocol");
        if (fatal) {
          clearDegradationEvidence();
          fatalErrorRef.current?.(error, g);
          return;
        }
      }

      recordFailureRef.current(g);
    },
    [clearDegradationEvidence, client, generation, selection],
  );

  const scheduleProbe = useCallback(
    (g: number) => {
      if (
        !onlineRef.current ||
        generation.current !== g ||
        armedGenerationRef.current !== g ||
        probeDelayTimerRef.current !== undefined ||
        probeCancelRef.current !== undefined ||
        probesUsedRef.current >= ONLINE_MAX_PROBES_PER_WINDOW
      )
        return;
      probeDelayTimerRef.current = globalThis.setTimeout(() => {
        probeDelayTimerRef.current = undefined;
        if (!onlineRef.current || generation.current !== g || armedGenerationRef.current !== g)
          return;
        probesUsedRef.current += 1;
        void runActiveProbe(g);
      }, ONLINE_PROBE_DELAY_MS);
    },
    [generation, runActiveProbe],
  );

  const recordTransientFailure = useCallback(
    (g = generation.current) => {
      if (g !== generation.current) return;
      if (!onlineRef.current) {
        setOnline(false);
        return;
      }
      setConnectionNotice((value) => (value.reason ? { ...value, reason: undefined } : value));
      cancelRevalidationWatch();
      if (armedGenerationRef.current !== undefined && armedGenerationRef.current !== g)
        clearDegradationEvidence();
      armedGenerationRef.current = g;
      const tracker = (trackerRef.current ??= createOnlineDegradationTracker({
        onDegrade: () => degradeRef.current(),
      }));
      if (tracker.recordFailure(Date.now()).degraded) setOnline(false);
      else scheduleProbe(g);
    },
    [
      cancelRevalidationWatch,
      clearDegradationEvidence,
      generation,
      scheduleProbe,
      setConnectionNotice,
      setOnline,
    ],
  );

  const startRevalidationWatch = useCallback(
    (g: number) => {
      if (!onlineRef.current || g !== generation.current) return;
      cancelRevalidationWatch();
      revalidationGenRef.current = g;
      revalidationTimerRef.current = globalThis.setTimeout(() => {
        revalidationTimerRef.current = undefined;
        if (revalidationGenRef.current !== g || generation.current !== g || !onlineRef.current)
          return;
        revalidationGenRef.current = undefined;
        setOnline(false);
      }, ONLINE_DEGRADATION_WINDOW_MS);
    },
    [cancelRevalidationWatch, generation, setOnline],
  );

  const isOnline = useCallback(() => onlineRef.current, []);

  const registerFatalProbeError = useCallback((handler: (error: unknown, g: number) => void) => {
    fatalErrorRef.current = handler;
    return () => {
      if (fatalErrorRef.current === handler) fatalErrorRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    degradeRef.current = () => {
      const armed = armedGenerationRef.current;
      if (armed === undefined || generation.current !== armed || !onlineRef.current) return;
      setOnline(false);
    };
  }, [generation, setOnline]);

  useEffect(() => {
    recordFailureRef.current = recordTransientFailure;
  }, [recordTransientFailure]);

  useEffect(() => () => clearDegradationEvidence(), [clearDegradationEvidence]);

  return useMemo(
    () => ({
      isOnline,
      setOnline,
      recordTransientFailure,
      clearDegradationEvidence,
      startRevalidationWatch,
      registerFatalProbeError,
    }),
    [
      clearDegradationEvidence,
      isOnline,
      recordTransientFailure,
      registerFatalProbeError,
      setOnline,
      startRevalidationWatch,
    ],
  );
}
