import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { validClaudeDeviceId } from "./managed-control-device";
import { dshNativeQueueContent } from "./serial-queue-input";
import { serialQueueKey } from "./serial-queue-requests";
import { replacementDispatchId } from "./scheduled-send-proof";
import { dispatchLineageVerified, unwrittenQueueClaim } from "./queue-dispatch-lineage";
import { queueFact, readQueueFact } from "./queue-evidence-row";
import { readQueuePrivateEvidence } from "./queue-private-evidence";
import { controlReceiptFingerprint, stableJson } from "./control-fingerprint";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasMalformedCompletionEvidence,
  matchesControlAttemptScope,
} from "./control-attempt-facts";

export type DshQueueMigrationScope = {
  sessionId: string;
  nativeId: string;
  workspaceId: string;
  key: string;
};

const id = z.string().min(1).max(256);
const cursor = z.number().int().nonnegative();
const signature = z.string().regex(/^[a-f0-9]{64}$/);
const nativeQueueReceipt = z.object({
  id,
  requestId: z.never().optional(),
  clientUserMessageId: z.never().optional(),
});
const copyShape = z
  .strictObject({
    id,
    requestId: z.uuid(),
    position: cursor,
    cursor,
    signature,
    content: dshNativeQueueContent,
  })
  .refine(({ content }) => Buffer.byteLength(JSON.stringify(content)) <= 256 * 1024);
export type DshQueueMigrationCopy = z.infer<typeof copyShape>;
// Native attachment field order is part of the existing wire signature.
export const dshQueueMigrationCopy = z.custom<DshQueueMigrationCopy>(
  (value) => copyShape.safeParse(value).success,
);

const rowShape = z.object({
  requestId: z.uuid(),
  queueId: z.uuid(),
  nativeItemId: id,
  deviceId: z.string().refine(validClaudeDeviceId),
  signature,
  phase: z.enum(["copied", "cutting", "reclaimed", "consumed", "discarded"]),
  copy: z.unknown().transform((value) => dshQueueMigrationCopy.safeParse(value).data ?? null),
  absentSince: cursor.nullable(),
  unknownSince: cursor.nullable().optional(),
  cutCursor: cursor.nullable(),
});
export type JournalRow = z.infer<typeof rowShape>;
export const hasJournal = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dsh_queue_migrations'").get() !== undefined;

export function readJournalRecord(value: unknown) {
  return rowShape.parse(readQueueFact(typeof value === "string" ? value : null));
}

export function journalRow(db: DatabaseSync, key: string, requestId: string): JournalRow | null {
  const raw = db
    .prepare("SELECT record FROM dsh_queue_migrations WHERE scope=? AND request_id=?")
    .get(key, requestId);
  return raw ? readJournalRecord(raw.record) : null;
}

/** Use the established DSH migration wire signature, including native attachment key order. */
export function migrationSignature(id: string, requestId: string, content: readonly unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify([id, requestId, ...content]))
    .digest("hex");
}

/** The native inbox proves presence. The original host admission independently proves ownership. */
export function originalDshQueueOwner(
  db: DatabaseSync,
  target: Omit<DshQueueMigrationScope, "key">,
  requestId: string,
  nativeItemId?: string,
) {
  const row = db
    .prepare(`SELECT device_id,phase,evidence,result FROM managed_commands
      WHERE request_id=? AND session_id=? AND claim_version=1`)
    .get(requestId, target.sessionId);
  if (!row || typeof row.device_id !== "string" || !validClaudeDeviceId(row.device_id)) return null;
  const evidence = readQueueFact(typeof row.evidence === "string" ? row.evidence : null);
  const runtimeBootId = evidence?.runtimeBootId;
  const expectedRevision = evidence?.expectedRevision;
  const scope = {
    operation: "queue-add",
    requestId,
    sessionId: target.sessionId,
    deviceId: row.device_id,
    workspaceId: target.workspaceId,
    executionMode: "dsh-follower",
    runtimeBootId,
    expectedRevision,
  };
  if (
    evidence?.operation !== scope.operation ||
    evidence.executionMode !== scope.executionMode ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.nativeId !== target.nativeId ||
    (runtimeBootId !== undefined && (typeof runtimeBootId !== "string" || !runtimeBootId)) ||
    (expectedRevision !== undefined && !cursor.safeParse(expectedRevision).success) ||
    hasControlAcceptanceCounterevidence(evidence, scope)
  )
    return null;
  if (row.phase === "dispatched" && row.result === null) return row.device_id;
  const result = readQueueFact(typeof row.result === "string" ? row.result : null);
  if (row.phase !== "resolved" || !result) return null;
  const { queuedSubmission, nativeId, ...receipt } = result;
  if (nativeId !== undefined && nativeId !== target.nativeId) return null;
  if (queuedSubmission !== undefined) {
    // Old native acknowledgements can carry the inbox item ID, but never a host attempt ID.
    const item = nativeQueueReceipt.safeParse(queuedSubmission);
    if (!item.success || (nativeItemId !== undefined && item.data.id !== nativeItemId)) return null;
  }
  const accepted = controlAttemptResult(receipt, scope) === "accepted";
  const observedNativeQueue =
    receipt.controlOutcome === "unknown" &&
    receipt.accepted === false &&
    receipt.outcome === undefined &&
    (receipt.status === undefined || receipt.status === "unknown") &&
    receipt.completed !== true &&
    receipt.completionObserved !== true &&
    !hasMalformedCompletionEvidence(receipt) &&
    matchesControlAttemptScope(receipt, scope);
  return accepted || observedNativeQueue ? row.device_id : null;
}

