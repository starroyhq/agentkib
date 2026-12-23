// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { WorkerAdmissionBackoff } from "../../../packages/backend/src/orchestration/worker-admission-backoff";

function fixture() {
  let time = { monotonic: 0, wall: 1_796_370_000_000 };
  const clock = { monotonic: () => time.monotonic, wall: () => time.wall };
  const backoff = new WorkerAdmissionBackoff<"ready" | "blocked">(clock);
  const sample = vi.fn(async (): Promise<"ready" | "blocked"> => "blocked");
  const read = (lead = "lead", lane = "lane", gate = backoff) =>
    gate.observe(
      lead,
      lane,
      sample,
      (value) => (value === "blocked" ? value : undefined),
      "blocked",
    );
  const advance = (monotonic: number, wall = monotonic) => {
    time.monotonic += monotonic;
    time.wall += wall;
    return time.wall;
  };
  return { backoff, read, sample, advance, clock };
}

describe("Worker admission observation backoff", () => {
  it("shows the first failure immediately and only flips after consecutive samples", async () => {
    const f = fixture();
    const initial = f.clock.wall();
    expect(await f.read()).toEqual({ value: "blocked", retryAt: initial + 1_000 });
    expect(await f.read()).toEqual({ value: "blocked", retryAt: initial + 1_000 });
    expect(f.sample).toHaveBeenCalledTimes(1);

    f.sample.mockResolvedValueOnce("ready");
    f.advance(1_000);
    expect(await f.read()).toEqual({ value: "ready" });
    expect(await f.read()).toEqual({ value: "blocked", retryAt: initial + 2_000 });
    f.advance(1_000);
    expect(await f.read()).toEqual({ value: "blocked", retryAt: initial + 4_000 });

    f.advance(2_000);
    f.sample.mockResolvedValueOnce("ready");
    expect(await f.read()).toEqual({ value: "blocked", retryAt: initial + 5_000 });
    f.advance(1_000);
    expect((await f.read()).value).toBe("blocked");
    f.advance(4_000);
    f.sample.mockResolvedValueOnce("ready");
    expect((await f.read()).value).toBe("blocked");
    f.advance(1_000);
    f.sample.mockResolvedValueOnce("ready");
    expect(await f.read()).toEqual({ value: "ready" });
  });

  it.each([
    ["jump-backwards", -60_000],
    ["jump-forwards", 600_000],
  ])("retains the monotonic deadline on %s and retries at equality", async (_, jump) => {
    const f = fixture();
    await f.read();
    const wall = f.advance(999, jump);
    expect(await f.read()).toEqual({ value: "blocked", retryAt: wall + 1 });
    expect(f.sample).toHaveBeenCalledTimes(1);
    expect(await f.read()).toEqual({ value: "blocked", retryAt: wall + 1 });
    f.advance(1);
    expect(await f.read()).toEqual({ value: "blocked", retryAt: wall + 2_001 });
    expect(f.sample).toHaveBeenCalledTimes(2);
  });

  it("reset retires an in-flight observation for the same assignment and its waiters", async () => {
    const f = fixture();
    const hung = Promise.withResolvers<"ready">();
    f.sample.mockReturnValueOnce(hung.promise);
    const old = f.read();
    const sharing = f.read();
    expect(old).toBe(sharing);
    await Promise.resolve();
    f.backoff.reset("lead", "lane");
    const now = f.clock.wall();
    expect(await f.read()).toEqual({ value: "blocked", retryAt: now + 1_000 });
    hung.resolve("ready");
    expect(await old).toEqual({ value: "blocked" });
    expect(await sharing).toEqual({ value: "blocked" });
    expect(await f.read()).toEqual({ value: "blocked", retryAt: now + 1_000 });
  });

  it("resets one assignment, removes a whole Lead, and reopens a persisted assignment on restart", async () => {
    const f = fixture();
    await f.read("lead", "old");
    await f.read("lead", "other");
    await f.read("neighbor", "persisted");
    f.backoff.reset("lead", "old");
    expect(f.sample).toHaveBeenCalledTimes(3);
    await f.read("lead", "old");
    await f.read("lead", "new");
    await f.read("lead", "other");
    expect(f.sample).toHaveBeenCalledTimes(5);
    f.backoff.reset("lead");
    await f.read("lead", "other");
    await f.read("neighbor", "persisted");
    expect(f.sample).toHaveBeenCalledTimes(6);
    const afterRestart = new WorkerAdmissionBackoff<"ready" | "blocked">(f.clock);
    expect(await f.read("neighbor", "persisted", afterRestart)).toEqual({
      value: "blocked",
      retryAt: f.clock.wall() + 1000,
    });
    f.backoff.clear();
    await f.read("neighbor", "persisted");
    expect(f.sample).toHaveBeenCalledTimes(8);
  });

  it("bounds four failing assignments under millisecond reads and simultaneous callers", async () => {
    const f = fixture();
    const assignments = [
      ["first", "one"],
      ["first", "two"],
      ["second", "one"],
      ["second", "two"],
    ] as const;
    const readAll = () =>
      Promise.all(assignments.flatMap(([lead, lane]) => [f.read(lead, lane), f.read(lead, lane)]));

    for (let elapsed = 0; elapsed < 60_000; elapsed++) {
      await readAll();
      f.advance(1);
    }
    expect(f.sample).toHaveBeenCalledTimes(24);

    let elapsed = 60_000;
    for (const at of [63_000, 127_000, 255_000, 511_000]) {
      f.advance(at - elapsed);
      await readAll();
      elapsed = at;
    }
    f.sample.mockClear();
    f.advance(299_999);
    for (let time = 0; time < 60_000; time++) {
      await readAll();
      f.advance(1);
    }
    expect(f.sample).toHaveBeenCalledTimes(4);
  });
});
