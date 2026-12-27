import { withManagedLedgerReader } from "../managed-ledger";

/** Any non-proven outcome keeps native content out of the historical fact view. */
export function managedSessionHasUnprovenCommands(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(
          `SELECT EXISTS(
            SELECT 1 FROM managed_commands
            WHERE session_id=? AND (
              phase IN ('prepared','dispatched') OR
              (phase='resolved' AND (
                (json_extract(result,'$.controlOutcome') IS NULL OR
                 json_extract(result,'$.controlOutcome')='unknown') OR
                json_extract(result,'$.reason')='control-outcome-unconfirmed'
              ))
            )
          ) AS found`,
        )
        .get(sessionId) as { found: number };
      return row.found === 1;
    }) ?? false
  );
}
