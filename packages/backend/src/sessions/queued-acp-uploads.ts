import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { z } from "zod";
import {
  checkedAcpPrompt,
  checkedQueuedAcpPrompt,
  queuedAcpUploadFingerprint,
  hostAttachmentRoots,
  queuedAcpPrompt,
  readHostAttachment,
  type QueuedAcpDispatch,
} from "../acp-prompt-attachments";
import { readBytes } from "../files";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { queueFact } from "./queue-evidence-row";
import { belongsToScheduledSend, type ScheduledSend } from "./scheduled-send-proof";
import { transitionAuthority } from "./transition-authority";
import {
  uploadEvidenceSubject,
  writeQueuedUploadEvidence,
  type UploadWrite,
} from "./queued-upload-write";

import { serialQueueMode } from "./validate/serial-queue";
import { dispatchLineageVerified, personalQueueClaim } from "./queue-dispatch-lineage";
import { controlAttemptResult, hasControlRefusalCounterevidence } from "./control-attempt-facts";
import { readQueueFact } from "./queue-evidence-row";
import {
  serialPersonalQueueIsVerified,
  type QueuedWithdrawalProof,
} from "./personal-queue-attempt-facts";

type Owner = { sessionId: string; deviceId: string; requestId: string };
type Binding = Owner & { workspaceId: string; itemId: string; attempt: string; mode: string };
type QueueUploadScope = { sessionId: string; workspaceId: string };
type QueueUploadItem = {
  id: string;
  requestId: string;
  deviceId: string;
  originRequestId?: string;
  originDeviceId?: string;
};

const queuedReceipt = z.object({
  found: z.literal(true),
  requestId: z.uuid(),
  sessionId: z.string().min(1).max(256),
  status: z.literal("accepted"),
  operation: z.enum(["queue-add", "send"]),
  executionMode: z.string().refine(serialQueueMode),
  workspaceId: z.string(),
  ack: z.object({ queuedSubmission: z.object({ id: z.uuid() }) }),
});
const requestFile = z.object({
  schemaVersion: z.literal(1),
  requests: z.array(
    z.object({
      deviceId: z.string(),
      sessionId: z.string(),
      requestId: z.string(),
      ids: z.array(z.string()),
      fingerprint: z.string(),
      settled: z.boolean(),
    }),
  ),
});
const indexFile = z.array(
  z.object({
    deviceId: z.string(),
    sessionId: z.string(),
    id: z.string(),
    mime: z.string(),
    name: z.string(),
    size: z.number(),
    version: z.string(),
  }),
);

function readIndex(root: string, name: string): unknown {
  return JSON.parse(readBytes(join(root, name), 32 * 1024 * 1024).toString("utf8"));
}

// An ID and matching bytes in a different upload directory are not proof of ownership.
function verifyQueuedUploads(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  owner: Owner,
  input: unknown,
) {
  const parts = checkedAcpPrompt(input, queuedAcpPrompt);
  const ids = parts.flatMap((part) => (part.type === "text" ? [] : [part.id]));
  const text = parts[0]?.type === "text" ? parts[0].text : "";
  const fingerprint = queuedAcpUploadFingerprint(ids, text);
  const matches: string[] = [];
  for (const root of new Set(hostAttachmentRoots(dataDir, environment))) {
    let requests;
    try {
      requests = requestFile.parse(readIndex(root, "requests.json")).requests;
    } catch {
      continue;
    }
    const owned = requests.filter(
      (entry) =>
        entry.requestId === owner.requestId &&
        entry.deviceId === owner.deviceId &&
        entry.sessionId === owner.sessionId,
    );
    if (!owned.length) continue;
    if (
      owned.length !== 1 ||
      owned[0].settled ||
      owned[0].fingerprint !== fingerprint ||
      !isDeepStrictEqual(owned[0].ids, ids)
    )
      throw new Error("attachment_changed");
    matches.push(root);
  }
  if (matches.length !== 1) throw new Error("attachment_changed");
  const [root] = matches;
  try {
    const index = indexFile.parse(readIndex(root, "index.json"));
    for (const part of parts) {
      if (part.type === "text") continue;
      const found = index.filter((row) => row.id === part.id);
      if (
        found.length !== 1 ||
        found[0].deviceId !== owner.deviceId ||
        found[0].sessionId !== owner.sessionId ||
        found[0].size !== part.size ||
        found[0].version !== part.version ||
        found[0].mime !== part.mime ||
        found[0].name !== part.name
      )
        throw new Error("attachment_changed");
      readHostAttachment([root], part);
    }
  } catch {
    throw new Error("attachment_changed");
  }
  return root;
}

