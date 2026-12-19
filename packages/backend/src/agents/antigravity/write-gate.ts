import { performance } from "node:perf_hooks";

/**
 * A native frame gets one synchronous authorization window. Consuming the
 * permit before verification also makes a failed attempt non-reusable.
 */
export function issueAntigravityWritePermit(
  verify: () => void,
  deadline = Infinity,
  reject: (reason: string) => Error = (reason) => new Error(reason),
): { consume: () => void } {
  let consumed = false;
  return {
    consume() {
      if (consumed) throw reject("stale-or-disabled-control");
      consumed = true;
      if (performance.now() >= deadline) throw reject("operation-busy");
      verify();
    },
  };
}
