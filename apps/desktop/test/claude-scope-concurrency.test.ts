// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { Commands } from "../../../packages/backend/src/commands";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { openSessionLog } from "../../../packages/backend/src/session-log-reader";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { requireHistoryDelivery } from "../../../packages/backend/src/sessions/history-delivery";
import { BackendStore } from "../../../packages/backend/src/store";

type StatCall = {
  file: string;
  request: string | undefined;
  location: "path" | "descriptor";
  ordinal: number;
};
type ReadRange = {
  file: string;
  request: string | undefined;
  size: number;
  position: number;
};
type ReadCall = ReadRange & { openingRecord: boolean; bytes: Buffer };

const request = new AsyncLocalStorage<{
  name: string;
  pathSamples: number;
  descriptorSamples: number;
}>();
const io = vi.hoisted(() => ({
  beforeStat: undefined as ((call: StatCall) => void) | undefined,
  afterStat: undefined as
    | ((call: StatCall, sample: Stats | BigIntStats) => void | Promise<void>)
    | undefined,
  beforeRead: undefined as ((call: ReadRange) => void | Promise<void>) | undefined,
  readLimit: undefined as ((call: ReadRange) => number | undefined) | undefined,
  afterRead: undefined as ((call: ReadCall) => void | Promise<void>) | undefined,
  afterClose: undefined as ((file: string) => void | Promise<void>) | undefined,
  opens: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: (async (...args: Parameters<typeof fs.lstat>) => {
      const actor = request.getStore();
      const call: StatCall = {
        file: String(args[0]),
        request: actor?.name,
        location: "path",
        ordinal: actor ? ++actor.pathSamples : 0,
      };
      io.beforeStat?.(call);
      const sample = await fs.lstat(...args);
      await io.afterStat?.(call, sample);
      return sample;
    }) as typeof fs.lstat,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const file = String(args[0]);
      io.opens.push(file);
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...params: Parameters<FileHandle["stat"]>) => {
        const actor = request.getStore();
        const call: StatCall = {
          file,
          request: actor?.name,
          location: "descriptor",
          ordinal: actor ? ++actor.descriptorSamples : 0,
        };
        io.beforeStat?.(call);
        const sample = await stat(...params);
        await io.afterStat?.(call, sample);
        return sample;
      }) as FileHandle["stat"];
      const read = handle.read.bind(handle);
      handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const requestName = request.getStore()?.name;
        const openingRecord =
          !!io.afterRead && new Error().stack?.includes("nativeSource") === true;
        const range = { file, request: requestName, size: length, position };
        if (io.beforeRead) await io.beforeRead(range);
        const result = await read(buffer, offset, io.readLimit?.(range) ?? length, position);
        await io.afterRead?.({
          file,
          request: requestName,
          size: result.bytesRead,
          position,
          openingRecord,
          bytes: buffer.subarray(offset, offset + result.bytesRead),
        });
        return result;
      }) as FileHandle["read"];
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await io.afterClose?.(file);
      };
      return handle;
    },
  };
});

const roots: string[] = [];
const pagers: SessionPaging[] = [];
const cleanupReaders: Array<() => void> = [];
const nativeId = "00000000-4000-4000-8000-000000000005";
const stale = REMOTE_ERROR_CODES.transcriptCursorStale;

afterEach(() => {
  io.beforeStat = io.afterStat = io.beforeRead = io.afterRead = io.afterClose = undefined;
  io.readLimit = undefined;
  io.opens.length = 0;
  for (const paging of pagers.splice(0)) paging.clear();
  for (const close of cleanupReaders.splice(0).reverse()) close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function row(number: number, text: string, workspace?: string) {
  return (
    JSON.stringify({
      type: "assistant",
      entrypoint: "sdk-cli",
      sessionId: nativeId,
      ...(workspace && { cwd: workspace, timestamp: "2026-10-01T00:00:00.000Z" }),
      uuid: `00000000-4000-4000-8000-${String(number).padStart(12, "0")}`,
      apiBlockIndex: number,
      message: {
        role: "assistant",
        id: `msg_fixture_${number}`,
        content: [{ type: "text", text }],
      },
    }) + "\n"
  );
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agentkib-claude-concurrent-scope-"));
  roots.push(dir);
  const file = join(dir, "main.jsonl");
  const paging = new SessionPaging();
  pagers.push(paging);
  const first = row(1, "Opening row");
  const second = row(2, "Second row");
  writeFileSync(file, first + second);
  const page = (actor: string, cursor: string | null = null, retain = true) =>
    request.run({ name: actor, pathSamples: 0, descriptorSamples: 0 }, () =>
      paging.readTranscript(file, cursor, 1, "claude-code", {}, retain, file, undefined, nativeId),
    );
  const replace = () => {
    const next = join(dir, "new.jsonl");
    writeFileSync(next, row(1, "New opening") + row(2, "New second row"));
    renameSync(next, file);
  };
  const pageStat = (call: StatCall, actor: string, ordinal: number) =>
    call.file === file &&
    call.request === actor &&
    call.location === "descriptor" &&
    call.ordinal === ordinal;
  return { file, paging, first, second, page, replace, evict: () => evictReaders(dir), pageStat };
}

async function evictReaders(dir: string) {
  for (let index = 0; index < 8; index++) {
    const other = join(dir, `reader-${index}.jsonl`);
    writeFileSync(other, "{}\n");
    await (await openSessionLog(other)).close();
  }
}

function nativeFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agentkib-native-claude-concurrency-")));
  roots.push(dir);
  const workspace = join(dir, "workspace");
  const config = join(dir, "claude");
  const project = join(config, "projects", "fixture");
  mkdirSync(workspace);
  mkdirSync(project, { recursive: true });
  const file = join(project, `${nativeId}.jsonl`);
  const store = new BackendStore(join(dir, "backend.db"));
  const commands = new Commands();
  const sessions = new SessionReaders(
    store.sessions,
    commands,
    { HOME: dir, CLAUDE_CONFIG_DIR: config },
    { profiles: () => [] } as unknown as CursorBridge,
  );
  cleanupReaders.push(
    () => store.close(),
    () => commands.close(),
    () => sessions.close(),
  );
  const entry = (number: number, body: string) => row(number, body, workspace);
  const page = (actor: string, cursor: string | null = null, limit = 1, retain = true) =>
    request.run({ name: actor, pathSamples: 0, descriptorSamples: 0 }, () =>
      sessions.eventsForNative(
        "claude-code",
        nativeId,
        workspace,
        cursor,
        limit,
        undefined,
        retain,
      ),
    );
  return {
    file,
    entry,
    page,
    worker: (name: string) =>
      request.run({ name, pathSamples: 0, descriptorSamples: 0 }, () =>
        sessions.workerEvidenceEvents(
          { provider: "claude-code", nativeId, workspace, transcript: file },
          1,
        ),
      ),
    prove: sessions.claudeBlockScope(nativeId, workspace),
    evict: () => evictReaders(dir),
  };
}

function latch() {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    waiting: reached.promise,
    release: released.resolve,
    async hold() {
      reached.resolve();
      await released.promise;
    },
  };
}

async function waitForIo(reached: Promise<void>, pending: Promise<unknown>) {
  await expect(Promise.race([reached.then(() => "I/O sampled"), pending])).resolves.toBe(
    "I/O sampled",
  );
}

function scopeOf(page: ConversationEventPage) {
  const scope = page.block_source_scope;
  expect(scope).toEqual(expect.any(String));
  expect(page.events[0]?.block_identity?.scope).toBe(scope);
  return scope;
}

function outcome<T>(work: Promise<T>) {
  return work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

it.each(["path", "descriptor"] as const)(
  "preserves a short %s sample taken while opening an older page",
  async (location) => {
    const { file, first, second, page } = fixture();
    const original = await page("original");
    const matches = (call: StatCall) =>
      call.file === file && call.request === "old cursor" && call.location === location;
    const short = Buffer.byteLength(first);
    let sampled: bigint | number | undefined;
    io.beforeStat = (call) => {
      if (matches(call)) truncateSync(file, short);
    };
    io.afterStat = (call, stat) => {
      if (!matches(call)) return;
      sampled = stat.size;
      appendFileSync(file, second + row(3, "Third row"));
      io.beforeStat = io.afterStat = undefined;
    };

    const old = await outcome(page("old cursor", original.next_cursor));
    expect(sampled).toBe(BigInt(short));
    expect.soft(old).toMatchObject({ error: new Error(stale) });
    const fresh = await page("after observed short source");
    expect(fresh.events).toMatchObject([{ content: "Third row" }]);
    expect(scopeOf(fresh)).not.toBe(scopeOf(original));
    await expect(page("retry cursor", original.next_cursor)).rejects.toThrow(stale);
  },
);

it.each(["below the cursor", "above the cursor but below the observed maximum"] as const)(
  "retires the page scope when a cursor validator actually sees a shorter file %s",
  async (mode) => {
    const { file, first, second, page, pageStat } = fixture();
    const original = await page("original");
    expect(original.next_cursor).toEqual(expect.any(String));
    const third = row(3, "Third row");
    const fourth = row(4, "Fourth row");
    appendFileSync(file, third + fourth);
    const long = await page("observed maximum");
    expect(long.block_source_scope).toBe(original.block_source_scope);
    const short = mode === "below the cursor" ? first : first + second + third;
    const remainder = mode === "below the cursor" ? second + third + fourth : fourth;
    let sampled: bigint | number | undefined;
    io.beforeStat = (call) => {
      if (pageStat(call, "old cursor", 2)) truncateSync(file, Buffer.byteLength(short));
    };
    io.afterStat = (call, stat) => {
      if (!pageStat(call, "old cursor", 2)) return;
      sampled = stat.size;
      appendFileSync(file, remainder + row(5, "Fifth row"));
      io.beforeStat = io.afterStat = undefined;
    };

    const oldCursorRead = await outcome(page("old cursor", original.next_cursor));
    expect(sampled).toBe(BigInt(Buffer.byteLength(short)));
    expect.soft(oldCursorRead).toMatchObject({ error: new Error(stale) });

    const fresh = await page("after restoration");
    expect(fresh.events).toMatchObject([{ content: "Fifth row" }]);
    expect(scopeOf(fresh)).not.toBe(scopeOf(original));
    await expect(page("retry", original.next_cursor)).rejects.toThrow(stale);
    await expect(page("new cursor", fresh.next_cursor)).resolves.toMatchObject({
      events: [{ content: "Fourth row" }],
    });
  },
);

it.each([
  ["a new file", true],
  ["clear and rebuild", true],
  ["another background page", false],
] as const)(
  "rejects an already verified old page whose descriptor close finishes after %s",
  async (change, retain) => {
    const { file, paging, page, replace, evict } = fixture();
    const original = await page("original");
    await evict();
    const pendingRead = latch();
    const closing = latch();
    io.afterRead = async (call) => {
      if (call.file !== file || call.request !== "old page") return;
      io.afterRead = undefined;
      await pendingRead.hold();
    };
    const old = outcome(page("old page", null, retain));
    try {
      await waitForIo(pendingRead.waiting, old);
      await evict();
      io.afterClose = async (closed) => {
        if (closed !== file) return;
        io.afterClose = undefined;
        await closing.hold();
      };
      pendingRead.release();
      await waitForIo(closing.waiting, old);
      const clear = change === "clear and rebuild";
      if (clear) paging.clear();
      else replace();
      const fresh = await page("fresh", null, retain);
      expect(scopeOf(fresh)).not.toBe(scopeOf(original));
      expect(fresh.events).toMatchObject([{ content: clear ? "Second row" : "New second row" }]);
      closing.release();
      expect(await old).toMatchObject({ error: new Error(stale) });

      // A close from the retired descriptor must not evict the new descriptor.
      const opens = io.opens.filter((opened) => opened === file).length;
      const repeat = await page("repeat", null, retain);
      expect(scopeOf(repeat)).toBe(scopeOf(fresh));
      expect(repeat.events).toEqual(fresh.events);
      expect(io.opens.filter((opened) => opened === file)).toHaveLength(opens);
      if (retain)
        await expect(page("fresh cursor", fresh.next_cursor)).resolves.toMatchObject({
          events: [{ content: clear ? "Opening row" : "New opening" }],
        });
    } finally {
      pendingRead.release();
      closing.release();
      await old;
    }
  },
);

it("does not let an older failed opening-record check withdraw a newer valid page", async () => {
  const { file, paging, first, second, page, pageStat } = fixture();
  const original = await page("original");
  const third = row(3, "Third row");
  const grownLength = Buffer.byteLength(first + second + third);
  const held = latch();
  io.afterStat = (call) => {
    if (!pageStat(call, "older page", 3)) return;
    appendFileSync(file, third);
    io.afterStat = undefined;
    io.afterRead = async (read) => {
      if (
        read.file !== file ||
        read.request !== "older page" ||
        read.position !== 0 ||
        read.size !== grownLength
      )
        return;
      io.afterRead = undefined;
      await held.hold();
      throw new Error("Fixture I/O failed after the physical read");
    };
  };
  const old = outcome(page("older page"));
  try {
    await waitForIo(held.waiting, old);
    const fresh = await page("newer valid page");
    expect(fresh.events).toMatchObject([{ content: "Third row" }]);
    expect(fresh.block_source_scope).toBe(original.block_source_scope);
    const proof = await paging.claudeBlocks.prove(file);
    expect(proof?.isCurrent()).toBe(true);
    held.release();
    expect(await old).toMatchObject({ error: new Error(stale) });
    expect(proof?.isCurrent()).toBe(true);

    const after = await page("after failure");
    expect(after.block_source_scope).toBe(fresh.block_source_scope);
    await expect(page("newer valid cursor", fresh.next_cursor)).resolves.toMatchObject({
      events: [{ content: "Second row" }],
    });
  } finally {
    held.release();
    await old;
  }
});

it("lets concurrent pages keep independently verified cursors across a pure append", async () => {
  const { file, page, evict } = fixture();
  const original = await page("original");
  await evict();
  const held = latch();
  io.afterRead = async (call) => {
    if (call.file !== file || call.request !== "older page") return;
    io.afterRead = undefined;
    await held.hold();
  };
  const old = outcome(page("older page"));
  try {
    await waitForIo(held.waiting, old);
    appendFileSync(file, row(3, "Third row"));
    const fresh = await page("newer page");
    expect(fresh.events).toMatchObject([{ content: "Third row" }]);
    expect(fresh.block_source_scope).toBe(original.block_source_scope);

    held.release();
    const result = await old;
    expect(result).toMatchObject({
      value: {
        events: [{ content: "Second row" }],
        block_source_scope: original.block_source_scope,
        next_cursor: expect.any(String),
      },
    });
    if ("value" in result)
      await expect(page("older page cursor", result.value.next_cursor)).resolves.toMatchObject({
        events: [{ content: "Opening row" }],
      });
    await expect(page("newer page cursor", fresh.next_cursor)).resolves.toMatchObject({
      events: [{ content: "Second row" }],
    });
  } finally {
    held.release();
    await old;
  }
});

it("keeps a restored path out of the missing source's scope and background cache", async () => {
  const { file, page } = fixture();
  const original = await page("original");
  const warmed = await page("warm background", null, false);
  expect(warmed.block_source_scope).toBe(original.block_source_scope);
  renameSync(file, `${file}.parked`);
  await expect(page("old cursor while missing", original.next_cursor)).rejects.toThrow(
    REMOTE_ERROR_CODES.historyReadMissing,
  );
  renameSync(`${file}.parked`, file);

  const background = await page("background after restore", null, false);
  expect(background.events).toMatchObject([{ content: "Second row" }]);
  expect(scopeOf(background)).not.toBe(scopeOf(original));
  await expect(page("old cursor after restore", original.next_cursor)).rejects.toThrow(stale);
});

it("shares a single background scan between concurrent reads of the same generation", async () => {
  const { page, pageStat } = fixture();
  const original = await page("original");
  const scans = new Set<string>();
  io.afterStat = (call) => {
    if (pageStat(call, "first background", 2) || pageStat(call, "second background", 2))
      scans.add(call.request!);
  };
  const [first, second] = await Promise.all([
    page("first background", null, false),
    page("second background", null, false),
  ]);
  expect(first).toEqual(second);
  expect(first.events).toMatchObject([{ content: "Second row" }]);
  expect(first.block_source_scope).toBe(original.block_source_scope);
  expect(scans.size).toBe(1);
});

it("keeps an old ticket and live proof retired after the original file returns", async () => {
  const { file, paging, page, replace } = fixture();
  const original = await page("original");
  const proof = await paging.claudeBlocks.prove(file);
  expect(proof?.scope).toBe(original.block_source_scope);

  renameSync(file, `${file}.parked`);
  replace();
  const replacement = await page("replacement");
  expect(replacement.events).toMatchObject([{ content: "New second row" }]);
  expect(replacement.block_source_scope).not.toBe(original.block_source_scope);
  expect(proof?.isCurrent()).toBe(false);

  renameSync(`${file}.parked`, file);
  const restored = await page("original returned");
  expect(restored.events).toMatchObject([{ content: "Second row" }]);
  expect(scopeOf(restored)).not.toBe(scopeOf(original));
  expect(restored.block_source_scope).not.toBe(replacement.block_source_scope);
  expect(proof?.isCurrent()).toBe(false);
  await expect(page("retired cursor", original.next_cursor)).rejects.toThrow(stale);
  await expect(page("restored cursor", restored.next_cursor)).resolves.toMatchObject({
    events: [{ content: "Opening row" }],
  });
});

it("rejects the small older snapshot after a later-row edit while preserving the opening identity", async () => {
  const { file, paging, first, second, page } = fixture();
  const original = await page("original");
  const proof = await paging.claudeBlocks.prove(file);
  expect(proof?.scope).toBe(original.block_source_scope);
  const changed = row(2, "Edited row");
  expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(second));
  const previous = lstatSync(file, { bigint: true });
  const writable = openSync(file, "r+");
  try {
    const bytes = Buffer.from(changed);
    expect(writeSync(writable, bytes, 0, bytes.length, Buffer.byteLength(first))).toBe(
      bytes.length,
    );
  } finally {
    closeSync(writable);
  }
  const later = new Date(Number(previous.mtimeMs) + 60_000);
  utimesSync(file, later, later);
  const current = lstatSync(file, { bigint: true });
  expect(current).toMatchObject({
    size: previous.size,
    ino: previous.ino,
    birthtimeNs: previous.birthtimeNs,
  });
  await expect(page("outdated cursor", original.next_cursor)).rejects.toThrow(stale);
  expect(await proof?.revalidate()).toBe(true);
  const latest = await page("latest");
  expect(latest.events).toMatchObject([{ content: "Edited row" }]);
  expect(scopeOf(latest)).toBe(scopeOf(original));
  appendFileSync(file, row(3, "Third row"));
  await expect(page("verified cursor", latest.next_cursor)).resolves.toMatchObject({
    events: [{ content: "Opening row" }],
    block_source_scope: latest.block_source_scope,
  });
});

