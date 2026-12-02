import { createHmac, randomBytes } from "node:crypto";
import { uptime } from "node:os";
import { isAbsolute } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { observeCatalogReadTrace } from "./catalog-read-trace";
import {
  isTraceMethod,
  isTraceSessionOperation,
  LOCAL_RUNTIME_TRACE_MAX_ACTIVE,
  LocalRuntimeTrace,
  type DelegationAuthorizationSource,
  type LocalRuntimeTraceContext,
  type LocalRuntimeTraceEvent,
} from "./local-runtime-trace";
import { BACKEND_INITIALIZE } from "./migration";
import { LOCAL_RUNTIME_SCOPE_SHADOW } from "./local-runtime-ipc";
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
/** A heartbeat gap this long with almost no CPU spent is the computer sleeping, not a block. */
const SUSPEND_GAP_MS = 30_000;
const SUSPEND_CPU_SHARE = 0.02;
const MAX_SUSPENSIONS = 256;
/** The longest heartbeat gap counted as awake time; a longer one is a sleep or a block. */
const AWAKE_STEP_MS = STALL_THRESHOLD_MS;

/** Clocks and the heartbeat, injectable so sleep can be simulated. */
export interface LocalRuntimeActivityClock {
  /** Wall clock, the same one the orchestration's progress timestamps use. */
  wall(): number;
  /** Stops while the computer sleeps on macOS and Linux; keeps counting on Windows. */
  monotonic(): number;
  /**
   * Time since boot, sleep included, unaffected by changing the system clock: os.uptime() reads
   * the boot time XNU shifts with each clock change on macOS, CLOCK_BOOTTIME on Linux and
   * GetTickCount64 on Windows. Whole seconds on macOS, enough for the 30-second gap.
   */
  boot(): number;
  /** CPU time this process has used, in milliseconds. */
  cpuMs(): number;
  /** Starts the heartbeat; returns the function that stops it. */
  heartbeat(tick: () => void, intervalMs: number): () => void;
}

