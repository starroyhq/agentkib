const disabled = "shallow-support-operation-disabled";
export const shallowTier = (environment: NodeJS.ProcessEnv) =>
  environment.AGENTKIB_ANTIGRAVITY_SUPPORT === "shallow" ? "shallow" : undefined;

export function assertAntigravityShallowOperation(
  tier: string | undefined,
  operation: string,
  allowQueue = false,
) {
  if (
    tier === "shallow" &&
    !["create", "capabilities", "inspect", "live", "usage", "settings-state"].includes(operation) &&
    !(operation === "send" && !allowQueue)
  )
    throw new Error(disabled);
}
export function assertAntigravityShallowAttachment(
  tier: string | undefined,
  storageScope: string | undefined,
  connected: boolean,
  operation?: string,
) {
  if (
    tier === "shallow" &&
    (storageScope === "shared-slot" || (operation === "send" && !connected))
  )
    throw new Error(disabled);
}
export function assertAntigravityShallowControl(tier: string | undefined, operation: unknown) {
  if (tier === "shallow" && operation !== "send") throw new Error(disabled);
}
