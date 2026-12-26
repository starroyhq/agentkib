import type { SessionCapabilities } from "@agentkib/web-client";
import type { WebClient } from "@agentkib/web-client";
import { useEffect, useState } from "react";

export const ANTIGRAVITY_SHALLOW_SUPPORT_TIER = "shallow" as const;
export const ANTIGRAVITY_SHALLOW_DISABLED_REASON = "shallow-support-operation-disabled" as const;

export function isAntigravityShallowCapabilities(
  capabilities: SessionCapabilities | undefined,
): boolean {
  return capabilities?.supportTier === ANTIGRAVITY_SHALLOW_SUPPORT_TIER;
}

export function antigravityCapabilitiesPending(
  agent?: string,
  capabilities?: SessionCapabilities,
  capabilitiesLoading?: boolean,
): boolean {
  return agent === "antigravity" && capabilitiesLoading === true && capabilities === undefined;
}

// Consumers use neutral names so the shared budget counts this profile once in its provider module.
export const isShallowSupportCapabilities = isAntigravityShallowCapabilities;
export const shallowCapabilitiesPending = antigravityCapabilitiesPending;

export function shallowOperationAvailable(
  writeAvailable: boolean,
  capabilities: SessionCapabilities | undefined,
  sessionId: string,
) {
  return (
    writeAvailable &&
    !isShallowSupportCapabilities(capabilities?.sessionId === sessionId ? capabilities : undefined)
  );
}

/** Home and menu-bar cards have no selected-session controller, so they read a scoped grant here. */
export function useShallowSupportGate(
  client: WebClient | undefined,
  sessionId: string,
  agent: string,
) {
  const [state, setState] = useState<{
    sessionId: string;
    capabilities?: SessionCapabilities;
    loading: boolean;
  }>({ sessionId: "", loading: true });
  useEffect(() => {
    const abort = new AbortController();
    setState({ sessionId, loading: true });
    if (agent !== "antigravity") {
      setState({ sessionId, loading: false });
      return () => abort.abort();
    }
    if (!client) return () => abort.abort();
    void client.sessionCapabilities(sessionId, agent, abort.signal).then(
      (capabilities) => {
        if (!abort.signal.aborted && capabilities.sessionId === sessionId)
          setState({ sessionId, capabilities, loading: false });
      },
      () => {
        if (!abort.signal.aborted) setState({ sessionId, loading: false });
      },
    );
    return () => abort.abort();
  }, [agent, client, sessionId]);
  const current = state.sessionId === sessionId ? state.capabilities : undefined;
  return {
    capabilities: current,
    loading: agent === "antigravity" && (state.sessionId !== sessionId || state.loading),
    blocked:
      agent === "antigravity" &&
      (state.sessionId !== sessionId ||
        state.loading ||
        !current ||
        isShallowSupportCapabilities(current)),
  };
}
