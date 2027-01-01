import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  files: new Map<number, string>(),
  bytes: new Map<string, number>(),
  headers: new Map<string, number>(),
  syncProbe: undefined as ((file: string, bytes: number, position: number) => void) | undefined,
  pageProbe: undefined as
    | {
        file: string;
        afterRead: (position: number, bytes: number) => void;
        beforeRead?: (position: number, bytes: number) => void | Promise<void>;
      }
    | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const count = (file: unknown, bytes: number) => {
    const name = typeof file === "number" ? io.files.get(file) : String(file);
    if (name) io.bytes.set(name, (io.bytes.get(name) ?? 0) + bytes);
  };
  return {
    ...actual,
    default: actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      io.files.set(fd, String(args[0]));
      return fd;
    }) as typeof actual.openSync,
    closeSync: ((fd: number) => {
      io.files.delete(fd);
      actual.closeSync(fd);
    }) as typeof actual.closeSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      const bytes = Reflect.apply(actual.readSync, actual, args) as number;
      count(args[0], bytes);
      const file = io.files.get(args[0]);
      const position = Number((args as readonly unknown[])[4]);
      if (file) io.syncProbe?.(file, bytes, position);
      if (file && position === 0 && bytes > 0) {
        io.headers.set(file, (io.headers.get(file) ?? 0) + 1);
      }
      return bytes;
    }) as typeof actual.readSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const value = Reflect.apply(actual.readFileSync, actual, args) as Buffer | string;
      count(args[0], Buffer.byteLength(value));
      return value;
    }) as typeof actual.readFileSync,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle);
      handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const beforeRead = io.pageProbe;
        if (beforeRead?.file === args[0]) await beforeRead.beforeRead?.(position, length);
        const result = await read(buffer, offset, length, position);
        const probe = io.pageProbe;
        if (probe?.file === args[0]) probe.afterRead(position, result.bytesRead);
        return result;
      }) as FileHandle["read"];
      return handle;
    },
  };
});

import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import { Commands } from "../../../packages/backend/src/commands";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import { SessionPaging, UNRETAINED_CURSOR } from "../../../packages/backend/src/session-paging";
import { openSessionLog } from "../../../packages/backend/src/session-log-reader";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  io.bytes.clear();
  io.headers.clear();
  io.pageProbe = undefined;
  vi.restoreAllMocks();
});

async function fixture(mebibytes = 0) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-claude-read-cost-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"),
    config = path.join(root, "claude"),
    bin = path.join(root, "bin"),
    project = path.join(config, "projects", "fixture");
  for (const directory of [workspace, bin, project]) mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(bin, "claude"), "isolated fixture; never run\n", { mode: 0o700 });
  const nativeId = randomUUID(),
    file = path.join(project, `${nativeId}.jsonl`),
    history = path.join(config, "history.jsonl");
  let parent: string | null = null;
  const message = (content: string, role = "user") => {
    const uuid = randomUUID();
    const row = {
      type: role,
      uuid,
      parentUuid: parent,
      sessionId: nativeId,
      cwd: workspace,
      timestamp: "2026-10-01T00:00:00.000Z",
      message: { role, content, ...(role === "assistant" ? { stop_reason: "end_turn" } : {}) },
    };
    parent = uuid;
    return JSON.stringify(row) + "\n";
  };
  const head = message("Synthetic first prompt");
  writeFileSync(file, head);
  // Large older history plus small recent messages models the first paged screen.
  const filler = JSON.stringify({ type: "progress", data: "x".repeat(512 * 1024) }) + "\n";
  for (let index = 0; index < mebibytes * 2; index++) appendFileSync(file, filler);
  for (let index = 0; index < 100; index++)
    appendFileSync(file, message(`Synthetic message ${index}`, index % 2 ? "assistant" : "user"));
  writeFileSync(
    history,
    JSON.stringify({ sessionId: nativeId, timestamp: 1_786_060_800_000 }) + "\n",
  );
  const environment = { HOME: root, CLAUDE_CONFIG_DIR: config, PATH: bin };
  const commands = new Commands();
  cleanups.push(() => commands.close());
  vi.spyOn(commands, "run").mockImplementation(async (program, args) => ({
    success: true,
    bytes: Buffer.from(
      program === "/bin/ps" ? "" : args[0] === "agents" ? "[]" : "2.1.303 (Claude Code)",
    ),
    error: "",
    truncated: false,
    exitCode: 0,
  }));
  const store = new BackendStore(path.join(root, "backend.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Synthetic",
    "healthy",
    "2026-10-01T00:00:00.000Z",
  );
  const sessions = new SessionReaders(store.sessions, commands, environment, {
    profiles: () => [],
  } as unknown as CursorBridge);
  cleanups.push(() => sessions.close());
  store.sessions.sync(
    "workspace",
    "claude-code",
    (await sessions.list("claude-code", workspace)).sessions,
  );
  const id = store.sessions.id("claude-code", nativeId);
  const owner = new ClaudeManagedReadOwner(
    store,
    sessions,
    commands,
    root,
    environment,
    randomUUID(),
  );
  cleanups.push(() => owner.shutdown());
  io.bytes.clear();
  return {
    root,
    workspace,
    config,
    file,
    history,
    nativeId,
    id,
    sessions,
    store,
    owner,
    commands,
    message,
    head,
  };
}

