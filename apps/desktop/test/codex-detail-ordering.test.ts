// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManagedCodexState } from "../../../packages/backend/src/agents/codex/managed-codex-state";
import { projectItem } from "../../../packages/backend/src/agents/codex/managed-codex-item";
import {
  createManagedSnapshotWriter,
  readManagedEvents,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";

const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const item = (id: string) => ({ id, type: "agentMessage", text: "same reply" });
const thread = (...ids: string[]) => ({
  id: nativeId,
  turns: ids.map((id) => ({
    id: "T" + id,
    status: "completed",
    startedAt: 1_765_000_000,
    completedAt: 1_765_000_010,
    items: [item(id)],
  })),
});
let state: ManagedCodexState, root: string, write: ReturnType<typeof createManagedSnapshotWriter>;
const at = (day: number) => new Date(Date.UTC(2026, 11, day));
const notify = (method: string, args: Record<string, unknown>) =>
  state.apply({ method, params: { threadId: nativeId, ...args } });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ak-detail-"));
  const record = { id: "s", workspace_id: "w", workspace: root, home: root, native_id: nativeId };
  saveManagedRecord(root, record);
  state = new ManagedCodexState(record);
  write = createManagedSnapshotWriter(root, record);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(12));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});
it("keeps undated native messages undated across disjoint backfills and ledger replays", () => {
  for (const [day, ids] of [
    [12, ["B"]],
    [13, ["A", "B"]],
    [14, ["A", "B"]],
  ] as const) {
    vi.setSystemTime(at(day));
    const { events } = state.hydrate(thread(...ids));
    write(state, events);
    expect(events.map((e) => [e.id, e.timestamp])).toEqual(ids.map((id) => [id, null]));
  }
  const rows: Record<string, unknown>[] = readManagedEvents(root, "s", null, 10).events;
  expect(rows.map((e) => [e.id, e.timestamp])).toEqual([
    ["B", null],
    ["A", null],
  ]);
});
it("does not invent a message or failure time from the enclosing turn or hydration day", () => {
  const page = thread("A");
  Object.assign(page.turns[0]!, { status: "failed", error: { message: "failed" } });
  for (const day of [12, 14]) {
    vi.setSystemTime(at(day));
    const { events } = state.hydrate(page);
    expect(events.map((e) => [e.id, e.timestamp])).toEqual([
      ["A", null],
      ["codex-turn-error:TA", null],
    ]);
    expect(events[1]).toMatchObject({ turn_meta: { outcome: "failed" } });
  }
});
it("preserves a first live observation through completion, replay and hydrate without borrowing it across turns", () => {
  notify("turn/started", { turn: { id: "TA", status: "inProgress" } });
  notify("item/started", { turnId: "TA", item: item("A") });
  for (const day of [13, 14]) {
    vi.setSystemTime(at(day));
    const { event } = notify("item/completed", { turnId: "TA", item: item("A") });
    expect(event?.timestamp).toBe(at(12).toISOString());
  }
  const page = thread("A", "B");
  page.turns[1]!.items[0]!.id = "A";
  expect(state.hydrate(page).events.map((e) => e.timestamp)).toEqual([at(12).toISOString(), null]);
});
it("accepts an identified delta as first live evidence before a missing item start", () => {
  notify("turn/started", { turn: { id: "TA", status: "inProgress" } });
  notify("item/agentMessage/delta", { turnId: "TA", itemId: "A", delta: "same " });
  vi.setSystemTime(at(14));
  const result = notify("item/completed", { turnId: "TA", item: item("A") });
  expect(result.event?.timestamp).toBe(at(12).toISOString());
});
it("prevents a read started before the first identified delta from erasing the live turn", () => {
  notify("turn/started", { turn: { id: "TA", status: "inProgress" } });
  const revision = state.revision;
  notify("item/agentMessage/delta", { turnId: "TA", itemId: "A", delta: "same " });
  expect(state.hydrate(thread("B"), true, revision).events).toEqual([]);
  expect(state.turnId).toBe("TA");
});
it.each(["turn/started", "item/completed", "turn/completed"])(
  "discards the obsolete projection before it can reach the ledger after %s",
  (method) => {
    if (method !== "turn/started")
      notify("turn/started", { turn: { id: "TB", status: "inProgress" } });
    const revision = state.revision;
    const { event } = notify(method, {
      turn: { id: "TB", status: method === "turn/completed" ? "completed" : "inProgress" },
      turnId: "TB",
      item: item("B"),
    });
    write(state, event);
    const prior = readManagedEvents(root, "s", null, 10);
    const stale = state.hydrate(thread("A"), true, revision);
    write(state, stale.events);
    expect(readManagedEvents(root, "s", null, 10)).toEqual(prior);
    expect(stale.events).toEqual([]);
    expect(state.hydrate(thread("A", "B"), true, state.revision).events.map((e) => e.id)).toEqual([
      "A",
      "B",
    ]);
  },
);
it("marks the first discarded character at the code point limit, including ASCII", () => {
  const full = "A".repeat(32768);
  expect(projectItem({ ...item("A"), text: full }, "A")).toMatchObject({
    content: full,
    truncated: false,
  });
  expect(projectItem({ ...item("A"), text: full + "X" }, "A")).toMatchObject({
    content: full,
    truncated: true,
  });
});
