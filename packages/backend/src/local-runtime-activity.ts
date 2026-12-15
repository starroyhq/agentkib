import { createHmac, randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { observeCatalogReadTrace } from "./catalog-read-trace";
import { controlDeliveryTrace, correlateWorkerAdmission } from "./control-delivery-trace";
import {
  isTraceMethod,
  isTraceSessionOperation,
  LOCAL_RUNTIME_TRACE_MAX_ACTIVE,
  LocalRuntimeTrace,
  type DelegationAuthorizationSource,
  type LocalRuntimeTraceContext,
  type LocalRuntimeTraceEvent,
  type SessionSnapshotReadTrace,
} from "./local-runtime-trace";
import { BACKEND_INITIALIZE } from "./migration";
import { hrtimeMs, LOCAL_RUNTIME_POWER, LOCAL_RUNTIME_SCOPE_SHADOW } from "./local-runtime-ipc";
import {
  localRuntimeRequestResult,
  type LocalRuntimeRequestObservation,
} from "./local-runtime-request-result";
import { PROJECT_AGENT_LOCAL_OWNER } from "./orchestration-request";
import { isSessionMethod } from "./sessions/routing";
import type { RuntimeMethodTracePolicy } from "./runtime-methods";
import { observeSqliteLockAcquisition } from "./sqlite-lock-timing";

const HEARTBEAT_MS = 100;
const TRACE_WINDOW_MS = 60_000;
const MAX_HEARTBEAT_SAMPLES = TRACE_WINDOW_MS / HEARTBEAT_MS + 1;
const STALL_THRESHOLD_MS = 2_000;
const STALL_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED_REQUESTS = 128;
/**
 * Without the system's sleep and wake events (no desktop, tests), a heartbeat gap this long with
 * almost no CPU spent is taken for the computer sleeping, not a block.
 */
const SUSPEND_GAP_MS = 30_000;
const SUSPEND_CPU_SHARE = 0.02;
const MAX_SUSPENSIONS = 256;
/** A heartbeat gap this long may be a sleep whose `suspend` never arrived. */
const POWER_GAP_MS = 1_000;

/** Clocks and the heartbeat, injectable so sleep can be simulated. */
export interface LocalRuntimeActivityClock {
  /** Wall clock, the same one the orchestration's progress timestamps use. */
  wall(): number;
  monotonic(): number;
  /** CPU time this process has used, in milliseconds. */
  cpuMs(): number;
  /** Starts the heartbeat; returns the function that stops it. */
  heartbeat(tick: () => void, intervalMs: number): () => void;
  /** `process.hrtime` in milliseconds, the clock the main process stamps sleep and wake with. */
  hrtimeMs?(): number;
}

export type LocalRuntimePowerEvent = { event: "suspend" | "resume"; monotonicMs: number };

/** Other platforms keep the CPU estimate until the first system event arrives. */
export function attachedRuntimeUsesPowerEvents(platform: NodeJS.Platform, attached: boolean) {
  return attached && platform === "darwin";
}

/** Only `{ event, monotonicMs }`; anything else is not a power event. */
export function localRuntimePowerEvent(value: unknown): LocalRuntimePowerEvent | undefined {
  const params = record(value);
  if (
    params &&
    Object.keys(params).length === 2 &&
    (params.event === "suspend" || params.event === "resume") &&
    typeof params.monotonicMs === "number" &&
    Number.isFinite(params.monotonicMs) &&
    params.monotonicMs >= 0
  )
    return { event: params.event, monotonicMs: params.monotonicMs };
}

export function isLocalRuntimePower(value: unknown): boolean {
  const frame = record(value);
  return frame?.jsonrpc === "2.0" && frame.method === LOCAL_RUNTIME_POWER;
}

/** Takes a forwarded sleep or wake in ahead of the request queue; returns the reply frame. */
export function localRuntimePowerReply(value: unknown, activity?: LocalRuntimeActivity) {
  const frame = record(value);
  const id = frame?.id ?? null;
  const event = localRuntimePowerEvent(frame?.params);
  if (!event) return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid parameters" } };
  activity?.observePower(event);
  return { jsonrpc: "2.0", id, result: null };
}

const systemClock: LocalRuntimeActivityClock = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  cpuMs: () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  },
  heartbeat: (tick, intervalMs) => {
    const timer = setInterval(tick, intervalMs).unref();
    return () => clearInterval(timer);
  },
  hrtimeMs,
};

