import type { SessionOrchestration } from "@agentkib/web-client";
import { createContext, useContext, useMemo, type ReactNode } from "react";

export interface WorkerDisplaySession {
  id: string;
  title?: string | null;
  indexedSessionId?: string | null;
  indexedSessionIds?: readonly string[];
  orchestration?: SessionOrchestration;
  remote?: unknown;
}

export interface WorkerDisplayCandidate {
  sessionId?: string | null;
  recordedName: string;
  roleLabel?: string | null;
}

/** A current team member whose role is known from loaded panel data. */
export interface WorkerDisplayTeamMember {
  sessionId: string;
  roleLabel?: string | null;
}

export interface ResolveWorkerDisplayOptions {
  /**
   * Disambiguation comparison scope:
   * - "team": compare only against current team members with known role evidence.
   * - "batch": compare only against the other entries in the same batched card.
   */
  scope?: "team" | "batch";
}

export interface ResolvedWorkerDisplay {
  /** Current conversation title from the authorized catalog, or recordedName when absent. */
  displayName: string;
  /** Last 4 characters of canonical row ID, set only when >= 2 distinct catalog peers share displayName and role. */
  disambiguator?: string;
  /** Plain-text name for aria-labels and hover previews. */
  fullName: string;
  /** Trimmed role label, omitted when identical to displayName ignoring whitespace and case. */
  roleLabel?: string;
  /** True when the sessionId matched an entry in the authorized catalog. */
  fromCatalog: boolean;
}

export interface WorkerDisplayNameResolver {
  readonly sessionsById: ReadonlyMap<string, WorkerDisplaySession>;
  readonly teamMembers: readonly WorkerDisplaySession[];
  readonly teamMemberIds: ReadonlySet<string>;
  readonly panelRolesById?: ReadonlyMap<string, string | null>;
  readonly normalizeId: (id: string) => string;
  readonly titleOf: (session: WorkerDisplaySession) => string;
}

function identityId(id: string): string {
  return id;
}

function normalizeIdentityKey(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function shortSessionSuffix(sessionId: string | null | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  return trimmed.length >= 4 ? trimmed.slice(-4) : trimmed;
}

function normalizeLookupId(
  sessionId: string | null | undefined,
  normalizeId: (id: string) => string,
): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  const normalized = normalizeId(trimmed).trim();
  return normalized || undefined;
}

function resolveCanonicalId(
  sessionId: string | null | undefined,
  sessionsById: ReadonlyMap<string, WorkerDisplaySession>,
  normalizeId: (id: string) => string,
): string | undefined {
  const normalized = normalizeLookupId(sessionId, normalizeId);
  if (!normalized) return undefined;
  return sessionsById.get(normalized)?.id ?? normalized;
}

/**
 * Containment deduplication (P30 §3 / sidebar-cleanup §3): omit the role label whenever
 * the conversation title already contains the role word (trimmed, case-insensitive).
 */
export function deduplicateRoleLabel(
  displayName: string,
  roleLabel: string | null | undefined,
): string | undefined {
  const trimmed = roleLabel?.trim();
  if (!trimmed) return undefined;
  const nameKey = normalizeIdentityKey(displayName);
  const roleKey = normalizeIdentityKey(trimmed);
  if (!roleKey) return undefined;
  return nameKey.includes(roleKey) ? undefined : trimmed;
}

function collectSessionAliases(
  session: WorkerDisplaySession,
  normalizeId: (id: string) => string,
): string[] {
  const aliases: string[] = [];
  const singular = normalizeLookupId(session.indexedSessionId, normalizeId);
  if (singular) aliases.push(singular);
  if (session.indexedSessionIds) {
    for (const raw of session.indexedSessionIds) {
      const alias = normalizeLookupId(raw, normalizeId);
      if (alias) aliases.push(alias);
    }
  }
  return aliases;
}

export function canonicalWorkerSessionId(
  resolver: WorkerDisplayNameResolver,
  sessionId: string | null | undefined,
): string | undefined {
  const normalized = normalizeLookupId(sessionId, resolver.normalizeId);
  if (!normalized) return undefined;
  return resolver.sessionsById.get(normalized)?.id;
}

