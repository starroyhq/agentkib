import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  claimManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  saveManagedSettingsReceipt as savePreparedRecordReceipt,
} from "../../managed-ledger";
import { acquireManagedSessionLease } from "../../managed-session-lock";
import { canonicalize, pathIdentity } from "../../paths";
import type { BackendStore } from "../../store";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";

type ReleaseRequest = { sessionId: string; requestId: string; deviceId: string };

export function claimManagedRelease(
  dataDir: string,
  request: ReleaseRequest,
  fingerprint: string,
  record: ManagedRecord,
) {
  return claimManagedCommand(
    dataDir,
    request.requestId,
    request.sessionId,
    fingerprint,
    request.deviceId,
    {
      operation: "release",
      workspaceId: record.workspace_id,
      runtimeBootId: null,
      expectedRevision: null,
      turnId: null,
      nativeRequestId: null,
      executionMode: "codex-managed",
    },
  );
}

function releaseRefusal(request: ReleaseRequest, runtimeBootId: string, reason: string) {
  return {
    sessionId: request.sessionId,
    accepted: false,
    completed: false,
    controlOutcome: "not-dispatched",
    reason,
    requestId: request.requestId,
    runtimeBootId,
  };
}

export function rejectRetiringRelease(
  { dataDir, runtimeBootId }: { dataDir: string; runtimeBootId: string },
  request: ReleaseRequest,
  fingerprint: string,
  record: ManagedRecord,
) {
  const prior = claimManagedRelease(dataDir, request, fingerprint, record);
  if (prior) return prior;
  const result = releaseRefusal(request, runtimeBootId, REMOTE_ERROR_CODES.sessionRetiring);
  finishManagedCommand(dataDir, request.requestId, result);
  return result;
}

export function releaseInactiveManagedSession(
  host: { dataDir: string; runtimeBootId: string; store: BackendStore },
  request: ReleaseRequest,
  fingerprint: string,
  observed: ManagedRecord,
  checkInactive: (current: ManagedRecord) => boolean,
  released: () => void,
  hasHostQueueWork: () => boolean,
) {
  const { dataDir, runtimeBootId, store } = host;
  const refuse = (reason: string) => releaseRefusal(request, runtimeBootId, reason);
  let unlock: () => void;
  try {
    unlock = acquireManagedSessionLease(dataDir, request.sessionId);
  } catch (error) {
    if (error instanceof Error && error.message === "session-managed-by-another-runtime")
      return refuse("session-busy");
    throw error;
  }
  try {
    const current = managedRecordInWorkspace(dataDir, store, request.sessionId);
    if (!current || !current.native_id || current.native_id !== observed.native_id)
      return refuse("session-unavailable");
    if (
      current.workspace_id !== observed.workspace_id ||
      pathIdentity(canonicalize(current.workspace)) !==
        pathIdentity(canonicalize(observed.workspace))
    )
      return refuse("session-workspace-mismatch");
    if (current.released) return refuse(REMOTE_ERROR_CODES.sessionReleased);
    if (current.archived) return refuse("session-archived");
    if (!checkInactive(current)) return refuse("session-busy");
    if (managedSessionHasUnknownCommands(dataDir, request.sessionId))
      return refuse("control-outcome-unconfirmed");
    const prior = claimManagedRelease(dataDir, request, fingerprint, current);
    if (prior) return prior;
    if (hasHostQueueWork()) {
      const result = refuse(REMOTE_ERROR_CODES.hostQueuePending);
      finishManagedCommand(dataDir, request.requestId, result);
      return result;
    }
    const result = {
      sessionId: request.sessionId,
      released: true,
      accepted: true,
      completed: true,
      requestId: request.requestId,
      runtimeBootId,
    };
    // The local release and its receipt commit together while the runtime lease is held.
    savePreparedRecordReceipt(
      dataDir,
      {
        ...current,
        released: true,
        snapshot: { ...current.snapshot, status: "released", sendEnabled: false },
      },
      request.requestId,
      result,
    );
    released();
    return result;
  } finally {
    unlock();
  }
}
