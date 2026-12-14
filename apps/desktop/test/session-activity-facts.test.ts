// @vitest-environment node
import { expect, it } from "vitest";
import {
  activityFactKey,
  MemoryActivityStore,
  type ActivityEvent,
  type ActivityFact,
  type ActivityIdentity,
  type ActivityStore,
  type ActivityWriter,
} from "../../../packages/backend/src/sessions/activity-facts";
import type { EventClock } from "../../../packages/backend/src/sessions/event-clock";

const identity = (sessionId: string): ActivityIdentity => ({
  dataDomain: "host",
  saltEpoch: "epoch",
  workspaceId: "workspace",
  provider: "source",
  sessionId,
  generation: "binding",
});
const native = (atMs: number): EventClock => ({ source: "native", precisionMs: 1, atMs });
const observed = (atMs: number): EventClock => ({ ...native(atMs), source: "observed" });
const steer = (inputId: string): ActivityEvent => ({ kind: "steer", turnId: "t", inputId });
const fact = (sequence: number, event: ActivityEvent, atMs: number): ActivityFact => ({
  origin: "first-live",
  sequence,
  event,
  clock: observed(atMs),
});

function fixture() {
  let now = 0;
  const batches: string[][] = [];
  const store: ActivityStore = new MemoryActivityStore({
    utcNow: () => 1_000_000,
    monotonicNow: () => now,
    publish: (owners) => batches.push(owners.map((owner) => owner.sessionId).sort()),
  });
  const read = (...owners: ActivityWriter[]) => store.project(owners, new Set(owners));
  return { store, batches, read, at: (ms: number) => (now = ms) };
}

it("T8 commits direct and worker activity with no subscriber, observer or intermediate read", () => {
  const store: ActivityStore = new MemoryActivityStore();
  const direct = store.bind(identity("direct"), "managed");
  const worker = store.bind(identity("worker"), "managed");
  const lead = store.bind(identity("lead"), "managed");
  for (const owner of [direct, worker, lead]) {
    store.commit(owner, fact(1, { kind: "created" }, 100));
  }
  for (const owner of [direct, worker]) {
    store.commit(owner, fact(2, { kind: "opened", turnId: "t" }, 200));
    store.commit(owner, fact(3, { kind: "first-input", turnId: "t" }, 300));
    store.commit(owner, fact(4, steer("A"), 400));
    store.commit(owner, fact(5, steer("B"), 500));
    store.commit(owner, fact(6, steer("A"), 600));
  }
  store.commit(worker, fact(7, { kind: "completed", turnId: "t" }, 700));
  store.commit(worker, fact(8, { kind: "completed", turnId: "t" }, 800));
  const rows = [direct, worker, lead];
  const visible = new Set(rows);
  expect(store.project(rows, visible)).toEqual([500, 700, 100]);
  store.commit(lead, fact(2, { kind: "opened", turnId: "received" }, 900));
  expect(store.project(rows, visible)).toEqual([500, 700, 900]);
});

it("uses the same occurrence keys for distinct input, interaction and terminal witnesses", () => {
  const turnId = "t";
  expect(activityFactKey({ kind: "opened", turnId })).toBe(
    activityFactKey({ kind: "first-input", turnId }),
  );
  expect(activityFactKey(steer("A"))).not.toBe(activityFactKey(steer("B")));
  expect(activityFactKey(steer(" "))).toBeUndefined();
  const { store, read } = fixture();
  const owner = store.bind(identity("A"), "managed");
  store.commit(owner, fact(1, { kind: "opened", turnId }, 100));
  let sequence = 2;
  for (const kind of ["approval", "question", "blocker"] as const) {
    const event = { kind, turnId, interactionId: "request" };
    expect(store.commit(owner, fact(sequence, event, sequence * 100))).toBe(true);
    expect(store.commit(owner, fact(sequence + 1, event, 9000))).toBe(false);
    sequence += 2;
  }
  expect(read(owner)).toEqual([600]);
  for (const kind of ["completed", "failed", "stopped"] as const) {
    const event = { kind, turnId: kind };
    expect(store.commit(owner, fact(sequence, event, sequence * 100))).toBe(true);
    expect(store.commit(owner, fact(sequence + 1, { ...event, kind: "stopped" }, 9000))).toBe(
      false,
    );
    sequence += 2;
  }
  expect(read(owner)).toEqual([1200]);
});

