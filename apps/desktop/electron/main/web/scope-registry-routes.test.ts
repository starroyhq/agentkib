// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  SESSION_EVENT_NOTIFICATION,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationHub } from "../conversation-hub";
import { RelayManager, type RemoteAccountBinding } from "./relay/manager";
import { attachHostScopeReplica } from "./scope-runtime";
import { WebAccessService } from "./service";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("host workspace registry routes", () => {
  const workspaceId = "workspace";
  const sessionId = "session";
  let directory: string;
  let registry: ScopeRegistry;
  const services: WebAccessService[] = [];
  const beforeVersionRead = vi.fn<() => Promise<void>>();
  const beforeCatalogReply = vi.fn<() => Promise<void>>();
  const phoneBinding: RemoteAccountBinding = {
    id: "c".repeat(32),
    accountId: "owner",
    sessionId: "a".repeat(36),
    expiresAt: Date.now() + 86_400_000,
  };

  beforeEach(async () => {
    beforeVersionRead.mockReset().mockResolvedValue(undefined);
    beforeCatalogReply.mockReset().mockResolvedValue(undefined);
    directory = await mkdtemp(join(tmpdir(), "agentkib-scope-registry-"));
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    await writeFile(join(workspace, "note.md"), "Workspace note");
    registry = {
      boot: "backend-one",
      registry: 1,
      attribution: 1,
      digest: "registered",
      indexEnabled: true,
      workspaces: [{ id: workspaceId, name: "Workspace", path: workspace }],
    };
  });

  afterEach(async () => {
    for (const service of services.splice(0)) await service.shutdown();
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function createHost(
    name: string,
    { pushRelay = false, managedOptions = false, legacyRuntime = false } = {},
  ) {
    const runtime = new EventEmitter();
    const methods: string[] = [];
    let subscriptions = 0;
    const request = async <T>(method: string, _params: unknown): Promise<T> => {
      methods.push(method);
      switch (method) {
        case RUNTIME_METHODS.scopeRegistry:
          return structuredClone(registry) as T;
        case RUNTIME_METHODS.scopeVersion: {
          await beforeVersionRead();
          const { boot, registry: version, attribution, digest } = registry;
          return { boot, registry: version, attribution, digest } as T;
        }
        case RUNTIME_METHODS.listWorkspaces:
          return structuredClone([...registry.workspaces].reverse()) as T;
        case RUNTIME_METHODS.sessionsSubscribe: {
          const subscriptionId = `${name}-${++subscriptions}`;
          return {
            subscriptionId,
            cursor: "epoch:0",
            events: [
              {
                protocolVersion: CONVERSATION_PROTOCOL_VERSION,
                subscriptionId,
                sessionId,
                runtimeBootId: registry.boot,
                epoch: "epoch",
                seq: 0,
                cursor: "epoch:0",
                type: "snapshot",
                payload: { live: { revision: 1, workspaceId } },
              },
            ],
          } as T;
        }
        case RUNTIME_METHODS.sessionsUnsubscribe:
          return { ok: true } as T;
        default:
          throw new Error(`Unexpected fixture method ${method}`);
      }
    };
    const hub = new ConversationHub(request);
    const scopeReplica = attachHostScopeReplica(runtime, request, () => hub.scopesChanged());
    runtime.emit("ready", legacyRuntime ? {} : { boot: registry.boot });
    const service = new WebAccessService({
      dataDir: join(directory, name),
      staticDir: directory,
      conversationHub: hub,
      scopeReplica,
      workspaceRequest: () => request(RUNTIME_METHODS.listWorkspaces, {}),
      historyRequest: request,
      supportsCatalogScope: true,
      verifiedCodex: managedOptions,
      managedRequest: managedOptions ? async () => ({ available: true }) : undefined,
      runtimeRequest: async (params) => {
        const { operation } = params as { operation: string };
        const session = registry.workspaces.some(({ id }) => id === workspaceId)
          ? { id: sessionId, workspace_id: workspaceId, agent: "codex" }
          : undefined;
        if (operation === "catalog") {
          const workspaces = structuredClone(registry.workspaces);
          await beforeCatalogReply();
          return { workspaces, sessions: session ? [session] : [] };
        }
        if (operation === "catalog-scope") return { handled: true, session };
        throw new Error(`Unexpected fixture operation ${operation}`);
      },
    });
    services.push(service);
    await service.initialize();
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await service.request({
      operation: "configure",
      enabled: true,
      experimentalEnabled: true,
      externalOrigin: "",
      port: address.port,
      allowedWorkspaceIds: [workspaceId],
    });
    if (pushRelay) {
      const relay = new RelayManager({
        stateDirectory: join(directory, name),
        brokerUrl: "https://relay.example.test",
        frpcPath: "/synthetic/frpc",
        target: { host: "127.0.0.1", port: address.port },
        preview: { host: "127.0.0.1", port: address.port },
      });
      const host = service as unknown as {
        config: { relay: { enabled: boolean; brokerUrl: string } };
        relay: RelayManager;
      };
      host.config.relay = { enabled: true, brokerUrl: "https://relay.example.test" };
      host.relay = relay;
      vi.spyOn(relay, "accountLoginContext", "get").mockReturnValue({
        accountId: phoneBinding.accountId,
        deviceId: "d".repeat(32),
      });
      vi.spyOn(relay, "redeemAccountLogin").mockResolvedValue(phoneBinding);
      vi.spyOn(relay, "verifyAccountLogins").mockResolvedValue([{ ...phoneBinding, active: true }]);
    }
    const origin = `http://127.0.0.1:${address.port}/api/web/v1`;
    const bootstrap = await fetch(`${origin}/access`, { signal: AbortSignal.timeout(5_000) });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0];
    const { csrfToken, accountLogin } = await bootstrap.json();
    function get(path: string, signal = AbortSignal.timeout(5_000)) {
      return fetch(`${origin}${path}`, { headers: { Cookie: cookie }, signal });
    }
    function post(path: string, body: unknown) {
      return fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: new URL(origin).origin,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "X-AgentKib-Protocol": String(CONVERSATION_PROTOCOL_VERSION),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
    }
    if (pushRelay) {
      const bound = await post("/account-binding", {
        code: "p".repeat(43),
        codeVerifier: "v".repeat(43),
        hostChallenge: accountLogin.challenge,
        redemptionId: "r".repeat(43),
      });
      expect(await bound.json()).toEqual({ bound: true });
    }
    const code = (await service.request({ operation: "generate-code", access: "full" })).code!
      .value;
    const paired = await post("/pair", { code, name: "Fixture phone" });
    expect(paired.status).toBe(200);
    const pairing = await paired.json();
    expect(pairing).toMatchObject({ status: "approved", device: { id: expect.any(String) } });
    return { get, post, runtime, methods, service, scopeReplica, hub, deviceId: pairing.device.id };
  }

  function notifyAdvance(runtime: EventEmitter, field: "registry" | "attribution") {
    registry = { ...registry, [field]: registry[field] + 1 };
    const { boot, registry: version, attribution } = registry;
    runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, {
      boot,
      registry: version,
      attribution,
    });
  }

  async function openStream(host: Awaited<ReturnType<typeof createHost>>) {
    const response = await host.get(
      `/stream?protocolVersion=${CONVERSATION_PROTOCOL_VERSION}&sessionId=${sessionId}`,
    );
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let frames = "";
    const readThrough = async (marker: string) => {
      while (!frames.includes(marker)) {
        const next = await reader.read();
        if (next.done) throw new Error(`Stream ended before ${marker}: ${frames}`);
        frames += next.value;
      }
      return frames;
    };
    try {
      await readThrough("event: session-ready");
    } catch (error) {
      await reader.cancel();
      throw error;
    }
    return { readThrough, close: () => reader.cancel() };
  }

  function removeWorkspace() {
    registry = {
      ...registry,
      registry: registry.registry + 1,
      attribution: registry.attribution + 1,
      digest: "removed",
      workspaces: [],
    };
    const { boot, registry: version, attribution } = registry;
    return { boot, registry: version, attribution };
  }

  function addWorkspace() {
    const added = { id: "other", name: "Other", path: directory };
    registry = {
      ...registry,
      registry: registry.registry + 1,
      digest: "added",
      workspaces: [...registry.workspaces, added],
    };
    return { id: added.id, name: added.name };
  }

  it("keeps the workspace listing's existing display order", async () => {
    const added = addWorkspace();
    const host = await createHost("host");
    const response = await host.get("/files/workspaces");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      workspaces: [added, { id: workspaceId, name: "Workspace" }],
    });
    expect(host.methods.filter((method) => method === RUNTIME_METHODS.listWorkspaces)).toHaveLength(
      1,
    );
  });

  it("serves the live workspace listing after a missed registration notification", async () => {
    const host = await createHost("host");
    expect((await host.get("/access")).status).toBe(200);
    expect(host.methods).toContain(RUNTIME_METHODS.scopeRegistry);
    host.methods.length = 0;
    const added = addWorkspace();

    const response = await host.get("/files/workspaces");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      workspaces: [added, { id: workspaceId, name: "Workspace" }],
    });
    expect(host.methods).toEqual([RUNTIME_METHODS.listWorkspaces]);
  });

  it("recovers creation options for a newly registered workspace after a missed notification", async () => {
    const host = await createHost("host", { managedOptions: true });
    expect((await host.get("/access")).status).toBe(200);
    expect(host.methods).toContain(RUNTIME_METHODS.scopeRegistry);
    const added = addWorkspace();

    const listing = await host.get("/managed/options");
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({
      workspaces: [added, { id: workspaceId, name: "Workspace" }],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const options = await host.get(`/managed/options?workspaceId=${added.id}`);
      expect(options.status).toBe(200);
      expect(await options.json()).toMatchObject({
        available: true,
        workspaces: [added, { id: workspaceId, name: "Workspace" }],
      });
    }
  });

  it("prunes an unregistered workspace from an in-flight catalog after a missed notification", async () => {
    const host = await createHost("host");
    const catalog = await host.get("/catalog");
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      workspaces: [{ id: workspaceId }],
      sessions: [{ id: sessionId, workspace_id: workspaceId }],
    });

    let captured!: () => void;
    let release!: () => void;
    const snapshotCaptured = new Promise<void>((resolve) => (captured = resolve));
    const continueReply = new Promise<void>((resolve) => (release = resolve));
    beforeCatalogReply.mockImplementationOnce(async () => {
      captured();
      await continueReply;
    });
    const pending = host.get("/catalog");
    try {
      expect(await Promise.race([snapshotCaptured, pending])).toBeUndefined();
      removeWorkspace();
    } finally {
      release();
    }

    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workspaces: [], sessions: [] });
    expect(host.methods).not.toContain(RUNTIME_METHODS.listWorkspaces);
  });

  it("withholds a result notification after a workspace is unregistered without a broadcast", async () => {
    const host = await createHost("host", { pushRelay: true });
    const publicKey = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!;
    const response = await host.post("/push/subscribe", {
      publicKey,
      ref: "phone-ref",
      alerts: true,
      liveActivity: false,
    });
    expect(await response.json()).toEqual({ subscribed: true });
    const [target] = host.service.pushTargets();
    expect(target).toBeDefined();
    const session = {
      id: sessionId,
      workspace_id: workspaceId,
      agent: "codex",
      availability: "readable",
    };
    const context = await host.service.notificationAlertContext(target!, session, "completed");
    expect(context?.isCurrent?.()).toBe(true);

    removeWorkspace();
    expect(
      await host.service.notificationAlertContext(target!, session, "completed"),
    ).toBeUndefined();
  });

  it.each(["registry", "attribution"] as const)(
    "leaves an authorized stream and the hub generation intact for a harmless %s advance",
    async (field) => {
      const host = await createHost("host");
      const stream = await openStream(host);
      try {
        const generation = host.hub.scopeGeneration;
        const checked = deferred();
        if (field === "registry")
          beforeVersionRead.mockImplementationOnce(async () => checked.resolve());
        host.methods.length = 0;
        notifyAdvance(host.runtime, field);
        if (field === "registry") await checked.promise;
        host.hub.notification(SESSION_EVENT_NOTIFICATION, {
          protocolVersion: CONVERSATION_PROTOCOL_VERSION,
          subscriptionId: "host-1",
          sessionId,
          runtimeBootId: registry.boot,
          epoch: "epoch",
          seq: 1,
          cursor: "epoch:1",
          type: "text-delta",
          payload: { text: "Fixture continuation" },
        });
        const frames = await stream.readThrough("Fixture continuation");
        expect(frames).not.toContain("event: unavailable");
        expect(host.hub.scopeGeneration).toBe(generation);
        expect(host.methods).toEqual(field === "registry" ? [RUNTIME_METHODS.scopeVersion] : []);
      } finally {
        await stream.close();
      }
    },
  );

  it("bounds queued detail frames while the stream writer waits for scope.version", async () => {
    const host = await createHost("host");
    const stream = await openStream(host);
    const verifying = deferred();
    const release = deferred();
    beforeVersionRead.mockImplementationOnce(async () => {
      verifying.resolve();
      await release.promise;
    });
    try {
      notifyAdvance(host.runtime, "registry");
      await verifying.promise;
      const pendingNotice = host.scopeReplica()!.pendingRegistrationNotice;
      expect(pendingNotice).toBeDefined();

      for (let seq = 1; seq <= 514; seq++) {
        host.hub.notification(SESSION_EVENT_NOTIFICATION, {
          protocolVersion: CONVERSATION_PROTOCOL_VERSION,
          subscriptionId: "host-1",
          sessionId,
          runtimeBootId: registry.boot,
          epoch: "epoch",
          seq,
          cursor: `epoch:${seq}`,
          type: "text-delta",
          payload: { text: "Fixture frame behind registration", offset: seq - 1 },
        });
      }

      const frames = await stream.readThrough(REMOTE_ERROR_CODES.streamBackpressure);
      expect(frames).toContain("event: unavailable");
      expect(frames).not.toContain("Fixture frame behind registration");
      expect(host.methods).toContain(RUNTIME_METHODS.sessionsUnsubscribe);
      expect(host.scopeReplica()!.pendingRegistrationNotice).toBe(pendingNotice);
    } finally {
      release.resolve();
      await stream.close();
    }
  });

  it("preserves an in-flight result notification across registration with the same digest", async () => {
    const host = await createHost("host", { pushRelay: true });
    const publicKey = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!;
    const response = await host.post("/push/subscribe", {
      publicKey,
      ref: "phone-ref",
      alerts: true,
      liveActivity: false,
    });
    expect(await response.json()).toEqual({ subscribed: true });
    const [target] = host.service.pushTargets();
    expect(target).toBeDefined();
    await host.scopeReplica()!.current();
    const generation = host.hub.scopeGeneration;
    const authorizing = deferred();
    const release = deferred();
    const noticeChecked = deferred();
    beforeVersionRead
      .mockImplementationOnce(async () => {
        authorizing.resolve();
        await release.promise;
      })
      .mockImplementationOnce(async () => noticeChecked.resolve());
    const pending = host.service.notificationAlertContext(
      target!,
      { id: sessionId, workspace_id: workspaceId, agent: "codex", availability: "readable" },
      "completed",
    );
    try {
      expect(await Promise.race([authorizing.promise, pending])).toBeUndefined();
      notifyAdvance(host.runtime, "registry");
      await noticeChecked.promise;
      await host.scopeReplica()!.pendingRegistrationNotice;
      expect(host.hub.scopeGeneration).toBe(generation);
    } finally {
      release.resolve();
    }
    expect((await pending)?.isCurrent?.()).toBe(true);
  });

  it("invalidates an open stream on one host and checks file output on a host that missed the notification", async () => {
    const first = await createHost("first");
    const second = await createHost("second");
    const listingPath = `/files/list?workspaceId=${workspaceId}`;
    for (const host of [first, second]) {
      expect(await (await host.get("/access")).json()).toMatchObject({
        status: "approved",
        historySearch: true,
      });
      expect(
        host.methods.filter((method) => method === RUNTIME_METHODS.scopeRegistry),
      ).toHaveLength(1);
      expect(host.methods).not.toContain(RUNTIME_METHODS.listWorkspaces);
    }
    const listing = await (await second.get(listingPath)).json();
    expect(listing.entries).toEqual([expect.objectContaining({ name: "note.md" })]);
    const [note] = listing.entries;
    const notePath = `/files/text?workspaceId=${workspaceId}&artifactId=${note.id}&revision=${note.revision}`;
    expect(await (await second.get(notePath)).json()).toMatchObject({ text: "Workspace note" });

    const response = await first.get(
      `/stream?protocolVersion=${CONVERSATION_PROTOCOL_VERSION}&sessionId=${sessionId}`,
    );
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const generation = first.hub.scopeGeneration;
    let frames = "";
    try {
      while (!frames.includes("event: session-ready")) {
        const next = await reader.read();
        if (next.done) throw new Error(`Stream ended before readiness: ${frames}`);
        frames += next.value;
      }
      const verifying = deferred();
      const releaseVersion = deferred();
      beforeVersionRead.mockImplementationOnce(async () => {
        verifying.resolve();
        await releaseVersion.promise;
      });
      first.runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, removeWorkspace());
      try {
        await verifying.promise;
        first.hub.notification(SESSION_EVENT_NOTIFICATION, {
          protocolVersion: CONVERSATION_PROTOCOL_VERSION,
          subscriptionId: "first-1",
          sessionId,
          runtimeBootId: registry.boot,
          epoch: "epoch",
          seq: 1,
          cursor: "epoch:1",
          type: "text-delta",
          payload: { text: "Frame waiting on registration" },
        });
        await Promise.resolve();
      } finally {
        releaseVersion.resolve();
      }
      for (let next = await reader.read(); !next.done; next = await reader.read())
        frames += next.value;
      expect(frames).toContain("event: unavailable");
      expect(frames).not.toContain("Frame waiting on registration");
      expect(first.hub.scopeGeneration).toBe(generation + 1);
      expect(first.methods).toContain(RUNTIME_METHODS.sessionsUnsubscribe);
      expect((await first.get(listingPath)).status).toBe(403);

      // This host has not processed scope.changed, and the old path still exists.
      const stale = await second.get(notePath);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: REMOTE_ERROR_CODES.accessChanged });
      expect((await second.get(listingPath)).status).toBe(403);
      expect(first.methods).not.toContain(RUNTIME_METHODS.listWorkspaces);
      expect(second.methods).not.toContain(RUNTIME_METHODS.listWorkspaces);
    } finally {
      await reader.cancel();
    }
  });

  it("discards a file result when registration changes during its exit confirmation", async () => {
    const host = await createHost("host");
    let confirming!: () => void;
    let release!: () => void;
    const checking = new Promise<void>((resolve) => (confirming = resolve));
    const waitForChange = new Promise<void>((resolve) => (release = resolve));
    beforeVersionRead.mockImplementationOnce(async () => {
      confirming();
      await waitForChange;
    });
    const pending = host.get(`/files/list?workspaceId=${workspaceId}`);
    try {
      expect(await Promise.race([checking, pending])).toBeUndefined();
      removeWorkspace();
    } finally {
      release();
    }
    const stale = await pending;
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: REMOTE_ERROR_CODES.accessChanged });
    expect(host.methods).not.toContain(RUNTIME_METHODS.listWorkspaces);
  });

  it("uses the confirmed workspace root throughout a file read even if the replica refreshes", async () => {
    const host = await createHost("host");
    const initial = registry;
    const alternateRoot = join(directory, "alternate");
    await mkdir(alternateRoot);
    await writeFile(join(alternateRoot, "alternate-note.md"), "Alternate workspace note");

    const replica = host.scopeReplica()!;
    await replica.current();
    const readRegistry = replica.current.bind(replica);
    vi.spyOn(replica, "current").mockImplementationOnce(() => {
      const snapshot = readRegistry();
      registry = {
        ...initial,
        registry: initial.registry + 1,
        digest: "alternate",
        workspaces: [{ ...initial.workspaces[0], path: alternateRoot }],
      };
      host.runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, registry);
      return snapshot;
    });
    beforeVersionRead.mockImplementationOnce(async () => {
      registry = { ...initial, registry: initial.registry + 2 };
    });

    const response = await host.get(`/files/list?workspaceId=${workspaceId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      entries: [expect.objectContaining({ name: "note.md" })],
    });
    expect(host.methods.filter((method) => method === RUNTIME_METHODS.scopeRegistry)).toHaveLength(
      1,
    );
  });

  it("keeps the confirmed file read when the workspace only changes its name", async () => {
    const host = await createHost("host");
    beforeVersionRead.mockImplementationOnce(async () => {
      registry = {
        ...registry,
        registry: registry.registry + 1,
        workspaces: [{ ...registry.workspaces[0], name: "Renamed" }],
      };
    });

    const response = await host.get(`/files/list?workspaceId=${workspaceId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      entries: [expect.objectContaining({ name: "note.md" })],
    });
    const listing = await host.get("/files/workspaces");
    expect(await listing.json()).toEqual({ workspaces: [{ id: workspaceId, name: "Renamed" }] });
  });

  it.each([
    { name: "workspace display", path: "/files/workspaces", legacyRuntime: false },
    {
      name: "legacy file listing",
      path: `/files/list?workspaceId=${workspaceId}`,
      legacyRuntime: true,
    },
  ])(
    "publishes $name synchronously after the last device check",
    async ({ path, legacyRuntime }) => {
      const host = await createHost("host", { legacyRuntime });
      type Credential = { device: { id: string } };
      const hooks = host.service as unknown as {
        readFiles: (...args: unknown[]) => Promise<unknown>;
        grant: (hash: string, permission?: string) => unknown;
        json: (response: ServerResponse, status: number, body: unknown) => void;
        credentials: Credential[];
        revokeCredentials: (credentials: Credential[], source: "device-revoked") => Promise<void>;
      };
      const credential = hooks.credentials.find(({ device }) => device.id === host.deviceId)!;
      let readFinished = false;
      const readFiles = hooks.readFiles.bind(hooks);
      vi.spyOn(hooks, "readFiles").mockImplementation(async (...args) => {
        const result = await readFiles(...args);
        readFinished = true;
        return result;
      });
      const order: string[] = [];
      let queued = false;
      let revocation: Promise<void> | undefined;
      const grant = hooks.grant.bind(hooks);
      vi.spyOn(hooks, "grant").mockImplementation((hash, permission) => {
        const device = grant(hash, permission);
        if (readFinished && permission === "files" && !queued) {
          queued = true;
          queueMicrotask(() => {
            revocation = hooks.revokeCredentials([credential], "device-revoked");
            order.push("revoke");
          });
        }
        return device;
      });
      const json = hooks.json.bind(hooks);
      vi.spyOn(hooks, "json").mockImplementation((response, status, body) => {
        if (status === 200) order.push("reply");
        json(response, status, body);
      });

      host.methods.length = 0;
      const response = await host.get(path);
      expect(response.status).toBe(200);
      await response.json();
      await revocation;
      expect(order).toEqual(["reply", "revoke"]);
      expect(host.methods).not.toContain(RUNTIME_METHODS.scopeRegistry);
      expect(host.methods).not.toContain(RUNTIME_METHODS.scopeVersion);
      expect((await host.get(path)).status).toBe(401);
    },
  );

  it("rechecks registration before serving preview bytes for an existing ticket", async () => {
    const host = await createHost("host");
    const listing = await (await host.get(`/files/list?workspaceId=${workspaceId}`)).json();
    const [note] = listing.entries;
    const issued = await host.post("/artifact-tickets", {
      workspaceId,
      artifactId: note.id,
      download: true,
    });
    expect(issued.status).toBe(200);
    const ticket = await issued.json();
    const getPreview = () => fetch(ticket.url, { signal: AbortSignal.timeout(5_000) });
    const preview = await getPreview();
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe("Workspace note");

    removeWorkspace();
    const stale = await getPreview();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ code: REMOTE_ERROR_CODES.accessChanged });
  });
});