function paddedTranscript(entry: (number: number, body: string) => string, tailBytes: number) {
  const padding = (size: number) =>
    JSON.stringify({ type: "progress", data: "x".repeat(size) }) + "\n";
  const beforeEdit = entry(1, "Opening row") + padding(1_800);
  const beforeText = entry(2, "Synthetic note");
  const textOffset =
    Buffer.byteLength(beforeEdit) + Buffer.from(beforeText).indexOf("Synthetic note");
  const original = Buffer.from(beforeEdit + beforeText + padding(tailBytes));
  // The edit changes the cursor witness while both 1-KiB cache-inheritance probes agree.
  expect(textOffset).toBeGreaterThan(1024);
  expect(textOffset + Buffer.byteLength("Synthetic note")).toBeLessThan(4096);
  expect(original.length - textOffset).toBeGreaterThan(4096);
  return { original, textOffset };
}

function overwriteNativeText(file: string, offset: number, text: string) {
  const fd = openSync(file, "r+");
  try {
    const bytes = Buffer.from(text);
    expect(writeSync(fd, bytes, 0, bytes.length, offset)).toBe(bytes.length);
  } finally {
    closeSync(fd);
  }
}

it.each([
  { tail: 16 * 1024, restoreAfterRefresh: true },
  { tail: 80 * 1024, restoreAfterRefresh: true },
  { tail: 16 * 1024, restoreAfterRefresh: false },
  { tail: 80 * 1024, restoreAfterRefresh: false },
])(
  "keeps a disproved native cursor retired and refreshes from actual bytes ($tail, refresh=$restoreAfterRefresh)",
  async ({ tail, restoreAfterRefresh }) => {
    const { file, entry, page, prove } = nativeFixture();
    const { original: oldBytes, textOffset } = paddedTranscript(entry, tail);
    writeFileSync(file, oldBytes);
    const original = await page("original");
    expect(original.events).toMatchObject([{ content: "Synthetic note" }]);
    expect(original.next_cursor).toEqual(expect.any(String));
    const scope = scopeOf(original);
    const live = await prove();
    expect(live?.scope).toBe(scope);
    expect(live?.isCurrent()).toBe(true);

    overwriteNativeText(file, textOffset, "Synthetic edit");
    const expected = Buffer.from(oldBytes);
    expected.write("Synthetic edit", textOffset);
    const appended = entry(3, "Added after edit");
    appendFileSync(file, appended);
    expect(readFileSync(file)).toEqual(Buffer.concat([expected, Buffer.from(appended)]));
    const cursorReads: number[] = [];
    io.afterRead = (call) => {
      if (call.file === file && call.request === "old cursor" && call.size === 4096)
        cursorReads.push(call.position);
    };

    await expect.soft(page("old cursor", original.next_cursor)).rejects.toThrow(stale);
    // The bound lookup can retire the ticket before any pagination read.
    expect(cursorReads).toEqual([]);
    expect(live?.isCurrent()).toBe(true);
    if (restoreAfterRefresh) {
      await expect.soft(page("first front refresh", null, 3)).resolves.toMatchObject({
        block_source_scope: scope,
        events: [
          { content: "Opening row" },
          { content: "Synthetic edit" },
          { content: "Added after edit" },
        ],
      });
      const fresh = await outcome(page("fresh cursor source"));
      expect.soft(fresh).toMatchObject({
        value: {
          block_source_scope: scope,
          next_cursor: expect.any(String),
          events: [{ content: "Added after edit" }],
        },
      });
      if ("value" in fresh)
        await expect.soft(page("fresh cursor", fresh.value.next_cursor)).resolves.toMatchObject({
          block_source_scope: scope,
          events: [{ content: "Synthetic edit" }],
        });
      expect(await live?.revalidate()).toBe(true);
    }

    overwriteNativeText(file, textOffset, "Synthetic note");
    appendFileSync(file, entry(4, "Added after restoration"));
    expect(readFileSync(file).subarray(0, oldBytes.length)).toEqual(oldBytes);
    await expect
      .soft(page("restored bytes against rejected cursor", original.next_cursor))
      .rejects.toThrow(stale);
    if (!restoreAfterRefresh) {
      await expect(page("first refresh after restore", null, 4)).resolves.toMatchObject({
        block_source_scope: scope,
        events: [
          { content: "Opening row" },
          { content: "Synthetic note" },
          { content: "Added after edit" },
          { content: "Added after restoration" },
        ],
      });
      expect(await live?.revalidate()).toBe(true);
    }
  },
);

it.each([16 * 1024, 80 * 1024])(
  "keeps the native cursor and appended rows at both proof ranges without an edit (%i)",
  async (tail) => {
    const { file, entry, page, prove } = nativeFixture();
    const { original: contents } = paddedTranscript(entry, tail);
    writeFileSync(file, contents);
    const original = await page("original");
    const scope = scopeOf(original);
    const live = await prove();
    expect(live?.scope).toBe(scope);
    appendFileSync(file, entry(3, "Pure append"));
    await expect(page("old cursor", original.next_cursor)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [{ content: "Opening row" }],
    });
    await expect(page("first front refresh", null, 3)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [
        { content: "Opening row" },
        { content: "Synthetic note" },
        { content: "Pure append" },
      ],
    });
    expect(await live?.revalidate()).toBe(true);
  },
);

/** Wait for the actual descriptor release after all page checks, then let the caller resume. */
async function holdAfterNativeClose<T>(
  file: string,
  actor: string,
  evict: () => Promise<void>,
  read: () => Promise<T>,
) {
  await evict();
  const reading = latch();
  const closing = latch();
  let descriptorSamples = 0;
  io.afterStat = (call) => {
    if (call.file === file && call.request === actor && call.location === "descriptor")
      descriptorSamples++;
  };
  io.afterRead = async (call) => {
    if (call.file !== file || call.request !== actor) return;
    io.afterRead = undefined;
    await reading.hold();
  };
  const pending = outcome(read());
  const finish = () => {
    reading.release();
    closing.release();
    return pending;
  };
  try {
    await waitForIo(reading.waiting, pending);
    // Removing the cached handle leaves the in-use descriptor valid until its last release.
    await evict();
    io.afterClose = async (closed) => {
      if (closed !== file || request.getStore()?.name !== actor) return;
      io.afterClose = undefined;
      await closing.hold();
    };
    reading.release();
    await waitForIo(closing.waiting, pending);
    expect(descriptorSamples).toBeGreaterThanOrEqual(3);
    io.afterStat = undefined;
    return finish;
  } catch (error) {
    await finish();
    throw error;
  }
}

it.each([
  { mode: "stable peer", growth: 0 },
  { mode: "peer I/O error", growth: 0 },
  { mode: "two peer verification appends then stable", growth: 3 },
  { mode: "all three peer verification rounds grow", growth: 4 },
])("delivers an independently verified native cursor after $mode", async ({ mode, growth }) => {
  const { file, entry, page, evict, prove } = nativeFixture();
  writeFileSync(file, entry(1, "Opening row") + entry(2, "Second row"));
  const first = await page("original");
  const scope = scopeOf(first);
  const cursor = first.next_cursor;
  expect(cursor).toEqual(expect.any(String));
  const delivery = await holdAfterNativeClose(file, "verified ticket", evict, () =>
    page("verified ticket", cursor),
  );
  try {
    const seen: number[] = [];
    const ioError = Object.assign(new Error("Fixture I/O failed after a physical read"), {
      code: "EIO",
    });
    let length = lstatSync(file).size;
    const lengths = [length];
    io.afterRead = (call) => {
      if (
        call.file !== file ||
        call.request !== "peer" ||
        !call.openingRecord ||
        call.position !== 0
      )
        return;
      seen.push(call.size);
      if (mode === "peer I/O error") throw ioError;
      if (seen.length > growth) return;
      const added = entry(seen.length + 2, `Peer append ${seen.length}`);
      appendFileSync(file, added);
      length += Buffer.byteLength(added);
      lengths.push(length);
    };
    const peer = await outcome(page("peer"));
    io.afterRead = undefined;
    if (mode === "peer I/O error") expect(peer).toEqual({ error: ioError });
    else if (growth === 4) expect(peer).toMatchObject({ error: new Error(stale) });
    else
      expect(peer).toMatchObject({
        value: {
          block_source_scope: scope,
          events: [{ content: "Second row" }],
        },
      });
    expect(seen).toEqual(lengths.slice(0, growth === 4 ? 4 : undefined));
    expect(lstatSync(file).size).toBe(length);

    expect.soft(await delivery()).toMatchObject({
      value: { block_source_scope: scope, events: [{ content: "Opening row" }] },
    });
    await expect(page("retry original ticket", cursor)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [{ content: "Opening row" }],
    });
    expect((await prove())?.scope).toBe(scope);
  } finally {
    await delivery();
  }
});

