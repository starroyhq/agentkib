import {
  REMOTE_ERROR_CONTRACT,
  sessionCollection,
  type ScopeStamp,
  type ScopedSessionReply,
  type SessionScopeBinding,
  type SessionScopeClaim,
  type SessionScopeProof,
  type SessionScopeRefusalReason,
  type SessionSubscription,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import { parameters, RpcFault } from "../rpc";
import type { ScopeWatch } from "../scope-versions";
import { isCatalogRecord } from "../session-catalog-stream";
import type { HostSessionRequest } from "./routing";

const identifier = z.string().min(1).max(256);
export const sessionScopeClaimSchema = z.strictObject({
  workspaces: z.union([z.literal("registered"), z.array(identifier).max(21_000)]),
  agents: z.array(identifier).max(64).optional(),
  expect: z.strictObject({ workspaceId: identifier }).optional(),
});

const subscriptionRequest = z.strictObject({
  operation: z.literal("subscribe"),
  sessionId: identifier,
  afterCursor: z.string().max(1024).optional(),
});
const workspaceHostOptions: Partial<Record<NonNullable<HostSessionRequest["target"]>, true>> = {
  "claude-code": true,
};

// Treat operations with secondary or machine-wide targets as unsupported until
// they can prove those targets as well. The unscoped request path still handles them.
const sessionReads = new Set([
  "live",
  "events",
  "history-outline",
  "history-summary",
  "history-projection-features",
  "desktop-events",
  "catalog-scope",
  "capabilities",
  "inspect",
  "settings-state",
  "queue-list",
  "context",
  "resume-command",
  "usage",
  "goal",
  "resources",
  "session-directory",
  "session-image",
  "read-state",
  "subagents",
  "subagent-events",
  "provider-validate-control",
]);

const sessionWrites = new Set([
  "send",
  "steer",
  "stop",
  "approve",
  "answer",
  "queue-add",
  "queue-update",
  "queue-pause",
  "queue-resume",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "queue-steer",
  "rename",
  "settings",
  "settings-prepare",
  "open-model-picker",
  "usage-limit-continue",
  "usage-limit-cancel",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "archive",
  "unarchive",
  "delete",
  "fork",
  "compact",
  "terminals-clean",
  "release",
  "resume",
  "reconcile",
  "read-state-update",
  "approval-audit-expired",
  "session-pin",
  "adopt-terminal",
  "handover-terminal",
  "schedule-continue",
  "schedule-dispatch",
  "schedule-pause",
  "schedule-prepare",
  "schedule-recover",
  "schedule-resume",
]);

type Target = {
  mode: "read" | "write" | "subscribe";
  sessionId?: string;
  workspaceId?: string;
  agent?: string;
};

type ScopeRow = {
  id: string;
  workspace_id: string;
  agent: string;
  workspaceRegistered: boolean;
  nativeId?: string;
};

type BindingRefusal = "alias" | "binding-conflict";
type ScopeLookup = { session: ScopeRow | null; refusal?: BindingRefusal };

export function checkedCatalogScope(
  scope: ScopeLookup,
  indexed: Pick<ScopeRow, "agent" | "workspace_id"> | null,
  ...bound: ({ agent: string; workspace_id: string | null } | null | undefined)[]
): ScopeLookup {
  const { session } = scope;
  // Some dispatches select the provider from the exact indexed ID. Conflicting
  // managed and indexed records can't prove that the handler will use this binding.
  if (
    session &&
    ((indexed &&
      (session.agent !== indexed.agent ||
        (session.workspace_id !== indexed.workspace_id &&
          !sessionCollection(indexed.workspace_id)))) ||
      bound.some(
        (source) =>
          source &&
          (session.agent !== source.agent || session.workspace_id !== source.workspace_id),
      ))
  )
    return { session: null, refusal: "binding-conflict" };
  return scope;
}

type Evidence = {
  stamp: ScopeStamp;
  workspaceId: string;
  path: string;
  session?: SessionScopeBinding;
  nativeId?: string;
};

type Refusal = { stamp: ScopeStamp; reason: SessionScopeRefusalReason };

interface ScopeRequestOwner {
  stamp(): ScopeStamp;
  registration(id: string): string | false | undefined;
  session(id: string, captureNative: boolean): Promise<ScopeLookup>;
  watch(evidence: Evidence): ScopeWatch;
  catalog(claim: SessionScopeClaim): Promise<ScopedSessionReply>;
  subscribe(
    id: string,
    cursor: string | undefined,
    scope: ScopeWatch & { workspaceId: string; check(): Promise<boolean> },
  ): Promise<SessionSubscription>;
}

export type ScopeDispatchCheck = () => Promise<() => void>;

export function withScopeDispatch<T>(invoke: () => T, check?: ScopeDispatchCheck) {
  return check
    ? async () => {
        (await check())();
        return invoke();
      }
    : invoke;
}

function unauthorized(scope?: ScopeStamp, scopeReason?: SessionScopeRefusalReason) {
  const denial = REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc;
  return new RpcFault(denial.rpcCode, "AgentKib command failed", {
    detail: denial.detail,
    stage: "not-dispatched",
    ...(scope && { scope }),
    ...(scopeReason && { scopeReason }),
  });
}

function accessChanged(scope: ScopeStamp, scopeReadUnavailable = false) {
  const denial = REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc;
  return new RpcFault(denial.rpcCode, "AgentKib command failed", {
    detail: denial.detail,
    scope,
    ...(scopeReadUnavailable && { scopeReadUnavailable: true }),
  });
}

export function sessionScopeTarget(
  { target, request }: HostSessionRequest,
  stamp?: ScopeStamp,
): Target {
  const { operation } = request;
  if (typeof operation !== "string") throw unauthorized(stamp);
  const id = identifier.safeParse(request.workspaceId);
  if (request.workspaceId !== undefined && !id.success) throw unauthorized(stamp);
  const workspaceId = id.data;
  const read = sessionReads.has(operation);
  const write = sessionWrites.has(operation);
  if (read || write || operation === "subscribe") {
    const sub = operation === "subscribe";
    const call = request.call;
    const requested =
      operation === "provider-validate-control" && call && typeof call === "object"
        ? (call as Record<string, unknown>).sessionId
        : request.sessionId;
    const sessionId = identifier.safeParse(requested);
    if (!sessionId.success || (sub && target)) throw unauthorized(stamp);
    // The Claude target also routes explicit Codex and serial scheduling.
    const scheduledAgent = operation.startsWith("schedule-") ? request.agent : undefined;
    if (scheduledAgent !== undefined && !identifier.safeParse(scheduledAgent).success)
      throw unauthorized(stamp);
    return {
      mode: sub ? "subscribe" : read ? "read" : "write",
      sessionId: sessionId.data,
      workspaceId,
      agent: typeof scheduledAgent === "string" ? scheduledAgent : target,
    };
  }
  const workspaceRead =
    operation === "diff" ||
    (operation === "provider-options" && !target && identifier.safeParse(request.agent).success) ||
    (operation === "options" && target !== undefined && workspaceHostOptions[target]) ||
    operation === "provider-workspace-resources" ||
    operation === "workspace-resources";
  const workspaceWrite =
    operation === "create" ||
    operation === "provider-create" ||
    operation === "dsh-create" ||
    operation === "devin-create" ||
    (operation === "devin-terminal" && request.action === "trust");
  if (!workspaceId || (!workspaceRead && !workspaceWrite)) throw unauthorized(stamp);
  const agent =
    target ??
    (operation.startsWith("dsh-")
      ? "deepseek-harness"
      : operation.startsWith("devin-")
        ? "devin"
        : typeof request.agent === "string"
          ? request.agent
          : undefined);
  return { mode: workspaceRead ? "read" : "write", workspaceId, agent };
}

function projectScopedResult(operation: unknown, result: unknown, workspaceId: string): unknown {
  if (
    (operation !== "provider-options" && operation !== "options") ||
    !isCatalogRecord(result) ||
    !Array.isArray(result.workspaces)
  )
    return result;
  // Some Providers include a machine-wide workspace picker even when their options
  // were read for a particular workspace. Only this request's target has a proof.
  return {
    ...result,
    workspaces: result.workspaces.filter((row) => isCatalogRecord(row) && row.id === workspaceId),
  };
}

function sameStamp(left: ScopeStamp, right: ScopeStamp): boolean {
  return (
    left.boot === right.boot &&
    left.registry === right.registry &&
    left.attribution === right.attribution
  );
}

function sameBinding(before: Evidence, after: Evidence): boolean {
  return (
    before.stamp.boot === after.stamp.boot &&
    before.workspaceId === after.workspaceId &&
    before.path === after.path &&
    before.session?.canonical === after.session?.canonical &&
    before.session?.agent === after.session?.agent
  );
}

async function prove(
  owner: ScopeRequestOwner,
  claim: SessionScopeClaim,
  target: Target,
  watch?: ScopeWatch,
): Promise<Evidence | Refusal | undefined> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stamp = owner.stamp();
    const requested = target.sessionId;
    const binding = requested ? await owner.session(requested, !watch) : undefined;
    if (watch ? !watch.current() : !sameStamp(stamp, owner.stamp())) {
      if (watch) return;
      continue;
    }
    // The existing scope resolver may suppress a native alias. Never dispatch
    // against one ID with a proof for a differently routed ID.
    if (binding?.refusal) return { stamp, reason: binding.refusal };
    const row = binding?.session;
    if (requested) {
      // Missing evidence (for example, an incomplete native index) proves no stable refusal.
      if (!row) return;
      if (row.id !== requested) return { stamp, reason: "alias" };
      if (row.workspaceRegistered !== true) return { stamp, reason: "outside-claim" };
    }
    const workspaceId = row?.workspace_id ?? target.workspaceId;
    const agent = row?.agent ?? target.agent;
    if (
      !workspaceId ||
      (target.workspaceId !== undefined && workspaceId !== target.workspaceId) ||
      (claim.expect && workspaceId !== claim.expect.workspaceId) ||
      (claim.workspaces !== "registered" && !claim.workspaces.includes(workspaceId)) ||
      (target.agent !== undefined && agent !== target.agent) ||
      (claim.agents && (!agent || !claim.agents.includes(agent)))
    )
      return { stamp, reason: "outside-claim" };
    const path = owner.registration(workspaceId);
    if (path === false) return { stamp, reason: "ambiguous-registration" };
    if (path === undefined) return;
    const session: SessionScopeBinding | undefined =
      requested && row
        ? { requested, canonical: row.id, agent: row.agent, workspaceId, registered: true }
        : undefined;
    return { stamp, workspaceId, path, session, nativeId: row?.nativeId };
  }
}