it("keeps equal and older timestamps stable and excludes retries beyond the recent key window", () => {
  const { store, read } = fixture();
  const owner = store.bind(identity("A"), "managed");
  store.commit(owner, fact(1, steer("A"), 200));
  const revision = store.revision;
  for (let sequence = 2; sequence < 100; sequence++) {
    expect(store.commit(owner, fact(sequence, steer(String(sequence)), 200 - (sequence % 2)))).toBe(
      true,
    );
  }
  expect(store.commit(owner, fact(1, steer("A"), 900))).toBe(false);
  expect(store.commit(owner, fact(NaN, steer("B"), 999))).toBe(false);
  expect(store.revision).toBe(revision);
  expect(read(owner)).toEqual([200]);
  expect(store.nextDeadline()).toBeUndefined();
});

it("never assigns today's time to replay, corrections, pending input or unconfirmed outcomes", () => {
  const { store, read, batches } = fixture();
  const owner = store.bind(identity("A"), "managed");
  store.scan(owner, { kind: "created", clock: native(100) });
  const initial = store.revision;
  for (const origin of ["replay", "history", "update", "unconfirmed"] as const) {
    expect(store.commit(owner, { ...fact(1, steer("A"), 900), origin })).toBe(false);
  }
  for (const clock of [null, observed(NaN), native(1e20), native(1_000_001)]) {
    expect(store.commit(owner, { ...fact(1, steer("A"), 900), clock })).toBe(false);
  }
  expect(read(owner)).toEqual([100]);
  expect(store.revision).toBe(initial);
  expect(batches).toHaveLength(1);
  store.commit(owner, { ...fact(1, steer("A"), 900), clock: native(200) });
  expect(read(owner)).toEqual([200]);
});

it("keeps committed activity through late or partial scans and rejects stale writers", () => {
  const { store, read } = fixture();
  const a = store.bind(identity("A"), "managed", ["native"]);
  const b = store.bind(identity("B"), "managed");
  store.scan(a, { kind: "native-turn", clock: native(100) });
  const revision = store.revision;
  store.commit(a, fact(1, steer("A"), 300));
  expect(store.project([a], new Set([a]), revision)).toBeUndefined();
  store.scan(b, { kind: "created", clock: native(200) });
  store.scan(a, { kind: "native-turn", clock: native(100) });
  expect(store.revision).not.toBe(revision);
  expect(read(a, b)).toEqual([300, 200]);
  const current = store.bind(identity("A"), "managed", ["native"]);
  expect(store.commit(a, fact(2, steer("B"), 999))).toBe(false);
  store.retire(a);
  expect(read(current, b)).toEqual([300, 200]);
  expect(store.commit(current, fact(1, steer("A"), 999))).toBe(false);
  store.scan(current, { kind: "native-turn", clock: native(400) });
  expect(read(current)).toEqual([400]);
  store.retire(current);
  const replacement = store.bind({ ...identity("A"), generation: "new" }, "managed");
  expect(store.commit(current, fact(3, steer("C"), 999))).toBe(false);
  expect(read(current, replacement)).toEqual([undefined, undefined]);
  store.scan(replacement, { kind: "created", clock: native(50) });
  expect(read(current, replacement)).toEqual([undefined, 50]);
});

it("uses only a unique authorized owner and never expands the requested rows", () => {
  const { store } = fixture();
  const a = store.bind(identity("A"), "managed", ["alias", "ambiguous"]);
  const hidden = store.bind(identity("hidden"), "managed", ["ambiguous", "private"]);
  store.commit(a, fact(1, steer("A"), 300));
  store.commit(hidden, fact(1, steer("A"), 900));
  const visible = new Set([a]);
  const rows = ["A", "alias", "ambiguous", "private", "unknown"].map(identity);
  expect(store.project(rows, visible)).toEqual([300, 300, undefined, undefined, undefined]);
  for (const field of ["dataDomain", "saltEpoch", "workspaceId", "provider", "generation"]) {
    expect(store.project([{ ...identity("alias"), [field]: "other" }], visible)).toEqual([
      undefined,
    ]);
  }
  visible.clear();
  expect(store.project(rows, visible)).toEqual(rows.map(() => undefined));
});

