import { withdrawReleasedQueueSubmission } from "../../orchestration/released-worker-tasks";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  ClaudeHostStateStore,
  validClaudeDeviceId,
  type ClaudeHostState,
} from "../claude/claude-host-state";
import { unconfirmedQueuePause } from "../claude/claude-schedule-recovery";
import { queueIdsAvailable } from "../../sessions/queue-evidence-snapshot";
import { dshNativeQueueContent } from "../../sessions/serial-queue-input";
import { notifyManagedCommandResolution, withManagedLedgerReader } from "../../managed-ledger";

export type DshQueueMigrationScope = {
  sessionId: string;
  nativeId: string;
  workspaceId: string;
  key: string;
};

const id = z.string().min(1).max(256);
const cursor = z.number().int().nonnegative();
const signature = z.string().regex(/^[a-f0-9]{64}$/);
export const dshQueueMigrationCopy = z
  .strictObject({
    id,
    requestId: z.uuid(),
    position: z.number().int().nonnegative(),
    cursor,
    signature,
    content: dshNativeQueueContent,
  })
  .refine(({ content }) => Buffer.byteLength(JSON.stringify(content)) <= 256 * 1024);
export type DshQueueMigrationCopy = z.infer<typeof dshQueueMigrationCopy>;

const rowShape = z.object({
  requestId: z.uuid(),
  queueId: z.uuid(),
  nativeItemId: id,
  deviceId: z.string().refine(validClaudeDeviceId),
  signature,
  phase: z.enum(["copied", "cutting", "reclaimed", "consumed", "discarded"]),
  copy: dshQueueMigrationCopy.nullable(),
  absentSince: cursor.nullable(),
  unknownSince: cursor.nullable().optional(),
  cutCursor: cursor.nullable(),
});
type JournalRow = z.infer<typeof rowShape>;
const createJournal = `CREATE TABLE IF NOT EXISTS dsh_queue_migrations (
  scope TEXT NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (scope,request_id)
) WITHOUT ROWID`;

const hasJournal = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dsh_queue_migrations'").get() !== undefined;

function journalRow(db: DatabaseSync, key: string, requestId: string): JournalRow | null {
  const raw = db
    .prepare("SELECT record FROM dsh_queue_migrations WHERE scope=? AND request_id=?")
    .get(key, requestId);
  return raw ? rowShape.parse(JSON.parse(String(raw.record))) : null;
}

function save(db: DatabaseSync, key: string, record: JournalRow) {
  db.prepare(`INSERT INTO dsh_queue_migrations(scope,request_id,record) VALUES(?,?,?)
    ON CONFLICT(scope,request_id) DO UPDATE SET record=excluded.record`).run(
    key,
    record.requestId,
    JSON.stringify(record),
  );
}

/** A native ID alone cannot establish that our own host queued the item. */
function originalOwner(db: DatabaseSync, target: DshQueueMigrationScope, requestId: string) {
  const row = db
    .prepare(`SELECT device_id AS device FROM managed_commands
    WHERE request_id=? AND session_id=?
      AND phase IN ('dispatched','resolved')
      AND CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.operation')='queue-add' AND
        json_extract(evidence,'$.executionMode')='dsh-follower' AND
        json_extract(evidence,'$.nativeId')=? AND
        json_extract(evidence,'$.workspaceId')=?
      END
      AND CASE WHEN result IS NULL THEN phase='dispatched' WHEN json_valid(result) THEN
        json_type(result,'$.accepted')='true' OR json_extract(result,'$.controlOutcome')='unknown'
      END`)
    .get(requestId, target.sessionId, target.nativeId, target.workspaceId);
  return typeof row?.device === "string" && validClaudeDeviceId(row.device) && row.device
    ? row.device
    : null;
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
    if (!row.copy || row.cutCursor !== null || pending?.has(row.requestId)) continue;
    const status = z
      .enum(["queued", "consumed", "absent", "unknown"])
      .safeParse(await connection.presence(row.requestId, row.copy.cursor));
    journal.notePresence(target, row.requestId, status.success ? status.data : "unknown");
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
      if (!item || !journal.prepare(target, item) || !journal.claimCut(target, item)) {
        unsettled = true;
        break;
      }
      const result = z
        .object({ status: z.literal("removed"), cursor })
        .safeParse(await connection.cut(item));
      if (!result.success || !journal.finishCut(target, item, result.data.cursor)) {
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
          .map(({ record }) => rowShape.parse(JSON.parse(String(record))));
      }) ?? []
    );
  }

  /** Return an instruction to cut only after its exact copy and intent have both committed. */
  prepare(target: DshQueueMigrationScope, value: unknown) {
    const copy = dshQueueMigrationCopy.parse(value);
    return this.store.update(target.key, (_state, db) => {
      db.exec(createJournal);
      const row = journalRow(db, target.key, copy.requestId);
      if (row?.phase === "reclaimed")
        return row.nativeItemId === copy.id && row.signature === copy.signature ? "recut" : null;
      if (row?.phase === "consumed" || row?.phase === "discarded" || row?.cutCursor != null)
        return null;
      const deviceId = originalOwner(db, target, copy.requestId);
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

  claimCut(target: DshQueueMigrationScope, copy: DshQueueMigrationCopy) {
    return this.store.update(target.key, (_state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      if (!row || row.nativeItemId !== copy.id || row.signature !== copy.signature) return false;
      if (row.phase === "reclaimed") return true;
      if (row.cutCursor !== null || (row.phase !== "copied" && row.phase !== "cutting"))
        return false;
      if (
        originalOwner(db, target, copy.requestId) !== row.deviceId ||
        !queueIdsAvailable(db, [row.queueId], { scope: target.key, requestId: copy.requestId })
      )
        return false;
      if (row.phase === "cutting") return true;
      save(db, target.key, { ...row, phase: "cutting" });
      return true;
    });
  }

  finishCut(target: DshQueueMigrationScope, copy: DshQueueMigrationCopy, cutCursor: number) {
    const outcome = this.store.update(target.key, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      if (!row || row.nativeItemId !== copy.id || row.signature !== copy.signature)
        return "blocked";
      if (!Number.isSafeInteger(cutCursor) || cutCursor <= (row.copy?.cursor ?? copy.cursor))
        return "blocked";
      if (row.phase === "reclaimed") {
        if (row.cutCursor !== null && cutCursor < row.cutCursor) return "blocked";
        if (row.cutCursor !== cutCursor) save(db, target.key, { ...row, cutCursor });
        return "published";
      }
      if (row.phase !== "cutting" || !row.copy || row.cutCursor !== null) return "blocked";
      const confirmed = { ...row, cutCursor };
      const promotion = this.#promote(state, db, target, confirmed);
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
  ) {
    return this.store.update(target.key, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, requestId) : null;
      // Presence cannot resolve why a confirmed cut could not be published.
      if (!row?.copy || row.cutCursor !== null) return;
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
    if (originalOwner(db, target, row.requestId) !== row.deviceId) return "blocked";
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
    const copy = row.copy!;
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
