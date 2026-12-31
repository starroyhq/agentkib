import { createContext, useContext } from "react";
import type { SessionManagementFeatures } from "@agentkib/web-client";

export const CAPABILITY_READ_TIMEOUT_MS = 15_000;
export const MAX_CONCURRENT_MENU_PREWARMS = 2;

interface SharedMenuFlight<T> {
  promise: Promise<T>;
  controller: AbortController;
  consumers: number;
}

interface MenuReadCoordinator {
  inFlight: Map<string, SharedMenuFlight<unknown>>;
  activePrewarms: number;
  prewarmQueue: Array<{ cancelled: boolean; start: () => void }>;
}

const coordinators = new WeakMap<object, MenuReadCoordinator>();

function getMenuReadCoordinator(scope: object): MenuReadCoordinator {
  let current = coordinators.get(scope);
  if (!current) {
    current = { inFlight: new Map(), activePrewarms: 0, prewarmQueue: [] };
    coordinators.set(scope, current);
  }
  return current;
}

function drainPrewarmQueue(coordinator: MenuReadCoordinator): void {
  queueMicrotask(() => {
    while (
      coordinator.activePrewarms < MAX_CONCURRENT_MENU_PREWARMS &&
      coordinator.prewarmQueue.length > 0
    ) {
      const next = coordinator.prewarmQueue.shift();
      if (!next || next.cancelled) continue;
      next.start();
    }
  });
}

export function runSharedMenuRead<T>(options: {
  scope: object;
  flightKey: string;
  prewarm: boolean;
  signal: AbortSignal;
  timeoutMs?: number;
  execute: (signal: AbortSignal) => Promise<T>;
  onSettledValue?: (value: T) => void;
}): Promise<T> {
  const {
    scope,
    flightKey,
    prewarm,
    signal,
    timeoutMs = CAPABILITY_READ_TIMEOUT_MS,
    execute,
    onSettledValue,
  } = options;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  const coordinator = getMenuReadCoordinator(scope);

  const attachToFlight = (flight: SharedMenuFlight<T>): Promise<T> => {
    flight.consumers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      flight.consumers -= 1;
      if (flight.consumers <= 0) {
        // Defer one microtask so a hover->open effect transition in the same commit re-attaches without aborting.
        queueMicrotask(() => {
          if (flight.consumers <= 0) {
            if (coordinator.inFlight.get(flightKey) === flight) {
              coordinator.inFlight.delete(flightKey);
            }
            flight.controller.abort();
          }
        });
      }
    };
    return new Promise<T>((resolve, reject) => {
      const onCallerAbort = () => {
        release();
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal.aborted) {
        onCallerAbort();
        return;
      }
      signal.addEventListener("abort", onCallerAbort, { once: true });
      flight.promise.then(
        (value) => {
          signal.removeEventListener("abort", onCallerAbort);
          release();
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onCallerAbort);
          release();
          reject(error);
        },
      );
    });
  };

  const existing = coordinator.inFlight.get(flightKey) as SharedMenuFlight<T> | undefined;
  if (existing) {
    return attachToFlight(existing);
  }

  const launchFlight = (holdsPrewarmSlot: boolean): Promise<T> => {
    let slotReleased = false;
    // Hold the prewarm concurrency slot until the underlying service request actually settles,
    // preventing non-cancellable IPC reads from piling up on the backend after pointerleave.
    const releasePrewarmSlot = () => {
      if (!holdsPrewarmSlot || slotReleased) return;
      slotReleased = true;
      coordinator.activePrewarms = Math.max(0, coordinator.activePrewarms - 1);
      drainPrewarmQueue(coordinator);
    };

    const joined = coordinator.inFlight.get(flightKey) as SharedMenuFlight<T> | undefined;
    if (joined) {
      releasePrewarmSlot();
      return attachToFlight(joined);
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new DOMException("Timed out", "TimeoutError");
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
    });

    const rawPromise = execute(controller.signal).then(
      (value) => {
        onSettledValue?.(value);
        return value;
      },
      (error) => {
        throw error;
      },
    );
    const trackedPromise = Promise.race([rawPromise, timeoutPromise]).finally(() => {
      clearTimeout(timer);
      if (coordinator.inFlight.get(flightKey)?.controller === controller) {
        coordinator.inFlight.delete(flightKey);
      }
      releasePrewarmSlot();
    });

    const flight: SharedMenuFlight<T> = {
      promise: trackedPromise,
      controller,
      consumers: 0,
    };
    coordinator.inFlight.set(flightKey, flight);
    return attachToFlight(flight);
  };

  if (!prewarm) {
    return launchFlight(false);
  }

  if (coordinator.activePrewarms < MAX_CONCURRENT_MENU_PREWARMS) {
    coordinator.activePrewarms += 1;
    return launchFlight(true);
  }

  return new Promise<T>((resolve, reject) => {
    const entry = {
      cancelled: false,
      start: () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          drainPrewarmQueue(coordinator);
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        coordinator.activePrewarms += 1;
        launchFlight(true).then(resolve, reject);
      },
    };
    const onAbort = () => {
      entry.cancelled = true;
      const idx = coordinator.prewarmQueue.indexOf(entry);
      if (idx >= 0) coordinator.prewarmQueue.splice(idx, 1);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    coordinator.prewarmQueue.push(entry);
  });
}

export interface SessionMenuCapabilityCacheEntry {
  features?: SessionManagementFeatures;
  /** String when a resume command is available, null when confirmed unavailable. */
  resumeCommand?: string | null;
}

export interface SessionMenuCapabilitiesCache {
  get(key: string): SessionMenuCapabilityCacheEntry | undefined;
  setFeatures(key: string, features: SessionManagementFeatures): void;
  setResumeCommand(key: string, command: string | null): void;
  delete(key: string): void;
  clear(): void;
}

export interface SessionMenuCapabilityView {
  features?: SessionManagementFeatures;
  loading: boolean;
  showSkeleton: boolean;
  failed: boolean;
}

export function createSessionMenuCapabilitiesCache(limit = 500): SessionMenuCapabilitiesCache {
  const entries = new Map<string, SessionMenuCapabilityCacheEntry>();
  const touch = (key: string, entry: SessionMenuCapabilityCacheEntry) => {
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > limit) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  };
  return {
    get(key) {
      return entries.get(key);
    },
    setFeatures(key, features) {
      touch(key, { ...entries.get(key), features });
    },
    setResumeCommand(key, command) {
      touch(key, { ...entries.get(key), resumeCommand: command });
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
  };
}

const SessionMenuCapabilitiesCacheContext = createContext<SessionMenuCapabilitiesCache | null>(
  null,
);

export const SessionMenuCapabilitiesCacheProvider = SessionMenuCapabilitiesCacheContext.Provider;

export function useSessionMenuCapabilitiesCache() {
  return useContext(SessionMenuCapabilitiesCacheContext);
}

export function sessionMenuCapabilityKey(
  scopeKey: string,
  agent: string,
  id: string,
  archived: boolean,
) {
  return `${scopeKey}\0${agent}\0${id}\0${archived ? "1" : "0"}`;
}

export function MenuCapabilitySkeleton() {
  return (
    <span
      aria-hidden="true"
      data-slot="skeleton"
      data-menu-capability-skeleton="true"
      className="ms-auto h-2.5 w-8 shrink-0 rounded-full bg-foreground/15 animate-pulse motion-reduce:animate-none"
    />
  );
}
