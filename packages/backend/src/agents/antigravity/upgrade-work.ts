import {
  controlRequestFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import { traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityRecoveryBlocker } from "../../sessions/antigravity-recovery-evidence";
import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import { hasWorkerTasksTable } from "../../orchestration-turn-sources";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_EXECUTION_MODE as EXECUTION_MODE } from "./recovery-ledger";
import { exactBindingLease, hasNativeWriteAnchor } from "./upgrade-command-proof";
import { isSerialQueueControl } from "../../sessions/serial-session-queue";

type Host = { dataDir: string; runtimeBootId: string };

type JsonRecord = Record<string, unknown>;
type CommandRow = {
  request_id: string;
  session_id: string;
  phase: string;
  claim_version: number;
  evidence: string | null;
  result: string | null;
};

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

function verifiedZeroWrite(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  sessionId: string | undefined,
) {
  return (
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    isSettledWithoutWrite(result) &&
    result?.requestId === row.request_id &&
    result.sessionId === sessionId &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result.runtimeBootId === evidence.runtimeBootId &&
    !hasNativeWriteAnchor(evidence)
  );
}

function validBindingEvidence(evidence: JsonRecord, binding: ManagedBinding) {
  if (
    evidence.operation === "create" &&
    evidence.nativeId === undefined &&
    evidence.agyCreateSessionId === undefined &&
    evidence.agyLease === undefined
  )
    return true;
  const lease = evidence.agyLease;
  if (
    evidence.nativeId !== binding.nativeId ||
    lease === null ||
    typeof lease !== "object" ||
    Array.isArray(lease)
  )
    return false;
  const row = lease as Record<string, unknown>;
  return (
    row.bindingHostId === binding.hostId &&
    row.slotId === binding.slotId &&
    (row.bindingCreatedAt === undefined || row.bindingCreatedAt === binding.createdAt)
  );
}

function commandBindingCandidate(row: CommandRow, binding: ManagedBinding) {
  const evidence = record(row.evidence);
  const result = record(row.result);
  const syntheticCreate = row.session_id.startsWith("antigravity-create:");
  const linkedCreate =
    syntheticCreate &&
    (evidence?.agyCreateSessionId === binding.sessionId ||
      result?.sessionId === binding.sessionId ||
      (evidence && exactBindingLease(evidence, binding)));
  const workspaceCreate =
    syntheticCreate &&
    evidence?.operation === "create" &&
    evidence.workspaceId === binding.workspaceId &&
    evidence.agyCreateSessionId === undefined &&
    result?.sessionId === undefined;
  if (row.session_id !== binding.sessionId && !linkedCreate && !workspaceCreate) return;
  const validScope =
    evidence?.executionMode === EXECUTION_MODE &&
    evidence.workspaceId === binding.workspaceId &&
    (!linkedCreate || evidence.operation === "create");
  return {
    evidence: validScope ? evidence : undefined,
    result,
    linkedCreate,
  };
}

function isUnlocatedCreateRefusal(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
) {
  return (
    evidence.operation === "create" &&
    row.session_id === `antigravity-create:${row.request_id}` &&
    evidence.agyCreateSessionId === undefined &&
    evidence.nativeId === undefined &&
    evidence.agyLease === undefined &&
    evidence.cliDatabaseIdentity === undefined &&
    verifiedZeroWrite(row, evidence, result, undefined)
  );
}

function bindingCommands(database: DatabaseSync, binding: ManagedBinding) {
  return database
    .prepare(
      `SELECT request_id, session_id, phase, claim_version, evidence, result
         FROM managed_commands
         WHERE session_id=? OR session_id LIKE 'antigravity-create:%'`,
    )
    .iterate(binding.sessionId) as Iterable<CommandRow>;
}

