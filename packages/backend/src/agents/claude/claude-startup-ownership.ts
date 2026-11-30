import { withManagedLedgerReader } from "../../managed-ledger";
import type { ClaudeRecord } from "./claude-managed-record";

export const startupFailureCodes = new Set([
  "initialize-timeout",
  "initialize-write-failed",
  "process-start-failed",
  "process-exited",
  "stream-closed",
]);

export function supportedStartupCleanupKind(kind: unknown): boolean {
  return (
    kind === "not-started" || (kind === "mac-owned-process-tree" && process.platform === "darwin")
  );
}

/** If exact startup recovery did not settle the snapshot, a native session probe cannot rule out
 * a detached child created during initialization. Only consider evidence for this startup. */
export function claudeStartupWriterUnconfirmed(dataDir: string, record: ClaudeRecord): boolean {
  const { status, reason, turnId } = record.snapshot;
  if (status !== "outcome-unknown") return false;
  if (reason === "Claude initialize timed out") return true;
  if (typeof turnId !== "string" || !turnId) return false;
  // Older runner records have no cleanup marker when the platform cannot prove
  // an empty process tree. A still-prepared send and its startup reason identify
  // this case without fencing a send that was already handed to the CLI.
  const closedDuringStartup =
    reason === "Claude stream closed" ||
    (typeof reason === "string" && /^Claude process exited \((?:-?\d+|unknown)\)$/.test(reason));
  return (
    withManagedLedgerReader(
      dataDir,
      (database) =>
        !!database
          .prepare(`
      SELECT 1 FROM managed_commands WHERE request_id=? AND session_id=?
        AND CASE WHEN json_valid(evidence) THEN
          json_extract(evidence,'$.executionMode')='claude-managed'
          AND json_extract(evidence,'$.operation')='send'
          AND json_extract(evidence,'$.workspaceId')=?
          AND (json_type(evidence,'$.startupCleanup')='object' OR (?=1 AND phase='prepared' AND result IS NULL))
        END
    `)
          .get(turnId, record.id, record.workspaceId, Number(closedDuringStartup)),
    ) ?? false
  );
}
