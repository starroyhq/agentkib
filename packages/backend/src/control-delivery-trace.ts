import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { parseRemoteErrorCode, type RemoteErrorCode } from "@agentkib/runtime-protocol";

const operations = [
  "send",
  "steer",
  "queue-add",
  "queue-delete",
  "stop",
  "approve",
  "answer",
] as const;
const sources = ["desktop", "paired", "lan"] as const;
const transports = ["direct", "relay"] as const;
const receiptStates = ["missing", "pending", "accepted", "not-dispatched", "unknown"] as const;
const bridgeStates = ["offered", "accepted", "not-dispatched", "unknown"] as const;
const admissionChecks = [
  "expected-revision-unobserved",
  "latest-observation-mismatch",
  "claim-predecessor-missing",
  "exact-revision-mismatch",
  "queue-scope-mismatch",
  "queue-scope-unavailable",
] as const;
const hostQueueAdmissionChecks = [
  "scope-missing",
  "scope-unavailable",
  "scope-mismatch",
  "revision-mismatch",
  "revision-ahead",
  "boot-mismatch",
  "binding-unavailable",
  "runtime-unavailable",
] as const;

const workerReceiptEvidence = [
  "orchestration-refusal",
  "ledger",
  "reconciled",
  "unverified",
] as const;
type WorkerReceiptEvidence = (typeof workerReceiptEvidence)[number];
type ControlReceiptTraceState = (typeof receiptStates)[number];
export type ClaudeAdmissionTraceCheck = (typeof admissionChecks)[number];
export type HostQueueAdmissionTraceCheck = (typeof hostQueueAdmissionChecks)[number];
export type ClaudeBridgeTraceState = (typeof bridgeStates)[number];
export type ControlDeliveryTransport = (typeof transports)[number];

export type ControlDeliveryDetail =
  | {
      stage: "host-received";
      operation: unknown;
      source: (typeof sources)[number];
      transport?: ControlDeliveryTransport;
    }
  | { stage: "runtime-refused"; operation: unknown; reason: RemoteErrorCode }
  | { stage: "claude-admission"; operation: unknown; check: ClaudeAdmissionTraceCheck }
  | { stage: "host-queue-admission"; operation: "queue-add"; check: HostQueueAdmissionTraceCheck }
  | { stage: "bridge"; operation: unknown; state: ClaudeBridgeTraceState; revisionChanged?: true }
  | { stage: "receipt"; state: ControlReceiptTraceState; transport?: ControlDeliveryTransport }
  | {
      stage: "worker-receipt";
      state: "accepted" | "not-dispatched" | "unknown";
      evidence: WorkerReceiptEvidence;
    };

export type LocalControlDeliveryTrace = {
  kind: "control-delivery";
  requestFingerprint: string;
} & (
  | Extract<ControlDeliveryDetail, { stage: "receipt" | "worker-receipt" }>
  | (Exclude<ControlDeliveryDetail, { stage: "receipt" | "worker-receipt" }> & {
      operation: (typeof operations)[number];
    })
);

function shape(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function requestFingerprint(requestId: unknown, version: "4" | "8"): string | undefined {
  if (
    typeof requestId !== "string" ||
    requestId[14] !== version ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)
  )
    return;
  return createHash("sha256").update(requestId.toLowerCase()).digest("hex").slice(0, 16);
}

/** Public control inputs are correlated only when they use a random request UUID. */
export function controlRequestFingerprint(requestId: unknown): string | undefined {
  return requestFingerprint(requestId, "4");
}

/** Use only for host-generated review deliveries or a matching host-forwarded registration. */
export function workerReviewRequestFingerprint(requestId: string): string | undefined {
  return requestFingerprint(requestId, "8");
}

const workerSendTrace = new AsyncLocalStorage<{
  requestId: string;
  fingerprint: string | undefined;
  seen: Set<string>;
  observed: boolean;
  active: boolean;
}>();

async function runWorkerSendTrace<T>(
  run: () => Promise<T>,
  requestId: string,
  fingerprint: string | undefined,
) {
  const trace = {
    requestId,
    fingerprint,
    seen: new Set<string>(),
    observed: false,
    active: true,
  };
  try {
    return await workerSendTrace.run(trace, run);
  } finally {
    trace.active = false;
  }
}

/** A fresh context for each logical send, including eligibility before any claim. */
export function withWorkerSendTrace<T>(run: () => Promise<T>) {
  const requestId = randomUUID();
  return runWorkerSendTrace(run, requestId, controlRequestFingerprint(requestId));
}

