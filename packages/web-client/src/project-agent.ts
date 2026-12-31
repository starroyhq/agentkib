import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as TEAM,
  type ProjectAgentTeamCoverInput,
  type ProjectAgentTeamSaveInput,
  type ProjectAgentTeamSettings,
  REMOTE_REQUEST_PATH,
} from "@agentkib/runtime-protocol";
import { ApiError } from "./api-error";

export function isProjectAgentResumeGuardVersion(value: unknown): value is 1 {
  return value === REMOTE_FEATURE_VERSIONS.projectAgentResumeGuardVersion;
}

export {
  REMOTE_ERROR_CONTRACT,
  REMOTE_WORKER_ROLE_CONTRACT,
  parseRemoteErrorCode,
  projectAgentRoleReason,
  parseProjectAgentResumeGuard,
} from "@agentkib/runtime-protocol";
export type {
  ProjectAgentExecutionSide,
  ProjectAgentLeadEligibility,
  ProjectAgentNotice,
  ProjectAgentReviewSummary,
  ProjectAgentRoleAvailability,
  ProjectAgentRoleReason,
  ProjectAgentResumeGuard,
  ProjectAgentProtectedResumeInput,
  ProjectAgentWorkerAction,
  ProjectAgentTeamCoverInput,
  ProjectAgentTeamOverview,
  ProjectAgentTeamPositionAssignment,
  ProjectAgentTeamSaveInput,
  ProjectAgentTeamSettings,
  ProjectAgentTeamTemplate,
  ProjectAgentWorkerEligibility,
  ProjectAgentWorkerContinuation,
  ProjectAgentAutoTurnWarning,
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
  ProjectAgentNotice,
  ProjectAgentReviewSummary,
  ProjectAgentWorkerEligibility,
  ProjectAgentWorkerContinuation,
  ProjectAgentAutoTurnWarning,
  ProjectAgentTeamOverview,
  ProjectAgentResumeGuard,
  ProjectAgentProtectedResumeInput,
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
      autoTurnWarning?: ProjectAgentAutoTurnWarning;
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

interface UnguardedProjectAgentInput {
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
  terminalReportPauseVersion?: 1;
  /** Required for worker-role; null clears the role. */
  role?: WorkerRoleInput | null;
}

export type ManageProjectAgentInput = UnguardedProjectAgentInput | ProjectAgentProtectedResumeInput;

export interface ContinueProjectAgentWorkerInput extends ProjectAgentWorkerContinuation {
  operation: "continue-worker";
  sessionId: string;
  worker: string;
  requestId: string;
  locale?: string;
}

export interface ContinueProjectAgentWorkerResult {
  accepted: boolean;
  requestId: string;
  controlOutcome: "accepted" | "not-dispatched" | "unknown";
  reason?: RemoteErrorCode;
}

export function continueProjectAgentWorker(
  client: Pick<import("./index").WebClient, "request">,
  body: ContinueProjectAgentWorkerInput,
  signal?: AbortSignal,
) {
  return client.request<ContinueProjectAgentWorkerResult>(
    REMOTE_REQUEST_PATH.managedProjectAgent,
    body,
    signal,
  );
}

export interface WorkerModelSettings {
  model: { id: string; label: string } | null;
  reasoningEffort: string | null;
  speed: { id: string | null; label?: string } | null;
  editable: boolean;
  reason?: string;
}

export interface ProjectAgentStatus {
  /** Host Unix time in milliseconds for deadlines from this overview. */
  hostNow?: number;
  lead: ProjectAgentState | null;
  capable?: boolean;
  eligibility?: ProjectAgentLeadEligibility;
  resumeGuardVersion?: 1;
  resumeOutcome?: "applied" | "held" | "blocked";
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

export function readProjectAgentTeam(
  client: Pick<import("./index").WebClient, "request">,
  sessionId: string,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ sessionId, operation: TEAM.readQueryOperation });
  return client.request<ProjectAgentTeamSettings>(
    `${REMOTE_REQUEST_PATH.managedProjectAgent}?${query}`,
    undefined,
    signal,
  );
}

export function saveProjectAgentTeam(
  client: Pick<import("./index").WebClient, "request">,
  input: ProjectAgentTeamSaveInput,
  signal?: AbortSignal,
) {
  return client.request<ProjectAgentTeamSettings>(
    REMOTE_REQUEST_PATH.managedProjectAgent,
    { ...input, operation: TEAM.saveWireOperation },
    signal,
  );
}

export function setProjectAgentTeamCover(
  client: Pick<import("./index").WebClient, "request">,
  input: ProjectAgentTeamCoverInput,
  signal?: AbortSignal,
) {
  return client.request<ProjectAgentState>(
    REMOTE_REQUEST_PATH.managedProjectAgent,
    { ...input, operation: TEAM.coverWireOperation },
    signal,
  );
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
  team?: ProjectAgentTeamOverview;
  paused: boolean;
  terminalReportPause?: "checking" | "confirmed";
  /** One witness for the currently presented pause, available only to an authorized caller. */
  resumeGuard?: ProjectAgentResumeGuard;
  /** The host will resume delegation once recovery completes. */
  recovering?: true;
  reason: string | null;
  scope: ProjectAgentScope;
  pendingReports: number;
  autoTurnWarning?: ProjectAgentAutoTurnWarning;
  /** Worker role edits, oldest first. Absent on hosts without role editing. */
  roleChanges?: WorkerRoleChange[];
  /** Active reviews whose participants are both visible to this client. */
  reviews?: ProjectAgentReviewSummary[];
  workers: Array<{
    name: string;
    sessionId: string;
    status: string;
    stateReason?: RemoteErrorCode;
    /** Earliest passive recheck, in Unix epoch milliseconds. In-memory per host boot. */
    admissionRetryAt?: number;
    /** Local desktop only. The host revalidates the current assignment on click. */
    recoveryRecheck?: true;
    recoveryScope?: string;
    recoveryEvidence?: unknown;
    /** Whether a turn runs that the person can stop from the panel; absent on older hosts. */
    stopEnabled?: boolean;
    /** Absent for unsupported Workers. Null means supported and currently disabled. */
    continuation?: ProjectAgentWorkerContinuation | null;
    eligibility?: ProjectAgentWorkerEligibility;
    title: string | null;
    role?: WorkerRole;
    roleId?: string;
    positionId?: string;
    lastReportAt: string | null;
    /** The host's current Worker model settings, when available. */
    settings?: WorkerModelSettings;
  }>;
}