// Keep the admission result immutable on replay. The receipt's private evidence
// follows the actual attempt (which can change) and the actual native turn.
const boundReceipt = `
  request_id=? AND session_id=? AND device_id=? AND phase='resolved'
  AND json_extract(evidence,'$.workspaceId')=? AND json_extract(evidence,'$.executionMode')=?
  AND json_extract(evidence,'$.operation') IN ('send','queue-add')
  AND json_type(result,'$.accepted')='true'
  AND json_extract(result,'$.queuedSubmission.id')=?
  AND json_extract(result,'$.queuedSubmission.clientUserMessageId')=request_id`;
const keys = (b: Binding) => [
  b.requestId,
  b.sessionId,
  b.deviceId,
  b.workspaceId,
  b.mode,
  b.itemId,
];

export type QueuedUploadWithdrawal = Readonly<{ proof: QueuedWithdrawalProof }>;

const withdrawalWrites = new WeakMap<
  QueuedUploadWithdrawal,
  {
    database: DatabaseSync;
    origin: string;
    receipt: { request_id?: unknown; evidence?: unknown };
    value: Record<string, unknown>;
  }
>();

export function commitQueuedUploadWithdrawal(
  database: DatabaseSync,
  plan: QueuedUploadWithdrawal,
): void {
  const pending = withdrawalWrites.get(plan);
  if (pending?.database !== database || !database.isTransaction)
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  withdrawalWrites.delete(plan);
  writeUploadObservation(database, {
    action: "attachment-withdrawn",
    origin: pending.origin,
    receipt: pending.receipt,
    value: pending.value,
  });
}

export function withdrawQueuedUploads(
  database: DatabaseSync,
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  b: Binding,
  input: unknown,
  withdrawal: { requestId: string; work: readonly Record<string, unknown>[] },
) {
  // Removing the queue row would remove the independent reference list.
  try {
    verifyQueuedUploads(dataDir, environment, b, checkedQueuedAcpPrompt(input));
  } catch {
    return REMOTE_ERROR_CODES.attachmentChangedDetail;
  }
  const scope = { sessionId: b.sessionId, workspaceId: b.workspaceId, executionMode: b.mode };
  const receipt = database
    .prepare(`SELECT request_id, evidence, json_extract(result,'$.queuedSubmission.requestId') AS id
    FROM managed_commands WHERE ${boundReceipt}`)
    .get(...keys(b));
  const initial = receipt?.id;
  const prior = typeof receipt?.evidence === "string" && readQueueFact(receipt.evidence);
  const current = withdrawal.work.find(
    (item) => item.id === b.itemId && item.requestId === b.attempt,
  );
  if (
    typeof initial !== "string" ||
    !prior ||
    Object.hasOwn(prior, "queuedSubmission") ||
    !current ||
    current.originRequestId !== b.requestId ||
    !serialPersonalQueueIsVerified(database, withdrawal.work, current, scope) ||
    personalQueueClaim(database, b.attempt) ||
    !dispatchLineageVerified(database, b.itemId, [initial], b.attempt, scope, b.deviceId)
  )
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  const proof = {
    originRequestId: b.requestId,
    itemId: b.itemId,
    initialRequestId: initial,
    attemptRequestId: b.attempt,
  } satisfies QueuedWithdrawalProof;
  const marker = {
    id: b.itemId,
    requestId: b.attempt,
    status: "cancelled",
    withdrawalRequestId: withdrawal.requestId,
  };
  const plan = Object.freeze({ proof: Object.freeze(proof) });
  withdrawalWrites.set(plan, {
    database,
    origin: b.requestId,
    receipt: receipt!,
    value: { ...prior, queuedSubmission: marker },
  });
  return plan;
}

function writeUploadObservation(
  database: DatabaseSync,
  {
    action,
    origin,
    receipt,
    value,
  }: {
    action: UploadWrite;
    origin: string | undefined;
    receipt: { request_id?: unknown; evidence?: unknown };
    value: Record<string, unknown>;
  },
) {
  if (!origin || typeof receipt.request_id !== "string" || typeof receipt.evidence !== "string")
    throw new Error("control-outcome-unconfirmed");
  const change = {
    action,
    requestId: receipt.request_id,
    before: receipt.evidence,
    after: JSON.stringify(value),
  };
  const decision = transitionAuthority({
    kind: "queue-evidence-write",
    subject: uploadEvidenceSubject(change),
    expectedOwner: origin,
    visibleOwner: receipt.request_id,
    write: action,
  });
  if (decision.effect !== "allow-queue-evidence-write")
    throw new Error("control-outcome-unconfirmed");
  writeQueuedUploadEvidence(database, change, decision.permit);
}

