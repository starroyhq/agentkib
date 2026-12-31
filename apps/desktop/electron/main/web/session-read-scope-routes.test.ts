// @vitest-environment node
import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_ERROR_CONTRACT,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
  type ScopeStamp,
  type SessionScopeRefusalReason,
} from "@agentkib/runtime-protocol";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeRequestError } from "../runtime-host";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import { HostScopeReplica } from "./scope-replica";
import { HOSTED_ORIGIN, WebAccessService, type HostSessionRequest } from "./service";
import { SessionScopeShadow } from "./session-scope-shadow";
import { projectUsageFields } from "./session-projection";
import { scopedSessionReadsEnabled } from "./session-scope-rollout";
import { prepareSessionSourceLinks } from "./session-source-links";

const boot = "scope-fixture-runtime";
const sessionId = "s";
const allowed = "allowed";
const alsoAllowed = "also-allowed";
const outside = "outside";
const lanAddress = "192.168.20.10";
const tiers = ["full", "restricted", "lan"] as const;
type Tier = (typeof tiers)[number];
const routes = {
  "read-state": "/read-state?sessionId=s",
  live: "/live?sessionId=s",
  capabilities: "/managed/capabilities?sessionId=s",
  events: "/events?sessionId=s&limit=12",
  "session-image": "/session-images?sessionId=s&imageId=opaque",
} as const;
const capabilitiesRoutes = [routes.capabilities, "/codex/capabilities?sessionId=s"] as const;
const outsideScope = { status: 403, body: '{"error":"workspace_not_authorized"}' };
type Operation = keyof typeof routes;
const operations = Object.keys(routes) as Operation[];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((complete) => (resolve = complete));
  return { promise, resolve };
}

function scopeFault(
  denial: { rpcCode: number; detail: string },
  data: Record<string, unknown> = {},
) {
  return new RuntimeRequestError({
    code: denial.rpcCode,
    message: "AgentKib command failed",
    data: { ...data, detail: denial.detail },
  });
}

