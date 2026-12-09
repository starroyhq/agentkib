// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import * as syncFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  manualClaudeQuitIdentity,
  quitEvidence,
} from "../../../packages/backend/src/agents/claude/claude-quit-evidence";
import {
  checkClaudeQuitTranscript,
  checkClaudeQuitTranscriptVersion,
  observeClaudeQuitStop,
  observeClaudeQuitTurn,
  parseClaudeQuitTranscriptProof,
} from "../../../packages/backend/src/agents/claude/claude-quit-transcript";
import { captureClaudeTranscriptMark } from "../../../packages/backend/src/agents/claude/claude-transcript-mark";
import * as sessionLogs from "../../../packages/backend/src/session-log-reader";

const MiB = 1024 * 1024;

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof syncFs>();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ak-claude-quit-proof-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "native.jsonl");
  const nativeId = randomUUID();
  const turnId = randomUUID();
  writeFileSync(file, "");
  const row = (fields: Record<string, unknown>) =>
    JSON.stringify({ sessionId: nativeId, ...fields }) + "\n";
  const input = (uuid: string) =>
    row({
      type: "user",
      uuid,
      entrypoint: "sdk-cli",
      message: { role: "user", content: "Synthetic input" },
    });
  const mark = () => captureClaudeTranscriptMark(file, nativeId);
  const observe = (evidence: unknown) => observeClaudeQuitTurn(file, nativeId, turnId, evidence);
  const openTurn = async () => {
    const evidence = mark();
    appendFileSync(file, input(turnId));
    const observation = await observe(evidence);
    expect(observation?.state).toBe("open");
    return observation!;
  };
  return { file, nativeId, turnId, row, input, mark, observe, openTurn };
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

function measureReads() {
  const reads: Array<{ position: number; length: number }> = [];
  const open = sessionLogs.openSessionLog;
  vi.spyOn(sessionLogs, "openSessionLog").mockImplementation(async (...args) => {
    const log = await open(...args);
    return {
      ...log,
      readCurrent: async (buffer, offset, length, position) => {
        const result = await log.readCurrent(buffer, offset, length, position);
        reads.push({ position, length: result.bytesRead });
        return result;
      },
    };
  });
  return reads;
}

it("retains prior quit journals without treating a damaged new proof as an old one", () => {
  const identity = {
    turnId: randomUUID(),
    nativeId: randomUUID(),
    workspaceId: "workspace",
    createdAt: "2026-11-30T00:00:00.000Z",
  };
  const previous = {
    ...identity,
    fingerprint: "a".repeat(64),
    settingsKey: "{}",
    resumeQueue: true,
    launch: { model: "fixture", permissionMode: "acceptEdits" },
  };
  expect(quitEvidence(previous)).toEqual(previous);
  expect(quitEvidence({ ...previous, transcript: {} })).toBeUndefined();
  expect(quitEvidence({ ...previous, manualOnly: true })).toBeUndefined();
  expect(manualClaudeQuitIdentity({ ...identity, manualOnly: true })).toEqual(identity);
});

