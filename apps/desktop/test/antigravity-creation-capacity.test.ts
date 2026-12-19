// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityCreationCapacity,
  type AntigravityCreationReservation,
} from "../../../packages/backend/src/agents/antigravity/creation-capacity";

function fixture() {
  vi.useFakeTimers();
  let now = 1_000;
  const active = new Map<string, bigint>();
  const generations = new Map([
    ["new-native", 31],
    ["other-native", 32],
  ]);
  const drain = vi.fn();
  const capacity = new AntigravityCreationCapacity({
    activeCount: () => active.size,
    activeSession: (id) => active.has(id),
    generation: (id) => generations.get(id),
    drain,
    refused: (reason) => new Error(reason),
    now: () => now,
  });
  return {
    capacity,
    active,
    drain,
    generations,
    clock: () => now,
    elapse: (ms: number) => {
      now += ms;
    },
    reserve(requestId: string, deadline?: number): AntigravityCreationReservation {
      const result = capacity.tryReserve(requestId, deadline);
      if (result.status !== "reserved") throw new Error("expected a reservation");
      return result.reservation;
    },
  };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("Antigravity creation capacity", () => {
  it("awards the last seat to only one concurrent creator", async () => {
    const f = fixture();
    f.active.set("running", 10n);
    const results = await Promise.all(
      ["first", "second"].map(async (id) => f.capacity.tryReserve(id)),
    );
    expect(results.map(({ status }) => status)).toEqual(["reserved", "full"]);
    expect(f.active.size + f.capacity.size).toBe(2);
    const reserved = results[0];
    if (reserved?.status !== "reserved") throw new Error("expected the earlier reservation");
    f.capacity.beginCreate(reserved.reservation);
    expect(() => f.capacity.beginCreate(reserved.reservation)).toThrow();
  });

  it("serves an older eligible prompt before granting a new reservation", () => {
    const f = fixture();
    f.active.set("running", 10n);
    f.drain.mockImplementationOnce(() => {
      f.active.set("earlier", 11n);
    });
    expect(f.capacity.tryReserve("new")).toEqual({ status: "full" });
    expect(f.capacity.size).toBe(0);
  });

  it("cannot rebind a ticket, take a busy native ID, or adopt another ticket's native ID", () => {
    const f = fixture();
    const a = f.reserve("a");
    const b = f.reserve("b");
    expect(() => f.capacity.bind(a, "new-native", 31)).toThrow();
    f.capacity.beginCreate(a);
    f.capacity.bind(a, "new-native", 31);
    expect(f.capacity.hasNative("new-native")).toBe(true);
    f.capacity.beginCreate(b);
    expect(() => f.capacity.bind(b, "new-native", 31)).toThrow();
    f.active.set("other-native", 13n);
    expect(() => f.capacity.bind(b, "other-native", 32)).toThrow();
    expect(() => f.capacity.bind(a, "other-native", 32)).toThrow();
    expect(() => f.capacity.assertPrompt(a, "other-native", 32)).toThrow();
    expect(() => f.capacity.assertCreate(a)).toThrow();
    expect(f.capacity.size).toBe(2);
  });

  it("rechecks attach generation before first write", () => {
    const f = fixture();
    const ticket = f.reserve("created");
    f.capacity.beginCreate(ticket);
    f.capacity.bind(ticket, "new-native", 31);
    expect(() => f.capacity.assertPrompt(ticket, "new-native", 31)).not.toThrow();
    f.generations.set("new-native", 34);
    const markActive = vi.fn();
    expect(() => f.capacity.consumePrompt(ticket, "new-native", 31, markActive)).toThrow();
    expect(() => f.capacity.consumePrompt(ticket, "new-native", 34, markActive)).toThrow();
    expect(markActive).not.toHaveBeenCalled();
  });

  it("checks the earlier caller deadline at both writes even when the timer is late", () => {
    const f = fixture();
    const create = f.reserve("create", f.clock() + 30);
    const send = f.reserve("send", f.clock() + 50);
    expect(create.deadline).toBe(1_030);
    expect(send.deadline).toBe(1_050);
    f.capacity.beginCreate(send);
    f.capacity.bind(send, "new-native", 31);
    f.elapse(29);
    expect(() => f.capacity.assertCreate(create)).not.toThrow();
    f.elapse(1);
    expect(() => f.capacity.beginCreate(create)).toThrow();
    expect(() => f.capacity.assertPrompt(send, "new-native", 31)).not.toThrow();
    f.elapse(20);
    const markActive = vi.fn();
    expect(() => f.capacity.consumePrompt(send, "new-native", 31, markActive)).toThrow();
    expect(markActive).not.toHaveBeenCalled();
    expect(f.capacity.size).toBe(0);
  });

  it("keeps one deadline through create and refuses an expired late acknowledgement", () => {
    const f = fixture();
    const ticket = f.reserve("late", Infinity);
    expect(ticket.deadline).toBe(f.clock() + 20_000);
    f.elapse(19_999);
    f.capacity.beginCreate(ticket);
    f.elapse(1);
    expect(() => f.capacity.bind(ticket, "new-native", 31)).toThrow();
    expect(f.capacity.hasNative("new-native")).toBe(false);
  });

  it("returns expired reservations once and wakes waiting work", () => {
    const f = fixture();
    const ticket = f.reserve("expires", f.clock() + 100);
    f.drain.mockClear();
    f.elapse(100);
    vi.advanceTimersByTime(100);
    expect(f.capacity.size).toBe(0);
    expect(f.drain).toHaveBeenCalledOnce();
    expect(f.capacity.release(ticket)).toBe(false);
    expect(f.drain).toHaveBeenCalledOnce();
    const replacement = f.reserve("expires");
    expect(f.capacity.release(ticket)).toBe(false);
    expect(() => f.capacity.assertCreate(replacement)).not.toThrow();
    expect(f.capacity.size).toBe(1);
  });

  it("hands the reserved slot directly to one prompt without waking someone else into it", () => {
    const f = fixture();
    f.active.set("already-running", 13n);
    const ticket = f.reserve("created");
    f.capacity.beginCreate(ticket);
    f.capacity.bind(ticket, "new-native", 31);
    f.drain.mockClear();
    const markActive = vi.fn(() => f.active.set("new-native", 14n));
    f.capacity.consumePrompt(ticket, "new-native", 31, markActive);
    expect(markActive).toHaveBeenCalledOnce();
    expect(f.capacity.hasNative("new-native")).toBe(false);
    expect(f.active.size + f.capacity.size).toBe(2);
    expect(f.drain).not.toHaveBeenCalled();
    expect(f.capacity.release(ticket)).toBe(false);
    expect(() => f.capacity.consumePrompt(ticket, "new-native", 31, markActive)).toThrow();
    f.capacity.close();
    expect(f.active.get("new-native")).toBe(14n);
  });

  it("cancels one unused ticket without touching an unrelated active prompt", () => {
    const f = fixture();
    f.active.set("already-running", 13n);
    const one = f.reserve("one");
    expect(f.capacity.tryReserve("one")).toEqual({ status: "conflict" });
    f.drain.mockClear();
    expect(f.capacity.release(one)).toBe(true);
    expect(f.drain).toHaveBeenCalledOnce();
    expect(f.capacity.release(one)).toBe(false);
    expect(f.active.get("already-running")).toBe(13n);
    expect(f.capacity.tryReserve("two").status).toBe("reserved");
  });

  it("does not carry a reservation across connection owners", () => {
    const old = fixture();
    const fresh = fixture();
    const token = old.reserve("create");
    const replacement = fresh.reserve("create");
    old.capacity.beginCreate(token);
    old.capacity.close();
    expect(old.capacity.tryReserve("create")).toEqual({ status: "closed" });
    expect(() => old.capacity.bind(token, "new-native", 31)).toThrow();
    expect(() => fresh.capacity.beginCreate(token)).toThrow();
    expect(fresh.capacity.release(token)).toBe(false);
    expect(() => fresh.capacity.beginCreate(replacement)).not.toThrow();
  });
});
