import type { DatabaseSync } from "node:sqlite";
import { queueAttemptOwned } from "./queue-evidence-snapshot";
import { scheduledQueueProof, type FrozenQueueProof } from "./queue-private-evidence";
import { queueClaimOwnership } from "./personal-queue-attempt-facts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { EvidenceAxis } from "./evidence-adjudication";

export type ScheduledSourceProof = (
  database: DatabaseSync,
  declarations: unknown[],
) => EvidenceAxis;

export type ObservedClaim = {
  registered: boolean;
  refusedBeforeClaim?: boolean;
  source?: ScheduledSourceProof;
};

const claimObservation = new AsyncLocalStorage<{
  requestId: string;
  prepared: ObservedClaim;
  authorize?: () => void;
  dispatch?: ScheduledClaimIdentity;
}>();

type ScheduledClaimIdentity = {
  key: string;
  itemId: string;
  sessionId: string;
  workspaceId: string;
  nativeId?: string;
  runtimeBootId: string;
  deviceId: string;
  expectedRevision: number;
  fingerprint: string;
  executionMode: string;
  assertPermit: () => void;
  frozenProof?: FrozenQueueProof;
};

/** A removed or rolled-back claim must never look like a refusal before registration. */
export function observeControlClaim<T>(
  requestId: string,
  prepared: ObservedClaim,
  run: () => T,
  authorize?: () => void,
  dispatch?: ScheduledClaimIdentity,
): T {
  return claimObservation.run({ requestId, prepared, authorize, dispatch }, run);
}

/** A physical source is fixed at the actual write, then checked in the settlement transaction. */
export function observeScheduledControlSource(requestId: string, proof: ScheduledSourceProof) {
  const current = claimObservation.getStore();
  if (current?.requestId === requestId && current.dispatch) current.prepared.source = proof;
}

// Only a provider that has ended its preflight without delegating work can attest this.
export function observeScheduledPreflightRefusal(requestId: string): void {
  const current = claimObservation.getStore();
  if (current?.requestId === requestId && current.dispatch && !current.prepared.registered)
    current.prepared.refusedBeforeClaim = true;
}

export function observeControlClaimPreparation(requestId: string): void {
  const scope = claimObservation.getStore();
  if (scope?.requestId === requestId) scope.prepared.registered = true;
}

/** Provider preflight and the final queue mark authorize different effects. */
export function scheduledControlAuthority(requestId: string): (() => void) | undefined {
  const scope = claimObservation.getStore();
  return scope?.requestId === requestId ? scope.authorize : undefined;
}

export function scheduledControlClaimObserved(requestId: string): boolean {
  const scope = claimObservation.getStore();
  return scope?.requestId === requestId && scope.dispatch !== undefined;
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
  const dispatch = current?.requestId === requestId ? current.dispatch : undefined;
  if (dispatch)
    scheduledQueueProof(database, dispatch, {
      requestId,
      sessionId,
      deviceId,
      fingerprint,
      evidence,
    });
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
