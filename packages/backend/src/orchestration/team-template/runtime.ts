import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as contract,
  type ProjectAgentTeamOverview,
  type ProjectAgentTeamSettings,
} from "@agentkib/runtime-protocol";
import {
  requireLeadWorkspaces,
  type Lane,
  type Lead,
  type LeadRegistry,
} from "../../orchestration-registry";
import type { ProjectAgentRequestScope } from "../../orchestration-request";
import { applyTeamCover, saveTeam } from "./mutations";
import { readTeamInput, teamCoverSchema } from "./schema";
import { readTeamCatalog, readTeamWorkspace } from "./store";
import {
  teamAvailabilityRecovered,
  teamRevision,
  teamSuggestions,
  type TeamObservation,
} from "./view";

type TeamSource = {
  overview(
    sessionId: string,
    workspaceId: string,
    authorized?: readonly string[],
  ): Promise<Record<string, unknown> | null>;
  currentWorkspace(sessionId: string): string | null | undefined;
  options(agent: string, workspaceId: string): Promise<unknown>;
  enabled(agent: string): boolean;
  readLane(lane: Lane): Promise<TeamObservation>;
  removed(sessionId: string, lane: Lane): void;
};

export async function requestTeamTemplate(
  registry: LeadRegistry,
  source: TeamSource,
  scope: ProjectAgentRequestScope,
  workspaceId: string | undefined,
  params: Record<string, unknown>,
) {
  const { sessionId, assignmentWorkspaces } = scope;
  const { operation, team } = params;
  if (!workspaceId) throw new Error(codes.sessionWorkspaceUnavailable);
  const assertScope = () => {
    scope.admission?.throwIfAborted();
    if (source.currentWorkspace(sessionId) !== workspaceId)
      throw new Error(codes.workspaceNotAuthorized);
  };
  const assertWrite = (lead: Lead) => {
    assertScope();
    requireLeadWorkspaces(lead.scope, assignmentWorkspaces);
    if (
      assignmentWorkspaces &&
      lead.lanes.some(
        ({ sessionId, workspaceId }) =>
          !assignmentWorkspaces.includes(workspaceId) ||
          source.currentWorkspace(sessionId) !== workspaceId,
      )
    )
      throw new Error(codes.workspaceNotAuthorized);
  };
  const isWrite = operation !== contract.readOperation;
  if (isWrite) {
    const lead = registry.get(sessionId);
    if (!lead) throw new Error(codes.leadUnavailable);
    assertWrite(lead);
    if (operation === contract.saveOperation) {
      const removed = registry.update(sessionId, (current, db) => {
        assertWrite(current);
        return saveTeam(db, current, workspaceId, team);
      });
      for (const lane of removed) source.removed(sessionId, lane);
    } else {
      const input = readTeamInput(teamCoverSchema, team);
      const lane = lead.lanes.find(
        ({ positionId, sessionId }) =>
          positionId === input.positionId && sessionId === input.workerSessionId,
      );
      if (!lane) throw new Error(codes.staleState);
      const observation = input.enabled ? await source.readLane(lane) : undefined;
      registry.update(sessionId, (current, db) => {
        assertWrite(current);
        applyTeamCover(db, current, workspaceId, input, observation);
      });
    }
  }
  assertScope();
  if (operation === contract.coverOperation) {
    const overview = await source.overview(sessionId, workspaceId, assignmentWorkspaces);
    assertScope();
    if (!overview) throw new Error(codes.leadUnavailable);
    return overview;
  }
  const start = readTeamWorkspace(registry.dataDir, workspaceId);
  const templates = readTeamCatalog(registry.dataDir, workspaceId);
  const [overview, suggestions] = await Promise.all([
    source.overview(sessionId, workspaceId, assignmentWorkspaces),
    teamSuggestions(templates, source.enabled, (agent) => source.options(agent, workspaceId)),
  ]);
  assertScope();
  const projected = overview?.[contract.overviewField] as ProjectAgentTeamOverview | undefined;
  if (!projected) throw new Error(codes.leadUnavailable);
  if (projected.revision !== start.revision) throw new Error(codes.staleState);
  return {
    workspaceId,
    team: projected,
    templates,
    suggestions,
  } satisfies ProjectAgentTeamSettings;
}

export function clearRecoveredTeamCover(
  registry: LeadRegistry,
  lead: Lead,
  observations: ReadonlyMap<string, TeamObservation>,
) {
  const recovered = lead.lanes.filter(({ id, temporaryTeamCover }) => {
    const observation = observations.get(id);
    return (
      temporaryTeamCover !== undefined && observation && teamAvailabilityRecovered(observation)
    );
  });
  if (!recovered.length) return;
  registry.update(lead.sessionId, (current) => {
    if (current.createdAt !== lead.createdAt || teamRevision(current) !== teamRevision(lead))
      return;
    let changed = false;
    for (const lane of recovered) {
      const row = current.lanes.find(({ id }) => id === lane.id);
      if (
        row?.temporaryTeamCover === undefined ||
        row.temporaryTeamCover !== lane.temporaryTeamCover
      )
        continue;
      delete row.temporaryTeamCover;
      changed = true;
    }
    if (changed) current.teamRevision = teamRevision(current) + 1;
  });
}
