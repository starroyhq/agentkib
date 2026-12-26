import type { SessionCapabilities } from "@agentkib/web-client";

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