it("rejects an unpublished background page once another reader disproves its sampled prefix", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const { original: contents, textOffset } = paddedTranscript(entry, 80 * 1024);
  writeFileSync(file, contents);
  const original = await page("original");
  const scope = scopeOf(original);
  const delivery = await holdAfterNativeClose(file, "unpublished background", evict, () =>
    page("unpublished background", null, 3, false),
  );
  try {
    overwriteNativeText(file, textOffset, "Synthetic edit");
    appendFileSync(file, entry(3, "Added after edit"));
    await expect(page("disproved ticket", original.next_cursor)).rejects.toThrow(stale);
    expect.soft(await delivery()).toMatchObject({ error: new Error(stale) });
    await expect(page("fresh background", null, 3, false)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [
        { content: "Opening row" },
        { content: "Synthetic edit" },
        { content: "Added after edit" },
      ],
    });
  } finally {
    await delivery();
  }
});

it.each([
  { timestamps: "same timestamps", edit: "after short verification" },
  { timestamps: "new timestamps", edit: "after short verification" },
  { timestamps: "same timestamps", edit: "before short verification" },
  { timestamps: "new timestamps", edit: "before short verification" },
])(
  "retires the verified short ticket with its source page generation ($timestamps, $edit)",
  async ({ timestamps, edit }) => {
    const { file, entry, page, evict } = nativeFixture();
    const stable = entry(1, "Opening row") + entry(2, "Second row");
    writeFileSync(file, stable);
    const independent = await page("same-source shorter ticket");
    const scope = scopeOf(independent);

    const beforeEdit =
      stable + JSON.stringify({ type: "progress", data: "x".repeat(1_400) }) + "\n";
    const editedRow = entry(3, "Synthetic note");
    const textOffset =
      Buffer.byteLength(beforeEdit) + Buffer.from(editedRow).indexOf("Synthetic note");
    const end = JSON.stringify({ type: "progress", data: "x".repeat(80 * 1024) }) + "\n";
    appendFileSync(file, beforeEdit.slice(stable.length) + editedRow + end);
    const affected = await page("affected longer ticket");
    if (timestamps === "new timestamps") {
      const before = lstatSync(file, { bigint: true });
      utimesSync(file, before.atime, new Date(Number(before.mtimeMs) + 2_000));
      expect(lstatSync(file, { bigint: true }).mtimeNs).not.toBe(before.mtimeNs);
    }
    const alias = await page("another ticket for the same snapshot");
    expect(new Set([independent.next_cursor, affected.next_cursor, alias.next_cursor]).size).toBe(
      3,
    );
    expect([affected.next_cursor, alias.next_cursor]).toEqual([
      expect.any(String),
      expect.any(String),
    ]);
    expect(affected.events).toEqual(alias.events);
    expect(scopeOf(affected)).toBe(scope);
    expect(scopeOf(alias)).toBe(scope);
    expect(textOffset).toBeGreaterThan(Buffer.byteLength(stable));
    expect(textOffset + Buffer.byteLength("Synthetic note")).toBeLessThan(4096);

    const editLongPrefix = () => {
      overwriteNativeText(file, textOffset, "Synthetic edit");
      appendFileSync(file, entry(4, "Added after edit"));
      expect(readFileSync(file).subarray(0, Buffer.byteLength(stable))).toEqual(
        Buffer.from(stable),
      );
    };
    if (edit === "before short verification") editLongPrefix();
    const beforeVerification = lstatSync(file, { bigint: true });
    const shortRead = () => page("verified short ticket", independent.next_cursor);
    // If the edit already exists, the opening read can see it before the close.
    const shortResult =
      edit === "before short verification" ? await outcome(shortRead()) : undefined;
    const delivery = shortResult
      ? async () => shortResult
      : await holdAfterNativeClose(file, "verified short ticket", evict, shortRead);
    try {
      if (edit === "after short verification") editLongPrefix();
      if (timestamps === "new timestamps")
        await expect(page("displaced time version", affected.next_cursor)).rejects.toThrow(stale);
      await expect(page("disproved longer ticket", alias.next_cursor)).rejects.toThrow(stale);
      expect.soft(await delivery()).toMatchObject({ error: new Error(stale) });
      if (edit === "before short verification") {
        const afterDelivery = lstatSync(file, { bigint: true });
        for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const)
          expect(afterDelivery[field]).toBe(beforeVerification[field]);
      }
      await expect(page("retry verified short ticket", independent.next_cursor)).rejects.toThrow(
        stale,
      );
      await expect(page("independent page after the edit", null, 6)).resolves.toMatchObject({
        block_source_scope: scope,
        events: [
          { content: "Opening row" },
          { content: "Second row" },
          { content: "Synthetic edit" },
          { content: "Added after edit" },
        ],
      });
    } finally {
      await delivery();
    }
    overwriteNativeText(file, textOffset, "Synthetic note");
    appendFileSync(file, entry(5, "Added after restoration"));
    await expect
      .soft(page("disproved longer ticket after restoration", affected.next_cursor))
      .rejects.toThrow(stale);
    await expect
      .soft(page("alias of the disproved snapshot", alias.next_cursor))
      .rejects.toThrow(stale);
    await expect(
      page("same source shorter ticket after restoration", independent.next_cursor),
    ).rejects.toThrow(stale);
    // Reopen the stable bytes: this restoration is outside the append probes.
    await evict();
    await expect(page("independent page after restoration", null, 6)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [
        { content: "Opening row" },
        { content: "Second row" },
        { content: "Synthetic note" },
        { content: "Added after edit" },
        { content: "Added after restoration" },
      ],
    });
  },
);

it.each([
  { range: "head", first: "long-only conflict" },
  { range: "head", first: "short overlap conflict" },
  { range: "tail", first: "long-only conflict" },
  { range: "tail", first: "short overlap conflict" },
])(
  "retires each page generation after a $range contradiction with $first first",
  async ({ range, first }) => {
    const { file, entry, page, evict } = nativeFixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
    const short = Buffer.from(
      entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
    );
    writeFileSync(file, short);
    const verified = await page("short ticket");
    const alias = await page("alias of short ticket");
    expect(verified.next_cursor).toEqual(expect.any(String));
    expect(alias.next_cursor).toEqual(expect.any(String));
    expect(alias.next_cursor).not.toEqual(verified.next_cursor);
    const scope = scopeOf(verified);

    const extension = Buffer.from(entry(4, "Long-only row"));
    appendFileSync(file, extension);
    const firstEOF = lstatSync(file).size;
    const longer = await page("first long ticket");
    appendFileSync(file, entry(5, "Another long row"));
    const secondEOF = lstatSync(file).size;
    const longest = await page("second long ticket");
    expect(longer.next_cursor).toEqual(expect.any(String));
    expect(longest.next_cursor).toEqual(expect.any(String));
    appendFileSync(file, entry(6, "Append beyond both long tickets"));

    const text = range === "head" ? "Shared head" : "Shared tail";
    const overlap = short.indexOf(text);
    const outside = short.length + extension.indexOf("Long-only row");
    expect(outside).toBeGreaterThan(short.length);
    expect(outside).toBeGreaterThan(secondEOF - 4096);
    expect(outside + "Long-only row".length).toBeLessThan(firstEOF);
    if (range === "head") {
      expect(overlap).toBeGreaterThan(0);
      expect(overlap + text.length).toBeLessThan(4096);
    } else {
      expect(overlap).toBeGreaterThan(Math.max(4096, secondEOF - 4096));
      expect(overlap + text.length).toBeLessThan(short.length);
    }

    const delivery = await holdAfterNativeClose(file, "verified short page", evict, () =>
      page("verified short page", verified.next_cursor),
    );
    try {
      const observe = async (
        actor: string,
        cursor: string | null,
        eof: number,
        conflictsWithShort: boolean,
        rowNumber: number,
      ) => {
        const position = conflictsWithShort ? overlap : outside;
        const previous = conflictsWithShort ? text : "Long-only row";
        const next = conflictsWithShort ? "Edited part" : "Long-only cut";
        expect(previous).toHaveLength(next.length);
        appendFileSync(file, entry(rowNumber, `Append to mark ${actor}`));
        const physicalWindows: number[] = [];
        let edited = false;
        io.beforeRead = (call) => {
          if (
            !edited &&
            call.file === file &&
            call.request === actor &&
            call.size === 4096 &&
            call.position === (conflictsWithShort && range === "head" ? 0 : eof - 4096)
          ) {
            edited = true;
            overwriteNativeText(file, position, next);
          }
        };
        io.afterRead = (call) => {
          if (call.file === file && call.request === actor && call.size === 4096)
            physicalWindows.push(call.position);
        };
        try {
          await expect(page(actor, cursor)).rejects.toThrow(stale);
          expect(edited).toBe(true);
          expect(physicalWindows).toEqual([0, eof - 4096]);
        } finally {
          io.beforeRead = io.afterRead = undefined;
          overwriteNativeText(file, position, previous);
        }
      };
      const firstOverlapsShort = first === "short overlap conflict";
      await observe("first disproof", longer.next_cursor, firstEOF, firstOverlapsShort, 7);
      await expect(page("second old-generation ticket", longest.next_cursor)).rejects.toThrow(
        stale,
      );
      const secondGeneration = await page("independent second-generation ticket");
      expect(secondGeneration.next_cursor).toEqual(expect.any(String));
      expect(scopeOf(secondGeneration)).toBe(scope);
      await observe(
        "second disproof",
        secondGeneration.next_cursor,
        lstatSync(file).size,
        !firstOverlapsShort,
        8,
      );
      appendFileSync(file, entry(9, "Append after restoring both edits"));
      expect(readFileSync(file).subarray(0, short.length)).toEqual(short);
      expect.soft(await delivery()).toMatchObject({ error: new Error(stale) });
      await expect
        .soft(page("retry disproved short ticket", verified.next_cursor))
        .rejects.toThrow(stale);
      await expect
        .soft(page("retry alias of disproved short ticket", alias.next_cursor))
        .rejects.toThrow(stale);
      expect(scopeOf(await page("new first page"))).toBe(scope);
    } finally {
      await delivery();
    }
  },
);

it("keeps a newer matching cursor when the older cursor only fails its timestamp check", async () => {
  const { file, entry, page, evict } = nativeFixture();
  writeFileSync(file, entry(1, "Opening row") + entry(2, "Second row"));
  const first = await page("older cursor");
  const scope = scopeOf(first);
  const before = lstatSync(file, { bigint: true });
  utimesSync(file, before.atime, new Date(Number(before.mtimeMs) + 2_000));
  expect(lstatSync(file, { bigint: true }).mtimeNs).not.toBe(before.mtimeNs);
  const second = await page("newer cursor with the same prefix");
  expect(scopeOf(second)).toBe(scope);
  expect(second.events).toEqual(first.events);

  const deliver = await holdAfterNativeClose(file, "valid timestamp", evict, () =>
    page("valid timestamp", second.next_cursor),
  );
  try {
    await expect(page("rejected timestamp", first.next_cursor)).rejects.toThrow(stale);
    expect(await deliver()).toMatchObject({
      value: { block_source_scope: scope, events: [{ content: "Opening row" }] },
    });
  } finally {
    await deliver();
  }
});

it("clears bytes cached between two physical disprovals from one reader epoch", async () => {
  const { file, entry, page } = nativeFixture();
  const padding = (size: number) =>
    JSON.stringify({ type: "progress", data: "x".repeat(size) }) + "\n";
  const prefix = Buffer.from(
    entry(1, "Opening row") + padding(7 * 1024) + entry(2, "First old row"),
  );
  writeFileSync(file, prefix);
  const first = await page("first retained snapshot");
  const extension = Buffer.from(padding(1024) + entry(3, "Second old row"));
  appendFileSync(file, extension);
  const second = await page("second retained snapshot");
  const oldEOF = prefix.length + extension.length;
  const firstEdit = prefix.indexOf("First old row");
  const secondEdit = prefix.length + extension.indexOf("Second old row");
  expect(firstEdit).toBeGreaterThan(prefix.length - 4096);
  expect(secondEdit).toBeGreaterThan(oldEOF - 4096);
  appendFileSync(file, padding(130 * 1024) + entry(4, "Latest row"));

  const oldHead = latch();
  const windows: number[] = [];
  io.afterRead = (call) => {
    if (call.file !== file || call.request !== "older reader epoch" || call.size !== 4096) return;
    windows.push(call.position);
    if (call.position === 0) return oldHead.hold();
  };
  const pending = outcome(page("older reader epoch", second.next_cursor));
  try {
    await waitForIo(oldHead.waiting, pending);
    overwriteNativeText(file, firstEdit, "First new row");
    appendFileSync(file, padding(128));
    await expect(page("first prefix mismatch", first.next_cursor)).rejects.toThrow(stale);
    await expect(page("cache the new epoch", null, 5)).resolves.toMatchObject({
      events: [
        { content: "Opening row" },
        { content: "First new row" },
        { content: "Second old row" },
        { content: "Latest row" },
      ],
    });

    overwriteNativeText(file, secondEdit, "Second new row");
    appendFileSync(file, padding(128));
    oldHead.release();
    expect(await pending).toMatchObject({ error: new Error(stale) });
    expect(windows).toEqual([0, oldEOF - 4096]);
    expect(
      readFileSync(file)
        .subarray(secondEdit, secondEdit + "Second new row".length)
        .toString(),
    ).toBe("Second new row");
    await expect(page("fresh page after second mismatch", null, 5)).resolves.toMatchObject({
      events: [
        { content: "Opening row" },
        { content: "First new row" },
        { content: "Second new row" },
        { content: "Latest row" },
      ],
    });
  } finally {
    oldHead.release();
    await pending;
    io.afterRead = undefined;
  }
});

