import { isDeepStrictEqual } from "node:util";
import {
  REMOTE_ERROR_CODES as codes,
  type ProjectAgentTeamSaveInput,
  type ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";
import {
  addLeadRecord,
  effectiveLeadScope,
  requireLeadWorkspaces,
  type Lane,
  type Lead,
  type LeadRegistry,
} from "../../orchestration-registry";
import type { LaneHost } from "../lane-host";
import { assertTeamRemovalSettled } from "./removal";
import { readTeamInput, teamSaveSchema } from "./schema";
import {
  advanceTeamRevision,
  assertTeamRevisions,
  teamPositions,
  type TeamRevisionIssuer,
} from "./seat";
import {
  ensureTeamTables,
  putTeamBinding,
  putTeamTemplate,
  teamTemplate,
  teamWorkspace,
} from "./store";

export type SaveTeam = Omit<ProjectAgentTeamSaveInput, "operation"> & {
  workspaceId: string;
  authorizedWorkspaceIds?: readonly string[];
  mayDelegateApprovals?: boolean;
  assertCurrent(): void;
};

function occupiedSeats(lead: Lead) {
  return lead.lanes.filter(
    (lane): lane is Lane & { positionId: string } => typeof lane.positionId === "string",
  );
}

function clearSeat(lane: Lane) {
  delete lane.positionId;
  delete lane.roleId;
  delete lane.temporaryTeamCover;
  delete lane.roleDelivery;
}

export function saveTeam(
  registry: LeadRegistry,
  host: LaneHost,
  {
    sessionId,
    workspaceId,
    authorizedWorkspaceIds,
    mayDelegateApprovals,
    assertCurrent,
    ...selection
  }: SaveTeam,
  issueRevision: TeamRevisionIssuer,
) {
  const input = readTeamInput(teamSaveSchema, selection);
  const verify = () => {
    assertCurrent();

    if (
      host.session(sessionId)?.workspaceId !== workspaceId ||
      !host.workspaces().some(({ id }) => id === workspaceId)
    )
      throw new Error(codes.workerAssignmentChanged);
  };
  return registry.updateTeam(sessionId, verify, (database, lead, unsupported, peers) => {
    const scope = effectiveLeadScope(lead, workspaceId, []);
    requireLeadWorkspaces(scope, authorizedWorkspaceIds);
    if (authorizedWorkspaceIds && scope.approvals?.length && !mayDelegateApprovals)
      throw new Error(codes.permissionDenied);
    if (unsupported.length) throw new Error(codes.operationUnavailable);
    const workspace = teamWorkspace(database, workspaceId);
    const revision = assertTeamRevisions(lead, workspace.revision, input);
    const template =
      input.templateId === null
        ? null
        : (input.template ?? teamTemplate(database, workspaceId, input.templateId));
    if (template === undefined) throw new Error(codes.invalidLeadRequest);
    const positions = template ? teamPositions(template, input.tier) : new Map();
    const previousDefinition =
      input.template && teamTemplate(database, workspaceId, input.template.templateId);
    const definitionChanged =
      !!input.template && !isDeepStrictEqual(previousDefinition, input.template);
    const switching = input.templateId !== workspace.templateId;
    const workspaceChanged = switching || definitionChanged;

    if (workspaceChanged) {
      for (const { lead: peer, unsupportedLanes } of peers) {
        const peerWorkspace = host.session(peer.sessionId)?.workspaceId;
        if (peerWorkspace && peerWorkspace !== workspaceId) continue;
        const occupied = occupiedSeats(peer);
        if (!unsupportedLanes.length && !occupied.length && peer.tier === undefined) continue;
        if (!peerWorkspace || unsupportedLanes.length)
          throw new Error(codes.workerAssignmentChanged);
        const next =
          template && peer.tier !== undefined ? peerPositions(template, peer.tier) : null;
        if (
          (template && peer.tier !== undefined && !next) ||
          occupied.some(
            ({ positionId, roleId }) => switching || next?.get(positionId)?.roleId !== roleId,
          )
        )
          throw new Error(codes.workerAssignmentChanged);
      }
    }

    const occupied = occupiedSeats(lead);
    const removed = template
      ? occupied.filter(
          ({ positionId, roleId }) => switching || positions.get(positionId)?.roleId !== roleId,
        )
      : [];
    const confirmed = new Map(
      input.confirmedRemovals?.map(({ positionId, sessionId }) => [positionId, sessionId]),
    );
    if (
      confirmed.size !== removed.length ||
      removed.some(({ positionId, sessionId }) => confirmed.get(positionId) !== sessionId)
    )
      throw new Error(codes.workerAssignmentChanged);
    if (
      removed.some(
        ({ sessionId, workspaceId }) => host.session(sessionId)?.workspaceId !== workspaceId,
      )
    )
      throw new Error(codes.workerAssignmentChanged);
    assertTeamRemovalSettled(database, lead, removed);

    if (workspaceChanged) {
      ensureTeamTables(database);
      if (input.template && definitionChanged)
        putTeamTemplate(database, workspaceId, input.template);
      putTeamBinding(database, workspaceId, {
        templateId: input.templateId,
        revision: workspace.revision + 1,
      });
    }
    if (!workspaceChanged && lead.tier === input.tier && !removed.length) return removed;
    if (template) lead.tier = input.tier;
    else {
      delete lead.tier;
      for (const lane of occupied) clearSeat(lane);
    }
    const removedIds = new Set(removed.map(({ id }) => id));
    lead.lanes = lead.lanes.filter(({ id }) => !removedIds.has(id));
    for (const lane of removed) addLeadRecord(lead, "close", lane.id, null, "removed");
    advanceTeamRevision(database, lead, revision, issueRevision);
    return removed;
  });
}

function peerPositions(template: ProjectAgentTeamTemplate, tier: number) {
  if (!template.tiers.some(({ workers }) => workers === tier)) return null;
  return teamPositions(template, tier);
}
