// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  openQueueReadWorld,
  queueReadFactsChanged,
} from "../../../packages/backend/src/sessions/queue-read-world";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const done of cleanup.splice(0).reverse()) done();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-queue-read-world-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = openQueueReadWorld(dataDir);
  cleanup.push(() => world.close());
  return { dataDir, world };
}

it("permanently revokes a read across a committed change and return", () => {
  const { dataDir, world } = fixture();
  let archived = false;
  const first = world.read("session");
  first.observe("index", () => archived);
  expect(first.current()).toBe(true);
  archived = true;
  queueReadFactsChanged(dataDir, "index", ["session"]);
  archived = false;
  queueReadFactsChanged(dataDir, "index", ["session"]);
  expect(first.current()).toBe(false);
  const second = world.read("session");
  second.observe("index", () => archived);
  expect(second.current()).toBe(true);
  first.close();
  second.close();
});

it("keeps same-content commits, unrelated keys and independent facts current", () => {
  const { dataDir, world } = fixture();
  const read = world.read("session");
  const projection = vi.fn(() => "unchanged");
  read.observe("ledger", projection);
  queueReadFactsChanged(dataDir, "ledger", ["neighbor"]);
  queueReadFactsChanged(dataDir, "queue");
  expect(projection).toHaveBeenCalledOnce();
  queueReadFactsChanged(dataDir, "ledger", ["session"]);
  expect(read.current()).toBe(true);
  read.close();
  queueReadFactsChanged(dataDir, "ledger", ["session"]);
  expect(projection).toHaveBeenCalledTimes(3);
});

it("observes an absent record before a later dependency can be added", () => {
  const { dataDir, world } = fixture();
  let present = false;
  const read = world.read("session");
  read.observe("ledger", () => present);
  present = true;
  queueReadFactsChanged(dataDir, "ledger");
  expect(() => read.observe("queue", () => "new candidate")).toThrow("session-unavailable");
  expect(read.current()).toBe(false);
});

it("discards unknown projections and never reuses a closed instance", () => {
  const { dataDir, world } = fixture();
  const read = world.read("session");
  const probe = vi.fn(() => "ready");
  read.observe("queue", probe);
  probe.mockImplementation(() => {
    throw new Error("synthetic busy");
  });
  queueReadFactsChanged(dataDir, "queue");
  expect(read.current()).toBe(false);
  const closing = world.read("session");
  world.close();
  const reopened = openQueueReadWorld(dataDir);
  cleanup.push(() => reopened.close());
  expect(closing.current()).toBe(false);
  expect(reopened.read("session").current()).toBe(true);
});

it("withdraws candidates when another owner opens the same physical root", () => {
  const { dataDir, world } = fixture();
  const pending = world.read("session");
  const other = openQueueReadWorld(dataDir);
  cleanup.push(() => other.close());
  expect(pending.current()).toBe(false);
  expect(world.read("session").current()).toBe(false);
  expect(other.read("session").current()).toBe(false);
  other.close();
  expect(pending.current()).toBe(false);
  expect(world.read("session").current()).toBe(true);
});

it("invalidates the old authority if its data root is replaced at the same path", () => {
  const { dataDir, world } = fixture();
  const original = world.read("session");
  const moved = dataDir + "-moved";
  renameSync(dataDir, moved);
  mkdirSync(dataDir);
  cleanup.push(() => rmSync(moved, { recursive: true, force: true }));
  expect(original.current()).toBe(false);
  expect(world.read("session").current()).toBe(false);
});