function isQueueBookkeeping(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  binding: ManagedBinding,
) {
  // A queued draft can survive recovery. Its native dispatch has a separate send claim.
  return (
    row.claim_version === 1 &&
    row.phase === "resolved" &&
    row.session_id === binding.sessionId &&
    isSerialQueueControl(evidence.operation) &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result?.requestId === row.request_id &&
    result.runtimeBootId === evidence.runtimeBootId &&
    result.sessionId === binding.sessionId &&
    ((evidence.nativeId === undefined && evidence.agyLease === undefined) ||
      exactBindingLease(evidence, binding)) &&
    result.accepted === true &&
    result.controlOutcome !== "unknown" &&
    result.controlOutcome !== "not-dispatched" &&
    !hasNativeWriteAnchor(evidence)
  );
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
  runtimeBootId?: string,
) {
  if (!hasWorkerTasksTable(database)) return;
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
    requestId: string;
    phase?: string;
    evidence?: string | null;
    result?: string | null;
    turnId?: string | null;
  }>;
  const derived = rows.find((row) => {
    const evidence = record(row.evidence ?? null);
    if (runtimeBootId === undefined && (!evidence || row.turnId)) return true;
    if (!evidence || evidence.executionMode !== EXECUTION_MODE) return false;
    if (runtimeBootId !== undefined && evidence.runtimeBootId === runtimeBootId) return false;
    if (row.phase === "dispatched" || row.turnId) return true;
    return !isSettledWithoutWrite(record(row.result ?? null));
  });
  if (!derived) return;
  const id = derived.requestId;
  return {
    reason: "derived-work-unverified" as const,
    ...((controlRequestFingerprint(id) || workerReviewRequestFingerprint(id)) && {
      blockingRequestId: id,
    }),
  };
}

function commandBlocker(
  row: CommandRow,
  binding: ManagedBinding,
  reason: AntigravityRecoveryBlocker["reason"],
): AntigravityRecoveryBlocker {
  const evidence = record(row.evidence);
  const result = record(row.result);
  // Workspace-wide create claims may block a target before the session is known.
  // Only disclose a request number when the original record identifies this session.
  const owned =
    (result?.sessionId === undefined || result.sessionId === binding.sessionId) &&
    (row.session_id === binding.sessionId ||
      (row.session_id === `antigravity-create:${row.request_id}` &&
        evidence?.agyCreateSessionId === binding.sessionId));
  const numbered =
    controlRequestFingerprint(row.request_id) ?? workerReviewRequestFingerprint(row.request_id);
  return { reason, ...(owned && numbered && { blockingRequestId: row.request_id }) };
}

/**
 * Old AGY work is admissible only after every old command and derived task has a
 * durable no-write or completed result. This check is read-only and fail-closed.
 */
export function antigravityUpgradeBlocker(
  host: Host,
  binding: ManagedBinding,
  mode?: "startup",
): AntigravityRecoveryBlocker | null {
  if (binding.storageScope !== "shared-slot") return null;
  try {
    const result = withManagedLedgerReader(
      host.dataDir,
      (database) => {
        for (const row of bindingCommands(database, binding)) {
          const matched = commandBindingCandidate(row, binding);
          if (!matched) continue;
          const { evidence, result, linkedCreate } = matched;
          // A native-identity link with conflicting textual identity must also block in this boot.
          if (
            linkedCreate &&
            evidence?.agyCreateSessionId !== binding.sessionId &&
            result?.sessionId !== binding.sessionId
          )
            return commandBlocker(row, binding, "first-write-unverified");
          if (evidence?.runtimeBootId === host.runtimeBootId) continue;
          if (!evidence) {
            if (linkedCreate) return commandBlocker(row, binding, "first-write-unverified");
            continue;
          }
          if (!linkedCreate && isUnlocatedCreateRefusal(row, evidence, result)) continue;
          const valid = validBindingEvidence(evidence, binding);
          if (!mode && isQueueBookkeeping(row, evidence, result, binding)) continue;
          // An early upgrade refusal settles before a runner/lease can be obtained.
          // Only an exact no-write receipt with no conflicting native identity can clear it.
          if (
            !mode &&
            !valid &&
            ["send", "settings"].includes(String(evidence.operation)) &&
            evidence.nativeId === undefined &&
            evidence.agyLease === undefined &&
            verifiedZeroWrite(row, evidence, result, binding.sessionId)
          )
            continue;
          if (!valid) {
            const state = oldCommandIsUnsettled(row, host.runtimeBootId);
            return {
              ...commandBlocker(row, binding, "old-binding-unverified"),
              ...(state && { outcomeUnconfirmed: true as const }),
            };
          }
          if (
            (hasNativeWriteAnchor(evidence) &&
              (isSettledWithoutWrite(result) || isSerialQueueControl(evidence.operation))) ||
            oldCommandIsUnsettled(row, host.runtimeBootId)
          )
            return commandBlocker(row, binding, "old-outcome-unconfirmed");
        }
        return legacyCompatibilityDerivedTask(database, binding, host.runtimeBootId) ?? false;
      },
      "no-wait",
    );
    return result === false ? null : (result ?? { reason: "ledger-unavailable" });
  } catch {
    return { reason: "ledger-unavailable" };
  }
}

