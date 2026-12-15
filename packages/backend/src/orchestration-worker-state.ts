import { localRuntimeSuspendedMs } from "./local-runtime-activity";
import type { Lane } from "./orchestration-registry";
import type { LaneReport } from "./orchestration-report-content";
import type { UsageLimitView } from "./usage-limit";

/**
 * Time awake between [since] and [now]: time the computer slept is neither waiting nor work.
 * Offline, long-command, no-progress and missing-terminal timings all read the same sleep record.
 */
export function awakeMs(now: number, since: number): number {
  return Math.max(0, now - since - localRuntimeSuspendedMs(since, now));
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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

export type WorkerLimit = Pick<UsageLimitView, "kind" | "resetsAt" | "continueAt" | "manual">;

export type WorkerProgress = { turnId: string; signal: string; since: number; notice?: LaneReport };
export type WorkerWatch = {
  terminal: boolean;
  offline?: WorkerOutage;
  limit?: { value: WorkerLimit; key: string };
  progress?: WorkerProgress;
  commands?: { turnId: string; started: Map<string, number> };
  longCommands?: Array<LaneReport & { key: string }>;
};

export { sessionTurnInProgress as workerIsRunning } from "@agentkib/runtime-protocol";

export function workerMessageOperation(
  live: Record<string, unknown>,
  mode: "queue" | "steer",
  running: boolean,
  canWaitForOwner: boolean,
  queue: ReturnType<typeof workerHostQueue>,
): "send" | "queue-add" | "steer" {
  if (canWaitForOwner) return "send";
  if (running) return mode === "steer" ? "steer" : "queue-add";
  // Without a running turn, even an explicit steer would start a new turn.
  if (live.status === "idle" && live.sendEnabled === true && live.workerQueueBacklog === true)
    return "queue-add";
  if (
    mode === "queue" &&
    (queue?.canQueue === true ||
      // A terminal can accept a queue entry while its outbox prevents a direct send.
      (live.executionMode === "claude-follower" &&
        live.sendEnabled !== true &&
        live.queueEnabled === true))
  )
    return "queue-add";
  return "send";
}

export function workerHostQueue(live: Record<string, unknown> | null) {
  const queue = live?.workerQueue;
  if (!isObject(queue) || queue.paused !== true) return;
  const { reason, requiresResume, canQueue } = queue;
  if (
    (reason !== "user" && reason !== "system" && reason !== "usage-limit") ||
    typeof requiresResume !== "boolean" ||
    typeof canQueue !== "boolean"
  )
    return;
  return { paused: true, reason, requiresResume, canQueue } as const;
}

export function reasonCode(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,79}$/.test(value) ? value : null;
}

export function dateField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15
    ? value
    : null;
}

export function workerLimit(live: Record<string, unknown> | null): WorkerLimit | null {
  const limit = live?.usageLimit;
  if (!isObject(limit)) return null;
  return {
    kind: reasonCode(limit.kind) as WorkerLimit["kind"],
    resetsAt: dateField(limit.resetsAt),
    continueAt: dateField(limit.continueAt),
    manual: reasonCode(limit.manual) as WorkerLimit["manual"],
  };
}

/** Only a provider without a quota probe may fall back to the announced reset. */
export function workerLimitBlocksAfterProbe(
  limit: WorkerLimit,
  refreshed: boolean | undefined,
  now: number,
): boolean {
  return refreshed !== undefined || limit.resetsAt === null || limit.resetsAt > now;
}

/** A dated Claude hold with no scheduled continuation stops blocking delegation at reset. */
export function visibleWorkerLimit(
  live: Record<string, unknown> | null,
  now: number,
): WorkerLimit | null {
  const limit = workerLimit(live);
  return live?.executionMode === "claude-managed" &&
    limit &&
    limit.resetsAt !== null &&
    limit.resetsAt <= now &&
    limit.continueAt === null
    ? null
    : limit;
}

export function workerCommands(live: Record<string, unknown> | null) {
  const commands: unknown = live?.commands;
  return Array.isArray(commands) &&
    commands.every(
      (value): value is { id: string; startedAt?: unknown } =>
        isObject(value) && typeof value.id === "string" && value.id.length > 0,
    )
    ? commands
    : null;
}

export function progressSignal(live: Record<string, unknown>, turnId: string): string | null {
  const observedItems = typeof live.workerProgress === "string" ? live.workerProgress : null;
  const output =
    live.streamTextTruncated !== true && typeof live.streamText === "string"
      ? live.streamText
      : null;
  if (
    observedItems === null &&
    (output === null ||
      (live.executionMode === "codex-managed" && Buffer.byteLength(output) >= 120 * 1024))
  )
    return null;
  const external = isObject(live.externalTurn) ? live.externalTurn : null;
  // Status revisions include wait heartbeats. Count actual work within one runtime and turn.
  return JSON.stringify([
    live.runtimeBootId,
    live.executionMode,
    live.connectionGeneration,
    external?.turnId === turnId ? external.startedAt : null,
    observedItems,
    output?.length,
    output?.slice(-128),
  ]);
}

export function codexExternalTurn(live: Record<string, unknown> | null) {
  const turn = live?.externalTurn;
  return (live?.executionMode === "codex-follower" ||
    live?.ownershipReason === "codex-owner-busy") &&
    isObject(turn) &&
    turn.status === "running"
    ? turn
    : null;
}

