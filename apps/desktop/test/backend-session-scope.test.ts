// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PROTOCOL_VERSION,
  RUNTIME_METHODS,
  SESSION_SCOPE_PROOF_CAPABILITY,
  SESSION_SEND_SCOPE_CAPABILITY,
  type ConversationReadState,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeSessionProvider } from "../../../packages/backend/src/agents/claude/session-provider";
import { DevinSessionProvider } from "../../../packages/backend/src/agents/devin/session-provider";
import { DshBridge } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { ConversationReadStates } from "../../../packages/backend/src/conversation-read-state";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import {
  deleteManagedSessionRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { SessionProviderRegistry } from "../../../packages/backend/src/session-provider";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const native: NativeSession = {
  native_ref: "fixture-native-session",
  agent: "devin",
  title: "Fixture session",
  created_at: null,
  updated_at: null,
  message_count: 1,
  git_branch: null,
  archived: false,
  sidechain: false,
  availability: "readable",
  origin: "interactive",
};

const readState = {
  source: "agentkib",
  status: "read",
  freshness: "current",
  version: "fixture-version",
  firstUnread: null,
  latestResult: null,
} satisfies ConversationReadState;

async function fixture({
  collidingManifest = false,
  sourceAgent = native.agent,
  nativeRef = native.native_ref,
  skipIndexed = false,
} = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-backend-scope-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  for (const directory of ["origin", "destination", "data", "empty-bin"])
    mkdirSync(path.join(root, directory));
  writeFileSync(
    path.join(data, "preferences.json"),
    JSON.stringify({ session_index_enabled: true, session_content_search_enabled: false }),
  );
  const seed = new BackendStore(path.join(data, "agentkib.db"));
  let sessionId: string;
  try {
    for (const workspace of ["origin", "destination"])
      seed.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES (?,?,?,?,'healthy',0)",
        workspace,
        path.join(root, workspace),
        workspace,
        collidingManifest && workspace === "destination" ? "origin" : null,
      );
    if (!skipIndexed)
      seed.sessions.sync("origin", sourceAgent, [
        { ...native, agent: sourceAgent, native_ref: nativeRef },
      ]);
    sessionId = seed.sessions.id(sourceAgent, nativeRef);
  } finally {
    seed.close();
  }

  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
  vi.spyOn(HistorySearch.prototype, "clear").mockResolvedValue();
  const backend = new TypeScriptBackend({
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "appdata"),
    AGENTKIB_HOME: path.join(root, "agentkib"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CODEX_HOME: path.join(root, "codex"),
    DEVIN_SESSIONS_DIR: path.join(root, "devin"),
    DSH_HOME: path.join(root, "dsh"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "local", "share"),
    PATH: path.join(root, "empty-bin"),
  });
  cleanups.push(() => backend.close());
  const rpc = (method: string, params: unknown = {}) =>
    backend.handleAsync({ jsonrpc: "2.0", id: 7, method, params });
  expect((await rpc(BACKEND_INITIALIZE, { dataDir: data })).error).toBeUndefined();
  const read = { operation: "read-state", sessionId, readerScope: "local" };
  const write = {
    ...read,
    operation: "read-state-update",
    expectedVersion: "old-version",
    seenResultId: null,
  };
  const request = (params: Record<string, unknown>, scope?: unknown, target?: string) =>
    rpc(RUNTIME_METHODS.sessionRequest, {
      host: { request: params, ...(scope !== undefined && { scope }), ...(target && { target }) },
    });
  const scopeStamp = async () => {
    const { boot, registry, attribution } = (await rpc(RUNTIME_METHODS.scopeVersion))
      .result as ScopeStamp;
    return { boot, registry, attribution };
  };
  return { request, rpc, sessionId, read, write, root, data, scopeStamp };
}

