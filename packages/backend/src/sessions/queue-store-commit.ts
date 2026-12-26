import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { freshClaudeHostState } from "./queue-store-initial";
import {
  captureManagedWriteEpoch,
  requireManagedWriteOnCommit,
} from "../managed/managed-write-epoch";
import { registerManagedCommitter } from "../managed/transition-write-sink";
import { REMOTE_ERROR_CODES, sessionProviderDeclaration } from "@agentkib/runtime-protocol";
import { journalRow, migrationSignature, originalDshQueueOwner } from "./dsh-queue-origin";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasNativeWriteAnchor,
} from "./control-attempt-facts";
import { personalQueueClaim } from "./queue-dispatch-lineage";
import { validWorkerWithdrawalReceipt } from "./worker-withdrawal-receipt";
import { queueFact, readQueueFact } from "./queue-evidence-row";
import {
  consumeLocalControlReceiptBinding,
  finishControlReceiptInTransaction,
  retainReceiptNumber,
  type ControlReceiptWrite,
  type LocalControlReceiptBinding,
} from "./control-receipts";
import { verifiedArchivedQueueDiscard } from "./agy-legacy-queue-discard";
import {
  commitQueueWithdrawalProof,
  readQueuePrivateEvidence,
  usesQueuePrivateEvidence,
} from "./queue-private-evidence";
import {
  serialQueueExecutionModes,
  serialQueueKey,
  serialQueuePrefix,
  serialQueueReorder,
  type SerialQueueScope,
} from "./serial-queue-requests";
import type { PersonalSendAdmission } from "./queue-personal-send";
import { ownsSerialQueueItem } from "./personal-queue-attempt-facts";
import { serialQueueAddition } from "./serial-queue-input";
import {
  consumeQueueRefusedWithdrawal,
  consumeQueueSettlementPermit,
  type QueueRefusedWithdrawal,
  type QueueSettlementPermit,
} from "./queue-settlement-permit";
import {
  activationQueueKey,
  hasActivationWork,
  knowsActivationWork,
} from "./provider-activation-work";
import { commitQueuedUploadWithdrawal, type QueuedUploadWithdrawal } from "./queued-acp-uploads";
import { isQueuedAcpAttachmentReference } from "../acp-prompt-attachments";
import { serialQueueItemAccess, serialQueueMode } from "./validate/serial-queue";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
  stableJson,
} from "./control-fingerprint";
import {
  heldAgyDraftIds,
  mayDiscardHeldAgyDraft,
  mayWithdrawQueueItem,
  queueReportCustody,
  queueWorkLifecycle,
} from "./agy-legacy-queue-hold";
import {
  consumeTransitionPermit,
  transitionAuthority,
  type TransitionPermit,
} from "./transition-authority";
import {
  consumeQueueSchedulePermit,
  type QueueScheduleCommit,
  type QueueScheduleIntent,
} from "./queue-schedule-commit";
import { registerQueuePreimageOwner } from "./queue-commit-preimage";
import {
  abortQueueWriteAction,
  completeQueueWriteAction,
  withQueueWriteAction,
} from "./queue-write-action";

const verifyQueuePreimage = registerQueuePreimageOwner();

export type QueueStoreIntent =
  | {
      action: "admit";
      requestId: string;
      scope: SerialQueueScope;
      control: ControlBinding;
    }
  | {
      action: "admit";
      requestId: string;
      scope: SerialQueueScope;
      send: PersonalSendAdmission;
    }
  | QueueScheduleIntent
  | { action: "release"; itemId: string }
  | { action: "settle"; itemId: string; proof: QueueSettlementPermit }
  | NativeQueueStoreIntent
  | {
      action: "withdraw";
      itemId: string;
      codexWithdrawal?: true;
      control?: ControlBinding;
      withdrawalReceipt?: BoundQueueWithdrawal;
      proof?: QueueRefusedWithdrawal;
    }
  | { action: "edit"; itemId: string; control: ControlBinding }
  | { action: "reorder"; control: ControlBinding; nativePrefix?: readonly string[] | null }
  | { action: "pause" | "resume"; control?: ControlBinding }
  | { action: "migration"; requestId: string }
  | { action: "activate"; itemIds: ReadonlySet<string> }
  | {
      action: "withdraw-worker";
      origins: ReadonlyMap<string, string>;
      receipts: ReadonlyMap<string, ControlReceiptWrite>;
    }
  | { action: "normalize"; bootId: string };

type NativeQueueStoreIntent = {
  action: "settle-codex" | "retire";
  itemId: string;
  native: SerialQueueScope;
  observed: string;
  permit: TransitionPermit;
};
const nativeQueueWrites = new WeakMap<
  TransitionPermit,
  { database: DatabaseSync; live: () => boolean; expectedRecord: string }
>();

function nativeQueueEffectSubject(
  scope: SerialQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  intent: Pick<NativeQueueStoreIntent, "action" | "observed">,
) {
  return stableJson([scope, state, item.id, intent.action, intent.observed]);
}

/** Bind the canonical native effect, including the exact record the SQL write may persist. */
let nativeQueueAuthorityRegistered = false;

export function registerNativeQueueSettlementAuthority() {
  if (nativeQueueAuthorityRegistered) throw new Error("native-queue-authority-already-registered");
  nativeQueueAuthorityRegistered = true;
  return applyNativeQueueEffect;
}

function applyNativeQueueEffect(
  database: DatabaseSync,
  native: SerialQueueScope,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  action: NativeQueueStoreIntent["action"],
  observed: string,
  apply: () => void,
): NativeQueueStoreIntent {
  if (!database.isTransaction || !isNativeQueue(native) || !state.work.includes(item))
    throw refusals();
  const change = { action, native, itemId: item.id, observed };
  const decision = transitionAuthority({
    kind: "queue-change",
    lifecycle: "active",
    reportCustody: "verified",
    action: action === "retire" ? "withdraw" : "recover",
    subject: nativeQueueEffectSubject(native, state, item, change),
    inTransaction: true,
    owned: true,
    writes: [`queue:item:${action}`],
  });
  if (decision.effect !== "allow-queue-change") throw refusals();
  const live = captureManagedWriteEpoch(database);
  apply();
  nativeQueueWrites.set(decision.permit, { database, live, expectedRecord: stableJson(state) });
  return { ...change, permit: decision.permit };
}

