export type D4SettlementObservation = Readonly<{
  source: "create" | "control" | "refusal" | "unknown-withheld";
  requestId: string;
  status: "committed" | "refused" | "unknown-withheld";
}>;

type Observer = (observation: D4SettlementObservation) => void;

let observer: Observer | undefined;

export function installD4SettlementObserver(next: Observer | undefined): () => void {
  const previous = observer;
  observer = next;
  return () => {
    if (observer === next) observer = previous;
  };
}

export function notifyD4SettlementObserver(observation: D4SettlementObservation): void {
  try {
    observer?.(observation);
  } catch {
    // Settlement observation is diagnostic only and never changes a commit.
  }
}

export function settlementStatus(
  result: Record<string, unknown>,
): D4SettlementObservation["status"] {
  if (result.controlOutcome === "unknown") return "unknown-withheld";
  return result.accepted === true ? "committed" : "refused";
}
