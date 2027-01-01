import { createHash } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
  parseProjectAgentResumeGuard,
} from "@agentkib/runtime-protocol";
import {
  PROJECT_AGENT_LOCAL_OWNER,
  authorizedLeadWorkspaces,
  leadResumeAuthority,
  projectAgentId,
  type ProjectAgentRequestScope,
} from "../orchestration-request";
import { withManagedLedgerReader } from "../managed-ledger";
import { isObject } from "../orchestration-worker-state";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { OrchestrationService } from "../orchestration-service";
import type { LaneHost } from "./lane-host";
import { resolvedLeadDeletions } from "./deleted-leads";
import type { WorkerAdmissionObservation } from "./worker-admission-observation";
import {
  projectAgentOverviewResponse,
  withWorkerAdmissionClock,
  workerAdmissionDeadline,
} from "./worker-admission-clock";
import { sameWorker, workerReadLaneMatches } from "./worker-reads";

/** Only the trusted desktop bridge can request recovery evidence. */
export async function recheckLocalWorker(
  host: RecoveryHost,
  scope: ProjectAgentRequestScope,
  worker: unknown,
) {
  if (scope.deviceId !== PROJECT_AGENT_LOCAL_OWNER)
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  const sessionId = projectAgentId(worker);
  const lead = host.registry.observeLead(scope.sessionId);
  const lane = lead?.lanes.find((item) => item.sessionId === sessionId);
  if (!lead || !lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  const assigned = activeRecoveryAssignment(host, lead, lane);
  if (!assigned()) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  const provider = host.lanes.workerRecovery?.[lane.agent ?? "codex"];
  if (!provider) return { status: "unsupported" } as const;
  host.workerAdmission?.forget(lead, lane);
  const result = await provider(sessionId, lane.workspaceId, assigned, {
    assignment: { leadId: lead.sessionId, laneId: lane.id },
    receiptDeviceId: scope.deviceId,
  });
  if (!assigned()) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  return result;
}

type RecoveryHost = {
  registry: LeadRegistry;
  lanes: LaneHost;
  workerAdmission?: WorkerAdmissionObservation;
};

function readRecoveryLead(host: RecoveryHost, expected: Lead, expectPausedTakeover = false) {
  try {
    return withManagedLedgerReader(
      host.registry.dataDir,
      (db) => {
        const current = host.registry.observeLead(expected.sessionId, db);
        if (
          current?.createdAt !== expected.createdAt ||
          current.deviceId !== expected.deviceId ||
          (expectPausedTakeover
            ? !current.paused || current.reason !== "authorization-changed"
            : current.reason === "authorization-changed") ||
          resolvedLeadDeletions(db, [expected]).has(expected.sessionId)
        )
          return null;
        return current;
      },
      "no-wait",
    );
  } catch {
    return null;
  }
}

function activeRecoveryAssignment(host: RecoveryHost, lead: Lead, lane: Lane) {
  return () => {
    const current = readRecoveryLead(host, lead);
    return !!current && workerReadLaneMatches(host.lanes, current, lane);
  };
}

function recoveryScope(boot: string, lead: Lead, lane: Lane) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        boot,
        lead.sessionId,
        lead.createdAt,
        lead.deviceId,
        lane.id,
        lane.createdAt,
        lane.workspaceId,
        lane.agent,
      ]),
    )
    .digest("hex");
}

type Overview = Record<string, unknown> | null;

export async function readProjectAgentOverview(
  host: RecoveryHost &
    Pick<OrchestrationService, "leadEligibility" | "overview" | "observeResumeGuard">,
  scope: ProjectAgentRequestScope,
  workspaceId: string | undefined,
  params: Record<string, unknown>,
) {
  const statusRequest = params.operation === "lead-status";
  const eligibility = await host.leadEligibility(scope.sessionId, workspaceId);
  const workspaces =
    statusRequest || params.operation === "lead-resume"
      ? authorizedLeadWorkspaces(params)
      : scope.assignmentWorkspaces;
  const resumeAuthority =
    statusRequest || params.operation === "lead-pause"
      ? leadResumeAuthority(params, scope, workspaces)
      : undefined;
  const overview = () => host.overview(scope.sessionId, workspaceId, workspaces, resumeAuthority);
  const lead = statusRequest
    ? await projectLocalWorkerRecovery(host, scope, overview)
    : await overview();
  // Desktop recovery probes can await after the overview. The resulting guard can only be
  // confirmed, since a new guard would describe a pause the returned overview never observed.
  if (
    lead?.resumeGuard &&
    resumeAuthority &&
    statusRequest &&
    scope.deviceId === PROJECT_AGENT_LOCAL_OWNER
  ) {
    const observed = parseProjectAgentResumeGuard(lead.resumeGuard);
    const current = host.observeResumeGuard(scope.sessionId, resumeAuthority);
    const shown = Array.isArray(lead.workers)
      ? lead.workers.map((worker: unknown) => (isObject(worker) ? worker.sessionId : null)).sort()
      : null;
    if (
      !observed ||
      !current?.guard ||
      current.guard.pauseId !== observed.pauseId ||
      current.guard.context !== observed.context ||
      JSON.stringify(shown) !==
        JSON.stringify(current.lead?.lanes.map((lane) => lane.sessionId).sort())
    )
      delete lead.resumeGuard;
  }
  return {
    ...projectAgentOverviewResponse(lead, eligibility),
    ...(statusRequest && {
      resumeGuardVersion: REMOTE_FEATURE_VERSIONS.projectAgentResumeGuardVersion,
    }),
  };
}

