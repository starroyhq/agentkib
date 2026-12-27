import { hasProvenManagedCommandResult } from "./control-attempt-facts";
import { withManagedLedgerReader } from "../managed-ledger";

/** Any non-proven outcome keeps native content out of the historical fact view. */
export function managedSessionHasUnprovenCommands(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const rows = database
        .prepare(
          `SELECT request_id,session_id,phase,result,evidence FROM managed_commands
           WHERE session_id=? AND (phase IN ('prepared','dispatched') OR phase='resolved')`,
        )
        .all(sessionId) as Array<{
        request_id: string;
        session_id: string;
        phase: string;
        result: string | null;
        evidence: string | null;
      }>;
      return rows.some(({ request_id, session_id, phase, result, evidence }) => {
        if (phase !== "resolved" || !result || !evidence) return true;
        try {
          return !hasProvenManagedCommandResult(JSON.parse(result), JSON.parse(evidence), {
            requestId: request_id,
            sessionId: session_id,
          });
        } catch {
          return true;
        }
      });
    }) ?? false
  );
}
