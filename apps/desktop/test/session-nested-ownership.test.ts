import { DatabaseSync } from "node:sqlite";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { applyNativeCatalogListing } from "../../../packages/backend/src/session-catalog-index";
import { SessionStore, type NativeSession } from "../../../packages/backend/src/session-store";
import { Sql } from "../../../packages/backend/src/sql";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const native = (ref: string, agent: NativeSession["agent"] = "claude-code"): NativeSession => ({
  native_ref: ref,
  agent,
  title: ref,
  created_at: null,
  updated_at: null,
  message_count: null,
  git_branch: null,
  archived: false,
  sidechain: false,
  availability: "readable",
  origin: "interactive",
});

function fixture(visible?: ReadonlySet<string>) {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateSharedSchema(database);
  const sql = new Sql(database);
  const paths: Record<string, string> = {
    root: "/",
    home: "/fixture/home",
    repo: "/fixture/home/repo",
    sibling: "/fixture/sibling",
  };
  for (const [id, canonical] of Object.entries(paths))
    sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',?)",
      id,
      canonical,
      id,
      new Date().toISOString(),
    );
  const pins = new Map<string, string>();
  let pinReads = 0;
  const store = new SessionStore(sql, (id) => paths[id]!, undefined, undefined, {
    ...(visible && {
      attributableWorkspaces: () => [...visible].map((id) => ({ id, path: paths[id]! })),
      explicitCatalog: () => true,
    }),
    pinnedWorkspaces: () => {
      expect(database.isTransaction).toBe(true);
      pinReads++;
      return pins;
    },
  });
  const owners = () =>
    Object.fromEntries(
      sql
        .rows("SELECT title,workspace_id FROM conversation_sessions ORDER BY title")
        .map((row) => [String(row.title), String(row.workspace_id)]),
    );
  const count = (workspace: string, agent: NativeSession["agent"] = "claude-code") =>
    store.status(workspace).find((status) => status.agent === agent)?.session_count;
  return { sql, store, owners, count, database, pins, pinReads: () => pinReads };
}

