import { performance } from "node:perf_hooks";
import { consumeTransitionPermit, transitionAuthority } from "../../sessions/transition-authority";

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

export function authorizeAntigravityFrame(
  subject: string,
  deadline: number,
  observedAt: number,
): void {
  const decision = transitionAuthority({
    kind: "native-frame",
    subject,
    deadline,
    observedAt,
  });
  if (decision.effect !== "allow-native-write") throw new Error("operation-busy");
  consumeTransitionPermit(decision.permit, "native-write", subject, ["native:frame"]);
}
