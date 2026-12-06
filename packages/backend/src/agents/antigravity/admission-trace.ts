import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { AntigravityAdmissionResult } from "../../local-runtime-trace";

export function traceAntigravityAdmission(
  event: AntigravityAdmissionResult,
  started: number,
): void {
  recordLocalRuntimeTrace({
    kind: "antigravity-worker-admission",
    ...event,
    durationMs: performance.now() - started,
  });
}

export function traceAntigravityListCheck<T>(
  stage:
    | "list-permit"
    | "list-ticket-permit"
    | "list-ticket-identity"
    | "list-spawn-permit"
    | "list-spawn-identity",
  check: () => T,
  trace: boolean,
): T {
  if (!trace) return check();
  const started = performance.now();
  let result: "ready" | "failed" = "failed";
  try {
    const value = check();
    result = "ready";
    return value;
  } finally {
    traceAntigravityAdmission({ stage, result }, started);
  }
}

export async function antigravityWorkerDispatch(
  dispatch: (check: () => void) => Promise<unknown>,
  checkAssignment: () => void,
): Promise<unknown> {
  const started = performance.now();
  let checked = false;
  let result: "refused" | "skipped" = "refused";
  try {
    const reply = await dispatch(() => {
      checkAssignment();
      if (checked) return;
      checked = true;
      traceAntigravityAdmission({ stage: "dispatch-check", result: "ready" }, started);
    });
    if (
      typeof reply === "object" &&
      reply !== null &&
      "accepted" in reply &&
      reply.accepted === true
    )
      result = "skipped";
    return reply;
  } finally {
    if (!checked) traceAntigravityAdmission({ stage: "dispatch-check", result }, started);
  }
}
