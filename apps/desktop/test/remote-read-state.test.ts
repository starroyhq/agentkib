import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES, SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { Commands } from "../../../packages/backend/src/commands";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { ScopeVersions } from "../../../packages/backend/src/scope-versions";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";
import type { RemoteTlsRequestHandler } from "../../../packages/backend/src/remote-tls";

const network = vi.hoisted(() => ({ handler: undefined as RemoteTlsRequestHandler | undefined }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    test: [{ family: "IPv4", internal: false, address: "192.168.20.10" }],
  }),
}));
vi.mock("bonjour-service", () => ({
  default: class {
    find() {
      return { on() {}, start() {}, stop() {}, update() {} };
    }
    publish() {
      return { stop() {} };
    }
    destroy() {}
  },
}));
vi.mock("../../../packages/backend/src/remote-tls", async (original) => ({
  ...(await original<typeof import("../../../packages/backend/src/remote-tls")>()),
  listenRemoteAgent: async (
    _identity: unknown,
    address: string,
    handler: RemoteTlsRequestHandler,
  ) => {
    network.handler = handler;
    return { address, close: async () => {}, disconnectPeer() {} };
  },
}));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  network.handler = undefined;
});

async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-remote-read-state-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "remote"), { mode: 0o700 });
  const peer = "a".repeat(64);
  writeFileSync(
    path.join(root, "remote/devices.json"),
    JSON.stringify({
      name: "Synthetic host",
      enabled: false,
      address: null,
      connections: {},
      authorized: {
        [peer]: {
          id: peer,
          name: "Synthetic viewer",
          approved_at: 1,
          last_seen: null,
          grant_id: "grant",
        },
      },
    }),
    { mode: 0o600 },
  );
  const scope = new ScopeVersions(() => {});
  const store = new BackendStore(path.join(root, "agentkib.db"), {
    onSessionAttributionChanged: scope.attributionChanged,
    onWorkspaceRegistryChanged: scope.registryChanged,
  });
  cleanup.push(() => store.close());
  for (const [id, name] of [
    ["w", "First"],
    ["next", "Second"],
  ] as const) {
    const workspace = path.join(root, id);
    mkdirSync(workspace);
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      id,
      workspace,
      name,
      "healthy",
      "2026-11-03T00:00:00Z",
    );
  }
  const commands = new Commands();
  cleanup.push(() => commands.close());
  const readers = new SessionReaders(
    store.sessions,
    commands,
    { PATH: "", CODEX_HOME: path.join(root, "codex") },
    { profiles: () => [] },
  );
  cleanup.push(() => readers.close());
  const index = new SessionIndex(store.sessions, { list: readers.list.bind(readers) }, () => true);
  cleanup.push(() => index.close());
  const native: NativeSession = {
    native_ref: "synthetic-thread",
    agent: "codex",
    title: "Synthetic",
    created_at: null,
    updated_at: null,
    message_count: null,
    git_branch: null,
    availability: "readable",
    origin: "interactive",
    archived: false,
    sidechain: false,
  };
  const indexIn = (workspaceId: string) => store.sessions.sync(workspaceId, "codex", [native]);
  indexIn("w");
  const sessionId = store.sessions.id(native.agent, native.native_ref);
  const state = {
    source: "agentkib" as const,
    status: "unread" as const,
    freshness: "current" as const,
    version: "v1",
    firstUnread: { type: "threadStart" as const },
    latestResult: null,
  };
  const receipts = {
    get: vi.fn(async () => state),
    update: vi.fn(async () => state),
    project: <T>(rows: T[]) => rows.map((item) => ({ ...item, readState: state })),
  };
  const agent = new RemoteAgent(root, store, readers, index, receipts, () => scope.stamp());
  cleanup.push(() => agent.close());
  await agent.request({
    operation: "configure",
    enabled: true,
    address: "192.168.20.10:39091",
    name: "Synthetic host",
  });
  const request = (body: Record<string, unknown>, id = peer) =>
    network.handler!(id, "verified", body, new AbortController().signal);
  const events = { op: "events", session_id: sessionId, cursor: null, limit: 50 };
  const readState = { op: "read-state", session_id: sessionId };
  const update = {
    op: "read-state-update",
    session_id: sessionId,
    expectedVersion: "v1",
    seenResultId: null,
  };
  return {
    agent,
    peer,
    request,
    receipts,
    state,
    index,
    indexIn,
    readers,
    scope,
    store,
    sessionId,
    events,
    readState,
    update,
    disableIndex: () => {
      index.invalidate();
      writeFileSync(
        path.join(root, "preferences.json"),
        JSON.stringify({ session_index_enabled: false }),
      );
      scope.registryChanged();
    },
  };
}

