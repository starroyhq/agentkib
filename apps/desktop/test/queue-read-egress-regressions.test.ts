// @vitest-environment node
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { expect, it, describe, vi } from "vitest";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import {
  isReadDeliveryMethod,
  openReadDeliveryService,
} from "@agentkib/backend/read-delivery-service";
import { acquirePortableFileLease } from "@agentkib/backend/managed-session-lock";
import {
  REMOTE_ERROR_CODES,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
} from "@agentkib/runtime-protocol";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { ScopeVersions } from "../../../packages/backend/src/scope-versions";
import {
  checkedCatalogScope,
  runScopedSession,
} from "../../../packages/backend/src/sessions/session-scope";
import { watchScopeTarget } from "../../../packages/backend/src/sessions/scope-target-watch";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest, WebAccessOptions } from "../electron/main/web/service-types";
import { fixture, nativeId, forkId } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

const unavailable = { status: 409, body: { error: REMOTE_ERROR_CODES.sessionUnavailable } };
type Fixture = ReturnType<typeof fixture>;
type Host = Awaited<ReturnType<typeof startHost>>;
type Socket = Awaited<ReturnType<Host["socket"]>>;
type Trace = Parameters<NonNullable<WebAccessOptions["traceRequest"]>>[0];

it("enforces the collection budget at the real read-delivery service boundary", async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  const service = openReadDeliveryService(f.root);
  const pending = Promise.withResolvers<unknown>();
  let calls = 0;
  let finished = false;
  try {
    const reply = service.request(
      {},
      READ_DELIVERY_READ,
      {
        deliveryRequestId: randomUUID(),
        host: { request: { operation: "capabilities", sessionId: f.summary.id } },
      },
      () => true,
      async () => {
        calls++;
        if (calls === 1) await pending.promise;
        finished = true;
        return { result: { sessionId: f.summary.id, features: {} } };
      },
    );
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(reply).resolves.toMatchObject({ error: expect.anything() });
    expect(calls).toBe(1);
    expect(finished).toBe(false);
    const next = await service.request(
      {},
      READ_DELIVERY_READ,
      {
        deliveryRequestId: randomUUID(),
        host: { request: { operation: "capabilities", sessionId: f.summary.id } },
      },
      () => true,
      async () => ({ result: { sessionId: f.summary.id, features: {} } }),
    );
    expect(next.error).toBeUndefined();
    expect(calls).toBe(1);
    pending.resolve(undefined);
  } finally {
    service.close();
    vi.useRealTimers();
  }
});

it("enforces the same collection budget for desktop direct delivery", async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  const service = openReadDeliveryService(f.root);
  const pending = Promise.withResolvers<unknown>();
  let handed: unknown;
  try {
    const direct = service.direct(
      () => true,
      async () => {
        await pending.promise;
        return { result: "late" };
      },
      (reply) => ({
        bytes: new TextEncoder().encode(JSON.stringify(reply)),
        handoff: () => {
          handed = reply;
          return reply;
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10_001);
    const result = await direct;
    expect(result).toBeUndefined();
    expect(handed).toBeUndefined();
    pending.resolve(undefined);
  } finally {
    service.close();
    vi.useRealTimers();
  }
});

function indexedSecondSession(f: Fixture) {
  const history = join(f.home, "sessions", "rollout-" + forkId + ".jsonl");
  writeFileSync(history + ".zst", zstdCompressSync(f.history.replaceAll(nativeId, forkId)));
  const db = new DatabaseSync(join(f.home, "state_5.sqlite"));
  try {
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)").run(
      forkId,
      history,
      f.workspace,
      "Second",
      "cli",
      0,
    );
  } finally {
    db.close();
  }
  const reader = new CodexSessions({ CODEX_HOME: f.home, HOME: f.root, PATH: f.bin });
  f.store.sessions.sync(
    "workspace",
    "codex",
    reader.list(f.workspace).sessions.map(({ session }) => session),
  );
  return f.store.sessions.id("codex", forkId);
}

