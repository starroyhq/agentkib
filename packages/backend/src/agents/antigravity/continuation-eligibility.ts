import { managedSessionHasPendingCommands, withManagedLedgerReader } from "../../managed-ledger";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityRunnerRecord } from "./session-target";

type ContinuationHost = { dataDir: string; launchRevision?(): number | undefined };
type ContinuationRequest = { sessionId: string; deviceId?: string };

/** Gate ordinary shallow sends to the same resident ACP turn generation. */
export function assertAntigravityShallowContinuation(
  host: ContinuationHost,
  request: ContinuationRequest,
  record: AntigravityRunnerRecord,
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
  if (
    managedSessionHasPendingCommands(host.dataDir, request.sessionId) ||
    managedSessionHasUnknownCommands(host.dataDir, request.sessionId) ||
    hasResolvedUnknown(host.dataDir, request.sessionId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  if (request.deviceId && !sameDevice(host.dataDir, request.sessionId, request.deviceId))
    throw new AcpUndispatchedError("session-unavailable");
}

function sameDevice(dataDir: string, sessionId: string, deviceId: string) {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare(
          `SELECT device_id AS deviceId FROM managed_commands WHERE session_id=? AND phase='resolved' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sessionId) as { deviceId?: string } | undefined;
      return row?.deviceId === deviceId;
    }) ?? false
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