function consumeNativeQueueEffect(
  database: DatabaseSync,
  scope: string,
  before: ClaudeHostState,
  after: ClaudeHostState,
  intent: NativeQueueStoreIntent,
) {
  const item = before.work.find(({ id }) => id === intent.itemId);
  const issued = nativeQueueWrites.get(intent.permit);
  if (
    !item ||
    !isNativeQueue(intent.native) ||
    intent.native.key !== scope ||
    issued?.database !== database ||
    !issued.live() ||
    issued.expectedRecord !== stableJson(after)
  )
    throw refusals();
  const action = intent.action === "retire" ? "withdraw" : "recover";
  consumeTransitionPermit(
    intent.permit,
    action,
    nativeQueueEffectSubject(intent.native, before, item, intent),
    [`queue:item:${intent.action}`],
  );
  nativeQueueWrites.delete(intent.permit);
  return issued.live;
}

export type BoundQueueWithdrawal = {
  binding: LocalControlReceiptBinding;
  attachment?: QueuedUploadWithdrawal;
  receipt: ControlReceiptWrite;
};

type ControlBinding = {
  scope: SerialQueueScope;
  requestId: string;
  deviceId: string;
  bootId: string;
  revision: number | undefined;
  operation: string;
  fingerprint: string;
  request: Readonly<Record<string, unknown>>;
};

/* write-port: queue-store-commit */
export function queueCommandIntent(
  scope: SerialQueueScope,
  request: Readonly<Record<string, unknown>>,
  withdrawalReceipt?: BoundQueueWithdrawal,
  nativePrefix?: readonly string[] | null,
): QueueStoreIntent | undefined {
  const { operation, requestId, queuedSubmissionId, deviceId, runtimeBootId, expectedRevision } =
    request;
  if (
    typeof requestId !== "string" ||
    typeof deviceId !== "string" ||
    typeof runtimeBootId !== "string" ||
    typeof operation !== "string" ||
    (withdrawalReceipt !== undefined &&
      (operation !== "queue-delete" ||
        !runtimeBootId ||
        typeof queuedSubmissionId !== "string" ||
        withdrawalReceipt.receipt.evidence.runtimeBootId !== runtimeBootId))
  ) {
    if (withdrawalReceipt) throw refusals();
    return;
  }
  const control = {
    scope,
    request: structuredClone(request),
    requestId,
    deviceId,
    bootId: runtimeBootId,
    operation,
    fingerprint: controlReceiptFingerprint(claudeCommandFingerprintInput(request)),
    revision:
      !isNativeQueue(scope) && typeof expectedRevision === "number" ? expectedRevision : undefined,
  };
  switch (operation) {
    case "queue-add":
      return { action: "admit", requestId, scope, control };
    case "queue-update":
      return typeof queuedSubmissionId === "string"
        ? { action: "edit", itemId: queuedSubmissionId, control }
        : undefined;
    case "queue-delete":
      return typeof queuedSubmissionId === "string"
        ? {
            action: "withdraw",
            itemId: queuedSubmissionId,
            control,
            ...(withdrawalReceipt && { withdrawalReceipt }),
          }
        : undefined;
    case "queue-pause":
      return { action: "pause", control };
    case "queue-resume":
      return { action: "resume", control };
    case "queue-reorder":
      return { action: "reorder", control, nativePrefix: nativePrefix?.slice() ?? nativePrefix };
  }
}

const isNativeQueue = (scope: SerialQueueScope) =>
  sessionProviderDeclaration(scope.agent)?.connection?.kind === "native-app";

const refusals = () => new Error("control-outcome-unconfirmed");
const has = (value: object, key: string) => Object.hasOwn(value, key);
const matches = (before: unknown, after: unknown) => isDeepStrictEqual(before, after);

export function updateQueueStoreDraft<T>(
  scope: string,
  state: ClaudeHostState,
  mutate: (state: ClaudeHostState) => T,
): T {
  const { version, revision } = state;
  const result = mutate(state);
  if (
    scope.startsWith(serialQueuePrefix) &&
    (state.version !== version || state.revision !== revision)
  )
    throw refusals();
  return result;
}

function fieldsOnly<T extends object>(before: T, after: T, fields: readonly (keyof T)[]) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) => {
    const property = key as keyof T;
    return (
      fields.includes(property) ||
      (has(before, key) === has(after, key) && matches(before[property], after[property]))
    );
  });
}

const pause = ["paused", "reason", "queueResumeRequired", "userScheduleStopped"] as const;

function queueRecord(record: string): ClaudeHostState {
  const state = JSON.parse(record) as ClaudeHostState | null;
  if (
    state?.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.work) ||
    (state.settledRequests !== undefined && !Array.isArray(state.settledRequests))
  )
    throw refusals();
  return state;
}

function readQueueControl(
  database: DatabaseSync,
  binding: ControlBinding,
  proposed?: ControlReceiptWrite,
) {
  const { scope, requestId, deviceId, bootId, revision, operation } = binding;
  const mode = serialQueueExecutionModes[scope.agent];
  const stored = personalQueueClaim(database, requestId);
  if (proposed && stored) return;
  const row = proposed ?? stored;
  if (!row) return;
  const pendingReceipt = "sessionId" in row;
  const evidence = pendingReceipt ? row.evidence : readQueueFact(row.evidence);
  const result = pendingReceipt ? row.result : readQueueFact(row.result);
  if (
    (!pendingReceipt && (row.phase !== "resolved" || row.claim_version !== 1)) ||
    row.fingerprint !== binding.fingerprint ||
    (pendingReceipt ? row.sessionId : row.session_id) !== scope.sessionId ||
    (pendingReceipt ? row.deviceId : row.device_id) !== deviceId ||
    evidence?.workspaceId !== scope.workspaceId ||
    evidence.executionMode !== mode ||
    evidence.operation !== operation ||
    evidence.runtimeBootId !== bootId ||
    evidence.expectedRevision !== revision ||
    result?.requestId !== requestId ||
    result.sessionId !== scope.sessionId ||
    result.runtimeBootId !== bootId ||
    controlAttemptResult(
      result,
      {
        sessionId: scope.sessionId,
        requestId,
        operation,
        deviceId,
        workspaceId: scope.workspaceId,
        executionMode: mode,
        runtimeBootId: bootId,
        expectedRevision: revision,
      },
      true,
    ) !== "accepted"
  )
    return;
  return { evidence, result };
}

function withdrawalReceiptRow(receipt: ControlReceiptWrite) {
  return {
    request_id: receipt.requestId,
    session_id: receipt.sessionId,
    fingerprint: receipt.fingerprint,
    device_id: receipt.deviceId,
    phase: "resolved",
    claim_version: 1,
    evidence: JSON.stringify(receipt.evidence),
    result: JSON.stringify(receipt.result),
  };
}

