import type { DatabaseSync } from "node:sqlite";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";
import { replayQueueEffectReceipt } from "./queue-evidence-row";
import { queueReadFactsChanged } from "./queue-read-world";
import { commitReadDeliveryFacts } from "./read-delivery-write";

export type ManagedCompletionProvider = "antigravity" | "claude" | "dsh";
type CompletionRow = {
  request_id: string;
  phase: string;
  evidence: string | null;
  result: string | null;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestIdOf(result: Record<string, unknown>): string | null | "invalid" {
  const value = result.requestId;
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" ? value : "invalid";
}

function providerAllowsLegacyRequestId(provider: ManagedCompletionProvider): boolean {
  return { antigravity: false, claude: true, dsh: true }[provider];
}

/**
 * Completes a native observation only when its provider-specific identity can
 * be proven. AGY never falls back from a missing request ID. Claude and DSH may
 * use one unique native evidence match, which preserves their older empty-ID
 * receipt shape without allowing a session-wide scan.
 */
export function observeManagedCommandCompletion(
  database: DatabaseSync,
  dataDir: string,
  sessionId: string,
  provider: ManagedCompletionProvider,
  expectedEvidence: Record<string, string>,
  result: Record<string, unknown>,
  beginWrite: (database: DatabaseSync) => void,
): void {
  if (typeof expectedEvidence.executionMode !== "string" || !expectedEvidence.executionMode) return;
  const requestId = requestIdOf(result);
  if (requestId === "invalid") return;
  try {
    beginWrite(database);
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
    // Compatibility: Claude/DSH legacy receipts may omit request IDs.
    // Missing IDs are compatible only for Claude/DSH and only with one exact
    // native evidence match. AGY stays fenced rather than scanning its session.
    if (requestId === null && (!providerAllowsLegacyRequestId(provider) || matches.length !== 1)) {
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
  }
}
