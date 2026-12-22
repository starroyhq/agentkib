import { withdrawReleasedQueueSubmission } from "../../orchestration/released-worker-tasks";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ClaudeHostStateStore,
  validClaudeDeviceId,
  type ClaudeHostState,
} from "../claude/claude-host-state";
import { unconfirmedQueuePause } from "../claude/claude-schedule-recovery";
import { queueIdsAvailable, readQueueFact } from "../../sessions/queue-evidence-snapshot";
import { dshNativeQueueContent } from "../../sessions/serial-queue-input";
import { notifyManagedCommandResolution, withManagedLedgerReader } from "../../managed-ledger";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasMalformedCompletionEvidence,
  matchesControlAttemptScope,
} from "../../sessions/control-attempt-facts";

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
const cutReceipt = z.object({ status: z.literal("removed"), cursor });
const copyShape = z
  .strictObject({
    id,
    requestId: z.uuid(),
    position: z.number().int().nonnegative(),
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
type JournalRow = z.infer<typeof rowShape>;
type CutClaim = { key: string; row: JournalRow; copy: DshQueueMigrationCopy };
const createJournal = `CREATE TABLE IF NOT EXISTS dsh_queue_migrations (
  scope TEXT NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (scope,request_id)
) WITHOUT ROWID`;

const hasJournal = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dsh_queue_migrations'").get() !== undefined;

function readJournalRecord(value: unknown) {
  return rowShape.parse(readQueueFact(typeof value === "string" ? value : null));
}

function journalRow(db: DatabaseSync, key: string, requestId: string): JournalRow | null {
  const raw = db
    .prepare("SELECT record FROM dsh_queue_migrations WHERE scope=? AND request_id=?")
    .get(key, requestId);
  return raw ? readJournalRecord(raw.record) : null;
}

function save(db: DatabaseSync, key: string, record: JournalRow) {
  db.prepare(`INSERT INTO dsh_queue_migrations(scope,request_id,record) VALUES(?,?,?)
    ON CONFLICT(scope,request_id) DO UPDATE SET record=excluded.record`).run(
    key,
    record.requestId,
    JSON.stringify(record),
  );
}

function sameNativeCopy(row: JournalRow, copy: DshQueueMigrationCopy) {
  return (
    row.requestId === copy.requestId &&
    row.nativeItemId === copy.id &&
    row.signature === copy.signature
  );
}

function copyMatchesSignature({ id, requestId, content, signature }: DshQueueMigrationCopy) {
  // Use the format of the already shipped DSH migration protocol.
  return (
    createHash("sha256")
      .update(JSON.stringify([id, requestId, ...content]))
      .digest("hex") === signature
  );
}

function verifiedJournalCopy(row: JournalRow) {
  const { copy } = row;
  // An older host could reorder attachment keys before storage. A fresh inbox copy
  // can verify that body, but an offline replay cannot prove the original signature.
  return copy && sameNativeCopy(row, copy) && copyMatchesSignature(copy) ? copy : null;
}

function hasReclaimedCopy(state: ClaudeHostState, row: JournalRow, copy: DshQueueMigrationCopy) {
  const items = state.work.filter(({ id }) => id === row.queueId);
  const item = items[0];
  return (
    items.length === 1 &&
    item?.status === "pending" &&
    item.editedByDeviceId === undefined &&
    item.originRequestId === row.requestId &&
    item.deviceId === row.deviceId &&
    item.dshQueueMigration?.requestId === row.requestId &&
    item.dshQueueMigration.cursor === row.cutCursor &&
    isDeepStrictEqual(item.input, copy.content)
  );
}

/** The native inbox proves presence. The original host admission independently proves ownership. */
function originalOwner(
  db: DatabaseSync,
  target: DshQueueMigrationScope,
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

const ABSENCE_CONFIRMATION_MS = 10_000;
const UNKNOWN_CUT_LIMIT_MS = 600_000;
const readLimit = 24;

export interface DshQueueMigrationConnection {
  pendingRequests(): Promise<string[] | null>;
  copy(requestIds: string[]): Promise<unknown>;
  cut(item: DshQueueMigrationCopy): Promise<unknown>;
  presence(requestId: string, cursor: number): Promise<unknown>;
}

async function reconcileCopies(
  journal: DshQueueMigration,
  target: DshQueueMigrationScope,
  connection: DshQueueMigrationConnection,
  pending?: ReadonlySet<string>,
) {
  for (const row of journal.copies(target)) {
    const copy = verifiedJournalCopy(row);
    if (!copy || row.cutCursor !== null || pending?.has(row.requestId)) continue;
    const status = z
      .enum(["queued", "consumed", "absent", "unknown"])
      .safeParse(await connection.presence(row.requestId, copy.cursor));
    journal.notePresence(target, row.requestId, status.success ? status.data : "unknown", copy);
  }
}

/** The caller serializes this operation per native session and retries on a fresh report. */
export async function migrateDshQueue(
  journal: DshQueueMigration,
  target: DshQueueMigrationScope,
  connection: DshQueueMigrationConnection,
): Promise<boolean> {
  const pending = await connection.pendingRequests();
  if (!pending) {
    await reconcileCopies(journal, target, connection);
    return journal.copies(target).length === 0;
  }
  const nativeIds = new Set(pending);
  await reconcileCopies(journal, target, connection, nativeIds);
  // Finish a missing cut before moving the earlier native prefix.
  if (
    journal
      .copies(target)
      .some(
        (row) =>
          row.phase === "cutting" && (row.cutCursor !== null || !nativeIds.has(row.requestId)),
      )
  )
    return false;
  const names = journal.owned(target, pending).reverse();
  let unsettled = false;
  for (let offset = 0; offset < names.length; offset += readLimit) {
    const batch = names.slice(offset, offset + readLimit);
    const rows = z
      .array(dshQueueMigrationCopy)
      .max(readLimit)
      .safeParse(await connection.copy(batch));
    if (!rows.success) return false;
    const copied = new Map(rows.data.map((row) => [row.requestId, row]));
    if (
      copied.size !== rows.data.length ||
      rows.data.some(({ requestId }) => !batch.includes(requestId))
    )
      return false;
    for (const requestId of batch) {
      const item = copied.get(requestId);
      const claim = item && journal.prepare(target, item) && journal.claimCut(target, item);
      if (!claim) {
        unsettled = true;
        break;
      }
      const result = cutReceipt.safeParse(await connection.cut(claim.copy));
      if (!result.success || !journal.finishCut(target, claim, result.data.cursor)) {
        // Leave the remaining native prefix ahead of the reclaimed suffix.
        unsettled = true;
        break;
      }
    }
    if (unsettled) break;
  }
  await reconcileCopies(journal, target, connection);
  return !unsettled && journal.copies(target).length === 0;
}

/** Copy and promotion live in the same ledger as the serial queue, independently of the plugin. */
export class DshQueueMigration {
  constructor(
    private readonly store: ClaudeHostStateStore,
    private readonly now = Date.now,
  ) {}

  read(target: DshQueueMigrationScope, requestId: string): JournalRow | null {
    return (
      withManagedLedgerReader(this.store.dataDir, (db) =>
        hasJournal(db) ? journalRow(db, target.key, requestId) : null,
      ) ?? null
    );
  }

  owned(target: DshQueueMigrationScope, pending: readonly string[]): string[] {
    return (
      withManagedLedgerReader(this.store.dataDir, (db) => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_commands'").get())
          return [];
        const opened = hasJournal(db);
        return [...new Set(pending)].filter((id) => {
          if (!z.uuid().safeParse(id).success) return false;
          return (
            (opened && journalRow(db, target.key, id)?.phase === "reclaimed") ||
            originalOwner(db, target, id) !== null
          );
        });
      }) ?? []
    );
  }

  copies(target: DshQueueMigrationScope): JournalRow[] {
    return (
      withManagedLedgerReader(this.store.dataDir, (db) => {
        if (!hasJournal(db)) return [];
        return db
          .prepare(`SELECT record FROM dsh_queue_migrations WHERE scope=?
        AND json_extract(record,'$.phase') IN ('copied','cutting')`)
          .all(target.key)
          .map(({ record }) => readJournalRecord(record));
      }) ?? []
    );
  }

  /** Return an instruction to cut only after its exact copy and intent have both committed. */
  prepare(target: DshQueueMigrationScope, value: unknown) {
    const copy = dshQueueMigrationCopy.parse(value);
    if (!copyMatchesSignature(copy)) return null;
    return this.store.update(target.key, (_state, db) => {
      db.exec(createJournal);
      const row = journalRow(db, target.key, copy.requestId);
      if (row?.phase === "reclaimed") return sameNativeCopy(row, copy) ? "recut" : null;
      if (row?.phase === "consumed" || row?.phase === "discarded" || row?.cutCursor != null)
        return null;
      if (row) {
        const previous = row.copy;
        // A stale native snapshot cannot replace a more recent persisted copy.
        if (
          !previous ||
          !sameNativeCopy(row, previous) ||
          copy.cursor < previous.cursor ||
          (!copyMatchesSignature(previous) &&
            !(
              previous.signature === copy.signature &&
              isDeepStrictEqual(previous.content, copy.content)
            ))
        )
          return null;
      }
      const deviceId = originalOwner(db, target, copy.requestId, copy.id);
      if (!deviceId || (row && row.deviceId !== deviceId)) return null;
      const queueId = row?.queueId ?? randomUUID();
      if (!queueIdsAvailable(db, [queueId], { scope: target.key, requestId: copy.requestId }))
        return null;
      save(db, target.key, {
        requestId: copy.requestId,
        queueId,
        nativeItemId: copy.id,
        signature: copy.signature,
        deviceId,
        copy,
        absentSince: null,
        cutCursor: null,
        phase: "copied",
      });
      return "copied";
    });
  }

  claimCut(target: DshQueueMigrationScope, copy: DshQueueMigrationCopy): CutClaim | false {
    return this.store.update(target.key, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      if (
        !row ||
        !sameNativeCopy(row, copy) ||
        !copyMatchesSignature(copy) ||
        originalOwner(db, target, copy.requestId, copy.id) !== row.deviceId
      )
        return false;
      if (row.phase === "reclaimed") {
        if (!hasReclaimedCopy(state, row, copy)) return false;
        return { key: target.key, row, copy: structuredClone(copy) };
      }
      if (row.cutCursor !== null || (row.phase !== "copied" && row.phase !== "cutting"))
        return false;
      if (
        !row.copy ||
        !copyMatchesSignature(row.copy) ||
        !isDeepStrictEqual(row.copy, copy) ||
        !queueIdsAvailable(db, [row.queueId], { scope: target.key, requestId: copy.requestId })
      )
        return false;
      const claimed = { ...row, phase: "cutting" } as const;
      if (row.phase === "copied") save(db, target.key, claimed);
      return { key: target.key, row: claimed, copy: row.copy };
    });
  }

  finishCut(target: DshQueueMigrationScope, claim: CutClaim, cutCursor: number) {
    const { row: claimed, copy } = claim;
    if (claim.key !== target.key) return false;
    const outcome = this.store.update(target.key, (state, db) => {
      if (!Number.isSafeInteger(cutCursor) || cutCursor <= copy.cursor) return "blocked";
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      const confirmed = { ...claimed, copy, cutCursor };
      if (!row) {
        // A verified removal already occurred. Restore the checked copy without making it runnable.
        if (claimed.phase === "cutting") {
          db.exec(createJournal);
          save(db, target.key, confirmed);
        }
        return "blocked";
      }
      if (
        !sameNativeCopy(row, copy) ||
        row.queueId !== claimed.queueId ||
        row.deviceId !== claimed.deviceId
      ) {
        // A one-row journal cannot retain another owner and safely publish this cut.
        if (
          claimed.phase === "cutting" &&
          row.phase === "cutting" &&
          row.cutCursor === null &&
          !!row.copy &&
          isDeepStrictEqual(row.copy, copy)
        )
          save(db, target.key, { ...row, cutCursor });
        return "blocked";
      }
      if (row.phase === "reclaimed") {
        // Replaying the confirmation of the initial publication is readback only.
        if (claimed.phase !== "reclaimed")
          return row.cutCursor === cutCursor ? "published" : "blocked";
        if (
          !hasReclaimedCopy(state, row, copy) ||
          originalOwner(db, target, copy.requestId, copy.id) !== row.deviceId
        )
          return "blocked";
        if (row.cutCursor !== null && cutCursor < row.cutCursor) return "blocked";
        if (row.cutCursor !== cutCursor) {
          const current = state.work.find(({ id }) => id === row.queueId)!;
          current.dshQueueMigration = { requestId: row.requestId, cursor: cutCursor };
          save(db, target.key, { ...row, cutCursor });
        }
        return "published";
      }
      if (
        claimed.phase !== "cutting" ||
        row.cutCursor !== null ||
        (row.phase !== "cutting" && row.phase !== "copied")
      )
        return "blocked";
      const persisted = verifiedJournalCopy(row);
      const promotion =
        row.phase === "cutting" && persisted && isDeepStrictEqual(persisted, copy)
          ? this.#promote(state, db, target, confirmed)
          : "blocked";
      // The native cut already happened. Keep its proof and the full copy while publication is blocked.
      if (promotion === "blocked") save(db, target.key, confirmed);
      return promotion;
    });
    if (outcome === "withdrawn") notifyManagedCommandResolution(this.store.dataDir, copy.requestId);
    return outcome !== "blocked";
  }

  notePresence(
    target: DshQueueMigrationScope,
    requestId: string,
    presence: "queued" | "consumed" | "unknown" | "absent",
    observedCopy?: DshQueueMigrationCopy,
  ) {
    return this.store.update(target.key, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, requestId) : null;
      // Presence cannot resolve why a confirmed cut could not be published.
      if (!row || row.cutCursor !== null) return;
      const copy = verifiedJournalCopy(row);
      if (!copy || (observedCopy && !isDeepStrictEqual(copy, observedCopy))) return;
      if (originalOwner(db, target, row.requestId, copy.id) !== row.deviceId) return;
      const at = this.now();
      if (presence === "unknown" && row.phase === "cutting") {
        const since = row.unknownSince;
        if (typeof since === "number" && at - since >= UNKNOWN_CUT_LIMIT_MS)
          return this.#promote(state, db, target, row);
        else if (since == null || since > at || row.absentSince !== null)
          save(db, target.key, {
            ...row,
            unknownSince: since != null && since <= at ? since : at,
            absentSince: null,
          });
        return;
      }
      if (presence === "queued" || presence === "unknown") {
        if (row.absentSince !== null || row.unknownSince != null)
          save(db, target.key, { ...row, absentSince: null, unknownSince: null });
        return;
      }
      if (presence === "consumed" || row.phase === "copied") {
        save(db, target.key, {
          ...row,
          phase: presence === "consumed" ? "consumed" : "discarded",
          copy: null,
          unknownSince: null,
        });
        return;
      }
      if (row.absentSince === null || row.absentSince > at)
        save(db, target.key, { ...row, absentSince: at, unknownSince: null });
      else if (at - row.absentSince >= ABSENCE_CONFIRMATION_MS)
        return this.#promote(state, db, target, row);
    });
  }

  #promote(
    state: ClaudeHostState,
    db: DatabaseSync,
    target: DshQueueMigrationScope,
    row: JournalRow,
  ): "blocked" | "published" | "withdrawn" {
    const { key, sessionId } = target;
    const { cutCursor } = row;
    const copy = verifiedJournalCopy(row);
    if (!copy || originalOwner(db, target, row.requestId, copy.id) !== row.deviceId)
      return "blocked";
    const owner = { scope: key, requestId: row.requestId };
    if (
      cutCursor !== null &&
      queueIdsAvailable(db, [row.queueId], owner) &&
      withdrawReleasedQueueSubmission(db, sessionId, row.requestId, row.deviceId)
    ) {
      save(db, key, {
        ...row,
        phase: "reclaimed",
        copy: null,
        absentSince: null,
        unknownSince: null,
        cutCursor,
      });
      return "withdrawn";
    }
    const attemptId = randomUUID();
    if (!queueIdsAvailable(db, [row.queueId, attemptId], owner)) return "blocked";
    state.work.unshift({
      id: row.queueId,
      requestId: attemptId,
      originRequestId: row.requestId,
      deviceId: row.deviceId,
      originDeviceId: row.deviceId,
      status: "pending",
      kind: "queue",
      input: copy.content,
      createdAt: new Date(this.now()).toISOString(),
      requiresAttachments: copy.content.some(({ type }) => type !== "text"),
      report: null,
      usage: null,
      dshQueueMigration: { requestId: row.requestId, cursor: cutCursor },
    });
    if (cutCursor === null) {
      state.paused = true;
      state.queueResumeRequired = true;
      state.reason = unconfirmedQueuePause;
    }
    state.revision++;
    save(db, key, {
      ...row,
      phase: "reclaimed",
      copy: null,
      absentSince: null,
      unknownSince: null,
      cutCursor,
    });
    return "published";
  }
}
