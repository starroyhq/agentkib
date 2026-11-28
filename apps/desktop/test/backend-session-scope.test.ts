// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PROTOCOL_VERSION,
  RUNTIME_METHODS,
  SESSION_SCOPE_PROOF_CAPABILITY,
  type ConversationReadState,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationReadStates } from "../../../packages/backend/src/conversation-read-state";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";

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

async function fixture() {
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
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',0)",
        workspace,
        path.join(root, workspace),
        workspace,
      );
    seed.sessions.sync("origin", native.agent, [native]);
    sessionId = seed.sessions.id(native.agent, native.native_ref);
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
  const request = (params: Record<string, unknown>, scope?: unknown) =>
    rpc(RUNTIME_METHODS.sessionRequest, {
      host: { request: params, ...(scope !== undefined && { scope }) },
    });
  return { request, rpc, sessionId, read, write };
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
    expect(result.error?.data).toMatchObject({
      detail: "workspace_not_authorized",
      stage: "not-dispatched",
    });
    expect(dispatch).not.toHaveBeenCalled();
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
    expect(result.error?.data).toMatchObject({ detail: "access-changed" });
    expect(JSON.stringify(result)).not.toContain("fixture provider error");
    expect(hold.handler).toHaveBeenCalledTimes(1);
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
