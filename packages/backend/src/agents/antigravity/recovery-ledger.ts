import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";

import {
  WORKER_RESTART_WINDOW_MS,
  assignmentSchema,
  budget,
  digest,
  faultKey,
  faultSchema,
  fingerprint,
  hasTable,
  identifier,
  matchesStep,
  noticeKey,
  noticeStageSchema,
  outcomeSchema,
  ownerSchema,
  parseRecord,
  pending,
  recoveryColumns,
  recoveryTable,
  stepSchema,
  targetSchema,
  ticketSchema,
  timestamp,
  workerRestartBudget,
  type AntigravityRecoveryFault,
  type AntigravityRecoveryOwner,
  type NoticeStage,
  type RecoveryAttempt,
  type RecoveryOutcome,
  type RecoveryRecord,
  type RecoveryStep,
} from "../../sessions/worker-restart-budget";

export type { AntigravityRecoveryFault, AntigravityRecoveryOwner };

const handoffTable = "antigravity_upgrade_handoffs_v1";
const rootRestartSpacingMs = 15_000;

type RecoveryReservation =
  | { status: "reserved"; attempt: RecoveryAttempt }
  | { status: "pending" | "stale" | "already-attempted" }
  | { status: "budget"; retryAt: number };

type NoticeReservation = { status: "reserved" | "pending" | "delivered"; id: string } | null;

