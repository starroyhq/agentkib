import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeStreamBlocks } from "../../../packages/backend/src/agents/claude/claude-block-identity";
import { claudeAssistantSnapshot } from "../../../packages/backend/src/agents/claude/claude-managed-io";
import {
  ClaudeManagedRunnerProcess,
  ClaudeRunnerState,
} from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { claudeProjectKey } from "../../../packages/backend/src/agents/claude/claude-project-path";
import {
  completeClaudeTail,
  readVerifiedClaudeTail,
} from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import { Commands } from "../../../packages/backend/src/commands";
import { openSessionLog } from "../../../packages/backend/src/session-log-reader";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import { historyBeforeRefresh } from "../../../packages/session-ui/src/session-controller-history";
import {
  applyHistoryPagination,
  beginHistoryPagination,
  createHistoryPagination,
  groupConversationEvents,
  mergeNativeCoverage,
  observeHistorySource,
  recordLatestHistoryPage,
  type NativeCoverage,
} from "@agentkib/conversation-state";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { createFakeClaude } from "./fixtures/claude-fake-cli";

const io = vi.hoisted(() => ({
  beforePageStat: undefined as { file: string; replace: () => void } | undefined,
  appendProbe: undefined as { file: string; release: Promise<void> } | undefined,
  matchingMetadata: undefined as { file: string; previous: BigIntStats } | undefined,
  witness: undefined as
    | {
        file: string;
        opened(): void;
        descriptor(sample: BigIntStats): void;
        beforeRead?(position: number, length: number): void;
        read(
          handle: FileHandle,
          position: number,
          length: number,
          bytesRead: number,
          bytes: Buffer,
        ): void;
        path(sample: BigIntStats | undefined): void;
      }
    | undefined,
  retirement: undefined as { file: string; complete: () => void } | undefined,
  ownershipLstat: undefined as
    | {
        file: string;
        sample(sample: () => Stats | BigIntStats | undefined): Stats | BigIntStats | undefined;
      }
    | undefined,
  ownershipBoundary: undefined as
    | {
        file: string;
        filterStat?: (sample: () => Stats | BigIntStats) => Stats | BigIntStats;
        headerOpen?: (open: () => number) => number;
      }
    | undefined,
  ownership: undefined as
    | {
        file: string;
        beforeDescriptor?(): void;
        beforeRead?(position: number, length: number): void;
        read(position: number, length: number, bytesRead: number, bytes: Buffer): void;
      }
    | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const files = new Map<number, unknown>();
  return {
    ...fs,
    statSync: ((...args: unknown[]) => {
      const sample = () =>
        withMatchingMetadata(args[0], Reflect.apply(fs.statSync, fs, args) as Stats | BigIntStats);
      const probe = io.ownershipBoundary;
      if (probe?.file === args[0] && probe.filterStat) {
        const stack = new Error().stack;
        if (stack?.includes("Array.filter") && stack.includes("ClaudeSessions.list")) {
          io.ownershipBoundary = undefined;
          return probe.filterStat(sample);
        }
      }
      return sample();
    }) as typeof fs.statSync,
    lstatSync: ((...args: unknown[]) => {
      const extra = io.ownershipLstat;
      if (
        extra?.file === args[0] &&
        (args[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false &&
        new Error().stack?.includes("ClaudeSessions.list")
      ) {
        io.ownershipLstat = undefined;
        return extra.sample(
          () => Reflect.apply(fs.lstatSync, fs, args) as Stats | BigIntStats | undefined,
        );
      }
      const stat = Reflect.apply(fs.lstatSync, fs, args) as Stats | BigIntStats | undefined;
      return withMatchingMetadata(args[0], stat);
    }) as typeof fs.lstatSync,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      const open = () => {
        const fd = fs.openSync(...args);
        if (args[0] === io.ownership?.file || args[0] === io.matchingMetadata?.file)
          files.set(fd, args[0]);
        return fd;
      };
      const probe = io.ownershipBoundary;
      if (
        probe?.file === args[0] &&
        probe.headerOpen &&
        new Error().stack?.includes("verifyHeader")
      ) {
        io.ownershipBoundary = undefined;
        return probe.headerOpen(open);
      }
      return open();
    }) as typeof fs.openSync,
    closeSync: (fd: number) => {
      files.delete(fd);
      return fs.closeSync(fd);
    },
    fstatSync: ((...args: unknown[]) => {
      const probe = io.ownership;
      const file = files.get(Number(args[0]));
      if (probe && file === probe.file) probe.beforeDescriptor?.();
      return withMatchingMetadata(file, Reflect.apply(fs.fstatSync, fs, args));
    }) as typeof fs.fstatSync,
    readSync: ((...args: unknown[]) => {
      const probe = io.ownership;
      const matches = probe && files.get(Number(args[0])) === probe.file;
      const position = Number(args[4]);
      const requested = Number(args[3]);
      if (matches) probe.beforeRead?.(position, requested);
      const bytesRead: number = Reflect.apply(fs.readSync, fs, args);
      if (matches) {
        const offset = Number(args[2]);
        probe.read(
          position,
          requested,
          bytesRead,
          (args[1] as Buffer).subarray(offset, offset + bytesRead),
        );
      }
      return bytesRead;
    }) as typeof fs.readSync,
  };
});

function withMatchingMetadata<T extends Stats | BigIntStats | undefined>(
  file: unknown,
  stat: T,
): T {
  const match = io.matchingMetadata;
  if (!match || file !== match.file || typeof stat?.size !== "bigint") return stat;
  const previous = match.previous;
  return Object.assign(stat, {
    dev: previous.dev,
    ino: previous.ino,
    birthtimeNs: previous.birthtimeNs,
    ...(stat.size === previous.size && { mtimeNs: previous.mtimeNs, ctimeNs: previous.ctimeNs }),
  });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: (async (...args: Parameters<typeof fs.lstat>) => {
      let sample: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        sample = args[0] === io.appendProbe?.file ? lstatSync(...args) : await fs.lstat(...args);
      } catch (error) {
        const witness = io.witness;
        if (args[0] === witness?.file) witness.path(undefined);
        throw error;
      }
      const witness = io.witness;
      if (args[0] === witness?.file && typeof sample?.size === "bigint")
        witness.path(sample as BigIntStats);
      return withMatchingMetadata(args[0], sample);
    }) as typeof fs.lstat,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const witness = io.witness;
      if (args[0] === witness?.file) witness.opened();
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        const retirement = io.retirement;
        if (retirement && retirement.file === args[0]) retirement.complete();
      };
      const read = handle.read.bind(handle);
      handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const probe = io.appendProbe;
        if (probe && args[0] === probe.file) await probe.release;
        const start = io.witness;
        if (args[0] === start?.file) start.beforeRead?.(position, length);
        const result = await read(buffer, offset, length, position);
        const witness = io.witness;
        if (args[0] === witness?.file)
          witness.read(
            handle,
            position,
            length,
            result.bytesRead,
            buffer.subarray(offset, offset + result.bytesRead),
          );
        return result;
      }) as FileHandle["read"];
      const stat = handle.stat.bind(handle);
      let calls = 0;
      handle.stat = (async (...params: Parameters<FileHandle["stat"]>) => {
        if (args[0] === io.beforePageStat?.file && ++calls === 2) {
          io.beforePageStat?.replace();
          io.beforePageStat = undefined;
        }
        const sample = await stat(...params);
        const witness = io.witness;
        if (args[0] === witness?.file && typeof sample?.size === "bigint")
          witness.descriptor(sample as BigIntStats);
        return withMatchingMetadata(args[0], sample);
      }) as FileHandle["stat"];
      return handle;
    },
  };
});

const directories: string[] = [];
const pagers: SessionPaging[] = [];
afterEach(() => {
  io.beforePageStat = undefined;
  io.appendProbe = undefined;
  io.matchingMetadata = undefined;
  io.retirement = undefined;
  io.witness = undefined;
  io.ownership = undefined;
  for (const paging of pagers.splice(0)) paging.clear();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const nativeId = "00000000-0000-4000-8000-000000000001";
const messageId = "msg_fixture_synthetic";
const text = { type: "text", text: "Synthetic note" };
const tool = { type: "tool_use", id: "toolu_fixture_use", name: "Read", input: {} };
const encode = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const assistant = (uuid: string, block: unknown, index: unknown) => ({
  type: "assistant",
  entrypoint: "sdk-cli",
  sessionId: nativeId,
  uuid,
  apiBlockIndex: index,
  message: { role: "assistant", id: messageId, content: [block] },
});
const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const stream = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null });

function setup(rows: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "agentkib-claude-blocks-"));
  directories.push(dir);
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, encode(...rows));
  const paging = new SessionPaging();
  pagers.push(paging);
  const read = (scope = "fixture", path = file, limit = 20, cursor: string | null = null) =>
    paging.readTranscript(path, cursor, limit, "claude-code", {}, true, scope, undefined, nativeId);
  return { dir, file, paging, read };
}

it.each([false, true])(
  "keeps a terminal report reply before the latest history (visible updates: %s)",
  async (visibleUpdate) => {
    const user = (id: number, content: string) => ({
      type: "user",
      uuid: uuid(id),
      message: { role: "user", content },
    });
    const reply = (id: number, parent: number) => ({
      ...assistant(uuid(id), text, undefined),
      entrypoint: "cli",
      parentUuid: uuid(parent),
    });
    const padding = (kib: number) => ({ type: "api-request", pad: "x".repeat(kib * 1024) });
    const tail = Array.from({ length: 18 }, (_, index) => {
      const id = 10 + 3 * index;
      return [user(id, "Later input"), padding(216), reply(id + 1, id), reply(id + 2, id + 1)];
    }).flat();
    const oldPrompt = {
      ...user(2, "Worker report"),
      origin: { kind: "plugin", name: "agentkib-bridge" },
    };
    const update = {
      ...assistant(
        uuid(3),
        { type: "thinking", thinking: "Visible test summary", signature: "Eg0KC0IJbmFycmF0aW9u" },
        undefined,
      ),
      entrypoint: "cli",
      parentUuid: oldPrompt.uuid,
      thinkingDisplay: "updates",
    };
    // Like the long terminal transcript, the byte window reaches the reply
    // without reaching its opener. The item limit cuts the detail page further.
    const rows = [
      oldPrompt,
      padding(384),
      ...(visibleUpdate ? [update] : []),
      reply(4, visibleUpdate ? 3 : 2),
      ...tail,
    ];
    const { read, file, paging } = setup(rows);
    const history = await read("fixture", file, 50);
    const snapshot = await paging.readTranscript(
      file,
      null,
      100,
      "claude-code",
      {},
      false,
      "fixture",
      undefined,
      nativeId,
    );
    const ids = (events: readonly { id: string }[]) => events.map(({ id }) => id);
    const expected = [
      ...(visibleUpdate ? [`${uuid(3)}:update:0`] : []),
      uuid(4),
      ...tail.flatMap((row) => ("uuid" in row ? [row.uuid] : [])),
    ];
    expect(ids(snapshot.events)).toEqual(expected);
    expect(ids(history.events)).toEqual(expected.slice(-50));
    expect(snapshot.block_source_scope).toEqual(expect.any(String));
    expect(snapshot.block_source_scope).toBe(history.block_source_scope);
    expect(snapshot.events.every(({ block_identity }) => block_identity === undefined)).toBe(true);

    const pagination = createHistoryPagination();
    observeHistorySource(pagination, history);
    recordLatestHistoryPage(pagination, history, 1);
    const merged = mergeNativeCoverage(history.events, {
      items: snapshot.events.map((item) =>
        pagination.rawHistoryIds?.has(item.id) ? { ...item, content: "Short snapshot copy" } : item,
      ),
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
      snapshotBlockSourceScope: snapshot.block_source_scope,
      historyPagination: pagination,
    });
    expect(ids(merged)).toEqual(expected);
    expect(merged.slice(-50)).toEqual(history.events);
    const displayed = groupConversationEvents(merged).flatMap(({ events }) => events);
    expect(ids(displayed).filter((id) => id === uuid(4))).toHaveLength(1);
    expect(ids(displayed).indexOf(uuid(4))).toBeLessThan(ids(displayed).indexOf(uuid(63)));
  },
);

