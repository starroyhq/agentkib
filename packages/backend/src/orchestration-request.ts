import {
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  PROJECT_AGENT_MAX_WORKERS,
  REMOTE_ERROR_CODES,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  isProjectAgentProtectedResumeControlOperation,
  readProjectAgentResumeEvidence,
} from "@agentkib/runtime-protocol";
import type { ActiveAssignmentAdmissions } from "./orchestration-assignment";
import type { AssignmentProject, AssignWorkersInput } from "./orchestration-assignment-project";
import { AssignmentNotDispatched } from "./project-agent-refusal";
import {
  sampleLeadResumeClock,
  type LeadResumeClockSample,
} from "./orchestration/lead-resume-clock";
import type { LeadResumeAuthority, ProtectedLeadResume } from "./orchestration/lead-resume-guard";

export const PROJECT_AGENT_LOCAL_OWNER = "agentkib-local-owner";

export function projectAgentId(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 256)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return value;
}

export function authorizedLeadWorkspaces(params: Record<string, unknown>): string[] | undefined {
  const ids = params.authorizedWorkspaceIds;
  if (ids === undefined) return;
  if (
    !Array.isArray(ids) ||
    (params.operation !== "lead-status" &&
      ids.length >
        (isProjectAgentProtectedResumeControlOperation(params.operation)
          ? MAX_PROJECT_ASSIGNMENT_IDS
          : PROJECT_AGENT_MAX_WORKERS + 1)) ||
    ids.some((id) => typeof id !== "string" || !id || id.length > 256)
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return ids;
}

const MAX_PROJECT_ASSIGNMENT_IDS = 20_000;

export function leadResumeAuthority(
  params: Record<string, unknown>,
  { deviceId, admission, resumeClock }: ProjectAgentRequestScope,
  workspaces: readonly string[] | undefined,
): LeadResumeAuthority | undefined {
  if (deviceId === PROJECT_AGENT_LOCAL_OWNER) return { deviceId, admission };
  const {
    resumeAuthorizationEpoch: epoch,
    resumeAuthorizationExpiresAt: expiresAt,
    resumeAuthorizationDispatchUntil: dispatchUntil,
    resumeMayDelegateApprovals: mayDelegateApprovals,
  } = params;
  if (
    !workspaces ||
    workspaces.length > MAX_PROJECT_ASSIGNMENT_IDS ||
    typeof epoch !== "string" ||
    !epoch ||
    epoch.length > 1_024 ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0 ||
    typeof mayDelegateApprovals !== "boolean"
  )
    return;
  if (isProjectAgentProtectedResumeControlOperation(params.operation)) {
    if (
      !resumeClock ||
      typeof dispatchUntil !== "number" ||
      !Number.isSafeInteger(dispatchUntil) ||
      dispatchUntil <= 0
    )
      return;
    return {
      deviceId,
      admission,
      paired: {
        workspaces,
        epoch,
        expiresAt,
        dispatchUntil,
        received: resumeClock,
        mayDelegateApprovals,
      },
    };
  }
  return {
    deviceId,
    admission,
    paired: { workspaces, epoch, expiresAt, received: resumeClock, mayDelegateApprovals },
  };
}

export function protectedLeadResumeInput(
  params: Record<string, unknown>,
  scope: ProjectAgentRequestScope,
  workspaces: readonly string[] | undefined,
): ProtectedLeadResume | undefined {
  const action = params.operation;
  if (!isProjectAgentProtectedResumeControlOperation(action)) return;
  const evidence = readProjectAgentResumeEvidence(params);
  if (!evidence) throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  const authority = leadResumeAuthority(params, scope, workspaces);
  if (!authority) throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  return { action, authority, ...evidence };
}

function projectSessionIds(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || value.length > limit)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return Array.from(value, projectAgentId);
}

function projectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return value as Record<string, unknown>;
}

