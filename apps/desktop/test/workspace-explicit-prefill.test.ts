// @vitest-environment node
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import {
  explicitWorkspacePrefillKey,
  prefillExplicitWorkspaces,
} from "../../../packages/backend/src/workspaces/explicit-prefill";

const now = new Date("2026-12-09T00:00:00Z");
const old = "2026-10-01T00:00:00+00:00";
const cutoff = "2026-11-09T00:00:00+00:00";
const beforeCutoff = "2026-11-08T23:59:59.999+00:00";
const projectRoot = path.join(tmpdir(), "explicit-prefill-fixture");
const openDatabases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
});

function fixture() {
  const database = new DatabaseSync(":memory:");
  openDatabases.push(database);
  migrateSharedSchema(database);
  return {
    database,
    workspace(id: string, time: string | null = old, location = path.join(projectRoot, id)) {
      database
        .prepare(
          "INSERT INTO workspaces(id,canonical_path,name,status,last_active_at,last_discovered_at) VALUES(?,?,?,'healthy',?,?)",
        )
        .run(id, location, id, time, old);
      return location;
    },
    source(id: string, evidence = "session-cwd", time: string | null = old, count = 1) {
      database
        .prepare(
          "INSERT INTO workspace_sources(workspace_id,agent,evidence,session_count,last_active_at) VALUES(?,?,?,?,?)",
        )
        .run(id, evidence === "manual" ? "" : "codex", evidence, count, time);
    },
    indexed(workspace: string, time = old) {
      database
        .prepare(
          `INSERT INTO conversation_sessions(id,workspace_id,agent,created_at,last_indexed_at,availability)
           VALUES(?,?,'codex',?,?,'readable')`,
        )
        .run(`session-${workspace}`, workspace, time, old);
    },
    added() {
      return database
        .prepare(
          "SELECT workspace_id FROM workspace_sources WHERE evidence='manual' ORDER BY workspace_id",
        )
        .all()
        .map(({ workspace_id }) => workspace_id);
    },
    marker() {
      return database
        .prepare("SELECT value FROM schema_meta WHERE key=?")
        .get(explicitWorkspacePrefillKey)?.value;
    },
  };
}

