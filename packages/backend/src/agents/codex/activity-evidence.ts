import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";

export type TurnActivityEvidence = "not-settled" | "settled" | "unverified";

export type CodexActivityEvidence = {
  turn(turnId: string): TurnActivityEvidence;
  isSteer(turnId: string, requestId: string): boolean;
};

/** Directory evidence is ancillary. An unreadable ledger cannot date an observation. */
function readEvidence<T>(dataDir: string, read: (database: DatabaseSync) => T): T | null {
  try {
    return withManagedLedgerReader(dataDir, read, "no-wait");
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return;
  const parsed: unknown = JSON.parse(value);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
    return parsed as Record<string, unknown>;
}

export function codexActivityEvidence(
  dataDir: string,
  sessionId: string,
  workspaceId: string,
  runtimeBootId: string,
): CodexActivityEvidence {
  return {
    turn: (turnId) =>
      readEvidence(dataDir, (database) => {
        // A terminal fact is already durable for this exact session and round.
        // It can be attached to the last item, so a check of only the latest turn
        // or the special end-marker ID cannot reject all old notifications.
        const row = database
          .prepare(
            `SELECT CASE WHEN json_valid(event) THEN 'settled' ELSE 'unverified' END AS proof
             FROM managed_events WHERE session_id=? AND CASE WHEN json_valid(event)
               THEN event ->> '$.turn_id' = ?
                 AND event ->> '$.turn_meta.outcome' IN ('completed', 'failed', 'aborted')
               ELSE 1 END
             LIMIT 1`,
          )
          .get(sessionId, turnId);
        return row?.proof === "settled" || row?.proof === "unverified" ? row.proof : "not-settled";
      }) ?? "unverified",
    isSteer: (turnId, requestId) =>
      readEvidence(dataDir, (database) => {
        const row = database
          .prepare(
            "SELECT phase,evidence,result FROM managed_commands WHERE request_id=? AND session_id=?",
          )
          .get(requestId, sessionId);
        if (!row) return false;
        const evidence = object(row.evidence);
        if (
          evidence?.operation !== "steer" ||
          evidence.executionMode !== "codex-managed" ||
          evidence.turnId !== turnId ||
          evidence.workspaceId !== workspaceId ||
          evidence.runtimeBootId !== runtimeBootId
        )
          return false;
        // A native item can arrive before the command reply. The durable
        // dispatch boundary and the native item together prove acceptance.
        if (row.phase === "dispatched") return row.result === null;
        if (row.phase !== "resolved") return false;
        const result = object(row.result);
        return (
          result?.accepted === true &&
          (result.controlOutcome === undefined || result.controlOutcome === "accepted") &&
          result.requestId === requestId &&
          result.sessionId === sessionId &&
          result.runtimeBootId === runtimeBootId
        );
      }) === true,
  };
}
