// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  attachedRuntimeUsesPowerEvents,
  LocalRuntimeActivity,
  localRuntimePowerEvent,
  localRuntimePowerReply,
  type LocalRuntimeActivityClock,
} from "../../../packages/backend/src/local-runtime-activity";
import type { LocalRuntimeTraceEvent } from "../../../packages/backend/src/local-runtime-trace";

const MINUTE = 60_000;

/** A clock where wall time, monotonic time and CPU move only when the test says so. */
function harness(powerEvents = false) {
  const state = { wall: 1_000_000, mono: 0, cpu: 0, hr: 5_000_000, tick: () => {} };
  const clock: LocalRuntimeActivityClock = {
    wall: () => state.wall,
    monotonic: () => state.mono,
    cpuMs: () => state.cpu,
    heartbeat: (tick) => {
      state.tick = tick;
      return () => {};
    },
    hrtimeMs: () => state.hr,
  };
  const record = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
  const activity = new LocalRuntimeActivity({ record }, undefined, undefined, clock, {
    powerEvents,
  });
  /** Time passes; [cpuShare] of it is spent on CPU; then the heartbeat runs. */
  const pass = (ms: number, cpuShare: number, monotonic = true) => {
    sleepFor(ms, monotonic);
    state.cpu += ms * cpuShare;
    state.tick();
  };
  /** Time passes with no heartbeat, as while the computer sleeps (macOS clocks keep counting). */
  const sleepFor = (ms: number, monotonic = true) => {
    state.wall += ms;
    state.hr += ms;
    if (monotonic) state.mono += ms;
  };
  /** The main process forwards [event], which fired at [firedAt] on the shared clock. */
  const power = (event: "suspend" | "resume", firedAt = state.hr) =>
    activity.observePower({ event, monotonicMs: firedAt });
  const stalls = () => record.mock.calls.filter(([event]) => event.kind === "stall");
  return { activity, pass, power, sleepFor, stalls, state };
}

describe("computer sleep is not a stall", () => {
  it("records no stall and counts the time as suspended after two hours asleep", () => {
    const { activity, pass, stalls, state } = harness();
    const before = state.wall;
    pass(2 * 60 * MINUTE, 0);
    expect(stalls()).toHaveLength(0);
    expect(activity.suspendedMs(before)).toBe(2 * 60 * MINUTE);
    activity.close();
  });

  it("still records a 40-second block that keeps the CPU busy", () => {
    const { activity, pass, stalls } = harness();
    pass(40_000, 1);
    expect(stalls()).toHaveLength(1);
    expect(activity.suspendedMs(0)).toBe(0);
    activity.close();
  });

  it("still records a 5-second wait on synchronous I/O with little CPU", () => {
    const { activity, pass, stalls } = harness();
    pass(5_000, 0.001);
    expect(stalls()).toHaveLength(1);
    expect(activity.suspendedMs(0)).toBe(0);
    activity.close();
  });

  it("subtracts each of several short sleeps on its own, and only after [since]", () => {
    const { activity, pass, state } = harness();
    pass(100, 0.5);
    pass(45_000, 0);
    pass(100, 0.5);
    const middle = state.wall;
    pass(10 * MINUTE, 0.001);
    pass(100, 0.5);
    expect(activity.suspendedMs(0)).toBe(45_000 + 10 * MINUTE);
    expect(activity.suspendedMs(middle)).toBe(10 * MINUTE);
    // A sleep that started before [since] counts only from [since] on.
    expect(activity.suspendedMs(middle + MINUTE)).toBe(9 * MINUTE);
    activity.close();
  });

  it("does not let a request right after waking report the sleep as a stall", () => {
    const { activity, stalls, state } = harness();
    state.wall += 2 * 60 * MINUTE;
    state.mono += 2 * 60 * MINUTE;
    const finish = activity.beginRequest({ jsonrpc: "2.0", method: "other" });
    finish?.({ jsonrpc: "2.0", result: null });
    expect(stalls()).toHaveLength(0);
    expect(activity.suspendedMs(0)).toBe(2 * 60 * MINUTE);
    activity.close();
  });
});

