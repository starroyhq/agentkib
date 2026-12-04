import { REMOTE_ERROR_CODES as codes, type WorkerRole } from "@agentkib/runtime-protocol";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import { workerToolReason } from "../orchestration-tool-results";
import {
  isObject,
  observedTurn,
  offlineState,
  progressSignal,
  visibleWorkerLimit,
  workerCommands,
  workerHostQueue,
  workerReason,
  workerStatus,
  type WorkerWatch,
} from "../orchestration-worker-state";
import { workerNoticeView } from "./worker-notice";
import { readTeamWorkspace } from "./team-template/store";
import { clearRecoveredTeamCover } from "./team-template/runtime";
import {
  projectTeam,
  teamForTool,
  teamPosition,
  teamRole,
  type TeamObservation,
} from "./team-template/view";

export const CODEX_OWNER_WAIT_REASON = "codex-waiting-for-owner";

export function deferredCodexSend(
  lane: Lane,
  live: Record<string, unknown> | null,
): { requestId: string; status: "waiting-for-owner" | "paused" } | null {
  const wait = live?.ownerWait;
  return isObject(wait) &&
    wait.source === "worker" &&
    wait.laneId === lane.id &&
    typeof wait.requestId === "string" &&
    (wait.status === "waiting-for-owner" || wait.status === "paused")
    ? { requestId: wait.requestId, status: wait.status }
    : null;
}

type Live = Record<string, unknown> | null;
type Source = {
  enabled(lane: Lane): boolean;
  read(sessionId: string): Promise<{ live: Live; reason?: string }>;
  health(lane: Lane, live: Live): Promise<Record<string, unknown>>;
  settings(lane: Lane, live: Live, paused: boolean): Promise<unknown>;
  observation(lane: Lane, live: Live): TeamObservation;
  workspace: () => string | null | undefined;
  reviews: () => unknown[];
  matchesWorkspace(lane: Lane, live?: Live): boolean;
  host?: () => Promise<unknown> | undefined;
};

export async function projectListedWorkers(registry: LeadRegistry, lead: Lead, source: Source) {
  const rows = await Promise.all(
    lead.lanes.map(async (lane) => {
      const enabled = source.enabled(lane);
      const { live, reason: stateReason } = enabled
        ? await source.read(lane.sessionId)
        : { live: null, reason: undefined };
      const wait = deferredCodexSend(lane, live);
      const reason = !enabled
        ? codes.workerAgentUnsupported
        : wait
          ? CODEX_OWNER_WAIT_REASON
          : (stateReason ?? workerToolReason(workerReason(live)));
      return {
        id: lane.id,
        live,
        observation: source.observation(lane, live),
        view: {
          worker: lane.name,
          agent: lane.agent ?? "codex",
          session: lane.sessionId,
          status: wait?.status ?? workerStatus(live, "tool"),
          ...(reason ? { reason } : {}),
          ...(await source.health(lane, live)),
          settings: await source.settings(lane, live, lead.paused),
          lastReport: lane.lastReport,
        },
      };
    }),
  );
  const host = await source.host?.();
  const observations = new Map(rows.map(({ id, observation }) => [id, observation]));
  clearRecoveredTeamCover(registry, lead, observations);
  const current = registry.get(lead.sessionId);
  if (!current) return;
  const workspaceId = source.workspace();
  const template = workspaceId ? readTeamWorkspace(registry.dataDir, workspaceId) : undefined;
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const visible =
    template?.template &&
    new Set(
      current.lanes
        .filter((lane) => source.matchesWorkspace(lane, rowsById.get(lane.id)?.live))
        .map(({ id }) => id),
    );
  const team =
    template &&
    teamForTool(template, projectTeam(template, current, observations, visible || undefined));
  const assigned = new Map(current.lanes.map((lane) => [lane.id, lane]));
  const reviews = source.reviews();
  return {
    paused: current.paused,
    ...(reviews.length && { reviews }),
    ...workerNoticeView(current.notice),
    ...(current.reason ? { reason: current.reason } : {}),
    workers: rows.flatMap(({ id, view }) => {
      const lane = assigned.get(id);
      if (!lane) return [];
      const { title } = lane;
      const position = template && teamPosition(template, current, lane.positionId);
      const role: WorkerRole | undefined =
        template && visible && !visible.has(lane.id)
          ? undefined
          : template
            ? teamRole(template, current, lane)
            : lane.role;
      return [
        {
          ...view,
          title,
          ...(role && { role }),
          ...(position &&
            visible &&
            visible.has(lane.id) && { positionId: position.positionId, roleId: position.roleId }),
        },
      ];
    }),
    ...(host ? { host } : {}),
    ...(team && { team }),
  };
}

export async function workerHealthView(
  lane: Lane,
  live: Live,
  source: {
    inWorkspace(lane: Lane, live: Live): boolean;
    watch(): WorkerWatch | undefined;
    observe(id: string): Promise<Live>;
  },
) {
  if (!source.inWorkspace(lane, live)) return {};
  const watch = source.watch();
  const limit = visibleWorkerLimit(live, Date.now());
  const offline =
    offlineState(live) ?? (live?.executionMode === "claude-managed" ? watch?.offline : undefined);
  const turnId = offline || limit ? null : observedTurn(live);
  const observed =
    turnId && watch?.progress?.turnId === turnId && !workerCommands(live)
      ? await source.observe(lane.sessionId)
      : live;
  const now = Date.now();
  const progress = source.watch()?.progress;
  const queue = workerHostQueue(live);
  return {
    ...(limit ? { usageLimit: limit } : {}),
    ...(queue && { queue }),
    ...(offline
      ? {
          offline: {
            durationMs: Math.max(0, now - (watch?.offline?.since ?? now)),
            reason: offline.reason,
          },
        }
      : {}),
    ...(turnId &&
    progress?.turnId === turnId &&
    observed &&
    observedTurn(observed) === turnId &&
    !visibleWorkerLimit(observed, now) &&
    !offlineState(observed) &&
    source.inWorkspace(lane, observed) &&
    workerCommands(observed)?.length === 0 &&
    progress.signal === progressSignal(observed, turnId)
      ? {
          noProgressForMs: Math.max(0, now - progress.since),
        }
      : {}),
  };
}
