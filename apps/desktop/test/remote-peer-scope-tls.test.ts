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
    listenRemoteAgent: (
      identity: RemoteTlsIdentity,
      _address: string,
      handler: RemoteTlsRequestHandler,
    ) => tls.listenRemoteAgent(identity, "127.0.0.1:0", handler, { allowLoopback: true }),
  };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const message = "Synthetic peer history";
const workspaceId = "fixture-workspace";
const nativeId = "thread-0";

async function fixture() {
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
  const host = new RemoteAgent(root, store, readers, index, undefined, versions.stamp);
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

it("withholds a completed history page when its workspace is removed before the TLS response", async () => {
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
