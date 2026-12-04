import { ANTIGRAVITY_ACP_DISABLED } from "../agents/antigravity/acp-enabled";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "../orchestration-service";
import { workerStatus } from "../orchestration-worker-state";
import { pendingReportCount } from "../report-delivery";
import { workerContinuation } from "./worker-continue";
import { workerNoticeView } from "./worker-notice";
import { clearRecoveredTeamCover } from "./team-template/runtime";
import { readTeamWorkspace } from "./team-template/store";
import { projectTeam, teamPosition, teamRole, type TeamObservation } from "./team-template/view";

type Live = Record<string, unknown> | null;

type OverviewSource = {
  matchesWorkspace(lane: Lane, live?: Live): boolean;
  enabledProvider(agent: Lane["agent"]): boolean;
  readState(id: string): Promise<{ live: Live; reason?: string }>;
  eligibility(lane: Lane, live: Live): Promise<unknown>;
  settings(lane: Lane, live: Live): Promise<unknown>;
  recovering(lead: Lead): boolean;
  scope(lead: Lead, workspaceId?: string): unknown;
  teamObservation(lane: Lane, live: Live): TeamObservation;
  reviews(lead: Lead, workers: ReadonlySet<string>): object;
};

export async function leadOverview(
  registry: LeadRegistry,
  lanes: LaneHost,
  enabled: boolean,
  source: OverviewSource,
  sessionId: string,
  workspaceId?: string,
  authorizedWorkspaceIds?: readonly string[],
): Promise<Record<string, unknown> | null> {
  const lead = registry.get(sessionId);
  if (!lead) return null;
  const authorized = authorizedWorkspaceIds && new Set(authorizedWorkspaceIds);
  const resolveWorkspace = () => lanes.session(sessionId)?.workspaceId ?? workspaceId;
  const canReadLead = () => {
    if (!authorized) return true;
    const current = resolveWorkspace();
    return !!current && authorized.has(current) && (!workspaceId || authorized.has(workspaceId));
  };
  if (!canReadLead()) return null;
  const candidates = authorized
    ? lead.lanes.filter((lane) => authorized.has(lane.workspaceId) && source.matchesWorkspace(lane))
    : lead.lanes;
  const rows = await Promise.all(
    candidates.map(async (lane) => {
      const { live, reason: stateReason } =
        enabled && source.enabledProvider(lane.agent)
          ? await source.readState(lane.sessionId)
          : { live: null, reason: undefined };
      if (authorized && !source.matchesWorkspace(lane, live)) return;
      return {
        lane,
        live,
        view: {
          name: lane.name,
          sessionId: lane.sessionId,
          status: workerStatus(live, "panel"),
          ...(stateReason ? { stateReason } : {}),
          // Whether a turn runs that the person can stop from the panel.
          stopEnabled: typeof live?.turnId === "string" && live.stopEnabled === true,
          ...(enabled &&
            lanes.projectAgentRole && {
              eligibility: await source.eligibility(lane, live),
            }),
          ...(enabled &&
            lanes.personSend && {
              continuation: await workerContinuation(registry, lanes, lead, lane, live).catch(
                () => null,
              ),
            }),
          title: lane.title,
          lastReportAt: lane.lastReport?.at ?? null,
          settings: await source.settings(lane, live),
        },
      };
    }),
  );
  const observations = new Map(
    rows.flatMap((row) =>
      row ? [[row.lane.id, source.teamObservation(row.lane, row.live)] as const] : [],
    ),
  );
  clearRecoveredTeamCover(registry, lead, observations);
  const current =
    authorized || lead.lanes.some((lane) => lane.temporaryTeamCover !== undefined)
      ? registry.get(sessionId)
      : lead;
  if (!current || current.createdAt !== lead.createdAt || !canReadLead()) return null;
  const workspace = resolveWorkspace();
  const template = workspace ? readTeamWorkspace(registry.dataDir, workspace) : undefined;
  const currentLanes = new Map(current.lanes.map((lane) => [lane.id, lane]));
  const visibleIds = new Set<string>();
  const visible = rows.flatMap((row) => {
    const lane = row && currentLanes.get(row.lane.id);
    if (!row || !lane || (authorized && !source.matchesWorkspace(lane, row.live))) return [];
    visibleIds.add(lane.id);
    const position = template && teamPosition(template, current, lane.positionId);
    const role = template ? teamRole(template, current, lane) : lane.role;
    return [
      {
        lane,
        view: {
          ...row.view,
          ...(current.paused && row.view.continuation && { continuation: null }),
          ...(role && { role }),
          ...(position && { positionId: position.positionId, roleId: position.roleId }),
        },
      },
    ];
  });
  return {
    sessionId,
    // Keep dormant assignments accessible for removal from the project panel.
    paused: !enabled || current.paused,
    reason: enabled ? current.reason : ANTIGRAVITY_ACP_DISABLED,
    ...(enabled && source.recovering(current) ? { recovering: true } : {}),
    scope: authorized
      ? source.scope({ ...current, lanes: visible.map(({ lane }) => lane) }, resolveWorkspace())
      : source.scope(current, workspaceId),
    autoTurns: current.autoTurns,
    ...(current.autoTurnWarning && { autoTurnWarning: current.autoTurnWarning }),
    ...workerNoticeView(current.notice),
    ...(template && {
      team: projectTeam(template, current, observations, authorized ? visibleIds : undefined),
    }),
    pendingReports: pendingReportCount(current, authorized ? visibleIds : undefined),
    workers: visible.map(({ view }) => view),
    ...(enabled && source.reviews(current, visibleIds)),
    roleChanges: current.records.flatMap(({ laneId, roleChange }) =>
      roleChange && (!authorized || (laneId && visibleIds.has(laneId))) ? [roleChange] : [],
    ),
  };
}