it("preserves the source when an older descriptor sample returns after synchronous ownership sees growth", async () => {
  const { file, entry, page, prove } = nativeFixture();
  const initial = entry(1, "Opening row") + entry(2, "Second row");
  writeFileSync(file, initial);
  const ticket = await page("initial ticket");
  const scope = scopeOf(ticket);
  const live = await prove();
  expect(live?.scope).toBe(scope);
  expect(ticket.next_cursor).toEqual(expect.any(String));

  const descriptor = latch();
  let captured: number | undefined;
  io.afterStat = (call, sample) => {
    if (call.file !== file || call.request !== "older descriptor" || call.location !== "descriptor")
      return;
    io.afterStat = undefined;
    captured = Number(sample.size);
    return descriptor.hold();
  };
  const pending = outcome(page("older descriptor", ticket.next_cursor));
  try {
    await waitForIo(descriptor.waiting, pending);
    expect(captured).toBe(Buffer.byteLength(initial));
    const appended = entry(3, "Appended row");
    appendFileSync(file, appended);
    expect(lstatSync(file).size).toBe(captured! + Buffer.byteLength(appended));
    // `eventsForNative` performs ownership lookup synchronously before awaiting paging.
    const peer = outcome(page("synchronous ownership after append"));
    descriptor.release();
    const [older, newer] = await Promise.all([pending, peer]);
    if ("value" in older) {
      expect(scopeOf(older.value)).toBe(scope);
      expect(older.value.events).toMatchObject([{ content: "Opening row" }]);
    } else {
      expect(older.error).toEqual(new Error(stale));
    }
    expect.soft(newer).toMatchObject({
      value: { block_source_scope: scope, events: [{ content: "Appended row" }] },
    });
    expect(live?.isCurrent()).toBe(true);
    await expect(page("retry initial ticket", ticket.next_cursor)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [{ content: "Opening row" }],
    });
  } finally {
    descriptor.release();
    await pending;
  }
});

it("protects an in-use ticket during front-page eviction until its last page is delivered", async () => {
  const { file, entry, page, evict } = nativeFixture();
  writeFileSync(file, entry(1, "Opening row") + entry(2, "Second row"));
  const original = await page("first ticket");
  const scope = scopeOf(original);
  expect(original.next_cursor).toEqual(expect.any(String));
  const firstIdle = await page("oldest idle ticket");
  expect(firstIdle.next_cursor).toEqual(expect.any(String));
  const delivery = await holdAfterNativeClose(file, "last page from first ticket", evict, () =>
    page("last page from first ticket", original.next_cursor),
  );
  try {
    let latest: ConversationEventPage = original;
    for (let i = 0; i < 31; i++) latest = await page(`retained page ${i}`);
    await expect(page("idle ticket evicted from retention", firstIdle.next_cursor)).rejects.toThrow(
      stale,
    );
    await expect(page("last page from current ticket", latest.next_cursor)).resolves.toMatchObject({
      block_source_scope: scope,
      events: [{ content: "Opening row" }],
      next_cursor: null,
    });
    expect(await delivery()).toMatchObject({
      value: {
        block_source_scope: scope,
        events: [{ content: "Opening row" }],
        next_cursor: null,
      },
    });
  } finally {
    await delivery();
  }
});

it.each([
  { edit: "overlap", tail: "pending" },
  { edit: "overlap", tail: "EIO" },
  { edit: "overlap", tail: "complete" },
  { edit: "outside", tail: "pending" },
  { edit: "outside", tail: "EIO" },
])(
  "preserves an old EOF head-window observation with edits $edit the short page and the tail $tail",
  async ({ edit, tail }) => {
    const { file, entry, page, evict } = nativeFixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
    const short = Buffer.from(
      entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
    );
    writeFileSync(file, short);
    const { next_cursor: shortCursor, block_source_scope: scope } = await page("short ticket");
    const { next_cursor: alias } = await page("same short snapshot alias");
    expect(shortCursor).toEqual(expect.any(String));
    expect(alias).toEqual(expect.any(String));
    expect(alias).not.toBe(shortCursor);
    expect(scope).toEqual(expect.any(String));

    const extension = Buffer.from(entry(4, "Long-only row"));
    appendFileSync(file, extension);
    const { next_cursor: longCursor } = await page("long ticket");
    expect(longCursor).toEqual(expect.any(String));
    const tailPosition = lstatSync(file).size - 4096;
    appendFileSync(file, entry(5, "Extend past the old EOF"));
    const overlap = short.indexOf("Shared head");
    const outside = short.length + extension.indexOf("Long-only row");
    expect(overlap).toBeGreaterThan(0);
    expect(overlap + "Shared head".length).toBeLessThan(tailPosition);
    expect(outside).toBeGreaterThan(short.length);
    expect(outside + "Long-only row".length).toBeLessThan(tailPosition + 4096);

    const deliver = await holdAfterNativeClose(file, "verified short page", evict, () =>
      page("verified short page", shortCursor),
    );
    const overlaps = edit === "overlap";
    // A long ticket already sampled the edited tail. EIO stops before that second window arrives.
    const disproofAtHandoff = overlaps || tail === "complete";
    const disproofAtRetry = overlaps || tail !== "EIO";
    const position = overlaps ? overlap : outside;
    const original = overlaps ? "Shared head" : "Long-only row";
    const replacement = overlaps ? "Edited part" : "Long-only cut";

    const waitForTail = latch();
    const windows: number[] = [];
    const unexpectedReads: ReadRange[] = [];
    const actor = "revalidate longer page";
    let tailAttempts = 0;
    let amended = false;
    io.beforeRead = async (call) => {
      if (call.file !== file) return;
      if (call.request === "verified short page") unexpectedReads.push(call);
      if (call.request === actor && !amended && call.position === 0 && call.size === 4096) {
        amended = true;
        overwriteNativeText(file, position, replacement);
        appendFileSync(file, entry(6, "Record the new version"));
      }
      if (call.request !== actor || call.position !== tailPosition || call.size !== 4096) return;
      tailAttempts++;
      if (tail === "EIO")
        throw Object.assign(new Error("Tail window unavailable"), { code: "EIO" });
      if (tail === "pending") await waitForTail.hold();
    };
    io.afterRead = (call) => {
      if (call.file !== file || call.request !== actor || call.size !== 4096) return;
      windows.push(call.position);
      if (call.position === 0)
        expect(call.bytes.subarray(overlap, overlap + "Shared head".length).toString()).toBe(
          overlaps ? replacement : "Shared head",
        );
    };
    const inspect = outcome(page(actor, longCursor));
    const shortPage = { value: { events: [{ content: "Shared head" }] } };
    try {
      if (tail === "pending") await waitForIo(waitForTail.waiting, inspect);
      else await inspect;
      expect(tailAttempts).toBe(1);
      expect(windows).toEqual(tail === "complete" ? [0, tailPosition] : [0]);
      expect
        .soft(await deliver())
        .toMatchObject(disproofAtHandoff ? { error: new Error(stale) } : shortPage);
      expect(unexpectedReads).toEqual([]);
      waitForTail.release();
      expect(await inspect).toMatchObject({
        error:
          tail === "EIO" ? { code: "EIO", message: "Tail window unavailable" } : new Error(stale),
      });
      expect(windows).toEqual(tail === "EIO" ? [0] : [0, tailPosition]);
      overwriteNativeText(file, position, original);
      appendFileSync(file, entry(7, "Grow again after restoring the original text"));
      expect(readFileSync(file).subarray(0, short.length)).toEqual(short);
      for (const [name, cursor] of [
        ["original", shortCursor],
        ["alias", alias],
      ] as const) {
        expect
          .soft(await outcome(page(`retry ${name} after restoration`, cursor)))
          .toMatchObject(disproofAtRetry ? { error: new Error(stale) } : shortPage);
      }
      expect(scopeOf(await page("refreshed newest page"))).toBe(scope);
    } finally {
      io.beforeRead = io.afterRead = undefined;
      waitForTail.release();
      await inspect;
      await deliver();
    }
  },
);

const peerWindows = [
  { edit: "overlap", tail: "pending" },
  { edit: "overlap", tail: "EIO" },
  { edit: "overlap", tail: "complete" },
  { edit: "outside", tail: "pending" },
  { edit: "outside", tail: "EIO" },
];

it.each([
  ...peerWindows.flatMap((window) =>
    ["foreground", "background"].map((kind) => ({ ...window, kind, order: "short first" })),
  ),
  { kind: "foreground", edit: "overlap", tail: "pending", order: "peer first" },
  { kind: "foreground without next page", edit: "overlap", tail: "pending", order: "short first" },
  { kind: "foreground without next page", edit: "outside", tail: "EIO", order: "short first" },
])("R7 peer $kind $edit $tail ($order)", async ({ edit, tail, kind, order }) => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const short = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  writeFileSync(file, short);
  const { next_cursor: shortCursor, block_source_scope: scope } = await page("short ticket");
  const { next_cursor: alias } = await page("same short snapshot alias");
  expect(shortCursor).toEqual(expect.any(String));
  expect(alias).toEqual(expect.any(String));
  expect(alias).not.toBe(shortCursor);
  expect(scope).toEqual(expect.any(String));

  const foreground = kind !== "background";
  const useNextPage = kind === "foreground";
  const late = await holdAfterNativeClose(file, "late", evict, () =>
    page("late", null, useNextPage ? 2 : 6, foreground),
  );
  const extension = Buffer.from(entry(4, "Long-only row"));
  appendFileSync(file, extension);
  const { next_cursor: longCursor } = await page("long ticket");
  expect(longCursor).toEqual(expect.any(String));
  const tailPosition = lstatSync(file).size - 4096;
  appendFileSync(file, entry(5, "Extend past the old EOF"));
  const overlap = short.indexOf("Shared head");
  const outside = short.length + extension.indexOf("Long-only row");
  expect(overlap).toBeGreaterThan(0);
  expect(overlap + "Shared head".length).toBeLessThan(tailPosition);
  expect(outside).toBeGreaterThan(short.length);
  expect(outside + "Long-only row".length).toBeLessThan(tailPosition + 4096);

  const deliver = await holdAfterNativeClose(file, "verified short page", evict, () =>
    page("verified short page", shortCursor),
  );
  const overlaps = edit === "overlap";
  const disproofAtHandoff = overlaps || tail === "complete";
  const disproofAtRetry = overlaps || tail !== "EIO";
  const position = overlaps ? overlap : outside;
  const original = overlaps ? "Shared head" : "Long-only row";
  const replacement = overlaps ? "Edited part" : "Long-only cut";

  const waitForTail = latch();
  const windows: number[] = [];
  const unexpectedReads: ReadRange[] = [];
  const actor = "revalidate longer page";
  let tailAttempts = 0;
  let amended = false;
  io.beforeRead = async (call) => {
    if (call.file !== file) return;
    if (call.request === "verified short page" || call.request === "late")
      unexpectedReads.push(call);
    if (call.request === actor && !amended && call.position === 0 && call.size === 4096) {
      amended = true;
      overwriteNativeText(file, position, replacement);
      appendFileSync(file, entry(6, "Record the new version"));
    }
    if (call.request !== actor || call.position !== tailPosition || call.size !== 4096) return;
    tailAttempts++;
    if (tail === "EIO") throw Object.assign(new Error("Tail window unavailable"), { code: "EIO" });
    if (tail === "pending") await waitForTail.hold();
  };
  io.afterRead = (call) => {
    if (call.file !== file || call.request !== actor || call.size !== 4096) return;
    windows.push(call.position);
    if (call.position === 0)
      expect(call.bytes.subarray(overlap, overlap + "Shared head".length).toString()).toBe(
        overlaps ? replacement : "Shared head",
      );
  };
  const inspect = outcome(page(actor, longCursor));
  const shortPage = { value: { events: [{ content: "Shared head" }] } };
  try {
    if (tail === "pending") await waitForIo(waitForTail.waiting, inspect);
    else await inspect;
    expect(tailAttempts).toBe(1);
    expect(windows).toEqual(tail === "complete" ? [0, tailPosition] : [0]);
    const result = order === "peer first" ? await late() : undefined;
    expect
      .soft(await deliver())
      .toMatchObject(disproofAtHandoff ? { error: new Error(stale) } : shortPage);
    const peer = result ?? (await late());
    const ticket = peer.value?.next_cursor;
    expect(unexpectedReads).toEqual([]);
    waitForTail.release();
    expect(await inspect).toMatchObject({
      error:
        tail === "EIO" ? { code: "EIO", message: "Tail window unavailable" } : new Error(stale),
    });
    expect(windows).toEqual(tail === "EIO" ? [0] : [0, tailPosition]);
    overwriteNativeText(file, position, original);
    appendFileSync(file, entry(7, "Grow again after restoring the original text"));
    expect(readFileSync(file).subarray(0, short.length)).toEqual(short);
    for (const [name, cursor] of [
      ["original", shortCursor],
      ["alias", alias],
    ] as const) {
      expect
        .soft(await outcome(page(`retry ${name} after restoration`, cursor)))
        .toMatchObject(disproofAtRetry ? { error: new Error(stale) } : shortPage);
    }
    if (disproofAtHandoff) {
      expect.soft(peer).toMatchObject({ error: new Error(stale) });
      expect.soft(ticket).toBeUndefined();
    } else {
      expect(peer.value?.events.map(({ content }) => content)).toEqual(
        useNextPage
          ? ["Shared head", "Shared tail"]
          : ["Opening row", "Shared head", "Shared tail"],
      );
      if (useNextPage) {
        expect(ticket).toEqual(expect.any(String));
        const next = page("retry issued ticket", ticket);
        if (disproofAtRetry) await expect(next).rejects.toThrow(stale);
        else await expect(next).resolves.toMatchObject({ events: [{ content: "Opening row" }] });
      } else {
        expect(ticket).toBeNull();
      }
    }
    expect(scopeOf(await page("refreshed newest page"))).toBe(scope);
  } finally {
    io.beforeRead = io.afterRead = undefined;
    waitForTail.release();
    await inspect;
    await deliver();
    await late();
  }
});

