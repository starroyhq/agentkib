import { reportAllowedWithoutProviderControl } from "../sessions/provider-policy-work";
import { LeadReportUsageLimit } from "../message-lead-reports";
import { randomUUID } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { WorkerReviewRuntime } from "../worker-review/runtime";
import {
  orderUsageBacklog,
  queueHeldReports,
  recordReports,
  reportFailure,
  traceReportDelivery,
  type ReportDelivery,
  type ReportFailure,
  type ReportPart,
} from "../report-delivery";
import { rememberWorkerReport } from "../worker-report-ledger";
import { readyReportKeysByLane } from "../orchestration-report-keys";
import {
  attributeTurnReport,
  workerReport,
  type LaneReport,
} from "../orchestration-report-content";
import { workerTaskTerminalKey, workerTaskUnknownKey } from "../orchestration-worker-task-recovery";
import { workerReportPart, type WorkerReportDetails } from "../worker-report-parts";
import { addLeadRecord, type LeadRegistry, type Lane, type Lead } from "../orchestration-registry";
import { reasonCode, workerLimit, type WorkerWatch } from "../orchestration-worker-state";
import type {
  LaneHost,
  OrchestrationService,
  DeferredCodexSendOwner,
  DeferredCodexSendResult,
} from "../orchestration-service";
import type { LeadTools } from "./lead-tools";
import type { LaneEvents } from "./lane-events";

/** Pauses that end when the person sends the lead a message (`userSpoke`). */
const RESUMED_BY_MESSAGE = new Set(["auto-turn-limit", "usage-limit"]);

type ReportPipelineDependencies = {
  registry: LeadRegistry;
  lanes: LaneHost;
  workerWatch: Map<string, WorkerWatch>;
  closed(): boolean;
  reviews(): WorkerReviewRuntime;
  enabledLead(sessionId: string): boolean;
  enabledProvider(agent: string | undefined): boolean;
  inAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean;
  matchesAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean;
  delegationChanged: OrchestrationService["delegationChanged"];
  isUpgradeDispatching: OrchestrationService["isUpgradeDispatching"];
  leadLimited: OrchestrationService["leadLimited"];
  pause: OrchestrationService["pause"];
  sendReport: OrchestrationService["sendReport"];
  catchUp(now?: number): Promise<void>;
  laneEvents(): Pick<LaneEvents, "kickReviews">;
  leadTools(): Pick<LeadTools, "state">;
};

export class ReportPipeline {
  readonly completions = new Map<string, { until: number; reports: LaneReport[] }>();
  #reportPumps = new Set<string>();
  #reservingReportTurn = new Set<string>();
  readonly readyUsageHolds = new Map<string, boolean>();
  readonly endedUsageHolds = new Set<string>();
  /** Usage-limit holds observed in this host run. */
  readonly leadUsageHolds = new Map<
    string,
    { resumeWhen: "native-reset" | "user" | "native-ready"; needsUser: boolean }
  >();

  constructor(private readonly deps: ReportPipelineDependencies) {}

  /** The lead's usage limit is over: release the hold and retry eligible reports. */
  limitEnded(sessionId: string): Promise<void> | void {
    if (this.deps.registry.get(sessionId)?.reason !== "usage-limit") {
      this.#releaseUsageHold(sessionId, Date.now());
      return;
    }
    // Native catch-up can discover earlier completions that were missed during the hold.
    this.endedUsageHolds.add(sessionId);
    return this.deps.catchUp().catch(() => undefined);
  }

  leadNeedsUser(sessionId: string): boolean {
    return this.leadUsageHolds.get(sessionId)?.needsUser === true;
  }

