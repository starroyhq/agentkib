type Listener = (sessionId: string) => void;

const listeners = new Map<string, Set<Listener>>();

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
  if (!registered?.size) return;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(id) === after.get(id)) continue;
    for (const listener of registered) {
      try {
        listener(id);
      } catch {
        // A projection callback cannot change an already committed role result.
      }
    }
  }
}
