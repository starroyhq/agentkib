// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  captureClaudeTranscriptMark,
  claudeTerminalInputHash,
  createClaudeInputReadBudget,
  readClaudeDeliveredInputs,
  readClaudeInputDelivery,
} from "../../../packages/backend/src/agents/claude/claude-input-delivery";
import { MAX_CLAUDE_TAIL_BYTES } from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import { MAX_CLAUDE_MARK_SCAN_BYTES } from "../../../packages/backend/src/agents/claude/claude-transcript-mark";
import * as sessionLogs from "../../../packages/backend/src/session-log-reader";

const MIB = 1024 * 1024;
const largeMark = Math.floor(1.2 * 1024 * MIB) - 3 * MIB;
const delivered = { status: "delivered", coverage: "complete" };
const unknown = { status: "unconfirmed", coverage: "unknown" };

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ak-u118-claude-delivery-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "native.jsonl");
  const nativeId = randomUUID();
  const requestId = randomUUID();
  writeFileSync(file, "");
  const user = {
    type: "user",
    sessionId: nativeId,
    entrypoint: "sdk-cli",
    uuid: requestId,
    message: { role: "user", content: "Synthetic payload" },
  };
  return { file, nativeId, user, request: { requestId, kind: "send" as const } };
}

function sparseEndingAt(file: string, offset: number) {
  const fd = openSync(file, "r+");
  try {
    ftruncateSync(fd, offset);
    writeSync(fd, "\n", offset - 1);
  } finally {
    closeSync(fd);
  }
}

function measureReads(onRead?: (position: number) => void) {
  const reads: Array<{ position: number; length: number }> = [];
  const open = sessionLogs.openSessionLog;
  vi.spyOn(sessionLogs, "openSessionLog").mockImplementation(async (...args) => {
    const log = await open(...args);
    const readCurrent = log.readCurrent.bind(log);
    return {
      ...log,
      readCurrent: async (buffer, offset, length, position) => {
        const result = await readCurrent(buffer, offset, length, position);
        reads.push({ position, length: result.bytesRead });
        onRead?.(position);
        return result;
      },
    };
  });
  return reads;
}

function bytes(reads: readonly { length: number }[]) {
  return reads.reduce((sum, read) => sum + read.length, 0);
}

it("finds a delivered send without scanning the 1.2 GiB transcript prefix", async () => {
  const { file, nativeId, request, user } = fixture();
  sparseEndingAt(file, largeMark);
  const mark = captureClaudeTranscriptMark(file, nativeId);
  appendFileSync(file, JSON.stringify(user) + "\n");
  sparseEndingAt(file, largeMark + 3 * MIB);
  const reads = measureReads();
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(delivered);
  expect(Math.min(...reads.map(({ position }) => position))).toBe(largeMark - 1);
  expect(bytes(reads)).toBeLessThanOrEqual(3 * MIB + 2);
});

it("scans the entire 3 MiB marked range but never treats a miss as not dispatched", async () => {
  const { file, nativeId, request } = fixture();
  sparseEndingAt(file, largeMark);
  const mark = captureClaudeTranscriptMark(file, nativeId);
  appendFileSync(file, `${JSON.stringify({ type: "future", text: "x".repeat(3 * MIB - 28) })}\n`);
  sparseEndingAt(file, largeMark + 3 * MIB);
  const reads = measureReads();
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual({
    status: "unconfirmed",
    coverage: "complete",
  });
  expect(bytes(reads.filter(({ position }) => position >= largeMark))).toBe(3 * MIB);
});

it("yields during a 256 MiB scan and resumes its cursor to find delivery at 280 MiB", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  sparseEndingAt(file, 280 * MIB);
  appendFileSync(file, JSON.stringify(user) + "\n");
  sparseEndingAt(file, 300 * MIB);
  const reads = measureReads();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  try {
    expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual({
      status: "unconfirmed",
      coverage: "partial",
    });
  } finally {
    clearInterval(timer);
  }
  expect(ticks).toBeGreaterThan(0);
  expect(bytes(reads)).toBeLessThanOrEqual(MAX_CLAUDE_MARK_SCAN_BYTES);
  reads.length = 0;
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(delivered);
  expect(Math.min(...reads.map(({ position }) => position))).toBeGreaterThanOrEqual(
    MAX_CLAUDE_MARK_SCAN_BYTES - 2,
  );
  expect(bytes(reads)).toBeLessThan(25 * MIB);
});

