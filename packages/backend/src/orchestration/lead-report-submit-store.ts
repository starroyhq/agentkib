import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const identity = z.string().min(1).max(256);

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
export type Gate = LeadReportSubmitGate & GatePolicy;

export const LEAD_REPORT_SUBMIT_SCHEMA = `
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

export function currentGate(db: DatabaseSync, sessionId: string): Gate | undefined {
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

export function readLeadResumeGate(db: DatabaseSync, sessionId: string): Gate | undefined {
  try {
    return currentGate(db, sessionId);
  } catch {
    // An older, missing or unreadable gate cannot attest to a displayed pause.
    return;
  }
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
  change?: "registration" | "resume" | "resume-policy",
) {
  requireWrite(db);
  db.exec(LEAD_REPORT_SUBMIT_SCHEMA);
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
    change === "resume-policy" ||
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