export function workerStatus(
  live: Record<string, unknown> | null,
  display?: "tool" | "panel",
): string {
  if (display && live?.workerTerminalDisconnected === true) return "unavailable";
  const status = typeof live?.status === "string" ? live.status : "unavailable";
  if (display === "panel" || status !== "idle") return status;
  if (codexExternalTurn(live)) return "running";
  return live?.ownershipReason === "codex-owner-busy" || live?.reason === "codex-owner-busy"
    ? "busy"
    : status;
}

export function observedTurn(live: Record<string, unknown> | null): string | null {
  const external = codexExternalTurn(live);
  const turnId =
    live?.turnId ??
    external?.turnId ??
    (typeof external?.startedAt === "string" && Number.isFinite(Date.parse(external.startedAt))
      ? `external:${external.startedAt}`
      : null);
  if (
    !live ||
    workerStatus(live) !== "running" ||
    live.activity === "compacting" ||
    live.reason === "claude-terminal-permission-unconfirmed" ||
    (Array.isArray(live.approvals) && live.approvals.length > 0) ||
    (Array.isArray(live.questions) && live.questions.length > 0)
  )
    return null;
  return typeof turnId === "string" && turnId ? turnId : null;
}

export function workerReason(live: Record<string, unknown> | null): string | undefined {
  return typeof live?.reason === "string"
    ? live.reason
    : live?.ownershipReason === "codex-owner-busy"
      ? live.ownershipReason
      : undefined;
}

const OFFLINE_REASONS = new Set([
  "claude-bridge-disconnected",
  "claude-bridge-not-connected",
  "claude-bridge-session-unavailable",
  "codex-disconnected",
  "session-unavailable",
]);
export const ACCESS_REASONS = new Set([
  "claude-bridge-registry-invalid",
  "claude-bridge-unavailable",
  "claude-cli-too-old",
  "claude-cli-unavailable",
  "codex-cli-unavailable",
  "devin-cli-unavailable",
  "devin-login-required",
  "dsh-runtime-offline",
  "dsh-session-controller-unavailable",
  "dsh-version-unsupported",
]);

const OFFLINE_GRACE_MS = 60_000;

export type WorkerOutage = {
  since: number;
  reason: string;
  userOnly: boolean;
  reported: boolean;
  firstCliProbe?: number;
};

export function observeWorkerOutage(
  live: Record<string, unknown> | null,
  previous: WorkerOutage | undefined,
  now: number,
  terminal: boolean,
): WorkerOutage | null {
  const offline = offlineState(live);
  if (!offline) return null;
  const since = previous?.since ?? now;
  let firstCliProbe: number | undefined;
  let confirmed = awakeMs(now, since) > OFFLINE_GRACE_MS;
  if (offline.reason === "claude-cli-unavailable") {
    const sample = live?.cliUnavailableSample;
    if (typeof sample === "number" && Number.isFinite(sample) && sample <= now) {
      firstCliProbe = previous?.firstCliProbe ?? sample;
      confirmed = awakeMs(sample, firstCliProbe) > OFFLINE_GRACE_MS;
    } else {
      confirmed = false;
    }
  }
  return {
    since,
    ...offline,
    userOnly: offline.userOnly || terminal || previous?.userOnly === true,
    reported: previous?.reported === true || confirmed,
    firstCliProbe,
  };
}

export function offlineState(
  live: Record<string, unknown> | null,
): { reason: string; userOnly: boolean } | null {
  const follower = live?.executionMode === "claude-follower";
  const failure = live?.bridgeConnectionFailure;
  const bridgeReason = isObject(failure) ? reasonCode(failure.reason) : null;
  const reason = reasonCode(live?.reason);
  if (bridgeReason) return { reason: bridgeReason, userOnly: true };
  if (live?.workerTerminalDisconnected === true)
    return { reason: reason ?? "worker-terminal-disconnected", userOnly: true };
  if (
    live?.executionMode === "acp-managed" &&
    typeof live.reason === "string" &&
    /^(antigravity-cli-unavailable$|Antigravity ACP executable|Unverified Antigravity ACP server)/.test(
      live.reason,
    )
  )
    return { reason: "antigravity-acp-unavailable", userOnly: true };
  if (follower && reason !== "claude-bridge-event-gap" && live.executionLocation === null)
    return {
      reason: reason && OFFLINE_REASONS.has(reason) ? reason : "claude-bridge-disconnected",
      userOnly: true,
    };
  if (
    !live ||
    live.status === "disconnected" ||
    live.status === "unavailable" ||
    (reason && (OFFLINE_REASONS.has(reason) || ACCESS_REASONS.has(reason)))
  )
    return {
      reason: reason ?? (live ? "disconnected" : "live-unavailable"),
      userOnly: follower || (reason !== null && ACCESS_REASONS.has(reason)),
    };
  return null;
}

/** "42s", "3m 12s", "1h 05m". */
export function elapsed(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function stringField(
  input: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0"))
    throw new Error(`invalid-${key}`);
  return value;
}

export function limitReport(limit: WorkerLimit): string {
  const timestamp = (value: number | null) =>
    value === null ? "unknown" : new Date(value).toISOString();
  return `usage limit (${limit.kind ?? "unknown"}). Resets at ${timestamp(limit.resetsAt)}. ${
    limit.continueAt !== null
      ? `AgentKib will continue at ${timestamp(limit.continueAt)}.`
      : limit.manual
        ? `Requires user action (${limit.manual}).`
        : "No automatic continuation time is currently available."
  }`;
}