describe("nested workspace session ownership", () => {
  it("never lets an enclosing workspace take rows a nested workspace holds", () => {
    const f = fixture();
    f.store.sync("repo", "claude-code", [native("in-repo")]);
    f.store.sync("home", "claude-code", [native("in-repo"), native("in-home")]);
    f.store.sync("root", "claude-code", [native("in-repo"), native("in-home"), native("tmp")]);
    expect(f.owners()).toEqual({ "in-home": "home", "in-repo": "repo", tmp: "root" });
    expect(f.store.list("repo").map((row) => row.title)).toEqual(["in-repo"]);
    expect([f.count("root"), f.count("home"), f.count("repo")]).toEqual([1, 1, 1]);
  });

  it("lets the nested workspace reclaim rows an enclosing scan took first", () => {
    const f = fixture();
    f.store.sync("home", "claude-code", [native("in-repo")]);
    expect(f.owners()).toEqual({ "in-repo": "home" });
    f.store.sync("repo", "claude-code", [native("in-repo")]);
    f.store.sync("home", "claude-code", [native("in-repo")]);
    expect(f.owners()).toEqual({ "in-repo": "repo" });
    expect(f.count("home")).toBe(0);
  });

  it("keeps an assigned session in its workspace when a nested workspace starts listing it", () => {
    const f = fixture();
    const worker = native("worker");
    const id = f.store.id(worker.agent, worker.native_ref);
    f.store.sync("home", worker.agent, [worker]);
    f.pins.set(id, "home");
    const pinReadsBefore = f.pinReads();

    f.store.sync("repo", worker.agent, [worker, native("unassigned")]);
    expect(f.owners()).toEqual({ unassigned: "repo", worker: "home" });
    expect(f.pinReads() - pinReadsBefore).toBe(1);
    f.store.sync("home", worker.agent, [{ ...worker, title: "worker-title" }]);
    expect(f.owners()).toEqual({ unassigned: "repo", "worker-title": "home" });

    f.pins.delete(id);
    f.store.sync("repo", worker.agent, [worker, native("unassigned")]);
    expect(f.owners()).toEqual({ unassigned: "repo", worker: "repo" });
  });

  it.each(["complete", "targeted", "retained"] as const)(
    "preserves the assigned row when a %s scan reports it missing",
    (mode) => {
      const f = fixture();
      const worker = native("worker");
      const id = f.store.id(worker.agent, worker.native_ref);
      f.store.sync("repo", worker.agent, [worker, native("absent")]);
      f.pins.set(id, "repo");

      const keep = mode === "retained" ? [f.store.id(worker.agent, "untouchable")] : [];
      const refs = mode === "targeted" ? ["worker", "absent"] : undefined;
      f.store.sync("repo", worker.agent, [], true, undefined, keep, refs);
      expect(f.owners()).toEqual({ worker: "repo" });

      f.store.sync("home", worker.agent, [worker], true, undefined, [], ["worker"], {
        nestedWorkspaces: ["repo"],
        previous: new Map([[id, { workspace_id: "repo", updated_at: null }]]),
      });
      expect(f.owners()).toEqual({ worker: "repo" });

      f.pins.delete(id);
      f.store.sync("home", worker.agent, [worker], true, undefined, [], ["worker"], {
        nestedWorkspaces: ["repo"],
        previous: new Map([[id, { workspace_id: "repo", updated_at: null }]]),
      });
      expect(f.owners()).toEqual({ worker: "home" });
    },
  );

  it("keeps the assigned row and its metadata when a normalized provider merges workspace aliases", () => {
    const f = fixture();
    const worker = native("worker", "hermes");
    const ordinary = native("unassigned", "hermes");
    const id = f.store.id(worker.agent, worker.native_ref);
    f.store.sync("home", worker.agent, [], true, { id: "home", aliases: [] });
    f.store.sync("repo", worker.agent, [worker, ordinary], true, { id: "repo", aliases: [] });
    f.pins.set(id, "repo");

    const normalized = { id: "home", aliases: ["repo"] };
    f.store.sync(
      "repo",
      worker.agent,
      [{ ...worker, title: "worker-title" }, ordinary],
      true,
      normalized,
    );
    expect(f.owners()).toEqual({ unassigned: "home", "worker-title": "repo" });
    expect(f.count("repo", worker.agent)).toBe(1);
    expect(f.count("home", worker.agent)).toBe(1);

    f.pins.delete(id);
    f.store.sync("home", worker.agent, [], false, normalized);
    expect(f.owners()).toEqual({ unassigned: "home", "worker-title": "home" });
  });

  it("prevents an assigned Codex session from moving into a collection", () => {
    const f = fixture();
    const worker = native("worker", "codex");
    const id = f.store.id(worker.agent, worker.native_ref);
    f.store.sync("repo", worker.agent, [worker]);
    f.pins.set(id, "repo");

    f.store.sync(SESSION_COLLECTIONS.projectless, worker.agent, [worker]);
    expect(f.store.list(SESSION_COLLECTIONS.projectless)).toEqual([]);
    expect(f.store.get(id)?.workspace_id).toBe("repo");

    f.pins.delete(id);
    f.store.sync(SESSION_COLLECTIONS.projectless, worker.agent, [worker]);
    expect(f.store.get(id)?.workspace_id).toBe(SESSION_COLLECTIONS.projectless);
  });

  it("does not publish a held Codex classification when its assigned row is missing in a scan", () => {
    const f = fixture();
    const worker = native("worker", "codex");
    const id = f.store.id(worker.agent, worker.native_ref);
    f.store.sync("repo", worker.agent, [worker]);
    f.pins.set(id, "repo");
    f.sql.run("DELETE FROM schema_meta WHERE key='codex_session_classification_revision'");
    migrateSharedSchema(f.database);

    f.store.sync("repo", worker.agent, []);
    expect(f.owners()).toEqual({ worker: "repo" });
    expect(f.store.list("repo")).toEqual([]);
    expect(f.store.codexClassificationPending("repo")).toBe(true);

    f.store.sync("repo", worker.agent, [worker]);
    expect(f.store.list("repo").map((row) => row.id)).toEqual([id]);
    expect(f.store.codexClassificationPending("repo")).toBe(false);
  });

  it("keeps a dormant child's rows and does not index its new sessions in the parent", () => {
    const visible = new Set(["home", "repo"]);
    const f = fixture(visible);
    const session = { ...native("dormant"), cwd: "/fixture/home/repo" };
    const newChild = { ...native("new-child"), cwd: "/fixture/home/repo/subdir" };
    const parent = { ...native("parent"), cwd: "/fixture/home/repo-other" };
    f.store.sync("repo", session.agent, [session]);
    visible.delete("repo");

    f.store.sync("repo", session.agent, [native("late-scan")]);
    expect(f.owners()).toEqual({ dormant: "repo" });
    f.store.sync("home", session.agent, [session, newChild, parent]);
    expect(f.owners()).toEqual({ dormant: "repo", parent: "home" });
    expect(f.sql.one("SELECT id FROM workspaces WHERE id='repo'")?.id).toBe("repo");
    visible.add("repo");
    f.store.sync("repo", session.agent, [session, newChild]);
    expect(f.owners()).toEqual({ dormant: "repo", "new-child": "repo", parent: "home" });
  });

  it("does not let a targeted Codex delta place a dormant child's thread in the parent", () => {
    const visible = new Set(["home", "repo"]);
    const f = fixture(visible);
    const thread = { ...native("thread", "codex"), cwd: "/fixture/home/repo" };
    const id = f.store.id(thread.agent, thread.native_ref);
    f.store.sync("repo", thread.agent, [thread]);
    visible.delete("repo");

    f.store.sync("home", thread.agent, [thread], true, undefined, [], ["thread"], {
      nestedWorkspaces: [],
      previous: new Map([[id, { workspace_id: "repo", updated_at: null }]]),
    });
    expect(f.owners()).toEqual({ thread: "repo" });
  });

  it("skips dormant children even when a Codex observation only listed visible roots", () => {
    const visible = new Set(["home", "repo"]);
    const f = fixture(visible);
    const thread = { ...native("thread", "codex"), cwd: "/fixture/home/repo" };
    const addition = { ...native("new-child", "codex"), cwd: thread.cwd };
    f.store.sync("repo", "codex", [thread]);
    visible.delete("repo");
    applyNativeCatalogListing(
      f.store,
      "codex",
      { sessions: [thread, addition], nativeRefs: ["thread", "new-child"], incomplete: false },
      (sessions) => sessions,
      {
        roots: [{ id: "home", root: "/fixture/home" }],
        directories: new Map([[thread.cwd, thread.cwd]]),
      },
    );
    expect(f.owners()).toEqual({ thread: "repo" });
    expect(f.store.status("repo").find(({ agent }) => agent === "codex")?.session_count).toBe(1);
  });

  it("hands a row back once the nested workspace no longer lists it", () => {
    const f = fixture();
    f.store.sync("repo", "claude-code", [native("moved")]);
    f.store.sync("repo", "claude-code", []);
    f.store.sync("home", "claude-code", [native("moved")]);
    expect(f.owners()).toEqual({ moved: "home" });
  });

  it("does not treat a sibling or an equal path as nested", () => {
    const f = fixture();
    f.store.sync("sibling", "claude-code", [native("shared")]);
    f.store.sync("home", "claude-code", [native("shared")]);
    expect(f.owners()).toEqual({ shared: "home" });
  });

  it("records each session's directory and Codex remote without listing them", () => {
    const f = fixture();
    f.store.sync("repo", "codex", [
      {
        ...native("thread", "codex"),
        cwd: "/fixture/home/repo/app",
        git_origin_url: " https://example.invalid/r.git ",
      },
      { ...native("relative", "codex"), cwd: "relative/dir", git_origin_url: " " },
    ]);
    const id = f.store.id("codex", "thread");
    expect(f.store.directories([id, f.store.id("codex", "relative"), "missing"])).toEqual(
      new Map([
        [id, { cwd: "/fixture/home/repo/app", git_origin_url: "https://example.invalid/r.git" }],
      ]),
    );
    expect(f.store.list("repo")[0]).not.toHaveProperty("cwd");
    f.store.sync("home", "codex", [{ ...native("thread", "codex"), cwd: "/elsewhere" }]);
    expect(f.store.directories([id]).get(id)?.cwd).toBe("/fixture/home/repo/app");
  });

  it("keeps the Codex reclassification marker on rows it did not rewrite", () => {
    const f = fixture();
    f.store.sync("repo", "codex", [native("thread", "codex")]);
    f.sql.run("DELETE FROM schema_meta WHERE key='codex_session_classification_revision'");
    migrateSharedSchema(f.database);
    f.store.sync("home", "codex", [native("thread", "codex")]);
    expect(f.store.list("repo")).toEqual([]);
    expect(f.store.list("home")).toEqual([]);
    f.store.sync("repo", "codex", [native("thread", "codex")]);
    expect(f.store.list("repo").map((row) => row.title)).toEqual(["thread"]);
  });
});