function bridgeWorktree(f: Awaited<ReturnType<typeof fixture>>, name = "orchestrator") {
  const candidate = path.join(f.workspace, ".claude", "worktrees", name),
    common = path.join(f.workspace, ".git"),
    admin = path.join(common, "worktrees", name);
  mkdirSync(candidate, { recursive: true });
  mkdirSync(admin, { recursive: true });
  writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/${name}\n`);
  writeFileSync(path.join(admin, "commondir"), "../..\n");
  writeFileSync(path.join(admin, "gitdir"), `${path.join(candidate, ".git")}\n`);
  writeFileSync(path.join(candidate, ".git"), `gitdir: ${admin}\n`);
  const evidence = (extra: Record<string, unknown> = {}) => {
    const row = JSON.parse(f.message("Synthetic worktree evidence", "assistant"));
    appendFileSync(f.file, JSON.stringify({ ...row, cwd: candidate, ...extra }) + "\n");
  };
  return { candidate, common, admin, evidence };
}

describe("Claude bridge native worktree identity", () => {
  it("verifies an EnterWorktree move with bounded main-transcript evidence", async () => {
    const f = await fixture(24),
      worktree = bridgeWorktree(f);
    worktree.evidence();
    io.bytes.clear();
    const header = vi.spyOn(f.sessions, "verifiedClaudeControlTarget");
    expect(() =>
      f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
    ).not.toThrow();
    expect(header).toHaveBeenCalledTimes(2);
    expect(io.bytes.get(f.file) ?? 0).toBeLessThan(4 * 1024 * 1024);
  });

  it.each(["missing", "returned-to-root", "sidechain", "child", "metadata", "foreign", "no-id"])(
    "rejects missing or conflicting main-session worktree evidence: %s",
    async (kind) => {
      const f = await fixture(),
        worktree = bridgeWorktree(f);
      if (kind === "returned-to-root") {
        worktree.evidence();
        appendFileSync(f.file, f.message("Returned to original working directory", "assistant"));
      } else if (kind === "sidechain") worktree.evidence({ isSidechain: true });
      else if (kind === "child") worktree.evidence({ agentId: "synthetic-child" });
      else if (kind === "metadata") worktree.evidence({ isMeta: true });
      else if (kind === "foreign") worktree.evidence({ sessionId: randomUUID() });
      else if (kind === "no-id") worktree.evidence({ sessionId: null });
      expect(() =>
        f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
      ).toThrow("session-workspace-mismatch");
    },
  );

  it("does not scan older history when main evidence is outside its tail budget", async () => {
    const f = await fixture(),
      worktree = bridgeWorktree(f);
    worktree.evidence();
    appendFileSync(
      f.file,
      JSON.stringify({ type: "progress", data: "x".repeat(600 * 1024) }) + "\n",
    );
    expect(() =>
      f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
    ).toThrow("session-workspace-mismatch");
  });

  it("rejects a truncated final native record instead of using stale cwd evidence", async () => {
    const f = await fixture(),
      worktree = bridgeWorktree(f);
    worktree.evidence();
    appendFileSync(f.file, '{"type":"assistant","cwd":');
    expect(() =>
      f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
    ).toThrow("session-workspace-mismatch");
  });

  it.each(["uuid", "cwd", "sidechain"])(
    "keeps the original transcript header proof after entering a worktree: %s",
    async (changed) => {
      const f = await fixture(),
        worktree = bridgeWorktree(f);
      worktree.evidence();
      const rows = readFileSync(f.file, "utf8").split("\n"),
        header = JSON.parse(rows[0]!);
      if (changed === "uuid") header.sessionId = randomUUID();
      else if (changed === "cwd") header.cwd = worktree.candidate;
      else header.isSidechain = true;
      rows[0] = JSON.stringify(header);
      writeFileSync(f.file, rows.join("\n"));
      expect(() =>
        f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
      ).toThrow();
    },
  );

  it.each(["plain-folder", "foreign-repository", "backlink", "nested", "traversal"])(
    "rejects an unverified worktree directory: %s",
    async (kind) => {
      const f = await fixture(),
        worktree = bridgeWorktree(f);
      let candidate = worktree.candidate;
      if (kind === "plain-folder") rmSync(path.join(candidate, ".git"));
      else if (kind === "foreign-repository") {
        const foreign = path.join(f.root, "foreign", ".git", "worktrees", "orchestrator");
        mkdirSync(foreign, { recursive: true });
        writeFileSync(path.join(foreign, "commondir"), "../..\n");
        writeFileSync(path.join(foreign, "gitdir"), `${path.join(candidate, ".git")}\n`);
        writeFileSync(path.join(candidate, ".git"), `gitdir: ${foreign}\n`);
      } else if (kind === "backlink")
        writeFileSync(path.join(worktree.admin, "gitdir"), `${path.join(f.workspace, ".git")}\n`);
      else if (kind === "nested") {
        candidate = path.join(candidate, "child");
        mkdirSync(candidate);
      } else
        candidate = `${path.dirname(candidate)}${path.sep}ignored${path.sep}..${path.sep}orchestrator`;
      if (kind === "traversal") mkdirSync(path.join(path.dirname(worktree.candidate), "ignored"));
      worktree.evidence({ cwd: candidate });
      expect(() =>
        f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, candidate),
      ).toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a candidate directory reached through a symlink",
    async () => {
      const f = await fixture(),
        worktree = bridgeWorktree(f),
        actual = `${worktree.candidate}-actual`;
      worktree.evidence();
      renameSync(worktree.candidate, actual);
      symlinkSync(actual, worktree.candidate);
      expect(() =>
        f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
      ).toThrow("session-workspace-mismatch");
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a symlink replacing the parent worktrees directory",
    async () => {
      const f = await fixture(),
        worktree = bridgeWorktree(f),
        directory = path.dirname(worktree.candidate),
        actual = `${directory}-actual`;
      worktree.evidence();
      renameSync(directory, actual);
      symlinkSync(actual, directory);
      expect(() =>
        f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
      ).toThrow("session-workspace-mismatch");
    },
  );

  it("revalidates the original header and file version after reading worktree evidence", async () => {
    const f = await fixture(),
      worktree = bridgeWorktree(f);
    worktree.evidence();
    const original = f.sessions.verifiedClaudeControlTarget.bind(f.sessions);
    let calls = 0;
    vi.spyOn(f.sessions, "verifiedClaudeControlTarget").mockImplementation((id, workspace) => {
      if (++calls === 2) appendFileSync(f.file, f.message("Changed after the tail read"));
      return original(id, workspace);
    });
    expect(() =>
      f.sessions.verifyClaudeBridgeWorktree(f.nativeId, f.workspace, worktree.candidate),
    ).toThrow("session-workspace-mismatch");
  });
});

/** Reference of the old #findNative observation path, including its complete document and hash. */
async function legacyNativeObservation(f: Awaited<ReturnType<typeof fixture>>) {
  const listing = await f.sessions.list("claude-code", f.workspace);
  const native = listing.sessions.find((candidate) => candidate.native_ref === f.nativeId)!;
  const document = await f.sessions.document(f.id);
  expect(document.source).toMatchObject({ agent: "claude-code", workspace_id: "workspace" });
  const workspace = f.sessions.claudeControlWorkspace(native.native_ref, f.workspace);
  const file = f.sessions.verifiedClaudeControlTarget(native.native_ref, workspace);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash("sha256").update(JSON.stringify([native.native_ref, workspace]));
  try {
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
  expect(f.sessions.verifiedClaudeControlTarget(native.native_ref, workspace)).toBe(file);
  return hash.digest("hex");
}

it.each(
  [false, true].flatMap((catalogWarm) =>
    [false, true].flatMap((warm) =>
      [false, true].map((growing) => ({ catalogWarm, warm, growing })),
    ),
  ),
)(
  "keeps Claude first-screen file reads within budget (catalog=$catalogWarm, warm=$warm, growing=$growing)",
  async ({ catalogWarm, warm, growing }) => {
    const f = await fixture();
    const kib = 1024;
    const metadata =
      JSON.stringify({
        type: "file-history-snapshot",
        messageId: randomUUID(),
        snapshot: {
          trackedFileBackups: { "synthetic.txt": { backupFileName: "x".repeat(64 * kib) } },
        },
        isSnapshotUpdate: false,
      }) + "\n";
    const earlier = f.message("Synthetic earlier input");
    const later = f.message("Synthetic latest input");
    const reply = f.message("Synthetic latest reply", "assistant");
    writeFileSync(
      f.file,
      f.head + metadata.repeat(52) + earlier + metadata.repeat(76) + later + reply,
    );

    const appendMetadata = () =>
      appendFileSync(
        f.file,
        JSON.stringify({ type: "mode", mode: "normal", sessionId: f.nativeId }) + "\n",
      );
    if (warm) {
      const log = await openSessionLog(f.file);
      try {
        await log.read(Buffer.alloc(kib), 0, kib, 0);
        await log.read(Buffer.alloc(kib), 0, kib, Number(log.opened.size) - kib);
      } finally {
        await log.close();
      }
      if (growing) appendMetadata();
    }

    if (catalogWarm) await f.sessions.list("claude-code", f.workspace);
    const syncBefore = io.bytes.get(f.file) ?? 0;
    let pagingBytes = 0;
    let openingReads = 0;
    let appends = 0;
    io.pageProbe = {
      file: f.file,
      afterRead(position, bytes) {
        pagingBytes += bytes;
        if (position !== 0 || bytes !== 16 * kib) return;
        openingReads++;
        if (growing && appends < 3) {
          appendMetadata();
          appends++;
        }
      },
    };
    const read = (cursor: string | null) =>
      f.sessions.eventsForNative("claude-code", f.nativeId, f.workspace, cursor, 20);
    const first = await read(null).finally(() => {
      io.pageProbe = undefined;
    });
    expect(appends).toBe(growing ? 3 : 0);
    expect(openingReads).toBe(growing ? 4 : 1);
    expect(first.events.map(({ content }) => content)).toContain("Synthetic latest reply");
    expect(first.warnings).toContain("TRANSCRIPT_SCAN_BUDGET");
    expect(first.block_source_scope).toEqual(expect.any(String));
    expect(first.next_cursor).toEqual(expect.any(String));
    const syncBytes = (io.bytes.get(f.file) ?? 0) - syncBefore;
    expect(syncBytes).toBeGreaterThan(0);
    expect(
      syncBytes + pagingBytes,
      `first page read ${syncBytes} synchronous and ${pagingBytes} asynchronous target bytes`,
    ).toBeLessThanOrEqual(4 * 1024 ** 2);
    const older = await read(first.next_cursor);
    expect(older.events.map(({ content }) => content)).toContain("Synthetic earlier input");
    expect(older.block_source_scope).toBe(first.block_source_scope);
  },
);

function historyCapacityFixture(extraTailBytes = 0, compact = false) {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "agentkib-native-claude-concurrency-")),
  );
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const config = path.join(root, "claude");
  const project = path.join(config, "projects", "fixture");
  mkdirSync(workspace);
  mkdirSync(project, { recursive: true });
  const nativeId = "00000000-4000-4000-8000-000000000005";
  const file = path.join(project, `${nativeId}.jsonl`);
  const nativeEntry = (sourceId: string, number: number, text: string) =>
    JSON.stringify({
      type: "assistant",
      entrypoint: "sdk-cli",
      sessionId: sourceId,
      cwd: workspace,
      timestamp: "2026-10-01T00:00:00.000Z",
      uuid: `00000000-4000-4000-8000-${String(number).padStart(12, "0")}`,
      apiBlockIndex: number,
      message: {
        role: "assistant",
        id: `msg_fixture_${number}`,
        content: [{ type: "text", text }],
      },
    }) + "\n";
  const progress = (bytes: number) => {
    const overhead = Buffer.byteLength(JSON.stringify({ type: "progress", data: "" }) + "\n");
    return JSON.stringify({ type: "progress", data: "p".repeat(bytes - overhead) }) + "\n";
  };
  const entry = (number: number, text: string) => nativeEntry(nativeId, number, text);
  const latest = entry(2, "Newest row");
  const suffix = 177_780 + extraTailBytes - Buffer.byteLength(latest);
  const padding = compact ? progress(6 * 1024) : progress(3900 * 1024) + progress(suffix);
  writeFileSync(file, entry(1, "Opening row") + padding + latest);

  const store = new BackendStore(path.join(root, "backend.db"));
  const commands = new Commands();
  const sessions = new SessionReaders(
    store.sessions,
    commands,
    { HOME: root, CLAUDE_CONFIG_DIR: config, CODEX_HOME: path.join(root, ".codex") },
    { profiles: () => [] } as unknown as CursorBridge,
  );
  cleanups.push(
    () => store.close(),
    () => commands.close(),
    () => sessions.close(),
  );
  const read = (cursor: string | null = null, retain = true, limit = 5) =>
    sessions.eventsForNative("claude-code", nativeId, workspace, cursor, limit, undefined, retain);
  const readWorker = () =>
    sessions.workerEvidenceEvents(
      { provider: "claude-code", nativeId, workspace, transcript: file },
      1,
    );
  const otherId = "00000000-4000-4000-8000-000000000006";
  const otherFile = path.join(project, `${otherId}.jsonl`);
  const readOtherPage = (retain: boolean) =>
    sessions.eventsForNative("claude-code", otherId, workspace, null, 1, undefined, retain);
  const readOther = (retain: boolean) => {
    writeFileSync(
      otherFile,
      nativeEntry(otherId, 1, "Other opening") +
        progress(8192) +
        nativeEntry(otherId, 2, "Other newest"),
      { flag: "wx" },
    );
    return readOtherPage(retain);
  };
  const appendOther = (index: number, text: string) => {
    appendFileSync(otherFile, progress(4096) + nativeEntry(otherId, index, text));
    return readOtherPage(false);
  };
  return {
    file,
    read,
    readWorker,
    entry,
    readOther,
    readOtherPage,
    appendOther,
    root,
    workspace,
    sessions,
  };
}

function registerCodexHistory(
  { root, workspace, sessions }: ReturnType<typeof historyCapacityFixture>,
  compact = false,
) {
  const home = path.join(root, ".codex");
  const native = "0199a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
  const transcript = path.join(home, "sessions", `rollout-${native}.jsonl`);
  mkdirSync(path.dirname(transcript), { recursive: true });
  const line = (record: object) => JSON.stringify(record) + "\n";
  const fill = (bytes: number) =>
    line({
      type: "progress",
      data: "p".repeat(bytes - line({ type: "progress", data: "" }).length),
    });
  const meta = line({
    type: "session_meta",
    payload: { id: native, cwd: workspace, source: "cli" },
  });
  const message = (text: string) =>
    line({
      timestamp: "2026-10-01T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: text },
    });
  const latest = message("Codex newest");
  const gap = compact
    ? fill(8192)
    : fill(16384) + fill(4 * 1024 * 1024 - 24 * 1024 - 8192 - 1 - latest.length);
  writeFileSync(transcript, meta + message("Codex original") + gap + latest);
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    db.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER)",
    );
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,0)").run(
      native,
      transcript,
      workspace,
      "Rollout",
      "cli",
    );
  } finally {
    db.close();
  }
  const read = (cursor: string | null = null, retain = true) =>
    sessions.eventsForNative(
      "codex",
      native,
      workspace,
      cursor,
      compact ? 1 : 5,
      undefined,
      retain,
    );
  return { read, transcript };
}

async function retainFirstPages(
  read: ReturnType<typeof historyCapacityFixture>["read"],
  count: number,
  limit?: number,
) {
  const tickets: string[] = [];
  for (let attempt = 0; attempt < count; attempt++) {
    const page = await read(null, true, limit);
    expect(page.events.map(({ content }) => content)).toEqual(["Newest row"]);
    expect(page.next_cursor).toEqual(expect.any(String));
    tickets.push(page.next_cursor!);
  }
  expect(new Set(tickets).size).toBe(count);
  return tickets;
}

async function fullCursorSlots() {
  const source = historyCapacityFixture(0, true);
  return { ...source, tickets: await retainFirstPages(source.read, 32, 1) };
}

it.each([0, 1024])(
  "R11 capacity reclaims an idle cursor before the twentieth stable open (tail extra=%i)",
  async (extraTailBytes) => {
    const { read } = historyCapacityFixture(extraTailBytes);
    const tickets = new Set<string>();
    let scope: string | undefined;
    for (let attempt = 1; attempt <= 21; attempt++) {
      const result = await read().then(
        (page) => ({ page }),
        (error: unknown) => ({ error }),
      );
      expect.soft(result, `stable open ${attempt}`).toHaveProperty("page");
      if (!("page" in result)) continue;
      const { page } = result;
      expect(page.events.map(({ content }) => content)).toEqual(["Newest row"]);
      expect(page.next_cursor).toEqual(expect.any(String));
      expect(tickets.has(page.next_cursor!)).toBe(false);
      tickets.add(page.next_cursor!);
      scope ??= page.block_source_scope;
      expect(page.block_source_scope).toEqual(scope);
    }
    expect(tickets.size).toBe(21);
    await expect(read([...tickets].at(-1))).resolves.toMatchObject({
      events: [{ content: "Opening row" }],
      block_source_scope: scope,
    });
  },
);

it("R11 capacity keeps frontend tickets and LRU order across a background read", async () => {
  const { read, tickets } = await fullCursorSlots();
  const lastIssued = tickets.at(-1)!;
  const refreshed = tickets[0]!;
  // A no-ticket read can reuse this source without consuming a cursor slot.
  await expect(read(null, false, 1)).resolves.toMatchObject({
    events: [{ content: "Newest row" }],
    next_cursor: UNRETAINED_CURSOR,
  });
  for (const cursor of [lastIssued, refreshed]) {
    await expect(read(cursor, false)).resolves.toMatchObject({
      events: [{ content: "Opening row" }],
    });
  }

  const reopened = await read(null, true, 1);
  expect(reopened.events.map(({ content }) => content)).toEqual(["Newest row"]);
  expect(reopened.next_cursor).toEqual(expect.any(String));
  // The accessed cursors remain available; an idle predecessor is reclaimed.
  await expect(read(refreshed, false)).resolves.toMatchObject({
    events: [{ content: "Opening row" }],
  });
  await expect(read(tickets[1]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
});

it("R11 capacity refuses background reservation without evicting a frontend ticket", async () => {
  // This tail geometry leaves less room than an unrelated source's two proof windows.
  const { read, readOther } = historyCapacityFixture(512);
  const tickets = await retainFirstPages(read, 19);
  const expectTicketsUsable = async () => {
    for (const cursor of tickets)
      await expect(read(cursor, false)).resolves.toMatchObject({
        events: [{ content: "Opening row" }],
      });
  };
  await expectTicketsUsable();
  await expect(readOther(false)).rejects.toThrow("TRANSCRIPT_SCAN_STATE_LIMIT");
  await expectTicketsUsable();
});

it.each(["append evidence", "source replacement"] as const)(
  "R12 capacity first unrelated background read succeeds after %s",
  async (cause) => {
    const { file, entry, read, readWorker, readOther } = historyCapacityFixture(512);
    const tickets = await retainFirstPages(read, 19);
    if (cause === "append evidence") {
      const offset = readFileSync(file).indexOf("Newest row");
      expect(offset).toBeGreaterThan(0);
      const fd = openSync(file, "r+");
      try {
        writeSync(fd, Buffer.from("Edited row"), 0, 10, offset);
      } finally {
        closeSync(fd);
      }
      appendFileSync(file, entry(3, "Added row"));
      await expect(readWorker()).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    } else {
      renameSync(file, `${file}.moved`);
      writeFileSync(file, entry(1, "Replacement opening") + entry(2, "Replacement newest"));
      await expect(read(tickets[0]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    }

    // An unrelated session can use the released bytes before any more old tickets are presented.
    await expect(readOther(false)).resolves.toMatchObject({
      events: [{ content: "Other newest" }],
      next_cursor: UNRETAINED_CURSOR,
    });
    for (const cursor of tickets)
      await expect(read(cursor, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
  },
);

it.each([0, 18, 19])("R12 capacity Codex foreground with %i idle Claude tickets", async (count) => {
  const source = historyCapacityFixture(512);
  const codex = registerCodexHistory(source);
  const tickets = await retainFirstPages(source.read, count);

  const first = await codex.read();
  expect(first).toMatchObject({
    events: [{ content: "Codex newest" }],
    next_cursor: expect.any(String),
  });
  await expect(codex.read(first.next_cursor)).resolves.toMatchObject({
    events: [{ content: "Codex original" }],
  });
  if (count) {
    await expect(source.read(tickets.at(-1)!, false)).resolves.toMatchObject({
      events: [{ content: "Opening row" }],
    });
    const oldest = source.read(tickets[0]!, false);
    if (count === 19) await expect(oldest).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    else await expect(oldest).resolves.toMatchObject({ events: [{ content: "Opening row" }] });
  }
});

it("R12 capacity Claude can reclaim the least recently used Codex ticket", async () => {
  const source = historyCapacityFixture(0, true);
  const codex = registerCodexHistory(source, true);
  const tickets: string[] = [];
  for (let index = 0; index < 32; index++) {
    const result = await codex.read();
    expect(result).toMatchObject({
      events: [{ content: "Codex newest" }],
      next_cursor: expect.any(String),
    });
    tickets.push(result.next_cursor!);
  }
  const firstTicket = tickets[0]!;
  await expect(codex.read(firstTicket, false)).resolves.toMatchObject({
    events: [{ content: "Codex original" }],
  });
  await expect(source.read(null, true, 1)).resolves.toMatchObject({
    events: [{ content: "Newest row" }],
    next_cursor: expect.any(String),
  });
  await expect(codex.read(tickets[1]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
  await expect(codex.read(firstTicket, false)).resolves.toMatchObject({
    events: [{ content: "Codex original" }],
  });
});

it("R12 capacity protects a Codex input during another session's asynchronous foreground read", async () => {
  const source = historyCapacityFixture(0, true);
  const codex = registerCodexHistory(source, true);
  const first = await codex.read();
  expect(first.next_cursor).toEqual(expect.any(String));
  const tickets = await retainFirstPages(source.read, 31, 1);
  appendFileSync(codex.transcript, JSON.stringify({ type: "progress", data: "appended" }) + "\n");

  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const request = new AsyncLocalStorage<boolean>();
  io.pageProbe = {
    file: codex.transcript,
    afterRead() {},
    beforeRead() {
      if (!request.getStore()) return;
      reached.resolve();
      return released.promise;
    },
  };
  const pending = request.run(true, () => codex.read(first.next_cursor, false));
  try {
    await Promise.race([
      reached.promise,
      pending.then(() => {
        throw new Error("Codex continuation never entered the native read");
      }),
    ]);
    await expect(source.read(null, true, 1)).resolves.toMatchObject({
      events: [{ content: "Newest row" }],
      next_cursor: expect.any(String),
    });
    await expect(source.read(tickets[0]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
    released.resolve();
    await expect(pending).resolves.toMatchObject({ events: [{ content: "Codex original" }] });
  } finally {
    released.resolve();
    await pending.catch(() => {});
    io.pageProbe = undefined;
  }
});

it("R12 capacity protects the synchronous input against reentrant cursor issuance", () => {
  const { transcript } = registerCodexHistory(historyCapacityFixture(), true);
  const paging = new SessionPaging();
  cleanups.push(() => paging.clear());
  const read = (cursor: string | null = null, retain = true) =>
    paging.read(transcript, cursor, 1, "codex", {}, retain);
  const oldest = read().next_cursor;
  expect(oldest).toEqual(expect.any(String));
  for (let index = 1; index < 32; index++) expect(read().next_cursor).toEqual(expect.any(String));

  let issued = 0;
  io.syncProbe = (file) => {
    if (file !== transcript) return;
    io.syncProbe = undefined;
    for (; issued < 32; issued++) expect(read().next_cursor).toEqual(expect.any(String));
  };
  try {
    expect(read(oldest, false).events).toMatchObject([{ content: "Codex original" }]);
    expect(issued).toBe(32);
  } finally {
    io.syncProbe = undefined;
  }
});

it("R11 capacity releases obsolete tail windows as a growing background page is replaced", async () => {
  const { read, readOther, appendOther } = historyCapacityFixture(1024);
  const tickets = await retainFirstPages(read, 19);

  const original = await readOther(false);
  expect(original).toMatchObject({
    events: [{ content: "Other newest" }],
    next_cursor: UNRETAINED_CURSOR,
    block_source_scope: expect.any(String),
  });
  // Each append moves the EOF window beyond the preceding one without changing the source.
  for (let index = 3; index <= 8; index++) {
    const text = `Other append ${index}`;
    await expect(appendOther(index, text)).resolves.toMatchObject({
      events: [{ content: text }],
      next_cursor: UNRETAINED_CURSOR,
      block_source_scope: original.block_source_scope,
    });
  }

  for (const cursor of tickets)
    await expect(read(cursor, false)).resolves.toMatchObject({
      events: [{ content: "Opening row" }],
    });
});

function pauseCursorReads(
  file: string,
  read: ReturnType<typeof historyCapacityFixture>["read"],
  tickets: string[],
) {
  const readers = new AsyncLocalStorage<number>();
  const gates = tickets.map(() => ({
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    held: false,
  }));
  io.pageProbe = {
    file,
    afterRead() {},
    beforeRead(position, bytes) {
      const index = readers.getStore();
      if (index === undefined || position !== 0 || bytes !== 4096) return;
      const gate = gates[index]!;
      if (gate.held) return;
      gate.held = true;
      gate.reached.resolve();
      return gate.release.promise;
    },
  };
  const pending = tickets.map((cursor, index) =>
    readers.run(index, () =>
      read(cursor, false).then(
        (page) => ({ page }),
        (error: unknown) => ({ error }),
      ),
    ),
  );
  const reached = Promise.all(
    gates.map((gate, index) =>
      Promise.race([
        gate.reached.promise,
        pending[index]!.then((result) => {
          throw new Error(`Input ticket ${index + 1} finished before it reached the read gate`, {
            cause: result,
          });
        }),
      ]),
    ),
  );
  const resumeAll = async () => {
    for (const gate of gates) gate.release.resolve();
    await Promise.all(pending);
    io.pageProbe = undefined;
  };
  return { gates, pending, reached, resumeAll };
}

it("R11 capacity protects input tickets in flight and recovers after the oldest reader releases", async () => {
  const { file, read, entry, tickets } = await fullCursorSlots();
  appendFileSync(file, entry(3, "Appended row"));
  const { gates, pending, reached, resumeAll } = pauseCursorReads(file, read, tickets);
  try {
    await reached;
    await expect(read(null, true, 1)).rejects.toThrow("TRANSCRIPT_SCAN_STATE_LIMIT");

    gates[0]!.release.resolve();
    const oldest = await pending[0]!;
    expect(oldest).toMatchObject({ page: { events: [{ content: "Opening row" }] } });
    const recovered = await read(null, true, 1);
    expect(recovered.events.map(({ content }) => content)).toEqual(["Appended row"]);
    expect(recovered.next_cursor).toEqual(expect.any(String));
    expect(recovered.block_source_scope).toBe(
      "page" in oldest ? oldest.page.block_source_scope : undefined,
    );
    await expect(read(tickets[0]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");

    for (const gate of gates) gate.release.resolve();
    for (const result of await Promise.all(pending.slice(1)))
      expect(result).toMatchObject({
        page: {
          events: [{ content: "Opening row" }],
          block_source_scope: recovered.block_source_scope,
        },
      });
  } finally {
    await resumeAll();
  }
});

it.each(["page invalidation", "reader clear"] as const)(
  "R12 capacity retains retired tickets until the last input reader releases (%s)",
  async (cause) => {
    const { file, read, readWorker, entry, tickets, readOther, readOtherPage, sessions } =
      await fullCursorSlots();
    appendFileSync(file, entry(3, "Appended row"));

    // Two borrowers share the oldest record. It must stay charged after either one leaves.
    const { gates, pending, reached, resumeAll } = pauseCursorReads(file, read, [
      tickets[0]!,
      ...tickets,
    ]);
    try {
      await reached;
      if (cause === "reader clear") sessions.close();
      else {
        const offset = readFileSync(file).indexOf("Newest row");
        expect(offset).toBeGreaterThan(0);
        const fd = openSync(file, "r+");
        try {
          writeSync(fd, Buffer.from("Edited row"), 0, 10, offset);
        } finally {
          closeSync(fd);
        }
        appendFileSync(file, entry(4, "Additional row"));
        await expect(readWorker()).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
      }
      await expect(read(tickets[0]!, false)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
      await expect(readOther(true)).rejects.toThrow("TRANSCRIPT_SCAN_STATE_LIMIT");
      gates[0]!.release.resolve();
      expect(await pending[0]).toEqual({
        error: expect.objectContaining({ message: "TRANSCRIPT_CURSOR_STALE" }),
      });
      await expect(readOtherPage(true)).rejects.toThrow("TRANSCRIPT_SCAN_STATE_LIMIT");
      gates[1]!.release.resolve();
      expect(await pending[1]).toEqual({
        error: expect.objectContaining({ message: "TRANSCRIPT_CURSOR_STALE" }),
      });
      const replacement = await read(null, true, 1);
      expect(replacement).toMatchObject({
        events: [{ content: cause === "reader clear" ? "Appended row" : "Additional row" }],
        next_cursor: expect.any(String),
      });

      await resumeAll();
      for (const result of await Promise.all(pending))
        expect(result).toEqual({
          error: expect.objectContaining({ message: "TRANSCRIPT_CURSOR_STALE" }),
        });
      await expect(read(replacement.next_cursor, false)).resolves.toMatchObject({
        events: expect.arrayContaining([expect.objectContaining({ content: "Opening row" })]),
      });
    } finally {
      await resumeAll();
    }
  },
);

const directoryReadCases = (["catalog", "unmanaged"] as const).flatMap((entry) =>
  [0, 70, 100].map((prefixKiB) => ({ entry, prefixKiB })),
);

type DirectoryReadEntry = (typeof directoryReadCases)[number]["entry"];

function readDirectoryPage(
  f: Awaited<ReturnType<typeof fixture>>,
  entry: DirectoryReadEntry,
  limit = 20,
) {
  return entry === "catalog"
    ? f.sessions.events({ sessionId: f.id, limit })
    : f.sessions.claudeEventsForSession(f.id, null, limit);
}

it.each(directoryReadCases)(
  "reads the $entry cold fallback after a stable $prefixKiB KiB prefix without warming the list",
  async ({ entry, prefixKiB }) => {
    const f = await fixture();
    const outside = path.join(f.root, "workspacX");
    mkdirSync(outside);
    writeFileSync(
      path.join(path.dirname(f.file), "sessions-index.json"),
      JSON.stringify({
        version: 1,
        entries: [{ sessionId: f.nativeId, projectPath: f.workspace, fullPath: f.file }],
      }),
    );
    const prefix = JSON.stringify({ type: "progress", data: "x".repeat(prefixKiB * 1024) }) + "\n";
    const unrelatedDirectory = JSON.stringify({ type: "progress", projectPath: outside }) + "\n";
    const reply = "Synthetic current reply";
    writeFileSync(f.file, prefix + unrelatedDirectory + f.head + f.message(reply, "assistant"));
    const originalVersion = lstatSync(f.file, { bigint: true });
    const listing = vi.spyOn(ClaudeSessions.prototype, "list");
    const first = await readDirectoryPage(f, entry, 1);
    expect(listing).toHaveBeenCalledTimes(1);
    expect(first.events.map(({ content }) => content)).toContain(reply);
    expect(first.block_source_scope).toEqual(expect.any(String));
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(lstatSync(f.file, { bigint: true })).toMatchObject({
      dev: originalVersion.dev,
      ino: originalVersion.ino,
      size: originalVersion.size,
      mtimeNs: originalVersion.mtimeNs,
      ctimeNs: originalVersion.ctimeNs,
    });
    const repeat = await readDirectoryPage(f, entry, 1);
    expect(repeat.events.map(({ content }) => content)).toContain(reply);
    expect(repeat.block_source_scope).toBe(first.block_source_scope);
  },
);

it.each(directoryReadCases)(
  "keeps the $entry Claude first page usable after the candidate's early workspace evidence changes ($prefixKiB KiB prefix)",
  async ({ entry, prefixKiB }) => {
    const f = await fixture();
    const outside = path.join(f.root, "workspacX");
    mkdirSync(outside);
    const previous = JSON.stringify({ ...JSON.parse(f.head), cwd: outside }) + "\n";
    expect(Buffer.byteLength(previous)).toBe(Buffer.byteLength(f.head));
    const padding =
      JSON.stringify({ type: "file-history-snapshot", data: "x".repeat(64 * 1024) }) + "\n";
    const prefix = prefixKiB
      ? JSON.stringify({ type: "progress", data: "x".repeat(prefixKiB * 1024) }) + "\n"
      : "";
    const earlier = f.message("Synthetic earlier input");
    const latest = f.message("Synthetic latest reply", "assistant");
    writeFileSync(
      f.file,
      prefix + previous + padding.repeat(52) + earlier + padding.repeat(76) + latest,
    );

    const syncBefore = io.bytes.get(f.file) ?? 0;
    let pagingBytes = 0;
    let changed = 0;
    io.pageProbe = { file: f.file, afterRead: (_position, bytes) => (pagingBytes += bytes) };
    const changedInBlock = prefixKiB ? 64 * 1024 : 0;
    io.syncProbe = (file, bytes, position) => {
      if (file !== f.file || position !== changedInBlock || !bytes || changed) return;
      changed++;
      const fd = openSync(file, "r+");
      try {
        writeSync(fd, Buffer.from(f.head), 0, Buffer.byteLength(f.head), Buffer.byteLength(prefix));
      } finally {
        closeSync(fd);
      }
      appendFileSync(file, JSON.stringify({ type: "mode", mode: "normal" }) + "\n");
    };
    try {
      const first = await readDirectoryPage(f, entry);
      expect(changed).toBe(1);
      expect(first.events.map(({ content }) => content)).toContain("Synthetic latest reply");
      expect(first.block_source_scope).toEqual(expect.any(String));
      expect(first.next_cursor).toEqual(expect.any(String));
      const syncBytes = (io.bytes.get(f.file) ?? 0) - syncBefore;
      expect(
        syncBytes + pagingBytes,
        `first page read ${syncBytes} synchronous and ${pagingBytes} asynchronous target bytes`,
      ).toBeLessThanOrEqual(4 * 1024 ** 2);
      io.pageProbe = undefined;
      const older = await f.sessions.eventsForNative(
        "claude-code",
        f.nativeId,
        f.workspace,
        first.next_cursor,
        20,
      );
      expect(older.events.map(({ content }) => content)).toContain("Synthetic earlier input");
      expect(older.block_source_scope).toBe(first.block_source_scope);
    } finally {
      io.syncProbe = undefined;
      io.pageProbe = undefined;
    }
  },
);

it("leaves room for a complete Claude fallback when the cold candidate would find its directory too late", async () => {
  const f = await fixture();
  const outside = path.join(f.root, "workspacX");
  mkdirSync(outside);
  writeFileSync(
    path.join(path.dirname(f.file), "sessions-index.json"),
    JSON.stringify({
      version: 1,
      entries: [{ sessionId: f.nativeId, projectPath: f.workspace, fullPath: f.file }],
    }),
  );
  const opening = JSON.parse(f.head);
  delete opening.cwd;
  const lateDirectory = JSON.stringify({ type: "progress", projectPath: outside }) + "\n";
  const paddedHead = JSON.stringify({ type: "progress", data: "x".repeat(1600 * 1024) }) + "\n";
  const padding =
    JSON.stringify({ type: "file-history-snapshot", data: "x".repeat(64 * 1024) }) + "\n";
  const earlier = f.message("Synthetic earlier input");
  const current = f.message("Synthetic latest reply", "assistant");
  writeFileSync(
    f.file,
    JSON.stringify(opening) +
      "\n" +
      paddedHead +
      lateDirectory +
      earlier +
      padding.repeat(100) +
      current,
  );

  const syncBefore = io.bytes.get(f.file) ?? 0;
  let pagingBytes = 0;
  io.pageProbe = { file: f.file, afterRead: (_position, bytes) => (pagingBytes += bytes) };
  const first = await readDirectoryPage(f, "catalog").finally(() => {
    io.pageProbe = undefined;
  });
  const syncBytes = (io.bytes.get(f.file) ?? 0) - syncBefore;
  expect(first.events.map(({ content }) => content)).toContain("Synthetic latest reply");
  expect(first.block_source_scope).toEqual(expect.any(String));
  expect(first.next_cursor).toEqual(expect.any(String));
  expect(syncBytes + pagingBytes).toBeLessThanOrEqual(4 * 1024 ** 2);
  const older = await f.sessions.events({ sessionId: f.id, cursor: first.next_cursor, limit: 20 });
  expect(older.events.map(({ content }) => content)).toContain("Synthetic earlier input");
  expect(older.block_source_scope).toBe(first.block_source_scope);
});

it.each(["ordinary", "sidechain", "other native ID"] as const)(
  "checks the original Claude directory evidence beyond the first block (%s)",
  async (kind) => {
    const f = await fixture();
    const padding = (
      JSON.stringify({ type: "progress", data: "x".repeat(4 * 1024) }) + "\n"
    ).repeat(17);
    const main = JSON.parse(f.head);
    if (kind === "sidechain") main.isSidechain = true;
    const latest = JSON.parse(f.message("Synthetic current reply", "assistant"));
    if (kind === "other native ID") latest.sessionId = randomUUID();
    writeFileSync(f.file, padding + JSON.stringify(main) + "\n" + JSON.stringify(latest) + "\n");
    const discoveries = vi.spyOn(ClaudeSessions.prototype, "list");
    const read = f.sessions.claudeEventsForSession(f.id, null, 20);
    if (kind === "ordinary") {
      expect((await read).events.map(({ content }) => content)).toContain(
        "Synthetic current reply",
      );
      expect(discoveries).not.toHaveBeenCalled();
    } else {
      await expect(read).rejects.toThrow(
        kind === "sidechain" ? "session-workspace-mismatch" : "session-unavailable",
      );
    }
  },
);

it.each(
  (["catalog", "unmanaged"] as const).flatMap((entry) =>
    [false, true].map((nativeMatch) => ({ entry, nativeMatch })),
  ),
)(
  "refuses a superseded full directory scan for the $entry page and recovers (native match=$nativeMatch)",
  async ({ entry, nativeMatch }) => {
    const f = await fixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(64 * 1024) }) + "\n";
    writeFileSync(
      path.join(path.dirname(f.file), "sessions-index.json"),
      JSON.stringify({
        version: 1,
        entries: [{ sessionId: f.nativeId, projectPath: f.workspace, fullPath: f.file }],
      }),
    );
    const current = f.message("Synthetic current reply", "assistant");
    const latest = f.message("Synthetic latest reply", "assistant");
    const anotherId = randomUUID();
    const drifted = current.replace(
      nativeMatch ? "Synthetic current reply" : f.nativeId,
      nativeMatch ? "Synthetic current draft" : anotherId,
    );
    expect(Buffer.byteLength(drifted)).toBe(Buffer.byteLength(current));
    const wrongAt = Buffer.byteLength(f.head + padding.repeat(2));
    writeFileSync(f.file, f.head + padding.repeat(2) + drifted + padding.repeat(60));
    const syncBefore = io.bytes.get(f.file) ?? 0;
    let changed = 0;
    let pagingBytes = 0;
    io.pageProbe = { file: f.file, afterRead: (_position, bytes) => (pagingBytes += bytes) };
    io.syncProbe = (file, bytes, position) => {
      if (file !== f.file || position < 2 * 1024 ** 2 || !bytes || changed) return;
      changed++;
      const fd = openSync(file, "r+");
      try {
        writeSync(fd, Buffer.from(current), 0, Buffer.byteLength(current), wrongAt);
      } finally {
        closeSync(fd);
      }
      appendFileSync(file, latest);
    };
    try {
      await expect(readDirectoryPage(f, entry)).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
      expect(changed).toBe(1);
      const listingBytes = 2304 * 1024;
      const ownerReadBytes = entry === "unmanaged" ? 256 * 1024 : 0;
      expect((io.bytes.get(f.file) ?? 0) - syncBefore).toBe(listingBytes + ownerReadBytes);
      expect(pagingBytes).toBe(0);
    } finally {
      io.syncProbe = undefined;
      io.pageProbe = undefined;
    }
    const stable = await readDirectoryPage(f, entry);
    expect(stable.events.map(({ content }) => content)).toContain("Synthetic latest reply");
    expect(stable.next_cursor).toEqual(expect.any(String));
  },
);

describe("Claude read observation cost and identity boundaries", () => {
  it.skipIf(process.platform === "win32")(
    "identifies a resumed terminal separately from idle or background Claude history",
    async () => {
      const f = await fixture();
      const run = vi.mocked(f.commands.run);
      await expect(f.owner.hasRunningNativeTerminal(f.id)).resolves.toBe(false);
      await expect(f.owner.hasRunningNativeTerminal("missing")).resolves.toBe(false);

      const response = (output: string) => ({
        success: true,
        bytes: Buffer.from(output),
        error: "",
        truncated: false,
        exitCode: 0,
      });
      let args = "--resume another-session";
      run.mockImplementation(async (program) =>
        response(
          program === "/bin/ps" ? `123 123 Mon Oct 19 00:00:00 2026 claude ${args}\n` : "[]",
        ),
      );
      await expect(f.owner.hasRunningNativeTerminal(f.id)).resolves.toBe(false);
      args = `-p --resume ${f.nativeId}`;
      await expect(f.owner.hasRunningNativeTerminal(f.id)).resolves.toBe(false);
      args = `--resume ${f.nativeId}`;
      await expect(f.owner.hasRunningNativeTerminal(f.id)).resolves.toBe(true);
    },
  );

  it("reads a saved main-session context count while an external terminal owns execution", async () => {
    const f = await fixture();
    appendFileSync(
      f.file,
      JSON.stringify({
        type: "assistant",
        sessionId: f.nativeId,
        cwd: f.workspace,
        uuid: randomUUID(),
        isSidechain: false,
        timestamp: "2026-11-18T02:06:43.033Z",
        message: {
          role: "assistant",
          model: "native-model",
          content: [],
          usage: {
            input_tokens: 2,
            cache_read_input_tokens: 738221,
            cache_creation_input_tokens: 184,
          },
        },
      }) + "\n",
    );
    vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockResolvedValue({
      kind: "interactive",
      pid: 12345,
      source: "agents",
    });
    const document = vi.spyOn(f.sessions, "document");
    const fingerprint = vi.spyOn(f.sessions, "verifiedClaudeControlTarget");
    // Ordinary native records can push the last assistant report outside the live read budget.
    appendFileSync(
      f.file,
      JSON.stringify({ type: "progress", data: "x".repeat(600 * 1024) }) + "\n",
    );
    const live = await f.owner.live(f.id, true);
    expect(live).toMatchObject({
      sendEnabled: false,
      ownershipReason: "claude-owner-busy",
      usage: { available: false },
    });
    const usage = await f.owner.request({ operation: "usage", sessionId: f.id });
    expect(usage).toMatchObject({ available: true, historical: true, usedTokens: 738407 });
    expect(usage).not.toHaveProperty("contextWindow");
    expect(usage).not.toHaveProperty("percent");
    const settings = await f.owner.request({ operation: "settings-state", sessionId: f.id });
    expect(settings).toMatchObject({
      current: { model: null },
      selected: { model: null },
      historicalSettings: { model: "native-model" },
    });
    expect(document).not.toHaveBeenCalled();
    expect(fingerprint).not.toHaveBeenCalled();
  });

  it("shows the last native model behind appended metadata without confirming pending settings", async () => {
    const f = await fixture();
    const assistant = JSON.parse(f.message("Synthetic last reply", "assistant"));
    assistant.message.model = "native-model";
    assistant.message.usage = { input_tokens: 24_606 };
    appendFileSync(f.file, JSON.stringify(assistant) + "\n");
    const adapterMetadata = JSON.stringify({ type: "progress", data: "x".repeat(256 * 1024) });
    appendFileSync(f.file, (adapterMetadata + "\n").repeat(9));
    new ClaudeHostStateStore(f.root, f.owner.bootId).update(f.id, (state) => {
      state.settings = { model: "opus", effort: "max" };
    });
    const document = vi.spyOn(f.sessions, "document");

    const settings = await f.owner.request({ operation: "settings-state", sessionId: f.id });
    expect(settings).toMatchObject({
      current: { model: null, effort: null },
      selected: { model: "opus", effort: "max" },
      historicalSettings: { model: "native-model" },
      applicationStatus: "pending",
      models: [],
      writable: { model: { available: false }, effort: { available: false } },
    });
    expect(await f.owner.request({ operation: "usage", sessionId: f.id })).toMatchObject({
      available: false,
    });
    expect(document).not.toHaveBeenCalled();
  });

  it("resolves only the target for an unmanaged live read and each history page", async () => {
    const f = await fixture();
    const discoveries = vi.spyOn(ClaudeSessions.prototype, "list");
    const targeted = vi.spyOn(ClaudeSessions.prototype, "targetedSource");
    const document = vi.spyOn(f.sessions, "document");
    const fingerprint = vi.spyOn(f.sessions, "verifiedClaudeControlTarget");
    await f.owner.live(f.id, true);
    expect(targeted).toHaveBeenCalledExactlyOnceWith(f.nativeId, f.workspace);
    expect(document).not.toHaveBeenCalled();
    expect(fingerprint).not.toHaveBeenCalled();
    targeted.mockClear();
    const page = (await f.owner.events(f.id, null, 50)) as {
      events: unknown[];
      next_cursor: string;
    };
    expect(page.events).toHaveLength(40); // 20 user turns with one reply each.
    expect(page.next_cursor).toBeTruthy();
    expect(targeted).toHaveBeenCalledExactlyOnceWith(f.nativeId, f.workspace);
    targeted.mockClear();
    const older = (await f.owner.events(f.id, page.next_cursor, 50)) as { events: unknown[] };
    expect(older.events).toHaveLength(50);
    expect(targeted).toHaveBeenCalledExactlyOnceWith(f.nativeId, f.workspace);
    expect(discoveries).not.toHaveBeenCalled();
    expect(document).not.toHaveBeenCalled();
    expect(fingerprint).not.toHaveBeenCalled();
  });

  it("reuses history timestamp scans until content, identity or known native sessions change", async () => {
    const f = await fixture();
    await f.sessions.list("claude-code", f.workspace);
    expect(io.bytes.get(f.history) ?? 0).toBe(0);
    const historyTime = lstatSync(f.history).mtime;
    const before = readFileSync(f.history, "utf8");
    const next = before.replace("1786060800000", "1886060800000");
    expect(next.length).toBe(before.length);
    const replacement = `${f.history}.replacement`;
    writeFileSync(replacement, next);
    utimesSync(replacement, historyTime, historyTime);
    renameSync(replacement, f.history);
    io.bytes.clear();
    const changed = await f.sessions.list("claude-code", f.workspace);
    expect(io.bytes.get(f.history)).toBe(Buffer.byteLength(next));
    expect(changed.sessions[0].updated_at).toBe(
      new Date(1_886_060_800_000).toISOString().replace(".000Z", "Z"),
    );
    io.bytes.clear();
    await f.sessions.list("claude-code", f.workspace);
    expect(io.bytes.get(f.history) ?? 0).toBe(0);
    appendFileSync(
      f.history,
      JSON.stringify({ sessionId: f.nativeId, timestamp: 1_986_060_800_000 }) + "\n",
    );
    const appended = await f.sessions.list("claude-code", f.workspace);
    expect(appended.sessions[0].updated_at).toBe(
      new Date(1_986_060_800_000).toISOString().replace(".000Z", "Z"),
    );
    const added = randomUUID();
    appendFileSync(
      f.history,
      JSON.stringify({ sessionId: added, timestamp: 1_986_060_800_000 }) + "\n",
    );
    await f.sessions.list("claude-code", f.workspace);
    writeFileSync(
      path.join(path.dirname(f.file), `${added}.jsonl`),
      f.head.replaceAll(f.nativeId, added),
    );
    io.bytes.clear();
    const discovered = await f.sessions.list("claude-code", f.workspace);
    expect(discovered.sessions.find((row) => row.native_ref === added)?.updated_at).toBe(
      new Date(1_986_060_800_000).toISOString().replace(".000Z", "Z"),
    );
    expect(io.bytes.get(f.history)).toBeGreaterThan(0);
  });

  it("invalidates observation versions for append and same-size replacement with a restored mtime", async () => {
    const f = await fixture();
    const initial = await f.owner.historyVersion(f.id);
    expect(await f.owner.historyVersion(f.id)).toBe(initial);
    appendFileSync(f.file, f.message("Appended record"));
    const appended = await f.owner.historyVersion(f.id);
    expect(appended).not.toBe(initial);
    const stat = lstatSync(f.file),
      replacement = `${f.file}.replacement`;
    writeFileSync(replacement, readFileSync(f.file));
    utimesSync(replacement, stat.atime, stat.mtime);
    renameSync(replacement, f.file);
    expect(await f.owner.historyVersion(f.id)).not.toBe(appended);
  });

  it("never reuses observation identity after an indexed transcript changes owner", async () => {
    const f = await fixture();
    await f.owner.live(f.id, true);
    await f.owner.events(f.id, null, 50);
    const stat = lstatSync(f.file),
      other = randomUUID();
    const replacement = `${f.file}.replacement`;
    writeFileSync(replacement, readFileSync(f.file, "utf8").replaceAll(f.nativeId, other));
    utimesSync(replacement, stat.atime, stat.mtime);
    renameSync(replacement, f.file);
    await expect(f.owner.live(f.id, true)).rejects.toThrow("session-unavailable");
    await expect(f.owner.events(f.id, null, 50)).rejects.toThrow("session-unavailable");
    await expect(f.owner.historyVersion(f.id)).rejects.toThrow("session-unavailable");
  });

  it.each(["workspace", "sidechain"] as const)(
    "rechecks the transcript header despite an unchanged index claiming valid %s",
    async (changed) => {
      const f = await fixture();
      writeFileSync(
        path.join(path.dirname(f.file), "sessions-index.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              sessionId: f.nativeId,
              projectPath: f.workspace,
              fullPath: f.file,
              isSidechain: false,
            },
          ],
        }),
      );
      await f.owner.live(f.id, true);
      const rows = readFileSync(f.file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => {
          const row = JSON.parse(line);
          if (changed === "workspace") row.cwd = f.root;
          else row.isSidechain = true;
          return JSON.stringify(row);
        });
      writeFileSync(f.file, rows.join("\n") + "\n");
      const reason =
        changed === "workspace"
          ? "session-workspace-mismatch"
          : "auxiliary-session-not-controllable";
      const headsBefore = io.headers.get(f.file) ?? 0;
      await expect(f.owner.live(f.id, true)).rejects.toThrow(reason);
      expect(io.headers.get(f.file)).toBeGreaterThan(headsBefore);
      await expect(f.owner.events(f.id, null, 50)).rejects.toThrow(reason);
      await expect(f.owner.historyVersion(f.id)).rejects.toThrow(reason);
    },
  );

  it.skipIf(!["darwin", "linux"].includes(process.platform))(
    "keeps fresh control fingerprints and external-owner admission after cached observations",
    async () => {
      const f = await fixture();
      await f.owner.live(f.id, true);
      await f.owner.events(f.id, null, 50);
      appendFileSync(f.file, f.message("Changed after observation"));
      vi.spyOn(ClaudeSessionOwnerProbe.prototype, "check").mockResolvedValue({
        kind: "interactive",
        pid: 234567,
        source: "ps",
      });
      await expect(
        f.owner.request({
          operation: "send",
          sessionId: f.id,
          requestId: randomUUID(),
          deviceId: "synthetic-device",
          runtimeBootId: f.owner.bootId,
          expectedRevision: (await f.owner.live(f.id, true)).revision,
          experimentalEnabled: true,
          text: "Continue the session",
        }),
      ).resolves.toMatchObject({
        accepted: false,
        error: "claude-owner-busy",
        controlOutcome: "not-dispatched",
      });
    },
  );

  it("bounds first-page and ten unchanged observations independently of a 32 MiB old transcript", async () => {
    const f = await fixture(32);
    const baselineStart = performance.now();
    await legacyNativeObservation(f);
    const baselineMs = performance.now() - baselineStart;
    const baselineBytes = io.bytes.get(f.file) ?? 0;
    expect(baselineBytes).toBeGreaterThan(64 * 1024 * 1024);
    io.bytes.clear();
    const start = performance.now();
    await f.owner.live(f.id, true);
    await f.owner.events(f.id, null, 50);
    const firstPageMs = performance.now() - start,
      firstPageBytes = io.bytes.get(f.file) ?? 0;
    expect(firstPageBytes).toBeLessThan(1024 * 1024);
    io.bytes.clear();
    const unchangedStart = performance.now(),
      version = await f.owner.historyVersion(f.id);
    for (let index = 0; index < 10; index++) {
      expect(await f.owner.historyVersion(f.id)).toBe(version);
      await f.owner.live(f.id, true);
    }
    const unchangedMs = performance.now() - unchangedStart,
      unchangedBytes = io.bytes.get(f.file) ?? 0;
    expect(unchangedBytes).toBeLessThan(6 * 1024 * 1024);
    expect(io.bytes.get(f.history) ?? 0).toBe(0);
    console.info(
      JSON.stringify({
        benchmark: "claude-native-32MiB-synthetic",
        baselineBytes,
        baselineMs,
        firstPageBytes,
        firstPageMs,
        unchangedBytes,
        unchangedMs,
      }),
    );
  });
});

it.each(["worker", "events", "events-stable", "worker-stable"] as const)(
  "R13 source replacement and first-page budget %s",
  async (mode) => {
    const f = await fixture();
    const kib = 1024;
    const metadata =
      JSON.stringify({
        type: "file-history-snapshot",
        messageId: randomUUID(),
        snapshot: {
          trackedFileBackups: { "synthetic.txt": { backupFileName: "x".repeat(64 * kib) } },
        },
        isSnapshotUpdate: false,
      }) + "\n";
    const earlier = f.message("Synthetic earlier input");
    const later = f.message("Synthetic latest input");
    const reply = f.message("Synthetic latest reply", "assistant");
    writeFileSync(
      f.file,
      f.head + metadata.repeat(52) + earlier + metadata.repeat(76) + later + reply,
    );

    const appendMetadata = () =>
      appendFileSync(
        f.file,
        JSON.stringify({ type: "mode", mode: "normal", sessionId: f.nativeId }) + "\n",
      );

    const worker = mode.startsWith("worker"),
      growing = !mode.endsWith("stable");
    const target = {
      provider: "claude-code" as const,
      nativeId: f.nativeId,
      workspace: f.workspace,
      transcript: f.file,
    };
    const readFront = () =>
      f.sessions.eventsForNative("claude-code", f.nativeId, f.workspace, null, 20);
    const prior = await readFront();
    expect(prior.next_cursor).toEqual(expect.any(String));
    const original = lstatSync(f.file, { bigint: true });
    const syncBefore = io.bytes.get(f.file) ?? 0;
    const replace = () => {
      const fd = openSync(f.file, "r+");
      try {
        const changed = Buffer.from(f.head.replace("first prompt", "other prompt"));
        expect(changed.byteLength).toBe(Buffer.byteLength(f.head));
        expect(writeSync(fd, changed, 0, changed.byteLength, 0)).toBe(changed.byteLength);
      } finally {
        closeSync(fd);
      }
      const after = lstatSync(f.file, { bigint: true });
      expect(after.birthtimeNs).toBe(original.birthtimeNs);
      expect(after.ino).toBe(original.ino);
      expect(after.size).toBe(original.size);
      expect(after.ctimeNs !== original.ctimeNs || after.mtimeNs !== original.mtimeNs).toBe(true);
    };
    let pagingBytes = 0,
      openingReads = 0,
      appends = 0;
    io.pageProbe = {
      file: f.file,
      afterRead(position, bytes) {
        pagingBytes += bytes;
        if (position !== 0 || bytes !== 16 * kib) return;
        openingReads++;
        if (growing && openingReads >= 2 && appends < 3) {
          appendMetadata();
          appends++;
        }
      },
    };
    if (worker) replace();
    const pending = worker
      ? f.sessions.workerEvidenceEvents(target, 20).then((events) => ({ events }))
      : readFront();
    if (!worker) replace();
    const result = await pending.finally(() => {
      io.pageProbe = undefined;
    });
    const syncBytes = (io.bytes.get(f.file) ?? 0) - syncBefore;
    const text = result.events.map((e) => e.content);
    const total = pagingBytes + syncBytes;
    expect(openingReads).toBe(growing ? 5 : 2);
    expect(appends).toBe(growing ? 3 : 0);
    const changed =
      "block_source_scope" in result && result.block_source_scope !== prior.block_source_scope;
    let olderOk = false;
    if ("next_cursor" in result && result.next_cursor) {
      const older = await f.sessions.eventsForNative(
        "claude-code",
        f.nativeId,
        f.workspace,
        result.next_cursor,
        20,
      );
      olderOk =
        older.events.some((e) => e.content === "Synthetic earlier input") &&
        older.block_source_scope === result.block_source_scope;
    }
    expect(text).toContain("Synthetic latest reply");
    if (!worker) {
      expect(changed).toBe(true);
      expect(olderOk).toBe(true);
    }
    expect(total).toBeLessThanOrEqual(4 * 1024 ** 2);
  },
);

it.each(["stable", "touch", "rewritten"] as const)(
  "R13 unused old tickets after %s",
  async (mode) => {
    const { file, read, readOther, readOtherPage } = historyCapacityFixture(512);
    const tickets = await retainFirstPages(read, 19);
    const before = lstatSync(file, { bigint: true });
    if (mode === "rewritten") {
      const fd = openSync(file, "r+");
      try {
        writeSync(fd, Buffer.from("{"), 0, 1, 0);
      } finally {
        closeSync(fd);
      }
    } else if (mode === "touch") utimesSync(file, new Date(), new Date(Date.now() + 80000));
    const now = lstatSync(file, { bigint: true });
    expect(
      now.birthtimeNs === before.birthtimeNs && now.ino === before.ino && now.size === before.size,
    ).toBe(true);
    expect(now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs).toBe(
      mode !== "stable",
    );
    const result = (job: ReturnType<typeof read>) =>
      job.then(
        (p) => p.events.map((e) => e.content),
        (e: Error) => e.message,
      );
    const recheck = await result(read(null, false)),
      other = await result(readOther(false));
    const first = await result(read(tickets[0]!, false)),
      retry = await result(readOtherPage(false));
    expect(recheck).toEqual(["Newest row"]);
    expect(first).toEqual(mode === "stable" ? ["Opening row"] : "TRANSCRIPT_CURSOR_STALE");
    const expected = mode !== "stable" ? ["Other newest"] : "TRANSCRIPT_SCAN_STATE_LIMIT";
    expect(retry).toEqual(expected);
    expect(other).toEqual(expected);
  },
);
