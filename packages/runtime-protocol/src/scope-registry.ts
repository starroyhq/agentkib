import type { REMOTE_CAPABILITIES } from "./generated/remote-contract";

export const SCOPE_CHANGED_NOTIFICATION = "scope.changed" as const;
export const CATALOG_SCOPE_PROOF_CAPABILITY =
  "catalog-scope-proof" satisfies (typeof REMOTE_CAPABILITIES.runtime)[number];
export const SESSION_SCOPE_PROOF_CAPABILITY =
  "session-scope-proof" satisfies (typeof REMOTE_CAPABILITIES.runtime)[number];

export const SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY =
  "session-scope-http-refusals" satisfies (typeof REMOTE_CAPABILITIES.runtime)[number];

export const SESSION_SCOPE_REFUSAL_REASONS = [
  "alias",
  "binding-conflict",
  "ambiguous-registration",
  "outside-claim",
] as const;
export type SessionScopeRefusalReason = (typeof SESSION_SCOPE_REFUSAL_REASONS)[number];

/** The trusted host supplies this outside the user's request and receipt fingerprint. */
export interface SessionScopeClaim {
  workspaces: "registered" | string[];
  agents?: string[];
  expect?: { workspaceId: string };
}

export interface SessionScopeBinding {
  requested: string;
  canonical: string;
  agent: string;
  workspaceId: string;
  registered: true;
  changed?: true;
}

export interface SessionScopeProof extends ScopeStamp {
  session?: SessionScopeBinding;
  workspaces?: string[];
  /** The registration changed while a workspace-only write was in flight. */
  changed?: true;
}

export interface ScopedSessionReply<T = unknown> {
  scope: SessionScopeProof;
  result: T;
}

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
