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
import { openManagedLedger, withManagedLedgerReader } from "../managed-ledger";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";

import { serialQueueMode } from "./validate/serial-queue";
import { dispatchLineageVerified, personalQueueClaim } from "./queue-dispatch-lineage";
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
  const initial = database
    .prepare(`SELECT json_extract(result,'$.queuedSubmission.requestId') AS id
    FROM managed_commands WHERE ${boundReceipt}`)
    .get(...keys(b))?.id;
  const current = withdrawal.work.find(
    (item) => item.id === b.itemId && item.requestId === b.attempt,
  );
  if (
    typeof initial !== "string" ||
    !current ||
    !serialPersonalQueueIsVerified(database, withdrawal.work, current, scope) ||
    personalQueueClaim(database, b.attempt) ||
    !dispatchLineageVerified(database, b.itemId, [initial], b.attempt, scope, b.deviceId)
  )
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  authorizeQueueEvidenceWrite(
    "attachment",
    b.requestId,
    current.originRequestId === b.requestId ? b.requestId : "",
    [b, withdrawal.requestId, initial, "cancelled"],
  );
  const changed = database
    .prepare(`UPDATE managed_commands
    SET evidence=json_set(evidence,'$.queuedSubmission',json_object(
      'id',?,'requestId',?,'status','cancelled','withdrawalRequestId',?))
    WHERE ${boundReceipt} AND json_type(evidence,'$.queuedSubmission') IS NULL`)
    .run(b.itemId, b.attempt, withdrawal.requestId, ...keys(b));
  if (changed.changes !== 1) throw new Error("control-outcome-unconfirmed");
  return {
    originRequestId: b.requestId,
    itemId: b.itemId,
    initialRequestId: initial,
    attemptRequestId: b.attempt,
  } satisfies QueuedWithdrawalProof;
}

export function queuedUploadDispatch(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  b: Binding,
  input: unknown[],
): QueuedAcpDispatch & { accepted(): void } {
  const root = verifyQueuedUploads(dataDir, environment, b, input);
  const expected = structuredClone(input);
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
      const db = openManagedLedger(dataDir);
      if (!db) throw new Error("receipt-unavailable");
      try {
        authorizeQueueEvidenceWrite("attachment", b.requestId, b.requestId, [
          b,
          turnId,
          "dispatched",
        ]);
        const changed = db
          .prepare(`UPDATE managed_commands
          SET evidence=json_set(evidence,'$.queuedSubmission',
            json_object('id',?,'requestId',?,'turnId',?,'status','dispatched'))
          WHERE ${boundReceipt} AND json_type(evidence,'$.queuedSubmission') IS NULL`)
          .run(b.itemId, b.attempt, turnId, ...keys(b));
        if (changed.changes !== 1) throw new Error("control-outcome-unconfirmed");
        started = turnId;
      } finally {
        db.close();
      }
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
        const db = openManagedLedger(dataDir, false, 100);
        if (!db) return;
        try {
          authorizeQueueEvidenceWrite("attachment", b.requestId, b.requestId, [
            b,
            turnId,
            "completed",
          ]);
          db.prepare(`UPDATE managed_commands
            SET evidence=json_set(evidence,'$.queuedSubmission.status','completed')
            WHERE ${boundReceipt}
              AND json_extract(evidence,'$.queuedSubmission.id')=?
              AND json_extract(evidence,'$.queuedSubmission.requestId')=?
              AND json_extract(evidence,'$.queuedSubmission.turnId')=?
              AND json_extract(evidence,'$.queuedSubmission.status')='dispatched'`).run(
            ...keys(b),
            b.itemId,
            b.attempt,
            turnId,
          );
        } finally {
          db.close();
        }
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

export function verifyQueuedUploadAdmission(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  sessionId: string,
  request: { requestId: string; deviceId?: string },
  input: unknown,
) {
  if (!Array.isArray(input)) return;
  if (!queuedAcpUploadsEnabled(environment)) throw new Error("attachments_unavailable");
  if (!request.deviceId) throw new Error("invalid_attachments");
  verifyQueuedUploads(
    dataDir,
    environment,
    { sessionId, deviceId: request.deviceId, requestId: request.requestId },
    checkedQueuedAcpPrompt(input),
  );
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
