// @vitest-environment node
import {
  projectCatalogSourceIssues,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SessionStore, type NativeSession } from "../../../packages/backend/src/session-store";
import {
  SESSION_AGENTS,
  type SessionAgent,
  type SessionReaders,
  type NativeListing,
} from "../../../packages/backend/src/session-readers";
import {
  catalogClaudeTranscripts,
  ClaudeSessions,
} from "../../../packages/backend/src/agents/claude/claude-sessions";
import { localRuntimeRequestResult } from "../../../packages/backend/src/local-runtime-request-result";
import { applyNativeCatalogListing } from "../../../packages/backend/src/session-catalog-index";
import { SessionCatalogStream } from "../../../packages/backend/src/session-catalog-stream";
import type { CatalogSourceChange } from "../../../packages/backend/src/session-catalog-watch";
import type { NativeCatalogListing } from "../../../packages/backend/src/sessions/history-provider";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import { Sql } from "../../../packages/backend/src/sql";
import { BackendTaskError } from "../../../packages/backend/src/task-executor";
import {
  projectCatalogForClient,
  projectCatalogReadScope,
} from "../electron/main/web/catalog-stream";

const cleanup: Array<() => void> = [];
const antigravityAgent: SessionAgent = "antigravity";
const openCodeAgents = new Set<SessionAgent>(["opencode"]);
const nativeChange = vi.hoisted(() => vi.fn<(changes: readonly CatalogSourceChange[]) => void>());
vi.mock("../../../packages/backend/src/session-catalog-watch", () => ({
  catalogWatchSources: () => [],
  SessionCatalogWatch: class {
    constructor(
      _sources: readonly unknown[],
      changed: (changes: readonly CatalogSourceChange[]) => void,
    ) {
      nativeChange.mockImplementation(changed);
    }
    close() {
      nativeChange.mockReset();
    }
  },
}));
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});
it("reads the identity salt once per store and discards a rolled-back salt", () => {
  const first = new DatabaseSync(":memory:");
  const second = new DatabaseSync(":memory:");
  cleanup.push(
    () => first.close(),
    () => second.close(),
  );
  migrateSharedSchema(first);
  migrateSharedSchema(second);
  const sql = new Sql(first);
  const other = new Sql(second);
  const saltQueries = (db: Sql) =>
    db.one("SELECT value FROM schema_meta WHERE key='conversation_salt'");
  const store = new SessionStore(sql, () => "/fixture");
  const reads = vi.spyOn(sql, "one");
  let rolledBack: string | undefined;
  expect(() =>
    sql.transaction(() => {
      rolledBack = store.identitySalt();
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(saltQueries(sql)).toBeUndefined();
  reads.mockClear();

  const salt = store.identitySalt();
  expect(salt).not.toBe(rolledBack);
  for (let i = 0; i < 6_000; i++) store.id("codex", `thread-${i}`);
  expect(reads).toHaveBeenCalledTimes(2); // Initial read and the committed insert.
  expect(new SessionStore(sql, () => "/fixture").identitySalt()).toBe(salt);
  const rebuilt = new SessionStore(other, () => "/fixture");
  expect(rebuilt.identitySalt()).not.toBe(salt);
});

const native = (agent: SessionAgent, ref: string): NativeSession => ({
  native_ref: ref,
  agent,
  title: ref,
  created_at: null,
  updated_at: null,
  message_count: 1,
  git_branch: null,
  archived: false,
  sidechain: false,
  availability: "readable",
  origin: "interactive",
});
function fixture(
  list: (agent: SessionAgent, workspace: string) => Promise<NativeListing>,
  sourceChanged = vi.fn(),
  metadataChanged = sourceChanged,
  catalogListing?: SessionReaders["catalogListing"],
  observeCatalog?: SessionReaders["observeCatalog"],
) {
  const db = new DatabaseSync(":memory:");
  migrateSharedSchema(db);
  const sql = new Sql(db);
  sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('workspace','/fixture/project','Project','healthy',?)",
    new Date().toISOString(),
  );
  const store = new SessionStore(sql, (id) =>
    id === "workspace" ? "/fixture/project" : `/fixture/${id}`,
  );
  let enabled = true;
  const index = new SessionIndex(
    store,
    {
      list,
      ...(catalogListing && { env: {}, catalogListing }),
      ...(observeCatalog && { catalogSweepAgents: () => ["codex"], observeCatalog }),
    },
    () => enabled,
    undefined,
    undefined,
    sourceChanged,
    metadataChanged,
  );
  cleanup.push(() => {
    index.close();
    db.close();
  });
  return {
    store,
    sql,
    index,
    disable: () => {
      enabled = false;
      index.invalidate();
      store.clear(null);
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("listener-driven directory refresh", () => {
  const empty: NativeCatalogListing = { sessions: [], incomplete: false };
  const change = (file: string) => nativeChange([{ agent: "codex", paths: [file] }]);

  it("routes watcher hints and slow ticks through the observer without invalidating an unchanged catalog", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const metadata = vi.fn();
    const fullListing = vi.fn<SessionReaders["catalogListing"]>().mockReturnValue(empty);
    const observe = vi
      .fn<SessionReaders["observeCatalog"]>()
      .mockImplementation(async (_agent, _generation, roots) => ({
        ...empty,
        nativeRefs: [],
        placement: { roots, directories: new Map() },
      }));
    const f = fixture(async () => empty, vi.fn(), metadata, fullListing, observe);
    change("thread.jsonl");
    await vi.advanceTimersByTimeAsync(0);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      "codex",
      expect.any(String),
      expect.any(Array),
      false,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[1]?.[3]).toBe(true);
    expect(fullListing).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    f.index.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it("rebaselines after discarding a result even if the workspace registry switches back", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const started = deferred<void>();
    const result = deferred<NativeCatalogListing>();
    const baseline = {
      ...empty,
      sessions: [{ ...native("codex", "new"), cwd: "/fixture/project", collection: null }],
    };
    const snapshots = new Set<string>();
    const observe = vi
      .fn<SessionReaders["observeCatalog"]>()
      .mockImplementation(async (_agent, generation, roots) => {
        const key = JSON.stringify([generation, roots]);
        if (snapshots.has(key))
          return { ...empty, nativeRefs: [], placement: { roots, directories: new Map() } };
        snapshots.add(key);
        if (snapshots.size > 1) return baseline;
        started.resolve();
        return result.promise;
      });
    const f = fixture(
      async () => empty,
      vi.fn(),
      vi.fn(),
      () => empty,
      observe,
    );

    change("new.jsonl");
    await started.promise;
    await vi.advanceTimersByTimeAsync(10);
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('temp','/fixture/temp','Temp','healthy',?)",
      new Date().toISOString(),
    );
    result.resolve(baseline);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.list("workspace")).toHaveLength(0);
    f.sql.run("DELETE FROM workspaces WHERE id='temp'");

    await vi.advanceTimersByTimeAsync(100);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[0]?.[2]).toEqual(observe.mock.calls[1]?.[2]);
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["new"]);
  });

  it.each([
    { name: "child receives after parent writes", childId: "zz-child", toParent: false },
    { name: "child receives before parent writes", childId: "aa-child", toParent: false },
    { name: "parent receives after child writes", childId: "aa-child", toParent: true },
    { name: "parent receives before child writes", childId: "zz-child", toParent: true },
  ] as const)(
    "preserves activity and both workspace counts when $name",
    ({ childId, toParent }) => {
      const f = fixture(async () => empty);
      const parent = "/fixture/project";
      const child = "/fixture/project/nested";
      const from = toParent ? childId : "workspace";
      const to = toParent ? "workspace" : childId;
      const fromPath = toParent ? child : parent;
      const toPath = toParent ? parent : child;
      f.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,?,?)",
        childId,
        child,
        "Child",
        "healthy",
        new Date().toISOString(),
      );
      const original = {
        ...native("codex", "moved"),
        cwd: fromPath,
        updated_at: "2024-11-30T12:00:00.000Z",
        collection: null,
      };
      const resident = { ...native("codex", "resident"), cwd: toPath, collection: null };
      f.store.sync(from, "codex", [original]);
      f.store.sync(to, "codex", [resident]);
      const activity = vi.fn();
      f.store.observeIndexActivity(new Set(["codex"]), activity);
      const result = applyNativeCatalogListing(
        f.store,
        "codex",
        {
          sessions: [
            { ...original, cwd: toPath, updated_at: "2024-11-30T12:00:10.000Z" },
            { ...resident, title: "renamed" },
          ],
          nativeRefs: ["moved", "resident"],
          incomplete: false,
        },
        (rows) => rows,
        {
          roots: [
            { id: childId, root: child },
            { id: "workspace", root: parent },
          ],
          directories: new Map([[toPath, toPath]]),
        },
      );

      const id = f.store.id("codex", "moved");
      expect(result).toMatchObject({ rowsChanged: true });
      expect(f.store.get(id)?.workspace_id).toBe(to);
      expect(f.store.status(from)).toEqual([
        expect.objectContaining({ agent: "codex", session_count: 0 }),
      ]);
      expect(f.store.status(to)).toEqual([
        expect.objectContaining({ agent: "codex", session_count: 2 }),
      ]);
      expect(activity).toHaveBeenCalledExactlyOnceWith([id]);
    },
  );

  function slowObservation() {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const started = deferred<void>();
    const result = deferred<NativeCatalogListing>();
    const catalogListing = vi
      .fn<SessionReaders["catalogListing"]>()
      .mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      })
      .mockReturnValue(empty);
    const list = vi.fn(async () => empty);
    const { index } = fixture(list, undefined, undefined, catalogListing);
    change("first.jsonl");
    return {
      index,
      catalogListing,
      list,
      started: started.promise,
      finish: () => result.resolve(empty),
    };
  }

  it("waits ten scan durations while coalescing changes and allowing a manual refresh", async () => {
    const f = slowObservation();
    await f.started;
    await vi.advanceTimersByTimeAsync(100);
    f.finish();
    await vi.advanceTimersByTimeAsync(0);
    change("second.jsonl");
    change("third.jsonl");
    change("second.jsonl");

    await vi.advanceTimersByTimeAsync(400);
    expect(f.catalogListing).toHaveBeenCalledTimes(1);
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(f.list).toHaveBeenCalledTimes(SESSION_AGENTS.length);
    await vi.advanceTimersByTimeAsync(599);
    expect(f.catalogListing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.catalogListing.mock.calls).toEqual([
      ["codex", ["first.jsonl"]],
      ["codex", ["second.jsonl", "third.jsonl"]],
    ]);
  });

  it("does not carry an in-flight observation's cooldown across invalidation", async () => {
    const f = slowObservation();
    await f.started;
    await vi.advanceTimersByTimeAsync(100);
    f.index.invalidate();
    change("new-epoch.jsonl");
    f.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.catalogListing.mock.calls).toEqual([
      ["codex", ["first.jsonl"]],
      ["codex", ["new-epoch.jsonl"]],
    ]);
  });

  it("caps the delay after a five-second observation at thirty seconds", async () => {
    const f = slowObservation();
    await f.started;
    await vi.advanceTimersByTimeAsync(5_000);
    f.finish();
    await vi.advanceTimersByTimeAsync(0);
    change("queued.jsonl");

    // Cap the cooldown at 30 seconds to avoid a long wait after a slow scan.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.catalogListing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.catalogListing).toHaveBeenCalledTimes(2);
  });

  it.each(["invalidate", "close"] as const)(
    "cancels a queued observation on %s",
    async (action) => {
      const f = slowObservation();
      await f.started;
      await vi.advanceTimersByTimeAsync(100);
      f.finish();
      await vi.advanceTimersByTimeAsync(0);
      change("queued.jsonl");
      expect(vi.getTimerCount()).toBe(1);
      f.index[action]();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.catalogListing).toHaveBeenCalledTimes(1);
    },
  );
});

