import type {
  Live,
  SessionAction,
  SessionActionBody,
  SessionCapabilities,
  SessionFeatureAvailability,
  SessionProviderDeclaration,
} from "@agentkib/web-client";
import { resolveSessionProvider } from "./session-provider";
import { sessionTurnStatus } from "./session-turn-status";

export function canChangeRunningPolicy(
  provider: SessionProviderDeclaration | undefined,
  live: Live | undefined,
  settings: SessionFeatureAvailability | undefined,
) {
  return (
    provider?.connection?.kind === "plugin-bridge" &&
    provider.permissionField === "policyId" &&
    !!live &&
    sessionTurnStatus(live.sessionId, live)?.kind === "running" &&
    live.activity !== "compacting" &&
    settings?.available === true
  );
}

export function isPolicyChange(fields: Partial<SessionActionBody>) {
  return typeof fields.policyId === "string" && Object.keys(fields).length === 1;
}

export function settingsTurnLocked(
  action: SessionAction,
  fields: Partial<SessionActionBody>,
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  agent: string | undefined,
) {
  if (!live || !sessionTurnStatus(live.sessionId, live)) return false;
  return !(
    action === "settings" &&
    isPolicyChange(fields) &&
    capabilities?.sessionId === live.sessionId &&
    canChangeRunningPolicy(
      resolveSessionProvider({ id: live.sessionId, agent }, capabilities),
      live,
      capabilities.features.settings,
    )
  );
}