it.each(["different source", "missing proof", "preview"] as const)(
  "does not use overlapping terminal rows to reorder history (%s)",
  async (variant) => {
    const { read } = setup(
      [2, 3].map((id) => ({ ...assistant(uuid(id), text, undefined), entrypoint: "cli" })),
    );
    const history = await read();
    const pagination = createHistoryPagination();
    observeHistorySource(pagination, history);
    recordLatestHistoryPage(pagination, history, 1);
    const scope = {
      "different source": "z".repeat(22),
      "missing proof": undefined,
      preview: history.block_source_scope,
    }[variant];
    const merged = mergeNativeCoverage(history.events, {
      items: history.events.toReversed().map((item) => ({
        ...item,
        ephemeral: variant === "preview",
        content: "Unverified copy",
      })),
      authoritativeTurnIds: [],
      removedTurnIds: [],
      snapshotBlockSourceScope: scope,
      historyPagination: pagination,
    });
    expect(merged).toEqual(history.events);
  },
);

const sdkUser = (id: number) => ({
  type: "user",
  entrypoint: "sdk-cli",
  uuid: uuid(id),
  sessionId: nativeId,
  message: { role: "user", content: "Synthetic input" },
});
function sdkReply(id: number, index?: number) {
  const row = assistant(uuid(id), text, index);
  return {
    ...row,
    parentUuid: uuid(id - 1),
    message: { ...row.message, id: `msg_fixture_${id}` },
  };
}

it("keeps history outside the detail window ordered after a managed assistant publication", async () => {
  const later = Array.from({ length: 16 }, (_, index) => {
    const id = 4 + 3 * index;
    return [sdkUser(id), sdkReply(id + 1), sdkReply(id + 2)];
  }).flat();
  const { read, file } = setup([sdkUser(2), sdkReply(3), ...later, sdkUser(52)]);
  const wide = await read("fixture", file, 100);
  const detail = await read("fixture", file, 50);
  const pagination = createHistoryPagination();
  observeHistorySource(pagination, detail);
  recordLatestHistoryPage(pagination, detail, 1);
  expect(wide.events[0]?.id).toBe(uuid(2));
  expect(detail.events[0]?.id).toBe(uuid(3));
  expect(wide.block_source_scope).toBe(detail.block_source_scope);

  const live = { sessionId: nativeId, status: "running", turnId: uuid(52) };
  const notify = vi.fn();
  const hub = new SessionStreamHub(
    "boot",
    async () => ({
      live,
      items: wide.events,
      completeItems: false,
      blockSourceScope: wide.block_source_scope,
    }),
    notify,
    () => {},
  );
  try {
    await hub.subscribe(nativeId);
    hub.publish(
      nativeId,
      "snapshot",
      claudeAssistantSnapshot(
        [{ index: 0, temporaryId: "", id: uuid(53), text: "New synthetic reply" }],
        [],
        live.turnId,
        {},
        () => undefined,
      ),
      live,
    );
    const snapshot = notify.mock.lastCall?.[0];
    if (snapshot?.type !== "snapshot") throw new Error("expected snapshot");
    const payload = snapshot.payload as {
      items: NativeCoverage["items"];
      blockSourceScope?: string;
    };
    expect(payload.blockSourceScope).toBe(wide.block_source_scope);
    const merged = mergeNativeCoverage(detail.events, {
      items: payload.items,
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
      snapshotBlockSourceScope: payload.blockSourceScope,
      historyPagination: pagination,
    });
    const displayed = groupConversationEvents(merged).flatMap(({ events }) => events);
    expect(displayed.map(({ id }) => id)).toEqual([...wide.events.map(({ id }) => id), uuid(53)]);
  } finally {
    hub.close();
  }
});

it("puts a persisted Claude turn opener before its streamed reply", async () => {
  const { read } = setup([sdkUser(2), sdkReply(3, 0), sdkUser(4), sdkReply(5, 0)]);
  const native = await read();
  const [previousInput, previousReply, opener, liveReply] = native.events;
  const history = { ...native, events: [previousInput, previousReply, opener] };
  const pagination = createHistoryPagination();
  observeHistorySource(pagination, history);
  recordLatestHistoryPage(pagination, history, 1);

  expect(opener).toMatchObject({ id: uuid(4), turn_id: uuid(4), kind: "user-message" });
  expect(liveReply).toMatchObject({
    turn_id: uuid(4),
    block_identity: { scope: native.block_source_scope },
  });
  const coverage: NativeCoverage = {
    items: [previousInput, previousReply, liveReply],
    authoritativeTurnIds: [],
    removedTurnIds: [],
    preserveItemsOutsideCoverage: true,
    snapshotBlockSourceScope: native.block_source_scope,
    historyPagination: pagination,
  };
  const ids = (events: readonly { id: string }[]) => events.map(({ id }) => id);
  const expected = ids(native.events);
  expect(ids(mergeNativeCoverage(history.events, coverage))).toEqual(expected);
  expect(ids(mergeNativeCoverage(native.events, coverage))).toEqual(expected);
  expect(
    ids(mergeNativeCoverage(history.events, { ...coverage, snapshotBlockSourceScope: undefined })),
  ).toEqual(expected);
  expect(
    ids(
      mergeNativeCoverage(history.events, {
        ...coverage,
        items: [previousInput, previousReply, { ...liveReply, block_identity: undefined }],
        snapshotBlockSourceScope: undefined,
      }),
    ),
  ).toEqual([uuid(2), uuid(3), uuid(5), uuid(4)]);
  expect(
    ids(
      mergeNativeCoverage(history.events, {
        ...coverage,
        items: [previousInput, previousReply, { ...liveReply, turn_id: uuid(6) }],
      }),
    ),
  ).toEqual([uuid(2), uuid(3), uuid(5), uuid(4)]);
});

it.each([false, true])(
  "orders a verified turn opener before its first tool (reply received: %s)",
  async (withReply) => {
    const earlier = [sdkUser(2), sdkReply(3, 0), sdkUser(4)];
    const { read } = setup([
      ...earlier,
      assistant(uuid(5), tool, 0),
      ...(withReply ? [sdkReply(6, 1)] : []),
    ]);
    const native = await read();
    const history = { ...native, events: native.events.slice(0, 3) };
    const pagination = createHistoryPagination();
    observeHistorySource(pagination, history);
    recordLatestHistoryPage(pagination, history, 1);
    const [input, reply, , ...newItems] = native.events;
    expect(newItems[0]).toMatchObject({
      id: tool.id,
      kind: "tool-summary",
      turn_id: uuid(4),
      block_identity: { scope: native.block_source_scope },
    });
    const merged = mergeNativeCoverage(history.events, {
      items: [input, reply, ...newItems],
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
      historyPagination: pagination,
    });
    expect(merged.map(({ id }) => id)).toEqual(native.events.map(({ id }) => id));
  },
);

it("uses the original SDK block index and retains the native row order and legacy IDs", async () => {
  const { paging, read } = setup([
    assistant(uuid(2), tool, 2),
    assistant(uuid(3), text, 1),
    assistant(uuid(4), text, undefined),
  ]);
  const { events } = await read();
  expect(events.map(({ id }) => id)).toEqual([tool.id, uuid(3), uuid(4)]);
  expect(events[0]?.block_identity).toMatchObject({ index: 2, kind: "tool-use" });
  expect(events[1]?.block_identity).toMatchObject({ index: 1, kind: "text" });
  expect(events[2]).not.toHaveProperty("block_identity");

  const proof = await paging.claudeBlocks.prove("fixture");
  expect(proof?.scope).toMatch(/^[A-Za-z0-9_-]{22}$/);
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  preview.observe(stream({ type: "content_block_start", index: 2, content_block: tool }), turn);
  const delta = stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } });
  expect(preview.textDelta(delta, turn)).toEqual(events[1]?.block_identity);
  const toolConfirm = assistant(uuid(2), tool, undefined);
  expect(preview.confirm(toolConfirm, turn, 0, "tool-use")).toEqual(events[0]?.block_identity);
  expect(preview.confirm(assistant(uuid(3), text, undefined), turn, 0, "text")).toBeUndefined();
  expect(
    preview.confirm(
      { ...toolConfirm, message: { ...toolConfirm.message, id: "msg_other_response" } },
      turn,
      0,
      "tool-use",
    ),
  ).toBeUndefined();
  expect(preview.textDelta({ ...delta, parent_tool_use_id: tool.id }, turn)).toBeNull();
  expect(preview.textDelta(stream({ type: "content_block_delta", index: 7 }), turn)).toBeNull();
});

it("keeps ordinary appends and continued pages in one scope, and rotates on replacement or a separate fork", async () => {
  const { dir, file, paging, read } = setup([
    assistant(uuid(2), text, 0),
    assistant(uuid(3), text, 1),
  ]);
  const initial = await read("fixture", file, 1);
  const identity = initial.events[0]?.block_identity;
  expect(identity?.scope).toEqual(expect.any(String));
  expect(initial.block_source_scope).toBe(identity?.scope);
  expect(initial.next_cursor).toEqual(expect.any(String));

  const appended = assistant(uuid(4), text, 2);
  appendFileSync(file, encode(appended));
  const continued = await read("fixture", file, 1, initial.next_cursor);
  const afterAppend = await read();
  expect(continued.block_source_scope).toBe(initial.block_source_scope);
  expect(afterAppend.block_source_scope).toBe(initial.block_source_scope);
  expect(continued.events[0]?.block_identity?.scope).toBe(identity?.scope);
  expect(afterAppend.events[1]?.block_identity).toEqual(identity);
  expect(afterAppend.events[2]?.block_identity?.scope).toBe(identity?.scope);
  expect((await paging.claudeBlocks.prove("fixture"))?.scope).toBe(identity?.scope);

  const fork = join(dir, "fork.jsonl");
  writeFileSync(fork, encode(appended));
  const forked = await read("fork", fork);
  expect(forked.block_source_scope).not.toBe(initial.block_source_scope);
  expect(forked.events[0]?.block_identity?.scope).not.toBe(identity?.scope);
  expect(forked.events[0]?.block_identity?.message).not.toBe(identity?.message);

  renameSync(file, join(dir, "original.jsonl"));
  writeFileSync(file, encode(assistant(uuid(3), { ...text, text: "Different generation" }, 1)));
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  const replaced = await read();
  expect(replaced.events[0]?.id).toBe(uuid(3));
  expect(replaced.block_source_scope).toBe(replaced.events[0]?.block_identity?.scope);
  expect(replaced.block_source_scope).not.toBe(initial.block_source_scope);
  expect(replaced.events[0]?.block_identity?.scope).not.toBe(identity?.scope);
  expect(replaced.events[0]?.block_identity?.message).not.toBe(identity?.message);
  const replacedScope = replaced.events[0]?.block_identity?.scope;
  paging.clear();
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  expect((await read()).events[0]?.block_identity?.scope).not.toBe(replacedScope);
});

