import { createContext, useContext } from "react";
import type { SessionManagementFeatures } from "@agentkib/web-client";

export const CAPABILITY_READ_TIMEOUT_MS = 15_000;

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
