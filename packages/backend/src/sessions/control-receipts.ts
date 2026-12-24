import {
  queueAttemptOwned,
  type QueueTailReference,
  type QueueAttachmentReference,
  type WrittenQueueReceipt,
} from "./queue-evidence-snapshot";
import {
  captureManagedWriteEpoch,
  requireManagedWriteOnCommit,
} from "../managed/managed-write-epoch";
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
import { controlAttemptResult } from "./control-attempt-facts";
import { queueFact, readQueueFact, replayQueueEffectReceipt } from "./queue-evidence-row";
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

type LocalTailWrite = () => {
  proof: object;
  reference: QueueTailReference;
  verify(): void;
};

type LocalReceiptOptions = {
  queueKey?: string;
  appendTail?: LocalTailWrite;
};

export type LocalControlReceiptBinding = { readonly requestId: string };
const localBindings = new WeakMap<
  LocalControlReceiptBinding,
  { database: DatabaseSync; owner: Readonly<ReceiptOwner>; live: () => boolean }
>();

function validateLocalControlReceiptBinding(
  database: DatabaseSync,
  binding: LocalControlReceiptBinding,
  owner: ReceiptOwner,
): void {
  const current = localBindings.get(binding);
  if (
    current?.database !== database ||
    !current.live() ||
    stableJson(current.owner) !== stableJson(receiptIdentity(owner))
  )
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  assertReceiptNumberAvailable(database, owner.requestId);
}

export function consumeLocalControlReceiptBinding(
  database: DatabaseSync,
  binding: LocalControlReceiptBinding,
  owner: ReceiptOwner,
): void {
  validateLocalControlReceiptBinding(database, binding, owner);
  localBindings.delete(binding);
}

function receiptIdentity({ requestId, sessionId, fingerprint, deviceId }: ReceiptOwner) {
  return { requestId, sessionId, fingerprint, deviceId };
}

export function assertReceiptNumberAvailable(
  database: DatabaseSync,
  requestId: string,
  tail?: QueueTailReference,
  written?: WrittenQueueReceipt,
  attachment?: QueueAttachmentReference,
): void {
  if (queueAttemptOwned(database, requestId, tail, written, attachment))
    throw new Error("request-id-reused-with-different-input");
}

/** Verify after SQL executes, then verify again at the actual parent transaction boundary. */
export function retainReceiptNumber(
  database: DatabaseSync,
  requestId: string,
  readback: () => void,
  tail?: QueueTailReference,
  written?: WrittenQueueReceipt,
  attachment?: QueueAttachmentReference,
): void {
  const verify = () => {
    readback();
    assertReceiptNumberAvailable(database, requestId, tail, written, attachment);
  };
  verify();
  requireManagedWriteOnCommit(database, verify);
}
export type ControlReceiptWrite = ReceiptOwner & ReceiptFacts;

function queueReceiptReferences(
  result: Record<string, unknown>,
  evidence: Record<string, unknown> | undefined,
) {
  if (evidence?.executionMode === "claude-managed" || evidence?.executionMode === "codex-managed")
    return [];
  const submission = queueFact(result.queuedSubmission);
  const fixed = queueFact(evidence?.queuedSubmission);
  const tail = queueFact(evidence?.queueTailV1);
  return [
    submission?.id,
    submission?.requestId,
    submission?.clientUserMessageId,
    fixed?.id,
    fixed?.requestId,
    fixed?.withdrawalRequestId,
    tail?.requestId,
  ].filter((value): value is string => typeof value === "string");
}

function conflictingReceiptAlias(
  database: DatabaseSync,
  reference: string,
  receipt: ControlReceiptWrite,
) {
  const existing = database
    .prepare("SELECT session_id,device_id,evidence,result FROM managed_commands WHERE request_id=?")
    .get(reference);
  if (!existing) return false;
  const evidence = readQueueFact(typeof existing.evidence === "string" ? existing.evidence : null);
  const observed = readQueueFact(typeof existing.result === "string" ? existing.result : null);
  const claim = queueFact(observed?.queuedSubmission);
  const proposed = queueFact(receipt.result.queuedSubmission);
  return (
    existing.session_id !== receipt.sessionId ||
    existing.device_id !== receipt.deviceId ||
    !claim ||
    claim.id !== proposed?.id ||
    evidence?.workspaceId !== receipt.evidence.workspaceId
  );
}