async function fixture(
  tier: Tier,
  withShadow = false,
  allowedWorkspaceIds = [allowed],
  pairingAccess: "read" | "full" = "read",
) {
  const dir = await mkdtemp(join(tmpdir(), "agentkib-scoped-read-route-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const lan = tier === "lan";
  const state = {
    enabled: false,
    capability: true,
    refusalCapability: true,
    runtimeBoot: boot,
    agent: "codex",
    workspaceId: allowed,
    registered: true,
    attribution: 1,
    desktopDirect: true,
    defer: undefined as (() => Promise<void>) | undefined,
    deferOperation: undefined as Operation | undefined,
    checkRollout: undefined as (() => Promise<void>) | undefined,
    denied: false,
    alias: false,
    scopeReason: undefined as SessionScopeRefusalReason | undefined,
    nativeUnavailable: false,
    eventsFailure: undefined as string | undefined,
    usageLimit: undefined as Record<string, unknown> | undefined,
    executionMode: "codex-managed",
  };
  const peer = { workspaceId: alsoAllowed, registered: true };
  let events: unknown[] = [];
  const scopeStamp = (): ScopeStamp => ({ boot, registry: 1, attribution: state.attribution });
  const scopeRuntime = () => ({
    boot: state.runtimeBoot,
    capabilities: [
      ...(state.capability ? [SESSION_SCOPE_PROOF_CAPABILITY] : []),
      ...(state.refusalCapability ? [SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY] : []),
    ],
  });
  const probe = vi.fn(async () => null);
  const sampled = deferred<void>();
  const scopeShadow = withShadow
    ? new SessionScopeShadow({
        request: probe,
        runtime: scopeRuntime,
        watermark: scopeStamp,
        record: () => sampled.resolve(),
      })
    : undefined;
  const readVersion = vi.fn(async () => ({ ...scopeStamp(), digest: "fixture" }));
  const replica = new HostScopeReplica({
    version: readVersion,
    registry: async () => ({
      ...(await readVersion()),
      workspaces: [allowed, alsoAllowed, outside]
        .filter((id) => state.registered || id !== state.workspaceId)
        .map((id) => ({ id, name: id, path: join(dir, id) })),
      indexEnabled: true,
    }),
  });
  replica.connect(boot);
  const calls = vi.fn(async ({ host: { request: input, scope } }: HostSessionRequest) => {
    const { operation } = input;
    const requested = typeof input.sessionId === "string" ? input.sessionId : sessionId;
    const row =
      requested === "dispatch-peer" || requested.startsWith("dispatch-peer:")
        ? {
            id: requested,
            workspace_id: peer.workspaceId,
            agent: "codex",
            workspaceRegistered: peer.registered,
          }
        : !state.denied
          ? {
              id: state.alias ? "canonical-session" : sessionId,
              workspace_id: state.workspaceId,
              agent: state.agent,
              workspaceRegistered: state.registered,
            }
          : null;
    const catalog = {
      handled: true,
      session: row?.workspaceRegistered && !state.alias ? row : null,
    };
    if (operation === "catalog-scope" && !scope) return catalog;
    if (
      scope &&
      (state.scopeReason ||
        !row ||
        row.id !== requested ||
        !row.workspaceRegistered ||
        (scope.workspaces !== "registered" && !scope.workspaces.includes(row.workspace_id)) ||
        (scope.agents && !scope.agents.includes(row.agent)) ||
        (scope.expect && scope.expect.workspaceId !== row.workspace_id))
    )
      throw scopeFault(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc, {
        scope: scopeStamp(),
        ...(state.scopeReason && { scopeReason: state.scopeReason }),
      });
    if (!scope && (!row || state.nativeUnavailable)) {
      if (operation === "live") throw new Error("session-not-adoptable");
      if (operation === "events") throw new Error("session-unavailable");
    }
    const before = state.attribution;
    if (scope || operation === "capabilities" || operation === state.deferOperation)
      await state.defer?.();
    if (scope && before !== state.attribution)
      throw scopeFault(REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc, {
        scope: scopeStamp(),
        ...(scope.workspaces !== "registered" &&
          !scope.workspaces.includes(state.workspaceId) && {
            scopeReadUnavailable: true,
          }),
      });
    if (operation === "events" && state.eventsFailure)
      throw scopeFault({
        rpcCode: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        detail: state.eventsFailure,
      });
    const page = { events, next_cursor: "older", warnings: [] };
    const results: Record<string, unknown> = {
      "read-state": { readState: { status: "unread", version: "native:one" } },
      live: {
        sessionId,
        workspaceId: row?.workspace_id,
        status: "idle",
        executionMode: state.executionMode,
        ...(state.usageLimit && {
          usageLimit: state.usageLimit,
          reason: "antigravity-usage-limited",
        }),
      },
      capabilities: {
        status: "idle",
        executionMode: "codex-managed",
        features: { send: { available: true } },
      },
      events: page,
      "catalog-scope": catalog,
      "desktop-events": state.desktopDirect ? { handled: true, page } : { handled: false },
      "session-image": { mimeType: "image/png", base64: "YWJj" },
    };
    if (typeof operation !== "string" || !Object.hasOwn(results, operation))
      throw new Error("Unexpected fixture read");
    const result = results[operation];
    if (!scope) return result;
    return {
      scope: {
        ...scopeStamp(),
        session: {
          requested,
          canonical: requested,
          agent: row!.agent,
          workspaceId: row!.workspace_id,
          registered: true,
        },
      },
      result,
    };
  });
  const service = new WebAccessService({
    dataDir: dir,
    staticDir: dir,
    mode: lan ? "lan" : undefined,
    addresses: () => [{ name: "fixture", address: lanAddress }],
    verifiedCodex: true,
    supportsCatalogScope: true,
    scopeReplica: () => replica,
    scopeRuntime,
    scopeShadow,
    scopedSessionReads: async () => {
      await state.checkRollout?.();
      return state.enabled;
    },
    sessionRequest: calls,
    conversationHub: {} as ConstructorParameters<typeof WebAccessService>[0]["conversationHub"],
  });
  cleanups.push(() => service.shutdown());
  await service.initialize();
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  const { port } = address;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  if (lan) {
    const listen = Server.prototype.listen;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      args[1] = "127.0.0.1";
      return Reflect.apply(listen, this, args);
    } as typeof listen);
  }
  const origin = lan ? HOSTED_ORIGIN : `http://127.0.0.1:${port}`;
  await service.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: lan ? HOSTED_ORIGIN : "",
    experimentalEnabled: true,
    ...(lan ? { lanAddress, allowPlaintext: true } : { allowedWorkspaceIds }),
  });
  let cookie: string | undefined;
  let csrf: string | undefined;
  let bearer: string | undefined;
  function http(path: string, body?: unknown) {
    return new Promise<{ status: number; contentType: string | undefined; body: string }>(
      (resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body === undefined ? "GET" : "POST",
            headers: {
              Host: `${lan ? lanAddress : "127.0.0.1"}:${port}`,
              Origin: origin,
              ...(cookie && { Cookie: cookie }),
              ...(bearer && { Authorization: `Bearer ${bearer}` }),
              ...(body !== undefined && {
                "Content-Type": "application/json",
                "X-CSRF-Token": csrf!,
              }),
            },
          },
          (response) => {
            cookie = response.headers["set-cookie"]?.[0]?.split(";")[0] ?? cookie;
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () =>
              resolve({
                status: response.statusCode!,
                contentType: response.headers["content-type"],
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
            response.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      },
    );
  }
  const access = JSON.parse((await http("/access")).body) as {
    bearerToken?: string;
    csrfToken: string;
  };
  csrf = access.csrfToken;
  bearer = access.bearerToken;
  if (tier === "restricted") {
    await approveLegacyBrowser(service, cookie!, { send: true });
  } else {
    const pairing = await service.request({ operation: "generate-code", access: pairingAccess });
    const paired = await http("/pair", { code: pairing.code?.value, name: "Synthetic device" });
    expect(paired.status).toBe(200);
    if (lan) {
      const { pending } = JSON.parse(paired.body) as { pending: { id: string } };
      await service.request({ operation: "approve", id: pending.id, send: false, approve: false });
    }
  }
  const { device } = JSON.parse((await http("/access")).body) as { device: { id: string } };
  const get = (operation: Operation) =>
    http(
      lan && operation === "capabilities" ? "/codex/capabilities?sessionId=s" : routes[operation],
    );
  return {
    state,
    peer,
    setEvents: (items: unknown[]) => {
      events = items;
    },
    calls,
    service,
    get,
    http,
    readVersion,
    replica,
    probe,
    sampled: sampled.promise,
    deviceId: device.id,
    revoke: () => service.request({ operation: "revoke", id: device.id }),
  };
}

it("keeps explicitly scoped reads out of the old-versus-new observation period", async () => {
  const host = await fixture("full", true);
  const baseline = await host.get("read-state");
  await host.sampled;
  expect(host.probe).toHaveBeenCalledOnce();
  host.probe.mockClear();
  host.state.enabled = true;
  expect(await host.get("read-state")).toEqual(baseline);
  expect(host.probe).not.toHaveBeenCalled();
});

it("reads unread state with one request on a cold replica", async () => {
  const host = await fixture("full");
  host.replica.disconnect();
  host.replica.connect(boot);
  expect(host.replica.watermark()).toBeUndefined();
  host.calls.mockClear();
  host.readVersion.mockClear();
  host.state.enabled = true;
  expect((await host.get("read-state")).status).toBe(200);
  expect(host.calls).toHaveBeenCalledOnce();
  expect(host.calls.mock.calls[0]?.[0].host.scope).toEqual({ workspaces: "registered" });
  expect(host.readVersion).not.toHaveBeenCalled();
});

async function trackRollout(host: Awaited<ReturnType<typeof fixture>>) {
  const dir = host.service.options.dataDir;
  const reads: boolean[] = [];
  const write = (value: "legacy" | "scoped") =>
    writeFile(join(dir, "session-scope-rollout.json"), JSON.stringify({ reads: value }));
  await write("legacy");
  vi.spyOn(host.service.options, "scopedSessionReads").mockImplementation(async () => {
    const enabled = await scopedSessionReadsEnabled(dir);
    reads.push(enabled);
    return enabled;
  });
  return { reads, write };
}

it.each([false, true])(
  "holds the capability rollout across a control downgrade (switch: %s)",
  async (toggle) => {
    const host = await fixture("full", false, [allowed], "full");
    const rollout = await trackRollout(host);
    const entered = deferred<void>();
    const finish = deferred<void>();
    const execute = host.calls.getMockImplementation()!;
    let unscopedReads = 0;
    host.calls.mockImplementation(async (call) => {
      if (
        call.host.request.operation === "capabilities" &&
        !call.host.scope &&
        ++unscopedReads === 1
      ) {
        entered.resolve();
        await finish.promise;
        return {
          status: "old-capabilities",
          executionMode: "codex-managed",
          features: { send: { available: true } },
        };
      }
      return execute(call);
    });
    const pending = host.get("capabilities");
    try {
      await expect(Promise.race([entered.promise, pending])).resolves.toBeUndefined();
      await rollout.write(toggle ? "scoped" : "legacy");
      await host.service.request({ operation: "set-access", id: host.deviceId, access: "read" });
    } finally {
      finish.resolve();
    }
    const result = await pending;
    const readModes = () =>
      host.calls.mock.calls
        .filter(([call]) => call.host.request.operation === "capabilities")
        .map(([call]) => !!call.host.scope);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      status: "idle",
      features: { send: { available: false } },
    });
    expect.soft(rollout.reads).toEqual([false]);
    expect.soft(readModes()).toEqual([false, false]);
    expect((await host.get("capabilities")).status).toBe(200);
    expect(rollout.reads).toEqual([false, toggle]);
    expect(readModes()).toEqual([false, false, toggle]);
  },
);

