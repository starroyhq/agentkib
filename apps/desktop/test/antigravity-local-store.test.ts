// @vitest-environment node
import { SESSION_HISTORY_LIMITS, SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import { AsyncResource } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import {
  AntigravityHistory,
  antigravityLocalRef,
} from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import {
  AntigravityWriter,
  antigravityWriterPresent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import * as resolution from "../../../packages/backend/src/command-resolution";
import { Commands } from "../../../packages/backend/src/commands";
import { executeHandoffRead } from "../../../packages/backend/src/handoff-read-tasks";
import { HandoffWork } from "../../../packages/backend/src/handoff-work";
import { readHistorySearchSource } from "../../../packages/backend/src/history-search-source";
import {
  HistorySearchStore,
  type SearchSession,
} from "../../../packages/backend/src/history-search-store";
import { HistorySearchWorker } from "../../../packages/backend/src/history-search-worker";
import { prepareSessionHandoff } from "../../../packages/backend/src/session-continuation";
import { planSessionHandoff } from "../../../packages/backend/src/session-handoff-plan";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { continueNativeImport } from "../../../packages/backend/src/session-native-import-owner";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";
import { TaskContext } from "../../../packages/backend/src/task-executor";
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const ID = "12345678-1234-1234-1234-123456789abc";
const SECOND = "12345678-1234-1234-1234-123456789abd";
function varint(input: number | bigint): Buffer {
  let value = BigInt(input);
  const bytes: number[] = [];
  do {
    const byte = Number(value & 127n);
    value >>= 7n;
    bytes.push(value ? byte | 128 : byte);
  } while (value);
  return Buffer.from(bytes);
}
function field(number: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}
function summary(id: string, workspace: string, title = "Synthetic title") {
  return Buffer.concat([
    field(1, title),
    field(4, id),
    field(3, Buffer.concat([varint(8), varint(1_790_000_000)])),
    field(9, field(1, pathToFileURL(workspace).href)),
  ]);
}
function fixture() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "antigravity-local-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace);
  const app = path.join(home, ".gemini/antigravity"),
    ide = path.join(home, ".gemini/antigravity-ide");
  for (const root of [app, ide]) mkdirSync(path.join(root, "conversations"), { recursive: true });
  const file = path.join(app, "conversation_summaries.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB);
 CREATE TABLE conversations_fts(conversation_id TEXT,chunk_index INTEGER,chunk_first_step INTEGER,chunk_last_step INTEGER,user_body TEXT,agent_body TEXT,user_step_byte_offsets BLOB,agent_step_byte_offsets BLOB);`);
  function add(id = ID, w = workspace) {
    writeFileSync(path.join(app, `conversations/${id}.pb`), Buffer.from([10, 255, 14]));
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)").run(
      id,
      "",
      JSON.stringify([pathToFileURL(w).href]),
      "2026-11-10T00:00:00Z",
      summary(id, w),
    );
  }
  function chunk(
    id = ID,
    values = {
      user: "你好\nSecond",
      agent: "Reply\nDone",
      userOffsets: [
        [0, 0],
        [2, 7],
      ],
      agentOffsets: [
        [1, 0],
        [3, 6],
      ],
    },
  ) {
    db.prepare("INSERT INTO conversations_fts VALUES(?,0,0,3,?,?,?,?)").run(
      id,
      values.user,
      values.agent,
      Buffer.from(JSON.stringify(values.userOffsets)),
      Buffer.from(JSON.stringify(values.agentOffsets)),
    );
  }
  const store = new AntigravityLocalStore({ HOME: home });
  cleanup.push(() => {
    if (db.isOpen) db.close();
  });
  return { home, workspace, app, ide, file, db, store, add, chunk };
}
function replayFixture(
  f: ReturnType<typeof fixture>,
  other: string,
  options: { nativeId?: string; reply?: string; updates?: Record<string, unknown>[] } = {},
) {
  const log = path.join(f.home, "acp.log");
  const script = path.join(f.home, "agy");
  writeFileSync(
    script,
    `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const log = ${JSON.stringify(log)};
const id = ${JSON.stringify(options.nativeId ?? ID)};
const cwd = ${JSON.stringify(f.workspace)};
const other = ${JSON.stringify(other)};
const replyFile = ${JSON.stringify(options.reply ?? null)};
const updates = ${JSON.stringify(options.updates ?? [])};
const send = (frame) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...frame}) + '\\n');
readline.createInterface({input:process.stdin}).on('line', (line) => {
  const request = JSON.parse(line);
  const reply = result => send({id:request.id, result});
  const method = request.method;
  fs.appendFileSync(log, method + '\\n');
  if (method === 'initialize') reply({protocolVersion:1, agentInfo:{name:'Antigravity ACP Server',version:'1.5.14'}, agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}});
  if (method === 'session/list') reply({sessions:[{sessionId:id,cwd,title:'App thread'},...(cwd === other ? [] : [{sessionId:id,cwd:other,title:'Other thread'}])]});
  if (method === 'session/load') {
const own = request.params.cwd === cwd;
for (const [sessionUpdate, text] of [['user_message_chunk', own ? '你好' : 'Foreign'], ['agent_message_chunk', own ? (replyFile ? fs.readFileSync(replyFile, 'utf8') : 'Replay answer') : 'Foreign reply']])
  send({method:'session/update',params:{sessionId:id,update:{sessionUpdate,content:{type:'text',text}}}});
for (const update of updates) send({method:'session/update',params:{sessionId:id,update}});
reply({});
  }
});
`,
    { mode: 0o700 },
  );
  const environment = {
    HOME: f.home,
    PATH: f.home,
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    AGENTKIB_ANTIGRAVITY_ACP_BIN: script,
  };
  return { environment, log };
}

function addDefaultCliRecords(
  f: ReturnType<typeof fixture>,
  rows: Array<{ id: string; workspace: string; title: string; raw?: Uint8Array }>,
) {
  const root = path.join(f.home, ".gemini/antigravity-cli");
  mkdirSync(path.join(root, "conversations"), { recursive: true });
  const summary = path.join(root, "conversation_summaries.db");
  const db = new DatabaseSync(summary);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB)",
    );
    const add = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)");
    for (const { id, workspace, title, raw } of rows) {
      add.run(
        id,
        title,
        JSON.stringify([pathToFileURL(workspace).href]),
        "2026-11-10T00:00:00Z",
        raw ?? null,
      );
      const trajectory = new DatabaseSync(path.join(root, "conversations", id + ".db"));
      try {
        trajectory.exec("CREATE TABLE steps(uid TEXT PRIMARY KEY)");
      } finally {
        trajectory.close();
      }
    }
  } finally {
    db.close();
  }
  return { root, summary };
}

function defaultCliSearchInput(
  f: ReturnType<typeof fixture>,
  nativeId: string,
  environment: NodeJS.ProcessEnv,
) {
  const backend = new BackendStore(path.join(f.home, "search-state.db"));
  cleanup.push(() => backend.close());
  const workspaceId = "workspace";
  const identitySalt = backend.sessions.identitySalt();
  const sessionId = backend.sessions.id("antigravity", nativeId);
  const source = {
    sessionId,
    summary: {
      id: sessionId,
      agent: "antigravity" as const,
      workspace_id: workspaceId,
      title: "Default CLI history",
      created_at: null,
      updated_at: null,
      git_branch: null,
      availability: "readable" as const,
      origin: "interactive" as const,
      archived: false,
      message_count: null,
      sidechain: false,
      collection: null,
      spawned_by_session_id: null,
      forked_from_session_id: null,
    },
    workspacePath: f.workspace,
    environment,
    identitySalt,
    providerPolicyDataDir: f.home,
    profiles: [],
  };
  const session: SearchSession = {
    sessionId,
    workspaceId,
    agent: "antigravity",
    title: source.summary.title,
    updatedAt: null,
    archived: false,
    ownerKey: "synthetic-default-CLI-owner",
  };
  return { source, session };
}

describe("default CLI search identity and coverage", () => {
  it.runIf(process.platform !== "win32").each([
    { kind: "stable UUID", nativeId: ID },
    { kind: "UUID swapped after selection", nativeId: ID },
    { kind: "UUID replaced immediately before publish", nativeId: ID },
    { kind: "opaque ID without a file", nativeId: "synthetic-session" },
    { kind: "opaque ID with a decoy file", nativeId: "synthetic-session" },
    { kind: "unknown nested tool block", nativeId: ID },
    { kind: "missing nested tool type", nativeId: ID },
    { kind: "supported attachment exclusions", nativeId: ID },
  ])(
    "indexes the original source and reports its coverage for $kind",
    async ({ kind, nativeId }) => {
      const f = fixture();
      const swapped = kind === "UUID swapped after selection";
      const changedAtCommit = kind === "UUID replaced immediately before publish";
      const partial = kind === "unknown nested tool block" || kind === "missing nested tool type";
      const toolBlocks = [
        { type: "content", content: { type: "text", text: "Searchable tool reply" } },
        ...(kind === "unknown nested tool block"
          ? [{ type: "content", content: { type: "future", text: "UNKNOWN_TOOL_BODY" } }]
          : kind === "missing nested tool type"
            ? [{ type: "content", content: { text: "UNKNOWN_TOOL_BODY" } }]
            : []),
        { type: "content", content: { type: "image", data: "ATTACHMENT_BODY" } },
        {
          type: "content",
          content: {
            type: "resource",
            resource: { uri: "file:///fixture", text: "ATTACHMENT_BODY" },
          },
        },
      ];
      if (nativeId === ID || kind === "opaque ID with a decoy file")
        addDefaultCliRecords(f, [{ id: nativeId, workspace: f.workspace, title: "CLI" }]);
      const reply = path.join(f.home, "default-reply");
      writeFileSync(reply, "Original CLI answer");
      const { environment, log } = replayFixture(f, f.workspace, {
        nativeId,
        reply,
        updates: [
          { sessionUpdate: "tool_call", toolCallId: "t", title: "read" },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "t",
            status: "completed",
            content: toolBlocks,
          },
        ],
      });
      cleanup.push(() => vi.restoreAllMocks());
      vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
      const resolve = SessionReaders.prototype.resolve;
      const swap = () => {
        const root = path.join(f.home, ".gemini/antigravity-cli");
        renameSync(root, root + ".previous");
        addDefaultCliRecords(f, [{ id: nativeId, workspace: f.workspace, title: "CLI" }]);
        writeFileSync(reply, "Replacement CLI answer");
      };
      if (swapped)
        vi.spyOn(SessionReaders.prototype, "resolve").mockImplementationOnce(async function (
          this: SessionReaders,
          ...args
        ) {
          const source = await resolve.apply(this, args);
          expect(source.native.native_ref).toBe(nativeId);
          swap();
          return source;
        });
      const cache = new HistorySearchStore(path.join(f.home, "search-cache.db"), true);
      cleanup.push(() => cache.close());
      const { source, session } = defaultCliSearchInput(f, nativeId, environment);
      const { sessionId } = session;
      const generation = cache.begin(session);
      const index = async () => {
        let verifySource: (() => void) | undefined;
        const snapshot = await readHistorySearchSource(
          source,
          (record) => {
            cache.append(sessionId, generation, record, () => {});
          },
          {
            captureSourceVerification: (verify) => {
              verifySource = verify;
            },
          },
        );
        if (changedAtCommit) swap();
        verifySource?.();
        cache.finish(
          sessionId,
          generation,
          snapshot.sourceRevision,
          snapshot.status,
          snapshot.limitations,
        );
        return snapshot;
      };
      const query = (text: string) => cache.query({ query: text }, [sessionId], () => {});
      const loaded = () =>
        readFileSync(log, "utf8")
          .split("\n")
          .filter((method) => method === "session/load");
      if (swapped || changedAtCommit) {
        await expect(index()).rejects.toThrow("history-source-changed");
        expect(loaded()).toEqual(changedAtCommit ? ["session/load"] : []);
        expect(query("Original CLI answer").hits).toEqual([]);
        expect(query("Replacement CLI answer").hits).toEqual([]);
        return;
      }
      expect(await index()).toMatchObject({
        status: partial ? "partial" : "ready",
        limitations: partial ? ["unsupported-tool-content"] : [],
      });
      expect(loaded()).toEqual(["session/load"]);
      expect(query("Original CLI answer").hits).toHaveLength(1);
      expect(query("Searchable tool reply").hits).toHaveLength(1);
      expect(query("ATTACHMENT_BODY").hits).toEqual([]);
      expect(query("UNKNOWN_TOOL_BODY").hits).toEqual([]);
    },
  );

  it.runIf(process.platform === "darwin").each(["index", "locate", "references"] as const)(
    "rejects a source replacement at the packaged search worker's final %s check",
    async (operation) => {
      const f = fixture();
      const { root } = addDefaultCliRecords(f, [{ id: ID, workspace: f.workspace, title: "CLI" }]);
      const { environment, log } = replayFixture(f, f.workspace);
      const { source, session } = defaultCliSearchInput(f, ID, environment);
      const { sessionId } = session;
      const entry = path.join(f.home, "history-search-fixture.cjs");
      // Stub the platform probes in this isolated worker. The real ACP child and SQLite store
      // are used, and the native launch can only open this fixture's executable.
      writeFileSync(
        entry,
        `
