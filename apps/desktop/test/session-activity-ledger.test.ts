// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  readManagedActivity,
  recordManagedActivity,
} from "../../../packages/backend/src/sessions/activity-ledger";
import { removeManagedActivity } from "../../../packages/backend/src/sessions/activity-storage";

const salt = "synthetic-activity-salt";
const owner = {
  provider: "antigravity",
  sessionId: "worker",
  workspaceId: "workspace",
  generation: "verified-binding",
} as const;
const directories: string[] = [];
function fixture() {
  const data = mkdtempSync(join(tmpdir(), "ak-activity-ledger-"));
  directories.push(data);
  openManagedLedger(data, true)?.close();
  return data;
}
afterEach(() => {
  for (const data of directories.splice(0)) rmSync(data, { recursive: true, force: true });
});
const opened = (atMs: number) => ({
  event: { kind: "opened", turnId: "native-turn" } as const,
  clock: { atMs, precisionMs: 1, source: "observed" } as const,
});

it("reads a legacy ledger without building the activity table and records only current owners", () => {
  const data = fixture();
  expect(readManagedActivity(data, salt, [owner])).toEqual([undefined]);
  expect(recordManagedActivity(data, salt, owner, opened(1000), () => false)).toBe(false);
  const db = openManagedLedger(data)!;
  try {
    expect(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_session_activity_v1'").get(),
    ).toBeUndefined();
  } finally {
    db.close();
  }
  expect(recordManagedActivity(data, salt, owner, opened(2000), () => true)).toBe(true);
  expect(
    readManagedActivity(data, salt, [
      owner,
      { ...owner, generation: "new" },
      { ...owner, workspaceId: "other" },
    ]),
  ).toEqual([2000, undefined, undefined]);
  expect(readManagedActivity(data, "rotated-secret", [owner])).toEqual([undefined]);
});

it("persists the latest timestamp and ignores repeats, late positions and untrusted clocks", () => {
  const data = fixture();
  const commit = (fact: Parameters<typeof recordManagedActivity>[3]) =>
    recordManagedActivity(data, salt, owner, fact, () => true);
  expect(commit({ ...opened(2000), sequence: 2 })).toBe(true);
  expect(commit({ ...opened(3000), sequence: 2 })).toBe(false);
  expect(
    commit({ ...opened(3000), event: { kind: "first-input", turnId: "native-turn" }, sequence: 3 }),
  ).toBe(false);
  expect(
    commit({
      ...opened(1500),
      event: { kind: "steer", turnId: "native-turn", inputId: "new" },
      sequence: 4,
    }),
  ).toBe(false);
  expect(
    commit({ ...opened(4000), event: { kind: "completed", turnId: "native-turn" }, sequence: 3 }),
  ).toBe(false);
  expect(
    commit({
      ...opened(Number.MAX_SAFE_INTEGER),
      event: { kind: "completed", turnId: "native-turn" },
    }),
  ).toBe(false);
  expect(commit({ ...opened(5000), event: { kind: "completed", turnId: "native-turn" } })).toBe(
    true,
  );
  expect(readManagedActivity(data, salt, [owner])).toEqual([5000]);
});

it("clears only the retired generation and ignores an unrecognized table schema", () => {
  const data = fixture();
  const next = { ...owner, generation: "replacement" };
  expect(recordManagedActivity(data, salt, owner, opened(1000), () => true)).toBe(true);
  expect(recordManagedActivity(data, salt, next, opened(2000), () => true)).toBe(true);
  const db = openManagedLedger(data)!;
  try {
    removeManagedActivity(db, data, salt, owner);
    expect(readManagedActivity(data, salt, [owner, next])).toEqual([undefined, 2000]);
    db.exec("ALTER TABLE managed_session_activity_v1 ADD COLUMN unexpected TEXT");
    expect(recordManagedActivity(data, salt, next, opened(3000), () => true)).toBe(false);
    expect(readManagedActivity(data, salt, [next])).toEqual([undefined]);
    expect(db.prepare("SELECT activity_ms FROM managed_session_activity_v1").get()).toMatchObject({
      activity_ms: 2000,
    });
  } finally {
    db.close();
  }
});
