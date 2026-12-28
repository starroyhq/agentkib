import type { DatabaseSync } from "node:sqlite";

export type ManagedCommandReplayRow = {
  session_id: string;
  device_id?: string | null;
  fingerprint: string;
  phase: string;
  result: string | null;
  evidence?: string | null;
  submitted_intent_snapshot?: string | null;
  ledger_row_state?: string | null;
  preservation_state?: string | null;
  settlement_state?: string | null;
};

export function installSubmittedIntentSnapshotGuard(database: DatabaseSync): void {
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_immutable
    BEFORE UPDATE OF submitted_intent_snapshot ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NEW.submitted_intent_snapshot
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS managed_commands_submitted_intent_snapshot_delete
    BEFORE DELETE ON managed_commands
    WHEN OLD.submitted_intent_snapshot IS NOT NULL
      AND OLD.evidence LIKE '%"executionMode":"antigravity-acp-managed"%'
    BEGIN
      SELECT RAISE(ABORT, 'submitted-intent-snapshot-delete-forbidden');
    END
  `);
}

function isAntigravityManagedRow(row: ManagedCommandReplayRow): boolean {
  try {
    const evidence = row.evidence ? JSON.parse(row.evidence) : null;
    return (
      evidence?.executionMode === "antigravity-acp-managed" &&
      ["send", "settings", "antigravity-create"].includes(evidence.operation)
    );
  } catch {
    return false;
  }
}

export function failClosedManagedReplay(row: ManagedCommandReplayRow, requestId: string) {
  if (!isAntigravityManagedRow(row)) return;
  const snapshot = row.submitted_intent_snapshot;
  const ledger = row.ledger_row_state;
  const preservation = row.preservation_state;
  const settlement = row.settlement_state;
  if (
    !snapshot ||
    !ledger ||
    !preservation ||
    !settlement ||
    (ledger === "resolved" && preservation === "not-applicable" && settlement === "pending") ||
    (settlement === "withheld" && preservation === "not-applicable")
  )
    return {
      accepted: false,
      completed: false,
      requestId,
      controlOutcome: "unknown",
      reason: "submitted-intent-unproven",
    };
  if (settlement === "withheld" || preservation.startsWith("unknown-"))
    return {
      accepted: false,
      completed: false,
      requestId,
      controlOutcome: "unknown",
      reason: "control-outcome-unconfirmed",
    };
  return undefined;
}