interface StallSummary {
  count: number;
  longestMs: number;
}

type FinishRequest = (response?: unknown, observation?: LocalRuntimeRequestObservation) => void;
type TraceMethodPolicy = (method: string) => RuntimeMethodTracePolicy | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

/** Changed on each runtime launch, so trace exports cannot link a session across runs. */
export class LocalRuntimeActivity {
  #sessionKey = randomBytes(32);
  #deviceKey = randomBytes(32);
  #active = new Set<LocalRuntimeTraceContext>();
  #stalls: { at: number; durationMs: number }[] = [];
  #activeCount = 0;
  readonly #clock: LocalRuntimeActivityClock;
  #nextHeartbeat: number;
  #lastHeartbeat: number;
  #windowStart: number;
  #heartbeatDelays: number[] = [];
  #stopHeartbeat: () => void;
  #closed = false;
  // Wall time and CPU at the last heartbeat, to tell sleep from a blocked loop.
  #lastWall: number;
  #lastCpu: number;
  /** Suspended stretches in wall time, oldest first. */
  #suspensions: { start: number; end: number }[] = [];
  // With the system's events: when the announced sleep began, and the first sign of waking.
  #powerEvents: boolean;
  #asleepSince?: number;
  #woke?: number;
  // The longest recent heartbeat gap can identify sleep when `suspend` did not arrive.
  #lastGap?: { start: number; end: number };

