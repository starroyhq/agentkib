import { mutateLeadReport } from "../orchestration/lead-report-commit";
import {
  REMOTE_ERROR_CODES,
  type ProjectAgentReviewSummary,
  type RemoteErrorCode,
  type WorkerReportPart,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { openManagedLedger, withManagedLedgerReader } from "../managed-ledger";
import type { EffectSourceCheck } from "../managed/effect-permission";
import type { EndpointResult } from "../orchestration-endpoint";
import { isReviewTurnLimited, type LaneReport } from "../orchestration-report-content";
import { addLeadRecord, type Lane, type Lead, type LeadRegistry } from "../orchestration-registry";
import {
  observeWorkerControl,
  workerCallRefusal,
  workerRefusal,
  workerToolReason,
} from "../orchestration-tool-results";
import {
  isObject,
  workerIsRunning,
  workerLimit,
  workerLimitBlocksAfterProbe,
  workerStatus,
} from "../orchestration-worker-state";
import type { reportKeyWriter } from "../orchestration-report-keys";
import type { WorkerTaskSource } from "../orchestration-turn-sources";
import { withInternalLeadCallerWait, type LeadCallerWait } from "../orchestration/caller-wait";
import { recordReports, type ReportDelivery } from "../report-delivery";
import { workerReportPart } from "../worker-report-parts";
import { WorkerReviewDeliveryPump, type ReviewDispatch, type ReviewPreflight } from "./delivery";
import { WorkerReviewLedger } from "./ledger";
import type { WorkerReviewReply } from "./messages";
import { readReviewReceipt } from "./receipt";
import { reviewLeadPause, type ReviewParticipant, type WorkerReview } from "./model";
import {
  createWorkerReview,
  finishWorkerReview,
  hasCurrentReviewAttempt,
  holdForParticipantQuota,
  observeWorkerReviewEnd,
  observeWorkerReviewStart,
  quotaHoldStartedAt,
} from "./state";

const QUOTA_PROBE_INTERVAL_MS = 60_000;

const result = (value: unknown): EndpointResult => ({ text: JSON.stringify(value) });
const participant = (lane: Lane): ReviewParticipant => ({
  laneId: lane.id,
  sessionId: lane.sessionId,
  workspaceId: lane.workspaceId,
  label: lane.name,
  agent: lane.agent,
});
const participantLabel = (worker: ReviewParticipant) => worker.label ?? worker.laneId;
function refusalReason(review: WorkerReview) {
  const reason = review.delivery.refusalReason;
  if (review.outcome === "delivery-failed") return workerToolReason(reason);
  if (
    reason !== REMOTE_ERROR_CODES.workerRunning &&
    review.delivery.status === "pending" &&
    !review.hold &&
    !review.outcome
  )
    return workerToolReason(reason);
}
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
function view(review: WorkerReview) {
  const deliveryRefusalReason = refusalReason(review);
  return {
    ...reviewInfo(review),
    status: review.outcome ?? review.hold ?? review.delivery.status,
    ...(deliveryRefusalReason && { deliveryRefusalReason }),
  };
}

type WorkerReviewAccess = {
  closed(): boolean;
  enabledLead(id: string): boolean;
  inAssignedWorkspace(lane: Lane): boolean;
  readState(
    id: string,
  ): Promise<{ live: Record<string, unknown> | null; reason?: RemoteErrorCode }>;
  refreshQuota?(id: string): Promise<boolean | undefined> | undefined;
  send(
    lead: Lead,
    worker: string,
    review: WorkerReview,
    wait: LeadCallerWait,
  ): Promise<EndpointResult>;
};

export class WorkerReviewRuntime {
  readonly pump: WorkerReviewDeliveryPump;
  readonly #nextQuotaProbe = new Map<string, number>();
  readonly #sessionAvailability = new Map<string, boolean>();

  constructor(
    private readonly registry: LeadRegistry,
    private readonly options: WorkerReviewAccess,
    kickReports: (leadId: string) => void,
    appendLiveDetails: (
      lead: Lead,
      keys: ReturnType<typeof reportKeyWriter>,
      report: ReportDelivery,
    ) => void,
    sortAvailableUsageReports: (lead: Lead) => void,
  ) {
    this.pump = new WorkerReviewDeliveryPump(
      {
        active: () => this.#read((ledger) => ledger.active()) ?? [],
        unreported: () => this.#read((ledger) => ledger.unreported()) ?? [],
        replace: (previous, next, confirm) =>
          this.#write((ledger) => {
            const uncertain =
              previous.delivery.status === "dispatching" || previous.delivery.status === "unknown";
            if (!uncertain && previous.finishedAt === undefined)
              return ledger.replace(previous, next, confirm);
            return ledger.replace(previous, next, (database) => {
              const lead = this.registry.observeLead(previous.leadId, database);
              return (
                this.#maySettleDelivery(previous, lead) &&
                (confirm === undefined || confirm(database))
              );
            });
          }),
        prune: (now) => {
          if (this.#read(() => true)) this.#write((ledger) => ledger.prune(now));
        },
      },
      {
        preflight: (review, worker) => this.#reviewPreflight(review, worker),
        dispatch: (review, worker) => this.#dispatchReview(review, worker),
        readReceipt: async (review, worker) =>
          readReviewReceipt(this.registry, review, worker, (lead) =>
            this.validAssignment(lead, review),
          ),
        report: async (review, report) => {
          this.registry.updateReports(review.leadId, (lead, keys) => {
            if (!this.#maySettleDelivery(review, lead))
              throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
            const lanes = [review.participants.author, review.participants.reviewer]
              .map(({ laneId }) => lead.lanes.find(({ id }) => id === laneId))
              .filter((lane) => lane !== undefined);
            const lane = lanes.at(-1);
            const key = `review:${report.id}`;
            if (!keys.rememberDurable({ id: "worker-review" }, key)) return;
            const occurredAt = review.finishedAt ?? Date.now();
            const removed = review.outcome === "participant-removed";
            const [batchId] = mutateLeadReport(lead, "collect", () =>
              recordReports(
                lead,
                report.id,
                [
                  {
                    text: removed ? `Review ${review.exchange}: participant-removed` : report.text,
                    occurredAt,
                    urgent: report.urgent,
                    ...(!removed &&
                      lane && {
                        sourceLaneIds: lanes.map(({ id }) => id),
                        meta: workerReportPart(lane, occurredAt, {
                          kind: "turn-ended",
                          outcome: "completed",
                          meta: {
                            reviewExchange: review.exchange,
                            reviewOutcome: review.outcome ?? "closed",
                          },
                        }),
                      }),
                  },
                ],
                lead.paused,
                Date.now(),
                (batch) => appendLiveDetails(lead, keys, batch),
              ),
            );
            addLeadRecord(lead, "report", lane?.id ?? null, batchId ?? null, key);
            sortAvailableUsageReports(lead);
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
      Object.values(review.participants).every(
        (participant) =>
          this.#sessionAvailability.get(participant.sessionId) !== false &&
          lead.lanes.some(
            (lane) =>
              lane.id === participant.laneId &&
              lane.sessionId === participant.sessionId &&
              lane.workspaceId === participant.workspaceId &&
              (lane.agent ?? "codex") === (participant.agent ?? "codex") &&
              this.options.inAssignedWorkspace(lane),
          ),
      )
    );
  }

  #maySettleDelivery(review: WorkerReview, lead: Lead | null) {
    if (
      !lead ||
      lead.reason === "authorization-changed" ||
      (review.delivery.deviceId && lead.deviceId !== review.delivery.deviceId) ||
      !hasCurrentReviewAttempt(review)
    )
      return false;
    // An already committed result may still report to its original lead after members leave.
    return review.finishedAt === undefined
      ? this.validAssignment(lead, review)
      : !this.options.closed() && this.options.enabledLead(lead.sessionId);
  }

  async #reviewPreflight(
    review: WorkerReview,
    worker: ReviewParticipant,
  ): Promise<ReviewPreflight> {
    const lead = this.registry.get(review.leadId);
    if (!lead || !this.validAssignment(lead, review)) return { state: "removed" };
    const pause =
      lead.paused && lead.reason === "usage-limit" ? "lead-usage-limit" : reviewLeadPause(lead);
    const ready = (status: string): Extract<ReviewPreflight, { state: "ready" }> => ({
      state: "ready",
      busy: workerIsRunning(status),
      ...(status === "idle" && { idle: true }),
      pause,
      deviceId: lead.deviceId,
    });
    if (pause && pause !== "lead-usage-limit") return ready("paused");
    const { live, reason } = await this.options.readState(worker.sessionId);
    if (live !== null || this.#sessionAvailability.has(worker.sessionId))
      this.#sessionAvailability.set(worker.sessionId, live !== null);
    const current = this.registry.get(review.leadId);
    if (!current || !this.validAssignment(current, review)) return { state: "removed" };
    const currentPause = reviewLeadPause(current);
    if (currentPause) return { ...ready("paused"), pause: currentPause };
    if (!live)
      return { state: "refused", reason: reason ?? REMOTE_ERROR_CODES.workerNotControllable };
    const status = workerStatus(live);
    const limit = workerLimit(live);
    if (live.usageLimitPending === true) return { state: "waiting-limit" };
    // A correlated start already settled the hold. A provider may retain the old
    // quota marker until that turn ends. A running delivery cannot be sent again.
    if (
      review.delivery.status === "running" &&
      review.quotaHeldAt === undefined &&
      review.hold !== "participant-usage-limit" &&
      workerIsRunning(status)
    )
      return ready(status);
    if (!limit) {
      // Some providers omit the last quota reading while running or disconnected.
      if (quotaHoldStartedAt(review) !== undefined && status !== "idle")
        return { state: "waiting-limit" };
      return ready(status);
    }
    const now = Date.now();
    if (
      status !== "idle" ||
      limit.continueAt !== null ||
      limit.resetsAt === null ||
      limit.resetsAt > now ||
      (this.#nextQuotaProbe.get(worker.sessionId) ?? 0) > now
    )
      return { state: "waiting-limit" };
    for (const [id, nextAt] of this.#nextQuotaProbe)
      if (nextAt <= now) this.#nextQuotaProbe.delete(id);
    this.#nextQuotaProbe.set(worker.sessionId, now + QUOTA_PROBE_INTERVAL_MS);
    const refreshed = await this.options.refreshQuota?.(worker.sessionId)?.catch(() => false);
    if (refreshed === undefined) this.#nextQuotaProbe.delete(worker.sessionId);
    if (refreshed !== true)
      return workerLimitBlocksAfterProbe(limit, refreshed, now)
        ? { state: "waiting-limit" }
        : ready("idle");
    const { live: checked } = await this.options.readState(worker.sessionId);
    return checked &&
      checked.usageLimitPending !== true &&
      !workerLimit(checked) &&
      workerStatus(checked) === "idle"
      ? ready("idle")
      : { state: "waiting-limit" };
  }

  async #dispatchReview(review: WorkerReview, worker: ReviewParticipant): Promise<ReviewDispatch> {
    const lead = this.registry.get(review.leadId);
    if (!lead || !this.validAssignment(lead, review))
      return { outcome: "not-dispatched", reason: REMOTE_ERROR_CODES.workerNotAssigned };
    if (lead.deviceId !== review.delivery.deviceId)
      return { outcome: "not-dispatched", reason: REMOTE_ERROR_CODES.delegationPaused };
    const lane = lead.lanes.find(({ id }) => id === worker.laneId)!;
    const reply = await withInternalLeadCallerWait((wait) =>
      observeWorkerControl("worker_send", () =>
        this.options.send(lead, lane.name, review, wait).catch(workerCallRefusal),
      ),
    );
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

  list(leadId: string, visible: ReadonlySet<string>) {
    return (
      this.#read((ledger) =>
        ledger
          .active(leadId)
          .filter(
            ({ participants }) =>
              visible.has(participants.author.laneId) && visible.has(participants.reviewer.laneId),
          )
          .map(view),
      ) ?? []
    );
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
        const deliveryRefusalReason = hold ? undefined : refusalReason(review);
        const status =
          hold === "participant-usage-limit"
            ? "waiting-limit"
            : hold || deliveryRefusalReason
              ? "paused"
              : review.waitingFor === "author"
                ? "fixing"
                : "reviewing";
        return [
          {
            ...reviewInfo(review),
            authorSessionId: author.sessionId,
            reviewerSessionId: reviewer.sessionId,
            status,
            ...(deliveryRefusalReason && { deliveryRefusalReason }),
          },
        ];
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
      hasCurrentReviewAttempt(current) &&
      current.delivery.requestId === claim.delivery.requestId &&
      current.delivery.deviceId === lead.deviceId
    );
  }

  tool(
    lead: Lead,
    input: Record<string, unknown>,
    assignment: (name: unknown) => Lane,
    assertSource?: EffectSourceCheck,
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
    return this.#write((ledger) => ledger.create(review, assertSource))
      ? result({ accepted: true, controlOutcome: "accepted", exchange: review.exchange })
      : workerRefusal("worker-action-failed");
  }

  start(leadId: string, lane: Lane, requestId: string, continuation?: boolean): void {
    const review = this.#read((ledger) =>
      ledger
        .active(leadId)
        .find((item) =>
          continuation
            ? item.participants[item.waitingFor].laneId === lane.id &&
              item.delivery.status === "running" &&
              quotaHoldStartedAt(item) !== undefined
            : item.delivery.requestId === requestId,
        ),
    );
    if (!review) return;
    const next = observeWorkerReviewStart(review, lane.id, requestId, Date.now(), continuation);
    if (next !== review) this.#write((ledger) => ledger.replace(review, next));
  }

  async withFailureEvidence(leadId: string, lane: Lane, report: LaneReport | null) {
    if (
      report?.meta?.outcome !== "failed" ||
      !report.turnKeys ||
      !this.#read((ledger) =>
        ledger
          .active(leadId)
          .some((review) => review.participants[review.waitingFor].laneId === lane.id),
      )
    )
      return report;
    const evidence = await this.options.readState(lane.sessionId).catch(() => undefined);
    return isReviewTurnLimited(evidence?.live ?? null, report.turnKeys)
      ? { ...report, reviewLimit: true as const }
      : report;
  }

  observeLimit(
    database: DatabaseSync,
    lead: Lead,
    lane: Lane,
    meta: WorkerReportPart | undefined,
  ): { changed: true; annotation?: never; suppress?: never } | undefined {
    if (meta?.kind !== "usage-limit" || !WorkerReviewLedger.exists(database)) return;
    const ledger = new WorkerReviewLedger(database);
    const now = Date.now();
    let changed = false;
    for (const review of ledger.active(lead.sessionId)) {
      if (review.participants[review.waitingFor].laneId !== lane.id) continue;
      const { status } = review.delivery;
      if (status === "dispatching" || status === "unknown") continue;
      const next = holdForParticipantQuota(review, now, review.delivery, reviewLeadPause(lead));
      if (next !== review && ledger.replace(review, next)) changed = true;
    }
    return changed ? { changed: true } : undefined;
  }

  /** A forwarded request or a valid verdict from the pinned Worker can bind a turn. */
  observeEnd(
    database: DatabaseSync,
    lead: Lead,
    lane: Lane,
    turnId: string,
    sources: readonly WorkerTaskSource[],
    outcome: string,
    parsed: WorkerReviewReply | undefined,
    limited: boolean | undefined,
  ): { suppress?: true; annotation?: string; changed?: true } | undefined {
    const forwarded = sources
      .filter(({ source }) => source === "host-forwarded")
      .map(({ requestId }) => requestId);
    if ((!forwarded.length && !parsed) || !WorkerReviewLedger.exists(database)) return;
    const ledger = new WorkerReviewLedger(database);
    const attributed = forwarded.length
      ? ledger.active(lead.sessionId).find((item) => forwarded.includes(item.delivery.requestId))
      : undefined;
    const review = attributed ?? (parsed && ledger.get(lead.sessionId, parsed.verdict.exchange));
    if (!review || review.finishedAt !== undefined) return;
    if (attributed && limited && review.participants[review.waitingFor].laneId === lane.id) {
      const next = holdForParticipantQuota(
        review,
        Date.now(),
        review.delivery,
        reviewLeadPause(lead),
      );
      const changed = next !== review && ledger.replace(review, next);
      return {
        ...(changed && { changed: true }),
        ...(!sources.some(({ source }) => source === "worker-send") && { suppress: true }),
      };
    }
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
    const { observation } = observed;
    if (
      observation !== "unrelated" &&
      (changed || observation === "duplicate" || observation === "late")
    ) {
      recordLocalRuntimeTrace({
        kind: "worker-review",
        observation: observed.review.outcome === "no-verdict" ? "no-verdict" : observation,
        count: 1,
      });
    }
    return {
      ...(changed && { changed: true }),
      ...(observed.report === "suppress" && { suppress: true }),
      ...(observed.report === "annotate" && {
        annotation: `Review ${review.exchange}: ${observed.review.outcome ?? "turn-failed"}`,
      }),
    };
  }
}
