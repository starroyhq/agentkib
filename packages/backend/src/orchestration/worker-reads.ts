import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { MAX_REPLY } from "../orchestration-report-content";
import { bounded, waitingItems } from "../worker-report-parts";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import {
  visibleWorkerLimit,
  workerHostQueue,
  workerStatus,
  workerReason,
} from "../orchestration-worker-state";
import { delegatedWorkerSettings, projectWorkerSettings } from "../orchestration-worker-settings";
import { traceWorkerFailure, workerToolReason } from "../orchestration-tool-results";
import {
  CODEX_OWNER_WAIT_REASON,
  deferredCodexSend,
  type LaneHost,
  type WorkerReadSnapshot,
} from "./lane-host";
import { workerNoticeView } from "./worker-notice";

type Reader = { registry: LeadRegistry; lanes: LaneHost };

const agent = (lane: Lane) => lane.agent ?? "codex";

export function sameWorker(left: Lane, right: Lane) {
  return (
    left.id === right.id &&
    left.createdAt === right.createdAt &&
    left.sessionId === right.sessionId &&
    left.workspaceId === right.workspaceId &&
    agent(left) === agent(right)
  );
}

export function workerReadAssignment({ registry, lanes }: Reader, lead: Lead, lane: Lane) {
  const current = registry.observeLead(lead.sessionId);
  if (
    current?.createdAt === lead.createdAt &&
    current.deviceId === lead.deviceId &&
    current.reason !== "authorization-changed" &&
    workerReadLaneMatches(lanes, current, lane)
  )
    return current;
}

export function workerReadLaneMatches(lanes: LaneHost, current: Lead, lane: Lane) {
  const indexed = lanes.session(lane.sessionId);
  return (
    indexed?.workspaceId === lane.workspaceId &&
    indexed.agent === agent(lane) &&
    lanes.providerEnabled?.(lane.agent) !== false &&
    current.lanes.some((worker) => sameWorker(worker, lane))
  );
}

function visibleReplies(events: readonly Record<string, unknown>[], limit: number) {
  return events
    .filter((event) => event.kind === "agent-message" && typeof event.content === "string")
    .slice(-limit)
    .map((event) => ({
      turn: event.turn_id ?? null,
      text: bounded(String(event.content), MAX_REPLY),
    }));
}

export async function readWorkerReplies(lanes: LaneHost, id: string, limit: number) {
  const started = performance.now();
  try {
    return { replies: visibleReplies(await lanes.events(id, 50), limit) };
  } catch (error) {
    const repliesReason = workerToolReason(error) ?? codes.workerHistoryReadFailed;
    traceWorkerFailure("worker-history-read", started, repliesReason);
    return { replies: [], repliesReason };
  }
}

export function hasWorkerReadSnapshot(lanes: LaneHost, lane: Lane) {
  return lanes.workerReads?.[agent(lane)] !== undefined;
}

export function usesScopedWorkerRead(
  lanes: LaneHost,
  lead: Lead | null,
  tool: string,
  worker: unknown,
) {
  if (tool === "worker_list") return true;
  const lane = lead?.lanes.find((row) => row.name === worker);
  // An absent assignment also needs a read-only refusal. It cannot select a live provider.
  return !lane || hasWorkerReadSnapshot(lanes, lane);
}

export function captureWorkerRead(reader: Reader, lead: Lead, lane: Lane, limit: number) {
  if (!workerReadAssignment(reader, lead, lane)) return null;
  const initial = reader.lanes.workerReads?.[agent(lane)]?.(
    lane.sessionId,
    lane.workspaceId,
    limit,
  );
  return () => readWorkerSnapshot(reader, lead, lane, limit, initial);
}