it("proves the replaced transcript scope without block identity or even a history row", async () => {
  const { dir, file, paging, read } = setup([
    assistant(uuid(2), text, 0),
    assistant(uuid(3), text, 1),
  ]);
  const initial = await read("fixture", file, 1);
  expect(initial.block_source_scope).toBe(initial.events[0]?.block_identity?.scope);
  expect(initial.next_cursor).toEqual(expect.any(String));

  renameSync(file, join(dir, "previous.jsonl"));
  writeFileSync(file, encode(assistant(uuid(3), { ...text, text: "Replaced text" }, undefined)));
  await expect(read("fixture", file, 1, initial.next_cursor)).rejects.toThrow(
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  const current = await read();
  expect(current.events).toMatchObject([{ id: uuid(3), content: "Replaced text" }]);
  expect(current.events[0]).not.toHaveProperty("block_identity");
  expect(current.block_source_scope).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(current.block_source_scope).not.toBe(initial.block_source_scope);
  expect((await paging.claudeBlocks.prove("fixture"))?.scope).toBe(current.block_source_scope);

  renameSync(file, join(dir, "without-index.jsonl"));
  writeFileSync(file, "");
  const empty = await read();
  expect(empty.events).toEqual([]);
  expect(empty.block_source_scope).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(empty.block_source_scope).not.toBe(current.block_source_scope);
  expect(
    await paging.readTranscript(file, null, 1, "claude-code", {}, true, "unverified-source"),
  ).not.toHaveProperty("block_source_scope");
});

it("keeps older and ambiguous source rows readable without taking an API identity", async () => {
  const { read } = setup([
    { ...assistant(uuid(2), text, 1), entrypoint: "cli" },
    { ...assistant(uuid(3), text, 1), sessionId: uuid(99) },
    { ...assistant(uuid(4), text, 1), parentToolUseId: tool.id },
    { ...assistant(uuid(5), text, 1), isSidechain: true },
    assistant(uuid(6), text, -1),
    assistant(uuid(7), text, Number.MAX_SAFE_INTEGER + 1),
    {
      ...assistant(uuid(8), text, 1),
      message: { role: "assistant", id: messageId, model: "<synthetic>", content: [text] },
    },
    {
      ...assistant(uuid(9), text, 1),
      message: { role: "assistant", id: messageId, content: [tool, text] },
    },
  ]);
  const { events } = await read();
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((item) => item.block_identity === undefined)).toBe(true);
});

it("retires an active proof when a known same-length rewrite keeps the inode and message ID", async () => {
  const first = assistant(uuid(2), { ...text, text: "Generation A" }, 1);
  const second = assistant(uuid(2), { ...text, text: "Generation B" }, 1);
  const { file, paging, read } = setup([first]);
  const old = (await read()).events[0]?.block_identity;
  expect(old?.scope).toEqual(expect.any(String));
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  const item = { id: "live:fixture-turn:assistant:1", text: text.text, turnId: turn };
  const delta = stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } });
  expect(preview.textDeltaPayload(delta, item, 0, true).block_identity).toEqual(old);
  const neighbor = assistant(uuid(3), tool, 2);
  const unrelated = { ...neighbor, message: { ...neighbor.message, id: "msg_other_tool" } };
  await preview.observe(unrelated, turn);
  expect(preview.textUpsertPayload(item, true).block_identity).toEqual(old);
  expect(preview.textUpsertPayload(item, false)).not.toHaveProperty("block_identity");
  expect(preview.confirm(first, turn, 0, "text")).toEqual(old);
  expect(Buffer.byteLength(encode(first))).toBe(Buffer.byteLength(encode(second)));
  writeFileSync(file, encode(second));
  utimesSync(file, 0, 1);
  await preview.observe(unrelated, turn);
  expect(preview.textUpsertPayload(item, true).block_identity).toBeNull();
  expect(preview.textDelta(delta, turn)).toBeNull();
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
  const replaced = (await read()).events[0];
  expect(replaced?.id).toBe(uuid(2));
  expect(replaced?.block_identity?.scope).not.toBe(old?.scope);
  expect(preview.textDelta(delta, turn)).toBeNull();
  expect(preview.confirm(first, turn, 0, "text")).toBeUndefined();
});

it.each(["stream", "history"])(
  "withdraws a proved scope when its path disappears before a %s read",
  async (caller) => {
    const { dir, file, paging, read } = setup([assistant(uuid(2), text, 1)]);
    const first = (await read()).events[0]?.block_identity;
    const proof = await paging.claudeBlocks.prove("fixture");
    expect(proof?.isCurrent()).toBe(true);
    const moved = join(dir, "detached.jsonl");
    renameSync(file, moved);
    if (caller === "stream") expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
    else await expect(read()).rejects.toThrow(REMOTE_ERROR_CODES.historyReadMissing);
    expect(proof?.isCurrent()).toBe(false);
    renameSync(moved, file);
    expect((await read()).events[0]?.block_identity?.scope).not.toBe(first?.scope);
    expect(proof?.isCurrent()).toBe(false);
  },
);

it("rejects a same-length replacement between opening and the first page stat", async () => {
  const { file, read } = setup([assistant(uuid(2), { ...text, text: "Generation A" }, 1)]);
  io.beforePageStat = {
    file,
    replace: () => {
      writeFileSync(file, encode(assistant(uuid(2), { ...text, text: "Generation B" }, 1)));
      utimesSync(file, 0, 1);
    },
  };
  await expect(read()).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
  const current = (await read()).events[0];
  expect(current?.content).toBe("Generation B");
  expect(current?.block_identity).toBeDefined();
});

it("retires an observed same-inode truncation that retains the opening record", async () => {
  const first = assistant(uuid(2), { ...text, text: "Surviving first row" }, 0);
  const removed = assistant(uuid(3), { ...text, text: "Truncated row" }, 1);
  const { file, paging, read } = setup([first, removed]);
  const initial = await read("fixture", file, 1);
  const proof = await paging.claudeBlocks.prove("fixture");
  expect(initial.block_source_scope).toBe(proof?.scope);
  const inode = lstatSync(file, { bigint: true }).ino;
  truncateSync(file, Buffer.byteLength(encode(first)));
  expect(lstatSync(file, { bigint: true }).ino).toBe(inode);
  expect(await proof?.revalidate()).toBe(false);
  await expect(read("fixture", file, 1, initial.next_cursor)).rejects.toThrow(
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  const current = await read();
  expect(current.events.map(({ content }) => content)).toEqual(["Surviving first row"]);
  expect(current.block_source_scope).not.toBe(initial.block_source_scope);
  appendFileSync(file, encode(assistant(uuid(4), text, 2)));
  expect((await read()).block_source_scope).toBe(current.block_source_scope);
});

it("keeps history readable when the first record exceeds the source fingerprint budget", async () => {
  const { paging, read } = setup([
    assistant(uuid(2), { ...text, text: "x".repeat(20 * 1024) }, 0),
    assistant(uuid(3), text, 1),
  ]);
  const page = await read("fixture", undefined, 1);
  expect(page.block_source_scope).toEqual(expect.any(String));
  expect(page.events).toMatchObject([{ id: uuid(3), content: text.text }]);
  expect(page.events[0]).not.toHaveProperty("block_identity");
  expect(await paging.claudeBlocks.prove("fixture")).toBeUndefined();
});

it("checks the path after a pending append witness has finished", async () => {
  const row = assistant(uuid(2), text, 1);
  const { dir, file, read } = setup([row]);
  expect((await read()).events[0]?.block_identity).toBeDefined();
  appendFileSync(file, encode(assistant(uuid(3), text, 2)));
  const probe = Promise.withResolvers<void>();
  io.appendProbe = { file, release: probe.promise };
  const opened = await openSessionLog(file);
  try {
    const verified = opened.currentGeneration();
    renameSync(file, join(dir, "detached.jsonl"));
    writeFileSync(file, encode(row));
    probe.resolve();
    expect(await verified).toBeUndefined();
  } finally {
    probe.resolve();
    await opened.close();
  }
});

it.each(["distinct metadata", "matching metadata"])(
  "keeps the generation and older cursor after byte-cache eviction and further appends with %s",
  async (metadata) => {
    const { dir, file, paging, read } = setup([
      assistant(uuid(2), text, 0),
      assistant(uuid(3), text, 1),
    ]);
    const other = join(dir, "warm-cache.jsonl");
    const otherText = "Synthetic nope";
    writeFileSync(
      other,
      encode(assistant(uuid(2), text, 0), assistant(uuid(3), { ...text, text: otherText }, 1)),
    );
    const previous = lstatSync(other, { bigint: true });
    expect(lstatSync(file, { bigint: true }).size).toBe(previous.size);
    expect((await read("warm-cache", other)).events.at(-1)?.content).toBe(otherText);
    if (metadata === "matching metadata") io.matchingMetadata = { file, previous };

    const first = await read("fixture", file, 1);
    expect.soft(first.events[0]?.content).toBe(text.text);
    expect(first.next_cursor).toEqual(expect.any(String));
    const originalIdentity = first.events[0]?.block_identity;
    expect(originalIdentity).toBeDefined();
    const proof = await paging.claudeBlocks.prove("fixture");
    expect(proof?.scope).toBe(originalIdentity?.scope);
    appendFileSync(file, encode(assistant(uuid(4), text, 2)));
    expect((await read()).events[1]?.block_identity).toEqual(originalIdentity);
    for (let index = 0; index < 8; index++) {
      const other = join(dir, `other-${index}.jsonl`);
      writeFileSync(other, encode(assistant(uuid(90 + index), text, 0)));
      await read(`other-${index}`, other);
    }
    expect(proof?.isCurrent()).toBe(true);
    appendFileSync(file, encode(assistant(uuid(5), text, 3)));
    expect(await proof?.revalidate()).toBe(true);
    const reopened = await read();
    expect(reopened.events[1]?.block_identity).toEqual(originalIdentity);
    expect(reopened.events[1]?.content).toBe(text.text);
    const continued = await read("fixture", file, 1, first.next_cursor);
    expect(continued.events[0]).toMatchObject({
      id: uuid(2),
      content: text.text,
      block_identity: { scope: originalIdentity?.scope },
    });
    expect((await read()).events[3]?.block_identity?.scope).toBe(originalIdentity?.scope);
    expect(proof?.isCurrent()).toBe(true);
  },
);

async function retireReader<T>(
  dir: string,
  file: string,
  mode: "idle" | "LRU",
  read: () => Promise<T>,
) {
  const closed = Promise.withResolvers<void>();
  io.retirement = { file, complete: closed.resolve };
  if (mode === "idle") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = await read();
    if (mode === "idle") await vi.advanceTimersByTimeAsync(1_000);
    else {
      for (let index = 0; index < 8; index++) {
        const other = join(dir, `evict-reader-${index}.jsonl`);
        writeFileSync(other, "{}\n");
        await (await openSessionLog(other)).close();
      }
    }
    await closed.promise;
    return result;
  } finally {
    if (mode === "idle") vi.useRealTimers();
    io.retirement = undefined;
  }
}

