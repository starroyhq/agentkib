import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { AcpUndispatchedError } from "./antigravity-acp";

const EXECUTION_MODE = "antigravity-acp-managed";

type Host = { dataDir: string; runtimeBootId: string };

type JsonRecord = Record<string, unknown>;

function record(value: string | null): JsonRecord | undefined {
  if (!value) return;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : undefined;
  } catch {
    return;
  }
}

function isSettledWithoutWrite(result: JsonRecord | undefined) {
  return (
    result?.controlOutcome === "not-dispatched" &&
    result.accepted === false &&
    result.completed === false
  );
}

function isCompleted(result: JsonRecord | undefined) {
  return result?.accepted === true && result.completed === true;
}

function validBindingEvidence(evidence: JsonRecord, binding: ManagedBinding) {
  if (evidence.operation === "create" && evidence.nativeId === undefined) return true;
  const lease = evidence.agyLease;
  if (
    evidence.nativeId !== binding.nativeId ||
    lease === null ||
    typeof lease !== "object" ||
    Array.isArray(lease)
  )
    return false;
  const row = lease as Record<string, unknown>;
  return row.bindingHostId === binding.hostId && row.slotId === binding.slotId;
}

function commandTargetsBinding(
  row: { session_id: string; evidence: string | null; result: string | null },
  binding: ManagedBinding,
) {
  const evidence = record(row.evidence);
  const result = record(row.result);
  const sessionMatches =
    row.session_id === binding.sessionId ||
    (row.session_id.startsWith("antigravity-create:") &&
      (evidence?.agyCreateSessionId === binding.sessionId ||
        result?.sessionId === binding.sessionId ||
        (evidence?.operation === "create" &&
          evidence.workspaceId === binding.workspaceId &&
          evidence.agyCreateSessionId === undefined &&
          result?.sessionId === undefined)));
  if (!sessionMatches) return;
  if (!evidence || evidence.executionMode !== EXECUTION_MODE) return;
  if (evidence.workspaceId !== binding.workspaceId) return;
  return { evidence, result, valid: validBindingEvidence(evidence, binding) };
}

function oldCommandIsUnsettled(
  row: { phase: string; evidence: string | null; result: string | null },
  runtimeBootId: string,
) {
  const evidence = record(row.evidence);
  const result = record(row.result);
  if (evidence?.runtimeBootId === runtimeBootId) return false;
  if (typeof evidence?.runtimeBootId !== "string") return true;
  if (row.phase === "dispatched") return true;
  if (isSettledWithoutWrite(result) || isCompleted(result)) return false;
  return result?.controlOutcome === "unknown" || result?.accepted === true;
}

/** Legacy ledger derived tasks remain isolated until terminal evidence exists. */
function legacyCompatibilityDerivedTask(
  database: DatabaseSync,
  binding: ManagedBinding,
  runtimeBootId: string,
) {
  if (!hasWorkerTasksTable(database)) return false;
  const rows = database
    .prepare(
      `SELECT task.request_id AS requestId, task.turn_id AS turnId, command.phase,
          command.evidence, command.result
       FROM orchestration_worker_tasks task
       JOIN orchestration_leads lead ON lead.session_id=task.lead_id
       JOIN json_each(lead.record,'$.lanes') lane
         ON json_extract(lane.value,'$.id')=task.lane_id
       LEFT JOIN managed_commands command
         ON command.request_id=task.request_id AND command.session_id=?
       WHERE json_extract(lane.value,'$.sessionId')=?
         AND json_extract(lane.value,'$.workspaceId')=?`,
    )
    .all(binding.sessionId, binding.sessionId, binding.workspaceId) as Array<{
    phase?: string;
    evidence?: string | null;
    result?: string | null;
    turnId?: string | null;
  }>;
  return rows.some((row) => {
    const evidence = record(row.evidence ?? null);
    if (!evidence || evidence.executionMode !== EXECUTION_MODE) return false;
    if (evidence.runtimeBootId === runtimeBootId) return false;
    if (row.phase === "dispatched" || row.turnId) return true;
    return !isSettledWithoutWrite(record(row.result ?? null));
  });
}

/**
 * Old AGY work is admissible only after every old command and derived task has a
 * durable no-write or completed result. This check is read-only and fail-closed.
 */
export function hasAntigravityUpgradeWork(host: Host, binding: ManagedBinding): boolean {
  if (binding.storageScope !== "shared-slot") return false;
  try {
    return (
      withManagedLedgerReader(
        host.dataDir,
        (database) => {
          const rows = database
            .prepare(
              `SELECT session_id, phase, evidence, result
             FROM managed_commands
             WHERE session_id=? OR session_id LIKE 'antigravity-create:%'`,
            )
            .all(binding.sessionId) as Array<{
            session_id: string;
            phase: string;
            evidence: string | null;
            result: string | null;
          }>;
          if (
            rows.some((row) => {
              const matched = commandTargetsBinding(row, binding);
              if (matched === undefined) return false;
              const old = oldCommandIsUnsettled(row, host.runtimeBootId);
              return (
                old ||
                (!matched.valid && record(row.evidence)?.runtimeBootId !== host.runtimeBootId)
              );
            })
          )
            return true;
          return legacyCompatibilityDerivedTask(database, binding, host.runtimeBootId);
        },
        "no-wait",
      ) !== false
    );
  } catch {
    return true;
  }
}

export function assertAntigravityUpgradeAdmission(host: Host, binding: ManagedBinding): void {
  if (hasAntigravityUpgradeWork(host, binding))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
