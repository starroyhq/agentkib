import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";

const identity = z.string().min(1).max(256);
const processIdentity = z.strictObject({ pid: z.number().int().positive(), start: identity });
const offerSchema = z.strictObject({
  nativeSessionId: identity,
  workspaceId: identity,
  bindingId: identity,
  leaseId: identity,
  terminalInstanceId: identity,
  hostBootId: identity,
  deviceId: identity,
  authorizationRevision: identity,
  nativeProcess: processIdentity.optional(),
  reportId: identity,
  mergedIds: z.array(identity).max(128),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  receiptMode: z.enum(["taken", "durable"]),
  independent: z.boolean(),
});
const attemptSchema = offerSchema.extend({
  attemptId: z.uuid(),
  sessionId: identity,
  registrationId: z.uuid(),
  generation: z.number().int().positive(),
});
type ReportOffer = z.infer<typeof offerSchema>;
export type LeadReportSubmitAttempt = z.infer<typeof attemptSchema>;

export type LeadReportSubmitEvidence =
  | { kind: "abandoned" }
  | { kind: "started"; nativeMessageId: string }
  | { kind: "delivered"; nativeMessageId: string; turnId?: string }
  | { kind: "terminated"; process: z.infer<typeof processIdentity> };

type GatePolicy = {
  version: 1;
  createdAt: string;
  bootId: string;
  deviceId: string;
  paused: boolean;
  reason: string | null;
};
export type LeadReportSubmitGate = {
  sessionId: string;
  registrationId: string;
  generation: number;
  pauseId: string | null;
  confirmed: boolean;
  priorOutboxVerified: boolean;
};
type Gate = LeadReportSubmitGate & GatePolicy;

const schema = `
  CREATE TABLE IF NOT EXISTS lead_report_submit_gates(
    session_id TEXT PRIMARY KEY NOT NULL,
    registration_id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL CHECK(generation > 0),
    lead_created_at TEXT NOT NULL,
    host_boot_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    reason TEXT,
    pause_id TEXT,
    confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
    prior_outbox_verified INTEGER NOT NULL CHECK(prior_outbox_verified IN (0,1)),
    CHECK(confirmed = 0 OR (pause_id IS NOT NULL AND prior_outbox_verified = 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lead_report_submit_attempts(
    attempt_id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    registration_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    ordinary INTEGER NOT NULL CHECK(ordinary IN (0,1)),
    phase TEXT NOT NULL CHECK(phase IN ('offered','granted','abandoned','started','terminated','delivered')),
    members TEXT NOT NULL CHECK(json_valid(members) AND json_type(members)='array'
      AND json_array_length(members) BETWEEN 1 AND 129),
    context TEXT NOT NULL CHECK(json_valid(context) AND json_type(context)='object'),
    evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
    CHECK(json_extract(context,'$.attemptId') IS attempt_id
      AND json_extract(context,'$.sessionId') IS session_id
      AND json_extract(context,'$.registrationId') IS registration_id
      AND json_extract(context,'$.nativeSessionId') IS native_session_id
      AND json_extract(context,'$.bindingId') IS binding_id
      AND ordinary IS 1-json_extract(context,'$.independent')),
    CHECK((phase IN ('offered','granted')) = (evidence IS NULL))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lead_report_submit_prior_outboxes(
    binding_id TEXT PRIMARY KEY NOT NULL,
    native_session_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    pending INTEGER NOT NULL CHECK(pending IN (0,1))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS lead_report_submit_prior_native
    ON lead_report_submit_prior_outboxes(native_session_id, pending);
  CREATE UNIQUE INDEX IF NOT EXISTS lead_report_submit_live_native
    ON lead_report_submit_attempts(native_session_id) WHERE phase='granted';
  CREATE INDEX IF NOT EXISTS lead_report_submit_session
    ON lead_report_submit_attempts(session_id, phase, ordinary);
  CREATE INDEX IF NOT EXISTS lead_report_submit_binding
    ON lead_report_submit_attempts(binding_id, phase);
`;

function requireWrite(db: DatabaseSync) {
  if (!db.isTransaction) throw new Error("lead-report-submit-write-required");
}

