import {
  managedSessionHasPendingCommands,
  managedSessionHasUnknownCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravityRunnerRecord } from "./session-target";
import { isAgyManagedProfileEvidence } from "../../managed/submitted-intent-replay";
import { readOriginBinding } from "./create-origin-binding";
import { traceAntigravityAdmission } from "./admission-trace";
import { performance } from "node:perf_hooks";

type ContinuationHost = { dataDir: string; launchRevision?(): number | undefined };
type ContinuationRequest = { sessionId: string; deviceId?: string; runtimeBootId?: string };
type LegacyReceipt = {
  deviceId?: string;
  operation?: string;
  runtimeBootId?: string;
  workspaceId?: string;
  accepted?: boolean;
  completed?: boolean;
  completionObserved?: boolean;
  controlOutcome?: string;
  nativeId?: string;
};

/** Gate ordinary shallow sends to the same resident ACP turn generation. */
export function assertAntigravityShallowContinuation(
  host: ContinuationHost,
  request: ContinuationRequest,
  record: AntigravityRunnerRecord,
  readSource: () => AntigravityTrajectoryVersion,
) {
  const started = performance.now();
  const refuse = (reason: string, failureFields: string[]) => {
    traceAntigravityAdmission({ stage: "eligibility", result: "refused", failureFields }, started);
    return new AcpUndispatchedError(reason);
  };
  const snapshot = record.runner.snapshot();
  if (
    !record.runner.connected ||
    !record.runner.client.transportOpen ||
    snapshot.status !== "idle" ||
    snapshot.turnId !== null ||
    typeof snapshot.completedTurnId !== "string" ||
    record.launchRevision !== host.launchRevision?.()
  )
    throw refuse("stale-or-disabled-control", ["runnerState"]);
  try {
    const source = readSource();
    if (
      source.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity ||
      source.cli !== record.idleCliVersion.cli
    )
      throw refuse("session-open-elsewhere", ["cliDatabaseIdentity"]);
  } catch (error) {
    if (error instanceof AcpUndispatchedError) throw error;
    throw refuse("session-open-elsewhere", ["cliDatabaseIdentity"]);
  }
  const pending = managedSessionHasPendingCommands(host.dataDir, request.sessionId);
  const unknown = managedSessionHasUnknownCommands(host.dataDir, request.sessionId);
  const resolvedUnknown = hasResolvedUnknown(host.dataDir, request.sessionId);
  const incomplete = hasIncompleteAccepted(host.dataDir, request.sessionId);
  if (pending || unknown || resolvedUnknown || incomplete) {
    throw refuse("control-outcome-unconfirmed", [
      ...(pending ? ["pendingCommands"] : []),
      ...(unknown ? ["unknownCommands"] : []),
      ...(resolvedUnknown ? ["resolvedUnknown"] : []),
      ...(incomplete ? ["incompleteAccepted"] : []),
    ]);
  }
  const origin = readOriginBinding(host.dataDir, request.sessionId);
  if (origin) {
    if (
      origin.sessionId !== request.sessionId ||
      origin.originState !== "accepted-completed" ||
      !request.deviceId ||
      origin.deviceId !== request.deviceId ||
      origin.nativeId !== record.nativeId ||
      origin.workspaceId !== record.workspaceId ||
      !request.runtimeBootId ||
      origin.runtimeBootId !== request.runtimeBootId ||
      origin.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity ||
      origin.claimFailureFields.length > 0 ||
      !origin.createRequestId ||
      !origin.requestFingerprint ||
      !origin.claimId
    ) {
      const fields = [
        origin.sessionId !== request.sessionId && "sessionId",
        origin.originState !== "accepted-completed" && "originState",
        !request.deviceId || origin.deviceId !== request.deviceId ? "deviceId" : undefined,
        origin.nativeId !== record.nativeId ? "nativeId" : undefined,
        origin.workspaceId !== record.workspaceId ? "workspaceId" : undefined,
        !request.runtimeBootId || origin.runtimeBootId !== request.runtimeBootId
          ? "runtimeBootId"
          : undefined,
        origin.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity
          ? "cliDatabaseIdentity"
          : undefined,
        ...origin.claimFailureFields,
        !origin.createRequestId && "createRequestId",
        !origin.requestFingerprint && "requestFingerprint",
        !origin.claimId && "claimId",
      ].filter((value): value is string => !!value);
      throw refuse("session-unavailable", fields);
    }
    return;
  }
  // Ordinary interactive sessions never receive a create-origin row. They may
  // continue only while this resident unbound runner remains the live witness.
  // A synthetic create claim is still a create session, even if its evidence
  // operation field was pruned or malformed, and therefore remains fenced.
  if (!record.binding && !hasSyntheticCreateMarker(host.dataDir, request.sessionId)) {
    const legacy = readLegacyResolvedReceipt(host.dataDir, request.sessionId);
    if (
      !legacy ||
      !request.deviceId ||
      legacy.deviceId !== request.deviceId ||
      legacy.operation !== "send" ||
      legacy.runtimeBootId !== request.runtimeBootId ||
      legacy.workspaceId !== record.workspaceId ||
      legacy.nativeId !== record.nativeId ||
      legacy.accepted !== true ||
      legacy.completed !== true ||
      legacy.completionObserved !== true ||
      legacy.controlOutcome !== "accepted"
    )
      throw refuse("session-unavailable", ["legacyReceipt"]);
    return;
  }
  throw refuse("session-unavailable", ["originBinding"]);
}

