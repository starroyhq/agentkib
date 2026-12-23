import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import {
  REMOTE_ERROR_CODES,
  type ConversationCatalogSourceIssue,
  type IncompleteSessionSource,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_METHODS } from "../electron/generated/runtime-protocol";
import { ConversationHub } from "../electron/main/conversation-hub";
import { approveLegacyBrowser } from "../electron/main/web/legacy-pairing-fixture";
import { parseRemoteCatalog } from "../src/features/remote/remote-payload";
import { WebAccessService } from "../electron/main/web/service";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../packages/backend/src/commands";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import {
  readCatalogCheckoutFacts,
  type CatalogCheckoutRead,
} from "../../../packages/backend/src/git-checkouts";
import {
  listManagedRecords,
  openManagedLedger,
  readManagedCatalogSnapshot,
  readManagedRecord,
  replayManagedCommand,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import {
  managedCatalogAliases,
  managedCatalogProjection,
  projectPairedManagedSessions,
  readManagedCatalog,
  type ManagedCatalogRecord,
} from "../../../packages/backend/src/agents/codex/managed-session-catalog";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import type { RemoteTlsRequestHandler } from "../../../packages/backend/src/remote-tls";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import {
  SessionReaders,
  type NativeListing,
  type SessionAgent,
} from "../../../packages/backend/src/session-readers";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { codexActivityOwner } from "../../../packages/backend/src/sessions/activity-identities";
import {
  readManagedActivity,
  recordManagedActivity,
} from "../../../packages/backend/src/sessions/activity-ledger";
import { BackendStore } from "../../../packages/backend/src/store";
import {
  BackendTaskError,
  runWithTask,
  TaskContext,
} from "../../../packages/backend/src/task-executor";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { assignmentReplyScope } from "../../../packages/backend/src/assignment-reply-scope";
import { ScopeVersions } from "../../../packages/backend/src/scope-versions";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexFollowerBridge } from "../../../packages/backend/src/agents/codex/codex-follower-bridge";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";

const remote = vi.hoisted(() => ({ serve: undefined as RemoteTlsRequestHandler | undefined }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    synthetic: [{ address: "192.168.50.10", family: "IPv4", internal: false }],
  }),
}));
vi.mock("bonjour-service", () => ({
  default: class {
    find() {
      return { on() {}, start() {}, stop() {}, update() {} };
    }
    publish() {
      return { stop() {}, on() {} };
    }
    destroy() {}
  },
}));
vi.mock("../../../packages/backend/src/remote-tls", async (original) => ({
  ...(await original<typeof import("../../../packages/backend/src/remote-tls")>()),
  loadRemoteTlsIdentity: () => ({ id: "synthetic-host" }),
  listenRemoteAgent: async (
    _identity: unknown,
    address: string,
    serve: RemoteTlsRequestHandler,
  ) => {
    remote.serve = serve;
    return { address, async close() {}, disconnectPeer() {} };
  },
}));

type Catalog = {
  catalogVersion?: string;
  complete?: boolean;
  incompleteSources?: IncompleteSessionSource[];
  sourceIssues?: ConversationCatalogSourceIssue[];
  codexRuntimeReason?: "codex-cli-version-too-old" | null;
  sessions: Array<
    ReturnType<BackendStore["sessions"]["list"]>[number] & {
      indexedSessionIds?: string[];
      executionMode?: string;
      continuation?: { status: string; reason?: string };
    }
  >;
  workspaces: Array<{ id: string }>;
};
const cleanups: Array<() => void | Promise<void>> = [];
const coverageExamples = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/runtime-protocol/test/fixtures/catalog-source-coverage.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<
  | "providerDeadline"
  | "providerPartial"
  | "unattributedIncomplete"
  | "mixedAttribution"
  | "unknownCoverageWithProviderFailure"
  | "recovered",
  Pick<Catalog, "complete" | "incompleteSources" | "sourceIssues">
>;
afterEach(async () => {
  vi.restoreAllMocks();
  remote.serve = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(
  symlinkedHome = false,
  readCheckouts?: CatalogCheckoutRead,
  scope = new ScopeVersions(() => {}),
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-managed-catalog-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"),
    workspace = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(workspace);
  const store = new BackendStore(path.join(root, "agentkib.db"), {
    onWorkspaceRegistryChanged: scope.registryChanged,
    onSessionAttributionChanged: scope.attributionChanged,
  });
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Project",
    "healthy",
    "2026-10-06T00:00:00Z",
  );
  const nativeDatabase = new DatabaseSync(path.join(home, "state_1.sqlite"));
  cleanups.push(() => {
    if (nativeDatabase.isOpen) nativeDatabase.close();
  });
  nativeDatabase.exec(
    "CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,thread_source TEXT,forked_from_id TEXT)",
  );
  const commands = new Commands();
  const run = vi.spyOn(commands, "run").mockRejectedValue(new Error("unexpected-native-command"));
  cleanups.push(() => commands.close());
  let configuredHome = home;
  if (symlinkedHome) {
    const aliasParent = path.join(root, "links");
    mkdirSync(aliasParent);
    configuredHome = path.join(aliasParent, "home-alias");
    symlinkSync(home, configuredHome, "junction");
  }
  const environment = {
    CODEX_HOME: configuredHome,
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    HOME: root,
    USERPROFILE: root,
    PATH: "",
  };
  const readers = new SessionReaders(store.sessions, commands, environment, {} as CursorBridge);
  cleanups.push(() => readers.close());
  const index = new SessionIndex(store.sessions, readers, () => true);
  cleanups.push(() => index.close());
  const web = new WebReadRequests(
    store,
    readers,
    root,
    () => index.generation(),
    environment,
    undefined,
    undefined,
    index,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    readCheckouts,
  );
  cleanups.push(() => web.close());
  const owner: ManagedCatalogRecord = {
    id: "private-managed-owner",
    workspace_id: "workspace",
    workspace,
    home,
    native_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    title: "Private owner title",
    created_at: "2026-10-06T00:00:00Z",
    released: false,
    adopted: false,
    archived: false,
    source_session_id: "private-parent",
    snapshot: { revision: 0, private: "private-snapshot" },
  };
  const ledgerPath = path.join(root, "codex-managed", "executions.sqlite");
  function addNative(native: string, source = "exec", fork: string | null = null, cwd = workspace) {
    const file = path.join(home, `${native}.jsonl`);
    writeFileSync(
      file,
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: native,
          cwd,
          source,
          thread_source: "user",
        },
      }) + "\n",
    );
    nativeDatabase
      .prepare(
        "INSERT INTO threads(id,rollout_path,cwd,title,source,thread_source,forked_from_id) VALUES(?,?,?,?,?,?,?)",
      )
      .run(native, file, cwd, `Native ${source}`, source, "user", fork);
    return file;
  }
  function sync(workspaceId = "workspace") {
    store.sessions.sync(
      workspaceId,
      "codex",
      new CodexSessions(environment)
        .list(store.workspacePath(workspaceId))
        .sessions.map(({ session, cwd }) =>
          workspaceId === "workspace" ? session : { ...session, cwd },
        ),
    );
  }
  function saveOwners(records: ManagedCatalogRecord[]) {
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const database = new DatabaseSync(ledgerPath);
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS managed_sessions(id TEXT PRIMARY KEY,record TEXT NOT NULL); BEGIN;",
      );
      const statement = database.prepare(
        "INSERT INTO managed_sessions VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record",
      );
      for (const record of records) statement.run(record.id, JSON.stringify(record));
      database.exec("COMMIT");
    } finally {
      database.close();
    }
  }
  function inactiveOwners(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...owner,
      id: `inactive-${index}`,
      native_id: null,
      released: true,
      adopted: true,
    }));
  }
  async function localCatalog() {
    return (await web.request({ operation: "catalog" })) as Catalog;
  }
  async function pairedCatalog() {
    const result = await projectPairedManagedSessions(
      store,
      readers,
      root,
      store.sessions.list("workspace"),
    );
    return result.sessions;
  }
  async function startRemote() {
    mkdirSync(path.join(root, "remote"));
    writeFileSync(
      path.join(root, "remote", "devices.json"),
      JSON.stringify({
        name: "Synthetic host",
        enabled: false,
        address: null,
        connections: {},
        authorized: {
          "synthetic-peer": {
            id: "synthetic-peer",
            name: "Peer",
            approved_at: 1,
            last_seen: null,
            grant_id: "grant",
          },
        },
      }),
    );
    const agent = new RemoteAgent(root, store, readers, index, undefined, () => scope.stamp());
    cleanups.push(() => agent.close());
    await agent.request({
      operation: "configure",
      enabled: true,
      address: "192.168.50.10:42987",
      name: "Synthetic host",
    });
    return async (ifCatalogVersion?: string | null) =>
      (await remote.serve!(
        "synthetic-peer",
        { op: "catalog", ...(ifCatalogVersion !== undefined && { ifCatalogVersion }) },
        new AbortController().signal,
      )) as Catalog;
  }
  return {
    root,
    home,
    workspace,
    store,
    readers,
    index,
    web,
    owner,
    ledgerPath,
    nativeDatabase,
    addNative,
    sync,
    saveOwners,
    inactiveOwners,
    localCatalog,
    pairedCatalog,
    startRemote,
    run,
  };
}

