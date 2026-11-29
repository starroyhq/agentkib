// @vitest-environment node
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeRequestError } from "../runtime-host";
import { HttpError } from "./http-error";
import {
  SessionScopeShadow,
  type ShadowScopeClaim,
  type ShadowScopeEnvelope,
  type ShadowScopeOperation,
} from "./session-scope-shadow";
import { beginShadowRead, shadowCurrentDecision } from "./session-scope-shadow-http";

const boot = "fixture-boot";
const sessionId = "fixture-session-id";
const workspaceId = "fixture-workspace-id";
const agent = "codex";
const binding = {
  requested: sessionId,
  canonical: sessionId,
  agent,
  workspaceId,
  registered: true,
};
const metadata = {
  handled: true,
  session: { id: sessionId, agent, workspace_id: workspaceId, workspaceRegistered: true },
};

afterEach(() => vi.useRealTimers());

it("recognizes an out-of-scope legacy capability denial only with explicit denied features", () => {
  const denied = { available: false, reason: REMOTE_ERROR_CODES.permissionDenied };
  const data = { features: { send: denied } };
  expect(shadowCurrentDecision(200, data, true)).toBe(false);
  expect(shadowCurrentDecision(200, data)).toBe(true);
  expect(shadowCurrentDecision(200, { features: {} }, true)).toBe(true);
  expect(shadowCurrentDecision(200, { features: [denied] }, true)).toBe(true);
  expect(
    shadowCurrentDecision(200, { features: { send: denied, answer: { available: true } } }, true),
  ).toBe(true);
  expect(
    shadowCurrentDecision(
      200,
      { features: { send: denied, answer: { available: false, reason: "not_running" } } },
      true,
    ),
  ).toBe(true);
});

function reply(
  result: unknown = metadata,
  session: typeof binding & { changed?: true } = binding,
  registry = 1,
  attribution = 1,
) {
  return { scope: { boot, registry, attribution, session }, result };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture(
  initialClaim: ShadowScopeClaim = { workspaces: [workspaceId], agents: [agent] },
  seedWatermark = true,
  tier: "full" | "allowlist" | "lan" = "allowlist",
) {
  const entered = deferred<ShadowScopeEnvelope>();
  const runtimeReply = deferred<unknown>();
  const completed = deferred<unknown>();
  let runtime: { boot?: string; capabilities: readonly string[] } | undefined = {
    boot,
    capabilities: ["session-scope-proof"],
  };
  let watermark: ScopeStamp | undefined = seedWatermark
    ? { boot, registry: 1, attribution: 1 }
    : undefined;
  let stamp = "device:one/epoch:initial";
  let claim = initialClaim;
  let revoked = false;
  const authorize = vi.fn(() => {
    if (revoked) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    return { stamp, claim, tier };
  });
  const request = vi.fn((envelope: ShadowScopeEnvelope) => {
    entered.resolve(envelope);
    return runtimeReply.promise;
  });
  const record = vi.fn((event: unknown) => completed.resolve(event));
  const shadow = new SessionScopeShadow({
    runtime: () => runtime,
    watermark: () => watermark,
    request,
    record,
  });
  const key = {};
  const start = (operation: ShadowScopeOperation = "read-state", target = sessionId) =>
    shadow.begin(key, operation, target, authorize);
  return {
    authorize,
    completed: completed.promise,
    entered: entered.promise,
    key,
    record,
    request,
    shadow,
    observe: (stamp: ScopeStamp) => {
      watermark = stamp;
    },
    start,
    settle: runtimeReply.resolve,
    reject: runtimeReply.reject,
    scope: (newClaim: ShadowScopeClaim) => {
      claim = newClaim;
    },
    bumpGrant: () => {
      stamp = "device:one/epoch:changed";
    },
    revoke: () => {
      revoked = true;
    },
    runtime: (value: typeof runtime) => {
      runtime = value;
    },
  };
}

it.each([undefined, { boot, capabilities: [] }, { capabilities: ["session-scope-proof"] }])(
  "skips the shadow for an unavailable or incompatible runtime (%j)",
  (runtime) => {
    const f = fixture();
    f.runtime(runtime);
    f.start();
    f.shadow.complete(f.key, true);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.record).not.toHaveBeenCalled();
  },
);

