import type {
  ProjectAgentResumeGuard,
  ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";
import { ANTIGRAVITY_ACP_DISABLED } from "../agents/antigravity/acp-enabled";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "../orchestration-service";
import { workerStatus } from "../orchestration-worker-state";
import { pendingReportCount } from "../report-delivery";
import type { LeadReportWait } from "./lead-report-wait";
import { leadResumeMembership, leadScopePolicy, type LeadScope } from "./lead-scope";
import {
  withWorkerAdmissionClock,
  workerAdmissionDeadline,
  type WorkerAdmissionDeadline,
} from "./worker-admission-clock";
import { workerContinuation } from "./worker-continue";
import { hasUnknownWorkerCommand } from "./worker-unknown-preservation";
import { workerNoticeView } from "./worker-notice";
import { sameWorker } from "./worker-reads";
import type { LeadResumeGuards } from "./lead-resume-guard";

type Live = Record<string, unknown> | null;

export function observedOverviewGuard(
  initial: ProjectAgentResumeGuard | undefined,
  current: ProjectAgentResumeGuard | undefined,
  complete: boolean,
) {
  if (
    complete &&
    initial &&
    current &&
    initial.version === current.version &&
    initial.pauseId === current.pauseId &&
    initial.context === current.context
  )
    return current;
}

type OverviewSource = {
  matchesWorkspace(lane: Lane, live?: Live): boolean;
  enabledProvider(agent: Lane["agent"]): boolean;
  readState(
    lead: Lead,
    lane: Lane,
  ): Promise<{
    live: Live;
    reason?: string;
    eligibility?: ProjectAgentWorkerEligibility;
    retryAfter?: WorkerAdmissionDeadline;
  }>;
  settings(lane: Lane, live: Live): Promise<unknown>;
  leadLimitNeedsUser(sessionId: string): boolean;
  reportWait(lead: Lead, visibleLaneIds?: ReadonlySet<string>): LeadReportWait | undefined;
  scope(lead: Lead, workspaceId?: string): LeadScope;
  reviews(lead: Lead, workers: ReadonlySet<string>): object;
  resumeObservation?: () => ReturnType<LeadResumeGuards["observe"]>;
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
  const initial = enabled ? source.resumeObservation?.() : undefined;
  const lead = initial ? initial.lead : registry.observeLead(sessionId);
  if (!lead) return null;
  const initialMembership = leadResumeMembership(lead.lanes);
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
      const {
        live,
        reason: stateReason,
        eligibility,
        retryAfter,
      } = enabled && source.enabledProvider(lane.agent)
        ? await source.readState(lead, lane)
        : { live: null };
      if (authorized && !source.matchesWorkspace(lane, live)) return;
      const stopEnabled =
        eligibility &&
        !eligibility.availability.available &&
        eligibility.availability.reason === ANTIGRAVITY_ACP_DISABLED
          ? eligibility.actions.stop === true
          : typeof live?.turnId === "string" && live.stopEnabled === true;
      return {
        lane,
        live,
        view: {
          name: lane.name,
          sessionId: lane.sessionId,
          status: workerStatus(live, "panel"),
          ...(stateReason ? { stateReason } : {}),
          ...(retryAfter !== undefined && { [workerAdmissionDeadline]: retryAfter }),
          // Whether a turn runs that the person can stop from the panel.
          stopEnabled,
          ...(eligibility && { eligibility }),
          ...(enabled &&
            lanes.personSend && {
              continuation: hasUnknownWorkerCommand(registry.dataDir, lane.sessionId, lane.id)
                ? null
                : await workerContinuation(registry, lanes, lead, lane, live).catch(() => null),
            }),
          title: lane.title,
          lastReportAt: lane.lastReport?.at ?? null,
          settings: await source.settings(lane, live),
        },
      };
    }),
  );
  const observation = enabled ? source.resumeObservation?.() : undefined;
  const current = observation ? observation.lead : registry.observeLead(sessionId);
  if (
    !current ||
    current.createdAt !== lead.createdAt ||
    current.deviceId !== lead.deviceId ||
    !canReadLead()
  )
    return null;
  const currentLanes = new Map(current.lanes.map((lane) => [lane.id, lane]));
  const visibleIds = new Set<string>();
  const visible = rows.flatMap((row) => {
    const lane = row && currentLanes.get(row.lane.id);
    if (
      !row ||
      !lane ||
      !sameWorker(lane, row.lane) ||
      (authorized && !source.matchesWorkspace(lane, row.live))
    )
      return [];
    visibleIds.add(lane.id);
    return [
      {
        lane,
        view: {
          ...row.view,
          ...(current.paused && row.view.continuation && { continuation: null }),
          ...(lane.role && { role: lane.role }),
        },
      },
    ];
  });
  const displayedLanes = visible.map(({ lane }) => lane);
  const scope = source.scope(
    authorized ? { ...current, lanes: displayedLanes } : current,
    resolveWorkspace(),
  );
  const currentMembership = leadResumeMembership(current.lanes);
  // An asynchronous overview can present fewer Workers than the final Lead holds.
  // Only a complete, unchanged presentation may carry the final snapshot's guard.
  const guard = observedOverviewGuard(
    initial?.guard,
    observation?.guard,
    !!observation?.scope &&
      observation.affiliation === initial?.affiliation &&
      currentMembership !== undefined &&
      currentMembership === initialMembership &&
      currentMembership === leadResumeMembership(displayedLanes) &&
      JSON.stringify(leadScopePolicy(scope)) === JSON.stringify(leadScopePolicy(observation.scope)),
  );
  const reportWait = enabled && source.reportWait(current, authorized ? visibleIds : undefined);
  return withWorkerAdmissionClock({
    sessionId,
    ...(guard && { resumeGuard: guard }),
    ...(enabled &&
      current.paused &&
      lanes.terminalReportPause && {
        terminalReportPause: lanes.terminalReportPause(sessionId),
      }),
    ...(reportWait && { reportWait: { count: reportWait.count, since: reportWait.since } }),
    // Keep dormant assignments accessible for removal from the project panel.
    paused: !enabled || current.paused,
    reason: enabled ? current.reason : ANTIGRAVITY_ACP_DISABLED,
    ...(enabled &&
      current.paused &&
      current.reason === "usage-limit" &&
      !source.leadLimitNeedsUser(current.sessionId) && { recovering: true }),
    scope,
    autoTurns: current.autoTurns,
    ...(current.autoTurnWarning && { autoTurnWarning: current.autoTurnWarning }),
    ...workerNoticeView(current.notice),
    pendingReports: pendingReportCount(current, authorized ? visibleIds : undefined),
    workers: visible.map(({ view }) => view),
    ...(enabled && source.reviews(current, visibleIds)),
    roleChanges: current.records.flatMap(({ laneId, roleChange }) =>
      roleChange && (!authorized || (laneId && visibleIds.has(laneId))) ? [roleChange] : [],
    ),
  });
}