it("holds the event read rollout while projecting all dispatch peer links", async () => {
  const host = await fixture("full", false, [allowed, alsoAllowed]);
  const rollout = await trackRollout(host);
  const events = ["dispatch-peer", sessionId].map((id, index) => ({
    id: `event-${index}`,
    kind: "tool-summary",
    worker_dispatch: {
      dispatchId: `dispatch-${index}`,
      direction: "sent",
      source: "worker-send",
      peer: { label: "Worker", sessionId: id, messageId: "first-message" },
    },
  }));
  host.setEvents(events);
  const execute = host.calls.getMockImplementation()!;
  let toggled = false;
  host.calls.mockImplementation(async (call) => {
    const result = await execute(call);
    if (!toggled && call.host.request.operation === "events") {
      toggled = true;
      await rollout.write("scoped");
    }
    return result;
  });
  const readModes = () =>
    host.calls.mock.calls
      .filter(([call]) => ["events", "catalog-scope"].includes(String(call.host.request.operation)))
      .map(([call]) => !!call.host.scope);
  const old = await host.get("events");
  expect(old.status).toBe(200);
  expect(JSON.parse(old.body).events).toEqual(events);
  expect.soft(rollout.reads).toEqual([false]);
  expect.soft(readModes()).not.toContain(true);

  host.calls.mockClear();
  const next = await host.get("events");
  expect(next.status).toBe(200);
  expect(JSON.parse(next.body).events).toEqual(events);
  expect(rollout.reads).toEqual([false, true]);
  expect(readModes()).toEqual([true, true, true]);
});

