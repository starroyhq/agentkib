import {
  REMOTE_ERROR_CODES as codes,
  sessionProviderDeclaration,
  type ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import {
  readWorkerState,
  traceWorkerFailure,
  workerToolReason,
} from "../orchestration-tool-results";
import {
  ACCESS_REASONS,
  offlineState,
  workerReason,
  workerStatus,
} from "../orchestration-worker-state";
import { readWorkerRole, workerEligibility } from "../project-agent-eligibility";
import type { AntigravityRecoveryCheck } from "../sessions/antigravity-recovery-evidence";
import type { LaneHost } from "./lane-host";
import { WorkerAdmissionBackoff } from "./worker-admission-backoff";
import { sameWorker } from "./worker-reads";

type Sample = Awaited<ReturnType<typeof readWorkerState>> & {
  eligibility?: ProjectAgentWorkerEligibility;
  supervisionLive?: Record<string, unknown>;
};

const withdrawn = { live: null, reason: codes.workerStateUnavailable };
const laneKey = (laneId: string) => JSON.stringify(laneId) + ":";
const key = (lead: Lead, lane: Lane) =>
  laneKey(lane.id) +
  JSON.stringify([
    lead.createdAt,
    lead.deviceId,
    lane.createdAt,
    lane.sessionId,
    lane.workspaceId,
    lane.agent,
  ]);

export function matchesAssignedWorkspace(
  lanes: LaneHost,
  lane: Lane,
  live?: Record<string, unknown> | null,
) {
  if (typeof live?.workspaceId === "string" && live.workspaceId !== lane.workspaceId) return false;
  const session = lanes.session(lane.sessionId);
  return (
    !session ||
    (session.workspaceId === lane.workspaceId && session.agent === (lane.agent ?? "codex"))
  );
}

/** Shares passive AGY probes across overview and supervision. Commands always validate independently. */
export class WorkerAdmissionObservation {
  #backoff = new WorkerAdmissionBackoff<Sample>();
  #recoverySummaries = new WeakMap<object, Promise<AntigravityRecoveryCheck | undefined>>();

  constructor(
    private readonly registry: LeadRegistry,
    private readonly lanes: LaneHost,
  ) {}

  async #observe(lead: Lead, lane: Lane): Promise<{ value: Sample; retryAt?: number }> {
    if (
      this.lanes.providerEnabled?.(lane.agent) === false ||
      !matchesAssignedWorkspace(this.lanes, lane)
    ) {
      this.forget(lead, lane);
      return { value: withdrawn };
    }
    return this.#backoff.observe(
      lead.sessionId,
      key(lead, lane),
      async () => {
        const started = performance.now();
        try {
          const state = await readWorkerState(this.lanes, lane.sessionId, "supervision");
          if (!this.#current(lead, lane) || !matchesAssignedWorkspace(this.lanes, lane, state.live))
            return withdrawn;
          const sample = await this.#withEligibility(lane, state);
          return this.#current(lead, lane) &&
            matchesAssignedWorkspace(this.lanes, lane, sample.live)
            ? sample
            : withdrawn;
        } catch {
          traceWorkerFailure("worker-live-read", started, codes.workerProbeFailed);
          return withdrawn;
        }
      },
      (sample) => {
        const status = workerStatus(sample.live);
        const blocked = sample.eligibility?.availability;
        if (
          typeof sample.live?.turnId === "string" ||
          (!["unavailable", "unsupported", "disconnected", "outcome-unknown"].includes(status) &&
            blocked?.available !== false)
        )
          return undefined;
        const reason =
          sample.reason ??
          (blocked?.available === false ? blocked.reason : workerReason(sample.live));
        // Keep diagnostic facts for supervision without replaying a live action snapshot.
        const supervisionLive =
          sample.live && offlineState(sample.live)
            ? {
                status: sample.live.status,
                reason: sample.live.reason,
                executionMode: sample.live.executionMode,
              }
            : sample.reason && ACCESS_REASONS.has(sample.reason)
              ? { status: "unavailable", reason: sample.reason }
              : undefined;
        return {
          live: null,
          reason: workerToolReason(reason) ?? codes.workerStateUnavailable,
          supervisionLive,
          ...(blocked?.available === false &&
            sample.eligibility && {
              eligibility: {
                ...sample.eligibility,
                actions: Object.fromEntries(
                  Object.entries(sample.eligibility.actions).filter(
                    ([, enabled]) => enabled === false,
                  ),
                ),
              },
            }),
        };
      },
      withdrawn,
    );
  }

  #current(lead: Lead, lane: Lane): boolean {
    const current = this.registry.observeLead(lead.sessionId);
    return (
      current?.createdAt === lead.createdAt &&
      current.deviceId === lead.deviceId &&
      current.lanes.some((assigned) => sameWorker(assigned, lane))
    );
  }

  async overview(lead: Lead, lane: Lane, authorized: boolean) {
    if (sessionProviderDeclaration(lane.agent)?.connection?.kind !== "acp") {
      const sample = await readWorkerState(this.lanes, lane.sessionId);
      return authorized && !matchesAssignedWorkspace(this.lanes, lane, sample.live)
        ? sample
        : this.#withEligibility(lane, sample);
    }
    const { value, retryAt } = await this.#observe(lead, lane);
    return { ...value, retryAt };
  }

  async supervise(lead: Lead, lane: Lane, read: () => Promise<Sample["live"]>) {
    if (sessionProviderDeclaration(lane.agent)?.connection?.kind !== "acp") return read();
    const { value } = await this.#observe(lead, lane);
    return value.supervisionLive ?? value.live;
  }

  async #withEligibility(lane: Lane, sample: Awaited<ReturnType<typeof readWorkerState>>) {
    const facts =
      this.lanes.projectAgentRole &&
      (await readWorkerRole(this.lanes, lane.sessionId, lane.agent, "dispatch", sample.live));
    return {
      ...sample,
      ...(facts && { eligibility: workerEligibility(lane.agent, facts, sample.live) }),
    };
  }

  async recoverySummary(lead: Lead, lane: Lane, check: () => Promise<AntigravityRecoveryCheck>) {
    const assignment = key(lead, lane);
    const observation = this.#backoff.observation(lead.sessionId, assignment);
    if (!observation) return;
    const previous = this.#recoverySummaries.get(observation);
    if (!previous) {
      const pending = Promise.resolve().then(check);
      this.#recoverySummaries.set(observation, pending);
      const result = await pending;
      return this.#backoff.observation(lead.sessionId, assignment) === observation
        ? result
        : undefined;
    }
    const result = await previous;
    return this.#backoff.observation(lead.sessionId, assignment) === observation &&
      result?.status === "blocked"
      ? result
      : undefined;
  }

  reset(leadId: string, laneId?: string) {
    if (laneId === undefined) this.#backoff.reset(leadId);
    else this.#backoff.resetWhere(leadId, (assignment) => assignment.startsWith(laneKey(laneId)));
  }

  forget(lead: Lead, lane: Lane) {
    this.#backoff.reset(lead.sessionId, key(lead, lane));
  }

  clear() {
    this.#backoff.clear();
  }
}
