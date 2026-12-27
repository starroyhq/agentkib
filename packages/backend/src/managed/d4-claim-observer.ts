import type { DatabaseSync } from "node:sqlite";

export type ManagedClaimObservation = Readonly<{
  requestId: string;
  sessionId: string;
  fingerprint: string;
  deviceId: string;
  phase: string;
  evidence: Readonly<Record<string, unknown>>;
}>;

type Observer = (observation: ManagedClaimObservation) => void;

let observer: Observer | undefined;

/** Test-only observation seam. Observer failures never affect ledger behavior. */
export function installManagedClaimObserver(next: Observer | undefined): () => void {
  const previous = observer;
  observer = next;
  return () => {
    if (observer === next) observer = previous;
  };
}

export function notifyManagedClaimObserver(observation: ManagedClaimObservation): void {
  try {
    observer?.(observation);
  } catch {
    // Observation is diagnostic only and must not change production claim semantics.
  }
}

/** Read one committed production claim for the test-only D4 observation seam. */
export function observeCommittedManagedClaim(database: DatabaseSync, requestId: string): void {
  try {
    const claimed = database
      .prepare(
        "SELECT request_id,session_id,fingerprint,phase,device_id,evidence FROM managed_commands WHERE request_id=?",
      )
      .get(requestId) as
      | {
          request_id: string;
          session_id: string;
          fingerprint: string;
          phase: string;
          device_id: string | null;
          evidence: string | null;
        }
      | undefined;
    if (!claimed) return;
    let observedEvidence: Record<string, unknown> = {};
    if (claimed.evidence) {
      try {
        const parsed = JSON.parse(claimed.evidence);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          observedEvidence = parsed as Record<string, unknown>;
      } catch {
        // Keep the diagnostic observation safe if a legacy row is malformed.
      }
    }
    notifyManagedClaimObserver({
      requestId: claimed.request_id,
      sessionId: claimed.session_id,
      fingerprint: claimed.fingerprint,
      deviceId: claimed.device_id ?? "",
      phase: claimed.phase,
      evidence: observedEvidence,
    });
  } catch {
    // D4 observation is diagnostic only and must not alter a committed claim.
  }
}
