import type { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES as codes,
  type ProjectAgentTeamPositionAssignment,
  type ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "../../orchestration-registry";
import { teamWorkspace } from "./store";

export type TeamRevisionIssuer = (database: DatabaseSync, current: number) => number;
export type TeamAssignment = {
  selection: ProjectAgentTeamPositionAssignment;
  issueRevision: TeamRevisionIssuer;
  assertCurrent(): void;
};

export function assertTeamRevisions(
  lead: Lead,
  revision: number,
  expected: { expectedRevision: number; expectedTeamRevision: number },
): number {
  const current = lead.teamRevision;
  // Zero is a display fallback for old rows. It is never a write credential.
  if (
    current === undefined ||
    !Number.isSafeInteger(current) ||
    current <= 0 ||
    current !== expected.expectedTeamRevision ||
    revision !== expected.expectedRevision
  )
    throw new Error(codes.workerAssignmentChanged);
  return current;
}

export function advanceTeamRevision(
  database: DatabaseSync,
  lead: Lead,
  current: number,
  issueRevision: TeamRevisionIssuer,
) {
  const next = issueRevision(database, current);
  if (!Number.isSafeInteger(next) || next <= current) throw new Error(codes.operationUnavailable);
  lead.teamRevision = next;
}

export function teamPositions(template: ProjectAgentTeamTemplate, tier: number | undefined) {
  const active = template.tiers.find(({ workers }) => workers === tier);
  if (!active) throw new Error(codes.workerAssignmentChanged);
  const byId = new Map(template.positions.map((position) => [position.positionId, position]));
  return new Map(active.positions.map((id) => [id, byId.get(id)!]));
}

export function assignTeamPosition(
  database: DatabaseSync,
  lead: Lead,
  unsupportedLanes: readonly unknown[],
  workspaceId: string,
  { selection, issueRevision }: TeamAssignment,
  worker: { id: string; workspaceId: string; agent: Lane["agent"] },
  makeLane: () => Lane,
): Lane[] {
  const workspace = teamWorkspace(database, workspaceId);
  const revision = assertTeamRevisions(lead, workspace.revision, selection);
  // Occupied positions only support explicit removal. Transfer of queued work is a P37 operation.
  if (selection.replaceSessionId || unsupportedLanes.length || !workspace.template)
    throw new Error(codes.operationUnavailable);
  const seat = teamPositions(workspace.template, lead.tier).get(selection.positionId);
  if (!seat || lead.lanes.some(({ positionId }) => positionId === selection.positionId))
    throw new Error(codes.workerAssignmentChanged);

  const current = lead.lanes.find(({ sessionId }) => sessionId === worker.id);
  if (
    current &&
    (current.positionId !== undefined ||
      current.workspaceId !== worker.workspaceId ||
      (current.agent ?? "codex") !== worker.agent)
  )
    throw new Error(codes.workerAssignmentChanged);
  const lane = current ?? makeLane();
  lane.positionId = seat.positionId;
  lane.roleId = seat.roleId;
  delete lane.roleDelivery;
  delete lane.temporaryTeamCover;
  advanceTeamRevision(database, lead, revision, issueRevision);
  return current ? [] : [lane];
}
