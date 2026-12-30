import {
  REMOTE_ERROR_CODES as codes,
  sessionProviderDeclaration,
  type ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";
import type { ProviderRolePurpose } from "../agents/project-agent-role-adapters";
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
import { captureLeadReadAuthority } from "./role-changes";
import { WorkerAdmissionBackoff } from "./worker-admission-backoff";
import { WorkerAdmissionCadence } from "./worker-admission-cadence";
import type { WorkerAdmissionDeadline } from "./worker-admission-clock";
import { sameWorker } from "./worker-reads";
import {
  canonicalWorkerWorkspaceIdentity,
  sameWorkerWorkspaceIdentity,
} from "./worker-workspace-identity";

type Sample = Awaited<ReturnType<typeof readWorkerState>> & {
  eligibility?: ProjectAgentWorkerEligibility;
  supervisionLive?: Record<string, unknown>;
};
type ReadRecovery = () => Promise<AntigravityRecoveryCheck>;
type RecoverySample = { result: AntigravityRecoveryCheck; read: ReadRecovery };

const readOnlyActions = { send: false, queue: false, stop: false, restart: false } as const;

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
  if (
    session &&
    (session.workspaceId !== lane.workspaceId || session.agent !== (lane.agent ?? "codex"))
  )
    return false;
  const registeredPath = lanes.workspacePath?.(lane.workspaceId);
  const nativeCwd =
    typeof live?.cwd === "string"
      ? live.cwd
      : typeof live?.workspace === "string"
        ? live.workspace
        : lanes.workerNativeCwd?.(lane.sessionId);
  if (registeredPath === undefined && nativeCwd === undefined) return true;
  return sameWorkerWorkspaceIdentity(
    canonicalWorkerWorkspaceIdentity({
      sessionId: lane.sessionId,
      workspaceId: lane.workspaceId,
      registeredPath,
      nativeCwd,
    }),
    canonicalWorkerWorkspaceIdentity({
      sessionId: lane.sessionId,
      workspaceId: session?.workspaceId ?? lane.workspaceId,
      registeredPath,
      nativeCwd,
    }),
  );
}

