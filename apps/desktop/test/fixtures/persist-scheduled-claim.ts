import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../../packages/backend/src/managed-ledger";
import {
  queuedSendRequest,
  scheduledSendFingerprint,
} from "../../../../packages/backend/src/sessions/serial-queue-dispatch";

/** Model an ACP or DSH adapter's successful delivery, including its independent receipt. */
export function acceptScheduledFixture(
  dataDir: string,
  request: ReturnType<typeof queuedSendRequest>,
  workspaceId: string,
  executionMode: string,
  beforeWrite: () => void,
  nativeWrite: () => void,
) {
  const { requestId, sessionId, deviceId, runtimeBootId, expectedRevision } = request;
  claimManagedCommand(
    dataDir,
    requestId,
    sessionId,
    scheduledSendFingerprint(request, executionMode),
    deviceId,
    {
      operation: "send",
      workspaceId,
      executionMode,
      runtimeBootId,
      expectedRevision,
      serialQueueBound: true,
    },
  );
  try {
    beforeWrite();
  } catch (error) {
    const refusal = {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: error instanceof Error ? error.message : "control-preflight-rejected",
      requestId,
      sessionId,
      runtimeBootId,
    };
    finishManagedCommand(dataDir, requestId, refusal);
    return refusal;
  }
  dispatchManagedCommand(dataDir, requestId);
  nativeWrite();
  const result = { accepted: true, requestId, sessionId, runtimeBootId };
  finishManagedCommand(dataDir, requestId, result);
  return result;
}

/** Inject persisted pre-upgrade or conflicting evidence without going through current admission. */
export function persistScheduledClaimFixture(
  dataDir: string,
  requestId: string,
  sessionId: string,
  fingerprint: string,
  deviceId: string | null,
  evidence: Record<string, unknown>,
): null {
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("Expected a fixture database");
  try {
    database
      .prepare(`INSERT INTO managed_commands
      (request_id,session_id,fingerprint,device_id,phase,claim_version,evidence,result)
      VALUES (?,?,?,?,'prepared',1,?,NULL)`)
      .run(requestId, sessionId, fingerprint, deviceId ?? "", JSON.stringify(evidence));
    return null;
  } finally {
    database.close();
  }
}
