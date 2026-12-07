// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { WebAccessService, createWebControlState } from "./service";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import { RuntimeRequestError } from "../runtime-host";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("read receipt host boundary", () => {
  let directory: string;
  let service: WebAccessService;
  let origin: string;
  let cookie = "",
    csrf = "",
    owner: string | undefined;
  let registered = true;
  let targetedRegistration = false;
  let state = { status: "unread", version: "native:one" };
  let control: ReturnType<typeof createWebControlState>;
  const onNotificationRead = vi.fn();
  const workspaceRequest = vi.fn(async () =>
    registered ? [{ id: "w", name: "Workspace", path: directory }] : [],
  );
  const runtime = vi.fn(async (params: unknown): Promise<unknown> => {
    const input = params as { operation: string; sessionId?: string };
    if (input.operation === "catalog-scope")
      return {
        handled: true,
        session:
          input.sessionId === "s" && (!targetedRegistration || registered)
            ? {
                id: "s",
                workspace_id: "w",
                agent: "claude-code",
                ...(targetedRegistration ? { workspaceRegistered: true } : {}),
              }
            : null,
      };
    if (input.operation === "catalog")
      return {
        workspaces: [{ id: "w" }],
        sessions: [{ id: "s", workspace_id: "w", agent: "claude-code" }],
      };
    if (input.operation === "read-state" || input.operation === "read-state-update")
      return { readState: state };
    throw new Error("unexpected operation");
  });
  const implementation = runtime.getMockImplementation()!;
  async function http(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${origin}/api/web/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "X-CSRF-Token": csrf }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      data: (await response.json()) as Record<string, unknown>,
      response,
    };
  }
  beforeEach(async () => {
    owner = undefined;
    registered = true;
    targetedRegistration = false;
    workspaceRequest.mockClear();
    onNotificationRead.mockClear();
    state = { status: "unread", version: "native:one" };
    runtime.mockReset().mockImplementation(implementation);
    control = createWebControlState();
    directory = await mkdtemp(join(tmpdir(), "agentkib-read-state-host-"));
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    service = new WebAccessService({
      dataDir: directory,
      staticDir: directory,
      runtimeRequest: runtime,
      sharedControl: control,
      supportsCatalogScope: true,
      desktopOrigin: "app://bundle",
      workspaceRequest,
      onNotificationRead,
      account: {
        signedIn: () => !!owner,
        accountId: () => owner,
        ensureDeviceOwner: async () => undefined,
        registerDevice: async () => ({}),
      },
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      allowedWorkspaceIds: ["w"],
      experimentalEnabled: false,
    });
    cookie = "";
    const access = await http("/access");
    cookie = access.response.headers.get("set-cookie")!.split(";")[0];
    csrf = access.data.csrfToken as string;
    await approveLegacyBrowser(service, cookie, { send: false, approve: false });
  });
  afterEach(async () => {
    await service.shutdown();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });
  const ack = { sessionId: "s", expectedVersion: "native:one", seenResultId: "turn-one" };

  it("lets read-only devices acknowledge without business admission, receipts or controls", async () => {
    control.admissionState.arbiter.tryAcquireAutomatic({
      operation: "send",
      startedAt: Date.now(),
    });
    runtime.mockClear();
    expect((await http("/read-state?sessionId=s")).status).toBe(200);
    const response = await http("/read-state", ack);
    expect(response).toMatchObject({ status: 200, data: { readState: state } });
    expect(response.data.controlOutcome).toBeUndefined();
    expect(runtime).toHaveBeenCalledWith({
      operation: "read-state-update",
      ...ack,
      readerScope: "local",
    });
    expect(runtime.mock.calls.map(([input]) => (input as { operation: string }).operation)).toEqual(
      [
        "catalog-scope",
        "read-state",
        "catalog-scope",
        "catalog-scope",
        "read-state-update",
        "catalog-scope",
      ],
    );
    expect(control.requests.size).toBe(0);
    expect(control.active.size).toBe(0);
    expect(control.receiptObservation.size).toBe(0);
    expect(control.admissionState.arbiter.holder?.operation).toBe("send");
  });

  it("advertises explicit marks to approved readers and maps them to the same account scope", async () => {
    expect((await http("/access", undefined, { Cookie: "" })).data).not.toHaveProperty(
      "readStateMarkVersion",
    );
    expect((await http("/access")).data).toMatchObject({
      status: "approved",
      readStateMarkVersion: 1,
    });
    owner = "owner-account";
    expect(await service.localRequest("/access")).toMatchObject({
      status: 200,
      body: { readStateMarkVersion: 1 },
    });
    expect((await http("/read-state", { ...ack, mark: "unread" })).status).toBe(200);
    expect(await service.localRequest("/read-state", { ...ack, mark: "read" })).toMatchObject({
      status: 200,
    });
    for (const mark of ["read", "unread"]) {
      expect(runtime).toHaveBeenCalledWith({
        operation: "read-state-update",
        ...ack,
        mark,
        readerScope: "account:owner-account",
      });
    }
  });

  it("keeps CSRF, session boundaries and strict host-derived reader identity", async () => {
    expect((await http("/read-state", ack, { "X-CSRF-Token": "wrong" })).status).toBe(403);
    expect((await http("/read-state", { ...ack, readerScope: "account:other" })).status).toBe(400);
    expect((await http("/read-state", { ...ack, sessionId: "other" })).status).toBe(403);
    expect((await http("/read-state", { ...ack, sessionId: "other", mark: "unread" })).status).toBe(
      403,
    );
    expect((await http("/read-state", { ...ack, mark: "reset" })).status).toBe(400);
    expect((await http("/read-state?sessionId=s&readerScope=other")).status).toBe(400);
    expect((await http("/read-state?sessionId=s&sessionId=s")).status).toBe(400);
    expect((await http("/read-state", { ...ack, seenResultId: undefined })).status).toBe(400);
    expect(
      runtime.mock.calls.some(
        ([input]) => (input as { operation: string }).operation === "read-state-update",
      ),
    ).toBe(false);
  });

  it("shares a trusted account scope across desktop and paired clients", async () => {
    owner = "owner-account";
    expect((await http("/read-state?sessionId=s")).status).toBe(200);
    expect(await service.localRequest("/read-state", ack)).toMatchObject({ status: 200 });
    expect(runtime).toHaveBeenCalledWith({
      operation: "read-state",
      sessionId: "s",
      readerScope: "account:owner-account",
    });
    expect(runtime).toHaveBeenCalledWith({
      operation: "read-state-update",
      ...ack,
      readerScope: "account:owner-account",
    });
    expect(await service.localRequest("/catalog")).toMatchObject({ status: 200 });
    expect(runtime).toHaveBeenCalledWith({
      operation: "catalog",
      readerScope: "account:owner-account",
      catalogCaller: "ui-refresh",
    });
    expect((await http("/catalog")).status).toBe(200);
    expect(runtime).toHaveBeenCalledWith({
      operation: "catalog",
      readerScope: "account:owner-account",
      catalogCaller: "remote",
    });
  });

  it("dismisses a desktop result card only after an authorized update confirms that result was read", async () => {
    targetedRegistration = true;
    let freshness = "current";
    let status = "read";
    let revokeDuringRead = false;
    runtime.mockImplementation(async (params) => {
      const { operation } = params as { operation: string };
      if (operation !== "read-state" && operation !== "read-state-update")
        return implementation(params);
      if (revokeDuringRead) registered = false;
      return {
        readState: {
          status,
          freshness,
          latestResult: { id: "turn-one" },
          version: "native:one",
        },
      };
    });

    expect((await http("/read-state?sessionId=s")).status).toBe(200);
    expect(onNotificationRead).not.toHaveBeenCalled();
    expect((await http("/read-state", ack)).status).toBe(200);
    expect(onNotificationRead).toHaveBeenCalledExactlyOnceWith("s", "turn-one");
    onNotificationRead.mockClear();
    expect(await service.localRequest("/read-state", ack)).toMatchObject({ status: 200 });
    expect(onNotificationRead).toHaveBeenCalledExactlyOnceWith("s", "turn-one");
    onNotificationRead.mockClear();

    freshness = "stale";
    expect((await http("/read-state", ack)).status).toBe(200);
    freshness = "current";
    status = "unread";
    expect((await http("/read-state", ack)).status).toBe(200);
    status = "read";
    revokeDuringRead = true;
    expect((await http("/read-state", ack)).status).toBe(403);
    expect(onNotificationRead).not.toHaveBeenCalled();
  });

  it.each([
    ["read-state-conflict", 409, "read_state_conflict"],
    ["read-state-unavailable", 503, "read_state_unavailable"],
    ["read-state-unsupported", 404, "read_state_unsupported"],
  ])("maps %s without replay or business pending", async (error, status, code) => {
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "read-state-update")
        throw new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail: error },
        });
      return implementation(params);
    });
    expect(await http("/read-state", { ...ack, mark: "unread" })).toMatchObject({
      status,
      data: { error: code },
    });
    expect(
      runtime.mock.calls.filter(
        ([input]) => (input as { operation: string }).operation === "read-state-update",
      ),
    ).toHaveLength(1);
    expect(control.receiptObservation.size).toBe(0);
  });

  it("rejects a late state after owner changes during the native read", async () => {
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "read-state") owner = "new-owner";
      return implementation(params);
    });
    expect(await http("/read-state?sessionId=s")).toMatchObject({
      status: 409,
      data: { error: "access_changed" },
    });
  });

  it("keeps a scoped read valid when the same device loses control permission in flight", async () => {
    cookie = "";
    const access = await http("/access");
    cookie = access.response.headers.get("set-cookie")!.split(";")[0];
    csrf = access.data.csrfToken as string;
    const code = (await service.request({ operation: "generate-code", access: "full" })).code!
      .value;
    const paired = await http("/pair", { code, name: "Downgraded reader" });
    expect(paired.status).toBe(200);
    const { id } = paired.data.device as { id: string };

    const started = deferred<void>();
    const reply = deferred<unknown>();
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation !== "read-state")
        return implementation(params);
      started.resolve();
      return reply.promise;
    });
    const pending = http("/read-state?sessionId=s");
    await started.promise;
    await service.request({ operation: "set-access", id, access: "read" });
    reply.resolve({ readState: state });
    expect(await pending).toMatchObject({ status: 200, data: { readState: state } });
  });

  it("rechecks workspace access after desktop receipt resolves", async () => {
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "read-state-update") registered = false;
      return implementation(params);
    });
    expect(await service.localRequest("/read-state", ack)).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized" },
    });
  });

  it.each(["result", "failure", "after reassignment"])(
    "rechecks a full-access device after an in-flight read-state %s",
    async (outcome) => {
      targetedRegistration = true;
      cookie = "";
      const access = await http("/access");
      cookie = access.response.headers.get("set-cookie")!.split(";")[0];
      csrf = access.data.csrfToken as string;
      const code = (await service.request({ operation: "generate-code", access: "full" })).code!
        .value;
      expect((await http("/pair", { code, name: "Fixture device" })).status).toBe(200);
      const started = deferred<void>();
      const reply = deferred<unknown>();
      let reassigned = false;
      runtime.mockImplementation(async (params) => {
        const { operation } = params as { operation: string };
        if (operation === "catalog-scope" && reassigned)
          return {
            handled: true,
            session: {
              id: "s",
              workspace_id: "other",
              agent: "claude-code",
              workspaceRegistered: true,
            },
          };
        if (operation !== "read-state") return implementation(params);
        started.resolve();
        return reply.promise;
      });

      const pending = http("/read-state?sessionId=s");
      await started.promise;
      reassigned = outcome === "after reassignment";
      registered = reassigned;
      if (outcome !== "failure") reply.resolve({ readState: state });
      else
        reply.reject(
          new RuntimeRequestError({
            code: -32000,
            message: "AgentKib command failed",
            data: { detail: "read-state-unsupported" },
          }),
        );

      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.data).toEqual({ error: "workspace_not_authorized" });
      expect(workspaceRequest).not.toHaveBeenCalled();
    },
  );

  it("avoids workspace enumeration with targeted registration, and rechecks after reading", async () => {
    targetedRegistration = true;
    workspaceRequest.mockClear();
    runtime.mockClear();
    expect(await service.localRequest("/read-state?sessionId=s")).toMatchObject({ status: 200 });
    expect(runtime.mock.calls.map(([input]) => input)).toEqual([
      { operation: "catalog-scope", sessionId: "s" },
      { operation: "read-state", sessionId: "s", readerScope: "local" },
      { operation: "catalog-scope", sessionId: "s" },
    ]);
    runtime.mockImplementation(async (params) => {
      if ((params as { operation: string }).operation === "read-state") {
        registered = false;
        throw new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail: "workspace_not_authorized" },
        });
      }
      return implementation(params);
    });
    expect(await service.localRequest("/read-state?sessionId=s")).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized" },
    });
    expect(workspaceRequest).not.toHaveBeenCalled();
  });
});