it("R7 peer invalidates byte reuse before reread and fills the next cache from current bytes", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const prefix = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  writeFileSync(file, prefix);
  const first = await page("retained short snapshot");
  expect(first.next_cursor).toEqual(expect.any(String));
  appendFileSync(file, entry(4, "Long-only row"));
  const { next_cursor: longCursor } = await page("retain longer snapshot");
  expect(longCursor).toEqual(expect.any(String));
  const tailPosition = lstatSync(file).size - 4096;
  appendFileSync(file, entry(5, "Current end"));
  const deliver = await holdAfterNativeClose(file, "witness original", evict, () =>
    page("witness original", first.next_cursor),
  );
  try {
    const warm = await page("fill old background cache", null, 6, false);
    expect(warm.events.some(({ content }) => content === "Shared head")).toBe(true);
    const stamp = lstatSync(file, { bigint: true });
    const position = prefix.indexOf("Shared head");
    // Model the cache-key collision independently of real inode, length and bytes.
    io.afterStat = (call, sample) => {
      if (call.file === file && typeof sample.size === "bigint" && sample.size === stamp.size) {
        Object.defineProperties(sample, {
          mtimeNs: { value: stamp.mtimeNs },
          ctimeNs: { value: stamp.ctimeNs },
        });
      }
    };
    const witnessed: string[] = [];
    io.afterRead = (call) => {
      if (
        call.file === file &&
        call.request === "prove from longer head" &&
        call.position === 0 &&
        call.size === 4096
      )
        witnessed.push(call.bytes.subarray(position, position + "Edited part".length).toString());
    };
    io.beforeRead = (call) => {
      if (
        call.file === file &&
        call.request === "prove from longer head" &&
        call.position === 0 &&
        call.size === 4096
      )
        overwriteNativeText(file, position, "Edited part");
      if (
        call.file === file &&
        call.request === "prove from longer head" &&
        call.position === tailPosition &&
        call.size === 4096
      )
        throw Object.assign(new Error("Tail unavailable"), { code: "EIO" });
    };
    await expect(page("prove from longer head", longCursor)).rejects.toMatchObject({ code: "EIO" });
    expect(witnessed).toEqual(["Edited part"]);
    expect(await deliver()).toMatchObject({ error: new Error(stale) });
    const readings = new Map<string, number>();
    io.afterRead = (call) => {
      if (call.file === file && call.request && !call.openingRecord)
        readings.set(call.request, (readings.get(call.request) ?? 0) + call.size);
    };
    const fresh = await page("reread before any restoration", null, 6, false);
    expect
      .soft(fresh.events.map(({ content }) => content))
      .toEqual(["Opening row", "Edited part", "Shared tail", "Long-only row", "Current end"]);
    expect.soft(readings.get("reread before any restoration")).toBeGreaterThan(0);
    const cached = await page("use refill from the fresh read", null, 6, false);
    expect.soft(cached).toEqual(fresh);
    expect(readings.get("use refill from the fresh read") ?? 0).toBe(0);
    await expect(page("old retained short ticket", first.next_cursor)).rejects.toThrow(stale);
  } finally {
    io.afterStat = io.afterRead = io.beforeRead = undefined;
    await deliver();
  }
});

it("R7 peer revokes the last coalesced background waiter after its producer has returned", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const initial = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  writeFileSync(file, initial);
  const original = await page("original short ticket");
  expect(original.next_cursor).toEqual(expect.any(String));
  const scope = scopeOf(original);
  await evict();

  const firstWindow = latch();
  const waiterOpened = Promise.withResolvers<void>();
  const waiterClose = latch();
  let producerReads = 0;
  let waiterReads = 0;
  let closingActor: string | undefined;
  io.afterRead = (call) => {
    if (call.file !== file || call.openingRecord) return;
    if (call.request === "background waiter") waiterReads++;
    if (call.request === "background producer" && producerReads++ === 0) return firstWindow.hold();
  };
  io.afterStat = (call) => {
    if (
      call.file === file &&
      call.request === "background waiter" &&
      call.location === "descriptor"
    )
      waiterOpened.resolve();
  };
  io.afterClose = (path) => {
    const actor = request.getStore()?.name;
    if (path !== file || !actor?.startsWith("background ")) return;
    closingActor = actor;
    return waiterClose.hold();
  };
  const producer = outcome(page("background producer", null, 6, false));
  let waiter: typeof producer | undefined;
  let releaseShort: (() => Promise<unknown>) | undefined;
  const opensBefore = io.opens.filter((path) => path === file).length;
  try {
    await waitForIo(firstWindow.waiting, producer);
    waiter = outcome(page("background waiter", null, 6, false));
    await waitForIo(waiterOpened.promise, waiter);
    // Detach this live reader so that the second user's release reaches the actual close.
    await evict();
    expect(io.opens.filter((path) => path === file)).toHaveLength(opensBefore + 1);
    firstWindow.release();
    await waitForIo(waiterClose.waiting, waiter);
    expect(closingActor).toBe("background waiter");
    const produced = await producer;
    expect(produced).toMatchObject({
      value: {
        events: [
          { content: "Opening row" },
          { content: "Shared head" },
          { content: "Shared tail" },
        ],
        next_cursor: null,
      },
    });
    expect(() => requireHistoryDelivery(produced.value)).not.toThrow();
    expect(producerReads).toBeGreaterThan(0);
    expect(waiterReads).toBe(0);
    io.afterStat = io.afterRead = io.afterClose = undefined;

    appendFileSync(file, entry(4, "Long-only row"));
    const { next_cursor: longCursor } = await page("long ticket ready");
    expect(longCursor).toEqual(expect.any(String));
    const tailPosition = lstatSync(file).size - 4096;
    appendFileSync(file, entry(5, "Extend long snapshot"));
    const deliver = await holdAfterNativeClose(file, "witness short ticket", evict, () =>
      page("witness short ticket", original.next_cursor),
    );
    releaseShort = deliver;
    const edited = initial.indexOf("Shared head");
    appendFileSync(file, entry(6, "Show the later version"));
    let sampled = false;
    io.afterRead = (call) => {
      if (
        call.file === file &&
        call.request === "prove amended head" &&
        call.position === 0 &&
        call.size === 4096
      ) {
        expect(call.bytes.subarray(edited, edited + "Edited part".length).toString()).toBe(
          "Edited part",
        );
        sampled = true;
      }
      if (call.file === file && call.request === "background waiter") waiterReads++;
    };
    io.beforeRead = (call) => {
      if (
        call.file === file &&
        call.request === "prove amended head" &&
        call.position === 0 &&
        call.size === 4096
      )
        overwriteNativeText(file, edited, "Edited part");
      if (
        call.file === file &&
        call.request === "prove amended head" &&
        call.position === tailPosition &&
        call.size === 4096
      )
        throw Object.assign(new Error("Tail unavailable"), { code: "EIO" });
    };
    await expect(page("prove amended head", longCursor)).rejects.toMatchObject({ code: "EIO" });
    expect(sampled).toBe(true);
    expect(() => requireHistoryDelivery(produced.value)).toThrow(stale);
    expect(await deliver()).toMatchObject({ error: new Error(stale) });
    waiterClose.release();
    expect(await waiter).toMatchObject({ error: new Error(stale) });
    expect(waiterReads).toBe(0);
    const current = await page("fresh background after revocation", null, 6, false);
    expect(scopeOf(current)).toBe(scope);
    expect(current.events.map(({ content }) => content)).toContain("Edited part");
  } finally {
    firstWindow.release();
    waiterClose.release();
    io.afterRead = io.beforeRead = io.afterStat = io.afterClose = undefined;
    await Promise.all([producer, waiter, releaseShort?.()]);
  }
});

it("R7 peer preserves a disproof acquired before a first-page fingerprint binds", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const bytes = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  writeFileSync(file, bytes);
  const first = await page("first retained snapshot");
  expect(first.next_cursor).toEqual(expect.any(String));
  const release = await holdAfterNativeClose(file, "short witness", evict, () =>
    page("short witness", first.next_cursor),
  );
  const position = bytes.indexOf("Shared head");
  const oldWindow = latch();
  const actor = "not yet associated";
  let sampled = false;
  io.afterRead = (call) => {
    if (
      call.file !== file ||
      call.request !== actor ||
      call.position !== 0 ||
      call.size !== 4096 ||
      sampled
    )
      return;
    expect(call.bytes.subarray(position, position + "Shared head".length).toString()).toBe(
      "Shared head",
    );
    sampled = true;
    return oldWindow.hold();
  };
  const pending = outcome(page(actor, null, 2));
  try {
    await waitForIo(oldWindow.waiting, pending);
    appendFileSync(file, entry(4, "Long-only row"));
    const { next_cursor: longCursor } = await page("long ticket ready");
    expect(longCursor).toEqual(expect.any(String));
    const tailPosition = lstatSync(file).size - 4096;
    appendFileSync(file, entry(5, "Show the later version"));
    let disproved = false;
    io.afterRead = (call) => {
      if (
        call.file !== file ||
        call.request !== "prove before association" ||
        call.position !== 0 ||
        call.size !== 4096
      )
        return;
      expect(call.bytes.subarray(position, position + "Edited part".length).toString()).toBe(
        "Edited part",
      );
      disproved = true;
    };
    io.beforeRead = (call) => {
      if (call.file !== file || call.request !== "prove before association" || call.size !== 4096)
        return;
      if (call.position === 0) overwriteNativeText(file, position, "Edited part");
      if (call.position === tailPosition)
        throw Object.assign(new Error("Tail unavailable"), { code: "EIO" });
    };
    await expect(page("prove before association", longCursor)).rejects.toMatchObject({
      code: "EIO",
    });
    expect(disproved).toBe(true);
    expect(await release()).toMatchObject({ error: new Error(stale) });
    overwriteNativeText(file, position, "Shared head");
    appendFileSync(file, entry(6, "Restore before the held first window returns"));
    expect(readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
    oldWindow.release();
    expect(await pending).toMatchObject({ error: new Error(stale) });
    await expect(page("confirmed fresh snapshot", null, 6)).resolves.toMatchObject({
      block_source_scope: scopeOf(first),
      events: expect.arrayContaining([expect.objectContaining({ content: "Shared head" })]),
    });
  } finally {
    oldWindow.release();
    io.afterRead = io.beforeRead = undefined;
    await Promise.all([pending, release()]);
  }
});

it("R7 peer retires the observing ticket in the old page generation before a fresh read", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const older = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  writeFileSync(file, older);
  const oldTicket = await page("initial old ticket");
  expect(oldTicket.next_cursor).toEqual(expect.any(String));
  const scope = scopeOf(oldTicket);
  const receive = await holdAfterNativeClose(file, "old peer with no cursor", evict, () =>
    page("old peer with no cursor", null, 6, false),
  );
  try {
    const position = older.indexOf("Shared head");
    appendFileSync(file, entry(4, "First append before the edit"));
    const newer = await page("newer snapshot in the same generation");
    const newCursor = newer.next_cursor;
    expect(newCursor).toEqual(expect.any(String));
    expect(scopeOf(newer)).toBe(scope);
    const eof = lstatSync(file).size;
    appendFileSync(file, entry(5, "Further append"));
    const windows: number[] = [];
    io.beforeRead = (call) => {
      if (
        call.file === file &&
        call.request === "continue newer ticket" &&
        call.size === 4096 &&
        call.position === 0 &&
        !windows.length
      )
        overwriteNativeText(file, position, "Edited part");
    };
    io.afterRead = (call) => {
      if (call.file !== file || call.request !== "continue newer ticket" || call.size !== 4096)
        return;
      windows.push(call.position);
      if (call.position === 0)
        expect(call.bytes.subarray(position, position + "Edited part".length).toString()).toBe(
          "Edited part",
        );
    };
    await expect.soft(page("continue newer ticket", newCursor, 3)).rejects.toThrow(stale);
    expect(windows[0]).toBe(0);
    expect(windows.every((position) => position === 0 || position === eof - 4096)).toBe(true);
    const firstFresh = await page("independent page after the conflict", null, 2);
    const freshCursor = firstFresh.next_cursor;
    expect(freshCursor).toEqual(expect.any(String));
    expect(scopeOf(firstFresh)).toBe(scope);
    expect(firstFresh.events.map(({ content }) => content)).toEqual([
      "First append before the edit",
      "Further append",
    ]);
    expect(await receive()).toMatchObject({ error: new Error(stale) });
    await expect(page("old ticket still retired", oldTicket.next_cursor)).rejects.toThrow(stale);
    await expect(page("newer ticket still retired", newCursor)).rejects.toThrow(stale);
    const current = await page("continue only with the independent new ticket", freshCursor, 3);
    expect(current.events.map(({ content }) => content)).toEqual([
      "Opening row",
      "Edited part",
      "Shared tail",
    ]);
    expect(scopeOf(current)).toBe(scope);
  } finally {
    io.beforeRead = io.afterRead = undefined;
    await receive();
  }
});

