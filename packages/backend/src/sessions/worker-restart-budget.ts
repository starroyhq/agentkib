import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sharedSlotIdSchema } from "./managed-slot-id";

export const recoveryTable = "antigravity_recovery_v1";
export const WORKER_RESTART_WINDOW_MS = 60 * 60_000;
const MAX_WORKER_RESTARTS = 3;
export const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
export const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const timestamp = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - WORKER_RESTART_WINDOW_MS);
const epoch = z.number().int().positive();
export const targetSchema = z.strictObject({
  sessionId: identifier,
  nativeId: identifier,
  bindingCreatedAt: timestamp,
  workspaceId: identifier,
});
export const assignmentSchema = z.strictObject({
  leadId: identifier,
  leadCreatedAt: z.iso.datetime({ offset: true }),
  laneId: identifier,
});
const associationSchema = assignmentSchema.extend({ deviceId: identifier, requestId: identifier });
export const faultSchema = z.strictObject({
  rootId: fingerprint,
  faultId: identifier,
  slotId: sharedSlotIdSchema,
  leaseEpoch: epoch,
  bindingHostId: identifier,
  target: targetSchema.optional(),
  association: associationSchema.optional(),
});
export const ownerSchema = z.strictObject({
  runtimeBootId: identifier,
  hostInstanceId: identifier,
  slotId: sharedSlotIdSchema,
  leaseEpoch: epoch,
});
export const stepSchema = z.enum(["same-attachment", "restart-root", "new-attachment"]);
export const outcomeSchema = z.enum(["confirmed", "closed", "not-started", "unknown"]);
export const ticketSchema = ownerSchema.extend({
  faultKey: fingerprint,
  attemptId: z.uuid(),
  step: stepSchema,
  attemptedAt: timestamp,
});
const attemptSchema = ticketSchema.extend({
  status: outcomeSchema.or(z.literal("reserved")),
});
export const noticeStageSchema = z.enum(["waiting", "recovered"]);
const noticeSchema = z.strictObject({
  id: identifier,
  status: z.enum(["pending", "delivered"]),
});
const recordSchema = z.strictObject({
  fault: faultSchema,
  attempts: z.array(attemptSchema).min(1).max(2),
  nextCheckAt: timestamp.nullable(),
  notices: z.partialRecord(noticeStageSchema, noticeSchema),
});

export type AntigravityRecoveryFault = z.infer<typeof faultSchema>;
export type AntigravityRecoveryOwner = z.infer<typeof ownerSchema>;
export type RecoveryStep = z.infer<typeof stepSchema>;
export type RecoveryAttempt = z.infer<typeof ticketSchema>;
export type RecoveryOutcome = z.infer<typeof outcomeSchema>;
export type RecoveryRecord = z.infer<typeof recordSchema>;
export type NoticeStage = z.infer<typeof noticeStageSchema>;

export function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function faultKey(fault: AntigravityRecoveryFault) {
  return digest([
    fault.rootId,
    fault.bindingHostId,
    fault.slotId,
    fault.leaseEpoch,
    // Resolve host aliases to the same native binding before issuing a ticket.
    fault.target?.nativeId ?? null,
    fault.target?.bindingCreatedAt ?? null,
    fault.faultId,
  ]);
}

export function noticeKey(key: string, stage: NoticeStage) {
  return `antigravity-recovery:${digest([key, stage])}`;
}

export function hasTable(database: DatabaseSync, name: string) {
  const entry = database.prepare("SELECT type FROM sqlite_schema WHERE name=?").get(name);
  if (entry && entry.type !== "table") throw new Error("invalid-antigravity-recovery-ledger");
  return !!entry;
}

export const recoveryColumns = "fault_key,binding_host_id,root_id,session_id,record";

export function parseRecord(row: Record<string, unknown>): RecoveryRecord {
  const { fault_key: key, binding_host_id: host, root_id: root, session_id: session, record } = row;
  if (typeof record !== "string" || record.length > 8192)
    throw new Error("invalid-antigravity-recovery-record");
  const parsed = recordSchema.parse(JSON.parse(record));
  if (
    faultKey(parsed.fault) !== key ||
    parsed.fault.bindingHostId !== host ||
    parsed.fault.rootId !== root ||
    (parsed.fault.target?.sessionId ?? null) !== session ||
    parsed.attempts.some(
      (attempt) => attempt.faultKey !== key || !matchesStep(parsed.fault, attempt.step, attempt),
    ) ||
    new Set(parsed.attempts.map((attempt) => attempt.step)).size !== parsed.attempts.length ||
    Object.entries(parsed.notices).some(
      ([stage, notice]) => notice.id !== noticeKey(key, noticeStageSchema.parse(stage)),
    )
  )
    throw new Error("invalid-antigravity-recovery-record");
  return parsed;
}

export function matchesStep(
  fault: AntigravityRecoveryFault,
  step: RecoveryStep,
  owner: AntigravityRecoveryOwner,
) {
  if (fault.slotId !== owner.slotId) return false;
  if (step === "new-attachment") return !!fault.target && owner.leaseEpoch > fault.leaseEpoch;
  return (
    owner.leaseEpoch === fault.leaseEpoch &&
    (step === "restart-root" ? !fault.target : !!fault.target)
  );
}

export function pending(attempt: RecoveryRecord["attempts"][number]) {
  return attempt.status === "reserved" || attempt.status === "unknown";
}

export function budget(attempts: RecoveryRecord["attempts"], now: number, windowMs: number) {
  return {
    pending: attempts.some(pending),
    timestamps: attempts
      .filter(({ status, attemptedAt }) => status !== "not-started" && attemptedAt > now - windowMs)
      .map(({ attemptedAt }) => attemptedAt),
  };
}

/** Read explicit restart receipts and maintenance intents without turning either into the other. */
export function workerRestartBudget(database: DatabaseSync, sessionId: string, now: number) {
  const maintenance = hasTable(database, recoveryTable)
    ? database
        .prepare(`SELECT ${recoveryColumns} FROM ${recoveryTable} WHERE session_id=?`)
        .all(sessionId)
        .flatMap((row) => parseRecord(row).attempts)
    : [];
  const { pending: maintenancePending, timestamps } = budget(
    maintenance,
    now,
    WORKER_RESTART_WINDOW_MS,
  );
  let pending: { requestId: string; deviceId: string } | null = null;
  if (hasTable(database, "orchestration_worker_restarts")) {
    const cutoff = now - WORKER_RESTART_WINDOW_MS;
    for (const row of database
      .prepare(
        "SELECT request_id,device_id,attempted_at,pending FROM orchestration_worker_restarts " +
          "WHERE session_id=? AND (attempted_at>? OR pending=1) ORDER BY attempted_at",
      )
      .iterate(sessionId, cutoff)) {
      const at = timestamp.parse(row.attempted_at);
      if (row.pending === 1 && pending === null)
        pending = {
          requestId: z.string().parse(row.request_id),
          deviceId: z.string().parse(row.device_id),
        };
      else if (row.pending !== 0 && row.pending !== 1)
        throw new Error("invalid-worker-restart-reservation");
      // Include future timestamps after a wall-clock rollback.
      if (at > cutoff) timestamps.push(at);
    }
  }
  timestamps.sort((a, b) => a - b);
  const oldestLimited = timestamps.at(-MAX_WORKER_RESTARTS);
  const retryAt = oldestLimited === undefined ? null : oldestLimited + WORKER_RESTART_WINDOW_MS;
  return { pending, maintenancePending, retryAt };
}
