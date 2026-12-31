import { REMOTE_WORKER_ROLE_CONTRACT } from "@agentkib/runtime-protocol";
import type { ProjectAgentPanelClient } from "@agentkib/session-ui";
import { desktopApi } from "@/core/desktop";
import { useSessionViewStore } from "@/features/sessions/session-view-store";
import { extractHostLeadEligibility } from "@/features/sessions/worker-drawer-dnd";

const operations = {
  designate: "lead-designate",
  update: "lead-update",
  pause: "lead-pause",
  "resume-if-paused": "lead-resume-if-paused",
  "reauthorize-if-paused": "lead-reauthorize-if-paused",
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

export function recheckProjectAgentWorker(sessionId: string, worker: string) {
  return request({ operation: "lead-worker-recheck", sessionId, worker });
}

export const desktopProjectAgentClient: ProjectAgentPanelClient = {
  recheckWorker: recheckProjectAgentWorker,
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
    if (operation === "resume") return Promise.reject(new Error("invalid-lead-request"));
    return request({ ...params, operation: operations[operation] });
  },
  designateWithWorkspaceResume({ sessionId, scope }, workspaceResumeTickets) {
    return request({ operation: "lead-designate", sessionId, scope, workspaceResumeTickets });
  },
};
