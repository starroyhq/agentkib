import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { capturePersonStop } from "./person-stop";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  readManagedCommandReplay,
  replayManagedCommand,
} from "../managed-ledger";

/** A legacy outcome is evidence of uncertainty even when a newer field claims success or refusal. */
export function hasUnconfirmedControlOutcome(result: Record<string, unknown> | undefined) {
  return (
    result?.outcome !== undefined || result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown
  );
}

/** Facts that contradict a refusal to submit this attempt, including acceptance into a queue. */
export function hasControlRefusalCounterevidence(
  result: Record<string, unknown>,
  expected: {
    operation?: unknown;
    deviceId?: unknown;
    workspaceId?: unknown;
    expectedRevision?: unknown;
  },
) {
  return (
    hasUnconfirmedControlOutcome(result) ||
    (result.status !== undefined && result.status !== REMOTE_CONTROL_OUTCOMES.notDispatched) ||
    result.queuedSubmission !== undefined ||
    (result.completionObserved !== undefined && result.completionObserved !== false) ||
    Object.entries(expected).some(
      ([key, value]) => result[key] !== undefined && result[key] !== value,
    )
  );
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function stableDshWireValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableDshWireValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableDshWireValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function controlReceiptFingerprint(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function bindControlReceipt(dataDir: string, requestId: string, fingerprintInput: string) {
  const fingerprint = controlReceiptFingerprint(fingerprintInput);
  const personStopped = capturePersonStop(requestId);
  return {
    fingerprint,
    claim(sessionId: string, deviceId: string | null, evidence: Record<string, unknown>) {
      return claimManagedCommand(dataDir, requestId, sessionId, fingerprint, deviceId, evidence);
    },
    dispatch: () => {
      dispatchManagedCommand(dataDir, requestId);
      personStopped?.();
    },
    finish: (result: Record<string, unknown>) => finishManagedCommand(dataDir, requestId, result),
  };
}

/** Admit a command with the provider's existing fingerprint input and validation order. */
export function admitControlReceipt(dataDir: string, requestId: string, fingerprintInput: string) {
  const receipt = bindControlReceipt(dataDir, requestId, fingerprintInput);
  return {
    ...receipt,
    previous: replayManagedCommand(dataDir, requestId, receipt.fingerprint),
  };
}

/** Read again inside the caller's state transaction before applying a local mutation. */
export function replayControlReceiptInTransaction(
  database: DatabaseSync,
  requestId: string,
  fingerprint: string,
  resolveDispatched: boolean,
): Record<string, unknown> | undefined {
  const previous = database
    .prepare("SELECT fingerprint,result FROM managed_commands WHERE request_id=?")
    .get(requestId) as { fingerprint: string; result: string | null } | undefined;
  if (!previous) return;
  if (previous.fingerprint !== fingerprint)
    throw new Error("request-id-reused-with-different-input");
  if (previous.result) return JSON.parse(previous.result) as Record<string, unknown>;
  if (!resolveDispatched) throw new Error("control-outcome-unconfirmed");
}

/** Commit the receipt with the caller's state writes, keeping any existing claim's evidence. */
export function finishControlReceiptInTransaction(
  database: DatabaseSync,
  receipt: {
    requestId: string;
    sessionId: string;
    fingerprint: string;
    deviceId: string;
    evidence: Record<string, unknown>;
    result: Record<string, unknown>;
  },
): void {
  database
    .prepare(
      "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,'resolved',?,?,?,1) ON CONFLICT(request_id) DO UPDATE SET phase='resolved',result=excluded.result",
    )
    .run(
      receipt.requestId,
      receipt.sessionId,
      receipt.fingerprint,
      JSON.stringify(receipt.result),
      receipt.deviceId,
      JSON.stringify(receipt.evidence),
    );
}

/** A settled deletion receipt can outlive the catalog row. */
export async function managedDeleteWithReceipt(
  dataDir: string,
  value: unknown,
  providerFor: (
    sessionId: string,
  ) => { managedDelete?(request: unknown): Promise<unknown> } | undefined,
  replayMissing: (sessionId: string) => boolean,
) {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("sessionId" in value) ||
    typeof value.sessionId !== "string"
  )
    throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
  const provider = providerFor(value.sessionId);
  if (
    replayMissing(value.sessionId) &&
    "requestId" in value &&
    typeof value.requestId === "string" &&
    "deviceId" in value &&
    typeof value.deviceId === "string" &&
    "operation" in value &&
    value.operation === "delete"
  ) {
    const replay = readManagedCommandReplay(
      dataDir,
      value.requestId,
      controlReceiptFingerprint(stableJson(value)),
      { sessionId: value.sessionId, deviceId: value.deviceId, operation: value.operation },
    );
    if (replay?.settled) {
      const { result } = replay;
      if (
        result.sessionId === value.sessionId &&
        (result.deleted === true ||
          (result.accepted === false &&
            result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched))
      )
        return result;
    }
  }
  if (!provider?.managedDelete) throw new Error("unsupported-session-provider-operation");
  return provider.managedDelete(value);
}