/** Shares passive AGY probes across overview and supervision. Commands always validate independently. */
export class WorkerAdmissionObservation {
  #cadence = new WorkerAdmissionCadence();
  #backoff = new WorkerAdmissionBackoff<Sample>(undefined, this.#cadence);
  #recoveryBlocks = new WorkerAdmissionBackoff<RecoverySample | undefined>(
    undefined,
    this.#cadence,
  );
  #recoverySummaries = new WeakMap<object, Promise<AntigravityRecoveryCheck | undefined>>();
  #stopWatch?: () => void;

  constructor(
    private readonly registry: LeadRegistry,
    private readonly lanes: LaneHost,
    private readonly networkRecovered: () => void,
  ) {}

  async #observe(
    lead: Lead,
    lane: Lane,
  ): Promise<{ value: Sample; retryAfter?: WorkerAdmissionDeadline }> {
    if (
      this.lanes.providerEnabled?.(lane.agent) === false ||
      !matchesAssignedWorkspace(this.lanes, lane)
    ) {
      this.forget(lead, lane);
      return { value: withdrawn };
    }
    this.#stopWatch ??= this.lanes.watchNetwork?.(() => {
      this.resetAfterNetworkRecovery();
      this.networkRecovered();
    });
    const local = this.#recoveryBlocks.observation(lead.sessionId, key(lead, lane));
    if (local?.failure) {
      const { retryAfter } = await this.#observeRecovery(lead, lane, local.failure.read);
      if (retryAfter !== undefined)
        return {
          value: {
            live: null,
            reason: codes.controlOutcomeUnconfirmed,
            eligibility: {
              executionSide: "agentkib",
              availability: { available: false, reason: codes.controlOutcomeUnconfirmed },
              actions: readOnlyActions,
            },
          },
          retryAfter,
        };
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
          const sample = await this.#withEligibility(lane, state, "observe");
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
      (sample) => typeof sample.live?.turnId === "string" && sample.live.stopEnabled === true,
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
    const { value, retryAfter } = await this.#observe(lead, lane);
    return { ...value, retryAfter };
  }

  async supervise(lead: Lead, lane: Lane, read: () => Promise<Sample["live"]>) {
    if (sessionProviderDeclaration(lane.agent)?.connection?.kind !== "acp") return read();
    const { value } = await this.#observe(lead, lane);
    return value.supervisionLive ?? value.live;
  }

  async #withEligibility(
    lane: Lane,
    sample: Awaited<ReturnType<typeof readWorkerState>>,
    purpose: ProviderRolePurpose = "dispatch",
  ) {
    const facts =
      this.lanes.projectAgentRole &&
      (await readWorkerRole(this.lanes, lane.sessionId, lane.agent, purpose, sample.live));
    return {
      ...sample,
      ...(facts && { eligibility: workerEligibility(lane.agent, facts, sample.live) }),
    };
  }

  async #observeRecovery(lead: Lead, lane: Lane, read: ReadRecovery) {
    const assignment = key(lead, lane);
    return this.#recoveryBlocks.observe(
      lead.sessionId,
      assignment,
      async () => {
        try {
          if (!this.#current(lead, lane)) return undefined;
          const result = await read();
          return this.#current(lead, lane) ? { result, read } : undefined;
        } catch {
          return this.#recoveryBlocks.observation(lead.sessionId, assignment)?.failure;
        }
      },
      (sample) =>
        sample?.result.status === "blocked" &&
        !["binding-unverified", "slot-startup-unverified"].includes(sample.result.blocker.reason)
          ? sample
          : undefined,
      undefined,
    );
  }

  async recoverySummary(lead: Lead, lane: Lane, check: ReadRecovery) {
    const assignment = key(lead, lane);
    const observation = this.#backoff.observation(lead.sessionId, assignment);
    if (!observation) {
      const { value, retryAfter } = await this.#observeRecovery(lead, lane, check);
      return { result: value?.result, retryAfter };
    }
    const previous = this.#recoverySummaries.get(observation);
    if (!previous) {
      const pending = Promise.resolve().then(check);
      this.#recoverySummaries.set(observation, pending);
      const result = await pending;
      return {
        result:
          this.#backoff.observation(lead.sessionId, assignment) === observation
            ? result
            : undefined,
      };
    }
    const result = await previous;
    return {
      result:
        this.#backoff.observation(lead.sessionId, assignment) === observation &&
        result?.status === "blocked"
          ? result
          : undefined,
    };
  }

  reset(leadId: string, laneId?: string) {
    for (const backoff of [this.#backoff, this.#recoveryBlocks]) {
      if (laneId === undefined) backoff.reset(leadId);
      else backoff.resetWhere(leadId, (assignment) => assignment.startsWith(laneKey(laneId)));
    }
  }

  forget(lead: Lead, lane: Lane) {
    this.#backoff.reset(lead.sessionId, key(lead, lane));
    this.#recoveryBlocks.reset(lead.sessionId, key(lead, lane));
  }

  watchNativeTurn(sessionId: string, attemptId: string): (() => void) | undefined {
    const owner = this.registry.observeWorkerAssignment(sessionId);
    if (!owner || !matchesAssignedWorkspace(this.lanes, owner.lane)) return;
    const assignment = key(owner.lead, owner.lane);
    const authorityCurrent = captureLeadReadAuthority(this.registry.dataDir, owner.lead.sessionId);
    return () => {
      if (!authorityCurrent()) return;
      const current = this.registry.observeLead(owner.lead.sessionId);
      const lane = current?.lanes.find((assigned) => sameWorker(assigned, owner.lane));
      if (
        current &&
        current.reason !== "authorization-changed" &&
        lane &&
        key(current, lane) === assignment &&
        this.lanes.providerEnabled?.(lane.agent) !== false &&
        matchesAssignedWorkspace(this.lanes, lane) &&
        this.lanes.workerTurnCurrent?.(sessionId, attemptId) === true
      ) {
        this.forget(current, lane);
      }
    };
  }

  resetAfterNetworkRecovery() {
    this.#backoff.clear();
    this.#recoveryBlocks.clear();
    this.#cadence.reset();
  }

  clear() {
    this.#stopWatch?.();
    this.resetAfterNetworkRecovery();
  }
}
