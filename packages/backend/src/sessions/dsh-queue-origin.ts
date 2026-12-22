import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { validClaudeDeviceId } from "./managed-control-device";
import { dshNativeQueueContent } from "./serial-queue-input";
import { serialQueueKey } from "./serial-queue-requests";
import { replacementDispatchId } from "./scheduled-send-proof";
import { dispatchLineageVerified, unwrittenQueueClaim } from "./queue-dispatch-lineage";
import { queueFact, readQueueFact } from "./queue-evidence-row";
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
const migrationAnchor = z.strictObject({ requestId: uuid, cursor: cursor.nullable() });

function currentDshEditAnchors(
  db: DatabaseSync,
  item: QueueFact,
  row: JournalRow,
  target: DshQueueMigrationScope,
) {
  if (!validClaudeDeviceId(item.editedByDeviceId)) return;
  const rows = db
    .prepare(`SELECT request_id,fingerprint,phase,claim_version,evidence,result
    FROM managed_commands
    WHERE session_id=? AND device_id=? AND CASE WHEN json_valid(result) THEN
      json_extract(result,'$.queuedSubmission.id')=? END`)
    .iterate(target.sessionId, item.editedByDeviceId, row.queueId);
  const anchors = new Set<string>();
  for (const edit of rows) {
    const evidence = readQueueFact(typeof edit.evidence === "string" ? edit.evidence : null);
    if (evidence?.operation !== "queue-update") continue;
    const proposed = readQueueFact(typeof edit.result === "string" ? edit.result : null);
    const submission = queueFact(proposed?.queuedSubmission);
    if (submission?.clientUserMessageId !== row.requestId) return;
    const boot = evidence.runtimeBootId;
    const scope = {
      operation: "queue-update",
      requestId: edit.request_id,
      sessionId: target.sessionId,
      deviceId: item.editedByDeviceId,
      workspaceId: target.workspaceId,
      executionMode: "dsh-follower",
      runtimeBootId: boot,
    };
    if (
      edit.phase !== "resolved" ||
      edit.claim_version !== 1 ||
      !/^[a-f0-9]{64}$/.test(String(edit.fingerprint)) ||
      evidence.workspaceId !== scope.workspaceId ||
      evidence.executionMode !== scope.executionMode ||
      typeof boot !== "string" ||
      !boot ||
      hasControlAcceptanceCounterevidence(evidence, scope) ||
      proposed?.requestId !== edit.request_id ||
      proposed.sessionId !== target.sessionId ||
      proposed.runtimeBootId !== boot ||
      proposed.completed !== false ||
      controlAttemptResult(proposed, scope, true) !== "accepted" ||
      !uuid.safeParse(submission?.requestId).success
    )
      return;
    anchors.add(String(submission!.requestId));
  }
  return anchors.size ? anchors : undefined;
}

/** The journal retains I and O. O's native admission is not a host send attempt. */
export function dshQueueDispatchAnchor(itemId: string, originRequestId: string): string {
  return replacementDispatchId(itemId, originRequestId);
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
  if (!hasJournal(db)) return anchor === undefined ? ordinary : undefined;
  const rows = db
    .prepare(`SELECT scope,request_id,record FROM dsh_queue_migrations
    WHERE request_id=? OR CASE WHEN json_valid(record) THEN json_extract(record,'$.queueId') END=?`)
    .all(typeof item.originRequestId === "string" ? item.originRequestId : "", String(item.id));
  const stored = rows[0];
  if (!stored) return anchor === undefined ? ordinary : undefined;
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
  const anchors =
    item.editedByDeviceId === undefined ? undefined : currentDshEditAnchors(db, item, row, target);
  if (item.editedByDeviceId !== undefined) {
    if (!anchors) return;
  } else if (
    !dshNativeQueueContent.safeParse(item.input).success ||
    migrationSignature(row.nativeItemId, row.requestId, item.input as unknown[]) !== row.signature
  )
    return;

  const current = attempt.data;
  const initial = dshQueueDispatchAnchor(row.queueId, row.requestId);
  if (current === initial || unwrittenQueueClaim(db, initial, scope, row.deviceId))
    return dispatchLineageVerified(
      db,
      row.queueId,
      [initial, ...(anchors ?? [])],
      current,
      scope,
      row.deviceId,
    )
      ? { canReplace: current[14] === "8" }
      : undefined;
  // Compatibility: Historical DSH migrations allocated a random first v4.
  // Its journal proves ownership, but a successor still needs a durable link.
  if (current[14] === "4" && !anchors) return { canReplace: false };
  return anchors && dispatchLineageVerified(db, row.queueId, anchors, current, scope, row.deviceId)
    ? {
        canReplace: current[14] === "8" || (anchors.size === 1 && anchors.has(current)),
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