const children = require('node:child_process');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const execFile = children.execFile;
children.execFile = (file, args, options, callback) => {
  if (file === '/usr/bin/codesign' && args.at(-1) === ${JSON.stringify(environment.AGENTKIB_ANTIGRAVITY_ACP_BIN)}) {
    queueMicrotask(() => callback(null, '', ''));
    return;
  }
  return execFile(file, args, options, callback);
};
const spawn = children.spawn;
children.spawn = (file, args, options) => {
  if (file !== '/bin/ps') return spawn(file, args, options);
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  queueMicrotask(() => {
    child.stdout.end('1 0 /fixture/launchd\\n');
    child.stderr.end();
    child.emit('close', 0);
  });
  return child;
};
require('node:module').syncBuiltinESMExports();
require(${JSON.stringify(path.resolve("dist-electron/backend-history-search.cjs"))});
`,
      );
      const cache = new HistorySearchWorker(
        path.join(f.home, "search-cache.db"),
        true,
        32 * 1024 * 1024,
        {
          workerFilename: entry,
        },
      );
      onTestFinished(() => cache.close());
      const scope = { owners: [session], allowedSessionIds: [sessionId] };
      const query = () =>
        cache.request<{ hits: Array<{ location: object }> }>("query", {
          ...scope,
          query: { query: "Replay answer" },
        });
      const replaceAfterVerification = () => {
        expect(readFileSync(log, "utf8")).toContain("session/load");
        renameSync(root, root + ".previous");
        addDefaultCliRecords(f, [{ id: ID, workspace: f.workspace, title: "CLI" }]);
        return true;
      };
      const options = { verify: replaceAfterVerification };
      if (operation === "index") {
        await expect(cache.request("index", { session, source }, options)).rejects.toThrow(
          "history-source-changed",
        );
        expect((await query()).hits).toEqual([]);
      } else {
        await cache.request("index", { session, source });
        const { hits } = await query();
        expect(hits).toHaveLength(1);
        const location = hits[0]!.location;
        const locate = { ...scope, location, source };
        if (operation === "locate") {
          await expect(cache.request("locate", locate, options)).rejects.toThrow(
            "history-source-changed",
          );
        } else {
          const record = await cache.request<{ contentHash: string; content: string }>(
            "locate",
            locate,
          );
          const references = [
            { ...location, contentHash: record.contentHash, start: 0, end: record.content.length },
          ];
          await expect(
            cache.request(
              "references",
              { ...scope, references, sources: { [sessionId]: source } },
              options,
            ),
          ).rejects.toThrow("history-source-changed");
        }
      }
      expect(existsSync(root + ".previous")).toBe(true);
    },
  );
});

function useDefaultCliListing(f: ReturnType<typeof fixture>, revision = () => 1) {
  const history = new AntigravityHistory(
    { HOME: f.home, AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
    { providerPolicy: { launchRevision: revision } },
  );
  return history;
}

it("attributes a damaged default CLI summary only to its verified workspace", async () => {
  const f = fixture();
  const other = path.join(f.home, "elsewhere");
  mkdirSync(other);
  addDefaultCliRecords(f, [
    { id: ID, workspace: f.workspace, title: "Healthy CLI" },
    { id: SECOND, workspace: other, title: "Damaged CLI", raw: Buffer.from([0x80]) },
  ]);
  const h = useDefaultCliListing(f);
  const probe = vi.spyOn(h.writer, "refusal").mockResolvedValue(null);
  const acp = vi.spyOn(AntigravitySessions.prototype, "list").mockResolvedValue({
    sessions: [],
    incomplete: false,
  });
  try {
    const [healthy, damaged] = await Promise.all([h.list(f.workspace), h.list(other)]);
    expect(healthy).toMatchObject({
      sessions: [{ native_ref: ID, title: "Healthy CLI", availability: "metadata-only" }],
      incomplete: false,
    });
    expect(healthy.issues).toBeUndefined();
    expect(damaged).toMatchObject({
      sessions: [],
      incomplete: true,
      issues: [{ code: "antigravity-database-record", scope: "workspace", id: SECOND }],
    });
  } finally {
    await h.close();
    probe.mockRestore();
    acp.mockRestore();
  }
});

it.each(["same generation", "policy changed", "refresh invalidated", "root replaced"] as const)(
  "coalesces default CLI reads only for the same policy, scan and source: %s",
  async (change) => {
    const f = fixture();
    const before = addDefaultCliRecords(f, [{ id: ID, workspace: f.workspace, title: "Before" }]);
    let policy = 1;
    let refresh = 1n;
    const h = useDefaultCliListing(f, () => policy);
    const probe = vi.spyOn(h.writer, "refusal").mockResolvedValue("session-open-elsewhere");
    const scan = vi.spyOn(AntigravityLocalStore.prototype, "listDefaultCli");
    try {
      const read = () => h.list(f.workspace, undefined, undefined, () => true, refresh);
      const first = read();
      if (change === "root replaced") {
        renameSync(before.root, before.root + ".previous");
        addDefaultCliRecords(f, [{ id: ID, workspace: f.workspace, title: "After" }]);
      } else {
        const db = new DatabaseSync(before.summary);
        try {
          db.exec("UPDATE conversation_summaries SET title='After'");
        } finally {
          db.close();
        }
      }
      if (change === "policy changed") policy++;
      if (change === "refresh invalidated") refresh++;
      const [old, current] = await Promise.all([first, read()]);
      if (change === "policy changed" || change === "root replaced")
        expect(old.sessions).toEqual([]);
      expect(current.sessions).toMatchObject([
        { title: change === "same generation" ? "Before" : "After" },
      ]);
      expect(scan).toHaveBeenCalledTimes(change === "same generation" ? 1 : 2);
      expect((await read()).sessions).toMatchObject([{ title: "After" }]);
    } finally {
      await h.close();
      probe.mockRestore();
      scan.mockRestore();
    }
  },
);

it("does not publish CLI metadata after the summary file changes during native listing", async () => {
  const f = fixture();
  const { summary } = addDefaultCliRecords(f, [
    { id: ID, workspace: f.workspace, title: "Before" },
  ]);
  const h = useDefaultCliListing(f);
  const probe = vi.spyOn(h.writer, "refusal").mockResolvedValue(null);
  const acp = vi.spyOn(AntigravitySessions.prototype, "list").mockImplementationOnce(async () => {
    renameSync(summary, summary + ".previous");
    copyFileSync(summary + ".previous", summary);
    return { sessions: [], incomplete: false };
  });
  try {
    expect(await h.list(f.workspace)).toMatchObject({
      sessions: [],
      incomplete: true,
      issues: [{ code: "antigravity-database-source", scope: "source" }],
    });
  } finally {
    await h.close();
    probe.mockRestore();
    acp.mockRestore();
  }
});

it.each(["available", "worker request fails"] as const)(
  "projects nonempty default CLI metadata through the packaged history worker: %s",
  async (state) => {
    const f = fixture();
    f.add(ID);
    f.chunk(ID);
    const other = path.join(f.home, "elsewhere");
    mkdirSync(other);
    addDefaultCliRecords(f, [{ id: SECOND, workspace: other, title: "Separate CLI" }]);
    const h = new AntigravityHistory(
      { HOME: f.home, AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
      {
        workerFilename: path.resolve("dist-electron/backend-antigravity-history.cjs"),
        providerPolicy: { launchRevision: () => 1 },
      },
    );
    const probe = vi.spyOn(h.writer, "refusal").mockResolvedValue(null);
    const acp = vi.spyOn(AntigravitySessions.prototype, "list").mockResolvedValue({
      sessions: [],
      incomplete: false,
    });
    const postMessage = Worker.prototype.postMessage;
    const posted: string[] = [];
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      message,
      ...rest
    ) {
      posted.push(message.method);
      if (message.method === "cliRecords" && state === "worker request fails")
        throw new Error("Synthetic CLI worker request failure");
      return postMessage.call(this, message, ...rest);
    });
    try {
      const [app, cli] = await Promise.all([h.list(f.workspace), h.list(other)]);
      expect(posted.filter((method) => method === "cliRecords")).toHaveLength(1);
      expect(app.sessions).toMatchObject([
        { native_ref: antigravityLocalRef("app", ID), availability: "readable" },
      ]);
      if (state === "available") {
        expect(app.incomplete).toBe(false);
        expect(cli).toMatchObject({
          sessions: [{ native_ref: SECOND, title: "Separate CLI", availability: "metadata-only" }],
          incomplete: false,
        });
      } else {
        expect(app.incomplete).toBe(true);
        expect(cli).toMatchObject({
          sessions: [],
          incomplete: true,
          issues: [{ code: "antigravity-database-source", scope: "source" }],
        });
      }
    } finally {
      await h.close();
      probe.mockRestore();
      acp.mockRestore();
      post.mockRestore();
    }
  },
);

it("discovers a previously unindexed default CLI trajectory while the writer check refuses ACP", async () => {
  const f = fixture();
  const cli = path.join(f.home, ".gemini/antigravity-cli");
  mkdirSync(path.join(cli, "conversations"), { recursive: true });
  const db = new DatabaseSync(path.join(cli, "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB)",
    );
    const add = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,NULL)");
    add.run(
      ID,
      "Unindexed CLI",
      JSON.stringify([pathToFileURL(f.workspace).href]),
      "2026-11-10T00:00:00Z",
    );
    add.run(
      SECOND,
      "No trajectory",
      JSON.stringify([pathToFileURL(f.workspace).href]),
      "2026-11-10T00:00:00Z",
    );
  } finally {
    db.close();
  }
  const trajectory = new DatabaseSync(path.join(cli, "conversations", ID + ".db"));
  trajectory.exec("CREATE TABLE steps(uid TEXT PRIMARY KEY)");
  trajectory.close();
  const history = new AntigravityHistory(
    { HOME: f.home, AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
    { providerPolicy: { launchRevision: () => 1 } },
  );
  vi.spyOn(history.writer, "refusal").mockResolvedValue("session-open-elsewhere");
  try {
    const listing = await history.list(f.workspace);
    expect(listing.sessions).toContainEqual(
      expect.objectContaining({
        native_ref: ID,
        title: "Unindexed CLI",
        availability: "metadata-only",
      }),
    );
    expect(listing.sessions.map(({ native_ref }) => native_ref)).not.toContain(SECOND);
    expect(listing.incomplete).toBe(true);
    expect(readdirSync(cli).sort()).toEqual(["conversation_summaries.db", "conversations"]);
  } finally {
    await history.close();
  }
});

describe("Antigravity App ownership without a per-session lock", () => {
  it("keeps App, IDE, external and detached ACP on the conservative side of process evidence", () => {
    const own = (pid: number) => pid === 99;
    expect(antigravityWriterPresent(`99 ${process.pid} /fixture/agy`, own)).toBe(false);
    expect(antigravityWriterPresent("99 1 /fixture/agy", own)).toBe(true);
    expect(antigravityWriterPresent("100 1 /fixture/agy_acp_server.par", own)).toBe(true);
    expect(
      antigravityWriterPresent(
        "101 1 /fixture/Antigravity.app/Contents/Resources/bin/language_server",
        own,
      ),
    ).toBe(true);
    expect(
      antigravityWriterPresent(
        "102 1 /fixture/Antigravity IDE.app/Contents/MacOS/Antigravity",
        own,
      ),
    ).toBe(true);
    expect(antigravityWriterPresent("broken process snapshot", own)).toBeNull();
    expect(antigravityWriterPresent("", own)).toBeNull();
  });

  it("exempts only a continuous chain to a registered CLI with the same executable", () => {
    const own = (pid: number, executable: string) => pid === 99 && executable === "/fixture/agy";
    const root = `99 ${process.pid} /fixture/agy`;
    expect(
      antigravityWriterPresent(`101 100 /fixture/agy\n100 99 /fixture/agy\n${root}`, own),
    ).toBe(false);
    for (const rows of [
      `100 99 /bin/zsh\n101 100 /fixture/agy\n${root}`,
      `100 1 /fixture/agy\n${root}`,
      `${root}\n100 99 /other/agy`,
      `${root}\n100 99 /fixture/agy_acp_server.par`,
      `${root}\n100 101 /fixture/agy\n101 100 /fixture/agy`,
      `99 ${process.pid} /other/agy`,
    ]) {
      expect(antigravityWriterPresent(rows, own)).toBe(true);
    }
    expect(antigravityWriterPresent(`${root}\n99 1 /fixture/agy`, own)).toBeNull();
  });

  it.runIf(process.platform !== "win32")(
    "tracks CLI database and WAL identity without counting shared memory or following links",
    () => {
      const { home, store } = fixture();
      const cli = path.join(home, ".gemini", "antigravity-cli", "conversations");
      mkdirSync(cli, { recursive: true });
      const db = path.join(cli, `${ID}.db`);
      expect(store.trajectoryVersion(ID)).toEqual({
        cli: null,
        cliDatabaseIdentity: null,
        appIde: null,
      });
      writeFileSync(db, "CLI content");
      const baseline = store.trajectoryVersion(ID);
      expect(baseline).toEqual({
        cli: expect.any(String),
        cliDatabaseIdentity: expect.any(String),
        appIde: null,
      });
      writeFileSync(`${db}-shm`, "Reader touch");
      expect(store.trajectoryVersion(ID)).toEqual(baseline);
      writeFileSync(`${db}-wal`, "Committed content");
      const advanced = store.trajectoryVersion(ID);
      expect(advanced.cli).not.toBe(baseline.cli);
      expect(advanced.cliDatabaseIdentity).toBe(baseline.cliDatabaseIdentity);
      const nextDb = `${db}.replacement`;
      writeFileSync(nextDb, "Same conversation path, different database");
      renameSync(nextDb, db);
      expect(store.trajectoryVersion(ID).cliDatabaseIdentity).not.toBe(
        baseline.cliDatabaseIdentity,
      );
      expect(store.trajectoryVersion(ID, false)).toEqual({
        cli: null,
        cliDatabaseIdentity: null,
        appIde: null,
      });
      rmSync(`${db}-wal`);
      symlinkSync(db, `${db}-wal`);
      expect(() => store.trajectoryVersion(ID)).toThrow("Unsafe Antigravity history file");
      expect(store.trajectoryVersion(ID, false)).toEqual({
        cli: null,
        cliDatabaseIdentity: null,
        appIde: null,
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps App pages local when the external writer closes and still enumerates for the catalog",
    async () => {
      const f = fixture();
      f.add();
      f.chunk();
      f.db.exec("BEGIN IMMEDIATE");
      f.db.exec("UPDATE conversation_summaries SET title = 'In-flight App edit'");
      const other = path.join(f.home, "other-workspace");
      mkdirSync(other);
      // The IDE's protobuf knows the same ID, but attributes it to a different workspace.
      writeFileSync(path.join(f.ide, `conversations/${ID}.pb`), field(1, "foreign"));
      writeFileSync(
        path.join(f.ide, "agyhub_summaries_proto.pb"),
        field(1, Buffer.concat([field(1, ID), field(2, summary(ID, other))])),
      );
      const { environment, log } = replayFixture(f, other);
      const history = new AntigravityHistory(environment, {
        providerPolicy: new ProviderPolicy(f.home, environment),
      });
      const probe = vi.spyOn(AntigravityWriter, "supported").mockReturnValue(true);
      let present = true;
      const original = Commands.prototype.run;
      const ps = vi
        .spyOn(Commands.prototype, "run")
        .mockImplementation(function (this: Commands, program, args, options) {
          if (program !== "/bin/ps") return original.call(this, program, args, options);
          return Promise.resolve({
            bytes: Buffer.from(
              present
                ? "10 1 /fixture/Antigravity.app/Contents/MacOS/Antigravity\n"
                : "1 0 /fixture/launchd\n",
            ),
            success: true,
            truncated: false,
          });
        });
      try {
        await expect(history.writer.refusal(true)).resolves.toBe("session-open-elsewhere");
        await expect(history.list(f.workspace, (ref) => ref === ID)).resolves.toMatchObject({
          sessions: [{ native_ref: ID }],
          incomplete: true,
        });
        const local = await history.readEvents(ID, null, 2, f.workspace);
        expect(local.events.map(({ content }) => content)).toEqual(["Second", "Done"]);
        expect(local.next_cursor).toMatch(/^antigravity-local-v1-/);
        expect(existsSync(log)).toBe(false);
        await expect(history.readEvents(ID, null, 2, other)).resolves.toMatchObject({ events: [] });
        expect(existsSync(log)).toBe(false);

        present = false;
        const continuing = await history.readEvents(ID, local.next_cursor, 2, f.workspace);
        expect(continuing.events.map(({ content }) => content)).toEqual(["你好\n", "Reply\n"]);
        f.db.exec("COMMIT");
        await expect(history.readEvents(ID, local.next_cursor, 2, f.workspace)).rejects.toThrow(
          "Invalid Antigravity local cursor",
        );
        const reopened = await history.readEvents(ID, null, 20, f.workspace);
        expect(reopened.events.map(({ content }) => content)).toEqual([
          "你好\n",
          "Reply\n",
          "Second",
          "Done",
        ]);
        expect(existsSync(log)).toBe(false);
        await expect(history.writer.refusal(true)).resolves.toBeNull();
        const directory = await history.list(f.workspace);
        expect(directory.sessions.map(({ native_ref }) => native_ref)).toEqual([ID]);
        expect(readFileSync(log, "utf8")).toContain("session/list");
        expect(readFileSync(log, "utf8")).not.toContain("session/load");
        expect(readFileSync(log, "utf8")).not.toContain("session/prompt");
      } finally {
        await history.close();
        ps.mockRestore();
        probe.mockRestore();
      }
    },
  );
  it
    .runIf(process.platform !== "win32")
    .each([
      "first page",
      "document",
      "search",
      "search after writer refusal",
      "search after default trajectory replacement",
      "ACP cursor",
    ] as const)(
    "uses the correct source for %s when native storage changes before load",
    async (read) => {
      const f = fixture();
      f.add();
      f.chunk();
      const trajectory = path.join(f.app, `conversations/${ID}.pb`);
      const saved = `${trajectory}.moved`;
      renameSync(trajectory, saved);
      const { environment, log } = replayFixture(f, f.workspace);
      const history = new AntigravityHistory(environment, {
        providerPolicy: new ProviderPolicy(f.home, environment),
      });
      const writer = vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
      if (read === "search after writer refusal")
        writer.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
          renameSync(saved, trajectory);
          return "session-open-elsewhere";
        });
      if (read === "ACP cursor") renameSync(saved, trajectory);
      const cliDirectory = path.join(f.home, ".gemini/antigravity-cli/conversations");
      const cliTrajectory = path.join(cliDirectory, ID + ".db");
      if (read === "search after default trajectory replacement") {
        mkdirSync(cliDirectory, { recursive: true });
        writeFileSync(cliTrajectory, "Synthetic original");
        writeFileSync(cliTrajectory + ".next", "Synthetic replacement");
      }
      const loadSession = AntigravityAcp.prototype.loadSession;
      const load = vi.spyOn(AntigravityAcp.prototype, "loadSession").mockImplementation(function (
        this: AntigravityAcp,
        ...args
      ) {
        if (read === "search after default trajectory replacement")
          renameSync(cliTrajectory + ".next", cliTrajectory);
        else if (existsSync(saved)) renameSync(saved, trajectory);
        return loadSession.apply(this, args);
      });
      const source = {
        agent: "antigravity" as const,
        workspace_id: "workspace",
        title: "Fixture",
        created_at: null,
        updated_at: null,
        git_branch: null,
      };
      const backend = new BackendStore(path.join(f.home, "search-state.db"));
      const id = backend.sessions.id("antigravity", ID);
      const summary = {
        ...source,
        id,
        availability: "readable" as const,
        origin: "interactive" as const,
        archived: false,
        message_count: null,
        sidechain: false,
        collection: null,
        spawned_by_session_id: null,
        forked_from_session_id: null,
      };
      try {
        if (read === "ACP cursor") {
          const page = await history.readEvents(ID, "antigravity-v1-2", 2, f.workspace);
          expect(page.events.map(({ content }) => content)).toEqual(["你好", "Replay answer"]);
          expect(readFileSync(log, "utf8")).toContain("session/load");
          return;
        }
        if (read === "first page") {
          await expect(history.readEvents(ID, null, 2, f.workspace)).rejects.toThrow(
            "TRANSCRIPT_UNREADABLE",
          );
        } else if (read === "document") {
          await expect(history.readDocument(ID, source, f.workspace)).rejects.toThrow(
            "TRANSCRIPT_UNREADABLE",
          );
        } else {
          const records: string[] = [];
          await expect(
            readHistorySearchSource(
              {
                sessionId: id,
                summary,
                workspacePath: f.workspace,
                environment,
                identitySalt: backend.sessions.identitySalt(),
                providerPolicyDataDir: f.home,
                profiles: [],
              },
              ({ content }) => {
                records.push(content);
              },
            ),
          ).rejects.toThrow(
            {
              search: "TRANSCRIPT_UNREADABLE",
              "search after writer refusal": "session-open-elsewhere",
              "search after default trajectory replacement": "history-source-changed",
            }[read],
          );
          expect(records).toEqual([]);
          if (read === "search after writer refusal") {
            expect(writer).toHaveBeenCalledTimes(2);
            expect(load).not.toHaveBeenCalled();
          }
        }
        expect(readFileSync(log, "utf8")).toContain("session/list");
        expect(readFileSync(log, "utf8")).not.toContain("session/load");
      } finally {
        await history.close();
        load.mockRestore();
        writer.mockRestore();
        backend.close();
      }
    },
  );
});

vi.mock(
  import("../../../packages/backend/src/agents/acp/native-launch"),
  async (importOriginal) => {
    const launch = await importOriginal();
    return { ...launch, prepareAntigravityLaunch: launch.prepareDevinLaunch };
  },
);

function antigravityCatalogIndex(backend: BackendStore, readers: SessionReaders) {
  return new SessionIndex(
    backend.sessions,
    {
      list: (provider, workspace, selection) =>
        provider === "antigravity"
          ? readers.list(provider, workspace, selection)
          : Promise.resolve({ sessions: [], incomplete: false }),
    },
    () => true,
  );
}

it.each([
  "App first",
  "App first, complete listing",
  "App first, verified ACP row",
  "CLI first",
] as const)(
  "keeps one directory row when the same ID appears in default CLI and App: %s",
  async (order) => {
    const f = fixture();
    const data = path.join(f.home, "data");
    const environment = { HOME: f.home, AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" };
    const backend = new BackendStore(path.join(data, "agentkib.db"));
    cleanup.push(() => backend.close());
    backend.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      f.workspace,
      "Synthetic workspace",
      "healthy",
      "2026-11-20T00:00:00Z",
    );
    const commands = new Commands();
    const readers = new SessionReaders(
      backend.sessions,
      commands,
      environment,
      { profiles: () => [] },
      undefined,
      undefined,
      new ProviderPolicy(data, environment),
    );
    cleanup.push(() => {
      readers.close();
      commands.close();
    });
    const writer = vi
      .spyOn(readers.antigravityWriter, "refusal")
      .mockResolvedValue(order.includes(",") ? null : "session-open-elsewhere");
    const acp = vi.spyOn(AntigravitySessions.prototype, "list").mockResolvedValue({
      sessions: [],
      incomplete: false,
    });
    cleanup.push(() => {
      writer.mockRestore();
      acp.mockRestore();
    });
    const index = antigravityCatalogIndex(backend, readers);
    cleanup.push(() => index.close());
    const refresh = async () =>
      (await index.refresh({ workspaceId: "workspace", force: true })).map(
        ({ id, availability, title }) => [backend.sessions.nativeRefHint(id), availability, title],
      );
    const cli = () =>
      addDefaultCliRecords(f, [{ id: ID, workspace: f.workspace, title: "CLI title" }]);
    const app = () => {
      f.add(ID);
      f.chunk(ID);
    };
    const alias = antigravityLocalRef("app", ID);
    if (order !== "CLI first") {
      app();
      expect(await refresh()).toEqual([[alias, "readable", "Synthetic title"]]);
      cli();
      if (order === "App first, verified ACP row")
        acp.mockResolvedValue({
          sessions: [
            {
              agent: "antigravity",
              native_ref: ID,
              title: "From native ACP",
              origin: "interactive",
              created_at: null,
              updated_at: null,
              message_count: null,
              git_branch: null,
              archived: false,
              sidechain: false,
              availability: "readable",
            },
          ],
          incomplete: false,
        });
      const trajectory = path.join(f.app, "conversations", ID + ".pb");
      renameSync(trajectory, trajectory + ".previous");
      expect(await refresh()).toEqual([[alias, "readable", "Synthetic title"]]);
      renameSync(trajectory + ".previous", trajectory);
      expect(await refresh()).toEqual([[alias, "readable", "Synthetic title"]]);
    } else {
      cli();
      expect(await refresh()).toEqual([[ID, "metadata-only", "CLI title"]]);
      app();
      expect(await refresh()).toEqual([[ID, "readable", "Synthetic title"]]);
    }
  },
);

describe("offline Antigravity histories", () => {
  it("catalog and history respect the live provider toggle and retain cached entries", async () => {
    const f = fixture();
    f.add(ID);
    f.chunk(ID);
    const data = path.join(f.home, "data");
    const environment: NodeJS.ProcessEnv = {
      HOME: f.home,
      PATH: f.home,
      AGENTKIB_ANTIGRAVITY_ACP_BIN: process.execPath,
      ...(process.platform !== "darwin" && { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" }),
    };
    const backend = new BackendStore(path.join(data, "agentkib.db"));
    cleanup.push(() => backend.close());
    backend.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      f.workspace,
      "Offline workspace",
      "healthy",
      "2026-11-20T00:00:00Z",
    );
    backend.sessions.sync("workspace", "antigravity", [
      {
        native_ref: "acp-only-session",
        agent: "antigravity",
        title: "Cached CLI session",
        created_at: null,
        updated_at: null,
        message_count: null,
        git_branch: null,
        archived: false,
        sidechain: false,
        availability: "readable",
        origin: "interactive",
      },
    ]);
    const cachedId = backend.sessions.id("antigravity", "acp-only-session");
    const policy = new ProviderPolicy(data, environment);
    const change = (enabled: boolean) => policy.change("antigravity", enabled, () => {});
    const commands = new Commands();
    const readers = new SessionReaders(
      backend.sessions,
      commands,
      environment,
      { profiles: () => [] },
      undefined,
      undefined,
      policy,
    );
    const history = new AntigravityHistory(environment, { providerPolicy: policy });
    cleanup.push(() => {
      readers.close();
      commands.close();
    });
    const index = antigravityCatalogIndex(backend, readers);
    cleanup.push(() => index.close());
    const writer = vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
    const spawn = vi.spyOn(AntigravityAcp, "spawn").mockImplementation(() => {
      throw new Error("stop at synthetic ACP launch");
    });
    cleanup.push(
      () => writer.mockRestore(),
      () => spawn.mockRestore(),
    );
    try {
      change(false);
      await index.refresh({ workspaceId: "workspace", force: true });
      index.invalidate();
      await index.refresh({ workspaceId: "workspace", force: true });
      expect(backend.sessions.get(cachedId)).toMatchObject({ availability: "metadata-only" });
      await expect(history.readEvents(ID, null, 20, f.workspace)).resolves.toMatchObject({
        events: expect.arrayContaining([expect.objectContaining({ content: "Reply\n" })]),
      });
      expect(() => history.readHandoff(ID)).toThrow("antigravity-acp-disabled");
      expect(spawn).not.toHaveBeenCalled();

      change(true);
      writer.mockResolvedValueOnce("session-open-elsewhere");
      await index.refresh({ workspaceId: "workspace", force: true });
      expect(spawn).not.toHaveBeenCalled();
      expect(backend.sessions.get(cachedId)).toMatchObject({ agent: "antigravity" });
      expect(index.catalogSources(["workspace"])).toContainEqual({
        workspaceId: "workspace",
        agent: "antigravity",
        complete: false,
        reasons: ["antigravity-acp-list"],
      });
      await index.refresh({ workspaceId: "workspace" });
      expect(spawn).toHaveBeenCalledTimes(1);
      spawn.mockClear();
      await history.readEvents(ID, null, 20, f.workspace);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await history.close();
    }
  });

  it("rereads the host policy for search and handoff workers after their first read", () => {
    const data = mkdtempSync(path.join(tmpdir(), "agentkib-worker-policy-"));
    const backend = new BackendStore(path.join(data, "agentkib.db"));
    const commands = new Commands();
    const { readers, providerPolicy: workerPolicy } = SessionReaders.forReadWorker(
      backend.sessions,
      commands,
      {},
      { profiles: () => [] },
      data,
    );
    try {
      const hostPolicy = new ProviderPolicy(data, {});
      expect(workerPolicy?.launchRevision("antigravity")).toBe(0);

      hostPolicy.change("antigravity", false, () => {});
      expect(workerPolicy?.launchRevision("antigravity")).toBeUndefined();

      hostPolicy.change("antigravity", true, () => {});
      expect(workerPolicy?.launchRevision("antigravity")).toBeGreaterThan(0);
    } finally {
      readers.close();
      commands.close();
      backend.close();
      rmSync(data, { recursive: true, force: true });
    }
  });

  it("keeps App handoffs local regardless of the host switch", async () => {
    const f = fixture();
    f.add(ID);
    f.chunk(ID);
    const executable = path.join(f.home, "agy");
    writeFileSync(executable, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const environment = {
      HOME: f.home,
      PATH: f.home,
      AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
      AGENTKIB_ANTIGRAVITY_ACP_BIN: executable,
    };
    const data = path.join(f.home, "data");
    const backend = new BackendStore(path.join(data, "agentkib.db"));
    backend.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      f.workspace,
      "Handoff workspace",
      "healthy",
      "2026-11-20T00:00:00Z",
    );
    backend.sessions.sync("workspace", "antigravity", [
      {
        native_ref: ID,
        agent: "antigravity",
        title: "Indexed CLI reference",
        created_at: null,
        updated_at: null,
        message_count: null,
        git_branch: null,
        archived: false,
        sidechain: false,
        availability: "readable",
        origin: "interactive",
      },
    ]);
    const sessionId = backend.sessions.id("antigravity", ID);
    const commands = new Commands();
    const policy = new ProviderPolicy(data, environment);
    const readers = new SessionReaders(
      backend.sessions,
      commands,
      environment,
      { profiles: () => [] },
      undefined,
      undefined,
      policy,
    );
    const owner = new HandoffWork();
    const forward: HandoffWork["read"] = (kind, input) => executeHandoffRead(kind, input, commands);
    const read = vi.spyOn(owner, "read").mockImplementation(AsyncResource.bind(forward));
    // The source is already indexed. Isolate the handoff replay from catalog discovery.
    const summary = backend.sessions.get(sessionId)!;
    const resolve = vi.spyOn(SessionReaders.prototype, "resolve").mockResolvedValue({
      summary,
      native: { ...summary, native_ref: ID },
      workspace: f.workspace,
    });
    const writer = vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
    const spawn = vi.spyOn(AntigravityAcp, "spawn").mockImplementation(() => {
      throw new Error("stop at synthetic ACP launch");
    });
    const task = new TaskContext({ id: "antigravity-handoff", deadlineAt: Date.now() + 5000 });
    try {
      policy.change("antigravity", false, () => {});
      const localDocument = await owner.run(task, () => readers.document(sessionId));
      expect(localDocument.turns.length).toBeGreaterThan(0);
      expect(read).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();

      policy.change("antigravity", true, () => {});
      await expect(owner.run(task, () => readers.document(sessionId))).resolves.toEqual(
        localDocument,
      );
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      task.dispose();
      spawn.mockRestore();
      writer.mockRestore();
      resolve.mockRestore();
      read.mockRestore();
      await owner.close();
      readers.close();
      commands.close();
      backend.close();
    }
  });

  it.each([false, true])("preserves local history and import with ACP=%s", async (enabled) => {
    const f = fixture();
    for (const nativeId of [ID, SECOND]) {
      f.add(nativeId);
      f.chunk(nativeId);
    }
    const environment: NodeJS.ProcessEnv = {
      HOME: f.home,
      PATH: f.home,
      AGENTKIB_ENABLE_ANTIGRAVITY_ACP: !enabled ? "0" : "1",
    };
    if (!enabled) {
      const executable = path.join(f.home, "agy");
      writeFileSync(executable, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      environment.AGENTKIB_ANTIGRAVITY_ACP_BIN = executable;
    }
    const writer = vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
    cleanup.push(() => writer.mockRestore());
    const spawn = vi.spyOn(AntigravityAcp, "spawn");
    cleanup.push(() => spawn.mockRestore());
    const data = path.join(f.home, "data");
    const backend = new BackendStore(path.join(data, "agentkib.db"));
    cleanup.push(() => backend.close());
    backend.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      f.workspace,
      "Offline workspace",
      "healthy",
      "2026-11-20T00:00:00Z",
    );
    const cached = (native_ref: string): NativeSession => ({
      native_ref,
      agent: "antigravity",
      title: native_ref,
      created_at: null,
      updated_at: null,
      message_count: null,
      git_branch: null,
      archived: false,
      sidechain: false,
      availability: "readable",
      origin: "interactive",
    });
    const nativeRefs = [ID, antigravityLocalRef("ide", SECOND), "acp-only-session"];
    const ids = nativeRefs.map((ref) => backend.sessions.id("antigravity", ref));
    backend.sessions.sync("workspace", "antigravity", nativeRefs.map(cached));
    backend.sessions.failure("workspace", "antigravity", '["antigravity-acp-disabled"]');
    const commands = new Commands();
    const readers = new SessionReaders(
      backend.sessions,
      commands,
      environment,
      { profiles: () => [] },
      undefined,
      undefined,
      new ProviderPolicy(data, environment),
    );
    cleanup.push(() => {
      readers.close();
      commands.close();
    });
    const index = antigravityCatalogIndex(backend, readers);
    cleanup.push(() => index.close());
    expect(backend.sessions.status("workspace")).toContainEqual(
      expect.objectContaining({ agent: "antigravity", freshness: "stale", error_key: null }),
    );
    expect(index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
      complete: true,
    });
    const refresh = async () =>
      (await index.refresh({ workspaceId: "workspace", force: true })).map(({ id }) => id);
    expect(await refresh()).toEqual(expect.arrayContaining(ids));
    expect(await refresh()).toHaveLength(ids.length);
    expect(index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
      complete: true,
    });
    expect(backend.sessions.status("workspace")).toContainEqual(
      expect.objectContaining({
        agent: "antigravity",
        freshness: "fresh",
        error_key: null,
        error_detail: null,
      }),
    );
    expect(backend.sessions.get(ids[2]!)).toMatchObject({
      availability: "metadata-only",
      title: "acp-only-session",
    });
    for (const sessionId of [ids[0]!, ids[1]!])
      await expect(readers.events({ sessionId })).resolves.toMatchObject({
        events: expect.arrayContaining([expect.objectContaining({ content: "Reply\n" })]),
        warnings: ["history.warning.partial"],
      });
    await expect(readers.events({ sessionId: ids[2] })).rejects.toThrow(
      !enabled ? "antigravity-acp-disabled" : "antigravity-acp-list",
    );
    const texts = ["你好\n", "Reply\n", "Second", "Done"];
    const target = path.join(f.home, "opencode");
    const exported = path.join(f.home, "opencode-export.json");
    writeFileSync(target, "fixture", { mode: 0o755 });
    const resolve = resolution.resolveCommand;
    const resolveTarget = vi
      .spyOn(resolution, "resolveCommand")
      .mockImplementation((name, env) => (name === "opencode" ? target : resolve(name, env)));
    const run = vi.spyOn(commands, "run").mockImplementation(async (program, args) => {
      expect(program).toBe(target);
      let output = "";
      if (args[0] === "--version") output = "1.18.32";
      else if (args[0] === "debug") output = JSON.stringify({ model: "fixture/model" });
      else if (args[0] === "import") writeFileSync(exported, readFileSync(args[1]!));
      else if (args[0] === "export") output = readFileSync(exported, "utf8");
      else throw new Error("Unexpected OpenCode fixture command");
      return {
        bytes: Buffer.from(output),
        success: true,
        error: "",
        truncated: false,
        exitCode: 0,
      };
    });
    cleanup.push(() => {
      run.mockRestore();
      resolveTarget.mockRestore();
    });
    const sessionId = ids[0]!;
    const mcpHubStatus = { running: false, port: 4010 };
    const prepared = (await prepareSessionHandoff(
      {
        request: {
          session_id: sessionId,
          target_agent: "opencode",
          format: "markdown",
          history_budget_tokens: 64000,
        },
        mcpHubStatus,
      },
      readers,
      backend.sessions,
      backend,
      commands,
      environment,
    )) as { draft: { filename: string; source_fingerprint: string; target_fingerprint: string } };
    expect(prepared.draft).toMatchObject({
      mode: "native-session",
      losses: [{ code: "source-content-truncated", count: 1 }],
    });
    const plan = (acceptLosses: boolean) =>
      planSessionHandoff(
        {
          sessionId,
          workspaceId: "workspace",
          targetAgent: "opencode",
          mode: "native-session",
          format: "markdown",
          filename: prepared.draft.filename,
          sourceFingerprint: prepared.draft.source_fingerprint,
          targetFingerprint: prepared.draft.target_fingerprint,
          acceptLosses,
          historyBudgetTokens: 64000,
          mcpHubStatus,
        },
        readers,
        backend.sessions,
        backend,
        data,
        environment,
        commands,
      );
    await expect(plan(false)).rejects.toThrow("Continuation losses must be acknowledged");
    const approved = await plan(true);
    await expect(
      continueNativeImport(
        {
          changeSet: approved.change_set,
          launchRequest: approved.launch_request,
          approveHome: true,
        },
        readers,
        backend.sessions,
        backend,
        data,
        environment,
        commands,
      ),
    ).resolves.toMatchObject({
      status: "verified",
      targetSessionId: expect.stringMatching(/^ses_/),
    });
    const written = JSON.parse(readFileSync(exported, "utf8")) as {
      messages: Array<{ parts: Array<{ text: string }> }>;
    };
    expect(written.messages.slice(1).map(({ parts }) => parts[0]?.text)).toEqual(texts);

    const records: string[] = [];
    const search = await readHistorySearchSource(
      {
        sessionId: ids[0]!,
        summary: backend.sessions.get(ids[0]!)!,
        workspacePath: f.workspace,
        environment,
        identitySalt: backend.sessions.identitySalt(),
        profiles: [],
      },
      ({ content }) => {
        records.push(content);
      },
    );
    expect(search.status).toBe("partial");
    expect(records).toEqual(texts);
    f.db.exec("DROP TABLE conversation_summaries");
    expect(await refresh()).toHaveLength(ids.length);
    expect(index.catalogSources(["workspace"])).toContainEqual({
      workspaceId: "workspace",
      agent: "antigravity",
      complete: false,
      reasons: expect.arrayContaining(["antigravity-database-source"]),
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("lists native metadata and keeps the database unchanged", () => {
    const f = fixture();
    f.add();
    f.chunk();
    const before = readFileSync(f.file);
    expect(f.store.list(f.workspace)).toMatchObject({
      incomplete: false,
      records: [
        {
          surface: "app",
          id: ID,
          title: "Synthetic title",
          workspace: f.workspace,
          created_at: null,
          updated_at: "2026-11-10T00:00:00Z",
          availability: "readable",
        },
      ],
    });
    expect(readFileSync(f.file)).toEqual(before);
  });
  it("reads committed WAL entries and leaves a closed database without sidecar files", () => {
    const f = fixture();
    f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    f.add();
    f.chunk();
    expect(f.store.events("app", ID, f.workspace, null, 20).events).toHaveLength(4);
    f.db.close();
    const before = readdirSync(f.app).sort();
    expect(before).toEqual(["conversation_summaries.db", "conversations"]);
    expect(f.store.events("app", ID, f.workspace, null, 20).events).toHaveLength(4);
    expect(readdirSync(f.app).sort()).toEqual(before);
  });
  it("reads IDE summary maps as metadata-only", () => {
    const f = fixture();
    writeFileSync(path.join(f.ide, `conversations/${ID}.pb`), Buffer.from([1, 2]));
    writeFileSync(
      path.join(f.ide, "agyhub_summaries_proto.pb"),
      field(1, Buffer.concat([field(1, ID), field(2, summary(ID, f.workspace))])),
    );
    expect(f.store.list(f.workspace).records).toMatchObject([
      {
        surface: "ide",
        id: ID,
        availability: "metadata-only",
        updated_at: new Date(1_790_000_000_000).toISOString(),
      },
    ]);
    expect(() => f.store.events("ide", ID, f.workspace, null, 20)).toThrow();
  });
  it("uses a malformed summary's verified workspace without dropping other entries", () => {
    const f = fixture();
    const other = path.join(f.home, "elsewhere");
    mkdirSync(other);
    writeFileSync(path.join(f.ide, `conversations/${SECOND}.pb`), Buffer.from([1]));
    const malformed = Buffer.concat([
      field(1, Buffer.from([0xff])),
      field(9, field(1, pathToFileURL(f.workspace).href)),
    ]);
    writeFileSync(
      path.join(f.ide, "agyhub_summaries_proto.pb"),
      Buffer.concat([
        field(1, Buffer.concat([field(1, ID), field(2, malformed)])),
        field(1, Buffer.concat([field(1, SECOND), field(2, summary(SECOND, other))])),
      ]),
    );
    expect(f.store.list(f.workspace)).toMatchObject({
      records: [],
      incomplete: true,
      issues: [{ code: "antigravity-summary-record", surface: "ide", scope: "workspace", id: ID }],
    });
    expect(f.store.list(other)).toMatchObject({ records: [{ id: SECOND }], incomplete: false });
  });
  it("recognizes migrated IDs without assigning orphan trajectories to a project", () => {
    const f = fixture();
    f.add();
    f.chunk();
    const ideFile = path.join(f.ide, "conversation_summaries.db");
    copyFileSync(f.file, ideFile);
    const ideDb = new DatabaseSync(ideFile);
    try {
      ideDb.exec("DELETE FROM conversation_summaries");
    } finally {
      ideDb.close();
    }
    for (const id of [ID, SECOND])
      writeFileSync(path.join(f.ide, `conversations/${id}.pb`), Buffer.from([1]));
    const records = f.store.list(f.workspace).records;
    expect(records).toMatchObject([
      { surface: "app", id: ID, availability: "readable" },
      { surface: "ide", id: ID, availability: "metadata-only", evidenceSurface: "app" },
    ]);
    expect(records[0]).not.toHaveProperty("evidenceSurface");
  });
  it("keeps absent optional sources silent", () => {
    const f = fixture();
    rmSync(path.join(f.home, ".gemini"), { recursive: true });
    expect(f.store.list()).toEqual({ records: [], incomplete: false });
  });
  it("rejects foreign workspaces and missing trajectory files", () => {
    const f = fixture();
    f.add();
    f.chunk();
    const other = path.join(f.home, "elsewhere");
    expect(f.store.list(other).records).toEqual([]);
    expect(() => f.store.events("app", ID, other, null, 20)).toThrow("session-workspace-mismatch");
    rmSync(path.join(f.app, `conversations/${ID}.pb`));
    expect(f.store.list().records).toEqual([]);
  });
  it("merges role text in native step order with UTF-8 byte offsets", () => {
    const f = fixture();
    f.add();
    f.chunk();
    const page = f.store.events("app", ID, f.workspace, null, 20);
    expect(page.events.map((x) => [x.kind, x.content])).toEqual([
      ["user-message", "你好\n"],
      ["agent-message", "Reply\n"],
      ["user-message", "Second"],
      ["agent-message", "Done"],
    ]);
    expect(page.warnings).toEqual(["history.warning.partial"]);
    expect(page.events.every((x) => x.timestamp === null && x.attachment_count === 0)).toBe(true);
  });
  it("binds pagination to the immutable text projection", () => {
    const f = fixture();
    f.add();
    f.chunk();
    const latest = f.store.events("app", ID, f.workspace, null, 2);
    expect(latest.events.map((x) => x.content)).toEqual(["Second", "Done"]);
    expect(
      f.store.events("app", ID, f.workspace, latest.next_cursor, 2).events.map((x) => x.content),
    ).toEqual(["你好\n", "Reply\n"]);
    f.db.prepare("UPDATE conversations_fts SET agent_body='Other\\nDone'").run();
    expect(() => f.store.events("app", ID, f.workspace, latest.next_cursor, 2)).toThrow("cursor");
  });
  it("pages through a large native FTS store with a bounded materialized window", async () => {
    const f = fixture();
    f.add();
    f.db.exec(`DROP TABLE conversations_fts;
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED, chunk_index UNINDEXED,
        chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
        user_body UNINDEXED, agent_body UNINDEXED,
        user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED
      ); BEGIN IMMEDIATE;`);
    const add = f.db.prepare("INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?)");
    const messageBytes = SESSION_MESSAGE_LIMITS.bytes;
    const body = "x".repeat(messageBytes);
    const chunkCount = Math.floor((80 * 1024 * 1024) / messageBytes);
    for (let step = 0; step < chunkCount; step++)
      add.run(ID, step, step, step, `${step}:${body}`, "", `[[${step},0]]`, "[]");
    f.db.exec("COMMIT;");
    f.db.close();
    const reads: number[] = [];
    const store = new AntigravityLocalStore({ HOME: f.home }, (bytes) => reads.push(bytes));
    const latest = store.events("app", ID, f.workspace, null, 3);
    expect(latest.events.map((event) => event.id.split("-").at(-1))).toEqual(
      [chunkCount - 3, chunkCount - 2, chunkCount - 1].map(String),
    );
    expect(
      latest.events.every((event) => event.truncated && event.content?.length === messageBytes),
    ).toBe(true);
    // One extra chunk establishes the next page. It stays outside the returned page budget.
    expect(reads).toHaveLength(4);
    expect(reads.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(
      SESSION_HISTORY_LIMITS.pageBytes + messageBytes,
    );
    reads.length = 0;
    const older = store.events("app", ID, f.workspace, latest.next_cursor, 3);
    expect(older.events.map((event) => event.id.split("-").at(-1))).toEqual(
      [chunkCount - 6, chunkCount - 5, chunkCount - 4].map(String),
    );
    expect(reads).toHaveLength(4);
    expect(reads.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(
      SESSION_HISTORY_LIMITS.pageBytes + messageBytes,
    );

    const history = new AntigravityHistory(
      { HOME: f.home },
      { workerFilename: path.resolve("dist-electron/backend-antigravity-history.cjs") },
    );
    try {
      const [page, listing] = await Promise.all([
        history.readEvents(antigravityLocalRef("app", ID), null, 3, f.workspace),
        history.list(f.workspace),
      ]);
      expect(page).toEqual(latest);
      expect(listing.sessions).toMatchObject([{ native_ref: antigravityLocalRef("app", ID) }]);
    } finally {
      await history.close();
    }
  });
  it.each([
    [
      [0, 0],
      [2, 1],
    ],
    [
      [2, 0],
      [0, 7],
    ],
    [[0, -1]],
    [[0, 999]],
    [
      [0, 0],
      [0, 7],
    ],
  ])("rejects malformed offset positions (%j)", (userOffsets) => {
    const f = fixture();
    f.add();
    f.chunk(ID, {
      user: "你好\nSecond",
      agent: "Reply\nDone",
      userOffsets,
      agentOffsets: [
        [1, 0],
        [3, 6],
      ],
    });
    expect(() => f.store.events("app", ID, f.workspace, null, 20)).toThrow();
  });
  it("uses the primary key rather than the unrelated UUID inside a summary", () => {
    const f = fixture();
    f.add();
    f.db
      .prepare("UPDATE conversation_summaries SET raw_summary=?")
      .run(summary(SECOND, f.workspace));
    expect(f.store.list().records[0]?.id).toBe(ID);
    expect(() => f.store.events("app", "../escape", f.workspace, null, 10)).toThrow(
      "invalid-request",
    );
  });
  it("does not trust remote workspace URIs", () => {
    const f = fixture();
    f.add();
    f.db
      .prepare("UPDATE conversation_summaries SET workspace_uris=?,raw_summary=NULL")
      .run(JSON.stringify(["file://remote-host/secret"]));
    expect(f.store.list().records).toEqual([]);
  });
  it("keeps a malformed database row from marking a different workspace incomplete", () => {
    const f = fixture();
    const other = path.join(f.home, "elsewhere");
    mkdirSync(other);
    f.add();
    f.add(SECOND, other);
    f.db
      .prepare("UPDATE conversation_summaries SET raw_summary=? WHERE conversation_id=?")
      .run(Buffer.from([10, 255]), ID);
    expect(f.store.list(f.workspace)).toMatchObject({
      records: [],
      incomplete: true,
      issues: [{ code: "antigravity-database-record", surface: "app", scope: "workspace", id: ID }],
    });
    const unrelated = f.store.list(other);
    expect(unrelated).toMatchObject({ records: [{ id: SECOND }], incomplete: false });
    expect(unrelated.issues).toBeUndefined();
  });
  it("ignores an unscoped corrupt row while listing a valid workspace", () => {
    const f = fixture();
    f.add();
    f.add(SECOND);
    f.db
      .prepare(
        "UPDATE conversation_summaries SET workspace_uris=?,raw_summary=NULL WHERE conversation_id=?",
      )
      .run("invalid json", SECOND);
    expect(f.store.list(f.workspace)).toMatchObject({
      records: [{ id: ID }],
      incomplete: false,
      issues: [
        { code: "antigravity-database-record", surface: "app", scope: "unattributed", id: SECOND },
      ],
    });
  });
  it("keeps readable records when a row exceeds the metadata limit", () => {
    const f = fixture();
    f.add();
    f.add(SECOND);
    f.db
      .prepare("UPDATE conversation_summaries SET raw_summary=? WHERE conversation_id=?")
      .run(Buffer.alloc(2 * 1024 * 1024 + 1), SECOND);
    expect(f.store.list(f.workspace)).toMatchObject({ records: [{ id: ID }], incomplete: true });
  });
  it("flags corrupt configured databases without recreating them", () => {
    const f = fixture();
    const broken = path.join(f.ide, "conversation_summaries.db");
    writeFileSync(broken, "not sqlite");
    expect(f.store.list().incomplete).toBe(true);
    expect(readFileSync(broken, "utf8")).toBe("not sqlite");
  });
  it("rejects symlinked sources", () => {
    const f = fixture();
    f.add();
    const target = path.join(f.app, `conversations/${ID}.pb`);
    rmSync(target);
    symlinkSync(f.file, target);
    expect(f.store.list()).toMatchObject({
      records: [],
      incomplete: true,
      issues: [
        { code: "antigravity-trajectory-record", surface: "app", scope: "workspace", id: ID },
      ],
    });
  });
  it("rejects oversized or malformed summaries", () => {
    const f = fixture();
    f.add();
    f.db
      .prepare("UPDATE conversation_summaries SET raw_summary=?")
      .run(Buffer.alloc(2 * 1024 * 1024 + 1));
    expect(f.store.list()).toMatchObject({ records: [], incomplete: true });
    writeFileSync(path.join(f.ide, "agyhub_summaries_proto.pb"), Buffer.from([10, 255]));
    expect(f.store.list().incomplete).toBe(true);
  });
});
