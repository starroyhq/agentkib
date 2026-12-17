import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { observeControlReceipt } from "../control-receipt";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import {
  controlRequestFingerprint,
  projectControlDeliveryTrace,
  workerReviewRequestFingerprint,
} from "../control-delivery-trace";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { withManagedLedgerReader } from "../managed-ledger";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import { workerRefusal as refuse } from "../orchestration-tool-results";
import { hasWorkerTasksTable } from "../orchestration-turn-sources";
import type { LaneHost } from "./lane-host";
import { workerReadAssignment, workerReadLaneMatches } from "./worker-reads";
import type { WorkerReview } from "../worker-review/model";
import { hasCurrentReviewAttempt } from "../worker-review/state";
import {
  matchesWorkerControlReceipt,
  readRecordedWorkerDispatch,
  workerDispatchCounterevidence,
  workerReceiptVerdict,
} from "./worker-dispatch-ledger";
import { hasQueueCounterevidence, type WorkerReceiptOutcome } from "./worker-receipt-evidence";

type Context = { registry: LeadRegistry; lanes: LaneHost };
type ReceiptObservation = {
  outcome: WorkerReceiptOutcome;
  evidence: "ledger" | "orchestration-refusal" | "unverified";
  source?: unknown;
};
function settledReviewRefusal(db: DatabaseSync, lead: Lead, lane: Lane, requestId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_worker_reviews'").get())
    return false;
  const row = db
    .prepare(`SELECT record FROM orchestration_worker_reviews
    WHERE lead_id=? AND finished_at IS NULL AND
      CASE WHEN json_valid(record) THEN json_extract(record,'$.delivery.requestId')=? END`)
    .get(lead.sessionId, requestId);
  if (typeof row?.record !== "string") return false;
  const review = JSON.parse(row.record) as WorkerReview;
  const participant = review.participants[review.waitingFor];
  return (
    hasCurrentReviewAttempt(review) &&
    review.leadId === lead.sessionId &&
    review.delivery.status === "pending" &&
    review.delivery.deviceId === lead.deviceId &&
    Number.isFinite(review.delivery.refusedAt) &&
    participant?.laneId === lane.id &&
    participant.sessionId === lane.sessionId &&
    participant.workspaceId === lane.workspaceId
  );
}

function receiptOutcome(
  db: DatabaseSync,
  dataDir: string,
  lead: Lead,
  lane: Lane,
  requestId: string,
  explicitRefusal: boolean,
): ReceiptObservation {
  const unknown = { outcome: "unknown", evidence: "unverified" } as const;
  const scope = {
    requestId,
    sessionId: lane.sessionId,
    workspaceId: lane.workspaceId,
    deviceId: lead.deviceId,
    leadId: lead.sessionId,
    laneId: lane.id,
    agent: lane.agent ?? ("codex" as const),
    source: requestId[14] === "8" ? ("host-forwarded" as const) : ("worker-send" as const),
  };

  const { hasClaim, receipt } = observeControlReceipt(db, requestId, lead.deviceId);
  const dispatch = readRecordedWorkerDispatch(dataDir, lead, lane, requestId, db);
  if (dispatch === undefined) return unknown;
  if (hasClaim) {
    const outcome = matchesWorkerControlReceipt(
      receipt,
      scope,
      ["send", "queue-add", "steer"],
      dispatch,
    )
      ? workerReceiptVerdict(receipt, scope, dispatch)
      : "unknown";
    return {
      outcome,
      evidence: outcome === "unknown" ? "unverified" : "ledger",
      source: dispatch?.source,
    };
  }
  // The review can reuse its original number. Only a settled refusal for the
  // current claim and the absence of any independent activity prove no write.
  const counterevidence = dispatch ?? workerDispatchCounterevidence(db, scope);
  const review = dispatch?.source === "host-forwarded";
  const sameAttempt = review
    ? settledReviewRefusal(db, lead, lane, requestId)
    : requestId[14] === "4" && (!dispatch || dispatch.source === "worker-send");
  return explicitRefusal &&
    sameAttempt &&
    !counterevidence.started &&
    (counterevidence.taskSource === null || counterevidence.taskSource === scope.source) &&
    !hasQueueCounterevidence(counterevidence.queue) &&
    !dispatch?.item &&
    (!dispatch || dispatch.status === "not-dispatched")
    ? { outcome: "not-dispatched", evidence: "orchestration-refusal", source: dispatch?.source }
    : { ...unknown, source: dispatch?.source };
}

export function observeWorkerSendReceipt(context: Context, lead: Lead, lane: Lane, input: unknown) {
  const parsed = z.uuid().safeParse(input);
  if (!parsed.success) return refuse(codes.invalidRequestDetail);
  const requestId = parsed.data;
  const original = workerReadAssignment(context, lead, lane);
  if (!original) return refuse(codes.workerNotAssigned);
  const lastSend = ({ records }: Lead) => {
    for (let index = records.length - 1; index >= 0; index--) {
      const row = records[index];
      if (row?.kind === "send" && row.laneId === lane.id && row.requestId === requestId) return row;
    }
  };
  // The original registration can explain a pending query if the ledger cannot be read.
  // Only the registration in the same snapshot as the command can prove a terminal outcome.
  let registered = lastSend(original) !== undefined;
  let observation: ReceiptObservation = { outcome: "unknown", evidence: "unverified" };
  try {
    withManagedLedgerReader(
      context.registry.dataDir,
      (db) => {
        db.exec("BEGIN");
        try {
          const current = context.registry.observeLead(lead.sessionId, db);
          if (
            !current ||
            current.createdAt !== lead.createdAt ||
            current.deviceId !== lead.deviceId ||
            current.reason === "authorization-changed" ||
            !workerReadLaneMatches(context.lanes, current, lane)
          )
            return;
          const send = lastSend(current);
          const task = hasWorkerTasksTable(db)
            ? db
                .prepare(
                  `SELECT 1 FROM orchestration_worker_tasks
                  WHERE lead_id=? AND lane_id=? AND request_id=? AND source IN ('worker-send','host-forwarded')`,
                )
                .get(lead.sessionId, lane.id, requestId)
            : undefined;
          registered = send !== undefined || task !== undefined;
          if (registered)
            observation = receiptOutcome(
              db,
              context.registry.dataDir,
              lead,
              lane,
              requestId,
              send?.outcome === "refused",
            );
        } finally {
          db.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  } catch {
    // An unreadable ledger proves no terminal result.
  }
  if (!workerReadAssignment(context, lead, lane)) return refuse(codes.workerNotAssigned);
  if (!registered) return refuse(codes.sessionUnavailable);
  const { outcome, evidence, source } = observation;
  const trace = projectControlDeliveryTrace({
    requestFingerprint:
      source === "host-forwarded"
        ? (workerReviewRequestFingerprint(requestId) ?? controlRequestFingerprint(requestId))
        : controlRequestFingerprint(requestId),
    stage: "worker-receipt",
    state: outcome,
    evidence,
  });
  if (trace) recordLocalRuntimeTrace(trace);
  return {
    text: JSON.stringify({ worker: lane.name, receipt: { requestId, controlOutcome: outcome } }),
  };
}
