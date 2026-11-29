export const SCOPE_CHANGED_NOTIFICATION = "scope.changed" as const;

/** The counters are comparable only within the same backend boot. */
export interface ScopeStamp {
  boot: string;
  registry: number;
  attribution: number;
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