function validArchivedDiscard(
  database: DatabaseSync,
  before: ClaudeHostState,
  item: ClaudeHostWork,
  changed: ClaudeHostWork | undefined,
  control: ControlBinding,
  receipt: ControlReceiptWrite,
) {
  if (changed?.id !== item.id) return false;
  const target = {
    ...control.scope,
    executionMode: serialQueueExecutionModes[control.scope.agent],
  };
  return (
    mayDiscardHeldAgyDraft(database, before.work, item, target, receipt.deviceId) &&
    verifiedArchivedQueueDiscard(withdrawalReceiptRow(receipt), target, item) &&
    changed.status === "cancelled" &&
    changed.outcomeUnconfirmed === true &&
    fieldsOnly(item, changed, ["status", "outcomeUnconfirmed"])
  );
}

type QueueWithdrawalCommit = {
  before: ClaudeHostState;
  binding: LocalControlReceiptBinding;
  attachment?: QueuedUploadWithdrawal;
  receipt: ControlReceiptWrite;
  record: string;
  original: ClaudeHostWork;
  scope: SerialQueueScope;
};

/** The before-image, kind of receipt and only legal after-image describe one effect. */
function validControlWithdrawal(
  database: DatabaseSync,
  before: ClaudeHostState,
  after: ClaudeHostState,
  { itemId, control, withdrawalReceipt: bound }: Extract<QueueStoreIntent, { action: "withdraw" }>,
  currentBoot: string | undefined,
) {
  const receipt = bound?.receipt;
  if (!control || !receipt || !currentBoot || control.bootId !== currentBoot) return false;
  const { request, scope } = control;
  const item = before.work.find(({ id }) => id === itemId);
  if (
    !item ||
    item.kind !== "queue" ||
    control.operation !== "queue-delete" ||
    request.operation !== "queue-delete" ||
    request.queuedSubmissionId !== itemId ||
    request.runtimeBootId !== currentBoot ||
    request.requestId !== receipt.requestId ||
    request.sessionId !== receipt.sessionId ||
    request.deviceId !== receipt.deviceId ||
    request.serialQueueTarget !== scope.key ||
    (!isNativeQueue(scope) && request.expectedRevision !== control.revision) ||
    receipt.requestId !== control.requestId ||
    controlReceiptFingerprint(claudeCommandFingerprintInput(request)) !== receipt.fingerprint ||
    !readQueueControl(database, control, receipt) ||
    (bound?.attachment && !matches(bound.attachment.proof, receipt.evidence.queuedWithdrawal)) ||
    receipt.evidence.queueProofV1 !== undefined ||
    receipt.evidence.queueTailV1 !== undefined ||
    receipt.result.completed !== true ||
    receipt.result.publicInputHash !== request.publicInputHash ||
    after.revision !== before.revision + 1 ||
    !fieldsOnly(before, after, ["revision", "work", "settledRequests"])
  )
    return false;
  if (receipt.evidence.archivedQueueDiscard !== undefined) {
    const retained = after.work.find(({ id }) => id === itemId);
    return (
      validArchivedDiscard(database, before, item, retained, control, receipt) &&
      matches(
        after.work,
        before.work.map((prior) => (prior === item ? retained : prior)),
      ) &&
      matches(after.settledRequests, before.settledRequests)
    );
  }
  const target = { ...scope, executionMode: serialQueueExecutionModes[scope.agent] };
  const access = serialQueueItemAccess(
    item,
    !serialQueueMode(target.executionMode),
    isNativeQueue(scope),
  );
  return (
    (item.status === "pending" || item.status === "unknown") &&
    !access.unconfirmed &&
    validWithdrawalAttachment(database, item, receipt, !!bound?.attachment) &&
    mayWithdrawQueueItem(database, before.work, item, target) &&
    (!usesQueuePrivateEvidence(target.executionMode) ||
      (ownsSerialQueueItem(database, before.work, item, target) &&
        readQueuePrivateEvidence(database, item, target).status === "verified")) &&
    matches(
      after.work,
      before.work.filter((prior) => prior !== item),
    ) &&
    exactWithdrawalSettlements(before, after, item)
  );
}

function validWithdrawalAttachment(
  database: DatabaseSync,
  item: ClaudeHostWork,
  receipt: ControlReceiptWrite,
  proposed: boolean = false,
) {
  const proof = queueFact(receipt.evidence.queuedWithdrawal);
  const protectedUpload =
    serialQueueMode(receipt.evidence.executionMode) &&
    serialQueueItemAccess(item, false, false).protectedUpload;
  if (!proof) return !protectedUpload && receipt.evidence.queuedWithdrawal === undefined;
  const origin = item.originRequestId;
  const row = origin ? personalQueueClaim(database, origin) : undefined;
  const queued = row && readQueueFact(row.result)?.queuedSubmission;
  const fixed = row && readQueueFact(row.evidence)?.queuedSubmission;
  return (
    protectedUpload &&
    proof.originRequestId === origin &&
    proof.itemId === item.id &&
    proof.attemptRequestId === item.requestId &&
    typeof proof.initialRequestId === "string" &&
    proof.initialRequestId === queueFact(queued)?.requestId &&
    (proposed
      ? fixed === undefined
      : matches(fixed, {
          id: item.id,
          requestId: item.requestId,
          status: "cancelled",
          withdrawalRequestId: receipt.requestId,
        }))
  );
}

function exactWithdrawalSettlements(
  before: ClaudeHostState,
  after: ClaudeHostState,
  item: ClaudeHostWork,
) {
  const prior = before.settledRequests ?? [];
  return matches(
    after.settledRequests,
    item.originRequestId ? [...prior, item.originRequestId].slice(-200) : prior,
  );
}

function insertWithdrawalReceipt(database: DatabaseSync, receipt: ControlReceiptWrite) {
  const expected = withdrawalReceiptRow(receipt);
  const statement = database.prepare(`INSERT INTO managed_commands
    (request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version)
    VALUES(?,?,?,'resolved',?,?,?,1)`);
  const insert = statement.run(
    receipt.requestId,
    receipt.sessionId,
    receipt.fingerprint,
    expected.result,
    receipt.deviceId,
    expected.evidence,
  );
  const stored = personalQueueClaim(database, receipt.requestId);
  if (insert.changes !== 1 || !stored || !matches({ ...stored }, expected)) throw refusals();
}

