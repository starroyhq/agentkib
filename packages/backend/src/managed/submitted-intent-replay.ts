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

export function normalizeManagedStates(database: DatabaseSync): void {
  database.exec(`
    UPDATE managed_commands
    SET ledger_row_state=CASE WHEN phase='resolved' THEN 'resolved' ELSE 'prepared' END,
        preservation_state=CASE WHEN phase='resolved' THEN 'unknown-unproven' ELSE 'not-applicable' END,
        settlement_state=CASE WHEN phase='resolved' THEN 'withheld' ELSE 'pending' END
    WHERE submitted_intent_snapshot IS NULL
      AND json_valid(evidence)
      AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed'
      AND json_extract(evidence,'$.operation') IN ('send','settings','antigravity-create')
      AND (ledger_row_state='prepared' OR preservation_state='not-applicable' OR settlement_state='pending')
  `);
}

export function submittedIntentSnapshotIsProven(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  const target = snapshot.targetIdentity;
  return (
    snapshot.version === 1 &&
    typeof snapshot.operation === "string" &&
    snapshot.operation.length > 0 &&
    typeof snapshot.intentId === "string" &&
    snapshot.intentId.length > 0 &&
    typeof snapshot.requestId === "string" &&
    snapshot.requestId.length > 0 &&
    typeof snapshot.attemptId === "string" &&
    snapshot.attemptId.length > 0 &&
    typeof snapshot.sessionId === "string" &&
    snapshot.sessionId.length > 0 &&
    typeof snapshot.source === "string" &&
    snapshot.source.length > 0 &&
    typeof snapshot.productionEntry === "string" &&
    snapshot.productionEntry.length > 0 &&
    typeof snapshot.observedAt === "number" &&
    Number.isFinite(snapshot.observedAt) &&
    !!target &&
    typeof target === "object" &&
    !Array.isArray(target)
  );
}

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
      AND (json_valid(OLD.evidence)=0 OR json_extract(OLD.evidence,'$.executionMode')='antigravity-acp-managed')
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
  let parsedSnapshot: unknown;
  try {
    parsedSnapshot = snapshot ? JSON.parse(snapshot) : null;
  } catch {
    parsedSnapshot = null;
  }
  let result: Record<string, unknown> | null = null;
  try {
    result = row.result ? JSON.parse(row.result) : null;
  } catch {
    result = null;
  }
  const operation = typeof result?.operation === "string" ? result.operation : "";
  const explicitTerminal =
    result?.controlOutcome === "not-dispatched" ||
    (result?.controlOutcome === "accepted" && result?.completed === true) ||
    (result?.controlOutcome === "accepted" && operation === "settings") ||
    (result?.accepted === false && result?.controlOutcome === "unknown") ||
    (result?.accepted === true &&
      result?.completed === false &&
      (result?.controlOutcome === undefined || result?.controlOutcome === "accepted"));
  if (explicitTerminal) return undefined;
  if (
    !submittedIntentSnapshotIsProven(parsedSnapshot) ||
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
