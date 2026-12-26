import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_SHALLOW_SUPPORT, antigravityShallowOperationAllowed } from "./acp-enabled";
export const shallowTier = (environment: NodeJS.ProcessEnv) =>
  environment.AGENTKIB_ANTIGRAVITY_SUPPORT === ANTIGRAVITY_SHALLOW_SUPPORT ? "shallow" : undefined;

export function assertAntigravityShallowOperation(
  tier: string | undefined,
  operation: string,
  allowQueue = false,
): void {
  if (!antigravityShallowOperationAllowed(tier, operation, allowQueue))
    throw new AcpUndispatchedError("shallow-support-operation-disabled");
}

export function assertAntigravityShallowAttachment(
  tier: string | undefined,
  storageScope: string | undefined,
  connected: boolean,
  operation?: string,
): void {
  if (
    tier === ANTIGRAVITY_SHALLOW_SUPPORT &&
    (storageScope === "shared-slot" || (operation === "send" && !connected))
  )
    throw new AcpUndispatchedError("shallow-support-operation-disabled");
}

export function assertAntigravityShallowControl(
  tier: string | undefined,
  operation: unknown,
): void {
  if (tier === ANTIGRAVITY_SHALLOW_SUPPORT && operation !== "send")
    throw new Error("shallow-support-operation-disabled");
}
