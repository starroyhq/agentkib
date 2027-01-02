// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import {
  HISTORY_SEARCH_METHODS as searchMethods,
  RUNTIME_METHODS,
  type HistorySearchResult,
} from "@agentkib/runtime-protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { HermesSessions } from "../../../packages/backend/src/hermes-sessions";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { BackendStore } from "../../../packages/backend/src/store";
import {
  inspectSessionScopeMigration,
  prepareSessionScopeMigration,
  rollbackSessionScopeMigration,
} from "../../../packages/backend/src/sessions/session-scope-migration-operator";
import { sessionScopeNativeIdentityHash } from "../../../packages/backend/src/sessions/session-scope-registry";

const timestamp = "2026-12-28T00:00:00Z";
const marker = "synthetic-migration-marker";
const backendBundle = path.resolve("dist-electron/backend.cjs");
const waitForIndexing = (assertion: () => Promise<void>) =>
  vi.waitFor(assertion, { timeout: 5_000 });
const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as { createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv };

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-scope-migration-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const archive = path.join(root, "archive");
  for (const directory of [home, project, archive]) mkdirSync(directory, { mode: 0o700 });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const environment = {
    ...createIsolatedWorkerEnvironment(home),
    PATH: root,
    HERMES_HOME: home,
    CODEX_HOME: path.join(home, "codex"),
    AGENTKIB_SEARCH_PASS_INTERVAL_MS: "0",
    AGENTKIB_SEARCH_RETRY_WAIT_MS: "0",
    AGENTKIB_CATALOG_SCOPE: "",
  };
  writeFileSync(
    path.join(root, "preferences.json"),
    JSON.stringify({ session_index_enabled: true, session_content_search_enabled: true }),
  );
  const old = path.join(home, "state.db");
  const native = new DatabaseSync(old);
  try {
    native.exec(
      "CREATE TABLE sessions(id TEXT,title TEXT,cwd TEXT,started_at TEXT,updated_at TEXT); CREATE TABLE messages(session_id TEXT,role TEXT,content TEXT,timestamp TEXT)",
    );
    for (const id of ["kept", "revoked", "outside"]) {
      native
        .prepare("INSERT INTO sessions VALUES(?,?,?,?,?)")
        .run(id, id, project, timestamp, timestamp);
      native
        .prepare("INSERT INTO messages VALUES(?,?,?,?)")
        .run(id, "assistant", `${marker} ${id}`, timestamp);
    }
  } finally {
    native.close();
  }
  const filename = path.join(root, "agentkib.db");
  const store = new BackendStore(filename);
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,manifest_workspace_id,name,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
    "workspace",
    project,
    "workspace",
    "Fixture",
    "healthy",
    timestamp,
  );
  const sources = new HermesSessions(environment).list(project).sessions;
  const refs = new Map(
    sources.flatMap(({ source, session }) =>
      source.type === "sqlite" ? [[source.sessionId, session.native_ref] as const] : [],
    ),
  );
  const rows = sources.map(({ session }) => session);
  store.sessions.sync("workspace", "hermes", rows);
  const id = (nativeId: string) => store.sessions.id("hermes", refs.get(nativeId)!);
  const register = (nativeId: string) =>
    store.sessions.scopeRegistry.register({
      sessionId: id(nativeId),
      workspaceId: "workspace",
      agent: "hermes",
      scope: "owned",
      evidence: "created",
      nativeIdentityHash: sessionScopeNativeIdentityHash("hermes", refs.get(nativeId)!),
      sourceHostId: null,
      recordedAt: timestamp,
      revokedAt: null,
    });
  return { root, home, archive, old, filename, store, register, id, environment };
}

