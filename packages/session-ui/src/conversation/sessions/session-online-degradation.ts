import type { SessionRefresh } from "../../session-read-retry";
import type { WarmSessionNavigation } from "./use-session-live";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { ApiError, type Access, type WebClient } from "@agentkib/web-client";
import { capabilityAccessBinding } from "../../use-session-capabilities";
import { warmSessionAuthority } from "../../warm-session-stream";

/**
 * Sustained-evidence degradation tracker for session `online` state.
 *
 * Transient single read failures or slow healthy revalidations must not flip
 * `online` to `false` and lock the session surface. Instead, transient failures
 * accumulate evidence per selection generation using a monotonic clock and a
 * single preserved generation deadline timer, running bounded active
 * confirmation probes (isolated from business `accessFlight` cancellation and
 * capped by physical unsettled flight count).
 *
 * Scope invariant: active probes ONLY settle transport reachability (`online`
 * evidence) and forward terminal auth or protocol-mismatch errors (or scope
 * changes). They intentionally do NOT lift `controlReady` mutation fences or
 * clear `refreshRequired`; full control recovery remains owned by normal
 * `refresh()` and stream control reconciliation.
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

export interface AccessProbeTicket {
  epoch: number;
  commitEpoch: number;
  imageRevision: number;
  retentionRevision: number | undefined;
  needsFreshImageRead: boolean;
  generation: number;
  selection: string;
}

export interface PreloadedProbeAccess {
  access: Access;
  ticket: AccessProbeTicket;
}

export interface OnlineDegradationCallbacks {
  onFatalError?: (error: unknown, generation: number) => void;
  onAccessScopeChanged?: (preloaded: PreloadedProbeAccess, generation: number) => void;
  onWarmVerified?: (generation: number) => void;
}

type OfflineCause = "none" | "session-degraded" | "host-disconnected";

function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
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

  const recordFailure = (now = monotonicNow()): OnlineDegradationFailureResult => {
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

function validateProbeAccess(access: Access) {
  if (access.status === "ended") throw new ApiError(401, "access_ended");
  if (
    access.status === "approved" &&
    access.protocolVersion !== undefined &&
    access.protocolVersion !== 2
  )
    throw new ApiError(409, "incompatible_protocol");
  if (access.status !== "approved") throw new Error("access_not_approved");
}

function accessScopeKey(access: Access | undefined): string | undefined {
  if (access?.status !== "approved") return undefined;
  return JSON.stringify([
    capabilityAccessBinding(access),
    access.accountLogin?.bound,
    access.accountLogin?.accountId,
    access.historySearchScope,
    access.historySearch,
  ]);
}

/**
 * Checks whether an approved access payload preserves the exact same scope,
 * including older hosts that omit `protocolVersion`.
 */
export function sameAccessScope(current: Access | undefined, next: Access | undefined): boolean {
  const currentKey = accessScopeKey(current);
  const nextKey = accessScopeKey(next);
  return currentKey !== undefined && currentKey === nextKey;
}

/**
 * Checks both v2 warm-stream reuse eligibility (`warmSessionAuthority`) and
 * unchanged access scope.
 */
function sameWarmAccessScope(current: Access | undefined, next: Access): boolean {
  const currentAuth = warmSessionAuthority(current, 0);
  const nextAuth = warmSessionAuthority(next, 0);
  if (!currentAuth || currentAuth !== nextAuth) return false;
  return sameAccessScope(current, next);
}

function isFatalProbeError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "access_ended" || error.code === "incompatible_protocol")
  );
}

const noopTimer = (() => 0) as unknown as (
  callback: () => void,
  delayMs: number,
) => ReturnType<typeof setTimeout>;
const noopClearTimer = () => {};

export interface ProbeImageRevisionSource {
  sessionImageRevision: (client: WebClient) => number;
  needsFreshSessionImageAccess: (client: WebClient) => boolean;
}

export type AccessSyncStart =
  | { superseded: true; flight: Promise<Access | undefined> }
  | {
      superseded: false;
      epoch: number;
      imageRevision: number;
      preloadedAccess: Access | undefined;
    };

