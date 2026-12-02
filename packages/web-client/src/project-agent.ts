import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  REMOTE_REQUEST_PATH,
} from "@agentkib/runtime-protocol";
import { ApiError } from "./api-error";
export {
  REMOTE_ERROR_CONTRACT,
  REMOTE_WORKER_ROLE_CONTRACT,
  parseRemoteErrorCode,
  projectAgentRoleReason,
} from "@agentkib/runtime-protocol";
export type {
  ProjectAgentExecutionSide,
  ProjectAgentLeadEligibility,
  ProjectAgentReviewSummary,
  ProjectAgentNotice,
  ProjectAgentRoleAvailability,
  ProjectAgentRoleReason,
  ProjectAgentWorkerAction,
  ProjectAgentWorkerEligibility,
  RemoteErrorCode,
  RemoteErrorRetry,
  WorkerRole,
  WorkerRoleChange,
  WorkerRoleInput,
} from "@agentkib/runtime-protocol";
import type {
  REMOTE_WORKER_ROLE_CONTRACT,
  RemoteErrorCode,
  WorkerRole,
  WorkerRoleChange,
  WorkerRoleInput,
  ProjectAgentLeadEligibility,
  ProjectAgentReviewSummary,
  ProjectAgentNotice,
  ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";

/** A session's part in delegation (docs/agents/project-agent.md). */
export type SessionOrchestration =
  | {
      role: "lead";
      workers: number;
      paused: boolean;
      /** The host will resume delegation once recovery completes. */
      recovering?: true;
      /** Why delegation is paused; absent on older hosts. */
      reason?: string | null;
      /** Reports on their way into its next turn; absent on older hosts. */
      reports?: number;
      /** The host could not verify pending report counts. */
      reportsUnavailable?: true;
      /** Delegation requires the user's attention. */
      requiresUser?: true;
    }
  | { role: "worker"; leadId: string; name: string; requiresUser?: true };

/** What a Project Agent may use and decide for its workers (docs/agents/project-agent.md). */
export interface ProjectAgentScope {
  workspaceIds: string[];
  policies: string[];
  maxLanes: number;
  maxAutoTurns: number;
  /** Stall threshold in minutes. Hosts with supervision default it to 10. */
  stallMinutes?: number;
  /** "file-change" and "command": approvals it may decide; absent on older hosts. */
  approvals?: string[];
  answers?: boolean;
}

export type {
  ProjectAgentAssignmentCandidate,
  ProjectAgentAssignmentOptions,
  ProjectAgentAssignWorkersInput,
} from "@agentkib/runtime-protocol";

export interface ManageProjectAgentInput {
  sessionId: string;
  operation:
    | "designate"
    | "update"
    | "pause"
    | "resume"
    | "release"
    | "remove-worker"
    | "stop-worker"
    | typeof REMOTE_WORKER_ROLE_CONTRACT.operation;
  scope?: Partial<ProjectAgentScope>;
  worker?: string;
  /** Required for worker-role; null clears the role. */
  role?: WorkerRoleInput | null;
}

export interface WorkerModelSettings {
  model: { id: string; label: string } | null;
  reasoningEffort: string | null;
  speed: { id: string | null; label?: string } | null;
  editable: boolean;
  reason?: string;
}

/** Receives the host HTTP Date when reading a Project Agent overview. */
export type ProjectAgentDateObserver = (date: string | null) => void;

export interface ProjectAgentStatus {
  lead: ProjectAgentState | null;
  capable?: boolean;
  eligibility?: ProjectAgentLeadEligibility;
}

export type ProjectAgentAssignWorkersResult = ProjectAgentStatus & {
  controlOutcome: typeof REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignSuccessOutcome;
};

export function projectAgentAssignmentPath(sessionId?: string): string {
  const { optionsOperation, assignOperation } = REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT;
  const query = new URLSearchParams(
    sessionId === undefined
      ? { operation: assignOperation }
      : { sessionId, operation: optionsOperation },
  );
  return REMOTE_REQUEST_PATH.managedProjectAgent + "?" + query;
}

export async function verifyProjectAgentAssignment(
  result: Promise<ProjectAgentAssignWorkersResult>,
): Promise<ProjectAgentAssignWorkersResult> {
  try {
    const data = await result;
    if (data?.controlOutcome === REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignSuccessOutcome)
      return data;
  } catch (error) {
    if (error instanceof ApiError) {
      error.controlOutcome ??= REMOTE_CONTROL_OUTCOMES.unknown;
      throw error;
    }
  }
  throw new ApiError(502, REMOTE_ERROR_CODES.outcomeUnknown, REMOTE_CONTROL_OUTCOMES.unknown);
}

export interface ProjectAgentState {
  sessionId: string;
  /** Absent on older hosts and when no notice is active. */
  readonly notice?: ProjectAgentNotice;
  paused: boolean;
  /** The host will resume delegation once recovery completes. */
  recovering?: true;
  reason: string | null;
  scope: ProjectAgentScope;
  pendingReports: number;
  /** Worker role edits, oldest first. Absent on hosts without role editing. */
  roleChanges?: WorkerRoleChange[];
  /** Active reviews whose participants are both visible to this client. */
  reviews?: ProjectAgentReviewSummary[];
  workers: Array<{
    name: string;
    sessionId: string;
    status: string;
    stateReason?: RemoteErrorCode;
    /** Whether a turn runs that the person can stop from the panel; absent on older hosts. */
    stopEnabled?: boolean;
    eligibility?: ProjectAgentWorkerEligibility;
    title: string | null;
    role?: WorkerRole;
    lastReportAt: string | null;
    /** The host's current Worker model settings, when available. */
    settings?: WorkerModelSettings;
  }>;
}