it("projects and acknowledges through an approved read-only peer with a host-owned scope", async () => {
  const f = await fixture();
  expect(await f.request({ op: "catalog" })).toMatchObject({
    readStateMarkVersion: 1,
    sessions: [{ id: f.sessionId, readState: f.state }],
  });
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
  expect(await f.request(f.update)).toEqual({ readState: f.state });
  expect(f.receipts.get).toHaveBeenCalledExactlyOnceWith(f.sessionId, "local");
  expect(f.receipts.update).toHaveBeenCalledExactlyOnceWith(
    f.sessionId,
    "local",
    "v1",
    null,
    undefined,
  );
  expect(await f.request({ ...f.update, mark: "unread" })).toEqual({ readState: f.state });
  expect(f.receipts.update).toHaveBeenLastCalledWith(f.sessionId, "local", "v1", null, "unread");
});

it("rejects unpaired peers, injected identity and unregistered sessions", async () => {
  const f = await fixture();
  await expect(f.request(f.readState, "unknown")).rejects.toThrow("revoked");
  await expect(f.request({ ...f.readState, readerScope: "other" })).rejects.toThrow(
    "invalid read-state request",
  );
  await expect(f.request({ ...f.update, session_id: "other", mark: "unread" })).rejects.toThrow(
    "read-state-unsupported",
  );
  await expect(f.request({ ...f.update, mark: "invalid" })).rejects.toThrow(
    "invalid read-state request",
  );
  expect(f.receipts.get).not.toHaveBeenCalled();
  expect(f.receipts.update).not.toHaveBeenCalled();
});

it("does not replay a conflict and rechecks revocation after native completion", async () => {
  const f = await fixture();
  f.receipts.update.mockRejectedValueOnce(new Error("read-state-conflict"));
  await expect(f.request(f.update)).rejects.toThrow("read-state-conflict");
  expect(f.receipts.update).toHaveBeenCalledTimes(1);
  f.receipts.update.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return f.state;
  });
  await expect(f.request(f.update)).rejects.toThrow("revoked");
  expect(f.receipts.update).toHaveBeenCalledTimes(2);
});

it("redacts history failures and rechecks the peer before disclosing a history reason", async () => {
  const f = await fixture();
  const read = vi.spyOn(f.readers, "events");
  read.mockRejectedValueOnce(new Error("Failed to read /private/synthetic.jsonl"));
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.historyReadFailed,
  );
  read.mockRejectedValueOnce(new Error(REMOTE_ERROR_CODES.transcriptCursorStale));
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  read.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
  });
  await expect(f.request(f.events)).rejects.toHaveProperty("message", "revoked");
});

it("does not dispatch an acknowledgement after revocation during session preflight", async () => {
  const f = await fixture();
  const scope = f.store.sessions.registeredCatalogScope.bind(f.store.sessions);
  let revocation: Promise<unknown> | undefined;
  vi.spyOn(f.store.sessions, "registeredCatalogScope").mockImplementationOnce((sessionId) => {
    const session = scope(sessionId);
    revocation = f.agent.request({ operation: "revoke", id: f.peer });
    return session;
  });
  await expect(f.request(f.update)).rejects.toThrow("revoked");
  await revocation;
  expect(f.receipts.update).not.toHaveBeenCalled();
});

const page: ConversationEventPage = { events: [], next_cursor: "synthetic-cursor", warnings: [] };

it("serves targeted reads even when their workspace exceeds the catalog limit", async () => {
  const f = await fixture();
  f.store.sql.run(
    `WITH RECURSIVE fixture_rows(n) AS (
       SELECT 1 UNION ALL SELECT n+1 FROM fixture_rows WHERE n<20000
     )
     INSERT INTO conversation_sessions(id,workspace_id,agent,availability,last_indexed_at)
     SELECT 'fixture-' || n,'w','claude-code','readable','2026-11-03T00:00:00Z'
     FROM fixture_rows`,
  );
  await expect(f.request({ op: "catalog" })).rejects.toThrow("response-too-large");

  const indexRead = vi.spyOn(f.index, "read");
  const list = vi.spyOn(f.store.sessions, "list");
  const read = vi.spyOn(f.readers, "events").mockResolvedValue(page);
  await expect(f.request(f.events)).resolves.toEqual(page);
  await expect(f.request(f.readState)).resolves.toEqual({ readState: f.state });
  await expect(f.request(f.update)).resolves.toEqual({ readState: f.state });
  expect(read).toHaveBeenCalledOnce();
  expect(f.receipts.get).toHaveBeenCalledOnce();
  expect(f.receipts.update).toHaveBeenCalledOnce();
  expect(indexRead).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("keeps a session readable after it moves between registered workspaces", async () => {
  const f = await fixture();
  const epoch = f.index.generation();
  const stamp = f.scope.stamp();
  vi.spyOn(f.readers, "events").mockResolvedValue(page);
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "w" }],
  });
  expect(await f.request(f.events)).toEqual(page);

  f.indexIn("next");
  expect(f.index.generation()).toBe(epoch);
  expect(f.scope.stamp()).toMatchObject({ attribution: stamp.attribution + 1 });
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "next" }],
  });
  expect(await f.request(f.events)).toEqual(page);
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
});

