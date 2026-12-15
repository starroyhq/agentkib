import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { workerToolReason } from "../orchestration-tool-results";
import { isObject } from "../orchestration-worker-state";
import {
  matchesWorkerControlReceipt,
  readRecordedWorkerDispatch,
  workerReceiptVerdict,
} from "../orchestration/worker-dispatch-ledger";
import type { ReviewReceipt } from "./delivery";
import type { ReviewParticipant, WorkerReview } from "./model";

type Source = { identity: string; receipt: ReviewReceipt };

function observe(
  db: DatabaseSync,
  registry: LeadRegistry,
  review: WorkerReview,
  worker: ReviewParticipant,
  checkAssignment: (lead: Lead) => boolean,
): Source | undefined {
  const { requestId, deviceId } = review.delivery;
  const lead = registry.observeLead(review.leadId, db);
  if (
    !deviceId ||
    lead?.deviceId !== deviceId ||
    lead.reason === "authorization-changed" ||
    !checkAssignment(lead)
  )
    return;
  const scope = {
    requestId,
    deviceId,
    sessionId: worker.sessionId,
    workspaceId: worker.workspaceId,
  };
  const row = db
    .prepare(
      "SELECT request_id,session_id,device_id,phase,result,evidence,fingerprint FROM managed_commands WHERE request_id=?",
    )
    .get(requestId);
  const dispatch = readRecordedWorkerDispatch(registry.dataDir, lead, worker, requestId, db);
  if (dispatch === undefined) return;
  const identity = JSON.stringify([lead.createdAt, lead.revision, scope, row, dispatch]);
  if (!row) {
    // A known acceptance may precede the late receipt. Absence cannot override it.
    if (
      lead.paused ||
      dispatch?.started ||
      dispatch?.status === "sent" ||
      dispatch?.status === "queued" ||
      dispatch?.item
    )
      return;
    return { identity, receipt: { status: "missing" } };
  }
  if (
    row.device_id !== deviceId ||
    row.session_id !== worker.sessionId ||
    row.phase !== "resolved" ||
    typeof row.evidence !== "string" ||
    typeof row.result !== "string"
  )
    return;
  const evidence: unknown = JSON.parse(row.evidence);
  const ack: unknown = JSON.parse(row.result);
  if (!isObject(evidence) || !isObject(ack)) return;
  const receipt = {
    found: true,
    requestId,
    sessionId: row.session_id,
    workspaceId: evidence.workspaceId,
    operation: evidence.operation,
    executionMode: evidence.executionMode,
    runtimeBootId: evidence.runtimeBootId,
    // The actual result is classified below. The resolved phase alone proves no outcome.
    status:
      ack.accepted === true ? "accepted" : ack.accepted === false ? "not-dispatched" : "unknown",
    ack,
  };
  if (!matchesWorkerControlReceipt(receipt, scope, ["send", "queue-add"], dispatch)) return;
  const outcome = workerReceiptVerdict(receipt, scope, dispatch);
  if (outcome === "accepted") return { identity, receipt: { status: outcome } };
  if (outcome === "not-dispatched" && !lead.paused)
    return {
      identity,
      receipt: {
        status: outcome,
        reason:
          workerToolReason(ack.error) ?? workerToolReason(ack.reason) ?? codes.workerActionFailed,
      },
    };
  if (ack.recovery === "orphaned-claude-command" && ack.controlOutcome === "unknown")
    return { identity, receipt: { status: "unconfirmed" } };
}

export function readReviewReceipt(
  registry: LeadRegistry,
  review: WorkerReview,
  worker: ReviewParticipant,
  checkAssignment: (lead: Lead) => boolean,
): ReviewReceipt {
  const read = (db: DatabaseSync) => observe(db, registry, review, worker, checkAssignment);
  const first = withManagedLedgerReader(
    registry.dataDir,
    (db) => {
      db.exec("BEGIN");
      try {
        return read(db);
      } finally {
        db.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
  if (!first) return { status: "pending" };
  return {
    ...first.receipt,
    confirm: (db) => {
      try {
        const current = read(db);
        return (
          current?.identity === first.identity && current.receipt.status === first.receipt.status
        );
      } catch {
        return false;
      }
    },
  };
}
