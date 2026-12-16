import {
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT,
  REMOTE_WORKER_ROLE_CONTRACT,
} from "@agentkib/runtime-protocol";
import type { ProjectAgentPanelClient } from "@agentkib/session-ui";
import type { ProjectAgentTeamSettings } from "@agentkib/web-client";
import { desktopApi } from "@/core/desktop";
import { useSessionViewStore } from "@/features/sessions/session-view-store";
import { extractHostLeadEligibility } from "@/features/sessions/worker-drawer-dnd";

const operations = {
  designate: "lead-designate",
  update: "lead-update",
  pause: "lead-pause",
  resume: "lead-resume",
  release: "lead-release",
  "remove-worker": "lead-worker-remove",
  "stop-worker": "lead-worker-stop",
  [REMOTE_WORKER_ROLE_CONTRACT.operation]: REMOTE_WORKER_ROLE_CONTRACT.controlOperation,
};

/** Optional, like the other computer settings: a bridge that cannot answer hides it. */
const request = (params: Record<string, unknown>) =>
  Promise.resolve().then(() => desktopApi().claude.request(params));

export function hasProjectAgentControl(): boolean {
  try {
    return typeof desktopApi()?.claude?.request === "function";
  } catch {
    return false;
  }
}

export function requestProjectAgentControl(params: Record<string, unknown>) {
  return request(params);
}

export const desktopProjectAgentClient: ProjectAgentPanelClient = {
  projectAgent(sessionId) {
    return request({ operation: "lead-status", sessionId }).then((value) => {
      const eligibility = extractHostLeadEligibility(value);
      if (eligibility.leadCapable !== undefined) {
        useSessionViewStore.getState().updateActiveSessionLeadStatus(sessionId, eligibility);
      }
      return value;
    });
  },
  manageProjectAgent({ operation, ...params }) {
    return request({ ...params, operation: operations[operation] });
  },
  designateWithWorkspaceResume({ sessionId, scope }, workspaceResumeTickets) {
    return request({ operation: "lead-designate", sessionId, scope, workspaceResumeTickets });
  },
  readTeam(sessionId) {
    return request({
      operation: REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT.readOperation,
      sessionId,
    }) as Promise<ProjectAgentTeamSettings>;
  },
};