  async checkReportRecovery(sessionId: string): Promise<void> {
    const current = this.deps.registry.get(sessionId);
    if (current?.reason !== "usage-limit") return;
    if (this.endedUsageHolds.delete(sessionId)) {
      this.#releaseUsageHold(sessionId, Date.now());
      return;
    }
    const hold = this.leadUsageHolds.get(sessionId);
    const live = await this.deps.leadTools().state(sessionId);
    if (this.deps.closed() || this.leadUsageHolds.get(sessionId) !== hold) return;
    if (live?.executionMode === "dsh-follower") {
      const ready = live.sendEnabled === true || live.queueEnabled === true;
      if (
        ready &&
        live.status !== "unsupported" &&
        live.status !== "outcome-unknown" &&
        (live.usageLimit === null || hold?.resumeWhen === "native-ready")
      )
        this.#releaseUsageHold(sessionId, Date.now(), hold?.resumeWhen === "native-ready");
      return;
    }
    if (
      live?.executionMode === "claude-follower" &&
      live.terminalSend === true &&
      live.leadReportsPaused === false &&
      live.status !== "unsupported" &&
      live.status !== "outcome-unknown"
    ) {
      this.#releaseUsageHold(sessionId, Date.now());
      return;
    }
    if (live?.executionMode !== "codex-managed") return;
    const limit = workerLimit(live);
    if (limit) {
      const needsUser = limit.continueAt === null && limit.manual !== null;
      if (!hold || hold.needsUser !== needsUser) {
        this.leadUsageHolds.set(sessionId, {
          resumeWhen: needsUser ? "user" : "native-reset",
          needsUser,
        });
        this.deps.delegationChanged();
      }
      return;
    }
    // A disconnect or unavailable projection can omit the limit without clearing it.
    if (
      !hold ||
      live.usageLimit !== null ||
      live.ownershipReason != null ||
      (live.sendEnabled !== true && live.stopEnabled !== true) ||
      this.deps.leadLimited(sessionId)
    )
      return;
    this.#releaseUsageHold(sessionId, Date.now());
  }

  /**
   * The person spoke to the lead: its count of turns started without them restarts, and
   * reports held at a turn or usage limit can go on. Pauses the person chose
   * or that concern device authorization wait for the panel.
   */
  userSpoke(sessionId: string): void {
    this.#resumeOnMessage(sessionId);
  }