function readGate(db: DatabaseSync, sessionId: string): Gate | undefined {
  const row = db
    .prepare(`
    SELECT registration_id,generation,lead_created_at,host_boot_id,device_id,reason,
      pause_id,confirmed,prior_outbox_verified
    FROM lead_report_submit_gates WHERE session_id=?
  `)
    .get(sessionId);
  if (!row) return;
  return {
    sessionId,
    version: 1,
    registrationId: z.uuid().parse(row.registration_id),
    generation: z.number().int().positive().parse(row.generation),
    pauseId: z.uuid().nullable().parse(row.pause_id),
    confirmed: row.confirmed === 1,
    priorOutboxVerified: row.prior_outbox_verified === 1,
    createdAt: identity.parse(row.lead_created_at),
    bootId: identity.parse(row.host_boot_id),
    deviceId: identity.parse(row.device_id),
    paused: row.pause_id !== null,
    reason: z.string().nullable().parse(row.reason),
  };
}

function currentGate(db: DatabaseSync, sessionId: string): Gate | undefined {
  const gate = readGate(db, sessionId);
  if (!gate) return;
  const matched = db
    .prepare(`
    SELECT 1 FROM orchestration_leads WHERE session_id=?
      AND json_extract(record, '$.version')=1
      AND json_extract(record, '$.sessionId')=?
      AND json_extract(record, '$.createdAt')=?
      AND json_extract(record, '$.bootId')=?
      AND json_extract(record, '$.deviceId')=?
      AND coalesce(json_extract(record, '$.paused'), 0)=?
      AND json_extract(record, '$.reason') IS ?
  `)
    .get(
      sessionId,
      sessionId,
      gate.createdAt,
      gate.bootId,
      gate.deviceId,
      Number(gate.paused),
      gate.reason,
    );
  return matched ? gate : undefined;
}

function matchesGate(current: Gate | undefined, expected: LeadReportSubmitGate): current is Gate {
  return (
    current?.registrationId === expected.registrationId &&
    current.generation === expected.generation &&
    current.pauseId === expected.pauseId
  );
}

function sealOffers(db: DatabaseSync, registrationId: string) {
  // These records have never been allowed to write. Granted records must outlive the gate.
  db.prepare(`
    UPDATE lead_report_submit_attempts SET phase='abandoned',evidence='{"kind":"sealed-before-grant"}'
    WHERE registration_id=? AND phase='offered'
  `).run(registrationId);
}

/** Called in the registry transaction, before returning any successful change of delegation. */
export function writeLeadReportSubmitGate(
  db: DatabaseSync,
  sessionId: string,
  policy: GatePolicy | null,
  change?: "registration" | "resume",
) {
  requireWrite(db);
  db.exec(schema);
  const previous = readGate(db, sessionId);
  if (!policy) {
    if (previous) {
      sealOffers(db, previous.registrationId);
      db.prepare("DELETE FROM lead_report_submit_gates WHERE session_id=?").run(sessionId);
    }
    return;
  }
  // Provider parking also encounters pre-registry rows. They can be parked, but
  // cannot authorize a terminal offer until a valid lead identity can be read.
  if (
    policy.version !== 1 ||
    !identity.safeParse(policy.createdAt).success ||
    !identity.safeParse(policy.bootId).success ||
    !identity.safeParse(policy.deviceId).success
  ) {
    if (previous) sealOffers(db, previous.registrationId);
    return;
  }
  const reason = policy.reason ?? null;
  const paused = policy.paused === true;
  const sameRegistration =
    previous && change !== "registration" && previous.createdAt === policy.createdAt;
  const registrationId = sameRegistration ? previous.registrationId : randomUUID();
  const newGeneration =
    !sameRegistration ||
    change === "resume" ||
    previous.paused !== paused ||
    previous.reason !== reason ||
    previous.deviceId !== policy.deviceId;
  const newBoot = previous?.bootId !== policy.bootId;
  if (!newGeneration && !newBoot) return;
  if (previous) sealOffers(db, previous.registrationId);
  const generation = sameRegistration ? previous.generation + Number(newGeneration) : 1;
  const pauseId = paused ? (newGeneration ? randomUUID() : previous!.pauseId) : null;
  db.prepare(`
    INSERT INTO lead_report_submit_gates
      (session_id,registration_id,generation,lead_created_at,host_boot_id,device_id,reason,pause_id,confirmed,prior_outbox_verified)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      registration_id=excluded.registration_id,generation=excluded.generation,
      lead_created_at=excluded.lead_created_at,host_boot_id=excluded.host_boot_id,
      device_id=excluded.device_id,reason=excluded.reason,pause_id=excluded.pause_id,
      confirmed=excluded.confirmed,prior_outbox_verified=excluded.prior_outbox_verified
  `).run(
    sessionId,
    registrationId,
    generation,
    policy.createdAt,
    policy.bootId,
    policy.deviceId,
    reason,
    pauseId,
    Number(!newGeneration && previous?.confirmed === true),
    Number(sameRegistration ? previous.priorOutboxVerified : false),
  );
}