it.each(["legacy", "scoped"] as const)(
  "holds the %s source rollout across multiple batches",
  async (initial) => {
    const host = await fixture("full", false, [allowed, alsoAllowed]);
    const rollout = await trackRollout(host);
    await rollout.write(initial);
    const initialScoped = initial === "scoped";
    const ids = Array.from({ length: 9 }, (_, index) => `dispatch-peer:${index}`);
    const execute = host.calls.getMockImplementation()!;
    let sources = 0;
    host.calls.mockImplementation(async (call) => {
      const result = await execute(call);
      if (call.host.request.operation === "catalog-scope" && ++sources === 8)
        await rollout.write(initialScoped ? "legacy" : "scoped");
      return result;
    });
    const readModes = () =>
      host.calls.mock.calls
        .filter(([call]) => call.host.request.operation === "catalog-scope")
        .map(([call]) => !!call.host.scope);
    const readLinks = async () =>
      (await prepareSessionSourceLinks(host.service, "desktop-local", ids))();

    expect(await readLinks()).toEqual(new Set(ids));
    expect.soft(rollout.reads).toEqual([initialScoped]);
    expect.soft(readModes()).toEqual(ids.map(() => initialScoped));

    host.calls.mockClear();
    expect(await readLinks()).toEqual(new Set(ids));
    expect(rollout.reads).toEqual([initialScoped, !initialScoped]);
    expect(readModes()).toEqual(ids.map(() => !initialScoped));
  },
);

it.each(tiers)(
  "preserves the five %s route responses and the old request sequence",
  async (tier) => {
    const host = await fixture(tier);
    for (const operation of operations) {
      host.state.enabled = false;
      host.state.capability = true;
      host.calls.mockClear();
      const baseline = await host.get(operation);
      const oldCalls = host.calls.mock.calls.slice();
      const deniedLan =
        tier === "lan" && (operation === "read-state" || operation === "session-image");
      expect(baseline.status).toBe(deniedLan ? 403 : 200);
      expect(oldCalls.some(([{ host }]) => host.scope !== undefined)).toBe(false);

      host.state.enabled = true;
      host.state.capability = false;
      host.calls.mockClear();
      expect(await host.get(operation)).toEqual(baseline);
      expect(host.calls.mock.calls).toEqual(oldCalls);

      host.state.capability = true;
      host.state.refusalCapability = false;
      host.calls.mockClear();
      expect(await host.get(operation)).toEqual(baseline);
      expect(host.calls.mock.calls).toEqual(oldCalls);

      host.state.refusalCapability = true;
      host.calls.mockClear();
      host.readVersion.mockClear();
      expect(await host.get(operation)).toEqual(baseline);
      if (tier === "restricted" && operation === "capabilities") {
        expect(host.calls.mock.calls).toEqual(oldCalls);
        continue;
      }
      expect(host.calls).toHaveBeenCalledExactlyOnceWith({
        host: expect.objectContaining({
          request: expect.objectContaining({ operation }),
          scope: {
            workspaces: tier === "restricted" ? [allowed] : deniedLan ? [] : "registered",
            ...(tier === "lan" && operation === "capabilities" && { agents: ["codex"] }),
          },
        }),
      });
      expect(host.readVersion).not.toHaveBeenCalled();
    }
  },
);

it("preserves the restricted live refusal and legacy stream handshake without a scoped retry", async () => {
  const host = await fixture("restricted");
  host.state.workspaceId = outside;
  const live = await host.get("live");
  const stream = `/stream?sessionId=s&protocolVersion=${CONVERSATION_PROTOCOL_VERSION}`;
  const handshake = await host.http(stream);
  expect(live.status).toBe(200);
  expect(JSON.parse(live.body)).toMatchObject({ status: "unavailable", revision: 0 });
  expect(handshake.status).toBe(200);
  expect(handshake.body).toContain("unavailable");
  host.state.enabled = true;
  host.calls.mockClear();
  expect(await host.get("live")).toEqual(live);
  expect(host.calls).toHaveBeenCalledTimes(1);
  expect(host.calls.mock.calls[0]![0].host.scope).toBeDefined();
  host.calls.mockClear();
  expect(await host.http(stream)).toEqual(handshake);
  expect(host.calls.mock.calls.every(([{ host }]) => host.scope === undefined)).toBe(true);
});

it.each(["full", "restricted"] as const)(
  "uses the existing %s responses when the backend cannot prove a session",
  async (tier) => {
    const host = await fixture(tier);
    host.state.denied = true;
    for (const operation of operations) {
      host.state.enabled = false;
      host.calls.mockClear();
      const baseline = await host.get(operation);
      const oldCalls = host.calls.mock.calls.slice();
      expect(baseline.status).toBe(tier === "restricted" && operation === "live" ? 200 : 403);
      host.state.enabled = true;
      host.calls.mockClear();
      expect(await host.get(operation)).toEqual(baseline);
      if (tier === "restricted" && operation === "capabilities") {
        expect(host.calls.mock.calls).toEqual(oldCalls);
        continue;
      }
      expect(host.calls).toHaveBeenCalledTimes(1);
      expect(host.calls.mock.calls[0]![0].host.scope).toBeDefined();
    }
  },
);