describe("cached directory refresh", () => {
  it("keeps a mixed Claude transcript batch from turning a readable source into a catalog failure", () => {
    const f = fixture(async () => ({ sessions: [], incomplete: false }));
    const projects = mkdtempSync(path.join(tmpdir(), "agentkib-catalog-scan-"));
    cleanup.push(() => rmSync(projects, { recursive: true, force: true }));
    const readable = path.join(projects, "readable.jsonl");
    const growing = path.join(projects, "growing.jsonl");
    writeFileSync(
      readable,
      JSON.stringify({
        type: "user",
        cwd: "/fixture/project",
        sessionId: "readable",
        entrypoint: "cli",
        message: { role: "user", content: "Current title" },
      }) + "\n",
    );
    writeFileSync(growing, "");
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, []);
    f.store.sync("workspace", "claude-code", [
      native("claude-code", "readable"),
      native("claude-code", "growing"),
    ]);

    const listing = catalogClaudeTranscripts(projects, [readable, growing]);
    expect(listing).toMatchObject({ incomplete: true, nativeRefs: ["readable"] });
    expect(
      applyNativeCatalogListing(f.store, "claude-code", listing, (sessions) => sessions),
    ).toEqual({ changed: true, rowsChanged: true });
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(
      expect.arrayContaining(["Current title", "growing"]),
    );

    const complete = f.index.complete(["workspace"]);
    const sources = f.index.catalogSources(["workspace"]);
    expect(sources).toContainEqual({
      workspaceId: "workspace",
      agent: "claude-code",
      complete: true,
    });
    expect(
      localRuntimeRequestResult(
        { method: RUNTIME_METHODS.sessionRequest, operation: "catalog" },
        {
          result: {
            complete,
            taskSummarySourceCoverage: { indexEnabled: true, managedComplete: true, sources },
          },
        },
      ),
    ).toEqual({ stage: "runtime-dispatch", outcome: "completed" });
  });

  it("reports an unreadable Claude index only for its verified workspace, then clears the warning on a full read", () => {
    const f = fixture(async () => ({ sessions: [], incomplete: false }));
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    const home = mkdtempSync(path.join(tmpdir(), "agentkib-catalog-index-issue-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const reader = new ClaudeSessions({ CLAUDE_CONFIG_DIR: home });
    const projects = reader.projects();
    const writeTranscript = (ref: string, cwd: string) => {
      const directory = path.join(projects, ref);
      mkdirSync(directory, { recursive: true });
      const transcript = path.join(directory, `${ref}.jsonl`);
      writeFileSync(
        transcript,
        JSON.stringify({
          type: "user",
          cwd,
          sessionId: ref,
          message: { role: "user", content: `Title for ${ref}` },
        }) + "\n",
      );
      return { transcript, index: path.join(directory, "sessions-index.json") };
    };
    const broken = writeTranscript("broken", "/fixture/project/subdir");
    const readable = writeTranscript("readable", "/fixture/other");
    const outside = writeTranscript("outside", "/unregistered");
    for (const { index } of [broken, outside]) writeFileSync(index, "{broken");
    for (const workspace of ["workspace", "other"])
      for (const agent of SESSION_AGENTS) f.store.sync(workspace, agent, []);
    f.store.sync("workspace", "claude-code", [native("claude-code", "broken")]);

    const apply = (listing: ReturnType<typeof catalogClaudeTranscripts>) =>
      applyNativeCatalogListing(f.store, "claude-code", listing, (sessions) => sessions);
    const targeted = () =>
      catalogClaudeTranscripts(
        projects,
        [broken, readable, outside].map(({ transcript }) => transcript),
      );
    apply(targeted());
    const health = () => f.index.catalogSources(["workspace", "other"]);
    expect(health()).toContainEqual({
      workspaceId: "workspace",
      agent: "claude-code",
      complete: false,
      reasons: [REMOTE_ERROR_CODES.sourcePartial],
    });
    expect(health()).toContainEqual({ workspaceId: "other", agent: "claude-code", complete: true });
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["broken"]);
    expect(f.store.list("other").map(({ title }) => title)).toEqual(["Title for readable"]);
    expect(apply(targeted())).toEqual({ changed: false, rowsChanged: false });

    // The watcher refreshes the full source when a project index is replaced.
    for (const { index } of [broken, outside])
      writeFileSync(index, JSON.stringify({ version: 1, entries: [] }));
    const recovered = reader.list(null);
    expect(recovered.incomplete).toBe(false);
    apply({
      incomplete: recovered.incomplete,
      sessions: recovered.sessions.map(({ cwd, session }) => ({ ...session, cwd })),
    });
    for (const workspaceId of ["workspace", "other"]) {
      expect(health()).toContainEqual({
        workspaceId,
        agent: "claude-code",
        complete: true,
      });
    }
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["Title for broken"]);
  });

  it("reconciles repeated provider scans without announcing unchanged source failures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const unavailable = new Set<SessionAgent>(["claude-code"]);
    const stream = new SessionCatalogStream({});
    const f = fixture(
      async (agent) => {
        if (unavailable.has(agent)) throw new Error("Synthetic read failure");
        return { sessions: [], incomplete: false };
      },
      vi.fn(() => stream.invalidate(0, true)),
      vi.fn(() => stream.invalidate(0, false)),
    );
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, []);
    const snapshot = () => ({
      sessions: [],
      complete: f.index.complete(["workspace"]),
      incompleteSources: f.index.incompleteSources(["workspace"]),
    });
    let last = snapshot();
    const scan = async (expectedInvalidation: "reconcile" | undefined) => {
      await f.index.refresh({ workspaceId: "workspace", force: true });
      await vi.runOnlyPendingTimersAsync();
      const next = snapshot();
      expect(stream.take(last, 0)).toBe(expectedInvalidation);
      const result = stream.reconcile(last, next, false);
      last = next;
      return result;
    };
    await expect(scan("reconcile")).resolves.toEqual({ domains: ["catalog"] });
    expect(last.complete).toBe(false);
    await expect(scan(undefined)).resolves.toBeUndefined();
    unavailable.clear();
    await expect(scan("reconcile")).resolves.toEqual({ domains: ["catalog"] });
    expect(last.complete).toBe(true);
  });

  it("retries a failed OpenCode source and clears its incomplete notice after recovery", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let available = false;
    const list = vi.fn(async (agent: SessionAgent): Promise<NativeListing> => {
      if (openCodeAgents.has(agent) && !available) throw new Error("OpenCode unavailable");
      return {
        sessions: openCodeAgents.has(agent) ? [native(agent, "recovered")] : [],
        incomplete: false,
      };
    });
    const changed = vi.fn();
    const f = fixture(list, changed);
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, []);

    await f.index.refreshSource("workspace", "opencode");
    await vi.advanceTimersByTimeAsync(50);
    expect(f.index.incompleteSources(["workspace"])).toEqual([
      { workspaceId: "workspace", agent: "opencode" },
    ]);
    expect(changed).toHaveBeenCalledOnce();

    available = true;
    await vi.advanceTimersByTimeAsync(4_949);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list).toHaveBeenCalledTimes(2);
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
    expect(f.store.list("workspace").map((row) => row.title)).toContain("recovered");
    await vi.advanceTimersByTimeAsync(50);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("does not start an OpenCode scan from repeated catalog reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const list = vi.fn(async (agent: SessionAgent): Promise<NativeListing> => {
      if (openCodeAgents.has(agent)) throw new Error("OpenCode unavailable");
      return { sessions: [], incomplete: false };
    });
    const f = fixture(list);
    await f.index.refreshSource("workspace", "opencode");
    for (let count = 0; count < 20; count++) {
      f.index.catalogSources(["workspace"]);
      f.index.incompleteSources(["workspace"]);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("backs off a persistent OpenCode failure without dropping cached rows", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const list = vi.fn(async (agent: SessionAgent): Promise<NativeListing> => {
      if (openCodeAgents.has(agent)) throw new Error("OpenCode unavailable");
      return { sessions: [], incomplete: false };
    });
    const f = fixture(list);
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, []);
    f.store.sync("workspace", "opencode", [native("opencode", "cached")]);

    await f.index.refreshSource("workspace", "opencode");
    expect(f.store.list("workspace").map((row) => row.title)).toContain("cached");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list).toHaveBeenCalledTimes(2);
    expect(f.store.list("workspace").map((row) => row.title)).toContain("cached");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list).toHaveBeenCalledTimes(3);
    expect(f.index.incompleteSources(["workspace"])).toEqual([
      { workspaceId: "workspace", agent: "opencode" },
    ]);
  });

  it("serializes OpenCode scans across workspaces through the shared scan tail", async () => {
    const active = { count: 0, max: 0 };
    const list = vi.fn(async (agent: SessionAgent) => {
      if (!openCodeAgents.has(agent)) return { sessions: [], incomplete: false };
      active.count++;
      active.max = Math.max(active.max, active.count);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active.count--;
      throw new Error("OpenCode unavailable");
    });
    const f = fixture(list);
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    await Promise.all([
      f.index.refreshSource("workspace", "opencode"),
      f.index.refreshSource("other", "opencode"),
    ]);
    expect(active.max).toBe(1);
  });

  it("bounds automatic classification retries through real invalidation reads and allows immediate force", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let failed = true;
    const list = vi.fn(async (agent: SessionAgent) => {
      if (agent === "codex" && failed) throw new Error("Temporary classification failure");
      return { sessions: agent === "codex" ? [native(agent, "verified")] : [], incomplete: false };
    });
    let f!: ReturnType<typeof fixture>;
    const invalidate = vi.fn(() => {
      void f.index.read("workspace");
    });
    f = fixture(list, invalidate);
    f.store.sync("workspace", "codex", [native("codex", "verified")]);
    f.sql.run(
      "INSERT INTO schema_meta(key,value) VALUES ('codex_session_classification_pending:workspace','test')",
    );
    f.sql.run(
      "INSERT INTO schema_meta(key,value) VALUES (?,?)",
      `codex_session_classification_stale:${f.store.id("codex", "verified")}`,
      "workspace",
    );
    expect(await f.index.read("workspace")).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let count = 0; count < 40; count++) {
      await f.index.read("workspace");
      await vi.advanceTimersByTimeAsync(90);
    }
    expect(list).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledOnce();
    // User refresh remains immediate despite the automatic retry interval.
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(list.mock.calls.filter(([agent]) => agent === "codex")).toHaveLength(2);
    failed = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await f.index.read("workspace");
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list.mock.calls.filter(([agent]) => agent === "codex")).toHaveLength(3);
    expect(f.store.list("workspace").map((row) => row.title)).toEqual(["verified"]);
  });

  it("clears automatic classification backoff at the epoch boundary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const list = vi.fn(async () => {
      throw new Error("Unavailable");
    });
    const f = fixture(list);
    f.sql.run(
      "INSERT INTO schema_meta(key,value) VALUES ('codex_session_classification_pending:workspace','test')",
    );
    await f.index.read("workspace");
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list).toHaveBeenCalledTimes(1);
    f.index.invalidate();
    await f.index.read("workspace");
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(list).toHaveBeenCalledTimes(2);
  });
  it("publishes the committed first source while a later source still waits", async () => {
    const waiting = deferred<NativeListing>();
    const changed = vi.fn();
    const list = vi.fn(async (agent: SessionAgent) =>
      agent === "claude-code"
        ? waiting.promise
        : { sessions: agent === "codex" ? [native(agent, "new-codex")] : [], incomplete: false },
    );
    const f = fixture(list, changed);
    const refresh = f.index.refresh({ workspaceId: "workspace", force: true });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect((await f.index.read("workspace")).map((row) => row.title)).toEqual(["new-codex"]);
    const partial = f.index.incompleteSources(["workspace"]);
    expect(partial).not.toContainEqual(expect.objectContaining({ agent: "codex" }));
    expect(partial).toContainEqual({
      workspaceId: "workspace",
      agent: "claude-code",
      progressOnly: true,
    });
    expect(f.index.catalogSources(["workspace"])).toEqual(
      expect.arrayContaining([
        { workspaceId: "workspace", agent: "codex", complete: true },
        {
          workspaceId: "workspace",
          agent: "claude-code",
          complete: false,
          reasons: ["not-scanned", "refreshing"],
        },
      ]),
    );
    waiting.resolve({ sessions: [], incomplete: false });
    await refresh;
    expect(f.index.complete(["workspace"])).toBe(true);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "claude-code",
      complete: true,
    });
  });
  it("coalesces concurrent full/force requests instead of queueing repeated scans", async () => {
    const list = vi.fn(async () => ({ sessions: [], incomplete: false }));
    const f = fixture(list);
    const a = f.index.refresh({ workspaceId: "workspace" });
    const b = f.index.refresh({ workspaceId: "workspace", force: true });
    const c = f.index.refresh({ workspaceId: "workspace", force: true });
    expect(a).toBe(b);
    expect(b).toBe(c);
    await Promise.all([a, b, c]);
    expect(list).toHaveBeenCalledTimes(SESSION_AGENTS.length);
    await f.index.refresh({ workspaceId: "workspace" });
    expect(list).toHaveBeenCalledTimes(SESSION_AGENTS.length);
  });
  it("invalidates coverage once after the observed scan queue drains", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = deferred<void>();
    const waiting = deferred<NativeListing>();
    const full = vi.fn();
    const metadata = vi.fn();
    const list = vi.fn(async (_agent: SessionAgent, workspace: string) => {
      if (workspace === "/fixture/project") {
        started.resolve();
        return waiting.promise;
      }
      return { sessions: [], incomplete: false };
    });
    const f = fixture(list, full, metadata);
    const complete = () => ({ sessions: [], complete: f.index.complete(["workspace", "other"]) });
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    for (const workspace of ["workspace", "other"])
      for (const agent of SESSION_AGENTS) f.store.sync(workspace, agent, []);
    const baseline = complete();
    expect(baseline.complete).toBe(true);
    const first = f.index.refresh({ workspaceId: "workspace", force: true });
    const second = f.index.refresh({ workspaceId: "other", force: true });
    await started.promise;
    f.store.failure("workspace", "claude-code", '["source-partial"]');
    expect(f.index.incompleteSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "claude-code",
    });
    expect(complete().complete).toBe(false);
    expect(full).not.toHaveBeenCalled();
    waiting.resolve({ sessions: [], incomplete: false });
    await Promise.all([first, second]);
    expect(complete()).toEqual(baseline);
    // The observation stream's complete snapshots compare equal. It needs a
    // forced invalidation even if only the direct catalog read saw the partial.
    await vi.advanceTimersByTimeAsync(100);
    expect(full).toHaveBeenCalledTimes(1);
    expect(metadata).not.toHaveBeenCalled();
    expect(new SessionCatalogStream(baseline).reconcile(baseline, complete(), true)).toEqual({
      domains: ["catalog"],
    });
    await f.index.refresh({ workspaceId: "workspace", force: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(full).toHaveBeenCalledTimes(1);
    expect(metadata).not.toHaveBeenCalled();
  });
  it("serializes discovery for distinct workspaces and still coalesces queued readers", async () => {
    const waiting = deferred<NativeListing>();
    const list = vi.fn(async (_agent: SessionAgent, workspace: string) =>
      workspace === "/fixture/project" ? waiting.promise : { sessions: [], incomplete: false },
    );
    const f = fixture(list);
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    const first = f.index.refresh({ workspaceId: "workspace", force: true });
    const second = f.index.refresh({ workspaceId: "other" });
    const forced = f.index.refresh({ workspaceId: "other", force: true });
    expect(second).toBe(forced);
    await vi.waitFor(() => expect(list).toHaveBeenCalledWith("codex", "/fixture/project"));
    expect(list).toHaveBeenCalledTimes(1);
    expect(f.index.incompleteSources(["other"])).toContainEqual({
      workspaceId: "other",
      agent: "codex",
      progressOnly: true,
    });
    waiting.resolve({ sessions: [], incomplete: false });
    await Promise.all([first, second, forced]);
    expect(list.mock.calls.map(([, workspace]) => workspace)).toEqual([
      ...SESSION_AGENTS.map(() => "/fixture/project"),
      ...SESSION_AGENTS.map(() => "/fixture/other"),
    ]);
  });
  it("keeps incomplete coverage visible after an interrupted first scan", async () => {
    const started = deferred<void>();
    const waiting = deferred<NativeListing>();
    const list = vi.fn(async () => {
      started.resolve();
      return waiting.promise;
    });
    const f = fixture(list);
    const running = f.index.refresh({ workspaceId: "workspace", force: true });
    const rejected = expect(running).rejects.toThrow("session-index-stale");
    const codex = { workspaceId: "workspace", agent: "codex" };
    await started.promise;
    expect(f.index.incompleteSources(["workspace"])).toContainEqual({
      ...codex,
      progressOnly: true,
    });

    f.index.forget([]);
    waiting.resolve({ sessions: [native("codex", "discarded")], incomplete: false });
    await rejected;

    expect(f.index.complete(["workspace"])).toBe(false);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      ...codex,
      complete: false,
      reasons: ["not-scanned"],
    });
    expect(f.index.incompleteSources(["workspace"])).toContainEqual(codex);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("retains one necessary forced follow-up when force arrives during a non-force pass", async () => {
    const first = deferred<NativeListing>();
    let codexReads = 0;
    const list = vi.fn(async (agent: SessionAgent) =>
      agent === "codex" && ++codexReads === 1 ? first.promise : { sessions: [], incomplete: false },
    );
    const f = fixture(list);
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, []);
    f.store.failure("workspace", "codex", "Temporary issue");
    const a = f.index.refresh({ workspaceId: "workspace" });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const b = f.index.refresh({ workspaceId: "workspace", force: true });
    const c = f.index.refresh({ workspaceId: "workspace", force: true });
    first.resolve({ sessions: [], incomplete: false });
    await Promise.all([a, b, c]);
    expect(list.mock.calls.filter(([agent]) => agent === "codex")).toHaveLength(2);
    for (const agent of SESSION_AGENTS.filter((agent) => agent !== "codex"))
      expect(list.mock.calls.filter(([value]) => value === agent)).toHaveLength(1);
  });
  it("keeps failed/partial source rows and isolates authority to those source scopes", async () => {
    const f = fixture(async (agent) => {
      if (agent === "antigravity") throw new Error("Unavailable");
      return {
        sessions: agent === "claude-code" ? [native(agent, "new")] : [],
        incomplete: agent === "claude-code",
      };
    });
    f.store.sync("workspace", "claude-code", [native("claude-code", "old")]);
    f.store.sync("workspace", "antigravity", [native("antigravity", "cached")]);
    const result = await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(result.map((row) => row.title)).toEqual(
      expect.arrayContaining(["old", "new", "cached"]),
    );
    expect(f.index.incompleteSources(["workspace"])).toEqual([
      { workspaceId: "workspace", agent: "claude-code" },
      { workspaceId: "workspace", agent: "antigravity" },
    ]);
    expect(
      f.store.status("workspace").find((row) => row.agent === "antigravity")?.error_key,
    ).toBeTruthy();
    expect(f.index.catalogSources(["workspace"])).toEqual(
      expect.arrayContaining([
        {
          workspaceId: "workspace",
          agent: "claude-code",
          complete: false,
          reasons: ["source-partial"],
        },
        {
          workspaceId: "workspace",
          agent: "antigravity",
          complete: false,
          reasons: ["source-unavailable"],
        },
      ]),
    );
  });
  it("persists a retryable task reason without the exception message", async () => {
    const reads: Partial<Record<SessionAgent, () => NativeListing>> = {
      devin: () => {
        throw new BackendTaskError("queue-full", "Synthetic private path");
      },
    };
    const f = fixture(async (agent) => reads[agent]?.() ?? { sessions: [], incomplete: false });
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({
        agent: "devin",
        error_key: "errors.conversations.sourceUnavailable",
        error_detail: '["queue-full"]',
      }),
    );
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "devin",
      complete: false,
      reasons: ["queue-full"],
    });
  });
  it("keeps cached history without a retry prompt when a source requires external repair", async () => {
    const results: Partial<Record<SessionAgent, NativeListing>> = {
      devin: {
        sessions: [],
        incomplete: true,
        sourceFailed: true,
        issues: [{ code: "devin-source-denied", scope: "source" }],
      },
    };
    const f = fixture(async (agent) => results[agent] ?? { sessions: [], incomplete: false });
    f.store.sync("workspace", "devin", [native("devin", "cached")]);
    const previousSuccess = "2026-01-01T12:00:00Z";
    f.sql.run(
      "UPDATE conversation_index_status SET last_success_at=? WHERE workspace_id=? AND agent=?",
      previousSuccess,
      "workspace",
      "devin",
    );
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(f.store.list("workspace")).toContainEqual(
      expect.objectContaining({ agent: "devin", title: "cached" }),
    );
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({
        agent: "devin",
        error_key: null,
        error_detail: '["devin-source-denied"]',
        last_success_at: previousSuccess,
      }),
    );
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "devin",
      complete: false,
      reasons: ["devin-source-denied"],
    });
  });
  it("keeps disabled ACP out of source failures even when eligibility advertises that reason", async () => {
    const disabled = "antigravity-acp-disabled";
    const issue = { code: disabled, scope: "source" } as const;
    const listings: Partial<Record<SessionAgent, NativeListing>> = {
      antigravity: { sessions: [], incomplete: true, issues: [issue] },
    };
    const f = fixture(async (agent) => listings[agent] ?? { sessions: [], incomplete: false });
    f.store.sync("workspace", "antigravity", [native("antigravity", "cached")]);
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
    expect(f.store.list("workspace").map(({ title }) => title)).toContain("cached");
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({ agent: "antigravity", error_key: null, error_detail: null }),
    );

    const failure = REMOTE_ERROR_CODES.antigravityDatabaseSource;
    listings.antigravity!.issues!.push({ code: failure, scope: "source" });
    await f.index.refresh({ workspaceId: "workspace", force: true });
    const source = { workspaceId: "workspace", agent: "antigravity", reasons: [failure] };
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({ agent: "antigravity", error_detail: JSON.stringify([failure]) }),
    );
    expect(
      projectCatalogSourceIssues(
        [{ ...source, reasons: [disabled, failure] }],
        new Set(["workspace"]),
      ),
    ).toEqual([source]);
  });
  it("clears an old Antigravity warning only after complete coverage", async () => {
    const agent = "antigravity";
    const failure = REMOTE_ERROR_CODES.antigravityAcpList;
    const previousSuccess = "2026-01-01T12:00:00Z";
    let listing: NativeListing = {
      sessions: [native(agent, "local")],
      incomplete: true,
      issues: [{ code: "antigravity-acp-disabled", scope: "source" }],
    };
    const f = fixture(async (source) =>
      source === agent ? listing : { sessions: [], incomplete: false },
    );
    f.store.sync("workspace", agent, [native(agent, "cached")]);
    f.store.failure("workspace", agent, JSON.stringify([failure]));
    f.sql.run(
      "UPDATE conversation_index_status SET last_success_at=? WHERE workspace_id=? AND agent=?",
      previousSuccess,
      "workspace",
      agent,
    );
    // The durable binding projector can update its own row independently of native enumeration.
    f.store.sync("workspace", agent, [native(agent, "managed")], false);
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({ agent, last_success_at: previousSuccess }),
    );

    const rows = await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(rows.map(({ title }) => title).sort()).toEqual(["cached", "local", "managed"]);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent,
      complete: false,
      reasons: [failure],
    });

    listing = {
      sessions: [native(agent, "local")],
      retainedSessionIds: [f.store.id(agent, "managed")],
      incomplete: false,
    };
    const recovered = await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(recovered.map(({ title }) => title).sort()).toEqual(["local", "managed"]);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent,
      complete: true,
    });
  });

  it("backs off the failed Antigravity source without blocking other workspaces or forced refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const agent = "antigravity";
    const failure = REMOTE_ERROR_CODES.antigravityAcpList;
    let ready = false;
    const list = vi.fn(async (source: SessionAgent, workspace: string): Promise<NativeListing> =>
      source === agent && workspace === "/fixture/project" && !ready
        ? { sessions: [], incomplete: true, issues: [{ code: failure, scope: "source" }] }
        : { sessions: [], incomplete: false },
    );
    const f = fixture(list);
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    const reads = (agent: SessionAgent, directory = "/fixture/project") =>
      list.mock.calls.filter(([source, workspace]) => source === agent && workspace === directory)
        .length;
    await f.index.refresh({ workspaceId: "workspace" });
    const priorCodexReads = reads("codex");
    f.store.failure("workspace", "codex", JSON.stringify([REMOTE_ERROR_CODES.sourceUnavailable]));
    await f.index.refresh({ workspaceId: "workspace" });
    expect(reads(agent)).toBe(1);
    expect(reads("codex")).toBe(priorCodexReads + 1);
    expect(f.index.incompleteSources(["workspace"])).toEqual([{ workspaceId: "workspace", agent }]);

    await f.index.refresh({ workspaceId: "other" });
    expect(reads(agent, "/fixture/other")).toBe(1);
    expect(f.index.incompleteSources(["other"])).toEqual([]);
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(reads(agent)).toBe(2);

    vi.setSystemTime(Date.now() + 5_000);
    ready = true;
    await f.index.refresh({ workspaceId: "workspace" });
    expect(reads(agent)).toBe(3);
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
  });
  it("backs off a thrown Antigravity listing failure until its deadline or invalidation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const agent = "antigravity";
    let available = false;
    const list = vi.fn(async (source: SessionAgent): Promise<NativeListing> => {
      if (source === agent && !available) throw new Error("fixture listing failure");
      return { sessions: source === agent ? [native(agent, "recovered")] : [], incomplete: false };
    });
    const f = fixture(list);
    const refresh = () => f.index.refresh({ workspaceId: "workspace" });
    const attempts = () => list.mock.calls.filter(([source]) => source === agent).length;
    f.store.sync("workspace", agent, [native(agent, "cached")], false);

    expect((await refresh()).map(({ title }) => title)).toEqual(["cached"]);
    expect(attempts()).toBe(1);
    vi.setSystemTime(Date.now() + 4_999);
    await refresh();
    expect(attempts()).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    await refresh();
    expect(attempts()).toBe(2);
    expect(f.index.incompleteSources(["workspace"])).toEqual([{ workspaceId: "workspace", agent }]);

    available = true;
    await refresh();
    expect(attempts()).toBe(2);
    f.index.invalidate();
    expect((await refresh()).map(({ title }) => title)).toEqual(["recovered"]);
    expect(attempts()).toBe(3);
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
  });
  it("keeps Antigravity coverage, current attempt and failure evidence independent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const agent = antigravityAgent;
    const initialSuccess = "2026-01-01T12:00:00Z";
    const recovery = "2026-01-01T12:00:15Z";
    vi.setSystemTime(Date.parse(initialSuccess));
    const started = Promise.withResolvers<void>();
    const partial = Promise.withResolvers<NativeListing>();
    let read = async (): Promise<NativeListing> => ({
      sessions: [native(agent, "cached")],
      incomplete: false,
    });
    const f = fixture(async (source) =>
      source === agent ? read() : { sessions: [], incomplete: false },
    );
    const workspaceIds = ["workspace"];
    for (const source of SESSION_AGENTS)
      if (source !== agent) f.store.sync("workspace", source, []);
    const scope = { workspaceId: "workspace", agent };
    const projection = () =>
      projectCatalogReadScope(
        {
          complete: f.index.complete(workspaceIds),
          incompleteSources: f.index.incompleteSources(workspaceIds),
          sourceIssues: f.index.catalogSources(workspaceIds),
        },
        workspaceIds,
        true,
      );
    const state = () =>
      f.index.catalogSourceStates(["workspace"]).find((source) => source.agent === agent);
    const scan = () => f.index.refreshSource("workspace", agent);
    const trace = () =>
      localRuntimeRequestResult(
        { method: RUNTIME_METHODS.sessionRequest, operation: "catalog" },
        {
          result: {
            complete: f.index.complete(["workspace"]),
            taskSummarySourceCoverage: {
              indexEnabled: true,
              managedComplete: true,
              sources: f.index.catalogSources(["workspace"]),
              sourceStates: f.index.catalogSourceStates(["workspace"]),
            },
          },
        },
      );
    expect(state()).toMatchObject({
      state: "not-scanned",
      lastSuccessAt: null,
      attempt: null,
      failureReasons: [],
    });
    expect(projection()).toMatchObject({
      complete: false,
      incompleteSources: [scope],
    });
    expect(projection()).not.toHaveProperty("sourceIssues");

    await scan();
    expect(state()).toMatchObject({
      state: "complete",
      lastSuccessAt: initialSuccess,
      attempt: "complete",
      failureReasons: [],
    });
    expect(projection()).toMatchObject({ complete: true, incompleteSources: [] });
    expect(projection()).not.toHaveProperty("sourceIssues");

    read = () => {
      started.resolve();
      return partial.promise;
    };
    const scanning = scan();
    await started.promise;
    try {
      expect(state()).toMatchObject({
        state: "refreshing",
        lastSuccessAt: initialSuccess,
        attempt: "refreshing",
        failureReasons: [],
      });
    } finally {
      partial.resolve({
        sessions: [],
        incomplete: true,
        sourceState: "list-partial",
        issues: [{ code: REMOTE_ERROR_CODES.antigravityAcpList, scope: "source" }],
      });
      await scanning;
    }
    expect(state()).toMatchObject({
      state: "list-partial",
      lastSuccessAt: initialSuccess,
      attempt: "list-partial",
      failureReasons: [REMOTE_ERROR_CODES.antigravityAcpList],
    });
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["cached"]);
    expect(projection()).toMatchObject({
      complete: false,
      incompleteSources: [scope],
      sourceIssues: [{ ...scope, reasons: [REMOTE_ERROR_CODES.antigravityAcpList] }],
    });

    read = async () => {
      throw new BackendTaskError("queue-full");
    };
    await scan();
    expect(state()).toMatchObject({
      lastSuccessAt: initialSuccess,
      attempt: "read-failed",
      failureReasons: [REMOTE_ERROR_CODES.queueFull],
    });
    expect(projection()).toMatchObject({
      complete: false,
      incompleteSources: [scope],
      sourceIssues: [{ ...scope, reasons: [REMOTE_ERROR_CODES.queueFull] }],
    });

    const failedTrace = {
      stage: "runtime-dispatch",
      outcome: "partial",
      reason: REMOTE_ERROR_CODES.queueFull,
    };
    expect(trace()).toEqual(failedTrace);

    f.index.invalidate();
    expect(state()).toMatchObject({
      state: "stale",
      lastSuccessAt: initialSuccess,
      attempt: null,
      failureReasons: [REMOTE_ERROR_CODES.queueFull],
    });

    expect(trace()).toEqual(failedTrace);

    read = async () => {
      throw new Error("fixture source failure");
    };
    await scan();
    expect(trace()).toEqual({ ...failedTrace, reason: REMOTE_ERROR_CODES.sourceUnavailable });

    vi.setSystemTime(Date.parse(recovery));
    read = async () => ({ sessions: [], incomplete: false });
    expect(await scan()).toEqual([]);
    expect(state()).toMatchObject({
      state: "complete",
      lastSuccessAt: recovery,
      attempt: "complete",
      failureReasons: [],
    });
    expect(projection()).toMatchObject({ complete: true, incompleteSources: [] });
    expect(projection()).not.toHaveProperty("sourceIssues");
  });
  it("retains successful coverage without warning and retries only the deferred source", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const agent = antigravityAgent;
    const successAt = "2026-01-01T12:00:00Z";
    vi.setSystemTime(Date.parse(successAt));
    let available = false;
    const list = vi.fn(async (source: SessionAgent): Promise<NativeListing> =>
      source === agent && !available
        ? { sessions: [], incomplete: true, sourceState: "writer-deferred" }
        : { sessions: [native(source, "recovered")], incomplete: false },
    );
    const f = fixture(list);
    const workspaces = ["workspace"];
    const refresh = () => f.index.refresh({ workspaceId: "workspace" });
    for (const source of SESSION_AGENTS)
      f.store.sync("workspace", source, source === agent ? [native(source, "cached")] : []);
    const snapshot = () => ({
      complete: f.index.complete(workspaces),
      incompleteSources: f.index.incompleteSources(workspaces),
      sessions: f.store.list("workspace"),
      sourceIssues: projectCatalogSourceIssues(
        f.index.catalogSources(workspaces),
        new Set(workspaces),
      ),
    });
    const complete = snapshot();
    const stream = new SessionCatalogStream(complete);

    await f.index.refreshSource("workspace", agent);
    const retained = snapshot();
    expect(stream.reconcile(complete, retained, false)).toEqual({ domains: ["catalog"] });
    for (const remote of [false, true]) {
      const wire = projectCatalogForClient(retained, remote, "darwin");
      const visible = projectCatalogReadScope(wire, workspaces, true);
      expect(visible).toMatchObject({
        complete: false,
        sessions: [{ title: "cached" }],
        incompleteSources: [{ workspaceId: "workspace", agent, progressOnly: true }],
      });
      expect(visible).not.toHaveProperty("sourceIssues");
      expect(projectCatalogReadScope(wire, ["elsewhere"], true)).toMatchObject({
        complete: true,
        sessions: [],
        incompleteSources: [],
      });
    }
    const sources = f.index.catalogSources(workspaces);
    const sourceStates = f.index.catalogSourceStates(workspaces);
    const incompleteSources = f.index.incompleteSources(workspaces);
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["cached"]);
    expect(f.store.status("workspace")).toContainEqual(
      expect.objectContaining({
        agent,
        last_success_at: successAt,
        error_key: null,
        error_detail: null,
      }),
    );
    expect(incompleteSources).toEqual([{ workspaceId: "workspace", agent, progressOnly: true }]);
    expect(projectCatalogSourceIssues(sources, new Set(workspaces))).toEqual([]);
    expect(sourceStates).toContainEqual({
      workspaceId: "workspace",
      agent,
      state: "writer-refused",
      attempt: "writer-deferred",
      lastSuccessAt: successAt,
      failureReasons: [],
    });
    expect(
      localRuntimeRequestResult(
        { method: RUNTIME_METHODS.sessionRequest, operation: "catalog" },
        {
          result: {
            complete: false,
            incompleteSources,
            taskSummarySourceCoverage: {
              indexEnabled: true,
              managedComplete: true,
              sources,
              sourceStates,
            },
          },
        },
      ),
    ).toEqual({ stage: "runtime-dispatch", outcome: "completed" });

    vi.setSystemTime(Date.parse(successAt) + 4_999);
    await refresh();
    expect(list).toHaveBeenCalledTimes(1);
    expect(stream.reconcile(retained, snapshot(), false)).toBeUndefined();

    vi.setSystemTime(Date.parse(successAt) + 5_000);
    available = true;
    await refresh();
    expect(list.mock.calls.map(([source]) => source)).toEqual([agent, agent]);
    expect(f.index.incompleteSources(workspaces)).toEqual([]);
    expect(f.store.list("workspace").map(({ title }) => title)).toEqual(["recovered"]);
    expect(stream.reconcile(retained, snapshot(), false)).toEqual({ domains: ["catalog"] });
    expect(f.index.catalogSourceStates(workspaces)).toContainEqual({
      workspaceId: "workspace",
      agent,
      state: "complete",
      attempt: "complete",
      lastSuccessAt: new Date().toISOString().replace(".000Z", "Z"),
      failureReasons: [],
    });
  });
  it.each(["unscanned", "recorded failure"] as const)(
    "does not suppress coverage notices on writer deferral with %s",
    async (prior) => {
      const agent = antigravityAgent;
      const f = fixture(async () => ({
        sessions: [],
        incomplete: true,
        sourceState: "writer-deferred",
      }));
      if (prior === "recorded failure") {
        f.store.sync("workspace", agent, [native(agent, "cached")]);
        f.store.failure(
          "workspace",
          agent,
          JSON.stringify([REMOTE_ERROR_CODES.antigravityAcpList]),
        );
      }
      await f.index.refreshSource("workspace", agent);
      expect(
        f.index.incompleteSources(["workspace"]).find((source) => source.agent === agent),
      ).toEqual({ workspaceId: "workspace", agent });
      expect(
        projectCatalogSourceIssues(f.index.catalogSources(["workspace"]), new Set(["workspace"])),
      ).toEqual(
        prior === "recorded failure"
          ? [{ workspaceId: "workspace", agent, reasons: [REMOTE_ERROR_CODES.antigravityAcpList] }]
          : [],
      );
    },
  );
  it("keeps an optional Antigravity source unscanned instead of claiming complete coverage", async () => {
    const list = vi.fn(async (agent: SessionAgent): Promise<NativeListing> =>
      agent === antigravityAgent
        ? { sessions: [], incomplete: false, sourceState: "not-scanned" }
        : { sessions: [], incomplete: false },
    );
    const f = fixture(list);

    await f.index.refresh({ workspaceId: "workspace" });

    expect(f.index.catalogSourceStates(["workspace"])).toContainEqual(
      expect.objectContaining({
        workspaceId: "workspace",
        agent: "antigravity",
        state: "not-scanned",
      }),
    );
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
  });
  it("projects a previous successful source as stale after the index state is reloaded", () => {
    const f = fixture(async () => ({ sessions: [], incomplete: false }));
    f.store.failure("workspace", "antigravity", JSON.stringify(["antigravity-acp-list"]));
    f.sql.run(
      "UPDATE conversation_index_status SET last_success_at=? WHERE workspace_id=? AND agent=?",
      "2026-01-01T12:00:00Z",
      "workspace",
      "antigravity",
    );

    expect(f.index.catalogSourceStates(["workspace"])).toContainEqual(
      expect.objectContaining({
        workspaceId: "workspace",
        agent: "antigravity",
        state: "stale",
      }),
    );
  });
  it("checks aliases only in the due workspace and source without loading the whole catalog twice", async () => {
    const list = vi.fn(async () => ({
      sessions: [],
      incomplete: true,
      issues: [{ code: "antigravity-acp-list", scope: "source" as const }],
    }));
    const f = fixture(list);
    f.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES ('other','/fixture/other','Other','healthy',?)",
      new Date().toISOString(),
    );
    for (const agent of SESSION_AGENTS) f.store.sync("workspace", agent, [native(agent, agent)]);
    f.store.sync("other", "antigravity", [native("antigravity", "other")]);
    f.store.failure("workspace", "antigravity", '["source-partial"]');
    const rows = vi.spyOn(f.store, "list");
    const result = await f.index.refresh({ workspaceId: "workspace" });
    expect(list).toHaveBeenCalledExactlyOnceWith("antigravity", "/fixture/project", {
      indexedSessionIds: [f.store.id("antigravity", "antigravity")],
    });
    expect(result).toHaveLength(SESSION_AGENTS.length);
    expect(rows).toHaveBeenCalledTimes(1);
    expect(f.index.incompleteSources(["workspace"])).toEqual([
      { workspaceId: "workspace", agent: "antigravity" },
    ]);
  });
  it("records actionable Antigravity reasons separately from unattributed records", async () => {
    const f = fixture(async (agent) =>
      agent === antigravityAgent
        ? {
            sessions: [native(agent, "new")],
            incomplete: true,
            issues: [
              { code: "antigravity-acp-list", scope: "source" as const },
              { code: "antigravity-database-record", scope: "workspace" as const },
              { code: "antigravity-database-record", scope: "workspace" as const },
              { code: "antigravity-summary-record", scope: "unattributed" as const },
            ],
          }
        : { sessions: [], incomplete: false },
    );
    f.store.sync("workspace", "antigravity", [native("antigravity", "cached")]);
    await f.index.refresh({ workspaceId: "workspace", force: true });
    expect(f.store.list("workspace").map((row) => row.title)).toEqual(
      expect.arrayContaining(["cached", "new"]),
    );
    const status = f.store.status("workspace").find((row) => row.agent === "antigravity");
    expect(JSON.parse(status!.error_detail!)).toEqual([
      "antigravity-acp-list",
      "antigravity-database-record",
    ]);
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
      complete: false,
      reasons: ["antigravity-acp-list", "antigravity-database-record"],
    });
  });
  it("reports disabled inventory without starting scans or changing legacy completeness", () => {
    const list = vi.fn(async () => ({ sessions: [], incomplete: false }));
    const f = fixture(list);
    f.disable();
    expect(f.index.incompleteSources(["workspace"])).toEqual([]);
    expect(f.index.catalogSources(["workspace"])).toEqual(
      SESSION_AGENTS.map((agent) => ({
        workspaceId: "workspace",
        agent,
        complete: false,
        reasons: ["index-disabled"],
      })),
    );
    expect(list).not.toHaveBeenCalled();
  });
  it("omits disabled ACP from persisted source failures while preserving real failures", () => {
    const f = fixture(async () => ({ sessions: [], incomplete: false }));
    f.store.sync("workspace", "antigravity", [native("antigravity", "cached")]);
    f.store.failure("workspace", "antigravity", '["antigravity-acp-disabled"]');
    expect(f.index.incompleteSources(["workspace"])).not.toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
    });
    expect(f.store.list("workspace").map((row) => row.title)).toContain("cached");

    f.store.failure(
      "workspace",
      "antigravity",
      '["antigravity-acp-disabled","antigravity-database-record"]',
    );
    expect(f.index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
      complete: false,
      reasons: ["antigravity-database-record"],
    });
  });
  it("logs an unattributed record ID once without failing any refresh", async () => {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const category = "antigravity-acp-workspace-unavailable";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(async (agent) =>
        agent === antigravityAgent
          ? {
              sessions: [],
              incomplete: false,
              issues: [{ code: category, scope: "unattributed" as const, id }],
            }
          : { sessions: [], incomplete: false },
      );
      await f.index.refresh({ workspaceId: "workspace", force: true });
      await f.index.refresh({ workspaceId: "workspace", force: true });
      expect(f.index.complete(["workspace"])).toBe(true);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Skipped conversation records:",
        JSON.stringify([{ category, count: 1, ids: [id] }]),
      );
    } finally {
      warn.mockRestore();
    }
  });
  it.each(["clear", "disable"])(
    "rejects an invalidated %s scan instead of resolving a false empty snapshot",
    async (action) => {
      const waiting = deferred<NativeListing>();
      const list = vi.fn(async () => waiting.promise);
      const f = fixture(list);
      const running = f.index.refresh({ workspaceId: "workspace", force: true });
      const rejected = expect(running).rejects.toThrow("session-index-stale");
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      if (action === "clear") f.index.clear({ workspaceId: "workspace" });
      else f.disable();
      waiting.resolve({ sessions: [native("codex", "late")], incomplete: false });
      await rejected;
      expect(await f.index.read("workspace")).toEqual([]);
    },
  );
});

it("marks a real Claude listing partial when one index is unreadable but another transcript is valid", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-partial-claude-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project"),
    home = path.join(root, "claude"),
    directory = path.join(home, "projects", "project");
  mkdirSync(project);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "sessions-index.json"), "{invalid");
  writeFileSync(
    path.join(directory, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl"),
    JSON.stringify({
      type: "user",
      sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      cwd: project,
      isSidechain: false,
      message: { role: "user", content: "Valid user message" },
    }) + "\n",
  );
  const listing = new ClaudeSessions({ CLAUDE_CONFIG_DIR: home }).list(project);
  expect(listing.sessions).toHaveLength(1);
  expect(listing.incomplete).toBe(true);
});

it("distinguishes an absent Claude installation from an invalid source root", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-source-root-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "claude");
  const provider = new ClaudeSessions({ CLAUDE_CONFIG_DIR: home });
  expect(provider.list(null)).toEqual({ sessions: [], incomplete: false });
  mkdirSync(home);
  writeFileSync(path.join(home, "projects"), "invalid directory");
  expect(() => provider.list(null)).toThrow("Claude projects path is not a directory");
});
