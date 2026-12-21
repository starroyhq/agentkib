import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  PROJECT_AGENT_LOCAL_OWNER,
  projectAgentId,
  type ProjectAgentRequestScope,
} from "../orchestration-request";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "./lane-host";
import { workerReadAssignment } from "./worker-reads";

const MAX_PARALLEL = 2;
const BACKOFF = [2_000, 15_000, 60_000];

type Context = {
  registry: LeadRegistry;
  lanes: LaneHost;
  closed(): boolean;
  enabledLead(id: string): boolean;
  restarting(id: string): boolean;
  inAssignedWorkspace(lane: Lane): boolean;
};

/** Keep maintenance separate from the worker tools and their read-only projections. */
export class ColdWorkerRecovery {
  #retry = new Map<string, { attempts: number; at: number }>();
  #pending = new Set<string>();

  async run(context: Context, leads: Lead[], now: number): Promise<void> {
    const recovery = context.lanes.workerRecovery;
    if (!recovery) return;
    const enabled = (lead: Lead, lane: Lane) =>
      !context.closed() &&
      !lead.paused &&
      recovery[lane.agent ?? "codex"] !== undefined &&
      context.enabledLead(lead.sessionId) &&
      !context.restarting(lane.sessionId) &&
      context.inAssignedWorkspace(lane);
    const assignments = leads.flatMap((lead) =>
      lead.lanes.filter((lane) => enabled(lead, lane)).map((lane) => ({ lead, lane })),
    );
    const ids = new Set(assignments.map(({ lane }) => lane.id));
    for (const id of this.#retry.keys()) if (!ids.has(id)) this.#retry.delete(id);
    const attempts: Promise<void>[] = [];
    for (const { lead, lane } of assignments) {
      if (this.#pending.size >= MAX_PARALLEL) break;
      const recover = recovery[lane.agent ?? "codex"]!;
      const state = this.#retry.get(lane.id);
      if (this.#pending.has(lane.id) || (state && state.at > now)) continue;
      const assigned = () => {
        if (!enabled(lead, lane)) return false;
        const current = workerReadAssignment(context, lead, lane);
        return !!current && !current.paused;
      };
      this.#pending.add(lane.id);
      attempts.push(
        Promise.resolve()
          .then(() => recover(lane.sessionId, lane.workspaceId, assigned))
          .catch(() => false)
          .then((recovered) => {
            const count =
              recovered === true ? 0 : Math.min(BACKOFF.length, (state?.attempts ?? 0) + 1);
            this.#retry.set(lane.id, {
              attempts: count,
              at: Math.max(now, Date.now()) + (BACKOFF[count - 1] ?? BACKOFF.at(-1)!),
            });
          })
          .finally(() => this.#pending.delete(lane.id)),
      );
    }
    await Promise.all(attempts);
  }
}

/** Only the trusted desktop bridge can request recovery evidence. */
export async function recheckLocalWorker(
  host: Pick<Context, "registry" | "lanes">,
  scope: ProjectAgentRequestScope,
  worker: unknown,
) {
  if (scope.deviceId !== PROJECT_AGENT_LOCAL_OWNER)
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
  const sessionId = projectAgentId(worker);
  const lead = host.registry.observeLead(scope.sessionId);
  const lane = lead?.lanes.find((item) => item.sessionId === sessionId);
  if (!lead || !lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  const assigned = () => {
    const current = workerReadAssignment(host, lead, lane);
    return !!current;
  };
  if (!assigned()) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  const provider = host.lanes.workerRecovery?.[lane.agent ?? "codex"];
  if (!provider) return { status: "unsupported" } as const;
  const result = await provider(sessionId, lane.workspaceId, assigned, {
    assignment: { leadId: lead.sessionId, laneId: lane.id },
    receiptDeviceId: scope.deviceId,
  });
  if (!assigned()) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  return typeof result === "boolean" ? ({ status: "unsupported" } as const) : result;
}
