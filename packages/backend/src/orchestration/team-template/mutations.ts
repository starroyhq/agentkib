import type { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES as codes,
  type ProjectAgentTeamPositionAssignment,
} from "@agentkib/runtime-protocol";
import { addLeadRecord, type Lane, type Lead } from "../../orchestration-registry";
import {
  ensureTeamTables,
  putTeamBinding,
  putTeamTemplate,
  teamTemplate,
  teamWorkspace,
  type TeamWorkspace,
} from "./store";
import { readTeamInput, teamCoverSchema, teamSaveSchema } from "./schema";
import { teamAvailability, teamPosition, teamRevision, type TeamObservation } from "./view";

type Expected = { expectedRevision: number; expectedTeamRevision: number };

function checkRevision(workspace: TeamWorkspace, lead: Lead, input: Expected) {
  if (
    workspace.revision !== input.expectedRevision ||
    teamRevision(lead) !== input.expectedTeamRevision
  )
    throw new Error(codes.staleState);
}

function bumpTeam(lead: Lead) {
  lead.teamRevision = teamRevision(lead) + 1;
}

function detach(lead: Lead, lanes: Lane[]) {
  if (!lanes.length) return;
  const removed = new Set(lanes.map(({ id }) => id));
  lead.lanes = lead.lanes.filter(({ id }) => !removed.has(id));
  for (const lane of lanes) addLeadRecord(lead, "close", lane.id, null, "worker-removed");
}

export function saveTeam(
  database: DatabaseSync,
  lead: Lead,
  workspaceId: string,
  raw: unknown,
): Lane[] {
  const input = readTeamInput(teamSaveSchema, raw);
  const workspace = teamWorkspace(database, workspaceId);
  checkRevision(workspace, lead, input);
  ensureTeamTables(database);
  if (input.template) putTeamTemplate(database, workspaceId, input.template);
  const template =
    input.templateId !== null ? teamTemplate(database, workspaceId, input.templateId) : null;
  const selected = template?.tiers.find(({ workers }) => workers === input.tier);
  if (input.templateId !== null && !selected) throw new Error(codes.invalidLeadRequest);
  // Free mode preserves all memberships and their positions for a future return to the template.
  const removed = selected
    ? lead.lanes.filter(
        ({ positionId }) =>
          positionId &&
          teamPosition(workspace, lead, positionId) &&
          !selected.positions.includes(positionId),
      )
    : [];
  const confirmed = input.confirmedRemovals ?? [];
  if (
    confirmed.length !== removed.length ||
    removed.some(
      (lane) =>
        !confirmed.some(
          ({ positionId, sessionId }) =>
            lane.positionId === positionId && lane.sessionId === sessionId,
        ),
    )
  )
    throw new Error(codes.staleState);

  if (workspace.templateId !== input.templateId || input.template)
    putTeamBinding(database, workspaceId, {
      templateId: input.templateId,
      revision: workspace.revision + 1,
    });
  if (selected && lead.tier !== selected.workers) lead.tier = selected.workers;
  if (selected) {
    for (const lane of lead.lanes) {
      const position = template?.positions.find(({ positionId }) => positionId === lane.positionId);
      if (!position || !selected.positions.includes(position.positionId)) continue;
      if (position.roleId !== lane.roleId) {
        lane.roleId = position.roleId;
        delete lane.roleDelivery;
        delete lane.temporaryTeamCover;
      }
    }
  }
  if (workspace.templateId !== input.templateId) {
    for (const lane of lead.lanes) delete lane.temporaryTeamCover;
  }
  detach(lead, removed);
  bumpTeam(lead);
  return removed;
}

/** Called inside the same transaction that claims the session as a Worker. */
export function bindTeamPosition(
  database: DatabaseSync,
  lead: Lead,
  workspaceId: string,
  input: ProjectAgentTeamPositionAssignment,
  candidate: Lane,
) {
  const workspace = teamWorkspace(database, workspaceId);
  checkRevision(workspace, lead, input);
  const position = teamPosition(workspace, lead, input.positionId);
  if (!position) throw new Error(codes.invalidLeadRequest);
  const existing = lead.lanes.find(({ sessionId }) => sessionId === candidate.sessionId);
  const occupant = lead.lanes.find(({ positionId }) => positionId === position.positionId);
  const replacement = occupant !== existing ? occupant : undefined;
  if (replacement?.sessionId !== input.replaceSessionId) throw new Error(codes.staleState);
  if (
    existing &&
    existing.positionId &&
    existing.positionId !== position.positionId &&
    teamPosition(workspace, lead, existing.positionId)
  )
    throw new Error(codes.sessionIsAWorker);
  const lane = existing ?? candidate;
  if (lane !== occupant || lane.roleId !== position.roleId) {
    lane.positionId = position.positionId;
    lane.roleId = position.roleId;
    delete lane.roleDelivery;
    delete lane.temporaryTeamCover;
    bumpTeam(lead);
  }
  if (replacement) detach(lead, [replacement]);
  return { additions: existing ? [] : [candidate], replacement };
}

export function applyTeamCover(
  database: DatabaseSync,
  lead: Lead,
  workspaceId: string,
  raw: unknown,
  observation: TeamObservation | undefined,
) {
  const input = readTeamInput(teamCoverSchema, raw);
  const workspace = teamWorkspace(database, workspaceId);
  checkRevision(workspace, lead, input);
  const lane = lead.lanes.find(({ positionId }) => positionId === input.positionId);
  if (
    !lane ||
    lane.sessionId !== input.workerSessionId ||
    !teamPosition(workspace, lead, lane.positionId)
  )
    throw new Error(codes.staleState);
  if (input.enabled && teamAvailability(observation).status === "assigned")
    throw new Error(codes.staleState);
  if (
    input.enabled
      ? lane.temporaryTeamCover === workspace.revision
      : lane.temporaryTeamCover === undefined
  )
    return;
  if (input.enabled) lane.temporaryTeamCover = workspace.revision;
  else delete lane.temporaryTeamCover;
  bumpTeam(lead);
}
