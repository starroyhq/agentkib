import { readUnknownManagedCommandsBySession } from "../../managed-ledger";
import type { ClaudeRecord } from "./claude-managed-record";

/** Discover only commands whose durable receipt is still prepared or dispatched. */
export function* claudePendingReceiptSessions(
  dataDir: string,
  track: (sessionId: string) => boolean,
): Iterable<string> {
  for (const [id, commands] of readUnknownManagedCommandsBySession(dataDir, true) ?? [])
    if (
      commands.some(
        ({ evidence }) => !evidence?.executionMode || evidence.executionMode === "claude-managed",
      ) &&
      track(id)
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
