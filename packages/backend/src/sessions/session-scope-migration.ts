import {
  matchesSessionScope,
  type SessionScope,
  type SessionScopeRegistryLookup,
} from "./session-scope-registry";

export interface ScopeMigrationSession {
  id: string;
  workspace_id: string;
  agent: string;
  nativeIdentityHash?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
}

export interface ScopeMigrationCandidate {
  sessionId: string;
  workspaceId: string;
  agent: string;
  observedAt: string | null;
  disposition: SessionScope | "unregistered";
}

export interface ScopeMigrationPlan {
  total: number;
  owned: number;
  imported: number;
  unregistered: number;
  candidates: ScopeMigrationCandidate[];
}

/**
 * Builds a metadata-only migration plan. It never promotes an unregistered row and never reads
 * transcript content. The candidate list is suitable for a checkpoint or an explicit-import UI.
 */
export function planSessionScopeMigration(
  sessions: readonly ScopeMigrationSession[],
  registrations: readonly SessionScopeRegistryLookup[],
): ScopeMigrationPlan {
  const candidates = sessions.map((session) => {
    const nativeIdentityHash = session.nativeIdentityHash ?? null;
    // sessionId is the registry's primary key. Other sessions may legitimately
    // share workspace/agent/native identity, so a partial-key find is ambiguous.
    // Duplicate in-memory rows are malformed and fail closed instead of selecting
    // an arbitrary first row. registryGeneration is a global invalidation stamp,
    // not a per-row version and therefore cannot resolve this ambiguity.
    const matches = registrations.filter((record) => record.sessionId === session.id);
    const registration = matches.length === 1 ? matches[0] : undefined;
    return {
      sessionId: session.id,
      workspaceId: session.workspace_id,
      agent: session.agent,
      observedAt: session.updated_at ?? session.created_at ?? null,
      disposition:
        registration &&
        matchesSessionScope(registration, {
          sessionId: session.id,
          workspaceId: session.workspace_id,
          agent: session.agent,
          scope: registration.scope,
          nativeIdentityHash,
        })
          ? registration.scope
          : "unregistered",
    } satisfies ScopeMigrationCandidate;
  });
  return {
    total: candidates.length,
    owned: candidates.filter(({ disposition }) => disposition === "owned").length,
    imported: candidates.filter(({ disposition }) => disposition === "imported").length,
    unregistered: candidates.filter(({ disposition }) => disposition === "unregistered").length,
    candidates,
  };
}