it.each(tiers)(
  "preserves both %s capability routes for stable session attribution",
  async (tier) => {
    const host = await fixture(tier);
    const cases = [
      { name: "in scope", state: {} },
      { name: "outside allowlist", state: { workspaceId: outside } },
      { name: "not registered", state: { workspaceId: outside, registered: false } },
      { name: "missing", state: { denied: true } },
      { name: "native alias", state: { alias: true } },
      { name: "different agent", state: { agent: "devin" } },
    ];
    const initial = {
      agent: "codex",
      workspaceId: allowed,
      registered: true,
      alias: false,
      denied: false,
    };
    for (const path of capabilitiesRoutes) {
      const codexOnly = path === capabilitiesRoutes[1] || tier === "lan";
      for (const scenario of cases) {
        const label = `${path} / ${scenario.name}`;
        Object.assign(host.state, initial, scenario.state, { enabled: false });
        host.calls.mockClear();
        const baseline = await host.http(path);
        const oldCalls = host.calls.mock.calls.slice();
        expect(oldCalls.length, label).toBeGreaterThan(0);
        expect(
          oldCalls.every(([{ host }]) => host.scope === undefined),
          label,
        ).toBe(true);

        if (
          scenario.state.registered === false ||
          scenario.state.denied ||
          scenario.state.alias ||
          (codexOnly && scenario.state.agent)
        ) {
          expect(baseline, label).toMatchObject(outsideScope);
        } else {
          expect(baseline.status, label).toBe(200);
        }
        if (
          tier === "restricted" &&
          scenario.state.workspaceId === outside &&
          baseline.status === 200
        )
          expect(JSON.parse(baseline.body), label).toMatchObject({
            status: "idle",
            executionMode: "codex-managed",
            features: { send: { available: false, reason: "permission_denied" } },
          });
        if (tier === "restricted" && scenario.name === "in scope")
          expect(JSON.parse(baseline.body), label).toMatchObject({
            features: { send: { available: true } },
          });

        host.state.enabled = true;
        host.calls.mockClear();
        expect(await host.http(path), label).toEqual(baseline);
        if (tier === "restricted") {
          expect(host.calls.mock.calls, label).toEqual(oldCalls);
        } else {
          expect(host.calls, label).toHaveBeenCalledExactlyOnceWith({
            host: {
              request: expect.objectContaining({ operation: "capabilities" }),
              scope: { workspaces: "registered", ...(codexOnly && { agents: ["codex"] }) },
            },
          });
        }
      }
    }
  },
);

it.each(tiers)("keeps the selected %s capability path when attribution changes", async (tier) => {
  const host = await fixture(tier);
  async function readAfterMove(path: string, enabled: boolean) {
    const entered = deferred<void>();
    const finish = deferred<void>();
    host.state.enabled = enabled;
    host.state.workspaceId = allowed;
    host.state.defer = () => {
      entered.resolve();
      return finish.promise;
    };
    host.calls.mockClear();
    const reading = host.http(path);
    await entered.promise;
    host.state.workspaceId = outside;
    host.state.attribution++;
    finish.resolve();
    const response = await reading;
    return { response, calls: host.calls.mock.calls.slice() };
  }
  for (const path of capabilitiesRoutes) {
    if (tier === "restricted") {
      const baseline = await readAfterMove(path, false);
      expect(baseline.response.status).toBe(200);
      expect(baseline.calls.every(([{ host }]) => host.scope === undefined)).toBe(true);
      expect(await readAfterMove(path, true)).toEqual(baseline);
    } else {
      const { response, calls } = await readAfterMove(path, true);
      expect(response).toMatchObject({ status: 409, body: '{"error":"access_changed"}' });
      expect(calls).toHaveLength(1);
      expect(calls[0]![0].host.scope).toBeDefined();
    }
  }
});

it.each(["read-state", "events", "session-image"] as const)(
  "returns the existing %s denial when outside the device scope",
  async (operation) => {
    const host = await fixture("restricted");
    host.state.workspaceId = outside;
    const baseline = await host.get(operation);
    expect(baseline).toMatchObject({ status: 403, body: '{"error":"workspace_not_authorized"}' });
    host.state.enabled = true;
    host.calls.mockClear();
    expect(await host.get(operation)).toEqual(baseline);
    expect(host.calls).toHaveBeenCalledTimes(1);
    expect(host.calls.mock.calls[0]![0].host.scope).toBeDefined();
  },
);

it.each([
  ["session-busy", 500, { error: "request_failed", reason: "session-busy" }],
  ["operation_busy", 409, { error: "operation_busy" }],
] as const)(
  "preserves %s for an authorized history read and accepts a retry",
  async (reason, status, body) => {
    const host = await fixture("restricted");
    Object.assign(host.state, { agent: "antigravity", enabled: true, eventsFailure: reason });
    for (const suffix of ["", "&cursor=older"])
      await expect(host.http(routes.events + suffix)).resolves.toMatchObject({
        status,
        body: JSON.stringify({
          ...body,
          historyClass: "retryable-transient",
          retryAction: "after-backoff",
        }),
      });
    host.state.workspaceId = outside;
    await expect(host.get("events")).resolves.toMatchObject(outsideScope);
    host.state.workspaceId = allowed;
    host.state.eventsFailure = undefined;
    await expect(host.get("events")).resolves.toMatchObject({ status: 200 });
  },
);