it("discards in-flight reads and pending notices on replacement without retaining unrelated fields", () => {
  const { store, at, batches, read } = fixture();
  const original = { ...identity("A"), extra: "outside ownership proof" };
  const owner = store.bind(original, "managed");
  expect(owner).not.toHaveProperty("extra");
  store.commit(owner, fact(1, steer("X"), 100));
  store.commit(owner, fact(2, steer("Y"), 200));
  const revision = store.revision;
  const next = store.bind({ ...identity("A"), generation: "replacement" }, "managed");
  store.scan(owner, { kind: "native-turn", clock: native(300) });
  at(100);
  expect(store.project([owner], new Set([owner]), revision)).toBeUndefined();
  expect(read(next)).toEqual([undefined]);
  expect(batches).toEqual([["A"]]);
});

it("ignores per-frame writes for two managed rows and coalesces only notifications at 100 ms", () => {
  const { store, at, batches, read } = fixture();
  const a = store.bind(identity("A"), "managed");
  const b = store.bind(identity("B"), "managed");
  for (let time = 0; time < 6000; time += 50) {
    at(time);
    for (const owner of [a, b]) {
      store.scan(owner, { kind: "mtime", clock: native(10_000 + time) });
      store.scan(owner, { kind: "external-update", clock: native(10_000 + time) });
    }
  }
  expect(read(a, b)).toEqual([undefined, undefined]);
  expect(batches).toEqual([]);
  at(6000);
  store.commit(a, fact(1, steer("A"), 100));
  at(6040);
  store.commit(a, fact(2, steer("B"), 200));
  at(6099);
  store.commit(a, fact(3, { kind: "approval", turnId: "t", interactionId: "i" }, 300));
  expect(store.nextDeadline()).toBe(6100);
  expect(read(a, b)).toEqual([300, undefined]);
  expect(batches).toEqual([["A"]]);
  at(6100);
  store.flush();
  store.commit(a, fact(4, { kind: "completed", turnId: "t" }, 400));
  expect(read(a)).toEqual([400]);
  at(6200);
  store.flush();
  expect(batches).toEqual([["A"], ["A"], ["A"]]);
  expect(store.nextDeadline()).toBeUndefined();
});

it("publishes external rows together at fixed boundaries even during forced reads and fast updates", () => {
  const { store, read, at, batches } = fixture();
  const a = store.bind(identity("A"), "external");
  const b = store.bind(identity("B"), "external");
  const c = store.bind(identity("C"), "managed");
  const scan = (owner: ActivityWriter, time: number) =>
    store.scan(owner, { kind: "external-update", clock: native(time) });
  scan(a, 100);
  scan(b, 200);
  batches.length = 0;
  const revision = store.revision;
  scan(a, 300);
  at(400);
  scan(a, 250);
  scan(b, 500);
  at(2499);
  expect(store.revision).toBe(revision);
  store.commit(c, fact(1, steer("A"), 700));
  expect(read(a, b, c)).toEqual([100, 200, 700]);
  expect(batches).toEqual([["C"]]);
  at(2500);
  scan(a, 350);
  expect(read(a, b)).toEqual([300, 500]);
  expect(store.nextDeadline()).toBe(5000);
  expect(batches).toEqual([["C"], ["A", "B"]]);
  at(9000);
  expect(read(a, b)).toEqual([350, 500]);
  expect(batches).toEqual([["C"], ["A", "B"], ["A"]]);
  scan(a, 349);
  store.scan(a, { kind: "external-update", clock: observed(999) });
  store.scan(a, { kind: "mtime", clock: native(999) });
  expect(store.nextDeadline()).toBeUndefined();
});

