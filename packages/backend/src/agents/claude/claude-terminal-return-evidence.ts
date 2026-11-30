import { withManagedLedgerReader } from "../../managed-ledger";

type TerminalReturnHistory = {
  release: number | null;
  adoption: number | null;
  follower: number | null;
};

/** Compatibility: Released records predating terminalReturn need durable evidence. */
export function readClaudeTerminalReturnEvidence(
  dataDir: string,
  sessionId: string,
  handoverAt?: string,
): boolean {
  try {
    const history = withManagedLedgerReader(dataDir, (database) =>
      database
        .prepare(
          `WITH receipts AS (
             SELECT rowid AS sequence, phase,
                    json_extract(evidence,'$.operation') AS operation,
                    json_extract(evidence,'$.executionMode') AS mode,
                    json_type(result,'$.accepted') AS accepted,
                    json_extract(result,'$.controlOutcome') AS outcome
             FROM managed_commands WHERE session_id=?
           )
           SELECT
             MAX(CASE WHEN operation='release' AND outcome IS NOT 'not-dispatched' THEN sequence END) AS release,
             MAX(CASE WHEN phase='resolved' AND accepted='true' AND COALESCE(outcome,'accepted')='accepted'
                        AND (operation='handover-terminal'
                          OR (mode='claude-managed' AND operation IN ('send','adopt-terminal')))
                      THEN sequence END) AS adoption,
             MAX(CASE WHEN phase='resolved' AND accepted='true' AND COALESCE(outcome,'accepted')='accepted'
                        AND mode='claude-follower' AND operation IN ('send','steer','queue-add')
                      THEN sequence END) AS follower
           FROM receipts`,
        )
        .get(sessionId),
    ) as TerminalReturnHistory | null;
    if (!history) return false;
    // Manual release always claimed a receipt before writing the released record. Automatic
    // release already had a verified foreground terminal and wrote no such receipt.
    if (history.release === null)
      return Boolean(handoverAt && Number.isFinite(Date.parse(handoverAt)));
    return (history.adoption ?? 0) > history.release || (history.follower ?? 0) > history.release;
  } catch {
    // Missing schema, unreadable rows and unavailable SQLite never prove manual release absent.
    return false;
  }
}