it.each(["projectless", "unregistered"] as const)(
  "stops sharing a previously readable %s session",
  async (outside) => {
    const f = await fixture();
    const epoch = f.index.generation();
    const read = vi.spyOn(f.readers, "events").mockResolvedValue(page);
    expect(await f.request(f.events)).toEqual(page);
    if (outside === "projectless") {
      f.indexIn(SESSION_COLLECTIONS.projectless);
      expect(f.store.sessions.get(f.sessionId)?.workspace_id).toBe(SESSION_COLLECTIONS.projectless);
    } else {
      f.store.workspaces.excludeWorkspace("w");
      expect(f.store.sessions.get(f.sessionId)).toBeNull();
    }
    expect(f.index.generation()).toBe(epoch);
    expect(await f.request({ op: "catalog" })).toMatchObject({ sessions: [] });
    await expect(f.request(f.events)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    await expect(f.request(f.readState)).rejects.toThrow(
      REMOTE_ERROR_CODES.readStateUnsupportedDetail,
    );
    await expect(f.request(f.update)).rejects.toThrow(
      REMOTE_ERROR_CODES.readStateUnsupportedDetail,
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.receipts.get).not.toHaveBeenCalled();
    expect(f.receipts.update).not.toHaveBeenCalled();
  },
);

it.each(["clear", "disable", "revoke"] as const)(
  "keeps rejecting an in-flight history read when sharing is invalidated by %s",
  async (action) => {
    const f = await fixture();
    vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
      if (action === "clear") {
        f.index.clear({ workspaceId: "w" });
        f.scope.registryChanged();
      } else if (action === "disable") {
        f.disableIndex();
      } else {
        await f.agent.request({ operation: "revoke", id: f.peer });
      }
      return page;
    });
    await expect(f.request(f.events)).rejects.toThrow(
      action === "revoke" ? "revoked" : "index-disabled",
    );
    await expect(f.request(f.events)).rejects.toThrow(
      action === "clear"
        ? REMOTE_ERROR_CODES.historyReadFailed
        : action === "disable"
          ? "index-disabled"
          : "revoked",
    );
  },
);

it.each(["attribution", "registry"] as const)(
  "discards an in-flight history page if the %s version changed",
  async (version) => {
    const f = await fixture();
    const epoch = f.index.generation();
    const stamp = f.scope.stamp();
    const read = vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
      if (version === "attribution") {
        f.indexIn("next");
        f.indexIn("w");
      } else {
        f.scope.registryChanged();
      }
      return page;
    });
    await expect(f.request(f.events)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    expect(f.index.generation()).toBe(epoch);
    expect(f.scope.stamp()).toEqual({
      ...stamp,
      [version]: stamp[version] + (version === "attribution" ? 2 : 1),
    });
    expect(f.store.sessions.get(f.sessionId)?.workspace_id).toBe("w");
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(page);
    expect(await f.request(f.events)).toEqual(page);
  },
);

it("uses a safe history error if scope changes before returning a provider failure", async () => {
  const f = await fixture();
  vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
    f.store.workspaces.excludeWorkspace("w");
    throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
  });
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.historyReadFailed,
  );
});

it("discards an in-flight read-state get after a registry change", async () => {
  const f = await fixture();
  f.receipts.get.mockImplementationOnce(async () => {
    f.scope.registryChanged();
    return f.state;
  });
  await expect(f.request(f.readState)).rejects.toThrow(
    REMOTE_ERROR_CODES.readStateUnavailableDetail,
  );
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
});

it("reports a changed read-state result without replaying an update that already ran", async () => {
  const f = await fixture();
  const committed = { ...f.state, version: "v2" };
  f.receipts.update.mockImplementationOnce(async () => {
    f.receipts.get.mockResolvedValue(committed);
    f.indexIn("next");
    return committed;
  });
  await expect(f.request(f.update)).rejects.toThrow(REMOTE_ERROR_CODES.readStateConflictDetail);
  expect(f.receipts.update).toHaveBeenCalledTimes(1);
  expect(await f.request(f.readState)).toEqual({ readState: committed });
});

it("rebuilds an in-flight catalog against current session attribution", async () => {
  const f = await fixture();
  const read = f.index.read.bind(f.index);
  vi.spyOn(f.index, "read").mockImplementationOnce(async (workspaceId) => {
    const oldRows = await read(workspaceId);
    expect(workspaceId).toBe("w");
    expect(oldRows.map(({ id }) => id)).toEqual([f.sessionId]);
    f.indexIn("next");
    return oldRows;
  });
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "next" }],
  });
});

it("does not publish a catalog if attribution changes again during its rebuild", async () => {
  const f = await fixture();
  const read = f.index.read.bind(f.index);
  const readWithMove = vi.spyOn(f.index, "read").mockImplementation(async (workspaceId) => {
    const oldRows = await read(workspaceId);
    if (workspaceId === "w") {
      f.indexIn("next");
      f.indexIn("w");
    }
    return oldRows;
  });
  await expect(f.request({ op: "catalog" })).rejects.toThrow("request-failed");
  expect(readWithMove.mock.calls.filter(([workspaceId]) => workspaceId === "w")).toHaveLength(2);
});