it.each<ShadowScopeOperation>(["read-state", "live", "capabilities", "events", "session-image"])(
  "compares the %s scope proof and records only operation and outcome",
  async (op) => {
    const f = fixture({ workspaces: "registered", expect: { workspaceId } });
    f.start(op);
    expect(f.request).not.toHaveBeenCalled();
    f.shadow.complete(f.key, true);
    expect(await f.entered).toEqual({
      host: {
        request: { operation: "catalog-scope", sessionId },
        scope: { workspaces: "registered", expect: { workspaceId } },
      },
    });
    expect(f.record).not.toHaveBeenCalled();
    f.settle(reply({ ...metadata, privateField: "ignore this field" }));
    expect(await f.completed).toEqual({
      kind: "session-scope-shadow",
      tier: "allowlist",
      operation: op,
      outcome: "match",
    });
    expect(f.authorize).toHaveBeenCalledTimes(4);
  },
);

it("diagnoses allowed shadow reads when the existing route denies", async () => {
  const f = fixture();
  f.start();
  f.shadow.complete(f.key, false);
  await f.entered;
  f.settle(reply());
  expect(await f.completed).toMatchObject({ outcome: "shadow-wider" });
});

it.each(["in foreground", "during probe"] as const)(
  "does not compare a different attribution version (%s)",
  async (when) => {
    const f = fixture();
    f.start();
    const move = () => f.observe({ boot, registry: 1, attribution: 2 });
    if (when === "in foreground") move();
    f.shadow.complete(f.key, false);
    if (when === "during probe") {
      await f.entered;
      move();
      f.settle(reply(metadata, binding, 1, 2));
    } else expect(f.request).not.toHaveBeenCalled();
    expect(await f.completed).toMatchObject({ outcome: "window" });
  },
);

it.each([
  { workspaces: ["other"] },
  { workspaces: "registered", agents: ["claude-code"] },
  { workspaces: "registered", expect: { workspaceId: "previous-workspace" } },
] as const)("does not count an allowed proof outside the supplied claim %j", async (claim) => {
  const f = fixture(claim);
  f.start();
  f.shadow.complete(f.key, true);
  await f.entered;
  f.settle(reply());
  expect(await f.completed).toMatchObject({ outcome: "skipped" });
});

it.each([
  [REMOTE_ROUTE.readState, [], undefined],
  [REMOTE_ROUTE.sessionImages, [], undefined],
  [REMOTE_ROUTE.live, "registered", undefined],
  [REMOTE_ROUTE.events, "registered", undefined],
  [REMOTE_ROUTE.managedCapabilities, "registered", ["codex"]],
] as const)("samples the LAN route %s with its own claim", async (route, workspaces, agents) => {
  const f = fixture(undefined, true, "lan");
  const url = new URL(`http://localhost${route}?sessionId=${sessionId}`);
  if (route === REMOTE_ROUTE.sessionImages) url.searchParams.set("imageId", "test-image");
  beginShadowRead(f.shadow, f.key, route, url, () => ({
    stamp: "host-authorization",
    workspaces: undefined,
    allRegistered: false,
    codexOnly: false,
    lan: true,
  }));
  f.shadow.complete(f.key, true);
  expect(await f.entered).toMatchObject({
    host: { scope: { workspaces, ...(agents && { agents }) } },
  });
  f.settle(undefined);
  expect(await f.completed).toMatchObject({ tier: "lan" });
});

it("skips comparison when the claim changes even if the host stamp stays the same", async () => {
  const f = fixture();
  f.start();
  f.scope({ workspaces: [] });
  f.shadow.complete(f.key, false);
  expect(await f.completed).toMatchObject({ outcome: "window" });
  expect(f.request).not.toHaveBeenCalled();
});

it.each([
  ["revoked", (f: ReturnType<typeof fixture>) => f.revoke()],
  ["epoch changed", (f: ReturnType<typeof fixture>) => f.bumpGrant()],
] as const)("skips a probe when the device was %s before foreground egress", async (_, change) => {
  const f = fixture();
  f.start();
  change(f);
  f.shadow.complete(f.key, true);
  expect(await f.completed).toMatchObject({ outcome: "window" });
  expect(f.request).not.toHaveBeenCalled();
});