/** Keep the same review context from pending preflight through dispatch. */
export function withWorkerReviewSendTrace<T>(requestId: string, run: () => Promise<T>) {
  return runWorkerSendTrace(run, requestId, workerReviewRequestFingerprint(requestId));
}

export function currentWorkerSendRequestId(): string | undefined {
  const trace = workerSendTrace.getStore();
  return trace?.active ? trace.requestId : undefined;
}

export function currentWorkerAdmissionFingerprint(): string | undefined {
  const trace = workerSendTrace.getStore();
  return trace?.active && trace.observed ? trace.fingerprint : undefined;
}

/** A native frame is admission evidence itself. Capture its host-assigned fingerprint at submission. */
export function currentWorkerFrameFingerprint(): string | undefined {
  const trace = workerSendTrace.getStore();
  return trace?.active ? trace.fingerprint : undefined;
}

/** A refused writer can be checked more than once. Keep repeated actual list and write events. */
export function correlateWorkerAdmission(
  stage: string,
  result: string,
  check?: string,
): { requestFingerprint?: string } | undefined {
  const trace = workerSendTrace.getStore();
  if (!trace?.active || !trace.fingerprint) return {};
  trace.observed = true;
  if (
    stage === "writer-evidence" &&
    ["external-writer", "ownership-unverified", "process-table-unverified"].includes(result)
  ) {
    const key = `${check ?? ""}:${result}`;
    if (trace.seen.has(key)) return;
    trace.seen.add(key);
  }
  return { requestFingerprint: trace.fingerprint };
}

export function controlDeliveryTrace(
  requestId: unknown,
  detail: ControlDeliveryDetail,
): LocalControlDeliveryTrace | undefined {
  const requestFingerprint = controlRequestFingerprint(requestId);
  if (requestFingerprint) return projectControlDeliveryTrace({ ...detail, requestFingerprint });
}

export function controlReceiptTraceState(receipt: unknown): ControlReceiptTraceState | undefined {
  const result = shape(receipt);
  if (result?.found === false) return "missing";
  if (result?.found === true)
    return receiptStates.find((state) => state !== "missing" && state === result.status);
}

export function projectControlDeliveryTrace(
  value: Record<string, unknown>,
): LocalControlDeliveryTrace | undefined {
  const { requestFingerprint } = value;
  if (typeof requestFingerprint !== "string" || !/^[0-9a-f]{16}$/.test(requestFingerprint)) return;
  const base = { kind: "control-delivery" as const, requestFingerprint };
  const transport = transports.find((candidate) => candidate === value.transport);
  if (value.stage === "receipt") {
    const state = receiptStates.find((candidate) => candidate === value.state);
    if (state) return { ...base, stage: "receipt", state, ...(transport && { transport }) };
    return;
  }
  if (value.stage === "worker-receipt") {
    const state = value.state;
    const evidence = workerReceiptEvidence.find((candidate) => candidate === value.evidence);
    if (evidence && (state === "accepted" || state === "not-dispatched" || state === "unknown"))
      return { ...base, stage: "worker-receipt", state, evidence };
    return;
  }
  const operation = operations.find((candidate) => candidate === value.operation);
  if (!operation) return;
  switch (value.stage) {
    case "host-received": {
      const source = sources.find((candidate) => candidate === value.source);
      if (source)
        return {
          ...base,
          stage: "host-received",
          operation,
          source,
          ...(source === "paired" && transport && { transport }),
        };
      return;
    }
    case "runtime-refused": {
      const reason = parseRemoteErrorCode(value.reason);
      if (reason) return { ...base, stage: "runtime-refused", operation, reason };
      return;
    }
    case "claude-admission": {
      const check = admissionChecks.find((candidate) => candidate === value.check);
      if (check) return { ...base, stage: "claude-admission", operation, check };
      return;
    }
    case "host-queue-admission": {
      const check = hostQueueAdmissionChecks.find((candidate) => candidate === value.check);
      if (operation === "queue-add" && check)
        return { ...base, stage: "host-queue-admission", operation, check };
      return;
    }
    case "bridge": {
      const state = bridgeStates.find((candidate) => candidate === value.state);
      if (state)
        return {
          ...base,
          stage: "bridge",
          operation,
          state,
          ...(state === "not-dispatched" &&
            value.revisionChanged === true && { revisionChanged: true }),
        };
    }
  }
}