function holdOperation(method: "get" | "update", failure?: Error) {
  const entered = Promise.withResolvers<BackendStore>();
  const release = Promise.withResolvers<void>();
  const handler = vi
    .spyOn(ConversationReadStates.prototype, method)
    .mockImplementation(async function (this: ConversationReadStates) {
      entered.resolve(this.store);
      await release.promise;
      if (failure) throw failure;
      return readState;
    });
  // A failed assertion while holding the fixture must not block backend shutdown.
  cleanups.push(() => release.resolve());
  return {
    handler,
    release: release.resolve,
    storeWhenEntered(pending: Promise<unknown>) {
      return Promise.race([
        entered.promise,
        pending.then((reply) => {
          throw new Error(`Request settled before reaching the handler: ${JSON.stringify(reply)}`);
        }),
      ]);
    },
  };
}

describe("pinned send on a runtime without send-scope admission", () => {
  it("serves active worker snapshots through the canonical session request", async () => {
    const f = await fixture();
    vi.spyOn(SessionProviderRegistry.prototype, "runningSessionIds").mockReturnValue(
      new Set([f.sessionId]),
    );
    vi.spyOn(WebReadRequests.prototype, "request").mockResolvedValue({
      status: "running",
      runtimeBootId: "runtime-1",
    });
    const reply = await f.request({ operation: "active-workers" });
    expect(reply.error).toBeUndefined();
    expect(reply.result).toMatchObject({
      known: true,
      count: 1,
      workers: [
        {
          label: "Fixture session",
          status: "running",
          workspaceId: "origin",
          runtimeBootId: "runtime-1",
        },
      ],
    });
  });

  const expectedSendScope = {
    workspaceId: "origin",
    runtimeBootId: "runtime-boot",
    bindingId: "binding",
  };
  const scope = { workspaces: ["origin"], expect: { workspaceId: "origin" } };

  it.each(["send", "queue-add"])(
    "does not pass %s to an adapter that cannot enforce the condition",
    async (operation) => {
      const f = await fixture();
      const handler = vi.spyOn(WebReadRequests.prototype, "managedControl").mockResolvedValue({
        accepted: true,
      });
      const request = { operation, sessionId: f.sessionId, expectedSendScope };
      const reply = await f.request(request, scope);

      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toMatchObject({
        detail: "runtime_unavailable",
        stage: "not-dispatched",
      });
      expect(handler).not.toHaveBeenCalled();

      const unpinned = await f.request({ operation, sessionId: f.sessionId });
      expect(unpinned.result).toEqual({ accepted: true });
      expect(handler).toHaveBeenCalledOnce();
    },
  );

  it.each(["send", "queue-add"])(
    "refuses pinned %s carrying ACP queued attachments before custody or adapter dispatch",
    async (operation) => {
      const f = await fixture();
      const handler = vi.spyOn(WebReadRequests.prototype, "managedControl").mockResolvedValue({
        accepted: true,
      });
      const reply = await f.request(
        {
          operation,
          sessionId: f.sessionId,
          expectedSendScope,
          input: [
            { type: "text", text: "with upload" },
            {
              type: "acpAttachment",
              id: "upload-1",
              name: "note.txt",
              mime: "text/plain",
              size: 3,
              version: "v1",
            },
          ],
        },
        scope,
      );

      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toMatchObject({
        detail: "runtime_unavailable",
        stage: "not-dispatched",
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([
    { scope: undefined, value: expectedSendScope, detail: "workspace_not_authorized" },
    {
      scope: { workspaces: ["origin"], expect: { workspaceId: "destination" } },
      value: expectedSendScope,
      detail: "workspace_not_authorized",
    },
    {
      scope,
      value: { ...expectedSendScope, bindingId: "" },
      detail: "invalid-request",
    },
    {
      scope,
      value: { ...expectedSendScope, unexpected: true },
      detail: "invalid-request",
    },
  ])("refuses untrusted or malformed conditions before invoking Claude", async (test) => {
    const f = await fixture({ sourceAgent: "claude-code" });
    const handler = vi.spyOn(ClaudeSessionProvider.prototype, "legacy");
    const reply = await f.request(
      { operation: "send", sessionId: f.sessionId, expectedSendScope: test.value },
      test.scope,
      "claude-code",
    );
    expect(reply.result).toBeUndefined();
    expect(reply.error?.data).toMatchObject({ detail: test.detail, stage: "not-dispatched" });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(["stop", "settings", "steer"])(
    "refuses expectedSendScope on non-send %s operations before dispatch",
    async (operation) => {
      const f = await fixture();
      const handler = vi.spyOn(WebReadRequests.prototype, "managedControl");
      const reply = await f.request(
        { operation, sessionId: f.sessionId, expectedSendScope },
        scope,
      );
      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toMatchObject({
        detail: "invalid-request",
        stage: "not-dispatched",
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("refuses pinned send on a host-scoped Codex target before invoking the adapter", async () => {
    const f = await fixture({ sourceAgent: "codex" });
    const handler = vi.spyOn(WebReadRequests.prototype, "managedControl");
    const reply = await f.request(
      { operation: "send", sessionId: f.sessionId, expectedSendScope },
      scope,
      "codex",
    );
    expect(reply.result).toBeUndefined();
    expect(reply.error?.data).toMatchObject({
      detail: "runtime_unavailable",
      stage: "not-dispatched",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([null, undefined])(
    "refuses an explicit expectedSendScope property set to %s",
    async (value) => {
      const f = await fixture();
      const handler = vi.spyOn(WebReadRequests.prototype, "managedControl");
      const reply = await f.request(
        { operation: "send", sessionId: f.sessionId, expectedSendScope: value },
        scope,
      );
      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toMatchObject({
        detail: "invalid-request",
        stage: "not-dispatched",
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([
    { method: RUNTIME_METHODS.webRequest, sourceAgent: "devin" as const },
    { method: RUNTIME_METHODS.codexManaged, sourceAgent: "codex" as const },
    { method: RUNTIME_METHODS.claudeManaged, sourceAgent: "claude-code" as const },
  ])(
    "refuses a pinned request on the legacy direct $method channel",
    async ({ method, sourceAgent }) => {
      const f = await fixture({ sourceAgent });
      const webHandler = vi.spyOn(WebReadRequests.prototype, "managedControl");
      const claudeHandler = vi.spyOn(ClaudeSessionProvider.prototype, "legacy");
      const reply = await f.rpc(method, {
        operation: "send",
        sessionId: f.sessionId,
        expectedSendScope,
      });
      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toMatchObject({
        detail: "workspace_not_authorized",
        stage: "not-dispatched",
      });
      expect(webHandler).not.toHaveBeenCalled();
      expect(claudeHandler).not.toHaveBeenCalled();
    },
  );
});

describe("host scope route coverage", () => {
  it.each(["queue-steer", "open-model-picker", "usage-limit-continue", "usage-limit-cancel"])(
    "keeps the legacy %s dispatch and checks its single session for a scoped call",
    async (operation) => {
      const f = await fixture({ sourceAgent: "claude-code" });
      const request = { operation, sessionId: f.sessionId };
      const result = { sessionId: f.sessionId, accepted: true, completed: true };
      const provider = vi
        .spyOn(ClaudeSessionProvider.prototype, "legacy")
        .mockReturnValue(Promise.resolve(result));
      const ordinary = await f.request(request, undefined, "claude-code");
      expect(JSON.stringify(ordinary)).toBe(JSON.stringify({ jsonrpc: "2.0", id: 7, result }));
      const scoped = await f.request(request, { workspaces: ["origin"] }, "claude-code");
      expect(scoped.result).toMatchObject({
        result,
        scope: {
          session: {
            requested: f.sessionId,
            canonical: f.sessionId,
            agent: "claude-code",
            workspaceId: "origin",
            registered: true,
          },
        },
      });
      const denied = await f.request(request, { workspaces: ["destination"] }, "claude-code");
      expect(denied.error?.data).toMatchObject({
        detail: "workspace_not_authorized",
        stage: "not-dispatched",
      });
      expect(provider.mock.calls).toEqual([[request], [request]]);
    },
  );

  it("proves workspace provider options without exposing the provider's other workspaces", async () => {
    const f = await fixture();
    const visible = { id: "origin", name: "Origin" };
    const result = { available: true, workspaces: [visible, { id: "destination", name: "Other" }] };
    const provider = vi
      .spyOn(WebReadRequests.prototype, "sessionProviderOptions")
      .mockResolvedValue(result);
    const request = { operation: "provider-options", agent: "claude-code", workspaceId: "origin" };
    expect(JSON.stringify(await f.request(request))).toBe(
      JSON.stringify({ jsonrpc: "2.0", id: 7, result }),
    );
    const scoped = await f.request(request, { workspaces: ["origin"], agents: ["claude-code"] });
    expect(scoped.result).toMatchObject({
      scope: { workspaces: ["origin"] },
      result: { ...result, workspaces: [visible] },
    });
    for (const [params, scope] of [
      [request, { workspaces: ["destination"] }],
      [request, { workspaces: ["origin"], agents: ["devin"] }],
      [{ operation: "provider-options", agent: "claude-code" }, { workspaces: "registered" }],
    ] as const) {
      const denied = await f.request(params, scope);
      expect(denied.error?.data).toMatchObject({
        detail: "workspace_not_authorized",
        stage: "not-dispatched",
      });
    }
    expect(provider.mock.calls).toEqual([
      ["claude-code", { workspaceId: "origin" }],
      ["claude-code", { workspaceId: "origin" }],
    ]);
  });
});

describe("backend session scope proofs", () => {
  it("proves the same identity and workspace as the current catalog-scope result", async () => {
    const f = await fixture();
    vi.spyOn(ConversationReadStates.prototype, "get").mockResolvedValue(readState);
    const handshake = await f.rpc(RUNTIME_METHODS.handshake, {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "scope-fixture", version: "1.0.0" },
    });
    expect(handshake.error).toBeUndefined();
    const catalog = await f.request({ operation: "catalog-scope", sessionId: f.sessionId });
    expect(catalog.error).toBeUndefined();
    const binding = (
      catalog.result as {
        session: { id: string; workspace_id: string; agent: string; workspaceRegistered: true };
      }
    ).session;
    expect(binding).toMatchObject({ id: f.sessionId, workspace_id: "origin", agent: native.agent });
    const versions = await f.rpc(RUNTIME_METHODS.scopeVersion);
    expect(versions.error).toBeUndefined();
    const { boot, registry, attribution } = versions.result as ScopeStamp;
    expect(handshake.result).toMatchObject({
      boot,
      capabilities: expect.arrayContaining([SESSION_SCOPE_PROOF_CAPABILITY]),
    });
    expect((handshake.result as { capabilities: string[] }).capabilities).not.toContain(
      SESSION_SEND_SCOPE_CAPABILITY,
    );
    const result = await f.request(f.read, {
      workspaces: ["origin"],
      agents: [native.agent],
      expect: { workspaceId: "origin" },
    });
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({
      scope: {
        boot,
        registry,
        attribution,
        session: {
          requested: f.sessionId,
          canonical: binding.id,
          agent: binding.agent,
          workspaceId: binding.workspace_id,
          registered: binding.workspaceRegistered,
        },
      },
      result: { readState },
    });
  });

  it("keeps the existing unscoped reply and failure bytes", async () => {
    const f = await fixture();
    const read = vi.spyOn(ConversationReadStates.prototype, "get").mockResolvedValue(readState);
    expect(JSON.stringify(await f.request(f.read))).toBe(
      JSON.stringify({ jsonrpc: "2.0", id: 7, result: { readState } }),
    );
    read.mockRejectedValue(new Error("read-state-unavailable"));
    expect(JSON.stringify(await f.request(f.read))).toBe(
      '{"jsonrpc":"2.0","id":7,"error":{"code":-32000,"message":"AgentKib command failed","data":{"detail":"read-state-unavailable"}}}',
    );
  });

  it.each([
    { workspaces: ["destination"] },
    { workspaces: ["origin"], agents: ["codex"] },
    { workspaces: ["origin"], expect: { workspaceId: "destination" } },
  ])("rejects a scope that does not authorize the operation before dispatch", async (scope) => {
    const f = await fixture();
    const dispatch = vi.spyOn(ConversationReadStates.prototype, "update");
    const result = await f.request(f.write, scope);
    expect(result.result).toBeUndefined();
    expect(result.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
      scopeReason: "outside-claim",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects a registered workspace ID that is also another workspace's manifest alias", async () => {
    const f = await fixture({ collidingManifest: true });
    const resources = { fixture: "workspace resources" };
    const dispatch = vi
      .spyOn(WebReadRequests.prototype, "sessionProviderWorkspaceResources")
      .mockResolvedValue(resources);
    const request = {
      operation: "provider-workspace-resources",
      workspaceId: "origin",
      agent: native.agent,
    };
    const scoped = await f.request(request, { workspaces: ["origin"] });
    expect(scoped.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
      scopeReason: "ambiguous-registration",
    });
    expect(scoped.result).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await f.request(request)).result).toEqual(resources);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("omits an ambiguous workspace from the scoped catalog and its proof", async () => {
    const f = await fixture({ collidingManifest: true });
    const reply = await f.request({ operation: "catalog" }, { workspaces: ["origin"] });
    expect(reply.error).toBeUndefined();
    expect(reply.result).toMatchObject({
      scope: { workspaces: [] },
      result: { workspaces: [], sessions: [] },
    });
  });

  it("does not dispatch to a Devin runner still bound to its previous workspace", async () => {
    const f = await fixture();
    vi.spyOn(DevinSessionProvider.prototype, "boundScope").mockReturnValue({
      agent: native.agent,
      workspace_id: "destination",
    });
    const dispatch = vi.spyOn(ConversationReadStates.prototype, "update");
    const reply = await f.request(f.write, { workspaces: ["origin"] });
    expect(reply.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
      scopeReason: "binding-conflict",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses an indexed Claude proof when its exact released managed record still binds another workspace", async () => {
    const f = await fixture();
    const nativeId = randomUUID();
    const seed = new BackendStore(path.join(f.data, "agentkib.db"));
    let sessionId: string;
    try {
      const indexed = { ...native, agent: "claude-code", native_ref: nativeId } as const;
      seed.sessions.sync("destination", indexed.agent, [indexed]);
      sessionId = seed.sessions.id(indexed.agent, nativeId);
    } finally {
      seed.close();
    }
    const home = path.join(f.root, "claude");
    const workspace = path.join(f.root, "origin");
    const managed = path.join(f.data, "claude-managed");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(managed, { mode: 0o700 });
    const record: ClaudeRecord = {
      version: 1,
      id: sessionId,
      workspaceId: "origin",
      workspace,
      registeredWorkspace: workspace,
      home,
      nativeId,
      title: "Released Claude fixture",
      createdAt: "2026-11-29T00:00:00.000Z",
      adopted: true,
      released: true,
      fresh: false,
      fingerprint: null,
      snapshot: {},
      completedRequests: [],
    };
    writeFileSync(path.join(managed, `${sessionId}.json`), JSON.stringify(record), { mode: 0o600 });

    expect((await f.request({ operation: "catalog-scope", sessionId })).result).toMatchObject({
      session: { id: sessionId, workspace_id: "destination" },
    });
    const page = { events: [], next_cursor: null, warnings: [] };
    const history = vi.spyOn(ClaudeManagedReadOwner.prototype, "events").mockResolvedValue(page);
    const request = { operation: "events", sessionId };
    const scoped = await f.request(request, { workspaces: ["destination"] });
    expect(scoped.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
      scopeReason: "binding-conflict",
    });
    expect(scoped.result).toBeUndefined();
    expect(history).not.toHaveBeenCalled();
    expect((await f.request(request)).result).toEqual(page);
    expect(history).toHaveBeenCalledOnce();
  });

  it("reports an indexed alias suppressed by the managed record only to a scoped request", async () => {
    const nativeId = randomUUID();
    const f = await fixture({ sourceAgent: "claude-code", nativeRef: nativeId });
    const home = path.join(f.root, "claude");
    const workspace = path.join(f.root, "origin");
    const managed = path.join(f.data, "claude-managed");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(managed, { mode: 0o700 });
    const record: ClaudeRecord = {
      version: 1,
      id: randomUUID(),
      workspaceId: "origin",
      workspace,
      registeredWorkspace: workspace,
      home,
      nativeId,
      title: "Managed Claude fixture",
      createdAt: "2026-11-29T00:00:00.000Z",
      adopted: true,
      released: false,
      fresh: false,
      fingerprint: null,
      snapshot: {},
      completedRequests: [],
    };
    writeFileSync(path.join(managed, `${record.id}.json`), JSON.stringify(record), { mode: 0o600 });
    const request = { operation: "catalog-scope", sessionId: f.sessionId };
    expect((await f.request(request)).result).toEqual({ handled: true, session: null });
    const refused = await f.request(request, { workspaces: ["origin"] });
    expect(refused.result).toBeUndefined();
    expect(refused.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
      scopeReason: "alias",
    });
  });

  it("does not classify a failure to read scope evidence as a stable refusal", async () => {
    const f = await fixture();
    const dispatch = vi.spyOn(ConversationReadStates.prototype, "get");
    vi.spyOn(WebReadRequests.prototype, "catalogScope").mockRejectedValue(
      new Error("private native source detail"),
    );
    const reply = await f.request(f.read, { workspaces: ["origin"] });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: await f.scopeStamp(),
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not classify denial when attribution changes during both reads of the evidence", async () => {
    const f = await fixture();
    const dispatch = vi.spyOn(ConversationReadStates.prototype, "get");
    const lookup = WebReadRequests.prototype.catalogScope;
    const observed = vi
      .spyOn(WebReadRequests.prototype, "catalogScope")
      .mockImplementation(async function (this: WebReadRequests, ...args) {
        const result = await lookup.apply(this, args);
        const current = this.store.sessions.get(f.sessionId)?.workspace_id;
        this.store.sessions.sync(
          current === "origin" ? "destination" : "origin",
          native.agent,
          [native],
          false,
        );
        return result;
      });
    const before = await f.scopeStamp();
    const reply = await f.request(f.read, { workspaces: [] });
    const after = await f.scopeStamp();
    expect(after).toEqual({ ...before, attribution: before.attribution + 2 });
    expect(observed).toHaveBeenCalledTimes(2);
    expect(reply.result).toBeUndefined();
    expect(reply.error?.data).toEqual({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
      scope: after,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects host-wide bridge management with a session scope before dispatch", async () => {
    const f = await fixture();
    const status = { fixture: "bridge status" };
    const dispatch = vi.spyOn(DshBridge.prototype, "management").mockReturnValue(status);
    const request = { operation: "dsh-bridge-status", sessionId: f.sessionId };
    const scoped = await f.request(request, { workspaces: "registered" }, "claude-code");
    expect(scoped.error?.data).toMatchObject({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
    });
    expect(scoped.result).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await f.request(request, undefined, "claude-code")).result).toEqual(status);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("rejects a malformed scope without downgrading to a legacy request", async () => {
    const f = await fixture();
    const dispatch = vi.spyOn(ConversationReadStates.prototype, "get");
    const result = await f.request(f.read, { workspaces: [7] });
    expect(result.result).toBeUndefined();
    expect(result.error?.code).toBe(-32602);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["a successful result", undefined],
    ["a provider error", new Error("fixture provider error")],
  ] as const)("discards %s after an in-flight read changes attribution", async (_, failure) => {
    const f = await fixture();
    const hold = holdOperation("get", failure);
    const request = f.request(f.read, { workspaces: "registered" });
    const store = await hold.storeWhenEntered(request);
    try {
      store.sessions.sync("destination", native.agent, [native], false);
      expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("destination");
    } finally {
      hold.release();
    }
    const result = await request;
    expect(result.result).toBeUndefined();
    expect(result.error?.data).toEqual({ detail: "access-changed", scope: await f.scopeStamp() });
    expect(JSON.stringify(result)).not.toContain("fixture provider error");
    expect(hold.handler).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "a second allowed workspace",
      workspaces: ["origin", "destination"],
      unavailable: false,
    },
    { name: "an ungranted workspace", workspaces: ["origin"], unavailable: true },
    {
      name: "an excluded workspace",
      workspaces: ["origin", "destination"],
      excluded: true,
      unavailable: true,
    },
    { name: "all registered workspaces", workspaces: "registered", unavailable: false },
  ])(
    "drops stale history and classifies the current scope for $name",
    async ({ workspaces, excluded, unavailable }) => {
      const f = await fixture();
      const entry = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const storeReady = Promise.withResolvers<BackendStore>();
      const lookup = WebReadRequests.prototype.catalogScope;
      vi.spyOn(WebReadRequests.prototype, "catalogScope").mockImplementation(function (
        this: WebReadRequests,
        ...args
      ) {
        storeReady.resolve(this.store);
        return lookup.apply(this, args);
      });
      const history = vi.spyOn(SessionReaders.prototype, "events").mockImplementation(async () => {
        entry.resolve();
        await release.promise;
        return { events: [], next_cursor: null, warnings: [] };
      });
      cleanups.push(() => release.resolve());
      const pending = f.request({ operation: "events", sessionId: f.sessionId }, { workspaces });
      await Promise.race([
        entry.promise,
        pending.then((reply) => {
          throw new Error(`History did not reach the handler: ${JSON.stringify(reply)}`);
        }),
      ]);
      try {
        const store = await storeReady.promise;
        store.sessions.sync("destination", native.agent, [native], false);
        expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("destination");
        if (excluded) store.workspaces.excludeWorkspace("destination");
      } finally {
        release.resolve();
      }
      const reply = await pending;
      expect(reply.result).toBeUndefined();
      expect(reply.error?.data).toEqual({
        detail: "access-changed",
        scope: await f.scopeStamp(),
        ...(unavailable && { scopeReadUnavailable: true }),
      });
      expect(history).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps an authorized read across unrelated commits and returns the newest stamp", async () => {
    const f = await fixture();
    const hold = holdOperation("get");
    const request = f.request(f.read, { workspaces: ["origin"] });
    const store = await hold.storeWhenEntered(request);
    try {
      const unrelated = { ...native, native_ref: "unrelated-session" };
      store.sessions.sync("origin", native.agent, [unrelated], false);
      store.sessions.sync("destination", native.agent, [unrelated], false);
      store.workspaces.excludeWorkspace("destination");
    } finally {
      hold.release();
    }
    const version = (await f.rpc(RUNTIME_METHODS.scopeVersion)).result as ScopeStamp;
    expect((await request).result).toMatchObject({
      scope: {
        boot: version.boot,
        registry: version.registry,
        attribution: version.attribution,
        session: { canonical: f.sessionId, workspaceId: "origin" },
      },
      result: { readState },
    });
    expect(hold.handler).toHaveBeenCalledTimes(1);
  });

  it.each(["get", "update"] as const)(
    "remembers an in-flight %s target leaving and reentering its admitted workspace",
    async (method) => {
      const f = await fixture();
      const hold = holdOperation(method);
      const request = f.request(method === "get" ? f.read : f.write, {
        workspaces: ["origin"],
      });
      const store = await hold.storeWhenEntered(request);
      try {
        store.sessions.sync("destination", native.agent, [native], false);
        expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("destination");
        store.sessions.sync("origin", native.agent, [native], false);
        expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("origin");
      } finally {
        hold.release();
      }
      const response = await request;
      if (method === "get") {
        expect(response.result).toBeUndefined();
        expect(response.error?.data).toEqual({
          detail: "access-changed",
          scope: await f.scopeStamp(),
        });
      } else {
        expect(response.result).toMatchObject({
          scope: { session: { canonical: f.sessionId, workspaceId: "origin", changed: true } },
          result: { readState },
        });
      }
      expect(hold.handler).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "keeps an unrelated Codex change but invalidates a transient native alias (same native ID: %s)",
    async (matchNative) => {
      const nativeId = "5A57d8DC-6434-4745-83CB-20f5976A7644";
      const f = await fixture({ sourceAgent: "codex", nativeRef: nativeId });
      const hold = holdOperation("get");
      const workspace = path.join(f.root, "origin");
      vi.spyOn(SessionReaders.prototype, "resolve").mockImplementation(
        async function (this: SessionReaders, id) {
          return {
            summary: this.store.get(id)!,
            native: { ...native, agent: "codex", native_ref: nativeId },
            workspace,
          };
        },
      );
      const pending = f.request(f.read, { workspaces: ["origin"] });
      await hold.storeWhenEntered(pending);
      try {
        const alias = managedCodex(
          f.root,
          "other-managed",
          matchNative ? nativeId.toLowerCase() : randomUUID(),
        );
        saveManagedRecord(f.data, alias);
        deleteManagedSessionRecord(f.data, alias.id);
      } finally {
        hold.release();
      }
      const response = await pending;
      if (matchNative)
        expect(response.error?.data).toEqual({
          detail: "access-changed",
          scope: await f.scopeStamp(),
        });
      else expect(response.result).toMatchObject({ result: { readState } });
      expect(JSON.stringify(response)).not.toContain(nativeId);
    },
  );

  it("retains a managed proof when the matching ordinary index row is first added", async () => {
    const nativeId = randomUUID();
    const f = await fixture({ sourceAgent: "codex", nativeRef: nativeId, skipIndexed: true });
    saveManagedRecord(f.data, managedCodex(f.root, f.sessionId, nativeId));
    const hold = holdOperation("get");
    const pending = f.request(f.read, { workspaces: ["origin"] });
    const store = await hold.storeWhenEntered(pending);
    try {
      store.sessions.sync(
        "origin",
        "codex",
        [{ ...native, agent: "codex", native_ref: nativeId }],
        false,
      );
      expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("origin");
    } finally {
      hold.release();
    }
    expect((await pending).result).toMatchObject({ result: { readState } });
  });

  it("returns the original write receipt once and marks its admitted proof changed", async () => {
    const f = await fixture();
    const hold = holdOperation("update");
    const before = await f.rpc(RUNTIME_METHODS.scopeVersion);
    expect(before.error).toBeUndefined();
    const { boot, registry, attribution } = before.result as ScopeStamp;
    const request = f.request(f.write, { workspaces: ["origin"] });
    const store = await hold.storeWhenEntered(request);
    try {
      store.sessions.sync("destination", native.agent, [native], false);
      expect(store.sessions.get(f.sessionId)?.workspace_id).toBe("destination");
    } finally {
      hold.release();
    }
    const response = await request;
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      scope: {
        boot,
        registry,
        attribution: attribution + 1,
        session: {
          requested: f.sessionId,
          canonical: f.sessionId,
          agent: native.agent,
          workspaceId: "origin",
          registered: true,
          changed: true,
        },
      },
      result: { readState },
    });
    expect(hold.handler).toHaveBeenCalledTimes(1);
    expect(hold.handler).toHaveBeenCalledWith(f.sessionId, "local", "old-version", null, undefined);
  });
});

function managedCodex(root: string, id: string, nativeId: string) {
  return {
    id,
    native_id: nativeId,
    workspace_id: "origin",
    workspace: path.join(root, "origin"),
    home: path.join(root, "codex"),
    title: "Managed scope fixture",
    created_at: "2026-11-28T00:00:00.000Z",
    adopted: false,
    released: false,
  };
}