it.each([
  ["revocation", (f: ReturnType<typeof fixture>) => f.revoke()],
  ["epoch change", (f: ReturnType<typeof fixture>) => f.bumpGrant()],
  [
    "registry advance",
    (f: ReturnType<typeof fixture>) => f.observe({ boot, registry: 2, attribution: 1 }),
  ],
] as const)("does not compare across %s after foreground egress", async (_, change) => {
  const f = fixture();
  f.start();
  f.shadow.complete(f.key, true);
  await f.entered;
  change(f);
  f.settle(reply());
  expect(await f.completed).toMatchObject({ outcome: "window" });
});

it("does not sample an already revoked device", () => {
  const f = fixture();
  f.revoke();
  f.start();
  f.shadow.complete(f.key, false);
  expect(f.record).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it("does not dispatch after a revocation between observation and a queued probe", async () => {
  const f = fixture();
  f.start();
  f.shadow.complete(f.key, false);
  f.revoke();
  expect(await f.completed).toMatchObject({ outcome: "window" });
  expect(f.request).not.toHaveBeenCalled();
});

it("does not dispatch with an older scope when the host claim changes before the probe", async () => {
  const f = fixture();
  f.start();
  f.shadow.complete(f.key, false);
  f.scope({ workspaces: [] });
  expect(await f.completed).toMatchObject({ outcome: "window" });
  expect(f.request).not.toHaveBeenCalled();
});

it.each([
  ["workspace_not_authorized", "not-dispatched", "skipped"],
  ["access-changed", undefined, "skipped"],
  ["workspace_not_authorized", undefined, "skipped"],
  ["queue-full", "not-dispatched", "skipped"],
  ["session-image-unavailable", undefined, "skipped"],
] as const)(
  "does not infer a stamped decision from IPC fault %s (%s)",
  async (detail, stage, outcome) => {
    const f = fixture();
    f.start();
    f.shadow.complete(f.key, true);
    await f.entered;
    f.reject(
      new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: { detail, stage },
      }),
    );
    expect(await f.completed).toEqual({
      kind: "session-scope-shadow",
      tier: "allowlist",
      operation: "read-state",
      outcome,
    });
  },
);

it.each(["alias", "binding-conflict", "ambiguous-registration", "outside-claim"] as const)(
  "counts stable %s refusals whether the old path allowed or denied",
  async (reason) => {
    for (const allowed of [true, false]) {
      const f = fixture(undefined, true, "lan");
      f.start("events");
      f.shadow.complete(f.key, allowed);
      await f.entered;
      f.reject(
        new RuntimeRequestError({
          code: REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc.rpcCode,
          message: "AgentKib command failed",
          data: {
            detail: REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc.detail,
            stage: "not-dispatched",
            scope: { boot, registry: 1, attribution: 1 },
            scopeReason: reason,
          },
        }),
      );
      expect(await f.completed).toEqual({
        kind: "session-scope-shadow",
        tier: "lan",
        operation: "events",
        outcome: allowed ? "current-wider" : "match",
        refusal: reason,
      });
    }
  },
);

it.each([
  [1, "alias: private session", "skipped"],
  [2, "binding-conflict", "window"],
  [2, undefined, "window"],
] as const)(
  "checks the stamp and fixed code on refusals (%s, %s)",
  async (registry, reason, outcome) => {
    const f = fixture(undefined, true, "full");
    f.start("live");
    f.shadow.complete(f.key, true);
    await f.entered;
    f.reject(
      new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc.rpcCode,
        message: "AgentKib command failed",
        data: {
          detail: REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc.detail,
          stage: "not-dispatched",
          scope: { boot, registry, attribution: 1 },
          scopeReason: reason,
        },
      }),
    );
    expect(await f.completed).toEqual({
      kind: "session-scope-shadow",
      operation: "live",
      tier: "full",
      outcome,
    });
  },
);