function hasSyntheticCreateMarker(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) =>
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM managed_commands
             WHERE phase='resolved'
               AND json_valid(evidence)
               AND json_extract(evidence,'$.operation') IN ('create','antigravity-create')
               AND json_extract(evidence,'$.agyCreateSessionId')=?
             LIMIT 1`,
          )
          .get(sessionId),
      ),
    ) ?? true
  );
}

function readLegacyResolvedReceipt(dataDir: string, sessionId: string): LegacyReceipt | undefined {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(
          `SELECT device_id AS deviceId,result FROM managed_commands
           WHERE session_id=? AND phase='resolved' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sessionId) as { deviceId?: string; result?: string | null } | undefined;
      if (!row?.result) return undefined;
      try {
        const result = JSON.parse(row.result) as LegacyReceipt;
        return { ...result, deviceId: row.deviceId };
      } catch {
        return undefined;
      }
    }) ?? undefined
  );
}

function hasResolvedUnknown(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const rows = database
        .prepare(`SELECT result FROM managed_commands WHERE session_id=? AND phase='resolved'`)
        .all(sessionId) as Array<{ result: string | null }>;
      return rows.some(({ result }) => {
        if (!result) return true;
        try {
          const value = JSON.parse(result) as Record<string, unknown>;
          return (
            value.controlOutcome === "unknown" ||
            value.outcome === "unknown" ||
            value.reason === "control-outcome-unconfirmed"
          );
        } catch {
          return true;
        }
      });
    }) ?? true
  );
}

function hasIncompleteAccepted(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const rows = database
        .prepare(
          `SELECT result,evidence,ledger_row_state,preservation_state,settlement_state
             FROM managed_commands WHERE session_id=? AND phase='resolved'`,
        )
        .all(sessionId) as Array<{
        result: string | null;
        evidence: string | null;
        ledger_row_state?: string | null;
        preservation_state?: string | null;
        settlement_state?: string | null;
      }>;
      return rows.some(
        ({ result, evidence, ledger_row_state, preservation_state, settlement_state }) => {
          let agyManaged = false;
          try {
            agyManaged = isAgyManagedProfileEvidence(evidence ? JSON.parse(evidence) : null);
          } catch {
            agyManaged = false;
          }
          if (agyManaged && ledger_row_state !== "resolved") return true;
          if (agyManaged && settlement_state === "withheld") return true;
          if (agyManaged && (preservation_state === null || preservation_state === undefined))
            return true;
          if (agyManaged && preservation_state?.startsWith("unknown-")) return true;
          if (!result) return false;
          try {
            const value = JSON.parse(result) as Record<string, unknown>;
            return value.accepted === true && value.completed !== true;
          } catch {
            return true;
          }
        },
      );
    }) ?? true
  );
}