describe.each(["desktop", "http", "ws"] as const)("paired queue delivery via %s", (transport) => {
  it.each(
    [
      { route: "codex", traceOperation: "codexQueue" },
      { route: "managed", traceOperation: "managedQueue" },
    ].flatMap(({ route, traceOperation }) =>
      (["out of order", "swap reads", "swap results", "swap tickets"] as const).map((mode) => ({
        route,
        mode,
        traceOperation,
      })),
    ),
  )(
    "preserves original recipient on $route with $mode",
    async ({ route, mode, traceOperation }) => {
      const f = fixture(true);
      f.setServerUserAgent("agentkib/0.167.0");
      const ids = [f.summary.id, indexedSecondSession(f)];
      const texts = ["Paused item A", "Paused item B"];
      for (const [index, sessionId] of ids.entries()) {
        const send = async (body: Record<string, unknown> = {}) =>
          f.sendWithState(
            await f.web.request({ operation: "live", sessionId, experimentalEnabled: true }),
            { sessionId, ...body },
          );
        expect(await send()).toMatchObject({ accepted: true });
        expect(await send({ operation: "queue-add", text: texts[index] })).toMatchObject({
          accepted: true,
        });
        expect(await send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
      }
      const authority = openReadDeliveryService(f.root);
      const client = {};
      const traces: Trace[] = [];
      const firstHeld = Promise.withResolvers<void>();
      const secondReady = Promise.withResolvers<void>();
      const secondDelivered = Promise.withResolvers<void>();
      const reads: ReadDeliveryReply<unknown>[] = [];
      const tickets: unknown[] = [];
      const preparations = [];
      const unchanged = f.methods.filter((method) => method !== "thread/queue/list");
      const sockets: Socket[] = [];
      let host: Host | undefined;
      try {
        host = await startHost({
          root: f.root,
          workspace: f.workspace,
          readOptions: { traceRequest: (event) => traces.push(event) },
          rpc: async (_method, input) => {
            const { request } = (input as HostSessionRequest).host;
            if (request.operation === "catalog")
              return { sessions: ids.map((id) => ({ ...f.summary, id })) };
            throw new Error("Read bypassed the guarded connection");
          },
          readDelivery: {
            dataDir: f.root,
            connect: () => ({
              current: () => true,
              async request<T>(method: string, params: unknown): Promise<T> {
                if (!isReadDeliveryMethod(method)) throw new Error("Unexpected private method");
                const reply = await authority.request(
                  client,
                  method,
                  params,
                  () => true,
                  async () => {
                    const { request } = (params as HostSessionRequest).host;
                    const result = await f.web.managedQueueList(request);
                    expect(result).toMatchObject({ sessionId: request.sessionId });
                    return { result };
                  },
                );
                if (reply.error)
                  throw new RuntimeRequestError(
                    reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                  );
                if (method === READ_DELIVERY_READ) {
                  const id = (params as HostSessionRequest).host.request.sessionId;
                  const index = ids.findIndex((candidate) => candidate === id);
                  reads[index] = reply.result as ReadDeliveryReply<unknown>;
                  if (mode === "swap reads" || mode === "swap results") {
                    if (index === 0) {
                      firstHeld.resolve();
                      await secondReady.promise;
                    } else secondReady.resolve();
                    const other = reads[1 - index];
                    return (
                      mode === "swap reads" ? other : { ...reads[index], result: other.result }
                    ) as T;
                  }
                  if (mode === "out of order" && index === 0) {
                    firstHeld.resolve();
                    await secondDelivered.promise;
                  }
                }
                if (method === READ_DELIVERY_PREPARE) {
                  preparations.push(params);
                  if (mode === "swap tickets") {
                    const index = tickets.push(reply.result) - 1;
                    if (index === 0) {
                      firstHeld.resolve();
                      await secondReady.promise;
                    } else secondReady.resolve();
                    return tickets[1 - index] as T;
                  }
                }
                return reply.result as T;
              },
            }),
          },
        });
        if (transport === "ws") sockets.push(await host.socket(), await host.socket());
        const readers =
          transport === "ws"
            ? sockets.map(({ request }) => request)
            : [host[transport], host[transport]];
        const first = readers[0](`/${route}/queue?sessionId=${ids[0]}`);
        await Promise.race([
          firstHeld.promise,
          first.then((result) => {
            throw new Error("First read bypassed the rendezvous: " + JSON.stringify(result));
          }),
        ]);
        const second = readers[1](`/${route}/queue?sessionId=${ids[1]}`).finally(() =>
          secondDelivered.resolve(),
        );
        const received = await Promise.all([first, second]);
        if (mode === "out of order") {
          expect(received).toEqual(
            ids.map((sessionId, index) =>
              expect.objectContaining({
                status: 200,
                body: expect.objectContaining({
                  sessionId,
                  data: [expect.objectContaining({ text: texts[index] })],
                }),
              }),
            ),
          );
        } else {
          expect(received).toEqual([unavailable, unavailable]);
        }
        expect(preparations).toHaveLength(
          mode === "out of order" || mode === "swap tickets" ? 2 : 0,
        );
        const queueTraces = traces.filter(
          (event) => event.kind === "request" && event.operation === traceOperation,
        );
        expect(queueTraces).toHaveLength(2);
        expect(queueTraces.map(({ outcome, reason }) => [outcome, reason])).toEqual(
          Array.from({ length: 2 }, () =>
            mode === "out of order"
              ? ["completed", undefined]
              : ["refused", REMOTE_ERROR_CODES.sessionUnavailable],
          ),
        );
        expect(f.methods.filter((method) => method !== "thread/queue/list")).toEqual(unchanged);
      } finally {
        secondReady.resolve();
        secondDelivered.resolve();
        for (const socket of sockets) socket.close();
        await host?.dispose();
        authority.close();
      }
    },
  );
});

describe.each(["http", "ws"] as const)("authorization during queue reads via %s", (transport) => {
  it.each([
    { action: "archive", operation: "queue-list", point: "dispatch" },
    { action: "revoke and archive", operation: "queue-list", point: "dispatch" },
    { action: "revoke and archive", operation: "capabilities", point: "dispatch" },
    { action: "revoke and archive", operation: "queue-list", point: "reply" },
    { action: "revoke and archive", operation: "capabilities", point: "prepare" },
    { action: "downgrade", operation: "capabilities", point: "reply" },
    { action: "downgrade", operation: "capabilities", point: "prepare" },
  ] as const)(
    "$action at $point while reading $operation",
    async ({ action, operation, point }) => {
      const f = fixture(true);
      const sessionId = f.summary.id;
      const original = { ...f.store.sessions.get(sessionId)!, native_ref: nativeId };
      const locks = join(f.home, "thread-writer-locks");
      await mkdir(locks, { recursive: true });
      const release = acquirePortableFileLease(join(locks, nativeId + ".lock"));
      const authority = openReadDeliveryService(f.root);
      const client = {};
      const scoped = action === "downgrade";
      const versions = new ScopeVersions(() => {});
      const registration = (id: string) => f.store.workspaces.scopeRegistration(id);
      const scopeOwner: Parameters<typeof runScopedSession>[0] = {
        stamp: () => versions.stamp(),
        registration,
        watch: ({ workspaceId, session, nativeId }) =>
          watchScopeTarget(
            versions,
            f.store,
            f.root,
            () => registration(workspaceId),
            session,
            nativeId,
            () => undefined,
          ),
        session: async (id, captureNative) =>
          checkedCatalogScope(
            await f.web.catalogScope(id, { catalogScopes: () => [] }, captureNative, true),
            f.store.sessions.get(id),
          ),
      };
      const scopedReads: boolean[] = [];
      let selections = 0;
      let changed = false;
      let host: Host | undefined;
      let socket: Socket | undefined;
      async function change() {
        if (changed) return;
        changed = true;
        if (action === "downgrade") {
          await host!.setReadAccess();
        } else {
          if (action === "revoke and archive") await host!.revoke();
          f.store.sessions.sync("workspace", "codex", [{ ...original, archived: true }]);
        }
      }
      try {
        host = await startHost({
          root: f.root,
          workspace: f.workspace,
          readOptions: {
            supportsCatalogScope: true,
            scopedSessionReads: async () => {
              selections++;
              return scoped;
            },
            scopeRuntime: () => ({
              boot: versions.boot,
              capabilities: [
                SESSION_SCOPE_PROOF_CAPABILITY,
                SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
              ],
            }),
          },
          rpc: async (_method, input) => {
            const { request } = (input as HostSessionRequest).host;
            if (request.operation === "catalog-scope")
              return f.web.catalogScope(request.sessionId, { catalogScopes: () => [] });
            if (request.operation === "catalog") return { sessions: [f.summary] };
            throw new Error("Read bypassed the guarded connection");
          },
          readDelivery: {
            dataDir: f.root,
            connect: () => ({
              current: () => true,
              async request<T>(method: string, params: unknown): Promise<T> {
                if (!isReadDeliveryMethod(method)) throw new Error("Unexpected private method");
                const reply = await authority.request(
                  client,
                  method,
                  params,
                  () => true,
                  async () => {
                    const { host } = params as HostSessionRequest;
                    scopedReads.push(!!host.scope);
                    const read = () =>
                      operation === "queue-list"
                        ? f.web.managedQueueList(host.request)
                        : f.web.managedQuery(host.request);
                    const result = host.scope
                      ? await runScopedSession(scopeOwner, host, read)
                      : await read();
                    if (point === "dispatch") await change();
                    return { result };
                  },
                );
                if (
                  (method === READ_DELIVERY_READ && point === "reply") ||
                  (method === READ_DELIVERY_PREPARE && point === "prepare")
                )
                  await change();
                if (reply.error)
                  throw new RuntimeRequestError(
                    reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                  );
                return reply.result as T;
              },
            }),
          },
        });
        expect(
          await f.send({
            deviceId: host.deviceId,
            allowOwnerWait: true,
            requestId: randomUUID(),
            text: "Waiting fixture",
          }),
        ).toMatchObject({ accepted: true, status: "waiting-for-owner" });
        if (transport === "ws") socket = await host.socket();
        const read = socket?.request ?? host.http;
        const route = operation === "queue-list" ? "/codex/queue" : "/managed/capabilities";
        const response = await read(`${route}?sessionId=${sessionId}`);
        expect(changed).toBe(true);
        if (action === "downgrade") {
          expect(response).toMatchObject({
            status: 200,
            body: {
              features: {
                "queue-list": { available: false },
                "queue-delete": { available: false },
              },
            },
          });
          expect(scopedReads).toEqual([true, true]);
          expect(selections).toBe(1);
        } else if (action === "revoke and archive") {
          expect(response).toEqual({
            status: 401,
            body: { error: REMOTE_ERROR_CODES.accessEnded },
          });
        } else {
          expect(response).toEqual(unavailable);
        }
      } finally {
        socket?.close();
        await host?.dispose();
        authority.close();
        release();
      }
    },
  );
});

it("keeps the existing oversized WebSocket response without preparing its ticket", async () => {
  const f = fixture();
  f.setServerUserAgent("agentkib/0.167.0");
  const sessionId = f.summary.id;
  expect(await f.send()).toMatchObject({ accepted: true });
  expect(await f.send({ operation: "queue-add", text: "Paused fixture" })).toMatchObject({
    accepted: true,
  });
  expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
  let textLength = 16_000;
  f.intercept((method) => {
    if (method !== "thread/queue/list") return;
    return {
      data: Array.from({ length: 72 }, (_, index) => ({
        id: `native-${index}`,
        input: [{ type: "text", text: "x".repeat(textLength) }],
      })),
      nextCursor: null,
    };
  });
  const authority = openReadDeliveryService(f.root);
  const client = {};
  const traces: Trace[] = [];
  let prepared = 0;
  let cancelled = 0;
  let host: Host | undefined;
  let socket: Socket | undefined;
  try {
    host = await startHost({
      root: f.root,
      workspace: f.workspace,
      readOptions: { traceRequest: (event) => traces.push(event) },
      rpc: async (_method, input) => {
        if ((input as HostSessionRequest).host.request.operation === "catalog")
          return { sessions: [f.summary] };
        throw new Error("Read bypassed the guarded connection");
      },
      readDelivery: {
        dataDir: f.root,
        connect: () => ({
          current: () => true,
          async request<T>(method: string, params: unknown): Promise<T> {
            if (!isReadDeliveryMethod(method)) throw new Error("Unexpected private method");
            if (method === READ_DELIVERY_PREPARE) prepared++;
            if (method === READ_DELIVERY_CANCEL) cancelled++;
            const reply = await authority.request(
              client,
              method,
              params,
              () => true,
              async () => ({
                result: await f.web.managedQueueList((params as HostSessionRequest).host.request),
              }),
            );
            if (reply.error)
              throw new RuntimeRequestError(
                reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
              );
            return reply.result as T;
          },
        }),
      },
    });
    socket = await host.socket();
    const path = `/managed/queue?sessionId=${sessionId}`;
    const http = await host.http(path);
    expect(http.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(http.body))).toBeGreaterThan(1024 * 1024);
    expect(await socket.request(path)).toEqual({
      status: 502,
      body: { error: "response_too_large", controlOutcome: "unknown" },
    });
    expect(prepared).toBe(1);
    expect(cancelled).toBe(2);
    expect(traces.filter((event) => event.operation === "managedQueue").at(-1)).toMatchObject({
      outcome: "unknown",
      reason: REMOTE_ERROR_CODES.responseTooLarge,
    });

    textLength = 13_000;
    const smaller = await socket.request(path);
    expect(smaller).toMatchObject({ status: 200, body: { sessionId, paused: true } });
    expect(smaller.body.data).toHaveLength(73);
    expect(prepared).toBe(2);
  } finally {
    socket?.close();
    await host?.dispose();
    authority.close();
  }
});

