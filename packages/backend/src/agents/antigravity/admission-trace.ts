import type { ManagedDispatchCheck } from "../../managed-ledger";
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

/** Only reuse an eligibility snapshot produced by this host for this send attempt. */
export class AntigravityWorkerAdmission {
  #snapshots = new WeakSet<Record<string, unknown>>();

  async read(snapshot: () => Promise<Record<string, unknown>>) {
    const started = performance.now();
    let result: "refused" | "read" = "refused";
    try {
      const live = await snapshot();
      this.#snapshots.add(live);
      if (live.status !== "unsupported") result = "read";
      return live;
    } finally {
      traceAntigravityAdmission({ stage: "initial-live", result }, started);
    }
  }

  async refusal<T>(
    live: Record<string, unknown> | null | undefined,
    readFresh: () => Promise<T>,
    recheck: (snapshot: Record<string, unknown>) => Promise<T>,
  ) {
    if (!live || !this.#snapshots.delete(live)) return readFresh();
    const started = performance.now();
    let ready = false;
    try {
      const refusal = await recheck(live);
      ready = refusal === null;
      return refusal;
    } finally {
      traceAntigravityAdmission(
        { stage: "eligibility", result: ready ? "ready" : "refused" },
        started,
      );
    }
  }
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
  dispatch: (check: ManagedDispatchCheck) => Promise<unknown>,
  checkAssignment: ManagedDispatchCheck,
): Promise<unknown> {
  const started = performance.now();
  let checked = false;
  let result: "refused" | "skipped" = "refused";
  try {
    const reply = await dispatch((database) => {
      checkAssignment(database);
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
