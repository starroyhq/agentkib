import type { REMOTE_CAPABILITIES } from "./generated/remote-contract";

export const SCOPE_CHANGED_NOTIFICATION = "scope.changed" as const;
export const CATALOG_SCOPE_PROOF_CAPABILITY =
  "catalog-scope-proof" satisfies (typeof REMOTE_CAPABILITIES.runtime)[number];

/** The counters are comparable only within the same backend boot. */
export interface ScopeStamp {
  boot: string;
  registry: number;
  attribution: number;
}

/** An internal catalog response and the version used to build its rows. */
export interface CatalogScopeProof<T = unknown> {
  result: T;
  scope: ScopeStamp;
}

export interface ScopeVersion extends ScopeStamp {
  digest: string;
}

export interface ScopeWorkspace {
  id: string;
  name: string;
  path: string;
}

export interface ScopeRegistry extends ScopeVersion {
  workspaces: ScopeWorkspace[];
  indexEnabled: boolean;
}