it("shares the physical-byte limit across marked receipts and the unmarked tail", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const block = sessionLogs.SESSION_LOG_BLOCK_BYTES;
  appendFileSync(file, `${JSON.stringify({ type: "future", text: "x".repeat(2 * block) })}\n`);
  appendFileSync(file, JSON.stringify(user) + "\n");
  const reads = measureReads();
  const budget = createClaudeInputReadBudget({ maxBytes: block + 1 });
  const partial = { status: "unconfirmed", coverage: "partial" };

  expect(await readClaudeInputDelivery(file, nativeId, request, { mark, budget })).toEqual(partial);
  expect(bytes(reads)).toBe(block);
  expect(await readClaudeDeliveredInputs(file, nativeId, [request], budget)).toBeUndefined();
  expect(bytes(reads)).toBe(block + 1);
  expect(budget.remainingBytes).toBe(0);
  const other = { ...request, requestId: randomUUID() };
  expect(await readClaudeInputDelivery(file, nativeId, other, { mark, budget })).toEqual(partial);
  expect(bytes(reads)).toBe(block + 1);
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(delivered);
});

it("stops at a shared deadline and resumes at the last verified line boundary", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const block = sessionLogs.SESSION_LOG_BLOCK_BYTES;
  const row = { type: "future", text: "" };
  row.text = "x".repeat(block - Buffer.byteLength(JSON.stringify(row)) - 1);
  appendFileSync(file, `${JSON.stringify(row)}\n${JSON.stringify(user)}\n`);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const reads = measureReads((position) => {
    if (position === 0) now = 51;
  });
  const budget = createClaudeInputReadBudget({ timeoutMs: 50 });
  const partial = { status: "unconfirmed", coverage: "partial" };

  expect(await readClaudeInputDelivery(file, nativeId, request, { mark, budget })).toEqual(partial);
  expect(bytes(reads)).toBe(block);
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark, budget })).toEqual(partial);
  expect(bytes(reads)).toBe(block);
  reads.length = 0;
  const fresh = createClaudeInputReadBudget({ timeoutMs: 50 });
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark, budget: fresh })).toEqual(
    delivered,
  );
  expect(Math.min(...reads.map(({ position }) => position))).toBe(block);
});

it("leaves an oversized 40 MiB candidate row unconfirmed", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  appendFileSync(file, JSON.stringify(user).slice(0, -1) + ',"oversized":"');
  const fd = openSync(file, "r+");
  try {
    ftruncateSync(fd, 40 * MIB - 3);
    writeSync(fd, '"}\n', 40 * MIB - 3);
  } finally {
    closeSync(fd);
  }
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(unknown);
});

it("on file replacement tries only the bounded ID fallback and keeps an absent input unknown", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const replacement = `${file}.new`;
  writeFileSync(replacement, JSON.stringify({ type: "future" }) + "\n");
  renameSync(replacement, file);
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(unknown);
  appendFileSync(file, JSON.stringify(user) + "\n");
  expect(await readClaudeInputDelivery(file, nativeId, request, { mark })).toEqual(delivered);
});

it("matches a marked steer attachment whose source UUID spans two read blocks", async () => {
  const { file, nativeId, request } = fixture();
  appendFileSync(file, JSON.stringify({ type: "existing" }) + "\n");
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const queued = {
    padding: "",
    type: "attachment",
    sessionId: nativeId,
    entrypoint: "sdk-cli",
    uuid: randomUUID(),
    attachment: { type: "queued_command", commandMode: "prompt", source_uuid: request.requestId },
  };
  queued.padding = "x".repeat(
    sessionLogs.SESSION_LOG_BLOCK_BYTES - JSON.stringify(queued).indexOf(request.requestId) - 16,
  );
  appendFileSync(file, JSON.stringify(queued) + "\n");
  expect(
    await readClaudeInputDelivery(file, nativeId, { ...request, kind: "steer" }, { mark }),
  ).toEqual(delivered);
});

