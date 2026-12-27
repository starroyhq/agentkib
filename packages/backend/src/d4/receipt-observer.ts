export type D4ReceiptObservation = Readonly<{
  source: "prompt-terminal" | "control-receipt" | "observed-history";
  requestId: string;
  sessionId?: string;
  nativeId?: string;
  runtimeBootId?: string;
  status?: string;
  outcome?: string;
  completionObserved?: boolean;
}>;

type Observer = (observation: D4ReceiptObservation) => void;

let observer: Observer | undefined;

export function installD4ReceiptObserver(next: Observer | undefined): () => void {
  const previous = observer;
  observer = next;
  return () => {
    if (observer === next) observer = previous;
  };
}

export function notifyD4ReceiptObserver(observation: D4ReceiptObservation): void {
  try {
    observer?.(observation);
  } catch {
    // D4 is diagnostic only. Observation must never affect control or settlement.
  }
}

export function observeD4History(
  observation: unknown,
  requestId: string | null | undefined,
  sessionId: string,
  nativeId: string | undefined,
  runtimeBootId: string | undefined,
): void {
  if (observation && typeof requestId === "string" && requestId.length)
    notifyD4ReceiptObserver({
      source: "observed-history",
      requestId,
      sessionId,
      nativeId,
      runtimeBootId,
      status: "observed",
    });
}