function commitQueueWithdrawal(
  database: DatabaseSync,
  scope: string,
  previous: string | undefined,
  verified: string,
  withdrawal: QueueWithdrawalCommit,
) {
  if (verified !== withdrawal.record) throw refusals();
  const { binding, receipt, original, scope: target, attachment: proposed, before } = withdrawal;
  consumeLocalControlReceiptBinding(database, binding, receipt);
  const action = receipt.evidence.archivedQueueDiscard === undefined ? "withdraw" : "discard";
  const reportScope = { ...target, executionMode: serialQueueExecutionModes[target.agent] };
  const writes = [
    action === "discard" ? "queue:item:discard" : "queue:item:remove",
    action === "discard" ? "command:archive-receipt" : "command:withdraw-receipt",
    ...(action === "withdraw" && usesQueuePrivateEvidence(reportScope.executionMode)
      ? ["command:withdraw-tail"]
      : []),
    ...(proposed ? ["command:withdraw-attachment"] : []),
  ];
  const subject = stableJson([scope, before.revision, original, verified, receipt]);
  const decision = transitionAuthority({
    kind: "queue-change",
    action,
    subject,
    writes,
    lifecycle: queueWorkLifecycle(database, before.work, original, reportScope),
    reportCustody: queueReportCustody(database, reportScope.sessionId, original),
    inTransaction: database.isTransaction,
    owned: true,
  });
  if (decision.effect !== "allow-queue-change") throw refusals();
  const { permit } = decision;
  consumeTransitionPermit(permit, action, subject, writes);
  database.exec("SAVEPOINT serial_queue_withdrawal");
  try {
    // A released root checks earlier settlements against the stored queue row.
    // Advance its conditional tail while that row still contains the original item.
    if (withdrawal.attachment) commitQueuedUploadWithdrawal(database, withdrawal.attachment);
    if (withdrawal.attachment && !validWithdrawalAttachment(database, original, receipt))
      throw refusals();
    const tail =
      action === "withdraw" &&
      commitQueueWithdrawalProof(database, original, {
        ...receipt,
        key: target.key,
        nativeId: target.nativeId,
        workspaceId: target.workspaceId,
        executionMode: serialQueueExecutionModes[target.agent],
      });
    if (!writeQueueStoreRecord(database, scope, previous, verified)) throw refusals();
    const persistedReceipt = tail
      ? { ...receipt, evidence: { ...receipt.evidence, queueProofV1: tail.proof } }
      : receipt;
    insertWithdrawalReceipt(database, persistedReceipt);
    if (
      database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(scope)
        ?.record !== verified
    )
      throw refusals();
    const attachment =
      withdrawal.attachment && original.originRequestId
        ? { origin: original.originRequestId, item: original.id, attempt: original.requestId }
        : undefined;
    retainReceiptNumber(
      database,
      receipt.requestId,
      () => {
        const stored = personalQueueClaim(database, receipt.requestId);
        if (!stored || !matches({ ...stored }, withdrawalReceiptRow(persistedReceipt)))
          throw refusals();
        if (withdrawal.attachment && !validWithdrawalAttachment(database, original, receipt))
          throw refusals();
        if (tail)
          tail.verify(
            attachment && {
              origin: attachment.origin,
              marker: {
                id: attachment.item,
                requestId: attachment.attempt,
                status: "cancelled",
                withdrawalRequestId: receipt.requestId,
              },
            },
          );
      },
      tail ? tail.reference : undefined,
      undefined,
      attachment,
    );
    database.exec("RELEASE serial_queue_withdrawal");
    return true;
  } catch (error) {
    if (database.isTransaction)
      database.exec("ROLLBACK TO serial_queue_withdrawal; RELEASE serial_queue_withdrawal");
    throw error;
  }
}

function receiptProvesAdmission(
  database: DatabaseSync,
  key: string,
  intent: Extract<QueueStoreIntent, { action: "admit" }>,
  item: ClaudeHostWork,
) {
  const { scope, requestId: origin } = intent;
  const { sessionId, workspaceId, agent } = scope;
  const executionMode = serialQueueExecutionModes[agent];
  const row = personalQueueClaim(database, origin);
  const evidence = row && readQueueFact(row.evidence);
  const result = row && readQueueFact(row.result);
  const identity = "control" in intent ? intent.control : intent.send;
  const operation = "control" in intent ? "queue-add" : "send";
  const bootId = "control" in intent ? intent.control.bootId : intent.send.runtimeBootId;
  const revision = "control" in intent ? intent.control.revision : intent.send.expectedRevision;
  const receiptScope = {
    operation,
    sessionId,
    workspaceId,
    executionMode,
    runtimeBootId: bootId,
    deviceId: item.deviceId,
    requestId: origin,
    expectedRevision: revision,
  };
  if (
    scope.key !== key ||
    serialQueueKey(sessionId, scope) !== key ||
    row?.phase !== "resolved" ||
    row.claim_version !== 1 ||
    row.fingerprint !== identity.fingerprint ||
    row.session_id !== sessionId ||
    row.device_id !== identity.deviceId ||
    row.device_id !== item.deviceId ||
    evidence?.operation !== operation ||
    evidence.workspaceId !== workspaceId ||
    evidence.executionMode !== executionMode ||
    evidence.runtimeBootId !== bootId ||
    evidence.expectedRevision !== revision ||
    result?.runtimeBootId !== bootId ||
    result.controlOutcome !== "accepted" ||
    result.completed !== false ||
    (result.completionObserved !== undefined && result.completionObserved !== false) ||
    hasNativeWriteAnchor(result) ||
    hasNativeWriteAnchor(evidence) ||
    hasControlAcceptanceCounterevidence(evidence, receiptScope) ||
    controlAttemptResult(result, receiptScope, true) !==
      (operation === "send" ? "queued" : "accepted") ||
    !matches(result.queuedSubmission, {
      id: item.id,
      requestId: item.requestId,
      clientUserMessageId: origin,
      status: "pending",
    })
  )
    return false;
  if ("control" in intent) {
    const { text, input } = intent.control.request;
    if (text !== undefined && typeof text !== "string") return false;
    const mode = isNativeQueue(scope)
      ? "native-app"
      : executionMode === "dsh-follower"
        ? "structured"
        : "acp";
    const expected = serialQueueAddition({ text, input }, mode);
    if (
      !matches(item.input, expected.input) ||
      item.requiresAttachments !== expected.requiresAttachments
    )
      return false;
  } else if (intent.send.sessionId !== sessionId || intent.send.workspaceId !== workspaceId) {
    return false;
  }
  if (!usesQueuePrivateEvidence(executionMode)) return "control" in intent;
  const proof = readQueuePrivateEvidence(database, item, { ...scope, executionMode });
  return (
    proof.status === "verified" &&
    !proof.priorFormatRoot &&
    proof.root.requestId === origin &&
    proof.editionRequestId === origin &&
    proof.tail.requestId === origin &&
    proof.latestAttempt === undefined
  );
}

