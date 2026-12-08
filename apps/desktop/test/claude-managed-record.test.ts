// @vitest-environment node
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  readClaudeRecord,
  writeClaudeRecord,
  type ClaudeRecord,
} from "../../../packages/backend/src/agents/claude/claude-managed-record";

const io = vi.hoisted(() => ({ writes: 0, syncs: 0, failSync: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    default: fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      fs.renameSync(...args);
      io.writes++;
    },
    fsyncSync: (fd: number) => {
      io.syncs++;
      if (io.syncs === io.failSync) throw new Error("fixture fsync failure");
      fs.fsyncSync(fd);
    },
  };
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true });
  io.writes = io.syncs = io.failSync = 0;
});
function fixture(): { file: string; record: ClaudeRecord } {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "agentkib-record-save-")));
  directories.push(directory);
  return {
    file: path.join(directory, "session.json"),
    record: {
      version: 1,
      id: "session",
      workspaceId: "workspace",
      workspace: directory,
      registeredWorkspace: directory,
      home: directory,
      nativeId: randomUUID(),
      createdAt: "2026-12-01T00:00:00.000Z",
      title: "Synthetic record",
      adopted: true,
      released: false,
      fresh: false,
      fingerprint: null,
      snapshot: { status: "running", revision: 7, streamText: "response" },
      completedRequests: [],
    },
  };
}

it("atomically saves one copy for 100 reads of the same running snapshot", () => {
  const { file, record } = fixture();
  for (let i = 0; i < 100; i++)
    writeClaudeRecord(file, readClaudeRecord(file, record.id) ?? record);
  expect(io.writes).toBe(process.platform === "win32" ? 100 : 1);
  expect(io.syncs).toBe(process.platform === "win32" ? 100 : 2);
});

it("writes only a safe command title for background tasks", () => {
  const { file, record } = fixture();
  const backgroundTasks = [
    { kind: "command", commandTitle: "sleep 30" },
    {
      kind: "command",
      commandTitle: String.raw`curl --header 'Authorization: Bearer fixture-value' --config ../private.conf -o C:\private\result && cat '/private/file with spaces'`,
    },
    { kind: "command", commandTitle: "./private/runner.sh" },
    { kind: "command", commandTitle: "npm run " + "測".repeat(200), extra: true },
    { kind: "command", commandTitle: { unexpected: "fixture-value" } },
    { kind: "command" },
  ];
  record.snapshot.backgroundTasks = backgroundTasks;
  writeClaudeRecord(file, record);
  const persistedTasks = [
    { kind: "command", commandTitle: "sleep …" },
    { kind: "command", commandTitle: "curl …" },
    { kind: "command" },
    { kind: "command", commandTitle: "npm …", extra: true },
    { kind: "command" },
    { kind: "command" },
  ];
  expect(JSON.parse(fs.readFileSync(file, "utf8")).snapshot.backgroundTasks).toEqual(
    persistedTasks,
  );
  expect(readClaudeRecord(file, record.id)?.snapshot.backgroundTasks).toEqual(persistedTasks);
  expect(backgroundTasks[0].commandTitle).toBe("sleep 30");
});

it("normalizes untrusted command titles when reading existing records", () => {
  const { file, record } = fixture();
  const backgroundTasks = [
    { kind: "command", commandTitle: "bash /private/fixture.sh" },
    { kind: "command", commandTitle: 42 },
    { kind: "command", description: "Existing background task" },
    { kind: "subagent", description: "Existing subagent", futureField: true },
  ];
  fs.writeFileSync(file, JSON.stringify({ ...record, snapshot: { backgroundTasks } }));
  expect(readClaudeRecord(file, record.id)?.snapshot.backgroundTasks).toEqual([
    { kind: "command", commandTitle: "bash …" },
    { kind: "command" },
    backgroundTasks[2],
    backgroundTasks[3],
  ]);
});

it("rewrites an externally changed record even if its size and modification time were restored", () => {
  const { file, record } = fixture();
  writeClaudeRecord(file, record);
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...record, title: "External! record" }));
  fs.utimesSync(file, atime, mtime);
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(2);
  expect(readClaudeRecord(file, record.id)).toEqual(record);
});

it("rewrites a deleted record and keeps the normal symlink refusal", () => {
  const { file, record } = fixture();
  writeClaudeRecord(file, record);
  fs.unlinkSync(file);
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(2);
  if (process.platform !== "win32") {
    const outside = file + ".other";
    fs.renameSync(file, outside);
    fs.symlinkSync(outside, file);
    expect(() => writeClaudeRecord(file, record)).toThrow("invalid-Claude-metadata");
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(io.writes).toBe(3);
  }
});

it("rewrites when file or directory permissions changed", () => {
  const { file, record } = fixture();
  writeClaudeRecord(file, record);
  fs.chmodSync(file, 0o644);
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(2);
  fs.chmodSync(path.dirname(file), 0o750);
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(3);
});

it("preserves attribution notifications, rename, handback and completion evidence", () => {
  const { file, record } = fixture();
  const changed = vi.fn();
  writeClaudeRecord(file, record);
  writeClaudeRecord(file, record, changed);
  record.title = "Renamed";
  writeClaudeRecord(file, record);
  record.released = true;
  writeClaudeRecord(file, record, changed);
  record.completedRequests.push(randomUUID());
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(5);
  expect(changed.mock.calls).toEqual([
    [{ sessions: [record.id], nativeIds: [record.nativeId] }],
    [{ sessions: [record.id], nativeIds: [record.nativeId] }],
  ]);
  expect(readClaudeRecord(file, record.id)).toEqual(record);
});

it("rewrites after a file or directory flush failure", () => {
  const { file, record } = fixture();
  writeClaudeRecord(file, record);
  const changed = vi.fn();
  // The attribution write cannot skip. Fail its flush even when the bytes did not change.
  io.failSync = io.syncs + (process.platform === "win32" ? 1 : 2);
  expect(() => writeClaudeRecord(file, record, changed)).toThrow("fixture fsync failure");
  const count = io.writes;
  writeClaudeRecord(file, record);
  expect(io.writes).toBe(count + 1);
});