const systemClock: LocalRuntimeActivityClock = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  boot: () => uptime() * 1000,
  cpuMs: () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  },
  heartbeat: (tick, intervalMs) => {
    const timer = setInterval(tick, intervalMs).unref();
    return () => clearInterval(timer);
  },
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
  // Boot time and CPU at the last heartbeat, to tell sleep from a blocked loop.
  #lastBoot: number;
  #lastCpu: number;
  /** Awake time counted heartbeat by heartbeat, and when it was last counted (monotonic). */
  #awake = 0;
  #awakeAt: number;
  /** Suspended stretches in wall time, oldest first. */
  #suspensions: { start: number; end: number }[] = [];

  constructor(
    private readonly trace: Pick<LocalRuntimeTrace, "record">,
    private readonly methodPolicy?: TraceMethodPolicy,
    private readonly onTraceWindow?: () => void,
    clock: LocalRuntimeActivityClock = systemClock,
  ) {
    this.#clock = clock;
    this.#nextHeartbeat = clock.monotonic() + HEARTBEAT_MS;
    this.#lastHeartbeat = this.#nextHeartbeat - HEARTBEAT_MS;
    this.#windowStart = this.#lastHeartbeat;
    this.#lastBoot = clock.boot();
    this.#lastCpu = clock.cpuMs();
    this.#awakeAt = this.#lastHeartbeat;
    this.#stopHeartbeat = clock.heartbeat(() => {
      const now = this.#clock.monotonic();
      if (!this.#resumedFromSuspension(now)) {
        this.#awake += Math.min(now - this.#awakeAt, AWAKE_STEP_MS);
        this.#checkStall(now);
        this.#sampleHeartbeat(now);
      }
      this.#awakeAt = now;
      this.#nextHeartbeat = now + HEARTBEAT_MS;
      this.#lastBoot = this.#clock.boot();
      this.#lastCpu = this.#clock.cpuMs();
    }, HEARTBEAT_MS);
  }

  /**
   * Whether the time since the last heartbeat was the computer sleeping: at least 30 seconds of
   * boot time with under 2% of it spent on CPU. Boot time includes sleep but not changes to the
   * system clock, so setting the clock is never taken for sleep. The stretch is recorded, ending
   * at the current wall time, and the heartbeat
   * restarts, so it never counts as a stall or an event-loop delay. A real block keeps the CPU
   * busy, and a short wait on synchronous I/O stays under 30 seconds; both are still recorded.
   */
  #resumedFromSuspension(now: number): boolean {
    const boot = this.#clock.boot();
    const gap = boot - this.#lastBoot;
    if (gap < SUSPEND_GAP_MS || this.#clock.cpuMs() - this.#lastCpu >= gap * SUSPEND_CPU_SHARE)
      return false;
    const wall = this.#clock.wall();
    this.#suspensions.push({ start: wall - gap, end: wall });
    if (this.#suspensions.length > MAX_SUSPENSIONS) this.#suspensions.shift();
    this.#lastBoot = boot;
    this.#lastCpu = this.#clock.cpuMs();
    this.#awakeAt = now;
    this.#nextHeartbeat = now + HEARTBEAT_MS;
    this.#lastHeartbeat = now;
    return true;
  }

  /** Wall-clock milliseconds between [since] and [until] that the computer spent suspended. */
  suspendedMs(since: number, until = Infinity): number {
    let total = 0;
    for (const { start, end } of this.#suspensions)
      total += Math.max(0, Math.min(end, until) - Math.max(start, since));
    return total;
  }

  /**
   * Awake time in milliseconds on a clock of its own. A heartbeat gap counts at most 2 seconds,
   * so a sleep shorter than the 30 seconds that marks a suspension does not count either.
   */
  awakeMs(): number {
    return this.#awake + Math.min(this.#clock.monotonic() - this.#awakeAt, AWAKE_STEP_MS);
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
    if (!this.#resumedFromSuspension(started)) this.#checkStall(started);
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
      context.session = createHmac("sha256", this.#sessionKey)
        .update(sessionId)
        .digest("hex")
        .slice(0, 16);
    if (this.#active.size < MAX_TRACKED_REQUESTS) this.#active.add(context);
    this.#activeCount++;
    let finished = false;
    return (response, observation) => {
      if (this.#closed || finished) return;
      finished = true;
      const now = this.#clock.monotonic();
      // A blocking request can complete before Node runs the overdue timer.
      if (!this.#resumedFromSuspension(now)) this.#checkStall(now, context);
      this.#active.delete(context);
      this.#activeCount--;
      this.trace.record({
        kind: "request",
        ...context,
        durationMs: now - started,
        ...(policy && now - started >= policy.timeoutMs && { budgetExceeded: true }),
        ...localRuntimeRequestResult(context, response, observation),
      });
    };
  }

  record(event: LocalRuntimeTraceEvent) {
    if (!this.#closed) this.trace.record(event);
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
    if (!this.#resumedFromSuspension(now)) this.#checkStall(now);
    this.#closed = true;
    this.#stopHeartbeat();
    this.#active.clear();
  }
}

let runtimeActivity: LocalRuntimeActivity | undefined;

export function recordLocalRuntimeTrace(event: LocalRuntimeTraceEvent) {
  runtimeActivity?.record(event);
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

/** Awake milliseconds on the runtime's own clock; undefined before diagnostics start. */
export function localRuntimeAwakeMs(): number | undefined {
  return runtimeActivity?.awakeMs();
}

export function recentLocalRuntimeStalls(): StallSummary {
  return runtimeActivity?.recentStalls() ?? { count: 0, longestMs: 0 };
}

export function startLocalRuntimeDiagnostics(dataDir: string, methodPolicy?: TraceMethodPolicy) {
  const trace = new LocalRuntimeTrace(dataDir);
  const catalogTrace = observeCatalogReadTrace((event) => trace.record(event));
  const activity = new LocalRuntimeActivity(trace, methodPolicy, catalogTrace.flush);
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
) {
  const request = record(value);
  if (request?.jsonrpc !== "2.0" || request.method !== BACKEND_INITIALIZE) return;
  const dataDir = record(request.params)?.dataDir;
  if (typeof dataDir === "string" && isAbsolute(dataDir))
    return startLocalRuntimeDiagnostics(dataDir, methodPolicy);
}