const phases = z.enum(["offered", "granted", "abandoned", "started", "terminated", "delivered"]);

function readAttempt(db: DatabaseSync, attemptId: string) {
  const row = db
    .prepare("SELECT phase, context, evidence FROM lead_report_submit_attempts WHERE attempt_id=?")
    .get(attemptId);
  return (
    row && {
      context: attemptSchema.parse(JSON.parse(String(row.context))),
      phase: phases.parse(row.phase),
      evidence: row.evidence === null ? null : String(row.evidence),
    }
  );
}

function pruneAbandonedAttempts(db: DatabaseSync, bindingId: string): void {
  // Missing attempt IDs cannot authorize a write. Keep only recent zero-write receipts.
  db.prepare(`
    DELETE FROM lead_report_submit_attempts WHERE attempt_id IN (
      SELECT attempt_id FROM lead_report_submit_attempts
      WHERE binding_id=? AND phase='abandoned' ORDER BY rowid DESC LIMIT -1 OFFSET 16
    )`).run(bindingId);
}

function sameAttempt(stored: LeadReportSubmitAttempt, supplied: LeadReportSubmitAttempt) {
  return JSON.stringify(stored) === JSON.stringify(attemptSchema.parse(supplied));
}

function allowedByGate(gate: Gate, offer: ReportOffer) {
  return (
    gate.priorOutboxVerified &&
    gate.deviceId === offer.deviceId &&
    gate.bootId === offer.hostBootId &&
    (!gate.paused ||
      (offer.independent &&
        gate.reason !== "authorization-changed" &&
        gate.reason !== "usage-limit"))
  );
}

function verifySynchronously(check: () => boolean) {
  // Do not treat an accidentally returned Promise as an authorization.
  return check() === true;
}

export class LeadReportSubmitLedger {
  constructor(private readonly dataDir: string) {}

