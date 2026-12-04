import {
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as contract,
  sessionProviderDeclaration,
  type ProjectAgentTeamBoundary,
  type ProjectAgentTeamOverview,
  type ProjectAgentTeamRosterEntry,
  type ProjectAgentTeamSuggestion,
  type ProjectAgentTeamSuggestionView,
  type ProjectAgentTeamTemplate,
  type WorkerRole,
} from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../../orchestration-registry";
import {
  offlineState,
  visibleWorkerLimit,
  workerHostQueue,
  workerStatus,
} from "../../orchestration-worker-state";
import { TEAM_USER_RESERVED, SOFTWARE_DEVELOPMENT } from "./builtins";
import type { TeamWorkspace } from "./store";

export const teamRevision = (lead: Lead) => lead.teamRevision ?? 0;

export function teamTier(template: ProjectAgentTeamTemplate, lead: Lead) {
  const count = lead.tier ?? Math.max(2, Math.min(8, lead.lanes.length));
  return template.tiers.find(({ workers }) => workers === count) ?? template.tiers.at(-1)!;
}

export function teamPosition(workspace: TeamWorkspace, lead: Lead, id: string | undefined) {
  if (!id || !workspace.template || !teamTier(workspace.template, lead).positions.includes(id))
    return;
  return workspace.template.positions.find(({ positionId }) => positionId === id);
}

type Live = Record<string, unknown> | null;
export type TeamObservation = {
  live: Live;
  /** Filled by the existing worker supervisor after its offline grace period. */
  confirmedOffline?: boolean;
  enabled?: boolean;
};

export function teamAvailability(
  observation: TeamObservation | undefined,
  now = Date.now(),
): Pick<ProjectAgentTeamRosterEntry, "status" | "resetsAt"> {
  const live = observation?.live ?? null;
  const limit = visibleWorkerLimit(live, now);
  if (limit || live?.usageLimitPending === true)
    return { status: "quota", ...(limit?.resetsAt != null && { resetsAt: limit.resetsAt }) };
  if (workerHostQueue(live)) return { status: "paused" };
  if (observation?.enabled === false || observation?.confirmedOffline) return { status: "offline" };
  return { status: "assigned" };
}

export function teamAvailabilityRecovered(observation: TeamObservation) {
  const { live } = observation;
  return (
    !!live &&
    teamAvailability(observation).status === "assigned" &&
    !offlineState(live) &&
    ["idle", "running", "awaiting-approval", "waiting-input"].includes(workerStatus(live))
  );
}

export function teamRole(workspace: TeamWorkspace, lead: Lead, lane: Lane): WorkerRole | undefined {
  const position = teamPosition(workspace, lead, lane.positionId);
  const role = workspace.template?.roles.find(({ roleId }) => roleId === position?.roleId);
  return role
    ? {
        label: role.label,
        description: role.description,
        updatedBy: "user",
        updatedAt: lane.createdAt,
      }
    : lane.role;
}

function boundaryOf(
  template: ProjectAgentTeamTemplate,
  positions: ProjectAgentTeamRosterEntry[],
): ProjectAgentTeamBoundary {
  const boundary: ProjectAgentTeamBoundary = {
    delegate: [],
    cover: [],
    userReserved: TEAM_USER_RESERVED,
  };
  for (const role of template.roles) {
    // Small software teams combine implementation and independent verification within their positions.
    const combinedRole =
      template.builtin && template.templateId === SOFTWARE_DEVELOPMENT
        ? role.roleId === "frontend"
          ? "backend"
          : role.roleId === "qa"
            ? "reviewer"
            : undefined
        : undefined;
    const specialist = positions.some(({ roleId }) => roleId === role.roleId)
      ? role.roleId
      : combinedRole;
    const workers = positions.flatMap((position) =>
      position.roleId === specialist && position.worker && !position.temporaryCover
        ? [position.worker]
        : [],
    );
    const item = { roleId: role.roleId, judgmentIds: role.judgments.map(({ id }) => id) };
    if (workers.length) boundary.delegate.push({ ...item, workers });
    else boundary.cover.push(item);
  }
  return boundary;
}

