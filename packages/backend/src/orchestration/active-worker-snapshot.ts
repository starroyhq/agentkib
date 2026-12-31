import type { Lane, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "./lane-host";
import { isObject, workerStatus } from "../orchestration-worker-state";

export const ACTIVE_WORKER_STATUSES = [
  "running",
  "awaiting-approval",
  "waiting-input",
  "unknown",
] as const;
export type ActiveWorkerStatus = (typeof ACTIVE_WORKER_STATUSES)[number];

export type ActiveWorkerView = {
  label: string;
  status: ActiveWorkerStatus;
  workspaceId: string;
  runtimeBootId: string;
};

export type ActiveWorkerSnapshot =
  | {
      known: true;
      count: number;
      workers: readonly ActiveWorkerView[];
      runtimeBootId: string;
      catalogGeneration: string;
    }
  | { known: false; reason: "catalog-unavailable" | "runtime-unavailable" };

type ActiveWorkerObservation = ActiveWorkerView & { sessionId: string };

const WAITING_STATUSES = new Set(["awaiting-approval", "waiting-approval", "waiting-input"]);

export function activeWorkerStatus(live: Record<string, unknown>): ActiveWorkerStatus | null {
  const status = workerStatus(live, "panel");
  if (status === "running") return "running";
  if (status === "awaiting-approval" || status === "waiting-approval") return "awaiting-approval";
  if (status === "waiting-input") return "waiting-input";
  const continuation = isObject(live.continuation) ? live.continuation : null;
  if (continuation && WAITING_STATUSES.has(continuation.status as string)) return "waiting-input";
  const externalTurn = isObject(live.externalTurn) ? live.externalTurn : null;
  if (externalTurn?.status === "running") return "running";
  if (live.pendingInteraction === true) return "waiting-input";
  if (
    (Array.isArray(live.approvals) && live.approvals.length > 0) ||
    (Array.isArray(live.questions) && live.questions.length > 0)
  )
    return "waiting-input";
  if (status === "idle") return null;
  return "unknown";
}

export type ActiveWorkerSummarySource = {
  runningSessionIds(inspect?: (id: string) => void): Iterable<string> | Promise<Iterable<string>>;
  live(sessionId: string): Promise<Record<string, unknown>>;
  session(sessionId: string): { workspaceId: string; title: string | null } | null;
};

/** Read resident provider activity without opening a session or mutating any ledger. */
export async function readActiveWorkerSummary(
  source: ActiveWorkerSummarySource,
): Promise<ReadonlyArray<ActiveWorkerObservation>> {
  const ids = new Set<string>();
  const inspect = (id: string) => ids.add(id);
  for (const id of await source.runningSessionIds(inspect)) ids.add(id);
  const workers: ActiveWorkerObservation[] = [];
  for (const sessionId of ids) {
    const current = source.session(sessionId);
    if (!current || !current.workspaceId) throw new Error("worker-catalog-unavailable");
    const live = await source.live(sessionId);
    if (!isObject(live) || typeof live.runtimeBootId !== "string" || !live.runtimeBootId)
      throw new Error("worker-runtime-unavailable");
    const status = activeWorkerStatus(live);
    if (!status) continue;
    workers.push({
      sessionId,
      label: current.title?.trim() || sessionId,
      status,
      workspaceId: current.workspaceId,
      runtimeBootId: live.runtimeBootId,
    });
  }
  return workers;
}

function catalogGeneration(
  registry: LeadRegistry,
  leads: readonly ReturnType<LeadRegistry["list"]>[number][],
) {
  return `${registry.bootId}:${leads
    .map((lead) => `${lead.sessionId}@${lead.revision}`)
    .sort()
    .join(",")}`;
}

function laneLabel(lane: Lane): string {
  return lane.role?.label?.trim() || lane.name;
}

export async function readActiveWorkerSnapshot(
  registry: LeadRegistry,
  lanes: LaneHost,
): Promise<ActiveWorkerSnapshot> {
  let leads: ReturnType<LeadRegistry["list"]>;
  try {
    leads = registry.list();
  } catch {
    return { known: false, reason: "catalog-unavailable" };
  }

  const observations: ActiveWorkerObservation[] = [];
  const runtimeBootIds = new Set<string>();
  try {
    for (const lead of leads) {
      for (const lane of lead.lanes) {
        const live = await lanes.live(lane.sessionId);
        if (!isObject(live) || typeof live.runtimeBootId !== "string" || !live.runtimeBootId) {
          return { known: false, reason: "runtime-unavailable" };
        }
        runtimeBootIds.add(live.runtimeBootId);
        const status = activeWorkerStatus(live);
        if (!status) continue;
        observations.push({
          sessionId: lane.sessionId,
          label: laneLabel(lane),
          status,
          workspaceId: lane.workspaceId,
          runtimeBootId: live.runtimeBootId,
        });
      }
    }

    const host = await lanes.activeWorkerSummary?.();
    for (const item of host ?? []) {
      if (
        !item ||
        typeof item.sessionId !== "string" ||
        typeof item.label !== "string" ||
        typeof item.workspaceId !== "string" ||
        typeof item.runtimeBootId !== "string" ||
        !item.runtimeBootId
      )
        return { known: false, reason: "runtime-unavailable" };
      runtimeBootIds.add(item.runtimeBootId);
      if (!observations.some((current) => current.sessionId === item.sessionId))
        observations.push(item);
    }
  } catch {
    return { known: false, reason: "runtime-unavailable" };
  }

  if (runtimeBootIds.size > 1) return { known: false, reason: "runtime-unavailable" };
  const runtimeBootId = [...runtimeBootIds][0] ?? registry.bootId;
  const workers = observations
    .sort(
      (left, right) =>
        left.label.localeCompare(right.label) || left.sessionId.localeCompare(right.sessionId),
    )
    .map(({ sessionId: _sessionId, ...worker }) => worker);
  return {
    known: true,
    count: workers.length,
    workers,
    runtimeBootId,
    catalogGeneration: catalogGeneration(registry, leads),
  };
}