it("limits a continuous ten seconds to four external batches and cancels invalidated candidates", () => {
  const { store, at, read, batches } = fixture();
  const a = store.bind(identity("A"), "external");
  const b = store.bind(identity("B"), "external");
  const scan = (owner: ActivityWriter, time: number) =>
    store.scan(owner, { kind: "external-update", clock: native(time) });
  scan(a, 1);
  scan(b, 1);
  batches.length = 0;
  for (let time = 0; time < 10_000; time += 50) {
    at(time);
    scan(time % 100 ? b : a, time + 100);
  }
  at(10_000);
  expect(read(a, b)).toEqual([10_000, 10_050]);
  expect(batches).toEqual(Array.from({ length: 4 }, () => ["A", "B"]));
  scan(a, 20_000);
  scan(b, 20_000);
  store.retire(b);
  const adopted = store.bind(identity("A"), "managed");
  at(12_500);
  expect(read(adopted, b)).toEqual([undefined, undefined]);
  expect(batches).toHaveLength(4);
});

it.each([63, 64, 65, 127, 128, 1024])(
  "keeps canonical opening and terminal positions across %i unrelated witnesses",
  (count) => {
    for (const [first, late] of [
      ["opened", "first-input"],
      ["first-input", "opened"],
      ["completed", "failed"],
      ["stopped", "completed"],
    ] as const) {
      const { store, read } = fixture();
      const owner = store.bind(identity("A"), "managed");
      expect(store.commit(owner, fact(1, { kind: first, turnId: "t" }, 100))).toBe(true);
      for (let i = 1; i <= count; i++)
        expect(store.commit(owner, fact(i + 1, steer(String(i)), 100 + i))).toBe(true);
      const revision = store.revision;
      expect(store.commit(owner, fact(count + 2, { kind: late, turnId: "t" }, 9000))).toBe(false);
      expect(read(owner)).toEqual([100 + count]);
      expect(store.revision).toBe(revision);
      expect(store.commit(owner, fact(count + 2, { kind: late, turnId: "next" }, 10000))).toBe(
        true,
      );
    }
  },
);

it.each(["initial", "cross-commit", "external", "flush", "project", "revision"])(
  "isolates a failed %s notice and retries only the invalidation",
  (via) => {
    let now = 0;
    let fail = false;
    const notices: string[][] = [];
    const store = new MemoryActivityStore({
      monotonicNow: () => now,
      publish: (owners) => {
        if (fail) {
          fail = false;
          throw new Error("observer unavailable");
        }
        notices.push(owners.map((owner) => owner.sessionId));
      },
    });
    const external = via === "external";
    const a = store.bind(identity("A"), external ? "external" : "managed");
    const b = store.bind(identity("B"), "managed");
    const visible = new Set([a, b]);
    const read = () => store.project([a, b], visible);
    if (via !== "initial") {
      if (external) {
        for (const time of [100, 200])
          store.scan(a, { kind: "external-update", clock: native(time) });
      } else {
        store.commit(a, fact(1, steer("1"), 100));
        store.commit(a, fact(2, steer("2"), 200));
      }
      notices.length = 0;
      now = external ? 2500 : 100;
    }
    fail = true;
    const cross = via === "external" || via === "cross-commit";
    if (cross) expect(store.commit(b, fact(1, steer("B"), 300))).toBe(true);
    else if (via === "initial") expect(store.commit(a, fact(2, steer("2"), 200))).toBe(true);
    else if (via === "flush") store.flush();
    else if (via === "project") read();
    else void store.revision;
    expect(read()).toEqual([200, cross ? 300 : undefined]);
    expect(notices).toEqual(cross ? [["B"]] : []);
    const revision = store.revision;
    expect(store.nextDeadline()).toBeGreaterThan(now);
    now += 10_000;
    store.flush();
    expect(notices).toEqual(cross ? [["B"], ["A"]] : [["A"]]);
    expect(store.revision).toBe(revision);
    expect(store.nextDeadline()).toBeUndefined();
    expect(store.commit(a, fact(2, steer("2"), 999))).toBe(false);
  },
);

it("does not retry a notice for a retired binding even if the subscriber retires it", () => {
  let calls = 0;
  const store = new MemoryActivityStore({
    publish: ([writer]) => {
      calls++;
      store.retire(writer!);
      throw new Error("retired");
    },
  });
  const a = store.bind(identity("A"), "managed");
  expect(store.commit(a, fact(1, steer("1"), 200))).toBe(true);
  expect(store.nextDeadline()).toBeUndefined();
  expect(calls).toBe(1);
});
