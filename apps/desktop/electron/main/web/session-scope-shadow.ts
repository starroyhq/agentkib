import type { ScopeStamp } from "@agentkib/runtime-protocol";

const operations = ["read-state", "live", "capabilities", "events", "session-image"] as const;
export type ShadowScopeOperation = (typeof operations)[number];
export type ShadowScopeOutcome = "match" | "shadow-wider" | "current-wider" | "inconclusive";

// The shadow is dormant against runtimes that do not yet advertise the scoped wire format.
const capability = "session-scope-proof";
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

type Authority = { stamp: string; claim: ShadowScopeClaim };
type ScopeReply =
  | { kind: "inconclusive" }
  | { kind: "proof"; stamp: ScopeStamp; agent: string; workspaceId: string; changed: boolean };

interface Pending {
  operation: ShadowScopeOperation;
  sessionId: string;
  boot: string;
  authority: Authority;
  authorize: () => Authority;
  watermark?: ScopeStamp;
  current?: { allowed: boolean; authority?: Authority; watermark?: ScopeStamp };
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
  const { stamp, claim } = authorize();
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
    claim: {
      workspaces: claim.workspaces === "registered" ? "registered" : [...claim.workspaces],
      ...(claim.agents && { agents: [...claim.agents] }),
      ...(claim.expect && { expect: { workspaceId: claim.expect.workspaceId } }),
    },
  };
}

function parseReply(value: unknown, sessionId: string): ScopeReply {
  if (!record(value) || !record(value.scope) || !record(value.result))
    return { kind: "inconclusive" };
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
    return { kind: "inconclusive" };
  return {
    kind: "proof",
    stamp,
    agent: session.agent,
    workspaceId: session.workspaceId,
    changed: session.changed === true,
  };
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
  return !!after && before.stamp === after.stamp && sameClaim(before.claim, after.claim);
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
  #watermark?: ScopeStamp;

  constructor(
    readonly options: {
      runtime(): { boot?: string; capabilities: readonly string[] } | undefined;
      request(input: ShadowScopeEnvelope): Promise<unknown>;
      record(event: {
        kind: "session-scope-shadow";
        operation: ShadowScopeOperation;
        outcome: ShadowScopeOutcome;
      }): void;
    },
  ) {}

  begin(
    key: object,
    operation: ShadowScopeOperation,
    sessionId: string,
    authorize: () => Authority,
  ): void {
    const boot = this.#runtimeBoot();
    if (!boot || this.#pending.has(key) || !operations.includes(operation)) return;
    if (this.#pending.size >= maxPending || this.#active >= maxPending || !identifier(sessionId)) {
      this.#record(operation, "inconclusive");
      return;
    }
    const authority = sampleAuthority(authorize);
    if (authority === undefined) {
      this.#record(operation, "inconclusive");
      return;
    }
    const timer = setTimeout(() => this.#finish(key, "inconclusive"), deadlineMs);
    timer.unref?.();
    const pending: Pending = {
      operation,
      sessionId,
      boot,
      authorize,
      authority,
      watermark: this.#watermark?.boot === boot ? this.#watermark : undefined,
      timer,
    };
    this.#pending.set(key, pending);
  }

  complete(key: object, decision: boolean | undefined): void {
    const pending = this.#pending.get(key);
    if (!pending || pending.current) return;
    if (decision === undefined || this.#active >= maxPending || !this.#sameWindow(pending)) {
      this.#finish(key, "inconclusive");
      return;
    }
    pending.current = { allowed: decision, watermark: this.#watermark };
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
          return { kind: "inconclusive" };
        return parseReply(await this.options.request(envelope), sessionId);
      })
      // Ordinary RPC faults carry no proof. Access changes invalidate the observation,
      // and an unstamped scope refusal cannot distinguish a different observation window.
      .catch((): ScopeReply => ({ kind: "inconclusive" }))
      .then((reply) => this.#reply(key, pending, reply));
  }

  observe(value: unknown): void {
    const stamp = scopeStamp(value);
    if (stamp && stamp.boot === this.#runtimeBoot()) this.#remember(stamp);
  }

  #runtimeBoot(): string | undefined {
    try {
      const runtime = this.options.runtime();
      if (identifier(runtime?.boot) && runtime.capabilities.includes(capability))
        return runtime.boot;
    } catch {
      // Diagnostics must not affect the existing request, even if the runtime is closing.
    }
  }

  #remember(stamp: ScopeStamp): void {
    const known = this.#watermark;
    this.#watermark =
      known?.boot === stamp.boot
        ? {
            boot: stamp.boot,
            registry: Math.max(known.registry, stamp.registry),
            attribution: Math.max(known.attribution, stamp.attribution),
          }
        : stamp;
  }

  #reply(key: object, pending: Pending, reply: ScopeReply): void {
    this.#active--;
    if (this.#pending.get(key) !== pending) return;
    if (reply.kind === "proof" && reply.stamp.boot === this.#runtimeBoot())
      this.#remember(reply.stamp);
    const current = pending.current!;
    const shadow = this.#decision(pending, reply, current.watermark);
    this.#finish(
      key,
      shadow === undefined
        ? "inconclusive"
        : current.allowed === shadow
          ? "match"
          : shadow
            ? "shadow-wider"
            : "current-wider",
    );
  }

  #sameWindow(pending: Pending): boolean {
    const current = this.#watermark?.boot === pending.boot ? this.#watermark : undefined;
    return (
      this.#runtimeBoot() === pending.boot &&
      sameWatermark(pending.watermark, current) &&
      sameAuthority(pending.authority, sampleAuthority(pending.authorize))
    );
  }

  #decision(pending: Pending, reply: ScopeReply, egressWatermark?: ScopeStamp) {
    const { authority, watermark } = pending;
    if (
      reply.kind !== "proof" ||
      reply.changed ||
      !watermark ||
      !sameWatermark(watermark, reply.stamp) ||
      !sameWatermark(watermark, egressWatermark) ||
      !this.#sameWindow(pending)
    )
      return;
    return permits(authority.claim, reply.workspaceId, reply.agent);
  }

  #finish(key: object, outcome: ShadowScopeOutcome): void {
    const pending = this.#pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(key);
    this.#record(pending.operation, outcome);
  }

  #record(operation: ShadowScopeOperation, outcome: ShadowScopeOutcome): void {
    try {
      this.options.record({ kind: "session-scope-shadow", operation, outcome });
    } catch {
      // Recording is best effort and owns no user response.
    }
  }
}