  constructor(
    private readonly trace: Pick<LocalRuntimeTrace, "record">,
    private readonly methodPolicy?: TraceMethodPolicy,
    private readonly onTraceWindow?: () => void,
    clock: LocalRuntimeActivityClock = systemClock,
    options: { powerEvents?: boolean } = {},
  ) {
    this.#clock = clock;
    this.#powerEvents = options.powerEvents === true;
    this.#nextHeartbeat = clock.monotonic() + HEARTBEAT_MS;
    this.#lastHeartbeat = this.#nextHeartbeat - HEARTBEAT_MS;
    this.#windowStart = this.#lastHeartbeat;
    this.#lastWall = clock.wall();
    this.#lastCpu = clock.cpuMs();
    this.#stopHeartbeat = clock.heartbeat(() => {
      const now = this.#clock.monotonic();
      if (!this.#sleeping(now)) {
        this.#checkStall(now);
        this.#sampleHeartbeat(now);
      }
      this.#nextHeartbeat = now + HEARTBEAT_MS;
      this.#lastWall = this.#clock.wall();
      this.#lastCpu = this.#clock.cpuMs();
    }, HEARTBEAT_MS);
  }

  /**
   * Whether the time since the last heartbeat was the computer sleeping: at least 30 seconds of
   * wall time with under 2% of it spent on CPU. That stretch is recorded and the heartbeat
   * restarts, so it never counts as a stall or an event-loop delay. A real block keeps the CPU
   * busy, and a short wait on synchronous I/O stays under 30 seconds; both are still recorded.
   */
  #resumedFromSuspension(now: number): boolean {
    const wall = this.#clock.wall();
    const gap = wall - this.#lastWall;
    if (gap < SUSPEND_GAP_MS || this.#clock.cpuMs() - this.#lastCpu >= gap * SUSPEND_CPU_SHARE)
      return false;
    this.#suspend(this.#lastWall, wall);
    this.#restart(now, wall);
    return true;
  }

  /**
   * Whether the time since the last heartbeat was sleep. With the system's events, only a sleep
   * a `suspend` announced counts here, however little CPU a block spends; a `resume` that does
   * not arrive closes it at the first sign of waking once heartbeats have run on for a while.
   */
  #sleeping(now: number): boolean {
    if (!this.#powerEvents) return this.#resumedFromSuspension(now);
    const wall = this.#clock.wall();
    const gap = wall - this.#lastWall;
    const previousGap = this.#lastGap;
    if (
      gap >= POWER_GAP_MS &&
      (!previousGap ||
        gap > previousGap.end - previousGap.start ||
        wall - previousGap.end >= SUSPEND_GAP_MS)
    )
      this.#lastGap = { start: this.#lastWall, end: wall };
    if (this.#asleepSince === undefined) return false;
    if (gap >= POWER_GAP_MS) {
      this.#woke ??= wall;
      this.#restart(now, wall);
      return true;
    }
    if (wall - (this.#woke ?? this.#asleepSince) >= SUSPEND_GAP_MS) {
      // Awake all along (the sleep was called off), or the `resume` was lost.
      if (this.#woke !== undefined) this.#suspend(this.#asleepSince, this.#woke);
      this.#asleepSince = this.#woke = undefined;
    }
    return false;
  }

  #suspend(start: number, end: number) {
    start = Math.max(start, this.#suspensions.at(-1)?.end ?? start);
    if (end <= start) return;
    this.#suspensions.push({ start, end });
    if (this.#suspensions.length > MAX_SUSPENSIONS) this.#suspensions.shift();
  }

  #restart(now: number, wall: number) {
    this.#lastWall = wall;
    this.#lastCpu = this.#clock.cpuMs();
    this.#nextHeartbeat = now + HEARTBEAT_MS;
    this.#lastHeartbeat = now;
  }

  /** The system is about to sleep or has woken; from then on only these events mark sleep. */
  observePower({ event, monotonicMs }: LocalRuntimePowerEvent) {
    if (this.#closed) return;
    this.#powerEvents = true;
    const wall = this.#clock.wall();
    const at = wall - Math.max(0, (this.#clock.hrtimeMs?.() ?? monotonicMs) - monotonicMs);
    if (event === "suspend") {
      // Delivered late, after waking, it can stamp the wake; the last heartbeat came before sleep.
      this.#asleepSince = Math.min(this.#asleepSince ?? at, at, this.#lastWall);
      this.#woke = undefined;
      return;
    }
    // No `suspend`: the sleep began at the last heartbeat before it, which a heartbeat that already
    // ran after waking has left as the start of the gap it saw.
    const gap = this.#lastGap;
    this.#lastGap = undefined;
    const start =
      this.#asleepSince ??
      (gap && gap.start <= at && at - gap.end < SUSPEND_GAP_MS
        ? Math.min(gap.start, this.#lastWall)
        : Math.min(this.#lastWall, at));
    this.#suspend(start, at);
    this.#asleepSince = this.#woke = undefined;
    this.#restart(this.#clock.monotonic(), wall);
  }

  /**
   * Wall-clock milliseconds between [since] and [until] that the computer spent suspended. The
   * evidence is brought up to date first, so a read right after waking, before the heartbeat or
   * the `resume`, already leaves the sleep out. This read may refresh heartbeat evidence.
   * Keep stall recording and other diagnostic writes in the heartbeat or request paths.
   */
  suspendedMs(since: number, until = this.#clock.wall()): number {
    if (!this.#closed) this.#sleeping(this.#clock.monotonic());
    let total = 0;
    const add = (start: number, end: number) => {
      const from = Math.max(start, since);
      const to = Math.min(end, until);
      if (to > from) total += to - from;
    };
    for (const { start, end } of this.#suspensions) add(start, end);
    if (this.#asleepSince !== undefined) add(this.#asleepSince, this.#woke ?? until);
    // Woken with neither event in yet: left out until a heartbeat or a `resume` says which it was.
    else if (this.#powerEvents && until - this.#lastWall >= SUSPEND_GAP_MS)
      add(this.#lastWall, until);
    return total;
  }

  beginRequest(value: unknown): FinishRequest | undefined {
    const request = record(value);
    return request?.jsonrpc === "2.0" && typeof request.method === "string"
      ? this.begin(request.method, request.params)
      : this.begin("other");
  }

  begin(method: unknown, input?: unknown): FinishRequest | undefined {
    if (this.#closed || typeof method !== "string") return;
    const started = this.#clock.monotonic();
    // A request can arrive after waking before the overdue heartbeat runs.
    if (!this.#sleeping(started)) this.#checkStall(started);
    const params = method === LOCAL_RUNTIME_SCOPE_SHADOW ? undefined : record(input);
    const request =
      method === RUNTIME_METHODS.sessionRequest && params && Object.hasOwn(params, "host")
        ? record(record(params.host)?.request)
        : params;
    const name = method.length <= 64 && isTraceMethod(method) ? method : "other";
    const policy = this.methodPolicy?.(name);
    const context: LocalRuntimeTraceContext = {
      method: name,
      ...(policy && { lane: policy.lane }),
    };
    const operation = request?.operation;
    if (
      policy?.trace !== "method" &&
      isSessionMethod(name) &&
      typeof operation === "string" &&
      operation.length <= 64 &&
      isTraceSessionOperation(operation)
    )
      context.operation = operation;
    const sessionId = request?.sessionId;
    if (
      context.operation !== "schedule-list" &&
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      sessionId.length <= 256
    )
      context.session = this.#sessionTraceId(sessionId);
    if (this.#active.size < MAX_TRACKED_REQUESTS) this.#active.add(context);
    this.#activeCount++;
    const controlRequestId =
      name === RUNTIME_METHODS.sessionRequest ? request?.requestId : undefined;
    let finished = false;
    return (response, observation) => {
      if (this.#closed || finished) return;
      finished = true;
      const now = this.#clock.monotonic();
      // A blocking request can complete before Node runs the overdue timer.
      if (!this.#sleeping(now)) this.#checkStall(now, context);
      this.#active.delete(context);
      this.#activeCount--;
      const result = localRuntimeRequestResult(context, response, observation);
      this.trace.record({
        kind: "request",
        ...context,
        durationMs: now - started,
        ...(policy && now - started >= policy.timeoutMs && { budgetExceeded: true }),
        ...result,
      });
      if (result.outcome === "refused") {
        const event = controlDeliveryTrace(controlRequestId, {
          stage: "runtime-refused",
          operation: context.operation,
          reason: result.reason,
        });
        if (event) this.trace.record(event);
      }
    };
  }

  record(event: LocalRuntimeTraceEvent) {
    if (!this.#closed) this.trace.record(event);
  }

  #sessionTraceId(id: string) {
    return createHmac("sha256", this.#sessionKey).update(id).digest("hex").slice(0, 16);
  }

  recordSessionSnapshotRead(id: string, event: Omit<SessionSnapshotReadTrace, "session">) {
    if (id && id.length <= 256) this.record({ ...event, session: this.#sessionTraceId(id) });
  }

  recordDelegationAuthorizationPause(
    deviceId: string,
    source: DelegationAuthorizationSource,
  ): void {
    if (this.#closed || !deviceId || deviceId.length > 256) return;
    const device =
      deviceId === PROJECT_AGENT_LOCAL_OWNER || deviceId === "desktop-local"
        ? "local-owner"
        : createHmac("sha256", this.#deviceKey).update(deviceId).digest("hex").slice(0, 16);
    this.trace.record({
      kind: "delegation-pause",
      reason: "authorization-changed",
      source,
      device,
    });
  }

  #checkStall(now: number, finishing?: LocalRuntimeTraceContext) {
    const durationMs = now - this.#nextHeartbeat;
    if (durationMs <= STALL_THRESHOLD_MS) return;
    this.#nextHeartbeat = now + HEARTBEAT_MS;
    this.#expireStalls(now);
    this.#stalls.push({ at: now, durationMs });
    const active = finishing ? [finishing] : [];
    for (const context of this.#active) {
      if (active.length >= LOCAL_RUNTIME_TRACE_MAX_ACTIVE) break;
      if (context !== finishing) active.push(context);
    }
    this.trace.record({ kind: "stall", durationMs, active, activeCount: this.#activeCount });
  }

  #sampleHeartbeat(now: number) {
    // Sample the timer independently of request-triggered stall reports, which may
    // notice a late heartbeat before its callback runs.
    const delayMs = Math.max(0, now - this.#lastHeartbeat - HEARTBEAT_MS);
    this.#lastHeartbeat = now;
    if (this.#heartbeatDelays.length < MAX_HEARTBEAT_SAMPLES) this.#heartbeatDelays.push(delayMs);
    if (now - this.#windowStart < TRACE_WINDOW_MS) return;
    this.#windowStart = now;
    const delays = this.#heartbeatDelays.sort((left, right) => left - right);
    const samples = delays.length;
    this.trace.record({
      kind: "event-loop-delay",
      samples,
      p50Ms: delays[Math.ceil(samples * 0.5) - 1]!,
      p99Ms: delays[Math.ceil(samples * 0.99) - 1]!,
    });
    this.#heartbeatDelays.length = 0;
    this.onTraceWindow?.();
  }

  #expireStalls(now: number) {
    // Each stall restarts the heartbeat, bounding this window without retaining request data.
    while (this.#stalls[0] && now - this.#stalls[0].at > STALL_WINDOW_MS) this.#stalls.shift();
  }

  recentStalls(): StallSummary {
    this.#expireStalls(this.#clock.monotonic());
    return {
      count: this.#stalls.length,
      longestMs: this.#stalls.reduce((longest, stall) => Math.max(longest, stall.durationMs), 0),
    };
  }

  close() {
    if (this.#closed) return;
    const now = this.#clock.monotonic();
    // Closing right after waking, before the heartbeat ran, is not a stall either.
    if (!this.#sleeping(now)) this.#checkStall(now);
    this.#closed = true;
    this.#stopHeartbeat();
    this.#active.clear();
  }
}

let runtimeActivity: LocalRuntimeActivity | undefined;

export function localRuntimeTraceActive(): boolean {
  return runtimeActivity !== undefined;
}

export function recordLocalRuntimeTrace(event: LocalRuntimeTraceEvent) {
  if (!runtimeActivity) return;
  if (event.kind === "antigravity-worker-admission") {
    const correlation = correlateWorkerAdmission(event.stage, event.result, event.check);
    if (correlation) runtimeActivity.record({ ...event, ...correlation });
    return;
  }
  runtimeActivity.record(event);
}

export function recordSessionSnapshotRead(
  id: string,
  event: Omit<SessionSnapshotReadTrace, "session">,
) {
  runtimeActivity?.recordSessionSnapshotRead(id, event);
}

export function recordDelegationAuthorizationPause(
  deviceId: string,
  source: DelegationAuthorizationSource,
): void {
  runtimeActivity?.recordDelegationAuthorizationPause(deviceId, source);
}

/** Wall-clock time between [since] and [until] the computer slept; 0 before diagnostics start. */
export function localRuntimeSuspendedMs(since: number, until?: number): number {
  return runtimeActivity?.suspendedMs(since, until) ?? 0;
}

export function observeLocalRuntimePower(event: LocalRuntimePowerEvent) {
  runtimeActivity?.observePower(event);
}

export function recentLocalRuntimeStalls(): StallSummary {
  return runtimeActivity?.recentStalls() ?? { count: 0, longestMs: 0 };
}

/** [powerEvents]: the desktop's main process forwards the system's sleep and wake. */
export function startLocalRuntimeDiagnostics(
  dataDir: string,
  methodPolicy?: TraceMethodPolicy,
  powerEvents = false,
) {
  const trace = new LocalRuntimeTrace(dataDir);
  const catalogTrace = observeCatalogReadTrace((event) => trace.record(event));
  const activity = new LocalRuntimeActivity(trace, methodPolicy, catalogTrace.flush, systemClock, {
    powerEvents,
  });
  runtimeActivity = activity;
  const stopSqliteTrace = observeSqliteLockAcquisition((event) => trace.record(event));
  trace.record({ kind: "runtime", state: "started" });
  return {
    activity,
    close() {
      activity.close();
      if (runtimeActivity === activity) runtimeActivity = undefined;
      stopSqliteTrace();
      catalogTrace.close();
      return trace.close().catch(() => undefined);
    },
  };
}

/** The attached backend learns its profile directory in the first initialize request. */
export function initializeLocalRuntimeDiagnostics(
  value: unknown,
  methodPolicy?: TraceMethodPolicy,
  powerEvents = false,
) {
  const request = record(value);
  if (request?.jsonrpc !== "2.0" || request.method !== BACKEND_INITIALIZE) return;
  const dataDir = record(request.params)?.dataDir;
  if (typeof dataDir === "string" && isAbsolute(dataDir))
    return startLocalRuntimeDiagnostics(dataDir, methodPolicy, powerEvents);
}