function matchesMigratedCopy(
  database: DatabaseSync,
  key: string,
  requestId: string,
  item: ClaudeHostWork,
) {
  const row = journalRow(database, key, requestId);
  if (
    row?.phase !== "reclaimed" ||
    row.queueId !== item.id ||
    row.deviceId !== item.deviceId ||
    row.cutCursor !== item.dshQueueMigration?.cursor ||
    !Array.isArray(item.input) ||
    row.signature !== migrationSignature(row.nativeItemId, requestId, item.input)
  )
    return false;
  const original = personalQueueClaim(database, requestId);
  const evidence = original && readQueueFact(original.evidence);
  if (
    typeof evidence?.workspaceId !== "string" ||
    typeof evidence.nativeId !== "string" ||
    !original
  )
    return false;
  const target = {
    sessionId: original.session_id,
    workspaceId: evidence.workspaceId,
    nativeId: evidence.nativeId,
  };
  return (
    key === serialQueueKey(target.sessionId, { ...target, agent: "deepseek-harness" }) &&
    originalDshQueueOwner(database, target, requestId, row.nativeItemId) === item.deviceId
  );
}

function validSettledRequests(
  before: readonly string[] | undefined,
  afterValue: readonly string[] | undefined,
  allowed: ReadonlySet<string>,
) {
  const prior = before ?? [];
  const after = afterValue ?? [];
  if (matches(prior, after)) return true;
  const newIds = after.filter((id) => !prior.includes(id));
  if (newIds.some((id) => !allowed.has(id))) return false;
  const all = [...prior, ...newIds];
  return matches(after, all) || matches(after, all.slice(-200));
}

function acceptedSettlementRevision(state: ClaudeHostState) {
  return state.revision + (state.usageLimit ? 2 : 1);
}

function acceptedSettlementState(
  state: ClaudeHostState,
  itemId: string,
): ClaudeHostState | undefined {
  const item = state.work.find(({ id }) => id === itemId);
  if (item?.kind !== "queue" || item.status !== "dispatched") return;
  const origin = item.originRequestId;
  const prior = state.settledRequests ?? [];
  return {
    ...state,
    revision: acceptedSettlementRevision(state),
    ...(state.usageLimit && { usageLimit: null }),
    settledRequests: origin && !prior.includes(origin) ? [...prior, origin] : prior,
    work: state.work.map((other) =>
      other === item
        ? {
            ...item,
            status: "succeeded",
            usage: null,
            input:
              item.requiresAttachments && Array.isArray(item.input)
                ? item.input.filter(isQueuedAcpAttachmentReference)
                : "",
          }
        : other,
    ),
  };
}