const directoryReadWindows = [
  { route: "capabilities", after: "first read" },
  { route: "capabilities", after: "first failure" },
  { route: "capabilities", after: "prepare" },
  { route: "queue", after: "first read" },
] as const;

describe.each(["http", "ws"] as const)(
  "original grant on the second directory read via %s",
  (transport) => {
    it.each(
      ["codex", "managed"].flatMap((family) =>
        directoryReadWindows.flatMap((window) =>
          (["row", "no row", "read error"] as const).flatMap((directory) =>
            [false, true].map((revoked) => ({ ...window, family, directory, revoked })),
          ),
        ),
      ),
    )(
      "$family/$route after $after, $directory, revoked=$revoked",
      async ({ route, after, family, directory, revoked }) => {
        const f = fixture(true);
        const sessionId = f.summary.id;
        const locks = join(f.home, "thread-writer-locks");
        await mkdir(locks, { recursive: true });
        const release = acquirePortableFileLease(join(locks, nativeId + ".lock"));
        const authority = openReadDeliveryService(f.root);
        const client = {};
        const cancelled = new Set<string>();
        let observedFirstCandidate: string | undefined;
        let reads = 0;
        let directoryReads = 0;
        let prepares = 0;
        let host: Host | undefined;
        let socket: Socket | undefined;
        try {
          host = await startHost({
            root: f.root,
            workspace: f.workspace,
            readOptions: { supportsCatalogScope: true },
            rpc: async (_method, input) => {
              const { request } = (input as HostSessionRequest).host;
              if (request.operation === "catalog") return { sessions: [f.summary] };
              if (request.operation !== "catalog-scope")
                throw new Error("Read bypassed guarded connection");
              if (++directoryReads === 2) {
                if (route === "capabilities" && after === "first read")
                  expect(cancelled.has(observedFirstCandidate!)).toBe(true);
                if (revoked) await host!.revoke();
                if (directory === "no row") f.store.sessions.sync("workspace", "codex", []);
                if (directory === "read error") throw new Error("Synthetic catalog failure");
              }
              return f.web.catalogScope(request.sessionId, { catalogScopes: () => [] });
            },
            readDelivery: {
              dataDir: f.root,
              connect: () => ({
                current: () => true,
                async request<T>(method: string, input: unknown): Promise<T> {
                  if (!isReadDeliveryMethod(method)) throw new Error("Unexpected private method");
                  if (method === READ_DELIVERY_CANCEL)
                    cancelled.add((input as { candidate: string }).candidate);
                  if (method === READ_DELIVERY_READ && ++reads === 1 && after === "first failure") {
                    await host!.setReadAccess();
                    throw new RuntimeRequestError({
                      code: -32000,
                      message: "Synthetic first read failure",
                      data: { detail: REMOTE_ERROR_CODES.sessionUnavailable },
                    });
                  }
                  const reply = await authority.request(
                    client,
                    method,
                    input,
                    () => true,
                    async () => {
                      const { request } = (input as HostSessionRequest).host;
                      return {
                        result:
                          route === "queue"
                            ? await f.web.managedQueueList(request)
                            : await f.web.managedQuery(request),
                      };
                    },
                  );
                  if (reply.error)
                    throw new RuntimeRequestError(
                      reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                    );
                  if (method === READ_DELIVERY_READ && reads === 1) {
                    observedFirstCandidate = (reply.result as ReadDeliveryReply<unknown>).candidate
                      ?.id;
                    if (route === "capabilities" && after === "first read")
                      await host!.setReadAccess();
                  }
                  if (method === READ_DELIVERY_PREPARE && ++prepares === 1 && after === "prepare")
                    await host!.setReadAccess();
                  return reply.result as T;
                },
              }),
            },
          });
          const requestId = randomUUID();
          expect(
            await f.send({
              deviceId: host.deviceId,
              requestId,
              text: "Waiting fixture",
              allowOwnerWait: true,
            }),
          ).toMatchObject({ accepted: true, status: "waiting-for-owner" });
          if (transport === "ws") socket = await host.socket();
          const read = socket?.request ?? host.http;
          const response = await read(`/${family}/${route}?sessionId=${sessionId}`);
          expect(directoryReads).toBe(2);
          expect(reads).toBe(!revoked && directory === "row" && route === "capabilities" ? 2 : 1);
          if (revoked) {
            expect(response).toEqual({
              status: 401,
              body: { error: REMOTE_ERROR_CODES.accessEnded },
            });
          } else if (directory === "read error") {
            expect(response).toEqual({
              status: 500,
              body: { error: REMOTE_ERROR_CODES.requestFailed },
            });
          } else if (directory === "no row") {
            expect(response).toEqual({
              status: 403,
              body: { error: REMOTE_ERROR_CODES.workspaceNotAuthorized },
            });
          } else if (route === "capabilities") {
            expect(response).toMatchObject({
              status: 200,
              body: {
                features: {
                  "queue-list": { available: false },
                  "queue-delete": { available: false },
                },
              },
            });
          } else {
            expect(response).toMatchObject({
              status: 200,
              body: { sessionId, data: [{ id: requestId, text: "Waiting fixture" }] },
            });
          }
        } finally {
          socket?.close();
          await host?.dispose();
          authority.close();
          release();
        }
      },
    );
  },
);