function replaceWithMatchingMetadata(dir: string, file: string, ...rows: unknown[]) {
  const previous = lstatSync(file, { bigint: true });
  const replacement = join(dir, "replacement.jsonl");
  writeFileSync(replacement, encode(...rows));
  const current = lstatSync(replacement, { bigint: true });
  expect(current.size).toBe(previous.size);
  if (previous.ino && current.ino) expect(current.ino).not.toBe(previous.ino);
  renameSync(replacement, file);
  io.matchingMetadata = { file, previous };
}

it.each([
  { retirement: "idle", changedOpening: false },
  { retirement: "idle", changedOpening: true },
  { retirement: "LRU", changedOpening: true },
] as const)(
  "anchors new cursors on a replacement with matching metadata ($retirement, changed opening=$changedOpening)",
  async ({ retirement, changedOpening }) => {
    const opening = assistant(uuid(2), text, 0);
    const latest = assistant(uuid(3), text, 1);
    const { dir, file, read } = setup([
      opening,
      assistant(uuid(3), { ...text, text: "Synthetic nope" }, 1),
    ]);
    const old = await retireReader(dir, file, retirement, () => read("fixture", file, 1));
    expect(old.events[0]?.content).toBe("Synthetic nope");
    expect(old.next_cursor).toEqual(expect.any(String));
    const newOpening = changedOpening
      ? assistant(uuid(2), { ...text, text: "Synthetic edit" }, 0)
      : opening;
    replaceWithMatchingMetadata(dir, file, newOpening, latest);

    // The first read discovers the changed bytes after selecting the original metadata.
    await expect(read("fixture", file, 1)).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
    const first = await read("fixture", file, 1);
    expect(first.events[0]?.content).toBe(text.text);
    expect(first.next_cursor).toEqual(expect.any(String));
    expect.soft(first.block_source_scope === old.block_source_scope).toBe(!changedOpening);
    appendFileSync(file, encode(assistant(uuid(4), text, 2)));
    const continued = await read("fixture", file, 1, first.next_cursor);
    expect(continued.events[0]).toMatchObject({
      id: uuid(2),
      content: changedOpening ? "Synthetic edit" : text.text,
    });
    expect(continued.block_source_scope).toBe(first.block_source_scope);
    await expect(read("fixture", file, 1, old.next_cursor)).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
  },
);

it("revalidates a live proof from the first record after reopening with matching metadata", async () => {
  const latest = assistant(uuid(3), text, 1);
  const { dir, file, paging, read } = setup([assistant(uuid(2), text, 0), latest]);
  const proof = await retireReader(dir, file, "idle", async () => {
    await read();
    return paging.claudeBlocks.prove("fixture");
  });
  expect(proof?.isCurrent()).toBe(true);
  replaceWithMatchingMetadata(
    dir,
    file,
    assistant(uuid(2), { ...text, text: "Synthetic edit" }, 0),
    latest,
  );
  expect(await proof?.revalidate()).toBe(false);
  expect(proof?.isCurrent()).toBe(false);
});