it.each([
  { name: "missing session", denied: true, scopeReason: undefined },
  { name: "native alias", denied: false, scopeReason: "alias" },
  { name: "binding conflict", denied: false, scopeReason: "binding-conflict" },
  { name: "ambiguous registration", denied: false, scopeReason: "ambiguous-registration" },
] as const)("keeps stable LAN live and history refusal envelopes for $name", async (scenario) => {
  const host = await fixture("lan");
  Object.assign(host.state, { denied: scenario.denied, scopeReason: scenario.scopeReason });
  for (const operation of ["live", "events"] as const) {
    const expected = {
      status: 500,
      body: JSON.stringify({
        error: "request_failed",
        ...(operation === "events" && {
          reason: "history-read-failed",
          historyClass: "fenced-unproven",
          retryAction: "manual-review",
        }),
      }),
    };

    host.state.enabled = false;
    host.state.nativeUnavailable = true;
    const baseline = await host.get(operation);
    expect(baseline).toMatchObject(expected);

    host.state.enabled = true;
    host.calls.mockClear();
    expect(await host.get(operation)).toEqual(baseline);
    expect(host.calls).toHaveBeenCalledExactlyOnceWith({
      host: {
        request: expect.objectContaining({ operation }),
        scope: { workspaces: "registered" },
        ...(operation === "live" && { terminalDisplay: true }),
      },
    });

    if (scenario.denied) continue;
    // Old LAN asks the Provider directly. An indexed row can remain readable
    // there even though the current scope proof refuses its binding.
    host.state.enabled = false;
    host.state.nativeUnavailable = false;
    expect((await host.get(operation)).status).toBe(200);
    host.state.enabled = true;
    host.calls.mockClear();
    expect(await host.get(operation)).toEqual(baseline);
    expect(host.calls).toHaveBeenCalledExactlyOnceWith({
      host: {
        request: expect.objectContaining({ operation }),
        scope: { workspaces: "registered" },
        ...(operation === "live" && { terminalDisplay: true }),
      },
    });
  }
});

async function readAfterWorkspaceMove(
  host: Awaited<ReturnType<typeof fixture>>,
  operation: Operation,
  workspaceId: string,
  enabled: boolean,
) {
  const entered = deferred<void>();
  const finish = deferred<void>();
  host.state.enabled = enabled;
  host.state.workspaceId = allowed;
  host.state.deferOperation = operation;
  host.state.defer = () => {
    entered.resolve();
    return finish.promise;
  };
  host.calls.mockClear();
  const reading = host.get(operation);
  await entered.promise;
  host.state.workspaceId = workspaceId;
  host.state.attribution++;
  finish.resolve();
  const response = await reading;
  return { response, calls: host.calls.mock.calls.slice() };
}

it.each([
  { operation: "read-state", inside: outsideScope },
  { operation: "live", inside: { status: 409, body: '{"error":"access_changed"}' } },
  { operation: "events", inside: { status: 409, body: '{"error":"access_changed"}' } },
  { operation: "session-image", inside: { status: 403, body: '{"error":"access_changed"}' } },
] as const)(
  "preserves the in-flight restricted $operation denial for both destinations",
  async ({ operation, inside }) => {
    const host = await fixture("restricted", false, [allowed, alsoAllowed]);
    for (const workspaceId of [alsoAllowed, outside]) {
      const baseline = await readAfterWorkspaceMove(host, operation, workspaceId, false);
      if (workspaceId === alsoAllowed) expect(baseline.response).toMatchObject(inside);
      else if (operation === "live") {
        expect(baseline.response.status).toBe(200);
        expect(JSON.parse(baseline.response.body)).toMatchObject({
          status: "unavailable",
          revision: 0,
        });
      } else expect(baseline.response).toMatchObject(outsideScope);
      expect(baseline.calls.every(([{ host: call }]) => call.scope === undefined)).toBe(true);

      const scoped = await readAfterWorkspaceMove(host, operation, workspaceId, true);
      expect(scoped.response).toEqual(baseline.response);
      expect(scoped.calls).toEqual([
        [
          {
            host: {
              request: expect.objectContaining({ operation }),
              scope: { workspaces: [allowed, alsoAllowed] },
              ...(operation === "live" && { terminalDisplay: true }),
            },
          },
        ],
      ]);
    }
  },
);

it("keeps the LAN live in-flight refusal distinct from the stable 500", async () => {
  const host = await fixture("lan");
  const baseline = await readAfterWorkspaceMove(host, "live", alsoAllowed, false);
  expect(baseline.response.status).toBe(200);
  const scoped = await readAfterWorkspaceMove(host, "live", alsoAllowed, true);
  expect(scoped.response).toMatchObject({ status: 409, body: '{"error":"access_changed"}' });
  expect(scoped.calls).toEqual([
    [
      {
        host: {
          request: expect.objectContaining({ operation: "live" }),
          scope: { workspaces: "registered" },
          terminalDisplay: true,
        },
      },
    ],
  ]);
});