export function createWorkerDisplayNameResolver({
  sessions,
  leadId,
  panelWorkers,
  normalizeId = identityId,
  untitled,
  displayTitle,
  resolveTitle,
}: {
  sessions: readonly WorkerDisplaySession[];
  leadId?: string;
  panelWorkers?: readonly WorkerDisplayTeamMember[];
  normalizeId?: (id: string) => string;
  untitled: string;
  displayTitle?: (title: string | null | undefined, untitled: string) => string;
  resolveTitle?: (session: WorkerDisplaySession) => string;
}): WorkerDisplayNameResolver {
  const formatTitle =
    displayTitle ??
    ((title: string | null | undefined, untitledLabel: string) => title?.trim() || untitledLabel);
  const titleOf = resolveTitle ?? ((session) => formatTitle(session.title, untitled));

  const canonicalById = new Map<string, WorkerDisplaySession>();
  const canonicalRows: WorkerDisplaySession[] = [];
  for (const session of sessions) {
    if (session.remote) continue;
    const id = normalizeLookupId(session.id, normalizeId);
    if (!id) continue;
    const normalizedRow: WorkerDisplaySession = id === session.id ? session : { ...session, id };
    if (!canonicalById.has(id)) canonicalRows.push(normalizedRow);
    canonicalById.set(id, normalizedRow);
  }

  const sessionsById = new Map<string, WorkerDisplaySession>(canonicalById);
  // Invalidate aliases that collide with any canonical ID or are claimed by >= 2 distinct rows.
  const aliasOwners = new Map<string, WorkerDisplaySession | null>();
  for (const row of canonicalRows) {
    const canonicalRow = canonicalById.get(row.id) ?? row;
    for (const alias of collectSessionAliases(canonicalRow, normalizeId)) {
      if (canonicalById.has(alias)) continue;
      const existing = aliasOwners.get(alias);
      if (existing === undefined || (existing !== null && existing.id === canonicalRow.id)) {
        aliasOwners.set(alias, canonicalRow);
      } else {
        aliasOwners.set(alias, null);
      }
    }
  }
  for (const [alias, owner] of aliasOwners) {
    if (owner) sessionsById.set(alias, owner);
  }

  const teamMembers: WorkerDisplaySession[] = [];
  const teamMemberIds = new Set<string>();
  let panelRolesById: Map<string, string | null> | undefined;

  if (panelWorkers !== undefined) {
    panelRolesById = new Map<string, string | null>();
    for (const worker of panelWorkers) {
      const lookup = normalizeLookupId(worker.sessionId, normalizeId);
      const matched = lookup ? sessionsById.get(lookup) : undefined;
      if (!matched) continue;
      if (!teamMemberIds.has(matched.id)) {
        teamMemberIds.add(matched.id);
        teamMembers.push(matched);
      }
      panelRolesById.set(matched.id, worker.roleLabel ?? null);
    }
  } else {
    const canonicalLeadId = resolveCanonicalId(leadId, sessionsById, normalizeId);
    if (canonicalLeadId) {
      for (const row of canonicalRows) {
        const canonicalRow = canonicalById.get(row.id) ?? row;
        if (canonicalRow.orchestration?.role !== "worker") continue;
        const memberLeadId = resolveCanonicalId(
          canonicalRow.orchestration.leadId,
          sessionsById,
          normalizeId,
        );
        if (memberLeadId === canonicalLeadId && !teamMemberIds.has(canonicalRow.id)) {
          teamMemberIds.add(canonicalRow.id);
          teamMembers.push(canonicalRow);
        }
      }
    }
  }

  return { sessionsById, teamMembers, teamMemberIds, panelRolesById, normalizeId, titleOf };
}

const emptyResolver: WorkerDisplayNameResolver = {
  sessionsById: new Map(),
  teamMembers: [],
  teamMemberIds: new Set(),
  normalizeId: identityId,
  titleOf: (session) => session.title?.trim() || "",
};

const WorkerDisplayNameContext = createContext<WorkerDisplayNameResolver>(emptyResolver);

export function WorkerDisplayNameProvider({
  sessions,
  leadId,
  panelWorkers,
  normalizeId,
  untitled,
  displayTitle,
  resolveTitle,
  children,
}: {
  sessions: readonly WorkerDisplaySession[];
  leadId?: string;
  panelWorkers?: readonly WorkerDisplayTeamMember[];
  normalizeId?: (id: string) => string;
  untitled: string;
  displayTitle?: (title: string | null | undefined, untitled: string) => string;
  resolveTitle?: (session: WorkerDisplaySession) => string;
  children: ReactNode;
}) {
  const resolver = useMemo(
    () =>
      createWorkerDisplayNameResolver({
        sessions,
        leadId,
        panelWorkers,
        normalizeId,
        untitled,
        displayTitle,
        resolveTitle,
      }),
    [sessions, leadId, panelWorkers, normalizeId, untitled, displayTitle, resolveTitle],
  );
  return <WorkerDisplayNameContext value={resolver}>{children}</WorkerDisplayNameContext>;
}

export function useWorkerDisplayNames(): WorkerDisplayNameResolver {
  return useContext(WorkerDisplayNameContext);
}

