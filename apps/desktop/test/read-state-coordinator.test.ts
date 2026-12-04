// @vitest-environment node
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationReadStates } from "../../../packages/backend/src/conversation-read-state";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import { claudeReadStateProvider } from "../../../packages/backend/src/agents/claude/read-state-provider";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { Sql } from "../../../packages/backend/src/sql";
import { BackendStore } from "../../../packages/backend/src/store";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../packages/backend/src/commands";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { conversationReadKey } from "../../../packages/backend/src/read-state-ledger";
import { readHistorySlice } from "../../../packages/backend/src/read-state-history";
import type { NativeHistoryWork } from "../../../packages/backend/src/native-history-work";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import type { ConversationReadState } from "@agentkib/runtime-protocol";
import { WebAccessService } from "../electron/main/web/service";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const terminal = (id: string) =>
  [
    { type: "event_msg", payload: { type: "task_started", turn_id: id } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: id } },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n") + "\n";
function fixture(native = true, work?: NativeHistoryWork) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-read-coordinator-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"),
    workspace = path.join(root, "project"),
    bin = path.join(root, "bin");
  for (const directory of [home, workspace, bin, path.join(home, "sessions")])
    mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(bin, "codex"), "offline", { mode: 0o700 });
  const nativeId = randomUUID(),
    file = path.join(home, "sessions", `${nativeId}.jsonl`);
  writeFileSync(
    file,
    JSON.stringify({
      type: "session_meta",
      payload: { id: nativeId, cwd: workspace, source: "cli" },
    }) +
      "\n" +
      terminal("old"),
  );
  const nativeDb = new DatabaseSync(path.join(home, "state_5.sqlite"));
  cleanups.push(() => nativeDb.close());
  nativeDb.exec(
    "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER)",
  );
  nativeDb
    .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
    .run(nativeId, file, workspace, "Fixture", "cli", 0);
  const environment = {
    HOME: root,
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    PATH: bin,
  };
  const store = new BackendStore(path.join(root, "backend.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-10-01T00:00:00Z",
  );
  store.sessions.sync(
    "workspace",
    "codex",
    new CodexSessions(environment).list(workspace).sessions.map((source) => source.session),
  );
  const alias = store.sessions.id("codex", nativeId);
  saveManagedRecord(root, {
    id: "managed",
    workspace_id: "workspace",
    workspace,
    home,
    native_id: nativeId,
    title: "Fixture",
    created_at: "2026-10-01T00:00:00Z",
    released: false,
    adopted: true,
  });
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const sessions = new SessionReaders(
    store.sessions,
    commands,
    environment,
    { profiles: () => [] } as unknown as CursorBridge,
    undefined,
    work,
  );
  cleanups.push(() => sessions.close());
  let supported = native,
    revision = "one",
    updates = 0,
    firstUnread: unknown = { type: "turn", turnId: "old" };
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "thread/read")
      return {
        thread: { id: nativeId, cwd: workspace, path: file },
        readState: supported ? { revision, firstUnread } : null,
      };
    if (method === "thread/turns/list") return { data: [{ id: "old", status: "completed" }] };
    if (method === "thread/readState/update") {
      expect(params.expectedRevision).toBe(revision);
      const type = (params.operation as { type: unknown }).type;
      expect(["read", "unread"]).toContain(type);
      revision = `update:${++updates}`;
      firstUnread = type === "unread" ? { type: "threadStart" } : null;
      return { readState: { revision, firstUnread } };
    }
    if (method === "thread/list")
      return {
        data: [{ id: nativeId, cwd: workspace, path: file }],
        readStates: { [nativeId]: { revision, firstUnread } },
        nextCursor: null,
      };
    throw new Error("unexpected native mutation");
  });
  vi.spyOn(CodexAppServerSession, "start").mockImplementation(
    async () =>
      Object.assign(new EventEmitter(), {
        connected: true,
        request,
        close: async () => undefined,
      }) as unknown as CodexAppServerSession,
  );
  const changed = vi.fn();
  const makeOwner = (
    claudeTarget: ConstructorParameters<typeof ConversationReadStates>[4] = () => null,
  ) => {
    const owner = new ConversationReadStates(
      store,
      sessions,
      root,
      environment,
      claudeTarget,
      changed,
      () => false,
    );
    cleanups.push(() => owner.close());
    return owner;
  };
  return {
    root,
    home,
    workspace,
    file,
    nativeId,
    alias,
    makeOwner,
    request,
    sessions,
    store,
    nativeDb,
    environment,
    changed,
    manualUnread: () => {
      revision = "manually-unread";
      firstUnread = { type: "threadStart" };
    },
    unsupported: () => {
      supported = false;
    },
  };
}