export function projectTeam(
  workspace: TeamWorkspace,
  lead: Lead,
  observations: ReadonlyMap<string, TeamObservation>,
  visibleIds?: ReadonlySet<string>,
): ProjectAgentTeamOverview {
  const { template, templateId, revision } = workspace;
  const identity = { revision, teamRevision: teamRevision(lead), templateId };
  if (!template) return { ...identity, positions: [] };
  const tier = teamTier(template, lead);
  let restrictedAssignments = false;
  const positions = tier.positions.flatMap((positionId): ProjectAgentTeamRosterEntry[] => {
    const position = template.positions.find((item) => item.positionId === positionId);
    if (!position) return [];
    const { roleId } = position;
    const identity = { positionId, roleId };
    const lane = lead.lanes.find((item) => item.positionId === positionId);
    if (!lane) return [{ ...identity, status: "vacant" }];
    if (visibleIds && !visibleIds.has(lane.id)) {
      restrictedAssignments = true;
      return [];
    }
    const observation = observations.get(lane.id);
    return [
      {
        ...identity,
        ...teamAvailability(observation),
        sessionId: lane.sessionId,
        worker: lane.name,
        ...(lane.temporaryTeamCover === revision &&
          observation &&
          !teamAvailabilityRecovered(observation) && { temporaryCover: true }),
      },
    ];
  });
  return {
    ...identity,
    tier: tier.workers,
    positions,
    ...(!restrictedAssignments && { boundary: boundaryOf(template, positions) }),
  };
}

export function teamForTool(
  workspace: TeamWorkspace,
  team: ProjectAgentTeamOverview,
): object | undefined {
  if (!workspace.template || !team.boundary) return;
  const { boundary, positions, tier, revision, teamRevision, templateId } = team;
  const brief = {
    templateId,
    revision,
    teamRevision,
    tier,
    positions: positions.map(({ positionId, roleId, worker, status, temporaryCover }) => ({
      positionId,
      roleId,
      worker,
      status,
      temporaryCover,
    })),
    userReserved: boundary.userReserved,
    delegate: [] as Array<{ role: string; workers: string[] }>,
    cover: [] as string[],
    roles: [] as Array<{ id: string; label: string; judgments: string[] }>,
    rules: [] as ProjectAgentTeamTemplate["rules"],
    truncated: false as boolean,
  };
  // Add whole entries in order so the tool can still return parseable JSON at the size limit.
  const take = <T>(destination: T[], values: T[]) => {
    for (const value of values) {
      destination.push(value);
      if (Buffer.byteLength(JSON.stringify(brief)) <= contract.limits.maxToolBytes) continue;
      destination.pop();
      brief.truncated = true;
      break;
    }
  };
  take(
    brief.delegate,
    boundary.delegate.map(({ roleId, workers }) => ({ role: roleId, workers: workers ?? [] })),
  );
  take(
    brief.cover,
    boundary.cover.map(({ roleId }) => roleId),
  );
  take(
    brief.roles,
    workspace.template.roles.map(({ roleId, label, judgments }) => ({
      id: roleId,
      label,
      judgments: judgments.map(({ label }) => label),
    })),
  );
  take(brief.rules, workspace.template.rules);
  return brief;
}

type ModelOption = { id?: string; isDefault?: boolean; efforts?: string[] };
type ModelOptions = {
  available?: boolean;
  defaults?: { model?: string | null };
  models?: ModelOption[];
};

export async function teamSuggestions(
  templates: ProjectAgentTeamTemplate[],
  enabled: (agent: string) => boolean,
  options: (agent: string) => Promise<unknown>,
): Promise<ProjectAgentTeamSuggestionView[]> {
  const reads = new Map<string, Promise<unknown>>();
  const state = async ({ agent, model, effort }: ProjectAgentTeamSuggestion) => {
    const declaration = sessionProviderDeclaration(agent);
    if (!declaration) return "agent-unregistered";
    if (!declaration.projectAgent?.worker || !enabled(agent)) return "agent-unavailable";
    let read = reads.get(agent);
    if (!read) {
      read = options(agent).catch(() => null);
      reads.set(agent, read);
    }
    const result = (await read) as ModelOptions | null;
    if (result?.available !== true) return "agent-unavailable";
    if (!model && !effort) return "available";
    const models = Array.isArray(result.models) ? result.models : [];
    const selected = models.find(
      (item) =>
        item &&
        (model
          ? item.id === model
          : item.isDefault === true ||
            (!!result.defaults?.model && item.id === result.defaults.model)),
    );
    return selected &&
      (!effort || (Array.isArray(selected.efforts) && selected.efforts.includes(effort)))
      ? "available"
      : "model-unavailable";
  };
  return Promise.all(
    templates.flatMap(({ templateId, positions }) =>
      positions.map(async ({ positionId, suggestion }) => ({
        templateId,
        positionId,
        status: await state(suggestion),
      })),
    ),
  );
}
