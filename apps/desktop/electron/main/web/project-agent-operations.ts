import {
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT as assignment,
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT as resume,
  REMOTE_WORKER_ROLE_CONTRACT,
} from "@agentkib/runtime-protocol";

const settingsGrants = ["send", "manage", "advancedControl"] as const;

type ProjectAgentOperation = {
  backend: string;
  grants: ReadonlyArray<"send" | "manage" | "advancedControl" | "settings">;
  needsWorker?: true;
  checkCurrent?: true;
};

export const projectAgentOperations: Record<string, ProjectAgentOperation> = {
  status: { backend: "lead-status", grants: [] },
  [assignment.optionsOperation]: { backend: assignment.optionsOperation, grants: [] },
  [assignment.assignOperation]: {
    backend: assignment.assignOperation,
    grants: [...settingsGrants, "settings"],
    checkCurrent: true,
  },
  pause: { backend: "lead-pause", grants: ["send"] },
  release: { backend: "lead-release", grants: ["manage"] },
  designate: { backend: "lead-designate", grants: settingsGrants },
  update: { backend: "lead-update", grants: settingsGrants, checkCurrent: true },
  resume: { backend: "lead-resume", grants: settingsGrants, checkCurrent: true },
  [resume.resumeOperation]: { backend: resume.resumeControlOperation, grants: settingsGrants },
  [resume.reauthorizeOperation]: {
    backend: resume.reauthorizeControlOperation,
    grants: settingsGrants,
  },
  "remove-worker": { backend: "lead-worker-remove", grants: ["manage"], needsWorker: true },
  "continue-worker": { backend: "lead-worker-continue", grants: ["send"], needsWorker: true },
  "stop-worker": { backend: "lead-worker-stop", grants: ["send"], needsWorker: true },
  [REMOTE_WORKER_ROLE_CONTRACT.operation]: {
    backend: REMOTE_WORKER_ROLE_CONTRACT.controlOperation,
    grants: settingsGrants,
    needsWorker: true,
    checkCurrent: true,
  },
};