export function resolveWorkerDisplayName(
  resolver: WorkerDisplayNameResolver,
  target: WorkerDisplayCandidate,
  peers: readonly WorkerDisplayCandidate[] = [],
  options: ResolveWorkerDisplayOptions = {},
): ResolvedWorkerDisplay {
  const normalizedTargetId = normalizeLookupId(target.sessionId, resolver.normalizeId);
  const matched = normalizedTargetId ? resolver.sessionsById.get(normalizedTargetId) : undefined;
  if (!matched) {
    const displayName = target.recordedName;
    const roleLabel = deduplicateRoleLabel(displayName, target.roleLabel);
    return {
      displayName,
      disambiguator: undefined,
      fullName: displayName,
      roleLabel,
      fromCatalog: false,
    };
  }

  const displayName = resolver.titleOf(matched);
  const roleLabel = deduplicateRoleLabel(displayName, target.roleLabel);
  const targetCanonicalId = matched.id;
  const targetNameKey = normalizeIdentityKey(displayName);
  const targetRoleKey = normalizeIdentityKey(roleLabel);
  const scope = options.scope ?? "team";

  let hasCollision = false;
  if (targetNameKey) {
    if (scope === "batch") {
      for (const peer of peers) {
        const peerLookup = normalizeLookupId(peer.sessionId, resolver.normalizeId);
        const matchedPeer = peerLookup ? resolver.sessionsById.get(peerLookup) : undefined;
        if (!matchedPeer || matchedPeer.id === targetCanonicalId) continue;
        const peerName = resolver.titleOf(matchedPeer);
        const peerRole = deduplicateRoleLabel(peerName, peer.roleLabel);
        if (
          normalizeIdentityKey(peerName) === targetNameKey &&
          normalizeIdentityKey(peerRole) === targetRoleKey
        ) {
          hasCollision = true;
          break;
        }
      }
    } else if (resolver.teamMemberIds.has(targetCanonicalId)) {
      const latestReportRoleById = new Map<string, string | null>();
      for (const peer of peers) {
        const peerLookup = normalizeLookupId(peer.sessionId, resolver.normalizeId);
        const matchedPeer = peerLookup ? resolver.sessionsById.get(peerLookup) : undefined;
        if (!matchedPeer || !resolver.teamMemberIds.has(matchedPeer.id)) continue;
        latestReportRoleById.set(matchedPeer.id, peer.roleLabel ?? null);
      }
      for (const member of resolver.teamMembers) {
        if (member.id === targetCanonicalId) continue;
        let knownRole: string | null | undefined;
        if (resolver.panelRolesById?.has(member.id)) {
          knownRole = resolver.panelRolesById.get(member.id);
        } else if (latestReportRoleById.has(member.id)) {
          knownRole = latestReportRoleById.get(member.id);
        } else {
          continue;
        }
        const peerName = resolver.titleOf(member);
        const peerRole = deduplicateRoleLabel(peerName, knownRole);
        if (
          normalizeIdentityKey(peerName) === targetNameKey &&
          normalizeIdentityKey(peerRole) === targetRoleKey
        ) {
          hasCollision = true;
          break;
        }
      }
    }
  }

  const disambiguator = hasCollision ? shortSessionSuffix(targetCanonicalId) : undefined;
  const fullName = disambiguator ? `${displayName} · ${disambiguator}` : displayName;
  return { displayName, disambiguator, fullName, roleLabel, fromCatalog: true };
}

export interface WorkerRoleChangeMember {
  sessionId: string;
  name: string;
}

export function resolveWorkerRoleChangeName(
  resolver: WorkerDisplayNameResolver,
  workers: readonly WorkerRoleChangeMember[],
  workerSessionId: string,
  genericWorkerLabel: string,
): string {
  const lookup = normalizeLookupId(workerSessionId, resolver.normalizeId);
  const matched = lookup ? resolver.sessionsById.get(lookup) : undefined;
  const catalogTitle = matched ? resolver.titleOf(matched).trim() : "";

  const currentWorker = workers.find((worker) => {
    const workerLookup = normalizeLookupId(worker.sessionId, resolver.normalizeId);
    if (!workerLookup) return false;
    if (matched) {
      const workerMatched = resolver.sessionsById.get(workerLookup);
      if (workerMatched && workerMatched.id === matched.id) return true;
    }
    return lookup !== undefined && workerLookup === lookup;
  });
  if (currentWorker) {
    if (catalogTitle) return catalogTitle;
    return currentWorker.name.trim() || genericWorkerLabel;
  }

  if (catalogTitle) return catalogTitle;
  return genericWorkerLabel;
}
