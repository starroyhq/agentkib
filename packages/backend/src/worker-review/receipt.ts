import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import { isLaneAgent, type Lead, type LeadRegistry } from "../orchestration-registry";
import { workerToolReason } from "../orchestration-tool-results";
import { isObject } from "../orchestration-worker-state";
import {
  matchesWorkerControlReceipt,
  readRecordedWorkerDispatch,
  workerDispatchCounterevidence,
  workerReceiptVerdict,
} from "../orchestration/worker-dispatch-ledger";
import { hasQueueCounterevidence } from "../orchestration/worker-receipt-evidence";
import type { ReviewReceipt } from "./delivery";
import type { ReviewParticipant, WorkerReview } from "./model";
import { hasCurrentReviewAttempt } from "./state";

type Source = { identity: string; receipt: ReviewReceipt };

function observe(
  db: DatabaseSync,
  registry: LeadRegistry,
  review: WorkerReview,
  worker: ReviewParticipant,
  checkAssignment: (lead: Lead) => boolean,
): Source | "blocked" | undefined {
  const { requestId, deviceId } = review.delivery;
  const lead = registry.observeLead(review.leadId, db);
  if (
    !hasCurrentReviewAttempt(review) ||
    !deviceId ||
    lead?.deviceId !== deviceId ||
    lead.reason === "authorization-changed" ||
    !checkAssignment(lead)
  )
    return "blocked";
  const agent = worker.agent ?? "codex";
  if (!isLaneAgent(agent)) return "blocked";
  const scope = {
    requestId,
    deviceId,
    sessionId: worker.sessionId,
    workspaceId: worker.workspaceId,
    agent,
    source: "host-forwarded" as const,
    leadId: lead.sessionId,
    laneId: worker.laneId,
  };
  const row = db
    .prepare(
      "SELECT request_id,session_id,device_id,phase,result,evidence,fingerprint FROM managed_commands WHERE request_id=?",
    )
    .get(requestId);
  const dispatch = readRecordedWorkerDispatch(
    registry.dataDir,
    lead,
    { ...worker, id: worker.laneId },
    requestId,
    db,
  );
  if (dispatch === undefined) return;
  const identity = JSON.stringify([lead.createdAt, lead.revision, scope, row, dispatch]);
  if (!row) {
    // The host queue and opened turn have independent evidence, even without the dispatch row.
    const counterevidence = dispatch ?? workerDispatchCounterevidence(db, scope);
    if (
      lead.paused ||
      counterevidence.started ||
      hasQueueCounterevidence(counterevidence.queue) ||
      (counterevidence.taskSource !== null && counterevidence.taskSource !== scope.source) ||
      (dispatch && dispatch.source !== scope.source) ||
      dispatch?.started ||
      dispatch?.status === "sent" ||
      dispatch?.status === "queued" ||
      dispatch?.item
    )
      return;
    return {
      identity: JSON.stringify([identity, counterevidence]),
      receipt: { status: "missing" },
    };
  }
  if (
    row.device_id !== deviceId ||
    row.session_id !== worker.sessionId ||
    typeof row.evidence !== "string"
  )
    return;
  if (row.phase !== "resolved" || typeof row.result !== "string")
    return { identity: JSON.stringify([identity, row]), receipt: { status: "pending" } };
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
    expectedRevision: evidence.expectedRevision,
    turnId: evidence.turnId,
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
  if (
    ack.recovery === "orphaned-claude-command" &&
    ack.controlOutcome === "unknown" &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.trim() &&
    ack.runtimeBootId === evidence.runtimeBootId
  )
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
  if (first === "blocked") return { status: first };
  if (!first) return { status: "pending" };
  return {
    ...first.receipt,
    confirm: (db) => {
      try {
        const current = read(db);
        return (
          typeof current === "object" &&
          current.identity === first.identity &&
          current.receipt.status === first.receipt.status
        );
      } catch {
        return false;
      }
    },
  };
}
