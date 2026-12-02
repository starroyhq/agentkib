import {
  REMOTE_ERROR_CODES,
  type ProjectAgentReviewSummary,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { readControlReceipt } from "../control-receipt";
import { openManagedLedger, withManagedLedgerReader } from "../managed-ledger";
import type { EndpointResult } from "../orchestration-endpoint";
import {
  addLeadRecord,
  isLaneAgent,
  type Lane,
  type Lead,
  type LeadRegistry,
} from "../orchestration-registry";
import { workerCallRefusal, workerRefusal, workerToolReason } from "../orchestration-tool-results";
import {
  isObject,
  workerIsRunning,
  workerLimit,
  workerStatus,
} from "../orchestration-worker-state";
import type { WorkerTaskSource } from "../orchestration-turn-sources";
import { recordReports } from "../report-delivery";
import { workerReportPart } from "../worker-report-parts";
import {
  WorkerReviewDeliveryPump,
  type ReviewDeliveryOptions,
  type ReviewDispatch,
  type ReviewPreflight,
} from "./delivery";
import { WorkerReviewLedger } from "./ledger";
import type { WorkerReviewReply } from "./messages";
import type { ReviewParticipant, ReviewStopReason, WorkerReview } from "./model";
import {
  createWorkerReview,
  finishWorkerReview,
  observeWorkerReviewEnd,
  observeWorkerReviewStart,
} from "./state";

const result = (value: unknown): EndpointResult => ({ text: JSON.stringify(value) });
const participant = (lane: Lane): ReviewParticipant => ({
  laneId: lane.id,
  sessionId: lane.sessionId,
  workspaceId: lane.workspaceId,
  label: lane.name,
  agent: lane.agent,
});
const participantLabel = (worker: ReviewParticipant) => worker.label ?? worker.laneId;
const reviewInfo = (review: WorkerReview) => ({
  exchange: review.exchange,
  subject: review.subject,
  author: participantLabel(review.participants.author),
  reviewer: participantLabel(review.participants.reviewer),
  round: review.round,
  maxRounds: review.maxRounds,
  waitingFor: participantLabel(review.participants[review.waitingFor]),
  createdAt: new Date(review.createdAt).toISOString(),
});
const view = (review: WorkerReview) => ({
  ...reviewInfo(review),
  status: review.outcome ?? review.hold ?? review.delivery.status,
});

function reviewLeadPause(lead: Lead): ReviewStopReason | undefined {
  const { reason } = lead;
  if (
    reason === "user-paused" ||
    reason === "authorization-changed" ||
    reason === "auto-turn-limit"
  )
    return reason;
}

type WorkerReviewAccess = {
  closed(): boolean;
  enabledLead(id: string): boolean;
  inAssignedWorkspace(lane: Lane): boolean;
  readState(
    id: string,
  ): Promise<{ live: Record<string, unknown> | null; reason?: RemoteErrorCode }>;
  send(lead: Lead, worker: string, review: WorkerReview): Promise<EndpointResult>;
};

export class WorkerReviewRuntime {
  readonly pump: WorkerReviewDeliveryPump;

  constructor(
    private readonly registry: LeadRegistry,
    private readonly options: WorkerReviewAccess,
    kickReports: (leadId: string) => void,
  ) {
    this.pump = new WorkerReviewDeliveryPump(
      {
        active: () => this.#read((ledger) => ledger.active()) ?? [],
        unreported: () => this.#read((ledger) => ledger.unreported()) ?? [],
        replace: (previous, next) => this.#write((ledger) => ledger.replace(previous, next)),
        prune: (now) => {
          if (this.#read(() => true)) this.#write((ledger) => ledger.prune(now));
        },
      },
      {
        preflight: (review, worker) => this.#reviewPreflight(review, worker),
        dispatch: (review, worker) => this.#dispatchReview(review, worker),
        readReceipt: async (review, worker) => this.#receipt(review, worker),
        report: async (review, report) => {
          if (!this.registry.get(review.leadId)) return;
          this.registry.updateReports(review.leadId, (lead, keys) => {
            const assigned = lead.lanes.find(
              ({ id }) => id === review.participants.reviewer.laneId,
            );
            const reviewer = review.participants.reviewer;
            const lane: Lane = assigned ?? {
              id: reviewer.laneId,
              name: reviewer.label ?? reviewer.laneId,
              sessionId: reviewer.sessionId,
              workspaceId: reviewer.workspaceId,
              policyId: null,
              title: null,
              lastReport: null,
              createdAt: lead.createdAt,
              reportedTurns: [],
              agent: isLaneAgent(reviewer.agent) ? reviewer.agent : undefined,
            };
            const key = `review:${report.id}`;
            if (!keys.rememberDurable(lane, key)) return;
            const occurredAt = review.finishedAt ?? Date.now();
            recordReports(
              lead,
              report.id,
              [
                {
                  text: report.text,
                  occurredAt,
                  urgent: report.urgent,
                  meta: workerReportPart(lane, occurredAt, {
                    kind: "turn-ended",
                    outcome: "completed",
                    meta: {
                      reviewExchange: review.exchange,
                      reviewOutcome: review.outcome ?? "closed",
                    },
                  }),
                },
              ],
              lead.paused,
            );
            addLeadRecord(lead, "report", lane.id, report.id, key);
          });
          kickReports(review.leadId);
        },
      },
    );
  }

  validAssignment(lead: Lead, review: WorkerReview): boolean {
    return (
      !this.options.closed() &&
      this.options.enabledLead(lead.sessionId) &&
      Object.values(review.participants).every((participant) =>
        lead.lanes.some(
          (lane) =>
            lane.id === participant.laneId &&
            lane.sessionId === participant.sessionId &&
            lane.workspaceId === participant.workspaceId &&
            this.options.inAssignedWorkspace(lane),
        ),
      )
    );
  }

  async #reviewPreflight(
    review: WorkerReview,
    worker: ReviewParticipant,
  ): Promise<ReviewPreflight> {
    const lead = this.registry.get(review.leadId);
    if (!lead || !this.validAssignment(lead, review)) return { state: "removed" };
    const pause = lead.reason === "usage-limit" ? "lead-usage-limit" : reviewLeadPause(lead);
    const ready = (busy: boolean): ReviewPreflight => ({
      state: "ready",
      busy,
      pause,
      deviceId: lead.deviceId,
    });
    if (pause && pause !== "lead-usage-limit") return ready(false);
    const { live, reason } = await this.options.readState(worker.sessionId);
    if (!live)
      return { state: "refused", reason: reason ?? REMOTE_ERROR_CODES.workerNotControllable };
    const limit = workerLimit(live);
    if (limit)
      return {
        state: limit.continueAt != null && limit.manual == null ? "waiting-limit" : "limited",
      };
    return ready(workerIsRunning(workerStatus(live)));
  }

  async #dispatchReview(review: WorkerReview, worker: ReviewParticipant): Promise<ReviewDispatch> {
    const lead = this.registry.get(review.leadId);
    if (!lead || !this.validAssignment(lead, review))
      return { outcome: "not-dispatched", reason: REMOTE_ERROR_CODES.workerNotAssigned };
    if (lead.deviceId !== review.delivery.deviceId)
      return { outcome: "not-dispatched", reason: REMOTE_ERROR_CODES.delegationPaused };
    const lane = lead.lanes.find(({ id }) => id === worker.laneId)!;
    const reply = await this.options.send(lead, lane.name, review).catch(workerCallRefusal);
    const result: unknown = JSON.parse(reply.text);
    if (!isObject(result)) return { outcome: "unknown" };
    if (result.controlOutcome === "not-dispatched")
      return {
        outcome: "not-dispatched",
        reason: workerToolReason(result.reason) ?? REMOTE_ERROR_CODES.workerActionFailed,
      };
    return { outcome: result.accepted === true ? "accepted" : "unknown" };
  }

  #read<T>(read: (ledger: WorkerReviewLedger) => T): T | undefined {
    return (
      withManagedLedgerReader(this.registry.dataDir, (database) =>
        WorkerReviewLedger.exists(database) ? read(new WorkerReviewLedger(database)) : undefined,
      ) ?? undefined
    );
  }

  #write<T>(write: (ledger: WorkerReviewLedger) => T): T {
    const database = openManagedLedger(this.registry.dataDir, true);
    if (!database) throw new Error("session-unavailable");
    try {
      return write(new WorkerReviewLedger(database));
    } finally {
      database.close();
    }
  }

  #receipt(
    review: WorkerReview,
    worker: ReviewParticipant,
  ): Awaited<ReturnType<ReviewDeliveryOptions["readReceipt"]>> {
    if (!review.delivery.deviceId) return { status: "pending" };
    const receipt = readControlReceipt(this.registry.dataDir, {
      requestId: review.delivery.requestId,
      deviceId: review.delivery.deviceId,
    });
    if (!receipt.found) return { status: "missing" };
    if (
      !("sessionId" in receipt) ||
      receipt.sessionId !== worker.sessionId ||
      (receipt.operation !== "send" && receipt.operation !== "queue-add")
    )
      return { status: "pending" };
    if (receipt.status === "accepted") return { status: "accepted" };
    const ack = receipt.ack as Record<string, unknown> | null;
    if (receipt.status === "not-dispatched")
      return {
        status: "not-dispatched",
        reason: typeof ack?.reason === "string" ? ack.reason : "worker-action-failed",
      };
    return { status: ack?.recovery === "orphaned-claude-command" ? "unconfirmed" : "pending" };
  }

  list(leadId: string) {
    return this.#read((ledger) => ledger.active(leadId).map(view)) ?? [];
  }

  overview(
    lead: Lead,
    visibleLanes: ReadonlySet<string>,
  ): { reviews?: ProjectAgentReviewSummary[] } {
    if (visibleLanes.size < 2) return {};
    const pause = reviewLeadPause(lead);
    const reviews = this.#read((ledger) =>
      ledger.active(lead.sessionId).flatMap((review): ProjectAgentReviewSummary[] => {
        const { author, reviewer } = review.participants;
        if (!visibleLanes.has(author.laneId) || !visibleLanes.has(reviewer.laneId)) return [];
        const hold = pause ?? review.hold;
        const status =
          hold === "participant-usage-limit"
            ? "waiting-limit"
            : hold
              ? "paused"
              : review.waitingFor === "author"
                ? "fixing"
                : "reviewing";
        return [{ ...reviewInfo(review), status }];
      }),
    );
    return reviews?.length ? { reviews } : {};
  }

  canDispatch(lead: Lead, claim: WorkerReview): boolean {
    if (!this.validAssignment(lead, claim)) return false;
    const current = this.#read((ledger) => ledger.get(lead.sessionId, claim.exchange));
    return (
      !!current &&
      current.finishedAt === undefined &&
      current.delivery.status === "dispatching" &&
      current.delivery.requestId === claim.delivery.requestId &&
      current.delivery.deviceId === lead.deviceId
    );
  }

  needsImmediateReport(
    database: DatabaseSync,
    sources: () => readonly WorkerTaskSource[],
  ): boolean {
    return (
      WorkerReviewLedger.exists(database) &&
      sources().some(({ source }) => source === "host-forwarded")
    );
  }

  tool(
    lead: Lead,
    input: Record<string, unknown>,
    assignment: (name: unknown) => Lane,
  ): EndpointResult {
    if (typeof input.exchange === "string" && /^x-[a-f0-9]{8}$/.test(input.exchange)) {
      const current = this.#read((ledger) => ledger.get(lead.sessionId, input.exchange as string));
      if (!current) return workerRefusal("worker-not-assigned");
      if (input.cancel !== true)
        return result({
          ...view(current),
          conclusions: current.conclusions,
          outcome: current.outcome,
        });
      const next = finishWorkerReview(current, "cancelled", Date.now());
      if (next !== current && !this.#write((ledger) => ledger.replace(current, next)))
        return workerRefusal(REMOTE_ERROR_CODES.staleState);
      return result({ accepted: true, controlOutcome: "accepted", ...view(next) });
    }
    if (
      input.exchange !== undefined ||
      input.cancel !== undefined ||
      typeof input.subject !== "string" ||
      typeof input.text !== "string" ||
      (input.head !== undefined && typeof input.head !== "string") ||
      (input.reviewText !== undefined && typeof input.reviewText !== "string") ||
      (input.first !== undefined && input.first !== "author" && input.first !== "reviewer") ||
      (input.maxRounds !== undefined && input.maxRounds !== 2 && input.maxRounds !== 3)
    )
      return workerRefusal("invalid-request");
    const review = createWorkerReview(
      {
        leadId: lead.sessionId,
        workspaceId: lead.scope.workspaceIds[0] ?? "",
        author: participant(assignment(input.author)),
        reviewer: participant(assignment(input.reviewer)),
        subject: input.subject,
        text: input.text,
        head: input.head,
        reviewText: input.reviewText,
        first: input.first,
        maxRounds: input.maxRounds,
      },
      lead.lanes.map(participant),
      Date.now(),
    );
    return this.#write((ledger) => ledger.create(review))
      ? result({ accepted: true, controlOutcome: "accepted", exchange: review.exchange })
      : workerRefusal("worker-action-failed");
  }

  start(leadId: string, lane: Lane, requestId: string): void {
    const review = this.#read((ledger) =>
      ledger.active(leadId).find((item) => item.delivery.requestId === requestId),
    );
    if (!review) return;
    const next = observeWorkerReviewStart(review, lane.id, requestId, Date.now());
    if (next !== review) this.#write((ledger) => ledger.replace(review, next));
  }

  /** Consume only a turn attributed to the currently outstanding forwarded request. */
  observeEnd(
    database: DatabaseSync,
    leadId: string,
    lane: Lane,
    turnId: string,
    sources: readonly WorkerTaskSource[],
    outcome: string,
    parsed: WorkerReviewReply | undefined,
  ): { suppress?: true; annotation?: string; changed?: true } | undefined {
    const forwarded = sources
      .filter(({ source }) => source === "host-forwarded")
      .map(({ requestId }) => requestId);
    if (!forwarded.length || !WorkerReviewLedger.exists(database)) return;
    const ledger = new WorkerReviewLedger(database);
    const review = ledger
      .active(leadId)
      .find((item) => forwarded.includes(item.delivery.requestId));
    if (!review) return;
    const status =
      outcome === "completed" || outcome === "ended"
        ? "completed"
        : outcome === "cancelled" || outcome === "aborted" || outcome === "stopped"
          ? "stopped"
          : "failed";
    const observed = observeWorkerReviewEnd(
      review,
      {
        laneId: lane.id,
        turnKey: turnId,
        requestIds: forwarded,
        status,
        reply: "",
        parsed,
        alsoDirectTask: sources.some(({ source }) => source === "worker-send"),
      },
      Date.now(),
    );
    const changed = observed.review !== review && ledger.replace(review, observed.review);
    return {
      ...(changed && { changed: true }),
      ...(observed.report === "suppress" && { suppress: true }),
      ...(observed.report === "annotate" && {
        annotation: `Review ${review.exchange}: ${observed.review.outcome ?? "turn-failed"}`,
      }),
    };
  }
}