it("uses only local Worker result and transcript evidence for an indexed Codex session", async () => {
  const f = fixture();
  const states = f.makeOwner();
  appendFileSync(
    f.file,
    JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "Local evidence" },
    }) + "\n",
  );
  const key = conversationReadKey("codex", f.home, f.nativeId);
  expect(await states.workerContinuationResult(f.alias)).toBeUndefined();
  states.ledger.record(
    key,
    {
      id: "worker-result",
      turnId: "fixture-turn",
      itemId: null,
      outcome: "failed",
      completedAt: "2026-10-03T01:00:00Z",
    },
    true,
  );
  expect(await states.workerContinuationResult("managed")).toMatchObject({
    freshness: "current",
    latestResult: { turnId: "fixture-turn", outcome: "failed" },
  });
  expect(await states.workerEvidenceEvents(f.alias, 50)).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "user-message" })]),
  );
  expect(CodexAppServerSession.start).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it.each(["unchanged", "file changed", "ownership changed"] as const)(
  "commits a parsed observer slice only after verifying the current source (%s)",
  async (change) => {
    const parsed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = vi.fn(
      async (...[, input]: ["read-state-transcript", Parameters<typeof readHistorySlice>]) => {
        const slice = readHistorySlice(...input);
        parsed.resolve();
        await release.promise;
        return slice;
      },
    );
    const f = fixture(false, { read } as unknown as NativeHistoryWork);
    const file = path.join(f.root, "terminal.jsonl");
    const nativeId = randomUUID();
    writeFileSync(file, JSON.stringify({ type: "user", uuid: randomUUID() }) + "\n");
    let workspace = f.workspace;
    const owner = f.makeOwner(() => ({
      provider: "claude-code",
      home: f.environment.CLAUDE_CONFIG_DIR,
      nativeId,
      workspace,
      transcript: file,
    }));
    const key = conversationReadKey("claude-code", f.environment.CLAUDE_CONFIG_DIR, nativeId);
    const reading = owner.get("managed-claude", "observer");
    try {
      await parsed.promise;
      expect(owner.ledger.checkpoint(key)).toEqual({ checkpoint: null, complete: false });
      if (change === "file changed") appendFileSync(file, "{}\n");
      if (change === "ownership changed") workspace = f.root;
    } finally {
      release.resolve();
    }
    const result = await reading;
    expect(read).toHaveBeenCalledTimes(1);
    if (change === "unchanged") {
      expect(result.freshness).toBe("current");
      expect(owner.ledger.checkpoint(key)).toMatchObject({ complete: true, checkpoint: { file } });
    } else {
      expect(result.freshness).toBe("stale");
      expect(owner.ledger.checkpoint(key)).toEqual({ checkpoint: null, complete: false });
    }
  },
);

