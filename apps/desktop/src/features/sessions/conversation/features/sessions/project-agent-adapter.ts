import { REMOTE_WORKER_ROLE_CONTRACT } from "@agentkib/runtime-protocol";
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
    return request({ operation: "lead-status", sessionId });
  },
  manageProjectAgent({ operation, ...params }) {
    return request({ ...params, operation: operations[operation] });
  },
  designateWithWorkspaceResume({ sessionId, scope }, workspaceResumeTickets) {
    return request({ operation: "lead-designate", sessionId, scope, workspaceResumeTickets });
  },
};
