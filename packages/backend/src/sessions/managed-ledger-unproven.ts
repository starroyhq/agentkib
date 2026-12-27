import { hasProvenManagedCommandResult } from "./control-attempt-facts";
import { withManagedLedgerReader } from "../managed-ledger";

/** Any non-proven outcome keeps native content out of the historical fact view. */
export function managedSessionHasUnprovenCommands(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const rows = database
        .prepare(
          `SELECT phase,result FROM managed_commands
           WHERE session_id=? AND (phase IN ('prepared','dispatched') OR phase='resolved')`,
        )
        .all(sessionId) as Array<{ phase: string; result: string | null }>;
      return rows.some(({ phase, result }) => {
        if (phase !== "resolved" || !result) return true;
        try {
          return !hasProvenManagedCommandResult(JSON.parse(result));
        } catch {
          return true;
        }
      });
    }) ?? false
  );
}
