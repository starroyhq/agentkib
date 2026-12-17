import type { Lead } from "../orchestration-registry";

type Listener = (sessionId: string) => void;

const listeners = new Map<string, Set<Listener>>();
const readAuthorities = new Map<string, symbol>();

export function leadReadAuthority(lead: Lead | null) {
  return (
    lead &&
    JSON.stringify([
      lead.createdAt,
      lead.deviceId,
      lead.reason === "authorization-changed",
      [...lead.scope.workspaceIds].sort(),
      [...(lead.scope.approvals ?? [])].sort(),
      lead.scope.answers === true,
    ])
  );
}

function authorityKey(dataDir: string, id: string) {
  return JSON.stringify([dataDir, id]);
}

export function invalidateLeadReadAuthority(dataDir: string, id: string): void {
  readAuthorities.delete(authorityKey(dataDir, id));
}

export function captureLeadReadAuthority(dataDir: string, id: string) {
  const key = authorityKey(dataDir, id);
  const token = readAuthorities.get(key) ?? Symbol();
  readAuthorities.delete(key);
  readAuthorities.set(key, token);
  // An evicted observation cannot establish uninterrupted authorization.
  if (readAuthorities.size > 2048) readAuthorities.delete(readAuthorities.keys().next().value!);
  return () => readAuthorities.get(key) === token;
}

export function observeRoleChanges(dataDir: string, listener: Listener): () => void {
  const registered = listeners.get(dataDir) ?? new Set<Listener>();
  registered.add(listener);
  listeners.set(dataDir, registered);
  return () => {
    registered.delete(listener);
    if (!registered.size) listeners.delete(dataDir);
  };
}

export function roleSnapshot(
  lead: {
    sessionId: string;
    createdAt: string;
    lanes: readonly { id: string; sessionId: string; workspaceId: string }[];
  } | null,
): Map<string, string> {
  const roles = new Map<string, string>();
  if (lead) {
    roles.set(lead.sessionId, JSON.stringify(["lead", lead.sessionId, lead.createdAt]));
    for (const lane of lead.lanes)
      roles.set(
        lane.sessionId,
        JSON.stringify(["worker", lead.sessionId, lane.id, lane.workspaceId]),
      );
  }
  return roles;
}

/** Notify only after commit so a rollback or idempotent replay cannot retire valid revisions. */
export function publishRoleChanges(
  dataDir: string,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): void {
  const registered = listeners.get(dataDir);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(id) === after.get(id)) continue;
    invalidateLeadReadAuthority(dataDir, id);
    if (!registered) continue;
    for (const listener of registered) {
      try {
        listener(id);
      } catch {
        // A projection callback cannot change an already committed role result.
      }
    }
  }
}
