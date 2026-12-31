import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  authorizedLeadWorkspaces,
  PROJECT_AGENT_LOCAL_OWNER,
  protectedLeadResumeInput,
  type ProjectAgentRequestScope,
} from "../orchestration-request";
import type { Lead } from "../orchestration-registry";
import type { OrchestrationService } from "../orchestration-service";
import { queuePauseDiagnostic, type QueueResumeOutcome } from "../sessions/queue-pause-diagnostics";
import type { ProtectedLeadResume } from "./lead-resume-guard";

export function resumeLeadRequest(
  host: Pick<OrchestrationService, "resumeResult">,
  scope: ProjectAgentRequestScope,
  workspaceId: string | undefined,
  params: Record<string, unknown>,
) {
  const { sessionId, deviceId } = scope;
  const authorizedWorkspaceIds = authorizedLeadWorkspaces(params);
  const protectedResume = protectedLeadResumeInput(params, scope, authorizedWorkspaceIds);
  return host.resumeResult(
    sessionId,
    deviceId,
    authorizedWorkspaceIds,
    workspaceId,
    protectedResume,
  );
}

export function resumeLeadResult(
  host: Pick<OrchestrationService, "resume" | "registry" | "lanes">,
  sessionId: string,
  deviceId: string,
  authorizedWorkspaceIds?: readonly string[],
  workspaceId?: string,
  protectedResume?: ProtectedLeadResume,
) {
  const before = protectedResume ? undefined : host.registry.observeLead(sessionId);
  const revoked = new Error(REMOTE_ERROR_CODES.authorizationChanged);
  let lead: Lead;
  let resumeOutcome: QueueResumeOutcome;
  try {
    lead = host.resume(
      sessionId,
      deviceId,
      authorizedWorkspaceIds,
      workspaceId,
      (current) => {
        if (
          current.reason === REMOTE_ERROR_CODES.authorizationChanged &&
          deviceId !== PROJECT_AGENT_LOCAL_OWNER &&
          authorizedWorkspaceIds === undefined
        )
          throw revoked;
      },
      protectedResume,
    );
    resumeOutcome = lead.paused ? "held" : "applied";
  } catch (error) {
    if (error !== revoked) throw error;
    const current = host.registry.observeLead(sessionId);
    if (!current || current.reason !== REMOTE_ERROR_CODES.authorizationChanged) throw error;
    lead = current;
    resumeOutcome = "blocked";
  }
  const diagnostic = queuePauseDiagnostic(
    "lead",
    before?.reason ??
      (protectedResume &&
        (protectedResume.action === "lead-resume-if-paused"
          ? "user-paused"
          : REMOTE_ERROR_CODES.authorizationChanged)) ??
      lead.reason,
    lead.revision,
    resumeOutcome,
  );
  host.lanes.leadPauseDiagnostic?.(sessionId, diagnostic);
  return {
    resumeOutcome,
    pauseScope: "lead" as const,
    reason: lead.reason,
    recovery:
      resumeOutcome === "applied"
        ? "dispatch-after-turn"
        : resumeOutcome === "blocked"
          ? "reauthorize"
          : lead.reason === "usage-limit"
            ? "wait-for-quota"
            : "resolve-pause",
  };
}
