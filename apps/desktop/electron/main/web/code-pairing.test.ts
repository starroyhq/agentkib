// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { link, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ConversationHub } from "../conversation-hub";
import { createWebControlState, WebAccessService, type WebConfig } from "./service";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import type { Credential } from "./access-state";
import type { ClaudeScheduledSession } from "./claude-scheduler";

const storageFailure = vi.hoisted(() => ({
  renameTarget: "",
  openTarget: "",
  writeTarget: "",
  beforeRename: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (
      source: Parameters<typeof actual.rename>[0],
      target: Parameters<typeof actual.rename>[1],
    ) => {
      await storageFailure.beforeRename?.(String(target));
      if (String(target) === storageFailure.renameTarget) throw new Error("Fixture rename failed");
      return actual.rename(source, target);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (String(args[0]) === storageFailure.openTarget) throw new Error("Fixture open failed");
      const handle = await actual.open(...args);
      if (String(args[0]) === storageFailure.writeTarget)
        vi.spyOn(handle, "writeFile").mockRejectedValueOnce(new Error("Fixture write failed"));
      return handle;
    },
  };
});

describe("same-origin one-time code full authorization", () => {
  let service: WebAccessService;
  let dir: string;
  let origin: string;
  let config: WebConfig;
  let workspaces: { id: string; name: string; path: string }[];
  const runtime = vi.fn(async (input: unknown): Promise<unknown> => {
    const params = input as { operation: string; requestId?: string };
    if (params.operation === "catalog")
      return {
        workspaces,
        sessions: workspaces.map((w) => ({
          id: `session-${w.id}`,
          agent: "codex",
          workspace_id: w.id,
        })),
      };
    if (params.operation === "live")
      return {
        executionMode: "codex-managed",
        workspaceId: "first",
        runtimeBootId: "runtime",
        revision: 1,
        status: "idle",
        sendEnabled: true,
        stopEnabled: false,
        approvals: [],
        questions: [],
      };
    if (params.operation === "capabilities")
      return { executionMode: "codex-managed", features: { rename: { available: true } } };
    return { accepted: true, requestId: params.requestId };
  });
  const managed = vi.fn(async (input: unknown): Promise<unknown> => {
    const params = input as { operation: string; requestId?: string };
    return params.operation === "options"
      ? { available: true }
      : { accepted: true, requestId: params.requestId };
  });
  const attention = vi.fn();
  async function browser() {
    const initial = await fetch(`${origin}/api/web/v1/access`);
    const access = await initial.json();
    const cookie = initial.headers.get("set-cookie")!.split(";")[0];
    return {
      cookie,
      access,
      async api(path: string, body?: unknown) {
        const response = await fetch(`${origin}/api/web/v1/${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Cookie: cookie,
            Origin: origin,
            "X-CSRF-Token": access.csrfToken,
            "X-AgentKib-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, data: await response.json() };
      },
    };
  }
  async function code() {
    return (await service.request({ operation: "generate-code" })).code!.value;
  }
  async function restart(
    scheduling?: Pick<
      ConstructorParameters<typeof WebAccessService>[0],
      "claudeManagedRequest" | "enableClaudeScheduler" | "sharedControl" | "verifiedClaudeManaged"
    >,
  ) {
    await service.shutdown();
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      managedRequest: managed,
      workspaceRequest: async () => workspaces,
      verifiedCodex: true,
      ...scheduling,
    });
    await service.initialize();
  }
  beforeEach(async () => {
    runtime.mockClear();
    managed.mockClear();
    attention.mockClear();
    dir = await mkdtemp(join(tmpdir(), "ak-code-access-"));
    await writeFile(join(dir, "result.txt"), "authorized result");
    const listener = createServer();
    await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((r) => listener.close(() => r()));
    origin = `http://127.0.0.1:${port}`;
    workspaces = [{ id: "first", name: "First", path: dir }];
    service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      runtimeRequest: runtime,
      managedRequest: managed,
      conversationHub: new ConversationHub(async () => ({
        subscriptionId: randomUUID(),
        events: [],
        cursor: "cursor",
      })),
      workspaceRequest: async () => workspaces,
      verifiedCodex: true,
      onPairingRequested: attention,
    });
    await service.initialize();
    config = {
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: false,
      allowedWorkspaceIds: [],
    };
    await service.request({ operation: "configure", ...config });
  });
  afterEach(async () => {
    await service.shutdown();
    await rm(dir, { recursive: true, force: true });
    storageFailure.renameTarget = storageFailure.openTarget = storageFailure.writeTarget = "";
    storageFailure.beforeRename = undefined;
    vi.restoreAllMocks();
  });

  it("grants every operation without a second approval and follows newly registered workspaces", async () => {
    const b = await browser();
    const result = await b.api("pair", { code: await code(), name: "Phone" });
    expect(result.status).toBe(200);
    expect(result.data.status).toBe("approved");
    expect(result.data.device).toMatchObject({
      accessMode: "full",
      send: true,
      approve: true,
      manage: true,
      files: true,
      attachments: true,
      advancedControl: true,
      organize: true,
      settings: true,
      extendedApproval: true,
    });
    expect((await b.api("access")).data).toMatchObject({
      status: "approved",
      pairingMode: "code",
      experimentalEnabled: true,
    });
    expect(attention).not.toHaveBeenCalled();
    expect((await service.request({ operation: "status" })).pending).toEqual([]);
    expect((await b.api("files/workspaces")).data.workspaces).toEqual([
      { id: "first", name: "First" },
    ]);
    expect((await b.api("live?sessionId=session-first")).data.sendEnabled).toBe(true);
    expect(
      (await b.api("codex/capabilities?sessionId=session-first")).data.features.rename.available,
    ).toBe(true);
    workspaces.push({ id: "later", name: "Later", path: dir });
    expect((await b.api("managed/options")).data.workspaces).toHaveLength(2);
    expect((await b.api("files/workspaces")).data.workspaces).toHaveLength(2);
    const create = await b.api("managed/create", {
      workspaceId: "later",
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(create.status).toBe(200);
    expect(managed).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: "later", policyId: "workspace-write-on-request" }),
    );
    // With full access a session can start with another policy, as its settings could change.
    const fullAccess = await b.api("managed/create", {
      workspaceId: "later",
      bootId: b.access.bootId,
      requestId: randomUUID(),
      policyId: "full-access-on-request",
    });
    expect(fullAccess.status).toBe(200);
    expect(managed).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: "later", policyId: "full-access-on-request" }),
    );
    const send = await b.api("send", {
      sessionId: "session-first",
      text: "test",
      expectedRevision: 1,
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(send.status).toBe(200);
    expect(runtime).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "send", experimentalEnabled: true }),
    );
  });

  it("grants a read-only code history and files but rejects every write", async () => {
    const b = await browser();
    const status = await service.request({ operation: "generate-code", access: "read" });
    expect(status.code!.access).toBe("read");
    const result = await b.api("pair", { code: status.code!.value, name: "Tablet" });
    expect(result.status).toBe(200);
    expect(result.data.device).toMatchObject({
      accessMode: "full",
      files: true,
      send: false,
      approve: false,
      manage: false,
      attachments: false,
      advancedControl: false,
      organize: false,
      settings: false,
      extendedApproval: false,
    });
    expect((await service.request({ operation: "status" })).devices[0].accessLevel).toBe("read");
    expect((await b.api("catalog")).status).toBe(200);
    expect((await b.api("files/workspaces")).data.workspaces).toEqual([
      { id: "first", name: "First" },
    ]);
    const send = await b.api("send", {
      sessionId: "session-first",
      text: "test",
      expectedRevision: 1,
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(send.status).toBe(403);
    const create = await b.api("managed/create", {
      workspaceId: "first",
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(create.status).toBe(403);
    expect(managed).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "create" }));
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
  });

  it("rejects every read-only control and advanced read, not just send and create", async () => {
    const b = await browser();
    const status = await service.request({ operation: "generate-code", access: "read" });
    await b.api("pair", { code: status.code!.value, name: "Tablet" });
    runtime.mockClear();
    const base = {
      sessionId: "session-first",
      expectedRevision: 1,
      bootId: b.access.bootId,
      requestId: randomUUID(),
    };
    const writes: [string, Record<string, unknown>][] = [
      ["approve", { ...base, approvalId: "approval", decision: "accept" }],
      ["answer", { ...base, questionId: "question", answers: {} }],
      ["stop", base],
      ["codex/rename", { ...base, title: "Renamed" }],
      ["codex/goal-set", { ...base, intent: "start", objective: "Ship it" }],
      ["managed/release", base],
      ["attachments?sessionId=session-first&name=a.txt&mime=text/plain", { data: "x" }],
      ["attachments/delete", { sessionId: "session-first", id: "attachment" }],
    ];
    for (const [path, body] of writes)
      expect({ path, status: (await b.api(path, body)).status }).toEqual({ path, status: 403 });
    for (const path of [
      "codex/session-settings?sessionId=session-first",
      "codex/goals?sessionId=session-first",
      "codex/context-options?sessionId=session-first",
    ])
      expect({ path, status: (await b.api(path)).status }).toEqual({ path, status: 403 });
    // 被拒绝的请求一个都不能到达 runtime / managed。
    const reached = runtime.mock.calls.map(([input]) => (input as { operation: string }).operation);
    expect(reached.filter((operation) => !["catalog", "live"].includes(operation))).toEqual([]);
    expect(managed).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "release" }));
  });

  it("changes a paired device between read-only and full access from the desktop", async () => {
    const b = await browser();
    const paired = await b.api("pair", {
      code: (await service.request({ operation: "generate-code", access: "read" })).code!.value,
      name: "Tablet",
    });
    const id = paired.data.device.id;
    const send = () =>
      b.api("send", {
        sessionId: "session-first",
        text: "test",
        expectedRevision: 1,
        bootId: b.access.bootId,
        requestId: randomUUID(),
      });
    expect((await send()).status).toBe(403);

    const upgraded = await service.request({ operation: "set-access", id, access: "full" });
    expect(upgraded.devices[0]).toMatchObject({ id, accessLevel: "full", send: true });
    expect((await send()).status).toBe(200);

    await service.request({ operation: "set-access", id, access: "read" });
    expect((await send()).status).toBe(403);
    const saved = JSON.parse(await readFile(join(dir, "web-access.json"), "utf8"));
    expect(saved.credentials[0].device).toMatchObject({ id, send: false, files: true });
  });

  it("drops a browser's live stream without ending access when its level changes", async () => {
    const b = await browser();
    const paired = await b.api("pair", {
      code: (await service.request({ operation: "generate-code", access: "read" })).code!.value,
      name: "Tablet",
    });
    const stream = await fetch(
      `${origin}/api/web/v1/stream?sessionId=session-first&protocolVersion=2`,
      {
        headers: { Cookie: b.cookie, Origin: origin, "X-CSRF-Token": b.access.csrfToken },
      },
    );
    expect(stream.status).toBe(200);
    const body = stream.text();
    await service.request({ operation: "set-access", id: paired.data.device.id, access: "full" });
    // 流被关闭（text() 才会结束），但不能带 access-ended，否则浏览器会当成被注销。
    expect(await body).not.toContain("access-ended");
    expect((await b.api("access")).data).toMatchObject({
      status: "approved",
      device: { send: true },
    });
  });

  it.each([true, false])(
    "keeps artifact tickets and closes the old stream only after a successful save (%s)",
    async (saved) => {
      const b = await browser();
      const paired = await b.api("pair", { code: await code(), name: "Phone" });
      const id = paired.data.device.id;
      const files = await b.api("files/list?workspaceId=first");
      const entry = files.data.entries.find((item: { name: string }) => item.name === "result.txt");
      const ticket = await b.api("artifact-tickets", {
        workspaceId: "first",
        artifactId: entry.id,
      });
      expect(ticket.status).toBe(200);
      const download = async () => {
        const response = await fetch(ticket.data.url);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("authorized result");
      };
      await download();

      const controller = new AbortController();
      const stream = await fetch(
        `${origin}/api/web/v1/stream?sessionId=session-first&protocolVersion=2`,
        { headers: { Cookie: b.cookie }, signal: controller.signal },
      );
      expect(stream.status).toBe(200);
      const streams = (service as unknown as { streams: Map<unknown, unknown> }).streams;
      expect(streams.size).toBe(1);
      let startSave!: () => void;
      let finishSave!: () => void;
      const writing = new Promise<void>((resolve) => (startSave = resolve));
      const resume = new Promise<void>((resolve) => (finishSave = resolve));
      const target = join(dir, "web-access.json");
      storageFailure.beforeRename = async (path) => {
        if (path !== target) return;
        startSave();
        await resume;
      };
      storageFailure.renameTarget = saved ? "" : target;
      const change = service.request({ operation: "set-access", id, access: "read" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await writing;
        expect(streams.size).toBe(1);
        await download();
        finishSave();
        if (saved) {
          expect(await change).toBeUndefined();
          expect(await stream.text()).not.toContain("access-ended");
          expect(streams.size).toBe(0);
        } else {
          expect(await change).toMatchObject({ message: "web_state_save_failed" });
          expect(streams.size).toBe(1);
        }
        expect((await b.api("access")).data.device).toMatchObject({ send: !saved, files: true });
        await download();
      } finally {
        controller.abort();
        finishSave();
        await change;
      }
    },
  );

  it("rejects unknown access levels and devices", async () => {
    await expect(
      service.request({ operation: "generate-code", access: "admin" as never }),
    ).rejects.toThrow("invalid_admin_request");
    await expect(
      service.request({ operation: "set-access", id: "missing", access: "full" }),
    ).rejects.toThrow("device_not_found");
  });

  it("rejects invented workspace IDs and removed workspaces, without accepting client paths", async () => {
    const b = await browser();
    await b.api("pair", { code: await code(), name: "Phone" });
    for (const workspaceId of ["missing", "/etc", "../first"])
      expect(
        (
          await b.api("managed/create", {
            workspaceId,
            path: dir,
            bootId: b.access.bootId,
            requestId: randomUUID(),
          })
        ).status,
      ).toBe(403);
    expect(managed).not.toHaveBeenCalled();
    expect((await b.api("files/list?workspaceId=missing")).status).toBe(403);
    expect((await b.api("live?sessionId=arbitrary-native-id")).status).toBe(403);
    workspaces = [];
    expect((await b.api("files/list?workspaceId=first")).status).toBe(403);
    expect(
      (
        await b.api("send", {
          sessionId: "session-first",
          text: "no",
          bootId: b.access.bootId,
          requestId: randomUUID(),
        })
      ).status,
    ).toBe(403);
    expect((await b.api("files/workspaces")).data.workspaces).toEqual([]);
  });

  it("retains legacy scopes and flags when a code is generated and another browser pairs", async () => {
    const legacy = await browser();
    const legacyId = await approveLegacyBrowser(service, legacy.cookie, { files: true });
    const newBrowser = await browser();
    await newBrowser.api("pair", { code: await code(), name: "New" });
    expect((await legacy.api("access")).data).toMatchObject({
      experimentalEnabled: false,
      device: { id: legacyId, send: false, approve: false },
    });
    expect((await legacy.api("access")).data.device.accessMode).toBeUndefined();
    expect((await legacy.api("files/workspaces")).data.workspaces).toEqual([]);
    expect((await legacy.api("managed/options")).status).toBe(403);
    const saved = JSON.parse(await readFile(join(dir, "web-access.json"), "utf8"));
    expect(
      saved.credentials.find((c: { device: { id: string } }) => c.device.id === legacyId).device
        .accessMode,
    ).toBeUndefined();
  });

  it("consumes a code exactly once across simultaneous browsers", async () => {
    const [a, b] = await Promise.all([browser(), browser()]);
    const value = await code();
    const results = await Promise.all([
      a.api("pair", { code: value, name: "A" }),
      b.api("pair", { code: value, name: "B" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect((await service.request({ operation: "status" })).devices).toHaveLength(1);
    expect((await service.request({ operation: "status" })).code).toBeUndefined();
  });

  it("never exposes a grant before durable persistence; failed save preserves code for retry", async () => {
    const b = await browser();
    const value = await code();
    await mkdir(join(dir, "web-access.json.tmp"));
    expect((await b.api("pair", { code: value, name: "Phone" })).status).toBe(500);
    expect((await b.api("access")).data.status).toBe("unpaired");
    expect((await service.request({ operation: "status" })).devices).toEqual([]);
    expect((await service.request({ operation: "status" })).code!.value).toBe(value);
    await rm(join(dir, "web-access.json.tmp"), { recursive: true });
    expect((await b.api("pair", { code: value, name: "Phone" })).status).toBe(200);
  });

  it("checks expiry inside the serialized consumption queue and revokes full access", async () => {
    const b = await browser();
    const value = await code();
    const internals = service as unknown as {
      code: { value: string; expiresAt: number };
      adminQueue: Promise<unknown>;
    };
    internals.code.expiresAt = Date.now() - 1;
    expect((await b.api("pair", { code: value, name: "Phone" })).status).toBe(403);
    const accepted = await b.api("pair", { code: await code(), name: "Phone" });
    await service.request({ operation: "revoke", id: accepted.data.device.id });
    expect((await b.api("access")).data.status).toBe("ended");
    expect((await b.api("files/workspaces")).status).toBe(401);
    expect((await b.api("pair", { code: await code(), name: "Phone" })).status).toBe(409);
  });

  it.each(["stage", "replace"])(
    "preserves revocation across restart after a %s failure",
    async (failure) => {
      const [removed, retained] = await Promise.all([browser(), browser()]);
      const paired = await removed.api("pair", { code: await code(), name: "Old phone" });
      expect((await retained.api("pair", { code: await code(), name: "Other phone" })).status).toBe(
        200,
      );
      const file = join(dir, "web-access.json");
      if (failure === "stage") await mkdir(`${file}.tmp`);
      else storageFailure.renameTarget = file;

      const status =
        failure === "stage"
          ? await service.request({ operation: "revoke", id: paired.data.device.id }).then(
              () => 200,
              () => 500,
            )
          : (await removed.api("logout", {})).status;
      expect((await removed.api("files/workspaces")).status).toBe(401);
      await restart();
      expect((await removed.api("files/workspaces")).status).toBe(401);
      expect((await retained.api("files/workspaces")).status).toBe(200);
      expect(status).toBe(200);
    },
  );

  it.each(["slow invalidation", "failed save"])(
    "isolates expired pairings from other readers and queues during %s",
    async (failure) => {
      const control = createWebControlState();
      let finishInvalidation!: (value: unknown) => void;
      const invalidation = new Promise((resolve) => {
        finishInvalidation = resolve;
      });
      const sessions: ClaudeScheduledSession[] = [];
      const schedule = vi.fn(async (input: unknown): Promise<unknown> => {
        const { operation, authorizationSource } = input as Record<string, unknown>;
        if (operation === "schedule-list") return { sessions };
        if (operation === "schedule-invalidate" && authorizationSource === "pairing-ended")
          return invalidation;
        if (operation === "schedule-prepare")
          return {
            accepted: true,
            permitId: "permit",
            expectedRevision: 1,
            runtimeBootId: "runtime",
          };
        return { accepted: true };
      });
      await restart({
        claudeManagedRequest: schedule,
        enableClaudeScheduler: true,
        sharedControl: control,
        verifiedClaudeManaged: true,
      });
      const scheduler = control.claudeScheduler!;
      const expired = await browser();
      const retained = await browser();
      const pairDevice = async (device: typeof expired, name: string) => {
        const result = await device.api("pair", { code: await code(), name });
        expect(result.status).toBe(200);
        return result.data.device.id as string;
      };
      const expiredId = await pairDevice(expired, "Expired");
      const retainedId = await pairDevice(retained, "Retained");
      for (const deviceId of [retainedId, expiredId])
        sessions.push({
          sessionId: deviceId,
          workspaceId: "first",
          runtimeBootId: "runtime",
          revision: 1,
          paused: false,
          next: { itemId: "queued", requestId: "request", kind: "queue", deviceId },
        });

      const snapshot = join(dir, "web-access.json");
      const staging = `${snapshot}.tmp`;
      if (failure === "failed save") {
        await mkdir(staging);
        storageFailure.openTarget = snapshot;
        finishInvalidation({ accepted: true });
      }
      // Change only the fixture credential so the retained device and listener stay active.
      const { credentials } = service as unknown as { credentials: Credential[] };
      credentials.find(({ device }) => device.id === expiredId)!.expiresAt = Date.now() - 1;
      const tick = scheduler.tick();
      try {
        await vi.waitFor(
          () =>
            expect(schedule).toHaveBeenCalledWith({
              operation: "schedule-invalidate",
              deviceId: expiredId,
              authorizationSource: "pairing-ended",
            }),
          { timeout: 1000 },
        );
        const read = (device: typeof expired) =>
          fetch(`${origin}/api/web/v1/catalog`, {
            headers: { Cookie: device.cookie },
            signal: AbortSignal.timeout(1000),
          });
        const [retainedRead, desktopRead, expiredRead] = await Promise.all([
          read(retained),
          service.localRequest("/catalog"),
          read(expired),
        ]);
        expect(retainedRead.status).toBe(200);
        expect(desktopRead.status).toBe(200);
        expect(expiredRead.status).toBe(401);
        await vi.waitFor(
          () =>
            expect(schedule).toHaveBeenCalledWith(
              expect.objectContaining({ operation: "schedule-dispatch", deviceId: retainedId }),
            ),
          { timeout: 1000 },
        );
        await tick;
        expect(schedule).not.toHaveBeenCalledWith(
          expect.objectContaining({ operation: "schedule-prepare", deviceId: expiredId }),
        );
        expect(schedule).not.toHaveBeenCalledWith(
          expect.objectContaining({ operation: "schedule-pause", deviceId: retainedId }),
        );
        if (failure === "failed save")
          expect(JSON.parse(await readFile(snapshot, "utf8")).credentials).toHaveLength(2);
      } finally {
        finishInvalidation({ accepted: true });
        await tick;
        await service.dispose();
      }
    },
  );

  it.each(["revoke", "logout"])(
    "retries persistence after %s fails on every write path",
    async (operation) => {
      const removed = await browser();
      const paired = await removed.api("pair", { code: await code(), name: "Phone" });
      const revoke = async () =>
        operation === "logout"
          ? (await removed.api("logout", {})).status
          : service.request({ operation: "revoke", id: paired.data.device.id }).then(
              () => 200,
              (error) => {
                expect(error).toMatchObject({ message: "web_state_save_failed" });
                return 500;
              },
            );
      const file = join(dir, "web-access.json");
      storageFailure.openTarget = file;
      await mkdir(`${file}.tmp`);
      expect(await revoke()).toBe(500);
      expect((await removed.api("files/workspaces")).status).toBe(401);

      storageFailure.openTarget = "";
      // The original write path is still unavailable and the device is already gone in memory.
      expect(await revoke()).toBe(200);
      await restart();
      expect((await removed.api("files/workspaces")).status).toBe(401);
    },
  );

  it("does not rewrite a linked snapshot when the normal save fails", async () => {
    const b = await browser();
    const paired = await b.api("pair", { code: await code(), name: "Phone" });
    const file = join(dir, "web-access.json");
    const other = join(dir, "another-file");
    await link(file, other);
    const original = await readFile(other, "utf8");
    await mkdir(`${file}.tmp`);
    await expect(
      service.request({ operation: "revoke", id: paired.data.device.id }),
    ).rejects.toThrow("web_state_save_failed");
    expect(await readFile(other, "utf8")).toBe(original);
    expect((await b.api("files/workspaces")).status).toBe(401);
  });

  it("loads no credentials if writing fails after removing the old snapshot contents", async () => {
    const b = await browser();
    const paired = await b.api("pair", { code: await code(), name: "Phone" });
    const file = join(dir, "web-access.json");
    storageFailure.writeTarget = file;
    await mkdir(`${file}.tmp`);
    await expect(
      service.request({ operation: "revoke", id: paired.data.device.id }),
    ).rejects.toThrow("web_state_save_failed");
    await restart();
    expect(await service.request({ operation: "status" })).toMatchObject({
      running: false,
      devices: [],
      error: "invalid_saved_configuration",
    });
  });

  it("recovers a lost success response with the same cookie across a service restart", async () => {
    const b = await browser();
    // The transport may lose this response; recovery only reads /access, never replays /pair.
    await b.api("pair", { code: await code(), name: "Phone" });
    const before = (await b.api("access")).data.device;
    await restart();
    const recovered = (await b.api("access")).data;
    expect(recovered).toMatchObject({
      status: "approved",
      device: { id: before.id, accessMode: "full" },
    });
    expect((await service.request({ operation: "status" })).devices).toHaveLength(1);
    expect((await service.request({ operation: "status" })).code).toBeUndefined();
    expect((await b.api("files/workspaces")).data.workspaces).toHaveLength(1);
  });

  it("keeps new authorization invisible until its save finishes", async () => {
    const b = await browser();
    const value = await code();
    const internals = service as unknown as { save: (...args: unknown[]) => Promise<void> };
    const original = internals.save.bind(service);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(internals, "save").mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      await original(...args);
    });
    const pairing = b.api("pair", { code: value, name: "Phone" });
    await started;
    expect((await b.api("access")).data.status).toBe("unpaired");
    expect((await b.api("files/workspaces")).status).toBe(401);
    release();
    expect((await pairing).status).toBe(200);
    expect((await b.api("access")).data.status).toBe("approved");
  });

  it("does not share full and legacy control projections", async () => {
    const legacy = await browser();
    await approveLegacyBrowser(service, legacy.cookie, { send: true });
    const full = await browser();
    await full.api("pair", { code: await code(), name: "Full" });
    const [restricted, allowed] = await Promise.all([
      legacy.api("live?sessionId=session-first"),
      full.api("live?sessionId=session-first"),
    ]);
    expect(restricted).toMatchObject({
      status: 200,
      data: { status: "unavailable", sendEnabled: false, reason: "workspace_not_authorized" },
    });
    expect(allowed.data.sendEnabled).toBe(true);
    expect((await legacy.api("files/workspaces")).status).toBe(403);
    expect((await full.api("files/workspaces")).status).toBe(200);
  });

  it("retains native revision and pending-approval checks for full credentials", async () => {
    const b = await browser();
    await b.api("pair", { code: await code(), name: "Phone" });
    const stale = await b.api("send", {
      sessionId: "session-first",
      text: "no",
      expectedRevision: 0,
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(stale.status).toBe(409);
    expect(stale.data.error).toBe("stale_state");
    const absent = await b.api("approve", {
      sessionId: "session-first",
      approvalId: 7,
      turnId: "turn",
      decision: "accept",
      expectedRevision: 1,
      bootId: b.access.bootId,
      requestId: randomUUID(),
    });
    expect(absent.status).toBe(409);
    expect(absent.data.error).toBe("approval_unavailable");
    expect(
      runtime.mock.calls.some(([input]) =>
        ["send", "approve"].includes((input as { operation: string }).operation),
      ),
    ).toBe(false);
  });

  it("preserves the host acceptance-session restriction for full credentials", async () => {
    const internal = service as unknown as { options: { acceptanceSessionId?: string } };
    internal.options.acceptanceSessionId = "a".repeat(64);
    const b = await browser();
    await b.api("pair", { code: await code(), name: "Phone" });
    expect(
      (
        await b.api("send", {
          sessionId: "session-first",
          bootId: b.access.bootId,
          requestId: randomUUID(),
        })
      ).data.error,
    ).toBe("session_control_not_allowed");
    expect(
      (
        await b.api("managed/create", {
          workspaceId: "first",
          bootId: b.access.bootId,
          requestId: randomUUID(),
        })
      ).data.error,
    ).toBe("session_control_not_allowed");
    expect(
      (await b.api("codex/capabilities?sessionId=session-first")).data.features.rename.available,
    ).toBe(false);
    expect(managed).not.toHaveBeenCalled();
  });

  it("keeps native host verification mandatory even with a full credential", async () => {
    const internal = service as unknown as { options: { verifiedCodex: boolean } };
    internal.options.verifiedCodex = false;
    const b = await browser();
    await b.api("pair", { code: await code(), name: "Phone" });
    expect((await b.api("access")).data.experimentalEnabled).toBe(false);
    expect((await b.api("managed/options")).status).toBe(403);
    expect((await b.api("files/workspaces")).status).toBe(200);
  });
});
