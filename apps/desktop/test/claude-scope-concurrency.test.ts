// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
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
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { openSessionLog } from "../../../packages/backend/src/session-log-reader";

type StatCall = {
  file: string;
  request: string | undefined;
  location: "path" | "descriptor";
  ordinal: number;
};
type ReadCall = { file: string; request: string | undefined; size: number; position: number };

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
        const result = await read(buffer, offset, length, position);
        await io.afterRead?.({
          file,
          request: request.getStore()?.name,
          size: result.bytesRead,
          position,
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
const nativeId = "00000000-4000-4000-8000-000000000005";
const stale = REMOTE_ERROR_CODES.transcriptCursorStale;

afterEach(() => {
  io.beforeStat = io.afterStat = io.afterRead = io.afterClose = undefined;
  io.opens.length = 0;
  for (const paging of pagers.splice(0)) paging.clear();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function row(number: number, text: string) {
  return (
    JSON.stringify({
      type: "assistant",
      entrypoint: "sdk-cli",
      sessionId: nativeId,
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
  const evict = async () => {
    for (let i = 0; i < 8; i++) {
      const other = join(dir, `reader-${i}.jsonl`);
      writeFileSync(other, "{}\n");
      await (await openSessionLog(other)).close();
    }
  };
  const pageStat = (call: StatCall, actor: string, ordinal: number) =>
    call.file === file &&
    call.request === actor &&
    call.location === "descriptor" &&
    call.ordinal === ordinal;
  return { file, paging, first, second, page, replace, evict, pageStat };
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