it(
  "rebuilds the actual scoped search cache twice without restoring revoked or external index entries",
  { timeout: 25_000 },
  async () => {
    const f = fixture();
    f.register("kept");
    f.register("revoked");
    const search = new HistorySearch(
      f.store,
      f.root,
      f.environment,
      { profiles: () => [] },
      { workerFilename: path.resolve("dist-electron/backend-history-search.cjs") },
    );
    onTestFinished(async () => {
      await search.close();
      f.store.close();
    });
    const query = () =>
      search.request(searchMethods.query, { query: marker }) as Promise<HistorySearchResult>;
    search.refresh(undefined, true);
    await waitForIndexing(async () => expect((await query()).hits).toHaveLength(3));
    const backupFile = path.join(f.archive, "older.sqlite");
    const opening = await prepareSessionScopeMigration(search, backupFile);
    expect(opening).toMatchObject({
      backup: "saved",
      preflight: { total: 3, owned: 2, unregistered: 1, registryGeneration: "2" },
    });
    expect(JSON.stringify(opening)).not.toContain(marker);
    expect(lstatSync(backupFile).mode & 0o222).toBe(0);
    const frozen = readFileSync(backupFile);
    const original = readFileSync(f.old);
    const archive = new DatabaseSync(backupFile, { readOnly: true });
    try {
      expect(archive.prepare("SELECT count(*) AS count FROM sessions").get()).toMatchObject({
        count: 3,
      });
    } finally {
      archive.close();
    }
    await expect(rollbackSessionScopeMigration(search, backupFile)).rejects.toThrow(
      "session-scope-rollback-requires-owned-scope",
    );
    expect((await query()).hits).toHaveLength(3);

    f.environment.AGENTKIB_CATALOG_SCOPE = "owned";
    const tombstone = f.store.sessions.scopeRegistry.revoke(
      f.id("revoked"),
      "2026-12-28T00:01:00Z",
    );
    for (let count = 0; count < 2; count++) {
      const cache = new DatabaseSync(search.filename);
      try {
        cache.exec("PRAGMA busy_timeout=1000");
        cache.prepare("INSERT INTO metadata VALUES(?,?)").run("fixture-cache-tag", "discard me");
      } finally {
        cache.close();
      }
      expect(await rollbackSessionScopeMigration(search, backupFile)).toMatchObject({
        total: 3,
        owned: 1,
        unregistered: 2,
        registryGeneration: "3",
      });
      await waitForIndexing(async () => {
        expect((await query()).hits.map(({ location }) => location.sessionId)).toEqual([
          f.id("kept"),
        ]);
      });
      const rebuilt = new DatabaseSync(search.filename, { readOnly: true });
      try {
        expect(
          rebuilt.prepare("SELECT value FROM metadata WHERE key=?").get("fixture-cache-tag"),
        ).toBeUndefined();
      } finally {
        rebuilt.close();
      }
      expect(f.store.sessions.listCatalog("workspace").map(({ id }) => id)).toEqual([f.id("kept")]);
      expect(f.store.sessions.scopeRegistry.get(f.id("revoked"))).toEqual(tombstone);
      expect(f.store.sessions.scopeRegistry.generation()).toBe(3n);
      expect(f.environment.AGENTKIB_CATALOG_SCOPE).toBe("owned");
      expect(readFileSync(backupFile)).toEqual(frozen);
      expect(readFileSync(f.old)).toEqual(original);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "preserves existing files and rejects linked or writable rollback backups",
  async () => {
    const f = fixture();
    const search = new HistorySearch(f.store, f.root, f.environment, { profiles: () => [] });
    onTestFinished(async () => {
      await search.close();
      f.store.close();
    });
    const missing = path.join(f.archive, "missing.sqlite");
    expect(await prepareSessionScopeMigration(search, missing)).toMatchObject({
      backup: "no-index",
    });
    expect(lstatSync(missing, { throwIfNoEntry: false })).toBeUndefined();
    await expect(prepareSessionScopeMigration(search, search.filename)).rejects.toThrow(
      "session-scope-backup-is-live-index",
    );

    const selected = path.join(f.archive, "backup.sqlite");
    writeFileSync(selected, "preserved content");
    await expect(prepareSessionScopeMigration(search, selected)).rejects.toThrow(
      "session-scope-backup-exists",
    );
    expect(readFileSync(selected, "utf8")).toBe("preserved content");
    f.environment.AGENTKIB_CATALOG_SCOPE = "owned";
    await expect(rollbackSessionScopeMigration(search, selected)).rejects.toThrow(
      "session-scope-backup-not-sealed",
    );
    chmodSync(selected, 0o400);
    await expect(rollbackSessionScopeMigration(search, selected)).rejects.toThrow();

    const symlink = path.join(f.archive, "linked.sqlite");
    symlinkSync(selected, symlink);
    await expect(prepareSessionScopeMigration(search, symlink)).rejects.toThrow(
      "session-scope-unsafe-search-index",
    );
    const hardlink = path.join(f.archive, "hardlinked.sqlite");
    linkSync(selected, hardlink);
    await expect(rollbackSessionScopeMigration(search, hardlink)).rejects.toThrow(
      "session-scope-unsafe-search-index",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "keeps older unproven rows isolated across a real pre-COMMIT process death and restart",
  { timeout: 25_000 },
  async () => {
    const f = fixture();
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    const closed = once(listener, "close");
    listener.close();
    await closed;
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({
        session_index_enabled: true,
        session_content_search_enabled: false,
        mcp_network: { port, lan_enabled: false, lan_risk_accepted: false },
      }),
    );
    try {
      f.store.sql.database.exec(
        "DROP TABLE session_scope_registry; DROP TABLE session_scope_registry_meta",
      );
      expect(inspectSessionScopeMigration(f.store)).toMatchObject({
        total: 3,
        owned: 0,
        unregistered: 3,
        registryGeneration: null,
      });
    } finally {
      f.store.close();
    }
    const hook = path.join(f.root, "pause-commit.cjs");
    writeFileSync(
      hook,
      `
    const { DatabaseSync } = require("node:sqlite");
    const { writeSync } = require("node:fs");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "COMMIT" && this.location() === process.env.SCOPE_MIGRATION_TEST_FILE &&
          this.prepare("SELECT registry_generation FROM session_scope_registry_meta WHERE id=1").get().registry_generation === 0) {
        writeSync(2, "index-migration-at-commit\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      return exec.call(this, sql);
    };
  `,
    );
    const environment = {
      ...f.environment,
      AGENTKIB_CATALOG_SCOPE: "owned",
      SCOPE_MIGRATION_TEST_FILE: f.filename,
    };
    const interrupted = spawn(process.execPath, ["--require", hook, backendBundle], {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    onTestFinished(() => {
      if (interrupted.exitCode === null && interrupted.signalCode === null)
        interrupted.kill("SIGKILL");
    });
    const diagnostics = createInterface({ input: interrupted.stderr });
    const phase = new Promise<void>((resolve, reject) => {
      diagnostics.on("line", (line) => {
        if (line === "index-migration-at-commit") resolve();
      });
      interrupted.once("exit", () => reject(new Error("Host exited before the migration COMMIT")));
      interrupted.once("error", reject);
    });
    const request = (method: string, id: number, params: Record<string, unknown>) =>
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    interrupted.stdin.write(request(BACKEND_INITIALIZE, 1, { dataDir: f.root }));
    await phase;
    const visible = new DatabaseSync(f.filename, { readOnly: true });
    try {
      expect(
        visible.prepare("SELECT name FROM sqlite_schema WHERE name='session_scope_registry'").get(),
      ).toBeUndefined();
    } finally {
      visible.close();
    }
    const exit = once(interrupted, "exit");
    expect(interrupted.kill("SIGKILL")).toBe(true);
    expect(await exit).toEqual([null, "SIGKILL"]);
    diagnostics.close();

    const restarted = spawn(process.execPath, [backendBundle], {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    onTestFinished(() => {
      if (restarted.exitCode === null && restarted.signalCode === null) restarted.kill("SIGKILL");
    });
    const lines = createInterface({ input: restarted.stdout });
    const replies = new Map<number, (response: { result?: unknown; error?: unknown }) => void>();
    lines.on("line", (line) => {
      const reply = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (typeof reply.id !== "number") return;
      replies.get(reply.id)?.(reply);
      replies.delete(reply.id);
    });
    async function call(method: string, id: number, params: Record<string, unknown>) {
      const response = Promise.withResolvers<{ result?: unknown; error?: unknown }>();
      replies.set(id, response.resolve);
      restarted.stdin.write(request(method, id, params));
      const result = await response.promise;
      expect(result.error).toBeUndefined();
      return result.result;
    }
    await call(BACKEND_INITIALIZE, 1, { dataDir: f.root });
    expect(await call(RUNTIME_METHODS.workspaceSessions, 2, { workspaceId: "workspace" })).toEqual(
      [],
    );
    const current = new BackendStore(f.filename, { readOnly: true });
    try {
      expect(inspectSessionScopeMigration(current)).toMatchObject({
        total: 3,
        owned: 0,
        unregistered: 3,
        registryGeneration: "0",
      });
    } finally {
      current.close();
    }
    await call(RUNTIME_METHODS.shutdown, 3, {});
    lines.close();
  },
);
