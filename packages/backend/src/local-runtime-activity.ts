import { createHmac, randomBytes } from "node:crypto";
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
  #nextHeartbeat = performance.now() + HEARTBEAT_MS;
  #lastHeartbeat = this.#nextHeartbeat - HEARTBEAT_MS;
  #windowStart = this.#lastHeartbeat;
  #heartbeatDelays: number[] = [];
  #timer: NodeJS.Timeout;
  #closed = false;

  constructor(
    private readonly trace: Pick<LocalRuntimeTrace, "record">,
    private readonly methodPolicy?: TraceMethodPolicy,
    private readonly onTraceWindow?: () => void,
  ) {
    this.#timer = setInterval(() => {
      const now = performance.now();
      this.#checkStall(now);
      this.#sampleHeartbeat(now);
      this.#nextHeartbeat = now + HEARTBEAT_MS;
    }, HEARTBEAT_MS).unref();
  }

  beginRequest(value: unknown): FinishRequest | undefined {
    const request = record(value);
    return request?.jsonrpc === "2.0" && typeof request.method === "string"
      ? this.begin(request.method, request.params)
      : this.begin("other");
  }

  begin(method: unknown, input?: unknown): FinishRequest | undefined {
    if (this.#closed || typeof method !== "string") return;
    const started = performance.now();
    this.#checkStall(started);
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
      const now = performance.now();
      // A blocking request can complete before Node runs the overdue timer.
      this.#checkStall(now, context);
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
    this.#expireStalls(performance.now());
    return {
      count: this.#stalls.length,
      longestMs: this.#stalls.reduce((longest, stall) => Math.max(longest, stall.durationMs), 0),
    };
  }

  close() {
    if (this.#closed) return;
    this.#checkStall(performance.now());
    this.#closed = true;
    clearInterval(this.#timer);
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