it("proves an open turn beyond the 4 MiB tail without reading the 1152 MiB prefix", async () => {
  const f = fixture();
  const prefix = 1152 * MiB;
  writeFileSync(f.file, f.input(randomUUID()));
  sparseEndingAt(f.file, prefix);
  const evidence = f.mark();
  const suffix =
    f.input(f.turnId) +
    f.row({ type: "assistant", message: { content: "x".repeat(16 * 1024) } }).repeat(320);
  appendFileSync(f.file, suffix);

  const reads = measureReads();
  const observation = await f.observe(evidence);
  expect(observation).toMatchObject({
    state: "open",
    proof: { offset: prefix + Buffer.byteLength(suffix) },
  });
  expect(Math.min(...reads.map(({ position }) => position))).toBe(prefix - 1);
  expect(Math.max(...reads.map(({ length }) => length))).toBeLessThanOrEqual(
    sessionLogs.SESSION_LOG_BLOCK_BYTES,
  );
  expect(reads.reduce((sum, { length }) => sum + length, 0)).toBeLessThan(6 * MiB);
  reads.length = 0;
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, observation!)).toEqual(
    observation,
  );
  expect(reads.reduce((sum, { length }) => sum + length, 0)).toBe(
    sessionLogs.SESSION_LOG_BLOCK_BYTES,
  );
  const dispatchReads = vi.mocked(syncFs.readSync).mockClear();
  expect(checkClaudeQuitTranscriptVersion(f.file, observation!.proof)).toBeUndefined();
  expect(dispatchReads).toHaveBeenCalledWith(
    expect.any(Number),
    expect.any(Buffer),
    0,
    sessionLogs.SESSION_LOG_BLOCK_BYTES,
    observation!.proof.offset - sessionLogs.SESSION_LOG_BLOCK_BYTES,
  );
  expect(dispatchReads.mock.results.reduce((sum, result) => sum + Number(result.value), 0)).toBe(
    sessionLogs.SESSION_LOG_BLOCK_BYTES,
  );
});

it("anchors a flushed append at the old offset and verifies the new checkpoint", async () => {
  const f = fixture();
  const before = await f.openTurn();
  expect(parseClaudeQuitTranscriptProof(JSON.parse(JSON.stringify(before.proof)))).toEqual(
    before.proof,
  );
  expect(await checkClaudeQuitTranscript(f.file, before.proof)).toBeUndefined();
  expect(checkClaudeQuitTranscriptVersion(f.file, before.proof)).toBeUndefined();
  const append = f.row({ type: "assistant", message: { content: "Progress during stop" } });
  appendFileSync(f.file, append);

  const stopped = await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before);
  expect(stopped).toMatchObject({
    state: "open",
    proof: { offset: before.proof.offset + Buffer.byteLength(append) },
  });
  expect(await checkClaudeQuitTranscript(f.file, before.proof)).toBe("transcript-size");
  expect(checkClaudeQuitTranscriptVersion(f.file, before.proof)).toBe("transcript-size");
  expect(await checkClaudeQuitTranscript(f.file, stopped!.proof)).toBeUndefined();
  expect(checkClaudeQuitTranscriptVersion(f.file, stopped!.proof)).toBeUndefined();
});

it.each(["terminal record", "superseding input"])("sees a %s written during stop", async (kind) => {
  const f = fixture();
  const before = await f.openTurn();
  appendFileSync(
    f.file,
    kind === "terminal record"
      ? f.row({ type: "system", subtype: "turn_duration" })
      : f.input(randomUUID()),
  );
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before)).toMatchObject({
    state: "finished",
  });
});

it("does not close the live turn using another request's late terminal record", async () => {
  const f = fixture();
  const before = await f.openTurn();
  appendFileSync(
    f.file,
    f.row({ type: "system", subtype: "turn_duration", turn_id: randomUUID() }),
  );
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before)).toMatchObject({
    state: "open",
  });
});

it("only an explicit matching terminal closes a previously unproven turn", async () => {
  const f = fixture();
  const before = await f.observe(undefined);
  expect(before).toMatchObject({ state: "unknown" });
  const observeStop = () => observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before!);
  appendFileSync(
    f.file,
    f.input(f.turnId) + f.row({ type: "system", subtype: "turn_duration", turn_id: randomUUID() }),
  );
  expect(await observeStop()).toMatchObject({ state: "unknown" });
  appendFileSync(f.file, f.row({ type: "system", subtype: "turn_duration" }));
  expect(await observeStop()).toMatchObject({ state: "unknown" });
  appendFileSync(f.file, f.row({ type: "system", subtype: "turn_duration", turn_id: f.turnId }));
  expect(await observeStop()).toMatchObject({ state: "finished" });
});

