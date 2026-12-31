// @vitest-environment node
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  WebClient,
  type ConversationClientBridge,
  type ConversationEventPage,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { useSessionController } from "../src/features/sessions/conversation/desktop-session-controller";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import { CodexSessions } from "../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../packages/backend/src/commands";
import { ConversationReadStates } from "../../../packages/backend/src/conversation-read-state";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import { readManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { rpcFailure } from "../../../packages/backend/src/rpc";
import { readSessionHistory } from "../../../packages/backend/src/session-history-errors";
import * as sessionLogReader from "../../../packages/backend/src/session-log-reader";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";

const threadId = "0aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  cleanup();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function rolloutMessage(label: string, index: number) {
  return {
    type: "response_item",
    payload: {
      type: "message",
      id: `item-${index}`,
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text: `${label} ${index}` }],
      internal_chat_message_metadata_passthrough: { turn_id: `turn-${index}` },
    },
  };
}

function fixture() {
  vi.spyOn(CodexRuntimePreflight.prototype, "check").mockResolvedValue({
    executable: "/fixture/codex",
    reason: null,
  });
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-unwritten-thread-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"),
    workspace = path.join(root, "project"),
    bin = path.join(root, "bin");
  for (const directory of [home, workspace, bin]) mkdirSync(directory);
  // Resolution uses this isolated executable; its contents must never run.
  const executable = path.join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(executable, "offline fixture must not execute\n");
  chmodSync(executable, 0o700);
  const environment = { CODEX_HOME: home, HOME: root, USERPROFILE: root, PATH: bin };
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-11-09T00:00:00Z",
  );
  // Codex's state database exists but has no row for a started thread until its first message.
  const database = new DatabaseSync(path.join(home, "state_1.sqlite"));
  cleanups.push(() => database.close());
  database.exec(
    "CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,thread_source TEXT)",
  );
  const commands = new Commands();
  vi.spyOn(commands, "run").mockRejectedValue(new Error("unexpected-native-command"));
  cleanups.push(() => commands.close());
  const readers = new SessionReaders(store.sessions, commands, environment, {} as CursorBridge);
  cleanups.push(() => readers.close());

  class OfflineAppServer extends EventEmitter {
    connected = true;
    async request(method: string, _params: unknown, onDispatch?: () => void): Promise<unknown> {
      onDispatch?.();
      if (method === "model/list")
        return { data: [{ model: "model-a", isDefault: true, supportedReasoningEfforts: [] }] };
      if (method === "thread/goal/get") return { goal: null };
      if (method === "skills/list") return { data: [] };
      if (method === "thread/start")
        return {
          thread: { id: threadId, cwd: workspace, turns: [], status: { type: "idle" } },
          cwd: workspace,
          model: "model-a",
          reasoningEffort: null,
          serviceTier: null,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: true,
          },
        };
      throw new Error(`unexpected-offline-request:${method}`);
    }
    respond(): void {
      throw new Error("unexpected-offline-response");
    }
    async close(): Promise<void> {
      this.connected = false;
      this.emit("close");
    }
  }
  const app = new OfflineAppServer();
  vi.spyOn(CodexAppServerSession, "start").mockResolvedValue(
    app as unknown as CodexAppServerSession,
  );
  const web = new WebReadRequests(store, readers, root, () => 0n, environment);
  cleanups.push(async () => {
    web.close();
    await app.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  async function create() {
    const result = (await web.managedLifecycle({
      operation: "create",
      requestId: randomUUID(),
      deviceId: "fixture",
      workspaceId: "workspace",
      policyId: "workspace-write-on-request",
    })) as { sessionId: string };
    expect(result).toMatchObject({ accepted: true, completed: true });
    return result.sessionId;
  }
  /** What Codex writes with the first message: the state row and the rollout header. */
  const rollout = path.join(home, "rollout.jsonl");
  function writeRollout(headerId: string, entries: Record<string, unknown>[], file = rollout) {
    writeFileSync(
      file,
      [{ type: "session_meta", payload: { id: headerId, cwd: workspace } }, ...entries]
        .map((entry) => JSON.stringify(entry) + "\n")
        .join(""),
    );
  }
  function writeThread(headerId = threadId, entries: Record<string, unknown>[] = []) {
    writeRollout(headerId, entries);
    database
      .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
      .run(threadId, rollout, workspace, "Fixture", "cli", "user");
  }
  function readStates() {
    const states = new ConversationReadStates(
      store,
      readers,
      root,
      environment,
      () => null,
      () => {},
      () => false,
    );
    cleanups.push(() => states.close());
    return states;
  }
  return {
    root,
    database,
    rollout,
    web,
    create,
    writeThread,
    appendRollout(entry: Record<string, unknown>) {
      appendFileSync(rollout, JSON.stringify(entry) + "\n");
    },
    replaceRollout(entries: Record<string, unknown>[], samePath: boolean) {
      const replacement = path.join(home, "replacement.jsonl");
      writeRollout(threadId, entries, replacement);
      if (samePath) renameSync(replacement, rollout);
      else
        database.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(replacement, threadId);
    },
    rewriteRollout(entries: Record<string, unknown>[]) {
      const { dev, ino, size } = statSync(rollout);
      writeRollout(threadId, entries);
      expect(statSync(rollout)).toMatchObject({ dev, ino, size });
    },
    aliasRolloutDirectory() {
      const alias = path.join(root, "rollout-alias");
      symlinkSync(home, alias, "junction");
      database
        .prepare("UPDATE threads SET rollout_path=? WHERE id=?")
        .run(path.join(alias, path.basename(rollout)), threadId);
    },
    compressRollout() {
      writeFileSync(`${rollout}.zst`, zstdCompressSync(readFileSync(rollout)));
      rmSync(rollout);
    },
    clearRollout: () => writeRollout(threadId, []),
    readStates,
    reopen() {
      const next = new WebReadRequests(store, readers, root, () => 0n, environment);
      cleanups.push(() => next.closeAsync());
      return next;
    },
  };
}

async function selectedReader(sessionId: string, initial: WebReadRequests) {
  let runtime = initial;
  let stream: SessionStreamHandlers | undefined;
  const bridge: ConversationClientBridge = {
    async request<T>(path: string) {
      const [operation, query] = path.split("?");
      const result =
        operation === "access"
          ? {
              status: "approved",
              protocolVersion: 2,
              csrfToken: "fixture",
              bootId: "fixture",
              experimentalEnabled: true,
              device: { id: "desktop-local", send: true, approve: true, manage: true },
            }
          : operation === "catalog"
            ? {
                indexEnabled: true,
                sessions: [
                  {
                    id: sessionId,
                    agent: "codex",
                    workspace_id: "workspace",
                    availability: "readable",
                    archived: false,
                    sidechain: false,
                  },
                ],
              }
            : operation === "events"
              ? await runtime.request({
                  operation,
                  sessionId,
                  cursor: new URLSearchParams(query).get("cursor"),
                  limit: 1,
                })
              : operation === "live"
                ? await runtime.request({ operation, sessionId, experimentalEnabled: true })
                : {};
      return result as T;
    },
    stream(id, handlers) {
      if (id === sessionId) stream = handlers;
      return () => {
        if (stream === handlers) stream = undefined;
      };
    },
    uploadAttachment: vi.fn(),
  };
  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  let view!: ReturnType<typeof renderHook<ReturnType<typeof useSessionController>, unknown>>;
  await act(async () => {
    view = renderHook(() => useSessionController({ client, embedded: true }));
  });
  await act(async () => view.result.current.choose(sessionId));
  return {
    view,
    useRuntime(next: WebReadRequests) {
      runtime = next;
    },
    async receive(hub: SessionStreamHub) {
      const result = await hub.subscribe(sessionId);
      await act(async () => {
        for (const frame of result.events) stream!.event("session-event", JSON.stringify(frame));
      });
      return result.events[0]!.payload;
    },
  };
}

describe("a Codex thread started by AgentKib before its first message", () => {
  it("reads the new session's history before Codex writes the thread", async () => {
    const f = fixture();
    const sessionId = await f.create();
    expect(readManagedRecord(f.root, sessionId)).toMatchObject({ native_id: threadId });

    await expect(
      f.web.request({ operation: "events", sessionId, limit: 50 }),
    ).resolves.toMatchObject({ events: expect.any(Array) });
  });

  it("has nothing to read before Codex writes the thread", async () => {
    const f = fixture();
    const sessionId = await f.create();

    await expect(f.readStates().get(sessionId, "local")).resolves.toMatchObject({
      status: "read",
      freshness: "current",
      firstUnread: null,
      latestResult: null,
    });
  });

  it("still refuses a written thread whose rollout belongs to another thread", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread("11111111-2222-4333-8444-555555555555");

    await expect(f.web.request({ operation: "events", sessionId, limit: 50 })).rejects.toThrow(
      "unverified-session-identity",
    );
  });

  it("reads the history once Codex has written a matching thread", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread();

    await expect(
      f.web.request({ operation: "events", sessionId, limit: 50 }),
    ).resolves.toMatchObject({ events: expect.any(Array) });
  });

  describe.each(["connected", "reopened"] as const)("%s managed history", (mode) => {
    it.each([
      ["exclusive lock", REMOTE_ERROR_CODES.operationBusy],
      ["removed index row", REMOTE_ERROR_CODES.historyReadMissing],
      ["damaged index", REMOTE_ERROR_CODES.transcriptUnreadable],
      ["missing index table", REMOTE_ERROR_CODES.transcriptUnreadable],
      ["missing rollout", REMOTE_ERROR_CODES.historyReadMissing],
      ["damaged rollout header", REMOTE_ERROR_CODES.transcriptUnreadable],
    ] as const)("preserves the reason for %s", async (failure, reason) => {
      const f = fixture();
      const sessionId = await f.create();
      f.writeThread(threadId, [rolloutMessage("Before", 1), rolloutMessage("Before", 2)]);
      if (mode === "reopened") await f.web.closeAsync();
      const runtime = mode === "connected" ? f.web : f.reopen();
      const read = () =>
        readSessionHistory(() => runtime.request({ operation: "events", sessionId, limit: 1 }));
      // The connected lane has seen the persisted thread. The reopened lane
      // must distinguish the failure without a successful read in that runtime.
      const before = mode === "connected" ? ((await read()) as ConversationEventPage) : undefined;
      if (failure === "exclusive lock") {
        f.database.exec("BEGIN EXCLUSIVE");
        try {
          const start = performance.now();
          await expect(read()).rejects.toMatchObject({ message: reason });
          expect(performance.now() - start).toBeLessThan(500);
        } finally {
          f.database.exec("ROLLBACK");
        }
        if (before) await expect(read()).resolves.toEqual(before);
        else await expect(read()).resolves.toMatchObject({ events: [{ content: "Before 2" }] });
        return;
      }
      if (failure === "removed index row")
        f.database.prepare("DELETE FROM threads WHERE id=?").run(threadId);
      else if (failure === "damaged index")
        writeFileSync(path.join(f.root, "home", "state_2.sqlite"), "not a SQLite database");
      else if (failure === "missing index table") f.database.exec("DROP TABLE threads");
      else if (failure === "missing rollout") rmSync(f.rollout);
      else writeFileSync(f.rollout, "{invalid header}\n");
      await expect(read()).rejects.toMatchObject({ message: reason });
    });
  });

  it("keeps already displayed history when the rollout skips a damaged row", async () => {
    const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
    cleanups.push(() => dom.teardown(globalThis));
    const f = fixture();
    const sessionId = await f.create();
    const message = (id: string) => ({
      type: "response_item",
      payload: {
        type: "message",
        id,
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: id }],
        internal_chat_message_metadata_passthrough: { turn_id: `turn-${id}` },
      },
    });
    f.writeThread(threadId, [message("visible in snapshot"), message("previously verified")]);
    await f.web.closeAsync();
    const runtime = f.reopen();
    const reader = await selectedReader(sessionId, runtime);
    const loaded = () => reader.view.result.current.page?.events.map(({ content }) => content);
    expect(loaded()).toEqual(["previously verified"]);
    const initialScope = reader.view.result.current.page?.block_source_scope;
    expect(initialScope).toEqual(expect.any(String));

    const rollout = path.join(f.root, "home", "rollout.jsonl");
    const [header, kept] = readFileSync(rollout, "utf8").split("\n");
    writeFileSync(rollout, `${header}\n${kept}\n{"type":"response_item","payload":\n`);
    const partial = (await runtime.request({
      operation: "events",
      sessionId,
      limit: 50,
    })) as ConversationEventPage;
    expect(partial).toMatchObject({
      block_source_scope: initialScope,
      next_cursor: null,
      warnings: expect.arrayContaining(["TRANSCRIPT_DAMAGED_LINES"]),
      events: [{ content: "visible in snapshot" }],
    });

    const hub = new SessionStreamHub(
      "same-runtime",
      async () => ({
        live: await runtime.request({ operation: "live", sessionId, experimentalEnabled: true }),
        ...snapshotHistoryFromPage(partial, f.root, sessionId),
      }),
      () => {},
    );
    cleanups.push(() => hub.close());
    const snapshot = await reader.receive(hub);
    expect(loaded()).toContain("previously verified");
    expect(loaded()).toContain("visible in snapshot");
    expect(snapshot).toMatchObject({
      blockSourceScope: initialScope,
      preserveItemsOutsideCoverage: true,
      authoritativeTurnIds: [],
    });
  });

  it.each(["different path", "same path", "same inode"] as const)(
    "retains history on append and retires the source when the rollout is replaced using %s",
    async (replacement) => {
      const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
      cleanups.push(() => dom.teardown(globalThis));
      const f = fixture();
      const sessionId = await f.create();
      const rows = (label: string, length = 7) =>
        Array.from({ length }, (_, i) => rolloutMessage(label, i + 1));
      f.writeThread(threadId, rows("Old"));
      await f.web.closeAsync();
      const runtime = f.reopen();
      const hub = new SessionStreamHub(
        "same-runtime",
        async () => ({
          live: await runtime.request({ operation: "live", sessionId, experimentalEnabled: true }),
          ...snapshotHistoryFromPage(
            await runtime.request({ operation: "events", sessionId, limit: 1 }),
            f.root,
            sessionId,
          ),
        }),
        () => {},
      );
      cleanups.push(() => hub.close());
      const reader = await selectedReader(sessionId, runtime);
      const first = await reader.receive(hub);
      expect(first).toMatchObject({ preserveItemsOutsideCoverage: true });
      await act(async () => reader.view.result.current.earlier());
      const oldCursor = reader.view.result.current.page?.next_cursor;
      expect(oldCursor).toEqual(expect.any(String));

      f.appendRollout(rolloutMessage("Old", 8));
      const appended = await reader.receive(hub);
      expect(appended.blockSourceScope).toBe(first.blockSourceScope);
      expect(reader.view.result.current.page?.events.map(({ content }) => content)).toEqual(
        expect.arrayContaining(["Old 7", "Old 8"]),
      );

      const newest = replacement === "same inode" ? 8 : 7;
      if (replacement === "same inode") f.rewriteRollout(rows("New", newest));
      else f.replaceRollout(rows("New"), replacement === "same path");
      const reread = Promise.withResolvers<void>();
      const request = runtime.request.bind(runtime);
      vi.spyOn(runtime, "request").mockImplementation(async (input) => {
        const value = await request(input);
        if (input.operation === "events" && input.cursor === null) reread.resolve();
        return value;
      });
      const next = await reader.receive(hub);
      expect(next).toMatchObject({ preserveItemsOutsideCoverage: true });
      expect(next.blockSourceScope).not.toBe(first.blockSourceScope);
      await act(async () => reread.promise);
      expect(reader.view.result.current.page?.block_source_scope).toBe(next.blockSourceScope);
      expect(reader.view.result.current.page?.next_cursor).not.toBe(oldCursor);
      expect(reader.view.result.current.page?.events.map(({ content }) => content)).toEqual([
        `New ${newest}`,
      ]);
      await act(async () => reader.view.result.current.earlier());
      expect(reader.view.result.current.page?.events.map(({ content }) => content)).toEqual([
        ...Array.from({ length: 4 }, (_, i) => `New ${newest - 3 + i}`),
      ]);
    },
  );

  it.each(["direct path", "directory alias"])(
    "keeps managed scope and displayed pages after native idle compression via %s",
    async (source) => {
      const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
      cleanups.push(() => dom.teardown(globalThis));
      const f = fixture();
      const sessionId = await f.create();
      f.writeThread(
        threadId,
        Array.from({ length: 7 }, (_, i) => rolloutMessage("Original", i + 1)),
      );
      if (source === "directory alias") f.aliasRolloutDirectory();
      await f.web.closeAsync();
      const runtime = f.reopen();
      const req = { operation: "events", sessionId, limit: 1 };
      const firstPage = (await runtime.request(req)) as ConversationEventPage;
      const hub = new SessionStreamHub(
        "same-runtime",
        async () => ({
          live: await runtime.request({ operation: "live", sessionId, experimentalEnabled: true }),
          ...snapshotHistoryFromPage(await runtime.request(req), f.root, sessionId),
        }),
        () => {},
      );
      cleanups.push(() => hub.close());
      const reader = await selectedReader(sessionId, runtime);
      const before = await reader.receive(hub);
      expect(before).toMatchObject({ preserveItemsOutsideCoverage: true });
      await act(async () => reader.view.result.current.earlier());
      const loaded = () => reader.view.result.current.page?.events.map(({ content }) => content);
      expect(loaded()).toEqual(["Original 4", "Original 5", "Original 6", "Original 7"]);

      const cursor = reader.view.result.current.page?.next_cursor;
      expect(cursor).toEqual(expect.any(String));
      f.compressRollout();
      const afterPage = (await runtime.request(req)) as ConversationEventPage;
      expect.soft(afterPage.block_source_scope).toBe(firstPage.block_source_scope);
      expect.soft(afterPage.events).toEqual(firstPage.events);
      const currentRead = Promise.withResolvers<void>();
      const request = runtime.request.bind(runtime);
      const reads = vi.spyOn(runtime, "request").mockImplementation(async (input) => {
        const value = await request(input);
        if (input.operation === "events" && input.cursor === null) currentRead.resolve();
        return value;
      });
      const after = await reader.receive(hub);
      if (after.blockSourceScope !== before.blockSourceScope) {
        await act(async () => currentRead.promise);
      }
      expect.soft(after.blockSourceScope).toBe(before.blockSourceScope);
      expect(loaded()).toEqual(["Original 4", "Original 5", "Original 6", "Original 7"]);
      expect(reader.view.result.current.page?.next_cursor).toBe(cursor);
      reads.mockClear();
      await act(async () => reader.view.result.current.earlier());
      const eventReads = reads.mock.calls.flatMap(([input]) =>
        input.operation === "events" ? [input.cursor] : [],
      );
      expect(eventReads[0]).toBe(cursor);
      expect(eventReads).not.toContain(null);
      expect(loaded()).toEqual(Array.from({ length: 7 }, (_, i) => `Original ${i + 1}`));
    },
  );

  it.each([true, false])(
    "keeps a cursor and scope across append and compression (append observed: %s)",
    async (observed) => {
      const f = fixture();
      const sessionId = await f.create();
      f.writeThread(
        threadId,
        Array.from({ length: 7 }, (_, i) => rolloutMessage("Original", i + 1)),
      );
      await f.web.closeAsync();
      const runtime = f.reopen();
      const request = { operation: "events", sessionId, limit: 1 };
      const firstPage = (await runtime.request(request)) as ConversationEventPage;
      expect(firstPage.next_cursor).toEqual(expect.any(String));
      f.appendRollout(rolloutMessage("Original", 8));
      if (observed) {
        expect(await runtime.request(request)).toMatchObject({
          block_source_scope: firstPage.block_source_scope,
        });
      }
      f.compressRollout();
      expect(await runtime.request(request)).toMatchObject({
        block_source_scope: firstPage.block_source_scope,
        events: [{ content: "Original 8" }],
      });
      expect(await runtime.request({ ...request, cursor: firstPage.next_cursor })).toMatchObject({
        events: [{ content: "Original 6" }],
      });
    },
  );

  it("retires an old cursor when a compressed rollout replaces its logical prefix", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread(threadId, [rolloutMessage("Old", 1), rolloutMessage("Old", 2)]);
    await f.web.closeAsync();
    const runtime = f.reopen();
    const request = { operation: "events", sessionId, limit: 1 };
    const firstPage = (await runtime.request(request)) as ConversationEventPage;
    expect(firstPage.next_cursor).toEqual(expect.any(String));
    f.rewriteRollout([rolloutMessage("New", 1), rolloutMessage("New", 2)]);
    f.appendRollout(rolloutMessage("New", 3));
    f.compressRollout();
    const replaced = (await runtime.request(request)) as ConversationEventPage;
    expect(replaced.events).toMatchObject([{ content: "New 3" }]);
    expect(replaced.block_source_scope).not.toBe(firstPage.block_source_scope);
    await expect(runtime.request({ ...request, cursor: firstPage.next_cursor })).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
  });

  it("uses the selected newer native index when an older index still contains the same thread", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread(threadId, [rolloutMessage("Old", 1)]);
    const home = path.join(f.root, "home");
    const earlier = path.join(home, "rollout.jsonl");
    const latest = path.join(home, "new-rollout.jsonl");
    writeFileSync(latest, readFileSync(earlier, "utf8").replace("Old 1", "New 1"));
    const latestIndex = new DatabaseSync(path.join(home, "state_2.sqlite"));
    try {
      latestIndex.exec(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, source TEXT, thread_source TEXT)",
      );
      latestIndex
        .prepare("INSERT INTO threads VALUES (?,?,?,?,?,?)")
        .run(threadId, latest, path.join(f.root, "project"), "Fixture", "cli", "user");
    } finally {
      latestIndex.close();
    }
    await f.web.closeAsync();
    const runtime = f.reopen();
    await expect(
      runtime.request({ operation: "events", sessionId, limit: 1 }),
    ).resolves.toMatchObject({
      events: [{ content: "New 1" }],
    });
  });

  it("fails promptly without retiring a cursor when the native index locks after directory verification", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread(threadId, [rolloutMessage("Old", 1), rolloutMessage("Old", 2)]);
    await f.web.closeAsync();
    const runtime = f.reopen();
    const request = { operation: "events", sessionId, limit: 1 };
    const original = (await runtime.request(request)) as ConversationEventPage;
    expect(original.next_cursor).toEqual(expect.any(String));
    const readPreviousPage = () =>
      readSessionHistory(() => runtime.request({ ...request, cursor: original.next_cursor! }));

    const busy = new DatabaseSync(path.join(f.root, "home", "state_1.sqlite"));
    try {
      const read = SessionPaging.prototype.readTranscript;
      let pageRead = false;
      vi.spyOn(SessionPaging.prototype, "readTranscript").mockImplementationOnce(async function (
        this: SessionPaging,
        ...args
      ) {
        const page = await read.apply(this, args);
        pageRead = true;
        return page;
      });
      const verify = CodexSessions.prototype.indexedHistoryRollout;
      const verifyIndex = vi
        .spyOn(CodexSessions.prototype, "indexedHistoryRollout")
        .mockImplementation(function (this: CodexSessions, ...args) {
          if (pageRead) {
            pageRead = false;
            busy.exec("BEGIN EXCLUSIVE");
          }
          return verify.apply(this, args);
        });
      const start = performance.now();
      const refused = await readPreviousPage().catch((error: unknown) => rpcFailure("read", error));
      const elapsed = performance.now() - start;
      expect(busy.isTransaction).toBe(true);
      expect(verifyIndex).toHaveBeenCalledTimes(3);
      expect.soft(elapsed).toBeLessThan(500);
      expect(refused).toMatchObject({
        error: { code: -32000, data: { detail: REMOTE_ERROR_CODES.operationBusy } },
      });
      expect(refused).not.toHaveProperty("error.data.reason");
    } finally {
      busy.close();
    }
    expect(await readPreviousPage()).toMatchObject({
      block_source_scope: original.block_source_scope,
      events: [{ content: "Old 1" }],
    });
  }, 10_000);

  it("keeps an old cursor when the rollout only appends during proof collection", async () => {
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread(threadId, [rolloutMessage("Old", 1), rolloutMessage("Old", 2)]);
    await f.web.closeAsync();
    const runtime = f.reopen();
    const request = { operation: "events", sessionId, limit: 1 };
    const original = (await runtime.request(request)) as ConversationEventPage;
    expect(original.next_cursor).toEqual(expect.any(String));
    const verify = sessionLogReader.isSessionLogVersion;
    const appended = vi
      .spyOn(sessionLogReader, "isSessionLogVersion")
      .mockImplementationOnce((...args) => {
        f.appendRollout(rolloutMessage("Old", 3));
        return verify(...args);
      });
    const readPreviousPage = () =>
      readSessionHistory(() => runtime.request({ ...request, cursor: original.next_cursor! }));
    const result = await readPreviousPage().catch((error: unknown) => rpcFailure("read", error));
    expect(appended).toHaveBeenCalled();
    expect(result).toMatchObject({
      error: { data: { detail: REMOTE_ERROR_CODES.historyReadFailed } },
    });
    expect(await readPreviousPage()).toMatchObject({
      block_source_scope: original.block_source_scope,
      events: [{ content: "Old 1" }],
    });
  });

  it.each(["index change", "in-place rewrite", "compression"] as const)(
    "checks native history continuity after %s during a read",
    async (change) => {
      const f = fixture();
      const sessionId = await f.create();
      f.writeThread(threadId, [rolloutMessage("Old", 1), rolloutMessage("Old", 2)]);
      await f.web.closeAsync();
      const runtime = f.reopen();
      const request = { operation: "events", sessionId, limit: 1 };
      const original = (await runtime.request(request)) as ConversationEventPage;
      expect(original.block_source_scope).toEqual(expect.any(String));
      expect(original.next_cursor).toEqual(expect.any(String));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const read = SessionPaging.prototype.readTranscript;
      vi.spyOn(SessionPaging.prototype, "readTranscript").mockImplementationOnce(async function (
        this: SessionPaging,
        ...args
      ) {
        const page = await read.apply(this, args);
        entered.resolve();
        await release.promise;
        return page;
      });
      const previous = () =>
        readSessionHistory(() => runtime.request({ ...request, cursor: original.next_cursor! }));
      const inFlight = previous().catch((error: unknown) => rpcFailure("read", error));
      await entered.promise;
      try {
        if (change === "index change") f.replaceRollout([], false);
        else if (change === "compression") f.compressRollout();
        else f.rewriteRollout([rolloutMessage("New", 1), rolloutMessage("New", 2)]);
      } finally {
        release.resolve();
      }
      const result = await inFlight;
      if (change === "compression") {
        const oldPage = {
          block_source_scope: original.block_source_scope,
          events: [{ content: "Old 1" }],
        };
        if (result && typeof result === "object" && "error" in result) {
          expect(result).toMatchObject({
            error: { data: { detail: REMOTE_ERROR_CODES.historyReadFailed } },
          });
          expect(result).not.toHaveProperty("error.data.reason");
        } else {
          expect(result).toMatchObject(oldPage);
        }
        expect(await previous()).toMatchObject(oldPage);
        expect(await runtime.request(request)).toMatchObject({
          block_source_scope: original.block_source_scope,
          events: [{ content: "Old 2" }],
        });
        return;
      }

      expect(result).toMatchObject({
        error: {
          code: -32000,
          data: {
            detail: REMOTE_ERROR_CODES.transcriptCursorInvalid,
            reason: REMOTE_ERROR_CODES.transcriptCursorStale,
          },
        },
      });
      const latest = (await runtime.request(request)) as ConversationEventPage;
      expect(latest.events).toEqual(
        change === "index change" ? [] : [expect.objectContaining({ content: "New 2" })],
      );
      expect(latest.block_source_scope).toEqual(expect.any(String));
      expect(latest.block_source_scope).not.toBe(original.block_source_scope);
    },
  );

  it("replaces only the subscriber that receives a new verified host source", async () => {
    // Keep Vite's Node environment for the real SQLite provider. Only the
    // selected-reader fixture needs a document.
    const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
    cleanups.push(() => dom.teardown(globalThis));
    const f = fixture();
    const sessionId = await f.create();
    f.writeThread(
      threadId,
      Array.from({ length: 7 }, (_, i) => ({
        type: "response_item",
        payload: {
          type: "message",
          id: `item-${i}`,
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: `Native reply ${i + 1}` }],
          internal_chat_message_metadata_passthrough: { turn_id: `turn-${i}` },
        },
      })),
    );
    await f.web.closeAsync();
    const initial = f.reopen();
    const streamFrom = (runtime: WebReadRequests, boot: string) => {
      const hub = new SessionStreamHub(
        boot,
        async () => ({
          live: await runtime.request({ operation: "live", sessionId, experimentalEnabled: true }),
          ...snapshotHistoryFromPage(
            await runtime.request({ operation: "events", sessionId, limit: 1 }),
            f.root,
            sessionId,
          ),
        }),
        () => {},
      );
      cleanups.push(() => hub.close());
      return hub;
    };
    const before = streamFrom(initial, "original-runtime");
    const replaced = await selectedReader(sessionId, initial);
    const unaffected = await selectedReader(sessionId, initial);
    for (const reader of [replaced, unaffected]) {
      const snapshot = await reader.receive(before);
      expect(snapshot).toMatchObject({
        blockSourceScope: expect.any(String),
        preserveItemsOutsideCoverage: true,
        items: [{ block_identity: { scope: snapshot.blockSourceScope } }],
      });
      const latest = reader.view.result.current.page?.events ?? [];
      await act(async () => reader.view.result.current.earlier());
      const loaded = reader.view.result.current.page?.events ?? [];
      expect(loaded.length).toBeGreaterThan(latest.length);
      expect(loaded.at(-1)?.content).toBe("Native reply 7");
      expect(loaded[0]?.content).not.toBe("Native reply 1");
      expect(reader.view.result.current.page?.next_cursor).toEqual(expect.any(String));
    }
    const unaffectedPage = structuredClone(unaffected.view.result.current.page);

    f.clearRollout();
    const restarted = f.reopen();
    replaced.useRuntime(restarted);
    const empty = await replaced.receive(streamFrom(restarted, "replacement-runtime"));
    expect(empty).toMatchObject({ blockSourceScope: expect.any(String), items: [] });
    expect(empty.blockSourceScope).not.toBe(unaffectedPage?.block_source_scope);
    expect(replaced.view.result.current.page?.events).toEqual([]);
    expect(replaced.view.result.current.page?.next_cursor ?? null).toBeNull();
    expect(unaffected.view.result.current.page).toEqual(unaffectedPage);
  });
});