it
  .skipIf(process.platform === "win32")
  .each(
    (["idle", "LRU"] as const).flatMap((retirement) =>
      (
        [
          "append before",
          "append during",
          "append after",
          "replace opening",
          "replace later row",
          "rewrite opening during append",
          "read changed opening before EOF",
          "read changed opening before EIO",
          "read unchanged opening before EOF",
          "rewrite later without growth",
          "truncate and retain",
          "truncate and restore",
          "truncate and rewrite",
          "append twice at the end",
          "append twice across the inner check",
          "exhaust the growth budget",
          "exhaust the growth budget across the inner check",
          "truncate and restore across the inner check",
          "truncate and restore on the fast path",
          "truncate and restore during descriptor open",
          "truncate after the second delta",
          "move and restore the path",
          "ownership sees an empty file",
          "ownership sees the bound path missing",
          "ownership sees a short header",
          "ownership descriptor alone sees shortening",
          "ownership sees another transcript shorten",
          "ownership filter sees a shorter file",
          "ownership filter sees the path missing",
          "ownership filter sees the same file",
          "ownership header open sees the path missing",
          "ownership header open returns EIO",
          "ownership header open succeeds",
          "old EOF sees a changed first row",
          "old EOF sees a changed second row",
          "old EOF sees only an append",
        ] as const
      ).map((change) => ({ retirement, change })),
    ),
  )(
  "rechecks a live Claude scope on a reopened reader ($retirement, $change)",
  async ({ retirement, change }) => {
    const f = createFakeClaude("agentkib-reopen-scope-");
    directories.push(f.root);
    const project = join(f.config, "projects", "fixture");
    mkdirSync(project, { recursive: true });
    const file = join(project, `${nativeId}.jsonl`);
    const row = (id: number, content = text.text) => ({
      ...assistant(uuid(id), { ...text, text: content }, id - 2),
      cwd: f.workspace,
      timestamp: "2026-10-01T00:00:00.000Z",
    });
    const first = row(2);
    const latest = row(3);
    const original = encode(first, latest);
    const appends = ["Newly appended", "A second append", "A third append"].map((content, index) =>
      encode(row(4 + index, content)),
    );
    const suffix = appends[0]!;
    writeFileSync(file, original);
    const store = new BackendStore(join(f.root, "backend.db"));
    const commands = new Commands();
    const readers = new SessionReaders(store.sessions, commands, f.environment, {
      profiles: () => [],
    });
    const firstDelta = Promise.withResolvers<unknown>();
    const secondDelta = Promise.withResolvers<unknown>();
    const thirdDelta = Promise.withResolvers<unknown>();
    const preview = Promise.withResolvers<unknown>();
    const confirmedTool = Promise.withResolvers<Record<string, unknown>>();
    const confirmedText = Promise.withResolvers<Record<string, unknown>>();
    const waiting = Promise.withResolvers<void>();
    const waitingAgain = Promise.withResolvers<void>();
    let afterSecondDelta: (() => void) | undefined;
    const requestId = "scope-reopen-fixture";
    const retryId = "scope-reopen-fixture-retry";
    const approval = (id: string) => ({
      type: "control_request",
      request_id: id,
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__fixture__continue",
        input: {},
        tool_use_id: "toolu_fixture_approval",
      },
    });
    const delta = (value: string) =>
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: value } });
    const overflow = change.startsWith("exhaust the growth budget");
    const equalLengthChange = change === "rewrite later without growth";
    const openingReadError = change === "read changed opening before EIO";
    const readChangedOpening = openingReadError || change === "read changed opening before EOF";
    const shortOpeningRead = readChangedOpening || change === "read unchanged opening before EOF";
    const descriptorAlone = change === "ownership descriptor alone sees shortening";
    const ownershipShort = change === "ownership sees a short header" || descriptorAlone;
    const ownershipEmpty = change === "ownership sees an empty file";
    const ownershipMissing = change === "ownership sees the bound path missing";
    const unrelatedShort = change === "ownership sees another transcript shorten";
    const eofFirst = change === "old EOF sees a changed first row";
    const eofSecond = change === "old EOF sees a changed second row";
    const eofAppend = change === "old EOF sees only an append";
    const filterBoundary = change.startsWith("ownership filter");
    const openBoundary = change.startsWith("ownership header open");
    const boundary = filterBoundary || openBoundary;
    const boundaryShort = change === "ownership filter sees a shorter file";
    const boundaryMissing = boundary && change.endsWith("path missing");
    const boundaryEio = change === "ownership header open returns EIO";
    const invalidatesIdentity =
      ownershipShort ||
      ownershipEmpty ||
      ownershipMissing ||
      boundaryShort ||
      boundaryMissing ||
      eofFirst;
    const extraSourceProof = invalidatesIdentity || unrelatedShort || eofSecond || eofAppend;
    const checkConfirmations =
      boundary || shortOpeningRead || change === "append before" || extraSourceProof;
    const confirmedTextId = uuid(71);
    const needsRetry = overflow || equalLengthChange;
    const failedAttempt = needsRetry || shortOpeningRead;
    f.setPlan({
      onUser: [
        stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        }),
        delta("First"),
        ...(checkConfirmations
          ? [stream({ type: "content_block_start", index: 2, content_block: tool })]
          : []),
        approval(requestId),
        { __wait: requestId },
        delta(" second"),
        ...(checkConfirmations
          ? [
              assistant(uuid(70), tool, 2),
              assistant(confirmedTextId, { ...text, text: "First second confirmed" }, 1),
            ]
          : []),
        ...(needsRetry ? [approval(retryId), { __wait: retryId }, delta(" third")] : []),
      ],
    });
    const runner = new ClaudeManagedRunnerProcess(
      f.workspace,
      nativeId,
      true,
      0,
      f.environment,
      (snapshot) => {
        if (snapshot.approvals.some(({ requestId: id }) => id === requestId)) waiting.resolve();
        if (snapshot.approvals.some(({ requestId: id }) => id === retryId)) waitingAgain.resolve();
      },
      true,
      (type, payload) => {
        if (type === "item-upsert" && payload.ephemeral === true)
          preview.resolve(payload.block_identity);
        if (type === "item-upsert" && payload.id === tool.id) confirmedTool.resolve(payload);
        if (type === "snapshot" && Array.isArray(payload.items)) {
          const confirmed = payload.items.find((item) => item.id === confirmedTextId);
          if (confirmed) confirmedText.resolve(confirmed);
        }
        if (type !== "text-delta") return;
        if (payload.text === "First") firstDelta.resolve(payload.block_identity);
        if (payload.text === " second") {
          secondDelta.resolve(payload.block_identity);
          afterSecondDelta?.();
        }
        if (payload.text === " third") thirdDelta.resolve(payload.block_identity);
      },
      { blockScope: readers.claudeBlockScope(nativeId, f.workspace) },
    );
    const read = (cursor: string | null = null) =>
      readers.eventsForNative("claude-code", nativeId, f.workspace, cursor, 1);
    try {
      const initial = await retireReader(project, file, retirement, async () => {
        const page = await read();
        const identity = page.events[0]?.block_identity;
        expect(identity).toBeDefined();
        expect(page.next_cursor).toEqual(expect.any(String));
        await runner.send(f.executable, "Synthetic turn", uuid(8), runner.snapshot().revision);
        expect(await firstDelta.promise).toEqual(identity);
        await waiting.promise;
        return page;
      });
      const changed = "Synthetic edit";
      const originalSize = Buffer.byteLength(original);
      const innerCut = change === "truncate and restore across the inner check";
      const fastCut = change === "truncate and restore on the fast path";
      const descriptorCut = change === "truncate and restore during descriptor open";
      const previewCut = change === "truncate after the second delta";
      const finalCut =
        change === "truncate and retain" ||
        change === "truncate and restore" ||
        change === "truncate and rewrite";
      const innerAppend =
        change === "append twice across the inner check" ||
        change === "exhaust the growth budget across the inner check";
      const short = innerCut ? originalSize : Buffer.byteLength(encode(first));
      const moved = join(project, "detached.jsonl");
      let expectedFile = original;
      const append = (tail = suffix) => {
        appendFileSync(file, tail);
        expectedFile += tail;
      };
      if (boundary) {
        const openingLength = Buffer.byteLength(encode(first));
        const originalIno = lstatSync(file, { bigint: true }).ino;
        const outside = join(f.root, "detached-transcript.jsonl");
        let sampledSize: number | undefined;
        let sampledError: unknown;
        let hits = 0;
        const observe = <T>(sample: () => T) => {
          hits++;
          if (boundaryShort) truncateSync(file, openingLength);
          if (boundaryMissing) renameSync(file, outside);
          try {
            if (boundaryEio) throw Object.assign(new Error("observed open EIO"), { code: "EIO" });
            return sample();
          } catch (error) {
            sampledError = error;
            throw error;
          } finally {
            if (boundaryShort) appendFileSync(file, encode(latest));
          }
        };
        io.ownershipBoundary = filterBoundary
          ? {
              file,
              filterStat: (sample) =>
                observe(() => {
                  const stat = sample();
                  sampledSize = Number(stat.size);
                  return stat;
                }),
            }
          : { file, headerOpen: observe };
        try {
          if (boundaryMissing) {
            const reading = read();
            if (filterBoundary) await expect(reading).rejects.toThrow("session-workspace-mismatch");
            else {
              await expect(reading).rejects.toMatchObject({ code: "ENOENT" });
              await expect(reading).rejects.toBe(sampledError);
            }
            expect(sampledError).toMatchObject({ code: "ENOENT" });
            expect(lstatSync(outside, { bigint: true }).ino).toBe(originalIno);
          } else if (boundaryEio) {
            const reading = read();
            await expect(reading).rejects.toMatchObject({ code: "EIO" });
            await expect(reading).rejects.toBe(sampledError);
          } else {
            const observed = await read();
            expect
              .soft(observed.block_source_scope === initial.block_source_scope)
              .toBe(!boundaryShort);
            if (boundaryShort) expect(sampledSize).toBe(openingLength);
            else if (filterBoundary) expect(sampledSize).toBe(originalSize);
          }
        } finally {
          io.ownershipBoundary = undefined;
          if (boundaryMissing && hits) renameSync(outside, file);
        }
        expect(hits).toBe(1);
        expect(lstatSync(file, { bigint: true }).ino).toBe(originalIno);
        expect(readFileSync(file, "utf8")).toBe(original);
        append();
      }
      if (ownershipEmpty) {
        truncateSync(file, 0);
        await expect(read()).rejects.toThrow("session-workspace-mismatch");
        writeFileSync(file, original);
        append();
      }
      if (ownershipMissing) {
        const outside = join(f.root, "outside-transcripts.jsonl");
        renameSync(file, outside);
        try {
          await expect(read()).rejects.toThrow("session-workspace-mismatch");
        } finally {
          renameSync(outside, file);
        }
        append();
      }
      if (unrelatedShort) {
        const otherId = uuid(5);
        const otherFile = join(project, `${otherId}.jsonl`);
        const otherFirst = encode({ ...first, sessionId: otherId });
        writeFileSync(otherFile, otherFirst + encode({ ...latest, sessionId: otherId }));
        expect(
          (await readers.eventsForNative("claude-code", otherId, f.workspace, null, 1))
            .block_source_scope,
        ).toEqual(expect.any(String));
        truncateSync(otherFile, Buffer.byteLength(otherFirst));
        let observedShort = false;
        io.ownership = {
          file: otherFile,
          read: (_position, _length, bytesRead) => {
            observedShort ||= bytesRead === Buffer.byteLength(otherFirst);
          },
        };
        try {
          append();
          const fresh = await read();
          expect(fresh.block_source_scope).toBe(initial.block_source_scope);
          expect(observedShort).toBe(true);
        } finally {
          io.ownership = undefined;
        }
      }
      if (ownershipShort) {
        const header = encode(first);
        if (!descriptorAlone) writeFileSync(file, header);
        const captured: number[] = [];
        let descriptors = 0;
        io.ownership = {
          file,
          beforeDescriptor: () => {
            // The first descriptor is the stable catalog readability check.
            // Shorten only at the separate ownership descriptor, after its path sample.
            if (descriptorAlone && ++descriptors === 2) writeFileSync(file, header);
          },
          read: (position, length, bytesRead) => {
            if (position || length !== 256 * 1024) return;
            captured.push(bytesRead);
            writeFileSync(file, original);
            append();
          },
        };
        try {
          const restored = await read();
          expect.soft(restored.block_source_scope).not.toBe(initial.block_source_scope);
          expect.soft(restored.events[0]?.content).toBe("Newly appended");
          expect(captured).toEqual([Buffer.byteLength(header)]);
        } finally {
          io.ownership = undefined;
        }
      }
      if (eofFirst || eofSecond || eofAppend) {
        append();
        const edited = eofFirst
          ? encode(row(2, changed), latest)
          : eofSecond
            ? encode(first, row(3, changed))
            : original;
        let observed: string | undefined;
        io.witness = {
          file,
          opened: () => {},
          descriptor: () => {},
          path: () => {},
          beforeRead: (position, length) => {
            if (!eofAppend && !position && length === originalSize && observed === undefined)
              writeFileSync(file, edited + suffix);
          },
          read: (_handle, position, length, bytesRead, sample) => {
            if (position || length !== originalSize || observed !== undefined) return;
            expect(bytesRead).toBe(originalSize);
            observed = sample.toString("utf8");
            if (!eofAppend) writeFileSync(file, expectedFile);
            append(appends[1]!);
          },
        };
        try {
          const reread = read(initial.next_cursor);
          if (eofAppend)
            await expect(reread).resolves.toMatchObject({
              block_source_scope: initial.block_source_scope,
              events: [expect.objectContaining({ id: uuid(2), content: text.text })],
            });
          else await expect(reread).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
          expect(observed).toBe(edited);
        } finally {
          io.witness = undefined;
        }
      }
      if (change === "append before") append();
      if (change === "replace opening")
        replaceWithMatchingMetadata(project, file, row(2, changed), latest);
      if (change === "replace later row")
        replaceWithMatchingMetadata(project, file, first, row(3, changed));
      const before = lstatSync(file, { bigint: true });
      const grown = Buffer.byteLength(original + suffix);
      const grownTwice = Buffer.byteLength(original + suffix + appends[1]!);
      let opens = 0;
      const handles = new Set<FileHandle>();
      const reads: number[] = [];
      const shortOpening = encode(readChangedOpening ? row(2, changed) : first);
      const openingSize = Buffer.byteLength(shortOpening);
      const eofReads: Array<{ position: number; length: number; content: string }> = [];
      const samples: Array<number | undefined> = [];
      let middle = 0;
      let cutSample: BigIntStats | undefined;
      let cutWritten = fastCut;
      let seenMissing = false;
      let expectedNew = "Newly appended";
      const truncate = () => {
        truncateSync(file, short);
        cutWritten = true;
      };
      const captureCut = (sample: BigIntStats | undefined) => {
        if (!sample || Number(sample.size) !== short || !cutWritten || cutSample) return;
        cutSample = sample;
        if (change === "truncate and retain") return;
        // Complete the in-place write after the system call captured the short sample.
        if (innerCut) {
          appendFileSync(file, suffix + appends[1]!);
          expectedFile = original + suffix + appends[1]!;
          expectedNew = "A second append";
        } else {
          const restored = change === "truncate and rewrite" ? row(3, changed) : latest;
          appendFileSync(file, encode(restored) + suffix);
          expectedFile = encode(first, restored) + suffix;
          expectedNew = "Newly appended";
        }
      };
      if (fastCut) truncate();
      if (previewCut) afterSecondDelta = truncate;
      io.witness = {
        file,
        opened: () => {
          opens++;
          if (descriptorCut && opens === 1) truncate();
        },
        descriptor: (sample) => {
          if (descriptorCut) captureCut(sample);
        },
        beforeRead: (position, length) => {
          if (shortOpeningRead && position === 0 && length === originalSize && !eofReads.length)
            writeFileSync(file, shortOpening);
          if (openingReadError && eofReads.length === 1 && position === openingSize) {
            eofReads.push({ position, length, content: "" });
            writeFileSync(file, original + suffix);
            expectedFile = original + suffix;
            throw Object.assign(new Error("opening record follow-up read failed"), { code: "EIO" });
          }
        },
        read: (handle, position, length, bytesRead, bytes) => {
          handles.add(handle);
          if (shortOpeningRead) {
            if (!eofReads.length && position === 0 && length === originalSize)
              eofReads.push({ position, length, content: bytes.toString("utf8") });
            else if (eofReads.length === 1 && position === openingSize && bytesRead === 0) {
              eofReads.push({ position, length, content: "" });
              // The real read reached EOF; restore both rows before the next path sample.
              writeFileSync(file, original + suffix);
              expectedFile = original + suffix;
            }
          }
          if (position !== 0 || length < originalSize) return;
          reads.push(bytesRead);
          if (reads.length === 1) {
            if (finalCut) {
              truncate();
              expectedFile = encode(first);
              expectedNew = text.text;
            }
            if (change === "move and restore the path") renameSync(file, moved);
            if (change === "rewrite opening during append")
              writeFileSync(file, encode(row(2, changed), latest) + suffix);
            if (equalLengthChange) writeFileSync(file, encode(first, row(3, changed)));
          }
          const appendCount =
            change === "append twice at the end"
              ? 2
              : change === "exhaust the growth budget"
                ? 3
                : 1;
          const appendThroughRead =
            change.startsWith("append") && change !== "append before" && change !== "append after";
          if ((appendThroughRead || overflow || innerCut) && reads.length <= appendCount)
            append(appends[reads.length - 1]!);
          if (overflow && innerAppend && bytesRead === grownTwice) append(appends[2]!);
        },
        path: (sample) => {
          const size = sample !== undefined ? Number(sample.size) : undefined;
          samples.push(size);
          if (!descriptorCut) captureCut(sample);
          if (size === grown && ++middle === 2 && (innerAppend || innerCut)) {
            if (innerAppend) append(appends[1]!);
            else truncate();
          }
          if (sample === undefined && change === "move and restore the path") {
            seenMissing = true;
            renameSync(moved, file);
          }
        },
      };
      const snapshot = runner.snapshot();
      await runner.approve(requestId, snapshot.turnId, "deny", snapshot.revision);
      const liveIdentity = await secondDelta.promise;
      if (previewCut || checkConfirmations) await preview.promise;
      if (checkConfirmations) {
        const [toolItem, textItem] = await Promise.all([
          confirmedTool.promise,
          confirmedText.promise,
        ]);
        expect(toolItem).toMatchObject({ id: tool.id, kind: "tool-summary" });
        expect(textItem).toMatchObject({ id: confirmedTextId, content: "First second confirmed" });
        if (shortOpeningRead || invalidatesIdentity) {
          expect.soft(toolItem).not.toHaveProperty("block_identity");
          expect.soft(textItem).not.toHaveProperty("block_identity");
        } else {
          expect.soft(toolItem.block_identity).toMatchObject({
            scope: initial.block_source_scope,
            index: 2,
            kind: "tool-use",
          });
          expect.soft(textItem.block_identity).toEqual(initial.events[0]?.block_identity);
        }
      }
      io.witness = undefined;
      if (shortOpeningRead) {
        expect.soft(eofReads).toEqual([
          { position: 0, length: originalSize, content: shortOpening },
          { position: openingSize, length: originalSize - openingSize, content: "" },
        ]);
        expect.soft(samples).toContain(originalSize);
        expect.soft(samples).not.toContain(openingSize);
        expect.soft(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
        expect.soft(readFileSync(file, "utf8")).toBe(original + suffix);
      }

      const truncated = finalCut || fastCut || innerCut || previewCut || descriptorCut;
      if (truncated) {
        expect(cutSample, JSON.stringify({ reads, samples })).toMatchObject({
          ino: before.ino,
          size: BigInt(short),
        });
        expect(readFileSync(file, "utf8")).toBe(expectedFile);
      }
      if (change === "move and restore the path") expect(seenMissing).toBe(true);
      if (change === "append during" || change === "rewrite opening during append")
        expect(reads[0]).toBe(originalSize);
      if (equalLengthChange) {
        expect(reads).toEqual([originalSize]);
        const current = lstatSync(file, { bigint: true });
        expect(current.ino).toBe(before.ino);
        expect(current.size).toBe(before.size);
        expect(current.ctimeNs).not.toBe(before.ctimeNs);
      }
      if (change.startsWith("append twice") || overflow) {
        expect(reads[0]).toBe(originalSize);
        if (innerAppend) expect(samples).toContain(grownTwice);
        if (overflow) {
          expect.soft(reads.length).toBeLessThanOrEqual(3);
          expect.soft(samples).toContain(Buffer.byteLength(original + appends.join("")));
        } else {
          expect.soft(reads.at(-1)).toBe(grownTwice);
        }
        expect(readFileSync(file, "utf8")).toBe(expectedFile);
        expect(handles.size).toBe(1);
        expect(opens).toBe(1);
      }

      if (change === "append after") append();
      if (change === "append twice at the end" || change === "append twice across the inner check")
        expectedNew = "A second append";
      if (overflow) expectedNew = "A third append";
      const rotation =
        change === "replace opening" ||
        change === "rewrite opening during append" ||
        change === "move and restore the path" ||
        readChangedOpening ||
        invalidatesIdentity ||
        truncated;
      const replacedLater = change === "replace later row" || equalLengthChange;
      if (fastCut || innerCut)
        await expect
          .soft(read(initial.next_cursor))
          .rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
      if (replacedLater)
        await expect(read()).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
      const refreshed = await read();
      expect
        .soft(liveIdentity, JSON.stringify({ reads, samples }))
        .toEqual(
          (rotation && !previewCut) || failedAttempt ? null : initial.events[0]?.block_identity,
        );
      expect.soft(refreshed.block_source_scope === initial.block_source_scope).toBe(!rotation);
      if (replacedLater) expect.soft(refreshed.events[0]?.content).toBe(changed);
      if (truncated || shortOpeningRead || ownershipEmpty || ownershipShort || ownershipMissing)
        expect.soft(refreshed.events[0]?.content).toBe(expectedNew);
      if (eofFirst || eofSecond || eofAppend)
        expect.soft(refreshed.events[0]?.content).toBe("A second append");
      if (rotation || replacedLater || eofSecond) {
        await expect
          .soft(read(initial.next_cursor))
          .rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
      } else {
        if (!eofAppend) expect.soft(refreshed.events[0]?.content).toBe(expectedNew);
        await expect.soft(read(initial.next_cursor)).resolves.toMatchObject({
          events: [expect.objectContaining({ id: uuid(2), content: text.text })],
          block_source_scope: initial.block_source_scope,
        });
      }
      if (needsRetry) {
        await waitingAgain.promise;
        const running = runner.snapshot();
        await runner.approve(retryId, running.turnId, "deny", running.revision);
        expect(await thirdDelta.promise).toBeNull();
      }
      expect
        .soft(await preview.promise)
        .toEqual(rotation || failedAttempt ? null : initial.events[0]?.block_identity);
    } finally {
      io.witness = undefined;
      try {
        await runner.shutdown();
      } finally {
        readers.close();
        commands.close();
        store.close();
      }
    }
  },
  15_000,
);

