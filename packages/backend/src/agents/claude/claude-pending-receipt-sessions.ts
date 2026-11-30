import { readUnknownManagedCommandsBySession, withManagedLedgerReader } from "../../managed-ledger";
import { isClaudeOwnershipRecoveryReceipt } from "./claude-lease-recovery";
import type { ClaudeRecord } from "./claude-managed-record";

function unconfirmedScheduledSessionIds(dataDir: string, bootId: string): string[] {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      const rows = database
        .prepare(`
      SELECT session_id FROM claude_host_states AS host
      WHERE CASE WHEN json_valid(host.record) THEN EXISTS (
        SELECT 1 FROM json_each(host.record, '$.work') AS item
        WHERE CASE WHEN item.type = 'object' THEN
          json_extract(item.value, '$.status') = 'unknown'
          OR (json_extract(host.record, '$.bootId') <> ?
              AND json_extract(item.value, '$.status') = 'dispatched')
        END
      ) END
    `)
        .all(bootId);
      return rows.flatMap(({ session_id }) => (typeof session_id === "string" ? [session_id] : []));
    }) ?? []
  );
}

/** Discover durable commands in flight and queued work still awaiting delivery evidence. */
export function* claudePendingReceiptSessions(
  dataDir: string,
  track: (sessionId: string) => boolean,
  bootId: string,
  inflightInputSessions?: Iterable<string>,
): Iterable<string> {
  const eligible = (id: string) => {
    try {
      return track(id);
    } catch {
      // Malformed metadata or an unsettled legacy binding can affect this candidate only.
      return false;
    }
  };
  for (const id of inflightInputSessions ?? []) if (eligible(id)) yield id;
  for (const id of unconfirmedScheduledSessionIds(dataDir, bootId)) if (eligible(id)) yield id;
  for (const [id, commands] of readUnknownManagedCommandsBySession(dataDir, true) ?? [])
    if (
      commands.some(
        ({ evidence }) =>
          !evidence?.executionMode ||
          evidence.executionMode === "claude-managed" ||
          isClaudeOwnershipRecoveryReceipt(evidence),
      ) &&
      eligible(id)
    )
      yield id;
}

export function hasUnconfirmedClaudeSnapshot(record: ClaudeRecord): boolean {
  const { status, reason, exitedForegroundTurnId } = record.snapshot;
  return (
    !record.released &&
    (typeof exitedForegroundTurnId === "string" ||
      (status === "outcome-unknown" && typeof reason === "string"))
  );
}