  #write<T>(change: (db: DatabaseSync) => T, create = false): T {
    const db = openManagedLedger(this.dataDir, create, 0);
    if (!db) throw new Error("lead-report-submit-ledger-unavailable");
    try {
      beginManagedLedgerWrite(db);
      const result = change(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
  }

  state(sessionId: string): LeadReportSubmitGate | undefined {
    return (
      withManagedLedgerReader(this.dataDir, (db) => currentGate(db, sessionId), "no-wait") ??
      undefined
    );
  }

  attempt(attemptId: string) {
    return withManagedLedgerReader(this.dataDir, (db) => readAttempt(db, attemptId), "no-wait");
  }

  trackOutbox(
    binding: { bindingId: string; nativeSessionId: string; sessionId: string },
    previouslyBound: boolean,
  ): void {
    this.#write((db) => {
      db.exec(schema);
      db.prepare(`
        INSERT INTO lead_report_submit_prior_outboxes(binding_id,native_session_id,session_id,pending)
        VALUES (?,?,?,?) ON CONFLICT(binding_id) DO NOTHING
      `).run(
        binding.bindingId,
        binding.nativeSessionId,
        binding.sessionId,
        Number(previouslyBound),
      );
      const stored = db
        .prepare(`
        SELECT native_session_id,session_id FROM lead_report_submit_prior_outboxes WHERE binding_id=?
      `)
        .get(binding.bindingId);
      if (
        stored?.native_session_id !== binding.nativeSessionId ||
        stored.session_id !== binding.sessionId
      )
        throw new Error("lead-report-submit-outbox-identity-changed");
    }, true);
  }

  priorOutboxPending(nativeSessionId: string): boolean {
    return (
      withManagedLedgerReader(
        this.dataDir,
        (db) =>
          !!db
            .prepare(`
        SELECT 1 FROM lead_report_submit_prior_outboxes WHERE native_session_id=? AND pending=1
      `)
            .get(nativeSessionId),
        "no-wait",
      ) ?? true
    );
  }

  confirmPriorOutboxExit(nativeSessionId: string): void {
    this.#write((db) =>
      db
        .prepare(`
      UPDATE lead_report_submit_prior_outboxes SET pending=0 WHERE native_session_id=? AND pending=1
    `)
        .run(nativeSessionId),
    );
  }

  activeForBinding(bindingId: string, reportId: string) {
    return withManagedLedgerReader(
      this.dataDir,
      (db) => {
        const row = db
          .prepare(`
        SELECT attempt_id FROM lead_report_submit_attempts
        WHERE binding_id=? AND phase<>'abandoned' AND json_extract(context,'$.reportId')=?
      `)
          .get(bindingId, reportId);
        return typeof row?.attempt_id === "string" ? readAttempt(db, row.attempt_id) : undefined;
      },
      "no-wait",
    );
  }

  hasUnsettledBinding(bindingId: string): boolean {
    return (
      withManagedLedgerReader(
        this.dataDir,
        (db) =>
          !!db
            .prepare(`
        SELECT 1 FROM lead_report_submit_attempts WHERE binding_id=? AND phase<>'abandoned'
            AND json_extract(evidence,'$.retired') IS NOT 1
        UNION ALL SELECT 1 FROM lead_report_submit_prior_outboxes WHERE binding_id=? AND pending=1
        LIMIT 1
      `)
            .get(bindingId, bindingId),
        "no-wait",
      ) ?? true
    );
  }

  sealUnissued(attemptId: string): boolean {
    return this.#write(
      (db) =>
        db
          .prepare(`
      UPDATE lead_report_submit_attempts SET phase='abandoned',evidence='{"kind":"sealed-before-grant"}'
      WHERE attempt_id=? AND phase='offered'
    `)
          .run(attemptId).changes === 1,
    );
  }

  markDeliveredRetired(attemptId: string): void {
    this.#write((db) =>
      db
        .prepare(`
      UPDATE lead_report_submit_attempts SET evidence=json_set(evidence,'$.retired',1)
      WHERE attempt_id=? AND phase='delivered'
    `)
        .run(attemptId),
    );
  }

  /** The bridge supplies a positive outbox or process check after its boot reconciliation. */
  resolvePriorOutbox(expected: LeadReportSubmitGate, verified: () => boolean): boolean {
    return this.#write((db) => {
      const gate = currentGate(db, expected.sessionId);
      if (!matchesGate(gate, expected) || !verifySynchronously(verified)) return false;
      db.prepare(
        "UPDATE lead_report_submit_gates SET prior_outbox_verified=1 WHERE session_id=?",
      ).run(gate.sessionId);
      return true;
    });
  }

  /** The bridge must retain the original before publishing the returned offer to the plugin. */
  offer(expected: LeadReportSubmitGate, input: ReportOffer): LeadReportSubmitAttempt | null {
    const offer = offerSchema.parse(input);
    const members = [offer.reportId, ...offer.mergedIds];
    if (new Set(members).size !== members.length) return null;
    return this.#write((db) => {
      const gate = currentGate(db, expected.sessionId);
      if (!matchesGate(gate, expected) || !allowedByGate(gate, offer)) return null;
      const group = JSON.stringify(members);
      const blocked = db
        .prepare(`
        SELECT 1 FROM lead_report_submit_attempts
        WHERE phase<>'abandoned' AND EXISTS(
          SELECT 1 FROM json_each(members) stored
          WHERE stored.value IN (SELECT value FROM json_each(?))
        ) LIMIT 1
      `)
        .get(group);
      if (blocked) return null;
      const counts = db
        .prepare(`
        WITH live AS (
          SELECT binding_id FROM lead_report_submit_attempts
          WHERE phase<>'abandoned' AND json_extract(evidence,'$.retired') IS NOT 1
        ), occupied AS (
          SELECT binding_id FROM live
          UNION SELECT binding_id FROM lead_report_submit_prior_outboxes WHERE pending=1
        )
        SELECT (SELECT count(*) FROM live) AS total,
          (SELECT count(*) FROM live WHERE binding_id=?) AS bound,
          (SELECT count(*) FROM occupied) AS bindings,
          (SELECT count(*) FROM occupied WHERE binding_id=?) AS occupied_here
      `)
        .get(offer.bindingId, offer.bindingId);
      if (
        Number(counts?.total) >= 64 * 16 ||
        Number(counts?.bound) >= 16 ||
        (Number(counts?.bindings) >= 64 && !counts?.occupied_here)
      )
        return null;
      pruneAbandonedAttempts(db, offer.bindingId);
      const attempt = attemptSchema.parse({
        ...offer,
        attemptId: randomUUID(),
        sessionId: gate.sessionId,
        registrationId: gate.registrationId,
        generation: gate.generation,
      });
      db.prepare(`
        INSERT INTO lead_report_submit_attempts
          (attempt_id,session_id,registration_id,native_session_id,binding_id,ordinary,phase,members,context)
        VALUES (?,?,?,?,?,?,'offered',?,?)
      `).run(
        attempt.attemptId,
        attempt.sessionId,
        attempt.registrationId,
        attempt.nativeSessionId,
        attempt.bindingId,
        Number(!attempt.independent),
        group,
        JSON.stringify(attempt),
      );
      return attempt;
    });
  }

  /** A repeated request can inspect the old state but can never obtain another positive reply. */
  grant(
    attempt: LeadReportSubmitAttempt,
    runtimeBootId: string,
    assertCurrent: (db: DatabaseSync) => boolean,
    nativeProcess?: LeadReportSubmitAttempt["nativeProcess"],
  ): boolean {
    return this.#write((db) => {
      const stored = readAttempt(db, attempt.attemptId);
      if (stored?.phase !== "offered" || !sameAttempt(stored.context, attempt)) return false;
      const gate = currentGate(db, attempt.sessionId);
      if (
        !gate ||
        gate.registrationId !== attempt.registrationId ||
        gate.generation !== attempt.generation ||
        runtimeBootId !== attempt.hostBootId ||
        !allowedByGate(gate, attempt) ||
        db
          .prepare(
            "SELECT 1 FROM lead_report_submit_attempts WHERE native_session_id=? AND phase='granted'",
          )
          .get(attempt.nativeSessionId) ||
        !verifySynchronously(() => assertCurrent(db))
      )
        return false;
      return (
        db
          .prepare(
            "UPDATE lead_report_submit_attempts SET phase='granted',context=? WHERE attempt_id=? AND phase='offered'",
          )
          .run(
            JSON.stringify({ ...attempt, ...(nativeProcess && { nativeProcess }) }),
            attempt.attemptId,
          ).changes === 1
      );
    });
  }

  /** Called only with evidence authenticated and verified by the bridge. Old claims can settle old attempts. */
  settle(attempt: LeadReportSubmitAttempt, evidence: LeadReportSubmitEvidence): boolean {
    return this.#write((db) => {
      const stored = readAttempt(db, attempt.attemptId);
      if (!stored || !sameAttempt(stored.context, attempt)) return false;
      const record = JSON.stringify(evidence);
      if (stored.phase === evidence.kind)
        return (
          evidence.kind === "abandoned" ||
          (evidence.kind === "delivered"
            ? JSON.parse(stored.evidence!).nativeMessageId === evidence.nativeMessageId
            : stored.evidence === record)
        );
      if (evidence.kind === "abandoned") {
        if (stored.phase !== "offered" && stored.phase !== "granted") return false;
      } else if (evidence.kind === "terminated") {
        const native = stored.context.nativeProcess;
        if (
          stored.phase !== "granted" ||
          !native ||
          native.pid !== evidence.process.pid ||
          native.start !== evidence.process.start
        )
          return false;
      } else {
        identity.parse(evidence.nativeMessageId);
        if (
          !(
            stored.phase === "granted" ||
            (evidence.kind === "delivered" &&
              (stored.phase === "terminated" ||
                (stored.phase === "started" &&
                  JSON.parse(stored.evidence!).nativeMessageId === evidence.nativeMessageId)))
          )
        )
          return false;
      }
      db.prepare(
        "UPDATE lead_report_submit_attempts SET phase=?,evidence=? WHERE attempt_id=?",
      ).run(evidence.kind, record, attempt.attemptId);
      return true;
    });
  }

  grantedForNative(nativeSessionId: string): LeadReportSubmitAttempt[] {
    return (
      withManagedLedgerReader(
        this.dataDir,
        (db) =>
          db
            .prepare(
              "SELECT context FROM lead_report_submit_attempts WHERE native_session_id=? AND phase='granted'",
            )
            .all(nativeSessionId)
            .map(({ context }) => attemptSchema.parse(JSON.parse(String(context)))),
        "no-wait",
      ) ?? []
    );
  }

  confirmPause(
    expected: LeadReportSubmitGate,
    nativeSessionId?: string,
  ): "checking" | "confirmed" | "superseded" {
    return this.#write((db) => {
      const gate = currentGate(db, expected.sessionId);
      if (!matchesGate(gate, expected) || !gate.pauseId) return "superseded";
      if (
        !gate.priorOutboxVerified ||
        db
          .prepare(`
          SELECT 1 FROM lead_report_submit_attempts
          WHERE (session_id=? OR native_session_id=?) AND phase='granted' AND ordinary=1
        `)
          .get(gate.sessionId, nativeSessionId ?? null)
      )
        return "checking";
      db.prepare("UPDATE lead_report_submit_gates SET confirmed=1 WHERE session_id=?").run(
        gate.sessionId,
      );
      return "confirmed";
    });
  }
}
