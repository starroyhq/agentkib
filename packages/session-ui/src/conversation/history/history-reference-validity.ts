import { useEffect, useSyncExternalStore } from "react";
import { ApiError, type ResolvedHistoryReference, type WebClient } from "@agentkib/web-client";

const unavailable = new WeakSet<ResolvedHistoryReference>();
const listeners = new Set<() => void>();
let revision = 0;

export function historyReferenceUnavailable(reference: ResolvedHistoryReference) {
  return unavailable.has(reference);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHistoryReferenceValidity() {
  useSyncExternalStore(subscribe, () => revision);
}

function invalidate(references: readonly ResolvedHistoryReference[]) {
  for (const reference of references) unavailable.add(reference);
  revision += 1;
  for (const listener of listeners) listener();
}

function definitiveReferenceFailure(error: unknown) {
  return (
    (error instanceof ApiError || (typeof error === "object" && error !== null)) &&
    [400, 401, 403, 404, 409, 410].includes((error as { status?: unknown }).status as number)
  );
}

/** Refresh the authority for selected quotes without silently editing the user's draft. */
export function useHistoryReferenceRevalidation(
  client: WebClient,
  scope: string | undefined,
  sessionId: string,
  references: readonly ResolvedHistoryReference[],
  closeSearch?: (open: boolean) => void,
  setReferences?: (references: ResolvedHistoryReference[]) => void,
) {
  useEffect(() => {
    if (!references.length) return;
    const abort = new AbortController();
    let checking = false;
    const reject = (items: readonly ResolvedHistoryReference[]) => {
      if (abort.signal.aborted || !items.length) return;
      invalidate(items);
      setReferences?.(references.filter((reference) => !items.includes(reference)));
      closeSearch?.(false);
    };
    const verify = async () => {
      const pending = references.filter((reference) => !historyReferenceUnavailable(reference));
      if (checking || !pending.length) return;
      checking = true;
      try {
        const next = await client.access(abort.signal);
        if (abort.signal.aborted) return;
        if (
          next.status !== "approved" ||
          !next.historySearch ||
          !next.device?.send ||
          next.historySearchScope !== scope
        ) {
          reject(pending);
          return;
        }
        try {
          await client.historyReferences(
            pending.map((item) => item.reference),
            abort.signal,
          );
        } catch (error) {
          if (abort.signal.aborted || !definitiveReferenceFailure(error)) return;
          if (
            pending.length === 1 ||
            (error instanceof ApiError && [401, 403].includes(error.status))
          ) {
            reject(pending);
            return;
          }
          // A batch response does not name the bad quote. Keep the independently valid ones.
          const results = await Promise.allSettled(
            pending.map((item) => client.historyReferences([item.reference], abort.signal)),
          );
          const invalid = pending.filter((_, index) => {
            const result = results[index];
            return result?.status === "rejected" && definitiveReferenceFailure(result.reason);
          });
          reject(invalid.length ? invalid : pending);
        }
      } catch (error) {
        if (definitiveReferenceFailure(error)) reject(pending);
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(() => void verify(), 5000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [client, scope, sessionId, references, closeSearch, setReferences]);
}
