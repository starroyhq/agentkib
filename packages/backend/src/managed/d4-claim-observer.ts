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
