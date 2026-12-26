import type { DatabaseSync } from "node:sqlite";
import { registerManagedRecordGuard } from "../managed/transition-write-sink";
import { stableJson } from "./control-fingerprint";
import { consumeTransitionPermit, type TransitionPermit } from "./transition-authority";

export type UploadWrite = "attachment-started" | "attachment-ended" | "attachment-withdrawn";
export type UploadEvidence = {
  requestId: string;
  before: string;
  after: string;
  action: UploadWrite;
};
type Pending = UploadEvidence & { permit: TransitionPermit };
const writes = new WeakMap<DatabaseSync, { pending?: Pending }>();
export const uploadEvidenceSubject = ({ requestId, before, after, action }: UploadEvidence) =>
  stableJson([requestId, before, after, action]);

/** An old runtime sees the original schema. Each current writer guards the private pin transition. */
export function registerWriteGuards(database: DatabaseSync): void {
  registerManagedRecordGuard(database);
  if (writes.has(database)) return;
  const current: { pending?: Pending } = {};
  database.function("consume_queued_upload_write", (requestId, before, after) => {
    const pending = current.pending;
    if (
      !pending ||
      !database.isTransaction ||
      pending.requestId !== requestId ||
      pending.before !== before ||
      pending.after !== after
    )
      return 0;
    consumeTransitionPermit(pending.permit, pending.action, uploadEvidenceSubject(pending), [
      `command:${pending.action}`,
    ]);
    current.pending = undefined;
    return 1;
  });
  const pin = (value: string) =>
    `json_extract(CASE WHEN json_valid(${value}) THEN ${value} ELSE '{}' END,'$.queuedSubmission')`;
  database.exec(`CREATE TEMP TRIGGER guard_queued_upload_evidence
    BEFORE UPDATE OF evidence ON main.managed_commands
    WHEN ${pin("OLD.evidence")} IS NOT ${pin("NEW.evidence")}
    BEGIN
      SELECT CASE WHEN consume_queued_upload_write(OLD.request_id, OLD.evidence, NEW.evidence) != 1
        THEN RAISE(ABORT,'queued-upload-permit-required') END;
    END`);
  writes.set(database, current);
}

/** The exact receipt and single-use permission are bound at the SQL mutation. */
/* write-port: queued-upload-evidence */
export function writeQueuedUploadEvidence(
  database: DatabaseSync,
  evidence: UploadEvidence,
  permit: TransitionPermit,
): void {
  const state = writes.get(database);
  if (!state || state.pending || !database.isTransaction || evidence.before === evidence.after)
    throw new Error("queued-upload-permit-required");
  state.pending = { ...evidence, permit };
  try {
    const stored = database
      .prepare(`UPDATE managed_commands SET evidence=?
      WHERE request_id=? AND evidence=?`)
      .run(evidence.after, evidence.requestId, evidence.before);
    if (stored.changes !== 1 || state.pending) throw new Error("control-outcome-unconfirmed");
  } finally {
    state.pending = undefined;
  }
}
