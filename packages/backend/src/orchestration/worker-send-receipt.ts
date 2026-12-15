import { z } from "zod";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import {
  controlDeliveryTrace,
  controlRequestFingerprint,
  projectControlDeliveryTrace,
  workerReviewRequestFingerprint,
} from "../control-delivery-trace";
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
import { workerReason } from "../orchestration-worker-state";
import { reviewDispatchUnsettled } from "../worker-review/ledger";
import {
  matchesWorkerControlReceipt,
  observeWorkerControlReceipt,
  workerReceiptVerdict,
} from "./worker-dispatch-ledger";
import { hasQueueCounterevidence } from "./worker-receipt-evidence";

type Context = Pick<OrchestrationService, "registry" | "lanes">;

export function sendReceiptScope<T extends Record<string, unknown>>(
  request: T,
  lead: Lead,
  lane: Lane,
  live: Record<string, unknown>,
  review: boolean,
) {
  return {
    ...request,
    workspaceId: lane.workspaceId,
    agent: typeof live.executionMode === "string" ? (lane.agent ?? ("codex" as const)) : undefined,
    leadId: lead.sessionId,
    laneId: lane.id,
    source: review ? ("host-forwarded" as const) : ("worker-send" as const),
  };
}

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
  const assignedLead = () => {
    const current = registry.get(lead.sessionId);
    if (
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
    )
      return current;
  };
  const current = assignedLead();
  if (!current) return refuse(codes.workerNotAssigned);
  const lastSend = (owner: Lead) => {
    for (let index = owner.records.length - 1; index >= 0; index--) {
      const row = owner.records[index];
      if (row?.kind === "send" && row.laneId === lane.id && row.requestId === requestId) return row;
    }
  };
  const registered =
    lastSend(current) !== undefined ||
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

  const { dataDir } = registry;
  const scope = {
    requestId,
    sessionId: lane.sessionId,
    workspaceId: lane.workspaceId,
    deviceId: lead.deviceId,
    leadId: lead.sessionId,
    laneId: lane.id,
  };
  const initial = observeWorkerControlReceipt(dataDir, scope);
  const original = initial?.receipt;
  const reviewFingerprint = workerReviewRequestFingerprint(requestId);
  const scoped = {
    ...scope,
    // Existing deployments can have receipts predating execution-mode evidence.
    ...(reviewFingerprint ||
    (original && "executionMode" in original && typeof original.executionMode === "string")
      ? { agent: lane.agent ?? ("codex" as const) }
      : {}),
    source: reviewFingerprint ? ("host-forwarded" as const) : ("worker-send" as const),
  };
  const matches = (value: unknown, recorded: NonNullable<typeof initial>["dispatch"]) =>
    matchesWorkerControlReceipt(value, scoped, ["send", "queue-add", "steer"], recorded);
  const reconcile =
    matches(original, initial?.dispatch) &&
    original.status === "unknown" &&
    lanes.workerReceipt !== undefined;
  if (reconcile) await lanes.workerReceipt?.(original, lead.deviceId);
  const after = assignedLead();
  if (!after) return refuse(codes.workerNotAssigned);
  const observation = reconcile ? observeWorkerControlReceipt(dataDir, scope) : initial;
  const receipt = observation?.receipt;
  const recorded = observation?.dispatch;
  const status =
    matches(receipt, recorded) && (!reconcile || receipt.operation === original.operation)
      ? workerReceiptVerdict(receipt, scoped, recorded)
      : undefined;
  const reconciled = reconcile && status === "accepted";
  const recordedRefusal =
    receipt?.found === false &&
    observation?.hasClaim === false &&
    recorded !== undefined &&
    !observation.counterevidence.started &&
    (observation.counterevidence.taskSource === null ||
      observation.counterevidence.taskSource === scoped.source) &&
    !hasQueueCounterevidence(observation.counterevidence.queue) &&
    !recorded?.item &&
    lastSend(after)?.outcome === "refused" &&
    (!reviewFingerprint || !reviewDispatchUnsettled(dataDir, lead, lane, requestId));
  const outcome =
    status === "accepted" || status === "not-dispatched"
      ? status
      : recordedRefusal
        ? "not-dispatched"
        : "unknown";
  const trace = projectControlDeliveryTrace({
    requestFingerprint:
      reviewFingerprint && recorded?.source === "host-forwarded"
        ? reviewFingerprint
        : controlRequestFingerprint(requestId),
    stage: "worker-receipt",
    state: outcome,
    evidence:
      status !== undefined && status !== "unknown"
        ? reconciled
          ? "reconciled"
          : "ledger"
        : recordedRefusal
          ? "orchestration-refusal"
          : "unverified",
  });
  if (trace) recordLocalRuntimeTrace(trace);
  return {
    text: JSON.stringify({ worker: lane.name, receipt: { requestId, controlOutcome: outcome } }),
  };
}
