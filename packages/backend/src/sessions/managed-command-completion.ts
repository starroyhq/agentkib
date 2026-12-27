import { beginManagedLedgerWrite, openManagedLedger } from "../managed-ledger";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";
import { replayQueueEffectReceipt } from "./queue-evidence-row";
import { queueReadFactsChanged } from "./queue-read-world";
import { commitReadDeliveryFacts } from "./read-delivery-write";

type CompletionProvider = "antigravity" | "claude" | "dsh";
type CompletionRow = {
  request_id: string;
  phase: string;
  evidence: string | null;
  result: string | null;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providerFor(expectedEvidence: Record<string, string>): CompletionProvider {
  if (expectedEvidence.executionMode.startsWith("dsh-")) return "dsh";
  if (expectedEvidence.executionMode.startsWith("claude-")) return "claude";
  return "antigravity";
}

function requestIdOf(result: Record<string, unknown>): string | null | "invalid" {
  const value = result.requestId;
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" ? value : "invalid";
}

/**
 * Completes a native observation only when its provider-specific identity can
 * be proven. AGY never falls back from a missing request ID. Claude and DSH may
 * use one unique native evidence match, which preserves their legacy empty-ID
 * receipt shape without allowing a session-wide scan.
 */
export function observeManagedCommandCompletion(
  dataDir: string,
  sessionId: string,
  expectedEvidence: Record<string, string>,
  result: Record<string, unknown>,
): void {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  const provider = providerFor(expectedEvidence);
  const requestId = requestIdOf(result);
  if (requestId === "invalid") {
    database.close();
    return;
  }
  try {
    beginManagedLedgerWrite(database);
    const rows = database
      .prepare(
        "SELECT request_id,phase,evidence,result FROM managed_commands WHERE session_id=? " +
          (requestId === null ? "" : "AND request_id=? ") +
          "AND (phase='dispatched' OR (phase='resolved' AND json_extract(result,'$.accepted')=1 AND json_extract(result,'$.completed') IS NOT 1))",
      )
      .all(...(requestId === null ? [sessionId] : [sessionId, requestId])) as CompletionRow[];
    const matches = rows.filter((row) => {
      let evidence: unknown;
      try {
        evidence = row.evidence === null ? null : JSON.parse(row.evidence);
      } catch {
        return false;
      }
      return (
        object(evidence) &&
        Object.entries(expectedEvidence).every(([key, value]) => evidence[key] === value)
      );
    });
    // Missing IDs are compatible only for Claude/DSH and only with one exact
    // native evidence match. AGY stays fenced rather than scanning its session.
    if (requestId === null && (provider === "antigravity" || matches.length !== 1)) {
      database.exec("ROLLBACK");
      return;
    }
    for (const row of matches) {
      let ack: unknown;
      try {
        ack = row.result === null ? null : JSON.parse(row.result);
      } catch {
        ack = null;
      }
      const completed = {
        ...(row.phase === "resolved" && object(ack)
          ? ack
          : { ...result, requestId: row.request_id }),
        completed: true,
        completionObserved: true,
      };
      if (replayQueueEffectReceipt(row, completed)) continue;
      authorizeQueueEvidenceWrite("settle", row.request_id, row.request_id, [
        sessionId,
        row,
        expectedEvidence,
        completed,
      ]);
      database
        .prepare("UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?")
        .run(JSON.stringify(completed), row.request_id);
    }
    commitReadDeliveryFacts(database, dataDir, () =>
      queueReadFactsChanged(dataDir, "ledger", [sessionId]),
    );
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Keep the native evidence write failure if SQLite ended the transaction.
    }
    throw error;
  } finally {
    database.close();
  }
}
