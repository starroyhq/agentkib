// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import {
  readSessionAffiliationIndex,
  type SessionAffiliationIndex,
} from "../../../packages/backend/src/sessions/session-affiliation-epoch";
import { BackendStore } from "../../../packages/backend/src/store";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import type { WorkspaceInspection } from "../../../packages/backend/src/workspaces";

const stores: BackendStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture(initializeSessionAffiliation = false) {
  const attributionChanged = vi.fn();
  const registryChanged = vi.fn();
  const store = new BackendStore(":memory:", {
    initializeSessionAffiliation,
    onSessionAttributionChanged: attributionChanged,
    onWorkspaceRegistryChanged: registryChanged,
  });
  stores.push(store);
  for (const [id, location] of [
    ["first", "first"],
    ["second", "second"],
    ["nested", path.join("first", "nested")],
  ])
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',0)",
      id!,
      path.join(tmpdir(), "agentkib-scope-attribution-fixture", location!),
      id!,
    );
  return { store, sessions: store.sessions, attributionChanged, registryChanged };
}

function native(nativeRef: string, agent: NativeSession["agent"] = "codex"): NativeSession {
  return {
    native_ref: nativeRef,
    agent,
    title: nativeRef,
    created_at: null,
    updated_at: null,
    message_count: 1,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
    origin: "interactive",
  };
}

function readAffiliation<T>(store: BackendStore, read: (index: SessionAffiliationIndex) => T) {
  const database = store.sql.database;
  database.exec("BEGIN");
  try {
    const index = readSessionAffiliationIndex(database);
    if (index) return read(index);
  } finally {
    database.exec("ROLLBACK");
  }
}

function persistedSessionEpoch(store: BackendStore, id: string) {
  return store.sql.one(
    "SELECT epoch FROM session_affiliation_epoch_v1 WHERE kind='session' AND subject_id=?",
    id,
  )?.epoch;
}

const inspection = (manifest_workspace_id: string | null): WorkspaceInspection => ({
  summary: {
    manifest_workspace_id,
    status: "healthy",
    asset_count: 0,
    warning_count: 0,
    scanned_at: "2026-12-31T00:00:00Z",
  },
  assets: [],
  error: null,
});

it("keeps the attribution version when a scan adds a new session or updates metadata", () => {
  const { sessions, attributionChanged, registryChanged } = fixture();
  sessions.sync("first", "codex", [native("existing")]);
  sessions.sync("first", "codex", [
    { ...native("existing"), title: "A later title" },
    native("new"),
  ]);
  sessions.sync("first", "codex", [{ ...native("existing"), message_count: 2 }], false);
  expect(sessions.list("first")).toHaveLength(2);
  expect(attributionChanged).not.toHaveBeenCalled();
  expect(registryChanged).not.toHaveBeenCalled();
});

