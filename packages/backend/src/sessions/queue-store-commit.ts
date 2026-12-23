import type { DatabaseSync } from "node:sqlite";
import { stableJson } from "./control-fingerprint";
import { consumeTransitionPermit, transitionAuthority } from "./transition-authority";

function version(payload: string | null) {
  if (payload === null) return null;
  const { revision, bootId } = JSON.parse(payload) as { revision: number; bootId?: string };
  return { revision, bootId, payload };
}

export function authorizeQueueStoreCommit(
  database: DatabaseSync,
  scope: string,
  original: string | null,
  proposed: string | null,
): void {
  const current = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(scope);
  if ((current?.record ?? null) !== original) throw new Error("control-outcome-unconfirmed");
  const previous = version(original);
  const next = version(proposed);
  const decision = transitionAuthority({
    kind: "queue-store",
    scope,
    previous,
    next,
    inTransaction: database.isTransaction,
  });
  if (decision.effect !== "allow-queue-store") throw new Error("control-outcome-unconfirmed");
  consumeTransitionPermit(decision.permit, "queue-store", stableJson([scope, previous, next]), [
    "queue:stored-state",
  ]);
}

export function writeQueueStoreRecord(
  database: DatabaseSync,
  sessionId: string,
  previous: string | undefined,
  record: string,
): boolean {
  if (record === previous) return false;
  authorizeQueueStoreCommit(database, sessionId, previous ?? null, record);
  database
    .prepare(
      "INSERT INTO claude_host_states(session_id,record) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record",
    )
    .run(sessionId, record);
  return true;
}

export function deleteQueueStoreRecord(database: DatabaseSync, sessionId: string): void {
  const previous = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(sessionId);
  if (typeof previous?.record !== "string") return;
  authorizeQueueStoreCommit(database, sessionId, previous.record, null);
  database.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(sessionId);
}
