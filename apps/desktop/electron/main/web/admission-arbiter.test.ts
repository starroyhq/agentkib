// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdmissionArbiter, USER_ADMISSION_WAIT_MS } from "./admission-arbiter";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function gate() {
  const onIdle = vi.fn();
  const arbiter = new AdmissionArbiter(onIdle);
  const holder = (operation: string) => ({ operation, startedAt: Date.now() });
  const automatic = () => arbiter.tryAcquireAutomatic(holder("schedule-dispatch"));
  const user = (
    requestId: string,
    options: { signal?: AbortSignal; priority?: "front"; ready?: () => boolean } = {},
  ) =>
    arbiter.acquireUser({
      holder: holder(requestId),
      requestId,
      deadline: Date.now() + USER_ADMISSION_WAIT_MS,
      ...options,
    });
  return { arbiter, onIdle, automatic, user };
}

it("hands off directly to waiting users in arrival order before a scheduler can acquire", async () => {
  const { arbiter, onIdle, automatic, user } = gate();
  const releaseScheduled = automatic()!;
  expect(releaseScheduled).toBeDefined();
  await vi.advanceTimersByTimeAsync(500);
  const one = user("first");
  const two = user("second");
  await vi.advanceTimersByTimeAsync(1_500);

  releaseScheduled();
  expect(arbiter.holder?.operation).toBe("first");
  expect(automatic()).toBeUndefined();
  expect(onIdle).not.toHaveBeenCalled();
  (await one)!();
  expect(arbiter.holder?.operation).toBe("second");
  expect(automatic()).toBeUndefined();
  (await two)!();
  expect(onIdle).toHaveBeenCalledOnce();
});

it("does not revive a request after its 5-second deadline or an abort", async () => {
  const { arbiter, automatic, user } = gate();
  const releaseScheduled = automatic()!;
  const disconnected = new AbortController();
  const first = user("timed-out");
  const second = user("disconnected", { signal: disconnected.signal });
  disconnected.abort();
  expect(await second).toBeUndefined();
  await vi.advanceTimersByTimeAsync(USER_ADMISSION_WAIT_MS - 1);
  expect(arbiter.hasWaitingUsers).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(await first).toBeUndefined();
  releaseScheduled();
  expect(arbiter.holder).toBeUndefined();
  expect(automatic()).toBeDefined();
});

it("never grants an expired request even when the timeout callback has not run", async () => {
  const { arbiter, automatic, user } = gate();
  const releaseScheduled = automatic()!;
  const first = user("expired");
  vi.setSystemTime(Date.now() + USER_ADMISSION_WAIT_MS);
  releaseScheduled();
  expect(await first).toBeUndefined();
  expect(arbiter.holder).toBeUndefined();
});

it("does not reserve two places for one request and gives a phased reentry priority", async () => {
  const { arbiter, automatic, user } = gate();
  const releaseScheduled = automatic()!;
  const next = user("normal");
  expect(await user("normal")).toBeUndefined();
  const reentry = user("phased-send", { priority: "front" });

  releaseScheduled();
  expect(arbiter.holder?.operation).toBe("phased-send");
  (await reentry)!();
  expect(arbiter.holder?.operation).toBe("normal");
  (await next)!();
  expect(arbiter.holder).toBeUndefined();
});

it("keeps a reserved session waiting without stopping other users or letting scheduling barge in", async () => {
  const { arbiter, automatic, user } = gate();
  let available = false;
  const sameSession = user("same-session", { ready: () => available });
  expect(arbiter.holder).toBeUndefined();
  expect(automatic()).toBeUndefined();
  const other = await user("other-session");
  expect(arbiter.holder?.operation).toBe("other-session");

  other!();
  expect(arbiter.holder).toBeUndefined();
  expect(automatic()).toBeUndefined();
  available = true;
  arbiter.advance();
  expect(arbiter.holder?.operation).toBe("same-session");
  (await sameSession)!();
});
