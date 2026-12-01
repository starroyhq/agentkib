// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  LocalRuntimeActivity,
  type LocalRuntimeActivityClock,
} from "../../../packages/backend/src/local-runtime-activity";
import type { LocalRuntimeTraceEvent } from "../../../packages/backend/src/local-runtime-trace";

const MINUTE = 60_000;

/** A clock where wall time, monotonic time and CPU move only when the test says so. */
function harness() {
  const state = { wall: 1_000_000, mono: 0, cpu: 0, tick: () => {} };
  const clock: LocalRuntimeActivityClock = {
    wall: () => state.wall,
    monotonic: () => state.mono,
    cpuMs: () => state.cpu,
    heartbeat: (tick) => {
      state.tick = tick;
      return () => {};
    },
  };
  const record = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
  const activity = new LocalRuntimeActivity({ record }, undefined, undefined, clock);
  /** Time passes; [cpuShare] of it is spent on CPU; then the heartbeat runs. */
  const pass = (ms: number, cpuShare: number, monotonic = true) => {
    state.wall += ms;
    if (monotonic) state.mono += ms;
    state.cpu += ms * cpuShare;
    state.tick();
  };
  const stalls = () => record.mock.calls.filter(([event]) => event.kind === "stall");
  return { activity, pass, stalls, state };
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

  it("does not record the sleep as a stall when closing right after waking", () => {
    const { activity, stalls, state } = harness();
    state.wall += 2 * 60 * MINUTE;
    state.mono += 2 * 60 * MINUTE;
    activity.close();
    expect(stalls()).toHaveLength(0);
    expect(activity.suspendedMs(0)).toBe(2 * 60 * MINUTE);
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
