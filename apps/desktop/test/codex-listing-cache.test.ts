import {
  accessSync,
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexCatalogObservation } from "../../../packages/backend/src/agents/codex/catalog-observation";
import { applyNativeCatalogListing } from "../../../packages/backend/src/session-catalog-index";
import { SessionStore } from "../../../packages/backend/src/session-store";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import { Sql } from "../../../packages/backend/src/sql";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    accessSync: vi.fn(actual.accessSync),
    openSync: vi.fn(actual.openSync),
    lstatSync: vi.fn(actual.lstatSync),
    realpathSync: Object.assign(vi.fn(actual.realpathSync), {
      native: vi.fn(actual.realpathSync.native),
    }),
  };
});

const roots: string[] = [];
const readers: CodexSessions[] = [];
afterEach(() => {
  for (const reader of readers.splice(0)) reader.close?.();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => vi.clearAllMocks());

const id = (n: number) => `${n.toString(16).padStart(8, "0")}-bbbb-4ccc-8ddd-eeeeeeeeeeee`;

/** A state database with [count] threads; ids from 1, each with its own rollout. */
function fixture(
  count: number,
  options: { parent?: (n: number) => string | null; rolloutSubdirectory?: boolean } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-codex-listing-"));
  roots.push(root);
  const home = path.join(root, "home"),
    codexHome = path.join(home, ".codex"),
    workspace = path.join(root, "workspace");
  const rolloutDir = options.rolloutSubdirectory ? path.join(codexHome, "rollouts") : codexHome;
  for (const directory of [codexHome, workspace, rolloutDir])
    mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(codexHome, "state_1.sqlite"));
  db.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, source TEXT, thread_source TEXT, parent_thread_id TEXT, forked_from_id TEXT, updated_at INTEGER, archived INTEGER)",
  );
  const transcripts: string[] = [];
  db.exec("BEGIN");
  const insert = db.prepare(
    "INSERT INTO threads (id, rollout_path, cwd, title, source, thread_source, parent_thread_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (let n = 1; n <= count; n++) {
    const transcript = path.join(rolloutDir, `${id(n)}.jsonl`);
    const parent = options.parent?.(n) ?? null;
    // No source column value: the listing reads each header to classify it.
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "session_meta",
        payload: { id: id(n), cwd: workspace, source: "cli" },
      }) + "\n",
    );
    insert.run(
      id(n),
      path.relative(codexHome, transcript),
      workspace,
      `Thread ${n}`,
      parent ? JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent } } }) : null,
      parent ? "subagent" : null,
      parent,
    );
    transcripts.push(transcript);
  }
  db.exec("COMMIT");
  db.close();
  const reader = new CodexSessions({ HOME: home, USERPROFILE: home, CODEX_HOME: codexHome });
  readers.push(reader);
  return { reader, transcripts, workspace, dbPath: path.join(codexHome, "state_1.sqlite") };
}

const opened = (files: string[]) =>
  vi.mocked(openSync).mock.calls.filter(([file]) => files.includes(String(file))).length;

