import {
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT as assignment,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as team,
  REMOTE_WORKER_ROLE_CONTRACT,
  type ProjectAgentTeamSettings,
  type ProjectAgentAssignmentOptions,
} from "@agentkib/runtime-protocol";
import type { ProjectAgentState } from "@agentkib/web-client";
import type { ProjectAgentPanelClient } from "@agentkib/session-ui";
import { desktopApi } from "@/core/desktop";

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

export const desktopProjectAgentClient: ProjectAgentPanelClient = {
  team: {
    read(sessionId) {
      return request({
        operation: team.readOperation,
        sessionId,
      }) as Promise<ProjectAgentTeamSettings>;
    },
    save(input) {
      return request(input) as Promise<ProjectAgentTeamSettings>;
    },
    cover(input) {
      return request(input) as Promise<ProjectAgentState>;
    },
    candidates(sessionId) {
      return request({
        operation: assignment.optionsOperation,
        sessionId,
      }) as Promise<ProjectAgentAssignmentOptions>;
    },
    assign(input) {
      return request({ ...input });
    },
  },
  projectAgent(sessionId) {
    return request({ operation: "lead-status", sessionId });
  },
  manageProjectAgent({ operation, ...params }) {
    return request({ ...params, operation: operations[operation] });
  },
  designateWithWorkspaceResume({ sessionId, scope }, workspaceResumeTickets) {
    return request({ operation: "lead-designate", sessionId, scope, workspaceResumeTickets });
  },
};
