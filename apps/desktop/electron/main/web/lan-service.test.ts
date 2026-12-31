// @vitest-environment node
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { ConversationHub } from "../conversation-hub";
import { RuntimeRequestError } from "../runtime-host";
import { approveLegacyBrowser, readGrantEpochs } from "./legacy-pairing-fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request, Server } from "node:http";
import { createWebControlState, HOSTED_ORIGIN, isPrivateIPv4, WebAccessService } from "./service";

describe("hosted LAN transport", () => {
  let dir: string;
  let service: WebAccessService;
  let port: number;
  let bearer = "";
  let csrf = "";
  let addresses = [{ name: "fixture", address: "192.168.20.10" }];
  const runtime = vi.fn(async () => ({ events: [] }));
  const managed = vi.fn(async (_input: unknown) => ({}));
  let shared: ReturnType<typeof createWebControlState>;
  let bootId = "";
  async function http(
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: unknown,
    legacy = false,
    targetPort = port,
  ) {
    return new Promise<{
      status: number;
      headers: import("node:http").IncomingHttpHeaders;
      data: Record<string, any>;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: targetPort,
          path: `/api/web/v1${path}`,
          method,
          headers: {
            Host: `192.168.20.10:${port}`,
            Origin: HOSTED_ORIGIN,
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
            ...(body
              ? {
                  "Content-Type": "application/json",
                  "X-CSRF-Token": csrf,
                  ...(!legacy ? { "X-AgentKib-Protocol": "2" } : {}),
                }
              : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              data: JSON.parse(Buffer.concat(chunks).toString() || "{}"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  async function bootstrap() {
    const result = await http("/access");
    bearer = result.data.bearerToken;
    csrf = result.data.csrfToken;
    bootId = result.data.bootId;
    return result;
  }
  async function pair(legacy = false) {
    const code = (await service.request({ operation: "generate-code" })).code!.value;
    const response = await http("/pair", {}, "POST", { code, name: "LAN fixture" }, legacy);
    expect(response.status).toBe(200);
    await service.request({
      operation: "approve",
      id: response.data.pending.id,
      send: false,
      approve: false,
    });
    return response.data.pending.id as string;
  }
  function changeDuringStream(change: () => void | Promise<void>) {
    return new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/web/v1/stream?sessionId=session&protocolVersion=2",
          headers: {
            Host: `192.168.20.10:${port}`,
            Origin: HOSTED_ORIGIN,
            Authorization: `Bearer ${bearer}`,
          },
        },
        (res) => {
          res.setEncoding("utf8");
          let chunks = "";
          let changing: Promise<void> | undefined;
          res.on("data", (chunk: string) => {
            chunks += chunk;
            if (!changing && chunks.includes("event: session-ready")) {
              changing = Promise.resolve().then(change);
              void changing.catch((error: unknown) => {
                req.destroy();
                reject(error);
              });
            }
          });
          res.on("error", reject);
          res.on("end", () => {
            if (!changing) return reject(new Error("Stream ended before becoming ready"));
            void changing.then(() => resolve(chunks), reject);
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }
  beforeEach(async () => {
    bearer = "";
    csrf = "";
    addresses = [{ name: "fixture", address: "192.168.20.10" }];
    shared = createWebControlState();
    runtime.mockClear();
    managed.mockClear();
    dir = await mkdtemp(join(tmpdir(), "agentkib-lan-test-"));
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    // Test the HTTP boundary without opening the fixture on a real LAN interface.
    const original = Server.prototype.listen;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      args[1] = "127.0.0.1";
      return Reflect.apply(original, this, args);
    } as typeof original);
    service = new WebAccessService({
      mode: "lan",
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      claudeManagedRequest: managed,
      receiptRequest: async ({ requestId }) => ({ found: false, requestId }),
      conversationHub: new ConversationHub(async () => ({
        subscriptionId: "lan-fixture",
        events: [
          {
            protocolVersion: 2,
            subscriptionId: "lan-fixture",
            sessionId: "session",
            runtimeBootId: "runtime",
            epoch: "fixture",
            seq: 0,
            cursor: "fixture:0",
            type: "snapshot",
            payload: {
              live: {
                sessionId: "session",
                status: "idle",
                revision: 0,
                sendEnabled: false,
                approvals: [],
              },
            },
          },
        ],
      })),
      addresses: () => addresses,
      sharedControl: shared,
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: HOSTED_ORIGIN,
      experimentalEnabled: false,
      lanAddress: "192.168.20.10",
      allowPlaintext: true,
    });
  });
  afterEach(async () => {
    await service.shutdown();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("scopes catalog links for paired LAN reads across all registered workspaces", async () => {
    const workspaces = [
      { id: "workspace", name: "Workspace", path: join(dir, "workspace") },
      { id: "another", name: "Another", path: join(dir, "another") },
    ];
    const worker = {
      id: "worker",
      workspace_id: "workspace",
      agent: "codex",
      origin: "interactive",
      forked_from_session_id: "registered-parent",
      spawned_by_session_id: "auxiliary-parent",
      worktree: { path: join(dir, "outside") },
    };
    const snapshot = {
      events: [],
      workspaces,
      sessions: [
        worker,
        { id: "registered-parent", workspace_id: "another", agent: "codex" },
        {
          id: "auxiliary-parent",
          workspace_id: "workspace",
          agent: "codex",
          origin: "auxiliary",
        },
      ],
    };
    runtime.mockResolvedValue(snapshot);
    await bootstrap();
    await pair();

    const result = await http("/catalog");
    expect(result.status).toBe(200);
    const { sessions } = result.data;
    expect(sessions).toMatchObject([
      { id: "worker", forked_from_session_id: "registered-parent", spawned_by_session_id: null },
      { id: "registered-parent" },
    ]);
    expect(sessions[0]).not.toHaveProperty("worktree");
  });

  it("exposes the remaining anonymous window to an allowed LAN origin", async () => {
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const rates = (service as unknown as { rates: Map<string, { count: number; until: number }> })
      .rates;
    rates.set("anonymous", { count: 598, until: startedAt + 2_001 });

    expect((await http("/stream?protocolVersion=2")).status).toBe(401);
    expect((await http("/info")).status).toBe(200);
    const blocked = await http("/access");
    expect(blocked.status).toBe(429);
    expect(blocked.data).toEqual({ error: "rate_limited" });
    expect(blocked.headers["retry-after"]).toBe("3");
    expect(blocked.headers["access-control-allow-origin"]).toBe(HOSTED_ORIGIN);
    expect(
      String(blocked.headers["access-control-expose-headers"]).toLowerCase().split(/,\s*/),
    ).toContain("retry-after");

    expect((await http("/info", { Authorization: `Bearer ${"a".repeat(43)}` })).status).toBe(429);
    const wrongOrigin = await http("/info", { Origin: "https://invalid.example" });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.headers["access-control-allow-origin"]).toBeUndefined();
    expect(wrongOrigin.headers["access-control-expose-headers"]).toBeUndefined();
    clock.mockReturnValue(startedAt + 2_000);
    expect((await http("/info")).headers["retry-after"]).toBe("1");
    clock.mockReturnValue(startedAt + 2_001);
    expect((await http("/info")).status).toBe(200);
  });

  it("keeps an independent LAN pairing outside the remote service's probe budget", async () => {
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const remotePort = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const remote = new WebAccessService({
      dataDir: join(dir, "remote"),
      staticDir: dir,
      runtimeRequest: runtime,
      sharedControl: shared,
    });
    const remoteOrigin = "https://control.example.test";
    let remoteCookie = "";
    const remoteHttp = (path: string) =>
      http(
        path,
        { Host: new URL(remoteOrigin).host, Cookie: remoteCookie, Origin: remoteOrigin },
        "GET",
        undefined,
        false,
        remotePort,
      );
    try {
      await remote.initialize();
      await remote.request({
        operation: "configure",
        enabled: true,
        port: remotePort,
        externalOrigin: "",
        experimentalEnabled: false,
      });
      await remote.setRelayOrigins(remoteOrigin, "https://preview.example.net");
      const access = await remoteHttp("/access");
      expect(access.status).toBe(200);
      remoteCookie = access.headers["set-cookie"]![0].split(";")[0];
      await approveLegacyBrowser(remote, remoteCookie);
      await bootstrap();
      await pair();

      for (let i = 0; i < 30; i++) expect((await remoteHttp("/info")).status).toBe(200);
      expect((await remoteHttp("/access")).status).toBe(429);
      for (let i = 0; i < 30; i++) expect((await http("/info")).status).toBe(200);
      const limited = await http("/access");
      expect(limited.status).toBe(429);
      expect(limited.headers["access-control-allow-origin"]).toBe(HOSTED_ORIGIN);
      expect(
        String(limited.headers["access-control-expose-headers"]).toLowerCase().split(/,\s*/),
      ).toContain("retry-after");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await remote.shutdown();
    }
  });

  it("validates RFC1918 and exact host/origin, rejecting absent and null origins", async () => {
    for (const address of ["10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1"])
      expect(isPrivateIPv4(address)).toBe(true);
    for (const address of [
      "127.0.0.1",
      "0.0.0.0",
      "172.32.0.1",
      "192.168.1.256",
      "192.168.01.1",
      "1.1.1.1",
    ])
      expect(isPrivateIPv4(address)).toBe(false);
    expect((await http("/info", { Origin: "null" })).status).toBe(403);
    expect((await http("/info", { Origin: "" })).status).toBe(403);
    expect((await http("/info", { Host: "remote.agentkib.com" })).status).toBe(403);
    expect(
      (await http("/info", { Origin: "https://evil.test" })).headers["access-control-allow-origin"],
    ).toBeUndefined();
    const fixture = JSON.parse(
      await readFile(
        new URL(
          "../../../../../packages/runtime-protocol/test/fixtures/remote-contract.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect((await http("/info")).data).toEqual(fixture.info.lan);
  });
  it("keeps LAN origin, bearer and CSRF checks with top-level navigation metadata", async () => {
    const headers = {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    };
    const blockedHeaders: Record<string, string>[] = [
      { Origin: "" },
      { Origin: "null" },
      { Origin: "https://evil.test" },
      { Host: "evil.test", "X-Forwarded-Host": `192.168.20.10:${port}` },
    ];
    for (const overrides of blockedHeaders) {
      const result = await http("/info", { ...headers, ...overrides });
      expect(result.status).toBe(403);
      expect(result.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect((await http("/events?sessionId=session", headers)).status).toBe(401);
    await bootstrap();
    await pair();
    const readable = await http("/events?sessionId=session", headers);
    expect(readable.status).toBe(200);
    expect(readable.headers["access-control-allow-origin"]).toBe(HOSTED_ORIGIN);
    const reads = runtime.mock.calls.length;
    expect(
      (
        await http("/events?sessionId=session", {
          ...headers,
          Authorization: `Bearer ${"a".repeat(43)}`,
        })
      ).status,
    ).toBe(401);
    const mutation = await http("/pair", { ...headers, "X-CSRF-Token": "bad" }, "POST", {
      code: "12345678",
      name: "navigation",
    });
    expect(mutation.status).toBe(403);
    expect(mutation.data).toMatchObject({ error: "csrf_rejected" });
    expect(runtime).toHaveBeenCalledTimes(reads);
  });
  it("keeps the legacy hosted handshake, pairing and reads without accepting old controls", async () => {
    // This is the released client's pre-authentication compatibility gate.
    const { data: info } = await http("/info");
    const compatible =
      info.protocolVersion === 1 &&
      info.transport === "lan" &&
      info.capabilities?.read === true &&
      typeof info.capabilities.send === "boolean" &&
      typeof info.capabilities.approve === "boolean";
    if (!compatible) throw new Error("incompatible_protocol");
    await bootstrap();
    const deviceId = await pair(true);
    expect((await http("/events?sessionId=session")).status).toBe(200);
    const receipt = "/requests/a169d42b-c32a-45e0-83b6-c2460c111bed";
    expect((await http(receipt)).data).toMatchObject({ found: false });

    runtime.mockClear();
    const response = await http(
      "/send",
      {},
      "POST",
      { sessionId: "session", text: "hello", requestId: "legacy", bootId, expectedRevision: 0 },
      true,
    );
    expect(response.status).toBe(409);
    expect(response.data).toMatchObject({
      error: "incompatible_protocol",
      controlOutcome: "not-dispatched",
    });
    expect(runtime).not.toHaveBeenCalled();
    await service.request({ operation: "revoke", id: deviceId });
    expect((await http("/events?sessionId=session")).status).toBe(401);
    expect((await http(receipt)).status).toBe(401);
  });

  it("reports a stale parent history cursor to a paired browser", async () => {
    await bootstrap();
    await pair();
    runtime.mockRejectedValueOnce(new Error("TRANSCRIPT_CURSOR_STALE"));
    expect(await http("/events?sessionId=session&cursor=old-source")).toMatchObject({
      status: 409,
      data: { error: "stale_cursor" },
    });
  });
  it("preserves a fixed history failure without disclosing native errors", async () => {
    await bootstrap();
    await pair();
    const request = "/events?sessionId=session";
    for (const [detail, reason] of [
      [REMOTE_ERROR_CODES.historyReadMissing, REMOTE_ERROR_CODES.historyReadMissing],
      [REMOTE_ERROR_CODES.antigravityAcpDisabled, REMOTE_ERROR_CODES.antigravityAcpDisabled],
      [REMOTE_ERROR_CODES.dshHistoryTimeout, REMOTE_ERROR_CODES.dshHistoryTimeout],
      [REMOTE_ERROR_CODES.dshRuntimeOffline, REMOTE_ERROR_CODES.dshHistoryUnavailable],
      ["Cannot read /private/synthetic-session.jsonl", REMOTE_ERROR_CODES.historyReadFailed],
    ]) {
      runtime.mockRejectedValueOnce(
        new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail },
        }),
      );
      expect(await http(request)).toMatchObject({
        status: 500,
        data: { error: REMOTE_ERROR_CODES.requestFailed, reason },
      });
    }
  });

  it("preserves HTTP 500 while distinguishing a moved transcript from an invalid history cursor", async () => {
    await bootstrap();
    await pair();
    for (const reason of [undefined, REMOTE_ERROR_CODES.transcriptCursorStale]) {
      runtime.mockRejectedValueOnce(
        new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail: REMOTE_ERROR_CODES.transcriptCursorInvalid, reason },
        }),
      );
      const { status, data } = await http("/events?sessionId=session&cursor=retained");
      expect(status).toBe(500);
      expect(data).toEqual({
        error: REMOTE_ERROR_CODES.requestFailed,
        reason: reason ?? REMOTE_ERROR_CODES.transcriptCursorInvalid,
        historyClass: "limit-or-cursor",
        retryAction: "fix-input",
      });
    }
  });

  it("only preflights whitelisted routes, methods and headers", async () => {
    for (const method of ["GET", "POST"]) {
      expect(
        (
          await http(
            "/read-state",
            {
              "Access-Control-Request-Method": method,
              "Access-Control-Request-Headers": "authorization,content-type,x-csrf-token",
            },
            "OPTIONS",
          )
        ).status,
      ).toBe(204);
    }
    expect(
      (await http("/read-state", { "Access-Control-Request-Method": "PATCH" }, "OPTIONS")).status,
    ).toBe(403);
    const response = await http(
      "/send",
      {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers":
          "authorization,content-type,x-csrf-token,x-agentkib-protocol,last-event-id",
      },
      "OPTIONS",
    );
    expect(response.status).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBe(HOSTED_ORIGIN);
    expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(
      (await http("/rpc", { "Access-Control-Request-Method": "POST" }, "OPTIONS")).status,
    ).toBe(403);
    expect(
      (
        await http(
          "/send",
          {
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-arbitrary",
          },
          "OPTIONS",
        )
      ).status,
    ).toBe(403);
  });
  it("preflights receipt lookups but not other dynamic or prototype paths", async () => {
    const preflight = (path: string, method = "GET") =>
      http(
        path,
        {
          "Access-Control-Request-Method": method,
          "Access-Control-Request-Headers": "authorization",
        },
        "OPTIONS",
      );
    expect((await preflight("/requests/a169d42b-c32a-45e0-83b6-c2460c111bed")).status).toBe(204);
    expect((await preflight("/requests/a/b")).status).toBe(403);
    expect((await preflight("/requests/x", "POST")).status).toBe(403);
    expect((await preflight("/constructor")).status).toBe(403);
    expect((await preflight("/codex/rename", "POST")).status).toBe(403);
  });
  it("issues bearer only at bootstrap, never cookies, and requires desktop approval and CSRF", async () => {
    const response = await bootstrap();
    expect(bearer).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect((await http("/access")).data.bearerToken).toBeUndefined();
    expect((await http("/catalog")).status).toBe(401);
    expect(
      (await http("/pair", { "X-CSRF-Token": "wrong" }, "POST", { code: "12345678", name: "test" }))
        .status,
    ).toBe(403);
    const id = await pair();
    expect((await http("/catalog")).status).toBe(200);
    expect((await http("/send", {}, "POST", {})).status).toBe(403);
    const saved = await readFile(join(dir, "web-access.json"), "utf8");
    expect(saved).not.toContain(bearer);
    expect(saved).toContain(`${HOSTED_ORIGIN}|http://192.168.20.10:${port}`);
    expect(
      (await http("/catalog", { Authorization: "", Cookie: `ak_web_local=${bearer}` })).status,
    ).toBe(401);
    await service.request({ operation: "revoke", id });
    expect((await http("/catalog")).status).toBe(401);
    expect((await http("/access")).data.status).toBe("ended");
  });
  it("exposes catalog source failures for currently registered projects over LAN", async () => {
    await bootstrap();
    await pair();
    const visible = { workspaceId: "workspace", agent: "devin" };
    const removed = { workspaceId: "removed", agent: "devin" };
    const catalog = {
      events: [],
      complete: false,
      workspaces: [{ id: "workspace", name: "Fixture", path: join(dir, "fixture") }],
      sessions: [],
      incompleteSources: [visible, removed],
      sourceIssues: [
        { ...visible, reasons: [REMOTE_ERROR_CODES.devinSourceChanged] },
        { ...removed, reasons: [REMOTE_ERROR_CODES.devinSourceBusy] },
      ],
    };
    runtime.mockResolvedValue(catalog);
    const response = await http("/catalog");
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({
      complete: false,
      incompleteSources: [visible],
      sourceIssues: [{ ...visible, reasons: [REMOTE_ERROR_CODES.devinSourceChanged] }],
    });
  });
  it("serves LAN catalog reads during write admission and still rejects malformed tokens", async () => {
    await bootstrap();
    await pair();
    shared.admission = true;
    expect((await http("/catalog")).status).toBe(200);
    expect(runtime).toHaveBeenCalledWith(expect.objectContaining({ operation: "catalog" }));
    const calls = runtime.mock.calls.length;
    expect((await http("/access", { Authorization: "Bearer invalid" })).status).toBe(401);
    expect(runtime).toHaveBeenCalledTimes(calls);
  });
  it("refuses plaintext without confirmation and does not migrate unavailable addresses", async () => {
    await expect(
      service.request({
        operation: "configure",
        enabled: true,
        port,
        externalOrigin: HOSTED_ORIGIN,
        experimentalEnabled: false,
        lanAddress: "192.168.20.10",
        allowPlaintext: false,
      }),
    ).rejects.toThrow("plaintext_confirmation_required");
    addresses = [];
    // Each status read is one address check; the first two misses keep the listener.
    for (let check = 1; check < 3; check++)
      expect((await service.request({ operation: "status" })).running).toBe(true);
    const status = await service.request({ operation: "status" });
    expect(status.running).toBe(false);
    expect(status.error).toBe("lan_address_unavailable");
    expect(status.connectionUrl).toBeUndefined();
  });
  it("checks LAN addresses every 30 seconds and releases the timer after three consecutive misses", async () => {
    const config = (await service.request({ operation: "status" })).config;
    const schedule = vi.spyOn(globalThis, "setInterval");
    const cancel = vi.spyOn(globalThis, "clearInterval");
    await service.request({ operation: "configure", ...config });
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 30_000);
    const timer = schedule.mock.results[0].value;
    await bootstrap();
    const deviceId = await pair();
    // A VPN/TUN switch can briefly drop the address from the interface list.
    addresses = [];
    await service.checkLanAddress();
    await service.checkLanAddress();
    // Requests in the gap are refused, but they do not stop the listener either.
    expect((await http("/info")).status).toBe(503);
    expect(cancel).not.toHaveBeenCalledWith(timer);
    addresses = [{ name: "fixture", address: "192.168.20.10" }];
    await service.checkLanAddress();
    addresses = [];
    await service.checkLanAddress();
    await service.checkLanAddress();
    expect(cancel).not.toHaveBeenCalledWith(timer);
    await service.checkLanAddress();
    expect(cancel).toHaveBeenCalledWith(timer);
    const status = await service.request({ operation: "status" });
    expect(status.running).toBe(false);
    expect(status.error).toBe("lan_address_unavailable");
    expect(status.devices.map(({ id }) => id)).toEqual([deviceId]);
    expect(managed).not.toHaveBeenCalled();
  });
  it("invalidates LAN pairings when configuration clears them", async () => {
    await bootstrap();
    const deviceId = await pair();
    const { config } = await service.request({ operation: "status" });
    const before = readGrantEpochs(service, bearer);
    const stream = await changeDuringStream(async () => {
      const reset = await service.request({ operation: "configure", ...config });
      expect(reset.devices).toEqual([]);
    });
    const after = readGrantEpochs(service, bearer);
    expect(after[0]).not.toBe(before[0]);
    expect(after[2]).toBe(before[2] + 1);
    expect(stream).toContain("event: access-ended");
    expect((await http("/catalog")).status).toBe(401);
    expect(managed).toHaveBeenCalledExactlyOnceWith({
      operation: "schedule-invalidate",
      deviceId,
      authorizationSource: "lan-pairing-reset",
    });
  });
  it("ends LAN access and in-flight reads when disabling cannot save the damaged snapshot", async () => {
    await bootstrap();
    const deviceId = await pair();
    const { config } = await service.request({ operation: "status" });
    const configuration = join(dir, "web-access.json");
    const broken = Buffer.from('{"credentials":');
    let startRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      startRead = resolve;
    });
    let finishRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });

    const stream = await changeDuringStream(async () => {
      runtime.mockImplementationOnce(async () => {
        startRead();
        await readGate;
        return { events: [] };
      });
      const read = http("/catalog");
      let duringShutdown: Awaited<typeof read> | undefined;
      managed.mockImplementationOnce(async () => {
        finishRead();
        duringShutdown = await read;
        return {};
      });
      try {
        await readStarted;
        await writeFile(configuration, broken);
        await expect(
          service.request({ operation: "configure", ...config, enabled: false }),
        ).rejects.toThrow(REMOTE_ERROR_CODES.invalidSavedConfiguration);
        expect(duringShutdown).toMatchObject({
          status: 401,
          data: { error: REMOTE_ERROR_CODES.accessEnded },
        });
      } finally {
        finishRead();
        await read.catch(() => undefined);
      }
    });
    expect(stream).toContain("event: access-ended");
    expect(await service.request({ operation: "status" })).toMatchObject({
      running: false,
      devices: [],
      config: { enabled: false },
      error: REMOTE_ERROR_CODES.invalidSavedConfiguration,
    });
    expect(managed).toHaveBeenCalledExactlyOnceWith({
      operation: "schedule-invalidate",
      deviceId,
      authorizationSource: "lan-pairing-reset",
    });
    await expect(http("/access")).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(await readFile(configuration)).toEqual(broken);
  });
  it("restores only its own persisted backend-bound bearer credentials", async () => {
    await bootstrap();
    await pair();
    await service.shutdown();
    service = new WebAccessService({
      mode: "lan",
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      addresses: () => addresses,
      sharedControl: shared,
    });
    await service.initialize();
    expect((await http("/access")).data.status).toBe("approved");
    expect((await http("/access")).data.bearerToken).toBeUndefined();
    expect((await http("/catalog")).status).toBe(200);
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: HOSTED_ORIGIN,
      experimentalEnabled: false,
      lanAddress: "192.168.20.10",
      allowPlaintext: true,
    });
    expect((await http("/access")).status).toBe(401);
  });
  it("ends streams as unavailable on runtime restart without revoking credentials", async () => {
    await bootstrap();
    await pair();
    const previousBoot = bootId;
    const before = readGrantEpochs(service, bearer);
    const stream = await changeDuringStream(() => service.runtimeUnavailable());
    expect(stream).toContain("event: session-event");
    expect(stream).toContain("event: unavailable");
    expect(stream).not.toContain("event: access-ended");
    const access = await http("/access");
    expect(access.data.status).toBe("approved");
    expect(access.data.bootId).not.toBe(previousBoot);
    const after = readGrantEpochs(service, bearer);
    expect(after[0]).not.toBe(before[0]);
    expect(after.slice(1)).toEqual(before.slice(1));
    expect(managed).not.toHaveBeenCalled();
    expect(access.data.bearerToken).toBeUndefined();
    expect((await http("/catalog")).status).toBe(200);
  });
  it("preserves shared request identity without blocking a distinct LAN send", async () => {
    await service.shutdown();
    service = new WebAccessService({
      mode: "lan",
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      addresses: () => addresses,
      sharedControl: shared,
      verifiedExperimental: true,
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: HOSTED_ORIGIN,
      experimentalEnabled: true,
      lanAddress: "192.168.20.10",
      allowPlaintext: true,
    });
    await bootstrap();
    const code = (await service.request({ operation: "generate-code" })).code!.value;
    const paired = await http("/pair", {}, "POST", { code, name: "control fixture" });
    await service.request({
      operation: "approve",
      id: paired.data.pending.id,
      send: true,
      approve: true,
    });
    shared.requests.add("request-from-loopback");
    const duplicate = await http("/send", {}, "POST", {
      bootId,
      sessionId: "session",
      requestId: "request-from-loopback",
      expectedRevision: 1,
      text: "hello",
    });
    expect(duplicate.data.error).toBe("duplicate_request");
    expect(runtime).not.toHaveBeenCalled();
    shared.receiptObservation.observe(
      {
        requestId: "request-from-loopback",
        sessionId: "session",
        deviceId: paired.data.pending.id,
        operation: "send",
      },
      async () => false,
    );
    const current = {
      events: [],
      runtimeBootId: "runtime",
      revision: 1,
      status: "idle",
      sendEnabled: true,
      accepted: true,
    };
    runtime.mockResolvedValueOnce(current).mockResolvedValueOnce(current);
    const next = await http("/send", {}, "POST", {
      bootId,
      sessionId: "session",
      requestId: "another-request",
      expectedRevision: 1,
      text: "hello",
    });
    expect(next.status).toBe(200);
    expect(runtime).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "send", requestId: "another-request" }),
    );
  });
  it.each([false, true])(
    "coordinates two paired transports across preflight (revoked: %s)",
    async (revoke) => {
      let enterPreflight!: () => void;
      const entered = new Promise<void>((resolve) => {
        enterPreflight = resolve;
      });
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      let first = true;
      const owner = vi.fn(async (input: unknown): Promise<unknown> => {
        const params = input as { operation: string; requestId?: string };
        if (params.operation === "catalog")
          return {
            workspaces: [{ id: "workspace", name: "Workspace", path: dir }],
            sessions: [{ id: "shared-session", workspace_id: "workspace" }],
          };
        if (params.operation === "live") {
          if (first) {
            first = false;
            enterPreflight();
            await preflight;
          }
          return {
            runtimeBootId: "fixture-runtime",
            revision: 1,
            status: "idle",
            sendEnabled: true,
          };
        }
        // A new request has a separate outcome, even after an ambiguous reply.
        return { accepted: params.requestId !== "first-local" };
      });
      const reservation = createServer();
      await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
      const localPort = (reservation.address() as { port: number }).port;
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      const local = new WebAccessService({
        dataDir: join(dir, "local"),
        staticDir: dir,
        runtimeRequest: owner,
        sharedControl: shared,
        verifiedExperimental: true,
      });
      let localCookie = "";
      let localCsrf = "";
      let localBoot = "";
      async function localHttp(path: string, body?: unknown) {
        const response = await fetch(`http://127.0.0.1:${localPort}/api/web/v1${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            Cookie: localCookie,
            Origin: `http://127.0.0.1:${localPort}`,
            ...(body
              ? {
                  "Content-Type": "application/json",
                  "X-CSRF-Token": localCsrf,
                  "X-AgentKib-Protocol": "2",
                }
              : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        return {
          status: response.status,
          headers: response.headers,
          data: (await response.json()) as Record<string, any>,
        };
      }
      try {
        await local.initialize();
        await local.request({
          operation: "configure",
          enabled: true,
          port: localPort,
          externalOrigin: "",
          experimentalEnabled: true,
          allowedWorkspaceIds: ["workspace"],
        });
        const access = await localHttp("/access");
        localCookie = access.headers.get("set-cookie")!.split(";")[0];
        localCsrf = access.data.csrfToken;
        localBoot = access.data.bootId;
        const localDevice = await approveLegacyBrowser(local, localCookie, {
          send: true,
          approve: true,
        });
        await service.shutdown();
        service = new WebAccessService({
          mode: "lan",
          dataDir: dir,
          staticDir: dir,
          runtimeRequest: owner,
          sharedControl: shared,
          addresses: () => addresses,
          verifiedExperimental: true,
        });
        await service.initialize();
        await service.request({
          operation: "configure",
          enabled: true,
          port,
          externalOrigin: HOSTED_ORIGIN,
          experimentalEnabled: true,
          lanAddress: "192.168.20.10",
          allowPlaintext: true,
        });
        await bootstrap();
        const lanCode = (await service.request({ operation: "generate-code" })).code!.value;
        const lanPair = await http("/pair", {}, "POST", { code: lanCode, name: "LAN fixture" });
        await service.request({
          operation: "approve",
          id: lanPair.data.pending.id,
          send: true,
          approve: true,
        });
        const body = {
          sessionId: "shared-session",
          requestId: "first-local",
          expectedRevision: 1,
          text: "fixture",
        };
        const pending = localHttp("/send", { ...body, bootId: localBoot });
        await entered;
        const competing = await http("/send", {}, "POST", {
          ...body,
          requestId: "lan-competing",
          bootId,
        });
        expect(competing.status).toBe(409);
        expect(competing.data.error).toBe("operation_busy");
        expect(owner).toHaveBeenCalledTimes(1);
        if (revoke) await local.request({ operation: "revoke", id: localDevice });
        releasePreflight();
        const firstResult = await pending;
        expect(firstResult.status).toBe(revoke ? 401 : 502);
        expect(
          owner.mock.calls.filter(
            ([input]) => (input as { operation: string }).operation === "send",
          ),
        ).toHaveLength(revoke ? 0 : 1);
        const duplicate = await http("/send", {}, "POST", { ...body, bootId });
        expect(duplicate.data.error).toBe("duplicate_request");
        if (!revoke) {
          for (const live of [
            await localHttp("/live?sessionId=shared-session"),
            await http("/live?sessionId=shared-session"),
          ]) {
            expect(live.data.status).toBe("idle");
            expect(live.data.sendEnabled).toBe(true);
          }
          for (const reply of [
            await localHttp("/send", { ...body, requestId: "local-next", bootId: localBoot }),
            await http("/send", {}, "POST", { ...body, requestId: "lan-next", bootId }),
          ]) {
            expect(reply.status).toBe(200);
          }
        }
        if (!revoke) expect(shared.receiptObservation.get(body.requestId)).toBeDefined();
      } finally {
        releasePreflight();
        await local.shutdown();
      }
    },
  );
});
