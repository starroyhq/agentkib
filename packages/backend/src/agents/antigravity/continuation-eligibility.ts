import {
  managedSessionHasPendingCommands,
  managedSessionHasUnknownCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { isRecord } from "./antigravity-frame-value";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import type { AntigravityRunnerRecord } from "./session-target";

type ContinuationHost = { dataDir: string; launchRevision?(): number | undefined };
type ContinuationRequest = { sessionId: string; deviceId?: string };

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
  if (
    managedSessionHasPendingCommands(host.dataDir, request.sessionId) ||
    managedSessionHasUnknownCommands(host.dataDir, request.sessionId) ||
    hasResolvedUnknown(host.dataDir, request.sessionId) ||
    hasIncompleteAccepted(host.dataDir, request.sessionId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  const boundDevice = latestResolvedDevice(host.dataDir, request.sessionId, record.nativeId);
  if (!request.deviceId || !boundDevice || request.deviceId !== boundDevice)
    throw new AcpUndispatchedError("session-unavailable");
}

function latestResolvedDevice(dataDir: string, sessionId: string, nativeId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(
          `SELECT device_id AS deviceId FROM managed_commands
           WHERE session_id=? AND phase='resolved' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sessionId) as { deviceId?: string } | undefined;
      if (row?.deviceId) return row.deviceId;
      const createRows = database
        .prepare(
          `SELECT device_id AS deviceId,result,evidence FROM managed_commands
           WHERE phase='resolved' AND json_valid(result) AND json_valid(evidence)
             AND json_extract(evidence,'$.operation')='create'
             AND json_extract(result,'$.accepted')=1
             AND json_extract(result,'$.completed')=1
             AND json_extract(result,'$.sessionId')=?
           ORDER BY rowid DESC LIMIT 4`,
        )
        .all(sessionId) as Array<{
        deviceId?: string;
        result?: string;
        evidence?: string;
      }>;
      for (const candidate of createRows) {
        try {
          const result = JSON.parse(String(candidate.result)) as Record<string, unknown>;
          const evidence = JSON.parse(String(candidate.evidence)) as Record<string, unknown>;
          if (
            isRecord(result) &&
            isRecord(evidence) &&
            result.sessionId === sessionId &&
            result.nativeId === nativeId &&
            evidence.nativeId === nativeId &&
            typeof evidence.operation === "string" &&
            evidence.operation === "create"
          )
            return candidate.deviceId || undefined;
        } catch {
          continue;
        }
      }
      return undefined;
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
        .prepare(`SELECT result FROM managed_commands WHERE session_id=? AND phase='resolved'`)
        .all(sessionId) as Array<{ result: string | null }>;
      return rows.some(({ result }) => {
        if (!result) return false;
        try {
          const value = JSON.parse(result) as Record<string, unknown>;
          return value.accepted === true && value.completed !== true;
        } catch {
          return true;
        }
      });
    }) ?? true
  );
}