it.each([true, false])(
  "R8 keeps the original witness through the last coalesced close (overlap=%s)",
  async (overlap) => {
    const { file, entry, page, evict } = nativeFixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
    const initial = Buffer.from(
      entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
    );
    writeFileSync(file, initial);
    const original = await page("original short ticket");
    expect(original.next_cursor).toEqual(expect.any(String));
    await evict();

    const firstWindow = latch();
    const waiterOpened = Promise.withResolvers<void>();
    const waiterClose = latch();
    let producerReads = 0;
    let waiterReads = 0;
    let closingActor: string | undefined;
    io.afterRead = (call) => {
      if (call.file !== file || call.openingRecord) return;
      if (call.request === "background waiter") waiterReads++;
      if (call.request === "background producer" && producerReads++ === 0)
        return firstWindow.hold();
    };
    io.afterStat = (call) => {
      if (
        call.file === file &&
        call.request === "background waiter" &&
        call.location === "descriptor"
      )
        waiterOpened.resolve();
    };
    io.afterClose = (path) => {
      const actor = request.getStore()?.name;
      if (path !== file || !actor?.startsWith("background ")) return;
      closingActor = actor;
      return waiterClose.hold();
    };

    const producer = outcome(page("background producer", null, 6, false));
    let waiter: typeof producer | undefined;
    const opensBefore = io.opens.filter((path) => path === file).length;
    try {
      await waitForIo(firstWindow.waiting, producer);
      waiter = outcome(page("background waiter", null, 6, false));
      await waitForIo(waiterOpened.promise, waiter);
      // Detach the shared reader so the last user's release waits for the actual close.
      await evict();
      expect(io.opens.filter((path) => path === file)).toHaveLength(opensBefore + 1);
      firstWindow.release();
      await waitForIo(waiterClose.waiting, waiter);
      expect(closingActor).toBe("background waiter");
      expect(await producer).toMatchObject({
        value: {
          events: [
            { content: "Opening row" },
            { content: "Shared head" },
            { content: "Shared tail" },
          ],
          next_cursor: null,
        },
      });
      expect(producerReads).toBeGreaterThan(0);
      expect(waiterReads).toBe(0);
      io.afterStat = io.afterRead = io.afterClose = undefined;

      appendFileSync(file, entry(4, "Long-only row"));
      const { next_cursor: longCursor } = await page("long ticket ready");
      expect(longCursor).toEqual(expect.any(String));
      const tailPosition = lstatSync(file).size - 4096;
      appendFileSync(file, entry(5, "Extend long snapshot"));
      const changedAt = initial.indexOf("Shared head");
      appendFileSync(file, entry(6, "Show the later version"));

      let sampledHead: string | undefined;
      io.afterRead = (call) => {
        if (call.file !== file) return;
        if (call.request === "background waiter") waiterReads++;
        if (call.request === "prove amended head" && call.position === 0 && call.size === 4096)
          sampledHead = call.bytes.subarray(changedAt, changedAt + "Edited part".length).toString();
      };
      io.beforeRead = (call) => {
        if (call.file !== file || call.request !== "prove amended head" || call.size !== 4096)
          return;
        if (overlap && call.position === 0) overwriteNativeText(file, changedAt, "Edited part");
        if (call.position === tailPosition)
          throw Object.assign(new Error("Tail unavailable"), { code: "EIO" });
      };
      await expect(page("prove amended head", longCursor)).rejects.toMatchObject({ code: "EIO" });
      expect(sampledHead).toBe(overlap ? "Edited part" : "Shared head");

      waiterClose.release();
      const waiting = await waiter;
      expect(waiterReads).toBe(0);
      if (overlap) overwriteNativeText(file, changedAt, "Shared head");
      appendFileSync(file, entry(7, "Restored"));
      const old = await outcome(page("restore old", original.next_cursor));
      if (overlap) {
        expect.soft(waiting).toEqual({ error: expect.objectContaining({ message: stale }) });
        expect.soft(old).toEqual({ error: expect.objectContaining({ message: stale }) });
      } else {
        expect(waiting).toMatchObject({
          value: {
            events: [
              { content: "Opening row" },
              { content: "Shared head" },
              { content: "Shared tail" },
            ],
          },
        });
        expect(old).toMatchObject({ value: { events: [{ content: "Shared head" }] } });
      }
    } finally {
      firstWindow.release();
      waiterClose.release();
      io.afterRead = io.beforeRead = io.afterStat = io.afterClose = undefined;
      await Promise.all([producer, waiter]);
    }
  },
);

it.each(["changed", "stable", "unrelated"] as const)(
  "R8 publishes the fresh head sample from a growing first page (%s)",
  async (mode) => {
    const { file, entry, page, evict } = nativeFixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
    const short = Buffer.from(
      entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
    );
    writeFileSync(file, short);
    const original = await page("short ticket");
    const { next_cursor: alias } = await page("same short snapshot alias");
    expect(original.next_cursor).toEqual(expect.any(String));
    expect(alias).toEqual(expect.any(String));
    expect(alias).not.toBe(original.next_cursor);
    scopeOf(original);

    const late = await holdAfterNativeClose(file, "late", evict, () => page("late", null, 2, true));
    let finishContinuation: (() => Promise<unknown>) | undefined;
    try {
      const extension = Buffer.from(entry(4, "Long-only row"));
      appendFileSync(file, extension);
      const tailPosition = lstatSync(file).size - 4096;
      const deliver = await holdAfterNativeClose(file, "verified short page", evict, () =>
        page("verified short page", original.next_cursor),
      );
      finishContinuation = deliver;
      const headPosition = short.indexOf("Shared head");
      const changedAt =
        mode === "unrelated" ? short.length + extension.indexOf("Long-only row") : headPosition;
      const actor = "B growing";
      let grew = false;
      let tailFailed = false;
      let sampledHead: string | undefined;
      io.beforeStat = (call) => {
        if (call.file !== file || call.request !== actor) return;
        if (call.location !== "descriptor" || call.ordinal !== 2) return;
        if (mode !== "stable")
          overwriteNativeText(
            file,
            changedAt,
            mode === "unrelated" ? "Long-only cut" : "Edited part",
          );
        appendFileSync(file, entry(5, "Growth"));
        grew = true;
      };
      io.afterRead = (call) => {
        if (
          grew &&
          call.file === file &&
          call.request === actor &&
          call.position === 0 &&
          call.size === 4096
        )
          sampledHead = call.bytes
            .subarray(headPosition, headPosition + "Edited part".length)
            .toString();
      };
      io.beforeRead = (call) => {
        if (
          grew &&
          call.file === file &&
          call.request === actor &&
          call.position === tailPosition &&
          call.size === 4096
        ) {
          tailFailed = true;
          throw Object.assign(new Error("B tail unavailable"), { code: "EIO" });
        }
      };

      await expect(page(actor, null, 2, true)).rejects.toMatchObject({ code: "EIO" });
      expect(tailFailed).toBe(true);
      expect(sampledHead).toBe(mode === "changed" ? "Edited part" : "Shared head");
      io.beforeStat = io.afterRead = io.beforeRead = undefined;

      const result = await deliver();
      const peer = await late();
      if (mode !== "stable")
        overwriteNativeText(
          file,
          changedAt,
          mode === "unrelated" ? "Long-only row" : "Shared head",
        );
      appendFileSync(file, entry(6, "Growth after restore"));
      const old = await outcome(page("old", original.next_cursor));
      const aliasResult = await outcome(page("alias", alias));

      for (const candidate of [result, peer, old, aliasResult]) {
        if (mode === "changed")
          expect.soft(candidate).toEqual({ error: expect.objectContaining({ message: stale }) });
        else
          expect.soft(candidate).toMatchObject({
            value: {
              events: expect.arrayContaining([expect.objectContaining({ content: "Shared head" })]),
            },
          });
      }
      if (mode === "changed") expect.soft(peer).not.toHaveProperty("value");
      else expect.soft(peer).toMatchObject({ value: { next_cursor: expect.any(String) } });
    } finally {
      io.beforeStat = io.afterRead = io.beforeRead = undefined;
      await Promise.all([finishContinuation?.(), late()]);
    }
  },
);

// The later reader must reject old pages as soon as its first physical window contradicts them.
for (const route of [
  "opening",
  "cached",
  "cached with witness",
  "cached after eviction",
] as const) {
  for (const fault of ["EIO", "pending"] as const) {
    it.each(["changed", "stable", "unrelated"] as const)(
      "R9 " + route + " " + fault + " %s",
      async (mode) => {
        const { file, entry, page, evict } = nativeFixture();
        const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
        const short = Buffer.from(
          entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
        );
        writeFileSync(file, short);
        const { next_cursor: shortCursor, block_source_scope: scope } = await page("short ticket");
        const { next_cursor: alias } = await page("same short snapshot alias");
        const withShortReader = route === "opening" || route === "cached with witness";
        expect(shortCursor).toEqual(expect.any(String));
        expect(alias).toEqual(expect.any(String));
        expect(alias).not.toBe(shortCursor);
        expect(scope).toEqual(expect.any(String));
        const reads: [number, number, boolean][] = [];
        type Result = { value?: ConversationEventPage; error?: unknown };
        const message = (r: Result) => (r.error instanceof Error ? r.error.message : undefined);
        let late: () => Promise<Result>;
        let deliver: typeof late | undefined;
        if (route === "opening") {
          late = await holdAfterNativeClose(file, "late", evict, () => page("late", null, 2, true));
        } else {
          await evict();
          const warm = await page("warm", null, 6, false);
          expect(warm.events[1].content).toBe("Shared head");
          await evict();
          const reading = latch(),
            closing = latch();
          io.afterRead = (c) => {
            if (c.file === file && c.request === "cacheA") {
              reads.push([c.position, c.size, c.openingRecord]);
              if (reads.length === 1) return reading.hold();
            }
          };
          const pending = outcome(page("cacheA", null, 6, false));
          try {
            await waitForIo(reading.waiting, pending);
            await evict();
            io.afterClose = async (path) => {
              if (path === file && request.getStore()?.name === "cacheA") {
                io.afterClose = undefined;
                await closing.hold();
              }
            };
            reading.release();
            await waitForIo(closing.waiting, pending);
          } catch (e) {
            reading.release();
            closing.release();
            await pending;
            throw e;
          } finally {
            io.afterRead = io.afterClose = undefined;
          }
          late = () => {
            closing.release();
            return pending;
          };
        }
        const extension = Buffer.from(entry(4, "Long-only row"));
        appendFileSync(file, extension);
        const tailPosition = lstatSync(file).size - 4096;
        if (withShortReader)
          deliver = await holdAfterNativeClose(file, "verified short page", evict, () =>
            page("verified short page", shortCursor),
          );
        const pos =
          mode === "unrelated"
            ? short.length + extension.indexOf("Long-only row")
            : short.indexOf("Shared head");
        const restore = () => {
          if (mode !== "stable")
            overwriteNativeText(file, pos, mode === "unrelated" ? "Long-only row" : "Shared head");
        };
        let edited = false,
          tail = false;
        const actor = "observing B",
          waited = latch();
        const record: [number, number, string][] = [];
        const change = () => {
          if (mode !== "stable")
            overwriteNativeText(file, pos, mode === "unrelated" ? "Long-only cut" : "Edited part");
          appendFileSync(file, entry(5, "growth"));
          edited = true;
        };
        if (route === "cached after eviction") {
          // Two distinct longer pages evict A without holding its snapshot or its windows.
          for (const limit of [4, 5]) {
            const fill = await page("evict the parked short cache entry", null, limit, false);
            expect(fill.events.at(-1)?.content).toBe("Long-only row");
          }
        }
        if (route === "opening") await evict();
        else
          io.beforeStat = (c) => {
            if (
              c.file === file &&
              c.request === actor &&
              c.location === "descriptor" &&
              c.ordinal === 2
            )
              change();
          };
        io.afterRead = (c) => {
          if (c.file === file && c.request === actor)
            record.push([
              c.position,
              c.size,
              c.position === 0
                ? c.bytes
                    .subarray(short.indexOf("Shared head"), short.indexOf("Shared head") + 11)
                    .toString()
                : "",
            ]);
        };
        io.beforeRead = (c) => {
          if (c.file !== file || c.request !== actor) return;
          if (route === "opening" && !edited && c.position === 0 && c.size === 4096) change();
          if (edited && c.position === tailPosition && c.size === 4096 && !tail) {
            tail = true;
            if (fault === "EIO") throw Object.assign(new Error("B tail EIO"), { code: "EIO" });
            return waited.hold();
          }
        };
        const observing = outcome(page(actor, null, 2, true));
        try {
          if (fault === "pending") await waitForIo(waited.waiting, observing);
          else await observing;
          io.beforeStat = io.afterRead = io.beforeRead = undefined;
          const sibling = await deliver?.(),
            peer = await late();
          restore();
          appendFileSync(file, entry(6, "growth after restore"));
          const old = await outcome(page("old", shortCursor)),
            aliasResult = await outcome(page("alias", alias));
          const issued = peer.value?.next_cursor;
          const next = issued ? await outcome(page("issued", issued)) : undefined;
          waited.release();
          const b = await observing;
          const val = (r: Result) => r.value?.events.map((x) => x.content) ?? message(r);
          expect(edited && tail).toBe(true);
          if (withShortReader) expect(sibling).toBeDefined();
          if (fault === "EIO") expect("error" in b && b.error).toMatchObject({ code: "EIO" });
          expect(record.at(-1)).toEqual([
            0,
            4096,
            mode === "changed" ? "Edited part" : "Shared head",
          ]);
          if (route === "opening")
            expect(record.map((i) => i.slice(0, 2))).toEqual([
              [0, short.length + extension.length],
              [0, 4096],
            ]);
          else expect(reads).toEqual([[0, short.length, true]]);
          for (const r of [sibling, peer, old, aliasResult]) {
            if (!r) continue;
            if (mode === "changed") expect.soft(message(r)).toBe(stale);
            else expect.soft(val(r)).toContain("Shared head");
          }
          const shouldIssue = route === "opening" && mode !== "changed";
          expect.soft(!!issued).toBe(shouldIssue);
          if (shouldIssue)
            expect.soft(next?.value?.events.map(({ content }) => content)).toEqual(["Opening row"]);
        } finally {
          io.beforeStat = io.afterRead = io.beforeRead = undefined;
          waited.release();
          await Promise.all([observing, deliver?.(), late()]);
        }
      },
    );
  }
}

