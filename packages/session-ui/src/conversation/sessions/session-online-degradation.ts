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
 * confirmation probes (isolated from business `accessFlight` cancellation) so
 * healthy idle connections clear pending degradation while genuinely
 * unreachable hosts confirm offline promptly.
 *
 * Scope invariant: active probes ONLY settle transport reachability (`online`
 * evidence) and forward terminal auth or protocol-mismatch errors. They
 * intentionally do NOT lift `controlReady` mutation fences or clear
 * `refreshRequired`; full control recovery remains owned by normal `refresh()`
 * and stream control reconciliation.
 */

export const ONLINE_DEGRADATION_WINDOW_MS = 8_000;
export const ONLINE_DEGRADATION_FAILURE_THRESHOLD = 3;
export const ONLINE_FAILURE_COALESCE_MS = 500;
export const ONLINE_PROBE_DELAY_MS = 1_000;
export const ONLINE_PROBE_TIMEOUT_MS = 3_500;
export const ONLINE_MAX_PROBES_PER_WINDOW = 2;
export const ONLINE_MAX_BUSY_PROBES_PER_WINDOW = 2;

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

type OfflineCause = "none" | "session-degraded" | "host-disconnected";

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

function validateProbeAccess(access: { status?: string; protocolVersion?: number }) {
  if (access.status === "ended") throw new ApiError(401, "access_ended");
  if (
    access.status === "approved" &&
    access.protocolVersion !== undefined &&
    access.protocolVersion !== 2
  )
    throw new ApiError(409, "incompatible_protocol");
  if (access.status !== "approved") throw new Error("access_not_approved");
}

function isFatalProbeError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "access_ended" || error.code === "incompatible_protocol")
  );
}

