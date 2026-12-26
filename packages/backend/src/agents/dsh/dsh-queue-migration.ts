import { withdrawReleasedQueueSubmission } from "../../orchestration/released-worker-tasks";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ClaudeHostStateStore, type ClaudeHostState } from "../claude/claude-host-state";
import { unconfirmedQueuePause } from "../claude/claude-schedule-recovery";
import { queueEvidenceSnapshot, queueIdsAvailable } from "../../sessions/queue-evidence-snapshot";
import { notifyManagedCommandResolution, withManagedLedgerReader } from "../../managed-ledger";
import { serialPersonalQueueIsVerified } from "../../sessions/personal-queue-attempt-facts";
import { recordMigratedQueueRoot } from "../../sessions/queue-private-evidence";
import {
  migrationSignature,
  dshQueueMigrationCopy,
  dshQueueDispatchAnchor,
  hasJournal,
  journalRow,
  reclaimedDshQueueOriginVerified,
  reclaimedDshQueueWork,
  originalDshQueueOwner,
  readJournalRecord,
  type JournalRow,
  type DshQueueMigrationCopy,
  type DshQueueMigrationScope,
} from "../../sessions/dsh-queue-origin";
import { consumeTransitionPermit, transitionAuthority } from "../../sessions/transition-authority";
import { stableJson } from "../../sessions/control-fingerprint";
export { dshQueueMigrationCopy } from "../../sessions/dsh-queue-origin";
export type {
  DshQueueMigrationScope,
  DshQueueMigrationCopy,
} from "../../sessions/dsh-queue-origin";

const cursor = z.number().int().nonnegative();
const cutReceipt = z.object({ status: z.literal("removed"), cursor });
type CutClaim = { key: string; row: JournalRow; copy: DshQueueMigrationCopy };
const createJournal = `CREATE TABLE IF NOT EXISTS dsh_queue_migrations (
  scope TEXT NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (scope,request_id)
) WITHOUT ROWID`;

function save(
  db: DatabaseSync,
  key: string,
  nativeRequestId: string,
  record: JournalRow,
  action: "prepare" | "claim" | "handoff" | "recover",
) {
  authorizeMigration(db, key, nativeRequestId, record, action, ["migration:journal"]);
  db.prepare(`INSERT INTO dsh_queue_migrations(scope,request_id,record) VALUES(?,?,?)
    ON CONFLICT(scope,request_id) DO UPDATE SET record=excluded.record`).run(
    key,
    record.requestId,
    JSON.stringify(record),
  );
}

function authorizeMigration(
  db: DatabaseSync,
  key: string,
  nativeRequestId: string,
  record: JournalRow,
  action: "prepare" | "claim" | "handoff" | "recover",
  writes: readonly string[],
) {
  const subject = stableJson([key, record]);
  const decision = transitionAuthority({
    kind: "migration-write",
    action,
    subject,
    inTransaction: db.isTransaction,
    nativeRequestId,
    journalRequestId: record.requestId,
    writes,
  });
  if (decision.effect !== "allow-migration-write") throw new Error("control-outcome-unconfirmed");
  consumeTransitionPermit(decision.permit, action, subject, writes);
}

function sameNativeCopy(row: JournalRow, copy: DshQueueMigrationCopy) {
  return (
    row.requestId === copy.requestId &&
    row.nativeItemId === copy.id &&
    row.signature === copy.signature
  );
}

function copyMatchesSignature({ id, requestId, content, signature }: DshQueueMigrationCopy) {
  return migrationSignature(id, requestId, content) === signature;
}

function verifiedJournalCopy(row: JournalRow) {
  const { copy } = row;
  // An older host could reorder attachment keys before storage. A fresh inbox copy
  // can verify that body, but an offline replay cannot prove the original signature.
  return copy && sameNativeCopy(row, copy) && copyMatchesSignature(copy) ? copy : null;
}

function recordMigrationRoot(db: DatabaseSync, target: DshQueueMigrationScope, row: JournalRow) {
  return recordMigratedQueueRoot(db, {
    ...target,
    itemId: row.queueId,
    nativeItemId: row.nativeItemId,
    originRequestId: row.requestId,
    attemptRequestId: dshQueueDispatchAnchor(row.queueId, row.requestId),
    signature: row.signature,
  });
}

