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

/** One owner per runtime. Send committed changes before dispatch can reply to a client. */
export class ScopeVersions {
  readonly boot = randomUUID();
  #registry = 1;
  #attribution = 1;

  constructor(readonly notify: (method: string, params: ScopeStamp) => void) {}

  registryChanged = (removed = false) => {
    this.#registry++;
    if (removed) this.#attribution++;
    this.#changed();
  };

  attributionChanged = () => {
    this.#attribution++;
    this.#changed();
  };

  stamp(): ScopeStamp {
    return { boot: this.boot, registry: this.#registry, attribution: this.#attribution };
  }

  #changed(): void {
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
const codexAttributionListeners = new Map<string, Set<() => void>>();

export function observeCodexAttribution(dataDir: string, changed: () => void): () => void {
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

export function codexAttributionChanged(dataDir: string): void {
  for (const changed of codexAttributionListeners.get(path.resolve(dataDir)) ?? []) changed();
}