function writeControlReceipt(
  database: DatabaseSync,
  receipt: ControlReceiptWrite,
  source: "command" | "scheduled-refusal",
  options?: LocalReceiptOptions,
  beforeWrite?: () => void,
): void {
  const { requestId, sessionId, fingerprint, deviceId, result, evidence } = receipt;
  const read = database.prepare(
    "SELECT request_id,session_id,fingerprint,device_id,phase,result,evidence,claim_version FROM managed_commands WHERE request_id=?",
  );
  const current = read.get(requestId);
  if (source === "scheduled-refusal" && current)
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  const ownerMatches =
    !current ||
    (current.session_id === sessionId &&
      current.fingerprint === fingerprint &&
      current.device_id === deviceId);
  if (
    replayQueueEffectReceipt(current, result, {
      evidence,
      ownerMatches: database.isTransaction && ownerMatches,
    })
  )
    return;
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
    ownerMatches,
  });
  if (decision.effect !== "allow-control-receipt-commit")
    throw new Error("request-id-reused-with-different-input");
  beforeWrite?.();
  consumeTransitionPermit(decision.permit, "settle", subject, ["command:receipt"]);
  const encodedResult = JSON.stringify(result);
  const references = queueReceiptReferences(
    result,
    current
      ? readQueueFact(typeof current.evidence === "string" ? current.evidence : null)
      : evidence,
  );
  if (
    references.some(
      (reference) =>
        reference !== requestId && conflictingReceiptAlias(database, reference, receipt),
    )
  )
    throw new Error("request-id-reused-with-different-input");
  // The caller may catch a failed readback and continue its transaction.
  database.exec("SAVEPOINT managed_control_receipt");
  try {
    const tail = options?.appendTail?.();
    const encodedEvidence = JSON.stringify(
      tail ? { ...evidence, queueProofV1: tail.proof } : evidence,
    );
    const written = database
      .prepare(
        "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,'resolved',?,?,?,1) ON CONFLICT(request_id) DO UPDATE SET phase='resolved',result=excluded.result",
      )
      .run(requestId, sessionId, fingerprint, encodedResult, deviceId, encodedEvidence);
    const verify = () => {
      const stored = read.get(requestId);
      if (
        written.changes !== 1 ||
        !stored ||
        stored.session_id !== sessionId ||
        stored.fingerprint !== fingerprint ||
        stored.device_id !== deviceId ||
        stored.phase !== "resolved" ||
        stored.claim_version !== (current?.claim_version ?? 1) ||
        stored.result !== encodedResult ||
        stored.evidence !== (current ? current.evidence : encodedEvidence)
      )
        throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
      tail?.verify();
    };
    const submission = queueFact(result.queuedSubmission);
    const item =
      options?.queueKey && typeof submission?.id === "string"
        ? {
            key: options.queueKey,
            id: submission.id,
            origin:
              typeof submission.clientUserMessageId === "string"
                ? submission.clientUserMessageId
                : undefined,
            attempt: typeof submission.requestId === "string" ? submission.requestId : undefined,
          }
        : undefined;
    if (source === "scheduled-refusal") verify();
    else
      retainReceiptNumber(database, requestId, verify, tail?.reference, {
        request_id: requestId,
        result: encodedResult,
        evidence: current ? (current.evidence as string | null) : encodedEvidence,
        item,
      });
    database.exec("RELEASE managed_control_receipt");
  } catch (error) {
    if (database.isTransaction)
      database.exec("ROLLBACK TO managed_control_receipt; RELEASE managed_control_receipt");
    throw error;
  }
}

/** Commit the receipt with the caller's state writes, keeping any existing claim's evidence. */
export function finishControlReceiptInTransaction(
  database: DatabaseSync,
  receipt: ReceiptOwner & ReceiptFacts,
  source: "command" | "scheduled-refusal" = "command",
  options?: Pick<LocalReceiptOptions, "queueKey">,
): void {
  if (source === "command") assertReceiptNumberAvailable(database, receipt.requestId);
  if (source === "scheduled-refusal") {
    const { requestId, sessionId, deviceId, evidence, result } = receipt;
    const { runtimeBootId, workspaceId, operation, executionMode, expectedRevision } = evidence;
    if (
      operation !== "send" ||
      deviceId !== evidence.deviceId ||
      typeof runtimeBootId !== "string" ||
      !runtimeBootId ||
      requestId !== result.requestId ||
      sessionId !== result.sessionId ||
      runtimeBootId !== result.runtimeBootId ||
      controlAttemptResult(result, {
        operation,
        executionMode,
        workspaceId,
        requestId,
        deviceId,
        sessionId,
        runtimeBootId,
        expectedRevision,
      }) !== "unwritten"
    )
      throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  }
  writeControlReceipt(database, receipt, source, options);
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
  const fixedOwner = receiptIdentity(owner);
  const binding = Object.freeze({ requestId: fixedOwner.requestId });
  localBindings.set(binding, {
    database,
    owner: fixedOwner,
    live: captureManagedWriteEpoch(database),
  });
  return {
    binding,
    finish(facts: ReceiptFacts, options?: LocalReceiptOptions) {
      validateLocalControlReceiptBinding(database, binding, fixedOwner);
      writeControlReceipt(database, { ...fixedOwner, ...facts }, "command", options, () =>
        localBindings.delete(binding),
      );
    },
  };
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
