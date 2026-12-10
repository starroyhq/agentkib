import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { admitControlReceipt } from "../../sessions/control-receipts";
import { readPendingManagedCommands } from "../../managed-ledger";
import { claudeReconcileBlockReason } from "./claude-reconcile";
import {
  claudeCommandFingerprintInput,
  validClaudeDeviceId,
  type ClaudeHostWork,
} from "./claude-host-state";
import { claudeManagedSessionIdPattern, type ClaudeRecord } from "./claude-managed-record";
import { uuidPattern } from "./claude-quit-evidence";
import { claudeOwnershipPending } from "./claude-receipt-scope";

const releaseFields = new Set([
  "operation",
  "sessionId",
  "requestId",
  "deviceId",
  "runtimeBootId",
  "expectedRevision",
]);

export function admitClaudeRelease(
  dataDir: string,
  bootId: string,
  sessionId: string,
  value: Record<string, unknown>,
) {
  const { requestId, deviceId, expectedRevision, runtimeBootId } = value;
  if (
    !claudeManagedSessionIdPattern.test(sessionId) ||
    !validClaudeDeviceId(deviceId) ||
    typeof requestId !== "string" ||
    !uuidPattern.test(requestId) ||
    typeof runtimeBootId !== "string" ||
    !Number.isSafeInteger(expectedRevision) ||
    Number(expectedRevision) < 0 ||
    Object.keys(value).some((key) => !releaseFields.has(key))
  )
    throw new Error("invalid-managed-release");
  const receipt = admitControlReceipt(dataDir, requestId, claudeCommandFingerprintInput(value));
  const claim = (workspaceId: string | null) =>
    receipt.claim(sessionId, deviceId, {
      operation: "release",
      workspaceId,
      runtimeBootId: bootId,
      expectedRevision,
      turnId: null,
      inputFingerprint: null,
      executionMode: "claude-managed",
    });
  const outcome = (accepted: boolean) => ({
    accepted,
    completed: accepted,
    requestId,
    sessionId,
    runtimeBootId: bootId,
    controlOutcome: accepted ? "accepted" : "not-dispatched",
  });
  const refuse = (reason: string) => {
    const result = { ...outcome(false), error: reason, reason };
    receipt.finish(result);
    return result;
  };
  return { ...receipt, requestId, claim, refuse, outcome };
}

export function claudeReleaseRefusal(
  dataDir: string,
  record: ClaudeRecord,
  live: Record<string, unknown>,
  work: readonly ClaudeHostWork[] | undefined,
  {
    hasWorker,
    starting,
    retiring,
    member,
    strict,
  }: {
    hasWorker: boolean;
    starting: boolean;
    retiring: boolean;
    member: boolean;
    strict: boolean;
  },
  requestId?: string,
) {
  const cold =
    !!record.terminalHandover &&
    live.status === "outcome-unknown" &&
    !hasWorker &&
    !starting &&
    claudeReconcileBlockReason(record) !== REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable;
  const receipts = readPendingManagedCommands(dataDir, record.id).filter(
    (command) => command.requestId !== requestId,
  );
  if (
    (live.status === "outcome-unknown" && !cold) ||
    work?.some(
      ({ status }) => status === "claimed" || status === "dispatched" || status === "unknown",
    ) ||
    receipts.some(({ phase }) => phase === "dispatched") ||
    claudeOwnershipPending(receipts, true)
  )
    return { cold, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed };
  if (retiring) return { cold, reason: REMOTE_ERROR_CODES.sessionRetiring };
  if (live.activity === "compacting") return { cold, reason: REMOTE_ERROR_CODES.sessionCompacting };
  if (
    starting ||
    (live.status !== "idle" && !cold) ||
    ((strict || record.terminalHandover) &&
      live.ownershipReason &&
      (!record.terminalHandover || live.ownershipReason !== REMOTE_ERROR_CODES.claudeOwnerBusy))
  )
    return { cold, reason: REMOTE_ERROR_CODES.sessionBusy };
  if (strict && member) return { cold, reason: REMOTE_ERROR_CODES.sessionBusy };
  if (work?.some(({ status }) => status === "pending"))
    return { cold, reason: REMOTE_ERROR_CODES.hostQueuePending };
  return { cold, reason: null };
}