// Reader B can disprove A while A holds only its first fingerprint window.
for (const { round, source } of (["R10", "R11"] as const).flatMap((round) =>
  (["first", "tickets", "witness"] as const).map((source) => ({ round, source })),
)) {
  for (const fault of ["EIO", "pending"] as const) {
    it.each(["changed", "stable", "unrelated"] as const)(
      round + " between windows source=" + source + " " + fault + " %s",
      async (mode) => {
        const { file, entry, page, evict } = nativeFixture();
        const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
        const short = Buffer.from(
          entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
        );
        const extension = Buffer.from(entry(4, "Long-only row"));
        writeFileSync(file, short);

        const tickets: string[] = [];
        let scope: string | undefined;
        if (source !== "first") {
          for (const label of ["issued ticket", "same snapshot alias"]) {
            const issued = await page(label);
            expect(issued.next_cursor).toEqual(expect.any(String));
            tickets.push(issued.next_cursor!);
            scope = scopeOf(issued);
          }
          expect(tickets[0]).not.toBe(tickets[1]);
          await evict();
        }
        const finishWitness =
          source === "witness"
            ? await holdAfterNativeClose(file, "independent witness", evict, () =>
                page("independent witness", tickets[0]),
              )
            : undefined;

        const windowSize = 4096;
        const headPosition = short.indexOf("Shared head");
        const extensionPosition = short.length + extension.indexOf("Long-only row");
        const shortTail = short.length - windowSize;
        const longLength = short.length + extension.length;
        const longTail = longLength - windowSize;
        const pauseA = latch();
        const pauseB = latch();
        const observedWindows: Array<{ reader: string; text: string }> = [];
        let observedBPrefix = false;
        let atShortTail = false;
        let atLongTail = false;
        let editedBHead = false;
        let issuedByA = 0;
        const recordSet = Map.prototype.set;
        let pendingA: Promise<{ value: ConversationEventPage } | { error: unknown }> | undefined;
        let pendingB: typeof pendingA;
        try {
          io.afterRead = ({ file: path, request: reader, position, size, bytes }) => {
            if (path !== file || position !== 0 || (reader !== "A" && reader !== "B")) return;
            if (reader === "B" && size === longLength) observedBPrefix = true;
            if (size === windowSize)
              observedWindows.push({
                reader,
                text: bytes.subarray(headPosition, headPosition + "Shared head".length).toString(),
              });
          };
          io.beforeRead = ({ file: path, request: reader, size, position }) => {
            if (path !== file || size !== windowSize) return;
            if (reader === "A" && position === shortTail && !atShortTail) {
              atShortTail = true;
              return pauseA.hold();
            }
            if (reader === "B" && position === 0 && mode === "changed" && !editedBHead) {
              editedBHead = true;
              overwriteNativeText(file, headPosition, "Edited part");
            }
            if (reader === "B" && position === longTail && !atLongTail) {
              atLongTail = true;
              if (fault === "pending") return pauseB.hold();
              throw Object.assign(new Error("B tail EIO"), { code: "EIO" });
            }
          };
          Map.prototype.set = function <K, V>(this: Map<K, V>, key: K, value: V) {
            const result = recordSet.call(this, key, value);
            if (
              request.getStore()?.name === "A" &&
              typeof key === "string" &&
              key.startsWith("history-v1-") &&
              !tickets.includes(key) &&
              value &&
              typeof value === "object" &&
              "state" in value &&
              "created" in value
            )
              issuedByA++;
            return result;
          } as typeof Map.prototype.set;

          const inputTicket = round === "R11" ? tickets[0] : undefined;
          pendingA = outcome(page("A", inputTicket ?? null, inputTicket ? 1 : 2, true));
          await waitForIo(pauseA.waiting, pendingA);
          expect(observedWindows).toEqual([{ reader: "A", text: "Shared head" }]);

          // Clear reusable blocks without closing A's in-use descriptor or releasing its page.
          if (mode === "changed") await evict();
          appendFileSync(file, extension);
          if (mode === "unrelated") overwriteNativeText(file, extensionPosition, "Long-only cut");
          pendingB = outcome(page("B", null, 2, true));
          if (fault === "pending") await waitForIo(pauseB.waiting, pendingB);
          else expect(await pendingB).toMatchObject({ error: { code: "EIO" } });
          expect(atLongTail).toBe(true);
          if (mode === "changed") {
            expect(observedWindows).toEqual([
              { reader: "A", text: "Shared head" },
              { reader: "B", text: "Edited part" },
            ]);
          } else {
            expect(observedBPrefix).toBe(true);
            expect(observedWindows).not.toContainEqual({ reader: "B", text: "Edited part" });
          }

          const witness = await finishWitness?.();
          if (mode === "changed") overwriteNativeText(file, headPosition, "Shared head");
          if (mode === "unrelated") overwriteNativeText(file, extensionPosition, "Long-only row");
          appendFileSync(file, entry(5, "Restored and appended"));
          expect(readFileSync(file).subarray(0, short.length)).toEqual(short);

          // Finish A and check the existing tickets before B's tail read can return.
          pauseA.release();
          const result = await pendingA;
          const issued = "value" in result ? result.value.next_cursor : null;
          const old = await Promise.all(
            tickets.map((ticket) => outcome(page("old ticket", ticket))),
          );
          const next = issued ? await outcome(page("next page", issued)) : undefined;

          const afterConflict =
            mode === "changed" && fault === "pending"
              ? await page("new generation while B is still waiting", null, 2)
              : undefined;
          if (afterConflict) {
            expect(afterConflict.next_cursor).toEqual(expect.any(String));
            if (scope !== undefined) expect(scopeOf(afterConflict)).toBe(scope);
          }
          pauseB.release();
          const observation = await pendingB;
          if (mode === "changed" && fault === "pending") {
            expect
              .soft(observation)
              .toEqual({ error: expect.objectContaining({ message: stale }) });
            await expect(
              page("new generation ticket after old B returns", afterConflict?.next_cursor, 3),
            ).resolves.toMatchObject({
              ...(scope !== undefined && { block_source_scope: scope }),
              events: [
                { content: "Opening row" },
                { content: "Shared head" },
                { content: "Shared tail" },
              ],
            });
          }
          const fresh = await page("new healthy page", null, 6);
          expect(fresh.events.map(({ content }) => content)).toContain("Shared head");
          if (scope !== undefined) expect(scopeOf(fresh)).toBe(scope);

          if (mode === "changed") {
            const stalePage = { error: expect.objectContaining({ message: stale }) };
            expect.soft(result).toEqual(stalePage);
            if (witness) expect.soft(witness).toEqual(stalePage);
            for (const alias of old) expect.soft(alias).toEqual(stalePage);
            expect.soft(issuedByA).toBe(0);
            expect.soft(issued).toBeNull();
            expect.soft(next).toBeUndefined();
          } else {
            const sharedPage = {
              value: {
                events: expect.arrayContaining([
                  expect.objectContaining({ content: "Shared head" }),
                ]),
              },
            };
            expect(result).toMatchObject(sharedPage);
            if (witness) expect(witness).toMatchObject(sharedPage);
            for (const alias of old) expect(alias).toMatchObject(sharedPage);
            expect(issuedByA).toBe(1);
            expect(next).toMatchObject({ value: { events: [{ content: "Opening row" }] } });
          }
        } finally {
          Map.prototype.set = recordSet;
          io.afterRead = io.beforeRead = undefined;
          pauseA.release();
          pauseB.release();
          await Promise.all([pendingA, pendingB, finishWitness?.()]);
        }
      },
    );
  }
}

it("R11 retains the physical part of an opening window while waiting for the rest", async () => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const short = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  const extension = entry(4, "Long-only row");
  const changedAt = short.indexOf("Shared head");
  writeFileSync(file, short);
  const waiting = latch();
  const actual: string[] = [];
  const shortened = new Set<string>();
  io.readLimit = (call) => {
    if (
      call.request &&
      ["A", "B"].includes(call.request) &&
      !shortened.has(call.request) &&
      call.file === file &&
      call.position === 0 &&
      call.size === 4096
    ) {
      shortened.add(call.request);
      return 2048;
    }
  };
  io.beforeRead = (call) => {
    if (call.file !== file) return;
    if (call.request === "A" && call.position === 2048 && call.size === 2048) return waiting.hold();
    if (call.request === "B" && call.position === 0 && call.size === 4096)
      overwriteNativeText(file, changedAt, "Edited part");
    if (call.request === "B" && call.position === 2048 && call.size === 2048)
      throw Object.assign(new Error("B opening window EIO"), { code: "EIO" });
  };
  io.afterRead = ({ file: path, request: actor, position, bytes }) => {
    if (path !== file || position !== 0 || ![2048, 4096].includes(bytes.length)) return;
    actual.push(
      `${actor}:${bytes.subarray(changedAt, changedAt + "Shared head".length).toString()}`,
    );
  };
  const inFlight = outcome(page("A", null, 2));
  try {
    await waitForIo(waiting.waiting, inFlight);
    expect(actual).toEqual(["A:Shared head"]);
    await evict();
    appendFileSync(file, extension);
    await expect(page("B", null, 2)).rejects.toMatchObject({ code: "EIO" });
    expect(actual).toEqual(["A:Shared head", "B:Edited part"]);
    overwriteNativeText(file, changedAt, "Shared head");
    appendFileSync(file, entry(5, "Restored and appended"));
    waiting.release();
    expect(await inFlight).toMatchObject({ error: { message: stale } });
    const fresh = await page("new generation", null, 5);
    expect(fresh.events.map(({ content }) => content)).toContain("Shared head");
  } finally {
    waiting.release();
    await inFlight;
    io.beforeRead = io.afterRead = io.readLimit = undefined;
  }
});

it("R11 rejects the original page epoch as soon as the append probe reads different bytes", async () => {
  const { file, entry, page, evict, worker } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const short = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  const changedAt = short.indexOf("Shared head");
  expect(changedAt + "Shared head".length).toBeLessThan(1024);
  writeFileSync(file, short);
  const ticket = await page("first page");
  const scope = scopeOf(ticket);
  await evict();
  const waiting = latch();
  let paused = false;
  const observer = "append observer";
  const observedHeads: Array<{ length: number; text: string }> = [];
  io.beforeRead = (call) => {
    if (
      !paused &&
      call.file === file &&
      call.request === "A" &&
      call.size === 4096 &&
      call.position === short.length - 4096
    ) {
      paused = true;
      return waiting.hold();
    }
  };
  io.afterRead = (call) => {
    if (call.file !== file || call.request !== observer || call.position !== 0) return;
    if (call.size === 1024 || call.size === 4096)
      observedHeads.push({
        length: call.size,
        text: call.bytes.subarray(changedAt, changedAt + "Shared head".length).toString(),
      });
  };
  const inFlight = outcome(page("A", ticket.next_cursor));
  try {
    await waitForIo(waiting.waiting, inFlight);
    overwriteNativeText(file, changedAt, "Edited part");
    appendFileSync(file, entry(4, "Appended row"));
    await expect(worker(observer)).rejects.toThrow(stale);
    expect(observedHeads).toEqual([{ length: 1024, text: "Edited part" }]);
    overwriteNativeText(file, changedAt, "Shared head");
    appendFileSync(file, entry(5, "Restored and appended"));
    waiting.release();
    expect(await inFlight).toMatchObject({ error: { message: stale } });
    await expect(page("original ticket", ticket.next_cursor)).rejects.toThrow(stale);
    const fresh = await page("independent epoch after the append probe", null, 5);
    expect(scopeOf(fresh)).toBe(scope);
    expect(fresh.events.map(({ content }) => content)).toContain("Shared head");
  } finally {
    waiting.release();
    await inFlight;
    io.beforeRead = io.afterRead = undefined;
  }
});

