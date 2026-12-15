import {
  managedAgentOf,
  type ConversationSessionSummary,
  type WebClient,
  type Live,
  type SessionAction,
  type SessionActionBody,
  type SessionCapabilities,
  type SessionSettings,
} from "@agentkib/web-client";
import { sessionTurnStatus } from "./session-turn-status";

export function activeSettingsGrant(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
) {
  return (
    !!live &&
    capabilities?.sessionId === live.sessionId &&
    capabilities.status === live.status &&
    capabilities.executionMode === live.executionMode &&
    capabilities.features["settings-state"]?.available === true &&
    capabilities.features.settings?.available === true
  );
}

const settingFields = {
  model: "model",
  effort: "effort",
  mode: "mode",
  policyId: "policy",
  permissionMode: "permissionMode",
  serviceTierId: "serviceTier",
  restoreDefaults: "restoreDefaults",
} as const satisfies Partial<Record<keyof SessionActionBody, keyof SessionSettings["writable"]>>;

export function activeSettingsEvidence(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  settings: SessionSettings | undefined,
) {
  // A grant from an idle or previous executor and a display-only cached catalog
  // are not evidence that a setting is writable in the current turn.
  return (
    !!live &&
    activeSettingsGrant(live, capabilities) &&
    settings?.available === true &&
    settings.sessionId === live.sessionId &&
    settings.revision === live.revision &&
    (settings.executionMode === undefined || settings.executionMode === live.executionMode) &&
    settings.applicationStatus !== "unknown"
  );
}

export function settingsTurnLocked(
  action: SessionAction,
  fields: Partial<SessionActionBody>,
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  settings: SessionSettings | undefined,
  active = !!(live && sessionTurnStatus(live.sessionId, live)),
) {
  if (!active) return false;
  if (action !== "settings" || !activeSettingsEvidence(live, capabilities, settings)) return true;
  const changes = Object.keys(fields).filter((key) => key !== "expectedSettingsScope");
  return (
    !changes.length ||
    changes.some((key) => {
      const field = Object.hasOwn(settingFields, key)
        ? settingFields[key as keyof typeof settingFields]
        : undefined;
      return !field || settings?.writable[field]?.available !== true;
    })
  );
}

/** Revalidate the selected settings against the host before dispatching an active turn save. */
export async function admitSettingsTurn(
  client: WebClient,
  request: { action: SessionAction; fields: Partial<SessionActionBody>; revision: number },
  liveValue: { current: Live | undefined },
  {
    live,
    checked,
    session,
  }: {
    live: Live;
    checked?: SessionCapabilities;
    session?: ConversationSessionSummary;
  },
) {
  const active = (state: Live | undefined) =>
    !!sessionTurnStatus(live.sessionId, state, session?.externalTurn);
  if (!active(live) && !active(liveValue.current)) return true;
  const agent = managedAgentOf(session?.agent);
  if (
    request.action !== "settings" ||
    !agent ||
    !activeSettingsGrant(liveValue.current, checked) ||
    liveValue.current?.sessionId !== live.sessionId ||
    liveValue.current.runtimeBootId !== live.runtimeBootId
  )
    return false;
  const settings = await client.sessionSettings(live.sessionId, agent).catch(() => undefined);
  const current = liveValue.current;
  return (
    !!current &&
    current.revision === request.revision &&
    current.turnId === live.turnId &&
    current.runtimeBootId === live.runtimeBootId &&
    current.executionMode === live.executionMode &&
    current.connectionGeneration === live.connectionGeneration &&
    current.execution?.owner === live.execution?.owner &&
    !settingsTurnLocked(request.action, request.fields, current, checked, settings, true)
  );
}