it("discards a restricted live proof superseded by the host watermark", async () => {
  const host = await fixture("restricted");
  host.state.enabled = true;
  const stale = { boot, registry: 1, attribution: host.state.attribution };
  const entered = deferred<void>();
  const finish = deferred<void>();
  host.state.defer = () => {
    entered.resolve();
    return finish.promise;
  };
  host.calls.mockClear();
  const reading = host.get("live");
  await entered.promise;
  host.replica.observeProof({ ...stale, attribution: stale.attribution + 1 });
  finish.resolve();
  expect(await reading).toMatchObject({ status: 409, body: '{"error":"access_changed"}' });
  expect(host.calls).toHaveBeenCalledExactlyOnceWith({
    host: {
      request: expect.objectContaining({ operation: "live" }),
      scope: { workspaces: [allowed] },
      terminalDisplay: true,
    },
  });
});

it.each(
  capabilitiesRoutes.flatMap((path) =>
    [false, true].flatMap((scoped) =>
      ["read-only", "upgrade", "other reader", "host changed", "scope denied"].map((change) => ({
        path,
        scoped,
        change,
      })),
    ),
  ),
)(
  "rechecks $change at the original $path rollout choice, scoped=$scoped",
  async ({ path, scoped, change }) => {
    const host = await fixture("full", false, [allowed], change === "upgrade" ? "read" : "full");
    const rollout = await trackRollout(host);
    if (scoped) await rollout.write("scoped");
    const entered = deferred<void>();
    const finish = deferred<void>();
    const setting = vi.mocked(host.service.options.scopedSessionReads!);
    const readSetting = setting.getMockImplementation()!;
    setting.mockImplementation(async () => {
      const enabled = await readSetting();
      entered.resolve();
      await finish.promise;
      return enabled;
    });
    host.calls.mockClear();
    const request = host.http(path);
    try {
      await expect(Promise.race([entered.promise, request])).resolves.toBeUndefined();
      await host.service.request({
        operation: "set-access",
        id: host.deviceId,
        access: change === "upgrade" ? "full" : "read",
      });
      if (change === "other reader")
        vi.spyOn(host.service, "readerScope").mockReturnValue("account:other");
      if (change === "host changed") host.state.runtimeBoot = "replacement-runtime";
      if (change === "scope denied") host.state.denied = true;
    } finally {
      finish.resolve();
    }
    const response = await request;
    const reads = host.calls.mock.calls
      .filter(([{ host }]) => host.request.operation === "capabilities")
      .map(([{ host }]) => !!host.scope);
    expect(rollout.reads).toEqual([scoped]);
    if (change === "read-only") {
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ features: { send: { available: false } } });
      expect(reads).toEqual([scoped]);
    } else if (change === "scope denied") {
      expect(response).toMatchObject(outsideScope);
      expect(reads).toEqual(scoped ? [true] : []);
    } else {
      const denial =
        change === "other reader" || change === "upgrade"
          ? REMOTE_ERROR_CONTRACT.accessChanged
          : REMOTE_ERROR_CONTRACT.staleBoot;
      expect(response.status).toBe(denial.http.status);
      expect(JSON.parse(response.body)).toEqual({ error: denial.code });
      expect(reads).toEqual([]);
    }
  },
);

it("rejects a revoked capability request while the rollout setting is being read", async () => {
  const host = await fixture("full");
  const entered = deferred<void>();
  const finish = deferred<void>();
  host.state.enabled = true;
  host.state.checkRollout = () => {
    entered.resolve();
    return finish.promise;
  };
  host.calls.mockClear();
  const reading = host.get("capabilities");
  await entered.promise;
  await host.revoke();
  finish.resolve();
  expect(await reading).toMatchObject({ status: 401, body: '{"error":"access_ended"}' });
  expect(
    host.calls.mock.calls.filter(([{ host }]) =>
      ["capabilities", "catalog-scope"].includes(String(host.request.operation)),
    ),
  ).toEqual([]);
});

it.each(operations)(
  "discards an in-flight %s response after device revocation",
  async (operation) => {
    const host = await fixture("full");
    const entered = deferred<void>();
    const finish = deferred<void>();
    host.state.enabled = true;
    host.state.defer = () => {
      entered.resolve();
      return finish.promise;
    };
    host.calls.mockClear();
    const request = host.get(operation);
    await entered.promise;
    await host.revoke();
    finish.resolve();
    expect(await request).toMatchObject({ status: 401, body: '{"error":"access_ended"}' });
    expect(
      host.calls.mock.calls.filter(([{ host }]) => host.request.operation === operation),
    ).toHaveLength(1);
  },
);

it("keeps the optimized desktop events selection and claims the ordinary reader if necessary", async () => {
  const host = await fixture("full");
  const baseline = await host.service.localRequest(routes.events);
  expect(baseline.status).toBe(200);
  host.state.enabled = true;
  host.calls.mockClear();
  expect(await host.service.localRequest(routes.events)).toEqual(baseline);
  expect(host.calls.mock.calls.map(([{ host }]) => [host.request.operation, host.scope])).toEqual([
    ["desktop-events", { workspaces: "registered" }],
  ]);
  host.state.desktopDirect = false;
  host.calls.mockClear();
  expect(await host.service.localRequest(routes.events)).toEqual(baseline);
  expect(host.calls.mock.calls.map(([{ host }]) => [host.request.operation, host.scope])).toEqual([
    ["desktop-events", { workspaces: "registered" }],
    ["events", { workspaces: "registered", expect: { workspaceId: allowed } }],
  ]);
});