export function projectAssignmentBinding(value: unknown, workers: string[]): AssignmentProject {
  const project = projectRecord(value);
  const { projectKey } = project;
  if (
    !Array.isArray(project.workers) ||
    project.workers.length !== workers.length ||
    typeof projectKey !== "string" ||
    projectKey.length > 512 ||
    !/^(repository|workspace):./.test(projectKey)
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return {
    projectKey,
    leadWorkspaceId: projectAgentId(project.leadWorkspaceId),
    workers: project.workers.map((raw, index) => {
      const { sessionId, workspaceId } = projectRecord(raw);
      if (sessionId !== workers[index]) throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
      return { sessionId: projectAgentId(sessionId), workspaceId: projectAgentId(workspaceId) };
    }),
  };
}

function remoteAssignmentWorkspaces(
  params: Record<string, unknown>,
  deviceId: string,
): string[] | undefined {
  const { optionsOperation, assignOperation } = REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT;
  if (
    deviceId === PROJECT_AGENT_LOCAL_OWNER ||
    (params.operation !== optionsOperation &&
      params.operation !== assignOperation &&
      params.operation !== "lead-worker-continue")
  )
    return;
  if (params.authorizedWorkspaceIds === undefined)
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  return projectSessionIds(params.authorizedWorkspaceIds, MAX_PROJECT_ASSIGNMENT_IDS);
}

export type ProjectAgentRequestScope = {
  resumeClock?: LeadResumeClockSample;
  sessionId: string;
  deviceId: string;
  assignmentWorkspaces?: string[];
  admission?: AbortSignal;
  beforeRegistration?: () => void;
};

export function assertAssignmentWorkspace(
  { admission, assignmentWorkspaces }: ProjectAgentRequestScope,
  workspaceId: string | undefined,
) {
  admission?.throwIfAborted();
  if (assignmentWorkspaces && (!workspaceId || !assignmentWorkspaces.includes(workspaceId)))
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
}

export function assignmentOptionsInput(
  params: Record<string, unknown>,
  scope: ProjectAgentRequestScope,
  workspaceId: string | undefined,
) {
  return [
    scope.sessionId,
    workspaceId ?? "",
    projectSessionIds(params.candidateIds, MAX_PROJECT_ASSIGNMENT_IDS),
    scope.assignmentWorkspaces,
  ] as const;
}

export function assignedWorkersInput(
  params: Record<string, unknown>,
  {
    sessionId,
    deviceId,
    assignmentWorkspaces,
    admission,
    beforeRegistration,
  }: ProjectAgentRequestScope,
  workspaceId: string | undefined,
): AssignWorkersInput {
  const workers = projectSessionIds(params.workers, PROJECT_AGENT_ASSIGN_BATCH_MAX);
  if (!workspaceId) throw new Error(REMOTE_ERROR_CODES.sessionWorkspaceUnavailable);
  return {
    sessionId,
    deviceId,
    workspaceId,
    workers,
    authorizedWorkspaceIds: assignmentWorkspaces,
    assignmentProject: assignmentWorkspaces
      ? projectAssignmentBinding(params.assignmentProject, workers)
      : undefined,
    mayDelegateApprovals: params.mayDelegateApprovals === true,
    admission,
    beforeRegistration,
  };
}

export async function scopedProjectAgentRequest<T>(
  params: Record<string, unknown>,
  admissions: ActiveAssignmentAdmissions,
  run: (scope: ProjectAgentRequestScope) => Promise<T>,
): Promise<T> {
  const paired = params.deviceId !== PROJECT_AGENT_LOCAL_OWNER;
  const assigning =
    paired && params.operation === REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignOperation;
  const protectedResume = paired && isProjectAgentProtectedResumeControlOperation(params.operation);
  const resumeStatus =
    paired && params.operation === "lead-status" && params.resumeAuthorizationEpoch !== undefined;
  const resumeClock = protectedResume || resumeStatus ? sampleLeadResumeClock() : undefined;
  let tracked: ReturnType<ActiveAssignmentAdmissions["track"]> | undefined;
  let enteredRegistration = false;
  try {
    const sessionId = projectAgentId(params.sessionId);
    const deviceId = projectAgentId(params.deviceId);
    const assignmentWorkspaces = remoteAssignmentWorkspaces(params, deviceId);
    if (
      assigning ||
      (assignmentWorkspaces && params.operation === "lead-worker-continue") ||
      protectedResume ||
      resumeStatus
    )
      tracked = admissions.track(deviceId);
    return await run({
      sessionId,
      deviceId,
      resumeClock,
      assignmentWorkspaces,
      admission: tracked?.signal,
      beforeRegistration: assigning ? () => (enteredRegistration = true) : undefined,
    });
  } catch (error) {
    // A storage failure while entering registration may leave a committed assignment.
    throw assigning && !enteredRegistration ? new AssignmentNotDispatched(error) : error;
  } finally {
    tracked?.release();
  }
}