type QueueScope = Omit<DshQueueMigrationScope, "key" | "nativeId"> & {
  key?: string;
  nativeId?: string;
  executionMode: string;
};

type QueueFact = Record<string, unknown>;
const uuid = z.uuid();
const editAnchor = z.strictObject({ requestId: uuid, inputFingerprint: signature });
const migrationAnchor = z.strictObject({
  requestId: uuid,
  cursor: cursor.nullable(),
  edit: editAnchor.optional(),
});
export type DshQueueMigrationAnchor = z.infer<typeof migrationAnchor>;

type DshQueueEditBinding = {
  key: string;
  origin: string;
  queueId: string;
  dispatch: string;
  requestId: string;
  deviceId: string;
  runtimeBootId: string;
  expectedRevision: number;
  commandFingerprint: string;
};

type DshEditableQueueItem = {
  id: string;
  requestId: string;
  input: unknown;
  requiresAttachments: boolean;
  dshQueueMigration?: DshQueueMigrationAnchor;
};

function editInputFingerprint(binding: DshQueueEditBinding, input: unknown, attachments: unknown) {
  return controlReceiptFingerprint(stableJson({ ...binding, input, attachments }));
}

/** The current edition and its private control receipt commit in the same transaction. */
export function recordDshQueueEdit(
  items: readonly DshEditableQueueItem[],
  command: QueueFact,
  commandFingerprint: string,
  result: QueueFact,
  executionMode: string | undefined,
) {
  if (
    executionMode !== "dsh-follower" ||
    command.operation !== "queue-update" ||
    result.controlOutcome !== "accepted" ||
    result.accepted !== true
  )
    return;
  const item = items.find(({ id }) => id === command.queuedSubmissionId);
  const migration = item?.dshQueueMigration;
  if (!migration) return;
  const { deviceId, runtimeBootId, serialQueueTarget: key } = command;
  const requestId = uuid.safeParse(command.requestId);
  const revision = cursor.safeParse(command.expectedRevision);
  if (
    !requestId.success ||
    !validClaudeDeviceId(deviceId) ||
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    !revision.success ||
    typeof key !== "string"
  )
    throw new Error("invalid-managed-control");
  const dshQueueEditInput = editInputFingerprint(
    {
      key,
      origin: migration.requestId,
      queueId: item.id,
      dispatch: item.requestId,
      requestId: requestId.data,
      deviceId,
      runtimeBootId,
      expectedRevision: revision.data,
      commandFingerprint,
    },
    item.input,
    item.requiresAttachments,
  );
  migration.edit = { requestId: requestId.data, inputFingerprint: dshQueueEditInput };
  return { dshQueueEditInput, expectedRevision: revision.data };
}

