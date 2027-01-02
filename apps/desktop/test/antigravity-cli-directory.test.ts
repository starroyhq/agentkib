// @vitest-environment node
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityHistory } from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import { antigravityLocalRef } from "../../../packages/backend/src/agents/antigravity/antigravity-local-history";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { AntigravityWriter } from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { cliHistorySource } from "../../../packages/backend/src/agents/antigravity/shared-local-history";
import { Commands } from "../../../packages/backend/src/commands";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import { BackendStore } from "../../../packages/backend/src/store";
import { antigravityBindingReconciliationFixture } from "./fixtures/antigravity-binding-reconciliation";
import { saveAntigravityCliHistory } from "./fixtures/antigravity-history-search";

const second = "aaaaaaaa-2222-4333-8444-555555555555";
const agent = "antigravity";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture(privateLibrary = false) {
  const f = antigravityBindingReconciliationFixture();
  const { nativeId, workspaceId } = f.binding;
  saveAntigravityCliHistory(f.home, f.workspace, nativeId, [
    [14, "Local question"],
    [15, "Local answer"],
  ]);
  const root = path.dirname(path.dirname(f.nativeFile));
  const file = path.join(root, "conversation_summaries.db");
  const executable = path.join(f.home, process.platform === "win32" ? "agy.exe" : "agy");
  writeFileSync(executable, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const env = {
    HOME: f.home,
    PATH: f.home,
    CLAUDE_CONFIG_DIR: path.join(f.home, ".claude"),
    CODEX_HOME: path.join(f.home, ".codex"),
    DEVIN_SESSIONS_DIR: path.join(f.home, ".devin"),
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    AGENTKIB_ANTIGRAVITY_ACP_BIN: executable,
    ...(privateLibrary && { AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT: f.dataDir }),
  };
  const store = new BackendStore(path.join(f.dataDir, "agentkib.db"));
  const commands = new Commands();
  const dataDir = privateLibrary ? path.join(f.dataDir, "host") : f.dataDir;
  if (privateLibrary) mkdirSync(dataDir);
  const policy = new ProviderPolicy(dataDir, env);
  const readers = new SessionReaders(
    store.sessions,
    commands,
    env,
    { profiles: () => [] },
    undefined,
    undefined,
    policy,
  );
  const index = new SessionIndex(store.sessions, readers, () => true);
  onTestFinished(() => {
    index.close();
    readers.close();
    commands.close();
    store.close();
  });
  const location = pathToFileURL(f.workspace).href;
  const update = (write: (db: DatabaseSync) => void) => {
    const db = new DatabaseSync(file);
    try {
      write(db);
    } finally {
      db.close();
    }
  };
  update((db) => {
    db.exec(
      "ALTER TABLE conversation_summaries ADD COLUMN title TEXT; UPDATE conversation_summaries SET title='Local CLI'",
    );
  });
  return {
    ...f,
    env,
    policy,
    root,
    file,
    update,
    readers,
    store,
    index,
    workspaceId,
    location,
    list: () => readers.list(agent, f.workspace),
    scan: () => index.refreshSource(workspaceId, agent),
    state: () => index.catalogSourceStates([workspaceId])[0],
  };
}

it("indexes a verified CLI summary without invoking an updater check or granting control", async () => {
  const f = fixture();
  const probe = vi.spyOn(Commands.prototype, "run").mockResolvedValue({
    bytes: Buffer.from("10 1 /fixture/Antigravity.app/Contents/Frameworks/ShipIt\n"),
    success: true,
    truncated: false,
    error: "",
    exitCode: 0,
  });
  vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
  const list = vi.spyOn(AntigravitySessions.prototype, "list");
  const spawn = vi.spyOn(AntigravityAcp, "spawn").mockImplementation(() => {
    throw new Error("Unexpected ACP launch");
  });
  const snapshot = () => [
    readdirSync(f.root),
    readdirSync(path.dirname(f.nativeFile)),
    readFileSync(f.file),
    readFileSync(f.nativeFile),
  ];
  const before = snapshot();
  expect(await f.scan()).toMatchObject([
    { id: f.binding.sessionId, title: "Local CLI", availability: "readable" },
  ]);
  expect(f.state()).toMatchObject({ state: "complete", failureReasons: [] });
  expect(await f.readers.resolve(f.binding.sessionId)).toMatchObject({
    native: { native_ref: f.binding.nativeId },
    workspace: f.workspace,
    historySourceIdentity: expect.any(String),
  });
  expect(await f.readers.events({ sessionId: f.binding.sessionId })).toMatchObject({
    events: [{ content: "Local question" }, { content: "Local answer" }],
    warnings: [],
  });
  expect(probe).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
  await expect(
    f.readers.resolve(f.binding.sessionId, { requireCompleteSource: true }),
  ).rejects.toThrow("antigravity-acp-list");
  expect(probe).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("lists, pages and exports verified default CLI history in the bundled history worker", async () => {
  const f = fixture();
  const history = new AntigravityHistory(f.env, {
    providerPolicy: f.policy,
    workerFilename: path.resolve("dist-electron/backend-antigravity-history.cjs"),
  });
  try {
    const listing = await history.list(f.workspace);
    expect(listing).toMatchObject({
      sourceState: "complete",
      sessions: [{ native_ref: f.binding.nativeId, title: "Local CLI" }],
    });
    f.store.sessions.sync(f.workspaceId, agent, listing.sessions);
    const summary = f.store.sessions.get(f.binding.sessionId)!;
    const id = listing.sessions[0]!.native_ref;
    const local = new AntigravityLocalStore(f.env);
    const proof = local.proveHistoryWorkspace(id, f.workspace);
    const source = cliHistorySource(local, id, proof, f.workspace);
    const latest = await history.cliEvents(source, null, 1);
    expect(latest).toMatchObject({
      events: [{ kind: "agent-message", content: "Local answer" }],
      next_cursor: expect.any(String),
      warnings: [],
    });
    expect(await history.cliEvents(source, latest.next_cursor, 1)).toMatchObject({
      events: [{ kind: "user-message", content: "Local question" }],
      next_cursor: null,
      warnings: [],
    });
    expect(await history.cliDocument(source, { ...summary, agent })).toMatchObject({
      turns: [
        { role: "user", blocks: [{ text: "Local question" }] },
        { role: "assistant", blocks: [{ text: "Local answer" }] },
      ],
      losses: [],
    });
    f.update((db) => db.exec("UPDATE conversation_summaries SET workspace_uris='[]'"));
    await expect(history.cliEvents(source, null, 1)).rejects.toThrow("history-source-changed");
    await expect(history.cliDocument(source, { ...summary, agent })).rejects.toThrow(
      "history-source-changed",
    );
  } finally {
    await history.close();
  }
});

it("keeps local CLI history readable with ACP disabled and refuses native controls", async () => {
  const f = fixture();
  f.policy.change(agent, false, () => {});
  const probe = vi.spyOn(AntigravityWriter.prototype, "refusal");
  const list = vi.spyOn(AntigravitySessions.prototype, "list");
  const spawn = vi.spyOn(AntigravityAcp, "spawn");
  expect(await f.scan()).toMatchObject([{ id: f.binding.sessionId, title: "Local CLI" }]);
  expect(await f.readers.events({ sessionId: f.binding.sessionId })).toMatchObject({
    events: [{ content: "Local question" }, { content: "Local answer" }],
  });
  await expect(
    f.readers.resolve(f.binding.sessionId, { requireCompleteSource: true }),
  ).rejects.toThrow("antigravity-acp-disabled");
  expect(probe).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("does not enumerate or retain an unbound trajectory in a private library", async () => {
  const f = fixture(true);
  const scan = vi.spyOn(AntigravityLocalStore.prototype, "cliTrajectorySnapshot");
  f.store.sessions.sync(f.workspaceId, agent, [f.native]);
  expect(await f.list()).toMatchObject({ sessions: [], incomplete: false });
  expect(await f.scan()).toEqual([]);
  expect(f.store.sessions.get(f.binding.sessionId)).toBeNull();
  expect(scan).not.toHaveBeenCalled();
});

it("retains previous coverage and a missing row without turning an unscanned increment into a failure", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture();
  const old = { ...f.native, native_ref: second, title: "Earlier CLI" };
  f.store.sessions.sync(f.workspaceId, agent, [old]);
  const oldTime = f.state()!.lastSuccessAt;
  vi.setSystemTime(Date.now() + 60_000);
  expect((await f.scan()).map((row) => row.title).sort()).toEqual(["Earlier CLI", "Local CLI"]);
  expect(f.state()).toMatchObject({
    state: "not-scanned",
    lastSuccessAt: oldTime,
    failureReasons: [],
  });
  expect(f.index.catalogSources([f.workspaceId])).toContainEqual({
    workspaceId: f.workspaceId,
    agent,
    complete: false,
    reasons: ["not-scanned"],
    deferredWithCoverage: true,
  });
  expect(f.index.incompleteSources([f.workspaceId])).toContainEqual({
    workspaceId: f.workspaceId,
    agent,
    progressOnly: true,
  });
  f.store.sessions.failure(f.workspaceId, agent, '["antigravity-acp-list"]');
  await f.scan();
  expect(f.state()).toMatchObject({
    lastSuccessAt: oldTime,
    failureReasons: ["antigravity-acp-list"],
  });
  new DatabaseSync(path.join(f.root, "conversations", second + ".db")).close();
  expect(await f.list()).toMatchObject({ incomplete: true, sourceState: "not-scanned" });
  f.update((db) =>
    db
      .prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?)")
      .run(second, JSON.stringify([f.location]), "Recovered CLI"),
  );
  expect((await f.scan()).map((row) => row.title).sort()).toEqual(["Local CLI", "Recovered CLI"]);
  expect(f.state()).toMatchObject({ state: "complete", failureReasons: [] });
  expect(f.state()!.lastSuccessAt).not.toBe(oldTime);
});

it("keeps proven rows on a damaged record and the last good catalog on a rejected source", async () => {
  const f = fixture();
  await f.scan();
  const oldTime = f.state()!.lastSuccessAt;
  f.update((db) =>
    db
      .prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?)")
      .run(second, JSON.stringify([f.location]), "Missing trajectory"),
  );
  expect(await f.list()).toMatchObject({
    sourceState: "list-partial",
    incomplete: true,
    sessions: [{ native_ref: f.binding.nativeId }],
    issues: [{ scope: "workspace", code: "antigravity-trajectory-record", id: second }],
  });
  await f.scan();
  expect(f.state()).toMatchObject({
    state: "list-partial",
    lastSuccessAt: oldTime,
    failureReasons: ["antigravity-trajectory-record"],
  });
  renameSync(f.file, f.file + ".old");
  writeFileSync(f.file, "not sqlite");
  expect(await f.list()).toMatchObject({
    sourceState: "list-failed",
    sourceFailed: true,
    incomplete: true,
    sessions: [],
  });
  expect(await f.scan()).toMatchObject([{ id: f.binding.sessionId, title: "Local CLI" }]);
  expect(f.state()).toMatchObject({
    state: "list-failed",
    lastSuccessAt: oldTime,
    failureReasons: ["antigravity-database-source"],
  });
});

it("leaves an active summary WAL and shared memory untouched until a closed snapshot is available", async () => {
  const f = fixture();
  await f.scan();
  const prior = f.state()!.lastSuccessAt;
  const active = new DatabaseSync(f.file);
  try {
    active.exec(
      "PRAGMA journal_mode=WAL; UPDATE conversation_summaries SET title='Committed update'",
    );
    const snapshot = () => ["", "-wal", "-shm"].map((suffix) => readFileSync(f.file + suffix));
    const before = snapshot();
    expect(await f.scan()).toMatchObject([{ id: f.binding.sessionId, title: "Local CLI" }]);
    expect(f.state()).toMatchObject({
      state: "not-scanned",
      lastSuccessAt: prior,
      failureReasons: [],
    });
    expect(snapshot()).toEqual(before);
  } finally {
    active.close();
  }
  expect(await f.scan()).toMatchObject([{ id: f.binding.sessionId, title: "Committed update" }]);
  expect(f.state()).toMatchObject({ state: "complete" });
});

it("rejects a trajectory whose physical database is shared by two native IDs", async () => {
  const f = fixture();
  linkSync(f.nativeFile, path.join(f.root, "conversations", second + ".db"));
  f.update((db) =>
    db
      .prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?)")
      .run(second, JSON.stringify([f.location]), "Alias"),
  );
  const listing = await f.list();
  expect(listing).toMatchObject({ sourceState: "list-partial", sessions: [] });
  expect(listing.issues?.map(({ id }) => id).sort()).toEqual([f.binding.nativeId, second]);
});

it("refuses ambiguous ownership and prevents an App copy from replacing a raw CLI identity", async () => {
  const f = fixture();
  new DatabaseSync(path.join(f.root, "conversations", second + ".db")).close();
  const other = path.join(f.home, "other");
  mkdirSync(other);
  f.update((db) =>
    db
      .prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?)")
      .run(second, JSON.stringify([f.location, pathToFileURL(other).href]), "Ambiguous"),
  );
  expect(await f.list()).toMatchObject({
    sessions: [{ native_ref: f.binding.nativeId }],
    issues: [{ code: "antigravity-database-record", scope: "workspace", id: second }],
  });
  f.update((db) =>
    db
      .prepare("UPDATE conversation_summaries SET workspace_uris=? WHERE conversation_id=?")
      .run(JSON.stringify([f.location, "not-a-file-uri"]), second),
  );
  expect(await f.list()).toMatchObject({
    sourceState: "list-partial",
    sessions: [{ native_ref: f.binding.nativeId }],
    issues: [{ code: "antigravity-database-record", scope: "workspace", id: second }],
  });
  const app = path.join(f.home, ".gemini", "antigravity");
  mkdirSync(path.join(app, "conversations"), { recursive: true });
  writeFileSync(path.join(app, "conversations", f.binding.nativeId + ".pb"), "App history");
  const db = new DatabaseSync(path.join(app, "conversation_summaries.db"));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, title TEXT, last_modified_time TEXT, raw_summary BLOB);
      CREATE TABLE conversations_fts(conversation_id TEXT, chunk_index INTEGER, chunk_first_step INTEGER, chunk_last_step INTEGER,
        user_body TEXT, agent_body TEXT, user_step_byte_offsets BLOB, agent_step_byte_offsets BLOB);
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?, NULL, NULL)").run(
      f.binding.nativeId,
      JSON.stringify([f.location]),
      "App copy",
    );
  } finally {
    db.close();
  }
  f.store.sessions.sync(f.workspaceId, agent, [f.native]);
  const listing = await f.readers.list(agent, f.workspace, {
    indexedSessionIds: [f.binding.sessionId],
  });
  expect(listing.sessions).toMatchObject([
    { native_ref: antigravityLocalRef("app", f.binding.nativeId), title: "App copy" },
  ]);
  expect(listing.issues).toContainEqual({
    code: "antigravity-trajectory-record",
    scope: "workspace",
    id: f.binding.nativeId,
  });
  await expect(f.readers.resolve(f.binding.sessionId)).rejects.toThrow("session-unavailable");
  renameSync(f.nativeFile, f.nativeFile + ".old");
  const missing = await f.readers.list(agent, f.workspace, {
    indexedSessionIds: [f.binding.sessionId],
  });
  expect(missing.sessions).toMatchObject([
    { native_ref: antigravityLocalRef("app", f.binding.nativeId), title: "App copy" },
  ]);
  await expect(f.readers.resolve(f.binding.sessionId)).rejects.toThrow("session-unavailable");
});
