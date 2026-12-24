import { queueAttemptOwned } from "./queue-evidence-snapshot";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { capturePersonStop } from "./person-stop";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  readManagedCommandReplay,
  replayManagedCommand,
} from "../managed-ledger";

import { controlReceiptFingerprint, stableJson } from "./control-fingerprint";
import { consumeTransitionPermit, transitionAuthority } from "./transition-authority";
export { controlReceiptFingerprint, stableDshWireValue, stableJson } from "./control-fingerprint";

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

type ReceiptOwner = {
  requestId: string;
  sessionId: string;
  fingerprint: string;
  deviceId: string;
};
type ReceiptFacts = { evidence: Record<string, unknown>; result: Record<string, unknown> };
export type ControlReceiptWrite = ReceiptOwner & ReceiptFacts;

function writeControlReceipt(database: DatabaseSync, receipt: ControlReceiptWrite): void {
  if (Object.hasOwn(receipt.evidence, "archivedQueueDiscard"))
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  const { requestId, sessionId, fingerprint, deviceId, result, evidence } = receipt;
  const current = database
    .prepare("SELECT session_id,fingerprint,device_id FROM managed_commands WHERE request_id=?")
    .get(requestId);
  const subject = stableJson([
    requestId,
    sessionId,
    fingerprint,
    deviceId,
    current,
    result,
    evidence,
  ]);
  const decision = transitionAuthority({
    kind: "control-receipt-commit",
    subject,
    inTransaction: database.isTransaction,
    ownerMatches:
      !current ||
      (current.session_id === sessionId &&
        current.fingerprint === fingerprint &&
        current.device_id === deviceId),
  });
  if (decision.effect !== "allow-control-receipt-commit")
    throw new Error("request-id-reused-with-different-input");
  consumeTransitionPermit(decision.permit, "settle", subject, ["command:receipt"]);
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

/** Commit the receipt with the caller's state writes, keeping any existing claim's evidence. */
export function finishControlReceiptInTransaction(
  database: DatabaseSync,
  receipt: ReceiptOwner & ReceiptFacts,
  source: "command" | "scheduled-refusal" = "command",
): void {
  if (source === "command" && queueAttemptOwned(database, receipt.requestId))
    throw new Error("request-id-reused-with-different-input");
  writeControlReceipt(database, receipt);
}

/** Check the pre-state before local edit/withdrawal writes its self-reference in this transaction. */
export function bindLocalControlReceiptInTransaction(
  database: DatabaseSync,
  owner: ReceiptOwner,
  runtimeBootId: string,
) {
  if (queueAttemptOwned(database, owner.requestId))
    return {
      refusal: {
        accepted: false,
        completed: false,
        requestId: owner.requestId,
        sessionId: owner.sessionId,
        runtimeBootId,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
        reason: REMOTE_ERROR_CODES.invalidInput,
      },
    };
  return { finish: (facts: ReceiptFacts) => writeControlReceipt(database, { ...owner, ...facts }) };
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