function validQueueEffect(
  database: DatabaseSync,
  scope: string,
  before: ClaudeHostState,
  after: ClaudeHostState,
  intent: QueueStoreIntent,
  currentBoot?: string,
): boolean {
  const oldItems = new Map(before.work.map((item) => [item.id, item]));
  const newItems = new Map(after.work.map((item) => [item.id, item]));
  if (oldItems.size !== before.work.length || newItems.size !== after.work.length) return false;
  const removed = before.work.filter(({ id }) => !newItems.has(id));
  const added = after.work.filter(({ id }) => !oldItems.has(id));
  const changed = after.work.filter(
    (item) => oldItems.has(item.id) && !matches(oldItems.get(item.id), item),
  );
  const oldOrder = before.work.filter(({ id }) => newItems.has(id)).map(({ id }) => id);
  const newOrder = after.work.filter(({ id }) => oldItems.has(id)).map(({ id }) => id);
  if (intent.action !== "reorder" && !matches(oldOrder, newOrder)) return false;

  const action = intent.action;
  const control = "control" in intent ? intent.control : undefined;
  if (control && control.scope.key !== scope) return false;
  if (action === "withdraw" && (intent.withdrawalReceipt || control))
    return validControlWithdrawal(database, before, after, intent, currentBoot);
  if (action === "settle" && intent.proof.transition === "settle-delivery")
    return matches(after, acceptedSettlementState(before, intent.itemId));
  const receipt = control && readQueueControl(database, control);
  if (control && (!receipt || receipt.evidence.archivedQueueDiscard !== undefined)) return false;
  if (
    (action === "settle-codex" || action === "retire") &&
    (!isNativeQueue(intent.native) ||
      serialQueueKey(intent.native.sessionId, intent.native) !== scope)
  )
    return false;
  const metadata: readonly (keyof ClaudeHostState)[] =
    action === "normalize"
      ? [...pause, "bootId", "queueUpgradeChecked", "goal"]
      : action === "claim" || action === "handoff" || action === "reorder"
        ? []
        : action === "settle" || action === "settle-codex" || action === "retire"
          ? [...pause, "usageLimit", "goal", "automaticWorkFailures"]
          : action === "pause"
            ? [...pause, "goal"]
            : pause;
  if (!fieldsOnly(before, after, ["revision", "work", "settledRequests", ...metadata]))
    return false;
  if ((action === "pause" || action === "release") && !after.paused && before.paused) return false;
  const sessionId = scope.slice(serialQueuePrefix.length, scope.lastIndexOf(":"));
  const archiveScope = (item: ClaudeHostWork) => {
    if (control)
      return { ...control.scope, executionMode: serialQueueExecutionModes[control.scope.agent] };
    const origin = item.originRequestId
      ? personalQueueClaim(database, item.originRequestId)
      : undefined;
    const evidence = origin && readQueueFact(origin.evidence);
    if (
      !origin ||
      typeof evidence?.workspaceId !== "string" ||
      typeof evidence.executionMode !== "string"
    )
      return;
    return {
      key: scope,
      sessionId,
      workspaceId: evidence.workspaceId,
      executionMode: evidence.executionMode,
    };
  };
  const mayAdvance = (item: ClaudeHostWork) => {
    const target = archiveScope(item);
    return (
      transitionAuthority({
        kind: "queue-lifecycle",
        action: "advance",
        lifecycle: target ? queueWorkLifecycle(database, before.work, item, target) : "active",
      }).effect === "allow"
    );
  };
  const mayWithdraw = (item: ClaudeHostWork) =>
    mayWithdrawQueueItem(
      database,
      before.work,
      item,
      archiveScope(item) ?? { sessionId, workspaceId: "", executionMode: "" },
    );
  if (
    !removed.every(mayWithdraw) ||
    !changed.every((item) => {
      const prior = oldItems.get(item.id)!;
      return item.status === "cancelled" ? mayWithdraw(prior) : mayAdvance(prior);
    })
  )
    return false;
  const maySettle = new Set<string>();
  let preservesCustody = true;
  const allowSettlement = (item: ClaudeHostWork) => {
    if (!mayWithdraw(item)) preservesCustody = false;
    if (item.originRequestId) maySettle.add(item.originRequestId);
  };
  if (action === "admit") {
    const item = added[0];
    if (
      !item ||
      added.length !== 1 ||
      removed.length ||
      changed.length ||
      item.kind !== "queue" ||
      item.status !== "pending" ||
      after.work.at(-1) !== item ||
      item.dispatchedAt !== undefined ||
      item.originRequestId !== intent.requestId ||
      item.originDeviceId !== item.deviceId ||
      !receiptProvesAdmission(database, scope, intent, item)
    )
      return false;
  } else if (action === "migration") {
    if (added.length + changed.length > 1 || removed.length) return false;
    for (const item of [...added, ...changed]) {
      const prior = oldItems.get(item.id);
      if (
        item.kind !== "queue" ||
        item.status !== "pending" ||
        item.originRequestId !== intent.requestId ||
        item.originDeviceId !== item.deviceId ||
        item.dshQueueMigration?.requestId !== intent.requestId ||
        (prior ? !fieldsOnly(prior, item, ["dshQueueMigration"]) : after.work[0] !== item) ||
        !matchesMigratedCopy(database, scope, intent.requestId, item)
      )
        return false;
    }
  } else if (action === "withdraw") {
    if (!intent.proof) return false;
    if (added.length || changed.length || removed.length !== 1 || removed[0]?.id !== intent.itemId)
      return false;
    const item = removed[0];
    if (
      !item ||
      (item.status === "dispatched" && !intent.codexWithdrawal) ||
      !fieldsOnly(before, after, ["revision", "work", "settledRequests"])
    )
      return false;
    return exactWithdrawalSettlements(before, after, item);
  } else {
    if (added.length || removed.length) return false;
    for (const item of changed) {
      const prior = oldItems.get(item.id)!;
      if ("itemId" in intent && item.id !== intent.itemId) return false;
      if ("itemIds" in intent && !intent.itemIds.has(item.id)) return false;
      switch (action) {
        case "claim":
          if (
            prior.status !== "pending" ||
            item.status !== "claimed" ||
            !fieldsOnly(prior, item, ["status"])
          )
            return false;
          break;
        case "handoff":
          if (
            prior.status !== "claimed" ||
            item.status !== "dispatched" ||
            !Number.isFinite(item.dispatchedAt) ||
            !fieldsOnly(prior, item, ["status", "dispatchedAt"])
          )
            return false;
          break;
        case "release":
        case "pause":
          if (
            !fieldsOnly(prior, item, ["status"]) ||
            !(
              (prior.status === "claimed" && item.status === "pending") ||
              (action === "release" &&
                ["pending", "claimed"].includes(prior.status) &&
                item.status === "unknown")
            )
          )
            return false;
          break;
        case "normalize":
          if (
            !fieldsOnly(prior, item, ["status", "requiresUpgradeResume"]) ||
            (item.status !== prior.status &&
              (before.bootId === intent.bootId ||
                !["claimed", "dispatched"].includes(prior.status) ||
                !["pending", "unknown"].includes(item.status))) ||
            (item.requiresUpgradeResume && !prior.requiresUpgradeResume)
          )
            return false;
          break;
        case "resume":
          if (!fieldsOnly(prior, item, ["requiresUpgradeResume"]) || item.requiresUpgradeResume)
            return false;
          break;
        case "edit":
          if (
            prior.status !== "pending" ||
            item.editedByDeviceId !== control?.deviceId ||
            !fieldsOnly(prior, item, [
              "input",
              "requiresAttachments",
              "originRequestId",
              "editedByDeviceId",
              "dshQueueMigration",
            ]) ||
            (item.originRequestId !== prior.originRequestId &&
              item.originRequestId !== control?.requestId)
          )
            return false;
          if (
            control &&
            receipt &&
            !matches(receipt.result.queuedSubmission, {
              id: item.id,
              requestId: item.requestId,
              clientUserMessageId: item.originRequestId,
              status: "pending",
            })
          )
            return false;
          if (
            control &&
            !isNativeQueue(control.scope) &&
            readQueuePrivateEvidence(database, item, {
              ...control.scope,
              executionMode: serialQueueExecutionModes[control.scope.agent],
            }).status !== "verified"
          )
            return false;
          allowSettlement(prior);
          break;
        case "withdraw-worker":
          const origin = intent.origins.get(item.id);
          const row = origin ? personalQueueClaim(database, origin) : undefined;
          const evidence = row && readQueueFact(row.evidence);
          const result = row && readQueueFact(row.result);
          const sessionId = scope.slice(serialQueuePrefix.length, scope.lastIndexOf(":"));
          const workerReceipt = origin ? intent.receipts.get(origin) : undefined;
          const attempt = personalQueueClaim(database, item.requestId);
          const attemptReceipt = intent.receipts.get(item.requestId);
          if (
            !origin ||
            !row ||
            row.session_id !== sessionId ||
            row.device_id !== prior.originDeviceId ||
            evidence?.operation !== "queue-add" ||
            ![REMOTE_ERROR_CODES.workerRemoved, REMOTE_ERROR_CODES.delegationPaused].includes(
              item.withdrawnBy as
                | typeof REMOTE_ERROR_CODES.workerRemoved
                | typeof REMOTE_ERROR_CODES.delegationPaused,
            ) ||
            !validWorkerWithdrawalReceipt(row, workerReceipt, origin, item.withdrawnBy) ||
            (attempt?.phase === "prepared"
              ? !validWorkerWithdrawalReceipt(
                  attempt,
                  attemptReceipt,
                  item.requestId,
                  item.withdrawnBy,
                )
              : attemptReceipt !== undefined) ||
            !["pending", "claimed"].includes(prior.status) ||
            prior.dispatchedAt !== undefined ||
            prior.outcomeUnconfirmed ||
            item.status !== "cancelled" ||
            item.input !== "" ||
            !fieldsOnly(prior, item, ["status", "input", "withdrawnBy"])
          )
            return false;
          maySettle.add(origin);
          allowSettlement(prior);
          break;
        case "activate":
          if (
            !fieldsOnly(prior, item, [
              "status",
              "input",
              "requestId",
              "dispatchedAt",
              "requiresUpgradeResume",
              "outcomeUnconfirmed",
            ]) ||
            !["pending", "claimed", "dispatched", "unknown"].includes(prior.status) ||
            !["pending", "succeeded", "cancelled"].includes(item.status) ||
            (item.status !== "succeeded" && !matches(item.input, prior.input))
          )
            return false;
          if (
            !hasActivationWork(database) ||
            !knowsActivationWork(database, "queue", scope, activationQueueKey(prior))
          )
            return false;
          if (item.status === "succeeded") {
            const row = personalQueueClaim(database, prior.requestId);
            const evidence = row && readQueueFact(row.evidence);
            const result = row && readQueueFact(row.result);
            const sessionId = scope.slice(serialQueuePrefix.length, scope.lastIndexOf(":"));
            if (
              row?.phase !== "resolved" ||
              row.claim_version !== 1 ||
              row.session_id !== sessionId ||
              row.device_id !== prior.deviceId ||
              evidence?.operation !== "send" ||
              evidence.executionMode !== "antigravity-acp-managed" ||
              controlAttemptResult(result, {
                sessionId,
                deviceId: prior.deviceId,
                requestId: prior.requestId,
              }) !== "accepted" ||
              item.input !== ""
            )
              return false;
            allowSettlement(prior);
          }
          break;
        case "settle-codex":
        case "settle":
        case "retire":
          if (
            !["claimed", "dispatched", "unknown", "pending"].includes(prior.status) ||
            !fieldsOnly(prior, item, [
              "status",
              "input",
              "requestId",
              "dispatchedAt",
              "usage",
              "outcomeUnconfirmed",
              "usageAccounted",
            ]) ||
            (["pending", "unknown"].includes(item.status)
              ? !matches(item.input, prior.input)
              : !matches(
                  item.input,
                  (action === "settle" || action === "settle-codex") &&
                    item.status === "succeeded" &&
                    prior.requiresAttachments &&
                    Array.isArray(prior.input)
                    ? prior.input.filter(isQueuedAcpAttachmentReference)
                    : "",
                )) ||
            (item.requestId !== prior.requestId && item.status !== "pending") ||
            (action === "retire" && (prior.status !== "unknown" || item.status !== "cancelled"))
          )
            return false;
          if (!["pending", "unknown"].includes(item.status)) allowSettlement(prior);
          break;
        default:
          return false;
      }
    }
    if (action === "reorder") {
      const { scope, request } = intent.control;
      const requested = request.queuedSubmissionIds;
      if (!Array.isArray(requested) || !requested.every((id) => typeof id === "string"))
        return false;
      const held = heldAgyDraftIds(database, before.work, before.work, {
        ...scope,
        executionMode: serialQueueExecutionModes[scope.agent],
      });
      const reordered = serialQueueReorder(before.work, requested, intent.nativePrefix, ({ id }) =>
        held.has(id),
      );
      if (!reordered || !matches(reordered.work, after.work)) return false;
    }
  }
  return (
    preservesCustody &&
    (action !== "normalize" || after.bootId === before.bootId || after.bootId === intent.bootId) &&
    (action !== "pause" || before.paused === after.paused || after.paused) &&
    validSettledRequests(before.settledRequests, after.settledRequests, maySettle)
  );
}

