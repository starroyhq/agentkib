import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";
import type { ClaudeStartupCleanupProof } from "./claude-managed-runner";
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

export function recordClaudeStartupCleanup(
  record: ClaudeRecord,
  proof: ClaudeStartupCleanupProof,
  dataDir: string,
  bootId: string,
  load: (id: string) => ClaudeRecord | null,
  validate: (record: ClaudeRecord) => void,
): void {
  if (!supportedStartupCleanupKind(proof.cleanupKind))
    throw new Error("Claude startup cleanup method unconfirmed");
  const current = load(record.id);
  if (
    !current ||
    current.released ||
    current.nativeId !== record.nativeId ||
    current.createdAt !== record.createdAt ||
    current.workspace !== record.workspace ||
    current.home !== record.home ||
    current.snapshot.status !== "outcome-unknown" ||
    current.snapshot.revision !== proof.failedRevision ||
    current.snapshot.turnId !== proof.requestId
  )
    throw new Error("Claude startup cleanup identity unconfirmed");
  validate(current);
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const other = database
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM managed_commands WHERE session_id=? AND request_id<>? AND phase<>'resolved') AS found",
      )
      .get(record.id, proof.requestId) as { found: number };
    const row = database
      .prepare(
        "SELECT evidence FROM managed_commands WHERE request_id=? AND session_id=? AND phase='prepared' AND result IS NULL",
      )
      .get(proof.requestId, record.id) as { evidence: string | null } | undefined;
    const evidence = row?.evidence ? (JSON.parse(row.evidence) as Record<string, unknown>) : null;
    if (
      other.found ||
      !evidence ||
      typeof evidence !== "object" ||
      Array.isArray(evidence) ||
      evidence.operation !== "send" ||
      evidence.executionMode !== "claude-managed" ||
      evidence.runtimeBootId !== bootId ||
      evidence.workspaceId !== record.workspaceId
    )
      throw new Error("Claude startup dispatch state unconfirmed");
    database
      .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=? AND phase='prepared'")
      .run(
        JSON.stringify({
          ...evidence,
          startupCleanup: {
            version: 2,
            nativeId: record.nativeId,
            recordCreatedAt: record.createdAt,
            workspace: record.workspace,
            home: record.home,
            userDispatched: false,
            cleanupConfirmed: true,
            cleanupKind: proof.cleanupKind,
            code: proof.code,
            failedRevision: proof.failedRevision,
            checkpoint: proof.checkpoint,
          },
        }),
        proof.requestId,
      );
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original proof write failure.
    }
    throw error;
  } finally {
    database.close();
  }
}
