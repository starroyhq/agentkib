import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../managed-ledger";

type Listener = (sessionId: string) => void;

const listeners = new Map<string, Set<Listener>>();

export function registeredWorker(database: DatabaseSync, sessionId: string): boolean {
  return !!database
    .prepare(`SELECT 1 FROM orchestration_leads, json_each(orchestration_leads.record, '$.lanes') AS lane
      WHERE CASE WHEN lane.type = 'object' THEN json_extract(lane.value, '$.sessionId') END = ? LIMIT 1`)
    .get(sessionId);
}

/** Read assignments, including unfamiliar stored lane shapes, without migrating the ledger. */
export function registeredProjectAgentMember(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_leads'").get())
        return false;
      return (
        !!database.prepare("SELECT 1 FROM orchestration_leads WHERE session_id=?").get(sessionId) ||
        registeredWorker(database, sessionId)
      );
    }) ?? false
  );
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
