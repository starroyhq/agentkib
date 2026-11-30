import type { SessionScopeShadowTrace } from "@agentkib/backend/local-runtime-trace";
import {
  REMOTE_ERROR_CONTRACT,
  SESSION_SCOPE_PROOF_CAPABILITY,
  SESSION_SCOPE_REFUSAL_REASONS,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";

const operations = ["read-state", "live", "capabilities", "events", "session-image"] as const;
export type ShadowScopeOperation = (typeof operations)[number];
export type ShadowScopeOutcome = Exclude<SessionScopeShadowTrace["outcome"], "inconclusive">;
type Tier = NonNullable<SessionScopeShadowTrace["tier"]>;
type Refusal = NonNullable<SessionScopeShadowTrace["refusal"]>;
type ShadowTrace = Omit<SessionScopeShadowTrace, "tier" | "outcome"> & {
  tier: Tier;
  outcome: ShadowScopeOutcome;
};

// The shadow is dormant against runtimes that do not yet advertise the scoped wire format.
const maxPending = 4;
const deadlineMs = 5_000;

export interface ShadowScopeClaim {
  workspaces: "registered" | readonly string[];
  agents?: readonly string[];
  expect?: { workspaceId: string };
}

export interface ShadowScopeEnvelope {
  host: {
    request: { operation: "catalog-scope"; sessionId: string };
    scope: ShadowScopeClaim;
  };
}

type Authority = { stamp: string; claim: ShadowScopeClaim; tier: Tier };
type ScopeReply =
  | { kind: "unknown"; stamp: ScopeStamp }
  | { kind: "skipped" | "window" }
  | { kind: "refused"; stamp: ScopeStamp; reason: Refusal }
  | { kind: "proof"; stamp: ScopeStamp; agent: string; workspaceId: string; changed: boolean };

interface Pending {
  operation: ShadowScopeOperation;
  sessionId: string;
  boot: string;
  authority: Authority;
  authorize: () => Authority;
  watermark?: ScopeStamp;
  current?: { allowed: boolean };
  timer: ReturnType<typeof setTimeout>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function scopeStamp(value: unknown): ScopeStamp | undefined {
  if (!record(value)) return;
  const { boot, registry, attribution } = value;
  if (identifier(boot) && version(registry) && version(attribution))
    return { boot, registry, attribution };
}

function authorityOf(authorize: () => Authority): Authority | undefined {
  const { stamp, claim, tier } = authorize();
  if (
    typeof stamp !== "string" ||
    !stamp ||
    (claim.workspaces !== "registered" &&
      (!Array.isArray(claim.workspaces) ||
        claim.workspaces.length > 21_000 ||
        !claim.workspaces.every(identifier))) ||
    (claim.agents !== undefined &&
      (!Array.isArray(claim.agents) ||
        claim.agents.length > 64 ||
        !claim.agents.every(identifier))) ||
    (claim.expect !== undefined && !identifier(claim.expect.workspaceId))
  )
    return;
  return {
    stamp,
    tier,
    claim: {
      workspaces: claim.workspaces === "registered" ? "registered" : [...claim.workspaces],
      ...(claim.agents && { agents: [...claim.agents] }),
      ...(claim.expect && { expect: { workspaceId: claim.expect.workspaceId } }),
    },
  };
}

function parseReply(value: unknown, sessionId: string): ScopeReply {
  if (!record(value) || !record(value.scope) || !record(value.result)) return { kind: "skipped" };
  const stamp = scopeStamp(value.scope);
  const session = value.scope.session;
  const metadata = value.result.session;
  if (
    !stamp ||
    !record(session) ||
    session.requested !== sessionId ||
    session.canonical !== sessionId ||
    session.registered !== true ||
    !identifier(session.agent) ||
    !identifier(session.workspaceId) ||
    (session.changed !== undefined && session.changed !== true) ||
    value.result.handled !== true ||
    !record(metadata) ||
    metadata.id !== session.canonical ||
    metadata.agent !== session.agent ||
    metadata.workspace_id !== session.workspaceId ||
    metadata.workspaceRegistered !== true
  )
    return { kind: "skipped" };
  return {
    kind: "proof",
    stamp,
    agent: session.agent,
    workspaceId: session.workspaceId,
    changed: session.changed === true,
  };
}

function parseFault(error: unknown): ScopeReply {
  if (!(error instanceof RuntimeRequestError) || !record(error.data)) return { kind: "skipped" };
  const { detail, stage, scope, scopeReason } = error.data;
  const changed = REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc;
  const denied = REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc;
  const stamp = scopeStamp(scope);
  if (error.code === changed.rpcCode && detail === changed.detail)
    return stamp ? { kind: "unknown", stamp } : { kind: "skipped" };
  if (error.code !== denied.rpcCode || detail !== denied.detail || stage !== "not-dispatched")
    return { kind: "skipped" };
  const reason = SESSION_SCOPE_REFUSAL_REASONS.find((entry) => entry === scopeReason);
  if (!stamp) return { kind: "skipped" };
  return reason ? { kind: "refused", stamp, reason } : { kind: "unknown", stamp };
}

function permits(claim: ShadowScopeClaim, workspaceId: string, agent: string): boolean {
  return (
    (claim.workspaces === "registered" || claim.workspaces.includes(workspaceId)) &&
    (!claim.agents || claim.agents.includes(agent)) &&
    (!claim.expect || claim.expect.workspaceId === workspaceId)
  );
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  const values = new Set(left);
  return values.size === new Set(right).size && right.every((value) => values.has(value));
}

function sameClaim(left: ShadowScopeClaim, right: ShadowScopeClaim): boolean {
  return (
    (left.workspaces === "registered" || right.workspaces === "registered"
      ? left.workspaces === right.workspaces
      : sameValues(left.workspaces, right.workspaces)) &&
    (left.agents && right.agents
      ? sameValues(left.agents, right.agents)
      : left.agents === right.agents) &&
    left.expect?.workspaceId === right.expect?.workspaceId
  );
}

function sampleAuthority(authorize: () => Authority): Authority | undefined {
  try {
    return authorityOf(authorize);
  } catch {
    // An unavailable grant cannot bind the comparison to an authorization epoch.
  }
}

function sameAuthority(before: Authority, after?: Authority): boolean {
  return (
    !!after &&
    before.tier === after.tier &&
    before.stamp === after.stamp &&
    sameClaim(before.claim, after.claim)
  );
}

function sameWatermark(left?: ScopeStamp, right?: ScopeStamp): boolean {
  return left && right
    ? left.boot === right.boot &&
        left.registry === right.registry &&
        left.attribution === right.attribution
    : left === right;
}

export class SessionScopeShadow {
  readonly #pending = new Map<object, Pending>();
  #active = 0;

  constructor(
    readonly options: {
      runtime(): { boot?: string; capabilities: readonly string[] } | undefined;
      watermark(): ScopeStamp | undefined;
      request(input: ShadowScopeEnvelope): Promise<unknown>;
      record(event: ShadowTrace): void;
    },
  ) {}

  begin(
    key: object,
    operation: ShadowScopeOperation,
    sessionId: string,
    authorize: () => Authority,
  ): void {
    const boot = this.#runtimeBoot();
    if (
      !boot ||
      this.#pending.has(key) ||
      !operations.includes(operation) ||
      !identifier(sessionId)
    )
      return;
    const authority = sampleAuthority(authorize);
    if (!authority) return;
    const watermark = this.#watermark(boot);
    if (!watermark || this.#pending.size >= maxPending || this.#active >= maxPending) {
      this.#record(operation, authority.tier, "skipped");
      return;
    }
    const timer = setTimeout(
      () => this.#finish(key, this.#sameWindow(pending) ? "skipped" : "window"),
      deadlineMs,
    );
    timer.unref?.();
    const pending: Pending = {
      operation,
      sessionId,
      boot,
      authorize,
      authority,
      watermark,
      timer,
    };
    this.#pending.set(key, pending);
  }

  complete(key: object, decision: boolean | undefined): void {
    const pending = this.#pending.get(key);
    if (!pending || pending.current) return;
    if (!this.#sameWindow(pending)) {
      this.#finish(key, "window");
      return;
    }
    if (decision === undefined || this.#active >= maxPending) {
      this.#finish(key, "skipped");
      return;
    }
    pending.current = { allowed: decision };
    // The route has already written its response. Use the scoped metadata path
    // without re-running the foreground operation or reserving its IPC slot.
    const { authority, sessionId } = pending;
    const envelope: ShadowScopeEnvelope = {
      host: { request: { operation: "catalog-scope", sessionId }, scope: authority.claim },
    };
    this.#active++;
    // Keep the slot until the actual RPC settles, even when the comparison times out.
    void Promise.resolve()
      .then(async (): Promise<ScopeReply> => {
        if (this.#pending.get(key) !== pending || !this.#sameWindow(pending))
          return { kind: "window" };
        return parseReply(await this.options.request(envelope), sessionId);
      })
      .catch(parseFault)
      .then((reply) => this.#reply(key, pending, reply));
  }

  cancel(key: object): void {
    const pending = this.#pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(key);
  }

  #runtimeBoot(): string | undefined {
    try {
      const runtime = this.options.runtime();
      if (
        identifier(runtime?.boot) &&
        runtime.capabilities.includes(SESSION_SCOPE_PROOF_CAPABILITY)
      )
        return runtime.boot;
    } catch {
      // Diagnostics must not affect the existing request, even if the runtime is closing.
    }
  }

  #watermark(boot: string): ScopeStamp | undefined {
    try {
      const stamp = this.options.watermark();
      if (stamp?.boot === boot) return stamp;
    } catch {
      // An unavailable replica only prevents comparison.
    }
  }

  #reply(key: object, pending: Pending, reply: ScopeReply): void {
    this.#active--;
    if (this.#pending.get(key) !== pending) return;
    if (
      !this.#sameWindow(pending) ||
      reply.kind === "window" ||
      ("stamp" in reply && !sameWatermark(pending.watermark, reply.stamp)) ||
      (reply.kind === "proof" && reply.changed)
    ) {
      this.#finish(key, "window");
      return;
    }
    if (!("stamp" in reply) || reply.kind === "unknown") {
      this.#finish(key, "skipped");
      return;
    }
    // A shadow outcome may only go to the trace. It must never update the
    // replica or invalidate streams that the foreground request relies on.
    if (
      reply.kind === "proof" &&
      !permits(pending.authority.claim, reply.workspaceId, reply.agent)
    ) {
      this.#finish(key, "skipped");
      return;
    }
    const refusal = reply.kind === "refused" ? reply.reason : undefined;
    const current = pending.current!.allowed;
    const shadow = refusal === undefined;
    this.#finish(
      key,
      current === shadow ? "match" : shadow ? "shadow-wider" : "current-wider",
      refusal,
    );
  }

  #sameWindow(pending: Pending): boolean {
    return (
      this.#runtimeBoot() === pending.boot &&
      sameWatermark(pending.watermark, this.#watermark(pending.boot)) &&
      sameAuthority(pending.authority, sampleAuthority(pending.authorize))
    );
  }

  #finish(key: object, outcome: ShadowScopeOutcome, refusal?: Refusal): void {
    const pending = this.#pending.get(key);
    if (!pending) return;
    this.cancel(key);
    this.#record(pending.operation, pending.authority.tier, outcome, refusal);
  }

  #record(
    operation: ShadowScopeOperation,
    tier: Tier,
    outcome: ShadowScopeOutcome,
    refusal?: Refusal,
  ): void {
    try {
      this.options.record({
        kind: "session-scope-shadow",
        operation,
        tier,
        outcome,
        ...(refusal && { refusal }),
      });
    } catch {
      // Recording is best effort and owns no user response.
    }
  }
}