function readWorkerSnapshot(
  reader: Reader,
  lead: Lead,
  lane: Lane,
  limit: number,
  initial: WorkerReadSnapshot | undefined,
) {
  if (!workerReadAssignment(reader, lead, lane)) return null;
  const captured = initial?.refresh ? initial.refresh() : initial;
  const current = workerReadAssignment(reader, lead, lane);
  if (!current) return null;
  const currentLane = current.lanes.find((row) => sameWorker(row, lane))!;
  const snapshot =
    captured?.sessionId === lane.sessionId &&
    captured.workspaceId === lane.workspaceId &&
    typeof captured.runtimeBootId === "string" &&
    captured.runtimeBootId.length > 0
      ? captured
      : undefined;
  const view = snapshot?.live;
  const live =
    view?.sessionId === lane.sessionId &&
    view.workspaceId === lane.workspaceId &&
    view.runtimeBootId === snapshot?.runtimeBootId
      ? view
      : null;
  const status = workerStatus(live, "tool");
  const { settings } = projectWorkerSettings(lane.agent, live, snapshot?.settings, status);
  const usageLimit = visibleWorkerLimit(live, Date.now());
  const queue = snapshot?.queue ?? workerHostQueue(live);
  const reason = live ? workerToolReason(workerReason(live)) : codes.workerStateUnavailable;
  return {
    worker: currentLane.name,
    agent: agent(lane),
    status,
    ...(reason && { reason }),
    settings: delegatedWorkerSettings(settings, current.paused),
    ...(usageLimit && { usageLimit }),
    ...(queue && { queue }),
    title: currentLane.title,
    ...(currentLane.role && { role: currentLane.role }),
    ...(limit === 0
      ? { session: lane.sessionId, lastReport: currentLane.lastReport }
      : {
          waitingForUser: live ? waitingItems(live, current.scope) : [],
          replies: visibleReplies(snapshot?.replies ?? [], limit),
          ...(!snapshot?.historyComplete && { repliesReason: codes.historySourceUnavailable }),
        }),
  };
}

export async function readWorkerListLane(
  lane: Lane,
  {
    enabled,
    readState,
    health,
    settings,
  }: {
    enabled: boolean;
    readState: () => Promise<{ live: Record<string, unknown> | null; reason?: string }>;
    health: (live: Record<string, unknown> | null) => Promise<Record<string, unknown>>;
    settings: (live: Record<string, unknown> | null) => Promise<unknown>;
  },
) {
  const { live, reason: stateReason } = enabled
    ? await readState()
    : { live: null, reason: undefined };
  const wait = deferredCodexSend(lane, live);
  const reason = !enabled
    ? "worker-agent-unsupported"
    : wait
      ? CODEX_OWNER_WAIT_REASON
      : (stateReason ?? workerToolReason(workerReason(live)));
  return {
    id: lane.id,
    view: {
      worker: lane.name,
      agent: agent(lane),
      session: lane.sessionId,
      status: wait?.status ?? workerStatus(live, "tool"),
      ...(reason ? { reason } : {}),
      ...(await health(live)),
      settings: await settings(live),
      lastReport: lane.lastReport,
    },
  };
}

export function projectWorkerList(
  reader: Reader,
  lead: Lead,
  current: Lead,
  lanes: readonly {
    id: string;
    snapshot?: ReturnType<typeof captureWorkerRead>;
    view?: Record<string, unknown>;
  }[],
  reviewsFor: (visible: ReadonlySet<string>) => readonly unknown[],
  host: unknown,
) {
  const assigned = new Map(current.lanes.map((lane) => [lane.id, lane]));
  const visible = new Set<string>();
  const workers = lanes.flatMap(({ id, snapshot, view }) => {
    const lane = assigned.get(id);
    const original = lead.lanes.find((worker) => worker.id === id);
    if (!lane || !original || !workerReadLaneMatches(reader.lanes, current, original)) return [];
    const item = snapshot?.();
    if (!view && !item) return [];
    visible.add(id);
    const { title, role } = lane;
    return [view ? { ...view, title, ...(role && { role }) } : item];
  });
  const reviews = reviewsFor(visible);
  return {
    paused: current.paused,
    ...(reviews.length && { reviews }),
    ...workerNoticeView(current.notice),
    ...(current.reason ? { reason: current.reason } : {}),
    workers,
    ...(host ? { host } : {}),
  };
}