/** Pin evidence is updated only for the exact durable attempt and native turn. */
function commitUploadTransition(
  dataDir: string,
  b: Binding,
  request: ScheduledSend,
  turnId: string,
  action: "dispatched" | "completed",
): void {
  const database = openManagedLedger(dataDir, false, action === "completed" ? 100 : 3000);
  if (!database) throw new Error("receipt-unavailable");
  try {
    beginManagedLedgerWrite(database);
    const origin = database
      .prepare(`SELECT request_id, evidence,
      json_extract(result,'$.queuedSubmission.requestId') AS initialAttempt
      FROM managed_commands WHERE ${boundReceipt}`)
      .get(...keys(b));
    const attempt = personalQueueClaim(database, b.attempt);
    const originEvidence = typeof origin?.evidence === "string" && readQueueFact(origin.evidence);
    const attachment = originEvidence ? queueFact(originEvidence.queuedSubmission) : null;
    const attemptEvidence = attempt && readQueueFact(attempt.evidence);
    const scope = {
      operation: "send",
      requestId: b.attempt,
      sessionId: b.sessionId,
      deviceId: b.deviceId,
      executionMode: b.mode,
      workspaceId: b.workspaceId,
      runtimeBootId: request.runtimeBootId,
      expectedRevision: request.expectedRevision,
    };
    if (
      typeof origin?.request_id !== "string" ||
      typeof origin.initialAttempt !== "string" ||
      !originEvidence ||
      !attempt ||
      attempt.claim_version !== 1 ||
      !belongsToScheduledSend(attempt, attemptEvidence, request, scope) ||
      hasControlRefusalCounterevidence(attemptEvidence, scope) ||
      !dispatchLineageVerified(
        database,
        b.itemId,
        [origin.initialAttempt],
        b.attempt,
        scope,
        b.deviceId,
      )
    )
      throw new Error("control-outcome-unconfirmed");
    if (action === "dispatched") {
      if (Object.hasOwn(originEvidence, "queuedSubmission") || attempt.phase !== "dispatched")
        throw new Error("control-outcome-unconfirmed");
    } else if (
      attachment?.id !== b.itemId ||
      attachment.requestId !== b.attempt ||
      attachment.turnId !== turnId ||
      !["dispatched", "completed"].includes(String(attachment.status)) ||
      attempt.phase !== "resolved" ||
      controlAttemptResult(readQueueFact(attempt.result), scope) !== "accepted"
    )
      throw new Error("control-outcome-unconfirmed");
    if (attachment?.status !== "completed") {
      const next = {
        ...originEvidence,
        queuedSubmission: { id: b.itemId, requestId: b.attempt, turnId, status: action },
      };
      writeUploadObservation(database, {
        action: action === "dispatched" ? "attachment-started" : "attachment-ended",
        origin: b.requestId,
        receipt: origin,
        value: next,
      });
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

/* write-port: queued-upload-evidence */
export function queuedUploadDispatch(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  b: Binding,
  request: ScheduledSend,
): QueuedAcpDispatch & { accepted(): void } {
  if (
    request.requestId !== b.attempt ||
    request.sessionId !== b.sessionId ||
    request.deviceId !== b.deviceId
  )
    throw new Error("control-outcome-unconfirmed");
  const exactRequest = structuredClone(request);
  if (!("input" in exactRequest)) throw new Error("invalid_attachments");
  const root = verifyQueuedUploads(dataDir, environment, b, exactRequest.input);
  const expected = exactRequest.input;
  let started: string | undefined;
  let confirmed = false;
  let terminal = false;
  return {
    root,
    verify(current) {
      if (
        !isDeepStrictEqual(expected, current) ||
        verifyQueuedUploads(dataDir, environment, b, current) !== root
      )
        throw new Error("attachment_changed");
    },
    started(turnId) {
      if (!turnId || started) throw new Error("control-outcome-unconfirmed");
      commitUploadTransition(dataDir, b, exactRequest, turnId, "dispatched");
      started = turnId;
    },
    accepted() {
      confirmed = true;
      if (terminal && started) this.ended(started);
    },
    ended(turnId) {
      if (!started || turnId !== started) return;
      // A very short turn can finish before send() returns. It must not
      // clear an uncertain dispatch, even if a native frame was observed.
      terminal = true;
      if (!confirmed) return;
      try {
        commitUploadTransition(dataDir, b, exactRequest, turnId, "completed");
      } catch {
        // Never let a storage failure tear down the ACP reader or release an unproven pin.
        process.emitWarning("Queued ACP completion unavailable", { code: "ACP_QUEUE_RECEIPT" });
      }
    },
  };
}

function queuedUploadCompletion(
  dataDir: string,
  receipt: { requestId: string; sessionId: string; workspaceId: string; executionMode: string },
  itemId: string,
) {
  return withManagedLedgerReader(dataDir, (db) =>
    db
      .prepare(`
    SELECT json_extract(evidence,'$.queuedSubmission.status') AS status,
           json_extract(evidence,'$.queuedSubmission.turnId') AS turnId
    FROM managed_commands WHERE request_id=? AND session_id=? AND phase='resolved'
      AND json_extract(evidence,'$.workspaceId')=? AND json_extract(evidence,'$.executionMode')=?
      AND json_extract(evidence,'$.queuedSubmission.id')=?
      AND json_extract(result,'$.queuedSubmission.id')=?
      AND json_extract(result,'$.queuedSubmission.clientUserMessageId')=request_id
      AND json_type(evidence,'$.queuedSubmission.requestId')='text'`)
      .get(
        receipt.requestId,
        receipt.sessionId,
        receipt.workspaceId,
        receipt.executionMode,
        itemId,
        itemId,
      ),
  );
}

export function queuedAcpUploadsEnabled(environment: NodeJS.ProcessEnv): boolean {
  return environment.AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS === "1";
}

export function queuedUploadAdmissionVerifier(dataDir: string, environment: NodeJS.ProcessEnv) {
  return (sessionId: string, request: { requestId: string; deviceId?: string }, input: unknown) => {
    if (!Array.isArray(input)) return;
    if (!queuedAcpUploadsEnabled(environment)) throw new Error("attachments_unavailable");
    if (!request.deviceId) throw new Error("invalid_attachments");
    verifyQueuedUploads(
      dataDir,
      environment,
      { sessionId, deviceId: request.deviceId, requestId: request.requestId },
      checkedQueuedAcpPrompt(input),
    );
  };
}

export function queuedUploadBinding(
  scope: QueueUploadScope,
  mode: string,
  item: QueueUploadItem,
): Binding {
  if (!item.originRequestId || item.originDeviceId !== item.deviceId)
    throw new Error("invalid_attachments");
  return {
    workspaceId: scope.workspaceId,
    mode,
    sessionId: scope.sessionId,
    deviceId: item.originDeviceId,
    requestId: item.originRequestId,
    itemId: item.id,
    attempt: item.requestId,
  };
}

/** Attachment pins belong to the original enqueue, never to a replaceable dispatch attempt. */
export function projectQueuedUploadReceipt(dataDir: string, value: unknown) {
  if (!value || typeof value !== "object") return value;
  const receipt = queuedReceipt.safeParse(value).data;
  if (!receipt) return value;
  // Read by the authenticated receipt, even after the catalog row has gone away.
  const proof = queuedUploadCompletion(dataDir, receipt, receipt.ack.queuedSubmission.id);
  if (proof?.status === "completed" && typeof proof.turnId === "string" && proof.turnId)
    return { ...value, turnId: proof.turnId, completionObserved: true };
  if (proof?.status === "cancelled" && proof.turnId === null)
    return { ...value, completionObserved: true, turnId: null };
  return value;
}

/** Acknowledging the enqueue does not settle the original native turn. */
export function hasUnfinishedQueuedUpload(
  dataDir: string,
  sessionId: string,
  executionMode: string,
): boolean {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          // Older ledgers could not store queued upload evidence.
          if (
            !db
              .prepare("SELECT 1 FROM pragma_table_info('managed_commands') WHERE name='evidence'")
              .get()
          )
            return false;
          return !!db
            .prepare(`
            SELECT 1 FROM managed_commands WHERE session_id=? AND phase='resolved'
              AND json_extract(evidence,'$.executionMode')=?
              AND json_extract(evidence,'$.queuedSubmission.status')='dispatched'
            LIMIT 1`)
            .get(sessionId, executionMode);
        },
        "no-wait",
      ) ?? false
    );
  } catch {
    // An unreadable ledger cannot establish that the preceding turn ended.
    return true;
  }
}
