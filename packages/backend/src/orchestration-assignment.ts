import type { DatabaseSync } from "node:sqlite";
import {
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  PROJECT_AGENT_MAX_WORKERS,
  REMOTE_ERROR_CODES as codes,
  projectAgentRoleReason,
  type ProjectAgentAssignmentCandidate,
  type ProjectAgentAssignmentOptions,
  type ProjectAgentLeadEligibility,
  type ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";
import {
  effectiveLeadScope,
  type Lane,
  type Lead,
  type LeadRegistry,
} from "./orchestration-registry";
import { leadDesignationWireReason } from "./project-agent-refusal";
import type { AssignmentProject } from "./orchestration-assignment-project";
import { reviewLeadPause } from "./worker-review/model";
import type { LaneHost } from "./orchestration-service";

/** A device revocation invalidates its in-flight assignments even before it owns a lead. */
export class ActiveAssignmentAdmissions {
  readonly #devices = new Map<string, Set<AbortController>>();

  track(deviceId: string) {
    const controller = new AbortController();
    const active = this.#devices.get(deviceId) ?? new Set<AbortController>();
    active.add(controller);
    this.#devices.set(deviceId, active);
    return {
      signal: controller.signal,
      release: () => {
        if (active.delete(controller) && !active.size) this.#devices.delete(deviceId);
      },
    };
  }

  invalidate(deviceId: string): void {
    for (const controller of this.#devices.get(deviceId) ?? [])
      controller.abort(new Error(codes.accessChanged));
  }
}

/** A user may replace or revoke an assignment while its native state is being read. */
export function currentWorkerAssignment(
  registry: LeadRegistry,
  lead: Lead,
  lane: Lane,
  delegated: boolean,
  review: boolean,
  database: DatabaseSync | undefined,
  verifyWorkspace: () => void,
): Lead {
  const current = database
    ? registry.readLead(database, lead.sessionId)
    : registry.get(lead.sessionId);
  const assigned = current?.lanes.find((worker) => worker.id === lane.id);
  if (
    current?.createdAt !== lead.createdAt ||
    assigned?.sessionId !== lane.sessionId ||
    assigned.workspaceId !== lane.workspaceId ||
    assigned.agent !== lane.agent
  )
    throw new Error(codes.workerNotAssigned);
  verifyWorkspace();
  if (
    delegated &&
    ((current.paused && (!review || reviewLeadPause(current) !== undefined)) ||
      current.deviceId !== lead.deviceId)
  )
    throw new Error(codes.delegationPaused);
  return current;
}

type WorkspaceOf = (sessionId: string) => string | undefined;

export function assignmentWorkspaceAccess(
  authorizedWorkspaceIds: readonly string[] | undefined,
  workspaceOf: WorkspaceOf,
) {
  const scope = authorizedWorkspaceIds && new Set(authorizedWorkspaceIds);
  const permits = (id: string, expected?: string) => {
    if (!scope) return true;
    const workspace = workspaceOf(id);
    return (
      !!workspace && scope.has(workspace) && (expected === undefined || workspace === expected)
    );
  };
  return {
    permits,
    require(id: string, expected?: string) {
      if (!permits(id, expected)) throw new Error(codes.workspaceNotAuthorized);
    },
  };
}

export function verifyAssignmentProject(
  sessionId: string,
  binding: AssignmentProject | undefined,
  authorizedWorkspaceIds: readonly string[] | undefined,
  host: Pick<LaneHost, "session" | "assignmentProjectKey">,
  access: ReturnType<typeof assignmentWorkspaceAccess>,
) {
  if (!binding || !authorizedWorkspaceIds) return;
  const participants = [{ sessionId, workspaceId: binding.leadWorkspaceId }, ...binding.workers];
  for (const { sessionId: id, workspaceId } of participants) {
    access.require(id);
    if (host.session(id)?.workspaceId !== workspaceId)
      throw new Error(codes.workerAssignmentChanged);
  }
  if (host.assignmentProjectKey?.(participants, authorizedWorkspaceIds) !== binding.projectKey)
    throw new Error(codes.workerOutsideProject);
}

export async function projectAssignmentOptions(input: {
  sessionId: string;
  workspaceId: string;
  candidateIds: string[];
  authorizedWorkspaceIds?: readonly string[];
  workspaceOf: WorkspaceOf;
  snapshot: () => { leads: Lead[]; assignedWorkers: number };
  leadEligibility: () => Promise<ProjectAgentLeadEligibility>;
  workerEligibility: (id: string) => Promise<ProjectAgentWorkerEligibility>;
}): Promise<ProjectAgentAssignmentOptions> {
  const { sessionId, workspaceId, authorizedWorkspaceIds } = input;
  const access = assignmentWorkspaceAccess(authorizedWorkspaceIds, input.workspaceOf);
  access.require(sessionId, workspaceId);
  const { leads, assignedWorkers } = input.snapshot();
  const lead = leads.find((item) => item.sessionId === sessionId);
  const leadIds = new Set(leads.map((item) => item.sessionId));
  const workerOwners = new Map(
    leads.flatMap((item) => item.lanes.map((lane) => [lane.sessionId, item.sessionId] as const)),
  );
  const eligibility = await input.leadEligibility();
  const candidates = await Promise.all(
    input.candidateIds
      .filter((id) => access.permits(id))
      .map(async (id): Promise<ProjectAgentAssignmentCandidate> => {
        if (id === sessionId || leadIds.has(id))
          return { sessionId: id, reason: codes.sessionIsAProjectAgent };
        const owner = workerOwners.get(id);
        if (owner)
          return {
            sessionId: id,
            reason: codes.sessionIsAWorker,
            ...(owner === sessionId ? { assigned: true as const } : {}),
          };
        try {
          const candidate = await input.workerEligibility(id);
          return {
            sessionId: id,
            reason: candidate.availability.available ? null : candidate.availability.reason,
            eligibility: candidate,
          };
        } catch (error) {
          return {
            sessionId: id,
            reason:
              projectAgentRoleReason(error instanceof Error ? error.message : undefined) ??
              codes.workerProbeFailed,
          };
        }
      }),
  );
  access.require(sessionId, workspaceId);
  const scopeDenied =
    lead &&
    authorizedWorkspaceIds &&
    (effectiveLeadScope(lead, workspaceId, []).workspaceIds.some(
      (id) => !authorizedWorkspaceIds.includes(id),
    ) ||
      lead.lanes.some((lane) => !access.permits(lane.sessionId, lane.workspaceId)));
  const capable = eligibility.availability.available;
  const reason = scopeDenied
    ? codes.workspaceNotAuthorized
    : lead?.paused
      ? codes.delegationPaused
      : eligibility.availability.available
        ? undefined
        : authorizedWorkspaceIds
          ? eligibility.availability.reason
          : leadDesignationWireReason(eligibility.availability.reason);
  return {
    capable,
    eligibility,
    remaining:
      capable && !lead?.paused && !scopeDenied
        ? Math.max(
            0,
            Math.min(PROJECT_AGENT_ASSIGN_BATCH_MAX, PROJECT_AGENT_MAX_WORKERS - assignedWorkers),
          )
        : 0,
    ...(reason ? { reason } : {}),
    candidates: candidates.filter(({ sessionId }) => access.permits(sessionId)),
  };
}
