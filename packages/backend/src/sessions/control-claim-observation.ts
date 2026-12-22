import type { DatabaseSync } from "node:sqlite";
import { queueAttemptOwned, queueClaimOwnership } from "./queue-evidence-snapshot";
import { AsyncLocalStorage } from "node:async_hooks";

const claimObservation = new AsyncLocalStorage<{
  requestId: string;
  prepared(): void;
  authorize?: () => void;
  dispatch?: ScheduledClaimIdentity;
}>();

type ScheduledClaimIdentity = {
  key: string;
  itemId: string;
  sessionId: string;
  workspaceId: string;
  runtimeBootId: string;
  deviceId: string;
  expectedRevision: number;
  fingerprint: string;
  executionMode: string;
  assertPermit: () => void;
};

/** A removed or rolled-back claim must never look like a refusal before registration. */
export function observeControlClaim<T>(
  requestId: string,
  prepared: () => void,
  run: () => T,
  authorize?: () => void,
  dispatch?: ScheduledClaimIdentity,
): T {
  return claimObservation.run({ requestId, prepared, authorize, dispatch }, run);
}

export function observeControlClaimPreparation(requestId: string): void {
  const scope = claimObservation.getStore();
  if (scope?.requestId === requestId) scope.prepared();
}

/** Provider preflight and the final queue mark authorize different effects. */
export function scheduledControlAuthority(requestId: string): (() => void) | undefined {
  const scope = claimObservation.getStore();
  return scope?.requestId === requestId ? scope.authorize : undefined;
}

/** A scheduled send may claim its own reserved number, using its exact in-flight identity. */
function ownsScheduledControlClaim(
  database: DatabaseSync,
  requestId: string,
  sessionId: string,
  deviceId: string | null,
  fingerprint: string,
  evidence: Record<string, unknown>,
) {
  const current = claimObservation.getStore();
  const dispatch = current?.dispatch;
  if (current?.requestId === requestId) dispatch?.assertPermit();
  return (
    current?.requestId === requestId &&
    dispatch !== undefined &&
    evidence.operation === "send" &&
    dispatch.sessionId === sessionId &&
    dispatch.deviceId === deviceId &&
    dispatch.fingerprint === fingerprint &&
    dispatch.workspaceId === evidence.workspaceId &&
    dispatch.expectedRevision === evidence.expectedRevision &&
    dispatch.executionMode === evidence.executionMode &&
    dispatch.runtimeBootId === evidence.runtimeBootId &&
    queueClaimOwnership(database, { ...dispatch, requestId }) === "P"
  );
}

export function assertScheduledControlClaim(
  database: DatabaseSync,
  requestId: string,
  sessionId: string,
  deviceId: string | null,
  fingerprint: string,
  evidence: Record<string, unknown>,
): void {
  const current = claimObservation.getStore();
  if (
    ((current?.requestId === requestId && current.dispatch !== undefined) ||
      queueAttemptOwned(database, requestId)) &&
    !ownsScheduledControlClaim(database, requestId, sessionId, deviceId, fingerprint, evidence)
  )
    throw new Error("request-id-reused-with-different-input");
}

export function beforeScheduledControlWrite(authorize: () => void, onRefused: () => void) {
  return () => {
    try {
      authorize();
    } catch (error) {
      onRefused();
      throw error;
    }
  };
}
