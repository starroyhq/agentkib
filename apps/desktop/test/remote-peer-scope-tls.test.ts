// @vitest-environment node

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES, SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../packages/backend/src/commands";
import { canonicalize } from "../../../packages/backend/src/paths";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import {
  exchangeRemotePeer,
  loadRemoteTlsIdentity,
  type RemoteTlsIdentity,
  type RemoteTlsRequestHandler,
} from "../../../packages/backend/src/remote-tls";
import { ScopeVersions } from "../../../packages/backend/src/scope-versions";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";

type HandlerOutcome = { result: unknown } | { error: unknown };
const boundary = vi.hoisted(() => ({
  wait: undefined as ((operation: unknown, outcome: HandlerOutcome) => Promise<void>) | undefined,
}));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    fixture: [{ family: "IPv4", internal: false, address: "192.168.20.10" }],
  }),
}));
vi.mock("../../../packages/backend/src/remote-tls", async (original) => {
  const tls = await original<typeof import("../../../packages/backend/src/remote-tls")>();
  return {
    ...tls,
    // Keep the TLS protocol and request handler intact while binding an isolated listener.
    // The optional gate lets scope change after the handler settles and before TLS makes a frame.
    listenRemoteAgent: (
      identity: RemoteTlsIdentity,
      _address: string,
      handler: RemoteTlsRequestHandler,
    ) =>
      tls.listenRemoteAgent(
        identity,
        "127.0.0.1:0",
        async (peerId, verification, request, signal, guardWrite) => {
          let result: unknown;
          try {
            result = await handler(peerId, verification, request, signal, guardWrite);
          } catch (error) {
            await boundary.wait?.(request.op, { error });
            throw error;
          }
          await boundary.wait?.(request.op, { result });
          return result;
        },
        { allowLoopback: true },
      ),
  };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  boundary.wait = undefined;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const message = "Synthetic peer history";
const workspaceId = "fixture-workspace";
const nativeId = "thread-0";

function holdReply(operation: string) {
  const settled = Promise.withResolvers<HandlerOutcome>();
  const send = Promise.withResolvers<void>();
  boundary.wait = async (requestOperation, outcome) => {
    if (requestOperation !== operation) return;
    settled.resolve(outcome);
    await send.promise;
  };
  return { settled: settled.promise, send: send.resolve };
}

async function fixture(readStates?: ConstructorParameters<typeof RemoteAgent>[4]) {
  const root = canonicalize(mkdtempSync(path.join(tmpdir(), "agentkib-peer-scope-tls-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "codex");
  const workspace = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(workspace);
  const versions = new ScopeVersions(() => {});
  const store = new BackendStore(path.join(root, "agentkib.db"), {
    onWorkspaceRegistryChanged: versions.registryChanged,
    onSessionAttributionChanged: versions.attributionChanged,
  });
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',0)",
    workspaceId,
    workspace,
    "Fixture workspace",
  );
  const transcript = path.join(home, `${nativeId}.jsonl`);
  writeFileSync(
    transcript,
    [
      {
        type: "session_meta",
        payload: { id: nativeId, cwd: workspace, source: "cli" },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: message }],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const nativeDb = new DatabaseSync(path.join(home, "state_1.sqlite"));
  try {
    nativeDb.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,thread_source TEXT)",
    );
    nativeDb
      .prepare("INSERT INTO threads VALUES(?,?,?,?,NULL,'user')")
      .run(nativeId, transcript, workspace, "Fixture conversation");
  } finally {
    nativeDb.close();
  }
  const environment = { CODEX_HOME: home, HOME: root, USERPROFILE: root, PATH: "" };
  const native = new CodexSessions(environment);
  cleanups.push(() => native.close());
  store.sessions.sync(
    workspaceId,
    "codex",
    native.list(workspace).sessions.map((item) => item.session),
  );
  const sessionId = store.sessions.id("codex", nativeId);
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const readers = new SessionReaders(store.sessions, commands, environment, { profiles: () => [] });
  cleanups.push(() => readers.close());
  // Use real index reads and explicit committed fixture updates, with no background file watcher.
  const index = new SessionIndex(store.sessions, { list: readers.list.bind(readers) }, () => true);
  cleanups.push(() => index.close());
  const host = new RemoteAgent(root, store, readers, index, readStates, () => versions.stamp());
  cleanups.push(() => host.close());
  const { local } = (await host.request({
    operation: "configure",
    enabled: true,
    address: "192.168.20.10:39091",
    name: "Fixture host",
  })) as { local: { address: string; id: string } };
  const viewer = loadRemoteTlsIdentity(path.join(root, "viewer"));
  const exchange = async (request: Record<string, unknown>) =>
    (await exchangeRemotePeer(viewer, local.address, local.id, request, { allowLoopback: true }))
      .result;
  const { pairing_code: code } = (await host.request({ operation: "generate-code" })) as {
    pairing_code: string;
  };
  const { id } = (await exchange({ op: "pair", name: "Fixture viewer", code })) as { id: string };
  await host.request({ operation: "approve", id });

  return {
    store,
    readers,
    index,
    versions,
    sessionId,
    exchange,
    catalog: () => exchange({ op: "catalog" }),
    history: (limit = 50) => exchange({ op: "events", session_id: sessionId, limit }),
    moveToProjectless: () => {
      writeFileSync(
        path.join(home, ".codex-global-state.json"),
        JSON.stringify({ "projectless-thread-ids": [nativeId] }),
      );
      store.sessions.sync(
        SESSION_COLLECTIONS.projectless,
        "codex",
        native.list(null, { collection: "projectless" }).sessions.map((item) => item.session),
      );
    },
  };
}

it("shares registered history through the paired TLS connection and denies it after a collection move", async () => {
  const f = await fixture();
  await expect(f.catalog()).resolves.toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: workspaceId }],
  });
  await expect(f.history()).resolves.toMatchObject({ events: [{ content: message }] });
  await expect(f.history(101)).rejects.toHaveProperty("message", "REMOTE_LIMIT");
  const previous = f.versions.stamp();
  const indexGeneration = f.index.generation();

  f.moveToProjectless();
  expect(f.versions.stamp().attribution).toBeGreaterThan(previous.attribution);
  expect(f.index.generation()).toBe(indexGeneration);
  await expect(f.readers.resolve(f.sessionId)).resolves.toMatchObject({
    summary: { workspace_id: SESSION_COLLECTIONS.projectless },
  });
  await expect(f.catalog()).resolves.toMatchObject({ sessions: [] });
  await expect(f.history()).rejects.toHaveProperty("message", REMOTE_ERROR_CODES.historyReadFailed);
});