/** The local card keeps passive recovery evidence tied to the assignment it read with. */
export async function projectLocalWorkerRecovery(
  host: RecoveryHost,
  scope: ProjectAgentRequestScope,
  input: Overview | (() => Promise<Overview>),
): Promise<Overview> {
  const readOverview = () => (typeof input === "function" ? input() : input);
  if (scope.deviceId !== PROJECT_AGENT_LOCAL_OWNER || !host.lanes.workerRecovery)
    return readOverview();
  const lead = host.registry.observeLead(scope.sessionId);
  if (!lead?.lanes.some((lane) => host.lanes.workerRecovery?.[lane.agent ?? "codex"]))
    return readOverview();
  // A fresh local read can show the paused card for explicit takeover without
  // letting an earlier read publish evidence from the revoked assignment.
  const pausedTakeover = lead.paused && lead.reason === "authorization-changed";
  const readCurrent = () => readRecoveryLead(host, lead, pausedTakeover);
  if (!readCurrent()) return null;
  const overview = await readOverview();
  if (!Array.isArray(overview?.workers)) return overview;
  const results = await Promise.all(
    (overview.workers as unknown[]).map(async (row) => {
      const lane = isObject(row)
        ? lead.lanes.find((entry) => entry.sessionId === row.sessionId)
        : undefined;
      if (
        pausedTakeover ||
        !lane ||
        !isObject(row) ||
        !["idle", "unavailable", "unsupported", "outcome-unknown"].includes(String(row.status))
      )
        return { row, lane };
      const check = host.lanes.workerRecovery?.[lane.agent ?? "codex"];
      const assigned = activeRecoveryAssignment(host, lead, lane);
      if (!check || !assigned()) return { row, lane };
      // A blocked summary is scoped to the passive sample. The explicit action reads afresh.
      const inspect = () =>
        check(lane.sessionId, lane.workspaceId, assigned, {
          summary: true,
          assignment: { leadId: lead.sessionId, laneId: lane.id },
          receiptDeviceId: scope.deviceId,
        });
      try {
        const retrying = workerAdmissionDeadline in row || typeof row.admissionRetryAt === "number";
        const { result, retryAfter } = host.workerAdmission
          ? await host.workerAdmission.recoverySummary(lead, lane, inspect)
          : { result: await inspect(), retryAfter: undefined };
        if (!result) return { row, lane, retrying };
        if (
          row.status === "idle" &&
          ((result.status === "verified" && result.attachment === "resident") ||
            (result.status === "blocked" && result.blocker.reason === "binding-unverified"))
        )
          return { row, lane };
        return { row, lane, result, retryAfter };
      } catch {
        return { row, lane };
      }
    }),
  );
  const current = readCurrent();
  if (!current) return null;
  const workers = results.flatMap(({ row, lane, result, retrying, retryAfter }) => {
    if (!lane || !current.lanes.some((worker) => sameWorker(worker, lane))) return [];
    // Disabled providers keep their registered row and removal action.
    if (!workerReadLaneMatches(host.lanes, current, lane) || !isObject(row)) return [row];
    const recheck = {
      recoveryRecheck: true,
      recoveryScope: recoveryScope(host.registry.bootId, lead, lane),
    };
    if (!result) return [retrying ? { ...row, ...recheck } : row];
    const blocked =
      row.status === "idle" &&
      result.status === "blocked" &&
      result.blocker.reason !== "slot-startup-unverified";
    const eligibility = row.eligibility;
    return [
      {
        ...row,
        ...(blocked && {
          status: "unavailable",
          stateReason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
          ...(isObject(eligibility) && {
            eligibility: {
              ...eligibility,
              availability: {
                available: false,
                reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
              },
              actions: { send: false, restart: false },
            },
          }),
        }),
        ...recheck,
        ...(retryAfter !== undefined && { [workerAdmissionDeadline]: retryAfter }),
        recoveryEvidence: result,
      },
    ];
  });
  return withWorkerAdmissionClock({ ...overview, workers });
}
