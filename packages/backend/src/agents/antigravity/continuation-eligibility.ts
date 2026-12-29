import {
  managedSessionHasPendingCommands,
  managedSessionHasUnknownCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravityRunnerRecord } from "./session-target";
import { isAgyManagedProfileEvidence } from "../../managed/submitted-intent-replay";

type ContinuationHost = { dataDir: string; launchRevision?(): number | undefined };
type ContinuationRequest = { sessionId: string; deviceId?: string; runtimeBootId?: string };
type OriginBinding = {
  sessionId: string;
  createRequestId: string;
  nativeId: string;
  deviceId: string;
  workspaceId: string;
  runtimeBootId: string;
  cliDatabaseIdentity: string;
  requestFingerprint: string;
  claimId: string;
  originState: string;
};

/** Gate ordinary shallow sends to the same resident ACP turn generation. */
export function assertAntigravityShallowContinuation(
  host: ContinuationHost,
  request: ContinuationRequest,
  record: AntigravityRunnerRecord,
  readSource: () => AntigravityTrajectoryVersion,
) {
  const snapshot = record.runner.snapshot();
  if (
    !record.runner.connected ||
    !record.runner.client.transportOpen ||
    snapshot.status !== "idle" ||
    snapshot.turnId !== null ||
    typeof snapshot.completedTurnId !== "string" ||
    record.launchRevision !== host.launchRevision?.()
  )
    throw new AcpUndispatchedError("stale-or-disabled-control");
  try {
    const source = readSource();
    if (
      source.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity ||
      source.cli !== record.idleCliVersion.cli
    )
      throw new AcpUndispatchedError("session-open-elsewhere");
  } catch (error) {
    if (error instanceof AcpUndispatchedError) throw error;
    throw new AcpUndispatchedError("session-open-elsewhere");
  }
  const pending = managedSessionHasPendingCommands(host.dataDir, request.sessionId);
  const unknown = managedSessionHasUnknownCommands(host.dataDir, request.sessionId);
  const resolvedUnknown = hasResolvedUnknown(host.dataDir, request.sessionId);
  const incomplete = hasIncompleteAccepted(host.dataDir, request.sessionId);
  if (pending || unknown || resolvedUnknown || incomplete) {
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }
  const origin = readOriginBinding(host.dataDir, request.sessionId);
  if (origin) {
    if (
      origin.originState !== "accepted-completed" ||
      !request.deviceId ||
      origin.deviceId !== request.deviceId ||
      origin.nativeId !== record.nativeId ||
      origin.workspaceId !== record.workspaceId ||
      !request.runtimeBootId ||
      origin.runtimeBootId !== request.runtimeBootId ||
      origin.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity ||
      !origin.createRequestId ||
      !origin.requestFingerprint ||
      !origin.claimId
    )
      throw new AcpUndispatchedError("session-unavailable");
    return;
  }
  if (hasSyntheticCreateClaim(host.dataDir, request.sessionId))
    throw new AcpUndispatchedError("session-unavailable");
  const legacyDevice = readLegacyResolvedDevice(host.dataDir, request.sessionId);
  if (!request.deviceId || !legacyDevice || request.deviceId !== legacyDevice)
    throw new AcpUndispatchedError("session-unavailable");
}

function readOriginBinding(dataDir: string, sessionId: string): OriginBinding | undefined {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const origin = database
        .prepare(
          `SELECT session_id AS sessionId,create_request_id AS createRequestId,native_id AS nativeId,
             device_id AS deviceId,workspace_id AS workspaceId,runtime_boot_id AS runtimeBootId,
             cli_database_identity AS cliDatabaseIdentity,request_fingerprint AS requestFingerprint,
             claim_id AS claimId,origin_state AS originState
           FROM managed_session_origins WHERE session_id=?`,
        )
        .get(sessionId) as OriginBinding | undefined;
      return origin;
    }) ?? undefined
  );
}

function hasSyntheticCreateClaim(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) =>
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM managed_commands
             WHERE phase='resolved' AND json_extract(evidence,'$.operation')='create'
               AND json_extract(evidence,'$.agyCreateSessionId')=? LIMIT 1`,
          )
          .get(sessionId),
      ),
    ) ?? true
  );
}

function readLegacyResolvedDevice(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(
          `SELECT device_id AS deviceId FROM managed_commands
           WHERE session_id=? AND phase='resolved' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sessionId) as { deviceId?: string } | undefined;
      return row?.deviceId || undefined;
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