it("withholds a provider's history page when its workspace is removed before the service rechecks scope", async () => {
  const f = await fixture();
  const pageRead = Promise.withResolvers<void>();
  const sendPage = Promise.withResolvers<void>();
  const read = f.readers.events.bind(f.readers);
  vi.spyOn(f.readers, "events").mockImplementationOnce(async (input) => {
    const page = await read(input);
    expect(page.events).toMatchObject([{ content: message }]);
    pageRead.resolve();
    await sendPage.promise;
    return page;
  });
  const response = f.history().catch((error: unknown) => error);
  try {
    expect(await Promise.race([pageRead.promise.then(() => "read"), response])).toBe("read");
    const previous = f.versions.stamp();
    const indexGeneration = f.index.generation();
    f.store.workspaces.excludeWorkspace(workspaceId);
    expect(f.versions.stamp().registry).toBeGreaterThan(previous.registry);
    expect(f.index.generation()).toBe(indexGeneration);
  } finally {
    sendPage.resolve();
  }
  expect(await response).toMatchObject({ message: REMOTE_ERROR_CODES.historyReadFailed });
});

it.each(["history page", "history error"])(
  "rechecks scope at the TLS boundary after the service produced a %s",
  async (outcome) => {
    const f = await fixture();
    if (outcome === "history error") {
      vi.spyOn(f.readers, "events").mockRejectedValueOnce(
        new Error(REMOTE_ERROR_CODES.historyReadMissing),
      );
    }
    const gate = holdReply("events");
    const response = f.history().catch((error: unknown) => error);
    try {
      const settled = await Promise.race([gate.settled, response]);
      expect(settled).toMatchObject(
        outcome === "history page"
          ? { result: { events: [{ content: message }] } }
          : { error: { message: REMOTE_ERROR_CODES.historyReadMissing } },
      );
      f.store.workspaces.excludeWorkspace(workspaceId);
    } finally {
      gate.send();
    }
    expect(await response).toMatchObject({ message: REMOTE_ERROR_CODES.historyReadFailed });
  },
);

it("rechecks catalog scope at the TLS boundary after the service has returned the directory", async () => {
  const f = await fixture();
  const gate = holdReply("catalog");
  const response = f.catalog().catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { sessions: [{ id: f.sessionId, workspace_id: workspaceId }] },
    });
    f.moveToProjectless();
  } finally {
    gate.send();
  }
  expect(await response).toMatchObject({ message: "REMOTE_REQUEST_FAILED" });
});

it("rechecks an unchanged catalog version before the TLS reply", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1_000);
  const f = await fixture();
  const { catalogVersion } = (await f.exchange({ op: "catalog", ifCatalogVersion: null })) as {
    catalogVersion: string;
  };
  expect(catalogVersion).toMatch(/^[a-f0-9]{64}$/);
  const gate = holdReply("catalog");
  const response = f.exchange({ op: "catalog", ifCatalogVersion: catalogVersion });
  // Install the rejection observation before releasing the reply.
  const checked = expect(response).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
  try {
    expect(await Promise.race([gate.settled, response])).toEqual({
      result: { notModified: true, catalogVersion },
    });
    f.versions.attributionChanged();
  } finally {
    gate.send();
  }
  await checked;
});

it("returns a read-state conflict if scope changes after an applied update and before TLS writes", async () => {
  const state = {
    source: "agentkib" as const,
    status: "read" as const,
    freshness: "current" as const,
    version: "v2",
    firstUnread: null,
    latestResult: null,
  };
  const update = vi.fn(async () => state);
  const f = await fixture({
    get: async () => state,
    update,
    project: (rows) => rows,
  });
  const gate = holdReply("read-state-update");
  const response = f
    .exchange({
      op: "read-state-update",
      session_id: f.sessionId,
      expectedVersion: "v1",
      seenResultId: null,
    })
    .catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { readState: state },
    });
    f.moveToProjectless();
  } finally {
    gate.send();
  }
  expect(await response).toMatchObject({ message: "REMOTE_READ_STATE_CONFLICT" });
  expect(update).toHaveBeenCalledTimes(1);
});
