import type { SessionOrchestration } from "@agentkib/web-client";
import { createContext, useContext, useMemo, type ReactNode } from "react";

export interface WorkerDisplaySession {
  id: string;
  title?: string | null;
  indexedSessionIds?: readonly string[];
  orchestration?: SessionOrchestration;
  remote?: unknown;
}

export interface WorkerDisplayCandidate {
  sessionId?: string | null;
  recordedName: string;
  roleLabel?: string | null;
}

export interface ResolvedWorkerDisplay {
  /** Current conversation title from the authorized catalog, or recordedName when absent. */
  displayName: string;
  /** Last 4 characters of sessionId, set only when >= 2 distinct peers share displayName and role. */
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
  readonly titleOf: (session: WorkerDisplaySession) => string;
}

function normalizeIdentityKey(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function shortSessionSuffix(sessionId: string | null | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  return trimmed.length >= 4 ? trimmed.slice(-4) : trimmed;
}

function canonicalSessionId(
  sessionId: string | null | undefined,
  sessionsById: ReadonlyMap<string, WorkerDisplaySession>,
): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  return sessionsById.get(trimmed)?.id ?? trimmed;
}

function deduplicateRoleLabel(
  displayName: string,
  roleLabel: string | null | undefined,
): string | undefined {
  const trimmed = roleLabel?.trim();
  if (!trimmed) return undefined;
  return normalizeIdentityKey(trimmed) === normalizeIdentityKey(displayName) ? undefined : trimmed;
}

export function createWorkerDisplayNameResolver({
  sessions,
  leadId,
  untitled,
  displayTitle,
  resolveTitle,
}: {
  sessions: readonly WorkerDisplaySession[];
  leadId?: string;
  untitled: string;
  displayTitle?: (title: string | null | undefined, untitled: string) => string;
  resolveTitle?: (session: WorkerDisplaySession) => string;
}): WorkerDisplayNameResolver {
  const formatTitle =
    displayTitle ??
    ((title: string | null | undefined, untitledLabel: string) => title?.trim() || untitledLabel);
  const titleOf = resolveTitle ?? ((session) => formatTitle(session.title, untitled));
  const sessionsById = new Map<string, WorkerDisplaySession>();
  const teamMembers: WorkerDisplaySession[] = [];
  for (const session of sessions) {
    if (session.remote) continue;
    sessionsById.set(session.id, session);
    if (session.indexedSessionIds) {
      for (const alias of session.indexedSessionIds) {
        if (alias && !sessionsById.has(alias)) sessionsById.set(alias, session);
      }
    }
    if (
      leadId &&
      session.orchestration?.role === "worker" &&
      session.orchestration.leadId === leadId
    ) {
      teamMembers.push(session);
    }
  }
  return { sessionsById, teamMembers, titleOf };
}

const emptyResolver: WorkerDisplayNameResolver = {
  sessionsById: new Map(),
  teamMembers: [],
  titleOf: (session) => session.title?.trim() || "",
};

const WorkerDisplayNameContext = createContext<WorkerDisplayNameResolver>(emptyResolver);

export function WorkerDisplayNameProvider({
  sessions,
  leadId,
  untitled,
  displayTitle,
  resolveTitle,
  children,
}: {
  sessions: readonly WorkerDisplaySession[];
  leadId?: string;
  untitled: string;
  displayTitle?: (title: string | null | undefined, untitled: string) => string;
  resolveTitle?: (session: WorkerDisplaySession) => string;
  children: ReactNode;
}) {
  const resolver = useMemo(
    () =>
      createWorkerDisplayNameResolver({ sessions, leadId, untitled, displayTitle, resolveTitle }),
    [sessions, leadId, untitled, displayTitle, resolveTitle],
  );
  return <WorkerDisplayNameContext value={resolver}>{children}</WorkerDisplayNameContext>;
}

export function useWorkerDisplayNames(): WorkerDisplayNameResolver {
  return useContext(WorkerDisplayNameContext);
}

function resolveBaseName(
  resolver: WorkerDisplayNameResolver,
  candidate: WorkerDisplayCandidate,
): { displayName: string; fromCatalog: boolean } {
  const sessionId = candidate.sessionId?.trim();
  const matched = sessionId ? resolver.sessionsById.get(sessionId) : undefined;
  if (matched) return { displayName: resolver.titleOf(matched), fromCatalog: true };
  return { displayName: candidate.recordedName, fromCatalog: false };
}

export function resolveWorkerDisplayName(
  resolver: WorkerDisplayNameResolver,
  target: WorkerDisplayCandidate,
  peers: readonly WorkerDisplayCandidate[] = [],
): ResolvedWorkerDisplay {
  const { displayName, fromCatalog } = resolveBaseName(resolver, target);
  const roleLabel = deduplicateRoleLabel(displayName, target.roleLabel);
  const targetId = canonicalSessionId(target.sessionId, resolver.sessionsById);
  const targetNameKey = normalizeIdentityKey(displayName);
  const targetRoleKey = normalizeIdentityKey(roleLabel);

  const peerSignatures = new Map<string, { nameKey: string; roleKey: string }>();
  for (const member of resolver.teamMembers) {
    peerSignatures.set(member.id, {
      nameKey: normalizeIdentityKey(resolver.titleOf(member)),
      roleKey: "",
    });
  }
  for (const peer of peers) {
    const peerId = canonicalSessionId(peer.sessionId, resolver.sessionsById);
    if (!peerId) continue;
    const { displayName: peerName } = resolveBaseName(resolver, peer);
    const peerRole = deduplicateRoleLabel(peerName, peer.roleLabel);
    peerSignatures.set(peerId, {
      nameKey: normalizeIdentityKey(peerName),
      roleKey: normalizeIdentityKey(peerRole),
    });
  }

  let hasCollision = false;
  if (targetId && targetNameKey) {
    for (const [peerId, signature] of peerSignatures) {
      if (peerId === targetId) continue;
      if (signature.nameKey === targetNameKey && signature.roleKey === targetRoleKey) {
        hasCollision = true;
        break;
      }
    }
  }

  const disambiguator = hasCollision ? shortSessionSuffix(target.sessionId) : undefined;
  const fullName = disambiguator ? `${displayName} · ${disambiguator}` : displayName;
  return { displayName, disambiguator, fullName, roleLabel, fromCatalog };
}