export function useOnlineDegradation<T extends { online: boolean; reason?: unknown }>(
  client: WebClient,
  selection: MutableRefObject<string>,
  generation: MutableRefObject<number>,
  retention: { publishLive: (live: undefined) => void; readonly revision?: number } | undefined,
  setConnectionNotice: Dispatch<SetStateAction<T>>,
  accessRef: MutableRefObject<Access | undefined>,
  warmStreams: { discardParked: () => void },
  setControlReady: Dispatch<SetStateAction<boolean>>,
  controlsAvailable: () => boolean,
  sessionImages: ProbeImageRevisionSource,
) {
  const onlineRef = useRef(false);
  const offlineCauseRef = useRef<OfflineCause>("none");
  const degradedSessionIdRef = useRef<string | undefined>(undefined);
  const armedGenerationRef = useRef<number | undefined>(undefined);
  const trackerRef = useRef<OnlineDegradationTracker | undefined>(undefined);
  // Single preserved generation deadline timer shared across revalidation watch and failure waves,
  // avoiding wall-clock conversions or timer resets that could extend the 8s upper bound.
  const deadlineTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const deadlineGenRef = useRef<number | undefined>(undefined);
  const deadlineAtMonotonicRef = useRef<number | undefined>(undefined);
  const probeDelayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const probeCancelRef = useRef<(() => void) | undefined>(undefined);
  const probesUsedRef = useRef(0);
  const busyProbesUsedRef = useRef(0);
  const physicalProbesInFlightRef = useRef(0);
  const warmVerifyGenRef = useRef<number | undefined>(undefined);
  const warmVerifyCancelRef = useRef<(() => void) | undefined>(undefined);
  const pendingWarmWaiterRef = useRef<{ generation: number; sessionId: string } | undefined>(
    undefined,
  );
  const accessEpochRef = useRef(0);
  const accessCommitEpochRef = useRef(0);
  const accessFlightRef = useRef<Promise<Access | undefined> | undefined>(undefined);
  const refreshSequenceRef = useRef(0);
  const probeSupersededBeforeRef = useRef(0);
  const callbacksRef = useRef<OnlineDegradationCallbacks>({});
  const controlsAvailableRef = useRef(controlsAvailable);
  useEffect(() => {
    controlsAvailableRef.current = controlsAvailable;
  });
  const recordFailureRef = useRef<(g: number) => void>(() => {});
  const scheduleProbeRef = useRef<(g: number, fromBusy?: boolean) => void>(() => {});
  const markDegradedRef = useRef<() => void>(() => {});
  const beginWarmVerificationRef = useRef<(g: number) => void>(() => {});

  const captureAccessTicket = useCallback(
    (): AccessProbeTicket => ({
      epoch: accessEpochRef.current,
      commitEpoch: accessCommitEpochRef.current,
      imageRevision: sessionImages.sessionImageRevision(client),
      retentionRevision: retention?.revision,
      needsFreshImageRead: sessionImages.needsFreshSessionImageAccess(client),
      generation: generation.current,
      selection: selection.current,
    }),
    [client, generation, retention, selection, sessionImages],
  );

  const isAccessTicketCurrent = useCallback(
    (ticket: AccessProbeTicket) =>
      ticket.epoch === accessEpochRef.current &&
      ticket.commitEpoch === accessCommitEpochRef.current &&
      ticket.generation === generation.current &&
      ticket.selection === selection.current,
    [generation, selection],
  );

  const noteAccessCommit = useCallback(() => {
    accessCommitEpochRef.current++;
  }, []);

  const beginAccessSync = useCallback(
    (preloaded?: PreloadedProbeAccess): AccessSyncStart => {
      if (preloaded && !isAccessTicketCurrent(preloaded.ticket)) {
        const { ticket } = preloaded;
        const flight =
          ticket.generation === generation.current && ticket.selection === selection.current
            ? (accessFlightRef.current ?? Promise.resolve(accessRef.current))
            : Promise.resolve(undefined);
        return { superseded: true, flight };
      }
      const imageRevision = sessionImages.sessionImageRevision(client);
      const usePreloaded = Boolean(
        preloaded &&
        !preloaded.ticket.needsFreshImageRead &&
        !sessionImages.needsFreshSessionImageAccess(client) &&
        preloaded.ticket.imageRevision === imageRevision &&
        preloaded.ticket.retentionRevision === retention?.revision,
      );
      const epoch = ++accessEpochRef.current;
      return {
        superseded: false,
        epoch,
        imageRevision,
        preloadedAccess: usePreloaded ? preloaded?.access : undefined,
      };
    },
    [accessRef, client, generation, isAccessTicketCurrent, retention, selection, sessionImages],
  );

  const isCurrentAccessEpoch = useCallback((epoch: number) => epoch === accessEpochRef.current, []);

  const currentAccessFlight = useCallback(() => accessFlightRef.current, []);

  const setAccessFlight = useCallback((flight: Promise<Access | undefined>) => {
    accessFlightRef.current = flight;
  }, []);

  const beginRefreshOrder = useCallback((fromProbe: boolean) => {
    const seq = ++refreshSequenceRef.current;
    if (fromProbe) probeSupersededBeforeRef.current = seq;
    return seq;
  }, []);

  const isRefreshSuperseded = useCallback(
    (seq: number) => seq < probeSupersededBeforeRef.current,
    [],
  );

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

  const cancelDeadline = useCallback(() => {
    if (deadlineTimerRef.current !== undefined) {
      globalThis.clearTimeout(deadlineTimerRef.current);
      deadlineTimerRef.current = undefined;
    }
    deadlineGenRef.current = undefined;
    deadlineAtMonotonicRef.current = undefined;
  }, []);

  const cancelWarmVerification = useCallback(() => {
    warmVerifyCancelRef.current?.();
    warmVerifyCancelRef.current = undefined;
    warmVerifyGenRef.current = undefined;
    pendingWarmWaiterRef.current = undefined;
  }, []);

  const clearDegradationEvidence = useCallback(() => {
    trackerRef.current?.reset();
    trackerRef.current = undefined;
    armedGenerationRef.current = undefined;
    cancelProbe();
    cancelDeadline();
    cancelWarmVerification();
  }, [cancelDeadline, cancelProbe, cancelWarmVerification]);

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

  const markSessionDegraded = useCallback(() => {
    applyOffline("session-degraded", selection.current || undefined);
  }, [applyOffline, selection]);

  const ensureGenerationDeadline = useCallback(
    (g: number) => {
      if (deadlineGenRef.current === g && deadlineTimerRef.current !== undefined) return;
      cancelDeadline();
      deadlineGenRef.current = g;
      deadlineAtMonotonicRef.current = monotonicNow() + ONLINE_DEGRADATION_WINDOW_MS;
      deadlineTimerRef.current = globalThis.setTimeout(() => {
        deadlineTimerRef.current = undefined;
        if (deadlineGenRef.current !== g || generation.current !== g || !onlineRef.current) return;
        deadlineGenRef.current = undefined;
        deadlineAtMonotonicRef.current = undefined;
        markDegradedRef.current();
      }, ONLINE_DEGRADATION_WINDOW_MS);
    },
    [cancelDeadline, generation],
  );

  const releasePhysicalProbeSlot = useCallback(() => {
    physicalProbesInFlightRef.current = Math.max(0, physicalProbesInFlightRef.current - 1);
    if (physicalProbesInFlightRef.current > 0) return;
    const waiter = pendingWarmWaiterRef.current;
    if (!waiter) return;
    pendingWarmWaiterRef.current = undefined;
    if (
      onlineRef.current ||
      generation.current !== waiter.generation ||
      warmVerifyGenRef.current !== waiter.generation ||
      selection.current !== waiter.sessionId
    )
      return;
    beginWarmVerificationRef.current(waiter.generation);
  }, [generation, selection]);

  const runActiveProbe = useCallback(
    async (g: number) => {
      if (!onlineRef.current || generation.current !== g || armedGenerationRef.current !== g)
        return;
      const probedSession = selection.current;
      const ticket = captureAccessTicket();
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
      const probeRead = (async (): Promise<
        | { status: "ok" }
        | { status: "busy" }
        | { status: "superseded" }
        | { status: "scope-changed"; access: Access }
      > => {
        const access = await client.access(abort.signal, {});
        validateProbeAccess(access);
        if (!isAccessTicketCurrent(ticket)) return { status: "superseded" };
        if (!sameAccessScope(accessRef.current, access)) return { status: "scope-changed", access };
        if (probedSession) {
          try {
            await client.live(probedSession, abort.signal);
          } catch (error) {
            if (error instanceof ApiError && error.code === "operation_busy")
              return { status: "busy" };
            throw error;
          }
        }
        return { status: "ok" };
      })();
      physicalProbesInFlightRef.current += 1;
      probeRead.then(releasePhysicalProbeSlot, releasePhysicalProbeSlot);

      const outcome = await new Promise<
        | { status: "ok" }
        | { status: "busy" }
        | { status: "superseded" }
        | { status: "scope-changed"; access: Access }
        | { status: "timeout" }
        | { status: "error"; error: unknown }
      >((resolve) => {
        timeoutId = globalThis.setTimeout(() => {
          timeoutId = undefined;
          abort.abort();
          resolve({ status: "timeout" });
        }, ONLINE_PROBE_TIMEOUT_MS);
        probeRead.then(
          (result) => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve(result);
          },
          (error: unknown) => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve({ status: "error", error });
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

      if (outcome.status === "superseded") {
        // A newer canonical `syncAccess` already ran or started after this probe was issued;
        // never overwrite newer authorization with this stale response.
        scheduleProbeRef.current(g, false);
        return;
      }

      if (outcome.status === "ok") {
        clearDegradationEvidence();
        return;
      }

      if (outcome.status === "scope-changed") {
        if (!isAccessTicketCurrent(ticket)) {
          scheduleProbeRef.current(g, false);
          return;
        }
        clearDegradationEvidence();
        callbacksRef.current.onAccessScopeChanged?.({ access: outcome.access, ticket }, g);
        return;
      }

      if (outcome.status === "busy") {
        // Bounded inconclusive: host answered 409 operation_busy, so do not count as a
        // connectivity failure wave, but do not erase prior failure evidence either.
        busyProbesUsedRef.current += 1;
        scheduleProbeRef.current(g, true);
        return;
      }

      if (outcome.status === "error") {
        const { error } = outcome;
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (isFatalProbeError(error)) {
          clearDegradationEvidence();
          callbacksRef.current.onFatalError?.(error, g);
          return;
        }
      }

      recordFailureRef.current(g);
    },
    [
      accessRef,
      captureAccessTicket,
      clearDegradationEvidence,
      client,
      generation,
      isAccessTicketCurrent,
      releasePhysicalProbeSlot,
      selection,
    ],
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
      if (armedGenerationRef.current !== undefined && armedGenerationRef.current !== g)
        clearDegradationEvidence();
      armedGenerationRef.current = g;
      // Preserve any already-running generation deadline timer unchanged (immune to wall-clock jumps).
      ensureGenerationDeadline(g);
      const now = monotonicNow();
      if (!trackerRef.current || !trackerRef.current.isPending()) {
        const remaining =
          deadlineAtMonotonicRef.current !== undefined
            ? Math.max(0, deadlineAtMonotonicRef.current - now)
            : ONLINE_DEGRADATION_WINDOW_MS;
        trackerRef.current = createOnlineDegradationTracker({
          windowMs: remaining,
          onDegrade: () => markDegradedRef.current(),
          // The single preserved `deadlineTimerRef` owns the generation deadline.
          setTimer: noopTimer,
          clearTimer: noopClearTimer,
        });
      }
      if (trackerRef.current.recordFailure(now).degraded) markSessionDegraded();
      else scheduleProbe(g, false);
    },
    [
      applyOffline,
      clearDegradationEvidence,
      ensureGenerationDeadline,
      generation,
      markSessionDegraded,
      scheduleProbe,
      setConnectionNotice,
    ],
  );

  const startRevalidationWatch = useCallback(
    (g: number) => {
      if (!onlineRef.current || g !== generation.current) return;
      ensureGenerationDeadline(g);
    },
    [ensureGenerationDeadline, generation],
  );

  const noteHostBusy = useCallback(
    (g = generation.current) => {
      if (g !== generation.current) return;
      // Only cancel an idle revalidation watch when no real failure waves are pending.
      if (deadlineGenRef.current === g && armedGenerationRef.current !== g) cancelDeadline();
    },
    [cancelDeadline, generation],
  );

  const canWarm = useCallback((targetSessionId: string) => {
    if (onlineRef.current) return true;
    return (
      offlineCauseRef.current === "session-degraded" &&
      degradedSessionIdRef.current !== targetSessionId
    );
  }, []);

  const isWarmVerificationPending = useCallback(
    (g: number) => !onlineRef.current && warmVerifyGenRef.current === g,
    [],
  );

  const beginWarmVerification = useCallback(
    (g: number) => {
      if (onlineRef.current || g !== generation.current) return;
      const targetSession = selection.current;
      if (!targetSession) return;
      cancelWarmVerification();
      warmVerifyGenRef.current = g;
      // Share the physical flight budget with active probes so hanging desktop IPCs never pile up;
      // register at most one current-generation waiter to resume as soon as the slot frees.
      if (physicalProbesInFlightRef.current > 0) {
        pendingWarmWaiterRef.current = { generation: g, sessionId: targetSession };
        return;
      }

      const ticket = captureAccessTicket();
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

      const verifyRead = (async (): Promise<
        { status: "ok" } | { status: "superseded" } | { status: "scope-changed"; access: Access }
      > => {
        const access = await client.access(abort.signal, {});
        validateProbeAccess(access);
        if (!isAccessTicketCurrent(ticket)) return { status: "superseded" };
        if (!sameWarmAccessScope(accessRef.current, access))
          return { status: "scope-changed", access };
        return { status: "ok" };
      })();
      physicalProbesInFlightRef.current += 1;
      verifyRead.then(releasePhysicalProbeSlot, releasePhysicalProbeSlot);

      void new Promise<
        | { status: "ok" }
        | { status: "superseded" }
        | { status: "scope-changed"; access: Access }
        | { status: "timeout" }
        | { status: "error"; error: unknown }
      >((resolve) => {
        timeoutId = globalThis.setTimeout(() => {
          timeoutId = undefined;
          abort.abort();
          resolve({ status: "timeout" });
        }, ONLINE_PROBE_TIMEOUT_MS);
        verifyRead.then(
          (result) => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve(result);
          },
          (error: unknown) => {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
              timeoutId = undefined;
            }
            resolve({ status: "error", error });
          },
        );
      }).then((outcome) => {
        if (warmVerifyCancelRef.current === cancel) warmVerifyCancelRef.current = undefined;
        if (cancelled || generation.current !== g || warmVerifyGenRef.current !== g) return;
        if (outcome.status === "superseded") {
          warmVerifyGenRef.current = undefined;
          return;
        }
        if (outcome.status === "ok") {
          warmVerifyGenRef.current = undefined;
          if (!isAccessTicketCurrent(ticket)) return;
          setOnline(true);
          callbacksRef.current.onWarmVerified?.(g);
          return;
        }
        if (outcome.status === "scope-changed") {
          warmVerifyGenRef.current = undefined;
          if (!isAccessTicketCurrent(ticket)) return;
          callbacksRef.current.onAccessScopeChanged?.({ access: outcome.access, ticket }, g);
          return;
        }
        if (outcome.status === "error" && isFatalProbeError(outcome.error)) {
          warmVerifyGenRef.current = undefined;
          callbacksRef.current.onFatalError?.(outcome.error, g);
        }
      });
    },
    [
      accessRef,
      cancelWarmVerification,
      captureAccessTicket,
      client,
      generation,
      isAccessTicketCurrent,
      releasePhysicalProbeSlot,
      selection,
      setOnline,
    ],
  );

  const createWarmResume = useCallback(
    (g: number, onCold: () => void) => ({
      generation: g,
      suppressSyntheticOnline: () => !onlineRef.current && warmVerifyGenRef.current === g,
      onCold() {
        cancelWarmVerification();
        onCold();
      },
    }),
    [cancelWarmVerification],
  );

  const isOnline = useCallback(() => onlineRef.current, []);

  const registerCallbacks = useCallback((callbacks: OnlineDegradationCallbacks) => {
    callbacksRef.current = callbacks;
    return () => {
      if (callbacksRef.current === callbacks) callbacksRef.current = {};
    };
  }, []);

  useEffect(() => {
    markDegradedRef.current = markSessionDegraded;
  }, [markSessionDegraded]);

  useEffect(() => {
    recordFailureRef.current = recordTransientFailure;
  }, [recordTransientFailure]);

  useEffect(() => {
    scheduleProbeRef.current = scheduleProbe;
  }, [scheduleProbe]);

  useEffect(() => {
    beginWarmVerificationRef.current = beginWarmVerification;
  }, [beginWarmVerification]);

  useEffect(() => () => clearDegradationEvidence(), [clearDegradationEvidence]);

  return useMemo(
    () => ({
      isOnline,
      canWarm,
      isWarmVerificationPending,
      beginWarmVerification,
      cancelWarmVerification,
      createWarmResume,
      setOnline,
      recordTransientFailure,
      noteHostBusy,
      clearDegradationEvidence,
      startRevalidationWatch,
      registerCallbacks,
      isAccessTicketCurrent,
      noteAccessCommit,
      beginAccessSync,
      isCurrentAccessEpoch,
      currentAccessFlight,
      setAccessFlight,
      beginRefreshOrder,
      isRefreshSuperseded,
      generation,
      selection,
      warmStreams,
      setControlReady,
      controlsAvailableRef,
    }),
    [
      beginAccessSync,
      beginRefreshOrder,
      beginWarmVerification,
      canWarm,
      cancelWarmVerification,
      clearDegradationEvidence,
      createWarmResume,
      currentAccessFlight,
      generation,
      isAccessTicketCurrent,
      isCurrentAccessEpoch,
      isOnline,
      isRefreshSuperseded,
      isWarmVerificationPending,
      noteAccessCommit,
      noteHostBusy,
      recordTransientFailure,
      registerCallbacks,
      selection,
      setAccessFlight,
      setControlReady,
      setOnline,
      startRevalidationWatch,
      warmStreams,
    ],
  );
}

