import {
  managedAgentOf,
  REMOTE_ERROR_CODES,
  sessionProviderDeclaration,
  type Access,
  type SessionCapabilities,
  type SessionProjectAgentCapabilities,
  type SessionProviderDeclaration,
} from "@agentkib/web-client";

export { providerHandlesQuotaRecovery } from "./agents/devin/continuation";

export function sessionProviderPolicyDisabled(
  access: Pick<Access, "disabledSessionProviders"> | null | undefined,
  agent: string | undefined,
): boolean {
  const managed = managedAgentOf(agent);
  return (
    !!managed &&
    access?.disabledSessionProviders?.[managed] === REMOTE_ERROR_CODES.sessionUnavailable
  );
}

export function sessionProviderControlsDisabled(
  access: Pick<Access, "disabledSessionProviders"> | null | undefined,
  agent: string | undefined,
  reason?: string | null,
): boolean {
  const managed = managedAgentOf(agent);
  return (
    reason === "antigravity-acp-disabled" ||
    !!(managed && access?.disabledSessionProviders?.[managed])
  );
}

export function resolveSessionProvider(
  session?: { id: string; agent?: string; projectAgent?: SessionProjectAgentCapabilities },
  capabilities?: Pick<SessionCapabilities, "sessionId" | "provider">,
): SessionProviderDeclaration | undefined {
  if (!session) return undefined;
  const declared = sessionProviderDeclaration(session.agent);
  if (!declared) return undefined;
  const declaredProjectAgent = session.projectAgent ?? declared.projectAgent;
  const reported = capabilities?.sessionId === session.id ? capabilities.provider : undefined;
  if (!reported) {
    return declaredProjectAgent === declared.projectAgent
      ? declared
      : { ...declared, projectAgent: declaredProjectAgent };
  }
  const projectAgent = reported.projectAgent ?? declaredProjectAgent;
  if (
    reported.commands ||
    reported.connection ||
    reported.queue ||
    reported.permissionField ||
    reported.activities ||
    reported.projectAgent
  )
    return reported.projectAgent === projectAgent ? reported : { ...reported, projectAgent };

  // Legacy declarations omit all integration fields, including the registered connection kind.
  return {
    ...reported,
    commands: declared.commands,
    connection: declared.connection,
    queue: declared.queue,
    permissionField: declared.permissionField,
    activities: declared.activities,
    projectAgent,
  };
}

/** Devin quota recovery requires quota evidence or a personal send, even on older hosts. */
export function quotaDelegationResumeUnavailable(
  pause: { paused: boolean; reason?: string | null } | null | undefined,
  handledByProvider: boolean,
): boolean {
  return handledByProvider && pause?.paused === true && pause.reason === "usage-limit";
}