function currentDshEditAnchor(
  db: DatabaseSync,
  item: QueueFact,
  row: JournalRow,
  target: DshQueueMigrationScope,
  proof: z.infer<typeof editAnchor> | undefined,
) {
  if (!proof || !validClaudeDeviceId(item.editedByDeviceId)) return;
  const { requestId, inputFingerprint } = proof;
  const edit = db
    .prepare(`SELECT fingerprint,phase,claim_version,evidence,result
    FROM managed_commands
    WHERE request_id=? AND session_id=? AND device_id=?`)
    .get(requestId, target.sessionId, item.editedByDeviceId);
  if (edit?.phase !== "resolved" || edit.claim_version !== 1) return;
  const evidence = readQueueFact(typeof edit.evidence === "string" ? edit.evidence : null);
  const proposed = readQueueFact(typeof edit.result === "string" ? edit.result : null);
  const submission = queueFact(proposed?.queuedSubmission);
  const dispatch = uuid.safeParse(submission?.requestId);
  const fingerprint = signature.safeParse(edit.fingerprint);
  const revision = cursor.safeParse(evidence?.expectedRevision);
  const boot = evidence?.runtimeBootId;
  const scope = {
    operation: "queue-update",
    requestId,
    sessionId: target.sessionId,
    deviceId: item.editedByDeviceId,
    workspaceId: target.workspaceId,
    executionMode: "dsh-follower",
    runtimeBootId: boot,
    expectedRevision: revision.data,
  };
  if (
    evidence?.operation !== scope.operation ||
    evidence.workspaceId !== scope.workspaceId ||
    evidence.executionMode !== scope.executionMode ||
    typeof boot !== "string" ||
    !boot ||
    !revision.success ||
    !dispatch.success ||
    !fingerprint.success ||
    hasControlAcceptanceCounterevidence(evidence, scope) ||
    proposed?.requestId !== requestId ||
    proposed.sessionId !== target.sessionId ||
    proposed.runtimeBootId !== boot ||
    proposed.completed !== false ||
    controlAttemptResult(proposed, scope, true) !== "accepted" ||
    submission?.id !== row.queueId ||
    submission.clientUserMessageId !== row.requestId ||
    submission.status !== "pending"
  )
    return;
  const currentFingerprint = editInputFingerprint(
    {
      key: target.key,
      origin: row.requestId,
      queueId: row.queueId,
      dispatch: dispatch.data,
      requestId,
      deviceId: item.editedByDeviceId,
      runtimeBootId: boot,
      expectedRevision: revision.data,
      commandFingerprint: fingerprint.data,
    },
    item.input,
    item.requiresAttachments,
  );
  if (evidence.dshQueueEditInput !== inputFingerprint || inputFingerprint !== currentFingerprint)
    return;
  return dispatch.data;
}

/** The journal retains I and O. O's native admission is not a host send attempt. */
export function dshQueueDispatchAnchor(itemId: string, originRequestId: string): string {
  return replacementDispatchId(itemId, originRequestId);
}

/** A released writer could leave an edition without recording its predecessor. */
function hasUnorderedDshEdit(db: DatabaseSync, itemId: string) {
  return !!db
    .prepare(`SELECT 1 FROM managed_commands WHERE
    CASE WHEN json_valid(result) THEN json_extract(result,'$.queuedSubmission.id')=? END
    AND (CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.operation') END IS NOT 'queue-add')
    AND (phase IS NOT 'resolved' OR json_extract(result,'$.accepted') IS TRUE) LIMIT 1`)
    .get(itemId);
}

type ReclaimedOrigin = { canReplace: boolean };