it.each([
  undefined,
  metadata,
  reply(metadata, { ...binding, canonical: "another-session-id" }),
  reply(metadata, { ...binding, requested: "another-request-id" }),
  reply(metadata, { ...binding, registered: false }),
  reply(metadata, binding, Number.NaN),
  { scope: reply().scope },
  { scope: reply().scope, result: undefined },
  reply({ handled: true, session: null }),
  reply({ ...metadata, session: { ...metadata.session, workspace_id: "another-workspace" } }),
])(
  "does not treat an absent or unverifiable proof as an authorization decision (%j)",
  async (value) => {
    const f = fixture();
    f.start();
    f.shadow.complete(f.key, true);
    await f.entered;
    f.settle(value);
    expect(await f.completed).toEqual({
      kind: "session-scope-shadow",
      tier: "allowlist",
      operation: "read-state",
      outcome: "skipped",
    });
  },
);

it("waits for the replica to have a watermark before sampling", async () => {
  const f = fixture(undefined, false);
  f.start();
  f.shadow.complete(f.key, true);
  expect(await f.completed).toMatchObject({ outcome: "skipped" });
  expect(f.request).not.toHaveBeenCalled();
  f.observe({ boot, registry: 1, attribution: 1 });
  f.settle(reply());

  const next = deferred<unknown>();
  f.record.mockImplementationOnce((event) => next.resolve(event));
  f.start();
  f.shadow.complete(f.key, true);
  expect(await next.promise).toMatchObject({ outcome: "match" });
});

it("keeps unrelated RPC errors out of authorization comparisons", async () => {
  const transport = fixture();
  transport.start();
  transport.shadow.complete(transport.key, true);
  await transport.entered;
  transport.reject(new Error("private transport error"));
  expect(await transport.completed).toEqual({
    kind: "session-scope-shadow",
    tier: "allowlist",
    operation: "read-state",
    outcome: "skipped",
  });
});

it("does not compare a proof from a runtime that has restarted", async () => {
  const f = fixture();
  f.start();
  f.shadow.complete(f.key, true);
  await f.entered;
  f.runtime({ boot: "fixture-other-boot", capabilities: ["session-scope-proof"] });
  f.settle(reply());
  expect(await f.completed).toMatchObject({ outcome: "window" });
});

it.each([
  [3, 2, "match"],
  [2, 2, "window"],
  [3, 1, "window"],
] as const)(
  "compares both replica version counters (%s, %s)",
  async (registry, attribution, outcome) => {
    const f = fixture();
    f.observe({ boot, registry: 3, attribution: 2 });
    f.start();
    f.shadow.complete(f.key, true);
    await f.entered;
    f.settle(reply(metadata, binding, registry, attribution));
    expect(await f.completed).toMatchObject({ outcome });
  },
);

it("does not dispatch a probe for an invalid session ID", () => {
  const f = fixture();
  f.start("read-state", "");
  f.shadow.complete(f.key, true);
  expect(f.record).not.toHaveBeenCalled();
  expect(f.authorize).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it("bounds outstanding probes even if comparisons expire before their RPCs", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture();
  const run = () => {
    const key = {};
    f.shadow.begin(key, "read-state", sessionId, f.authorize);
    f.shadow.complete(key, true);
  };
  for (let i = 0; i < 5; i++) run();
  await f.entered;
  expect(f.request).toHaveBeenCalledTimes(4);
  expect(f.record).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.record).toHaveBeenCalledTimes(5);
  run();
  expect(f.record).toHaveBeenCalledTimes(6);
  expect(f.request).toHaveBeenCalledTimes(4);
  f.settle(reply());
  await vi.advanceTimersByTimeAsync(0);
  expect(f.record).toHaveBeenCalledTimes(6);
  run();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.request).toHaveBeenCalledTimes(5);
  expect(f.record.mock.calls.flat()).toEqual([
    ...Array.from({ length: 6 }, () => ({
      kind: "session-scope-shadow",
      tier: "allowlist",
      operation: "read-state",
      outcome: "skipped",
    })),
    { kind: "session-scope-shadow", tier: "allowlist", operation: "read-state", outcome: "match" },
  ]);
});
