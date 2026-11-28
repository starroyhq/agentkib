// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationHub } from "../conversation-hub";
import { RelayManager, type RemoteAccountBinding } from "./relay/manager";
import { attachHostScopeReplica } from "./scope-runtime";
import { WebAccessService } from "./service";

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

  async function createHost(name: string, { pushRelay = false, managedOptions = false } = {}) {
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
    runtime.emit("ready", { boot: registry.boot });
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
    expect(await paired.json()).toMatchObject({ status: "approved" });
    return { get, post, runtime, methods, service };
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
    let frames = "";
    try {
      while (!frames.includes("event: session-ready")) {
        const next = await reader.read();
        if (next.done) throw new Error(`Stream ended before readiness: ${frames}`);
        frames += next.value;
      }
      first.runtime.emit("notification", SCOPE_CHANGED_NOTIFICATION, removeWorkspace());
      for (let next = await reader.read(); !next.done; next = await reader.read())
        frames += next.value;
      expect(frames).toContain("event: unavailable");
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