const bridgeChanges = [
  "unchanged",
  "reply rewritten",
  "parent detached",
  "proof temporarily unavailable",
  "proof lost before acknowledgement",
] as const;
async function verifyBridgeAcknowledgement(change: (typeof bridgeChanges)[number]) {
  const f = fixture();
  const sessionId = randomUUID();
  const user = randomUUID();
  const reply = randomUUID();
  const bridgeTurn = randomUUID();
  const transcript = path.join(f.root, "claude.jsonl");
  const target = {
    provider: "claude-code" as const,
    home: f.home,
    nativeId: sessionId,
    workspace: f.workspace,
    transcript,
  };
  const start = "2026-11-27T08:56:00.615Z";
  const bridgeResult = {
    id: `turn:${bridgeTurn}`,
    turnId: bridgeTurn,
    itemId: null,
    outcome: "ended" as const,
    completedAt: "2026-11-27T08:56:03.743Z",
  };
  const select = (id: string) => (id === sessionId ? target : null);
  const first = f.makeOwner(select);
  first.recordTerminal(target, bridgeResult, { turnStartedAt: start });
  writeFileSync(
    transcript,
    [
      {
        type: "user",
        uuid: user,
        sessionId,
        timestamp: start,
        isMeta: true,
        origin: { kind: "plugin", name: "agentkib-bridge" },
        message: {
          role: "user",
          content: [{ type: "text", text: "[AgentKib report] Worker finished." }],
        },
      },
      {
        type: "assistant",
        uuid: reply,
        sessionId,
        parentUuid: user,
        timestamp: "2026-11-27T08:56:02.000Z",
        message: { role: "assistant", content: "Answer" },
      },
      {
        type: "system",
        subtype: "turn_duration",
        sessionId,
        parentUuid: reply,
        timestamp: "2026-11-27T08:56:03.742Z",
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  utimesSync(transcript, new Date(start), new Date(start));
  // Reproduce an existing ledger that has already seen the complete native record.
  await first.get(sessionId, "local");
  await first.close();

  const owner = f.makeOwner(select);
  const service = new WebAccessService({
    dataDir: path.join(f.root, "desktop"),
    staticDir: f.root,
    account: {
      signedIn: () => true,
      accountId: () => "fixture",
      ensureDeviceOwner: async () => undefined,
      registerDevice: async () => ({}),
    },
    workspaceRequest: async () => [{ id: "workspace", name: "Fixture", path: f.workspace }],
    sessionRequest: async ({ host: { request } }) => {
      if (request.operation === "catalog")
        return {
          workspaces: [{ id: "workspace" }],
          sessions: [{ id: sessionId, workspace_id: "workspace", agent: "claude-code" }],
        };
      expect(request.readerScope).toBe("account:fixture");
      return {
        readState:
          request.operation === "read-state"
            ? await owner.get(sessionId, "account:fixture")
            : await owner.update(
                sessionId,
                "account:fixture",
                String(request.expectedVersion),
                String(request.seenResultId),
                request.mark === "read" || request.mark === "unread" ? request.mark : undefined,
              ),
      };
    },
  });
  cleanups.push(() => service.shutdown());
  await service.initialize();
  const key = conversationReadKey(target.provider, target.home, target.nativeId);
  const db = new DatabaseSync(path.join(f.root, "codex-managed", "executions.sqlite"), {
    readOnly: true,
  });
  cleanups.push(() => db.close());
  const cursors = () =>
    db
      .prepare("SELECT reader_scope, read_sequence FROM conversation_read_cursors WHERE key=?")
      .all(key);
  const get = async () => {
    const response = await service.localRequest(`/read-state?sessionId=${sessionId}`);
    expect(response.status).toBe(200);
    return (response.body as { readState: ConversationReadState }).readState;
  };
  expect(cursors()).toEqual([]);
  const state = await get();
  expect(state).toMatchObject({
    status: "unread",
    canAcknowledge: true,
    latestResult: { ...bridgeResult, itemId: reply },
  });
  expect(await get()).toMatchObject({ version: state.version });
  const post = {
    sessionId,
    expectedVersion: state.version,
    seenResultId: state.latestResult!.id,
  };
  if (change === "proof temporarily unavailable") {
    const postReceipt = vi.fn((request: typeof post) =>
      service.localRequest("/read-state", request),
    );
    const attemptedResults = new Set<string>();
    const acknowledge = async ({
      status,
      freshness,
      version,
      latestResult,
    }: ConversationReadState) => {
      // Model the existing Web and mobile version gate and the mobile result-level attempt guard.
      if (status !== "unread" || freshness !== "current" || !version || !latestResult) return;
      if (attemptedResults.has(latestResult.id)) return;
      attemptedResults.add(latestResult.id);
      return postReceipt({ sessionId, expectedVersion: version, seenResultId: latestResult.id });
    };
    const verify = vi
      .spyOn(claudeReadStateProvider, "verifyTranscriptResult")
      .mockResolvedValue(undefined);
    const pending = await get();
    expect(pending).toMatchObject({
      status: "unread",
      freshness: "current",
      version: null,
      latestResult: { id: bridgeResult.id },
    });
    await acknowledge(pending);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(cursors()).toEqual([]);
    verify.mockRestore();

    const recovered = await get();
    expect(recovered).toMatchObject({
      status: "unread",
      version: expect.any(String),
      latestResult: { id: pending.latestResult!.id, itemId: reply },
    });
    expect(await get()).toMatchObject({ version: recovered.version });
    expect(await acknowledge(recovered)).toMatchObject({
      status: 200,
      body: { readState: { status: "read" } },
    });
    await acknowledge(recovered);
    expect(postReceipt).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      expectedVersion: recovered.version,
      seenResultId: bridgeResult.id,
    });
  } else if (change === "proof lost before acknowledgement") {
    const verify = vi
      .spyOn(claudeReadStateProvider, "verifyTranscriptResult")
      .mockResolvedValue(undefined);
    try {
      const manualVersion = owner.ledger.get(key, "account:fixture").version;
      const pending = await get();
      expect(pending).toMatchObject({
        status: "unread",
        version: null,
        manualVersion,
        canAcknowledge: false,
      });
      expect(await service.localRequest("/read-state", post)).toMatchObject({
        status: 409,
        body: { error: "read_state_conflict" },
      });
      const manual = { ...post, expectedVersion: pending.manualVersion };
      expect(await service.localRequest("/read-state", manual)).toMatchObject({
        status: 409,
        body: { error: "read_state_conflict" },
      });
      expect(cursors()).toEqual([]);
      expect(await service.localRequest("/read-state", { ...manual, mark: "read" })).toMatchObject({
        status: 200,
        body: { readState: { status: "read" } },
      });
    } finally {
      verify.mockRestore();
    }
  } else if (change !== "unchanged") {
    const ledgerVersion = owner.ledger.get(key, "account:fixture").version;
    const before = statSync(transcript);
    const original = readFileSync(transcript, "utf8");
    const rewritten =
      change === "reply rewritten"
        ? original.replace('"content":"Answer"', '"content":"Edited"')
        : original.replace(`"parentUuid":"${user}"`, `"parentUuid":"${randomUUID()}"`);
    expect(rewritten).not.toBe(original);
    writeFileSync(transcript, rewritten);
    const rewrittenAt = new Date("2026-11-27T08:57:00Z");
    utimesSync(transcript, rewrittenAt, rewrittenAt);
    expect(statSync(transcript)).toMatchObject({ ino: before.ino, size: before.size });

    expect(await service.localRequest("/read-state", post)).toMatchObject({
      status: 409,
      body: { error: "read_state_conflict" },
    });
    expect(cursors()).toEqual([]);
    expect(owner.ledger.get(key, "account:fixture").version).toBe(ledgerVersion);
    const refreshed = await service.localRequest(`/read-state?sessionId=${sessionId}`);
    const refreshedState = (refreshed.body as { readState: ConversationReadState }).readState;
    expect(refreshedState).toMatchObject({
      status: "unread",
      latestResult: { id: bridgeResult.id, itemId: change === "reply rewritten" ? reply : null },
    });
    expect(refreshedState.version).not.toBe(state.version);

    // Explicit marks use the captured ledger revision even if the native proof changed.
    expect(await service.localRequest("/read-state", { ...post, mark: "read" })).toMatchObject({
      status: 200,
      body: { readState: { status: "read" } },
    });
  } else {
    expect(await service.localRequest("/read-state", post)).toMatchObject({
      status: 200,
      body: { readState: { status: "read" } },
    });
  }
  expect(cursors()).toEqual([
    { reader_scope: "account:fixture", read_sequence: expect.any(Number) },
  ]);
  expect(await owner.get(sessionId, "local")).toMatchObject({ status: "unread" });
}

it.each(bridgeChanges)(
  "checks signed-in account acknowledgements for a legacy bridge report after restart (%s)",
  verifyBridgeAcknowledgement,
);

describe("conversation read-state coordination", () => {
  it("locates twenty indexed Codex conversations with primary-key queries in a 6000-thread store", async () => {
    const f = fixture();
    const rows = new CodexSessions({ HOME: f.root, CODEX_HOME: f.home })
      .list(f.workspace)
      .sessions.map(({ session }) => session);
    const ids = [f.nativeId];
    const insert = f.nativeDb.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)");
    f.nativeDb.exec("BEGIN");
    for (let index = 1; index < 6000; index++) {
      const nativeRef = randomUUID();
      const file = path.join(f.home, "sessions", `${nativeRef}.jsonl`);
      insert.run(nativeRef, file, f.workspace, "Fixture", "cli", 0);
      if (index >= 20) continue;
      writeFileSync(
        file,
        JSON.stringify({
          type: "session_meta",
          payload: { id: nativeRef, cwd: f.workspace, source: "cli" },
        }) + "\n",
      );
      ids.push(nativeRef);
      rows.push({ ...rows[0]!, native_ref: nativeRef });
    }
    f.nativeDb.exec("COMMIT");
    f.store.sessions.sync("workspace", "codex", rows);
    const selected = ids.map((id) => f.store.sessions.id("codex", id));
    const sql = vi.spyOn(Sql.prototype, "rows");
    const hash = vi.spyOn(f.store.sessions, "id");
    for (const id of selected) await f.sessions.resolve(id);
    const queries = sql.mock.calls.filter(([query]) => /FROM threads(?: |$)/.test(query));
    expect(queries).toHaveLength(20);
    expect(queries.map(([query, id]) => [query.endsWith("WHERE id=?"), id])).toEqual(
      ids.map((id) => [true, id]),
    );
    expect(hash.mock.calls.length).toBeLessThanOrEqual(40);
  });

  it("uses one Claude filename without opening unrelated transcripts and falls back for duplicates", async () => {
    const f = fixture();
    const claude = new ClaudeSessions(f.environment);
    const nativeId = randomUUID();
    const otherId = randomUUID();
    const make = (directory: string, id: string) => {
      const folder = path.join(claude.projects(), directory);
      const file = path.join(folder, `${id}.jsonl`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          type: "user",
          cwd: f.workspace,
          sessionId: id,
          isSidechain: false,
          message: { role: "user", content: "Prompt" },
        }) + "\n",
      );
      return file;
    };
    const file = make("a", nativeId);
    const other = make("a", otherId);
    f.store.sessions.sync(
      "workspace",
      "claude-code",
      claude.list(f.workspace).sessions.map(({ session }) => session),
    );
    const id = f.store.sessions.id("claude-code", nativeId);
    const list = vi.spyOn(ClaudeSessions.prototype, "list");
    vi.mocked(openSync).mockClear();
    expect((await f.sessions.resolve(id)).transcript).toBe(file);
    expect(list).not.toHaveBeenCalled();
    expect(vi.mocked(openSync).mock.calls.some(([filename]) => filename === other)).toBe(false);

    make("b", nativeId);
    const expected = claude
      .list(f.workspace)
      .sessions.find(({ session }) => session.native_ref === nativeId);
    list.mockClear();
    expect((await f.sessions.resolve(id)).transcript).toBe(expected?.transcript);
    expect(list).toHaveBeenCalledExactlyOnceWith(f.workspace);
  });

  it("does not open an unchanged Codex transcript again when the native receipt agrees", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture();
    const owner = f.makeOwner();
    await owner.get(f.alias, "local");
    f.changed.mockClear();
    vi.mocked(openSync).mockClear();
    const requests = f.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.mocked(openSync).mock.calls.some(([file]) => file === f.file)).toBe(false);
    expect(f.request.mock.calls.slice(requests).map(([method]) => method)).toEqual(["thread/list"]);
    expect(f.changed).not.toHaveBeenCalled();
  });

  it("observes just twenty catalog rows and gives the heartbeat a turn between sessions", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const f = fixture();
    const owner = f.makeOwner();
    let heartbeat = false;
    const last = Promise.withResolvers<void>();
    const rows = Array.from({ length: 3775 }, (_, id) => ({
      id: String(id),
      agent: "claude-code",
    }));
    const state: ConversationReadState = {
      status: "unknown",
      source: "agentkib",
      freshness: "stale",
      latestResult: null,
      firstUnread: null,
      version: null,
    };
    owner.project(rows, "local");
    const get = vi.spyOn(owner, "get").mockImplementation(async (id) => {
      if (id === "0") {
        setTimeout(() => {
          heartbeat = true;
        }, 100);
        setImmediate(() => vi.advanceTimersByTime(100));
      } else expect(heartbeat).toBe(true);
      if (id === "19") last.resolve();
      return state;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await last.promise;
    expect(get.mock.calls.map(([id]) => id)).toEqual(rows.slice(0, 20).map(({ id }) => id));
  });

  it("picks the twenty latest sessions across workspaces and keeps the scoped window separate", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture();
    const owner = f.makeOwner();
    vi.spyOn(f.store.sessions, "nextReadObservations").mockReturnValue([]);
    const rows = Array.from({ length: 90 }, (_, index) => ({
      id: `visible-${index}`,
      workspace_id: `w-${Math.floor(index / 30)}`,
      agent: "claude-code",
      updated_at: new Date(index * 1000).toISOString(),
      origin: index === 88 ? "auxiliary" : "interactive",
    }));
    const state: ConversationReadState = {
      status: "unknown",
      source: "agentkib",
      freshness: "stale",
      latestResult: null,
      firstUnread: null,
      version: null,
    };
    const get = vi.spyOn(owner, "get").mockResolvedValue(state);
    owner.project(rows, "account:a");
    await vi.advanceTimersByTimeAsync(5_000);
    for (let n = 0; n < 21; n++) await new Promise<void>((resolve) => setImmediate(resolve));
    const latest = [...rows]
      .reverse()
      .filter(({ origin }) => origin !== "auxiliary")
      .slice(0, 20);
    expect(get.mock.calls.map(([id]) => id)).toEqual(latest.map(({ id }) => id));

    get.mockClear();
    const scoped = rows[0]!;
    owner.project([scoped], "account:a", "scoped:w-0");
    owner.touchCatalogObservation("paired", [rows[1]!]);
    await vi.advanceTimersByTimeAsync(5_000);
    for (let n = 0; n < 21; n++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(get.mock.calls.map(([id]) => id)).toEqual(
      [scoped, rows[1]!, ...latest.slice(0, 18)].map(({ id }) => id),
    );

    get.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    for (let n = 0; n < 3; n++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(get.mock.calls.map(([id]) => id).sort()).toEqual([scoped.id, rows[1]!.id].sort());
  });

  it.each(["index activity", "slow fallback"] as const)(
    "%s publishes a new result from an unopened Claude terminal",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const f = fixture();
      const nativeId = randomUUID();
      const dir = path.join(f.environment.CLAUDE_CONFIG_DIR, "projects", "fixture");
      const file = path.join(dir, `${nativeId}.jsonl`);
      mkdirSync(dir, { recursive: true });
      const prompt = (uuid: string) =>
        JSON.stringify({
          type: "user",
          uuid,
          isSidechain: false,
          entrypoint: "cli",
          cwd: f.workspace,
          sessionId: nativeId,
          message: { role: "user", content: "Prompt" },
        }) + "\n";
      writeFileSync(file, prompt(randomUUID()));
      const source = new ClaudeSessions(f.environment).list(f.workspace).sessions[0]!.session;
      f.store.sessions.sync("workspace", "claude-code", [source]);
      const owner = f.makeOwner();
      const id = f.store.sessions.id("claude-code", nativeId);
      await owner.get(id, "observer");
      f.changed.mockClear();
      const slow = vi.spyOn(f.store.sessions, "nextReadObservations");
      slow.mockReturnValue([mode === "slow fallback" ? id : f.alias]);
      const turn = randomUUID();
      appendFileSync(
        file,
        prompt(turn) +
          JSON.stringify({
            type: "system",
            subtype: "turn_duration",
            sessionId: nativeId,
            timestamp: "2026-11-28T10:00:10Z",
            uuid: randomUUID(),
          }) +
          "\n",
      );
      const updated_at = "2026-11-28T10:00:10Z";
      if (mode === "index activity")
        f.store.sessions.sync("workspace", "claude-code", [{ ...source, updated_at }]);
      const done = Promise.withResolvers<void>();
      const read = owner.get.bind(owner);
      const get = vi.spyOn(owner, "get").mockImplementation(async (...args) => {
        const value = await read(...args);
        if (args[0] === id) done.resolve();
        return value;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await done.promise;
      const key = conversationReadKey("claude-code", f.environment.CLAUDE_CONFIG_DIR, nativeId);
      expect(owner.ledger.get(key, "local")).toMatchObject({
        status: "unread",
        latestResult: { turnId: turn },
      });
      for (let n = 0; n < 2; n++) await new Promise<void>((resolve) => setImmediate(resolve));
      if (mode === "slow fallback") expect(f.changed.mock.calls).toHaveLength(1);
      get.mockClear();
      if (mode === "index activity")
        f.store.sessions.sync("workspace", "claude-code", [{ ...source, updated_at }]);
      await vi.advanceTimersByTimeAsync(5_000);
      for (let n = 0; n < 3; n++) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(get.mock.calls.some(([observed]) => observed === id)).toBe(false);
      if (mode === "slow fallback") expect(f.changed.mock.calls).toHaveLength(1);
    },
  );

  it.each(["established", "new"] as const)(
    "paces slow observations of %s targets without skipping indexed sessions",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      vi.spyOn(performance, "now").mockReturnValue(0);
      const f = fixture();
      f.store.sessions.sync("workspace", "codex", []);
      const rows: NativeSession[] = Array.from({ length: 11 }, () => ({
        native_ref: randomUUID(),
        agent: "claude-code",
        title: null,
        created_at: null,
        updated_at: null,
        message_count: null,
        git_branch: null,
        archived: false,
        availability: "readable",
        origin: "interactive",
        sidechain: false,
      }));
      f.store.sessions.sync("workspace", "claude-code", rows);
      const targets = new Map(
        rows.map(({ native_ref }) => {
          const transcript = path.join(f.root, `${native_ref}.jsonl`);
          writeFileSync(transcript, "");
          return [
            f.store.sessions.id("claude-code", native_ref),
            {
              provider: "claude-code" as const,
              nativeId: native_ref,
              home: f.home,
              workspace: f.workspace,
              transcript,
            },
          ];
        }),
      );
      const owner = f.makeOwner((id) => targets.get(id) ?? null);
      const ids = [...targets.keys()].sort();
      if (mode === "established") {
        for (const id of ids)
          expect(await owner.get(id, "observer")).toMatchObject({ freshness: "current" });
      }
      const read = vi.spyOn(owner, "get");
      const checked = vi.spyOn(f.store.sessions, "get");
      vi.mocked(openSync).mockClear();
      for (let tick = 0; tick < 2; tick++) {
        read.mockClear();
        checked.mockClear();
        await vi.advanceTimersByTimeAsync(5_000);
        for (let n = 0; n < 9; n++) await new Promise<void>((resolve) => setImmediate(resolve));
        if (mode === "established") {
          const expected = tick === 0 ? ids.slice(0, 8) : [...ids.slice(8), ...ids.slice(0, 5)];
          expect(checked.mock.calls.map(([id]) => id)).toEqual(expected);
          expect(read).not.toHaveBeenCalled();
        } else {
          expect(read.mock.calls.map(([id]) => id)).toEqual([ids[tick]]);
        }
      }
      if (mode === "established") {
        const transcripts = new Set([...targets.values()].map(({ transcript }) => transcript));
        expect(vi.mocked(openSync).mock.calls.some(([file]) => transcripts.has(String(file)))).toBe(
          false,
        );
      }
    },
  );

  it("does not invalidate the catalog while observing 6105 new background rows", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.spyOn(performance, "now").mockReturnValue(0);
    const f = fixture();
    f.store.sessions.sync("workspace", "codex", []);
    const rows: NativeSession[] = Array.from({ length: 6_105 }, (_, index) => ({
      native_ref: `background-${index}`,
      agent: "claude-code",
      title: null,
      created_at: null,
      updated_at: null,
      message_count: null,
      git_branch: null,
      archived: false,
      availability: "readable",
      origin: "interactive",
      sidechain: false,
    }));
    f.store.sessions.sync("workspace", "claude-code", rows);
    const owner = f.makeOwner();
    let seen = Promise.withResolvers<void>();
    // Exercise the real candidate scan and poll loop, with unchanged native
    // observations so this test doesn't need thousands of transcript files.
    const get = vi.spyOn(owner, "get").mockImplementation(async () => {
      seen.resolve();
      return {
        status: "unknown",
        source: "agentkib",
        freshness: "current",
        latestResult: null,
        firstUnread: null,
        version: null,
      };
    });
    for (let tick = 0; tick < rows.length; tick++) {
      seen = Promise.withResolvers<void>();
      await vi.advanceTimersByTimeAsync(5_000);
      await seen.promise;
      await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    }
    expect(get).toHaveBeenCalledTimes(rows.length);
    expect(new Set(get.mock.calls.map(([id]) => id))).toEqual(
      new Set(rows.map((row) => f.store.sessions.id(row.agent, row.native_ref))),
    );
    expect(f.changed.mock.calls).toHaveLength(0);
  });

  it("visits every ordinary indexed row with a one-read budget while a catalog is active", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture();
    const owner = f.makeOwner();
    const base: NativeSession = {
      native_ref: "",
      agent: "claude-code",
      title: null,
      created_at: null,
      updated_at: null,
      message_count: null,
      git_branch: null,
      archived: false,
      availability: "readable",
      origin: "interactive",
      sidechain: false,
    };
    const rows: NativeSession[] = [
      { ...base, native_ref: "outside-a" },
      { ...base, native_ref: "outside-b" },
      { ...base, native_ref: "auxiliary", origin: "auxiliary" },
    ];
    f.store.sessions.sync("workspace", "claude-code", rows);
    let time = 0;
    vi.spyOn(performance, "now").mockImplementation(() => time);
    let seen = Promise.withResolvers<void>();
    const get = vi.spyOn(owner, "get").mockImplementation(async () => {
      time += 60;
      seen.resolve();
      return {
        status: "unknown",
        source: "agentkib",
        freshness: "stale",
        latestResult: null,
        firstUnread: null,
        version: null,
      };
    });
    for (let tick = 0; tick < 9; tick++) {
      seen = Promise.withResolvers<void>();
      owner.project([{ id: "visible", agent: "claude-code" }], "local");
      await vi.advanceTimersByTimeAsync(5_000);
      await seen.promise;
      await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
      expect(get).toHaveBeenCalledTimes(tick + 1);
    }
    const slow = get.mock.calls.map(([id]) => id).filter((id) => id !== "visible");
    const expected = [
      f.alias,
      ...rows.slice(0, 2).map((row) => f.store.sessions.id(row.agent, row.native_ref)),
    ].sort();
    expect(slow).toEqual(expected);
  });

  it.each(["directory", "paired"] as const)(
    "keeps auxiliary rows but skips them in %s catalog polling",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const f = fixture();
      const owner = f.makeOwner();
      const visible = { id: f.alias, agent: "codex", origin: "interactive" };
      const hidden = Array.from({ length: 3_413 }, (_, n) => ({
        id: `aux-${n}`,
        agent: "claude-code",
        origin: "auxiliary",
      }));
      const rows = [...hidden, visible];
      const state: ConversationReadState = {
        status: "unknown",
        source: "agentkib",
        freshness: "stale",
        latestResult: null,
        firstUnread: null,
        version: null,
      };
      const projection = owner.project(rows, "local");
      expect(projection.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));

      // On the paired path drop the old local window before the paired TTL is
      // renewed. Thus the next tick can only use the remembered paired rows.
      if (mode === "paired") {
        owner.touchCatalogObservation("paired", rows);
        const skip = vi.spyOn(owner, "get").mockResolvedValue(state);
        await vi.advanceTimersByTimeAsync(20_000);
        for (let n = 0; n < 21; n++) await new Promise<void>((resolve) => setImmediate(resolve));
        skip.mockRestore();
        owner.touchCatalogObservation("paired");
      }
      const calls = vi.spyOn(owner, "get").mockResolvedValue(state);
      await vi.advanceTimersByTimeAsync(5_000);
      for (let n = 0; n < 21; n++) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls.mock.calls.map(([id, scope]) => [id, scope])).toEqual([
        [visible.id, "observer"],
      ]);
    },
  );

  it("continues to observe an explicitly opened auxiliary conversation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture();
    const owner = f.makeOwner();
    const auxiliary = { id: f.alias, agent: "codex", origin: "auxiliary" };
    expect(await owner.get(f.alias, "local")).toMatchObject({ source: "codex-native" });
    expect(owner.project([auxiliary], "local")[0]).toMatchObject(auxiliary);
    f.request.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.request.mock.calls.map(([method]) => method)).toContain("thread/list");
  });

  it("does not broadcast 30 still-unknown read states across ten observations", async () => {
    const f = fixture();
    const ids = Array.from({ length: 30 }, () => randomUUID());
    const file = path.join(f.root, "no-proven-result.jsonl");
    writeFileSync(file, "");
    const owner = f.makeOwner((id) => ({
      provider: "claude-code",
      nativeId: id,
      home: f.home,
      workspace: f.workspace,
      transcript: file,
    }));
    const state: ConversationReadState = {
      status: "unknown",
      source: "agentkib",
      freshness: "stale",
      latestResult: null,
      firstUnread: null,
      version: null,
    };
    vi.spyOn(owner.ledger, "get").mockReturnValue(state);
    for (let cycle = 0; cycle < 10; cycle++) {
      for (const id of ids) expect(await owner.get(id, "observer")).toEqual(state);
    }
    expect(f.changed).not.toHaveBeenCalled();
  });

  it("broadcasts a new terminal result but does not broadcast its duplicate", () => {
    const f = fixture();
    const owner = f.makeOwner();
    const target = {
      provider: "claude-code" as const,
      nativeId: randomUUID(),
      home: f.home,
      workspace: f.workspace,
    };
    const result = {
      id: "result",
      turnId: "turn",
      itemId: null,
      outcome: "ended" as const,
      completedAt: null,
    };
    owner.recordTerminal(target, result);
    owner.recordTerminal(target, result);
    expect(f.changed).toHaveBeenCalledTimes(1);
    expect(
      owner.ledger.get(conversationReadKey(target.provider, target.home, target.nativeId), "local"),
    ).toMatchObject({
      latestResult: result,
      status: "unread",
    });
  });

  it.each([25, 60])(
    "advances the cursor under unrelated load with %i ms of own work",
    async (own) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const f = fixture();
      const owner = f.makeOwner();
      vi.spyOn(f.store.sessions, "nextReadObservations").mockReturnValue([]);
      let time = 0;
      vi.spyOn(performance, "now").mockImplementation(() => time);
      vi.spyOn(performance, "eventLoopUtilization").mockReturnValue({
        idle: 40,
        active: 60,
        utilization: 0.6,
      });
      const rows = Array.from({ length: 20 }, (_, id) => ({
        id: String(id),
        agent: "claude-code",
      }));
      const state: ConversationReadState = {
        status: "unknown",
        source: "agentkib",
        freshness: "stale",
        latestResult: null,
        firstUnread: null,
        version: null,
      };
      const perRound = own === 25 ? 2 : 1;
      let done = Promise.withResolvers<void>();
      let inRound = 0;
      const get = vi.spyOn(owner, "get").mockImplementation(async () => {
        time += own;
        // An unrelated callback runs while the observer is awaiting I/O.
        await new Promise<void>((resolve) =>
          setImmediate(() => {
            time += 60;
            resolve();
          }),
        );
        if (++inRound === perRound) done.resolve();
        return state;
      });
      for (let round = 0; round < 10; round++) {
        inRound = 0;
        done = Promise.withResolvers<void>();
        owner.project(rows, "local");
        await vi.advanceTimersByTimeAsync(5_000);
        await done.promise;
        await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
        expect(get).toHaveBeenCalledTimes((round + 1) * perRound);
      }
      expect(get.mock.calls.map(([id]) => id)).toEqual(
        rows.slice(0, 10 * perRound).map(({ id }) => id),
      );
    },
  );

  it("does not broadcast unchanged polling cycles but still detects native manual unread", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture(),
      owner = f.makeOwner();
    await owner.get(f.alias, "a");
    f.changed.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.request.mock.calls.some(([method]) => method === "thread/list")).toBe(true);
    expect(f.changed).not.toHaveBeenCalled();
    f.manualUnread();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.changed).toHaveBeenCalled();
    expect(await owner.get(f.alias, "a")).toMatchObject({
      status: "unread",
      source: "codex-native",
      firstUnread: { type: "threadStart" },
    });
  });

  it("renews only the paired catalog candidates without projecting the directory again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = fixture();
    const owner = f.makeOwner();
    vi.spyOn(f.store.sessions, "nextReadObservations").mockReturnValue([]);
    await owner.get(f.alias, "local");
    await owner.get("managed", "local");
    const rows = [
      { id: f.alias, agent: "codex", readState: undefined as ConversationReadState | undefined },
    ];
    owner.project(rows, "local", null);
    owner.touchCatalogObservation("paired", rows);
    const getReadState = vi.spyOn(owner, "get");

    await vi.advanceTimersByTimeAsync(15_000);
    getReadState.mockClear();
    f.request.mockClear();
    f.changed.mockClear();
    f.manualUnread();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getReadState).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();

    owner.touchCatalogObservation("paired");
    const ready = Promise.withResolvers<void>();
    const realGet = ConversationReadStates.prototype.get.bind(owner);
    getReadState.mockImplementation(async (...args) => {
      const value = await realGet(...args);
      ready.resolve();
      return value;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await ready.promise;
    expect(getReadState.mock.calls.map(([id, scope]) => [id, scope])).toEqual([
      [f.alias, "observer"],
    ]);
    expect(f.request.mock.calls.some(([method]) => method === "thread/list")).toBe(true);
    expect(f.changed).toHaveBeenCalled();
    expect(owner.project(rows, "local")[0]?.readState).toMatchObject({
      status: "unread",
      source: "codex-native",
      firstUnread: { type: "threadStart" },
    });
  });

  it("normalizes unavailable source resolution without leaking native paths or writing receipts", async () => {
    const f = fixture(),
      owner = f.makeOwner();
    vi.spyOn(f.sessions, "resolve").mockRejectedValue(
      new Error("ENOENT: private native directory"),
    );
    await expect(Promise.all([owner.get(f.alias, "a"), owner.get(f.alias, "a")])).rejects.toThrow(
      /^read-state-unavailable$/,
    );
    await expect(owner.update(f.alias, "a", "old-version", null)).rejects.toThrow(
      /^read-state-unavailable$/,
    );
    expect(f.request).not.toHaveBeenCalled();
  });

  it("retains native manual unread in account catalogs when an observer discovers a downgrade", async () => {
    const f = fixture(),
      owner = f.makeOwner();
    f.manualUnread();
    await owner.get(f.alias, "account:a");
    await owner.close();
    f.unsupported();
    const fallback = f.makeOwner();
    await fallback.get(f.alias, "observer");
    const rows = [
      { id: f.alias, agent: "codex", readState: undefined as ConversationReadState | undefined },
    ];
    expect(fallback.project(rows, "account:a")[0].readState).toMatchObject({
      source: "agentkib",
      status: "unread",
      freshness: "stale",
      firstUnread: { type: "threadStart" },
    });
    const shown = await fallback.get(f.alias, "account:a");
    await fallback.update(f.alias, "account:a", shown.version!, shown.latestResult!.id);
    expect(fallback.project(rows, "account:a")[0].readState?.status).toBe("read");
  });
  it("uses verified managed/index aliases and account scope for the same authoritative native receipt", async () => {
    const f = fixture(),
      owner = f.makeOwner();
    const indexed = await owner.get(f.alias, "account:a"),
      managed = await owner.get("managed", "account:a");
    expect(indexed.version).toBe(managed.version);
    expect((await owner.get("managed", "account:b")).version).not.toBe(managed.version);
    expect(
      (await owner.update("managed", "account:a", indexed.version!, indexed.latestResult!.id))
        .status,
    ).toBe("read");
    expect((await owner.get(f.alias, "account:a")).status).toBe("read");
    expect(
      f.request.mock.calls.some(([method]) => /resume|thread\/start|turn\/start/.test(method)),
    ).toBe(false);
  });

  it.each([true, false])(
    "marks read and unread across aliases with native receipts %s",
    async (native) => {
      const f = fixture(native),
        owner = f.makeOwner();
      const first = await owner.get(f.alias, "account:a");
      const seen = first.latestResult!.id;
      const read = await owner.update(f.alias, "account:a", first.version!, seen, "read");
      expect(read).toMatchObject({ status: "read", firstUnread: null });
      const manual = await owner.update("managed", "account:a", read.version!, seen, "unread");
      expect(manual).toMatchObject({
        source: native ? "codex-native" : "agentkib",
        status: "unread",
        firstUnread: { type: "threadStart" },
      });
      expect(await owner.get(f.alias, "account:a")).toEqual(manual);
      await expect(
        owner.update(f.alias, "account:b", manual.version!, seen, "read"),
      ).rejects.toThrow("read-state-conflict");
      expect(await owner.update(f.alias, "account:a", manual.version!, seen)).toMatchObject({
        status: "read",
        firstUnread: null,
      });
      expect(
        f.request.mock.calls
          .filter(([method]) => method === "thread/readState/update")
          .map(([, params]) => params.operation),
      ).toEqual(native ? [{ type: "read" }, { type: "unread" }, { type: "read" }] : []);
    },
  );

  it("persists fallback baseline and reader cursors across owner restarts and aliases", async () => {
    const f = fixture(false),
      owner = f.makeOwner();
    expect(await owner.get(f.alias, "a")).toMatchObject({ source: "agentkib", status: "read" });
    appendFileSync(f.file, terminal("new"));
    const unread = await owner.get("managed", "a");
    expect(unread).toMatchObject({ status: "unread", latestResult: { id: "turn:new" } });
    await owner.update("managed", "a", unread.version!, "turn:new");
    await owner.close();
    const restarted = f.makeOwner();
    expect(await restarted.get(f.alias, "a")).toMatchObject({ source: "agentkib", status: "read" });
    expect(await restarted.get(f.alias, "b")).toMatchObject({
      source: "agentkib",
      status: "unread",
    });
  });

  it("retains verified native unread across process restart into an older unsupported service", async () => {
    const f = fixture(),
      owner = f.makeOwner();
    expect((await owner.get(f.alias, "a")).status).toBe("unread");
    await owner.close();
    f.unsupported();
    const fallback = f.makeOwner(),
      current = await fallback.get("managed", "a");
    expect(current).toMatchObject({
      source: "agentkib",
      status: "unread",
      latestResult: { id: "turn:old" },
    });
    await fallback.update("managed", "a", current.version!, "turn:old");
    await fallback.close();
    expect((await f.makeOwner().get(f.alias, "a")).status).toBe("read");
  });

  it("observes unopened catalog entries on the five second scheduler and invalidates the shared catalog", async () => {
    const f = fixture();
    vi.useFakeTimers();
    const owner = f.makeOwner();
    expect(
      owner.project(
        [
          {
            id: f.alias,
            agent: "codex",
            readState: undefined as ConversationReadState | undefined,
          },
        ],
        "a",
      )[0].readState?.status,
    ).toBe("unknown");
    await vi.advanceTimersByTimeAsync(5_001);
    expect(
      owner.project(
        [
          {
            id: f.alias,
            agent: "codex",
            readState: undefined as ConversationReadState | undefined,
          },
        ],
        "a",
      )[0].readState?.status,
    ).toBe("unread");
    expect(f.changed).toHaveBeenCalled();
  });
});