describe("CPU fallback without the system's events", () => {
  it.each(["linux", "win32"] as const)(
    "uses the CPU estimate in an attached %s runtime without a power event",
    (platform) => {
      const { activity, pass, state, stalls } = harness(
        attachedRuntimeUsesPowerEvents(platform, true),
      );
      const since = state.wall;
      pass(35_000, 0.003);
      expect(activity.suspendedMs(since)).toBe(35_000);
      expect(stalls()).toHaveLength(0);
      activity.close();
    },
  );

  it("leaves eight hours asleep out of a read that comes before the heartbeat", () => {
    const { activity, sleepFor, state } = harness();
    const before = state.wall;
    sleepFor(8 * 60 * MINUTE);
    expect(activity.suspendedMs(before)).toBe(8 * 60 * MINUTE);
    activity.close();
  });
});

describe("the system's sleep and wake events", () => {
  it("counts a 20-second sleep: 14 seconds awake stay 14 seconds", () => {
    const { activity, pass, power, sleepFor, stalls, state } = harness(true);
    const since = state.wall;
    for (let i = 0; i < 140; i++) pass(100, 0.5);
    power("suspend");
    sleepFor(20_000);
    power("resume");
    pass(100, 0.5);
    const now = state.wall;
    expect(stalls()).toHaveLength(0);
    expect(activity.suspendedMs(since, now)).toBe(20_000);
    expect(now - since - activity.suspendedMs(since, now)).toBe(14_100);
    activity.close();
  });

  it("counts eight hours asleep when the heartbeat runs before the late resume", () => {
    const { activity, pass, power, sleepFor, stalls, state } = harness(true);
    pass(100, 0.5);
    const before = state.wall;
    power("suspend");
    sleepFor(8 * 60 * MINUTE);
    const woke = state.hr;
    pass(100, 0.5);
    expect(stalls()).toHaveLength(0);
    expect(activity.suspendedMs(before)).toBe(8 * 60 * MINUTE + 100);
    // The resume fired at waking and arrives two seconds later.
    sleepFor(2_000);
    power("resume", woke);
    expect(activity.suspendedMs(before)).toBe(8 * 60 * MINUTE);
    activity.close();
  });

  it("keeps ten 35-second low-CPU blocks awake and records each as a stall", () => {
    const { activity, pass, stalls, state } = harness(
      attachedRuntimeUsesPowerEvents("darwin", true),
    );
    const since = state.wall;
    for (let i = 0; i < 10; i++) {
      pass(35_000, 0.003);
      pass(100, 0.5);
    }
    expect(stalls()).toHaveLength(10);
    expect(activity.suspendedMs(since)).toBe(0);
    activity.close();
  });

  it("leaves the sleep out of a read right after waking, before the heartbeat and the resume", () => {
    const { activity, pass, power, sleepFor, state } = harness(true);
    pass(100, 0.5);
    const since = state.wall;
    power("suspend");
    sleepFor(20_000);
    expect(activity.suspendedMs(since, state.wall)).toBe(20_000);
    power("resume");
    pass(100, 0.5);
    expect(activity.suspendedMs(since, state.wall)).toBe(20_000);
    activity.close();
  });

  it.each([
    ["before the heartbeat", false],
    ["after the heartbeat", true],
  ])("rebuilds a sleep whose suspend was lost from a resume %s", (_label, heartbeatFirst) => {
    const { activity, pass, power, sleepFor, state } = harness(true);
    pass(100, 0.5);
    const since = state.wall;
    sleepFor(8 * 60 * MINUTE);
    // Read before either: left out until a heartbeat or the resume says which it was.
    expect(activity.suspendedMs(since, state.wall)).toBe(8 * 60 * MINUTE);
    const woke = state.hr;
    if (heartbeatFirst) pass(100, 0.5);
    power("resume", woke);
    pass(100, 0.5);
    expect(activity.suspendedMs(since)).toBe(8 * 60 * MINUTE);
    activity.close();
  });

  it("keeps the wake gap when a shorter stall happens before the late resume", () => {
    const { activity, pass, power, sleepFor, state } = harness(true);
    pass(100, 0.5);
    const since = state.wall;
    sleepFor(8 * 60 * MINUTE);
    const woke = state.hr;
    state.tick();
    pass(1_200, 0.01);
    power("resume", woke);
    expect(activity.suspendedMs(since)).toBe(8 * 60 * MINUTE);
    expect(state.wall - since - activity.suspendedMs(since)).toBe(1_200);
    activity.close();
  });

  it("deduplicates two resume events after the first heartbeat has recorded the wake gap", () => {
    const { activity, pass, power, sleepFor, state } = harness(true);
    pass(100, 0.5);
    const since = state.wall;
    sleepFor(8 * 60 * MINUTE);
    const woke = state.hr;
    state.tick();
    power("resume", woke);
    pass(100, 0.5);
    power("resume", woke);
    expect(activity.suspendedMs(since)).toBe(8 * 60 * MINUTE);
    expect(state.wall - since - activity.suspendedMs(since)).toBe(100);
    activity.close();
  });

  it("does not count a late resume again once the wake timeout has committed the sleep", () => {
    const { activity, pass, power, sleepFor, state } = harness(true);
    pass(100, 0.5);
    const since = state.wall;
    power("suspend");
    sleepFor(8 * 60 * MINUTE);
    const woke = state.hr;
    state.tick();
    for (let i = 0; i < 300; i++) pass(100, 0.5);
    expect(activity.suspendedMs(since)).toBe(8 * 60 * MINUTE);
    power("resume", woke);
    expect(activity.suspendedMs(since)).toBe(8 * 60 * MINUTE);
    expect(state.wall - since - activity.suspendedMs(since)).toBe(30_000);
    activity.close();
  });

  it("does not report the sleep as a stall when closing right after waking", () => {
    const { activity, pass, power, sleepFor, stalls } = harness(true);
    pass(100, 0.5);
    power("suspend");
    sleepFor(8 * 60 * MINUTE);
    activity.close();
    expect(stalls()).toHaveLength(0);
  });

  it("forgets a suspend whose sleep never came, and closes one whose resume was lost", () => {
    const calledOff = harness(true);
    calledOff.pass(100, 0.5);
    const since = calledOff.state.wall;
    calledOff.power("suspend");
    for (let i = 0; i < 310; i++) calledOff.pass(100, 0.5);
    expect(calledOff.activity.suspendedMs(since)).toBe(0);
    calledOff.activity.close();

    const lost = harness(true);
    lost.pass(100, 0.5);
    const asleep = lost.state.wall;
    lost.power("suspend");
    lost.sleepFor(20_000);
    lost.pass(100, 0.5);
    for (let i = 0; i < 310; i++) lost.pass(100, 0.5);
    expect(lost.activity.suspendedMs(asleep)).toBe(20_100);
    lost.activity.close();
  });

  it("trusts only the events once the first one arrives", () => {
    const { activity, pass, power, sleepFor, stalls, state } = harness();
    power("suspend");
    sleepFor(100);
    power("resume");
    const since = state.wall;
    pass(35_000, 0.003);
    expect(stalls()).toHaveLength(1);
    expect(activity.suspendedMs(since)).toBe(0);
    activity.close();
  });

  it("takes exactly an event and a monotonic time", () => {
    expect(localRuntimePowerEvent({ event: "resume", monotonicMs: 12.5 })).toEqual({
      event: "resume",
      monotonicMs: 12.5,
    });
    for (const params of [
      { event: "lock-screen", monotonicMs: 1 },
      { event: "suspend", monotonicMs: -1 },
      { event: "suspend", monotonicMs: 1, wall: 2 },
      { event: "suspend" },
    ])
      expect(localRuntimePowerEvent(params)).toBeUndefined();
    expect(
      localRuntimePowerReply({ jsonrpc: "2.0", id: 3, method: "localRuntime.power", params: {} }),
    ).toMatchObject({ id: 3, error: { code: -32602 } });
  });
});