export function useOnlineDegradation<T extends { online: boolean; reason?: unknown }>(
  client: Pick<WebClient, "access" | "live">,
  selection: MutableRefObject<string>,
  generation: MutableRefObject<number>,
  retention: { publishLive: (live: undefined) => void } | undefined,
  setConnectionNotice: Dispatch<SetStateAction<T>>,
) {
  const onlineRef = useRef(false);
  const offlineCauseRef = useRef<OfflineCause>("none");
  const degradedSessionIdRef = useRef<string | undefined>(undefined);
  const armedGenerationRef = useRef<number | undefined>(undefined);
  const degradeRef = useRef<() => void>(() => {});
  const trackerRef = useRef<OnlineDegradationTracker | undefined>(undefined);
  const revalidationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const revalidationGenRef = useRef<number | undefined>(undefined);
  const revalidationDeadlineRef = useRef<number | undefined>(undefined);
  const probeDelayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const probeCancelRef = useRef<(() => void) | undefined>(undefined);
  const probesUsedRef = useRef(0);
  const busyProbesUsedRef = useRef(0);
  const physicalProbesInFlightRef = useRef(0);
  const warmVerifyGenRef = useRef<number | undefined>(undefined);
  const warmVerifyCancelRef = useRef<(() => void) | undefined>(undefined);
  const fatalErrorRef = useRef<((error: unknown, g: number) => void) | undefined>(undefined);
  const recordFailureRef = useRef<(g: number) => void>(() => {});
  const scheduleProbeRef = useRef<(g: number, fromBusy?: boolean) => void>(() => {});

  const cancelProbe = useCallback(() => {
    if (probeDelayTimerRef.current !== undefined) {
      globalThis.clearTimeout(probeDelayTimerRef.current);
      probeDelayTimerRef.current = undefined;
    }
    probeCancelRef.current?.();
    probeCancelRef.current = undefined;
    probesUsedRef.current = 0;
    busyProbesUsedRef.current = 0;
  }, []);

  const cancelRevalidationWatch = useCallback(() => {
    if (revalidationTimerRef.current !== undefined) {
      globalThis.clearTimeout(revalidationTimerRef.current);
      revalidationTimerRef.current = undefined;
    }
    revalidationGenRef.current = undefined;
    revalidationDeadlineRef.current = undefined;
  }, []);

  const cancelWarmVerification = useCallback(() => {
    warmVerifyCancelRef.current?.();
    warmVerifyCancelRef.current = undefined;
    warmVerifyGenRef.current = undefined;
  }, []);

  const clearDegradationEvidence = useCallback(() => {
    trackerRef.current?.reset();
    trackerRef.current = undefined;
    armedGenerationRef.current = undefined;
    cancelProbe();
    cancelRevalidationWatch();
    cancelWarmVerification();
  }, [cancelProbe, cancelRevalidationWatch, cancelWarmVerification]);

  const applyOffline = useCallback(
    (cause: Exclude<OfflineCause, "none">, sessionId?: string) => {
      onlineRef.current = false;
      offlineCauseRef.current = cause;
      degradedSessionIdRef.current = cause === "session-degraded" ? sessionId : undefined;
      clearDegradationEvidence();
      retention?.publishLive(undefined);
      setConnectionNotice((value) => ({ ...value, online: false, reason: undefined }));
    },
    [clearDegradationEvidence, retention, setConnectionNotice],
  );

  const setOnline = useCallback(
    (next: SetStateAction<boolean>) => {
      const resolved = typeof next === "function" ? next(onlineRef.current) : next;
      if (!resolved) {
        applyOffline("host-disconnected");
        return;
      }
      onlineRef.current = true;
      offlineCauseRef.current = "none";
      degradedSessionIdRef.current = undefined;
      clearDegradationEvidence();
      setConnectionNotice((value) => ({ ...value, online: true }));
    },
    [applyOffline, clearDegradationEvidence, setConnectionNotice],
  );

  // Used by `useSessionLive` so local warm-cache replay cannot silently bypass
  // fresh host verification after another session degraded.
  const setLiveOnline = useCallback(
    (next: SetStateAction<boolean>) => {
      const resolved = typeof next === "function" ? next(onlineRef.current) : next;
      if (resolved && warmVerifyGenRef.current === generation.current) return;
      setOnline(resolved);
    },
    [generation, setOnline],
  );

  const markSessionDegraded = useCallback(() => {
    applyOffline("session-degraded", selection.current || undefined);
  }, [applyOffline, selection]);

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

      // Passing explicit `{}` isolates LAN `/access` from shared `accessFlight`
      // so probe aborts/timeouts can never cancel a concurrent user refresh.
      const probeRead = (async (): Promise<"ok" | "busy"> => {
        const access = await client.access(abort.signal, {});
        validateProbeAccess(access);
        if (probedSession) {
          try {
            await client.live(probedSession, abort.signal);
          } catch (error) {
            if (error instanceof ApiError && error.code === "operation_busy") return "busy";
            throw error;
          }
        }
        return "ok";
      })();
      physicalProbesInFlightRef.current += 1;
      const settlePhysical = () => {
        physicalProbesInFlightRef.current = Math.max(0, physicalProbesInFlightRef.current - 1);
      };
      probeRead.then(settlePhysical, settlePhysical);

      const outcome = await new Promise<"ok" | "busy" | "timeout" | { error: unknown }>(
        (resolve) => {
          timeoutId = globalThis.setTimeout(() => {
            timeoutId = undefined;
            abort.abort();
            resolve("timeout");
          }, ONLINE_PROBE_TIMEOUT_MS);
          probeRead.then(
            (status) => {
              if (timeoutId !== undefined) {
                globalThis.clearTimeout(timeoutId);
                timeoutId = undefined;
              }
              resolve(status);
            },
            (error: unknown) => {
              if (timeoutId !== undefined) {
                globalThis.clearTimeout(timeoutId);
                timeoutId = undefined;
              }
              resolve({ error });
            },
          );
        },
      );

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

      if (outcome === "busy") {
        // Bounded inconclusive: host answered 409 operation_busy, so do not count as a
        // connectivity failure wave, but do not erase prior failure evidence either.
        busyProbesUsedRef.current += 1;
        scheduleProbeRef.current(g, true);
        return;
      }

      if (outcome !== "timeout") {
        const { error } = outcome;
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (isFatalProbeError(error)) {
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
    (g: number, fromBusy = false) => {
      if (
        !onlineRef.current ||
        generation.current !== g ||
        armedGenerationRef.current !== g ||
        probeDelayTimerRef.current !== undefined ||
        probeCancelRef.current !== undefined
      )
        return;
      if (fromBusy) {
        if (busyProbesUsedRef.current >= ONLINE_MAX_BUSY_PROBES_PER_WINDOW) return;
      } else if (probesUsedRef.current >= ONLINE_MAX_PROBES_PER_WINDOW) {
        return;
      }
      probeDelayTimerRef.current = globalThis.setTimeout(() => {
        probeDelayTimerRef.current = undefined;
        if (
          !onlineRef.current ||
          generation.current !== g ||
          armedGenerationRef.current !== g ||
          physicalProbesInFlightRef.current > 0
        )
          return;
        if (!fromBusy) probesUsedRef.current += 1;
        void runActiveProbe(g);
      }, ONLINE_PROBE_DELAY_MS);
    },
    [generation, runActiveProbe],
  );

  const recordTransientFailure = useCallback(
    (g = generation.current) => {
      if (g !== generation.current) return;
      if (!onlineRef.current) {
        applyOffline(
          offlineCauseRef.current === "session-degraded" ? "session-degraded" : "host-disconnected",
          degradedSessionIdRef.current,
        );
        return;
      }
      setConnectionNotice((value) => (value.reason ? { ...value, reason: undefined } : value));
      const now = Date.now();
      const sharedDeadline =
        revalidationGenRef.current === g ? revalidationDeadlineRef.current : undefined;
      cancelRevalidationWatch();
      if (armedGenerationRef.current !== undefined && armedGenerationRef.current !== g)
        clearDegradationEvidence();
      armedGenerationRef.current = g;
      if (!trackerRef.current || !trackerRef.current.isPending()) {
        const windowMs =
          sharedDeadline !== undefined
            ? Math.max(0, sharedDeadline - now)
            : ONLINE_DEGRADATION_WINDOW_MS;
        trackerRef.current = createOnlineDegradationTracker({
          windowMs,
          onDegrade: () => degradeRef.current(),
        });
      }
      if (trackerRef.current.recordFailure(now).degraded) markSessionDegraded();
      else scheduleProbe(g, false);
    },
    [
      applyOffline,
      cancelRevalidationWatch,
      clearDegradationEvidence,
      generation,
      markSessionDegraded,
      scheduleProbe,
      setConnectionNotice,
    ],
  );

  const startRevalidationWatch = useCallback(
    (g: number) => {
      if (!onlineRef.current || g !== generation.current) return;
      cancelRevalidationWatch();
      revalidationGenRef.current = g;
      revalidationDeadlineRef.current = Date.now() + ONLINE_DEGRADATION_WINDOW_MS;
      revalidationTimerRef.current = globalThis.setTimeout(() => {
        revalidationTimerRef.current = undefined;
        if (revalidationGenRef.current !== g || generation.current !== g || !onlineRef.current)
          return;
        revalidationGenRef.current = undefined;
        revalidationDeadlineRef.current = undefined;
        markSessionDegraded();
      }, ONLINE_DEGRADATION_WINDOW_MS);
    },
    [cancelRevalidationWatch, generation, markSessionDegraded],
  );

  const noteHostBusy = useCallback(
    (g = generation.current) => {
      if (g !== generation.current) return;
      if (revalidationGenRef.current === g) cancelRevalidationWatch();
    },
    [cancelRevalidationWatch, generation],
  );

  const canWarm = useCallback((targetSessionId: string) => {
    if (onlineRef.current) return true;
    return (
      offlineCauseRef.current === "session-degraded" &&
      degradedSessionIdRef.current !== targetSessionId
    );
  }, []);

  const beginWarmVerification = useCallback(
    (g: number) => {
      if (onlineRef.current || g !== generation.current) return;
      cancelWarmVerification();
      warmVerifyGenRef.current = g;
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
      warmVerifyCancelRef.current = cancel;

      const verifyRead = (async () => {
        const access = await client.access(abort.signal, {});
        validateProbeAccess(access);
      })();

      void new Promise<"ok" | "timeout" | { error: unknown }>((resolve) => {
        timeoutId = globalThis.setTimeout(() => {
          timeoutId = undefined;
          abort.abort();
          resolve("timeout");
        }, ONLINE_PROBE_TIMEOUT_MS);
        verifyRead.then(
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
      }).then((outcome) => {
        if (warmVerifyCancelRef.current === cancel) warmVerifyCancelRef.current = undefined;
        if (cancelled || generation.current !== g || warmVerifyGenRef.current !== g) return;
        warmVerifyGenRef.current = undefined;
        if (outcome === "ok") {
          setOnline(true);
          return;
        }
        if (outcome !== "timeout" && isFatalProbeError(outcome.error)) {
          fatalErrorRef.current?.(outcome.error, g);
        }
      });
    },
    [cancelWarmVerification, client, generation, setOnline],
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
      markSessionDegraded();
    };
  }, [generation, markSessionDegraded]);

  useEffect(() => {
    recordFailureRef.current = recordTransientFailure;
  }, [recordTransientFailure]);

  useEffect(() => {
    scheduleProbeRef.current = scheduleProbe;
  }, [scheduleProbe]);

  useEffect(() => () => clearDegradationEvidence(), [clearDegradationEvidence]);

  return useMemo(
    () => ({
      isOnline,
      canWarm,
      beginWarmVerification,
      cancelWarmVerification,
      setOnline,
      setLiveOnline,
      recordTransientFailure,
      noteHostBusy,
      clearDegradationEvidence,
      startRevalidationWatch,
      registerFatalProbeError,
    }),
    [
      beginWarmVerification,
      canWarm,
      cancelWarmVerification,
      clearDegradationEvidence,
      isOnline,
      noteHostBusy,
      recordTransientFailure,
      registerFatalProbeError,
      setLiveOnline,
      setOnline,
      startRevalidationWatch,
    ],
  );
}