it.each([
  ["read-state", 403, "workspace_not_authorized"],
  ["live", 409, "access_changed"],
  ["capabilities", 409, "access_changed"],
  ["events", 409, "access_changed"],
  ["session-image", 403, "access_changed"],
] as const)(
  "discards an in-flight %s result after the session moves",
  async (operation, status, code) => {
    const host = await fixture("full");
    const entered = deferred<void>();
    const finish = deferred<void>();
    host.state.enabled = true;
    host.state.defer = () => {
      entered.resolve();
      return finish.promise;
    };
    host.calls.mockClear();
    const reading = host.get(operation);
    await entered.promise;
    host.state.workspaceId = outside;
    host.state.attribution++;
    finish.resolve();
    expect(await reading).toMatchObject({ status, body: JSON.stringify({ error: code }) });
    expect(host.calls).toHaveBeenCalledTimes(1);
    expect(host.calls.mock.calls[0]![0].host.scope).toBeDefined();
  },
);

it.each([false, true])(
  "only includes readable dispatch peer links with scoped reads %s",
  async (enabled) => {
    const host = await fixture("restricted", false, [allowed, alsoAllowed]);
    host.state.enabled = enabled;
    const peer = { label: "Worker", sessionId: "dispatch-peer", messageId: "first-message" };
    const card = { dispatchId: "dispatch", direction: "sent", source: "worker-send", peer };
    const event = { id: "event", kind: "tool-summary", worker_dispatch: card };
    host.setEvents([event]);
    const read = async () => {
      const response = await host.get("events");
      expect(response.status).toBe(200);
      return JSON.parse(response.body).events;
    };
    expect(await read()).toEqual([event]);
    host.peer.workspaceId = outside;
    host.state.attribution++;
    const hidden = { ...event, worker_dispatch: { ...card, peer: { label: peer.label } } };
    expect(await read()).toEqual([hidden]);
    host.peer.workspaceId = alsoAllowed;
    host.state.attribution++;
    if (!enabled) await host.replica.verifiedCatalogScope();
    expect(await read()).toEqual([event]);
  },
);

it("allows LAN dispatch jumps only to registered sessions with default reads", async () => {
  const host = await fixture("lan");
  const peer = { label: "Worker", sessionId: "dispatch-peer", messageId: "first-message" };
  const card = { dispatchId: "dispatch", direction: "sent", source: "worker-send", peer };
  const event = { id: "event", kind: "tool-summary", worker_dispatch: card };
  host.setEvents([event]);
  const read = async () => {
    const response = await host.get("events");
    expect(response.status).toBe(200);
    return JSON.parse(response.body).events;
  };
  expect(await read()).toEqual([event]);
  host.peer.registered = false;
  host.state.attribution++;
  expect(await read()).toEqual([
    { ...event, worker_dispatch: { ...card, peer: { label: peer.label } } },
  ]);
});

it("keeps an old dispatch jump out of history when its peer moves after the scoped lookup", async () => {
  const host = await fixture("restricted", false, [allowed, alsoAllowed]);
  host.state.enabled = true;
  const card = {
    dispatchId: "dispatch",
    direction: "sent",
    source: "worker-send",
    peer: { label: "Worker", sessionId: "dispatch-peer", messageId: "first-message" },
  };
  const event = { id: "event", kind: "tool-summary", worker_dispatch: card };
  host.setEvents([event]);
  const execute = host.calls.getMockImplementation()!;
  let moved = false;
  host.calls.mockImplementation(async (request) => {
    const result = await execute(request);
    if (!moved && request.host.request.sessionId === "dispatch-peer") {
      host.peer.workspaceId = outside;
      host.state.attribution++;
      moved = true;
    }
    return result;
  });
  const response = await host.get("events");
  expect(moved).toBe(true);
  expect(response.status).toBe(409);
  expect(response.body).not.toContain("dispatch-peer");
  expect(response.body).not.toContain("first-message");
  const retry = await host.get("events");
  expect(retry.status).toBe(200);
  expect(JSON.parse(retry.body).events).toEqual([
    { ...event, worker_dispatch: { ...card, peer: { label: "Worker" } } },
  ]);
});

it("keeps the AGY quota reason readable for paired clients with the legacy enum", async () => {
  const host = await fixture("restricted");
  const usageLimit = {
    agent: "antigravity",
    kind: "quota",
    resetsAt: null,
    continueAt: null,
    scope: null,
    message: "Manual recovery is unavailable.",
    manual: "reset-unknown",
    autoContinues: 0,
  };
  Object.assign(host.state, { agent: "antigravity", executionMode: "acp-managed", usageLimit });
  const response = await host.get("live");
  expect(response.status).toBe(200);
  const remote = JSON.parse(response.body);
  expect(remote).toMatchObject({ reason: "antigravity-usage-limited" });
  expect(remote).not.toHaveProperty("usageLimit");
  expect(projectUsageFields(host.service, { usageLimit }, host.service.localDevice)).toEqual({
    usageLimit,
  });
});
