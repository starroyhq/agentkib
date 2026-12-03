import { localRuntimeSuspendedMs } from "../local-runtime-activity";
import { createHash, randomUUID } from "node:crypto";
import { sessionProviderDeclaration, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import type { WorkerReviewRuntime } from "../worker-review/runtime";
import {
  quitWorkReportMetadata,
  quitWorkReportSummary,
  type QuitWorkReportOutcome,
} from "../sessions/quit-work-result";
import {
  CATCH_UP_GRACE_MS,
  lateWorkerTurn,
  scanWorkers,
  type WorkerObservation,
} from "./worker-scan";
import {
  MAX_REPLY,
  turnReport,
  workerReport,
  type LaneReport,
} from "../orchestration-report-content";
import { workerTaskTerminalKey } from "../orchestration-worker-task-recovery";
import {
  bounded,
  waitingItems,
  waitingReportDetails,
  workerReportPart,
  type WorkerReportDetails,
} from "../worker-report-parts";
import {
  addLeadRecord,
  LEAD_DEFAULTS,
  type LeadRegistry,
  type Lane,
  type Lead,
} from "../orchestration-registry";
import type { OrchestrationNotifications } from "../orchestration-notifications";
import {
  dateField,
  elapsed,
  limitReport,
  progressSignal,
  observeWorkerOutage,
  observedTurn,
  workerCommands,
  workerLimit,
  workerStatus,
  type WorkerOutage,
  type WorkerProgress,
  type WorkerWatch,
} from "../orchestration-worker-state";
import type { LaneHost, OrchestrationService } from "../orchestration-service";
import type { LeadTools } from "./lead-tools";
import type { ReportPipeline } from "./report-pipeline";

/** One notice per worker and minute that the person worked on it directly. */
const INTERVENTION_QUIET_MS = 60_000;

/** The default 10-minute silence threshold gives commands one hour before a note. */
const LONG_COMMAND_FACTOR = 6;

type LaneEventsDependencies = {
  registry: LeadRegistry;
  lanes: LaneHost;
  workerWatch: Map<string, WorkerWatch>;
  closed(): boolean;
  reviews(): WorkerReviewRuntime;
  notifications(): OrchestrationNotifications;
  enabledLead(sessionId: string): boolean;
  enabledProvider(agent: string | undefined): boolean;
  inAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean;
  delegationChanged: OrchestrationService["delegationChanged"];
  isUpgradeInterruption: OrchestrationService["isUpgradeInterruption"];
  pause: OrchestrationService["pause"];
  queuedReports: OrchestrationService["queuedReports"];
  userSpoke(sessionId: string): void;
  reportPipeline(): Pick<
    ReportPipeline,
    | "checkReportRecovery"
    | "completions"
    | "enabledReport"
    | "kickReports"
    | "report"
    | "reportBatch"
  >;
  leadTools(): Pick<LeadTools, "state" | "workerRestarts">;
};

export class LaneEvents {
  readonly interventions = new Map<string, number>();
  readonly workerSamples = new Map<string, { current: boolean }>();
  #catchingUp: Promise<void> | undefined;
  #missingTerminalSamples = new Map<string, number>();

  constructor(private readonly deps: LaneEventsDependencies) {}

  /**
   * A lane's turn ended: report it once, with how long it took (Codex's own measure, when it
   * gives one) and the lane's last reply of that turn.
   */
  async laneTurnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    durationMs: number | null = null,
    historyTurnId?: string,
    replyText?: string | null,
    occurredAt?: number,
    residentTerminal?: true,
  ): Promise<void> {
    if (this.deps.closed()) return;
    const owner = this.deps.registry.leadOfLane(sessionId);
    if (
      !owner ||
      (!residentTerminal && !this.deps.enabledProvider(owner.lane.agent)) ||
      this.deps.isUpgradeInterruption(sessionId, turnId) ||
      this.deps.registry.reportedKeys(owner.lead, owner.lane, [turnId]).has(turnId)
    )
      return;
    const now = Date.now();
    // Compatibility: Use receipt time when a bridge completion has no native timestamp.
    const endedAt =
      occurredAt !== undefined && occurredAt > 0 && occurredAt <= now ? occurredAt : now;
    const history =
      now - endedAt >= CATCH_UP_GRACE_MS
        ? await lateWorkerTurn(
            this.deps.lanes,
            this.deps.registry,
            owner.lead.sessionId,
            owner.lane,
            turnId,
          )
        : undefined;
    this.clearStall(owner.lane.id, turnId, historyTurnId);
    await this.deps.notifications().prepareReport(
      owner.lead.sessionId,
      owner.lane.id,
      replyText === undefined,
      () =>
        turnReport(
          this.deps.lanes,
          owner.lane,
          turnId,
          outcome,
          durationMs,
          historyTurnId,
          residentTerminal && !this.deps.enabledProvider(owner.lane.agent)
            ? (replyText ?? null)
            : replyText,
          endedAt,
        ).then((report) =>
          this.deps.reviews().withFailureEvidence(owner.lead.sessionId, owner.lane, report),
        ),
      (report) => {
        if (report && !this.deps.isUpgradeInterruption(sessionId, turnId))
          this.deps.reportPipeline().reportBatch(owner.lead.sessionId, [
            {
              ...report,
              residentTerminal: true,
              ...(history && {
                turnKeys: [turnId, history.turnId, ...(history.reportTurnIds ?? [])],
                taskTurnId: history.taskTurnId,
                pairedNativeTurnId: history.pairedNativeTurn?.turnId,
                provisionalNativeTurn: history.provisionalNativeTurn,
              }),
            },
          ]);
      },
    );
  }

  /** Report a verified quit interruption to the same Project Agent assignment. */
  workerInterruptedByQuit(
    sessionId: string,
    turnId: string,
    outcome: QuitWorkReportOutcome,
    assignment: { leadId: string; laneId: string },
    upgrade = false,
    reason?: RemoteErrorCode,
  ): void {
    if (this.deps.closed() || !this.deps.enabledLead(assignment.leadId)) return;
    const owner = this.deps.registry.leadOfLane(sessionId);
    if (!owner || owner.lead.sessionId !== assignment.leadId || owner.lane.id !== assignment.laneId)
      return;
    this.deps.registry.updateReports(assignment.leadId, (lead, keys) => {
      const lane = lead.lanes.find((item) => item.id === assignment.laneId);
      const key = `quit:${turnId}`;
      if (!lane || !this.deps.inAssignedWorkspace(lane) || keys.has(lane, key)) return;
      const tasks = keys
        .taskSources(lane, turnId)
        .map(({ requestId }) => workerTaskTerminalKey(requestId));
      if (tasks.some((task) => keys.has(lane, task))) return;
      keys.remember(lane, key);
      for (const task of tasks) keys.rememberDurable(lane, task);
      // The quit status supersedes the generic cancelled-turn report. Persist the status
      // before QuitWork marks this interruption reported in its journal.
      keys.remember(lane, turnId);
      const text = workerReport(lane, quitWorkReportSummary(outcome, upgrade, reason));
      const occurredAt = Date.now();
      const meta = workerReportPart(lane, occurredAt, {
        kind: "interrupted-by-quit",
        outcome,
        requiresUser: outcome === "unknown",
        meta: quitWorkReportMetadata(outcome, upgrade, reason),
      });
      lane.lastReport = { at: meta.occurredAt, preview: text.slice(0, 200) };
      const reportId = randomUUID();
      addLeadRecord(lead, "report", lane.id, reportId, key);
      (lead.reportDeliveries ??= []).push({
        reportId,
        text,
        quitLaneId: lane.id,
        parts: [{ text, occurredAt, sourceLaneIds: [lane.id], meta }],
      });
    });
    this.deps.reportPipeline().kickReports(assignment.leadId);
  }

  /**
   * Checks on assigned workers and catches up on missed turns. Only turns begun after the lane
   * joined count, and recent endings are left to live observers.
   */
  async catchUp(now = Date.now()): Promise<void> {
    if (this.deps.closed()) return;
    return (this.#catchingUp ??= this.#scanWorkers(now)
      .then(() => {
        if (!this.deps.closed()) return this.deps.reviews().pump.run();
      })
      .finally(() => {
        this.#catchingUp = undefined;
      }));
  }

  kickReviews(): void {
    if (!this.deps.closed())
      void this.deps
        .reviews()
        .pump.run()
        .catch(() => undefined);
  }

  workerTaskStarted(
    sessionId: string,
    requestId: string,
    turnId?: string,
    updateTitle?: boolean,
  ): void {
    if (!this.deps.registry.taskStarted(sessionId, requestId, turnId, updateTitle)) return;
    const owner = this.deps.registry.leadOfLane(sessionId);
    if (turnId && owner) this.deps.reviews().start(owner.lead.sessionId, owner.lane, requestId);
    this.deps.delegationChanged();
  }

  #scanWorkers(now: number): Promise<void> {
    const previousSamples = this.#missingTerminalSamples;
    this.#missingTerminalSamples = new Map();
    return scanWorkers(
      {
        registry: this.deps.registry,
        lanes: this.deps.lanes,
        watch: this.deps.workerWatch,
        samples: this.workerSamples,
        missingTerminalSamples: this.#missingTerminalSamples,
        closed: () => this.deps.closed(),
        restarting: (id) => this.deps.leadTools().workerRestarts.has(id),
        delegationChanged: () => this.deps.delegationChanged(),
        enabledLead: (id) => this.deps.enabledLead(id),
        requireHistoryStart: (lane) => lane.agent === "devin",
        inAssignedWorkspace: (lane, live) => this.deps.inAssignedWorkspace(lane, live),
        state: (id, intent) => this.deps.leadTools().state(id, intent),
        isUpgradeInterruption: (id, turnId) => this.deps.isUpgradeInterruption(id, turnId),
        supervise: (...args) => this.#supervise(...args),
        report: (id, reports, at) => this.deps.reportPipeline().reportBatch(id, reports, at),
        checkReportRecovery: (id) => this.deps.reportPipeline().checkReportRecovery(id),
        maybeAutoAdoptTerminalLead: (lead, observations) =>
          this.#maybeAutoAdoptTerminalLead(lead, observations),
        kickReports: (id, at) => this.deps.reportPipeline().kickReports(id, at),
      },
      previousSamples,
      now,
    );
  }

  async #maybeAutoAdoptTerminalLead(lead: Lead, observations: readonly WorkerObservation[]) {
    const id = lead.sessionId;
    const provider = sessionProviderDeclaration(this.deps.lanes.session(id)?.agent);
    if (!this.deps.lanes.autoAdoptTerminalLead || provider?.connection?.kind !== "terminal-bridge")
      return;
    const running = observations.filter(({ live }) => workerStatus(live) === "running");
    const canAdopt = () => {
      if (this.deps.closed()) return false;
      const current = this.deps.registry.get(id);
      if (
        current?.createdAt !== lead.createdAt ||
        current.deviceId !== lead.deviceId ||
        current.paused
      )
        return false;
      return (
        running.some(
          ({ lane, live, sample }) =>
            sample.current &&
            current.lanes.some(
              (assigned) =>
                assigned.id === lane.id &&
                assigned.sessionId === lane.sessionId &&
                this.deps.inAssignedWorkspace(assigned, live),
            ),
        ) ||
        current.pendingReports.length > 0 ||
        current.reportDeliveries?.some((report) =>
          this.deps.reportPipeline().enabledReport(current, report),
        ) === true ||
        this.deps
          .reportPipeline()
          .completions.get(id)
          ?.reports.some(
            ({ text, laneId }) =>
              text !== null &&
              current.lanes.some(
                (lane) => lane.id === laneId && this.deps.inAssignedWorkspace(lane),
              ),
          ) === true ||
        this.deps.queuedReports(id) > 0
      );
    };
    try {
      if (canAdopt()) await this.deps.lanes.autoAdoptTerminalLead(id, canAdopt);
    } catch {
      // A stale or unverified source stays in the terminal queue and is checked next time.
    }
  }

  #supervise(
    lane: Lane,
    live: Record<string, unknown> | null,
    stallMinutes: number = LEAD_DEFAULTS.stallMinutes,
    now: number,
    current: boolean,
  ): { watch: WorkerWatch; reports: LaneReport[] } {
    const before = this.deps.workerWatch.get(lane.id);
    const watch: WorkerWatch = {
      terminal:
        typeof live?.executionMode === "string"
          ? live.executionMode === "claude-follower"
          : before?.terminal === true,
    };
    const reports: LaneReport[] = [];
    const add = (key: string, event: string | null, details?: WorkerReportDetails) => {
      if (!lane.reportedTurns.includes(key))
        reports.push({
          laneId: lane.id,
          occurredAt: now,
          key,
          text: event === null ? null : workerReport(lane, event),
          reply: null,
          ...(details && { meta: workerReportPart(lane, now, details) }),
        });
    };

    const lastOffline = before ? before.offline : this.#recordedOutage(lane);
    const offline = observeWorkerOutage(live, lastOffline, now, watch.terminal);
    if (offline) {
      const { since } = offline;
      watch.offline = offline;
      if (offline.reported && !lastOffline?.reported)
        add(
          `offline:${since}`,
          `offline for ${elapsed(now - since)} (${offline.reason}).${
            watch.offline.userOnly ? " Requires user action to reconnect or restore access." : ""
          }`,
          {
            kind: "offline",
            durationMs: now - since,
            requiresUser: watch.offline.userOnly,
            reasonCode: offline.reason,
          },
        );
    } else if (lastOffline?.reported) {
      add(`online:${lastOffline.since}`, "connection recovered.", { kind: "recovered" });
    }

    const previous = before?.limit;
    const limit = workerLimit(live);
    if (limit && live?.usageLimitPending !== true) {
      const turnId = typeof live?.completedTurnId === "string" ? live.completedTurnId : null;
      const key =
        limit.resetsAt !== null
          ? `limit:${limit.resetsAt}`
          : turnId
            ? `limit:turn:${turnId}`
            : (previous?.key ??
              (!before ? this.#recordedUnknownLimit(lane) : undefined) ??
              `limit:unknown:${now}`);
      watch.limit = { value: limit, key };
      // A provider can learn the reset time after first publishing the limit. Save the new key
      // without waking the lead again.
      const same =
        previous?.key === key || (previous?.value.resetsAt === null && limit.resetsAt !== null);
      if (same) add(key, null);
      else
        add(key, limitReport(limit), {
          kind: "usage-limit",
          ...(limit.kind && { meta: { limitKind: limit.kind } }),
          ...(limit.resetsAt !== null && { resetAt: new Date(limit.resetsAt).toISOString() }),
          ...(limit.continueAt !== null && {
            autoContinueAt: new Date(limit.continueAt).toISOString(),
          }),
          ...(limit.continueAt === null &&
            limit.manual && {
              requiresUser: true,
              reasonCode: limit.manual,
            }),
        });
    } else if (offline || limit) {
      watch.limit = previous;
    } else {
      const lastKey = previous?.key ?? (!before ? this.#recordedUnknownLimit(lane) : undefined);
      if (lastKey?.startsWith("limit:unknown:")) add(`${lastKey}:cleared`, null);
    }

    if (before?.longCommands)
      watch.longCommands = before.longCommands.filter(
        (notice) => !lane.reportedTurns.includes(notice.key),
      );
    const turnId = observedTurn(live);
    const commands = workerCommands(live);
    if (!current || offline || limit || !live || !turnId || !commands) return { watch, reports };

    const threshold = stallMinutes * 60_000;
    if (commands.length > 0) {
      const started = new Map<string, number>();
      const prior = before?.commands?.turnId === turnId ? before.commands.started : undefined;
      const longCommands = watch.longCommands ?? [];
      for (const { id, startedAt } of commands) {
        // An outstanding tool can block the model before its execution is confirmed.
        const observedStart = dateField(startedAt);
        if (observedStart === null) continue;
        const since = prior?.get(id) ?? Math.min(now, observedStart);
        started.set(id, since);
        if (now - since - localRuntimeSuspendedMs(since) <= LONG_COMMAND_FACTOR * threshold)
          continue;
        const signature = createHash("sha256")
          .update(JSON.stringify([id, since]))
          .digest("hex")
          .slice(0, 16);
        const key = `long-command:${signature}`;
        if (lane.reportedTurns.includes(key) || longCommands.some((notice) => notice.key === key))
          continue;
        longCommands.push({
          laneId: lane.id,
          occurredAt: now,
          key,
          text: workerReport(lane, `a command ran for at least ${elapsed(now - since)}.`),
          reply: null,
          meta: workerReportPart(lane, now, { kind: "long-command", durationMs: now - since }),
        });
      }
      watch.commands = { turnId, started };
      watch.longCommands = longCommands.slice(-10);
      return { watch, reports };
    }

    const signal = progressSignal(live, turnId);
    if (signal === null) return { watch, reports };
    const previousProgress = before?.progress;
    const since =
      previousProgress?.turnId === turnId && previousProgress.signal === signal
        ? previousProgress.since
        : now;
    const progress: WorkerProgress = { turnId, signal, since };
    watch.progress = progress;
    // Time the computer slept is not time without progress.
    const duration = now - since - localRuntimeSuspendedMs(since);
    if (duration <= threshold) return { watch, reports };
    const signature = createHash("sha256").update(signal).digest("hex").slice(0, 16);
    const key = `stall:${turnId}:${signature}`;
    const event = `may be stalled (no command or model progress observed for ${elapsed(duration)}). Use worker_read to check.`;
    if (duration > 2 * threshold) add(key, event, { kind: "stalled", durationMs: duration });
    else if (!lane.reportedTurns.includes(key))
      progress.notice = {
        laneId: lane.id,
        occurredAt: now,
        key,
        text: workerReport(lane, event),
        reply: null,
        meta: workerReportPart(lane, now, { kind: "stalled", durationMs: duration }),
      };
    return { watch, reports };
  }

  #recordedOutage(lane: Lane): WorkerOutage | undefined {
    const key = [...lane.reportedTurns].reverse().find((item) => /^offline:\d+$/.test(item));
    if (!key) return undefined;
    const since = Number(key.slice("offline:".length));
    if (!lane.reportedTurns.includes(`online:${since}`))
      return { since, reported: true, reason: "live-unavailable", userOnly: false };
    return undefined;
  }

  #recordedUnknownLimit(lane: Lane): string | undefined {
    const key = [...lane.reportedTurns].reverse().find((item) => item.startsWith("limit:"));
    return key && /^limit:unknown:\d+$/.test(key) ? key : undefined;
  }

  clearStall(laneId: string, turnId: string | null, historyTurnId?: string): void {
    const sample = this.workerSamples.get(laneId);
    if (sample) sample.current = false;
    const watch = this.deps.workerWatch.get(laneId);
    if (
      watch?.progress &&
      (turnId === null ||
        watch.progress.turnId === turnId ||
        watch.progress.turnId === historyTurnId)
    )
      delete watch.progress;
  }

  /**
   * A lane waits for the person's approval or answer: tell the lead once per turn. What the
   * lead may decide itself (`LeadScope.approvals`, `answers`) comes with what it needs to.
   */
  async laneWaiting(sessionId: string, turnId: string | null, status: string): Promise<void> {
    const owner = this.deps.registry.leadOfLane(sessionId);
    const key = `${turnId ?? "?"}:${status === "waiting-approval" ? "awaiting-approval" : status}`;
    if (
      !owner ||
      !this.deps.enabledLead(owner.lead.sessionId) ||
      !this.deps.enabledProvider(owner.lane.agent) ||
      owner.lane.reportedTurns.includes(key)
    )
      return;
    this.clearStall(owner.lane.id, turnId);
    const live = await this.deps.leadTools().state(sessionId);
    const pending = live ? waitingItems(live, owner.lead.scope) : [];
    const mine = pending.filter((item) => item.youMayDecide);
    const question = status === "waiting-input";
    const what = question ? "an answer to its question" : "approval";
    // Like `workerReport`, read as Markdown in the lead's conversation: a blank line keeps each
    // part a paragraph of its own, and the fence keeps a command or a path as it was written.
    const body = mine.length
      ? [
          `You may decide ${mine.length === 1 ? "this" : "these"} yourself (${mine[0]!.kind === "question" ? "worker_answer" : "worker_approve"}), or leave ${mine.length === 1 ? "it" : "them"} to the user; the first answer counts:`,
          "",
          "```json",
          bounded(
            JSON.stringify(mine, (key, value) => (key === "youMayDecide" ? undefined : value)),
            MAX_REPLY,
          ),
          "```",
        ].join("\n")
      : "The user decides in AgentKib; you hear when the turn ends.";
    this.deps
      .reportPipeline()
      .report(
        owner.lead.sessionId,
        owner.lane,
        key,
        `${workerReport(owner.lane, `waiting for the user's ${what}`)}\n\n${body}`,
        waitingReportDetails(pending, question),
      );
  }

  /** The person sent to or stopped a lane themselves; called for requests the service did not make. */
  laneControlled(sessionId: string, operation: string, nativeDispatched = false): void {
    if (!["send", "steer", "queue-add", "stop"].includes(operation)) return;
    const reason = this.deps.registry.pauseReason(sessionId);
    if (reason !== undefined && this.deps.enabledLead(sessionId)) {
      if (operation === "stop") {
        if (!nativeDispatched) return;
        if (reason === "user-paused" || reason === "authorization-changed") return;
        this.deps.pause(sessionId, "user-paused", true);
        this.deps.delegationChanged();
      } else this.deps.userSpoke(sessionId);
      return;
    }
    if (nativeDispatched) return;
    const owner = this.deps.registry.leadOfLane(sessionId);
    if (!owner) return;
    if (operation === "send" || operation === "stop") this.clearStall(owner.lane.id, null);
    const last = this.interventions.get(sessionId) ?? 0;
    if (Date.now() - last < INTERVENTION_QUIET_MS) return;
    this.interventions.set(sessionId, Date.now());
    const event =
      operation === "stop"
        ? "the user stopped its turn directly"
        : "the user sent it a message directly";
    this.deps
      .reportPipeline()
      .report(owner.lead.sessionId, owner.lane, null, workerReport(owner.lane, event), {
        kind: "user-intervention",
        meta: { operation },
      });
  }
}