it.each(["stable", "temporary"] as const)("R12 body sample %s", async (mode) => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const short = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  const pos = short.indexOf("Shared head");
  writeFileSync(file, short);
  const ticket = await page("ticket");
  const alias = await page("alias");
  expect(ticket.next_cursor).toEqual(expect.any(String));
  expect(alias.next_cursor).toEqual(expect.any(String));
  await evict();
  let head = false,
    armed = false,
    body = false;
  const samples: string[] = [];
  io.beforeRead = (c) => {
    if (
      c.request !== "A" ||
      c.file !== file ||
      !head ||
      armed ||
      c.position !== 0 ||
      c.size !== short.length
    )
      return;
    armed = true;
    if (mode === "temporary") overwriteNativeText(file, pos, "Edited part");
  };
  io.afterRead = (c) => {
    if (c.request !== "A" || c.file !== file) return;
    if (c.position === 0 && c.size === 4096) head = true;
    const text =
      c.position <= pos && pos + 11 <= c.position + c.size
        ? c.bytes.subarray(pos - c.position, pos - c.position + 11).toString()
        : "-";
    samples.push([c.position, c.size, c.openingRecord ? "opening" : "data", text].join("/"));
    if (!armed || body || c.position !== 0 || c.size !== short.length) return;
    expect(c.openingRecord).toBe(false);
    body = true;
    if (mode === "temporary") overwriteNativeText(file, pos, "Shared head");
    appendFileSync(file, entry(4, "Later row"));
  };
  const a = await outcome(page("A", null, 2, true));
  io.beforeRead = undefined;
  io.afterRead = undefined;
  const old = await outcome(page("old", ticket.next_cursor!));
  const twin = await outcome(page("twin", alias.next_cursor!));
  const next =
    "value" in a && a.value.next_cursor
      ? await outcome(page("next", a.value.next_cursor))
      : undefined;
  const fresh = await outcome(page("recover", null, 6));
  function result(x: typeof a | undefined) {
    return x === undefined
      ? "none"
      : "error" in x
        ? String(x.error)
        : {
            events: x.value.events.map((e) => e.content),
            ticket: !!x.value.next_cursor,
            sameScope: x.value.block_source_scope === scopeOf(ticket),
          };
  }
  expect(body).toBe(true);
  expect(samples).toContain("0/4096/data/Shared head");
  expect(samples).toContain(
    "0/" + short.length + "/data/" + (mode === "temporary" ? "Edited part" : "Shared head"),
  );
  expect(readFileSync(file).subarray(0, short.length)).toEqual(short);
  expect(ticket.next_cursor).not.toEqual(alias.next_cursor);
  expect(result(fresh)).toMatchObject({
    sameScope: true,
    events: ["Opening row", "Shared head", "Shared tail", "Later row"],
  });
  if (mode === "temporary") {
    for (const item of [a, old, twin])
      expect.soft(item).toMatchObject({ error: { message: stale } });
    expect.soft(next).toBeUndefined();
  } else {
    expect(result(a)).toMatchObject({
      sameScope: true,
      events: ["Shared head", "Shared tail"],
      ticket: true,
    });
    for (const item of [old, twin]) expect(result(item)).toMatchObject({ events: ["Shared head"] });
  }
});

it.each([
  ["page", "earlier"],
  ["page", "later"],
  ["worker", "earlier"],
  ["worker", "later"],
] as const)(
  "R12 first independent %s read proves same-length replacement (%s)",
  async (entryPoint, mode) => {
    const { file, entry, page, worker } = nativeFixture();
    writeFileSync(file, entry(1, "Generation A"));
    // Keep both timestamps above the birth time on filesystems that move it backwards.
    const modified = Math.ceil(Date.now() / 1000) + 30;
    utimesSync(file, modified, modified);
    const before = lstatSync(file, { bigint: true });
    let replaced = false;
    io.beforeStat = (c) => {
      if (c.file !== file || c.request !== "A" || c.location !== "descriptor" || c.ordinal !== 2)
        return;
      replaced = true;
      writeFileSync(file, entry(1, "Generation B"));
      const nextModified = modified + (mode === "earlier" ? -10 : 10);
      utimesSync(file, nextModified, nextModified);
    };
    const read = (name: string) =>
      entryPoint === "page" ? page(name).then((value) => value.events) : worker(name);

    await expect(read("A")).rejects.toThrow(stale);
    expect(replaced).toBe(true);
    const after = lstatSync(file, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.birthtimeNs).toBe(before.birthtimeNs);
    expect(after.size).toBe(before.size);
    expect(after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs).toBe(true);
    await expect(read("B")).resolves.toEqual([
      expect.objectContaining({ content: "Generation B", block_identity: expect.any(Object) }),
    ]);
  },
);

it.each(["stable", "temporary"] as const)("R13 native opening sample %s", async (mode) => {
  const { file, entry, page, evict } = nativeFixture();
  const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
  const short = Buffer.from(
    entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Shared tail"),
  );
  const pos = short.indexOf("Shared head");
  writeFileSync(file, short);
  const ticket = await page("ticket");
  const alias = await page("alias");
  expect(ticket.next_cursor).toEqual(expect.any(String));
  expect(alias.next_cursor).toEqual(expect.any(String));
  await evict();
  let armed = false,
    body = false;
  const samples: string[] = [];
  io.beforeRead = (c) => {
    if (
      c.request !== "A" ||
      c.file !== file ||
      armed ||
      c.position !== 0 ||
      c.size !== short.length
    )
      return;
    armed = true;
    if (mode === "temporary") overwriteNativeText(file, pos, "Edited part");
  };
  io.afterRead = (c) => {
    if (c.request !== "A" || c.file !== file) return;
    const text =
      c.position <= pos && pos + 11 <= c.position + c.size
        ? c.bytes.subarray(pos - c.position, pos - c.position + 11).toString()
        : "-";
    samples.push([c.position, c.size, c.openingRecord ? "opening" : "data", text].join("/"));
    if (!armed || body || c.position !== 0 || c.size !== short.length) return;
    expect(c.openingRecord).toBe(true);
    body = true;
    if (mode === "temporary") overwriteNativeText(file, pos, "Shared head");
    appendFileSync(file, entry(4, "Later row"));
  };
  let issued = 0;
  const originalSet = Map.prototype.set;
  Map.prototype.set = function <K, V>(this: Map<K, V>, key: K, value: V) {
    const res = originalSet.call(this, key, value);
    if (
      request.getStore()?.name === "A" &&
      typeof key === "string" &&
      key.startsWith("history-v1-") &&
      value &&
      typeof value === "object" &&
      "state" in value &&
      "created" in value
    )
      issued++;
    return res;
  } as typeof Map.prototype.set;
  const a = await outcome(page("A", null, 2, true)).finally(() => {
    Map.prototype.set = originalSet;
  });
  io.beforeRead = undefined;
  io.afterRead = undefined;
  const old = await outcome(page("old", ticket.next_cursor!));
  const twin = await outcome(page("twin", alias.next_cursor!));
  const next =
    "value" in a && a.value.next_cursor
      ? await outcome(page("next", a.value.next_cursor))
      : undefined;
  const fresh = await outcome(page("recover", null, 6));
  function result(x: typeof a | undefined) {
    return x === undefined
      ? "none"
      : "error" in x
        ? String(x.error)
        : {
            events: x.value.events.map((e) => e.content),
            ticket: !!x.value.next_cursor,
            sameScope: x.value.block_source_scope === scopeOf(ticket),
          };
  }
  expect(body).toBe(true);
  if (mode === "stable") expect(samples).toContain("0/4096/data/Shared head");
  expect(samples).toContain(
    "0/" + short.length + "/opening/" + (mode === "temporary" ? "Edited part" : "Shared head"),
  );
  expect(readFileSync(file).subarray(0, short.length)).toEqual(short);
  expect(ticket.next_cursor).not.toEqual(alias.next_cursor);
  expect(result(fresh)).toMatchObject({
    sameScope: true,
    events: ["Opening row", "Shared head", "Shared tail", "Later row"],
  });
  if (mode === "temporary") {
    expect.soft(issued).toBe(0);
    for (const item of [a, old, twin])
      expect.soft(item).toMatchObject({ error: { message: stale } });
    expect.soft(next).toBeUndefined();
  } else {
    expect(result(a)).toMatchObject({
      sameScope: true,
      events: ["Shared head", "Shared tail"],
      ticket: true,
    });
    for (const item of [old, twin]) expect(result(item)).toMatchObject({ events: ["Shared head"] });
  }
});

it.each(["stable", "touched", "rewritten", "touched-then-presented"] as const)(
  "R13 seen equal-length time drift %s",
  async (mode) => {
    const { file, entry, page } = nativeFixture();
    writeFileSync(file, entry(1, "Opening row") + entry(2, "Second row") + entry(3, "Newest row"));
    const ticket = await page("first"),
      alias = await page("alias");
    const prior = lstatSync(file, { bigint: true });
    if (mode === "rewritten") overwriteNativeText(file, 0, "{");
    else if (mode !== "stable") utimesSync(file, new Date(), new Date(Date.now() + 80000));
    const now = lstatSync(file, { bigint: true });
    expect(now.ino).toBe(prior.ino);
    expect(now.birthtimeNs).toBe(prior.birthtimeNs);
    expect(now.size).toBe(prior.size);
    expect(now.mtimeNs !== prior.mtimeNs || now.ctimeNs !== prior.ctimeNs).toBe(mode !== "stable");
    const fresh = await page("t1");
    expect(scopeOf(fresh)).toBe(scopeOf(ticket));
    const resume = (label: string, source: ConversationEventPage) =>
      page(label, source.next_cursor!).then(
        (p) => ({ events: p.events.map((e) => e.content), ticket: !!p.next_cursor }),
        (e: Error) => e.message,
      );
    const during = mode === "touched-then-presented" ? await resume("older", ticket) : null;
    appendFileSync(file, entry(4, "Later row"));
    const old = await resume("old", ticket),
      twin = await resume("twin", alias),
      current = await resume("current", fresh);
    const valid = { events: ["Second row"], ticket: true };
    expect(current).toEqual(valid);
    if (mode === "touched-then-presented") expect(during).toBe(stale);
    for (const val of [old, twin]) expect.soft(val).toEqual(mode === "stable" ? valid : stale);
  },
);

it.each(["no-conflict", "conflict"] as const)(
  "R13 version-rejected reader samples %s",
  async (mode) => {
    const { file, entry, page, evict } = nativeFixture();
    const padding = JSON.stringify({ type: "progress", data: "x".repeat(6 * 1024) }) + "\n";
    const initial = Buffer.from(
      entry(1, "Opening row") + entry(2, "Shared head") + padding + entry(3, "Third row"),
    );
    const pos = initial.indexOf("Shared head");
    writeFileSync(file, initial);
    const t0 = await page("t0");
    const t0alias = await page("t0alias");
    appendFileSync(file, entry(4, "Fourth row"));
    const larger = readFileSync(file);
    const t1 = await page("t1");
    expect(scopeOf(t1)).toBe(scopeOf(t0));
    await evict();
    const pause = latch();
    let seen = false,
      paused = false,
      actual = "";
    io.beforeRead = (c) => {
      if (
        c.request === "B" &&
        c.file === file &&
        c.position === 0 &&
        c.size === larger.length &&
        seen &&
        !paused
      ) {
        paused = true;
        return pause.hold();
      }
    };
    io.afterRead = (c) => {
      if (c.request !== "B" || c.file !== file || c.position !== 0) return;
      if (!c.openingRecord && c.size === 4096) seen = true;
      if (!paused || c.openingRecord || c.size !== larger.length) return;
      actual = c.bytes.subarray(pos, pos + 11).toString();
      if (mode === "conflict") overwriteNativeText(file, pos, "Shared head");
      appendFileSync(file, entry(5, "Fifth row"));
    };
    const b = outcome(page("B", null, 2, true));
    try {
      await waitForIo(pause.waiting, b);
      const before = lstatSync(file, { bigint: true });
      overwriteNativeText(file, 0, "{");
      const after = lstatSync(file, { bigint: true });
      expect(after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs).toBe(true);
      expect(after.birthtimeNs).toBe(before.birthtimeNs);
      const use = (name: string, which: ConversationEventPage) =>
        page(name, which.next_cursor!).then(
          (p) => p.events.map((e) => e.content),
          (e: Error) => e.message,
        );
      const c = await use("C", t1);
      expect(c).toBe(stale);
      if (mode === "conflict") overwriteNativeText(file, pos, "Edited part");
      pause.release();
      const result = await b;
      expect(result).toMatchObject({ error: { message: stale } });
      io.beforeRead = io.afterRead = undefined;
      const old = await use("old", t0),
        twin = await use("alias", t0alias);
      const fresh = await page("fresh", null, 5);
      const sameScope = scopeOf(fresh) === scopeOf(t0);
      expect(sameScope).toBe(true);
      expect(actual).toBe(mode === "conflict" ? "Edited part" : "Shared head");
      for (const v of [old, twin])
        expect.soft(v).toEqual(mode === "conflict" ? stale : ["Shared head"]);
    } finally {
      pause.release();
      await b;
      io.beforeRead = io.afterRead = undefined;
    }
  },
);

it("R13 refuses an opened version displaced before the page snapshot binds", async () => {
  const { file, entry, page, evict } = nativeFixture();
  writeFileSync(file, entry(1, "Opening row") + entry(2, "Second row") + entry(3, "Newest row"));
  const original = await page("original");
  await evict();

  const opening = latch();
  let opened = false;
  io.afterRead = (read) => {
    if (read.request !== "A" || read.file !== file || !read.openingRecord || opened) return;
    opened = true;
    return opening.hold();
  };
  const pending = outcome(page("A", null, 2, true));
  try {
    await waitForIo(opening.waiting, pending);
    const before = lstatSync(file, { bigint: true });
    utimesSync(file, before.atime, new Date(Number(before.mtimeMs) + 2_000));
    const current = await page("verified new version");
    expect(scopeOf(current)).toBe(scopeOf(original));

    appendFileSync(file, entry(4, "Appended row"));
    opening.release();
    expect(await pending).toMatchObject({ error: { message: stale } });
    await expect(page("old ticket", original.next_cursor)).rejects.toThrow(stale);
    await expect(page("current ticket", current.next_cursor)).resolves.toMatchObject({
      events: [{ content: "Second row" }],
    });
  } finally {
    opening.release();
    await pending;
  }
});