  #resumeOnMessage(sessionId: string): void {
    if (!this.deps.enabledLead(sessionId)) return;
    let resumeAfterStop = false;
    const hold = this.leadUsageHolds.get(sessionId);
    const dsh = hold
      ? hold.resumeWhen !== "native-reset"
      : this.deps.lanes.session(sessionId)?.agent === "deepseek-harness";
    const waitForUsage = this.deps.registry.update(sessionId, (lead) => {
      lead.autoTurns = 0;
      if (
        !lead.paused ||
        (!RESUMED_BY_MESSAGE.has(lead.reason ?? "") &&
          !(lead.reason === "user-paused" && lead.resumeOnMessage))
      )
        return false;
      // Wait for the person's native send before using its next control revision.
      if (lead.reason === "usage-limit") return true;
      resumeAfterStop = lead.resumeOnMessage === true;
      lead.paused = false;
      lead.reason = null;
      delete lead.resumeOnMessage;
      addLeadRecord(lead, "resume", null, null, "user-message");
      queueHeldReports(lead, (entry) => this.enabledReport(lead, entry));
      return false;
    });
    if (resumeAfterStop) this.deps.lanes.resumeDueUsageLimit?.(sessionId);
    if (waitForUsage) {
      this.leadUsageHolds.set(sessionId, {
        resumeWhen: dsh ? "native-ready" : "native-reset",
        needsUser: false,
      });
    } else {
      this.kickReports(sessionId);
    }
  }

  /**
   * The lead's CLI started a turn by itself (its background work woke it). It counts as an
   * automatic turn, as a delivered report does; past the limit delegation pauses and the turn is
   * not let run (false).
   */
  leadSelfTurn(sessionId: string): boolean {
    if (!this.deps.enabledLead(sessionId)) return false;
    if (this.deps.registry.pauseReason(sessionId) === undefined) return true;
    return this.deps.registry.update(sessionId, (lead) => {
      if (lead.reason === "user-paused") return false;
      if (
        lead.autoTurns + Number(this.#reservingReportTurn.has(sessionId)) <
        lead.scope.maxAutoTurns
      ) {
        lead.autoTurns++;
        return true;
      }
      if (!lead.paused) {
        lead.paused = true;
        lead.reason = "auto-turn-limit";
        addLeadRecord(lead, "pause", null, null, "auto-turn-limit");
      }
      return false;
    });
  }

  // ---- reports -----------------------------------------------------------------------------

  #deferredCodexAssignment(owner: DeferredCodexSendOwner): { lead: Lead; lane: Lane } | null {
    if (this.deps.closed() || !this.deps.enabledLead(owner.leadId)) return null;
    const lead = this.deps.registry.get(owner.leadId);
    const lane = lead?.lanes.find(
      (item) =>
        item.id === owner.laneId &&
        item.sessionId === owner.sessionId &&
        item.workspaceId === owner.workspaceId &&
        (item.agent ?? "codex") === "codex",
    );
    if (!lead || lead.deviceId !== owner.deviceId || !lane || !this.deps.inAssignedWorkspace(lane))
      return null;
    return { lead, lane };
  }

  checkDeferredCodexSend(owner: DeferredCodexSendOwner): "ready" | "paused" | "revoked" {
    const current = this.#deferredCodexAssignment(owner);
    return !current ? "revoked" : current.lead.paused ? "paused" : "ready";
  }

  deferredCodexSendResult(
    owner: DeferredCodexSendOwner,
    requestId: string,
    result: DeferredCodexSendResult,
  ): void {
    const current = this.#deferredCodexAssignment(owner);
    if (!current) return;
    const { lead, lane } = current;
    const event =
      result.status === "refused"
        ? `the message waiting for ChatGPT was refused (${result.reason}).`
        : result.interveningExternalTurns
          ? "received the waiting message after ChatGPT released the session. ChatGPT ran other turns while it waited. Use worker_read to review them."
          : null;
    if (event)
      this.report(
        lead.sessionId,
        lane,
        `owner-wait:${requestId}:${result.status}`,
        workerReport(lane, event),
        {
          kind: "deferred-send",
          outcome: result.status,
          ...(result.status === "sent"
            ? { meta: { interveningExternalTurns: result.interveningExternalTurns } }
            : { reasonCode: reasonCode(result.reason) ?? undefined }),
        },
      );
  }

  report(
    leadId: string,
    lane: Lane,
    key: string | null,
    text: string,
    details: WorkerReportDetails,
  ): void {
    const occurredAt = Date.now();
    const meta = workerReportPart(lane, occurredAt, details);
    this.reportBatch(leadId, [{ laneId: lane.id, occurredAt, key, text, reply: null, meta }]);
  }

  reportBatch(leadId: string, reports: LaneReport[], now = Date.now(), hold = false): void {
    const waiting = this.completions.get(leadId);
    if (
      this.deps.closed() ||
      (!this.deps.enabledLead(leadId) &&
        !reports.some(({ residentTerminal }) => residentTerminal)) ||
      (!reports.length && (!waiting || (!hold && now < waiting.until)))
    )
      return;
    let fresh: number;
    let pendingCount: number;
    let reviewChanged = false;
    try {
      const batch = this.deps.registry.updateReports(leadId, (lead, keys, database) => {
        const lanes = new Map(
          lead.lanes
            .filter((lane) => this.deps.matchesAssignedWorkspace(lane))
            .map((lane) => [lane.id, lane]),
        );
        const pending: LaneReport[] = [];
        const ready: LaneReport[] = [];
        let until = waiting?.until ?? Infinity;
        for (const report of [...(waiting?.reports ?? []), ...reports]) {
          const lane = lanes.get(report.laneId);
          if (!lane || (!report.residentTerminal && !this.deps.enabledProvider(lane.agent)))
            continue;
          const turnKeys =
            report.turnKeys &&
            keys.turnKeys(
              lane,
              report.turnKeys[0]!,
              report.turnKeys.slice(1),
              report.taskTurnId,
              report.pairedNativeTurnId,
            );
          if (turnKeys === null) continue;
          if (turnKeys?.some((key) => keys.has(lane, key))) {
            if (!report.missingTerminalTask) keys.rememberTurn(lane, turnKeys);
            continue;
          }
          if (keys.has(lane, report.key)) continue;
          if (
            report.coalesceUntil !== undefined &&
            !lead.paused &&
            lanes.size > 1 &&
            !(
              turnKeys &&
              this.deps
                .reviews()
                .needsImmediateReport(
                  database,
                  () => keys.taskSources(lane, report.taskTurnId ?? turnKeys[0]!),
                  report.reviewReply,
                )
            )
          ) {
            const index = pending.findIndex(
              (item) =>
                item.laneId === report.laneId &&
                (item.key === report.key || item.turnKeys?.some((key) => turnKeys?.includes(key))),
            );
            if (index === -1) pending.push({ ...report, turnKeys });
            else if (turnKeys)
              pending[index]!.turnKeys = [
                ...new Set([...turnKeys, ...(pending[index]!.turnKeys ?? [])]),
              ];
            until = Math.min(until, report.coalesceUntil);
          } else {
            ready.push({ ...report, turnKeys });
          }
        }
        if (ready.some(({ text }) => text !== null) || lead.paused || hold || now >= until)
          ready.unshift(...pending.splice(0));

        const parts: ReportPart[] = [];
        const reportId = randomUUID();
        const held = hold || lead.paused;
        const usageHeld = lead.reason === "usage-limit";
        const primary = new Set(ready);
        const readyKeys = readyReportKeysByLane(ready);
        const previews = new Set<string>();
        if (ready.some(({ text }) => text !== null)) {
          for (const lane of lanes.values()) {
            const watch = this.deps.workerWatch.get(lane.id);
            if (!this.deps.enabledProvider(lane.agent)) continue;
            if (watch?.longCommands) ready.push(...watch.longCommands);
            if (!hold && watch?.progress?.notice) ready.push(watch.progress.notice);
          }
        }
        ready.sort((a, b) => a.occurredAt - b.occurredAt);
        for (const report of ready) {
          const {
            laneId,
            key,
            text,
            reply,
            occurredAt,
            meta,
            turnKeys,
            taskTurnId,
            missingTerminalTask,
          } = report;
          const lane = lanes.get(laneId);
          if (!lane) continue;
          const turnId = turnKeys?.[0];
          if (keys.coveredByHistory(lane, report, readyKeys.get(laneId))) continue;
          const attributedTurn = taskTurnId ?? turnId;
          const sources = attributedTurn ? keys.taskSources(lane, attributedTurn) : [];
          const taskRequests = sources.map(({ requestId }) => requestId);
          const terminalKeys = taskRequests.map(workerTaskTerminalKey);
          if (missingTerminalTask) {
            if (
              !taskRequests.includes(missingTerminalTask) ||
              turnKeys?.some((id) => keys.has(lane, id)) ||
              terminalKeys.some((id) => keys.has(lane, id)) ||
              !keys.rememberTurn(lane, [], taskRequests.map(workerTaskUnknownKey))
            )
              continue;
          } else if (
            turnKeys
              ? !keys.rememberTurn(lane, turnKeys, terminalKeys)
              : key !== null && !keys.remember(lane, key)
          )
            continue;
          const review =
            turnId && meta?.kind === "turn-ended"
              ? this.deps
                  .reviews()
                  .observeEnd(
                    database,
                    leadId,
                    lane,
                    turnId,
                    sources,
                    meta.outcome ?? "",
                    report.reviewReply,
                    report.reviewLimit,
                  )
              : this.deps.reviews().observeLimit(database, leadId, lane, meta);
          reviewChanged ||= review?.changed === true;
          if (text === null || review?.suppress) continue;
          const content =
            turnId && meta
              ? attributeTurnReport(lane, text, meta, turnId, taskRequests)
              : { text, ...(meta && { meta }) };
          if (primary.has(report) || !previews.has(laneId)) {
            lane.lastReport = {
              at: new Date().toISOString(),
              preview: (reply ?? text).slice(0, 200),
            };
            previews.add(laneId);
          }
          const recordKey = missingTerminalTask ? key : (turnId ?? key);
          addLeadRecord(lead, "report", laneId, held ? null : reportId, recordKey ?? "notice");
          parts.push({
            ...content,
            ...(review?.annotation && { text: `${review.annotation}\n\n${content.text}` }),
            occurredAt,
            sourceLaneIds: [laneId],
            urgent: report.coalesceUntil === undefined,
          });
        }
        recordReports(lead, reportId, parts, held);
        if (usageHeld && parts.length && this.readyUsageHolds.has(leadId))
          this.sortUsageReports(lead);
        return { freshCount: parts.length, pending, until };
      });
      if (batch.pending.length)
        this.completions.set(leadId, { until: batch.until, reports: batch.pending });
      else this.completions.delete(leadId);
      fresh = batch.freshCount;
      pendingCount = batch.pending.length;
    } catch (error) {
      if (error instanceof Error && error.message === REMOTE_ERROR_CODES.leadUnavailable) return;
      throw error;
    }
    if (reviewChanged) this.deps.laneEvents().kickReviews();
    if (fresh || pendingCount !== (waiting?.reports.length ?? 0)) this.deps.delegationChanged();
    if (fresh && !hold) this.kickReports(leadId, now);
  }

  #releaseUsageHold(leadId: string, now: number, allowManualUsage = false): void {
    if (!this.deps.enabledLead(leadId)) return;
    if (this.deps.registry.get(leadId)?.reason === "usage-limit") {
      this.reportBatch(leadId, [], now, true);
      this.deps.registry.update(leadId, (lead) => {
        queueHeldReports(lead, (entry) => this.enabledReport(lead, entry));
        this.sortUsageReports(lead);
      });
      this.readyUsageHolds.set(leadId, allowManualUsage);
    }
    this.kickReports(leadId, now, allowManualUsage, true);
  }

  sortUsageReports(lead: Lead): void {
    orderUsageBacklog(
      lead,
      (entry) => this.enabledReport(lead, entry) && this.#assignedReport(lead, entry),
    );
  }

  #assignedReport(lead: Lead, { sourceLaneIds }: ReportDelivery): boolean {
    return (
      sourceLaneIds?.every((id) =>
        lead.lanes.some((lane) => lane.id === id && this.deps.matchesAssignedWorkspace(lane)),
      ) ?? true
    );
  }

  #finishUsageHold(leadId: string): void {
    if (
      !this.readyUsageHolds.delete(leadId) ||
      this.deps.registry.get(leadId)?.reason !== "usage-limit"
    )
      return;
    this.deps.registry.update(leadId, (lead) => {
      lead.paused = false;
      lead.reason = null;
      queueHeldReports(lead, (entry) => this.enabledReport(lead, entry));
      addLeadRecord(lead, "resume", null, null, "usage-limit-reset");
    });
    this.leadUsageHolds.delete(leadId);
    this.deps.delegationChanged();
  }

  enabledReport(
    lead: Lead,
    report: Pick<ReportDelivery, "text" | "quitLaneId" | "sourceLaneIds">,
  ): boolean {
    return (
      this.deps.lanes.antigravityAcpEnabled === true ||
      reportAllowedWithoutProviderControl(lead, report, "antigravity")
    );
  }

  kickReports(
    leadId: string,
    now = Date.now(),
    allowManualUsage = false,
    usageReady = false,
  ): void {
    if (this.deps.closed() || this.#reportPumps.has(leadId) || !this.deps.enabledLead(leadId))
      return;
    const lead = this.deps.registry.get(leadId);
    if (!lead || lead.reason === "authorization-changed") return;
    if (!lead.reportDeliveries?.some((report) => this.enabledReport(lead, report)))
      return this.#finishUsageHold(leadId);
    this.#reportPumps.add(leadId);
    void this.#drainReports(leadId, now, allowManualUsage, usageReady).catch(() => undefined);
  }

  async #drainReports(
    leadId: string,
    now: number,
    allowManualUsage: boolean,
    usageReady: boolean,
  ): Promise<void> {
    try {
      while (!this.deps.closed()) {
        if (!this.deps.enabledLead(leadId)) return;
        const lead = this.deps.registry.get(leadId);
        if (!lead || lead.reason === "authorization-changed" || lead.reason === "user-paused")
          return;
        const canUseHeldReport = (current: Lead) =>
          !current.paused || (current.reason === "usage-limit" && this.readyUsageHolds.has(leadId));
        // A native turn can complete before the continuation dispatch returns.
        // Give the upgrade report priority without waiting on an unresolved receipt.
        const waitingForUpgradeReport = (entry: ReportDelivery) =>
          !entry.quitLaneId &&
          lead.lanes.some(
            (lane) =>
              entry.sourceLaneIds?.includes(lane.id) &&
              this.deps.isUpgradeDispatching(lane.sessionId, { leadId, laneId: lane.id }),
          );
        const due = (entry: ReportDelivery) =>
          this.enabledReport(lead, entry) &&
          !waitingForUpgradeReport(entry) &&
          ((entry.retryAt ?? 0) <= Math.max(now, Date.now()) ||
            ((usageReady || this.readyUsageHolds.has(leadId)) &&
              entry.failure?.code === "usage-limit"));
        const report =
          lead.reportDeliveries?.find((entry) => entry.quitLaneId && due(entry)) ??
          (canUseHeldReport(lead) ? lead.reportDeliveries?.find(due) : undefined);
        if (!report) return this.#finishUsageHold(leadId);
        const started = performance.now();
        const allowed = (current: Lead) =>
          report.quitLaneId
            ? current.reason !== "user-paused" &&
              current.lanes.some(
                (lane) => lane.id === report.quitLaneId && this.deps.inAssignedWorkspace(lane),
              )
            : canUseHeldReport(current) && this.#assignedReport(current, report);
        if (!allowed(lead)) {
          if (!report.quitLaneId) {
            this.#delayReport(lead, report, now, started, {
              phase: "route",
              code: "report-authorization-changed",
            });
            continue;
          }
          this.deps.registry.update(leadId, (current) => {
            current.reportDeliveries = current.reportDeliveries?.filter(
              ({ reportId }) => reportId !== report.reportId,
            );
          });
          continue;
        }
        if (!report.quitLaneId && lead.autoTurns >= lead.scope.maxAutoTurns) {
          this.deps.pause(leadId, "auto-turn-limit");
          this.deps.delegationChanged();
          return;
        }
        const canSend = () => {
          const current = this.deps.registry.get(leadId);
          if (
            this.deps.closed() ||
            !this.deps.enabledLead(leadId) ||
            current?.createdAt !== lead.createdAt ||
            current.deviceId !== lead.deviceId ||
            current.reason === "authorization-changed" ||
            !allowed(current) ||
            !current.reportDeliveries?.some(({ reportId }) => reportId === report.reportId) ||
            !this.enabledReport(current, report)
          )
            return false;
          const limited = this.deps.leadLimited(leadId);
          if (
            limited &&
            (limited !== "manual-resume" || !(allowManualUsage || this.readyUsageHolds.get(leadId)))
          )
            throw new LeadReportUsageLimit(
              "usage-limit",
              limited === "manual-resume" ? "user" : "native-reset",
            );
          return true;
        };
        try {
          const limited = this.deps.leadLimited(leadId);
          if (
            limited &&
            (limited !== "manual-resume" || !(allowManualUsage || this.readyUsageHolds.get(leadId)))
          ) {
            this.readyUsageHolds.delete(leadId);
            const needsUser = limited === "manual-resume";
            const resumeWhen = needsUser ? "user" : "native-reset";
            const failure = reportFailure(new LeadReportUsageLimit("usage-limit", resumeWhen));
            this.#delayReport(lead, report, now, started, failure);
            // This is the lead's configured usage hold, not a report delivery failure.
            if (!lead.paused && !report.quitLaneId) {
              this.deps.pause(leadId, "usage-limit");
              this.leadUsageHolds.set(leadId, { resumeWhen, needsUser });
              this.deps.delegationChanged();
            }
            return;
          }
        } catch (error) {
          this.#delayReport(lead, report, now, started, reportFailure(error, "availability"));
          return this.#finishUsageHold(leadId);
        }
        try {
          if (!canSend()) return;
          if (!report.attempted)
            this.deps.registry.update(leadId, (current) => {
              const entry = current.reportDeliveries?.find(
                ({ reportId }) => reportId === report.reportId,
              );
              if (entry) entry.attempted = true;
            });
          if (!report.quitLaneId) this.#reservingReportTurn.add(leadId);
          rememberWorkerReport(this.deps.registry.dataDir, leadId, report);
          const result = this.deps.sendReport(
            leadId,
            lead.deviceId,
            report.text,
            canSend,
            report.reportId,
          );
          const merged = typeof result === "boolean" ? result : await result;
          const stillAssigned = this.deps.registry.get(leadId)?.createdAt === lead.createdAt;
          if (stillAssigned)
            this.deps.registry.update(leadId, (current) => {
              current.reportDeliveries = current.reportDeliveries?.filter(
                ({ reportId }) => reportId !== report.reportId,
              );
              if (!merged) current.autoTurns++;
            });
          traceReportDelivery(started);
          if (!stillAssigned) return;
        } catch (error) {
          if (this.deps.registry.get(leadId)?.createdAt !== lead.createdAt) return;
          const failure = reportFailure(error);
          this.#delayReport(lead, report, now, started, failure);
          if (error instanceof LeadReportUsageLimit) {
            this.readyUsageHolds.delete(leadId);
            if (!report.quitLaneId && !this.deps.registry.get(leadId)?.paused) {
              this.deps.pause(leadId, "usage-limit");
              this.leadUsageHolds.set(leadId, {
                resumeWhen: error.resumeWhen,
                needsUser: error.resumeWhen === "user",
              });
              this.deps.delegationChanged();
            }
            return;
          }
          this.#finishUsageHold(leadId);
        } finally {
          this.#reservingReportTurn.delete(leadId);
        }
      }
    } finally {
      this.#reportPumps.delete(leadId);
    }
  }

  #delayReport(
    lead: Lead,
    report: ReportDelivery,
    now: number,
    started: number,
    failure: ReportFailure,
  ): void {
    if (this.deps.registry.get(lead.sessionId)?.createdAt !== lead.createdAt) return;
    this.deps.registry.delayReportDelivery(lead.sessionId, report.reportId, now, failure);
    traceReportDelivery(started, failure);
  }
}
