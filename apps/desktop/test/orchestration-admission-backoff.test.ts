// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { WorkerAdmissionBackoff } from "../../../packages/backend/src/orchestration/worker-admission-backoff";

import { WorkerAdmissionCadence } from "../../../packages/backend/src/orchestration/worker-admission-cadence";

function fixture(cadence?: WorkerAdmissionCadence) {
  let time = { monotonic: 0, wall: 1_796_370_000_000 };
  const clock = { monotonic: () => time.monotonic, wall: () => time.wall };
  const backoff = new WorkerAdmissionBackoff<"ready" | "blocked">(clock.monotonic, cadence);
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
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
    expect(f.sample).toHaveBeenCalledTimes(1);

    f.sample.mockResolvedValueOnce("ready");
    f.advance(1_000);
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 2_000 });
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 2_000 });
    f.advance(1_000);
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 4_000 });

    f.advance(2_000);
    f.sample.mockResolvedValueOnce("ready");
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 5_000 });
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
    f.advance(999, jump);
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
    expect(f.sample).toHaveBeenCalledTimes(1);
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
    f.advance(1);
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 3_000 });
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
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
    hung.resolve("ready");
    expect(await old).toEqual({ value: "blocked" });
    expect(await sharing).toEqual({ value: "blocked" });
    expect(await f.read()).toEqual({ value: "blocked", retryAfter: 1_000 });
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
    const afterRestart = new WorkerAdmissionBackoff<"ready" | "blocked">(f.clock.monotonic);
    expect(await f.read("neighbor", "persisted", afterRestart)).toEqual({
      value: "blocked",
      retryAfter: 1000,
    });
    f.backoff.clear();
    await f.read("neighbor", "persisted");
    expect(f.sample).toHaveBeenCalledTimes(8);
  });

  it.each([
    ["reserved", "withdrawn", 1_500],
    ["reserved", "confirming", 1_500],
    ["reserved", "finished", 1_500],
    ["reading", "withdrawn", 61_000],
    ["reading", "confirming", 1_500],
    ["reading", "finished", 61_500],
  ] as const)("projects %s × %s to the actual next credit at %dms", (phase, event, next) => {
    const cadence = new WorkerAdmissionCadence();
    const first = {};
    const second = {};
    expect(cadence.enter(first, 1_000)).toBeUndefined();
    if (phase === "reading") cadence.start(first, 1_000);
    const deadline = cadence.enter(second, 1_500);
    expect(deadline).toBeDefined();
    expect(deadline?.()).toBeUndefined();

    if (event === "withdrawn") cadence.remove(first);
    else cadence.finish(first, 1_500, event === "confirming");

    if (next > 1_500) {
      expect(deadline?.()).toBe(next);
      expect(cadence.enter(second, next - 1)?.()).toBe(next);
    }
    expect(cadence.enter(second, next)).toBeUndefined();
    expect(deadline?.()).toBeUndefined();
  });

  async function pacedPair() {
    const f = fixture(new WorkerAdmissionCadence());
    let previous = 0;
    for (const now of [0, 1, 3, 7, 15, 31, 63, 127, 255, 511, 811]) {
      f.advance((now - previous) * 1000);
      if (now < 811) await Promise.all([f.read("first"), f.read("second")]);
      previous = now;
    }
    f.sample.mockClear();
    return f;
  }

  it.each(["assignment", "lead"])(
    "releases a steady probe reservation when the %s is withdrawn before the read",
    async (scope) => {
      const f = await pacedPair();
      const withdrawn = f.read("first");
      f.backoff.reset("first", scope === "assignment" ? "lane" : undefined);
      expect(await withdrawn).toEqual({ value: "blocked" });
      expect(f.sample).not.toHaveBeenCalled();

      f.sample.mockResolvedValue("ready");
      await f.read("second");
      expect(f.sample).toHaveBeenCalledOnce();
      f.advance(1_000);
      expect(await f.read("second")).toEqual({ value: "ready" });
    },
  );

  it("charges a withdrawn started read from its start and ignores its late settlement", async () => {
    const f = await pacedPair();
    const started = Promise.withResolvers<void>();
    const firstResult = Promise.withResolvers<"ready">();
    f.sample.mockImplementationOnce(() => {
      started.resolve();
      return firstResult.promise;
    });
    const first = f.read("first");
    await started.promise;
    f.backoff.reset("first");

    f.advance(59_999);
    await f.read("second");
    expect(f.sample).toHaveBeenCalledTimes(1);
    f.advance(1);
    const secondStarted = Promise.withResolvers<void>();
    const secondResult = Promise.withResolvers<"ready">();
    f.sample.mockImplementationOnce(() => {
      secondStarted.resolve();
      return secondResult.promise;
    });
    const second = f.read("second");
    await Promise.resolve();
    expect(f.sample).toHaveBeenCalledTimes(2);
    await secondStarted.promise;

    f.advance(60_000);
    firstResult.resolve("ready");
    expect(await first).toEqual({ value: "blocked" });
    secondResult.resolve("ready");
    await second;
    f.advance(1_000);
    f.sample.mockResolvedValue("ready");
    expect(await f.read("second")).toEqual({ value: "ready" });
    expect(f.sample).toHaveBeenCalledTimes(3);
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