function writeLedger<T>(
  dataDir: string,
  create: boolean,
  write: (database: DatabaseSync) => T,
): T | null {
  // Maintenance yields to concurrent work. A failed transaction grants no management permit.
  const database = openManagedLedger(dataDir, create, 0);
  if (!database) return null;
  try {
    beginManagedLedgerWrite(database);
    const result = write(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}

function readByKey(database: DatabaseSync, key: string) {
  if (!hasTable(database, recoveryTable)) return null;
  const row = database
    .prepare(`SELECT ${recoveryColumns} FROM ${recoveryTable} WHERE fault_key=?`)
    .get(key);
  return row ? parseRecord(row) : null;
}

function readFault(database: DatabaseSync, parsed: AntigravityRecoveryFault, key: string) {
  const record = readByKey(database, key);
  if (record && JSON.stringify(record.fault) !== JSON.stringify(parsed))
    throw new Error("antigravity-recovery-identity-changed");
  return record;
}

function saveRecord(database: DatabaseSync, key: string, record: RecoveryRecord) {
  database
    .prepare("UPDATE antigravity_recovery_v1 SET record=? WHERE fault_key=?")
    .run(JSON.stringify(record), key);
}

function rootBudget(database: DatabaseSync, rootId: string, now: number, rootAction: boolean) {
  const rows = database
    .prepare(`SELECT ${recoveryColumns} FROM ${recoveryTable} WHERE root_id=?`)
    .all(rootId)
    .map(parseRecord);
  const roots = budget(
    rows.filter((row) => !row.fault.target).flatMap((row) => row.attempts),
    now,
    rootRestartSpacingMs,
  );
  if (rootAction) roots.pending ||= rows.some((row) => row.attempts.some(pending));
  return roots;
}

export class AntigravityRecoveryLedger {
  constructor(private readonly dataDir: string) {}

  read(fault: AntigravityRecoveryFault): RecoveryRecord | null {
    const parsed = faultSchema.parse(fault);
    return withManagedLedgerReader(
      this.dataDir,
      (database) => readFault(database, parsed, faultKey(parsed)),
      "no-wait",
    );
  }

  /** An unresolved management intent follows the original binding across lease epochs. */
  pendingForBinding(
    scope: Pick<AntigravityRecoveryFault, "rootId" | "bindingHostId" | "slotId"> & {
      target: NonNullable<AntigravityRecoveryFault["target"]>;
    },
    reservation?: RecoveryAttempt,
    lockedLedger?: DatabaseSync,
  ): boolean {
    const parsed = faultSchema
      .pick({
        rootId: true,
        bindingHostId: true,
        slotId: true,
        target: true,
      })
      .required()
      .parse(scope);
    const read = (database: DatabaseSync) => {
      if (!hasTable(database, recoveryTable)) return !!reservation;
      const rows = database
        .prepare(`SELECT ${recoveryColumns} FROM ${recoveryTable}
    WHERE root_id=? AND binding_host_id=? AND session_id=?`)
        .all(parsed.rootId, parsed.bindingHostId, parsed.target.sessionId);
      let ownReservation = false;
      for (const { fault, attempts } of rows.map(parseRecord)) {
        if (
          fault.slotId !== parsed.slotId ||
          fault.target?.nativeId !== parsed.target.nativeId ||
          fault.target.bindingCreatedAt !== parsed.target.bindingCreatedAt ||
          fault.target.workspaceId !== parsed.target.workspaceId
        )
          continue;
        for (const { status, ...ticket } of attempts) {
          if (!pending({ ...ticket, status })) continue;
          if (
            reservation &&
            status === "reserved" &&
            JSON.stringify(ticket) === JSON.stringify(reservation)
          ) {
            ownReservation = true;
          } else {
            return true;
          }
        }
      }
      // The caller must still hold its exact unconsumed reservation.
      return !!reservation && !ownReservation;
    };
    return lockedLedger
      ? read(lockedLedger)
      : (withManagedLedgerReader(this.dataDir, read, "no-wait") ?? !!reservation);
  }

  /** Exclude competing ledger writes until the frame is handed to the transport. */
  submitWrite<T>(check: (database: DatabaseSync) => void, submit: () => T): T {
    const database = openManagedLedger(this.dataDir, false, 0);
    if (!database) throw new Error("control-outcome-unconfirmed");
    try {
      beginManagedLedgerWrite(database);
      check(database);
      return submit();
    } finally {
      // No ledger changes and no waiting for the native reply under this lock.
      database.close();
    }
  }

  list(
    scope: { bindingHostId: string; rootId?: string },
    afterKey: string | null = null,
    pageSize = 64,
  ): { entries: Array<RecoveryRecord & { faultKey: string }>; nextCursor: string | null } {
    const host = identifier.parse(scope.bindingHostId);
    const root = fingerprint.optional().parse(scope.rootId);
    const cursor = fingerprint.nullable().parse(afterKey) ?? "";
    const limit = z.number().int().min(1).max(256).parse(pageSize);
    const entries =
      withManagedLedgerReader(
        this.dataDir,
        (database) => {
          if (!hasTable(database, recoveryTable)) return [];
          return database
            .prepare(`SELECT ${recoveryColumns} FROM ${recoveryTable}
            WHERE binding_host_id=? AND fault_key>? ${root ? "AND root_id=?" : ""}
            ORDER BY fault_key LIMIT ?`)
            .all(host, cursor, ...(root ? [root] : []), limit + 1)
            .map((row) => ({ ...parseRecord(row), faultKey: fingerprint.parse(row.fault_key) }));
        },
        "no-wait",
      ) ?? [];
    return {
      entries: entries.slice(0, limit),
      nextCursor: entries.length > limit ? entries[limit - 1]!.faultKey : null,
    };
  }

  reserve(
    fault: AntigravityRecoveryFault,
    step: RecoveryStep,
    owner: AntigravityRecoveryOwner,
    now = Date.now(),
    verify?: (database: DatabaseSync) => boolean,
  ): RecoveryReservation {
    const parsed = faultSchema.parse(fault);
    const actor = ownerSchema.parse(owner);
    const action = stepSchema.parse(step);
    timestamp.parse(now);
    if (!matchesStep(parsed, action, actor)) return { status: "stale" };
    const key = faultKey(parsed);
    const result = writeLedger<RecoveryReservation>(this.dataDir, true, (database) => {
      if (verify && verify(database) !== true) return { status: "stale" };
      database.exec(`
        CREATE TABLE IF NOT EXISTS ${recoveryTable} (
          fault_key TEXT PRIMARY KEY NOT NULL,
          binding_host_id TEXT NOT NULL,
          root_id TEXT NOT NULL,
          session_id TEXT,
          record TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS antigravity_recovery_root_v1 ON ${recoveryTable}(root_id);
        CREATE INDEX IF NOT EXISTS antigravity_recovery_session_v1 ON ${recoveryTable}(session_id);
        CREATE INDEX IF NOT EXISTS antigravity_recovery_host_v1 ON ${recoveryTable}(binding_host_id,fault_key);
      `);
      const existing = readByKey(database, key);
      if (existing && JSON.stringify(existing.fault) !== JSON.stringify(parsed))
        return { status: "stale" };
      const roots = rootBudget(database, parsed.rootId, now, action === "restart-root");
      const session = parsed.target && workerRestartBudget(database, parsed.target.sessionId, now);
      if (roots.pending || session?.pending || session?.maintenancePending)
        return { status: "pending" };
      if (existing?.attempts.some((item) => item.step === action))
        return { status: "already-attempted" };
      if (
        action === "same-attachment" &&
        existing?.attempts.some(({ step }) => step === "new-attachment")
      )
        return { status: "stale" };
      if (session) {
        if (session.retryAt !== null) return { status: "budget", retryAt: session.retryAt };
      } else if (roots.timestamps.length) {
        return { status: "budget", retryAt: Math.max(...roots.timestamps) + rootRestartSpacingMs };
      }
      const attempt = {
        ...actor,
        faultKey: key,
        attemptId: randomUUID(),
        step: action,
        attemptedAt: now,
      };
      const entry: RecoveryRecord = existing ?? {
        fault: parsed,
        attempts: [],
        nextCheckAt: null,
        notices: {},
      };
      entry.attempts.push({ ...attempt, status: "reserved" });
      entry.nextCheckAt = null;
      if (existing) saveRecord(database, key, entry);
      else
        database
          .prepare(`INSERT INTO antigravity_recovery_v1 (${recoveryColumns}) VALUES (?,?,?,?,?)`)
          .run(
            key,
            parsed.bindingHostId,
            parsed.rootId,
            parsed.target?.sessionId ?? null,
            JSON.stringify(entry),
          );
      return { status: "reserved", attempt };
    });
    if (!result) throw new Error("antigravity-recovery-ledger-unavailable");
    return result;
  }

  settle(
    attempt: RecoveryAttempt,
    outcome: RecoveryOutcome,
    nextCheckAt: number | null = null,
    verifyOwner?: (database: DatabaseSync) => boolean,
  ) {
    const expected = ticketSchema.parse(attempt);
    const status = outcomeSchema.parse(outcome);
    timestamp.nullable().parse(nextCheckAt);
    const { faultKey: key, attemptId } = expected;
    return (
      writeLedger(this.dataDir, false, (database) => {
        const record = readByKey(database, key);
        const row = record?.attempts.find((entry) => entry.attemptId === attemptId);
        if (!record || !row || !pending(row) || verifyOwner?.(database) === false) return false;
        const { status: _prior, ...ticket } = row;
        if (JSON.stringify(ticket) !== JSON.stringify(expected)) return false;
        row.status = status;
        record.nextCheckAt = nextCheckAt;
        saveRecord(database, key, record);
        return true;
      }) ?? false
    );
  }

  /** A crash after a notice reservation requires checking delivery by the stable ID. */
  reserveNotice(fault: AntigravityRecoveryFault, phase: NoticeStage): NoticeReservation {
    const parsed = faultSchema.parse(fault);
    const stage = noticeStageSchema.parse(phase);
    const key = faultKey(parsed);
    return writeLedger(this.dataDir, false, (database) => {
      const record = readFault(database, parsed, key);
      if (!record) return null;
      const existing = record.notices[stage];
      if (existing) return existing;
      if (
        stage === "recovered" &&
        !record.attempts.some(
          ({ step, status }) => step !== "restart-root" && status === "confirmed",
        )
      )
        return null;
      const id = noticeKey(key, stage);
      record.notices[stage] = { id, status: "pending" };
      saveRecord(database, key, record);
      return { status: "reserved" as const, id };
    });
  }

  recordNoticeDelivered(fault: AntigravityRecoveryFault, phase: NoticeStage, id: string) {
    const parsed = faultSchema.parse(fault);
    const stage = noticeStageSchema.parse(phase);
    const key = faultKey(parsed);
    return (
      writeLedger(this.dataDir, false, (database) => {
        const record = readFault(database, parsed, key);
        const notice = record?.notices[stage];
        if (!record || !notice || notice.id !== id) return false;
        if (notice.status === "delivered") return true;
        notice.status = "delivered";
        saveRecord(database, key, record);
        return true;
      }) ?? false
    );
  }

  prune(
    fault: AntigravityRecoveryFault,
    evidence: { dependenciesClear: boolean; faultClosed: boolean },
    now = Date.now(),
  ) {
    if (evidence.dependenciesClear !== true || evidence.faultClosed !== true) return false;
    const parsed = faultSchema.parse(fault);
    const key = faultKey(parsed);
    timestamp.parse(now);
    return (
      writeLedger(this.dataDir, false, (database) => {
        const record = readFault(database, parsed, key);
        if (!record || Object.values(record.notices).some(({ status }) => status !== "delivered"))
          return false;
        const windowMs = parsed.target ? WORKER_RESTART_WINDOW_MS : rootRestartSpacingMs;
        // Keep even unused attempts until their deduplication window has passed.
        if (record.attempts.some((item) => pending(item) || item.attemptedAt > now - windowMs))
          return false;
        return (
          database.prepare("DELETE FROM antigravity_recovery_v1 WHERE fault_key=?").run(key)
            .changes === 1
        );
      }) ?? false
    );
  }
}

const handoffSchema = ownerSchema
  .extend(targetSchema.shape)
  .extend(assignmentSchema.partial().shape)
  .extend({
    upgradeId: identifier,
    bindingHostId: identifier,
    requestId: identifier,
    deviceId: identifier,
    turnId: identifier.nullable(),
    queueOriginRequestId: identifier.optional(),
    attemptRequestId: identifier.optional(),
  })
  .refine(
    ({ leadId, leadCreatedAt, laneId, queueOriginRequestId, attemptRequestId }) =>
      !!leadId === !!leadCreatedAt &&
      !!leadId === !!laneId &&
      !!queueOriginRequestId === !!attemptRequestId,
  );

export type AntigravityUpgradeHandoff = z.infer<typeof handoffSchema>;
type HandoffProof = {
  admissionFrozen: boolean;
  originalWorkVerified: boolean;
  terminalConfirmed: boolean;
  descendantsVerified: boolean;
} & ({ kind: "drained" } | { kind: "authorized-interruption"; authorizationVerified: boolean });

function handoffIdentity(handoff: AntigravityUpgradeHandoff) {
  const identity = JSON.stringify(handoffSchema.parse(handoff));
  return { identity, key: digest([identity]) };
}

const handoffConclusion = z.enum(["drained", "authorized-interruption"]);

function handoffResult(database: DatabaseSync, key: string, identity: string) {
  if (!hasTable(database, handoffTable)) return null;
  const row = database
    .prepare(`SELECT identity,conclusion FROM ${handoffTable} WHERE work_key=?`)
    .get(key);
  if (!row) return null;
  if (row.identity !== identity) throw new Error("invalid-antigravity-upgrade-handoff");
  return handoffConclusion.parse(row.conclusion);
}

export function recordAntigravityUpgradeHandoff(
  dataDir: string,
  handoff: AntigravityUpgradeHandoff,
  proof: HandoffProof,
) {
  if (
    proof.admissionFrozen !== true ||
    proof.originalWorkVerified !== true ||
    proof.terminalConfirmed !== true ||
    proof.descendantsVerified !== true ||
    (proof.kind === "authorized-interruption" && proof.authorizationVerified !== true)
  )
    return false;
  const conclusion = handoffConclusion.parse(proof.kind);
  const { key, identity } = handoffIdentity(handoff);
  return (
    writeLedger(dataDir, true, (database) => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS ${handoffTable} (
          work_key TEXT PRIMARY KEY NOT NULL,
          identity TEXT NOT NULL,
          conclusion TEXT NOT NULL CHECK (conclusion IN ('drained','authorized-interruption'))
        ) WITHOUT ROWID
      `);
      const prior = handoffResult(database, key, identity);
      if (prior) return prior === conclusion;
      database
        .prepare(
          "INSERT INTO antigravity_upgrade_handoffs_v1 (work_key,identity,conclusion) VALUES (?,?,?)",
        )
        .run(key, identity, conclusion);
      return true;
    }) ?? false
  );
}

export function readAntigravityUpgradeHandoff(dataDir: string, handoff: AntigravityUpgradeHandoff) {
  return withManagedLedgerReader(
    dataDir,
    (database) => readAntigravityHandoffInLedger(database, handoff),
    "no-wait",
  );
}

export function readAntigravityHandoffInLedger(
  database: DatabaseSync,
  handoff: AntigravityUpgradeHandoff,
) {
  const { key, identity } = handoffIdentity(handoff);
  return handoffResult(database, key, identity);
}

export function removeAntigravityUpgradeHandoff(
  dataDir: string,
  handoff: AntigravityUpgradeHandoff,
  dependenciesClear: boolean,
) {
  if (dependenciesClear !== true) return false;
  const { key, identity } = handoffIdentity(handoff);
  return (
    writeLedger(dataDir, false, (database) => {
      if (!handoffResult(database, key, identity)) return false;
      return (
        database.prepare("DELETE FROM antigravity_upgrade_handoffs_v1 WHERE work_key=?").run(key)
          .changes === 1
      );
    }) ?? false
  );
}
