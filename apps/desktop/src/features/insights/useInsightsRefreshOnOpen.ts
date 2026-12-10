import { useCallback, useEffect, useRef, useState } from "react";
import type { RefreshState } from "@/core/types";

export function useInsightsRefreshOnOpen(
  ready: boolean,
  due: boolean,
  request?: (force: boolean) => Promise<unknown>,
) {
  const visited = useRef(false);
  const pending = useRef<Promise<unknown> | undefined>(undefined);
  const [state, setState] = useState<RefreshState>();
  const refresh = useCallback(
    (force: boolean) => {
      if (!request) return Promise.resolve();
      if (pending.current) return pending.current;
      setState("running");
      const operation = request(force)
        .then(() => setState(undefined))
        .catch((error: unknown) => {
          setState("failed");
          throw error;
        })
        .finally(() => {
          pending.current = undefined;
        });
      pending.current = operation;
      return operation;
    },
    [request],
  );

  // Visiting a fresh view counts too. An IPC refusal leaves a later refresh possible.
  useEffect(() => {
    if (!request) {
      visited.current = false;
      return;
    }
    if (!ready || visited.current) return;
    visited.current = true;
    if (due)
      void refresh(false).catch(() => {
        visited.current = false;
      });
  }, [due, ready, refresh, request]);

  return { refresh, state };
}