function reclaimedDshQueueOrigin(
  db: DatabaseSync,
  work: readonly QueueFact[],
  item: QueueFact,
  scope: QueueScope,
): ReclaimedOrigin | undefined {
  const ordinary = { canReplace: true };
  if (scope.executionMode !== "dsh-follower") return ordinary;
  const anchor = item.dshQueueMigration;
  const rows = hasJournal(db)
    ? db
        .prepare(`SELECT scope,request_id,record FROM dsh_queue_migrations
    WHERE request_id=? OR CASE WHEN json_valid(record) THEN json_extract(record,'$.queueId') END=?`)
        .all(typeof item.originRequestId === "string" ? item.originRequestId : "", String(item.id))
    : [];
  const stored = rows[0];
  if (!stored) {
    // The native root survives eviction of its mutable queue projection. Do
    // not reinterpret a migrated item as ordinary if both the cut row and its
    // projection are missing.
    if (anchor !== undefined) return;
    const privateEvidence = readQueuePrivateEvidence(db, item, scope);
    return privateEvidence.status === "verified" && privateEvidence.migration
      ? undefined
      : ordinary;
  }
  if (rows.length !== 1 || !scope.key || !scope.nativeId) return;
  const record = readQueueFact(String(stored.record));
  const parsed = rowShape.safeParse(record);
  const migration = migrationAnchor.safeParse(anchor);
  if (!parsed.success || !migration.success) return;
  const row = parsed.data;
  const target = { ...scope, key: scope.key, nativeId: scope.nativeId };
  const attempt = uuid.safeParse(item.requestId);
  if (
    stored.scope !== target.key ||
    target.key !== serialQueueKey(target.sessionId, { ...target, agent: "deepseek-harness" }) ||
    stored.request_id !== row.requestId ||
    row.phase !== "reclaimed" ||
    record?.copy !== null ||
    row.queueId !== item.id ||
    row.requestId !== item.originRequestId ||
    row.requestId !== migration.data.requestId ||
    row.cutCursor !== migration.data.cursor ||
    row.deviceId !== item.deviceId ||
    row.deviceId !== item.originDeviceId ||
    item.kind !== "queue" ||
    !attempt.success ||
    work.filter((entry) => entry.id === row.queueId || entry.originRequestId === row.requestId)
      .length !== 1 ||
    originalDshQueueOwner(db, target, row.requestId, row.nativeItemId) !== row.deviceId
  )
    return;
  const latestEdit = migration.data.edit;
  // A signed copy with no removal receipt may be recovered into a paused local draft.
  // It has neither a migration root nor write eligibility until the cut is confirmed.
  const privateEvidence =
    row.cutCursor === null
      ? { status: "legacy" as const }
      : readQueuePrivateEvidence(db, item, scope);
  const current = attempt.data;
  if (privateEvidence.status === "invalid") return;
  if (privateEvidence.status === "verified") {
    if (
      privateEvidence.editionRequestId !== (latestEdit?.requestId ?? row.requestId) ||
      privateEvidence.migration?.nativeItemId !== row.nativeItemId ||
      privateEvidence.migration.signature !== row.signature
    )
      return;
  } else if (
    latestEdit ||
    hasUnorderedDshEdit(db, row.queueId) ||
    (row.cutCursor !== null && current[14] !== "4")
  ) {
    // The released writer allocated v4 for the first migrated attempt and left no
    // ordered edit proof. A confirmed deterministic migrant must carry its root.
    return;
  }
  const editedAnchor =
    item.editedByDeviceId === undefined
      ? undefined
      : currentDshEditAnchor(db, item, row, target, latestEdit);
  if (item.editedByDeviceId !== undefined) {
    if (!editedAnchor) return;
  } else {
    const native = dshNativeQueueContent.safeParse(item.input);
    if (
      latestEdit !== undefined ||
      !native.success ||
      native.data.some(({ type }) => type !== "text") !== item.requiresAttachments ||
      migrationSignature(row.nativeItemId, row.requestId, item.input as unknown[]) !== row.signature
    )
      return;
  }

  const initial = dshQueueDispatchAnchor(row.queueId, row.requestId);
  if (current === initial || unwrittenQueueClaim(db, initial, scope, row.deviceId))
    return dispatchLineageVerified(
      db,
      row.queueId,
      editedAnchor ? [initial, editedAnchor] : [initial],
      current,
      scope,
      row.deviceId,
    )
      ? { canReplace: current[14] === "8" }
      : undefined;
  // Compatibility: Historical DSH migrations allocated a random first v4.
  // Its journal proves ownership, but a successor still needs a durable link.
  if (current[14] === "4" && !editedAnchor) return { canReplace: false };
  return editedAnchor &&
    dispatchLineageVerified(db, row.queueId, [editedAnchor], current, scope, row.deviceId)
    ? {
        canReplace: current[14] === "8" || editedAnchor === current,
      }
    : undefined;
}

/** A published migration only moves the body. Its scoped native admission still owns the work. */
export function reclaimedDshQueueOriginVerified(
  db: DatabaseSync,
  work: readonly QueueFact[],
  item: QueueFact,
  scope: QueueScope,
): boolean {
  return reclaimedDshQueueOrigin(db, work, item, scope) !== undefined;
}

export function dshQueueReplacementIsVerifiable(
  db: DatabaseSync,
  work: readonly QueueFact[],
  item: QueueFact,
  scope: QueueScope,
) {
  return reclaimedDshQueueOrigin(db, work, item, scope)?.canReplace === true;
}

/** Read reopened work in the same ledger snapshot used for admission proof. */
export function reclaimedDshQueueWork(db: DatabaseSync, target: DshQueueMigrationScope) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states'").get()) return [];
  const stored = db
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(target.key);
  if (!stored) return [];
  const state = readQueueFact(String(stored.record));
  if (state?.version !== 1 || !Array.isArray(state.work)) return;
  const work = state.work.map(queueFact);
  return work.every((item) => item !== undefined) ? work : undefined;
}