it.each(["replacement", "in-place rewrite"])(
  "rejects a same-length %s at the old offset",
  async (kind) => {
    const f = fixture();
    const before = await f.openTurn();
    const original = readFileSync(f.file, "utf8");
    if (kind === "replacement") renameSync(f.file, f.file + ".previous");
    writeFileSync(
      f.file,
      kind === "replacement" ? original : original.replace("Synthetic", "Different"),
    );

    expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before)).toBeUndefined();
    const match =
      kind === "replacement"
        ? /^(transcript-identity)$/
        : /^(transcript-timestamps|transcript-tail)$/;
    expect(await checkClaudeQuitTranscript(f.file, before.proof)).toMatch(match);
    expect(checkClaudeQuitTranscriptVersion(f.file, before.proof)).toMatch(match);
  },
);

it("retains only an unknown checkpoint for an admission mark from an old file", async () => {
  const f = fixture();
  const old = f.mark();
  renameSync(f.file, f.file + ".previous");
  writeFileSync(f.file, f.input(f.turnId));
  const observation = await f.observe(old);
  expect(observation?.state).toBe("unknown");
  expect(await checkClaudeQuitTranscript(f.file, observation!.proof)).toBeUndefined();
});

it("rejects a changed tail at dispatch even when the file version fields match", async () => {
  const f = fixture();
  const before = await f.openTurn();
  const rewritten = readFileSync(f.file, "utf8").replace("Synthetic", "Different");
  writeFileSync(f.file, rewritten);
  const file = lstatSync(f.file, { bigint: true });
  // Simulate a filesystem reporting identical timestamps for the in-place write.
  const proof = {
    ...before.proof,
    mtimeNs: String(file.mtimeNs),
    ctimeNs: String(file.ctimeNs),
  };
  expect(await checkClaudeQuitTranscript(f.file, proof)).toBe("transcript-tail");
  expect(checkClaudeQuitTranscriptVersion(f.file, proof)).toBe("transcript-tail");
});

it("distinguishes a timestamp mismatch with identical file identity, size and tail", async () => {
  const f = fixture();
  const { proof } = await f.openTurn();
  const staleTimestamp = { ...proof, mtimeNs: String(BigInt(proof.mtimeNs) - 1n) };
  expect(await checkClaudeQuitTranscript(f.file, staleTimestamp)).toBe("transcript-timestamps");
  expect(checkClaudeQuitTranscriptVersion(f.file, staleTimestamp)).toBe("transcript-timestamps");
});

it("reports an unavailable transcript when the verified file disappears", async () => {
  const f = fixture();
  const { proof } = await f.openTurn();
  renameSync(f.file, f.file + ".moved");
  expect(await checkClaudeQuitTranscript(f.file, proof)).toBe("transcript-read");
  expect(checkClaudeQuitTranscriptVersion(f.file, proof)).toBe("transcript-read");
});

it("checks the old-offset digest even when the transcript grew on the same inode", async () => {
  const f = fixture();
  const before = await f.openTurn();
  const rewritten = readFileSync(f.file, "utf8").replace("Synthetic", "Different");
  writeFileSync(f.file, rewritten + f.row({ type: "assistant", message: { content: "Progress" } }));
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before)).toBeUndefined();
});

it("finds a terminal inserted before the tail anchor when the same file also grew", async () => {
  const f = fixture();
  const oldInput = f.input(randomUUID());
  writeFileSync(f.file, oldInput);
  const mark = f.mark();
  const opener = f.input(f.turnId);
  const terminal = f.row({ type: "system", subtype: "turn_duration", turn_id: f.turnId });
  const previousRow =
    f
      .row({ type: "assistant" })
      .trimEnd()
      .padEnd(terminal.length - 1) + "\n";
  appendFileSync(
    f.file,
    opener +
      previousRow +
      f.row({ type: "assistant", message: { content: "x".repeat(128 * 1024) } }),
  );
  const before = await f.observe(mark);
  expect(before).toMatchObject({ state: "open" });

  const handle = openSync(f.file, "r+");
  try {
    writeSync(handle, terminal, Buffer.byteLength(oldInput + opener));
  } finally {
    closeSync(handle);
  }
  appendFileSync(f.file, f.row({ type: "assistant", message: { content: "Trailing progress" } }));
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before!)).toMatchObject({
    state: "finished",
  });
});