/** Re-read the stored row and own the only path from a verified draft to SQLite. */
export function beginQueueStoreCommit(
  database: DatabaseSync,
  scope: string,
  previous: string | undefined,
  initial: ClaudeHostState,
  currentBoot?: () => string | undefined,
) {
  if (!database.isTransaction) throw refusals();
  const serial = scope.startsWith(serialQueuePrefix);
  const current = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(scope);
  let verified =
    previous ?? JSON.stringify(serial ? freshClaudeHostState(initial.bootId) : initial);
  let persisted = serial ? queueRecord(verified) : undefined;
  if (
    current?.record !== previous ||
    (persisted
      ? !matches(persisted, initial)
      : previous === undefined
        ? initial.work.length !== 0 || (initial.settledRequests?.length ?? 0) !== 0
        : !matches(JSON.parse(previous), initial))
  )
    throw refusals();
  const live = serial ? captureManagedWriteEpoch(database) : () => database.isTransaction;
  const checks: (() => boolean)[] = [];
  const scheduleCommits: QueueScheduleCommit[] = [];
  const schedulePermits = new WeakSet<TransitionPermit>();
  let settlement: ReturnType<typeof consumeQueueSettlementPermit> | undefined;
  let actionRequestId: string | undefined;
  let lastStage = live;
  let stageNumber = 0;
  let committed = false;
  let afterCommit: (() => void) | undefined;
  let withdrawal: QueueWithdrawalCommit | undefined;
  let workerWithdrawal: Extract<QueueStoreIntent, { action: "withdraw-worker" }> | undefined;
  function stage(state: ClaudeHostState, intent?: QueueStoreIntent) {
    if (committed || !live() || !lastStage()) throw refusals();
    const record = JSON.stringify(state);
    const receipt = intent?.action === "withdraw" ? intent.withdrawalReceipt : undefined;
    if (intent?.action === "withdraw-worker") workerWithdrawal = intent;
    if (receipt && (!persisted || withdrawal)) throw refusals();
    const needsDelta =
      intent?.action === "reorder" || intent?.action === "withdraw" || intent?.action === "settle";
    if (record === verified && !needsDelta) return;
    if (persisted) {
      const before = persisted;
      const after = queueRecord(record);
      const changed = !fieldsOnly(before, after, ["revision"]);
      const revision = before.revision;
      const nextRevision = after.revision;
      const revisionLimit =
        intent?.action === "settle" && intent.proof.transition === "settle-delivery"
          ? acceptedSettlementRevision(before)
          : revision + (intent?.action === "normalize" ? 2 : 1);
      if (
        nextRevision < revision ||
        nextRevision > revisionLimit ||
        (changed &&
          intent?.action !== "normalize" &&
          intent?.action !== "settle" &&
          nextRevision !== revision + 1)
      )
        throw refusals();
      if (changed || needsDelta) {
        const valid =
          intent && validQueueEffect(database, scope, before, after, intent, currentBoot?.());
        if (!valid) throw refusals();
        if (intent.action === "claim" || intent.action === "handoff") {
          if (schedulePermits.has(intent.permit)) throw refusals();
          schedulePermits.add(intent.permit);
          const schedule = consumeQueueSchedulePermit(database, scope, before, intent);
          checks.push(schedule.verify);
          scheduleCommits.push(schedule);
        } else if (intent.action === "settle") {
          if (settlement) throw refusals();
          settlement = consumeQueueSettlementPermit(
            database,
            scope,
            before,
            after,
            intent.itemId,
            intent.proof,
          );
        } else if (intent.action === "settle-codex" || intent.action === "retire")
          checks.push(consumeNativeQueueEffect(database, scope, before, after, intent));
        else if (intent.action === "withdraw" && intent.proof) {
          if (intent.itemId !== intent.proof.itemId) throw refusals();
          consumeQueueRefusedWithdrawal(database, scope, before, intent.proof);
        }
        const stagedIntent =
          intent.action === "withdraw" && intent.withdrawalReceipt
            ? {
                ...structuredClone({ ...intent, withdrawalReceipt: undefined }),
                withdrawalReceipt: {
                  ...intent.withdrawalReceipt,
                  receipt: structuredClone(intent.withdrawalReceipt.receipt),
                },
              }
            : structuredClone(intent);
        checks.push(() =>
          validQueueEffect(database, scope, before, after, stagedIntent, currentBoot?.()),
        );
        if (stagedIntent.action === "withdraw" && stagedIntent.withdrawalReceipt) {
          const {
            withdrawalReceipt: { binding, receipt, attachment },
            control,
            itemId,
          } = stagedIntent;
          const original = before.work.find(({ id }) => id === itemId)!;
          withdrawal = {
            before,
            binding,
            attachment,
            receipt,
            record,
            original,
            scope: control!.scope,
          };
        }
      }
      if (intent && intent.action !== "normalize") {
        const requestId =
          intent.action === "admit"
            ? intent.requestId
            : "control" in intent
              ? intent.control?.requestId
              : undefined;
        if (actionRequestId !== undefined && requestId !== actionRequestId) throw refusals();
        actionRequestId = requestId;
      }
      persisted = after;
      lastStage = captureManagedWriteEpoch(database);
    }
    verified = record;
    stageNumber++;
  }
  return {
    preimage() {
      const stage = stageNumber;
      return verifyQueuePreimage(
        database,
        scope,
        () => !committed && stage === stageNumber && live() && lastStage(),
        verified,
      );
    },
    stage(state: ClaudeHostState, intent?: QueueStoreIntent) {
      try {
        stage(state, intent);
      } catch (error) {
        abortQueueWriteAction(database, scope);
        throw error;
      }
    },
    commit() {
      if (committed) throw refusals();
      committed = true;
      try {
        return completeQueueWriteAction(database, scope, actionRequestId, () => {
          if (!live() || !lastStage() || !checks.every((check) => check()) || !lastStage())
            throw refusals();
          if (withdrawal)
            return commitQueueWithdrawal(database, scope, previous, verified, withdrawal);
          const write = () => {
            if (workerWithdrawal) {
              for (const receipt of workerWithdrawal.receipts.values())
                finishControlReceiptInTransaction(database, receipt, "withdrawal");
            }
            const written = writeQueueStoreRecord(database, scope, previous, verified);
            if (scheduleCommits.length)
              afterCommit = () => scheduleCommits.forEach(({ consume }) => consume());
            return written;
          };
          if (!settlement) return write();
          const operation = settlement;
          return withQueueWriteAction(database, () => {
            if (!operation.check(false)) throw refusals();
            operation.writeReceipt();
            const written = write();
            const verify = () => {
              if (!operation.check(true)) throw refusals();
            };
            verify();
            requireManagedWriteOnCommit(database, verify);
            return written;
          });
        });
      } catch (error) {
        scheduleCommits.forEach(({ release }) => release());
        throw error;
      }
    },
    afterCommit() {
      const callback = afterCommit;
      afterCommit = undefined;
      callback?.();
    },
  };
}

