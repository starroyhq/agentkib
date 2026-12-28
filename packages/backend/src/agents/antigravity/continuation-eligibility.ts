import {
  managedSessionHasPendingCommands,
  managedSessionHasUnknownCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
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
  const boundDevice = latestResolvedDevice(host.dataDir, request.sessionId);
  if (!request.deviceId || !boundDevice || request.deviceId !== boundDevice)
    throw new AcpUndispatchedError("session-unavailable");
}

function latestResolvedDevice(dataDir: string, sessionId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const origin = database
        .prepare(
          "SELECT device_id AS deviceId FROM managed_session_origins WHERE session_id=? AND origin_state='accepted-completed'",
        )
        .get(sessionId) as { deviceId?: string } | undefined;
      if (origin?.deviceId) return origin.deviceId;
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
