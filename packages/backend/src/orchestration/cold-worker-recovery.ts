import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  PROJECT_AGENT_LOCAL_OWNER,
  projectAgentId,
  type ProjectAgentRequestScope,
} from "../orchestration-request";
import { withManagedLedgerReader } from "../managed-ledger";
import { isObject } from "../orchestration-worker-state";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "./lane-host";
import { resolvedLeadDeletions } from "./deleted-leads";
import { sameWorker, workerReadLaneMatches } from "./worker-reads";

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
    const due = (lane: Lane) => this.#retry.get(lane.id)?.at ?? -Infinity;
    // Prefer a worker that has never run, then the one that has waited longest.
    assignments.sort((left, right) => {
      const first = due(left.lane);
      const second = due(right.lane);
      return first === second ? 0 : first - second;
    });
    for (const { lead, lane } of assignments) {
      if (this.#pending.size >= MAX_PARALLEL) break;
      const recover = recovery[lane.agent ?? "codex"]!;
      const state = this.#retry.get(lane.id);
      if (this.#pending.has(lane.id) || (state && state.at > now)) continue;
      const assigned = () => {
        if (!enabled(lead, lane)) return false;
        const current = readRecoveryLead(context, lead);
        return !!current && !current.paused && workerReadLaneMatches(context.lanes, current, lane);
      };
      if (!assigned()) continue;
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
  const result = await provider(sessionId, lane.workspaceId, assigned, {
    assignment: { leadId: lead.sessionId, laneId: lane.id },
    receiptDeviceId: scope.deviceId,
  });
  if (!assigned()) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
  return typeof result === "boolean" ? ({ status: "unsupported" } as const) : result;
}

type RecoveryHost = Pick<Context, "registry" | "lanes">;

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

/** The local card keeps passive recovery evidence tied to the assignment it read with. */
export async function projectLocalWorkerRecovery(
  host: RecoveryHost,
  scope: ProjectAgentRequestScope,
  input: Overview | (() => Promise<Overview>),
) {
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
      try {
        const result = await check(lane.sessionId, lane.workspaceId, assigned, {
          summary: true,
          assignment: { leadId: lead.sessionId, laneId: lane.id },
          receiptDeviceId: scope.deviceId,
        });
        if (
          typeof result === "boolean" ||
          (row.status === "idle" &&
            ((result.status === "verified" && result.attachment === "resident") ||
              (result.status === "blocked" && result.blocker.reason === "binding-unverified")))
        )
          return { row, lane };
        return { row, lane, result };
      } catch {
        return { row, lane };
      }
    }),
  );
  const current = readCurrent();
  if (!current) return null;
  const workers = results.flatMap(({ row, lane, result }) => {
    if (!lane || !current.lanes.some((worker) => sameWorker(worker, lane))) return [];
    // Disabled providers keep their registered row and removal action.
    if (!result || !workerReadLaneMatches(host.lanes, current, lane) || !isObject(row))
      return [row];
    const blocked =
      row.status === "idle" && (result.status === "blocked" || result.attachment !== "resident");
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
        recoveryRecheck: true,
        recoveryScope: recoveryScope(host.registry.bootId, lead, lane),
        recoveryEvidence: result,
      },
    ];
  });
  return { ...overview, workers };
}