function evidenceCurrent(owner: ScopeRequestOwner, evidence: Evidence): boolean {
  try {
    return (
      sameStamp(evidence.stamp, owner.stamp()) &&
      owner.registration(evidence.workspaceId) === evidence.path
    );
  } catch {
    return false;
  }
}

function proof(owner: ScopeRequestOwner, evidence: Evidence, changed = false): SessionScopeProof {
  const stamp = owner.stamp();
  if (evidence.session)
    return { ...stamp, session: { ...evidence.session, ...(changed && { changed: true }) } };
  // A failed recheck doesn't certify that the former workspace is still registered.
  return changed ? { ...stamp, changed: true } : { ...stamp, workspaces: [evidence.workspaceId] };
}

/** Claims gate dispatch and its entire reply, including projected errors and receipts. */
export async function runScopedSession(
  owner: ScopeRequestOwner,
  host: HostSessionRequest & { scope: SessionScopeClaim },
  run: (beforeDispatch?: ScopeDispatchCheck) => unknown,
): Promise<ScopedSessionReply> {
  const { scope: claim, request } = host;
  if (request.operation === "catalog") {
    if (claim.expect || host.target) throw unauthorized(owner.stamp());
    return owner.catalog(claim);
  }
  const target = sessionScopeTarget(host, owner.stamp());
  const before = await prove(owner, claim, target).catch(() => undefined);
  const stamp = owner.stamp();
  if (!before) throw unauthorized(stamp);
  if ("reason" in before)
    throw unauthorized(stamp, sameStamp(before.stamp, stamp) ? before.reason : undefined);
  if (!evidenceCurrent(owner, before)) throw unauthorized(owner.stamp());
  const watch = owner.watch(before);
  const unchanged = async () => {
    if (!watch.current()) return false;
    const after = await prove(owner, claim, target, watch).catch(() => undefined);
    return !!after && !("reason" in after) && sameBinding(before, after) && watch.current();
  };

  let ownsWatch = true;
  try {
    if (target.mode === "subscribe") {
      const { sessionId, afterCursor } = parameters(subscriptionRequest, request);
      const result = await owner.subscribe(sessionId, afterCursor, {
        ...watch,
        workspaceId: before.workspaceId,
        check: unchanged,
      });
      ownsWatch = false;
      return { scope: proof(owner, before, result.events[0]?.payload.terminal === true), result };
    }
    return await runScopedOperation(owner, host, target, before, watch, unchanged, run);
  } finally {
    if (ownsWatch) watch.release();
  }
}