describe("Codex listing cache", () => {
  it("opens no rollout on a second listing when nothing changed, and only the changed one after a write", () => {
    const { reader, transcripts } = fixture(20);
    const first = reader.list(null);
    expect(first.sessions).toHaveLength(20);
    expect(opened(transcripts)).toBeGreaterThan(0);

    vi.mocked(openSync).mockClear();
    const second = reader.list(null);
    expect(opened(transcripts)).toBe(0);
    expect(second).toEqual(first);

    appendFileSync(transcripts[3]!, JSON.stringify({ type: "event_msg", payload: {} }) + "\n");
    vi.mocked(openSync).mockClear();
    reader.list(null);
    expect(opened(transcripts)).toBe(opened([transcripts[3]!]));
    expect(opened([transcripts[3]!])).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "follows readability after chmod",
    () => {
      const { reader, transcripts } = fixture(2);
      const availability = () =>
        reader.list(null).sessions.find((s) => s.transcript === transcripts[0])!.session
          .availability;
      expect(availability()).toBe("readable");
      chmodSync(transcripts[0]!, 0o000);
      try {
        expect(availability()).toBe("metadata-only");
      } finally {
        chmodSync(transcripts[0]!, 0o644);
      }
      expect(availability()).toBe("readable");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not reuse a successful or failed listing across parent permissions",
    () => {
      const { reader, transcripts } = fixture(1, { rolloutSubdirectory: true });
      const file = transcripts[0]!;
      const parent = path.dirname(file);
      const availability = () => reader.list(null).sessions[0]!.session.availability;
      expect(availability()).toBe("readable");
      chmodSync(parent, 0o600);
      try {
        expect(availability()).toBe("metadata-only");
      } finally {
        chmodSync(parent, 0o700);
      }
      expect(availability()).toBe("readable");
    },
  );

  it("tracks rollout replacement, compression and a changed symlink target", () => {
    const { reader, transcripts, workspace } = fixture(1);
    const file = transcripts[0]!;
    const origin = () => reader.list(null).sessions[0]!.session.origin;
    const header = (source: string) =>
      JSON.stringify({ type: "session_meta", payload: { id: id(1), cwd: workspace, source } }) +
      "\n";
    expect(origin()).toBe("interactive");
    const replacement = file + ".new";
    writeFileSync(replacement, header("exec"));
    renameSync(replacement, file);
    expect(origin()).toBe("execution");

    const compressed = file + ".zst";
    writeFileSync(compressed, zstdCompressSync(Buffer.from(header("cli"))));
    rmSync(file);
    expect(origin()).toBe("interactive");
    writeFileSync(file, header("exec"));
    expect(origin()).toBe("execution");

    renameSync(file, replacement);
    symlinkSync(replacement, file);
    expect(reader.list(null).sessions[0]!.session.availability).toBe("metadata-only");
    writeFileSync(replacement, header("cli"));
    expect(reader.list(null).sessions[0]!.session.availability).toBe("metadata-only");
  });

  it("filters children by parent before resolving any unrelated path", () => {
    const parent = id(1);
    // Thread 2 is the child; 3–40 are children of another thread.
    const { reader, transcripts, workspace } = fixture(40, {
      parent: (n) => (n === 2 ? parent : n > 2 ? id(999) : null),
    });
    vi.mocked(lstatSync).mockClear();
    vi.mocked(realpathSync.native).mockClear();
    const children = reader.list(workspace, { parents: new Set([parent]) });
    expect(children.sessions.map(({ session }) => session.native_ref)).toEqual([id(2)]);
    const unrelated = transcripts.slice(2);
    expect(
      vi.mocked(lstatSync).mock.calls.filter(([file]) => unrelated.includes(String(file))),
    ).toHaveLength(0);
    // The shared workspace cwd resolves once for the whole listing, not once per thread.
    expect(
      vi.mocked(realpathSync.native).mock.calls.filter(([file]) => String(file) === workspace)
        .length,
    ).toBeLessThanOrEqual(2);
  });
});

describe("Codex catalog observation", () => {
  it("rebases an ordinary observation after a workspace leaves the attributable roots", () => {
    const { reader, workspace } = fixture(1);
    const observation = new CodexCatalogObservation(reader);
    const input = {
      generation: "fixture",
      environment: reader.environment,
      workspaces: [
        { id: "nested", root: workspace },
        { id: "parent", root: path.dirname(workspace) },
      ],
      sweep: false,
    };
    expect(observation.read(input).sessions).toHaveLength(1);
    expect(observation.read(input).nativeRefs).toEqual([]);

    const visible = { ...input, workspaces: input.workspaces.slice(1) };
    const rescan = observation.read(visible);
    expect(rescan.sessions.map(({ native_ref }) => native_ref)).toEqual([id(1)]);
    expect(rescan.nativeRefs).toBeUndefined();
    expect(observation.read(visible).placement?.roots.map(({ id }) => id)).toEqual(["parent"]);
  });

  it("only probes and writes changed threads in a 6,105-thread catalog", () => {
    const { reader, transcripts, workspace, dbPath } = fixture(6_105);
    const observation = new CodexCatalogObservation(reader);
    const input = {
      generation: "fixture",
      environment: reader.environment,
      workspaces: [{ id: "workspace", root: workspace }],
      sweep: false,
    };
    const db = new DatabaseSync(":memory:");
    const nativeDb = new DatabaseSync(dbPath);
    try {
      migrateSharedSchema(db);
      const sql = new Sql(db);
      sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,?,?)",
        "workspace",
        workspace,
        "Example",
        "healthy",
        new Date().toISOString(),
      );
      const store = new SessionStore(sql, () => workspace);
      const apply = (sweep = false) => {
        const listing = observation.read({ ...input, sweep });
        const result = applyNativeCatalogListing(
          store,
          "codex",
          listing,
          (rows) => rows,
          listing.placement,
        );
        return { listing, result };
      };
      expect(apply().listing.sessions).toHaveLength(6_105);
      expect(store.list("workspace")).toHaveLength(6_105);
      const activity = vi.fn();
      store.observeIndexActivity(new Set(["codex"]), activity);
      const sync = vi.spyOn(store, "sync");
      const sqlWrite = vi.spyOn(sql, "run");

      vi.clearAllMocks();
      expect(apply().result).toEqual({ changed: false, rowsChanged: false });
      expect(sqlWrite).not.toHaveBeenCalled();
      expect(activity).not.toHaveBeenCalled();
      expect(lstatSync).not.toHaveBeenCalled();
      expect(accessSync).not.toHaveBeenCalled();
      expect(realpathSync.native).not.toHaveBeenCalled();

      nativeDb.prepare("UPDATE threads SET updated_at=? WHERE id=?").run(1733000000, id(4));
      expect(apply().result.rowsChanged).toBe(true);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync.mock.calls[0]?.[2]).toMatchObject([{ native_ref: id(4) }]);
      expect(activity).toHaveBeenCalledExactlyOnceWith([store.id("codex", id(4))]);
      for (const probe of [accessSync, lstatSync, realpathSync.native]) {
        expect(vi.mocked(probe).mock.calls.length).toBeLessThan(10);
      }

      const moved = path.join(workspace, "nested");
      mkdirSync(moved);
      sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,?,?)",
        "nested",
        moved,
        "Nested",
        "healthy",
        new Date().toISOString(),
      );
      input.workspaces.unshift({ id: "nested", root: moved });
      // A registry change starts a fresh observation generation in the runtime.
      const rebound = new CodexCatalogObservation(reader);
      const applyRebound = (sweep = false) => {
        const listing = rebound.read({ ...input, sweep });
        return applyNativeCatalogListing(
          store,
          "codex",
          listing,
          (rows) => rows,
          listing.placement,
        );
      };
      applyRebound();
      nativeDb.prepare("DELETE FROM threads WHERE id=?").run(id(1));
      nativeDb.prepare("UPDATE threads SET archived=1 WHERE id=?").run(id(2));
      nativeDb
        .prepare("UPDATE threads SET cwd=?,parent_thread_id=? WHERE id=?")
        .run(moved, id(2), id(3));
      nativeDb
        .prepare("UPDATE threads SET rollout_path=? WHERE id=?")
        .run(path.join(workspace, "missing.jsonl"), id(5));
      expect(applyRebound().rowsChanged).toBe(true);
      expect(store.get(store.id("codex", id(1)))).toBeNull();
      expect(store.get(store.id("codex", id(2)))?.archived).toBe(true);
      expect(store.get(store.id("codex", id(3)))).toMatchObject({
        workspace_id: "nested",
        spawned_by_session_id: store.id("codex", id(2)),
      });
      expect(store.get(store.id("codex", id(5)))?.availability).toBe("metadata-only");

      // Loss of the transcript with a completely unchanged native index row.
      sync.mockClear();
      activity.mockClear();
      rmSync(transcripts[3]!);
      expect(applyRebound().rowsChanged).toBe(false);
      expect(reader.list(null, { nativeRef: id(4) }).sessions[0]?.session.availability).toBe(
        "metadata-only",
      );
      expect(applyRebound(true).rowsChanged).toBe(true);
      expect(store.get(store.id("codex", id(4)))?.availability).toBe("metadata-only");
      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync.mock.calls[0]?.[2]).toMatchObject([{ native_ref: id(4) }]);
      expect(activity).not.toHaveBeenCalled();
    } finally {
      nativeDb.close();
      db.close();
    }
  });

  it("rebaselines after the SQLite file is replaced or becomes incomplete", () => {
    const { reader, dbPath } = fixture(1);
    const observation = new CodexCatalogObservation(reader);
    const input = {
      generation: "fixture",
      environment: reader.environment,
      workspaces: [],
      sweep: false,
    };
    const retired = dbPath + ".retired";
    expect(observation.read(input).sessions).toHaveLength(1);
    expect(observation.read(input).nativeRefs).toEqual([]);
    renameSync(dbPath, retired);
    const replacement = new DatabaseSync(dbPath);
    try {
      replacement.exec("CREATE TABLE threads (id TEXT)");
      expect(observation.read(input)).toMatchObject({ incomplete: true, sessions: [] });
    } finally {
      replacement.close();
    }
    rmSync(dbPath);
    renameSync(retired, dbPath);
    const recovered = observation.read(input);
    expect(recovered.nativeRefs).toBeUndefined();
    expect(recovered.sessions).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "revalidates visibility after parent permissions change with no thread update",
    () => {
      const { reader, transcripts, workspace } = fixture(1, { rolloutSubdirectory: true });
      const observation = new CodexCatalogObservation(reader);
      const input = {
        generation: "test",
        environment: reader.environment,
        workspaces: [{ id: "w", root: workspace }],
        sweep: false,
      };
      expect(observation.read(input).sessions[0]?.availability).toBe("readable");
      const parent = path.dirname(transcripts[0]!);
      chmodSync(parent, 0o600);
      try {
        expect(observation.read(input).nativeRefs).toEqual([]);
        expect(observation.read({ ...input, sweep: true }).sessions[0]?.availability).toBe(
          "metadata-only",
        );
      } finally {
        chmodSync(parent, 0o700);
      }
    },
  );
});