it("keeps the opener across identified steering and still detects other prompts or terminals", async () => {
  const f = fixture();
  const mark = f.mark();
  const steeringId = randomUUID();
  appendFileSync(f.file, f.input(f.turnId) + f.input(steeringId));
  expect(await f.observe(mark)).toMatchObject({ state: "finished" });
  const before = await observeClaudeQuitTurn(f.file, f.nativeId, f.turnId, mark, [steeringId]);
  expect(before).toMatchObject({ state: "open" });

  appendFileSync(f.file, f.row({ type: "assistant", message: { content: "Trailing progress" } }));
  const stopped = await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before!);
  expect(stopped).toMatchObject({ state: "open" });
  const afterProgress = readFileSync(f.file);
  appendFileSync(f.file, f.input(randomUUID()));
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before!)).toMatchObject({
    state: "finished",
  });
  writeFileSync(f.file, afterProgress);
  appendFileSync(f.file, f.row({ type: "system", subtype: "turn_duration" }));
  expect(await observeClaudeQuitStop(f.file, f.nativeId, f.turnId, before!)).toMatchObject({
    state: "finished",
  });
});

it("does not accept a prompt that began before the mark or an ambiguous partial suffix", async () => {
  const f = fixture();
  const input = f.input(f.turnId);
  writeFileSync(f.file, input.slice(0, 16));
  const midRow = f.mark();
  appendFileSync(f.file, input.slice(16));
  expect(await f.observe(midRow)).toMatchObject({ state: "unknown" });

  const before = f.mark();
  appendFileSync(f.file, input + '{"type":');
  expect(await f.observe(before)).toMatchObject({ state: "unknown" });
});

it("accepts the zero-offset admission mark of a newly created transcript", async () => {
  const f = fixture();
  const mark = captureClaudeTranscriptMark(undefined, f.nativeId);
  writeFileSync(f.file, f.input(f.turnId));
  expect(await f.observe(mark)).toMatchObject({ state: "open" });
});

it.each([
  [16 * MiB, "open"],
  [16 * MiB + 1, "unknown"],
] as const)("bounds an image tool-result line of %i bytes", async (size, state) => {
  const f = fixture();
  const mark = f.mark();
  const imageResult = (data: string) =>
    f.row({
      type: "user",
      uuid: randomUUID(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "synthetic-tool",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
          },
        ],
      },
    });
  const result = imageResult("A".repeat(size - Buffer.byteLength(imageResult("")) + 1));
  expect(Buffer.byteLength(result) - 1).toBe(size);
  appendFileSync(f.file, f.input(f.turnId) + result);
  expect(await f.observe(mark)).toMatchObject({ state });
});

it("still captures a bounded checkpoint when the marked suffix exceeds the read budget", async () => {
  const f = fixture();
  const before = f.mark();
  sparseEndingAt(f.file, 65 * MiB);
  const reads = measureReads();
  expect(await f.observe(before)).toMatchObject({ state: "unknown", proof: { offset: 65 * MiB } });
  expect(reads.reduce((sum, { length }) => sum + length, 0)).toBe(
    sessionLogs.SESSION_LOG_BLOCK_BYTES,
  );
});

it("expires a slow open without starting a second physical read", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const mark = f.mark();
  appendFileSync(f.file, f.input(f.turnId));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const open = sessionLogs.openSessionLog;
  const opening = vi
    .spyOn(sessionLogs, "openSessionLog")
    .mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      const log = await open(...args);
      return {
        ...log,
        close: async () => {
          await log.close();
          closed.resolve();
        },
      };
    });
  const pending = f.observe(mark);
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toBeUndefined();
    expect(await f.observe(mark)).toBeUndefined();
    expect(opening).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await closed.promise;
  }
});
