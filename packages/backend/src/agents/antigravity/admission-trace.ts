import { AsyncLocalStorage } from "node:async_hooks";
import {
  controlRequestFingerprint,
  currentWorkerFrameFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import type { AntigravityRecoveryBlocker } from "../../sessions/antigravity-recovery-evidence";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type {
  AntigravityAdmissionResult,
  AntigravitySharedProcessPhase,
} from "../../local-runtime-trace";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";

export type AntigravityAdmissionCheck = NonNullable<AntigravityAdmissionResult["check"]>;

export function traceAntigravityStoreCheck(
  before: AntigravityTrajectoryVersion,
  after: AntigravityTrajectoryVersion,
  check: AntigravityAdmissionCheck,
) {
  traceAntigravityAdmission(
    {
      stage: "store-evidence",
      check,
      result:
        before.cliDatabaseIdentity !== after.cliDatabaseIdentity
          ? "identity-changed"
          : before.cli !== after.cli
            ? "version-changed"
            : "unchanged",
    },
    performance.now(),
  );
}

export function traceAntigravityAdmission(
  event: AntigravityAdmissionResult,
  started: number,
  requestFingerprint?: string,
): void {
  recordLocalRuntimeTrace({
    kind: "antigravity-worker-admission",
    ...event,
    durationMs: performance.now() - started,
    ...(requestFingerprint && { requestFingerprint }),
  });
}

export function traceAntigravityRecoveryBlocker(
  event: Extract<
    AntigravityAdmissionResult,
    { stage: "upgrade-admission" | "recovery-ledger" | "recovery-recheck" }
  >,
  { blockingRequestId: id }: AntigravityRecoveryBlocker,
  started: number,
) {
  const fingerprint = id && (controlRequestFingerprint(id) ?? workerReviewRequestFingerprint(id));
  recordLocalRuntimeTrace({
    kind: "antigravity-worker-admission",
    ...event,
    durationMs: performance.now() - started,
    ...(fingerprint && { blockingRequestFingerprint: fingerprint }),
  });
}

export function traceAntigravitySharedProcess(
  phase: AntigravitySharedProcessPhase,
  leaseEpoch: number,
  started: number,
  cliVersion?: string,
) {
  recordLocalRuntimeTrace({
    kind: "antigravity-shared-process",
    ...phase,
    leaseEpoch,
    cliVersion,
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

export function traceAntigravityListState(
  result:
    | "started"
    | "handshake"
    | "requested"
    | "complete"
    | "partial"
    | "list-failed"
    | "writer-refused"
    | "not-scanned",
  sourceGeneration?: number,
  sourceReason?: "antigravity-acp-list" | "writer-refused" | "source-partial" | "not-scanned",
) {
  traceAntigravityAdmission(
    {
      stage: "directory-source",
      result,
      ...(sourceGeneration !== undefined && { sourceGeneration }),
      ...(sourceReason !== undefined && { sourceReason }),
    },
    performance.now(),
  );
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
    if (typeof reply !== "object" || reply === null || !("accepted" in reply)) return reply;
    if (reply.accepted === true) result = "skipped";
    // The worker tool already uses this registered reason for a read-only AGY session.
    if (
      reply.accepted === false &&
      "controlOutcome" in reply &&
      reply.controlOutcome === "not-dispatched" &&
      "reason" in reply &&
      reply.reason === "session-read-only"
    )
      return { ...reply, reason: ANTIGRAVITY_ACP_DISABLED };
    return reply;
  } finally {
    if (!checked) traceAntigravityAdmission({ stage: "dispatch-check", result }, started);
  }
}

/** A frame entry is recorded only on the side of the transport boundary reached by that frame. */
function antigravityFrameStage(method: unknown) {
  switch (method) {
    case "session/prompt":
      return "business-frame";
    case "session/new":
    case "session/load":
    case "session/resume":
    case "session/set_config_option":
    case "session/close":
      return "management-frame";
  }
}

export function traceAntigravityFrame(method: unknown) {
  const stage = antigravityFrameStage(method);
  if (!stage) return;
  const fingerprint = currentWorkerFrameFingerprint();
  const started = performance.now();
  return AsyncLocalStorage.bind(
    (result: "not-written" | "possibly-written" | "acknowledged" | "unconfirmed") =>
      traceAntigravityAdmission({ stage, result }, started, fingerprint),
  );
}

/** The caller must still distinguish a thrown claim from a receipt proving zero write. */
export function traceAntigravityCommandClaim<T>(claim: () => T): T {
  const started = performance.now();
  let result: Extract<AntigravityAdmissionResult, { stage: "command-claim" }>["result"] =
    "unverified";
  try {
    const previous = claim();
    result = previous ? "replayed" : "claimed";
    return previous;
  } finally {
    traceAntigravityAdmission({ stage: "command-claim", result }, started);
  }
}