it("versions the committed move of an existing row to another registered workspace", () => {
  const { store, sessions, attributionChanged } = fixture();
  const session = native("moving");
  const id = sessions.id(session.agent, session.native_ref);
  sessions.sync("first", "codex", [session]);
  attributionChanged.mockImplementation(() => {
    expect(store.sql.database.isTransaction).toBe(false);
    expect(sessions.get(id)?.workspace_id).toBe("second");
  });
  sessions.sync("second", "codex", [session], false);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("does not version an enclosing scan that cannot take a nested workspace's row", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("nested");
  sessions.sync("nested", "codex", [session]);
  sessions.sync("first", "codex", [session], false);
  expect(sessions.get(sessions.id(session.agent, session.native_ref))?.workspace_id).toBe("nested");
  expect(attributionChanged).not.toHaveBeenCalled();
});

it.each(["full", "targeted", "retained"] as const)(
  "versions a %s scan deleting an existing row only once",
  (mode) => {
    const { sessions, attributionChanged } = fixture();
    const kept = native("kept");
    const removed = native("removed");
    const keptId = sessions.id(kept.agent, kept.native_ref);
    const removedId = sessions.id(removed.agent, removed.native_ref);
    sessions.sync("first", "codex", [kept, removed]);
    switch (mode) {
      case "full":
        sessions.sync("first", "codex", [kept]);
        break;
      case "targeted":
        sessions.sync("first", "codex", [kept], true, undefined, [], ["kept", "removed"]);
        break;
      case "retained":
        sessions.sync("first", "codex", [], true, undefined, [keptId]);
        break;
    }
    expect(sessions.get(keptId)?.workspace_id).toBe("first");
    expect(sessions.get(removedId)).toBeNull();
    expect(attributionChanged).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["workspace", "full"],
  ["workspace", "targeted"],
  ["workspace", "retained"],
  ["collection", "full"],
  ["collection", "targeted"],
  ["collection", "retained"],
] as const)(
  "keeps the prepared rows and exact %s scope during a %s catalog replacement",
  (area, mode) => {
    const { store, sessions, attributionChanged } = fixture(true);
    const workspace = area === "workspace" ? "first" : SESSION_COLLECTIONS.projectless;
    const another = area === "workspace" ? SESSION_COLLECTIONS.projectless : "first";
    const retained = mode === "retained" ? [native("metadata"), native("retained")] : [];
    const unselected = mode === "targeted" ? [native("unselected")] : [];
    const unaffected = native("unaffected");
    const sibling = native("sibling");
    const foreign = native("claude-session", "claude-code");
    const prepared = native("prepared");
    const removed = native("removed");
    const id = (value: NativeSession) => sessions.id(value.agent, value.native_ref);
    const observe = (values: readonly NativeSession[]) =>
      readAffiliation(store, (index) => values.map((value) => index.session(id(value))));
    const survivors = [prepared, unaffected, sibling, foreign, ...retained, ...unselected];

    sessions.sync(workspace, "codex", [prepared, removed, ...retained, ...unselected]);
    sessions.sync(another, "codex", [unaffected]);
    sessions.sync("second", "codex", [sibling]);
    sessions.sync("first", foreign.agent, [foreign]);
    const before = observe(survivors);
    const survivorEpochs = () => survivors.map((entry) => persistedSessionEpoch(store, id(entry)));
    const survivingEpochs = survivorEpochs();
    expect(survivingEpochs).toEqual(survivors.map(() => expect.any(String)));
    const removedBefore = persistedSessionEpoch(store, id(removed));
    attributionChanged.mockClear();
    const keep =
      mode === "retained"
        ? { metadata: [id(retained[0]!)], sessions: [id(retained[1]!)] }
        : undefined;
    const restrict = mode === "targeted" ? [prepared.native_ref, removed.native_ref] : undefined;

    sessions.sync(
      workspace,
      "codex",
      [{ ...prepared, title: "refreshed" }],
      true,
      undefined,
      keep,
      restrict,
    );

    expect(sessions.get(id(prepared))?.title).toBe("refreshed");
    expect(sessions.get(id(removed))).toBeNull();
    expect(observe(survivors)).toEqual(before);
    expect(survivorEpochs()).toEqual(survivingEpochs);
    expect(observe([removed])![0]).toMatchObject({ kind: "absent", epoch: expect.any(String) });
    expect(observe([removed])![0]?.epoch).not.toBe(removedBefore);
    if (mode === "retained") {
      expect(sessions.get(id(retained[0]!))?.availability).toBe("metadata-only");
      expect(sessions.get(id(retained[1]!))?.availability).toBe("readable");
    }
    expect(attributionChanged).toHaveBeenCalledTimes(1);
  },
);

it("versions an alias merge even when the batch carries no rows", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("alias", "open-claw");
  sessions.sync("second", session.agent, [session], false, { id: "second", aliases: [] });
  sessions.sync("first", session.agent, [], false, { id: "first", aliases: ["second"] });
  expect(sessions.get(sessions.id(session.agent, session.native_ref))?.workspace_id).toBe("first");
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("versions moves of the same session into and out of a collection", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("collection-move");
  const id = sessions.id(session.agent, session.native_ref);
  sessions.sync("first", "codex", [session]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [session], false);
  expect(sessions.get(id)?.workspace_id).toBe(SESSION_COLLECTIONS.projectless);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
  sessions.sync("first", "codex", [session], false);
  expect(sessions.get(id)?.workspace_id).toBe("first");
  expect(attributionChanged).toHaveBeenCalledTimes(2);
});

it("versions forgetting existing workspace and collection conversations together", () => {
  const { sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [native("two")]);
  const ids = [sessions.id("codex", "one"), sessions.id("codex", "two")];
  sessions.forget(ids);
  sessions.forget(ids);
  expect(ids.map((id) => sessions.get(id))).toEqual([null, null]);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("versions clearing existing conversations while leaving an empty clear to the registry", () => {
  const { sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [native("two")]);
  sessions.clear("first");
  expect(attributionChanged).toHaveBeenCalledTimes(1);
  sessions.clear(null);
  sessions.clear(null);
  expect(attributionChanged).toHaveBeenCalledTimes(2);
});

it("reports workspace registration removal along with its cascaded session deletion", () => {
  const { store, sessions, attributionChanged, registryChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  registryChanged.mockImplementation(() => {
    expect(store.sql.database.isTransaction).toBe(false);
    expect(sessions.list("first")).toEqual([]);
  });
  store.workspaces.excludeWorkspace("first");
  expect(registryChanged.mock.calls).toEqual([[true]]);
  expect(attributionChanged).not.toHaveBeenCalled();
});

it("does not version a replacement that was rolled back", () => {
  const { store, sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("existing")]);
  store.sql.run(`CREATE TEMP TRIGGER reject_replacement BEFORE INSERT ON conversation_sessions
    WHEN NEW.title='reject'
    BEGIN SELECT RAISE(ABORT, 'failed fixture insert'); END`);
  expect(() => sessions.sync("first", "codex", [native("reject")])).toThrow(
    "failed fixture insert",
  );
  expect(sessions.list("first").map(({ title }) => title)).toEqual(["existing"]);
  expect(attributionChanged).not.toHaveBeenCalled();
});

it("rolls back a catalog replacement and its tombstones when the collection UPSERT fails", () => {
  const { store, sessions, attributionChanged } = fixture(true);
  const workspace = SESSION_COLLECTIONS.projectless;
  const current = native("existing");
  const id = sessions.id(current.agent, current.native_ref);
  sessions.sync(workspace, "codex", [current]);
  const before = persistedSessionEpoch(store, id);
  expect(before).toEqual(expect.any(String));
  store.sql
    .run(`CREATE TEMP TRIGGER reject_collection_replace BEFORE INSERT ON conversation_collection_sessions
    WHEN NEW.title='reject'
    BEGIN SELECT RAISE(ABORT, 'failed fixture collection insert'); END`);

  expect(() => sessions.sync(workspace, "codex", [native("reject")])).toThrow(
    "failed fixture collection insert",
  );

  expect(sessions.get(id)).toMatchObject({ title: current.title });
  expect(persistedSessionEpoch(store, id)).toBe(before);
  expect(persistedSessionEpoch(store, sessions.id("codex", "reject"))).toBeUndefined();
  expect(attributionChanged).not.toHaveBeenCalled();
});

it("attests existing catalog rows at trusted startup and never repairs a lost installation", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ak-affiliation-bootstrap-"));
  const db = path.join(directory, "agentkib.db");
  let store: BackendStore | undefined;
  const read = (index: SessionAffiliationIndex) => [index.epoch, index.session(id)];
  let id: string;
  try {
    store = new BackendStore(db);
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('first',?,?,'healthy',0)",
      directory,
      "First workspace",
    );
    store.sessions.sync("first", "codex", [native("old-row")]);
    id = store.sessions.id("codex", "old-row");
    expect(readAffiliation(store, read)).toBeUndefined();
    store.close();
    store = new BackendStore(db, { readOnly: true });
    expect(readAffiliation(store, read)).toBeUndefined();
    expect(
      store.sql.rows(
        "SELECT name FROM sqlite_schema WHERE name LIKE 'session_affiliation_epoch_v1%'",
      ),
    ).toEqual([]);
    expect(
      store.sql.one("SELECT value FROM schema_meta WHERE key='session_affiliation_epoch_v1'"),
    ).toBeUndefined();
    store.close();
    store = new BackendStore(db, { initializeSessionAffiliation: true });
    const initialized = readAffiliation(store, read);
    expect(initialized).toEqual([
      expect.stringMatching(/^[a-f0-9]{32}$/),
      { kind: "indexed", workspaceId: "first", agent: "codex", epoch: expect.any(String) },
    ]);
    const observer = new BackendStore(db, { readOnly: true });
    try {
      expect(readAffiliation(observer, read)).toEqual(initialized);
    } finally {
      observer.close();
    }

    store.sql.database.exec("BEGIN IMMEDIATE");
    try {
      store.sql.run(
        "DELETE FROM session_affiliation_epoch_v1 WHERE kind='session' AND subject_id=?",
        id,
      );
      expect(readSessionAffiliationIndex(store.sql.database)?.session(id)).toBeUndefined();
    } finally {
      store.sql.database.exec("ROLLBACK");
    }

    // Both a partial and wholly missing installation are continuity errors on restart.
    const objects = store.sql.rows(
      "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'session_affiliation_epoch_v1_%'",
    );
    expect(objects).not.toHaveLength(0);
    store.sql.database.exec(`DROP TRIGGER ${objects[0]!.name}`);
    expect(readAffiliation(store, read)).toBeUndefined();
    store.sql.database.exec(
      `CREATE TRIGGER ${objects[0]!.name} AFTER INSERT ON workspaces BEGIN SELECT 1; END`,
    );
    expect(readAffiliation(store, read)).toBeUndefined();
    store.close();
    store = new BackendStore(db, { initializeSessionAffiliation: true });
    expect(readAffiliation(store, read)).toBeUndefined();
    for (const { name } of objects) store.sql.database.exec(`DROP TRIGGER ${name}`);
    store.sql.database.exec("DROP TABLE session_affiliation_epoch_v1");
    store.close();
    store = new BackendStore(db, { initializeSessionAffiliation: true });
    expect(readAffiliation(store, read)).toBeUndefined();
    expect(store.sessions.get(id)?.workspace_id).toBe("first");
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["full", "targeted", "retained"] as const)(
  "publishes a %s refresh without changing the affiliation of surviving rows",
  (mode) => {
    const { store, sessions } = fixture(true);
    const kept = native("kept"),
      removed = native("removed"),
      retained = native("retained");
    const ids = [kept, removed, retained].map((row) => sessions.id(row.agent, row.native_ref));
    const read = (index: SessionAffiliationIndex) => ids.map((id) => index.session(id));
    sessions.sync("first", "codex", [kept, removed, retained]);
    const before = readAffiliation(store, read)!;
    expect(before.every((proof) => proof?.kind === "indexed")).toBe(true);
    sessions.sync(
      "first",
      "codex",
      [{ ...kept, title: "Refreshed", message_count: 8 }, ...(mode === "full" ? [retained] : [])],
      true,
      undefined,
      mode === "retained" ? { sessions: [ids[2]!] } : [],
      mode === "targeted" ? [kept.native_ref, removed.native_ref] : undefined,
    );
    const after = readAffiliation(store, read)!;
    expect(after[0]).toEqual(before[0]);
    expect(after[2]).toEqual(before[2]);
    expect(after[1]).toMatchObject({ kind: "absent", epoch: expect.any(String) });
    expect(after[1]?.epoch).not.toBe(before[1]?.epoch);
  },
);

it("installs the catalog affiliation baseline through the shared schema writer", () => {
  const { store, sessions } = fixture();
  const row = native("legacy");
  sessions.sync("first", "codex", [row]);
  const id = sessions.id(row.agent, row.native_ref);
  const installed = () => readAffiliation(store, (index) => [index.epoch, index.session(id)]);
  expect(installed()).toBeUndefined();

  expect(() => migrateSharedSchema(store.sql.database, true)).not.toThrow();

  const current = installed();
  expect(current).toEqual([
    expect.stringMatching(/^[a-f0-9]{32}$/),
    { kind: "indexed", agent: "codex", workspaceId: "first", epoch: expect.any(String) },
  ]);
  expect(() => migrateSharedSchema(store.sql.database, true)).not.toThrow();
  expect(installed()).toEqual(current);
});

it("rolls back all catalog affiliation objects and rows when startup cannot finish installation", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ak-affiliation-init-rollback-"));
  const database = path.join(directory, "agentkib.db");
  let store: BackendStore | undefined;
  try {
    store = new BackendStore(database);
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('first',?,?,'healthy',0)",
      directory,
      "Fixture workspace",
    );
    store.sessions.sync("first", "codex", [native("preserved")]);
    const id = store.sessions.id("codex", "preserved");
    const writeDatabase = store.sql.database;

    const prepare = DatabaseSync.prototype.prepare;
    const fail = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql) {
        if (
          /INSERT INTO schema_meta\(key, value\)\s+SELECT \?, epoch FROM session_affiliation_epoch_v1/.test(
            sql,
          )
        ) {
          expect(this.isTransaction).toBe(true);
          expect(
            prepare.call(this, "SELECT count(*) AS n FROM session_affiliation_epoch_v1").get(),
          ).toEqual({ n: 3 });
          throw new Error("fixture marker unavailable");
        }
        return prepare.call(this, sql);
      });
    try {
      expect(() => migrateSharedSchema(writeDatabase, true)).toThrow("fixture marker unavailable");
    } finally {
      fail.mockRestore();
    }
    store.close();
    store = new BackendStore(database, { readOnly: true });
    expect(
      store.sql.rows(
        "SELECT name FROM sqlite_schema WHERE name LIKE 'session_affiliation_epoch_v1%'",
      ),
    ).toEqual([]);
    expect(
      store.sql.one("SELECT value FROM schema_meta WHERE key='session_affiliation_epoch_v1'"),
    ).toBeUndefined();
    expect(readAffiliation(store, (index) => index.session(id))).toBeUndefined();
    expect(store.sessions.get(id)?.title).toBe("preserved");
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("retires only the moved session across an alias merge and later return", () => {
  const { store, sessions } = fixture(true);
  const moved = native("moving", "open-claw"),
    other = native("other", "open-claw");
  const read = (index: SessionAffiliationIndex) =>
    [moved, other].map((row) => index.session(sessions.id(row.agent, row.native_ref)));
  sessions.sync("second", moved.agent, [moved], false, { id: "second", aliases: [] });
  sessions.sync("nested", other.agent, [other], false, { id: "nested", aliases: [] });
  const before = readAffiliation(store, read)!;
  sessions.sync("first", moved.agent, [], false, { id: "first", aliases: ["second"] });
  const interim = readAffiliation(store, read)!;
  expect(interim[0]).toMatchObject({ kind: "indexed", workspaceId: "first" });
  sessions.sync("second", moved.agent, [moved], false, { id: "second", aliases: [] });
  const after = readAffiliation(store, read)!;
  expect(after[0]).toMatchObject({ kind: "indexed", workspaceId: "second" });
  expect(new Set([before[0]?.epoch, interim[0]?.epoch, after[0]?.epoch]).size).toBe(3);
  expect(after[1]).toEqual(before[1]);
});

it("tracks absent sessions, true collection changes, and per-session deletion tombstones", () => {
  const { store, sessions } = fixture(true);
  const session = native("moved");
  const id = sessions.id(session.agent, session.native_ref);
  const current = () => readAffiliation(store, (index) => index.session(id));
  expect(current()).toEqual({ kind: "absent", epoch: null });
  sessions.sync("first", "codex", [session]);
  const initial = current();
  expect(initial).toMatchObject({ kind: "indexed", workspaceId: "first" });
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [session], false);
  expect(current()).toBeUndefined();
  sessions.sync("first", "codex", [session]);
  const returned = current();
  expect(returned).toMatchObject({ kind: "indexed", workspaceId: "first" });
  sessions.forget([id]);
  const deleted = current();
  expect(deleted).toMatchObject({ kind: "absent", epoch: expect.any(String) });
  sessions.sync("first", "codex", [session]);
  expect(new Set([initial?.epoch, returned?.epoch, deleted?.epoch, current()?.epoch]).size).toBe(4);
  store.sql.run(
    `INSERT INTO conversation_collection_sessions
      SELECT id,workspace_id,agent,title,created_at,updated_at,message_count,git_branch,archived,sidechain,availability,
        origin,spawned_by_session_id,forked_from_session_id,last_indexed_at,cwd,git_origin_url
      FROM conversation_sessions WHERE id=?`,
    id,
  );
  expect(current()).toBeUndefined();
});

it("distinguishes an absent session from one whose only index appearance was in a collection", () => {
  const { store, sessions } = fixture(true);
  const session = native("collection-only");
  const id = sessions.id(session.agent, session.native_ref);
  const current = () => readAffiliation(store, (index) => index.session(id));
  expect(current()).toEqual({ kind: "absent", epoch: null });
  sessions.sync(SESSION_COLLECTIONS.projectless, session.agent, [session]);
  expect(current()).toBeUndefined();
  const inCollection = store.sql.one(
    "SELECT epoch FROM session_affiliation_epoch_v1 WHERE kind='session' AND subject_id=?",
    id,
  )?.epoch;
  expect(inCollection).toEqual(expect.any(String));
  sessions.clear(SESSION_COLLECTIONS.projectless);
  expect(current()).toEqual({ kind: "absent", epoch: expect.any(String) });
  expect(current()?.epoch).not.toBe(inCollection);
});

it("invalidates the registration an alias points at and retains a cascaded deletion's session tombstone", () => {
  const { store, sessions } = fixture(true);
  const workspaces = store.workspaces;
  const session = native("existing");
  const id = sessions.id(session.agent, session.native_ref);
  const registration = (id: string) => readAffiliation(store, (index) => index.workspace(id));
  const current = () => readAffiliation(store, (index) => index.session(id));
  const context = { agent_homes: [], agentkib_home: null };
  const plan = workspaces.prepareWorkspace("refresh", "second", context);
  const initial = registration("first");
  const second = registration("second");
  const unrelated = registration("nested");
  expect(initial).toBeDefined();
  workspaces.refreshWorkspace(plan, inspection("first"));
  expect(registration("first")).toBeUndefined();
  expect(registration("second")).toEqual(second);
  workspaces.refreshWorkspace(plan, inspection(null));
  const afterAlias = registration("first");
  expect(afterAlias).toMatchObject({
    canonicalPath: initial?.canonicalPath,
    epoch: expect.any(String),
  });
  expect(afterAlias?.epoch).not.toBe(initial?.epoch);
  expect(registration("second")).toEqual(second);
  expect(registration("nested")).toEqual(unrelated);
  const sameMapping = registration("second");
  workspaces.refreshWorkspace(plan, inspection("second"));
  expect(registration("second")).toEqual(sameMapping);

  sessions.sync("first", "codex", [session]);
  const before = current();
  const first = workspaces.prepareWorkspace("refresh", "first", context);
  workspaces.excludeWorkspace("first");
  expect(registration("first")).toBeUndefined();
  const deleted = current();
  expect(deleted).toMatchObject({ kind: "absent", epoch: expect.any(String) });
  workspaces.addWorkspace(first, inspection(null));
  sessions.sync("first", "codex", [session]);
  expect(registration("first")?.epoch).not.toBe(afterAlias?.epoch);
  expect(new Set([before?.epoch, deleted?.epoch, current()?.epoch]).size).toBe(3);
});

it("rolls back the affiliation change when a later write aborts the catalog commit", () => {
  const { store, sessions } = fixture(true);
  const moved = native("moving"),
    rejected = native("reject");
  const id = sessions.id(moved.agent, moved.native_ref);
  const current = () => readAffiliation(store, (index) => index.session(id));
  sessions.sync("first", "codex", [moved]);
  const before = current();
  store.sql
    .run(`CREATE TEMP TRIGGER reject_affiliation_commit BEFORE INSERT ON conversation_sessions
    WHEN NEW.title='reject'
    BEGIN SELECT RAISE(ABORT, 'failed second write'); END`);
  expect(() => sessions.sync("second", "codex", [moved, rejected], false)).toThrow(
    "failed second write",
  );
  expect(current()).toEqual(before);
  expect(current()).toMatchObject({
    kind: "indexed",
    workspaceId: "first",
    epoch: expect.any(String),
  });
});