function hasReclaimedCopy(
  db: DatabaseSync,
  state: ClaudeHostState,
  target: DshQueueMigrationScope,
  row: JournalRow,
  copy: DshQueueMigrationCopy,
) {
  const items = state.work.filter(({ id }) => id === row.queueId);
  const item = items[0];
  const scope = { ...target, executionMode: "dsh-follower" };
  const alreadyCommitted =
    row.cutCursor === null &&
    db
      .prepare(`SELECT 1 FROM managed_commands WHERE request_id=? AND CASE
      WHEN json_valid(evidence) THEN json_type(evidence,'$.queueProofV1') IS NOT NULL
        OR json_type(evidence,'$.queueTailV1') IS NOT NULL END`)
      .get(row.requestId);
  return (
    !alreadyCommitted &&
    items.length === 1 &&
    item?.status === "pending" &&
    item.editedByDeviceId === undefined &&
    item.originRequestId === row.requestId &&
    item.deviceId === row.deviceId &&
    item.dshQueueMigration?.requestId === row.requestId &&
    item.dshQueueMigration.cursor === row.cutCursor &&
    isDeepStrictEqual(item.input, copy.content) &&
    (row.cutCursor === null
      ? reclaimedDshQueueOriginVerified(db, state.work, item, scope) &&
        queueEvidenceSnapshot(db, state.work, scope).ownership(
          [item.id, item.originRequestId, item.requestId],
          { requireOrigin: true },
        ) === "P"
      : serialPersonalQueueIsVerified(db, state.work, item, scope))
  );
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
/* write-port: dsh-queue-migration */
export async function migrateDshQueue(
  journal: DshQueueMigration,
  target: DshQueueMigrationScope,
  connection: DshQueueMigrationConnection,
): Promise<boolean> {
  const pending = await connection.pendingRequests();
  if (!pending) {
    await reconcileCopies(journal, target, connection);
    return journal.copies(target).length === 0 && journal.reclaimed(target);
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
  return !unsettled && journal.copies(target).length === 0 && journal.reclaimed(target);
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
            originalDshQueueOwner(db, target, id) !== null
          );
        });
      }) ?? []
    );
  }

  reclaimed(target: DshQueueMigrationScope) {
    if (!this.store.peek(target.key)) return true;
    const scope = { ...target, executionMode: "dsh-follower" };
    return (
      withManagedLedgerReader(this.store.dataDir, (db) => {
        const work = reclaimedDshQueueWork(db, target);
        if (!work) return false;
        const facts = queueEvidenceSnapshot(db, work, scope);
        return work.every((item) => {
          if (item.kind !== "queue" || item.status === "succeeded" || item.status === "cancelled")
            return true;
          if (!reclaimedDshQueueOriginVerified(db, work, item, scope)) return false;
          return (
            item.dshQueueMigration === undefined ||
            facts.ownership([item.id, item.originRequestId, item.requestId], {
              requireOrigin: true,
            }) === "P"
          );
        });
      }) ?? false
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
    return this.store.submitSerialMigration(target.key, copy.requestId, (_state, db) => {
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
      const deviceId = originalDshQueueOwner(db, target, copy.requestId, copy.id);
      if (!deviceId || (row && row.deviceId !== deviceId)) return null;
      const queueId = row?.queueId ?? randomUUID();
      if (!queueIdsAvailable(db, [queueId], { scope: target.key, requestId: copy.requestId }))
        return null;
      save(
        db,
        target.key,
        copy.requestId,
        {
          requestId: copy.requestId,
          queueId,
          nativeItemId: copy.id,
          signature: copy.signature,
          deviceId,
          copy,
          absentSince: null,
          cutCursor: null,
          phase: "copied",
        },
        "prepare",
      );
      return "copied";
    });
  }

  claimCut(target: DshQueueMigrationScope, copy: DshQueueMigrationCopy): CutClaim | false {
    return this.store.submitSerialMigration(target.key, copy.requestId, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      if (
        !row ||
        !sameNativeCopy(row, copy) ||
        !copyMatchesSignature(copy) ||
        originalDshQueueOwner(db, target, copy.requestId, copy.id) !== row.deviceId
      )
        return false;
      if (row.phase === "reclaimed") {
        if (!hasReclaimedCopy(db, state, target, row, copy)) return false;
        return { key: target.key, row, copy: structuredClone(copy) };
      }
      if (row.cutCursor !== null || (row.phase !== "copied" && row.phase !== "cutting"))
        return false;
      if (
        !row.copy ||
        !copyMatchesSignature(row.copy) ||
        !isDeepStrictEqual(row.copy, copy) ||
        !queueIdsAvailable(db, [row.queueId, dshQueueDispatchAnchor(row.queueId, row.requestId)], {
          scope: target.key,
          requestId: copy.requestId,
        })
      )
        return false;
      const claimed = { ...row, phase: "cutting" } as const;
      if (row.phase === "copied") save(db, target.key, copy.requestId, claimed, "claim");
      return { key: target.key, row: claimed, copy: row.copy };
    });
  }

  finishCut(target: DshQueueMigrationScope, claim: CutClaim, cutCursor: number) {
    const { row: claimed, copy } = claim;
    if (claim.key !== target.key) return false;
    const outcome = this.store.submitSerialMigration(target.key, copy.requestId, (state, db) => {
      if (!Number.isSafeInteger(cutCursor) || cutCursor <= copy.cursor) return "blocked";
      const row = hasJournal(db) ? journalRow(db, target.key, copy.requestId) : null;
      const confirmed = { ...claimed, copy, cutCursor };
      if (!row) {
        // A verified removal already occurred. Restore the checked copy without making it runnable.
        if (claimed.phase === "cutting") {
          db.exec(createJournal);
          save(db, target.key, copy.requestId, confirmed, "handoff");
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
          save(db, target.key, copy.requestId, { ...row, cutCursor }, "handoff");
        return "blocked";
      }
      if (row.phase === "reclaimed") {
        if (claimed.phase !== "reclaimed") {
          if (row.cutCursor === cutCursor) return "published";
          // The original RPC may resolve after the paused draft was published.
          // Only that exact, still-held cut can add proof. Leave the pause intact.
          if (claimed.phase !== "cutting" || row.cutCursor !== null) return "blocked";
        }
        if (
          !hasReclaimedCopy(db, state, target, row, copy) ||
          originalDshQueueOwner(db, target, copy.requestId, copy.id) !== row.deviceId
        )
          return "blocked";
        if (row.cutCursor !== null && cutCursor < row.cutCursor) return "blocked";
        if (row.cutCursor !== cutCursor) {
          const current = state.work.find(({ id }) => id === row.queueId)!;
          if (row.cutCursor === null) {
            const attempt = dshQueueDispatchAnchor(row.queueId, row.requestId);
            // An old paused v4 keeps its original admission rules. A new deterministic
            // attempt becomes writable only if its root commits with the confirmed cut.
            if (current.requestId === attempt && !recordMigrationRoot(db, target, row))
              return "blocked";
            if (!state.paused) state.reason = unconfirmedQueuePause;
            state.paused = true;
            state.queueResumeRequired = true;
          }
          current.dshQueueMigration = { requestId: row.requestId, cursor: cutCursor };
          save(db, target.key, copy.requestId, { ...row, cutCursor }, "handoff");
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
      if (promotion === "blocked") save(db, target.key, copy.requestId, confirmed, "handoff");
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
    return this.store.submitSerialMigration(target.key, requestId, (state, db) => {
      const row = hasJournal(db) ? journalRow(db, target.key, requestId) : null;
      // Presence cannot resolve why a confirmed cut could not be published.
      if (!row || row.cutCursor !== null) return;
      const copy = verifiedJournalCopy(row);
      if (!copy || (observedCopy && !isDeepStrictEqual(copy, observedCopy))) return;
      if (originalDshQueueOwner(db, target, row.requestId, copy.id) !== row.deviceId) return;
      const at = this.now();
      if (presence === "unknown" && row.phase === "cutting") {
        const since = row.unknownSince;
        if (typeof since === "number" && at - since >= UNKNOWN_CUT_LIMIT_MS)
          return this.#promote(state, db, target, row);
        else if (since == null || since > at || row.absentSince !== null)
          save(
            db,
            target.key,
            requestId,
            {
              ...row,
              unknownSince: since != null && since <= at ? since : at,
              absentSince: null,
            },
            "recover",
          );
        return;
      }
      if (presence === "queued" || presence === "unknown") {
        if (row.absentSince !== null || row.unknownSince != null)
          save(
            db,
            target.key,
            requestId,
            { ...row, absentSince: null, unknownSince: null },
            "recover",
          );
        return;
      }
      if (presence === "consumed") {
        save(
          db,
          target.key,
          requestId,
          {
            ...row,
            phase: "consumed",
            copy: null,
            unknownSince: null,
          },
          "recover",
        );
        return;
      }
      // An absent native item does not prove that another writer will keep its only copy.
      if (row.phase === "copied") return;
      if (row.absentSince === null || row.absentSince > at)
        save(db, target.key, requestId, { ...row, absentSince: at, unknownSince: null }, "recover");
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
    if (!copy || originalDshQueueOwner(db, target, row.requestId, copy.id) !== row.deviceId)
      return "blocked";
    const owner = { scope: key, requestId: row.requestId };
    if (
      cutCursor !== null &&
      queueIdsAvailable(db, [row.queueId], owner) &&
      withdrawReleasedQueueSubmission(db, sessionId, row.requestId, row.deviceId)
    ) {
      save(
        db,
        key,
        copy.requestId,
        {
          ...row,
          phase: "reclaimed",
          copy: null,
          absentSince: null,
          unknownSince: null,
          cutCursor,
        },
        "handoff",
      );
      return "withdrawn";
    }
    const attemptId = dshQueueDispatchAnchor(row.queueId, row.requestId);
    if (!queueIdsAvailable(db, [row.queueId, attemptId], owner)) return "blocked";
    authorizeMigration(db, key, copy.requestId, row, "handoff", ["migration:queue:publish"]);
    if (cutCursor !== null && !recordMigrationRoot(db, target, row)) return "blocked";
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
    save(
      db,
      key,
      copy.requestId,
      {
        ...row,
        phase: "reclaimed",
        copy: null,
        absentSince: null,
        unknownSince: null,
        cutCursor,
      },
      "handoff",
    );
    return "published";
  }
}
