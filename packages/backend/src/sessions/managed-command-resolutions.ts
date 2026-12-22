import { queueReadFactsChanged } from "./queue-read-world";

const resolutionListeners = new Map<string, Set<(requestId: string) => void>>();

export function observeManagedCommandResolutions(
  dataDir: string,
  listener: (requestId: string) => void,
): () => void {
  const listeners = resolutionListeners.get(dataDir) ?? new Set();
  listeners.add(listener);
  resolutionListeners.set(dataDir, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && resolutionListeners.get(dataDir) === listeners)
      resolutionListeners.delete(dataDir);
  };
}

export function notifyManagedCommandResolution(dataDir: string, requestId: string): void {
  queueReadFactsChanged(dataDir, "ledger");
  if (!resolutionListeners.has(dataDir)) return;
  // Reconciliation reads the committed receipt outside of the command's write stack.
  queueMicrotask(() => {
    for (const listener of resolutionListeners.get(dataDir) ?? []) listener(requestId);
  });
}
