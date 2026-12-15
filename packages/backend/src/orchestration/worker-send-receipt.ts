import { z } from "zod";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import {
  controlDeliveryTrace,
  controlRequestFingerprint,
  projectControlDeliveryTrace,
  workerReviewRequestFingerprint,
} from "../control-delivery-trace";
import { readControlReceipt } from "../control-receipt";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { withManagedLedgerReader } from "../managed-ledger";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { OrchestrationService } from "../orchestration-service";
import {
  recordWorkerControl,
  workerRefusal as refuse,
  workerToolReason,
} from "../orchestration-tool-results";
import { hasWorkerTasksTable } from "../orchestration-turn-sources";
import { isObject, workerReason } from "../orchestration-worker-state";
import { hasForwardedWorkerDispatch } from "./worker-dispatch-ledger";

type Context = Pick<OrchestrationService, "registry" | "lanes">;

export function refuseWorkerQueueAppendWithoutScope(
  registry: LeadRegistry,
  lead: Lead,
  lane: Lane,
  requestId: string,
  live: Record<string, unknown>,
) {
  const operation = "queue-add";
  const trace = controlDeliveryTrace(requestId, {
    stage: "claude-admission",
    operation,
    check: "queue-scope-unavailable",
  });
  if (trace) recordLocalRuntimeTrace(trace);
  const recorded = recordWorkerControl(
    registry,
    lead.sessionId,
    lane.id,
    "send",
    requestId,
    REMOTE_CONTROL_OUTCOMES.notDispatched,
  );
  const reason = workerToolReason(workerReason(live)) ?? codes.staleClaudeRevision;
  return refuse(reason, { operation, ...(recorded && { requestId }) });
}

export async function readWorkerSendReceipt(
  { registry, lanes }: Context,
  lead: Lead,
  lane: Lane,
  input: unknown,
) {
  const parsed = z.uuid().safeParse(input);
  if (!parsed.success) return refuse(codes.invalidRequestDetail);
  const requestId = parsed.data;
  const stillAssigned = () => {
    const current = registry.get(lead.sessionId);
    return (
      current?.createdAt === lead.createdAt &&
      current.deviceId === lead.deviceId &&
      current.reason !== "authorization-changed" &&
      lanes.providerEnabled?.(lane.agent) !== false &&
      lanes.session(lane.sessionId)?.workspaceId === lane.workspaceId &&
      current.lanes.some(
        (worker) =>
          worker.id === lane.id &&
          worker.sessionId === lane.sessionId &&
          worker.workspaceId === lane.workspaceId,
      )
    );
  };
  if (!stillAssigned()) return refuse(codes.workerNotAssigned);
  const recordedRefusal = lead.records.some(
    (row) =>
      row.kind === "send" &&
      row.outcome === "refused" &&
      row.laneId === lane.id &&
      row.requestId === requestId,
  );
  const registered =
    recordedRefusal ||
    withManagedLedgerReader(
      registry.dataDir,
      (database) =>
        hasWorkerTasksTable(database) &&
        database
          .prepare(
            "SELECT 1 FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND request_id=? AND source IN ('worker-send','host-forwarded')",
          )
          .get(lead.sessionId, lane.id, requestId) !== undefined,
    );
  if (!registered) return refuse(codes.sessionUnavailable);

  const original = readControlReceipt(registry.dataDir, { requestId, deviceId: lead.deviceId });
  const matches = (value: unknown) =>
    isObject(value) &&
    value.found === true &&
    value.requestId === requestId &&
    value.sessionId === lane.sessionId &&
    value.workspaceId === lane.workspaceId &&
    ["send", "queue-add", "steer"].includes(String(value.operation));
  const receipt =
    matches(original) && "status" in original && original.status === "unknown"
      ? ((await lanes.workerReceipt?.(original, lead.deviceId)) ?? original)
      : original;
  if (!stillAssigned()) return refuse(codes.workerNotAssigned);
  const status = isObject(receipt) && matches(receipt) ? receipt.status : undefined;
  // The lead can refuse a send before the provider creates a receipt.
  const outcome =
    status === "accepted" || status === "not-dispatched"
      ? status
      : recordedRefusal && !original.found
        ? "not-dispatched"
        : "unknown";
  const reviewFingerprint = workerReviewRequestFingerprint(requestId);
  const trace = projectControlDeliveryTrace({
    requestFingerprint:
      reviewFingerprint && hasForwardedWorkerDispatch(registry.dataDir, lead, lane, requestId)
        ? reviewFingerprint
        : controlRequestFingerprint(requestId),
    stage: "worker-receipt",
    state: outcome,
    evidence:
      status !== undefined
        ? receipt === original
          ? "ledger"
          : "reconciled"
        : recordedRefusal && !original.found
          ? "orchestration-refusal"
          : "unverified",
  });
  if (trace) recordLocalRuntimeTrace(trace);
  return {
    text: JSON.stringify({ worker: lane.name, receipt: { requestId, controlOutcome: outcome } }),
  };
}