export function hasAntigravityUpgradeWork(host: Host, binding: ManagedBinding): boolean {
  return antigravityUpgradeBlocker(host, binding) !== null;
}

export function assertAntigravityOrdinaryAttachment(
  host: Host,
  binding: ManagedBinding,
  database: string | null,
  readOnly: boolean,
): void {
  if (!database || antigravityResumeBlocker(host, binding, database, readOnly ? "read" : "attach"))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

/** A pre-prompt create receipt proves absence of old prompt work for this target only. */
export function antigravityResumeBlocker(
  host: Host,
  binding: ManagedBinding,
  cliDatabaseIdentity: string,
  ordinary?: "read" | "attach",
): AntigravityRecoveryBlocker | null {
  try {
    const verdict = withManagedLedgerReader(
      host.dataDir,
      (database) => {
        if (ordinary) {
          let oldWork = false;
          for (const row of bindingCommands(database, binding)) {
            const candidate = commandBindingCandidate(row, binding);
            if (!candidate) continue;
            const { evidence, result, linkedCreate } = candidate;
            if (
              linkedCreate &&
              evidence?.agyCreateSessionId !== binding.sessionId &&
              result?.sessionId !== binding.sessionId
            )
              return commandBlocker(row, binding, "first-write-unverified");
            if (
              evidence?.runtimeBootId === host.runtimeBootId ||
              (!linkedCreate && evidence && isUnlocatedCreateRefusal(row, evidence, result))
            )
              continue;
            if (ordinary === "read") return commandBlocker(row, binding, "first-write-unverified");
            oldWork = true;
            break;
          }
          if (!oldWork) return true;
        }
        let createdWithoutPrompt = false;
        for (const row of bindingCommands(database, binding)) {
          const matched = commandBindingCandidate(row, binding);
          if (!matched) continue;
          const { evidence, result, linkedCreate } = matched;
          if (!evidence)
            return commandBlocker(
              row,
              binding,
              linkedCreate ? "first-write-unverified" : "old-binding-unverified",
            );
          if (isQueueBookkeeping(row, evidence, result, binding)) continue;
          if (
            evidence.operation === "create" &&
            evidence.agyCreateSessionId !== binding.sessionId
          ) {
            if (!linkedCreate && isUnlocatedCreateRefusal(row, evidence, result)) continue;
            return commandBlocker(row, binding, "first-write-unverified");
          }
          if (
            (evidence.nativeId !== undefined || evidence.agyLease !== undefined) &&
            !exactBindingLease(evidence, binding)
          )
            return commandBlocker(row, binding, "old-binding-unverified");
          if (
            !verifiedZeroWrite(
              row,
              evidence,
              result,
              evidence.operation === "create" ? undefined : binding.sessionId,
            )
          )
            return commandBlocker(
              row,
              binding,
              evidence.operation === "create"
                ? "first-write-unverified"
                : "old-outcome-unconfirmed",
            );
          if (evidence.operation === "create") {
            if (
              !exactBindingLease(evidence, binding) ||
              evidence.cliDatabaseIdentity !== cliDatabaseIdentity ||
              row.session_id !== `antigravity-create:${row.request_id}` ||
              evidence.agyFirstPromptWritten !== false ||
              createdWithoutPrompt
            )
              return commandBlocker(row, binding, "first-write-unverified");
            createdWithoutPrompt = true;
          }
        }
        return (
          legacyCompatibilityDerivedTask(database, binding) ??
          (createdWithoutPrompt || { reason: "first-write-unverified" as const })
        );
      },
      "no-wait",
    );
    return verdict === true ? null : (verdict ?? { reason: "ledger-unavailable" });
  } catch {
    return { reason: "ledger-unavailable" };
  }
}

export function assertAntigravityUpgradeAdmission(
  host: Host,
  binding: ManagedBinding,
  mode?: "startup",
): void {
  const started = performance.now();
  const blocker = antigravityUpgradeBlocker(host, binding, mode);
  if (!blocker) return;
  traceAntigravityRecoveryBlocker(
    { stage: "upgrade-admission", result: blocker.reason },
    blocker,
    started,
  );
  throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