const queueCommitTickets = new WeakMap<
  object,
  {
    database: DatabaseSync;
    sessionId: string;
    before: string | null;
    after: string | null;
  }
>();

function consumeQueueCommitTicket(
  ticket: object,
  database: DatabaseSync,
  id: string,
  before: string | null,
  after: string | null,
): boolean {
  const issued = queueCommitTickets.get(ticket);
  if (
    !database.isTransaction ||
    issued?.database !== database ||
    issued.sessionId !== id ||
    issued.before !== before ||
    issued.after !== after
  )
    return false;
  return queueCommitTickets.delete(ticket);
}

const commitQueueRow = registerManagedCommitter("claude_host_states", consumeQueueCommitTicket);

function writeQueueStoreRecord(
  database: DatabaseSync,
  sessionId: string,
  previous: string | undefined,
  record: string,
  afterWrite?: () => void,
): boolean {
  if (record === previous) return false;
  const ticket = Object.freeze({});
  queueCommitTickets.set(ticket, { database, sessionId, before: previous ?? null, after: record });
  database.exec("SAVEPOINT managed_queue_row");
  try {
    commitQueueRow(database, sessionId, previous ?? null, record, ticket);
    if (
      database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(sessionId)
        ?.record !== record
    )
      throw refusals();
    afterWrite?.();
    database.exec("RELEASE managed_queue_row");
    return true;
  } catch (error) {
    if (database.isTransaction)
      database.exec("ROLLBACK TO managed_queue_row; RELEASE managed_queue_row");
    throw error;
  } finally {
    queueCommitTickets.delete(ticket);
  }
}

/** Policy and withdrawal owners already hold a ledger transaction with the original row locked. */
export function commitQueueStoreChange(
  database: DatabaseSync,
  scope: string,
  previous: string,
  state: ClaudeHostState,
  intent: QueueStoreIntent,
): void {
  const commit = beginQueueStoreCommit(
    database,
    scope,
    previous,
    JSON.parse(previous) as ClaudeHostState,
  );
  commit.stage(state, intent);
  if (!commit.commit()) throw refusals();
}

export function deleteQueueStoreRecord(database: DatabaseSync, sessionId: string): void {
  if (sessionId.startsWith(serialQueuePrefix)) throw refusals();
  const current = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(sessionId)?.record;
  if (typeof current !== "string") return;
  const ticket = Object.freeze({});
  queueCommitTickets.set(ticket, { database, sessionId, before: current, after: null });
  database.exec("SAVEPOINT managed_queue_delete");
  try {
    commitQueueRow(database, sessionId, current, null, ticket);
    if (database.prepare("SELECT 1 FROM claude_host_states WHERE session_id=?").get(sessionId))
      throw refusals();
    database.exec("RELEASE managed_queue_delete");
  } catch (error) {
    if (database.isTransaction)
      database.exec("ROLLBACK TO managed_queue_delete; RELEASE managed_queue_delete");
    throw error;
  } finally {
    queueCommitTickets.delete(ticket);
  }
}
