import type { ProviderPolicy } from "../../sessions/provider-policy";

export const ANTIGRAVITY_ACP_DISABLED = "antigravity-acp-disabled";
export const antigravityWriteEvidenceReady = true;
export const ANTIGRAVITY_SHALLOW_SUPPORT = "shallow";

/** The opt-in first release tier keeps only a directly owned ACP conversation. */
export function antigravityShallowSupport(environment: NodeJS.ProcessEnv): boolean {
  return environment.AGENTKIB_ANTIGRAVITY_SUPPORT === ANTIGRAVITY_SHALLOW_SUPPORT;
}

export function antigravityShallowOperationAllowed(
  tier: string | undefined,
  operation: string,
  allowQueue = false,
): boolean {
  if (tier !== ANTIGRAVITY_SHALLOW_SUPPORT) return true;
  return (
    ["create", "capabilities", "inspect", "live", "usage", "settings-state"].includes(operation) ||
    (operation === "send" && !allowQueue)
  );
}

export function antigravityShallowAttachmentBlocked(
  tier: string | undefined,
  storageScope: string | undefined,
  connected: boolean,
  operation?: string,
) {
  return (
    tier === ANTIGRAVITY_SHALLOW_SUPPORT &&
    (storageScope === "shared-slot" || (operation === "send" && !connected))
  );
}

export function antigravityAcpEnabled(
  environment: NodeJS.ProcessEnv,
  platform = process.platform,
): boolean {
  const override = environment.AGENTKIB_ENABLE_ANTIGRAVITY_ACP;
  // Explicit overrides include the non-macOS fixture path. Native launches still verify the platform.
  if (override !== undefined) return override === "1";
  return antigravityWriteEvidenceReady && platform === "darwin";
}
export function antigravityReadPermit(
  environment: NodeJS.ProcessEnv,
  policy?: Pick<ProviderPolicy, "launchRevision">,
) {
  if (!policy || !antigravityAcpEnabled(environment)) return () => undefined;
  return () => policy.launchRevision("antigravity");
}
