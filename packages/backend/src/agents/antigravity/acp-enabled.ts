import type { ProviderPolicy } from "../../sessions/provider-policy";

export const ANTIGRAVITY_ACP_DISABLED = "antigravity-acp-disabled";
export const antigravityWriteEvidenceReady = true;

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
  if (!antigravityAcpEnabled(environment)) return () => undefined;
  return policy ? () => policy.launchRevision("antigravity") : () => 0;
}