it.each(["events", "claudeEventsForSession"] as const)(
  "keeps indexed ownership observations attached to the original native reference (%s)",
  async (entry) => {
    const f = createFakeClaude("agentkib-indexed-scope-");
    directories.push(f.root);
    const project = join(f.config, "projects", "fixture");
    mkdirSync(project, { recursive: true });
    const nativeRef = "A1234567-8BCD-4000-8000-A123456789BC";
    const file = join(project, `${nativeRef}.jsonl`);
    const row = (id: number) => ({
      ...assistant(uuid(id), text, id - 2),
      sessionId: nativeRef,
      cwd: f.workspace,
      timestamp: "2026-10-01T00:00:00.000Z",
    });
    const original = encode(row(2), row(3));
    writeFileSync(file, original);
    const store = new BackendStore(join(f.root, "backend.db"));
    const commands = new Commands();
    const readers = new SessionReaders(store.sessions, commands, f.environment, {
      profiles: () => [],
    });
    try {
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "fixture",
        f.workspace,
        "Fixture",
        "healthy",
        "2026-10-01T00:00:00.000Z",
      );
      const catalog = await readers.list("claude-code", f.workspace);
      store.sessions.sync("fixture", "claude-code", catalog.sessions);
      const sessionId = store.sessions.id("claude-code", nativeRef);
      const read = (cursor: string | null = null) =>
        entry === "events"
          ? readers.events({ sessionId, cursor, limit: 1 })
          : readers.claudeEventsForSession(sessionId, cursor, 1);
      const initial = await read();
      expect(initial.next_cursor).toEqual(expect.any(String));
      expect(initial.block_source_scope).toEqual(expect.any(String));
      truncateSync(file, 0);
      await expect(read()).rejects.toThrow();
      writeFileSync(file, original + encode(row(4)));
      await expect(read(initial.next_cursor)).rejects.toThrow(
        REMOTE_ERROR_CODES.transcriptCursorStale,
      );
      const replacement = await read();
      expect(replacement.events[0]?.id).toBe(uuid(4));
      expect(replacement.block_source_scope).not.toBe(initial.block_source_scope);
    } finally {
      readers.close();
      commands.close();
      store.close();
    }
  },
);

it("rejects an older cursor when an append follows a change to its original prefix", async () => {
  const opening = assistant(uuid(2), text, 0);
  const latest = assistant(uuid(3), text, 1);
  // The changed row is in the cursor sample but outside both append witnesses.
  const padding = { type: "fixture-padding", text: "x".repeat(2 * 1024) };
  const { file, read } = setup([opening, padding, latest, padding]);
  const changed = assistant(uuid(3), { ...text, text: "Synthetic edit" }, 1);
  expect(encode(changed)).toHaveLength(encode(latest).length);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = await read("fixture", file, 1);
    expect(first.events[0]?.content).toBe(text.text);
    expect(first.next_cursor).toEqual(expect.any(String));
    writeFileSync(file, encode(opening, padding, changed, padding, assistant(uuid(4), text, 2)));
    await expect(read("fixture", file, 1, first.next_cursor)).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { eviction: "reader", appended: false, sourcePressure: false },
  { eviction: "reader after a verified append", appended: true, sourcePressure: false },
  { eviction: "reader and source capacity pressure", appended: false, sourcePressure: true },
  {
    eviction: "reader and source capacity pressure after a verified append",
    appended: true,
    sourcePressure: true,
  },
])(
  "keeps the verified scope and expanded pages after cache eviction: $eviction",
  async ({ appended, sourcePressure }) => {
    const rows = [assistant(uuid(2), text, 0), assistant(uuid(3), text, 1)];
    const { dir, file, paging, read } = setup(rows);
    const original = await read();
    if (appended) {
      rows.push(assistant(uuid(4), text, 2));
      appendFileSync(file, encode(rows.at(-1)!));
    }
    const head = await read("fixture", file, 1);
    expect(head.block_source_scope).toEqual(expect.any(String));
    expect(head.block_source_scope).toBe(original.block_source_scope);
    const earlier = await read("fixture", file, 1, head.next_cursor);
    const pagination = createHistoryPagination();
    const coverage: NativeCoverage = {
      historyPagination: pagination,
      items: [],
      authoritativeTurnIds: [],
      removedTurnIds: [],
    };
    historyBeforeRefresh(coverage, undefined, head, true);
    recordLatestHistoryPage(pagination, head, 1);
    expect(
      applyHistoryPagination(
        pagination,
        beginHistoryPagination(pagination, head.next_cursor!)!,
        earlier,
      ),
    ).toBe(true);
    const displayed = { ...head, events: [...earlier.events, ...head.events] };
    const proof = await paging.claudeBlocks.prove("fixture");
    expect(proof?.scope).toBe(head.block_source_scope);

    // Reader and source caches may retire unpinned entries while this ticket is current.
    for (let index = 0; index < 128; index++) {
      const other = join(dir, `evict-${index}.jsonl`);
      writeFileSync(other, "{}\n");
      if (sourcePressure) {
        await read(`other-${index}`, other);
      } else {
        const reader = await openSessionLog(other);
        await reader.close();
      }
    }
    expect(proof?.isCurrent()).toBe(true);
    expect(await proof?.revalidate()).toBe(true);
    await expect(read("fixture", file, 1, head.next_cursor)).resolves.toMatchObject({
      events: earlier.events,
      block_source_scope: head.block_source_scope,
    });
    const refreshed = await read("fixture", file, 1);
    expect(refreshed.block_source_scope).toBe(head.block_source_scope);
    expect(proof?.isCurrent()).toBe(true);
    expect(historyBeforeRefresh(coverage, displayed, refreshed, true)).toMatchObject({
      changedSource: false,
      previousItems: expect.arrayContaining(earlier.events),
    });

    // Keep the UUID and file length, but replace the inode and the newest reply.
    renameSync(file, join(dir, "original.jsonl"));
    rows[rows.length - 1] = assistant(
      rows.at(-1)!.uuid,
      { ...text, text: "New reply here" },
      rows.length - 1,
    );
    writeFileSync(file, encode(...rows));
    expect(await proof?.revalidate()).toBe(false);
    await expect(read("fixture", file, 1, head.next_cursor)).rejects.toThrow(
      REMOTE_ERROR_CODES.transcriptCursorStale,
    );
    const replaced = await read("fixture", file, 1);
    expect(replaced.events[0]).toMatchObject({ id: head.events[0]?.id, content: "New reply here" });
    expect(replaced.block_source_scope).not.toBe(head.block_source_scope);
    expect(historyBeforeRefresh(coverage, displayed, replaced, true)).toMatchObject({
      changedSource: true,
      previousItems: [],
    });
  },
);

