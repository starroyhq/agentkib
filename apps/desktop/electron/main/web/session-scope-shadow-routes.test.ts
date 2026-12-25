// @vitest-environment node
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeRequestError } from "../runtime-host";
import { WebAccessService, type HostSessionRequest } from "./service";
import { WebAccessSnapshot } from "./access-state";
import {
  SessionScopeShadow,
  type ShadowScopeEnvelope,
  type ShadowScopeOperation,
  type ShadowScopeOutcome,
} from "./session-scope-shadow";

const sessionId = "shadow-route-session";
const workspaceId = "allowed-workspace";
const outside = "outside-workspace";
const boot = "synthetic-runtime";
const readState = { readState: { status: "unread", version: "native:one" } };
const currentResults = {
  "read-state": readState,
  live: { sessionId, workspaceId, status: "idle", executionMode: "managed" },
  capabilities: { status: "idle", executionMode: "managed", features: {} },
  events: { events: [], next_cursor: "older", warnings: [] },
  "session-image": { mimeType: "image/png", base64: "YWJj" },
};
const routes = [
  ["read-state", `/read-state?sessionId=${sessionId}`],
  ["live", `/live?sessionId=${sessionId}`],
  ["capabilities", `/managed/capabilities?sessionId=${sessionId}`],
  ["events", `/events?sessionId=${sessionId}&limit=12`],
  ["session-image", `/session-images?sessionId=${sessionId}&imageId=opaque-image`],
] as const;
const transports = ["paired", "local"] as const;
const routeCases = transports.flatMap((transport) =>
  routes.map(([operation, path]) => [transport, operation, path] as const),
);

