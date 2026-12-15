import {
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  PROJECT_AGENT_MAX_WORKERS,
  REMOTE_ERROR_CODES as codes,
  type ProjectAgentLeadEligibility,
} from "@agentkib/runtime-protocol";
import { assignmentWorkspaceAccess, verifyAssignmentProject } from "../orchestration-assignment";
import type { AssignWorkersInput } from "../orchestration-assignment-project";
import {
  defaultLeadScope,
  effectiveLeadScope,
  requireLeadWorkspaces,
  type Lead,
  type Lane,
  type LaneAgent,
  type LeadRegistry,
} from "../orchestration-registry";
import { readWorkerRole } from "../project-agent-eligibility";
import type { LaneHost } from "./lane-host";
import { assignTeamPosition, type TeamAssignment } from "./team-template/seat";

/** Registration never creates or sends to a Worker. Only an ordinary assignment can designate a lead. */
export async function assignExistingWorkers(
  registry: LeadRegistry,
  host: LaneHost,
  {
    sessionId,
    deviceId,
    workspaceId,
    workers,
    authorizedWorkspaceIds,
    assignmentProject,
    mayDelegateApprovals,
    admission,
    beforeRegistration,
    prepareLead,
  }: AssignWorkersInput,
  checks: {
    requireLeadProvider(id: string): void;
    workerSession(id: string): { agent: LaneAgent; workspaceId: string };
    leadEligibility(
      id: string,
      workspace: string,
    ): Promise<ProjectAgentLeadEligibility & { verifyAssignment?: () => void }>;
    newLane(name: string, id: string, workspace: string, agent: LaneAgent): Lane;
  },
  position?: TeamAssignment,
): Promise<{ designated: boolean }> {
  if (!workers.length || new Set(workers).size !== workers.length)
    throw new Error(codes.invalidLeadRequest);
  if (position && (workers.length !== 1 || prepareLead || position.selection.replaceSessionId))
    throw new Error(codes.operationUnavailable);
  if (workers.length > PROJECT_AGENT_ASSIGN_BATCH_MAX) throw new Error(codes.workerLimitReached);
  if (workers.includes(sessionId)) throw new Error(codes.sessionIsAProjectAgent);
  const access = assignmentWorkspaceAccess(
    authorizedWorkspaceIds,
    (id) => host.session(id)?.workspaceId,
  );
  const verifyProject = () => {
    verifyAssignmentProject(sessionId, assignmentProject, authorizedWorkspaceIds, host, access);
    if (!position) return;
    if (host.session(sessionId)?.workspaceId !== workspaceId)
      throw new Error(codes.workerAssignmentChanged);
    if (authorizedWorkspaceIds) {
      if (!assignmentProject) throw new Error(codes.workspaceNotAuthorized);
      return;
    }
    const worker = workers[0]!;
    const workerWorkspace = host.session(worker)?.workspaceId;
    if (!workerWorkspace) throw new Error(codes.sessionWorkspaceUnavailable);
    const participants = [
      { sessionId, workspaceId },
      { sessionId: worker, workspaceId: workerWorkspace },
    ];
    if (
      !host.assignmentProjectKey?.(
        participants,
        host.workspaces().map(({ id }) => id),
      )
    )
      throw new Error(codes.workerOutsideProject);
  };
  const requireScope = (lead: Lead | null) => {
    access.require(sessionId, workspaceId);
    if (!lead) return [];
    const scope = effectiveLeadScope(lead, workspaceId, []);
    requireLeadWorkspaces(scope, authorizedWorkspaceIds);
    if (scope.approvals?.length && !mayDelegateApprovals) throw new Error(codes.permissionDenied);
    for (const lane of lead.lanes) access.require(lane.sessionId, lane.workspaceId);
    return scope.workspaceIds;
  };
  const preflightLead = () =>
    position
      ? (registry
          .assignmentSnapshot(sessionId)
          .leads.find((lead) => lead.sessionId === sessionId) ?? null)
      : registry.get(sessionId);
  admission?.throwIfAborted();
  position?.assertCurrent();
  if (authorizedWorkspaceIds) requireScope(preflightLead());
  verifyProject();
  checks.requireLeadProvider(sessionId);
  const candidates = await Promise.all(
    workers.map(async (id) => {
      access.require(id);
      const summary = checks.workerSession(id);
      const role = await readWorkerRole(host, id, summary.agent, "assign");
      if (role.reason) throw new Error(role.reason);
      return { ...summary, id, verifyAssignment: role.verifyAssignment };
    }),
  );
  admission?.throwIfAborted();
  const { availability, verifyAssignment: verifyLead } = await checks.leadEligibility(
    sessionId,
    workspaceId,
  );
  admission?.throwIfAborted();
  if (!availability.available) throw new Error(availability.reason);
  const candidateWorkspaces = [workspaceId, ...candidates.map((worker) => worker.workspaceId)];
  const requireRegistered = (existing: readonly string[] = []) => {
    const registered = new Set(host.workspaces().map(({ id }) => id));
    if ([...candidateWorkspaces, ...existing].some((id) => !registered.has(id)))
      throw new Error(codes.invalidLeadWorkspaces);
  };
  requireRegistered(authorizedWorkspaceIds ? requireScope(preflightLead()) : []);
  const register = () => {
    admission?.throwIfAborted();
    verifyProject();
    if (position) checks.requireLeadProvider(sessionId);
    return registry.registerWorkers(
      sessionId,
      (lead, names, { database, unsupportedLanes }) => {
        if (position) {
          position.assertCurrent();
          verifyProject();
          verifyLead?.();
        }
        if (authorizedWorkspaceIds) requireRegistered(requireScope(lead));
        else if (position) requireRegistered();
        if (lead.paused) throw new Error(codes.delegationPaused);
        if (!position && lead.lanes.length + candidates.length > PROJECT_AGENT_MAX_WORKERS)
          throw new Error(codes.workerLimitReached);
        let number = 1;
        const assigned = candidates.flatMap((worker) => {
          access.require(worker.id);
          const current = checks.workerSession(worker.id);
          if (current.agent !== worker.agent || current.workspaceId !== worker.workspaceId)
            throw new Error(codes.workerAssignmentChanged);
          worker.verifyAssignment?.();
          if (position) {
            return assignTeamPosition(
              database,
              lead,
              unsupportedLanes,
              workspaceId,
              position,
              worker,
              () => checks.newLane(nextName(), worker.id, worker.workspaceId, worker.agent),
            );
          }
          return [checks.newLane(nextName(), worker.id, worker.workspaceId, worker.agent)];
        });
        function nextName() {
          while (names.has(`worker-${number}`)) number++;
          return `worker-${number++}`;
        }
        // The owner who assigns the sessions authorizes the expanded scope.
        lead.deviceId = deviceId;
        lead.scope = effectiveLeadScope(lead, workspaceId, assigned);
        return assigned;
      },
      null,
      position
        ? undefined
        : () => ({
            sessionId,
            deviceId,
            createdAt: new Date().toISOString(),
            paused: false,
            reason: null,
            scope: defaultLeadScope([workspaceId]),
          }),
      position
        ? () => {
            admission?.throwIfAborted();
            position.assertCurrent();
            beforeRegistration?.();
          }
        : beforeRegistration,
      position && workers[0],
    );
  };
  return prepareLead ? prepareLead(register) : register();
}
