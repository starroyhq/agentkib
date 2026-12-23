import {
  REMOTE_ERROR_CONTRACT,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
  type ScopeStamp,
  type SessionScopeBinding,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";

export function supportsScopedHttpReads(runtime?: { capabilities: readonly string[] }) {
  return (
    runtime?.capabilities.includes(SESSION_SCOPE_PROOF_CAPABILITY) === true &&
    runtime.capabilities.includes(SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY)
  );
}

export class ScopedSessionReadError extends Error {
  constructor(
    readonly refusal:
      | "refused"
      | "scope-changed"
      | "scope-unavailable"
      | "access-changed"
      | "stale-boot",
  ) {
    super(refusal);
  }
}

export interface ScopedSessionReadResult {
  binding: SessionScopeBinding;
  result: unknown;
  assertCurrent(): void;
}

export interface ScopedSessionRead {
  refresh?(): ScopedSessionRead;
  execute(
    request: (claim: SessionScopeClaim) => Promise<unknown>,
  ): Promise<ScopedSessionReadResult>;
}

interface ScopedReadOptions {
  enabled: boolean;
  sessionId: string;
  authorize(): { stamp: string; claim: SessionScopeClaim };
  runtime(): { boot?: string; capabilities: readonly string[] } | undefined;
  watermark(): ScopeStamp | undefined;
  observe(stamp: ScopeStamp): void;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function copyClaim(claim: SessionScopeClaim): SessionScopeClaim {
  return {
    workspaces: claim.workspaces === "registered" ? "registered" : [...claim.workspaces],
    ...(claim.agents && { agents: [...claim.agents] }),
    ...(claim.expect && { expect: { ...claim.expect } }),
  };
}

function permits(claim: SessionScopeClaim, binding: SessionScopeBinding): boolean {
  return (
    (claim.workspaces === "registered" || claim.workspaces.includes(binding.workspaceId)) &&
    (!claim.agents || claim.agents.includes(binding.agent)) &&
    (!claim.expect || claim.expect.workspaceId === binding.workspaceId)
  );
}

function parseProof(
  reply: unknown,
  sessionId: string,
  boot: string,
): { stamp: ScopeStamp; binding: SessionScopeBinding; result: unknown } {
  if (!record(reply) || !record(reply.scope) || !Object.hasOwn(reply, "result"))
    throw new ScopedSessionReadError("scope-changed");

  const { boot: proofBoot, registry, attribution, session, changed } = reply.scope;
  if (identifier(proofBoot) && proofBoot !== boot) throw new ScopedSessionReadError("stale-boot");
  if (
    proofBoot !== boot ||
    !version(registry) ||
    !version(attribution) ||
    changed !== undefined ||
    reply.scope.workspaces !== undefined ||
    !record(session) ||
    session.requested !== sessionId ||
    session.canonical !== sessionId ||
    session.registered !== true ||
    session.changed !== undefined ||
    !identifier(session.agent) ||
    !identifier(session.workspaceId)
  )
    throw new ScopedSessionReadError("scope-changed");

  return {
    stamp: { boot, registry, attribution },
    binding: {
      requested: sessionId,
      canonical: sessionId,
      registered: true,
      agent: session.agent,
      workspaceId: session.workspaceId,
    },
    result: reply.result,
  };
}

export function scopedRpcRefusal(error: unknown): ScopedSessionReadError | undefined {
  if (error instanceof RuntimeRequestError && record(error.data)) {
    const refused = REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc;
    const changed = REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc;
    if (error.code === refused.rpcCode && error.data.detail === refused.detail)
      return new ScopedSessionReadError("refused");
    if (error.code === changed.rpcCode && error.data.detail === changed.detail)
      return new ScopedSessionReadError(
        error.data.scopeReadUnavailable === true ? "scope-unavailable" : "scope-changed",
      );
  }
}

/**
 * Choose the scoped path once, before dispatch. No scoped result or error can ask
 * the caller to fall back to an unclaimed read.
 */
export function beginScopedSessionRead(options: ScopedReadOptions): ScopedSessionRead | undefined {
  if (!options.enabled) return;
  const initialRuntime = options.runtime();
  if (!supportsScopedHttpReads(initialRuntime)) return;
  const boot = initialRuntime?.boot;
  const before = options.authorize();
  if (!identifier(boot)) throw new ScopedSessionReadError("stale-boot");
  const claim = copyClaim(before.claim);

  function reauthorize() {
    const current = options.authorize();
    if (options.runtime()?.boot !== boot) throw new ScopedSessionReadError("stale-boot");
    if (current.stamp !== before.stamp) throw new ScopedSessionReadError("access-changed");
    return current.claim;
  }

  return {
    refresh() {
      if (options.runtime()?.boot !== boot) throw new ScopedSessionReadError("stale-boot");
      const renewed = beginScopedSessionRead(options);
      if (!renewed) throw new ScopedSessionReadError("stale-boot");
      return renewed;
    },
    async execute(request) {
      reauthorize();
      let reply: unknown;
      try {
        reply = await request(copyClaim(claim));
      } catch (error) {
        reauthorize();
        throw scopedRpcRefusal(error) ?? error;
      }
      const current = reauthorize();
      const { stamp, binding, result } = parseProof(reply, options.sessionId, boot);
      const checkProof = (current: SessionScopeClaim) => {
        const watermark = options.watermark();
        // A notification or newer reply can reach this host before an older reply.
        if (
          !permits(claim, binding) ||
          !permits(current, binding) ||
          (watermark?.boot === boot &&
            (stamp.registry < watermark.registry || stamp.attribution < watermark.attribution))
        )
          throw new ScopedSessionReadError("scope-changed");
      };
      checkProof(current);
      options.observe(stamp);
      return {
        binding,
        result,
        assertCurrent() {
          checkProof(reauthorize());
        },
      };
    },
  };
}
