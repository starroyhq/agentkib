// @vitest-environment node
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request, ServerResponse } from "node:http";
import { WebAccessService, createWebControlState } from "./service";
import { ConversationHub, InvalidSessionSubscriptionError } from "../conversation-hub";
import { CatalogChanges, projectCatalogForClient, scopeCatalogPatch } from "./catalog-stream";
import { projectTaskSummary } from "./task-summary";
import { RuntimeRequestError, RuntimeUnavailableError } from "../runtime-host";
import { RUNTIME_METHODS, type SessionStreamEvent } from "../../generated/runtime-protocol";
import {
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  sessionRouteMessageLimit,
  SESSION_MESSAGE_LIMITS,
  SESSION_OUTCOME_GRACE_MS,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { approveLegacyBrowser, readGrantEpochs, seedLegacyPending } from "./legacy-pairing-fixture";
import { ClaudeHostScheduler, type ScheduleInvalidationSource } from "./claude-scheduler";
import { RelayManager } from "./relay/manager";
import { SseParser, type ConversationTaskSummary } from "@agentkib/web-client";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it.each([
  ["darwin", true],
  ["linux", false],
  ["win32", false],
] as const)(
  "projects Antigravity project roles in remote catalog rows on %s",
  (platform, supported) => {
    const row = {
      id: "agy",
      workspace_id: "project",
      agent: "antigravity",
      title: "Antigravity",
      origin: "interactive",
      availability: "readable",
      archived: false,
      sidechain: false,
    } as const;
    const projected = { ...row, projectAgent: { lead: supported, worker: supported } };
    expect(projectCatalogForClient({ sessions: [row] }, true, platform)).toEqual({
      sessions: [projected],
    });
    expect(
      projectCatalogForClient(
        { sessions: [{ ...row, orchestrationDeleteProtected: true }] },
        false,
        platform,
      ),
    ).toEqual({
      sessions: [{ ...projected, orchestrationDeleteProtected: true }],
    });
    const update = { sessionId: row.id, workspaceId: row.workspace_id, auxiliary: false, row };
    expect(
      scopeCatalogPatch({ updates: [update] }, [row.workspace_id], false, 2, platform),
    ).toEqual({
      updates: [{ ...update, row: projected }],
    });
    expect(scopeCatalogPatch({ updates: [update] }, [row.workspace_id], true, 2, platform)).toEqual(
      {
        updates: [{ ...update, row: projected }],
      },
    );
  },
);

it.each([
  ["darwin", true],
  ["linux", false],
  ["win32", false],
] as const)(
  "projects Antigravity project roles in localSubscribe catalog patch events on %s",
  async (platform, supported) => {
    const row = {
      id: "agy",
      workspace_id: "project",
      agent: "antigravity",
      title: "Antigravity",
      origin: "interactive",
      availability: "readable",
      archived: false,
      sidechain: false,
      orchestrationDeleteProtected: true,
    } as const;
    const expectedRow = {
      ...row,
      projectAgent: { lead: supported, worker: supported },
    };
    const subId = "local-sub-1";
    const tempDir = await mkdtemp(join(tmpdir(), "agentkib-local-sub-"));
    const localHub = new ConversationHub(async (method) => {
      if (method === RUNTIME_METHODS.sessionsUnsubscribe) return { ok: true };
      return {
        subscriptionId: subId,
        cursor: "epoch-one:1",
        events: [
          {
            protocolVersion: 2,
            subscriptionId: subId,
            sessionId: "",
            runtimeBootId: "runtime-one",
            epoch: "epoch-one",
            seq: 1,
            cursor: "epoch-one:1",
            type: "invalidate",
            payload: {
              domains: ["catalog"],
              catalogPatch: {
                updates: [
                  { sessionId: row.id, workspaceId: row.workspace_id, auxiliary: false, row },
                ],
              },
            },
          },
        ],
      };
    });
    const localService = new WebAccessService({
      conversationHub: localHub,
      sharedControl: createWebControlState(),
      dataDir: tempDir,
      staticDir: tempDir,
      projectAgentPlatform: platform,
      runtimeRequest: async () => ({}),
    });
    const pushed: SessionStreamEvent[] = [];
    try {
      const subscription = await localService.localSubscribe("", undefined, (event) =>
        pushed.push(event),
      );
      expect(subscription.events[0]?.payload).toEqual({
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            {
              sessionId: row.id,
              workspaceId: row.workspace_id,
              auxiliary: false,
              row: expectedRow,
            },
          ],
        },
      });
      localHub.notification("sessions.event", {
        protocolVersion: 2,
        subscriptionId: subId,
        sessionId: "",
        runtimeBootId: "runtime-one",
        epoch: "epoch-one",
        seq: 2,
        cursor: "epoch-one:2",
        type: "invalidate",
        payload: {
          domains: ["catalog"],
          catalogPatch: {
            updates: [{ sessionId: row.id, workspaceId: row.workspace_id, auxiliary: false, row }],
          },
        },
      });
      expect(pushed).toHaveLength(1);
      expect(pushed[0]?.payload).toEqual({
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            {
              sessionId: row.id,
              workspaceId: row.workspace_id,
              auxiliary: false,
              row: expectedRow,
            },
          ],
        },
      });
      await localHub.unsubscribe(subscription.subscriptionId);
    } finally {
      await localService.dispose();
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

describe("WebAccessService loopback security boundary", () => {
  let dir: string;
  let service: WebAccessService;
  let origin: string;
  let port: number;
  let cookie: string;
  let csrf: string;
  let bootId: string;
  let owner: string | undefined;
  let hub: ConversationHub;
  let control: ReturnType<typeof createWebControlState>;
  let nextSubscription = 0;
  const subscriptions = new Set<string>();
  function pushEvent(type: string, payload: unknown, seq = 1) {
    for (const subscriptionId of subscriptions)
      hub.notification("sessions.event", {
        protocolVersion: 2,
        subscriptionId,
        sessionId: "s",
        runtimeBootId: "runtime-one",
        epoch: "epoch-one",
        seq,
        cursor: `epoch-one:${seq}`,
        type,
        payload,
      });
  }
  const runtime = vi.fn(async (_params: unknown): Promise<unknown> => ({
    runtimeBootId: "runtime-one",
    revision: 4,
    sendEnabled: true,
    events: [],
  }));
  const registeredDetailSessions = new Set(["s", "other", "a", "b", "c", "d"]);
  let detailWorkspaceId: string;
  const detailScope = vi.fn(async (sessionId?: string) => {
    if (!sessionId || !registeredDetailSessions.has(sessionId)) return { handled: false };
    return { handled: true, session: { id: sessionId, workspace_id: detailWorkspaceId } };
  });
  const indexedRuntime = {
    supportsCatalogScope: true,
    runtimeRequest: async (params: unknown) => {
      const { operation, sessionId } = params as { operation: string; sessionId?: string };
      return operation === "catalog-scope" ? detailScope(sessionId) : runtime(params);
    },
  };
  const receiptQuery = vi.fn(
    async (params: { requestId: string; deviceId: string }): Promise<unknown> => ({
      found: false,
      requestId: params.requestId,
    }),
  );
  const onPairingRequested = vi.fn();
  const traceRequest = vi.fn();
  async function http(
    path: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    return new Promise<{
      status: number;
      headers: import("node:http").IncomingHttpHeaders;
      body: string;
      json: () => Record<string, any>;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: options.method || "GET",
          headers: {
            "X-AgentKib-Protocol": "2",
            ...(cookie ? { Cookie: cookie } : {}),
            ...(options.body !== undefined
              ? { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": csrf }
              : {}),
            ...options.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString();
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body,
              json: () => JSON.parse(body),
            });
          });
        },
      );
      req.on("error", reject);
      req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
    });
  }
  async function bootstrap() {
    const result = await http("/api/web/v1/access");
    cookie = result.headers["set-cookie"]![0].split(";")[0];
    csrf = result.json().csrfToken;
    bootId = result.json().bootId;
    return result;
  }
  async function pair(send = false, approve = false) {
    return approveLegacyBrowser(service, cookie, { send, approve });
  }
  async function pairWithCode() {
    const code = (await service.request({ operation: "generate-code" })).code!.value;
    const result = await http("/api/web/v1/pair", {
      method: "POST",
      body: { code, name: "Epoch test phone" },
    });
    expect(result.status).toBe(200);
    runtime.mockImplementation(async (params) =>
      (params as { operation: string }).operation === "catalog"
        ? {
            workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
            sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }],
          }
        : { runtimeBootId: "runtime-one", revision: 4, sendEnabled: true, events: [] },
    );
    return result.json().device.id as string;
  }
  const invalidatingSchedule = () =>
    vi.spyOn(
      service as unknown as {
        invalidateScheduledDevice(id: string, source: ScheduleInvalidationSource): Promise<void>;
      },
      "invalidateScheduledDevice",
    );
  function openStream(
    streamCookie = cookie,
    sessionId = "s",
    afterCursor?: string,
    taskSummary = false,
    catalogPatch: boolean | 2 = false,
    claudeUpdates = false,
  ) {
    const chunks: string[] = [];
    const events = new EventEmitter();
    let markEnded!: () => void;
    const ended = new Promise<void>((resolve) => (markEnded = resolve));
    let parser: SseParser | undefined;
    const query = new URLSearchParams({ protocolVersion: "2" });
    if (sessionId) query.set("sessionId", sessionId);
    if (afterCursor) query.set("afterCursor", afterCursor);
    if (taskSummary) query.set("taskSummary", "1");
    if (claudeUpdates) query.set("claudeUpdates", "1");
    if (catalogPatch) query.set("catalogPatch", catalogPatch === 2 ? "2" : "1");
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/web/v1/stream?${query}`,
        headers: { Cookie: streamCookie },
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("end", markEnded);
        res.on("data", (chunk: string) => {
          chunks.push(chunk);
          parser?.push(chunk);
        });
      },
    );
    req.on("error", () => {});
    req.end();
    return {
      chunks,
      ended,
      nextFrame: async (name: string): Promise<unknown> => {
        parser ??= new SseParser((event, data) => events.emit(event, data));
        const [data] = await once(events, name);
        return JSON.parse(data);
      },
      close: () => req.destroy(),
    };
  }
  /** Waits for readiness so streams register in the order they were opened. */
  async function openReadyStream(streamCookie = cookie, sessionId = "s") {
    const stream = openStream(streamCookie, sessionId);
    await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
    return stream;
  }
  async function streamAttempt(afterCursor?: string, sessionId?: string) {
    const query = new URLSearchParams({ protocolVersion: "2" });
    if (afterCursor) query.set("afterCursor", afterCursor);
    if (sessionId) query.set("sessionId", sessionId);
    return new Promise<{
      status: number;
      headers: import("node:http").IncomingHttpHeaders;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: `/api/web/v1/stream?${query}`,
          headers: { Cookie: cookie },
        },
        (res) => {
          resolve({ status: res.statusCode!, headers: res.headers });
          res.destroy();
        },
      );
      req.on("error", reject);
      req.end();
    });
  }
  function streamEvents(chunks: string[]): SessionStreamEvent[] {
    return chunks
      .join("")
      .split("\n\n")
      .filter((frame) => frame.includes("event: session-event\n"))
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]));
  }
  beforeEach(async () => {
    onPairingRequested.mockClear();
    traceRequest.mockClear();
    detailScope.mockReset();
    runtime.mockReset();
    runtime.mockResolvedValue({
      accepted: true,
      runtimeBootId: "runtime-one",
      revision: 4,
      sendEnabled: true,
      events: [],
    });
    cookie = "";
    csrf = "";
    bootId = "";
    owner = undefined;
    detailWorkspaceId = "workspace";
    dir = await mkdtemp(join(tmpdir(), "agentkib-web-unit-"));
    await writeFile(join(dir, "index.html"), "<html>local web</html>");
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    subscriptions.clear();
    nextSubscription = 0;
    hub = new ConversationHub(async (method, params) => {
      const input = params as { sessionId: string; subscriptionId: string };
      if (method === RUNTIME_METHODS.sessionsUnsubscribe) {
        subscriptions.delete(input.subscriptionId);
        return { ok: true };
      }
      const subscriptionId = `subscription-${++nextSubscription}`;
      const live = await runtime({ operation: "live", sessionId: input.sessionId });
      subscriptions.add(subscriptionId);
      return {
        subscriptionId,
        cursor: "epoch-one:0",
        events: [
          {
            protocolVersion: 2,
            subscriptionId,
            sessionId: input.sessionId,
            runtimeBootId: "runtime-one",
            epoch: "epoch-one",
            seq: 0,
            cursor: "epoch-one:0",
            type: "snapshot",
            payload: { live },
          },
        ],
      };
    });
    control = createWebControlState();
    service = new WebAccessService({
      conversationHub: hub,
      sharedControl: control,
      dataDir: dir,
      staticDir: dir,
      ...indexedRuntime,
      receiptRequest: receiptQuery,
      traceRequest,
      onPairingRequested,
      verifiedExperimental: true,
      account: {
        signedIn: () => owner !== undefined,
        accountId: () => owner,
        ensureDeviceOwner: async () => undefined,
        registerDevice: async () => ({}),
      },
    });
    await service.initialize();
    expect((await service.request({ operation: "status" })).running).toBe(false);
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["workspace"],
    });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["pairing code", "desktop approval"] as const)(
    "advances the device epoch when granting access by %s",
    async (method) => {
      await bootstrap();
      const before = readGrantEpochs(service, cookie);
      const id = method === "pairing code" ? await pairWithCode() : await pair();
      const after = readGrantEpochs(service, cookie);
      expect(after).toEqual([before[0], before[1], before[2] + 1, before[3]]);
      const persisted = JSON.parse(await readFile(join(dir, "web-access.json"), "utf8"));
      expect(persisted.credentials).toMatchObject([{ device: { id } }]);
    },
  );

  it.each([
    { change: "revoke", source: "device-revoked" },
    { change: "logout", source: "pairing-ended" },
    { change: "expire", source: "pairing-ended" },
    { change: "downgrade", source: "access-downgraded" },
  ] as const)("fences the grant and ends its stream on $change", async ({ change, source }) => {
    await bootstrap();
    const id = await pairWithCode();
    const before = readGrantEpochs(service, cookie);
    const schedule = invalidatingSchedule();
    const stream = openStream();
    try {
      await stream.nextFrame("session-ready");
      if (change === "revoke") await service.request({ operation: "revoke", id });
      else if (change === "logout")
        expect((await http("/api/web/v1/logout", { method: "POST", body: {} })).status).toBe(200);
      else if (change === "downgrade")
        await service.request({ operation: "set-access", id, access: "read" });
      else {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
        await service.request({ operation: "status" });
      }
      await stream.ended;
      const after = readGrantEpochs(service, cookie);
      expect(after).toEqual([before[0], before[1], before[2] + 1, before[3]]);
      expect(schedule).toHaveBeenCalledExactlyOnceWith(id, source);
      const downgraded = change === "downgrade";
      expect(stream.chunks.join("")).toContain("event: session-ready");
      expect(stream.chunks.join("").includes("event: access-ended")).toBe(!downgraded);
      expect((await http("/api/web/v1/live?sessionId=s")).status).toBe(downgraded ? 200 : 401);
      const persisted = JSON.parse(await readFile(join(dir, "web-access.json"), "utf8"));
      if (downgraded)
        expect(persisted.credentials).toMatchObject([{ device: { id, send: false } }]);
      else expect(persisted.credentials).toEqual([]);
    } finally {
      stream.close();
    }
  });

  it("ends existing grants and invalidates their schedules when the relay provider changes", async () => {
    vi.spyOn(RelayManager.prototype, "start").mockResolvedValue(undefined);
    const startRelay = (brokerUrl: string) =>
      service.request({ operation: "relay-start", brokerUrl });
    await startRelay("https://first-relay.example.test");
    await bootstrap();
    const id = await pairWithCode();
    const before = readGrantEpochs(service, cookie);
    const schedule = invalidatingSchedule();
    const stream = openStream();
    try {
      await stream.nextFrame("session-ready");
      await startRelay("https://second-relay.example.test");
      await stream.ended;
      const after = readGrantEpochs(service, cookie);
      expect(after[2]).toBe(before[2] + 1);
      expect(schedule).toHaveBeenCalledExactlyOnceWith(id, "relay-provider-changed");
      expect(stream.chunks.join("")).toContain("event: access-ended");
      expect((await http("/api/web/v1/live?sessionId=s")).status).toBe(401);
      const persisted = JSON.parse(await readFile(join(dir, "web-access.json"), "utf8"));
      expect(persisted.credentials).toEqual([]);
    } finally {
      stream.close();
    }
  });

  it("advances the shared grant epoch and ends old streams when the allowed workspaces change", async () => {
    await bootstrap();
    const device = await pair();
    const scopedCookie = cookie;
    const before = readGrantEpochs(service, scopedCookie);
    cookie = "";
    await bootstrap();
    await pairWithCode();
    const scheduler = new ClaudeHostScheduler(async () => ({}));
    const wake = vi.spyOn(scheduler, "authorizationChanged");
    (service as unknown as { scheduler: ClaudeHostScheduler }).scheduler = scheduler;
    const schedule = invalidatingSchedule();
    const stream = openStream(scopedCookie);
    try {
      await stream.nextFrame("session-ready");
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: [],
      });
      await stream.ended;
      const after = readGrantEpochs(service, scopedCookie);
      expect(after[0]).not.toBe(before[0]);
      expect(after[1]).toBeGreaterThan(before[1]);
      expect(after.slice(2)).toEqual(before.slice(2));
      expect(stream.chunks.join("")).toContain("event: unavailable");
      expect(schedule).not.toHaveBeenCalled();
      expect(wake).toHaveBeenCalledExactlyOnceWith();
      expect(
        (await http("/api/web/v1/access", { headers: { Cookie: scopedCookie } })).json(),
      ).toMatchObject({
        status: "approved",
        device: { id: device },
      });
    } finally {
      stream.close();
    }
  });

  it("only exposes direct routes to an approved device on its existing HTTPS origin", async () => {
    const controlOrigin = "https://device.control.example.com";
    const previewOrigin = "https://device.preview.example.net";
    await service.setRelayOrigins(controlOrigin, previewOrigin);
    const relay = new RelayManager({
      stateDirectory: dir,
      frpcPath: "/unused",
      target: { host: "127.0.0.1", port },
      preview: { host: "127.0.0.1", port },
    });
    (service as unknown as { relay: RelayManager }).relay = relay;
    const directConnection = {
      version: 1 as const,
      controlOrigin,
      previewOrigin,
      candidates: [{ address: "192.168.20.10", controlPort: 40001, previewPort: 40002 }],
    };
    const candidate = vi.spyOn(relay, "directConnection", "get").mockReturnValue(directConnection);
    const access = () =>
      http("/api/web/v1/access", { headers: { Host: new URL(controlOrigin).host } });
    const first = await access();
    expect(first.json().directConnection).toBeUndefined();
    cookie = first.headers["set-cookie"]![0].split(";")[0];
    const deviceId = await pair();
    const approved = (await access()).json();
    expect(approved.status).toBe("approved");
    expect(approved.directConnection).toEqual(directConnection);
    const before = readGrantEpochs(service, cookie);
    await service.setRelayOrigins(controlOrigin, previewOrigin);
    expect(readGrantEpochs(service, cookie)).toEqual(before);
    expect((await access()).json().directConnection).toEqual(directConnection);
    expect(
      (await http("/api/web/v1/info", { headers: { Host: new URL(controlOrigin).host } })).json()
        .directConnection,
    ).toBeUndefined();
    expect(
      (
        await http("/api/web/v1/access", {
          headers: { Cookie: cookie.replace("ak_web_secure", "ak_web_local") },
        })
      ).json().directConnection,
    ).toBeUndefined();
    candidate.mockReturnValue({ ...directConnection, controlOrigin: "https://other.example.com" });
    expect((await access()).json().directConnection).toBeUndefined();
    candidate.mockReturnValue(directConnection);
    await service.request({ operation: "revoke", id: deviceId });
    expect((await access()).json().directConnection).toBeUndefined();
  });

  it("reads only authorized Codex and Claude session contexts", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: [],
    });
    runtime.mockImplementation(async (params) => {
      const operation = (params as { operation: string }).operation;
      if (operation === "catalog")
        return {
          sessions: [
            { id: "codex-session", workspace_id: "workspace", agent: "codex" },
            { id: "other-agent", workspace_id: "workspace", agent: "claude-code" },
          ],
        };
      if (operation === "context")
        return { available: true, cwd: "/workspace", branchAtCreation: "main" };
      return {};
    });
    expect((await http("/api/web/v1/managed/context?sessionId=codex-session")).status).toBe(401);
    await bootstrap();
    await pair();
    expect((await http("/api/web/v1/managed/context?sessionId=codex-session")).status).toBe(403);
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["workspace"],
    });
    const context = await http("/api/web/v1/managed/context?sessionId=codex-session");
    expect(context.status).toBe(200);
    expect(context.json()).toEqual({
      available: true,
      cwd: "/workspace",
      branchAtCreation: "main",
    });
    expect((await http("/api/web/v1/managed/context?sessionId=other-agent")).status).toBe(200);
    expect((await http("/api/web/v1/managed/context?sessionId=unknown")).status).toBe(403);
    expect(
      runtime.mock.calls
        .flat()
        .filter((params) => (params as { operation?: string }).operation === "context"),
    ).toEqual([
      { operation: "context", sessionId: "codex-session" },
      { operation: "context", sessionId: "other-agent" },
    ]);
  });

  it("withholds session context if the session moves outside the paired workspace scope during the read", async () => {
    await bootstrap();
    await pair();
    detailScope.mockResolvedValue({ handled: false });
    const workspaces = [
      { id: "workspace", name: "Workspace", path: join(dir, "workspace") },
      { id: "private", name: "Private", path: join(dir, "private") },
    ];
    let workspaceId = "workspace";
    const started = deferred<void>();
    const context = deferred<unknown>();
    runtime.mockImplementation(async (value) => {
      const { operation } = value as { operation: string };
      if (operation === "catalog")
        return {
          workspaces,
          sessions: [{ id: "context-session", workspace_id: workspaceId, agent: "codex" }],
        };
      if (operation === "context") {
        started.resolve();
        return context.promise;
      }
      return {};
    });

    const reading = http("/api/web/v1/managed/context?sessionId=context-session");
    await started.promise;
    workspaceId = "private";
    context.resolve({ available: true, cwd: workspaces[1]!.path });
    const result = await reading;
    expect(result.status).toBe(403);
    expect(result.json()).toEqual({ error: REMOTE_ERROR_CODES.workspaceNotAuthorized });
  });

  it.each(["revoke", "expire"])(
    "rechecks file access before returning diff context on %s",
    async (action) => {
      let resolve!: (value: unknown) => void;
      const reply = new Promise((onResolve) => (resolve = onResolve));
      runtime.mockImplementation(async (params) => {
        const operation = (params as { operation: string }).operation;
        if (operation === "catalog")
          return { workspaces: [{ id: "workspace", name: "Visible", path: dir }], sessions: [] };
        if (operation === "diff") return reply;
        return {};
      });
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["workspace"],
      });
      await bootstrap();
      const deviceId = await approveLegacyBrowser(service, cookie, { files: true });
      const reading = http("/api/web/v1/diff?workspaceId=workspace&context=1");
      const result = { patch: "", context: { lines: [{ text: "private context" }] } };
      try {
        await vi.waitFor(() =>
          expect(runtime).toHaveBeenCalledWith(
            expect.objectContaining({ operation: "diff", context: true }),
          ),
        );
        if (action === "revoke") await service.request({ operation: "revoke", id: deviceId });
        else vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
        resolve(result);
        const response = await reading;
        expect(response.status).toBe(401);
        expect(response.body).not.toContain("private context");
      } finally {
        resolve(result);
        await reading.catch(() => undefined);
      }
    },
  );

  describe("session pinning", () => {
    const endpoint = "/api/web/v1/session-pin";
    const pin = { sessionId: "session-visible", pinned: true };
    const pinCalls = () =>
      runtime.mock.calls
        .map(([input]) => input as { operation: string })
        .filter(({ operation }) => operation === "session-pin");
    const post = (body: unknown, headers?: Record<string, string>) =>
      http(endpoint, { method: "POST", body, headers });

    beforeEach(async () => {
      runtime.mockImplementation(async (params) => {
        const { operation, pinned } = params as { operation: string; pinned?: boolean };
        if (operation === "catalog")
          return {
            workspaces: [
              { id: "visible", name: "Visible", path: dir },
              { id: "hidden", name: "Hidden", path: dir },
            ],
            sessions: [
              { id: "session-visible", workspace_id: "visible", agent: "claude-code" },
              { id: "session-hidden", workspace_id: "hidden", agent: "codex" },
            ],
          };
        if (operation === "session-pin") return { pinned };
        throw new Error(`Unexpected runtime operation: ${operation}`);
      });
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["visible"],
      });
      await bootstrap();
    });

    it("sends the authorized workspace and desired state without a live revision", async () => {
      await approveLegacyBrowser(service, cookie, { organize: true });
      const paired = await post(pin);
      expect(paired.status).toBe(200);
      expect(paired.json()).toEqual({ pinned: true });
      expect(await service.localRequest("/session-pin", { ...pin, pinned: false })).toMatchObject({
        status: 200,
        body: { pinned: false },
      });
      expect(pinCalls()).toEqual([
        { operation: "session-pin", ...pin, workspaceId: "visible" },
        { operation: "session-pin", ...pin, workspaceId: "visible", pinned: false },
      ]);
      expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "live" }));
    });

    it("requires organize even if the browser can send messages", async () => {
      await pair(true);
      const response = await post(pin);
      expect(response.status).toBe(403);
      expect(response.json()).toEqual({ error: "permission_denied" });
      expect(pinCalls()).toEqual([]);
    });

    it("allows the trusted desktop to ask about a collection without widening Web scope", async () => {
      const collectionPin = { ...pin, sessionId: "desktop-only-collection" };
      await approveLegacyBrowser(service, cookie, { organize: true });
      expect((await post(collectionPin)).status).toBe(403);
      expect(pinCalls()).toEqual([]);
      expect(await service.localRequest("/session-pin", collectionPin)).toMatchObject({
        status: 200,
        body: { pinned: true },
      });
      expect(pinCalls()).toEqual([{ operation: "session-pin", ...collectionPin }]);
    });

    it("accepts the approved relay browser on its own origin", async () => {
      const relayOrigin = "https://control.example.test";
      await service.setRelayOrigins(relayOrigin, "https://preview.example.test");
      const headers = { Host: new URL(relayOrigin).host, Origin: relayOrigin };
      cookie = "";
      const access = await http("/api/web/v1/access", { headers });
      expect(access.status).toBe(200);
      cookie = access.headers["set-cookie"]![0].split(";")[0];
      csrf = access.json().csrfToken;
      await approveLegacyBrowser(service, cookie, { organize: true });
      const response = await post(pin, headers);
      expect(response.status).toBe(200);
      expect(response.json()).toEqual({ pinned: true });
      expect(pinCalls()).toEqual([{ operation: "session-pin", ...pin, workspaceId: "visible" }]);
    });

    it("rejects another workspace, an unknown session and malformed requests before dispatch", async () => {
      await approveLegacyBrowser(service, cookie, { organize: true });
      expect((await post({ ...pin, sessionId: "session-hidden" })).status).toBe(403);
      expect((await post({ ...pin, sessionId: "missing" })).status).toBe(403);
      expect((await post(pin, { "X-CSRF-Token": "wrong" })).status).toBe(403);
      expect((await post(pin, { Origin: "https://untrusted.example" })).status).toBe(403);
      expect((await post({ ...pin, workspaceId: "visible" })).status).toBe(400);
      expect((await post({ ...pin, pinned: "true" })).status).toBe(400);
      expect((await post({ sessionId: pin.sessionId })).status).toBe(400);
      expect((await http(`${endpoint}?pinned=false`, { method: "POST", body: pin })).status).toBe(
        400,
      );
      expect(pinCalls()).toEqual([]);
    });
  });

  it("scopes durable receipt queries to the paired device and current permissions", async () => {
    const id = "a169d42b-c32a-45e0-83b6-c2460c111bed";
    expect((await http(`/api/web/v1/requests/${id}`)).status).toBe(401);
    await bootstrap();
    const device = await pair(true);
    receiptQuery.mockResolvedValueOnce({ found: false, requestId: id });
    const missing = await http(`/api/web/v1/requests/${id}?deviceId=someone-else`);
    expect(missing.status).toBe(200);
    expect(missing.json().found).toBe(false);
    expect(receiptQuery).toHaveBeenLastCalledWith({ requestId: id, deviceId: device });
    receiptQuery.mockResolvedValueOnce({
      found: true,
      requestId: id,
      operation: "send",
      workspaceId: "not-authorized",
      status: "accepted",
    });
    expect((await http(`/api/web/v1/requests/${id}`)).status).toBe(403);
    receiptQuery.mockResolvedValueOnce({
      found: true,
      requestId: id,
      operation: "send",
      workspaceId: "follower-workspace",
      executionMode: "codex-follower",
      status: "accepted",
    });
    expect((await http(`/api/web/v1/requests/${id}`)).status).toBe(403);
    receiptQuery.mockResolvedValueOnce({
      found: true,
      requestId: id,
      operation: "approve",
      status: "accepted",
    });
    expect((await http(`/api/web/v1/requests/${id}`)).status).toBe(403);
    expect((await http("/api/web/v1/requests/not-a-uuid")).status).toBe(400);
  });
  it("returns only the legacy non-dispatch proof after authenticating the browser", async () => {
    const requestId = "a169d42b-c32a-45e0-83b6-c2460c111bed";
    const proof = {
      found: true,
      requestId,
      status: "not-dispatched",
      recovery: "legacy-prepared",
      completionObserved: false,
    };
    expect((await http(`/api/web/v1/requests/${requestId}`)).status).toBe(401);
    await bootstrap();
    const deviceId = await pair(true);
    receiptQuery.mockResolvedValueOnce({
      ...proof,
      sessionId: "private-session",
      workspaceId: "private-workspace",
      operation: "create",
      ack: { private: "runtime-only" },
    });
    const response = await http(`/api/web/v1/requests/${requestId}`);
    expect(response.status).toBe(200);
    expect(response.json()).toEqual(proof);
    expect(receiptQuery).toHaveBeenLastCalledWith({ requestId, deviceId });
  });
  it("clears only the inactive fence correlated with a legacy non-dispatch proof", async () => {
    await bootstrap();
    await pair(true);
    const requestId = crypto.randomUUID();
    const body = { sessionId: "s", text: "x", requestId, bootId, expectedRevision: 4 };
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "send") throw new Error("receipt lost");
      return { runtimeBootId: "r", revision: 4, sendEnabled: true };
    });
    expect((await http("/api/web/v1/send", { method: "POST", body })).json()).toMatchObject({
      controlOutcome: "unknown",
    });
    const proof = {
      found: true,
      status: "not-dispatched",
      recovery: "legacy-prepared",
      completionObserved: false,
    };
    const otherId = crypto.randomUUID();
    receiptQuery.mockResolvedValueOnce({ ...proof, requestId: otherId });
    expect((await http(`/api/web/v1/requests/${otherId}`)).status).toBe(200);
    expect(control.receiptObservation.get(requestId)).toBeDefined();
    receiptQuery.mockResolvedValueOnce({ ...proof, requestId });
    expect((await http(`/api/web/v1/requests/${requestId}`)).status).toBe(200);
    expect(control.receiptObservation.get(requestId)).toBeUndefined();
    // Receipt recovery itself must not issue the original control a second time.
    expect(
      runtime.mock.calls.filter(
        ([params]) => (params as { operation: string }).operation === "send",
      ),
    ).toHaveLength(1);
    runtime.mockResolvedValue({
      accepted: true,
      runtimeBootId: "r",
      revision: 4,
      sendEnabled: true,
    });
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { ...body, requestId: crypto.randomUUID() },
        })
      ).status,
    ).toBe(200);
  });
  it.each(["unknown", "accepted", "wrong-request", "wrong-marker", "completed"])(
    "rejects a legacy recovery proof with %s",
    async (invalid) => {
      const requestId = "a169d42b-c32a-45e0-83b6-c2460c111bed";
      await bootstrap();
      await pair(true);
      receiptQuery.mockResolvedValueOnce({
        found: true,
        requestId: invalid === "wrong-request" ? crypto.randomUUID() : requestId,
        status: ["unknown", "accepted"].includes(invalid) ? invalid : "not-dispatched",
        recovery: invalid === "wrong-marker" ? "other" : "legacy-prepared",
        completionObserved: invalid === "completed",
      });
      expect((await http(`/api/web/v1/requests/${requestId}`)).status).toBe(503);
    },
  );
  it.each([false, true])(
    "rechecks revocation after a receipt lookup finishes (legacy=%s)",
    async (legacy) => {
      await bootstrap();
      const device = await pair(true);
      let release!: (result: unknown) => void;
      receiptQuery.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const pending = http("/api/web/v1/requests/a169d42b-c32a-45e0-83b6-c2460c111bed");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await service.request({ operation: "revoke", id: device });
      release(
        legacy
          ? {
              found: true,
              requestId: "a169d42b-c32a-45e0-83b6-c2460c111bed",
              status: "not-dispatched",
              recovery: "legacy-prepared",
              completionObserved: false,
            }
          : { found: false },
      );
      expect((await pending).status).toBe(401);
    },
  );
  it("allows local image attachment previews without opening blob scripts or frames", async () => {
    const response = await http("/");
    expect(response.status).toBe(200);
    const csp = String(response.headers["content-security-policy"]);
    const directives = csp.split(";").map((entry) => entry.trim());
    expect(directives.find((entry) => entry.startsWith("img-src "))?.split(" ")).toContain("blob:");
    expect(directives.find((entry) => entry.startsWith("script-src "))).toBe("script-src 'self'");
    expect(directives.find((entry) => entry.startsWith("frame-src "))).not.toContain("blob:");
  });

  it("matches the shared loopback responses before and after pairing", async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL(
          "../../../../../packages/runtime-protocol/test/fixtures/remote-contract.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const info = await http("/api/web/v1/info");
    expect(info.status).toBe(200);
    expect(info.json()).toEqual(fixture.info.local);

    const denied = await http("/api/web/v1/catalog");
    expect(denied.status).toBe(fixture.errors.unpaired.http.status);
    expect(denied.json()).toEqual(fixture.errors.unpaired.http.body);
    const unpaired = await bootstrap();
    expect(unpaired.status).toBe(200);
    expect(unpaired.json()).toMatchObject({
      ...fixture.access.unpaired,
      csrfToken: expect.any(String),
      bootId: expect.any(String),
    });

    await pair(true, true);
    const approved = await http("/api/web/v1/access");
    expect(approved.status).toBe(200);
    expect(approved.json()).toMatchObject({
      ...fixture.access.approved,
      csrfToken: expect.any(String),
      bootId: expect.any(String),
      device: {
        ...fixture.access.approved.device,
        id: expect.any(String),
        name: expect.any(String),
      },
    });
  });
  it("requires pairing, same origin and CSRF; exposes no arbitrary runtime methods", async () => {
    expect((await http("/api/web/v1/catalog")).status).toBe(401);
    const access = await bootstrap();
    expect(access.headers["set-cookie"]![0]).toContain("HttpOnly; SameSite=Strict");
    expect((await http("/api/web/v1/catalog")).status).toBe(401);
    expect(
      (
        await http("/api/web/v1/pair", {
          method: "POST",
          body: {},
          headers: { Origin: "https://evil.test" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await http("/api/web/v1/pair", {
          method: "POST",
          body: {},
          headers: { "X-CSRF-Token": "bad" },
        })
      ).status,
    ).toBe(403);
    expect((await http("/", { headers: { Host: "evil.test" } })).status).toBe(403);
    expect((await http("/", { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
    await pair();
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
    expect(
      (await http("/api/web/v1/rpc", { method: "POST", body: { method: "delete_everything" } }))
        .status,
    ).toBe(404);
    expect((await http("/api/web/v1/events?sessionId=s&limit=10000")).status).toBe(400);
    expect(
      runtime.mock.calls.map(([params]) => (params as { operation: string }).operation),
    ).toEqual(["catalog", "catalog"]);
  });
  it.each(["local", "external"] as const)(
    "allows only top-level cross-site page navigation on the %s entry",
    async (entry) => {
      const headers: Record<string, string> = {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
      };
      if (entry === "external") {
        await service.request({
          operation: "configure",
          enabled: true,
          port,
          externalOrigin: "https://web.example",
          experimentalEnabled: false,
        });
        headers.Host = "web.example";
      }
      for (const path of ["/", "/index.html"]) {
        for (const method of ["GET", "HEAD"]) {
          const result = await http(path, { method, headers });
          expect(result.status, `${method} ${path}`).toBe(200);
          expect(result.headers["referrer-policy"]).toBe("no-referrer");
          expect(result.headers["x-content-type-options"]).toBe("nosniff");
          expect(result.headers["set-cookie"]).toBeUndefined();
          const policy = String(result.headers["content-security-policy"]);
          for (const directive of [
            "default-src 'self'",
            "script-src 'self'",
            `connect-src 'self' ${service.previewOrigin}`.trim(),
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'self'",
          ])
            expect(policy.split(";").map((value) => value.trim())).toContain(directive);
          expect(result.body).toBe(method === "HEAD" ? "" : "<html>local web</html>");
        }
      }
      expect(runtime).not.toHaveBeenCalled();
    },
  );
  it.each(["local", "external"] as const)(
    "keeps cross-site API, embedded and non-navigation requests blocked on the %s entry",
    async (entry) => {
      const headers: Record<string, string> = {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
      };
      if (entry === "external") {
        await service.request({
          operation: "configure",
          enabled: true,
          port,
          externalOrigin: "https://web.example",
          experimentalEnabled: false,
        });
        headers.Host = "web.example";
      }
      for (const path of [
        "/api/web/v1/access",
        "/api/web/v1/catalog",
        "/assets/app.js",
        "/other",
      ]) {
        expect((await http(path, { headers })).status, path).toBe(403);
      }
      // The navigation exception uses the raw path, before URL or percent normalization.
      for (const path of [
        "/./index.html",
        "/nested/../index.html",
        "/%2e/index.html",
        "/%69ndex.html",
        "/index%2ehtml",
        "/index.html/..",
        "//index.html",
        "/index.html/",
        "/api/web/v1/../v1/access",
      ]) {
        const result = await http(path, { headers });
        expect(result.status, path).toBe(403);
        expect(result.json(), path).toEqual({ error: "cross_site_request" });
      }
      for (const method of ["POST", "OPTIONS"]) {
        expect((await http("/", { method, headers })).status, method).toBe(403);
      }
      const blockedHeaders: Record<string, string>[] = [
        { "Sec-Fetch-Dest": "iframe" },
        { "Sec-Fetch-Dest": "object" },
        { "Sec-Fetch-Dest": "empty" },
        { "Sec-Fetch-Mode": "cors" },
        { "Sec-Fetch-Mode": "same-origin" },
        { "Sec-Fetch-Mode": "" },
        { "Sec-Fetch-Dest": "" },
        { Origin: "https://evil.example" },
        { Host: "evil.example", "X-Forwarded-Host": "web.example" },
      ];
      for (const overrides of blockedHeaders) {
        expect((await http("/", { headers: { ...headers, ...overrides } })).status).toBe(403);
      }
      for (const missing of ["Sec-Fetch-Mode", "Sec-Fetch-Dest"]) {
        const incomplete = { ...headers };
        delete incomplete[missing];
        expect((await http("/", { headers: incomplete })).status, missing).toBe(403);
      }
      expect(runtime).not.toHaveBeenCalled();
    },
  );
  it.each([
    new Error("catalog-stale"),
    new RuntimeRequestError({
      code: -32000,
      message: "Read failed",
      data: { detail: "catalog-stale" },
    }),
  ])(
    "reports an invalidated catalog as a retryable read, never a successful empty directory (%s)",
    async (error) => {
      await bootstrap();
      await pair(false, false);
      runtime.mockRejectedValueOnce(error);
      const response = await http("/api/web/v1/catalog");
      expect(response.status).toBe(409);
      expect(response.json()).toEqual({ error: "catalog_stale" });
      runtime.mockRejectedValueOnce(error);
      expect(await service.localRequest("catalog")).toEqual({
        status: 409,
        body: { error: "catalog_stale" },
      });
    },
  );

  describe("catalog request deadline", () => {
    const workspaces = () => [{ id: "workspace", name: "Workspace", path: dir }];
    const workspaceRequest = vi.fn(async () => workspaces());
    const catalogRegistry = vi.fn<() => Promise<ScopeRegistry>>();
    const scope = { boot: "backend", registry: 1, attribution: 1 };
    const registryForRead = vi.fn<() => (() => Promise<ScopeRegistry>) | undefined>();
    const catalog = (id: string) => ({
      sessions: [{ id, workspace_id: "workspace", agent: "codex", origin: "interactive" }],
      workspaces: workspaces(),
    });
    const timeout = { status: 504, body: { error: REMOTE_ERROR_CODES.catalogReadTimeout } };

    beforeEach(async () => {
      await service.shutdown();
      workspaceRequest.mockReset();
      workspaceRequest.mockImplementation(async () => workspaces());
      catalogRegistry.mockReset();
      registryForRead.mockReset();
      service = new WebAccessService({
        dataDir: dir,
        staticDir: dir,
        runtimeRequest: runtime,
        workspaceRequest,
        catalogRegistry: registryForRead,
      });
      await service.initialize();
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: false,
        allowedWorkspaceIds: ["workspace"],
      });
    });

    it("times out at 20 seconds and joins a retry to the pending read", async () => {
      const started = deferred<void>();
      const raw = deferred<unknown>();
      runtime.mockImplementation(() => {
        started.resolve();
        return raw.promise;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const initial = service.localRequest("catalog");
      await started.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await initial).toEqual(timeout);
      expect(runtime).toHaveBeenCalledExactlyOnceWith({
        operation: "catalog",
        readerScope: "local",
        catalogCaller: "ui-refresh",
      });
      expect(workspaceRequest).not.toHaveBeenCalled();

      const retry = service.localRequest("catalog");
      await vi.advanceTimersByTimeAsync(5_000);
      raw.resolve(catalog("finished"));
      expect(await retry).toMatchObject({
        status: 200,
        body: { sessions: [{ id: "finished" }] },
      });
      expect(runtime).toHaveBeenCalledTimes(1);
      expect(workspaceRequest).toHaveBeenCalledTimes(1);

      runtime.mockResolvedValueOnce(catalog("next"));
      expect(await service.localRequest("catalog")).toMatchObject({
        status: 200,
        body: { sessions: [{ id: "next" }] },
      });
      expect(runtime).toHaveBeenCalledTimes(2);
      expect(workspaceRequest).toHaveBeenCalledTimes(2);
    });

    it("lets the backend handle another catalog request while the first waiter is active", async () => {
      const started = deferred<void>();
      const secondStarted = deferred<void>();
      const oldProjection = deferred<ReturnType<typeof catalog>>();
      runtime
        .mockImplementationOnce(() => {
          started.resolve();
          return oldProjection.promise;
        })
        .mockImplementationOnce(() => {
          secondStarted.resolve();
          return Promise.resolve(catalog("new"));
        });
      const first = service.localRequest("catalog");
      await started.promise;

      const second = service.localRequest("catalog");
      await secondStarted.promise;
      oldProjection.resolve(catalog("old"));

      expect(await first).toMatchObject({ status: 200, body: { sessions: [{ id: "old" }] } });
      expect(await second).toMatchObject({ status: 200, body: { sessions: [{ id: "new" }] } });
      expect(runtime).toHaveBeenCalledTimes(2);
    });

    it.each(["catalog", "catalog?taskSummary=1"])(
      "shares the deadline between the catalog and workspace reads for %s",
      async (path) => {
        const catalogStarted = deferred<void>();
        const scopeStarted = deferred<void>();
        const raw = deferred<unknown>();
        const scope = deferred<ReturnType<typeof workspaces>>();
        runtime.mockImplementationOnce(() => {
          catalogStarted.resolve();
          return raw.promise;
        });
        workspaceRequest.mockImplementationOnce(() => {
          scopeStarted.resolve();
          return scope.promise;
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const completed = vi.fn();
        const pending = service.localRequest(path);
        void pending.then(completed);
        await catalogStarted.promise;
        await vi.advanceTimersByTimeAsync(19_000);
        raw.resolve(catalog("pending"));
        await scopeStarted.promise;
        try {
          await vi.advanceTimersByTimeAsync(999);
          expect(completed).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(completed).toHaveBeenCalledExactlyOnceWith(timeout);
        } finally {
          scope.resolve(workspaces());
          await pending;
        }
      },
    );

    it("keeps desktop and two paired readers on separate pending catalog reads", async () => {
      await bootstrap();
      await pair();
      const firstCookie = cookie;
      cookie = "";
      await bootstrap();
      await pair();
      const firstStarted = deferred<void>();
      const firstRaw = deferred<unknown>();
      runtime
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return firstRaw.promise;
        })
        .mockResolvedValueOnce(catalog("second"))
        .mockResolvedValueOnce(catalog("desktop"));
      const first = http("/api/web/v1/catalog", { headers: { Cookie: firstCookie } });
      await firstStarted.promise;
      try {
        const second = await http("/api/web/v1/catalog");
        expect(second.status).toBe(200);
        expect(second.json()).toMatchObject({ sessions: [{ id: "second" }] });
        expect(await service.localRequest("catalog")).toMatchObject({
          status: 200,
          body: { sessions: [{ id: "desktop" }] },
        });
      } finally {
        firstRaw.resolve(catalog("first"));
        await first;
      }
      const response = await first;
      expect(response.status).toBe(200);
      expect(response.json()).toMatchObject({ sessions: [{ id: "first" }] });
      expect(runtime.mock.calls.map(([input]) => input)).toEqual([
        { operation: "catalog", readerScope: "local", catalogCaller: "remote" },
        { operation: "catalog", readerScope: "local", catalogCaller: "remote" },
        { operation: "catalog", readerScope: "local", catalogCaller: "ui-refresh" },
      ]);
      expect(workspaceRequest).toHaveBeenCalledTimes(3);
    });

    it("rejects shared catalog replies when their attribution version is no longer current", async () => {
      await bootstrap();
      await pair();
      const started = deferred<void>();
      const secondWaiting = deferred<void>();
      const raw = deferred<unknown>();
      catalogRegistry.mockResolvedValue({
        ...scope,
        attribution: 2,
        digest: "fixture",
        indexEnabled: true,
        workspaces: workspaces(),
      });
      registryForRead
        .mockReturnValueOnce(catalogRegistry)
        .mockImplementationOnce(() => {
          secondWaiting.resolve();
          return catalogRegistry;
        })
        .mockReturnValue(catalogRegistry);
      runtime.mockImplementationOnce(() => {
        started.resolve();
        return raw.promise;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const initial = http("/api/web/v1/catalog");
      await started.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      const timedOut = await initial;
      expect(timedOut.status).toBe(504);
      expect(timedOut.json()).toEqual(timeout.body);
      const retry = http("/api/web/v1/catalog");
      await secondWaiting.promise;
      raw.resolve({ result: catalog("older"), scope });
      const response = await retry;
      expect(response.status).toBe(409);
      expect(response.json()).toEqual({ error: REMOTE_ERROR_CODES.catalogStale });
      expect(runtime).toHaveBeenCalledOnce();
      expect(catalogRegistry).toHaveBeenCalledOnce();
      expect(workspaceRequest).not.toHaveBeenCalled();

      runtime.mockResolvedValueOnce({
        result: catalog("current"),
        scope: { ...scope, attribution: 2 },
      });
      const result = await http("/api/web/v1/catalog");
      expect(result.status).toBe(200);
      expect(result.json()).toMatchObject({ sessions: [{ id: "current" }] });
      expect(result.json()).not.toHaveProperty("scope");
    });

    it("filters proven lead metrics without exposing the internal catalog proof", async () => {
      await bootstrap();
      await pair();
      const registrations = [
        ...workspaces(),
        { id: "other", name: "Other", path: join(dir, "other") },
      ];
      catalogRegistry.mockResolvedValue({
        ...scope,
        digest: "fixture",
        indexEnabled: true,
        workspaces: registrations,
      });
      registryForRead.mockReturnValue(catalogRegistry);
      const key = (id: string, workspace: string) => JSON.stringify([id, workspace, "codex"]);
      const shown = key("visible-worker", "workspace");
      const restricted = key("restricted-worker", "other");
      runtime.mockResolvedValueOnce({
        scope,
        result: {
          workspaces: registrations,
          sessions: [
            {
              ...catalog("lead").sessions[0],
              indexedSessionId: "old-lead",
              orchestration: {
                role: "lead",
                workers: 2,
                paused: false,
                reports: 3,
                reportWait: { count: 2, since: 10 },
              },
            },
            {
              ...catalog("visible-worker").sessions[0],
              orchestration: { role: "worker", leadId: "old-lead", name: "worker-1" },
            },
            { ...catalog("restricted-worker").sessions[0], workspace_id: "other" },
          ],
        },
        leadSummaries: [
          [
            key("lead", "workspace"),
            {
              workers: [shown, restricted],
              reportSources: [[shown], [restricted], [shown, restricted]],
              waitTimings: [
                { count: 1, since: 30, sourceLaneIds: [shown] },
                { count: 1, since: 10, sourceLaneIds: [restricted] },
              ],
            },
          ],
        ],
      });
      const result = await http("/api/web/v1/catalog");
      expect(result.status).toBe(200);
      expect(result.json()).toMatchObject({
        sessions: [
          {
            id: "lead",
            orchestration: {
              role: "lead",
              workers: 1,
              reports: 1,
              reportWait: { count: 1, since: 30 },
            },
          },
          { id: "visible-worker", orchestration: { role: "worker", leadId: "old-lead" } },
        ],
      });
      expect(result.json()).not.toHaveProperty("leadSummaries");
      expect(result.body).not.toContain("restricted-worker");
    });

    it("keeps revocation authoritative when the workspace read fails", async () => {
      await bootstrap();
      const id = await pair();
      const scopeStarted = deferred<void>();
      const scope = deferred<ReturnType<typeof workspaces>>();
      workspaceRequest.mockImplementationOnce(() => {
        scopeStarted.resolve();
        return scope.promise;
      });
      runtime.mockResolvedValueOnce(catalog("private"));
      const pending = http("/api/web/v1/catalog");
      await scopeStarted.promise;
      try {
        await service.request({ operation: "revoke", id });
      } finally {
        scope.reject(new Error(REMOTE_ERROR_CODES.runtimeUnavailable));
      }
      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.json()).toEqual({ error: REMOTE_ERROR_CODES.accessEnded });
    });
  });

  it.each(["succeeds", "becomes stale"])(
    "keeps revocation authoritative when a pending catalog %s",
    async (outcome) => {
      await bootstrap();
      const id = await pair(false, false);
      const started = deferred<void>();
      const result = deferred<unknown>();
      runtime.mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      });
      const pending = http("/api/web/v1/catalog");
      await started.promise;
      await service.request({ operation: "revoke", id });
      if (outcome === "succeeds") result.resolve({ workspaces: [], sessions: [] });
      else result.reject(new Error("catalog-stale"));
      expect((await pending).status).toBe(401);
    },
  );

  it.each([
    ["catalog", "catalog"],
    ["events?sessionId=s", "events"],
    ["managed/capabilities?sessionId=s", "capabilities"],
    ["managed/context?sessionId=s", "context"],
  ])(
    "keeps the authorized %s response when control access is downgraded",
    async (route, operation) => {
      await bootstrap();
      const id = await pairWithCode();
      const catalog = {
        workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
        sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }],
      };
      detailScope.mockResolvedValue({ handled: false });
      const replies: Record<string, unknown> = {
        catalog,
        events: { events: [{ id: "fixture-event" }], next_cursor: "older" },
        capabilities: {
          executionMode: "codex-managed",
          features: { send: { available: true } },
        },
        context: { available: true, cwd: dir, branchAtCreation: "main" },
      };
      const started = deferred<void>();
      const finish = deferred<void>();
      runtime.mockImplementation(async (params) => {
        const request = (params as { operation: string }).operation;
        if (request === operation) {
          started.resolve();
          await finish.promise;
        }
        return replies[request];
      });
      const path = `/api/web/v1/${route}`;
      const pending = http(path);
      try {
        await expect(Promise.race([started.promise, pending])).resolves.toBeUndefined();
        await service.request({ operation: "set-access", id, access: "read" });
      } finally {
        finish.resolve();
      }

      const [inFlight, readOnly] = [await pending, await http(path)];
      expect(readOnly.status).toBe(200);
      expect(inFlight.status).toBe(readOnly.status);
      expect(inFlight.body).toBe(readOnly.body);
      if (operation === "capabilities")
        expect(readOnly.json().features.send).toEqual({
          available: false,
          reason: REMOTE_ERROR_CODES.permissionDenied,
        });
      else expect(readOnly.json()).toMatchObject(replies[operation] as Record<string, unknown>);
    },
  );

  it("protects the workspace catalog and preserves history metadata without requiring control grants", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["workspace"],
    });
    const catalog = {
      indexEnabled: true,
      workspaces: [{ id: "workspace", name: "test", path: "/projects/test" }],
      sessions: [
        {
          id: "session",
          workspace_id: "workspace",
          origin: "interactive",
          git_branch: "main",
          indexedSessionId: "legacy",
        },
      ],
    };
    const allCatalog = {
      ...catalog,
      workspaces: [...catalog.workspaces, { id: "other", name: "Other", path: "/projects/other" }],
      sessions: [
        {
          id: "auxiliary",
          workspace_id: "workspace",
          origin: "auxiliary",
          indexedSessionId: "claimed-twice",
        },
        {
          ...catalog.sessions[0],
          indexedSessionIds: ["withheld", "claimed-twice"],
        },
        { id: "withheld", workspace_id: "other", origin: "interactive" },
      ],
    };
    const events = {
      events: [
        {
          id: "event",
          kind: "tool-summary",
          turn_id: "turn",
          message_phase: null,
          tool_name: "Bash",
          tool_status: "failed",
          duration_ms: 12,
          attachment_count: 0,
          truncated: true,
          tool: {
            kind: "execute",
            content: [{ type: "terminal", command: "git status --short", output: " M README.md" }],
          },
        },
      ],
      next_cursor: "older",
      warnings: ["read-budget-exhausted"],
    };
    runtime.mockImplementation(async (params) =>
      (params as { operation: string }).operation === "catalog" ? allCatalog : events,
    );
    await bootstrap();
    expect((await http("/api/web/v1/catalog")).status).toBe(401);
    expect(runtime).not.toHaveBeenCalled();
    const id = await pair(false, false);
    expect((await http("/api/web/v1/catalog")).json()).toEqual(catalog);
    expect((await http("/api/web/v1/events?sessionId=session")).json()).toEqual(events);
    for (const route of ["events", "read-state"])
      expect((await http(`/api/web/v1/${route}?sessionId=withheld`)).status).toBe(403);
    const subscribe = vi.spyOn(hub, "subscribe");
    const deniedStream = await http("/api/web/v1/stream?protocolVersion=2&sessionId=withheld");
    expect(deniedStream.status).toBe(200);
    expect(deniedStream.body).toBe("event: unavailable\ndata: {}\n\n");
    expect(subscribe).not.toHaveBeenCalled();
    const calls = runtime.mock.calls.length;
    await service.request({ operation: "revoke", id });
    const revoked = await http("/api/web/v1/catalog");
    expect(revoked.status).toBe(401);
    expect(revoked.body).not.toContain("/projects/test");
    expect(runtime).toHaveBeenCalledTimes(calls);
  });

  describe("catalog relationship scope", () => {
    const workspaceRows = () => [
      {
        id: "workspace",
        name: "Visible workspace",
        path: join(dir, "workspace"),
        checkout: { primary_path: join(dir, "workspace", "private") },
      },
      { id: "private", name: "Private workspace", path: join(dir, "workspace", "private") },
    ];
    const row = (id: string, workspace_id = "workspace", origin = "interactive") => ({
      id,
      workspace_id,
      agent: "codex",
      title: id,
      origin,
      availability: "readable",
      archived: false,
      sidechain: false,
    });
    const worktree = (name: string) => ({
      repository_group_id: null,
      name,
      path: join(dir, "workspace", name),
      branch: name,
      status: "present",
    });
    const relatedRow = () => ({
      ...row("visible-worker"),
      forked_from_session_id: "private-parent",
      spawned_by_session_id: "auxiliary-parent",
      sourceSessionId: "private-parent",
      orchestration: { role: "worker", leadId: "private-parent", name: "private-slot" },
      worktree: worktree("private"),
    });
    const visibleRelations = () => ({
      ...row("visible-related"),
      forked_from_session_id: "visible-parent",
      sourceSessionId: "visible-parent",
      indexedSessionIds: ["visible-native-id"],
      orchestration: { role: "worker", leadId: "visible-parent", name: "worker-1" },
      worktree: worktree("visible-tree"),
    });

    beforeEach(async () => {
      await bootstrap();
    });

    function catalogFixture() {
      runtime.mockImplementation(async (input) =>
        (input as { operation: string }).operation === "catalog"
          ? {
              workspaces: workspaceRows(),
              sessions: [
                relatedRow(),
                visibleRelations(),
                row("visible-parent"),
                row("auxiliary-parent", "workspace", "auxiliary"),
                { ...row("private-parent", "private"), title: "private-title" },
              ],
            }
          : { events: [] },
      );
    }

    it("scopes relationships, nested worktrees and checkout paths for a workspace-limited device", async () => {
      await pair();
      catalogFixture();
      const result = await http("/api/web/v1/catalog");
      expect(result.status).toBe(200);
      const { sessions, workspaces } = result.json();
      expect(sessions.map(({ id }: { id: string }) => id)).toEqual([
        "visible-worker",
        "visible-related",
        "visible-parent",
      ]);
      expect.soft(sessions[0]).toMatchObject({
        forked_from_session_id: null,
        spawned_by_session_id: null,
        sourceSessionId: null,
      });
      expect.soft(sessions[0]).not.toHaveProperty("orchestration");
      expect.soft(sessions[0]).not.toHaveProperty("worktree");
      expect.soft(sessions[1]).toMatchObject(visibleRelations());
      expect
        .soft(workspaces)
        .toMatchObject([{ id: "workspace", checkout: { primary_path: null } }]);
      expect((await http("/api/web/v1/events?sessionId=private-parent")).status).toBe(403);
    });

    it("keeps registered cross-workspace links on a full-scope device, even with send disabled", async () => {
      const id = await pairWithCode();
      await service.request({ operation: "set-access", id, access: "read" });
      catalogFixture();
      const result = await http("/api/web/v1/catalog");
      expect(result.status).toBe(200);
      expect(result.json().sessions[0]).toMatchObject({
        ...relatedRow(),
        spawned_by_session_id: null,
      });
      expect(result.json().workspaces).toMatchObject(workspaceRows());
    });

    const leadRow = () => ({
      ...row("visible-parent"),
      orchestration: {
        role: "lead",
        workers: 3,
        paused: false,
        reports: 5,
        reportWait: { count: 4, since: 10 },
      },
    });

    it.each(["verified", "claimed-twice", "canonical-collision"] as const)(
      "uses only a %s lead identity with no report evidence",
      async (kind) => {
        await pair();
        const relates = {
          ...visibleRelations(),
          orchestration: { role: "worker", leadId: "old-lead", name: "worker-1" },
        };
        const sessions: Record<string, unknown>[] = [
          { ...leadRow(), indexedSessionId: "old-lead" },
          relates,
          { ...relates, id: "restricted-worker", workspace_id: "private" },
          { ...relates, id: "auxiliary-worker", origin: "auxiliary" },
        ];
        if (kind === "claimed-twice")
          sessions.push({ ...row("hidden-lead", "private"), indexedSessionId: "old-lead" });
        if (kind === "canonical-collision") sessions.push(row("old-lead", "private"));
        runtime.mockResolvedValue({ workspaces: workspaceRows(), sessions });
        const result = await http("/api/web/v1/catalog");
        expect(result.status).toBe(200);
        const [lead, worker] = result.json().sessions;
        expect(lead.orchestration).toEqual({
          role: "lead",
          workers: kind === "verified" ? 1 : 0,
          paused: false,
          reports: 0,
          reportsUnavailable: true,
        });
        if (kind === "verified") {
          expect(lead.indexedSessionId).toBe("old-lead");
          expect(worker.orchestration).toEqual(relates.orchestration);
        } else {
          expect(lead).not.toHaveProperty("indexedSessionId");
          expect(worker).not.toHaveProperty("orchestration");
        }
      },
    );

    it.each([
      "forked_from_session_id",
      "spawned_by_session_id",
      "orchestration",
      "worktree",
      "lead-summary",
    ] as const)(
      "invalidates rather than emitting an unverified %s in a catalog patch",
      async (field) => {
        await pair();
        catalogFixture();
        const stream = openStream(cookie, "", undefined, false, 2);
        try {
          await stream.nextFrame("session-ready");
          const changed = stream.nextFrame("catalog-invalidated");
          const target =
            field === "lead-summary"
              ? leadRow()
              : { ...row("visible-worker"), [field]: relatedRow()[field] };
          pushEvent("invalidate", {
            domains: ["catalog"],
            catalogPatch: {
              updates: [
                {
                  sessionId: target.id,
                  workspaceId: target.workspace_id,
                  auxiliary: false,
                  row: target,
                },
              ],
            },
          });
          expect(await changed).toEqual({});
        } finally {
          stream.close();
        }
      },
    );
  });

  it("omits unregistered workspaces from an in-flight scoped catalog", async () => {
    await service.shutdown();
    const workspace = { id: "workspace", name: "Workspace", path: dir };
    const removed = { id: "removed", name: "Removed", path: join(dir, "removed") };
    let registered = [workspace, removed];
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      workspaceRequest: async () => registered,
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: false,
      allowedWorkspaceIds: [workspace.id, removed.id],
    });
    await bootstrap();
    await pair();
    const started = deferred<void>();
    const result = deferred<unknown>();
    runtime.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const pending = http("/api/web/v1/catalog");
    await started.promise;
    const allWorkspaces = registered;
    registered = [workspace];
    result.resolve({
      workspaces: allWorkspaces,
      sessions: allWorkspaces.map(({ id }) => ({ id: `session-${id}`, workspace_id: id })),
    });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({
      workspaces: [workspace],
      sessions: [{ id: "session-workspace", workspace_id: workspace.id }],
    });
  });

  it("does not return a history page if its workspace changes during the read", async () => {
    await bootstrap();
    await pair();
    const started = deferred<void>();
    const result = deferred<unknown>();
    runtime.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const pending = http("/api/web/v1/events?sessionId=s");
    await started.promise;
    detailWorkspaceId = "other";
    result.resolve({ events: [{ id: "fixture-event" }] });
    const response = await pending;
    expect(response.status).toBe(403);
    expect(response.json()).toEqual({ error: "workspace_not_authorized" });
  });

  it.each([
    ["/api/web/v1/events?sessionId=s", REMOTE_ERROR_CODES.historyReadMissing],
    ["/api/web/v1/events?sessionId=s&cursor=older", REMOTE_ERROR_CODES.transcriptCursorStale],
  ])(
    "checks the current workspace before returning a history error for %s",
    async (route, detail) => {
      await bootstrap();
      await pair();
      const started = deferred<void>();
      const result = deferred<unknown>();
      runtime.mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      });
      const pending = http(route);
      await started.promise;
      detailWorkspaceId = "other";
      result.reject(
        new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail },
        }),
      );

      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.json()).toEqual({ error: REMOTE_ERROR_CODES.workspaceNotAuthorized });
    },
  );

  it("closes a detail subscription that changes workspace before its first frame", async () => {
    await bootstrap();
    await pair();
    const started = deferred<void>();
    const snapshot = deferred<unknown>();
    runtime.mockImplementationOnce(() => {
      started.resolve();
      return snapshot.promise;
    });
    const pending = http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
    await started.promise;
    detailWorkspaceId = "other";
    snapshot.resolve({ sessionId: "s", workspaceId: "other", status: "idle" });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toBe("event: unavailable\ndata: {}\n\n");
  });

  it("exposes catalog source failures only for authorized workspaces", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["allowed"],
    });
    await bootstrap();
    await pair();
    const workspaces = ["allowed", "private"].map((id) => ({ id, name: id, path: join(dir, id) }));
    const allowed = { workspaceId: "allowed", agent: "devin" };
    const hidden = { workspaceId: "private", agent: "antigravity" };
    const progress = { workspaceId: "allowed", agent: "codex", progressOnly: true };
    const rawIssue = {
      ...allowed,
      reasons: [REMOTE_ERROR_CODES.devinSourceBusy, "refreshing", "/native/private-diagnostic"],
    };
    const hiddenIssue = { ...hidden, reasons: [REMOTE_ERROR_CODES.antigravityAcpList] };
    const catalog = {
      indexEnabled: true,
      complete: false,
      workspaces,
      sessions: [],
      incompleteSources: [allowed, progress, { ...hidden, progressOnly: true }],
      sourceIssues: [rawIssue, hiddenIssue],
      taskSummarySourceCoverage: { sources: [rawIssue, hiddenIssue] },
    };
    runtime.mockResolvedValue(catalog);
    const visible = await http("/api/web/v1/catalog");
    expect(visible.status).toBe(200);
    expect(visible.json()).toMatchObject({
      complete: false,
      incompleteSources: [allowed, progress],
      sourceIssues: [{ ...allowed, reasons: [REMOTE_ERROR_CODES.devinSourceBusy] }],
    });
    expect(visible.json()).not.toHaveProperty("taskSummarySourceCoverage");
    expect(visible.body).not.toContain("private-diagnostic");

    runtime.mockResolvedValue({
      ...catalog,
      incompleteSources: [hidden],
      sourceIssues: [hiddenIssue],
    });
    const hiddenOnly = await http("/api/web/v1/catalog");
    expect(hiddenOnly.status).toBe(200);
    expect(hiddenOnly.json()).toMatchObject({ complete: true, incompleteSources: [] });
    expect(hiddenOnly.json()).not.toHaveProperty("sourceIssues");

    runtime.mockResolvedValue({ ...catalog, incompleteSources: undefined });
    const managedPartial = await http("/api/web/v1/catalog");
    expect(managedPartial.status).toBe(200);
    expect(managedPartial.json()).toMatchObject({
      complete: false,
      sourceIssues: [{ ...allowed, reasons: [REMOTE_ERROR_CODES.devinSourceBusy] }],
    });
    expect(managedPartial.json()).not.toHaveProperty("incompleteSources");
  });
  it("authorizes a same-origin code immediately, persists only hashes, and revokes access", async () => {
    await bootstrap();
    const status = await service.request({ operation: "generate-code" });
    expect(status.code!.value).toMatch(/^\d{8}$/);
    const result = await http("/api/web/v1/pair", {
      method: "POST",
      body: { code: status.code!.value, name: "Phone" },
    });
    expect(onPairingRequested).not.toHaveBeenCalled();
    expect(result.json()).toMatchObject({
      status: "approved",
      device: { accessMode: "full", send: true, approve: true, files: true, manage: true },
    });
    expect((await http("/api/web/v1/access")).json()).toMatchObject({
      status: "approved",
      pairingMode: "code",
    });
    const id = result.json().device.id;
    const saved = await readFile(join(dir, "web-access.json"), "utf8");
    expect(saved).not.toContain(cookie.split("=")[1]);
    expect(saved).not.toContain(csrf);
    expect((await http("/api/web/v1/access")).json().status).toBe("approved");
    await service.request({ operation: "revoke", id });
    expect((await http("/api/web/v1/access")).json().status).toBe("ended");
    expect((await http("/api/web/v1/catalog")).status).toBe(401);
  });
  it("fails closed after five incorrect pairing attempts and on desktop rejection", async () => {
    await bootstrap();
    const status = await service.request({ operation: "generate-code" });
    for (let i = 0; i < 5; i++)
      expect(
        (await http("/api/web/v1/pair", { method: "POST", body: { code: "wrong", name: "Phone" } }))
          .status,
      ).toBe(403);
    expect(onPairingRequested).not.toHaveBeenCalled();
    expect(
      (
        await http("/api/web/v1/pair", {
          method: "POST",
          body: { code: status.code!.value, name: "Phone" },
        })
      ).status,
    ).toBe(429);
    cookie = "";
    await bootstrap();
    const id = seedLegacyPending(service, cookie);
    await service.request({ operation: "reject", id });
    expect((await http("/api/web/v1/access")).json().status).toBe("ended");
  });
  it("keeps paired devices within their own budget when anonymous traffic is exhausted", async () => {
    await bootstrap();
    await pair();
    const pairedCookie = cookie;
    // 先让已配对设备占到自己的额度 key，表满后已有 key 仍应可用。
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
    const rates = (service as unknown as { rates: Map<string, { count: number; until: number }> })
      .rates;
    // 模拟未认证流量打满共享额度，并把限流表撑到上限。
    rates.set("anonymous", { count: 600, until: Date.now() + 60_000 });
    for (let i = rates.size; i < 4096; i++)
      rates.set(`filler:${i}`, { count: 1, until: Date.now() + 60_000 });

    cookie = "";
    expect((await http("/api/web/v1/access")).status).toBe(429);
    cookie = pairedCookie;
    expect((await http("/api/web/v1/access")).status).toBe(200);
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
  });
  it("keeps desktop reads separate from the anonymous and local control budgets", async () => {
    const rates = (service as unknown as { rates: Map<string, { count: number; until: number }> })
      .rates;
    rates.set("anonymous", { count: 600, until: Date.now() + 60_000 });
    expect((await http("/api/web/v1/access")).status).toBe(429);
    const access = await service.localRequest("/access");
    expect(access.status).toBe(200);
    for (let i = 0; i < 181; i++) expect((await service.localRequest("/catalog")).status).toBe(200);
    expect(rates.has("desktop-local")).toBe(false);

    runtime.mockResolvedValue({
      workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
      sessions: [{ id: "s1", workspace_id: "workspace", agent: "codex" }],
    });
    const body = {
      sessionId: "s1",
      text: "hello",
      requestId: "00000000-0000-4000-8000-000000000001",
      bootId: (access.body as { bootId: string }).bootId,
      expectedRevision: 4,
    };
    rates.set("control:desktop-local", { count: 30, until: Date.now() + 60_000 });
    expect(await service.localRequest("/send", body)).toEqual({
      status: 429,
      body: { error: "rate_limited", controlOutcome: "not-dispatched" },
    });
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
    expect((await service.localRequest("/catalog")).status).toBe(200);
  });
  it.each(["local", "paired"] as const)(
    "leaves a conflicting send acknowledgement unsettled for a %s request",
    async (surface) => {
      await bootstrap();
      await pair(true);
      const requestId = crypto.randomUUID();
      const body = { sessionId: "s", text: "Image draft", requestId, bootId, expectedRevision: 4 };
      runtime.mockImplementation(async (params) => {
        const { operation } = params as { operation: string };
        if (operation === "catalog")
          return {
            workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
            sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }],
          };
        if (operation === "send")
          return { accepted: true, requestId, sessionId: "different", operation };
        return { runtimeBootId: "runtime-one", revision: 4, sendEnabled: true };
      });
      const response =
        surface === "local"
          ? await service.localRequest("/send", body)
          : await http("/api/web/v1/send", { method: "POST", body }).then((result) => ({
              status: result.status,
              body: result.json(),
            }));
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        controlOutcome: "unknown",
      });
      expect(control.receiptObservation.get(requestId)).toBeDefined();
      expect(
        runtime.mock.calls.filter(
          ([params]) => (params as { operation: string }).operation === "send",
        ),
      ).toEqual([[expect.objectContaining({ requestId, sessionId: "s" })]]);
    },
  );

  it("says a control the per-device limit turned away was never dispatched", async () => {
    await bootstrap();
    await pair();
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
    const rates = (service as unknown as { rates: Map<string, { count: number; until: number }> })
      .rates;
    const key = [...rates.keys()].find((item) => item.startsWith("paired:"))!;
    rates.set(key, { count: 600, until: Date.now() + 60_000 });
    const rejected = await http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId: "s1", text: "hello", requestId: "00000000-0000-4000-8000-000000000001" },
    });
    expect(rejected.status).toBe(429);
    expect(rejected.json()).toEqual({ error: "rate_limited", controlOutcome: "not-dispatched" });
    // Reads keep their plain error.
    expect((await http("/api/web/v1/catalog")).json()).toEqual({ error: "rate_limited" });
  });
  it("reserves stream and probe slots after the API and remaining general budgets are spent", async () => {
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    await bootstrap();
    await pair();
    expect((await streamAttempt()).status).toBe(200);

    for (let i = 0; i < 180; i++) expect((await http("/api/web/v1/catalog")).status).toBe(200);
    expect((await http("/api/web/v1/catalog")).status).toBe(429);
    for (let i = 0; i < 360; i++) expect((await http("/index.html")).status).toBe(200);
    expect((await http("/index.html")).status).toBe(429);

    for (let i = 0; i < 30; i++)
      expect((await http(`/api/web/v1/${i % 2 ? "info" : "access"}`)).status).toBe(200);
    for (let i = 0; i < 29; i++) expect((await streamAttempt("epoch-one:0")).status).toBe(200);

    const control = await http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId: "s", text: "hello", requestId: randomUUID() },
    });
    expect(control.status).toBe(429);
    expect(control.json()).toEqual({ error: "rate_limited", controlOutcome: "not-dispatched" });
    expect(control.headers["retry-after"]).toBe("60");
    expect((await http("/index.html")).status).toBe(429);
    expect((await http("/api/web/v1/info")).status).toBe(429);
    expect((await streamAttempt("epoch-one:0")).status).toBe(429);

    clock.mockReturnValue(startedAt + 58_501);
    expect((await http("/api/web/v1/info")).headers["retry-after"]).toBe("2");
    clock.mockReturnValue(startedAt + 59_999);
    const limited = await streamAttempt("epoch-one:0");
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("1");
    clock.mockReturnValue(startedAt + 60_000);
    expect((await streamAttempt("epoch-one:0")).status).toBe(200);
    expect((await http("/api/web/v1/info")).status).toBe(200);
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
  }, 15_000);
  it("only exports rate counters for the authenticated device that opts in", async () => {
    await bootstrap();
    const firstDevice = await pair();
    const firstCredential = cookie;
    expect((await http("/api/web/v1/access")).json()).not.toHaveProperty("rateDiagnostics");
    for (let i = 0; i < 180; i++)
      expect((await http("/api/web/v1/catalog?marker=private-query")).status).toBe(200);
    expect((await http("/api/web/v1/catalog?marker=private-query")).status).toBe(429);
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { sessionId: "s", text: "private-body", requestId: randomUUID() },
        })
      ).status,
    ).toBe(429);
    const first = (await http("/api/web/v1/access?rateDiagnostics=1")).json().rateDiagnostics;
    const alias = first[0].deviceId;
    expect(alias).toMatch(/^device-/);
    expect(alias).not.toBe(firstDevice);
    expect(first).toEqual(
      expect.arrayContaining([
        { deviceId: alias, category: "probe", requests: 2, rejected: 0 },
        { deviceId: alias, category: "catalog", requests: 181, rejected: 1 },
        { deviceId: alias, category: "control", requests: 1, rejected: 1 },
      ]),
    );
    const encoded = JSON.stringify(first);
    for (const sensitive of [
      firstDevice,
      firstCredential,
      "private-query",
      "private-body",
      "127.0.0.1",
    ])
      expect(encoded).not.toContain(sensitive);

    cookie = "";
    expect((await http("/api/web/v1/access?rateDiagnostics=1")).json()).not.toHaveProperty(
      "rateDiagnostics",
    );
    await bootstrap();
    await pair();
    const second = (await http("/api/web/v1/access?rateDiagnostics=1")).json().rateDiagnostics;
    expect(second).toEqual([
      { deviceId: expect.stringMatching(/^device-/), category: "probe", requests: 1, rejected: 0 },
    ]);
    expect(second[0].deviceId).not.toBe(alias);
  });
  it("does not let one browser's wrong guesses invalidate the code for another browser", async () => {
    await bootstrap();
    const status = await service.request({ operation: "generate-code" });
    for (let i = 0; i < 5; i++)
      expect(
        (await http("/api/web/v1/pair", { method: "POST", body: { code: "wrong", name: "Probe" } }))
          .status,
      ).toBe(403);
    cookie = "";
    await bootstrap();
    const paired = await http("/api/web/v1/pair", {
      method: "POST",
      body: { code: status.code!.value, name: "Phone" },
    });
    expect(paired.status).toBe(200);
    expect(paired.json().status).toBe("approved");
  });
  it("isolates send/approve permissions and prevents duplicate or stale control requests", async () => {
    await bootstrap();
    await pair(true, false);
    const body = {
      sessionId: "session",
      text: "hello",
      requestId: "one",
      bootId,
      expectedRevision: 4,
    };
    expect(
      (
        await http("/api/web/v1/approve", {
          method: "POST",
          body: { ...body, turnId: "t", approvalId: "a", decision: "accept" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: { ...body, bootId: "old" } })).status,
    ).toBe(409);
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { ...body, expectedRevision: 3, requestId: "stale" },
        })
      ).status,
    ).toBe(409);
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "send", runtimeBootId: "runtime-one", text: "hello" }),
    );
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(409);
    service.runtimeUnavailable();
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: { ...body, requestId: "new" } }))
        .status,
    ).toBe(409);
  });
  it("keeps accepting controls after ten thousand requests and still refuses a recent duplicate", async () => {
    await bootstrap();
    await pair(true, false);
    // A host that has run for days remembers its oldest requests least.
    for (let index = 0; index < 10_000; index++) control.requests.add(`earlier-${index}`);
    const body = {
      sessionId: "session",
      text: "hello",
      requestId: "after-ten-thousand",
      bootId,
      expectedRevision: 4,
    };
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(200);
    expect(control.requests.size).toBe(10_000);
    expect(control.requests.has("earlier-0")).toBe(false);
    expect(control.requests.has("after-ten-thousand")).toBe(true);
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(409);
  });
  it("stops only the exact active turn and forwards it with send permission", async () => {
    await bootstrap();
    await pair(true, false);
    const snapshot = {
      runtimeBootId: "runtime-one",
      revision: 9,
      status: "running",
      turnId: "turn-9" as string | undefined,
      sendEnabled: false,
      stopEnabled: true,
      approvals: [],
    };
    runtime.mockImplementation(async (params) => {
      const request = params as { operation: string };
      if (request.operation === "live") return snapshot;
      return { accepted: true, runtimeBootId: "runtime-one" };
    });
    const body = {
      sessionId: "session",
      requestId: "stop-one",
      bootId,
      expectedRevision: 9,
      turnId: "turn-9",
    };
    expect((await http("/api/web/v1/stop", { method: "POST", body })).status).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "stop", turnId: "turn-9" }),
    );
    const refused = async (requestId: string, turnId: string, reason: string) => {
      const response = await http("/api/web/v1/stop", {
        method: "POST",
        body: { ...body, requestId, turnId },
      });
      expect(response.status).toBe(409);
      expect(response.json()).toEqual({
        error: REMOTE_ERROR_CODES.turnUnavailable,
        controlOutcome: "not-dispatched",
        reason,
      });
    };
    await refused("stop-stale", "old-turn", REMOTE_ERROR_CODES.turnChanged);
    snapshot.stopEnabled = false;
    await refused("stop-read-only", "turn-9", REMOTE_ERROR_CODES.stopUnavailable);
    snapshot.turnId = undefined;
    snapshot.status = "idle";
    await refused("stop-ended", "turn-9", REMOTE_ERROR_CODES.turnEnded);
    expect(
      runtime.mock.calls.filter(([value]) => (value as { operation: string }).operation === "stop"),
    ).toHaveLength(1);
  });
  it.each(["turn-last", "turn-before"])(
    "reports an idle managed Claude turn as ended even with its last ID retained (%s)",
    async (turnId) => {
      const snapshot = await pendingInteractionSnapshot({ executionMode: "claude-managed" });
      await pair(true, false);
      Object.assign(snapshot, {
        status: "idle",
        turnId: "turn-last",
        stopEnabled: false,
      });
      const response = await http("/api/web/v1/stop", {
        method: "POST",
        body: {
          sessionId: snapshot.sessionId,
          requestId: "stop-ended",
          bootId,
          expectedRevision: snapshot.revision,
          turnId,
        },
      });
      expect(response.status).toBe(409);
      expect(response.json()).toEqual({
        error: REMOTE_ERROR_CODES.turnUnavailable,
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.turnEnded,
      });
      expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "stop" }));
    },
  );
  it.each([
    ["ASCII", "x".repeat(SESSION_MESSAGE_LIMITS.bytes)],
    [
      "Chinese",
      "中".repeat(Math.floor(SESSION_MESSAGE_LIMITS.bytes / 3)) +
        "x".repeat(SESSION_MESSAGE_LIMITS.bytes % 3),
    ],
    [
      "emoji",
      "😀".repeat(Math.floor(SESSION_MESSAGE_LIMITS.bytes / 4)) +
        "x".repeat(SESSION_MESSAGE_LIMITS.bytes % 4),
    ],
  ])(
    "rejects %s text above the UTF-8 limit before dispatch without fencing control",
    async (_label, boundary) => {
      await bootstrap();
      await pair(true);
      const body = {
        sessionId: "session",
        text: boundary + "x",
        requestId: "one",
        bootId,
        expectedRevision: 4,
      };
      runtime.mockClear();
      const rejected = await http("/api/web/v1/send", { method: "POST", body });
      expect(rejected.status).toBe(400);
      expect(rejected.json()).toMatchObject({ error: "invalid_text" });
      expect(runtime).not.toHaveBeenCalled();
      // Reusing the request and session proves validation consumed no request ID
      // and left neither the active-operation guard nor an outcome fence behind.
      const accepted = await http("/api/web/v1/send", {
        method: "POST",
        body: { ...body, text: boundary },
      });
      expect(accepted.status).toBe(200);
      expect(runtime).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: "send", text: boundary }),
      );
    },
  );
  it("advertises long input after pairing and forwards 200,000 Chinese characters intact", async () => {
    const capability = REMOTE_CAPABILITIES.access.messageTextLimitBytes;
    expect((await bootstrap()).json()).not.toHaveProperty(capability);
    await pair(true);
    expect((await http("/api/web/v1/access")).json()[capability]).toBe(
      SESSION_MESSAGE_LIMITS.bytes,
    );
    const text = "始" + "中".repeat(199_998) + "终";
    expect(Buffer.byteLength(text, "utf8")).toBe(600_000);
    const body = {
      sessionId: "session",
      requestId: "long-message",
      bootId,
      expectedRevision: 4,
      text,
    };
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "send", text }));
  });
  it("keeps the ordinary HTTP body limit on non-message operations", async () => {
    await bootstrap();
    await approveLegacyBrowser(service, cookie, { send: true, advancedControl: true });
    const result = await http("/api/web/v1/managed/action", {
      method: "POST",
      body: { operation: "settings", text: "中".repeat(30_000) },
    });
    expect(result.status).toBe(413);
    expect(result.json()).toMatchObject({
      error: REMOTE_ERROR_CODES.bodyTooLarge,
      controlOutcome: "not-dispatched",
    });
  });
  it("honors a narrower native session limit before forwarding a message", async () => {
    await bootstrap();
    await pair(true);
    runtime.mockResolvedValue({
      revision: 4,
      runtimeBootId: "runtime-one",
      sendEnabled: true,
      messageTextLimitBytes: SESSION_MESSAGE_LIMITS.legacyBytes,
    });
    const result = await http("/api/web/v1/send", {
      method: "POST",
      body: {
        sessionId: "session",
        text: "x".repeat(SESSION_MESSAGE_LIMITS.legacyCharacters + 1),
        requestId: "too-long-for-native-connection",
        bootId,
        expectedRevision: 4,
      },
    });
    expect(result.status).toBe(400);
    expect(result.json()).toMatchObject({
      error: REMOTE_ERROR_CODES.invalidText,
      controlOutcome: "not-dispatched",
    });
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
  });
  it("returns a structured refusal for an oversized chunked message envelope", async () => {
    await bootstrap();
    await pair(true);
    const result = await http("/api/web/v1/send", {
      method: "POST",
      headers: { "Transfer-Encoding": "chunked" },
      body: { text: "x".repeat(SESSION_MESSAGE_LIMITS.requestBodyBytes) },
    });
    expect(result.status).toBe(413);
    expect(result.json()).toMatchObject({
      error: REMOTE_ERROR_CODES.bodyTooLarge,
      controlOutcome: "not-dispatched",
    });
  });
  it.each(["send", "approve"])(
    "reserves worker admission across %s preflight and dispatch",
    async (operation) => {
      await bootstrap();
      await pair(true, true);
      let finishPreflight!: (value: unknown) => void;
      let finishControl!: (value: unknown) => void;
      runtime.mockImplementation(async (params) => {
        const op = (params as { operation: string }).operation;
        if (op === "live" && !finishPreflight)
          return new Promise((resolve) => {
            finishPreflight = resolve;
          });
        if (op === "live") return { runtimeBootId: "r", revision: 4 };
        if (op === operation)
          return new Promise((resolve) => {
            finishControl = resolve;
          });
        return { sessions: [], events: [] };
      });
      const body = {
        sessionId: "s",
        text: "x",
        requestId: "r",
        bootId,
        expectedRevision: 4,
        turnId: "turn",
        approvalId: "approval",
        decision: "accept",
      };
      const control = http(`/api/web/v1/${operation}`, { method: "POST", body });
      const preflight = {
        runtimeBootId: "r",
        revision: 4,
        sendEnabled: true,
        approvals: [
          {
            requestId: "approval",
            turnId: "turn",
            supported: true,
            availableDecisions: ["accept"],
          },
        ],
      };
      const operations = () =>
        runtime.mock.calls.map(([p]) => (p as { operation: string }).operation);
      try {
        await vi.waitFor(() => expect(finishPreflight).toBeTypeOf("function"));
        for (const path of ["catalog", "events?sessionId=s"]) {
          expect((await http(`/api/web/v1/${path}`)).status).toBe(200);
        }
        const live = await http("/api/web/v1/live?sessionId=s");
        expect(live.status).toBe(200);
        expect(live.json()).toMatchObject({ revision: 4 });
        expect(
          (
            await http(`/api/web/v1/${operation}`, {
              method: "POST",
              body: { ...body, sessionId: "other", requestId: "other" },
            })
          ).status,
        ).toBe(409);
        expect(operations()).toEqual(["live", "catalog", "catalog", "events", "live"]);
        finishPreflight(preflight);
        await vi.waitFor(() => expect(finishControl).toBeTypeOf("function"));
        expect((await http("/api/web/v1/catalog")).status).toBe(200);
        expect(operations()).toEqual([
          "live",
          "catalog",
          "catalog",
          "events",
          "live",
          operation,
          "catalog",
          "catalog",
        ]);
      } finally {
        finishPreflight?.(preflight);
        await Promise.race([
          control,
          vi
            .waitFor(() => expect(finishControl).toBeTypeOf("function"))
            .then(() => finishControl({ accepted: true })),
        ]);
        await control;
      }
      expect((await control).status).toBe(200);
      expect((await http("/api/web/v1/catalog")).status).toBe(200);
    },
  );
  it("admits new reads while the reserved preflight waits on a read in the runtime", async () => {
    await bootstrap();
    await pair(true);
    let finishRead!: () => void;
    const readFinished = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    let reading = false;
    runtime.mockImplementation(async (params) => {
      const op = (params as { operation: string }).operation;
      if (op === "catalog") {
        reading = true;
        await readFinished;
        reading = false;
        return { sessions: [] };
      }
      if (op === "live") {
        await readFinished;
        return { runtimeBootId: "r", revision: 4, sendEnabled: true };
      }
      if (op === "events") return { events: [] };
      if (reading) throw new Error("web-busy");
      return { accepted: true };
    });
    const catalog = http("/api/web/v1/catalog");
    await vi.waitFor(() => expect(reading).toBe(true));
    const control = http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 },
    });
    try {
      await vi.waitFor(() => expect(runtime).toHaveBeenCalledTimes(2));
      expect((await http("/api/web/v1/events?sessionId=s")).status).toBe(200);
      expect(reading).toBe(true);
    } finally {
      finishRead();
      await Promise.all([catalog, control]);
    }
    expect((await catalog).status).toBe(200);
    expect((await control).status).toBe(200);
    const operations = runtime.mock.calls.map(([p]) => (p as { operation: string }).operation);
    expect(operations.slice(0, 3)).toEqual(["catalog", "live", "events"]);
    expect(operations.slice(3).sort()).toEqual(["catalog", "send"]);
  });
  it("releases write admission after preflight rejection without fencing the session", async () => {
    await bootstrap();
    await pair(true);
    runtime.mockRejectedValueOnce(new Error("preflight unavailable"));
    const body = { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 };
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(500);
    expect((await http("/api/web/v1/catalog")).status).toBe(200);
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: { ...body, requestId: "retry" } }))
        .status,
    ).toBe(200);
  });
  it("marks only definitive pre-dispatch control rejections as not dispatched", async () => {
    await bootstrap();
    await pair(true);
    const body = { sessionId: "s", text: "x", requestId: "stale", bootId, expectedRevision: 3 };
    const stale = await http("/api/web/v1/send", { method: "POST", body });
    expect(stale.json()).toMatchObject({ error: "stale_state", controlOutcome: "not-dispatched" });
    expect(runtime).toHaveBeenCalledTimes(1);
    runtime.mockRejectedValueOnce(new Error("preflight failed"));
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { ...body, requestId: "preflight" },
        })
      ).json(),
    ).toMatchObject({ error: "request_failed", controlOutcome: "not-dispatched" });
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "send") throw new Error("receipt lost");
      return { runtimeBootId: "r", revision: 4, sendEnabled: true };
    });
    const dispatched = { ...body, requestId: "dispatched", expectedRevision: 4 };
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: dispatched })).json(),
    ).toMatchObject({ error: "request_failed", controlOutcome: "unknown" });
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: dispatched })).json(),
    ).toMatchObject({ error: "duplicate_request", controlOutcome: "unknown" });
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { ...dispatched, requestId: "new" },
        })
      ).json(),
    ).toMatchObject({ error: "request_failed", controlOutcome: "unknown" });
    expect(control.receiptObservation.get(dispatched.requestId)).toBeDefined();
  });
  it("checks a lost reply by original identity at 5s, 15s and 60s after backend restart", async () => {
    await bootstrap();
    const deviceId = await pair(true);
    const requestId = randomUUID();
    const body = { sessionId: "s", text: "x", requestId, bootId, expectedRevision: 4 };
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "send") throw new Error("receipt lost");
      return { runtimeBootId: "r", revision: 4, sendEnabled: true, workspaceId: "workspace" };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect((await http("/api/web/v1/send", { method: "POST", body })).json()).toMatchObject({
      controlOutcome: "unknown",
    });
    const settled = deferred<void>();
    const stop = service.onControlChanged((sessionId) => {
      if (sessionId === "s" && !control.receiptObservation.get(requestId)) settled.resolve();
    });
    try {
      const receipt = {
        found: true,
        requestId,
        sessionId: "s",
        operation: "send",
        status: "accepted",
      };
      service.runtimeUnavailable();
      receiptQuery.mockClear();
      receiptQuery.mockResolvedValueOnce({ ...receipt, workspaceId: "elsewhere" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(receiptQuery).toHaveBeenCalledExactlyOnceWith({ requestId, deviceId });
      expect(control.receiptObservation.get(requestId)).toBeDefined();

      await vi.advanceTimersByTimeAsync(9_999);
      expect(receiptQuery).toHaveBeenCalledTimes(1);
      receiptQuery.mockResolvedValueOnce({
        ...receipt,
        status: "unknown",
        workspaceId: "workspace",
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(receiptQuery).toHaveBeenCalledTimes(2);
      expect(control.receiptObservation.get(requestId)).toBeDefined();

      receiptQuery.mockResolvedValueOnce({
        ...receipt,
        status: "unknown",
        workspaceId: "workspace",
        executionMode: "claude-managed",
        completionObserved: false,
        ack: {
          requestId,
          sessionId: "s",
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          recovery: "orphaned-claude-command",
        },
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await settled.promise;
      expect(control.receiptObservation.get(requestId)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(receiptQuery.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ requestId, deviceId }]),
      );
      expect(control.requests.has(requestId)).toBe(true);
      expect(
        runtime.mock.calls.filter(
          ([params]) => (params as { operation: string }).operation === "send",
        ),
      ).toHaveLength(1);
    } finally {
      stop();
    }
  });
  it("admits a distinct send immediately after a 20s host deadline without replaying the original", async () => {
    await bootstrap();
    await pair(true);
    const requestId = randomUUID();
    const nextId = randomUUID();
    const firstAccepted = deferred<unknown>();
    const firstReachedBackend = deferred<void>();
    const secondAccepted = deferred<unknown>();
    const secondReachedBackend = deferred<void>();
    runtime.mockImplementation(async (raw) => {
      const input = raw as { operation: string; requestId?: string };
      if (input.operation !== "send")
        return { runtimeBootId: "r", revision: 4, sendEnabled: true, workspaceId: "workspace" };
      if (input.requestId === requestId) {
        firstReachedBackend.resolve();
        return firstAccepted.promise;
      }
      secondReachedBackend.resolve();
      return secondAccepted.promise;
    });
    const send = (id: string) =>
      http("/api/web/v1/send", {
        method: "POST",
        body: { sessionId: "s", text: "x", bootId, requestId: id, expectedRevision: 4 },
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const first = send(requestId);
      await firstReachedBackend.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await first).json()).toMatchObject({ controlOutcome: "unknown" });
      expect((await send(requestId)).json()).toMatchObject({
        error: "duplicate_request",
        controlOutcome: "unknown",
      });
      const second = send(nextId);
      await secondReachedBackend.promise;
      firstAccepted.resolve({ accepted: true, requestId });
      await vi.advanceTimersByTimeAsync(0);
      expect((await send(randomUUID())).json()).toMatchObject({
        error: "operation_busy",
        controlOutcome: "not-dispatched",
      });
      secondAccepted.resolve({ accepted: true, requestId: nextId });
      expect((await second).status).toBe(200);
      const sent = runtime.mock.calls.map(
        ([raw]) => raw as { operation: string; requestId: string },
      );
      expect(
        sent.filter((input) => input.operation === "send").map((input) => input.requestId),
      ).toEqual([requestId, nextId]);
    } finally {
      firstAccepted.resolve({ accepted: true, requestId });
      secondAccepted.resolve({ accepted: true, requestId: nextId });
    }
  });
  it.each(["send", "approve"])(
    "releases the fence for a correlated bridge %s preflight rejection",
    async (operation) => {
      await bootstrap();
      await pair(true, true);
      const snapshot = {
        runtimeBootId: "r",
        revision: 4,
        sendEnabled: true,
        approvals: [
          { requestId: "a", turnId: "t", supported: true, availableDecisions: ["accept"] },
        ],
      };
      runtime.mockImplementation(async (params) => {
        const p = params as Record<string, unknown>;
        return p.operation === operation
          ? {
              accepted: false,
              completed: false,
              controlOutcome: "not-dispatched",
              requestId: p.requestId,
              runtimeBootId: "r",
            }
          : snapshot;
      });
      const body = {
        sessionId: "s",
        text: "x",
        requestId: "first",
        bootId,
        expectedRevision: 4,
        approvalId: "a",
        turnId: "t",
        decision: "accept",
      };
      const rejected = await http(`/api/web/v1/${operation}`, { method: "POST", body });
      expect(rejected.status).toBe(409);
      expect(rejected.json()).toMatchObject({ controlOutcome: "not-dispatched" });
      expect((await http("/api/web/v1/live?sessionId=s")).json().sendEnabled).toBe(true);
      runtime.mockResolvedValue({ ...snapshot, accepted: true });
      expect(
        (
          await http(`/api/web/v1/${operation}`, {
            method: "POST",
            body: { ...body, requestId: "fresh" },
          })
        ).status,
      ).toBe(200);
    },
  );
  it.each(
    ["send", "approve"].flatMap((operation) =>
      [
        { requestId: "wrong" },
        { runtimeBootId: "wrong" },
        { controlOutcome: undefined },
        { accepted: undefined },
        { completed: undefined },
      ].map((override) => ({ operation, override })),
    ),
  )(
    "does not release a fence for an uncorrelated rejection %j",
    async ({ operation, override }) => {
      await bootstrap();
      await pair(true, true);
      runtime.mockImplementation(async (params) =>
        (params as { operation: string }).operation === operation
          ? {
              accepted: false,
              completed: false,
              requestId: "first",
              runtimeBootId: "r",
              controlOutcome: "not-dispatched",
              ...override,
            }
          : {
              runtimeBootId: "r",
              revision: 4,
              sendEnabled: true,
              approvals: [
                { requestId: "a", turnId: "t", supported: true, availableDecisions: ["accept"] },
              ],
            },
      );
      const body = {
        sessionId: "s",
        text: "x",
        requestId: "first",
        bootId,
        expectedRevision: 4,
        approvalId: "a",
        turnId: "t",
        decision: "accept",
      };
      const result = await http(`/api/web/v1/${operation}`, { method: "POST", body });
      expect(result.status).toBe(502);
      expect(result.json()).toMatchObject({ error: "outcome_unknown", controlOutcome: "unknown" });
      const live = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(live.sendEnabled).toBe(true);
      expect(live.approvals).toMatchObject([{ requestId: "a", supported: true }]);
      expect(control.receiptObservation.get(body.requestId)).toBeDefined();
      expect(
        (
          await http(`/api/web/v1/${operation}`, {
            method: "POST",
            body: { ...body, requestId: "fresh" },
          })
        ).json(),
      ).toMatchObject({ error: "outcome_unknown", controlOutcome: "unknown" });
    },
  );
  it("streams native deltas without periodic live reads, including a large baseline", async () => {
    await bootstrap();
    await pair();
    runtime.mockResolvedValue({
      runtimeBootId: "r",
      revision: 1,
      streamText: "x".repeat(1024 * 1024),
    });
    const stream = openStream();
    try {
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-event"));
      pushEvent("text-delta", { text: "实时", offset: 1048576 });
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("实时"));
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(runtime).toHaveBeenCalledTimes(1);
      expect(stream.chunks.join("").match(/"type":"snapshot"/g)).toHaveLength(1);
      expect(stream.chunks.join("")).toContain("id: epoch-one:1");
    } finally {
      stream.close();
    }
  });

  it.each([false, true])(
    "uses the same context projection for HTTP and SSE, full access=%s",
    async (full) => {
      await service.shutdown();
      service = new WebAccessService({
        conversationHub: hub,
        sharedControl: control,
        dataDir: dir,
        staticDir: dir,
        runtimeRequest: runtime,
        verifiedCodex: true,
        workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: dir }],
      });
      await service.initialize();
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["workspace"],
      });
      await bootstrap();
      if (full) {
        const code = (await service.request({ operation: "generate-code" })).code!.value;
        expect(
          (await http("/api/web/v1/pair", { body: { code, name: "Fixture" }, method: "POST" }))
            .status,
        ).toBe(200);
      } else await pair();
      const tokenUsage = {
        last: { totalTokens: 3000 },
        total: { totalTokens: 12000 },
        modelContextWindow: 48000,
      };
      const usage = { available: true, tokenUsage, reportGeneration: 2, reportId: 3 };
      runtime.mockImplementation(async (params) =>
        (params as { operation: string }).operation === "catalog"
          ? { sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }] }
          : {
              executionMode: "codex-managed",
              workspaceId: "workspace",
              runtimeBootId: "runtime-one",
              revision: 4,
              sendEnabled: true,
              tokenUsage,
              usage,
            },
      );
      const live = await http("/api/web/v1/live?sessionId=s");
      expect(live.status).toBe(200);
      expect(live.json()).not.toHaveProperty("tokenUsage");
      if (full)
        expect(live.json().usage).toMatchObject({
          state: "ready",
          usedTokens: 3000,
          percent: 6.25,
          reportGeneration: 2,
          reportId: 3,
        });
      else expect(live.json()).not.toHaveProperty("usage");
      const stream = openStream();
      try {
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
        expect(streamEvents(stream.chunks)[0].payload.live).toEqual(live.json());
        const before = runtime.mock.calls.length;
        pushEvent("state", { revision: 5, tokenUsage, usage, activity: "compacting" });
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(2));
        const patch = streamEvents(stream.chunks)[1].payload;
        expect(patch).not.toHaveProperty("tokenUsage");
        if (full) {
          expect(patch.usage).toMatchObject({
            state: "pending",
            usedTokens: 3000,
            reportGeneration: 2,
            reportId: 3,
          });
          expect(patch.usage).not.toHaveProperty("percent");
        } else expect(patch).not.toHaveProperty("usage");
        pushEvent("state", { revision: 6, activity: null }, 2);
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(3));
        expect(streamEvents(stream.chunks)[2].payload).toEqual({ revision: 6, activity: null });
        expect(runtime.mock.calls).toHaveLength(before);
      } finally {
        stream.close();
      }
    },
  );

  it.each([
    { name: "a newly observed auto mode", raw: { mode: "auto" }, expected: { mode: "auto" } },
    { name: "dontAsk", raw: { mode: "dontAsk" }, expected: { mode: "dontAsk" } },
    {
      name: "bypassPermissions",
      raw: { mode: "bypassPermissions" },
      expected: { mode: "bypassPermissions" },
    },
    { name: "a selectable mode", raw: { mode: "plan" }, expected: { mode: "plan" } },
    { name: "an explicit clear", raw: { mode: null }, expected: { mode: null } },
    {
      name: "the unknown-mode hint",
      raw: { mode: null, possiblyAuto: true },
      expected: { mode: null, possiblyAuto: true },
    },
    {
      name: "a previously observed mode",
      raw: { mode: "auto", previous: true },
      expected: { mode: "auto", previous: true },
    },
    {
      name: "unknown extra keys, which are stripped",
      raw: { mode: "auto", note: "x", nested: { deep: 1 } },
      expected: { mode: "auto" },
    },
    { name: "an unlisted mode word", raw: { mode: "yolo" }, expected: undefined },
    { name: "the CLI manual alias", raw: { mode: "manual" }, expected: undefined },
    { name: "a mode in a different case", raw: { mode: "AUTO" }, expected: undefined },
    { name: "a numeric mode", raw: { mode: 1 }, expected: undefined },
    { name: "a missing mode", raw: {}, expected: undefined },
    { name: "a bare string", raw: "auto", expected: undefined },
    { name: "an array", raw: [{ mode: "auto" }], expected: undefined },
    { name: "null", raw: null, expected: undefined },
    { name: "previous=false", raw: { mode: "auto", previous: false }, expected: undefined },
    { name: "previous as a string", raw: { mode: "auto", previous: "true" }, expected: undefined },
    {
      name: "previous without a mode",
      raw: { mode: null, previous: true },
      expected: undefined,
    },
    {
      name: "possiblyAuto=false",
      raw: { mode: null, possiblyAuto: false },
      expected: undefined,
    },
    {
      name: "possiblyAuto beside a known mode",
      raw: { mode: "auto", possiblyAuto: true },
      expected: undefined,
    },
  ])(
    "projects only a well-formed permission view in HTTP, snapshots and state patches: $name",
    async ({ raw, expected }) => {
      await bootstrap();
      await pair();
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["workspace"],
      });
      runtime.mockImplementation(async (params) =>
        (params as { operation: string }).operation === "catalog"
          ? { sessions: [{ id: "s", workspace_id: "workspace", agent: "claude-code" }] }
          : {
              executionMode: "claude-managed",
              workspaceId: "workspace",
              runtimeBootId: "runtime-one",
              revision: 4,
              sendEnabled: true,
              permission: raw,
            },
      );
      const live = (await http("/api/web/v1/live?sessionId=s")).json();
      if (expected) expect(live.permission).toEqual(expected);
      else expect(live).not.toHaveProperty("permission");
      // The rest of the live object is passed through unchanged.
      expect(live).toMatchObject({ executionMode: "claude-managed", revision: 4 });
      const stream = openStream();
      try {
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
        const snapshot = streamEvents(stream.chunks)[0].payload.live as Record<string, unknown>;
        if (expected) expect(snapshot.permission).toEqual(expected);
        else expect(snapshot).not.toHaveProperty("permission");
        pushEvent("state", { revision: 5, permission: raw });
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(2));
        const patch = streamEvents(stream.chunks)[1].payload;
        expect(patch.revision).toBe(5);
        if (expected) expect(patch.permission).toEqual(expected);
        else expect(patch).not.toHaveProperty("permission");
        // A patch without the field leaves the client's previous value alone.
        pushEvent("state", { revision: 6 }, 2);
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(3));
        expect(streamEvents(stream.chunks)[2].payload).toEqual({ revision: 6 });
      } finally {
        stream.close();
      }
    },
  );

  it.each(
    ["codex-managed", "claude-managed", "dsh-follower"].flatMap((executionMode) =>
      [false, true].map((allowed) => ({ executionMode, allowed })),
    ),
  )(
    "preserves $executionMode workspace authorization across metadata-free state patches: allowed=$allowed",
    async ({ executionMode, allowed }) => {
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: allowed ? ["workspace"] : [],
      });
      await bootstrap();
      await pair(true, true);
      const controls = {
        sendEnabled: true,
        stopEnabled: true,
        approvals: [{ requestId: "approval", supported: true, availableDecisions: ["accept"] }],
        questions: [{ requestId: "question", supported: true, questions: [] }],
      };
      const live = {
        runtimeBootId: "runtime-one",
        executionMode,
        workspaceId: "workspace",
        revision: 4,
        ...controls,
      };
      runtime.mockResolvedValue(live);
      if (!allowed) {
        const deniedStream = await http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
        expect(deniedStream.status).toBe(200);
        expect(deniedStream.body).toBe("event: unavailable\ndata: {}\n\n");
        expect(runtime).not.toHaveBeenCalled();
        const response = await http("/api/web/v1/send", {
          method: "POST",
          body: { sessionId: "s", text: "x", requestId: "send", bootId, expectedRevision: 4 },
        });
        expect(response.status).toBe(403);
        expect(response.json()).toMatchObject({ error: "provider_control_not_allowed" });
        expect(runtime.mock.calls.map(([params]) => params)).toEqual([
          expect.objectContaining({ operation: "live" }),
        ]);
        return;
      }
      const expectedControls = {
        ...controls,
        sendEnabled: allowed,
        stopEnabled: allowed,
        approvals: [
          {
            ...controls.approvals[0],
            supported: allowed,
            availableDecisions: allowed ? ["accept"] : [],
          },
        ],
        questions: [{ ...controls.questions[0], supported: allowed }],
      };
      const messageTextLimitBytes = sessionRouteMessageLimit(executionMode);
      const stream = openStream();
      try {
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
        expect(streamEvents(stream.chunks)[0].payload.live).toEqual({
          ...live,
          ...(messageTextLimitBytes === undefined ? {} : { messageTextLimitBytes }),
          ...expectedControls,
        });
        expect(runtime).toHaveBeenCalledTimes(1);
        pushEvent("state", { revision: 5, ...controls });
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(2));
        expect(streamEvents(stream.chunks)[1].payload).toEqual({
          revision: 5,
          ...expectedControls,
        });
        pushEvent("state", { revision: 6 }, 2);
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(3));
        expect(streamEvents(stream.chunks)[2].payload).toEqual({ revision: 6 });
        expect(runtime).toHaveBeenCalledTimes(1);
      } finally {
        stream.close();
      }
    },
  );

  it("keeps an unverified provider disabled in snapshots and metadata-free state patches", async () => {
    await service.shutdown();
    service = new WebAccessService({
      conversationHub: hub,
      sharedControl: control,
      dataDir: dir,
      staticDir: dir,
      ...indexedRuntime,
      verifiedCodex: true,
    });
    await service.initialize();
    await bootstrap();
    await pair(true, true);
    const controls = {
      sendEnabled: true,
      stopEnabled: true,
      approvals: [{ requestId: "approval", supported: true, availableDecisions: ["accept"] }],
      questions: [{ requestId: "question", supported: true, questions: [] }],
    };
    const live = {
      runtimeBootId: "runtime-one",
      executionMode: "managed-resume",
      revision: 4,
      ...controls,
    };
    const disabled = {
      ...controls,
      sendEnabled: false,
      stopEnabled: false,
      approvals: [{ ...controls.approvals[0], supported: false, availableDecisions: [] }],
      questions: [{ ...controls.questions[0], supported: false }],
    };
    runtime.mockResolvedValue(live);
    const stream = openStream();
    try {
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
      expect(streamEvents(stream.chunks)[0].payload.live).toEqual({ ...live, ...disabled });
      pushEvent("state", { revision: 5, ...controls });
      await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(2));
      expect(streamEvents(stream.chunks)[1].payload).toEqual({ revision: 5, ...disabled });
      expect(runtime).toHaveBeenCalledTimes(1);
    } finally {
      stream.close();
    }
  });

  it.each([false, true])(
    "loads replay authorization metadata once and queues newer events behind replay: partial=%s",
    async (partial) => {
      await bootstrap();
      await pair(true, true);
      const controls = {
        sendEnabled: true,
        stopEnabled: true,
        approvals: [{ requestId: "approval", supported: true, availableDecisions: ["accept"] }],
        questions: [{ requestId: "question", supported: true, questions: [] }],
      };
      const live = {
        runtimeBootId: "runtime-one",
        executionMode: "codex-managed",
        workspaceId: "not-authorized",
        revision: 100,
        streamText: "newer state must not replace replay",
        ...controls,
      };
      let resolveMetadata!: (value: unknown) => void;
      const metadata = new Promise<unknown>((resolve) => {
        resolveMetadata = resolve;
      });
      // The hub fixture reads its native baseline once before returning our replay.
      runtime.mockResolvedValueOnce(live).mockImplementationOnce(() => metadata);
      const subscribe = hub.subscribe.bind(hub);
      vi.spyOn(hub, "subscribe").mockImplementationOnce(async (...args) => {
        const result = await subscribe(...args);
        return {
          ...result,
          cursor: `epoch-one:${partial ? 1 : 0}`,
          events: partial
            ? [
                {
                  ...result.events[0],
                  type: "state",
                  seq: 1,
                  cursor: "epoch-one:1",
                  payload: { revision: 5, ...controls },
                },
              ]
            : [],
        };
      });
      const stream = openStream(cookie, "s", "epoch-one:0");
      try {
        await vi.waitFor(() => expect(runtime).toHaveBeenCalledTimes(2));
        expect(runtime).toHaveBeenLastCalledWith({
          operation: "live",
          sessionId: "s",
          experimentalEnabled: true,
        });
        const nextSeq = partial ? 2 : 1;
        pushEvent("state", { revision: 6, ...controls }, nextSeq);
        expect(streamEvents(stream.chunks)).toEqual([]);
        expect(stream.chunks.join("")).not.toContain("event: session-ready");
        resolveMetadata(live);
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
        const events = streamEvents(stream.chunks);
        expect(events.map((event) => event.seq)).toEqual(partial ? [1, 2] : [1]);
        expect(events.map((event) => event.payload.revision)).toEqual(partial ? [5, 6] : [6]);
        for (const event of events) {
          expect(event.type).toBe("state");
          expect(event.payload).toEqual({
            revision: event.payload.revision,
            sendEnabled: false,
            stopEnabled: false,
            approvals: [{ ...controls.approvals[0], supported: false, availableDecisions: [] }],
            questions: [{ ...controls.questions[0], supported: false }],
          });
        }
        expect(stream.chunks.join("")).toContain(
          `event: session-ready\ndata: {"cursor":"epoch-one:${nextSeq}"}`,
        );
        expect(stream.chunks.join("")).not.toContain(live.streamText);
        pushEvent("state", { revision: 7 }, nextSeq + 1);
        await vi.waitFor(() => expect(streamEvents(stream.chunks)).toHaveLength(events.length + 1));
        expect(streamEvents(stream.chunks).at(-1)!.payload).toEqual({ revision: 7 });
        expect(runtime).toHaveBeenCalledTimes(2);
      } finally {
        resolveMetadata(live);
        stream.close();
      }
    },
  );

  it.each(["close", "revoke", "timeout"])(
    "cleans up a backpressured event stream on %s",
    async (reason) => {
      await bootstrap();
      const id = await pair();
      let response: ServerResponse | undefined;
      let expireDrain: (() => void) | undefined;
      const timeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (delay === 30_000) expireDrain = callback;
        return timeout(callback, delay, ...args);
      }) as typeof setTimeout);
      const original = ServerResponse.prototype.write;
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
        this: ServerResponse,
        ...args: Parameters<typeof original>
      ) {
        if (String(args[0]).startsWith("id: ")) {
          response = this;
          return false;
        }
        return original.apply(this, args);
      });
      const stream = openStream();
      try {
        await vi.waitFor(() => expect(response?.listenerCount("drain")).toBe(1));
        if (reason === "close") stream.close();
        else if (reason === "revoke") await service.request({ operation: "revoke", id });
        else expireDrain!();
        await vi.waitFor(() => expect(response!.listenerCount("drain")).toBe(0));
        await vi.waitFor(() => expect(response!.destroyed || response!.writableEnded).toBe(true));
        await vi.waitFor(() => expect(subscriptions.size).toBe(0));
      } finally {
        stream.close();
      }
    },
  );

  it.each([
    [new Error("runtime_unavailable"), "runtime_unavailable"],
    [new InvalidSessionSubscriptionError(), "stream_invalid_response"],
    [new Error("private runtime failure text"), "stream_unavailable"],
  ])("sends a fixed reason for a failed stream subscription (%s)", async (error, reason) => {
    await bootstrap();
    await pair();
    vi.spyOn(hub, "subscribe").mockRejectedValueOnce(error);
    const result = await http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
    expect(result.status).toBe(200);
    expect(result.body).toBe(`event: unavailable\ndata: ${JSON.stringify({ reason })}\n\n`);
    expect(traceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "stream",
        stage: "host-dispatch",
        outcome: "failed",
        reason,
      }),
    );
  });

  it.each(["initial lookup", "scope recheck"])(
    "reports an SSE read deadline during %s",
    async (phase) => {
      await bootstrap();
      await pair();
      const scope = { handled: true, session: { id: "s", workspace_id: "workspace" } };
      if (phase === "scope recheck") detailScope.mockResolvedValueOnce(scope);
      const started = deferred<void>();
      const lookup = deferred<typeof scope>();
      detailScope.mockImplementationOnce(() => {
        started.resolve();
        return lookup.promise;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
      try {
        await started.promise;
        await vi.advanceTimersByTimeAsync(20_000);
        const response = await pending;
        if (phase === "initial lookup") {
          expect(response.status).toBe(504);
          expect(response.json()).toMatchObject({
            error: "outcome_unknown",
            reason: "runtime_read_timeout",
          });
        } else {
          expect(response.status).toBe(200);
          expect(response.body).toBe(
            'event: unavailable\ndata: {"reason":"runtime_read_timeout"}\n\n',
          );
        }
      } finally {
        lookup.resolve(scope);
      }
    },
  );

  it("records a known close separately after a stream was accepted", async () => {
    await bootstrap();
    await pair();
    const stream = await openReadyStream();
    try {
      service.runtimeUnavailable();
      await vi.waitFor(() =>
        expect(stream.chunks.join("")).toContain('"reason":"runtime_unavailable"'),
      );
      const entries = traceRequest.mock.calls
        .map(([event]) => event)
        .filter((event) => event.operation === "stream");
      expect(entries).toEqual([
        expect.objectContaining({ stage: "host-response", outcome: "accepted" }),
        expect.objectContaining({
          stage: "host-stream-close",
          outcome: "failed",
          reason: "runtime_unavailable",
        }),
      ]);
    } finally {
      stream.close();
    }
  });

  it.each([
    ["Runtime exit", "runtime_unavailable", (hub: ConversationHub) => hub.unavailable()],
    ["scope change", "stream_unavailable", (hub: ConversationHub) => hub.scopesChanged()],
  ] as const)("distinguishes %s during stream subscription", async (_label, reason, invalidate) => {
    await bootstrap();
    await pair();
    const original = hub.subscribe.bind(hub);
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    vi.spyOn(hub, "subscribe").mockImplementationOnce((...args) => {
      start();
      return original(...args);
    });
    const result = http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
    await started;
    invalidate(hub);
    expect((await result).body).toBe(`event: unavailable\ndata: ${JSON.stringify({ reason })}\n\n`);
  });

  it("names stream backpressure when the replay backlog overflows before socket writes", async () => {
    await bootstrap();
    await pair();
    vi.spyOn(hub, "subscribe").mockImplementationOnce(async (sessionId, _after, enqueue) => {
      const subscriptionId = randomUUID();
      for (let seq = 1; seq <= 513; seq++) {
        enqueue({
          protocolVersion: 2,
          subscriptionId,
          sessionId,
          runtimeBootId: "runtime-one",
          epoch: "epoch-one",
          seq,
          cursor: `epoch-one:${seq}`,
          type: "state",
          payload: { revision: seq },
        });
      }
      return { subscriptionId, cursor: "epoch-one:0", events: [] };
    });
    const result = await http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
    expect(result.status).toBe(200);
    expect(result.body).toBe('event: unavailable\ndata: {"reason":"stream_backpressure"}\n\n');
  });

  it("queues ordered events until drain without resending an accepted frame", async () => {
    await bootstrap();
    await pair();
    let response: ServerResponse | undefined;
    const original = ServerResponse.prototype.write;
    const frames: string[] = [];
    const spy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<typeof original>
    ) {
      if (String(args[0]).startsWith("id: ")) {
        frames.push(String(args[0]));
        response = this;
        return false;
      }
      return original.apply(this, args);
    });
    const stream = openStream();
    try {
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      pushEvent("text-delta", { text: "one", offset: 0 });
      expect(frames).toHaveLength(1);
      response!.emit("drain");
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      expect(frames[1]).toContain("epoch-one:1");
      expect(runtime).toHaveBeenCalledTimes(1);
      response!.emit("drain");
    } finally {
      stream.close();
      spy.mockRestore();
    }
  });

  it("marks replay ready at the last event delivered after backpressure", async () => {
    await bootstrap();
    await pair();
    const subscribe = hub.subscribe.bind(hub);
    vi.spyOn(hub, "subscribe").mockImplementationOnce(async (...args) => {
      const result = await subscribe(...args);
      return {
        ...result,
        cursor: "epoch-one:1",
        events: [
          {
            ...result.events[0],
            type: "state",
            seq: 1,
            cursor: "epoch-one:1",
            payload: { revision: 5 },
          },
        ],
      };
    });
    const responses: ServerResponse[] = [];
    const frames: string[] = [];
    const original = ServerResponse.prototype.write;
    vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<typeof original>
    ) {
      frames.push(String(args[0]));
      if (String(args[0]).startsWith("id: epoch-one:1\n")) {
        responses.push(this);
        return false;
      }
      return original.apply(this, args);
    });
    const stream = openStream(cookie, "s", "epoch-one:0");
    try {
      await vi.waitFor(() => expect(responses[0]?.listenerCount("drain")).toBe(1));
      pushEvent("state", { revision: 6 }, 2);
      responses[0].emit("drain");
      await vi.waitFor(() =>
        expect(frames.some((frame) => frame.includes("session-ready"))).toBe(true),
      );
      expect(frames.map((frame) => frame.split("\n")[0])).toEqual([
        "id: epoch-one:1",
        "id: epoch-one:2",
        "event: session-ready",
      ]);
      expect(frames[2]).toContain('"cursor":"epoch-one:2"');
      expect(hub.subscribe).toHaveBeenCalledWith("s", "epoch-one:0", expect.any(Function));
    } finally {
      stream.close();
    }
  });

  it("lets a read-only pairing read its todo archive and keeps its writes out of the runtime", async () => {
    await bootstrap();
    await pair();
    const todoCalls: Record<string, unknown>[] = [];
    runtime.mockImplementation(async (value) => {
      const input = value as Record<string, unknown>;
      if (input.operation === "catalog")
        return { workspaces: [{ id: "workspace", name: "Workspace", path: dir }], sessions: [] };
      if (input.operation === "user-todo") {
        todoCalls.push(input);
        return { entries: [] };
      }
      return {};
    });
    expect((await http("/api/web/v1/user-todo?workspaceId=workspace")).status).toBe(200);
    expect((await http("/api/web/v1/user-todo?workspaceId=other")).status).toBe(403);
    expect(
      (
        await http("/api/web/v1/user-todo", {
          method: "POST",
          body: { action: "close", id: randomUUID(), revision: 1, requestId: randomUUID() },
        })
      ).status,
    ).toBe(403);
    expect(todoCalls).toEqual([
      expect.objectContaining({ todoAction: "history", workspaces: ["workspace"] }),
    ]);
  });

  it("wakes global receipt reconciliation without disclosing the changed session", async () => {
    await bootstrap();
    await pair();
    const stream = openStream(cookie, "");
    try {
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
      const access = await service.localRequest("/access");
      runtime.mockImplementation(async (input) => {
        const params = input as { operation: string };
        if (params.operation === "catalog")
          return {
            workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
            sessions: [{ id: "private-session", workspace_id: "workspace", agent: "codex" }],
          };
        if (params.operation === "live")
          return { runtimeBootId: "r", revision: 4, sendEnabled: true, approvals: [] };
        return { accepted: true };
      });
      expect(
        await service.localRequest("/send", {
          sessionId: "private-session",
          text: "hello",
          requestId: "global-receipt",
          expectedRevision: 4,
          bootId: (access.body as { bootId: string }).bootId,
        }),
      ).toMatchObject({ status: 200 });
      await vi.waitFor(() =>
        expect(stream.chunks.join("")).toContain("event: control-changed\ndata: {}"),
      );
      expect(stream.chunks.join("")).not.toContain("private-session");
    } finally {
      stream.close();
    }
  });

  it.each(["resume", "revoke", "expire"])(
    "retains global catalog invalidations during backpressure and rechecks access on %s",
    async (action) => {
      await bootstrap();
      const deviceId = await pair();
      let response: ServerResponse | undefined;
      const frames: string[] = [];
      const original = ServerResponse.prototype.write;
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
        this: ServerResponse,
        ...args: Parameters<typeof original>
      ) {
        const frame = String(args[0]);
        frames.push(frame);
        const accepted = original.apply(this, args);
        if (frame.startsWith("event: control-changed")) {
          response = this;
          return false;
        }
        return accepted;
      });
      const stream = openStream(cookie, "");
      try {
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
        control.events.emit("changed", "private-session");
        await vi.waitFor(() => expect(response?.listenerCount("drain")).toBe(1));
        pushEvent("invalidate", { domains: ["catalog"] }, 1);
        pushEvent("invalidate", { domains: ["catalog"] }, 2);
        const catalogFrames = () =>
          frames.filter((frame) => frame.startsWith("event: catalog-invalidated"));
        expect(catalogFrames()).toHaveLength(0);
        if (action === "revoke") await service.request({ operation: "revoke", id: deviceId });
        else if (action === "expire")
          vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
        response!.emit("drain");
        if (action === "resume") {
          await vi.waitFor(() => expect(catalogFrames()).toHaveLength(1));
          expect(response!.writableEnded).toBe(false);
          pushEvent("invalidate", { domains: ["catalog"] }, 3);
          await vi.waitFor(() => expect(catalogFrames()).toHaveLength(2));
        } else {
          await vi.waitFor(() => expect(response!.writableEnded).toBe(true));
          expect(catalogFrames()).toHaveLength(0);
          await vi.waitFor(() => expect(subscriptions.size).toBe(0));
        }
        expect(stream.chunks.join("")).not.toContain("private-session");
      } finally {
        stream.close();
      }
    },
  );

  it("retains distinct changed fields of the same row until catalog SSE flushes", () => {
    const changes = new CatalogChanges();
    const row = { sessionId: "s", workspaceId: "w", auxiliary: false };
    const updatedAt = "2026-11-26T17:00:00.000Z";
    changes.add({ catalogPatch: { updates: [{ ...row, updatedAt }] } });
    changes.add({ catalogPatch: { updates: [{ ...row, continuation: null }] } });
    expect(changes.take()).toEqual({ updates: [{ ...row, updatedAt, continuation: null }] });
    expect(changes.pending).toBe(false);
    changes.add({ catalogPatch: { updates: [{ ...row, updatedAt }] } });
    changes.add();
    changes.add({ catalogPatch: { updates: [{ ...row, continuation: null }] } });
    expect(changes.pending).toBe(true);
    expect(changes.take()).toBeUndefined();
  });

  it("pushes catalog changes only for authorized directory rows and keeps legacy invalidation", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["allowed"],
    });
    await bootstrap();
    await pair();
    runtime.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation !== "catalog") return {};
      return {
        workspaces: [
          { id: "allowed", name: "Allowed", path: join(dir, "allowed") },
          { id: "private", name: "Private", path: join(dir, "private") },
        ],
      };
    });
    const modern = openStream(cookie, "", undefined, false, true);
    const plain = openStream(cookie, "");
    try {
      await Promise.all([modern.nextFrame("session-ready"), plain.nextFrame("session-ready")]);
      const visible = {
        sessionId: "visible-worker",
        workspaceId: "allowed",
        auxiliary: false,
        continuation: { status: "running" },
      };
      const changes = Promise.all([
        modern.nextFrame("catalog-invalidated"),
        plain.nextFrame("catalog-invalidated"),
      ]);
      pushEvent("invalidate", {
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            visible,
            { ...visible, sessionId: "private-worker", workspaceId: "private" },
            { ...visible, sessionId: "auxiliary-worker", auxiliary: true },
          ],
        },
      });
      expect(await changes).toEqual([{ catalogPatch: { updates: [visible] } }, {}]);
      const fullInvalidation = modern.nextFrame("catalog-invalidated");
      pushEvent("invalidate", { domains: ["catalog"] }, 2);
      expect(await fullInvalidation).toEqual({});
    } finally {
      modern.close();
      plain.close();
    }
  });

  it("negotiates catalog membership changes and scopes full rows before emitting them", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["allowed"],
    });
    await bootstrap();
    await pair();
    runtime.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation !== "catalog") return {};
      return {
        workspaces: [
          { id: "allowed", name: "Allowed", path: join(dir, "allowed") },
          { id: "private", name: "Private", path: join(dir, "private") },
        ],
      };
    });
    const modern = openStream(cookie, "", undefined, false, 2);
    const old = openStream(cookie, "", undefined, false, true);
    const upsert = (sessionId: string, workspaceId: string, auxiliary = false) => ({
      sessionId,
      workspaceId,
      auxiliary,
      row: {
        id: sessionId,
        workspace_id: workspaceId,
        agent: "claude-code",
        title: sessionId,
        origin: auxiliary ? "auxiliary" : "interactive",
        availability: "readable",
        archived: false,
        sidechain: false,
        readState: { status: "read", version: "must-not-leak" },
      },
    });
    try {
      await Promise.all([modern.nextFrame("session-ready"), old.nextFrame("session-ready")]);
      const visible = upsert("visible", "allowed");
      const removed = {
        sessionId: "removed",
        workspaceId: "allowed",
        auxiliary: false,
        removed: true,
      };
      const changes = Promise.all([
        modern.nextFrame("catalog-invalidated"),
        old.nextFrame("catalog-invalidated"),
      ]);
      pushEvent("invalidate", {
        domains: ["catalog"],
        catalogPatch: {
          updates: [
            visible,
            upsert("restricted-title", "private"),
            upsert("auxiliary-title", "allowed", true),
            removed,
          ],
        },
      });
      const [modernFrame, oldFrame] = await changes;
      expect(oldFrame).toEqual({});
      const { updates } = (modernFrame as { catalogPatch: { updates: unknown[] } }).catalogPatch;
      expect(updates).toMatchObject([
        { sessionId: "visible", row: { title: "visible", projectAgent: { lead: true } } },
        removed,
      ]);
      expect(updates[0]).not.toHaveProperty("row.readState");
      expect(modern.chunks.join("")).not.toMatch(/restricted-title|auxiliary-title|must-not-leak/);
    } finally {
      modern.close();
      old.close();
    }
  });

  describe("task summary stream", () => {
    const workspaceRows = () => [
      { id: "allowed", name: "Allowed", path: join(dir, "allowed") },
      { id: "private", name: "Private", path: join(dir, "private") },
    ];
    const session = (id: string, workspace_id: string, status = "running") => ({
      id,
      workspace_id,
      agent: "codex",
      title: id,
      availability: "readable",
      continuation: { status },
    });
    const readFrames = (stream: ReturnType<typeof openStream>) =>
      stream.chunks
        .join("")
        .split("\n\n")
        .slice(0, -1)
        .flatMap((frame) => {
          const [event, data] = frame.split("\n");
          if (event !== "event: session-ready" && event !== "event: catalog-invalidated") return [];
          return [
            {
              event,
              data: JSON.parse(data.slice("data: ".length)) as {
                cursor?: string;
                taskSummary?: { version: string };
                taskSummaryVersion?: string;
              },
            },
          ];
        });
    const taskSnapshot = (value: { version: string; [key: string]: unknown }) => ({
      ...projectTaskSummary({ sessions: [] }, [], false, "")!,
      ...value,
    });
    const taskProjection = (value: ConversationTaskSummary) => () => value;
    let deviceId: string;

    beforeEach(async () => {
      await service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: "",
        experimentalEnabled: true,
        allowedWorkspaceIds: ["allowed"],
      });
      await bootstrap();
      deviceId = await pair();
    });

    it("pushes a scoped snapshot on opt-in, version changes and reconnect", async () => {
      owner = "owner-first";
      let status = "running";
      let secret = "private-first";
      runtime.mockImplementation(async (input) => {
        const params = input as { operation: string; readerScope?: string };
        if (params.operation !== "catalog") return {};
        return {
          complete: true,
          indexEnabled: true,
          workspaces: workspaceRows(),
          taskSummarySourceCoverage: {
            indexEnabled: true,
            managedComplete: true,
            sources: [
              { workspaceId: "allowed", agent: "codex", complete: true },
              { workspaceId: "private", agent: "codex", complete: false },
            ],
          },
          sessions: [
            session(
              params.readerScope === "account:owner-first" ? "first-task" : "second-task",
              "allowed",
              status,
            ),
            session(secret, "private"),
          ],
        };
      });
      const legacy = openStream(cookie, "");
      const stream = openStream(cookie, "", undefined, true);
      let reconnect: ReturnType<typeof openStream> | undefined;
      try {
        const access = await http("/api/web/v1/access");
        expect(access.json()).toMatchObject({ status: "approved", taskSummaryVersion: 1 });
        const plain = await http("/api/web/v1/catalog");
        expect(plain.status).toBe(200);
        expect(plain.json()).not.toHaveProperty("taskSummary");
        expect(plain.json()).not.toHaveProperty("taskSummarySourceCoverage");
        await vi.waitFor(() =>
          expect(readFrames(legacy)[0]?.data).toEqual({ cursor: "epoch-one:0" }),
        );
        await vi.waitFor(() => expect(readFrames(stream)[0]?.data.taskSummary).toBeDefined());
        const first = readFrames(stream)[0].data.taskSummary!;
        expect(first.version).toEqual(expect.any(String));
        expect(JSON.stringify(first)).toContain("first-task");
        expect(JSON.stringify(first)).not.toContain("private-first");
        const snapshot = await http("/api/web/v1/catalog?taskSummary=1");
        expect(snapshot.status).toBe(200);
        expect(snapshot.json()).toEqual({ taskSummary: first });
        expect(snapshot.body).not.toContain("private");

        secret = "private-second";
        pushEvent("invalidate", { domains: ["catalog"] }, 1);
        await vi.waitFor(() => expect(readFrames(stream)[1]?.data).toEqual({}));
        await vi.waitFor(() => expect(readFrames(legacy)[1]?.data).toEqual({}));

        status = "awaiting-approval";
        pushEvent("invalidate", { domains: ["catalog"] }, 2);
        await vi.waitFor(() => expect(readFrames(stream)[2]?.data.taskSummary).toBeDefined());
        const second = readFrames(stream)[2].data.taskSummary!;
        expect(second.version).not.toBe(first.version);
        expect(JSON.stringify(second)).toContain("first-task");
        expect(stream.chunks.join("")).not.toContain("private-second");

        stream.close();
        owner = "owner-second";
        reconnect = openStream(cookie, "", "epoch-one:0", true);
        await vi.waitFor(() => expect(readFrames(reconnect!)[0]?.data.taskSummary).toBeDefined());
        const resumed = readFrames(reconnect)[0].data.taskSummary!;
        expect(resumed.version).not.toBe(second.version);
        expect(JSON.stringify(resumed)).toContain("second-task");
        expect(reconnect.chunks.join("")).not.toContain("first-task");
      } finally {
        reconnect?.close();
        stream.close();
        legacy.close();
      }
    });

    it("sends the ready snapshot before changes queued while it is being read or drained", async () => {
      const before = taskSnapshot({ version: "before" });
      const after = taskSnapshot({ version: "after" });
      let finish: ((value: ReturnType<typeof taskProjection>) => void) | undefined;
      vi.spyOn(service, "taskSummary")
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
        .mockResolvedValue(taskProjection(after));
      let response: ServerResponse | undefined;
      const original = ServerResponse.prototype.write;
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
        this: ServerResponse,
        ...args: Parameters<typeof original>
      ) {
        const accepted = original.apply(this, args);
        if (String(args[0]).startsWith("event: session-ready\n")) {
          response = this;
          return false;
        }
        return accepted;
      });
      const stream = openStream(cookie, "", undefined, true);
      try {
        await vi.waitFor(() => expect(finish).toBeDefined());
        pushEvent("invalidate", { domains: ["catalog"] }, 1);
        finish!(taskProjection(before));
        await vi.waitFor(() => expect(response?.listenerCount("drain")).toBe(1));
        pushEvent("invalidate", { domains: ["catalog"] }, 2);
        pushEvent("invalidate", { domains: ["catalog"] }, 3);
        response!.emit("drain");
        await vi.waitFor(() =>
          expect(readFrames(stream)).toEqual([
            {
              event: "event: session-ready",
              data: { cursor: "epoch-one:0", taskSummary: before },
            },
            {
              event: "event: catalog-invalidated",
              data: { taskSummary: after },
            },
          ]),
        );
      } finally {
        finish?.(taskProjection(before));
        stream.close();
      }
    });

    it.each(["revoke", "change owner"])("discards a snapshot in flight on %s", async (change) => {
      owner = "owner-first";
      const snapshot = taskSnapshot({ version: "first-owner-only" });
      let finish: ((value: ReturnType<typeof taskProjection>) => void) | undefined;
      vi.spyOn(service, "taskSummary").mockImplementationOnce(
        () => new Promise((resolve) => (finish = resolve)),
      );
      const stream = openStream(cookie, "", undefined, true);
      try {
        await vi.waitFor(() => expect(finish).toBeDefined());
        if (change === "revoke") await service.request({ operation: "revoke", id: deviceId });
        else owner = "owner-second";
        finish!(taskProjection(snapshot));
        await vi.waitFor(() =>
          expect(stream.chunks.join("")).toContain(
            change === "revoke" ? "event: access-ended" : "event: unavailable",
          ),
        );
        expect(readFrames(stream)).toHaveLength(0);
        expect(stream.chunks.join("")).not.toContain("first-owner-only");
      } finally {
        finish?.(taskProjection(snapshot));
        stream.close();
      }
    });

    it("keeps oversize snapshots within the SSE limit and provides the catalog version", async () => {
      const taskSummary = taskSnapshot({ version: "oversize", summary: "中".repeat(1_400_000) });
      vi.spyOn(service, "taskSummary").mockResolvedValue(taskProjection(taskSummary));
      const stream = openStream(cookie, "", undefined, true);
      try {
        await vi.waitFor(() =>
          expect(readFrames(stream)[0]?.data).toEqual({
            cursor: "epoch-one:0",
            taskSummaryVersion: "oversize",
          }),
        );
        const snapshot = await http("/api/web/v1/catalog?taskSummary=1");
        expect(snapshot.status).toBe(200);
        expect(snapshot.json()).toEqual({ taskSummary });
        pushEvent("invalidate", { domains: ["catalog"] }, 1);
        await vi.waitFor(() => expect(readFrames(stream)[1]?.data).toEqual({}));
      } finally {
        stream.close();
      }
    });

    it("publishes fresh task summaries without waiting for write admission", async () => {
      let status = "running";
      runtime.mockImplementation(async (input) =>
        (input as { operation: string }).operation === "catalog"
          ? { workspaces: workspaceRows(), sessions: [session("task", "allowed", status)] }
          : {},
      );
      control.admission = true;
      const stream = openStream(cookie, "", undefined, true);
      try {
        await vi.waitFor(() =>
          expect(readFrames(stream)[0]?.data.taskSummary).toMatchObject({
            groups: { running: { count: 1 } },
          }),
        );
        const first = readFrames(stream)[0]!.data.taskSummary!;
        status = "waiting-input";
        pushEvent("invalidate", { domains: ["catalog"] }, 1);
        control.events.emit("changed", "task");
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: control-changed"));
        await vi.waitFor(() =>
          expect(readFrames(stream)[1]?.data.taskSummary).toMatchObject({
            groups: {
              pendingAnswer: { count: 1 },
              pendingApproval: { count: 0 },
              running: { count: 0 },
            },
          }),
        );
        expect(readFrames(stream)[1].data.taskSummary!.version).not.toBe(first.version);
        expect(readFrames(stream)).toHaveLength(2);
        expect(stream.chunks.join("")).not.toContain("event: unavailable");
        expect(control.admission).toBe(true);
      } finally {
        control.admission = false;
        stream.close();
      }
    });

    it("closes on a failed projection so reconnect can install the missing snapshot", async () => {
      const read = vi.spyOn(service, "taskSummary");
      read
        .mockResolvedValueOnce(taskProjection(taskSnapshot({ version: "first" })))
        .mockRejectedValueOnce(new Error("catalog-stale"))
        .mockResolvedValue(taskProjection(taskSnapshot({ version: "current" })));
      const stream = openStream(cookie, "", undefined, true);
      let reconnect: ReturnType<typeof openStream> | undefined;
      try {
        await vi.waitFor(() =>
          expect(readFrames(stream)[0]?.data.taskSummary?.version).toBe("first"),
        );
        pushEvent("invalidate", { domains: ["catalog"] });
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: unavailable"));
        expect(readFrames(stream)).toHaveLength(1);
        reconnect = openStream(cookie, "", "epoch-one:0", true);
        await vi.waitFor(() =>
          expect(readFrames(reconnect!)[0]?.data.taskSummary?.version).toBe("current"),
        );
      } finally {
        reconnect?.close();
        stream.close();
      }
    });
  });

  it("independently rechecks revocation while subscribers initialize", async () => {
    await bootstrap();
    const readOnlyId = await pair();
    const firstCookie = cookie;
    cookie = "";
    await bootstrap();
    await pair(true);
    const finishes: Array<(value: unknown) => void> = [];
    runtime.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishes.push(resolve);
        }),
    );
    const first = openStream(firstCookie);
    const second = openStream();
    try {
      await vi.waitFor(() => expect(finishes).toHaveLength(2));
      await service.request({ operation: "revoke", id: readOnlyId });
      finishes.forEach((finish) => finish({ revision: 8, events: [] }));
      await vi.waitFor(() => expect(second.chunks.join("")).toContain("event: session-event"));
      expect(first.chunks.join("")).toContain("event: access-ended");
      expect(first.chunks.join("")).not.toContain("event: session-event");
    } finally {
      finishes.forEach((finish) => finish({}));
      first.close();
      second.close();
    }
  });

  it("lets paired clients reconnect both streams after the runtime is replaced", async () => {
    await bootstrap();
    const device = await pair();
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      streams.push(await openReadyStream(cookie, ""));
      streams.push(await openReadyStream());
      service.runtimeUnavailable();
      for (const stream of streams) {
        await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: unavailable"));
        expect(stream.chunks.join("")).not.toContain("event: access-ended");
      }

      const access = await http("/api/web/v1/access");
      expect(access.json()).toMatchObject({ status: "approved", device: { id: device } });
      expect(access.json().bootId).not.toBe(bootId);
      runtime.mockResolvedValue({ runtimeBootId: "runtime-two", revision: 5 });
      streams.push(await openReadyStream(cookie, ""));
      const detail = await openReadyStream();
      streams.push(detail);
      expect(streamEvents(detail.chunks)[0].payload.live).toMatchObject({
        runtimeBootId: "runtime-two",
        revision: 5,
      });
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("replaces a device's half-open detail stream when the same session reconnects", async () => {
    await bootstrap();
    await pair();
    const registry = (service as unknown as { streams: Map<unknown, unknown> }).streams;
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      // After a network change the oldest connection can stay half-open while the
      // same device reconnects; the reconnect must not wait for that slot.
      streams.push(await openReadyStream());
      streams.push(await openReadyStream(cookie, ""));
      streams.push(await openReadyStream());
      const [stale, catalog, replacement] = streams;
      await vi.waitFor(() => expect(stale.chunks.join("")).toContain("event: unavailable"));
      expect(catalog.chunks.join("")).not.toContain("event: unavailable");
      expect(replacement.chunks.join("")).not.toContain("event: unavailable");
      expect(registry.size).toBe(2);
      await vi.waitFor(() => expect(subscriptions.size).toBe(2));
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("keeps catalog streams for idle tabs on the same credential", async () => {
    await bootstrap();
    await pair();
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      streams.push(await openReadyStream(cookie, ""));
      streams.push(await openReadyStream(cookie, ""));
      expect(subscriptions.size).toBe(2);
      for (const stream of streams)
        expect(stream.chunks.join("")).not.toContain("event: unavailable");
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("keeps the catalog and three detail sessions live and only evicts the oldest detail", async () => {
    await bootstrap();
    await pair();
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      for (const id of ["", "a", "b", "c"]) streams.push(await openReadyStream(cookie, id));
      const [catalog, a] = streams;
      expect(subscriptions.size).toBe(4);
      for (const stream of streams)
        expect(stream.chunks.join("")).not.toContain("event: unavailable");

      // The original A subscriber still receives updates after visiting B and C.
      const baseline = streamEvents(a.chunks)[0];
      hub.notification("sessions.event", {
        ...baseline,
        type: "state",
        seq: 1,
        cursor: "epoch-one:1",
        payload: { revision: 5 },
      });
      await vi.waitFor(() => expect(streamEvents(a.chunks).at(-1)).toMatchObject({ seq: 1 }));

      streams.push(await openReadyStream(cookie, "d"));
      await vi.waitFor(() => expect(a.chunks.join("")).toContain("event: unavailable"));
      await vi.waitFor(() => expect(subscriptions.size).toBe(4));
      for (const stream of [catalog, ...streams.slice(2)])
        expect(stream.chunks.join("")).not.toContain("event: unavailable");
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("reports a paired device online while it follows a stream or just made a request", async () => {
    await bootstrap();
    await pair();
    const online = async () => (await service.request({ operation: "status" })).devices[0].online;
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      await http("/api/web/v1/access");
      expect(await online()).toBe(true);
      // A minute after its last request, a device without a stream is offline.
      clock.mockReturnValue(start + 61_000);
      expect(await online()).toBe(false);
      const stream = await openReadyStream();
      // Over a minute after the stream's own request, the open stream alone keeps it online.
      clock.mockReturnValue(start + 150_000);
      expect(await online()).toBe(true);
      stream.close();
      await vi.waitFor(async () => expect(await online()).toBe(false));
    } finally {
      clock.mockRestore();
    }
  });

  it("only replaces streams owned by the reconnecting device", async () => {
    await bootstrap();
    await pair();
    const otherCookie = cookie;
    cookie = "";
    await bootstrap();
    await pair();
    const registry = (service as unknown as { streams: Map<unknown, unknown> }).streams;
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      // The other device holds the oldest streams in the table, yet stays untouched.
      streams.push(await openReadyStream(otherCookie));
      streams.push(await openReadyStream(otherCookie, ""));
      streams.push(await openReadyStream());
      streams.push(await openReadyStream(cookie, ""));
      streams.push(await openReadyStream());
      await vi.waitFor(() =>
        expect(streams[2].chunks.join("")).toContain(
          'event: unavailable\ndata: {"reason":"stream_unavailable"}\n\n',
        ),
      );
      for (const stream of [streams[0], streams[1], streams[3], streams[4]])
        expect(stream.chunks.join("")).not.toContain("event: unavailable");
      expect(registry.size).toBe(4);
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("names the stream limit when a device evicts a different detail subscription", async () => {
    await bootstrap();
    await pair();
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      for (const sessionId of ["a", "b", "c", "d"])
        streams.push(await openReadyStream(cookie, sessionId));
      await vi.waitFor(() =>
        expect(streams[0].chunks.join("")).toContain(
          'event: unavailable\ndata: {"reason":"stream_limit"}\n\n',
        ),
      );
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("asks clients to retry when the stream table is full, without evicting other devices", async () => {
    // Every stream listens for hub unavailability; sixteen exceed EventEmitter's warning threshold.
    hub.setMaxListeners(32);
    const devices: string[] = [];
    for (let index = 0; index < 8; index++) {
      cookie = "";
      await bootstrap();
      await pair();
      devices.push(cookie);
    }
    const registry = (service as unknown as { streams: Map<unknown, unknown> }).streams;
    const streams: ReturnType<typeof openStream>[] = [];
    try {
      for (const device of devices) {
        streams.push(await openReadyStream(device));
        streams.push(await openReadyStream(device, ""));
      }
      expect(registry.size).toBe(16);
      cookie = "";
      await bootstrap();
      await pair();
      const rejected = await http("/api/web/v1/stream?protocolVersion=2&sessionId=s");
      expect(rejected.status).toBe(429);
      expect(rejected.headers["retry-after"]).toBe("3");
      expect(rejected.json()).toMatchObject({ error: "stream_limit" });
      expect(registry.size).toBe(16);
      // Replacing an existing session needs no new slot in a full table.
      streams.push(await openReadyStream(devices[0]));
      await vi.waitFor(() => expect(streams[0].chunks.join("")).toContain("event: unavailable"));
      for (const stream of streams.slice(1))
        expect(stream.chunks.join("")).not.toContain("event: unavailable");
      expect(registry.size).toBe(16);
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("refuses old controls before dispatch but retains history access", async () => {
    await bootstrap();
    await pair(true);
    const response = await http("/api/web/v1/send", {
      method: "POST",
      headers: { "X-AgentKib-Protocol": "1" },
      body: { sessionId: "s", text: "hello", requestId: "old", bootId, expectedRevision: 4 },
    });
    expect(response.status).toBe(409);
    expect(response.json()).toMatchObject({
      error: "incompatible_protocol",
      controlOutcome: "not-dispatched",
    });
    expect(runtime).not.toHaveBeenCalled();
    expect((await http("/api/web/v1/events?sessionId=s")).status).toBe(200);
  });

  it("omits unproven dispatch peer links in history, snapshots, and item updates", async () => {
    await bootstrap();
    await pair(false, false);
    const peer = { label: "Worker", role: "Review", sessionId: "other", messageId: "prompt" };
    const worker_dispatch = {
      dispatchId: randomUUID(),
      direction: "sent",
      source: "worker-send",
      status: "queued",
      peer,
    };
    const row = { id: "dispatch", kind: "tool-summary", worker_dispatch };
    const expected = {
      ...row,
      worker_dispatch: {
        ...worker_dispatch,
        peer: {
          label: peer.label,
          role: peer.role,
        },
      },
    };
    runtime.mockImplementation(async (params) =>
      (params as { operation: string }).operation === "events"
        ? { events: [row], next_cursor: null }
        : { runtimeBootId: "runtime-one", revision: 4, sendEnabled: true },
    );
    const history = await http("/api/web/v1/events?sessionId=s");
    expect(history.status).toBe(200);
    expect(history.json().events).toEqual([expected]);

    const stream = openStream();
    try {
      await stream.nextFrame("session-ready");
      const snapshot = stream.nextFrame("session-event");
      pushEvent("snapshot", { live: {}, items: [row] }, 1);
      expect(await snapshot).toMatchObject({ payload: { items: [expected] } });
      expect(stream.chunks.join("")).not.toContain("prompt");
      const upsert = stream.nextFrame("session-event");
      pushEvent("item-upsert", row, 2);
      expect(await upsert).toMatchObject({ payload: expected });
      expect(stream.chunks.join("")).not.toContain('"sessionId":"other"');
    } finally {
      stream.close();
    }
  });

  it("sends Claude updates only to clients that opt in to history and stream summaries", async () => {
    await bootstrap();
    await pair(true, true);
    const summary = {
      id: "visible-summary",
      kind: "agent-message",
      message_phase: "commentary",
      claude_update_summary: true,
      content: "A visible update",
    };
    const reply = { id: "reply", kind: "agent-message", content: "A reply" };
    const page = { events: [summary, reply], next_cursor: "older", warnings: [] };
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "events") return page;
      return { runtimeBootId: "runtime-one", revision: 4, sendEnabled: true };
    });
    const historyUrl = "/api/web/v1/events?sessionId=s";
    const plainPage = await http(historyUrl);
    const modernPage = await http(historyUrl + "&claudeUpdates=1");
    expect(plainPage.status).toBe(200);
    expect(modernPage.status).toBe(200);
    expect(plainPage.json()).toEqual({ ...page, events: [reply] });
    expect(modernPage.json()).toEqual(page);
    const withoutCapability = openStream();
    const modern = openStream(cookie, "s", undefined, false, false, true);
    try {
      await Promise.all([
        withoutCapability.nextFrame("session-ready"),
        modern.nextFrame("session-ready"),
      ]);
      const snapshots = [
        withoutCapability.nextFrame("session-event"),
        modern.nextFrame("session-event"),
      ];
      pushEvent("snapshot", { live: {}, items: page.events }, 1);
      const [oldSnapshot, newSnapshot] = await Promise.all(snapshots);
      expect(oldSnapshot).toMatchObject({ type: "snapshot", payload: { items: [reply] } });
      expect(newSnapshot).toMatchObject({ type: "snapshot", payload: { items: page.events } });
      const deltas = [
        withoutCapability.nextFrame("session-event"),
        modern.nextFrame("session-event"),
      ];
      pushEvent("item-upsert", summary, 2);
      const [oldDelta, newDelta] = await Promise.all(deltas);
      expect(oldDelta).toMatchObject({
        cursor: "epoch-one:2",
        seq: 2,
        type: "invalidate",
        payload: { domains: [] },
      });
      expect(newDelta).toMatchObject({
        cursor: "epoch-one:2",
        type: "item-upsert",
        payload: summary,
      });
    } finally {
      withoutCapability.close();
      modern.close();
    }
  });

  it("shares desktop commands and native state with Remote without refreshing history", async () => {
    await bootstrap();
    await pair(true, true);
    const live = {
      sessionId: "s",
      workspaceId: "workspace",
      executionMode: "codex-managed",
      runtimeBootId: "runtime-one",
      revision: 4,
      status: "idle",
      sendEnabled: true,
      approvals: [],
      questions: [],
    };
    runtime.mockImplementation(async (params) => {
      const input = params as { operation: string };
      if (input.operation === "catalog")
        return {
          workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
          sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }],
        };
      if (input.operation === "send") {
        pushEvent("state", { status: "running", revision: 5, sendEnabled: false, turnId: "turn" });
        return { accepted: true };
      }
      return live;
    });
    const localEvents: unknown[] = [];
    const local = await service.localSubscribe("s", undefined, (event) => localEvents.push(event));
    const remote = openStream();
    try {
      await vi.waitFor(() => expect(remote.chunks.join("")).toContain('"type":"snapshot"'));
      expect(
        await service.localRequest("send", {
          sessionId: "s",
          text: "hello",
          requestId: "desktop-send",
          expectedRevision: 4,
          bootId,
        }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      await vi.waitFor(() => expect(remote.chunks.join("")).toContain('"status":"running"'));
      expect(localEvents).toContainEqual(
        expect.objectContaining({
          type: "state",
          payload: expect.objectContaining({ status: "running" }),
        }),
      );
      await vi.waitFor(() => expect(remote.chunks.join("")).toContain("event: control-changed"));
      pushEvent("text-delta", { itemId: "reply", turnId: "turn", text: "native", offset: 0 }, 2);
      await vi.waitFor(() => expect(remote.chunks.join("")).toContain('"text":"native"'));
      expect(
        runtime.mock.calls.some(
          ([input]) => (input as { operation: string }).operation === "events",
        ),
      ).toBe(false);
    } finally {
      remote.close();
      await hub.unsubscribe(local.subscriptionId);
    }
  });

  it("opens a full-access native observation while another command is pending", async () => {
    await bootstrap();
    const code = (await service.request({ operation: "generate-code" })).code!.value;
    expect(
      (await http("/api/web/v1/pair", { method: "POST", body: { code, name: "Phone" } })).status,
    ).toBe(200);
    let settle!: (value: unknown) => void;
    runtime.mockImplementation(async (params) => {
      const input = params as { operation: string };
      if (input.operation === "catalog")
        return {
          workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
          sessions: [{ id: "s", workspace_id: "workspace", agent: "codex" }],
        };
      if (input.operation === "send")
        return new Promise((resolve) => {
          settle = resolve;
        });
      return {
        sessionId: "s",
        workspaceId: "workspace",
        executionMode: "codex-managed",
        runtimeBootId: "r",
        revision: 4,
        status: "idle",
        sendEnabled: true,
        approvals: [],
        questions: [],
      };
    });
    const control = service.localRequest("send", {
      sessionId: "s",
      text: "hello",
      requestId: "desktop-send",
      expectedRevision: 4,
      bootId,
    });
    await vi.waitFor(() => expect(settle).toBeTypeOf("function"));
    const stream = openStream();
    try {
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("event: session-ready"));
      pushEvent("text-delta", { itemId: "reply", text: "while pending", offset: 0 });
      await vi.waitFor(() => expect(stream.chunks.join("")).toContain("while pending"));
    } finally {
      stream.close();
      settle({ accepted: true });
      await control;
    }
  });

  it("keeps SSE connected across reserved preflight and mutation, while revocation still closes it", async () => {
    await bootstrap();
    const id = await pair(true);
    const chunks: string[] = [];
    let streamRequest: ReturnType<typeof request> | undefined;
    const ended = new Promise<void>((resolve, reject) => {
      streamRequest = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/web/v1/stream?sessionId=s&protocolVersion=2",
          headers: { Cookie: cookie },
        },
        (res) => {
          res.on("data", (chunk) => chunks.push(String(chunk)));
          res.on("end", resolve);
        },
      );
      streamRequest.on("error", reject);
      streamRequest.end();
    });
    let preflight!: (value: unknown) => void;
    let mutation!: (value: unknown) => void;
    try {
      await vi.waitFor(() => expect(chunks.join("")).toContain("event: session-event"));
      runtime.mockImplementation(
        async (params) =>
          new Promise((resolve) => {
            if ((params as { operation: string }).operation === "send") mutation = resolve;
            else preflight = resolve;
          }),
      );
      const control = http("/api/web/v1/send", {
        method: "POST",
        body: { sessionId: "s", text: "x", requestId: "reserved", bootId, expectedRevision: 4 },
      });
      await vi.waitFor(() => expect(preflight).toBeTypeOf("function"));
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(chunks.join("")).not.toContain("event: unavailable");
      expect(runtime).toHaveBeenCalledTimes(2);
      preflight({ runtimeBootId: "r", revision: 4, sendEnabled: true });
      await vi.waitFor(() => expect(mutation).toBeTypeOf("function"));
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(chunks.join("")).not.toContain("event: unavailable");
      expect(runtime).toHaveBeenCalledTimes(3);
      await service.request({ operation: "revoke", id });
      await ended;
      expect(chunks.join("")).toContain("event: access-ended");
      mutation({ accepted: true });
      expect((await control).json()).toMatchObject({
        error: "access_ended",
        controlOutcome: "unknown",
      });
    } finally {
      preflight?.({ runtimeBootId: "r", revision: 4, sendEnabled: true });
      mutation?.({ accepted: true });
      streamRequest?.destroy();
    }
  }, 10_000);
  it("rejects concurrent control and withholds results after authorization is revoked", async () => {
    await bootstrap();
    const id = await pair(true);
    let finish!: (value: unknown) => void;
    runtime.mockImplementation(async (p) =>
      (p as { operation: string }).operation === "send"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : { runtimeBootId: "runtime-one", revision: 4, sendEnabled: true },
    );
    const body = {
      sessionId: "session",
      text: "hello",
      requestId: "one",
      bootId,
      expectedRevision: 4,
    };
    const first = http("/api/web/v1/send", { method: "POST", body });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: { ...body, requestId: "two" } }))
        .status,
    ).toBe(409);
    await service.request({ operation: "revoke", id });
    finish({ ok: true });
    expect((await first).status).toBe(401);
  });
  it("blocks traversal and escaping symlinks and serves local assets without a dev server", async () => {
    expect((await http("/")).body).toContain("local web");
    expect((await http("/%2e%2e/secrets")).status).toBe(403);
    await symlink(join(dir, ".."), join(dir, "escape"));
    expect((await http(`/escape/${dir.split("/").at(-1)}/index.html`)).status).toBe(200);
    await symlink("/etc/hosts", join(dir, "outside"));
    expect((await http("/outside")).status).toBe(403);
  });
  it("rejects directories and oversized assets before reading them into memory", async () => {
    await mkdir(join(dir, "assets"));
    expect((await http("/assets")).status).toBe(404);
    const large = join(dir, "large.js");
    await writeFile(large, "");
    await truncate(large, 16 * 1024 * 1024 + 1);
    // 稀疏文件：大小超限但不占用磁盘，服务端应只看元数据就拒绝。
    expect((await http("/large.js")).status).toBe(413);
  });
  it("uses configured external HTTPS origin, never trusts forwarded headers", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "https://web.example",
      experimentalEnabled: false,
    });
    const result = await http("/api/web/v1/access", { headers: { Host: "web.example" } });
    expect(result.headers["set-cookie"]![0]).toContain("; Secure");
    expect(
      (await http("/", { headers: { Host: "evil.example", "X-Forwarded-Host": "web.example" } }))
        .status,
    ).toBe(403);
  });
  it("allows a paired browser to reconnect after the desktop exits with a new control boot", async () => {
    await bootstrap();
    const device = await pair(true);
    const oldBoot = bootId;
    const before = readGrantEpochs(service, cookie);
    const schedule = invalidatingSchedule();
    const stream = await openReadyStream();
    try {
      await service.dispose();
      await stream.ended;
      const after = readGrantEpochs(service, cookie);
      expect(after[0]).not.toBe(before[0]);
      expect(schedule).toHaveBeenCalledExactlyOnceWith(device, "application-quit");
      expect(stream.chunks.join("")).toContain("event: unavailable");
      expect(stream.chunks.join("")).not.toContain("event: access-ended");
    } finally {
      stream.close();
    }
    runtime.mockClear();
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      ...indexedRuntime,
      verifiedExperimental: true,
    });
    await service.initialize();
    const access = await http("/api/web/v1/access");
    expect(access.json()).toMatchObject({ status: "approved", device: { id: device } });
    expect(access.json().bootId).not.toBe(oldBoot);
    csrf = access.json().csrfToken;
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: {
            sessionId: "s",
            text: "x",
            requestId: "old",
            bootId: oldBoot,
            expectedRevision: 4,
          },
        })
      ).status,
    ).toBe(409);
    expect(runtime).not.toHaveBeenCalled();
    runtime.mockResolvedValue({ runtimeBootId: "runtime-two", revision: 5 });
    const live = await http("/api/web/v1/live?sessionId=s");
    expect(live.status).toBe(200);
    expect(live.json()).toMatchObject({ runtimeBootId: "runtime-two", revision: 5 });
  });
  describe("access while the replacement runtime is starting", () => {
    let handshakeComplete: boolean;
    let deviceId: string;
    const workspaces = () => [{ id: "workspace", name: "Workspace", path: dir }];
    const workspaceRequest = vi.fn(async () => {
      if (!handshakeComplete)
        throw new RuntimeUnavailableError(new Error(REMOTE_ERROR_CODES.runtimeUnavailable));
      return workspaces();
    });

    beforeEach(async () => {
      await bootstrap();
      deviceId = await pair(true);
      await service.dispose();
      handshakeComplete = false;
      workspaceRequest.mockReset();
      service = new WebAccessService({
        dataDir: dir,
        staticDir: dir,
        ...indexedRuntime,
        verifiedExperimental: true,
        historyRequest: async () => ({}),
        workspaceRequest,
      });
      await service.initialize();
    });

    it("tells a persisted pairing to retry until the runtime handshake completes", async () => {
      const before = await http("/api/web/v1/access");
      expect(before.status).toBe(503);
      expect(before.json()).toEqual({ error: REMOTE_ERROR_CODES.runtimeUnavailable });
      expect(before.headers["retry-after"]).toBe("1");

      handshakeComplete = true;
      const after = await http("/api/web/v1/access");
      expect(after.status).toBe(200);
      expect(after.json()).toMatchObject({
        status: "approved",
        device: { id: deviceId, send: true, approve: false, files: false, manage: false },
        bootId: expect.any(String),
        historySearchScope: expect.any(String),
      });
      expect(after.json().bootId).not.toBe(bootId);
    });

    it("bootstraps an anonymous browser without reading the registered workspaces", async () => {
      workspaceRequest.mockClear();
      const response = await http("/api/web/v1/access", { headers: { Cookie: "" } });
      expect(response.status).toBe(200);
      expect(response.json()).toMatchObject({ status: "unpaired" });
      expect(response.headers["set-cookie"]).toHaveLength(1);
      expect(workspaceRequest).not.toHaveBeenCalled();
    });

    it("keeps the ended status when the pairing is revoked during startup", async () => {
      // Let the service rehydrate the persisted credential into this browser.
      expect((await http("/api/web/v1/access")).status).toBe(503);
      await service.request({ operation: "revoke", id: deviceId });
      workspaceRequest.mockClear();

      const response = await http("/api/web/v1/access");
      expect(response.status).toBe(200);
      expect(response.json()).toMatchObject({ status: "ended" });
      expect(response.json()).not.toHaveProperty("device");
      expect(workspaceRequest).not.toHaveBeenCalled();
    });

    it("rejects a pairing revoked before the workspace read reports runtime unavailability", async () => {
      const reading = deferred<void>();
      const registered = deferred<ReturnType<typeof workspaces>>();
      workspaceRequest.mockImplementationOnce(() => {
        reading.resolve(undefined);
        return registered.promise;
      });
      const pending = http("/api/web/v1/access");
      await reading.promise;
      try {
        await service.request({ operation: "revoke", id: deviceId });
      } finally {
        registered.reject(
          new RuntimeUnavailableError(new Error(REMOTE_ERROR_CODES.runtimeUnavailable)),
        );
      }

      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.json()).toEqual({ error: REMOTE_ERROR_CODES.accessEnded });
    });

    it("keeps an unrelated internal error as a generic 500", async () => {
      workspaceRequest.mockRejectedValueOnce(new Error(REMOTE_ERROR_CODES.runtimeUnavailable));
      const response = await http("/api/web/v1/access");
      expect(response.status).toBe(500);
      expect(response.json()).toEqual({ error: REMOTE_ERROR_CODES.requestFailed });
      expect(response.headers["retry-after"]).toBeUndefined();
    });
  });
  it("closes SSE immediately on revoke and never forwards subsequent snapshots", async () => {
    await bootstrap();
    const id = await pair();
    const chunks: string[] = [];
    let first!: () => void;
    const snapshot = new Promise<void>((resolve) => {
      first = resolve;
    });
    const ended = new Promise<void>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/web/v1/stream?sessionId=s&protocolVersion=2",
          headers: { Cookie: cookie },
        },
        (res) => {
          res.on("data", (chunk) => {
            chunks.push(String(chunk));
            if (String(chunk).includes("event: session-event")) first();
          });
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
      req.end();
    });
    await snapshot;
    await service.request({ operation: "revoke", id });
    await ended;
    expect(chunks.join("")).toContain("event: access-ended");
    expect(runtime).toHaveBeenCalledTimes(1);
  });
  it("expires pairing codes and enforces bounded bodies", async () => {
    await bootstrap();
    const status = await service.request({ operation: "generate-code" });
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_001);
    try {
      expect((await service.request({ operation: "status" })).code).toBeUndefined();
    } finally {
      now.mockRestore();
    }
    cookie = "";
    await bootstrap();
    expect(
      (
        await http("/api/web/v1/pair", {
          method: "POST",
          body: { code: status.code!.value, name: "Phone" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await http("/api/web/v1/pair", {
          method: "POST",
          body: { code: "1", name: "x".repeat(70_000) },
        })
      ).status,
    ).toBe(413);
  });
  it("keeps secure and insecure credentials isolated", async () => {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "https://web.example",
      experimentalEnabled: false,
    });
    await bootstrap();
    await pair();
    const external = await http("/api/web/v1/access", { headers: { Host: "web.example" } });
    expect(external.json().status).toBe("unpaired");
    const secureCookie = external.headers["set-cookie"]![0].split(";")[0];
    expect(secureCookie).toMatch(/^ak_web_secure=/);
    const local = await http("/api/web/v1/access", { headers: { Cookie: secureCookie } });
    expect(local.json().status).toBe("unpaired");
    expect((await http("/api/web/v1/catalog", { headers: { Host: "web.example" } })).status).toBe(
      401,
    );
  });
  it("Claude-only verification never enables Codex or unknown providers", async () => {
    await service.shutdown();
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      ...indexedRuntime,
      verifiedClaudeManaged: true,
    });
    await service.initialize();
    await bootstrap();
    await pair(true, true);
    for (const executionMode of [undefined, "unknown", "managed-resume"]) {
      runtime.mockResolvedValue({
        runtimeBootId: "runtime-one",
        revision: 4,
        sendEnabled: true,
        executionMode,
        accepted: true,
        approvals: [],
      });
      const live = await http("/api/web/v1/live?sessionId=s");
      expect(live.json().sendEnabled).toBe(executionMode === "managed-resume");
      const sent = await http("/api/web/v1/send", {
        method: "POST",
        body: {
          sessionId: "s",
          text: "test",
          requestId: `mode-${executionMode}`,
          bootId,
          expectedRevision: 4,
        },
      });
      expect(sent.status).toBe(executionMode === "managed-resume" ? 200 : 403);
    }
  });
  it("answers questions with send-only permission while a turn is waiting, without requiring idle", async () => {
    await bootstrap();
    await pair(true, false);
    runtime.mockResolvedValue({
      accepted: true,
      runtimeBootId: "runtime-one",
      revision: 4,
      sendEnabled: false,
      questions: [
        {
          requestId: 7,
          turnId: "turn",
          supported: true,
          questions: [
            {
              id: "choice",
              multiSelect: true,
              allowCustom: false,
              options: [{ label: "A" }, { label: "B" }],
            },
            { id: "custom", multiSelect: false, allowCustom: true, options: [] },
          ],
        },
      ],
    });
    const body = {
      bootId,
      sessionId: "s",
      requestId: "answer-one",
      expectedRevision: 4,
      questionId: 7,
      turnId: "turn",
      answers: { choice: ["A", "B"], custom: ["My answer"] },
    };
    expect((await http("/api/web/v1/answer", { method: "POST", body })).status).toBe(200);
    expect(runtime).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "answer", questionId: 7, answers: body.answers }),
    );
    expect((await http("/api/web/v1/answer", { method: "POST", body })).json().error).toBe(
      "duplicate_request",
    );
  });
  it("enforces the native per-answer UTF-8 limit before runtime dispatch", async () => {
    await bootstrap();
    await pair(true, false);
    runtime.mockResolvedValue({
      accepted: true,
      runtimeBootId: "runtime-one",
      revision: 4,
      sendEnabled: false,
      questions: [
        {
          requestId: "q",
          turnId: "turn",
          supported: true,
          questions: [{ id: "answer", multiSelect: false, allowCustom: true, options: [] }],
        },
      ],
    });
    for (const [index, value] of [
      "文".repeat(2730),
      "文".repeat(2730) + "ab",
      "文".repeat(2731),
    ].entries()) {
      runtime.mockClear();
      const result = await http("/api/web/v1/answer", {
        method: "POST",
        body: {
          bootId,
          sessionId: "s",
          requestId: `utf8-${index}`,
          expectedRevision: 4,
          questionId: "q",
          turnId: "turn",
          answers: { answer: [value] },
        },
      });
      expect(result.status).toBe(index < 2 ? 200 : 400);
      if (index === 2) expect(runtime).not.toHaveBeenCalled();
    }
  });

  it("does not substitute approval permission for question answering", async () => {
    await bootstrap();
    await pair(false, true);
    expect((await http("/api/web/v1/answer", { method: "POST", body: { bootId } })).status).toBe(
      403,
    );
    expect(runtime).not.toHaveBeenCalled();
  });
  it("rechecks question-answer authorization after preflight and rejects CSRF", async () => {
    await bootstrap();
    const id = await pair(true, false);
    const body = {
      bootId,
      sessionId: "s",
      requestId: "answer-race",
      expectedRevision: 4,
      questionId: "q",
      turnId: "t",
      answers: { x: ["A"] },
    };
    expect(
      (
        await http("/api/web/v1/answer", {
          method: "POST",
          body,
          headers: { "X-CSRF-Token": "wrong" },
        })
      ).status,
    ).toBe(403);
    expect(runtime).not.toHaveBeenCalled();
    let resolve!: (snapshot: unknown) => void;
    runtime.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const response = http("/api/web/v1/answer", { method: "POST", body });
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    await service.request({ operation: "revoke", id });
    resolve({
      runtimeBootId: "runtime-one",
      revision: 4,
      questions: [
        {
          requestId: "q",
          turnId: "t",
          supported: true,
          questions: [
            { id: "x", multiSelect: false, allowCustom: false, options: [{ label: "A" }] },
          ],
        },
      ],
    });
    expect((await response).status).toBe(401);
    expect(runtime).toHaveBeenCalledTimes(1);
  });
  it("rejects stale, unsupported and malformed question answers before dispatch", async () => {
    await bootstrap();
    await pair(true, true);
    const snapshot = {
      runtimeBootId: "runtime-one",
      revision: 4,
      sendEnabled: false,
      questions: [
        {
          requestId: "q",
          turnId: "turn",
          supported: true,
          questions: [
            {
              id: "choice",
              multiSelect: false,
              allowCustom: false,
              options: [{ label: "A" }, { label: "B" }],
            },
          ],
        },
      ],
    };
    runtime.mockResolvedValue(snapshot);
    const body = {
      bootId,
      sessionId: "s",
      expectedRevision: 4,
      questionId: "q",
      turnId: "turn",
      answers: { choice: ["A"] },
    };
    const variants = [
      [
        { turnId: "old" },
        REMOTE_ERROR_CODES.questionUnavailable,
        REMOTE_ERROR_CODES.interactionNoLongerPending,
      ],
      [
        { questionId: "absent" },
        REMOTE_ERROR_CODES.questionUnavailable,
        REMOTE_ERROR_CODES.interactionNoLongerPending,
      ],
      [{ expectedRevision: 3 }, REMOTE_ERROR_CODES.staleState, undefined],
      [{ answers: { choice: ["C"] } }, REMOTE_ERROR_CODES.invalidAnswers, undefined],
      [{ answers: { choice: ["A", "B"] } }, REMOTE_ERROR_CODES.invalidAnswers, undefined],
      [{ answers: { choice: ["A"], extra: ["A"] } }, REMOTE_ERROR_CODES.invalidAnswers, undefined],
      [{ answers: { other: ["A"] } }, REMOTE_ERROR_CODES.invalidAnswers, undefined],
    ] as const;
    for (const [index, [variant, error, reason]] of variants.entries()) {
      const response = await http("/api/web/v1/answer", {
        method: "POST",
        body: { ...body, ...variant, requestId: `invalid-${index}` },
      });
      expect([400, 409]).toContain(response.status);
      expect(response.json()).toEqual({
        error,
        ...(reason ? { reason } : {}),
        controlOutcome: "not-dispatched",
      });
    }
    snapshot.questions[0].supported = false;
    expect(
      (
        await http("/api/web/v1/answer", {
          method: "POST",
          body: { ...body, requestId: "unsupported" },
        })
      ).json(),
    ).toEqual({
      error: REMOTE_ERROR_CODES.questionUnavailable,
      reason: REMOTE_ERROR_CODES.interactionNotActionable,
      controlOutcome: "not-dispatched",
    });
    expect(runtime.mock.calls.every(([value]) => (value as any).operation === "live")).toBe(true);
  });
  it("forwards native Claude decisions only when the exact pending request offers them", async () => {
    await pendingInteractionSnapshot({
      executionMode: "claude-managed",
      approvals: [
        {
          requestId: "claude-request",
          turnId: "turn",
          supported: true,
          method: "claude/can_use_tool",
          toolName: "Read",
          input: { file_path: join(dir, "index.html") },
          availableDecisions: ["allow", "deny"],
        },
      ],
    });
    await pair(true, true);
    for (const decision of ["allow", "deny", "accept", "cancel"]) {
      const response = await http("/api/web/v1/approve", {
        method: "POST",
        body: {
          sessionId: "s",
          requestId: `claude-${decision}`,
          bootId,
          expectedRevision: 4,
          turnId: "turn",
          approvalId: "claude-request",
          decision,
        },
      });
      expect(response.status).toBe(["allow", "deny"].includes(decision) ? 200 : 409);
    }
    expect(
      runtime.mock.calls.some(
        ([value]) => (value as any).operation === "approve" && (value as any).decision === "allow",
      ),
    ).toBe(true);
  });

  async function pendingInteractionSnapshot(options?: {
    approvals?: unknown[];
    questions?: unknown[];
    executionMode?: string;
  }) {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["workspace"],
    });
    const snapshot = {
      sessionId: "s",
      workspaceId: "workspace",
      executionMode: options?.executionMode ?? "codex-managed",
      runtimeBootId: "runtime-one",
      revision: 4,
      turnId: "turn",
      status: "waiting",
      approvals: options?.approvals ?? [],
      questions: options?.questions ?? [],
    };
    runtime.mockImplementation(async (value) => {
      const { operation, requestId } = value as { operation: string; requestId?: string };
      if (operation === "catalog")
        return {
          workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
          sessions: [{ id: "s", agent: "codex", workspace_id: "workspace" }],
        };
      if (operation === "live") return snapshot;
      return { accepted: true, requestId, runtimeBootId: "runtime-one" };
    });
    await bootstrap();
    return snapshot;
  }

  it("does not forward the same or opposite decision after a lost approval response", async () => {
    const snapshot = await pendingInteractionSnapshot({
      executionMode: "claude-managed",
      approvals: [
        {
          requestId: "one-native-approval",
          turnId: "turn",
          supported: true,
          availableDecisions: ["allow", "deny"],
        },
      ],
    });
    await pair(true, true);
    const otherOperations = runtime.getMockImplementation()!;
    const decisions: unknown[] = [];
    runtime.mockImplementation(async (input) => {
      const params = input as { operation: string; decision?: string };
      if (params.operation !== "approve") return otherOperations(input);
      decisions.push(params.decision);
      snapshot.approvals = [];
      snapshot.status = "running";
      throw new Error("approval response lost");
    });
    const approve = (decision: string, requestId: string) =>
      http("/api/web/v1/approve", {
        method: "POST",
        body: {
          sessionId: "s",
          requestId,
          bootId,
          expectedRevision: snapshot.revision,
          turnId: "turn",
          approvalId: "one-native-approval",
          decision,
        },
      });
    const original = randomUUID();
    expect((await approve("allow", original)).json()).toMatchObject({ controlOutcome: "unknown" });
    for (const decision of ["allow", "deny"])
      expect((await approve(decision, randomUUID())).json()).toMatchObject({
        reason: REMOTE_ERROR_CODES.interactionNoLongerPending,
        controlOutcome: "not-dispatched",
      });
    expect(decisions).toEqual(["allow"]);
  });

  it("admits a distinct stop for the same active turn with an older stop pending", async () => {
    await bootstrap();
    await pair(true);
    const first = randomUUID();
    const second = randomUUID();
    const stops: string[] = [];
    runtime.mockImplementation(async (input) => {
      const { operation, requestId } = input as { operation: string; requestId: string };
      if (operation !== "stop")
        return {
          runtimeBootId: "runtime-one",
          revision: 4,
          status: "running",
          turnId: "turn",
          stopEnabled: true,
        };
      stops.push(requestId);
      if (requestId === first) throw new Error("stop response lost");
      return { accepted: true, requestId };
    });
    const stop = (requestId: string) =>
      http("/api/web/v1/stop", {
        method: "POST",
        body: { sessionId: "s", requestId, bootId, expectedRevision: 4, turnId: "turn" },
      });
    expect((await stop(first)).json()).toMatchObject({ controlOutcome: "unknown" });
    expect((await stop(second)).status).toBe(200);
    expect(control.receiptObservation.get(first)).toBeDefined();
    expect(stops).toEqual([first, second]);
  });

  const pendingCommand = (command: string) => ({
    requestId: 7,
    turnId: "turn",
    supported: true,
    method: "item/commandExecution/requestApproval",
    agentDescription: "Agent's own explanation",
    command,
    cwd: dir,
    availableDecisions: ["accept", "acceptForSession", "decline"],
  });

  it.each([
    { protocol: "legacy", input: { decision: "accept" } },
    {
      protocol: "versioned",
      input: {
        interactionDecisionId: "choice:accept",
        interactionRuntimeBootId: "runtime-one",
      },
    },
  ])(
    "allows a high-risk once choice with the current approval grant ($protocol)",
    async ({ input }) => {
      await pendingInteractionSnapshot({ approvals: [pendingCommand("rm -rf build")] });
      await pair(true, false);
      const post = () =>
        http("/api/web/v1/approve", {
          method: "POST",
          body: {
            bootId,
            sessionId: "s",
            turnId: "turn",
            approvalId: 7,
            requestId: randomUUID(),
            expectedRevision: 4,
            ...input,
          },
        });
      const withoutApproval = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(withoutApproval.approvals[0].supported).toBe(false);
      expect(withoutApproval.pendingInteractions[0].decisions).toEqual([]);
      const rejected = await post();
      expect(rejected.status).toBe(403);
      expect(rejected.json()).toMatchObject({
        error: "permission_denied",
        controlOutcome: "not-dispatched",
      });

      cookie = "";
      await bootstrap();
      await pair(false, true);
      expect((await http("/api/web/v1/access")).json().pendingInteractions).toEqual({ version: 1 });
      const live = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(live.approvals[0].availableDecisions).toEqual([
        "accept",
        "acceptForSession",
        "decline",
      ]);
      expect(live.pendingInteractions).toMatchObject([
        {
          kind: "approval",
          binding: {
            sessionId: "s",
            turnId: "turn",
            requestId: 7,
            revision: 4,
            runtimeBootId: "runtime-one",
          },
          risk: { level: "high", reason: "deletion" },
          summary: "Agent's own explanation",
          command: "rm -rf build",
        },
      ]);
      expect(live.pendingInteractions[0].decisions).toEqual([
        { id: "choice:accept", kind: "allow", scope: "once", available: true, lockScreen: true },
        {
          id: "choice:acceptForSession",
          kind: "allow",
          scope: "session",
          available: true,
          lockScreen: false,
        },
        { id: "choice:decline", kind: "deny", scope: "once", available: true, lockScreen: true },
      ]);
      expect((await post()).status).toBe(200);
      expect(
        runtime.mock.calls
          .map(([value]) => value)
          .filter((value) => (value as { operation: string }).operation === "approve"),
      ).toEqual([expect.objectContaining({ decision: "accept" })]);
    },
  );

  const networkPermission = { permissions: { network: { enabled: true } }, scope: "session" };
  it.each([
    { protocol: "legacy", input: { nativeDecision: networkPermission } },
    {
      protocol: "versioned",
      input: {
        interactionDecisionId: "native:grant-session",
        interactionRuntimeBootId: "runtime-one",
      },
    },
  ])(
    "checks the existing extended grant for a high-risk native session choice ($protocol)",
    async ({ input }) => {
      await pendingInteractionSnapshot({
        approvals: [
          {
            requestId: 7,
            turnId: "turn",
            supported: true,
            method: "item/permissions/requestApproval",
            cwd: dir,
            requestContext: { permissions: networkPermission.permissions },
            requiresExtendedApproval: true,
            availableDecisions: [],
            decisionOptions: [
              {
                id: "grant-session",
                label: "grant-session",
                scope: "session",
                decision: networkPermission,
              },
            ],
          },
        ],
      });
      await pair(false, true);
      const post = () =>
        http("/api/web/v1/approve", {
          method: "POST",
          body: {
            bootId,
            sessionId: "s",
            turnId: "turn",
            approvalId: 7,
            requestId: randomUUID(),
            expectedRevision: 4,
            ...input,
          },
        });
      const withoutExtendedApproval = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(withoutExtendedApproval.pendingInteractions[0]).toMatchObject({
        risk: { level: "high" },
        decisions: [],
      });
      const rejected = await post();
      expect(rejected.status).toBe(403);
      expect(rejected.json()).toMatchObject({
        error: "permission_denied",
        controlOutcome: "not-dispatched",
      });

      cookie = "";
      await bootstrap();
      await approveLegacyBrowser(service, cookie, { approve: true, extendedApproval: true });
      const live = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(live.pendingInteractions[0].decisions).toEqual([
        {
          id: "native:grant-session",
          kind: "allow",
          scope: "session",
          available: true,
          lockScreen: false,
        },
      ]);
      expect((await post()).status).toBe(200);
      expect(
        runtime.mock.calls
          .map(([value]) => value)
          .filter((value) => (value as { operation: string }).operation === "approve"),
      ).toEqual([
        expect.objectContaining({ decision: "native", nativeDecision: networkPermission }),
      ]);
    },
  );

  it("projects low-risk choices, clears them on stream updates, and recovers one receipt", async () => {
    const snapshot = await pendingInteractionSnapshot({ approvals: [pendingCommand("ls")] });
    const deviceId = await pair(false, true);
    const requestId = randomUUID();
    const body = {
      bootId,
      sessionId: "s",
      turnId: "turn",
      approvalId: 7,
      requestId,
      expectedRevision: 4,
      interactionDecisionId: "choice:accept",
      interactionRuntimeBootId: "runtime-one",
    };
    const post = (value: unknown) => http("/api/web/v1/approve", { method: "POST", body: value });
    const stream = await openReadyStream();
    try {
      expect(streamEvents(stream.chunks)[0]?.payload).toMatchObject({
        live: {
          pendingInteractions: [
            {
              risk: { level: "low" },
              decisions: expect.arrayContaining([
                {
                  id: "choice:accept",
                  available: true,
                  lockScreen: true,
                  scope: "once",
                  kind: "allow",
                },
              ]),
            },
          ],
        },
      });
      const stale = await post({ ...body, requestId: randomUUID(), expectedRevision: 3 });
      expect(stale.status).toBe(409);
      expect(stale.json()).toMatchObject({
        error: "interaction_expired",
        reason: REMOTE_ERROR_CODES.interactionStateChanged,
        controlOutcome: "not-dispatched",
      });
      const oldRuntime = await post({
        ...body,
        requestId: randomUUID(),
        interactionRuntimeBootId: "runtime-before-restart",
      });
      expect(oldRuntime.json()).toMatchObject({
        error: "interaction_expired",
        reason: REMOTE_ERROR_CODES.interactionStateChanged,
        controlOutcome: "not-dispatched",
      });
      const lostCard = await post({ ...body, requestId: randomUUID(), approvalId: 8 });
      expect(lostCard.json()).toMatchObject({
        error: REMOTE_ERROR_CODES.interactionExpired,
        reason: REMOTE_ERROR_CODES.interactionNoLongerPending,
        controlOutcome: "not-dispatched",
      });
      const invalidChoice = await post({
        ...body,
        requestId: randomUUID(),
        interactionDecisionId: "choice:other",
      });
      expect(invalidChoice.json()).toMatchObject({
        error: REMOTE_ERROR_CODES.interactionDecisionUnavailable,
        controlOutcome: "not-dispatched",
      });
      const first = await post(body);
      expect(first.status).toBe(200);
      snapshot.approvals = [];
      snapshot.revision = 5;
      pushEvent("state", { approvals: [], revision: 5 });
      await vi.waitFor(() =>
        expect(streamEvents(stream.chunks).at(-1)?.payload).toMatchObject({
          pendingInteractions: [],
        }),
      );
      const result = {
        found: true,
        requestId,
        sessionId: "s",
        workspaceId: "workspace",
        operation: "approve",
        executionMode: "codex-managed",
        status: "accepted",
        ack: first.json(),
      };
      receiptQuery.mockResolvedValueOnce(result);
      expect((await post(body)).json().error).toBe("duplicate_request");
      receiptQuery.mockResolvedValueOnce(result);
      const receipt = await http(`/api/web/v1/requests/${requestId}`);
      expect(receipt.status).toBe(200);
      expect(receipt.json()).toMatchObject(result);
      expect(receiptQuery).toHaveBeenLastCalledWith({ requestId, deviceId });
      expect(
        runtime.mock.calls.filter(
          ([input]) => (input as { operation: string }).operation === "approve",
        ),
      ).toHaveLength(1);
    } finally {
      stream.close();
    }
    const reconnected = await openReadyStream();
    try {
      expect(streamEvents(reconnected.chunks)[0]?.payload).toMatchObject({
        live: { approvals: [] },
      });
      expect(streamEvents(reconnected.chunks)[0]?.payload.live).not.toHaveProperty(
        "pendingInteractions",
      );
    } finally {
      reconnected.close();
    }
  });

  it.each([
    { protocol: "legacy", input: {} },
    {
      protocol: "versioned",
      input: { interactionDecisionId: "answer", interactionRuntimeBootId: "runtime-one" },
    },
  ])(
    "uses the send grant for native questions carrying permission intent ($protocol)",
    async ({ input }) => {
      const question = {
        requestId: "choice",
        turnId: "turn",
        supported: true,
        questions: [
          {
            id: "q",
            question: "Pick one",
            options: [{ label: "A" }],
            multiSelect: false,
            allowCustom: false,
          },
        ],
      };
      await pendingInteractionSnapshot({
        executionMode: "dsh-follower",
        questions: [question, { ...question, requestId: "approval", permissionIntent: true }],
      });
      await pair(false, true);
      const withoutSend = (await http("/api/web/v1/live?sessionId=s")).json();
      expect(withoutSend.pendingInteractions).toMatchObject([{ decisions: [] }, { decisions: [] }]);
      const post = () =>
        http("/api/web/v1/answer", {
          method: "POST",
          body: {
            bootId,
            sessionId: "s",
            turnId: "turn",
            requestId: randomUUID(),
            expectedRevision: 4,
            questionId: "approval",
            answers: { q: ["A"] },
            ...input,
          },
        });
      const rejected = await post();
      expect(rejected.status).toBe(403);
      expect(rejected.json()).toMatchObject({
        error: "permission_denied",
        controlOutcome: "not-dispatched",
      });

      cookie = "";
      await bootstrap();
      await pair(true, false);
      const live = (await http("/api/web/v1/live?sessionId=s")).json();
      const answer = {
        id: "answer",
        kind: "answer",
        scope: "once",
        available: true,
        lockScreen: false,
      };
      expect(live.questions[1].supported).toBe(true);
      expect(live.pendingInteractions).toMatchObject([
        { kind: "question", decisions: [answer] },
        { kind: "question", decisions: [answer], risk: { level: "high" } },
      ]);
      expect(live.pendingInteractions[1].decisions).toEqual([answer]);
      expect((await post()).status).toBe(200);
      expect(
        runtime.mock.calls
          .map(([value]) => value)
          .filter((value) => (value as { operation: string }).operation === "answer"),
      ).toEqual([expect.objectContaining({ questionId: "approval", answers: { q: ["A"] } })]);
    },
  );
  it.each([
    {
      runtimeBootId: "runtime-one",
      status: 409,
      error: "interaction_expired",
      outcome: "not-dispatched",
      reason: "stale-turn",
    },
    {
      runtimeBootId: "other",
      status: 502,
      error: "outcome_unknown",
      outcome: "unknown",
      reason: "interaction-handled-elsewhere",
    },
    {
      runtimeBootId: "runtime-one",
      status: 409,
      error: "interaction_expired",
      outcome: "not-dispatched",
      reason: "interaction-answered-elsewhere",
    },
    {
      runtimeBootId: "runtime-one",
      status: 409,
      error: "interaction_expired",
      outcome: "not-dispatched",
      reason: "interaction-handled-elsewhere",
    },
  ])(
    "keeps stale and uncorrelated provider refusals generic ($runtimeBootId, $reason)",
    async (expected) => {
      await pendingInteractionSnapshot({ approvals: [pendingCommand("ls")] });
      await pair(false, true);
      const native = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) => {
        const { operation, requestId } = value as { operation: string; requestId?: string };
        if (operation !== "approve") return native(value);
        return {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          // Missing session correlation cannot prove another submit handled this wait.
          reason: expected.reason,
          requestId,
          runtimeBootId: expected.runtimeBootId,
        };
      });
      const response = await http("/api/web/v1/approve", {
        method: "POST",
        body: {
          bootId,
          sessionId: "s",
          turnId: "turn",
          approvalId: 7,
          requestId: randomUUID(),
          expectedRevision: 4,
          interactionDecisionId: "choice:accept",
          interactionRuntimeBootId: "runtime-one",
        },
      });
      expect(response.status).toBe(expected.status);
      expect(response.json()).toMatchObject({
        error: expected.error,
        controlOutcome: expected.outcome,
        ...(expected.error === "interaction_expired" && { reason: "interaction-state-changed" }),
      });
    },
  );

  it("uses a confirmed different decision for the same wait, but preserves an earlier refusal", async () => {
    const snapshot = await pendingInteractionSnapshot({ approvals: [pendingCommand("ls")] });
    await pair(false, true);
    const native = runtime.getMockImplementation()!;
    runtime.mockImplementation(async (value) => {
      const params = value as { operation: string; requestId?: string; sessionId?: string };
      if (params.operation !== "approve") return native(value);
      return {
        accepted: true,
        requestId: params.requestId,
        sessionId: params.sessionId,
        runtimeBootId: "runtime-one",
      };
    });
    const body = {
      bootId,
      sessionId: "s",
      turnId: "turn",
      approvalId: 7,
      expectedRevision: 4,
      interactionDecisionId: "choice:accept",
      interactionRuntimeBootId: "runtime-one",
    };
    const post = (input: unknown) => http("/api/web/v1/approve", { method: "POST", body: input });
    const early = { ...body, requestId: randomUUID(), expectedRevision: 3 };
    expect((await post(early)).json()).toMatchObject({ reason: "interaction-state-changed" });
    expect((await post({ ...body, requestId: randomUUID() })).status).toBe(200);
    snapshot.approvals = [];
    snapshot.revision = 5;
    expect((await post(early)).json()).toMatchObject({ reason: "interaction-state-changed" });
    const concurrent = { ...body, requestId: randomUUID() };
    expect((await post(concurrent)).json()).toMatchObject({
      error: "interaction_expired",
      reason: "interaction-handled-elsewhere",
      controlOutcome: "not-dispatched",
    });
    expect(
      (await post({ ...concurrent, requestId: randomUUID(), turnId: "other-turn" })).json(),
    ).toMatchObject({ reason: "interaction-state-changed" });
    snapshot.runtimeBootId = "runtime-two";
    expect((await post({ ...concurrent, requestId: randomUUID() })).json()).toMatchObject({
      reason: "interaction-state-changed",
    });
    expect(
      runtime.mock.calls.filter(
        ([value]) => (value as { operation: string }).operation === "approve",
      ),
    ).toHaveLength(1);
  });

  it.each(["approve", "answer"])(
    "matches the shared unknown receipt example for %s",
    async (operation) => {
      await pendingInteractionSnapshot();
      await pair(true, true);
      const requestId = randomUUID();
      receiptQuery.mockResolvedValueOnce({
        found: true,
        requestId,
        sessionId: "s",
        operation,
        status: "unknown",
        runtimeBootId: "runtime-one",
      });
      const { scenarios } = JSON.parse(
        await readFile(
          new URL(
            "../../../../../packages/runtime-protocol/test/fixtures/interaction-refusals.json",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      const example = scenarios.find(({ id }: { id: string }) => id === "outcome-unknown");
      const { httpStatus, reason, ...body } = example.response;
      const response = await http(`/api/web/v1/${operation}`, {
        method: "POST",
        body: {
          bootId,
          sessionId: "s",
          turnId: "turn",
          requestId,
          expectedRevision: 4,
          interactionDecisionId: operation === "approve" ? "choice:accept" : "answer",
          interactionRuntimeBootId: "runtime-one",
          ...(operation === "approve" ? { approvalId: 7 } : { questionId: "q", answers: {} }),
        },
      });
      expect(response.status).toBe(httpStatus);
      expect(response.json()).toEqual(reason === null ? body : { ...body, reason });
      expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation }));
    },
  );

  it("preserves a correlated provider's explicit reason on receipt replay", async () => {
    await pendingInteractionSnapshot({
      executionMode: "dsh-follower",
      approvals: [pendingCommand("ls")],
    });
    await pair(false, true);
    const native = runtime.getMockImplementation()!;
    const requestId = randomUUID();
    const ack = {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "interaction-handled-elsewhere",
      requestId,
      sessionId: "s",
      runtimeBootId: "runtime-one",
    };
    runtime.mockImplementation((value) =>
      (value as { operation: string }).operation === "approve"
        ? Promise.resolve(ack)
        : native(value),
    );
    const post = (id = requestId) =>
      http("/api/web/v1/approve", {
        method: "POST",
        body: {
          bootId,
          sessionId: "s",
          turnId: "turn",
          approvalId: 7,
          requestId: id,
          expectedRevision: 4,
          interactionDecisionId: "choice:accept",
          interactionRuntimeBootId: "runtime-one",
        },
      });
    const expected = {
      error: "interaction_expired",
      reason: "interaction-handled-elsewhere",
      controlOutcome: "not-dispatched",
    };
    expect((await post()).json()).toMatchObject(expected);
    const priorRequestId = randomUUID();
    // A fresh service-side lookup can classify a verified durable refusal without memory evidence.
    receiptQuery.mockResolvedValueOnce({
      found: true,
      requestId: priorRequestId,
      sessionId: "s",
      operation: "approve",
      status: "not-dispatched",
      runtimeBootId: "runtime-one",
      ack: { ...ack, requestId: priorRequestId },
    });
    expect((await post(priorRequestId)).json()).toMatchObject(expected);
    expect((await post()).json()).toMatchObject(expected);
    expect(
      runtime.mock.calls.filter(
        ([value]) => (value as { operation: string }).operation === "approve",
      ),
    ).toHaveLength(1);
  });

  it("recognizes a different answer after the original question leaves the current snapshot", async () => {
    const snapshot = await pendingInteractionSnapshot({
      executionMode: "dsh-follower",
      questions: [
        {
          requestId: "question",
          turnId: "turn",
          supported: true,
          questions: [
            {
              id: "q",
              question: "Pick one",
              options: [{ label: "A" }],
              multiSelect: false,
              allowCustom: false,
            },
          ],
        },
      ],
    });
    await pair(true, false);
    const native = runtime.getMockImplementation()!;
    runtime.mockImplementation(async (value) => {
      const params = value as { operation: string; requestId?: string; sessionId?: string };
      if (params.operation !== "answer") return native(value);
      return {
        accepted: true,
        requestId: params.requestId,
        sessionId: params.sessionId,
        runtimeBootId: "runtime-one",
      };
    });
    const post = (expectedRevision: number) =>
      http("/api/web/v1/answer", {
        method: "POST",
        body: {
          bootId,
          sessionId: "s",
          turnId: "turn",
          questionId: "question",
          requestId: randomUUID(),
          expectedRevision,
          answers: { q: ["A"] },
          interactionDecisionId: "answer",
          interactionRuntimeBootId: "runtime-one",
        },
      });
    expect((await post(4)).status).toBe(200);
    snapshot.questions = [];
    snapshot.revision = 5;
    expect((await post(5)).json()).toMatchObject({
      error: "interaction_expired",
      reason: "interaction-handled-elsewhere",
      controlOutcome: "not-dispatched",
    });
    expect(
      runtime.mock.calls.filter(
        ([value]) => (value as { operation: string }).operation === "answer",
      ),
    ).toHaveLength(1);
  });

  it("does not use a legacy receipt replay as evidence of a freshly accepted decision", async () => {
    const snapshot = await pendingInteractionSnapshot({
      executionMode: "dsh-follower",
      approvals: [pendingCommand("ls")],
    });
    await pair(false, true);
    const requestId = randomUUID();
    const ack = { accepted: true, requestId, sessionId: "s", runtimeBootId: "runtime-one" };
    const native = runtime.getMockImplementation()!;
    runtime.mockImplementation((value) =>
      (value as { operation: string }).operation === "approve"
        ? Promise.resolve(ack)
        : native(value),
    );
    receiptQuery.mockResolvedValueOnce({
      found: true,
      requestId,
      sessionId: "s",
      operation: "approve",
      status: "accepted",
      executionMode: "dsh-follower",
      ack,
    });
    const body = {
      bootId,
      sessionId: "s",
      turnId: "turn",
      approvalId: 7,
      expectedRevision: 4,
    };
    const post = (input: unknown) => http("/api/web/v1/approve", { method: "POST", body: input });
    expect((await post({ ...body, requestId, decision: "accept" })).status).toBe(200);
    snapshot.approvals = [];
    snapshot.revision = 5;
    const expired = await post({
      ...body,
      requestId: randomUUID(),
      interactionDecisionId: "choice:accept",
      interactionRuntimeBootId: "runtime-one",
    });
    expect(expired.json()).toMatchObject({
      error: "interaction_expired",
      reason: "interaction-state-changed",
      controlOutcome: "not-dispatched",
    });
  });

  it("rejects unavailable send and only forwards exact supported numeric approvals", async () => {
    await bootstrap();
    await pair(true, true);
    const body = { sessionId: "s", text: "x", requestId: "disabled", bootId, expectedRevision: 4 };
    runtime.mockResolvedValue({
      accepted: true,
      runtimeBootId: "runtime-one",
      revision: 4,
      sendEnabled: false,
      approvals: [
        {
          requestId: 860,
          turnId: "turn",
          supported: true,
          availableDecisions: ["approve-once", "cancel"],
        },
      ],
    });
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(409);
    const approval = {
      ...body,
      requestId: "decline",
      turnId: "turn",
      approvalId: 860,
      decision: "decline",
    };
    expect((await http("/api/web/v1/approve", { method: "POST", body: approval })).status).toBe(
      409,
    );
    expect(
      (
        await http("/api/web/v1/approve", {
          method: "POST",
          body: { ...approval, requestId: "accept", decision: "approve-once" },
        })
      ).status,
    ).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "approve",
        approvalId: 860,
        decision: "approve-once",
      }),
    );
  });
  it("forwards a supported negative ACP approval ID without changing its sign", async () => {
    await pendingInteractionSnapshot({
      executionMode: "acp-managed",
      approvals: [
        {
          requestId: -860,
          turnId: "turn",
          supported: true,
          toolCall: { kind: "execute", rawInput: { command: "ls", cwd: dir } },
          options: [{ optionId: "native-yes", kind: "allow_once" }],
          availableDecisions: ["native-yes"],
        },
      ],
    });
    await pair(true, true);
    const response = await http("/api/web/v1/approve", {
      method: "POST",
      body: {
        sessionId: "s",
        requestId: "negative-approval",
        bootId,
        expectedRevision: 4,
        turnId: "turn",
        approvalId: -860,
        decision: "native-yes",
      },
    });
    expect(response.status).toBe(200);
    expect(runtime).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "approve", approvalId: -860 }),
    );
    expect(
      runtime.mock.calls.filter(
        ([params]) => (params as { operation?: string }).operation === "approve",
      ),
    ).toHaveLength(1);
  });
  it("rechecks revoked grants between live read and mutation dispatch", async () => {
    await bootstrap();
    const id = await pair(true);
    let finish!: (value: unknown) => void;
    runtime.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 },
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await service.request({ operation: "revoke", id });
    finish({ runtimeBootId: "runtime-one", revision: 4, sendEnabled: true });
    expect((await pending).status).toBe(401);
    expect(runtime).toHaveBeenCalledTimes(1);
  });
  it("invalidates in-flight read/control success after runtime disconnect", async () => {
    await bootstrap();
    await pair(true);
    let finish!: (value: unknown) => void;
    runtime.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = http("/api/web/v1/live?sessionId=s");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    service.runtimeUnavailable();
    finish({ runtimeBootId: "old", revision: 4 });
    expect((await pending).status).toBe(409);
    const access = await http("/api/web/v1/access");
    bootId = access.json().bootId;
    runtime.mockImplementation(async (p) =>
      (p as { operation: string }).operation === "send"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : { runtimeBootId: "new", revision: 4, sendEnabled: true },
    );
    finish = undefined!;
    const send = http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 },
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    service.runtimeUnavailable();
    finish({ accepted: true });
    expect((await send).status).toBe(409);
  });
  it.each([
    {
      receipt: { accepted: true },
    },
    {
      receipt: {
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId: "r",
        runtimeBootId: "r",
      },
    },
  ])(
    "retains unknown outcome after timeout, late receipt %j and runtime restart",
    async ({ receipt }) => {
      await bootstrap();
      await pair(true);
      let finish!: (value: unknown) => void;
      let notifySendStarted!: () => void;
      const sendStarted = new Promise<void>((resolve) => {
        notifySendStarted = resolve;
      });
      runtime.mockImplementation(async (p) => {
        const { operation, requestId } = p as { operation: string; requestId?: string };
        return operation === "send" && requestId === "r"
          ? new Promise((resolve) => {
              finish = resolve;
              notifySendStarted();
            })
          : {
              accepted: true,
              runtimeBootId: "r",
              revision: 4,
              status: "idle",
              sendEnabled: true,
              approvals: [],
            };
      });
      const body = { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timeoutRequest = http("/api/web/v1/send", { method: "POST", body });
      await sendStarted;
      await vi.advanceTimersByTimeAsync(20_000);
      const timeout = await timeoutRequest;
      expect(timeout.status).toBe(504);
      expect(timeout.json().error).toBe("outcome_unknown");
      expect(
        (await http("/api/web/v1/send", { method: "POST", body: { ...body, requestId: "r2" } }))
          .status,
      ).toBe(200);
      finish(receipt);
      expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(409);
      service.runtimeUnavailable();
      const access = await http("/api/web/v1/access");
      const next = await http("/api/web/v1/send", {
        method: "POST",
        body: { ...body, requestId: "after-restart", bootId: access.json().bootId },
      });
      expect(next.status).toBe(200);
      expect(control.receiptObservation.get(body.requestId)).toBeDefined();
      const live = await http("/api/web/v1/live?sessionId=s");
      expect(live.json()).toMatchObject({
        status: "idle",
        sendEnabled: true,
        approvals: [],
      });
      expect(
        runtime.mock.calls.filter(([p]) => (p as { operation: string }).operation === "send"),
      ).toHaveLength(3);
    },
    30_000,
  );
  it("reports a read-only preflight timeout as not dispatched and permits a fresh request", async () => {
    await bootstrap();
    await pair(true);
    let notifyPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => {
      notifyPreflightStarted = resolve;
    });
    runtime.mockImplementationOnce(
      () =>
        new Promise(() => {
          notifyPreflightStarted();
        }),
    );
    const body = {
      sessionId: "s",
      text: "x",
      requestId: "preflight-timeout",
      bootId,
      expectedRevision: 4,
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timeoutRequest = http("/api/web/v1/send", { method: "POST", body });
    await preflightStarted;
    await vi.advanceTimersByTimeAsync(20_000);
    const timeout = await timeoutRequest;
    expect(timeout.status).toBe(504);
    expect(timeout.json()).toMatchObject({
      error: "outcome_unknown",
      controlOutcome: "not-dispatched",
    });
    expect(runtime).toHaveBeenCalledTimes(1);
    expect(
      (await http("/api/web/v1/send", { method: "POST", body: { ...body, requestId: "fresh" } }))
        .status,
    ).toBe(200);
  }, 30_000);
  it("retains the original failed dispatch while a fresh idle snapshot permits new input", async () => {
    await bootstrap();
    await pair(true, true);
    runtime.mockImplementation(async (p) => {
      if ((p as { operation: string }).operation === "send")
        throw new Error("runtime disconnected");
      return {
        runtimeBootId: "new-runtime",
        revision: 4,
        status: "idle",
        sendEnabled: true,
        approvals: [],
      };
    });
    const body = { sessionId: "s", text: "x", requestId: "first", bootId, expectedRevision: 4 };
    expect((await http("/api/web/v1/send", { method: "POST", body })).status).toBe(500);
    service.runtimeUnavailable();
    const freshBoot = (await http("/api/web/v1/access")).json().bootId;
    const result = await http("/api/web/v1/send", {
      method: "POST",
      body: { ...body, bootId: freshBoot, requestId: "next-send" },
    });
    expect(result.status).toBe(500);
    expect(result.json()).toMatchObject({ error: "request_failed", controlOutcome: "unknown" });
    expect(control.receiptObservation.get(body.requestId)).toBeDefined();
    expect((await http("/api/web/v1/live?sessionId=s")).json().sendEnabled).toBe(true);
    expect((await http("/api/web/v1/live?sessionId=other")).json().sendEnabled).toBe(true);
    const stream = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/web/v1/stream?sessionId=s&protocolVersion=2",
          headers: { Cookie: cookie },
        },
        (res) => {
          res.once("data", (chunk) => {
            resolve(String(chunk));
            res.destroy();
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(stream).toContain('"status":"idle"');
    expect(stream).toContain('"sendEnabled":true');
  });
  it("routes local abandon requests to the same input validation", async () => {
    const result = await service.localRequest(REMOTE_ROUTE.abandonRequest, {
      sessionId: "s",
      requestId: "invalid-request-id",
    });
    expect(result).toMatchObject({ status: 400, body: { error: REMOTE_ERROR_CODES.invalidInput } });
    expect(receiptQuery).not.toHaveBeenCalled();
  });

  it("only abandons a sender's own workspace request after grace without replaying it", async () => {
    detailWorkspaceId = "allowed";
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds: ["allowed"],
    });
    await bootstrap();
    const sender = await pair(true);
    const senderAccess = { cookie, csrf };
    const original = randomUUID();
    const body = { sessionId: "s", requestId: original };
    const abandon = (requestBody = body) =>
      http(`${REMOTE_ROUTE_BASE}${REMOTE_ROUTE.abandonRequest}`, {
        method: "POST",
        body: requestBody,
      });
    const send = (requestId = original) =>
      http("/api/web/v1/send", {
        method: "POST",
        body: { ...body, requestId, text: "Send this once", bootId, expectedRevision: 4 },
      });
    const operations = () =>
      runtime.mock.calls
        .map(([input]) => input as { operation: string; requestId?: string })
        .filter(({ operation }) => operation !== "catalog" && operation !== "live")
        .map(({ operation, requestId }) => ({ operation, requestId }));
    runtime.mockImplementation(async (input) => {
      const { operation, requestId } = input as { operation: string; requestId?: string };
      if (operation === "catalog")
        return {
          workspaces: [
            { id: "allowed", path: dir },
            { id: "private", path: dir },
          ],
          sessions: [
            { id: "s", workspace_id: "allowed", agent: "codex" },
            { id: "different-session", workspace_id: "allowed", agent: "codex" },
            { id: "private-session", workspace_id: "private", agent: "codex" },
          ],
        };
      if (operation === "live")
        return {
          workspaceId: "allowed",
          runtimeBootId: "runtime-one",
          revision: 4,
          status: "running",
          turnId: "turn",
          sendEnabled: true,
          stopEnabled: true,
        };
      if (operation === "send" && requestId === original) throw new Error("reply lost");
      return { accepted: true };
    });

    expect((await send()).status).toBe(500);
    const fence = control.receiptObservation.get(original)!;
    expect(fence).toMatchObject({ ...body, deviceId: sender, operation: "send" });
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(fence.createdAt + SESSION_OUTCOME_GRACE_MS - 1);
    const premature = await abandon();
    expect(premature.status).toBe(409);
    expect(premature.json()).toMatchObject({ error: REMOTE_ERROR_CODES.outcomeGracePeriod });
    const next = randomUUID();
    expect((await send(next)).status).toBe(200);
    expect((await http("/api/web/v1/live?sessionId=s")).json()).toMatchObject({
      status: "running",
      sendEnabled: true,
      stopEnabled: true,
    });
    const stopId = randomUUID();
    const stopped = await http("/api/web/v1/stop", {
      method: "POST",
      body: { ...body, requestId: stopId, bootId, expectedRevision: 4, turnId: "turn" },
    });
    expect(stopped.status).toBe(200);
    expect(control.receiptObservation.get(original)).toBeDefined();

    clock.mockReturnValue(fence.createdAt + SESSION_OUTCOME_GRACE_MS);
    cookie = "";
    await bootstrap();
    const otherDevice = await pair(true);
    expect(otherDevice).not.toBe(sender);
    const unauthorized = await abandon();
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.json()).toMatchObject({ error: REMOTE_ERROR_CODES.requestNotAuthorized });
    ({ cookie, csrf } = senderAccess);
    const differentSession = await abandon({ ...body, sessionId: "different-session" });
    expect(differentSession.status).toBe(403);
    expect(differentSession.json()).toMatchObject({
      error: REMOTE_ERROR_CODES.requestNotAuthorized,
    });
    const privateSession = await abandon({ ...body, sessionId: "private-session" });
    expect(privateSession.status).toBe(403);
    expect(privateSession.json()).toMatchObject({ error: "workspace_not_authorized" });
    control.active.set("s", { operation: "send", startedAt: Date.now() });
    try {
      const busy = await abandon();
      expect(busy.status).toBe(409);
      expect(busy.json()).toMatchObject({ error: "operation_busy" });
    } finally {
      control.active.delete("s");
    }

    const abandoned = await abandon();
    expect(abandoned.status).toBe(200);
    expect(abandoned.json()).toEqual({ abandoned: true });
    expect(control.receiptObservation.get(original)).toBeUndefined();
    expect((await send()).status).toBe(409);
    expect(operations()).toEqual([
      { operation: "send", requestId: original },
      { operation: "send", requestId: next },
      { operation: "stop", requestId: stopId },
    ]);
    expect((await http("/api/web/v1/live?sessionId=s")).json().sendEnabled).toBe(true);
    const fresh = randomUUID();
    expect((await send(fresh)).status).toBe(200);
    expect(operations().at(-1)).toEqual({ operation: "send", requestId: fresh });
  });
  it("clears the dispatch fence only after a successful acknowledgement response", async () => {
    await bootstrap();
    await pair(true);
    for (const requestId of ["one", "two"]) {
      expect(
        (
          await http("/api/web/v1/send", {
            method: "POST",
            body: {
              sessionId: "s",
              text: "x",
              requestId,
              bootId,
              expectedRevision: 4,
            },
          })
        ).status,
      ).toBe(200);
    }
    expect((await http("/api/web/v1/live?sessionId=s")).json().sendEnabled).toBe(true);
  });
  it("keeps tracking only the lost request when a late acknowledgement misses the browser", async () => {
    await bootstrap();
    await pair(true);
    // Client close only confirms the local socket closed. Wait for the server
    // to observe it before simulating a late runtime acknowledgement.
    let serverClosed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      serverClosed = resolve;
    });
    const emit = ServerResponse.prototype.emit;
    vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (
      this: ServerResponse,
      event: string | symbol,
      ...args: unknown[]
    ) {
      const result = emit.call(this, event, ...args);
      if (event === "close" && this.req.url === "/api/web/v1/send") serverClosed();
      return result;
    });
    let finish!: (value: unknown) => void;
    runtime.mockImplementation(async (p) => {
      const { operation, requestId } = p as { operation: string; requestId?: string };
      if (operation === "send")
        return requestId === "lost"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : { accepted: true, requestId };
      return { runtimeBootId: "r", revision: 4, status: "idle", sendEnabled: true };
    });
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: "/api/web/v1/send",
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": csrf,
        "X-AgentKib-Protocol": "2",
        "Content-Type": "application/json",
      },
    });
    req.on("error", () => {});
    req.end(
      JSON.stringify({ sessionId: "s", text: "x", requestId: "lost", bootId, expectedRevision: 4 }),
    );
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await new Promise<void>((resolve) => {
      req.once("close", resolve);
      req.destroy();
    });
    await disconnected;
    finish({ accepted: true });
    const live = await http("/api/web/v1/live?sessionId=s");
    expect(live.json()).toMatchObject({ status: "idle", sendEnabled: true });
    const send = (requestId: string) =>
      http("/api/web/v1/send", {
        method: "POST",
        body: { sessionId: "s", text: "x", requestId, bootId, expectedRevision: 4 },
      });
    const duplicate = await send("lost");
    expect(duplicate.status).toBe(409);
    expect(duplicate.json()).toMatchObject({ controlOutcome: "unknown" });
    expect((await send("new")).status).toBe(200);
    expect(
      runtime.mock.calls
        .map(([p]) => p as { operation: string; requestId?: string })
        .filter((p) => p.operation === "send")
        .map((p) => p.requestId),
    ).toEqual(["lost", "new"]);
  });
  it("limits local acceptance controls to one session and rejects remote configuration", async () => {
    await service.shutdown();
    const sessionId = "a".repeat(64);
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      ...indexedRuntime,
      acceptanceSessionId: sessionId,
    });
    await service.initialize();
    await bootstrap();
    await pair(true, true);
    runtime.mockClear();
    for (const path of ["send", "approve"]) {
      const result = await http(`/api/web/v1/${path}`, {
        method: "POST",
        body: { sessionId: "other", requestId: "outside", bootId, expectedRevision: 4, text: "x" },
      });
      expect(result.status).toBe(403);
    }
    expect(runtime).not.toHaveBeenCalled();
    await http("/api/web/v1/live?sessionId=other");
    expect(runtime).toHaveBeenLastCalledWith({
      operation: "live",
      sessionId: "other",
      experimentalEnabled: false,
    });
    const result = await http("/api/web/v1/send", {
      method: "POST",
      body: { sessionId, requestId: "allowed", bootId, expectedRevision: 4, text: "x" },
    });
    expect(result.status).toBe(200);
    await expect(
      service.request({
        operation: "configure",
        enabled: true,
        port,
        experimentalEnabled: true,
        externalOrigin: "https://example.com",
      }),
    ).rejects.toThrow("acceptance_is_local_only");
  });
  it("defaults to release-gated read-only even when stored host and device grants allow control", async () => {
    await bootstrap();
    await pair(true, true);
    await service.shutdown();
    service = new WebAccessService({ dataDir: dir, staticDir: dir, ...indexedRuntime });
    await service.initialize();
    const status = await service.request({ operation: "status" });
    expect(status.config.experimentalEnabled).toBe(true);
    expect(status.experimentalAvailable).toBe(false);
    const access = await http("/api/web/v1/access");
    csrf = access.json().csrfToken;
    bootId = access.json().bootId;
    expect(access.json().experimentalEnabled).toBe(false);
    expect(
      (
        await http("/api/web/v1/send", {
          method: "POST",
          body: { sessionId: "s", text: "x", requestId: "r", bootId, expectedRevision: 4 },
        })
      ).status,
    ).toBe(403);
    expect(runtime).not.toHaveBeenCalled();
    expect((await http("/api/web/v1/live?sessionId=s")).status).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith({
      operation: "live",
      sessionId: "s",
      experimentalEnabled: false,
    });
  });
});