it("uses the old terminal plugin's exact text hash only for a complete user row after its mark", async () => {
  const { file, nativeId, request, user } = fixture();
  const terminal = { inputHash: claudeTerminalInputHash(user.message.content) };
  const nativeUser = { ...user, uuid: randomUUID(), entrypoint: "cli" };
  const line = JSON.stringify(nativeUser) + "\n";
  writeFileSync(file, line);
  const mark = captureClaudeTranscriptMark(file, nativeId);
  appendFileSync(file, JSON.stringify({ ...nativeUser, isSidechain: true }) + "\n");
  expect(
    await readClaudeInputDelivery(file, nativeId, { ...request, terminal }, { mark }),
  ).toMatchObject({ status: "unconfirmed" });
  appendFileSync(file, line);
  expect(await readClaudeInputDelivery(file, nativeId, { ...request, terminal }, { mark })).toEqual(
    delivered,
  );
  expect(await readClaudeInputDelivery(file, nativeId, { ...request, terminal })).toEqual(unknown);
});

it("uses a new terminal plugin's exact native message ID, including an in-turn bridge note", async () => {
  const { file, nativeId, request } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const messageId = randomUUID();
  const input = { ...request, kind: "steer" as const, terminal: { messageId } };
  expect(await readClaudeInputDelivery(file, nativeId, input, { mark })).toMatchObject({
    status: "unconfirmed",
  });
  appendFileSync(
    file,
    JSON.stringify({
      type: "attachment",
      sessionId: nativeId,
      entrypoint: "cli",
      uuid: messageId,
      attachment: { type: "plugin_note", plugin: "agentkib-bridge", content: ["Synthetic steer"] },
    }) + "\n",
  );
  expect(await readClaudeInputDelivery(file, nativeId, input, { mark })).toEqual(delivered);
});

it("recognizes a legacy metadata user row only as this bridge's steer input", async () => {
  const { file, nativeId, request, user } = fixture();
  const mark = captureClaudeTranscriptMark(file, nativeId);
  const metadata = {
    ...user,
    entrypoint: "cli",
    isMeta: true,
    origin: { kind: "plugin", name: "other-plugin" },
  };
  const exact = { ...request, kind: "steer" as const, terminal: { messageId: user.uuid } };
  const hashed = {
    ...exact,
    terminal: { inputHash: claudeTerminalInputHash(user.message.content) },
  };
  appendFileSync(file, JSON.stringify(metadata) + "\n");
  expect(await readClaudeInputDelivery(file, nativeId, exact, { mark })).toMatchObject({
    status: "unconfirmed",
  });
  expect(await readClaudeInputDelivery(file, nativeId, hashed, { mark })).toMatchObject({
    status: "unconfirmed",
  });
  appendFileSync(
    file,
    JSON.stringify({ ...metadata, origin: { kind: "plugin", name: "agentkib-bridge" } }) + "\n",
  );
  expect(await readClaudeInputDelivery(file, nativeId, exact, { mark })).toEqual(delivered);
  expect(await readClaudeInputDelivery(file, nativeId, hashed, { mark })).toEqual(delivered);
  expect(
    await readClaudeInputDelivery(file, nativeId, { ...exact, kind: "send" }, { mark }),
  ).toMatchObject({ status: "unconfirmed" });
});

it("limits an old unmarked receipt to the 4 MiB verified tail of a 1 GiB transcript", async () => {
  const { file, nativeId, request, user } = fixture();
  writeFileSync(file, JSON.stringify(user) + "\n");
  sparseEndingAt(file, 1024 * MIB);
  const reads = measureReads();
  expect(await readClaudeInputDelivery(file, nativeId, request)).toEqual(unknown);
  expect(bytes(reads)).toBe(MAX_CLAUDE_TAIL_BYTES);
});