function metadataReply(
  id: string,
  agent: string,
  owner: string,
  stamp: { boot: string; registry: number; attribution: number },
) {
  return {
    scope: {
      ...stamp,
      session: { requested: id, canonical: id, agent, workspaceId: owner, registered: true },
    },
    result: {
      handled: true,
      session: { id, agent, workspace_id: owner, workspaceRegistered: true },
    },
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function pairedHost(
  options: (dataDir: string) => ConstructorParameters<typeof WebAccessService>[0],
) {
  const dataDir = await mkdtemp(join(tmpdir(), "agentkib-shadow-routes-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  const { port } = address;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  const service = new WebAccessService(options(dataDir));
  cleanups.push(() => service.shutdown());
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: "",
    allowedWorkspaceIds: [workspaceId],
    experimentalEnabled: false,
  });
  const origin = `http://127.0.0.1:${port}`;
  const host = `${origin}/api/web/v1`;
  const access = await fetch(`${host}/access`, { headers: { Origin: origin } });
  const cookie = access.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = (await access.json()) as { csrfToken: string };
  const http = async (path: string, body?: unknown) => {
    const response = await fetch(`${host}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        ...(body !== undefined && {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      cache: response.headers.get("cache-control"),
      body: await response.text(),
    };
  };
  const pairing = await service.request({ operation: "generate-code", access: "read" });
  const paired = await http("/pair", { code: pairing.code?.value, name: "Synthetic device" });
  expect(paired.status).toBe(200);
  const { device } = JSON.parse(paired.body) as {
    device: { id: string; accessMode: string; send: boolean; approve: boolean };
  };
  expect(device).toMatchObject({ accessMode: "full", send: false, approve: false });
  const owner = service as unknown as {
    server: Server;
    credentials: Array<{ device: { id: string; accessMode?: string }; expiresAt: number }>;
  };
  const credential = owner.credentials.find((item) => item.device.id === device.id)!;
  return {
    dataDir,
    service,
    listener: owner.server,
    http,
    local: (path: string) => service.localRequest(path),
    expires: () => (credential.expiresAt = Date.now() - 1),
    restrict: () => delete credential.device.accessMode,
    revoke: () => service.request({ operation: "revoke", id: device.id }),
  };
}

async function fixture(withShadow = true) {
  let supported = false;
  let binding = workspaceId;
  let attribution = 1;
  const watermark = () => ({ boot, registry: 1, attribution });
  const shadowResult = deferred<unknown>();
  const recorded = deferred<unknown>();
  const record = vi.fn((event: unknown) => recorded.resolve(event));
  const shadow = vi.fn(() => shadowResult.promise);
  const scopeShadow = new SessionScopeShadow({
    runtime: () => ({ boot, capabilities: supported ? ["session-scope-proof"] : [] }),
    watermark,
    request: shadow,
    record,
  });
  const read = vi.fn(async (operation: string): Promise<unknown> => {
    if (operation === "read-state-update") return readState;
    if (Object.hasOwn(currentResults, operation))
      return currentResults[operation as ShadowScopeOperation];
    throw new Error(`Unexpected current operation: ${operation}`);
  });
  const current = vi.fn(async ({ host: { request } }: HostSessionRequest) => {
    if (request.operation === "catalog-scope")
      return {
        handled: true,
        session: {
          id: sessionId,
          workspace_id: binding,
          agent: "codex",
          workspaceRegistered: true,
        },
      };
    if (request.operation === "desktop-events")
      return { handled: true, page: await read("events") };
    return read(String(request.operation));
  });
  const web = await pairedHost((dataDir) => ({
    dataDir,
    staticDir: dataDir,
    sessionRequest: current,
    supportsCatalogScope: true,
    workspaceRequest: async () =>
      [workspaceId, outside].map((id) => ({ id, name: id, path: join(dataDir, id) })),
    ...(withShadow && { scopeShadow }),
  }));
  cleanups.push(() => shadowResult.resolve(undefined));
  return {
    ...web,
    current,
    read,
    shadow,
    record,
    recorded: recorded.promise,
    enable: () => {
      supported = true;
    },
    move: () => {
      binding = outside;
      attribution++;
    },
    denyShadow: (detail = "access-changed", stampRefusal = false) =>
      shadowResult.reject(
        new RuntimeRequestError({
          code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          message: "AgentKib command failed",
          data: {
            detail,
            stage: "not-dispatched",
            ...(stampRefusal && { scope: watermark(), scopeReason: "outside-claim" }),
          },
        }),
      ),
    settleShadow: (bootId = boot) =>
      shadowResult.resolve(
        metadataReply(sessionId, "codex", binding, { ...watermark(), boot: bootId }),
      ),
  };
}

it.each(routeCases)(
  "keeps the %s %s GET on the current response while the metadata proof waits",
  async (transport, operation, path) => {
    const f = await fixture();
    const get = transport === "local" ? f.local : f.http;
    f.current.mockClear();
    const before = await get(path);
    expect(before.status).toBe(200);
    expect(f.shadow).not.toHaveBeenCalled();
    const currentCalls = f.current.mock.calls.slice();

    f.enable();
    f.current.mockClear();
    f.read.mockClear();
    expect(await get(path)).toEqual(before);
    expect(f.current.mock.calls).toEqual(currentCalls);
    expect(f.read).toHaveBeenCalledExactlyOnceWith(operation);
    expect(f.shadow).toHaveBeenCalledExactlyOnceWith({
      host: {
        request: { operation: "catalog-scope", sessionId },
        scope: expect.objectContaining({ workspaces: "registered" }),
      },
    });
    expect(f.record).not.toHaveBeenCalled();

    f.settleShadow();
    expect(await f.recorded).toEqual({
      kind: "session-scope-shadow",
      tier: "full",
      operation,
      outcome: "match",
    });
  },
);

it("keeps the read-state POST on its existing single-write path", async () => {
  const f = await fixture();
  f.enable();
  const response = await f.http("/read-state", {
    sessionId,
    expectedVersion: "native:one",
    seenResultId: "seen-turn",
  });
  expect(response.status).toBe(200);
  expect(response.body).toBe(JSON.stringify(readState));
  expect(f.read).toHaveBeenCalledExactlyOnceWith("read-state-update");
  expect(f.shadow).not.toHaveBeenCalled();
  expect(f.record).not.toHaveBeenCalled();
});

it("keeps the original response if no shadow observer is injected", async () => {
  const f = await fixture(false);
  f.enable();
  const response = await f.http(routes[0][1]);
  expect(response.status).toBe(200);
  expect(response.body).toBe(JSON.stringify(readState));
  expect(f.shadow).not.toHaveBeenCalled();
});

function holdCurrentRead(f: Awaited<ReturnType<typeof fixture>>) {
  const started = deferred<void>();
  const reply = deferred<unknown>();
  cleanups.push(() => reply.resolve(readState));
  f.read.mockImplementationOnce(async (operation) => {
    expect(operation).toBe("read-state");
    started.resolve();
    return reply.promise;
  });
  const pending = f.http(routes[0][1]);
  return {
    pending,
    started: Promise.race([
      started.promise,
      pending.then(() => {
        throw new Error("Current request settled before the read began");
      }),
    ]),
    release: () => reply.resolve(readState),
  };
}

it("keeps the foreground denial and skips the probe after an in-flight workspace move", async () => {
  const f = await fixture();
  f.enable();
  const read = holdCurrentRead(f);
  await read.started;
  expect(f.shadow).not.toHaveBeenCalled();
  f.move();
  read.release();

  const response = await read.pending;
  expect(response.status).toBe(403);
  expect(JSON.parse(response.body)).toMatchObject({ error: "workspace_not_authorized" });
  expect(response.body).not.toContain("native:one");
  expect(await f.recorded).toEqual({
    kind: "session-scope-shadow",
    tier: "full",
    operation: "read-state",
    outcome: "window",
  });
  expect(f.shadow).not.toHaveBeenCalled();
});

it("discards a newer workspace proof after the foreground response was sent", async () => {
  const f = await fixture();
  f.enable();
  const response = await f.http(routes[0][1]);
  expect(response.status).toBe(200);
  expect(response.body).toBe(JSON.stringify(readState));
  expect(f.shadow).toHaveBeenCalledOnce();
  f.move();
  f.settleShadow();
  expect(await f.recorded).toMatchObject({ outcome: "window" });
});

it.each(["revoked", "expired"] as const)(
  "rechecks the %s device before deciding whether to run the probe",
  async (ending) => {
    const f = await fixture();
    f.enable();
    const read = holdCurrentRead(f);
    await read.started;
    expect(f.shadow).not.toHaveBeenCalled();
    if (ending === "expired") f.expires();
    else await f.revoke();
    read.release();

    const response = await read.pending;
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toMatchObject({ error: "access_ended" });
    expect(response.body).not.toContain("native:one");
    expect(await f.recorded).toEqual({
      kind: "session-scope-shadow",
      tier: "full",
      operation: "read-state",
      outcome: "window",
    });
    expect(f.shadow).not.toHaveBeenCalled();
  },
);

it.each(["expiry", "quit", "deadline"] as const)(
  "handles the pending revocation snapshot during %s",
  async (kind) => {
    const f = await fixture();
    const started = deferred<void>();
    const flush = deferred<void>();
    const saved = deferred<void>();
    const original = WebAccessSnapshot.prototype.save;
    const save = vi
      .spyOn(WebAccessSnapshot.prototype, "save")
      .mockImplementationOnce(async function (
        this: WebAccessSnapshot,
        directory,
        contents,
        revoking,
      ) {
        started.resolve();
        await flush.promise;
        await original.call(this, directory, contents, revoking);
        saved.resolve();
      });
    try {
      let revoke: Promise<unknown> | undefined;
      if (kind !== "quit") {
        f.enable();
        const read = holdCurrentRead(f);
        await read.started;
        f.expires();
        read.release();
        expect((await read.pending).status).toBe(401);
      } else {
        revoke = f.revoke();
      }
      await started.promise;
      const closed = kind !== "quit" ? once(f.listener, "close") : undefined;
      if (kind === "deadline") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let returned = false;
      const stopped = (kind === "quit" ? f.service.dispose() : f.service.shutdown()).then(() => {
        returned = true;
      });
      try {
        if (closed) await closed;
        await setImmediate();
        expect(returned).toBe(false);
        if (kind === "deadline") {
          await vi.advanceTimersByTimeAsync(1_999);
          expect(returned).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(returned).toBe(true);
          expect((await new WebAccessSnapshot().load(f.dataDir, {}))?.credentials).toHaveLength(1);
        }
      } finally {
        vi.useRealTimers();
        flush.resolve();
        await stopped;
        await saved.promise;
        await revoke;
      }
      expect((await new WebAccessSnapshot().load(f.dataDir, {}))?.credentials).toEqual([]);
    } finally {
      flush.resolve();
      save.mockRestore();
    }
  },
);

it("records an older runtime proof as outside the comparison window without changing the current response", async () => {
  const f = await fixture();
  const before = await f.http(routes[0][1]);
  f.enable();
  expect(await f.http(routes[0][1])).toEqual(before);
  f.settleShadow("previous-runtime");
  expect(await f.recorded).toEqual({
    kind: "session-scope-shadow",
    tier: "full",
    operation: "read-state",
    outcome: "window",
  });
});

it.each([
  { route: "managed", scope: { workspaces: [workspaceId] } },
  { route: "codex", scope: { workspaces: [workspaceId], agents: ["codex"] } },
])(
  "preserves restricted $route capabilities and matches a stamped scope denial",
  async ({ route, scope }) => {
    const f = await fixture();
    f.restrict();
    f.move();
    f.read.mockResolvedValue({
      status: "running",
      executionMode: "codex-managed",
      features: { send: { available: true }, resources: { available: true } },
    });
    const path = `/${route}/capabilities?sessionId=${sessionId}`;
    const response = await f.http(path);
    expect(response.status).toBe(200);
    const denied = { available: false, reason: "permission_denied" };
    expect(JSON.parse(response.body)).toEqual({
      status: "running",
      executionMode: "codex-managed",
      features: { send: denied, resources: denied, context: denied },
    });
    f.enable();
    expect(await f.http(path)).toEqual(response);
    expect(f.shadow).toHaveBeenCalledExactlyOnceWith({
      host: {
        request: { operation: "catalog-scope", sessionId },
        scope,
      },
    });
    f.denyShadow(REMOTE_ERROR_CODES.workspaceNotAuthorized, true);
    expect(await f.recorded).toEqual({
      kind: "session-scope-shadow",
      tier: "allowlist",
      operation: "capabilities",
      outcome: "match",
      refusal: "outside-claim",
    });
  },
);

it("counts in-scope read-only capabilities as allowed even if every control is denied", async () => {
  const f = await fixture();
  f.restrict();
  f.enable();
  f.read.mockResolvedValueOnce({
    status: "running",
    executionMode: "codex-managed",
    features: { send: { available: true } },
  });
  const response = await f.http(routes[2][1]);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toMatchObject({
    status: "running",
    features: { send: { available: false, reason: "permission_denied" } },
  });
  f.settleShadow();
  expect(await f.recorded).toEqual({
    kind: "session-scope-shadow",
    tier: "allowlist",
    operation: "capabilities",
    outcome: "match",
  });
});

it("compares the five GETs over a modeled 59-workspace, 3086-session catalog", async () => {
  // The current handler returns a directory for the host to authorize. The
  // proof handler independently looks up one session against its registration set.
  const workspaces = Array.from({ length: 59 }, (_, index) => "model-workspace-" + index);
  const sessions = Array.from({ length: 3086 }, (_, index) => ({
    id: "model-session-" + index,
    agent: "codex",
    workspace_id: workspaces[index % workspaces.length]!,
  }));
  const removedWorkspace = workspaces.at(-1)!;
  const registry = new Set(workspaces);
  const owners = new Map(sessions.map((row) => [row.id, row]));
  const current = vi.fn(async ({ host: { request } }: HostSessionRequest) => {
    if (request.operation === "catalog") return { sessions };
    const operation = request.operation as ShadowScopeOperation;
    if (!Object.hasOwn(currentResults, operation)) throw new Error("Unexpected modeled read");
    const row = owners.get(String(request.sessionId));
    return operation === "live"
      ? { ...currentResults.live, sessionId: row?.id, workspaceId: row?.workspace_id }
      : currentResults[operation];
  });
  let olderRuntime = true;
  let responseBoot = boot;
  const shadow = vi.fn(async ({ host: { scope, request } }: ShadowScopeEnvelope) => {
    expect(request).toEqual({ operation: "catalog-scope", sessionId: expect.any(String) });
    const row = owners.get(String(request.sessionId));
    if (
      !row ||
      !registry.has(row.workspace_id) ||
      (scope.workspaces !== "registered" && !scope.workspaces.includes(row.workspace_id))
    )
      throw new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: { detail: REMOTE_ERROR_CODES.workspaceNotAuthorized, stage: "not-dispatched" },
      });
    return metadataReply(row.id, row.agent, row.workspace_id, {
      boot: responseBoot,
      registry: 2,
      attribution: 2,
    });
  });
  let finished = deferred<ShadowScopeOutcome>();
  const counts: Record<ShadowScopeOutcome, number> = {
    match: 0,
    "shadow-wider": 0,
    "current-wider": 0,
    window: 0,
    skipped: 0,
  };
  const scopeShadow = new SessionScopeShadow({
    runtime: () => ({ boot, capabilities: olderRuntime ? [] : ["session-scope-proof"] }),
    watermark: () => ({ boot, registry: 2, attribution: 2 }),
    request: shadow,
    record: ({ outcome }) => {
      counts[outcome]++;
      finished.resolve(outcome);
    },
  });
  const { http } = await pairedHost((dataDir) => ({
    dataDir,
    staticDir: dataDir,
    sessionRequest: current,
    workspaceRequest: async () =>
      [...registry].map((id) => ({ id, name: id, path: join(dataDir, id) })),
    scopeShadow,
  }));
  registry.delete(removedWorkspace);
  const samples = [
    { id: sessions[0]!.id, status: 200 },
    { id: sessions.at(-1)!.id, status: 200 },
    { id: sessions.find((item) => item.workspace_id === removedWorkspace)!.id, status: 403 },
    { id: "missing-model-session", status: 403 },
  ];
  for (const [, route] of routes) {
    for (const { id, status } of samples) {
      const url = route.replace(sessionId, id);
      olderRuntime = true;
      const before = await http(url);
      expect(before.status, url).toBe(status);
      olderRuntime = false;
      finished = deferred<ShadowScopeOutcome>();
      expect(await http(url)).toEqual(before);
      expect(await finished.promise, url).toBe(status === 200 ? "match" : "skipped");
    }
  }
  responseBoot = "earlier-runtime";
  finished = deferred<ShadowScopeOutcome>();
  const stale = await http(routes[0][1].replace(sessionId, sessions[0]!.id));
  expect(stale.status).toBe(200);
  expect(stale.body).toBe(JSON.stringify(readState));
  expect(await finished.promise).toBe("window");
  expect(shadow).toHaveBeenCalledTimes(21);
  expect(counts).toEqual({
    match: 10,
    "shadow-wider": 0,
    "current-wider": 0,
    skipped: 10,
    window: 1,
  });
});