it("keeps the old proof retired when an evicted source without a ticket is read again", async () => {
  const { dir, file, paging, read } = setup([assistant(uuid(2), text, 0)]);
  const head = await read();
  expect(head.next_cursor).toBeNull();
  const proof = await paging.claudeBlocks.prove("fixture");
  expect(proof?.scope).toBe(head.block_source_scope);
  expect(proof?.isCurrent()).toBe(true);

  for (let index = 0; index < 128; index++) {
    const other = join(dir, `evict-source-${index}.jsonl`);
    writeFileSync(other, "{}\n");
    expect((await read(`other-${index}`, other)).next_cursor).toBeNull();
  }
  expect(proof?.isCurrent()).toBe(false);
  const current = await read("fixture", file);
  expect(current.events[0]?.content).toBe(text.text);
  expect(current.block_source_scope).not.toBe(head.block_source_scope);
  expect(await proof?.revalidate()).toBe(false);
  expect((await paging.claudeBlocks.prove("fixture"))?.scope).toBe(current.block_source_scope);
});

it("replaces only the text preview named by a verified singleton block position", async () => {
  const first = assistant(uuid(2), { ...text, text: "Same prefix for block one" }, 1);
  const { paging, read } = setup([first]);
  const canonical = (await read()).events[0]?.block_identity;
  expect(canonical).toBeDefined();
  const preview = new ClaudeStreamBlocks();
  const state = new ClaudeRunnerState(nativeId);
  state.initialized = true;
  const turn = uuid(9);
  state.begin("Synthetic request", turn);
  const message = stream({ type: "message_start", message: { id: messageId, role: "assistant" } });
  await preview.observe(message, turn, () => paging.claudeBlocks.prove("fixture"));
  state.frame(message);
  for (const index of [1, 2]) {
    const block = stream({
      type: "content_block_start",
      index,
      content_block: { ...text, text: "Same prefix" },
    });
    await preview.observe(block, turn);
    state.frame(block);
  }
  const firstPreview = state.textBlocks.get(1)?.id;
  const secondPreview = state.textBlocks.get(2)?.id;
  expect(firstPreview).toEqual(expect.any(String));
  expect(secondPreview).toEqual(expect.any(String));
  await preview.observe(first, turn);
  const identity = preview.confirm(first, turn, 0, "text");
  expect(identity).toEqual(canonical);
  state.frame(first, identity?.index);
  const projected = claudeAssistantSnapshot(
    state.finalizedTextBlocks,
    [],
    turn,
    {},
    () => identity,
  );
  expect(projected.replaceItemIds).toEqual([firstPreview, uuid(2)]);
  expect(state.textBlocks.get(2)?.id).toBe(secondPreview);
});

it("marks a temporary text block without a verified file as unconfirmed", async () => {
  const { paging } = setup([]);
  const preview = new ClaudeStreamBlocks();
  const turn = "fixture-turn";
  await preview.observe(
    stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
    turn,
    () => paging.claudeBlocks.prove("fixture"),
  );
  preview.observe(stream({ type: "content_block_start", index: 1, content_block: text }), turn);
  expect(
    preview.textDelta(
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta" } }),
      turn,
    ),
  ).toBeNull();
});

it.each([
  ...["events", "historyVersion"].flatMap((op) =>
    [
      "stat missing",
      "stat short",
      "open missing",
      "stat same",
      "open same",
      "open EIO",
      "pending short",
      "pending missing",
      "pending same",
    ].map((mode) => ({ op, mode })),
  ),
  ...["descriptor short", "final path short", "opening change", "read EIO", "same"].map((mode) => ({
    op: "handover",
    mode,
  })),
])(
  "keeps the original Claude owner observation ($op, $mode)",
  async ({ op, mode }) => {
    const f = createFakeClaude("agentkib-scope-owner-");
    directories.push(f.root);
    const store = new BackendStore(join(f.root, "backend.db"));
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      "workspace",
      f.workspace,
      "test",
      "healthy",
      new Date().toISOString(),
    );
    const cmds = new Commands();
    vi.spyOn(cmds, "run").mockImplementation(async (_cmd, args) => ({
      success: true,
      bytes: Buffer.from(
        args[0] === "--version"
          ? "2.1.311 (Claude Code)\n"
          : args[0] === "auth"
            ? '{"loggedIn":true}'
            : args[0] === "agents"
              ? "[]\n"
              : "",
      ),
      error: "",
      truncated: false,
      exitCode: 0,
    }));
    const sessions = new SessionReaders(store.sessions, cmds, f.environment, {
      profiles: () => [],
    });
    const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const pauses = new Map(["pause1", "pause2"].map((k) => [k, Promise.withResolvers<void>()]));
    const deltaSeen = Promise.withResolvers<void>();
    const owner = new ClaudeManagedReadOwner(
      store,
      sessions,
      cmds,
      f.root,
      f.environment,
      randomUUID(),
      {
        publish: (_id, type, payload, live) => {
          if (type === "state")
            for (const approval of live?.approvals ?? []) pauses.get(approval.requestId)?.resolve();
          if (type === "text-delta" || type === "item-upsert") calls.push({ type, payload });
          if (type === "text-delta" && payload.text === " second") deltaSeen.resolve();
        },
        alias: () => {},
      },
    );
    const dir = join(f.config, "projects", claudeProjectKey(f.workspace).key);
    mkdirSync(dir, { recursive: true });
    const deviceId = "synthetic-browser";
    const approval = (key: string) => [
      {
        type: "control_request",
        request_id: key,
        request: {
          subtype: "can_use_tool",
          tool_name: "mcp__fixture__continue",
          input: {},
          tool_use_id: "toolu_" + key,
        },
      },
      { __wait: key },
    ];
    const delta = (value: string) =>
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: value } });
    f.setPlan({
      onUser: [
        ...approval("pause1"),
        stream({ type: "message_start", message: { id: messageId, role: "assistant" } }),
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        }),
        delta("First"),
        ...approval("pause2"),
        delta(" second"),
      ],
    });
    try {
      const created = await owner.request({
        operation: "create",
        workspaceId: "workspace",
        deviceId,
        requestId: randomUUID(),
      });
      const id = created.sessionId;
      const nid = created.sourceSessionId;
      const file = join(dir, nid + ".jsonl");
      const turn = randomUUID();
      async function control(operation: string, fields: Record<string, unknown>) {
        const live = await owner.live(id, true);
        const res = await owner.request({
          operation,
          sessionId: id,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: owner.bootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...fields,
        });
        expect(res).toMatchObject({ accepted: true });
      }
      const wait = (key: string) => pauses.get(key)!.promise;
      const eventPage = (cursor: string | null = null) =>
        owner.request({ operation: "events", sessionId: id, cursor, limit: 1 });
      await control("send", { requestId: turn, text: "Owner example" });
      await wait("pause1");
      const user = encode({
        type: "user",
        uuid: turn,
        parentUuid: null,
        sessionId: nid,
        cwd: f.workspace,
        isSidechain: false,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Owner example" },
      });
      const first = encode({
        ...assistant(uuid(3), text, 1),
        sessionId: nid,
        cwd: f.workspace,
        timestamp: new Date().toISOString(),
      });
      writeFileSync(file, user + first);
      const initial = await eventPage();
      expect(initial.next_cursor).toEqual(expect.any(String));
      const old = initial.block_source_scope;
      expect(old).toEqual(expect.any(String));
      const approve = (approvalId: string) =>
        control("approve", { turnId: turn, approvalId, decision: "deny" });
      await approve("pause1");
      await wait("pause2");
      const before = calls.find(
        (v) => v.type === "text-delta" && v.payload.text === "First",
      )?.payload;
      expect(before?.block_identity?.scope).toBe(old);
      await retireReader(dir, file, "LRU", () => eventPage());
      const moved = join(dir, "away");
      const beforeStat = lstatSync(file);
      let observed: string | number | undefined;
      let stack: string[] = [];
      let hits = 0;
      let readResult: string;
      if (op === "handover") {
        const source = user + first;
        const changed = user.replace("Owner example", "Other example") + first;
        expect(Buffer.byteLength(changed)).toBe(beforeStat.size);
        let opened = false;
        let descriptorSamples = 0;
        io.witness = {
          file,
          opened() {
            if (mode !== "descriptor short" || opened) return;
            opened = true;
            truncateSync(file, Buffer.byteLength(user));
          },
          descriptor(stat) {
            if (mode === "final path short" && ++descriptorSamples === 3)
              truncateSync(file, Buffer.byteLength(user));
            if (
              mode !== "descriptor short" ||
              Number(stat.size) !== Buffer.byteLength(user) ||
              hits
            )
              return;
            hits++;
            appendFileSync(file, first);
          },
          beforeRead(position) {
            if (position !== 0) return;
            if (mode === "read EIO") {
              hits++;
              throw Object.assign(new Error("observed EIO"), { code: "EIO" });
            }
            if (mode === "opening change") writeFileSync(file, changed);
          },
          read(_handle, position, _length, bytesRead, bytes) {
            if (position !== 0 || mode.endsWith("short")) return;
            expect(bytesRead).toBe(Buffer.byteLength(source));
            expect(bytes.toString("utf8")).toBe(mode === "opening change" ? changed : source);
            hits++;
            if (mode === "opening change") writeFileSync(file, source);
          },
          path(stat) {
            if (mode !== "final path short" || Number(stat?.size) !== Buffer.byteLength(user))
              return;
            hits++;
            appendFileSync(file, first);
          },
        };
        try {
          const result = await sessions.observeClaudeNativeLookup(nid, f.workspace, () =>
            readVerifiedClaudeTail(file, async (log, stat) => {
              for await (const line of completeClaudeTail(log, Number(stat.size)))
                expect(line).toBeInstanceOf(Buffer);
              return "complete";
            }),
          );
          expect(result).toBe(
            mode === "opening change" || mode === "read EIO" || mode === "final path short"
              ? undefined
              : "complete",
          );
          expect(hits).toBe(1);
        } finally {
          io.witness = undefined;
        }
      } else {
        const candidateMissing = mode === "pending missing";
        const observe = <T extends number | Stats | BigIntStats | undefined>(
          sample: () => T,
        ): T => {
          hits++;
          stack = (new Error().stack ?? "")
            .split("\n")
            .filter(
              (x) =>
                x.includes("claudeFirstEvents") ||
                x.includes("claudeFirstTranscript") ||
                x.includes("historyVersion") ||
                x.includes("ClaudeManagedReadOwner.events") ||
                x.includes("verifyHeader"),
            )
            .map((x) => x.trim().split("(")[0]);
          if (mode.endsWith("missing")) renameSync(file, moved);
          if (mode.endsWith("short")) truncateSync(file, Buffer.byteLength(user));
          try {
            if (mode.endsWith("EIO"))
              throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
            const r = sample();
            observed = typeof r === "number" ? "opened" : r ? Number(r.size) : "absent";
            return r;
          } catch (e) {
            observed = (e as NodeJS.ErrnoException).code;
            throw e;
          } finally {
            if (mode.endsWith("short")) appendFileSync(file, first);
            if (candidateMissing) renameSync(moved, file);
          }
        };
        if (mode.startsWith("pending")) io.ownershipLstat = { file, sample: observe };
        else
          io.ownershipBoundary = {
            file,
            ...(mode.startsWith("stat") ? { filterStat: observe } : { headerOpen: observe }),
          };
        const lines = Error.stackTraceLimit;
        Error.stackTraceLimit = 32;
        try {
          if (op === "historyVersion") {
            const v = await owner.historyVersion(id);
            readResult = v === null ? "unversioned" : "versioned";
          } else {
            const value = await eventPage();
            readResult = value.block_source_scope === old ? "old" : "new";
          }
        } catch (e) {
          const error = e as NodeJS.ErrnoException;
          readResult = error.code ?? error.message;
        } finally {
          Error.stackTraceLimit = lines;
          io.ownershipLstat = undefined;
          io.ownershipBoundary = undefined;
          if (mode.endsWith("missing") && !candidateMissing && hits) renameSync(moved, file);
        }
        expect(hits).toBe(1);
        expect(
          stack.some((line) =>
            line.includes(
              op === "events"
                ? "ClaudeManagedReadOwner.events"
                : "ClaudeManagedReadOwner.historyVersion",
            ),
          ),
        ).toBe(true);
        if (mode.endsWith("missing")) expect(observed).toBe(candidateMissing ? "absent" : "ENOENT");
        if (mode.endsWith("short")) expect(observed).toBe(Buffer.byteLength(user));
        if (mode.endsWith("EIO")) expect(readResult).toBe("EIO");
      }
      expect(lstatSync(file).ino).toBe(beforeStat.ino);
      expect(readFileSync(file, "utf8")).toBe(user + first);
      appendFileSync(
        file,
        encode({
          ...assistant(uuid(4), text, 2),
          sessionId: nid,
          cwd: f.workspace,
          timestamp: new Date().toISOString(),
        }),
      );
      await approve("pause2");
      await deltaSeen.promise;
      const second = calls.find((v) => v.type === "text-delta" && v.payload.text === " second")
        .payload.block_identity;
      const same = (await eventPage()).block_source_scope === old;
      const retry = await eventPage(initial.next_cursor).then(
        (v) => v.events[0]?.content,
        (e) => e.message,
      );
      const bad = mode.endsWith("missing") || mode.endsWith("short") || mode === "opening change";
      expect.soft(same).toBe(!bad);
      if (bad) expect.soft(second).toBeNull();
      else expect.soft(second?.scope).toBe(old);
      expect.soft(retry).toBe(bad ? "TRANSCRIPT_CURSOR_STALE" : "Owner example");
    } finally {
      io.ownershipBoundary = undefined;
      io.ownershipLstat = undefined;
      await owner.shutdown();
      sessions.close();
      cmds.close();
      store.close();
      vi.restoreAllMocks();
    }
  },
  16000,
);

