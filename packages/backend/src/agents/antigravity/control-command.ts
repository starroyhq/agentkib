import {
  claimManagedCommand,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "../../managed-ledger";
import { traceAntigravityCommandClaim } from "./admission-trace";
import { isRecord } from "./antigravity-frame-value";
import { antigravityRecoveryEvidence } from "./recovery-ledger";
import type { AntigravityControl, AntigravitySessionHost } from "./session-host";
import type { AntigravityRunnerRecord } from "./session-target";

export function claimAntigravityControl(
  host: AntigravitySessionHost,
  request: AntigravityControl,
  fingerprint: string,
  record: AntigravityRunnerRecord,
) {
  const { requestId, sessionId } = request;
  const deviceId = request.deviceId ?? null;
  const evidence = {
    operation: request.operation,
    workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
    runtimeBootId: host.runtimeBootId,
    expectedRevision: request.expectedRevision,
    turnId: request.turnId ?? null,
    nativeRequestId: request.approvalId ?? null,
    executionMode: "antigravity-acp-managed",
    ...antigravityRecoveryEvidence(record),
    ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
  };
  const previous = traceAntigravityCommandClaim(() =>
    claimManagedCommand(host.dataDir, requestId, sessionId, fingerprint, deviceId, evidence),
  );
  const identity = { requestId, sessionId, fingerprint, deviceId, evidence };
  return { previous, identity };
}

/** Settle a pre-write refusal only while the original command claim is still intact. */
export function settleAntigravityControlRefusal(
  dataDir: string,
  claim: ReturnType<typeof claimAntigravityControl>["identity"],
  result: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const { requestId, sessionId, fingerprint, deviceId, evidence } = claim;
  const key =
    "request_id=? AND session_id=? AND fingerprint=? AND device_id=? AND claim_version=1 AND evidence=?";
  const encodedEvidence = JSON.stringify(evidence);
  const identity = [requestId, sessionId, fingerprint, deviceId ?? "", encodedEvidence];
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    const { changes } = database
      .prepare(`UPDATE managed_commands SET phase='resolved',result=?
        WHERE ${key} AND phase='prepared' AND result IS NULL`)
      .run(JSON.stringify(result), ...identity);
    if (changes === 1) {
      notifyManagedCommandResolution(dataDir, requestId);
      return result;
    }
    const prior = database
      .prepare(`SELECT result FROM managed_commands WHERE ${key} AND phase='resolved'`)
      .get(...identity);
    if (typeof prior?.result !== "string") return;
    const recorded: unknown = JSON.parse(prior.result);
    if (isRecord(recorded)) return recorded;
  } finally {
    database.close();
  }
}