describe("managed directory ownership", () => {
  it("withdraws an alias when the previously verified rollout changes under the same path", async () => {
    const f = fixture();
    const ref = f.owner.native_id!;
    f.saveOwners([f.owner]);
    const rollout = f.addNative(ref, "vscode");
    f.sync();
    const read = () => f.web.request({ operation: "catalog" });
    await expect(read()).resolves.toMatchObject({
      sessions: [
        expect.objectContaining({
          id: f.owner.id,
          indexedSessionIds: [f.store.sessions.id("codex", ref)],
        }),
      ],
    });
    const prior = readFileSync(rollout, "utf8");
    writeFileSync(rollout, prior.replace(ref, "11111111-2222-4333-8444-555555555555"));
    const updated = (await read()) as Catalog;
    expect(updated.sessions.find(({ id }) => id === f.owner.id)?.indexedSessionIds).toEqual([]);
  });

  it("suppresses a hidden managed alias without requesting its rollout or workspace facts", async () => {
    const f = fixture();
    const nested = path.join(f.workspace, "nested");
    mkdirSync(nested);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "nested",
      nested,
      "Nested",
      "healthy",
      f.owner.created_at,
    );
    const ref = f.owner.native_id!.toUpperCase();
    f.saveOwners([f.owner]);
    f.addNative(ref, "vscode", null, nested);
    f.sync("nested");
    expect(f.store.sessions.get(f.store.sessions.id("codex", ref))).not.toBeNull();

    const native = vi.spyOn(f.readers, "verifiedCodexIndexedIdentities");
    const catalog = await f.web.request({ operation: "catalog" }, undefined, {
      workspaces: new Set(["nested"]),
    });
    expect(catalog).toMatchObject({ sessions: [], workspaces: [{ id: "nested" }] });
    expect(native).not.toHaveBeenCalled();
    expect((await f.localCatalog()).sessions.map(({ id }) => id)).toContain(f.owner.id);
  });

  it("limits scoped index and checkout reads to the selected registered workspace", async () => {
    const checkout = vi.fn(readCatalogCheckoutFacts);
    const f = fixture(false, checkout);
    const other = path.join(f.root, "other-project");
    mkdirSync(other);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "other",
      other,
      "Other",
      "healthy",
      "2026-10-06T00:00:00Z",
    );
    const read = vi.spyOn(f.index, "read");
    await expect(
      f.web.request({ operation: "catalog" }, undefined, {
        workspaces: new Set(["workspace"]),
        agents: new Set(["codex"]),
      }),
    ).resolves.toMatchObject({
      workspaces: [{ id: "workspace" }],
      sessions: [],
      taskSummarySourceCoverage: {
        sources: [{ workspaceId: "workspace", agent: "codex" }],
      },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith("workspace");
    expect(checkout.mock.calls[0]?.[0].workspaces.map(({ id }) => id)).toEqual(["workspace"]);
    expect((await f.localCatalog()).workspaces.map(({ id }) => id).sort()).toEqual([
      "other",
      "workspace",
    ]);
  });

  it.each(["unchanged", "index", "registration"] as const)(
    "lets targeted reads finish during Git checkout projection and verifies %s before publishing",
    async (change) => {
      const started = Promise.withResolvers<Parameters<CatalogCheckoutRead>[0]>();
      const resume = Promise.withResolvers<void>();
      const f = fixture(false, async (input) => {
        started.resolve(input);
        await resume.promise;
        return readCatalogCheckoutFacts(input);
      });
      const catalog = f.localCatalog();
      const result =
        change === "unchanged"
          ? expect(catalog).resolves.toMatchObject({ workspaces: [{ id: "workspace" }] })
          : expect(catalog).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
      try {
        const input = await started.promise;
        expect(input.workspaces).toEqual([
          { id: "workspace", path: f.workspace, repository_group_id: null },
        ]);
        const scoped = await f.web.scopedSessionRead(
          { operation: "catalog-scope", sessionId: "nonexistent-session" },
          { catalogScopes: () => [] },
        );
        expect(scoped).toEqual({ handled: true, session: null });
        if (change === "index") f.index.invalidate();
        if (change === "registration")
          f.store.sql.run(
            "UPDATE workspaces SET canonical_path=? WHERE id=?",
            path.join(f.root, "moved-project"),
            "workspace",
          );
      } finally {
        resume.resolve();
        await result;
      }
    },
  );

  it("rejects managed checkout facts if the index changes during the worker read", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const f = fixture(false, async (input) => {
      started.resolve();
      await resume.promise;
      return readCatalogCheckoutFacts(input);
    });
    const rows = f.web.annotateCatalogWorktrees([{ id: "claude-managed" }]);
    const outcome = expect(rows).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
    try {
      await started.promise;
      f.index.invalidate();
    } finally {
      resume.resolve();
      await outcome;
    }
  });

  it.each(["worker-failed", "deadline-exceeded", "queue-full"] as const)(
    "keeps indexed and managed directory rows readable after Git %s and restores their annotations",
    async (reason) => {
      const read = vi
        .fn<CatalogCheckoutRead>(readCatalogCheckoutFacts)
        .mockRejectedValueOnce(new BackendTaskError(reason))
        .mockRejectedValueOnce(new BackendTaskError(reason));
      const f = fixture(false, read);
      const gitDir = path.join(f.root, "primary", ".git", "worktrees", "project");
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(path.join(f.workspace, ".git"), `gitdir: ${gitDir}\n`);
      writeFileSync(path.join(gitDir, "commondir"), "../..\n");
      writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/checkout-fallback\n");

      const nativeId = "11111111-2222-4333-8444-555555555555";
      f.store.sessions.sync("workspace", "claude-code", [
        {
          agent: "claude-code",
          native_ref: nativeId,
          cwd: f.workspace,
          title: "Indexed conference",
          created_at: f.owner.created_at,
          updated_at: f.owner.created_at,
          message_count: 1,
          git_branch: null,
          archived: false,
          sidechain: false,
          availability: "readable",
          origin: "interactive",
        },
      ]);
      const sessionId = f.store.sessions.id("claude-code", nativeId);
      const managed = {
        id: "claude-managed",
        agent: "claude-code",
        workspace_id: "workspace",
        indexedSessionId: sessionId,
      };

      const catalog = await f.localCatalog();
      expect(catalog.workspaces).toEqual([{ id: "workspace", name: "Project", path: f.workspace }]);
      const indexed = catalog.sessions.find(({ id }) => id === sessionId);
      expect(indexed).toMatchObject({ agent: "claude-code", workspace_id: "workspace" });
      expect(indexed).not.toHaveProperty("worktree");
      await expect(f.web.annotateCatalogWorktrees([managed])).resolves.toEqual([managed]);

      const worktree = { branch: "checkout-fallback", path: f.workspace, status: "present" };
      await expect(f.localCatalog()).resolves.toMatchObject({
        workspaces: [
          { id: "workspace", checkout: { branch: "checkout-fallback", kind: "worktree" } },
        ],
        sessions: [{ id: sessionId, worktree }],
      });
      await expect(f.web.annotateCatalogWorktrees([managed])).resolves.toMatchObject([
        { ...managed, worktree },
      ]);
      expect(read).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["indexed", "managed"] as const)(
    "still checks directory freshness when Git fails while reading the %s rows",
    async (batch) => {
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const f = fixture(false, async () => {
        started.resolve();
        await resume.promise;
        throw new BackendTaskError("worker-failed");
      });
      const catalog =
        batch === "indexed"
          ? f.localCatalog()
          : f.web.annotateCatalogWorktrees([{ id: "claude-managed" }]);
      const outcome = expect(catalog).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
      try {
        await started.promise;
        f.index.invalidate();
      } finally {
        resume.resolve();
        await outcome;
      }
    },
  );

  it("publishes the directory when a Git worker has not stopped by the shared deadline", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = vi.fn<CatalogCheckoutRead>(async (input) => {
      started.resolve();
      await resume.promise;
      return readCatalogCheckoutFacts(input);
    });
    const f = fixture(false, read);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const deadline = Date.now() + 50;
      const catalog = f.web.request({ operation: "catalog" }, deadline);
      await started.promise;
      await vi.advanceTimersByTimeAsync(50);
      await expect(catalog).resolves.toMatchObject({
        workspaces: [{ id: "workspace", name: "Project", path: f.workspace }],
      });
      const managed = { id: "claude-managed" };
      await expect(f.web.annotateCatalogWorktrees([managed], deadline)).resolves.toEqual([managed]);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      resume.resolve();
      vi.useRealTimers();
    }
  });

  it("keeps a stopped backend error visible to directory readers", async () => {
    const f = fixture(false, () => {
      throw new BackendTaskError("backend-closing");
    });
    await expect(f.localCatalog()).rejects.toMatchObject({ reason: "backend-closing" });
    await expect(f.web.annotateCatalogWorktrees([{ id: "claude-managed" }])).rejects.toMatchObject({
      reason: "backend-closing",
    });
  });

  it("propagates the catalog's own timeout while Git is failing", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const f = fixture(false, async () => {
      started.resolve();
      await resume.promise;
      throw new BackendTaskError("queue-full");
    });
    const task = new TaskContext({ id: "catalog", deadlineAt: Date.now() + 30_000 });
    const reason = new BackendTaskError("deadline-exceeded");
    const outcome = expect(runWithTask(task, f.localCatalog)).rejects.toBe(reason);
    try {
      await started.promise;
      task.cancel(reason);
    } finally {
      resume.resolve();
      task.dispose();
      await outcome;
    }
  });

  it("checks one managed identity or an indexed identity without projecting the full catalog", async () => {
    const f = fixture();
    const catalogScopes = vi.fn((): Array<Record<string, unknown>> => []);
    const lookup = (sessionId: string) =>
      f.web.scopedSessionRead({ operation: "catalog-scope", sessionId }, { catalogScopes });
    const list = vi.spyOn(f.store.sessions, "list");
    f.saveOwners([f.owner]);
    expect(await lookup(f.owner.id)).toEqual({
      handled: true,
      session: {
        id: f.owner.id,
        workspace_id: "workspace",
        agent: "codex",
        workspaceRegistered: true,
      },
    });
    expect(catalogScopes).toHaveBeenLastCalledWith(f.owner.id, false);
    f.addNative(f.owner.native_id!, "vscode");
    f.sync();
    expect(await lookup(f.store.sessions.id("codex", f.owner.native_id!))).toEqual({
      handled: true,
      session: null,
    });

    const nativeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sessionId = f.store.sessions.id("claude-code", nativeId);
    f.store.sessions.sync(
      "workspace",
      "claude-code",
      [
        {
          agent: "claude-code",
          native_ref: nativeId,
          title: "Question",
          created_at: f.owner.created_at,
          updated_at: f.owner.created_at,
          message_count: null,
          git_branch: null,
          archived: false,
          sidechain: false,
          availability: "readable",
          origin: "interactive",
        },
      ],
      true,
    );
    expect(await lookup(sessionId)).toEqual({
      handled: true,
      session: {
        id: sessionId,
        workspace_id: "workspace",
        agent: "claude-code",
        workspaceRegistered: true,
      },
    });
    expect(catalogScopes).toHaveBeenLastCalledWith(sessionId, true);
    catalogScopes.mockReturnValueOnce([{ id: "managed", indexedSessionId: sessionId }]);
    expect(await lookup(sessionId)).toEqual({ handled: true, session: null });
    writeFileSync(path.join(f.root, "preferences.json"), '{"session_index_enabled":false}');
    expect(await lookup(sessionId)).toEqual({ handled: true, session: null });
    expect(await lookup(f.owner.id)).toEqual({
      handled: true,
      session: {
        id: f.owner.id,
        workspace_id: "workspace",
        agent: "codex",
        workspaceRegistered: true,
      },
    });
    f.store.sql.run("DELETE FROM workspaces WHERE id='workspace'");
    expect(await lookup(f.owner.id)).toEqual({ handled: true, session: null });
    expect(list).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each([
    { owner: "indexed", grant: "restricted" },
    { owner: "adopted", grant: "restricted" },
    { owner: "adopted", grant: "full" },
    { owner: "released", grant: "restricted" },
    { owner: "collection", grant: "restricted" },
    { owner: "compressed", grant: "restricted" },
  ])("serves authorized $owner Codex ($grant) without catalog", async ({ owner, grant }) => {
    const f = fixture();
    const file = f.addNative(f.owner.native_id!, "vscode");
    appendFileSync(
      file,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Indexed answer" },
      }) + "\n",
    );
    f.sync();
    const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
    expect(f.store.sessions.get(sessionId)?.workspace_id).toBe("workspace");
    if (owner === "collection") {
      const collection = "session-collection:codex:projectless";
      writeFileSync(
        path.join(f.home, ".codex-global-state.json"),
        JSON.stringify({ "projectless-thread-ids": [f.owner.native_id] }),
      );
      f.store.sessions.sync(
        collection,
        "codex",
        (await f.readers.list("codex", collection)).sessions,
      );
      expect(f.store.sessions.get(sessionId)?.workspace_id).toBe(collection);
    }
    if (owner === "compressed") {
      writeFileSync(`${file}.zst`, zstdCompressSync(readFileSync(file)));
      rmSync(file);
    }
    if (owner !== "indexed")
      saveManagedRecord(f.root, {
        ...f.owner,
        id: sessionId,
        cwd: f.workspace,
        adopted: true,
        released: owner === "released",
      });
    const catalogRead = vi
      .spyOn(f.index, "read")
      .mockRejectedValue(new Error("response-too-large"));
    const readLive = async (id: string) =>
      (await f.web.request({ operation: "live", sessionId: id })) as Record<string, unknown>;
    const streamHub = new SessionStreamHub(
      "fixture-boot",
      async (id) => ({ live: await readLive(id), items: [], completeItems: false }),
      () => undefined,
    );
    cleanups.push(() => streamHub.close());
    const conversationHub = new ConversationHub(async (method, params) => {
      if (method === RUNTIME_METHODS.sessionsSubscribe) {
        const { sessionId, afterCursor } = params as { sessionId: string; afterCursor?: string };
        return streamHub.subscribe(sessionId, afterCursor);
      }
      const { subscriptionId } = params as { subscriptionId: string };
      return streamHub.unsubscribe(subscriptionId);
    });
    const service = new WebAccessService({
      dataDir: f.root,
      staticDir: f.root,
      conversationHub,
      supportsCatalogScope: true,
      workspaceRequest: async () => [{ id: "workspace", name: "Project", path: f.workspace }],
      runtimeRequest: async (params) => {
        const input = params as Record<string, unknown>;
        if (input.operation === "catalog-scope")
          return f.web.scopedSessionRead(input, { catalogScopes: () => [] });
        if (input.operation === "catalog") return f.localCatalog();
        return f.web.request(input);
      },
    });
    cleanups.push(() => service.shutdown());
    await service.initialize();
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as { port: number };
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: false,
      allowedWorkspaceIds: ["workspace"],
    });
    const origin = `http://127.0.0.1:${port}`;
    let cookie = "";
    const get = (path: string) =>
      fetch(`${origin}/api/web/v1/${path}`, {
        headers: { "X-AgentKib-Protocol": "2", Cookie: cookie },
        signal: AbortSignal.timeout(3_000),
      });
    const access = await get("access");
    cookie = access.headers.get("set-cookie")!.split(";")[0];
    const { csrfToken } = (await access.json()) as { csrfToken: string };
    if (grant === "full") {
      const { code } = await service.request({ operation: "generate-code" });
      const paired = await fetch(`${origin}/api/web/v1/pair`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "X-CSRF-Token": csrfToken,
          "X-AgentKib-Protocol": "2",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code: code!.value, name: "Full browser" }),
        signal: AbortSignal.timeout(3_000),
      });
      expect(paired.status).toBe(200);
      expect(await paired.json()).toMatchObject({ device: { accessMode: "full" } });
    } else await approveLegacyBrowser(service, cookie);

    const catalog = await get("catalog");
    expect(catalog.ok).toBe(false);
    await catalog.text();
    expect(catalogRead).toHaveBeenCalledOnce();
    catalogRead.mockClear();

    const history = await get(`events?sessionId=${sessionId}`);
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({
      events: [expect.objectContaining({ content: "Indexed answer" })],
    });
    const snapshot = await get(`live?sessionId=${sessionId}`);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({
      sessionId,
      workspaceId: "workspace",
      runtimeBootId: expect.any(String),
    });
    const stream = await get(`stream?protocolVersion=2&sessionId=${sessionId}`);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      let frames = "";
      while (!frames.includes("event: session-ready\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        frames += Buffer.from(chunk.value).toString();
      }
      expect(frames).toContain("event: session-ready\n");
      expect(frames).toContain('"type":"snapshot"');
      expect(frames).toContain(`"sessionId":"${sessionId}"`);
    } finally {
      await reader.cancel();
    }
    expect(catalogRead).not.toHaveBeenCalled();
  });

  it("versions indexed history without parsing events and detects append, replacement and ownership", async () => {
    const f = fixture();
    const file = f.addNative(f.owner.native_id!, "vscode");
    f.sync();
    const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
    const events = vi.spyOn(f.readers, "events");
    const first = await f.web.indexedCodexHistoryVersion(sessionId);
    expect(typeof first).toBe("string");
    expect(await f.web.indexedCodexHistoryVersion(sessionId)).toBe(first);
    appendFileSync(
      file,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Appended" },
      }) + "\n",
    );
    const appended = await f.web.indexedCodexHistoryVersion(sessionId);
    expect(appended).not.toBe(first);
    writeFileSync(`${file}.replacement`, readFileSync(file));
    renameSync(`${file}.replacement`, file);
    expect(await f.web.indexedCodexHistoryVersion(sessionId)).not.toBe(appended);
    expect(events).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    f.saveOwners([f.owner]);
    expect(await f.web.indexedCodexHistoryVersion(sessionId)).toBeNull();
  });

  it.each(["missing metadata", "index generation"])(
    "leaves indexed history uncached when its %s changes during the version probe",
    async (condition) => {
      const f = fixture();
      const file = f.addNative(f.owner.native_id!, "vscode");
      f.sync();
      const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
      expect(await f.web.indexedCodexHistoryVersion(sessionId)).toEqual(expect.any(String));
      const resolve = f.readers.resolve.bind(f.readers);
      vi.spyOn(f.readers, "resolve").mockImplementationOnce(async (id) => {
        const source = await resolve(id);
        if (condition === "missing metadata") renameSync(file, `${file}.moving`);
        else f.index.invalidate();
        return source;
      });

      await expect(f.web.indexedCodexHistoryVersion(sessionId)).resolves.toBeNull();
      if (condition === "missing metadata") renameSync(`${file}.moving`, file);
      await expect(f.web.indexedCodexHistoryVersion(sessionId)).resolves.toEqual(
        expect.any(String),
      );
    },
  );

  it.each(["classification", "disabled", "workspace"])(
    "does not reuse indexed history after its %s changes during validation",
    async (kind) => {
      const f = fixture();
      f.addNative(f.owner.native_id!, "vscode");
      f.sync();
      const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
      const resolve = f.readers.resolve.bind(f.readers);
      vi.spyOn(f.readers, "resolve").mockImplementationOnce(async (id) => {
        const source = await resolve(id);
        if (kind === "disabled")
          writeFileSync(
            path.join(f.root, "preferences.json"),
            JSON.stringify({ session_index_enabled: false }),
          );
        else if (kind === "classification")
          f.store.sql.run(
            "INSERT INTO schema_meta(key,value) VALUES(?,?)",
            `codex_session_classification_stale:${sessionId}`,
            "workspace",
          );
        else f.store.sql.run("DELETE FROM workspaces WHERE id='workspace'");
        return source;
      });
      await expect(f.web.indexedCodexHistoryVersion(sessionId)).rejects.toThrow(
        "session-unavailable",
      );
      expect(await f.web.indexedCodexHistoryVersion(sessionId)).toBeNull();
    },
  );

  it("does not retain pagination cursors for polled indexed history", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "vscode");
    f.sync();
    const read = vi.spyOn(f.readers, "events");
    const input = {
      operation: "events",
      sessionId: f.store.sessions.id("codex", f.owner.native_id!),
      limit: 100,
      retainCursor: false,
    };
    await f.web.indexedCodexEvents(input);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ retainCursor: false }));
    await f.web.indexedCodexEvents({ ...input, retainCursor: undefined });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ retainCursor: true }));
  });

  it("reads one indexed Codex history page without building the workspace catalog", async () => {
    const f = fixture();
    const file = f.addNative(f.owner.native_id!, "vscode");
    appendFileSync(
      file,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Indexed answer" },
      }) + "\n",
    );
    f.sync();
    const list = vi.spyOn(f.store.sessions, "list");
    const input = {
      operation: "events",
      sessionId: f.store.sessions.id("codex", f.owner.native_id!),
    };
    await expect(f.web.indexedCodexEvents(input)).resolves.toMatchObject({
      handled: true,
      page: { events: [expect.objectContaining({ content: "Indexed answer" })] },
    });
    expect(list).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();

    f.saveOwners([f.owner]);
    expect((await f.localCatalog()).sessions.map((item) => item.id)).toEqual([f.owner.id]);
    await expect(f.web.indexedCodexEvents(input)).resolves.toEqual({ handled: false });
  });

  it.each(["classification", "disabled", "workspace"])(
    "does not serve a page after its %s changes",
    async (kind) => {
      const f = fixture();
      f.addNative(f.owner.native_id!, "vscode");
      f.sync();
      const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
      const read = vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
        if (kind === "disabled")
          writeFileSync(
            path.join(f.root, "preferences.json"),
            JSON.stringify({ session_index_enabled: false }),
          );
        else if (kind === "classification")
          f.store.sql.run(
            "INSERT INTO schema_meta(key,value) VALUES(?,?)",
            `codex_session_classification_stale:${sessionId}`,
            "workspace",
          );
        else f.store.sql.run("DELETE FROM workspaces WHERE id='workspace'");
        return { events: [], next_cursor: null, warnings: [] };
      });
      const input = { operation: "events", sessionId };
      await expect(f.web.indexedCodexEvents(input)).rejects.toThrow("session-unavailable");
      await expect(f.web.indexedCodexEvents(input)).resolves.toEqual({ handled: false });
      expect(read).toHaveBeenCalledOnce();
    },
  );

  it.each(
    (["projectless", "unclassified"] as const).flatMap((collection) =>
      [true, false].map((persisted) => [collection, persisted] as const),
    ),
  )(
    "proves native %s collection aliases after restart without using titles (cwd persisted: %s)",
    async (collection, persisted) => {
      const f = fixture();
      const cwd =
        collection === "unclassified"
          ? path.join(f.root, "Documents", "Codex", "project")
          : f.workspace;
      mkdirSync(cwd, { recursive: true });
      if (collection === "unclassified")
        f.store.sql.run("UPDATE workspaces SET canonical_path=? WHERE id='workspace'", f.root);
      const file = f.addNative(f.owner.native_id!);
      const header = JSON.parse(readFileSync(file, "utf8"));
      header.payload.cwd = cwd;
      writeFileSync(file, JSON.stringify(header) + "\n");
      f.nativeDatabase.prepare("UPDATE threads SET cwd=? WHERE id=?").run(cwd, f.owner.native_id!);
      if (collection === "projectless")
        writeFileSync(
          path.join(f.home, ".codex-global-state.json"),
          JSON.stringify({ "projectless-thread-ids": [f.owner.native_id!] }),
        );
      const workspaceId = `session-collection:codex:${collection}`;
      f.store.sessions.sync(
        workspaceId,
        "codex",
        (await f.readers.list("codex", workspaceId)).sessions,
      );
      f.saveOwners([
        {
          ...f.owner,
          workspace: collection === "unclassified" ? f.root : f.workspace,
          ...(persisted ? { cwd } : {}),
          title: "Different display title",
        },
      ]);
      expect(
        (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
          ?.indexedSessionIds,
      ).toEqual([f.store.sessions.id("codex", f.owner.native_id!)]);
      expect(f.run).not.toHaveBeenCalled();
    },
  );

  it("uses verified native activity time without inventing activity when a catalog is read", async () => {
    const f = fixture();
    f.nativeDatabase.exec("ALTER TABLE threads ADD COLUMN updated_at_ms INTEGER");
    f.addNative(f.owner.native_id!);
    const timestamp = Date.parse("2026-10-20T00:00:00Z");
    f.nativeDatabase.prepare("UPDATE threads SET updated_at_ms=?").run(timestamp);
    f.sync();
    f.saveOwners([f.owner]);
    const rowTime = async () =>
      (await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at;
    expect(await rowTime()).toBe(f.owner.created_at);
    f.nativeDatabase.exec("ALTER TABLE threads ADD COLUMN recency_at_ms INTEGER");
    f.nativeDatabase.prepare("UPDATE threads SET recency_at_ms=?").run(timestamp);
    expect((await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at).toBe(
      "2026-10-20T00:00:00Z",
    );
    f.nativeDatabase.prepare("UPDATE threads SET updated_at_ms=?").run(timestamp + 60_000);
    expect(await rowTime()).toBe("2026-10-20T00:00:00Z");
    f.nativeDatabase.prepare("UPDATE threads SET recency_at_ms=?").run(timestamp + 60_000);
    expect((await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at).toBe(
      "2026-10-20T00:01:00Z",
    );
    expect((await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at).toBe(
      "2026-10-20T00:01:00Z",
    );
    const file = path.join(f.home, `${f.owner.native_id!}.jsonl`);
    const header = JSON.parse(readFileSync(file, "utf8"));
    header.payload.id = "11111111-2222-4333-8444-555555555555";
    writeFileSync(file, JSON.stringify(header) + "\n");
    expect((await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at).toBe(
      f.owner.created_at,
    );
  });

  it("keeps published activity in both catalogs when the wall clock moves backwards", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!);
    f.sync();
    f.saveOwners([f.owner]);
    const salt = String(
      f.store.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")!.value,
    );
    const at = "2026-10-20T00:02:00Z";
    const observed = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at) + 100);
    const owner = codexActivityOwner(f.owner)!;
    expect(
      recordManagedActivity(
        f.root,
        salt,
        owner,
        {
          event: { kind: "completed", turnId: "turn-first" },
          clock: { atMs: Date.parse(at), precisionMs: 1, source: "native" },
        },
        () => true,
      ),
    ).toBe(true);

    const catalogTimes = async () => [
      (await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at,
      (await f.pairedCatalog())[0]?.updated_at,
    ];
    expect(await catalogTimes()).toEqual([at, at]);
    observed.mockReturnValue(Date.parse(at) - 100);
    expect(await catalogTimes()).toEqual([at, at]);

    observed.mockReturnValue(Date.parse(at) + 100);
    expect(await catalogTimes()).toEqual([at, at]);
  });

  it("keeps managed activity across rescans and separates an older host's release lifetime", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!);
    f.sync();
    f.saveOwners([f.owner]);
    const db = openManagedLedger(f.root, true)!;
    try {
      const salt = String(
        f.store.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")!.value,
      );
      const owner = codexActivityOwner(f.owner)!;
      const at = "2026-10-20T00:02:00Z";
      const accepted = {
        event: { kind: "completed", turnId: "turn-first" },
        clock: { atMs: Date.parse(at), precisionMs: 1, source: "native" },
      } as const;
      expect(recordManagedActivity(f.root, salt, owner, accepted, () => true)).toBe(true);
      const localTime = async () =>
        (await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.updated_at;
      const pairedTime = async () => (await f.pairedCatalog())[0]?.updated_at;
      expect(await localTime()).toBe(at);
      f.sync();
      expect(await pairedTime()).toBe(at);
      f.saveOwners([{ ...f.owner, released: true, adopted: true }]);
      db.prepare(
        "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,evidence,result) VALUES(?,?,?,'resolved',?,?)",
      ).run(
        "release-from-older-host",
        f.owner.id,
        "fixture-release",
        JSON.stringify({ operation: "release" }),
        JSON.stringify({ accepted: true, released: true }),
      );
      f.saveOwners([{ ...f.owner, adopted: true }]);
      expect(await localTime()).toBe(f.owner.created_at);
      expect(await pairedTime()).toBe(f.owner.created_at);
      const rebound = codexActivityOwner(f.owner, "release-from-older-host")!;
      expect(recordManagedActivity(f.root, salt, rebound, accepted, () => true)).toBe(true);
      saveManagedRecord(f.root, { ...f.owner, released: true, adopted: true });
      expect(readManagedActivity(f.root, salt, [rebound])).toEqual([undefined]);
    } finally {
      db.close();
    }
  });

  it("batches managed aliases while preserving workspace and collection scopes", async () => {
    const f = fixture();
    const nested = path.join(f.workspace, "nested");
    const executionDirectory = path.join(nested, "subdirectory");
    mkdirSync(executionDirectory, { recursive: true });
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "nested",
      nested,
      "Nested",
      "healthy",
      f.owner.created_at,
    );
    const child = {
      ...f.owner,
      id: "nested-owner",
      workspace_id: "nested",
      workspace: nested,
      native_id: "11111111-2222-4333-8444-555555555555",
    };
    const wrongScope = {
      ...child,
      id: "wrong-scope",
      native_id: "22222222-3333-4444-8555-666666666666",
    };
    const rootRef = f.owner.native_id!;
    const file = f.addNative(rootRef);
    f.addNative(child.native_id, "exec", null, executionDirectory);
    f.addNative(wrongScope.native_id);
    f.addNative("33333333-4444-4555-8666-777777777777");
    writeFileSync(
      path.join(f.home, ".codex-global-state.json"),
      JSON.stringify({ "projectless-thread-ids": [rootRef] }),
    );
    const timestamp = Date.parse("2026-10-20T00:00:00Z");
    f.nativeDatabase.exec(
      "ALTER TABLE threads ADD COLUMN project_id TEXT; ALTER TABLE threads ADD COLUMN recency_at_ms INTEGER",
    );
    f.nativeDatabase
      .prepare("UPDATE threads SET project_id=?, recency_at_ms=? WHERE id=?")
      .run("assigned", timestamp, rootRef);
    // A later database still classifies this raw ID as projectless. Both scopes
    // must retain the row so the projection can use the latest verified activity.
    const legacy = new DatabaseSync(path.join(f.home, "state_2.sqlite"));
    try {
      legacy.exec(
        "CREATE TABLE threads(id TEXT, rollout_path TEXT, cwd TEXT, source TEXT, recency_at_ms INTEGER)",
      );
      legacy
        .prepare("INSERT INTO threads VALUES(?,?,?,?,?)")
        .run(rootRef, file, f.workspace, "exec", timestamp - 60_000);
    } finally {
      legacy.close();
    }
    f.sync();

    const findCandidates = f.readers.managedCodexCandidates.bind(f.readers);
    const lookedUp: string[] = [];
    const lookup = vi
      .spyOn(f.readers, "managedCodexCandidates")
      .mockImplementation((refs, ...options) => {
        lookedUp.push(...refs);
        return findCandidates(lookedUp, ...options);
      });
    const verify = vi.spyOn(f.readers, "verifiedCodexIndexedIdentities");
    const { aliases, nativeByOwner } = await managedCatalogProjection(f.store, f.readers, {
      complete: true,
      records: [f.owner, child, wrongScope],
    });
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookedUp).toEqual([rootRef, child.native_id, wrongScope.native_id]);
    expect(verify).toHaveBeenCalledExactlyOnceWith(new Set([rootRef, child.native_id]), f.home);
    expect([...aliases]).toEqual([
      [f.owner.id, new Set([f.store.sessions.id("codex", rootRef)])],
      [child.id, new Set([f.store.sessions.id("codex", child.native_id)])],
    ]);
    expect(nativeByOwner.get(f.owner.id)?.updated_at).toBe("2026-10-20T00:00:00Z");
    expect(nativeByOwner.get(child.id)?.cwd).toBe(executionDirectory);
  });

  it("uses the resolved Codex home for relative rollout identity proofs", async () => {
    const f = fixture(true);
    const ref = f.owner.native_id!;
    const rollout = f.addNative(ref);
    const name = path.basename(rollout);
    renameSync(rollout, path.join(f.root, name));
    f.nativeDatabase
      .prepare("UPDATE threads SET rollout_path=? WHERE id=?")
      .run(path.join("..", name), ref);
    f.sync();
    f.saveOwners([f.owner]);
    const catalog = readManagedCatalog(f.root);
    expect(await managedCatalogAliases(f.store, f.readers, catalog)).toEqual(
      new Map([[f.owner.id, new Set([f.store.sessions.id("codex", ref)])]]),
    );
  });

  it("shares one version probe across catalog rows and refreshes a known older version", async () => {
    const f = fixture();
    const check = vi
      .spyOn(CodexRuntimePreflight.prototype, "check")
      .mockResolvedValue({ reason: "codex-cli-version-too-old" });
    f.addNative(f.owner.native_id!, "cli");
    f.addNative("11111111-2222-4333-8444-555555555555", "cli");
    f.sync();
    const first = await f.localCatalog();
    expect(check).toHaveBeenCalledOnce();
    expect(first.codexRuntimeReason).toBeNull();
    const catalog = await f.localCatalog();
    expect(catalog.codexRuntimeReason).toBe("codex-cli-version-too-old");
    expect(
      catalog.sessions.every(
        (row) =>
          row.continuation?.status === "unsupported" &&
          row.continuation.reason === "codex-cli-version-too-old",
      ),
    ).toBe(true);
    check.mockResolvedValue({ reason: null });
    await f.localCatalog();
    expect(
      (await f.localCatalog()).sessions.every(
        (row) => row.continuation?.reason !== "codex-cli-version-too-old",
      ),
    ).toBe(true);
  });

  it("returns persisted sessions while the CLI version probe is still pending", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "cli");
    f.sync();
    let finish!: (value: { reason: string | null }) => void;
    const check = vi.spyOn(CodexRuntimePreflight.prototype, "check").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = await f.localCatalog();
    expect(first.sessions).toHaveLength(1);
    expect(first.codexRuntimeReason).toBeNull();
    expect(check).toHaveBeenCalledOnce();
    expect((await f.localCatalog()).sessions).toHaveLength(1);
    expect(check).toHaveBeenCalledOnce();
    finish({ reason: "codex-cli-version-too-old" });
    await Promise.resolve();
    expect((await f.localCatalog()).codexRuntimeReason).toBe("codex-cli-version-too-old");
  });

  it("rejects an invalidated catalog instead of returning a successful empty disabled catalog", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "cli");
    f.sync();
    f.saveOwners([f.owner]);
    const list = f.readers.managedCodexCandidates.bind(f.readers);
    vi.spyOn(f.readers, "managedCodexCandidates").mockImplementationOnce((...args) => {
      const result = list(...args);
      f.index.invalidate();
      return result;
    });
    await expect(f.localCatalog()).rejects.toThrow("catalog-stale");
    expect((await f.localCatalog()).sessions.some((row) => row.id === f.owner.id)).toBe(true);
    writeFileSync(
      path.join(f.root, "preferences.json"),
      JSON.stringify({ session_index_enabled: false }),
    );
    f.saveOwners([{ ...f.owner, released: true, adopted: true }]);
    expect(await f.localCatalog()).toMatchObject({
      sessions: [],
      workspaces: [],
      indexEnabled: false,
    });
  });

  it("projects only a global old-version reason for raw native collections without exposing their sessions", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "cli");
    writeFileSync(
      path.join(f.home, ".codex-global-state.json"),
      JSON.stringify({ "projectless-thread-ids": [f.owner.native_id!] }),
    );
    const collection = "session-collection:codex:projectless";
    f.store.sessions.sync(
      collection,
      "codex",
      (await f.readers.list("codex", collection)).sessions,
    );
    const check = vi
      .spyOn(CodexRuntimePreflight.prototype, "check")
      .mockResolvedValue({ reason: "codex-cli-version-too-old" });
    expect(await f.localCatalog()).toMatchObject({ sessions: [], codexRuntimeReason: null });
    expect(check).toHaveBeenCalledOnce();
    expect(await f.localCatalog()).toMatchObject({
      sessions: [],
      codexRuntimeReason: "codex-cli-version-too-old",
    });
    check.mockResolvedValue({ reason: "codex-cli-version-unavailable" });
    await f.localCatalog();
    expect(await f.localCatalog()).toMatchObject({ sessions: [], codexRuntimeReason: null });
  });

  it.each([false, true])(
    "refreshes inactive managed native history without a server (compressed: %s)",
    async (compressed) => {
      const f = fixture();
      const file = f.addNative(f.owner.native_id!);
      appendFileSync(
        file,
        Array.from({ length: 4 }, (_, index) =>
          JSON.stringify({
            type: "event_msg",
            timestamp: `2026-10-20T00:00:0${index}Z`,
            payload: { type: "agent_message", message: `Terminal answer ${index}` },
          }),
        ).join("\n") + "\n",
      );
      const nativeContent = readFileSync(file);
      if (compressed) {
        writeFileSync(`${file}.zst`, zstdCompressSync(nativeContent));
        rmSync(file);
      }
      f.saveOwners([f.owner]);
      const start = vi.spyOn(CodexAppServerSession, "start");
      const follower = vi.spyOn(CodexFollowerBridge, "connect");
      const page = await f.web.request({ operation: "events", sessionId: f.owner.id, limit: 2 });
      expect(page.events).toEqual(
        expect.arrayContaining([expect.objectContaining({ content: "Terminal answer 3" })]),
      );
      expect(page.next_cursor).toBeTruthy();
      expect(
        (
          await f.web.request({
            operation: "events",
            sessionId: f.owner.id,
            limit: 2,
            cursor: page.next_cursor,
          })
        ).events,
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ content: "Terminal answer 0" })]),
      );
      const addition =
        JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_message", message: "Newest terminal answer" },
        }) + "\n";
      if (compressed)
        writeFileSync(
          `${file}.zst`,
          zstdCompressSync(Buffer.concat([nativeContent, Buffer.from(addition)])),
        );
      else appendFileSync(file, addition);
      expect(
        (await f.web.request({ operation: "events", sessionId: f.owner.id, limit: 2 })).events,
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ content: "Newest terminal answer" })]),
      );
      await expect(
        f.web.request({ operation: "events", sessionId: f.owner.id, limit: 2, cursor: "42" }),
      ).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
      expect(start).not.toHaveBeenCalled();
      expect(follower).not.toHaveBeenCalled();
      expect(f.run).not.toHaveBeenCalled();
    },
  );

  it.each(["identity", "home", "cwd", "missing-directory"])(
    "does not read inactive native contents when %s is not verified",
    async (kind) => {
      const f = fixture();
      const file = f.addNative(f.owner.native_id!);
      const record = { ...f.owner, cwd: f.workspace };
      if (kind === "home") record.home = f.workspace;
      else {
        const header = JSON.parse(readFileSync(file, "utf8"));
        if (kind === "identity") header.payload.id = "11111111-2222-4333-8444-555555555555";
        else header.payload.cwd = kind === "cwd" ? f.home : path.join(f.workspace, "removed");
        writeFileSync(file, JSON.stringify(header) + "\n");
      }
      f.saveOwners([record]);
      const read = vi.spyOn(f.readers, "eventsForNative");
      await expect(
        f.web.request({ operation: "events", sessionId: f.owner.id, limit: 2 }),
      ).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
      expect(f.run).not.toHaveBeenCalled();
    },
  );
  it("matches a verified execution subdirectory while preserving its registered workspace owner", async () => {
    const f = fixture();
    const cwd = path.join(f.workspace, "subproject");
    mkdirSync(cwd);
    const file = f.addNative(f.owner.native_id!);
    const header = JSON.parse(readFileSync(file, "utf8"));
    header.payload.cwd = cwd;
    writeFileSync(file, JSON.stringify(header) + "\n");
    f.nativeDatabase.prepare("UPDATE threads SET cwd=? WHERE id=?").run(cwd, f.owner.native_id!);
    f.sync();
    f.saveOwners([{ ...f.owner, cwd }]);
    expect(
      (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
        ?.indexedSessionIds,
    ).toHaveLength(1);
    expect((await f.pairedCatalog())[0].origin).toBe("interactive");
    expect(f.run).not.toHaveBeenCalled();
  });

  it("does not assign a persisted usage generation to the current backend without an observer", async () => {
    const f = fixture();
    f.saveOwners([
      {
        ...f.owner,
        snapshot: {
          ...f.owner.snapshot,
          runtimeBootId: "previous-backend",
          usage: {
            available: true,
            state: "ready",
            usedTokens: 80,
            contextWindow: 100,
            reportGeneration: Number.MAX_SAFE_INTEGER,
            reportId: 500,
          },
        },
      },
    ]);
    const live = (await f.web.request({ operation: "live", sessionId: f.owner.id })) as {
      runtimeBootId: string;
      usage: unknown;
    };
    expect(live.runtimeBootId).not.toBe("previous-backend");
    expect(live.usage).toMatchObject({ state: "stale", usedTokens: 80, reportId: 500 });
    expect(live.usage).not.toHaveProperty("reportGeneration");
    expect(f.run).not.toHaveBeenCalled();
  });

  it("retains verified managed/native aliases, ordinary forks and unknown sources without granting paired controls", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!);
    f.addNative(f.owner.native_id!.toUpperCase());
    const fork = "11111111-2222-4333-8444-555555555555";
    f.addNative(fork, "cli", f.owner.native_id!);
    f.addNative("22222222-3333-4444-8555-666666666666", "subagent");
    f.addNative("33333333-4444-4555-8666-777777777777", "mcp");
    f.addNative("44444444-5555-4666-8777-888888888888");
    f.sync();
    f.saveOwners([f.owner]);
    const local = await f.localCatalog();
    const managed = local.sessions.find((record) => record.id === f.owner.id)!;
    expect(managed.origin).toBe("interactive");
    expect(managed.indexedSessionIds).toHaveLength(2);
    expect(
      local.sessions.filter((record) => managed.indexedSessionIds!.includes(record.id)),
    ).toEqual([]);
    const paired = await f.pairedCatalog();
    const aliases = new Set(managed.indexedSessionIds);
    expect(paired.filter((record) => aliases.has(record.id))).toHaveLength(1);
    const pairedRow = paired.find((record) => aliases.has(record.id));
    expect(pairedRow?.origin).toBe("interactive");
    expect(pairedRow?.indexedSessionIds).toEqual([...aliases].filter((id) => id !== pairedRow?.id));
    expect(
      paired.find((record) => record.id === f.store.sessions.id("codex", fork))
        ?.forked_from_session_id,
    ).toBe(f.store.sessions.id("codex", f.owner.native_id!));
    expect(paired.filter((record) => record.origin === "execution")).toHaveLength(1);
    expect(paired.filter((record) => record.origin === "auxiliary")).toHaveLength(1);
    const encoded = JSON.stringify(paired);
    for (const privateField of [
      f.owner.id,
      f.owner.title,
      "private-parent",
      "private-snapshot",
      "executionMode",
    ])
      expect(encoded).not.toContain(privateField);
    expect(
      f.store.sessions
        .list("workspace")
        .filter((record) => aliases.has(record.id))
        .every((record) => record.origin === "execution"),
    ).toBe(true);
    expect(f.run).not.toHaveBeenCalled();
  });

  it("classifies a verified native alias without treating conflicting ledger candidates as proof", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "vscode");
    f.sync();
    f.saveOwners([f.owner]);
    const indexed = f.store.sessions.id("codex", f.owner.native_id!);
    const claude = { catalogScopes: () => [] };
    expect(await f.web.catalogScope(indexed, claude)).toEqual({ handled: true, session: null });
    expect(await f.web.catalogScope(indexed, claude, false, true)).toEqual({
      handled: true,
      session: null,
      refusal: "alias",
    });

    f.saveOwners([{ ...f.owner, id: "other-managed-owner" }]);
    expect(await f.web.catalogScope(indexed, claude, false, true)).toEqual({
      handled: true,
      session: null,
    });
  });

  it("checks only the requested Codex identity for peer history and rejects ambiguous aliases", async () => {
    const f = fixture();
    const native = f.owner.native_id!;
    const aliases = [native, native.slice(0, 4).toUpperCase() + native.slice(4)];
    const files = aliases.map((id) => f.addNative(id));
    for (const file of files) {
      appendFileSync(
        file,
        JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_message", message: "Indexed answer" },
        }) + "\n",
      );
    }
    const other = path.join(f.root, "other");
    mkdirSync(other);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "other",
      other,
      "Other",
      "healthy",
      f.owner.created_at,
    );
    const otherOwner = {
      ...f.owner,
      id: "other-managed",
      workspace_id: "other",
      workspace: other,
      native_id: "11111111-2222-4333-8444-555555555555",
    };
    f.addNative(otherOwner.native_id, "exec", null, other);
    f.sync();
    f.sync("other");
    f.saveOwners([f.owner, otherOwner]);
    const ids = aliases.map((id) => f.store.sessions.id("codex", id));
    const displayed = (await f.pairedCatalog()).filter(({ id }) => ids.includes(id));
    expect(displayed).toHaveLength(1);
    const [visible] = displayed;
    const hidden = ids.find((id) => id !== visible.id)!;

    const peerCatalog = await f.startRemote();
    const reply = await peerCatalog();
    expect(JSON.stringify(reply)).not.toContain(f.owner.id);
    expect(parseRemoteCatalog(reply).sessions.find(({ id }) => id === visible.id)).toMatchObject({
      indexedSessionIds: [hidden],
    });
    const readIndex = vi.spyOn(f.index, "read");
    const listIndex = vi.spyOn(f.store.sessions, "list");
    const readEvents = vi.spyOn(f.readers, "events");
    const nativeProbes: string[] = [];
    const readCandidates = f.readers.managedCodexCandidates.bind(f.readers);
    vi.spyOn(f.readers, "managedCodexCandidates").mockImplementation((refs, matchesScope) => {
      const requested = [...refs];
      nativeProbes.push(...requested);
      return readCandidates(requested, matchesScope);
    });
    const history = (sessionId: string) =>
      remote.serve!(
        "synthetic-peer",
        { op: "events", session_id: sessionId, cursor: null, limit: 20 },
        new AbortController().signal,
      );

    await expect(history(visible.id)).resolves.toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ content: "Indexed answer" })]),
    });
    await expect(history(hidden)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    f.saveOwners([{ ...otherOwner, native_id: native.toUpperCase() }]);
    await expect(history(visible.id)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    expect(readEvents).toHaveBeenCalledOnce();
    expect(readIndex).not.toHaveBeenCalled();
    expect(listIndex).not.toHaveBeenCalled();
    expect(new Set(nativeProbes.map((id) => id.toLowerCase()))).toEqual(new Set([native]));
  });

  it.each(["registered", "unregistered"])(
    "rejects global ownership conflicts including a %s workspace",
    async (where) => {
      const f = fixture();
      f.addNative(f.owner.native_id!);
      f.sync();
      const other = path.join(f.root, "other");
      mkdirSync(other);
      if (where === "registered")
        f.store.sql.run(
          "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
          "other",
          other,
          "Other",
          "healthy",
          f.owner.created_at,
        );
      f.saveOwners([
        f.owner,
        {
          ...f.owner,
          id: "conflict",
          workspace_id: "other",
          workspace: other,
          native_id: f.owner.native_id!.toUpperCase(),
        },
      ]);
      const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
      expect(f.store.sessions.get(sessionId)?.workspace_id).toBe("workspace");
      const lookup = () =>
        f.web.scopedSessionRead(
          { operation: "catalog-scope", sessionId },
          { catalogScopes: () => [] },
        );
      expect(await lookup()).toEqual({ handled: true, session: null });
      expect(
        (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
          ?.indexedSessionIds,
      ).toEqual([]);
      expect((await f.pairedCatalog())[0].origin).toBe("execution");

      f.saveOwners([
        { ...f.owner, adopted: true, released: true },
        { ...f.owner, id: sessionId, adopted: true },
      ]);
      expect(await lookup()).toEqual({ handled: true, session: null });
    },
  );

  it("rejects conflicting workspaces for indexed and adopted Codex rows with the same ID", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "vscode");
    f.sync();
    const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
    const other = path.join(f.root, "other");
    mkdirSync(other);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "other",
      other,
      "Other",
      "healthy",
      f.owner.created_at,
    );
    f.saveOwners([
      { ...f.owner, id: sessionId, workspace_id: "other", workspace: other, adopted: true },
    ]);
    expect(f.store.sessions.get(sessionId)?.workspace_id).toBe("workspace");
    expect(
      await f.web.scopedSessionRead(
        { operation: "catalog-scope", sessionId },
        { catalogScopes: () => [] },
      ),
    ).toEqual({ handled: true, session: null });
  });

  it.each(["same", "other"] as const)(
    "versions the first native index entry only if it changes the managed scope (%s workspace)",
    async (placement) => {
      const notify = vi.fn();
      const scope = new ScopeVersions(notify);
      const f = fixture(false, undefined, scope);
      const other = path.join(f.root, "other");
      mkdirSync(other);
      f.store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "other",
        other,
        "Other",
        "healthy",
        f.owner.created_at,
      );
      const sessionId = f.store.sessions.id("codex", f.owner.native_id!);
      f.saveOwners([{ ...f.owner, id: sessionId, adopted: true }]);
      const lookup = () => f.web.catalogScope(sessionId, { catalogScopes: () => [] });
      const before = scope.version(f.store.workspaces, f.root);
      expect(f.store.sessions.get(sessionId)).toBeNull();
      expect(await lookup()).toEqual({
        handled: true,
        session: {
          id: sessionId,
          workspace_id: "workspace",
          agent: "codex",
          workspaceRegistered: true,
        },
      });
      const same = placement === "same";
      f.addNative(f.owner.native_id!, "vscode", null, same ? f.workspace : other);
      notify.mockImplementation(() => expect(f.store.sql.database.isTransaction).toBe(false));
      f.sync(same ? "workspace" : "other");
      expect(await lookup()).toEqual({
        handled: true,
        session: same
          ? { id: sessionId, workspace_id: "workspace", agent: "codex", workspaceRegistered: true }
          : null,
      });
      const { digest, ...stamp } = before;
      const after = { ...stamp, attribution: before.attribution + Number(!same) };
      expect(scope.version(f.store.workspaces, f.root)).toEqual({ ...after, digest });
      expect(notify.mock.calls).toEqual(same ? [] : [["scope.changed", after]]);
      f.addNative(
        "11111111-2222-4333-8444-555555555555",
        "vscode",
        null,
        same ? f.workspace : other,
      );
      f.sync(same ? "workspace" : "other");
      expect(scope.version(f.store.workspaces, f.root)).toEqual({ ...after, digest });
      expect(notify).toHaveBeenCalledTimes(same ? 0 : 1);
    },
  );

  it("versions a first indexed alias that invalidates an existing managed assignment scope", () => {
    const notify = vi.fn();
    const scope = new ScopeVersions(notify);
    const f = fixture(false, undefined, scope);
    const nested = path.join(f.workspace, "nested");
    mkdirSync(nested);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "nested",
      nested,
      "Nested",
      "healthy",
      f.owner.created_at,
    );
    const alias = f.store.sessions.id("codex", f.owner.native_id!);
    f.saveOwners([f.owner]);
    f.addNative(f.owner.native_id!.toUpperCase(), "vscode", null, nested);
    const nativeAlias = f.store.sessions.id("codex", f.owner.native_id!.toUpperCase());
    const lookup = () =>
      assignmentReplyScope(
        { operation: "assignment-reply-scope", sessionIds: [nativeAlias] },
        f.store,
        f.readers,
        f.root,
        { catalog: () => [] },
        true,
      );
    expect(nativeAlias).not.toBe(alias);
    expect(f.store.sessions.get(nativeAlias)).toBeNull();
    expect(lookup().sessions).toEqual([
      { id: f.owner.id, workspace_id: "workspace", indexedSessionIds: [nativeAlias] },
    ]);
    const { digest, ...before } = scope.version(f.store.workspaces, f.root);
    f.sync("nested");
    expect(lookup().sessions).toEqual([]);
    const after = { ...before, attribution: before.attribution + 1 };
    expect(scope.version(f.store.workspaces, f.root)).toEqual({ ...after, digest });
    expect(notify.mock.calls).toEqual([["scope.changed", after]]);
  });

  it.each([true, false])(
    "proves unique ownership at 20,000 records (owner first: %s)",
    async (first) => {
      const f = fixture();
      f.addNative(f.owner.native_id!);
      f.sync();
      const inactive = f.inactiveOwners(19_999);
      f.saveOwners(first ? [f.owner, ...inactive] : [...inactive, f.owner]);
      expect(readManagedCatalogSnapshot(f.root).complete).toBe(true);
      expect(
        (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
          ?.indexedSessionIds,
      ).toHaveLength(1);
      expect((await f.pairedCatalog())[0].origin).toBe("interactive");
    },
  );

  it.each(["owner-first", "owner-last", "conflict-outside-limit", "conflict-inside-limit"])(
    "does not grant truncated ownership at 20,001 records: %s",
    async (caseName) => {
      const f = fixture();
      f.addNative(f.owner.native_id!);
      f.addNative(f.owner.native_id!.toUpperCase());
      f.sync();
      const conflict = { ...f.owner, id: "conflict", released: true };
      const hasConflict = caseName.startsWith("conflict");
      const inactive = f.inactiveOwners(20_001 - (hasConflict ? 2 : 1));
      const records =
        caseName === "owner-first"
          ? [f.owner, ...inactive]
          : caseName === "conflict-outside-limit"
            ? [conflict, ...inactive, f.owner]
            : caseName === "conflict-inside-limit"
              ? [...inactive, conflict, f.owner]
              : [...inactive, f.owner];
      f.saveOwners(records);
      const snapshot = readManagedCatalogSnapshot(f.root);
      expect(snapshot.complete).toBe(false);
      expect(snapshot.records).toHaveLength(20_000);
      expect(readManagedRecord(f.root, f.owner.id, "catalog")?.id ?? null).toBe(
        caseName === "owner-first" ? null : f.owner.id,
      );
      const local = await f.localCatalog();
      expect(local.complete).toBe(false);
      expect(local.incompleteSources).toBeUndefined();
      expect(
        local.sessions
          .filter((record) => record.executionMode === "codex-managed")
          .map((record) => record.id)
          .sort(),
      ).toEqual(
        snapshot.records
          .filter((record) => !record.released || !record.adopted)
          .map((record) => record.id)
          .sort(),
      );
      expect(
        local.sessions
          .filter((record) => record.executionMode === "codex-managed")
          .every((record) => record.indexedSessionIds?.length === 0),
      ).toBe(true);
      expect((await f.pairedCatalog()).map((record) => record.origin)).toEqual([
        "execution",
        "execution",
      ]);
      expect(listManagedRecords(f.root)).toHaveLength(20_000);
    },
  );

  it.each(["missing", "directory", "symlink", ...(process.platform === "win32" ? [] : ["fifo"])])(
    "skips a %s transcript without opening native commands",
    async (kind) => {
      const f = fixture();
      const file = f.addNative(f.owner.native_id!);
      const ordinary = "11111111-2222-4333-8444-555555555555";
      f.addNative(ordinary, "cli");
      f.sync();
      f.saveOwners([f.owner]);
      if (kind === "symlink") {
        const target = `${file}.regular`;
        renameSync(file, target);
        symlinkSync(target, file);
      } else {
        rmSync(file);
        if (kind === "directory") mkdirSync(file);
        if (kind === "fifo") execFileSync("mkfifo", [file]);
      }
      expect(
        (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
          ?.indexedSessionIds,
      ).toEqual([]);
      const paired = await f.pairedCatalog();
      expect(
        paired.find((record) => record.id === f.store.sessions.id("codex", f.owner.native_id!))
          ?.origin,
      ).toBe("execution");
      expect(
        paired.find((record) => record.id === f.store.sessions.id("codex", ordinary))?.origin,
      ).toBe("interactive");
      expect(f.run).not.toHaveBeenCalled();
    },
  );

  it("keeps auxiliary sessions hidden from managed display exceptions", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "subagent");
    f.sync();
    f.saveOwners([f.owner]);
    expect(
      (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
        ?.indexedSessionIds,
    ).toEqual([]);
    expect((await f.pairedCatalog())[0].origin).toBe("auxiliary");
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each([
    "missing-home",
    "wrong-home",
    "wrong-workspace",
    "wrong-header",
    "released-adopted",
    "released-created",
  ])("requires live identity for aliases: %s", async (kind) => {
    const f = fixture();
    const file = f.addNative(f.owner.native_id!);
    f.sync();
    const owner = { ...f.owner };
    if (kind === "wrong-home") owner.home = f.workspace;
    if (kind === "wrong-workspace") owner.workspace = f.home;
    if (kind === "released-adopted") {
      owner.released = true;
      owner.adopted = true;
    }
    if (kind === "released-created") owner.released = true;
    if (kind === "wrong-header") {
      const header = JSON.parse(readFileSync(file, "utf8"));
      header.payload.cwd = f.home;
      writeFileSync(file, JSON.stringify(header) + "\n");
    }
    f.saveOwners([owner]);
    if (kind === "missing-home") renameSync(f.home, `${f.home}.removed`);
    const expected = kind === "released-created" ? "interactive" : "execution";
    expect((await f.pairedCatalog())[0].origin).toBe(expected);
    if (kind === "missing-home")
      expect((await f.localCatalog()).sessions.some((record) => record.id === owner.id)).toBe(true);
  });

  it("does not create, migrate or chmod the directory ledger", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!);
    f.sync();
    expect((await f.localCatalog()).sessions[0].origin).toBe("execution");
    expect(existsSync(path.dirname(f.ledgerPath))).toBe(false);
    f.saveOwners([f.owner]);
    chmodSync(path.dirname(f.ledgerPath), 0o750);
    chmodSync(f.ledgerPath, 0o640);
    const bytes = readFileSync(f.ledgerPath),
      files = readdirSync(path.dirname(f.ledgerPath));
    const modes = [statSync(path.dirname(f.ledgerPath)).mode, statSync(f.ledgerPath).mode];
    expect(
      (await f.localCatalog()).sessions.find((record) => record.id === f.owner.id)
        ?.indexedSessionIds,
    ).toHaveLength(1);
    expect((await f.pairedCatalog())[0].origin).toBe("interactive");
    expect(readFileSync(f.ledgerPath)).toEqual(bytes);
    expect(readdirSync(path.dirname(f.ledgerPath))).toEqual(files);
    expect([statSync(path.dirname(f.ledgerPath)).mode, statSync(f.ledgerPath).mode]).toEqual(modes);
    const database = new DatabaseSync(f.ledgerPath, { readOnly: true });
    try {
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'").get()
          ?.count,
      ).toBe(1);
    } finally {
      database.close();
    }
  });

  it("projects registered source failures through both catalogs without exposing coverage states", async () => {
    const f = fixture();
    const reason = REMOTE_ERROR_CODES.devinSourceBusy;
    f.store.sessions.failure("workspace", "devin", JSON.stringify([reason]));
    f.store.sessions.failure("workspace", "antigravity", '["antigravity-acp-disabled"]');
    const pairedCatalog = await f.startRemote();
    for (const catalog of [await f.localCatalog(), await pairedCatalog()]) {
      expect(catalog).toMatchObject({
        complete: false,
        incompleteSources: expect.arrayContaining([{ workspaceId: "workspace", agent: "devin" }]),
        sourceIssues: [{ workspaceId: "workspace", agent: "devin", reasons: [reason] }],
      });
    }
  });

  it.each(["providerDeadline", "providerPartial"] as const)(
    "publishes the %s example and keeps other rows through both catalogs",
    async (scenario) => {
      const f = fixture();
      f.addNative(f.owner.native_id!, "cli");
      const { sessions } = new CodexSessions(f.readers.env).list(f.workspace);
      const devin = { ...sessions[0].session, agent: "devin" as const, native_ref: "cached-devin" };
      const hasCachedDevinRow = scenario === "providerPartial";
      if (hasCachedDevinRow) f.store.sessions.sync("workspace", "devin", [devin]);
      let degraded = true;
      const listings: Partial<Record<SessionAgent, () => NativeListing>> = {
        codex: () => ({ sessions: sessions.map(({ session }) => session), incomplete: false }),
        devin: () => {
          if (!degraded) return { sessions: [devin], incomplete: false };
          if (scenario === "providerDeadline") throw new BackendTaskError("deadline-exceeded");
          return { sessions: [], incomplete: true };
        },
      };
      vi.spyOn(f.readers, "list").mockImplementation(
        async (agent) => listings[agent]?.() ?? { sessions: [], incomplete: false },
      );
      const readPeer = await f.startRemote();
      await f.index.refresh({ workspaceId: "workspace", force: true });
      for (const catalog of [await f.localCatalog(), await readPeer()]) {
        expect(catalog).toMatchObject(coverageExamples[scenario]);
        expect(catalog.sessions.map(({ agent }) => agent).sort()).toEqual(
          hasCachedDevinRow ? ["codex", "devin"] : ["codex"],
        );
      }

      degraded = false;
      await f.index.refresh({ workspaceId: "workspace", force: true });
      for (const catalog of [await f.localCatalog(), await readPeer()]) {
        expect(catalog).toMatchObject(coverageExamples.recovered);
        expect(catalog).not.toHaveProperty("sourceIssues");
        expect(catalog.sessions.map(({ agent }) => agent).sort()).toEqual(["codex", "devin"]);
      }
    },
  );

  it.each(["unattributedIncomplete", "mixedAttribution"] as const)(
    "publishes the %s example after an interrupted first scan through both catalogs",
    async (scenario) => {
      const f = fixture();
      const started = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<NativeListing>();
      const empty = { sessions: [], incomplete: false };
      const listings: Partial<Record<SessionAgent, () => Promise<NativeListing>>> = {
        devin: () => {
          started.resolve();
          return waiting.promise;
        },
        ...(scenario === "mixedAttribution" && {
          "claude-code": async () => {
            throw new BackendTaskError("deadline-exceeded");
          },
        }),
      };
      vi.spyOn(f.readers, "list").mockImplementation(async (agent) => listings[agent]?.() ?? empty);

      const scan = f.index.refresh({ workspaceId: "workspace", force: true });
      const interrupted = expect(scan).rejects.toThrow("session-index-stale");
      await started.promise;
      f.index.invalidate();
      waiting.resolve(empty);
      await interrupted;

      const readPeer = await f.startRemote();
      for (const catalog of [await f.localCatalog(), await readPeer()]) {
        expect(catalog).toMatchObject(coverageExamples[scenario]);
        expect(catalog.incompleteSources).toEqual(coverageExamples[scenario].incompleteSources);
        if (scenario === "unattributedIncomplete")
          expect(catalog).not.toHaveProperty("sourceIssues");
      }
    },
  );

  it("reports unknown managed coverage locally and keeps known peer coverage", async () => {
    const f = fixture();
    vi.spyOn(f.readers, "list").mockResolvedValue({ sessions: [], incomplete: false });
    await f.index.refresh({ workspaceId: "workspace", force: true });
    f.saveOwners(f.inactiveOwners(20_001));
    f.store.sessions.failure(
      "workspace",
      "devin",
      JSON.stringify([REMOTE_ERROR_CODES.sourcePartial]),
    );

    const catalog = await f.localCatalog();
    expect(catalog).toMatchObject(coverageExamples.unknownCoverageWithProviderFailure);
    expect(catalog).not.toHaveProperty("incompleteSources");
    const readPeer = await f.startRemote();
    expect(await readPeer()).toMatchObject(coverageExamples.providerPartial);
  });

  it("reads pending classifications through SessionIndex for both directories", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!, "cli");
    f.sync();
    const read = vi.spyOn(f.index, "read");
    await f.localCatalog();
    expect(read).toHaveBeenCalledWith("workspace");
    read.mockClear();
    const catalog = await f.startRemote();
    await catalog();
    expect(read).toHaveBeenCalledWith("workspace");
    expect(f.run).not.toHaveBeenCalled();
  });
});

