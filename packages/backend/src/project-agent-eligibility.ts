import type { LaneHost } from "./orchestration-service";
import type { LaneAgent } from "./orchestration-registry";
import { WORKER_CAPABILITIES } from "./orchestration-report-content";
import {
  REMOTE_ERROR_CODES as codes,
  sessionProviderDeclaration,
  type ProjectAgentLeadEligibility,
  type ProjectAgentRoleAvailability,
  type ProjectAgentRoleReason,
  type ProjectAgentWorkerAction,
  type ProjectAgentWorkerEligibility,
} from "@agentkib/runtime-protocol";
import type { ProviderRoleFacts, ProviderRolePurpose } from "./agents/project-agent-role-adapters";

export function roleAvailability(reason?: ProjectAgentRoleReason): ProjectAgentRoleAvailability {
  return reason ? { available: false, reason } : { available: true };
}

export function leadEligibility(facts: ProviderRoleFacts): ProjectAgentLeadEligibility {
  return {
    executionSide: facts.executionSide,
    availability: roleAvailability(facts.reason),
    toolsReady: facts.toolsReady ?? null,
  };
}

export function workerEligibility(
  agent: string | undefined,
  facts: ProviderRoleFacts,
  live?: Record<string, unknown> | null,
): ProjectAgentWorkerEligibility {
  const { executionSide } = facts;
  const requiresLiveProbe = sessionProviderDeclaration(agent)?.connection?.kind === "acp";
  const reason =
    facts.reason ??
    (requiresLiveProbe && live === undefined && !facts.liveProbeVerified
      ? codes.workerProbeFailed
      : undefined);
  const supported = sessionProviderDeclaration(agent)?.projectAgentWorkerActions ?? [];
  const actions: ProjectAgentWorkerEligibility["actions"] = {};
  const enabled: Record<ProjectAgentWorkerAction, boolean> = {
    send: live?.sendEnabled === true || live?.ownerWaitAvailable === true,
    queue: live?.queueEnabled === true || live?.ownerWaitAvailable === true,
    steer: live?.steerEnabled === true,
    stop: live?.stopEnabled === true && typeof live.turnId === "string",
    restart:
      executionSide === "agentkib" &&
      live !== null &&
      live !== undefined &&
      !["unsupported", "disconnected", "outcome-unknown"].includes(String(live.status)),
  };
  for (const operation of supported)
    actions[operation] = reason
      ? operation === "stop" && facts.canStopCurrentTurn === true && enabled.stop
      : live
        ? enabled[operation]
        : null;
  return { executionSide, actions, availability: roleAvailability(reason) };
}

export function boundRoleProbe(read: Promise<ProviderRoleFacts>): Promise<ProviderRoleFacts> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const failed = { reason: codes.workerProbeFailed, executionSide: null };
  return Promise.race([
    read.catch(() => failed),
    new Promise<ProviderRoleFacts>((resolve) => {
      timeout = setTimeout(() => resolve(failed), 3_000);
    }),
  ]).finally(() => clearTimeout(timeout));
}

export function externalWorker(live: Record<string, unknown> | null): boolean {
  return (
    live?.executionLocation === "external" ||
    live?.executionLocation === "terminal" ||
    live?.executionMode === "claude-follower" ||
    live?.executionMode === "codex-follower"
  );
}

export async function readWorkerRole(
  lanes: Pick<LaneHost, "projectAgentRole" | "managed">,
  id: string,
  agent: LaneAgent | undefined,
  purpose: ProviderRolePurpose,
  live?: Record<string, unknown> | null,
): Promise<ProviderRoleFacts> {
  const read = lanes.projectAgentRole?.(id, "worker", live, purpose);
  return read
    ? boundRoleProbe(read)
    : boundRoleProbe(
        (WORKER_CAPABILITIES[agent ?? "codex"].requiresReachability
          ? (lanes.managed?.(id) ?? Promise.resolve(false))
          : Promise.resolve(true)
        ).then((managed) => ({
          executionSide: externalWorker(live ?? null) ? "external" : null,
          reason: managed ? undefined : codes.workerNotControllable,
        })),
      );
}

export async function readWorkerEligibility(
  lanes: Pick<LaneHost, "projectAgentRole" | "managed">,
  id: string,
  agent: LaneAgent | undefined,
  purpose: ProviderRolePurpose,
  live?: Record<string, unknown> | null,
): Promise<ProjectAgentWorkerEligibility> {
  return workerEligibility(agent, await readWorkerRole(lanes, id, agent, purpose, live), live);
}
