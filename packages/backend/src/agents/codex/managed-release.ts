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
import {
  codexRecordReleased,
  managedRecordInWorkspace,
  type ManagedRecord,
} from "./managed-records";

type ReleaseRequest = { sessionId: string; requestId: string; deviceId: string };

export function claimManagedRelease(
  dataDir: string,
  request: ReleaseRequest,
  fingerprint: string,
  record: ManagedRecord | undefined,
) {
  return claimManagedCommand(
    dataDir,
    request.requestId,
    request.sessionId,
    fingerprint,
    request.deviceId,
    {
      operation: "release",
      workspaceId: record?.workspace_id ?? null,
      runtimeBootId: null,
      expectedRevision: null,
      turnId: null,
      nativeRequestId: null,
      executionMode: "codex-managed",
    },
  );
}

export function releaseRefusal(request: ReleaseRequest, runtimeBootId: string, reason: string) {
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

export function releaseInactiveManagedSession(
  host: { dataDir: string; runtimeBootId: string; store: BackendStore },
  request: ReleaseRequest,
  fingerprint: string,
  observed: ManagedRecord,
  strongOwnership: boolean,
  checkInactive: (current: ManagedRecord) => string | undefined,
  released: () => void,
) {
  const { dataDir, runtimeBootId, store } = host;
  const prior = claimManagedRelease(dataDir, request, fingerprint, observed);
  if (prior) return prior;
  const refuse = (reason: string) => {
    const result = releaseRefusal(request, runtimeBootId, reason);
    finishManagedCommand(dataDir, request.requestId, result);
    return result;
  };
  let unlock: () => void;
  try {
    unlock = acquireManagedSessionLease(dataDir, request.sessionId);
  } catch (error) {
    if (error instanceof Error && error.message === "session-managed-by-another-runtime")
      return refuse(
        managedSessionHasUnknownCommands(dataDir, request.sessionId)
          ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
          : REMOTE_ERROR_CODES.sessionBusy,
      );
    return refuse("control-preflight-rejected");
  }
  try {
    let current: ManagedRecord;
    let reason: string | undefined;
    try {
      const record = managedRecordInWorkspace(dataDir, store, request.sessionId);
      if (!record || !record.native_id || record.native_id !== observed.native_id)
        return refuse("session-unavailable");
      current = record;
      if (
        current.workspace_id !== observed.workspace_id ||
        pathIdentity(canonicalize(current.workspace)) !==
          pathIdentity(canonicalize(observed.workspace))
      )
        return refuse("session-workspace-mismatch");
      if (codexRecordReleased(current, strongOwnership))
        return refuse(REMOTE_ERROR_CODES.sessionReleased);
      if (current.archived) return refuse("session-archived");
      reason = checkInactive(current);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : "control-preflight-rejected");
    }
    if (reason) return refuse(reason);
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