async function runScopedOperation(
  owner: ScopeRequestOwner,
  host: HostSessionRequest & { scope: SessionScopeClaim },
  target: Target,
  before: Evidence,
  watch: ScopeWatch,
  unchanged: () => Promise<boolean>,
  run: (beforeDispatch?: ScopeDispatchCheck) => unknown,
): Promise<ScopedSessionReply> {
  const {
    scope: claim,
    request: { operation },
  } = host;
  let blocked: RpcFault | undefined;
  const assertCurrent = () => {
    if (!watch.current()) throw (blocked ??= unauthorized(owner.stamp()));
  };
  const beforeDispatch = async () => {
    if (!(await unchanged())) throw (blocked ??= unauthorized(owner.stamp()));
    return assertCurrent;
  };
  assertCurrent();
  let outcome: { ok: true; result: unknown } | { ok: false; error: unknown };
  try {
    outcome = {
      ok: true,
      result: await run(
        operation === "approve" || operation === "answer" ? beforeDispatch : undefined,
      ),
    };
  } catch (error) {
    if (blocked && error === blocked) throw blocked;
    outcome = { ok: false, error };
  }
  if (!(await unchanged()) || !watch.current()) {
    if (target.mode === "read") {
      // The sticky proof has failed, so the result always stays discarded.
      // For these allowlisted routes, classify the denial from current target evidence
      // without re-reading the session data or reporting the newly observed binding.
      if (
        claim.workspaces !== "registered" &&
        (operation === "live" || operation === "events" || operation === "session-image")
      ) {
        const current = await prove(owner, claim, target).catch(() => undefined);
        throw accessChanged(
          owner.stamp(),
          !current || "reason" in current || !evidenceCurrent(owner, current),
        );
      }
      throw accessChanged(owner.stamp());
    }
    if (!outcome.ok) throw accessChanged(owner.stamp());
    return { scope: proof(owner, before, true), result: outcome.result };
  }
  if (!outcome.ok) throw outcome.error;
  return {
    scope: proof(owner, before),
    result: projectScopedResult(operation, outcome.result, before.workspaceId),
  };
}