describe("explicit workspace prefill", () => {
  it("promotes all qualifying legacy registrations and protects nested session roots without deleting rows", () => {
    const f = fixture();
    f.workspace("offline-manual");
    f.source("offline-manual", "manual", null, 0);
    f.workspace("recent-source", null);
    f.source("recent-source", "session-cwd", cutoff);
    f.workspace("recent-index", null);
    f.indexed("recent-index", cutoff);
    f.workspace("not-recent", cutoff); // The registration timestamp is not a session observation.
    f.source("not-recent", "scan-marker", cutoff, 0);
    f.workspace("old-session");
    f.indexed("old-session", beforeCutoff);
    const restricted = f.workspace("restricted");
    f.workspace("nested-history", old, path.join(restricted, "nested", "history"));
    f.indexed("nested-history");
    f.workspace("nested-discovered", old, path.join(restricted, "discovered"));
    f.source("nested-discovered");
    f.workspace("nested-empty", old, path.join(restricted, "empty"));
    f.workspace("same-prefix", old, restricted + "-neighbor");
    f.indexed("same-prefix");
    const authorized = f.workspace("authorized");
    f.workspace("unrestricted-child", old, path.join(authorized, "other"));
    f.indexed("unrestricted-child");
    f.workspace("todo");
    f.workspace("worker");
    const before = f.database.prepare("SELECT * FROM workspaces ORDER BY id").all();

    expect(
      prefillExplicitWorkspaces(f.database, {
        mode: "upgrade",
        now,
        authorizedWorkspaceIds: ["authorized", "unregistered"],
        restrictedWorkspaceIds: ["restricted"],
        todoWorkspaceIds: ["todo"],
        activeWorkspaceIds: ["worker"],
      }),
    ).toBe(true);

    expect(f.added()).toEqual([
      "authorized",
      "nested-discovered",
      "nested-history",
      "offline-manual",
      "recent-index",
      "recent-source",
      "restricted",
      "todo",
      "worker",
    ]);
    expect(f.database.prepare("SELECT * FROM workspaces ORDER BY id").all()).toEqual(before);
    expect(
      f.database
        .prepare("SELECT workspace_id FROM conversation_sessions ORDER BY workspace_id")
        .all(),
    ).toHaveLength(5);
    expect(f.marker()).toBe("complete");
    expect(
      f.database.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value,
    ).toBe("15");

    f.database
      .prepare("DELETE FROM workspace_sources WHERE workspace_id='todo' AND evidence='manual'")
      .run();
    expect(
      prefillExplicitWorkspaces(f.database, { mode: "upgrade", now, todoWorkspaceIds: ["todo"] }),
    ).toBe(false);
    expect(f.added()).not.toContain("todo");
  });

  it("uses the three newest historical registrations when an upgrade has no qualifying project", () => {
    const f = fixture();
    for (const day of [2, 4, 3, 1]) f.workspace(`old-${day}`, `2026-10-0${day}T00:00:00+00:00`);
    const nonWorkspace = f.workspace("non-project", now.toISOString());
    prefillExplicitWorkspaces(f.database, {
      mode: "upgrade",
      now,
      nonWorkspacePaths: [nonWorkspace],
    });
    expect(f.added()).toEqual(["old-2", "old-3", "old-4"]);
  });

  it("prefills five recently active projects for a fresh install even when an old project was authorized", () => {
    const f = fixture();
    for (const day of [1, 5, 3, 6, 2, 4]) {
      const id = `recent-${day}`;
      f.workspace(id, null);
      f.source(id, "session-cwd", `2026-12-0${day}T00:00:00+00:00`);
    }
    f.workspace("old-authorized");
    f.source("old-authorized");
    const nonWorkspace = f.workspace("non-project");
    f.source("non-project", "session-cwd", now.toISOString());
    f.workspace("disk-root", null, path.parse(projectRoot).root);
    f.source("disk-root", "session-cwd", now.toISOString());
    prefillExplicitWorkspaces(f.database, {
      mode: "fresh",
      now,
      authorizedWorkspaceIds: ["old-authorized"],
      nonWorkspacePaths: [nonWorkspace],
    });
    expect(f.added()).toEqual(["recent-2", "recent-3", "recent-4", "recent-5", "recent-6"]);
  });

  it("falls back to three old projects with sessions after a fresh scan and leaves marker-only roots available for later addition", () => {
    const f = fixture();
    for (const day of [1, 2, 3, 4]) {
      const id = `old-${day}`;
      f.workspace(id, null);
      f.source(id, "configured-workspace", `2026-10-0${day}T00:00:00+00:00`);
    }
    f.workspace("marker-only", now.toISOString());
    f.source("marker-only", "scan-marker", now.toISOString(), 0);
    prefillExplicitWorkspaces(f.database, { mode: "fresh", now });
    expect(f.added()).toEqual(["old-2", "old-3", "old-4"]);
    expect(f.database.prepare("SELECT id FROM workspaces WHERE id='marker-only'").get()?.id).toBe(
      "marker-only",
    );
  });

  it("marks an empty successful first scan as complete without creating a registration", () => {
    const f = fixture();
    expect(prefillExplicitWorkspaces(f.database, { mode: "fresh", now })).toBe(true);
    expect(f.marker()).toBe("complete");
    expect(f.added()).toEqual([]);
  });

  it("leaves ownership of the outer transaction with the caller", () => {
    const f = fixture();
    f.database.exec("BEGIN IMMEDIATE");
    f.workspace("existing");
    expect(prefillExplicitWorkspaces(f.database, { mode: "upgrade", now })).toBe(true);
    expect(f.database.isTransaction).toBe(true);
    expect(f.marker()).toBe("complete");
    expect(f.added()).toEqual(["existing"]);
    f.database.exec("ROLLBACK");
    expect(f.marker()).toBeUndefined();
    expect(f.added()).toEqual([]);
  });

  it.each([false, true])(
    "rolls back promotion if completion cannot be stored (outer transaction %s)",
    (outer) => {
      const f = fixture();
      f.workspace("existing");
      f.database.exec(`CREATE TRIGGER reject_prefill BEFORE INSERT ON schema_meta
      WHEN NEW.key='explicit_workspace_prefill'
      BEGIN SELECT RAISE(ABORT, 'fixture could not commit completion'); END;`);
      if (outer) {
        f.database.exec("BEGIN IMMEDIATE");
        f.workspace("outer-workspace");
      }
      expect(() => prefillExplicitWorkspaces(f.database, { mode: "upgrade", now })).toThrow(
        "fixture could not commit completion",
      );
      expect(f.database.isTransaction).toBe(outer);
      expect(f.marker()).toBeUndefined();
      expect(f.added()).toEqual([]);
      if (outer) {
        f.database.exec("COMMIT");
        expect(
          f.database.prepare("SELECT id FROM workspaces WHERE id='outer-workspace'").get()?.id,
        ).toBe("outer-workspace");
      }
    },
  );
});
