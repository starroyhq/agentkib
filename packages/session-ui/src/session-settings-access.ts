import {
  ApiError,
  isSessionSettingsAction,
  REMOTE_ERROR_CODES,
  type ConversationSessionSummary,
  type WebClient,
  type Live,
  type SessionAction,
  type SessionActionBody,
  type SessionCapabilities,
  type SessionSettings,
} from "@agentkib/web-client";
import { sessionTurnStatus } from "./session-turn-status";
import { projectedExecutionMode, settingsAgentForCurrentSession } from "./use-session-capabilities";

export function activeSettingsGrant(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
) {
  return (
    !!live &&
    capabilities?.sessionId === live.sessionId &&
    capabilities.status === live.status &&
    projectedExecutionMode(capabilities) === projectedExecutionMode(live) &&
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
  const mode = projectedExecutionMode(settings);
  // A grant from an idle or previous executor and a display-only cached catalog
  // are not evidence that a setting is writable in the current turn.
  return (
    !!live &&
    activeSettingsGrant(live, capabilities) &&
    settings?.available === true &&
    settings.sessionId === live.sessionId &&
    settings.revision === live.revision &&
    (mode === undefined || mode === projectedExecutionMode(live)) &&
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

type SettingsAdmission = boolean | typeof REMOTE_ERROR_CODES.settingsChanged;

export function settingsRejection(admission?: SettingsAdmission) {
  return new ApiError(
    409,
    typeof admission === "string" ? admission : "session-state-unavailable",
    "not-dispatched",
  );
}

/** Revalidate the selected settings against the host before dispatching an active turn save. */
export async function admitSettingsTurn(
  client: WebClient,
  request: {
    action: SessionAction;
    fields: Partial<SessionActionBody>;
    expectedRevision: number;
    confirmed?: number;
  },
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
): Promise<SettingsAdmission> {
  const active = (state: Live | undefined) =>
    !!sessionTurnStatus(live.sessionId, state, session?.externalTurn);
  if (!active(live) && !active(liveValue.current)) return true;
  const agent = settingsAgentForCurrentSession(session, live.sessionId);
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
  if (
    !current ||
    current.sessionId !== live.sessionId ||
    current.turnId !== live.turnId ||
    current.runtimeBootId !== live.runtimeBootId ||
    projectedExecutionMode(current) !== projectedExecutionMode(live) ||
    current.connectionGeneration !== live.connectionGeneration ||
    current.activity !== live.activity ||
    current.execution?.owner !== live.execution?.owner
  )
    return false;
  // A verified local settings receipt can arrive before the state stream.
  const revision = request.expectedRevision;
  const checkedLive =
    current.revision < revision && request.confirmed === revision
      ? { ...current, revision }
      : current;
  if (
    settings &&
    Number.isSafeInteger(settings.revision) &&
    settings.revision > revision &&
    activeSettingsEvidence({ ...current, revision: settings.revision }, checked, settings)
  )
    return REMOTE_ERROR_CODES.settingsChanged;
  return (
    checkedLive.revision === revision &&
    !settingsTurnLocked(request.action, request.fields, checkedLive, checked, settings, true)
  );
}

type SettingsAdmissionInput = readonly [
  SessionAction,
  Partial<SessionActionBody>,
  { boundRevision?: number } | undefined,
  () => number | undefined,
  Live,
  SessionCapabilities | undefined,
  ConversationSessionSummary | undefined,
  { current: Live | undefined },
];

export async function prepareSettingsAdmission(
  client: WebClient,
  [action, fields, draft, modelRevision, live, checked, session, liveValue]: SettingsAdmissionInput,
) {
  const confirmed = draft ? modelRevision() : undefined;
  const expectedRevision = draft?.boundRevision ?? confirmed ?? live.revision ?? 0;
  const admission =
    !isSessionSettingsAction(action) ||
    (await admitSettingsTurn(client, { action, fields, expectedRevision, confirmed }, liveValue, {
      live,
      checked,
      session,
    }));
  return { expectedRevision, admission };
}
