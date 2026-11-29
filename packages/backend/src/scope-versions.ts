import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  SCOPE_CHANGED_NOTIFICATION,
  type ScopeRegistry,
  type ScopeStamp,
  type ScopeVersion,
} from "@agentkib/runtime-protocol";
import { indexedSessionScopeEnabled } from "./preferences";
import type { WorkspaceStore } from "./workspace-store";

export type ManagedAttributionChange = {
  sessions: readonly string[];
  nativeIds: readonly string[];
};

export type ScopeAttributionChange =
  | "registry"
  | "index"
  | "index-policy"
  | (ManagedAttributionChange & { agent: "codex" | "claude-code" });

export interface ScopeWatch {
  current(): boolean;
  release(): void;
}

/** One owner per runtime. Send committed changes before dispatch can reply to a client. */
export class ScopeVersions {
  readonly boot = randomUUID();
  #registry = 1;
  #attribution = 1;
  #watches = new Set<(change: ScopeAttributionChange) => void>();

  constructor(readonly notify: (method: string, params: ScopeStamp) => void) {}

  registryChanged = (removed = false) => {
    this.#registry++;
    if (removed) this.#attribution++;
    this.#changed("registry");
  };

  indexedPolicyChanged = () => {
    this.#registry++;
    this.#changed("index-policy");
  };

  attributionChanged = (change: ScopeAttributionChange = "index") => {
    this.#attribution++;
    this.#changed(change);
  };

  stamp(): ScopeStamp {
    return { boot: this.boot, registry: this.#registry, attribution: this.#attribution };
  }

  /** Observe committed target-local changes until this operation or subscription ends. */
  watch(valid: (change?: ScopeAttributionChange) => boolean): ScopeWatch {
    let changed = false;
    const test = (change?: ScopeAttributionChange) => {
      if (changed) return false;
      try {
        if (valid(change)) return true;
      } catch {
        // Unavailable attribution does not certify a pending response.
      }
      changed = true;
      this.#watches.delete(observe);
      return false;
    };
    const observe = (change: ScopeAttributionChange) => void test(change);
    this.#watches.add(observe);
    return { current: () => test(), release: () => void this.#watches.delete(observe) };
  }

  #changed(change: ScopeAttributionChange): void {
    for (const observe of this.#watches) observe(change);
    this.notify(SCOPE_CHANGED_NOTIFICATION, this.stamp());
  }

  registry(
    store: WorkspaceStore,
    dataDir: string,
    options?: { unambiguous: boolean },
  ): ScopeRegistry {
    const workspaces = store.registrations(options);
    const indexEnabled = indexedSessionScopeEnabled(dataDir);
    const digest = createHash("sha256")
      .update(JSON.stringify([indexEnabled, workspaces.map(({ id, path }) => [id, path])]))
      .digest("base64url");
    return { ...this.stamp(), digest, workspaces, indexEnabled };
  }

  version(store: WorkspaceStore, dataDir: string): ScopeVersion {
    const { boot, registry, attribution, digest } = this.registry(store, dataDir);
    return { boot, registry, attribution, digest };
  }
}

// Codex ledger writers share the data directory, including writes outside the provider.
type ManagedAttributionListener = (change: ManagedAttributionChange) => void;
const codexAttributionListeners = new Map<string, Set<ManagedAttributionListener>>();

export function observeCodexAttribution(
  dataDir: string,
  changed: ManagedAttributionListener,
): () => void {
  const key = path.resolve(dataDir);
  const listeners = codexAttributionListeners.get(key) ?? new Set();
  listeners.add(changed);
  codexAttributionListeners.set(key, listeners);
  return () => {
    listeners.delete(changed);
    if (!listeners.size && codexAttributionListeners.get(key) === listeners)
      codexAttributionListeners.delete(key);
  };
}

export function codexAttributionChanged(dataDir: string, change: ManagedAttributionChange): void {
  for (const changed of codexAttributionListeners.get(path.resolve(dataDir)) ?? []) changed(change);
}