it.each(["short", "missing", "stable", "other source short"] as const)(
  "R8 indexed manual bridge lookup observes only the requested source (%s)",
  async (mode) => {
    const f = createFakeClaude("agentkib-bridge-lookup-scope-");
    directories.push(f.root);
    const project = join(f.config, "projects", "fixture");
    mkdirSync(project, { recursive: true });
    const nativeRef = "A1234567-8BCD-4000-8000-A123456789BC";
    const otherRef = "B1234567-8BCD-4000-8000-A123456789BC";
    const row = (id: number, sessionId = nativeRef) =>
      encode({
        ...assistant(uuid(id), text, id - 2),
        sessionId,
        cwd: f.workspace,
        timestamp: "2026-10-01T00:00:00.000Z",
      });
    const source = join(project, `${nativeRef}.jsonl`);
    const other = join(project, `${otherRef}.jsonl`);
    writeFileSync(source, row(2) + row(3));
    writeFileSync(other, row(5, otherRef) + row(6, otherRef));
    const store = new BackendStore(join(f.root, "backend.db"));
    const commands = new Commands();
    const readers = new SessionReaders(store.sessions, commands, f.environment, {
      profiles: () => [],
    });
    const owner = new ClaudeManagedReadOwner(
      store,
      readers,
      commands,
      f.root,
      f.environment,
      randomUUID(),
      { publish: () => {}, alias: () => {} },
    );
    try {
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "fixture",
        f.workspace,
        "Fixture",
        "healthy",
        "2026-10-01T00:00:00.000Z",
      );
      const catalog = await readers.list("claude-code", f.workspace);
      store.sessions.sync("fixture", "claude-code", catalog.sessions);
      const sessionId = store.sessions.id("claude-code", nativeRef);
      const otherId = store.sessions.id("claude-code", otherRef);
      const read = (id: string, cursor: string | null = null) =>
        readers.events({ sessionId: id, cursor, limit: 1 });
      const initial = await read(sessionId);
      const independent = await read(otherId);
      expect(initial.next_cursor).toEqual(expect.any(String));
      expect(initial.block_source_scope).toEqual(expect.any(String));
      expect(independent.next_cursor).toEqual(expect.any(String));
      expect(independent.block_source_scope).toEqual(expect.any(String));

      const sampleOther = mode === "other source short";
      const file = sampleOther ? other : source;
      const prefix = sampleOther ? row(5, otherRef) : row(2);
      const suffix = sampleOther ? row(6, otherRef) : row(3);
      const before = lstatSync(file);
      const moved = file + ".away";
      let hits = 0;
      let observed: number | string | undefined;
      const short = mode === "short" || sampleOther;
      const missing = mode === "missing";
      io.ownershipBoundary = {
        file,
        filterStat(sample) {
          hits++;
          if (short) truncateSync(file, Buffer.byteLength(prefix));
          if (missing) renameSync(file, moved);
          try {
            const stat = sample();
            observed = Number(stat.size);
            return stat;
          } catch (error) {
            observed = (error as NodeJS.ErrnoException).code;
            throw error;
          } finally {
            if (short) appendFileSync(file, suffix);
            if (missing) renameSync(moved, file);
          }
        },
      };
      try {
        const target = owner.nativeBridgeTarget(sessionId);
        if (missing) await expect(target).rejects.toThrow("session-unavailable");
        else await expect(target).resolves.toMatchObject({ sessionId, nativeId: nativeRef });
      } finally {
        io.ownershipBoundary = undefined;
      }
      expect(hits).toBe(1);
      expect(observed).toBe(
        missing ? "ENOENT" : Buffer.byteLength(short ? prefix : prefix + suffix),
      );
      expect(readFileSync(file, "utf8")).toBe(prefix + suffix);
      expect(lstatSync(file).ino).toBe(before.ino);
      appendFileSync(source, row(4));
      appendFileSync(other, row(7, otherRef));

      const retry = read(sessionId, initial.next_cursor);
      const invalid = mode === "short" || missing;
      if (invalid)
        await expect.soft(retry).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
      else await expect.soft(retry).resolves.toMatchObject({ events: [{ id: uuid(2) }] });
      const refreshed = await read(sessionId);
      if (invalid) expect.soft(refreshed.block_source_scope).not.toBe(initial.block_source_scope);
      else expect.soft(refreshed.block_source_scope).toBe(initial.block_source_scope);
      expect((await read(otherId)).block_source_scope).toBe(independent.block_source_scope);
      await expect(read(otherId, independent.next_cursor)).resolves.toMatchObject({
        events: [{ id: uuid(5) }],
      });
    } finally {
      await owner.shutdown();
      readers.close();
      commands.close();
      store.close();
    }
  },
);

it.each(["earlier", "later"] as const)("R12 same-length replacement %s", async (mode) => {
  const { file, read } = setup([assistant(uuid(2), { ...text, text: "Generation A" }, 1)]);
  // Keep both timestamps above the birth time on filesystems that move it backwards.
  const modified = Math.ceil(Date.now() / 1000) + 30;
  utimesSync(file, modified, modified);
  const first = lstatSync(file, { bigint: true });
  io.beforePageStat = {
    file,
    replace: () => {
      writeFileSync(file, encode(assistant(uuid(2), { ...text, text: "Generation B" }, 1)));
      const nextModified = modified + (mode === "earlier" ? -10 : 10);
      utimesSync(file, nextModified, nextModified);
    },
  };
  await expect(read()).rejects.toThrow("TRANSCRIPT_CURSOR_STALE");
  const second = lstatSync(file, { bigint: true });
  expect(second.ino).toBe(first.ino);
  expect(second.birthtimeNs).toBe(first.birthtimeNs);
  expect(second.size).toBe(first.size);
  expect(second.mtimeNs !== first.mtimeNs || second.ctimeNs !== first.ctimeNs).toBe(true);
  const stable = await read();
  expect(stable.events[0]).toMatchObject({
    content: "Generation B",
    block_identity: expect.any(Object),
  });
});

it.each(["stable", "temporary"] as const)(
  "R13 bound synchronous ownership compares the original page windows (%s)",
  async (mode) => {
    const f = createFakeClaude("agentkib-claude-owner-physical-window-");
    directories.push(f.root);
    const project = join(f.config, "projects", "fixture");
    mkdirSync(project, { recursive: true });
    const nativeRef = "A1234567-8BCD-4000-8000-A123456789BC";
    const file = join(project, `${nativeRef}.jsonl`);
    const row = (id: number, body: string) =>
      encode({
        ...assistant(uuid(id), { ...text, text: body }, id - 2),
        sessionId: nativeRef,
        cwd: f.workspace,
        timestamp: "2026-10-01T00:00:00.000Z",
      });
    const original = row(2, "Opening row") + row(3, "Shared head") + row(4, "Shared tail");
    const changed = original.replace("Shared head", "Edited part");
    const appended = row(5, "Later row");
    const offset = Buffer.byteLength(original.slice(0, original.indexOf("Shared head")));
    writeFileSync(file, original);
    const store = new BackendStore(join(f.root, "backend.db"));
    const commands = new Commands();
    const readers = new SessionReaders(store.sessions, commands, f.environment, {
      profiles: () => [],
    });
    try {
      const read = (cursor: string | null = null) =>
        readers.eventsForNative("claude-code", nativeRef, f.workspace, cursor, 1);
      const initial = await read();
      const alias = await read();
      expect(initial.next_cursor).toEqual(expect.any(String));
      expect(alias.next_cursor).toEqual(expect.any(String));
      expect(alias.next_cursor).not.toBe(initial.next_cursor);
      let openForProof = false;
      let observed: string | undefined;
      io.ownership = {
        file,
        beforeRead(position, requested) {
          if (position !== 0 || requested !== 256 * 1024 || openForProof) return;
          openForProof = true;
          if (mode === "temporary") writeFileSync(file, changed);
        },
        read(position, requested, count, bytes) {
          if (!openForProof || observed !== undefined || position !== 0 || requested !== 256 * 1024)
            return;
          expect(count).toBe(Buffer.byteLength(original));
          observed = bytes.subarray(offset, offset + 11).toString();
          if (mode === "temporary") writeFileSync(file, original);
          appendFileSync(file, appended);
        },
      };
      expect(readers.verifiedClaudeControlTarget(nativeRef, f.workspace)).toBe(file);
      io.ownership = undefined;
      expect(observed).toBe(mode === "temporary" ? "Edited part" : "Shared head");
      expect(readFileSync(file, "utf8")).toBe(original + appended);
      for (const cursor of [initial.next_cursor, alias.next_cursor]) {
        if (mode === "temporary")
          await expect.soft(read(cursor)).rejects.toThrow(REMOTE_ERROR_CODES.transcriptCursorStale);
        else
          await expect(read(cursor)).resolves.toMatchObject({
            events: [{ content: "Shared head" }],
          });
      }
      const refreshed = await read();
      expect(refreshed.events[0]?.content).toBe("Later row");
      expect(refreshed.block_source_scope).toBe(initial.block_source_scope);
    } finally {
      io.ownership = undefined;
      readers.close();
      commands.close();
      store.close();
    }
  },
);
