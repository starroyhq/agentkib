import { expect, it } from "vitest";
import {
  nativeEndClock,
  resolveEventClock,
  validEventClock,
} from "../../../packages/backend/src/sessions/event-clock";

const now = Date.parse("2026-12-14T01:02:03.500Z");
const seen = { atMs: now, source: "observed", precisionMs: 1 } as const;
const native = { atMs: now - 2000, source: "native", precisionMs: 1 } as const;

it("compares evidence for a verified event without the provider, display address or arrival order", () => {
  for (const name of [undefined, "anonymous-source", "another"]) {
    const observation = { name, clock: seen };
    expect(resolveEventClock(undefined, observation.clock, now)).toEqual(seen);
    expect(resolveEventClock(seen, { ...seen, atMs: now - 1 }, now)).toEqual(seen);
    expect(resolveEventClock(seen, native, now)).toEqual(native);
    expect(resolveEventClock(native, seen, now)).toEqual(native);
    expect(resolveEventClock(native, { ...native, atMs: now - 1000 }, now)).toEqual(native);
    expect(resolveEventClock(native, { ...native, atMs: now - 1000 }, now, true)?.atMs).toBe(
      now - 1000,
    );
    for (const bad of [undefined, null, { ...native, atMs: 1e20 }, { ...seen, atMs: now + 1 }])
      expect(resolveEventClock(native, bad, now)).toEqual(native);
  }
});

it("retains declared seconds precision and rejects provably contradictory or invalid end clocks", () => {
  const seconds = Math.floor(now / 1000);
  const end = (v: unknown, s?: unknown) => nativeEndClock("t", "completed", v, s, "seconds", now);
  expect(end(seconds, seconds)).toMatchObject({ precisionMs: 1000, atMs: seconds * 1000 });
  expect(end(seconds - 1, seconds)).toBeUndefined();
  for (const bad of [NaN, null, undefined, -1, 0, 1e20, "100", seconds + 1, now])
    expect(end(bad)).toBeUndefined();
  expect(nativeEndClock("t", "completed", now - 1, now, "milliseconds", now)).toBeUndefined();
  expect(nativeEndClock("t", "completed", now - 500, now - 501, "milliseconds", now)).toMatchObject(
    { precisionMs: 1, atMs: now - 500 },
  );
  expect(validEventClock({ ...native, atMs: 1e20 }, 1e21)).toBe(false);
});