export type SessionAccessCoordination = Pick<
  ReturnType<typeof useOnlineDegradation>,
  | "beginAccessSync"
  | "isCurrentAccessEpoch"
  | "currentAccessFlight"
  | "setAccessFlight"
  | "noteAccessCommit"
>;

export function useOnlineDegradationSync(
  net: Pick<
    ReturnType<typeof useOnlineDegradation>,
    | "registerCallbacks"
    | "generation"
    | "selection"
    | "warmStreams"
    | "setControlReady"
    | "controlsAvailableRef"
    | "isAccessTicketCurrent"
  >,
  refresh: SessionRefresh,
  fail: (error: unknown, g?: number) => void,
  warmNavigation?: { current: WarmSessionNavigation },
) {
  useEffect(
    () =>
      net.registerCallbacks({
        onFatalError: fail,
        onWarmVerified: (g) => {
          if (g !== net.generation.current || !net.controlsAvailableRef.current()) return;
          net.setControlReady(true);
          // A parked stream preserves the transcript. A stop requires current turn evidence.
          warmNavigation?.current.verifyStop?.();
        },
        onAccessScopeChanged: (preloaded, g) => {
          if (!net.isAccessTicketCurrent(preloaded.ticket)) return;
          net.warmStreams.discardParked();
          net.setControlReady(false);
          void refresh(false, false, false, undefined, { preloadedAccess: preloaded }).catch(
            (error) => fail(error, g),
          );
        },
      }),
    [fail, net, refresh, warmNavigation],
  );
}