describe("paired optional ownership failures", () => {
  it.each(["exception", "incomplete SQLite listing", "missing home", "missing SQLite"] as const)(
    "refreshes a directory after a transient Codex candidate %s without an index revision",
    async (failure) => {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
      const scope = new ScopeVersions(() => {});
      const f = fixture(false, undefined, scope);
      f.addNative(f.owner.native_id!);
      f.sync();
      f.saveOwners([f.owner]);
      const read = await f.startRemote();
      const stamp = scope.stamp();
      const generation = f.index.generation();
      const indexed = f.store.sessions.list("workspace")[0];
      expect(indexed.origin).toBe("execution");

      const degraded = await (async () => {
        if (failure === "exception") {
          vi.spyOn(f.readers, "managedCodexCandidates").mockImplementationOnce(() => {
            throw new Error("Synthetic native candidate read failure");
          });
          return read(null);
        }
        if (failure === "incomplete SQLite listing") {
          f.nativeDatabase.exec("ALTER TABLE threads RENAME TO unavailable_threads");
          return read(null).finally(() => {
            f.nativeDatabase.exec("ALTER TABLE unavailable_threads RENAME TO threads");
          });
        }
        f.nativeDatabase.close();
        const source = failure === "missing home" ? f.home : path.join(f.home, "state_1.sqlite");
        const moved = source + ".unavailable";
        renameSync(source, moved);
        return read(null).finally(() => renameSync(moved, source));
      })();
      expect(degraded.sessions).toMatchObject([{ id: indexed.id, origin: "execution" }]);

      now.mockReturnValue(32_000);
      // A client reuses the advertised version, or requests a full catalog if none was served.
      const recovered = await read(degraded.catalogVersion ?? null);
      expect(recovered).not.toHaveProperty("notModified");
      expect(degraded).not.toHaveProperty("catalogVersion");
      expect(recovered).toMatchObject({
        catalogVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
        sessions: [{ id: indexed.id, origin: "interactive" }],
      });
      expect(scope.stamp()).toEqual(stamp);
      expect(f.index.generation()).toBe(generation);
      await expect(read(recovered.catalogVersion)).resolves.toEqual({
        notModified: true,
        catalogVersion: recovered.catalogVersion,
      });
    },
  );

  it.each(["healthy empty listing", "no candidate to verify"] as const)(
    "retains a directory version for a %s",
    async (condition) => {
      const f = fixture();
      f.addNative(f.owner.native_id!);
      f.sync();
      if (condition === "healthy empty listing") {
        f.saveOwners([f.owner]);
        f.nativeDatabase.exec("DELETE FROM threads");
      } else {
        f.saveOwners([{ ...f.owner, native_id: null }]);
        f.nativeDatabase.close();
        renameSync(f.home, f.home + ".unavailable");
      }
      const read = await f.startRemote();
      const catalog = await read(null);
      expect(catalog).toMatchObject({
        catalogVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
        sessions: [{ id: f.store.sessions.list("workspace")[0].id, origin: "execution" }],
      });
      await expect(read(catalog.catalogVersion)).resolves.toEqual({
        notModified: true,
        catalogVersion: catalog.catalogVersion,
      });
    },
  );

  it.each(["missing-table", "corrupt-database", "corrupt-json", "locked"])(
    "retains ordinary native catalog after %s and keeps strict control errors",
    async (kind) => {
      const f = fixture();
      f.addNative(f.owner.native_id!);
      f.addNative("11111111-2222-4333-8444-555555555555", "cli");
      f.sync();
      mkdirSync(path.dirname(f.ledgerPath));
      let locked: DatabaseSync | undefined;
      if (kind === "corrupt-database")
        writeFileSync(f.ledgerPath, "corrupt private ledger /secret/path");
      else {
        const database = new DatabaseSync(f.ledgerPath);
        if (kind !== "missing-table") {
          database.exec("CREATE TABLE managed_sessions(id TEXT PRIMARY KEY,record TEXT NOT NULL)");
          database
            .prepare("INSERT INTO managed_sessions VALUES(?,?)")
            .run(f.owner.id, kind === "corrupt-json" ? "{secret-invalid" : JSON.stringify(f.owner));
        }
        database.close();
        if (kind === "locked") {
          locked = new DatabaseSync(f.ledgerPath);
          locked.exec("BEGIN EXCLUSIVE");
          cleanups.push(() => {
            locked!.exec("ROLLBACK");
            locked!.close();
          });
        }
      }
      const bytes = readFileSync(f.ledgerPath);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const serve = await f.startRemote();
      const result = await serve();
      expect(result.sessions.map((record) => record.origin).sort()).toEqual([
        "execution",
        "interactive",
      ]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Managed session catalog projection unavailable",
      );
      expect(readFileSync(f.ledgerPath)).toEqual(bytes);
      // The optional display failure must not loosen the existing control reads.
      await expect(f.web.request({ operation: "usage", sessionId: f.owner.id })).rejects.toThrow();
      if (kind === "corrupt-database" || kind === "corrupt-json") {
        expect(() => listManagedRecords(f.root)).toThrow();
        expect(() => readManagedRecord(f.root, f.owner.id)).toThrow();
      }
      if (kind === "corrupt-database")
        expect(() => replayManagedCommand(f.root, "request", "fingerprint")).toThrow();
      expect(f.run).not.toHaveBeenCalled();
    },
    15_000,
  );

  it("does not change indexed sessions when native identity verification fails after reading owners", async () => {
    const f = fixture();
    f.addNative(f.owner.native_id!);
    f.sync();
    f.saveOwners([f.owner]);
    const indexed = f.store.sessions.list("workspace");
    vi.spyOn(CodexSessions.prototype, "verifiedIndexedIdentities").mockImplementation(() => {
      throw new Error("private native path must not be logged");
    });
    await expect(
      managedCatalogAliases(f.store, f.readers, readManagedCatalog(f.root)),
    ).rejects.toThrow();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const serve = await f.startRemote();
    expect((await serve()).sessions).toEqual(indexed);
    expect(warn).toHaveBeenCalledExactlyOnceWith("Managed session catalog projection unavailable");
    expect(f.store.sessions.list("workspace")).toEqual(indexed);
  });
});

describe("the title of a session AgentKib runs in Codex", () => {
  it("is Codex's own: a name it was given, else its first message, and the record's until then", async () => {
    const f = fixture();
    f.nativeDatabase.exec("ALTER TABLE threads ADD COLUMN name TEXT");
    const title = async () =>
      (await f.localCatalog()).sessions.find((row) => row.id === f.owner.id)?.title;
    f.saveOwners([{ ...f.owner, title: "Codex" }]);
    // Codex does not have the thread yet.
    expect(await title()).toBe("Codex");
    f.addNative(f.owner.native_id!);
    f.nativeDatabase
      .prepare("UPDATE threads SET title=? WHERE id=?")
      .run("Fix the flaky upload test", f.owner.native_id);
    f.sync();
    expect(await title()).toBe("Fix the flaky upload test");
    f.nativeDatabase
      .prepare("UPDATE threads SET name=? WHERE id=?")
      .run("Upload test fix", f.owner.native_id);
    f.sync();
    expect(await title()).toBe("Upload test fix");
  });
});
