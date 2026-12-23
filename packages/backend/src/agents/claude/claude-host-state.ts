import {
  authorizeNativeQueueEffect,
  beginQueueStoreCommit,
  deleteQueueStoreRecord,
  updateQueueStoreDraft,
  type QueueStoreIntent,
} from "../../sessions/queue-store-commit";
import { registerManagedRecordGuard } from "../../managed/transition-write-sink";
import { validClaudeDeviceId } from "../../sessions/managed-control-device";
export { validClaudeDeviceId } from "../../sessions/managed-control-device";
import {
  assertSerialQueueCandidate,
  clearResolvedPause,
  releaseSerialQueueItem,
  sameQueuedDispatchAttempt,
  settleRefusedQueueWork,
  serialCandidateAvailable,
} from "../../sessions/serial-queue-dispatch";
import { freezeQueuedProof } from "../../sessions/queue-private-evidence";
import {
  serialQueuePrefix,
  type SerialQueuePreparation,
  type SerialQueueScope,
} from "../../sessions/serial-queue-requests";
import {
  assertSerialQueueScope,
  serialQueueBinding,
  serialQueueWorkerTask,
  usesNativeSerialSchedule,
  SerialQueueReservations,
  type SerialQueueReservation,
} from "../../sessions/serial-queue-reservation";
import type { ScheduledSend } from "../../sessions/scheduled-send-proof";
import type { QueuedLeadReportAuthority } from "../../orchestration/queued-lead-report";
import { claudeSessionTitle, isClaudeCatalogRow } from "./claude-host-title";
import { queueReadFactsChanged } from "../../sessions/queue-read-world";
import { commitReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import type { PersonalQueueScope } from "../../sessions/personal-queue-attempt-facts";
import {
  applyNativeQueueObservation,
  localHostQueueCommand,
  type HostQueueCommand,
  type NativeQueueObservation,
} from "./claude-host-queue-command";
import { claudeScheduleCandidateIds } from "./claude-schedule-candidates";
import {
  claudeTransferQueuedReports,
  claudeTransferReportState,
  readManagedClaudeReportReplay,
  observeClaudeHostState,
} from "./claude-lead-report-transfer";
import {
  type LeadReportBatch,
  type LeadReportTransferState,
} from "../../orchestration/lead-report-transfer-types";
import type { LeadReportOptions, QueuedReportRouting } from "../../report-delivery";
import { randomUUID } from "node:crypto";
import {
  claudeCommandFingerprintInput,
  stableClaudeHostValue,
} from "../../sessions/control-fingerprint";
export { claudeCommandFingerprintInput } from "../../sessions/control-fingerprint";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import {
  dispatchManagedCommandInTransaction,
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
  prepareManagedCommandInTransaction,
  withManagedLedgerReader,
} from "../../managed-ledger";
import {
  bindWorkerDispatchQueueSteer,
  notifyWorkerDispatchHistory,
  settleWorkerDispatchQueueItem,
} from "../../orchestration/worker-dispatch-ledger";
import {
  admitControlReceipt,
  controlReceiptFingerprint,
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "../../sessions/control-receipts";
import {
  enqueuePersonalSend,
  firstQueueBeforeAutomaticWork,
  hasPersonalQueuedSend,
  enqueueLeadReport,
  type PersonalSendAdmission,
  type PersonalSendQueuePolicy,
  type QueueSelection,
} from "../../sessions/queue-personal-send";
import {
  freshClaudeHostState,
  type ClaudeGoalReport,
  type ClaudeHostState,
  type ClaudeHostWork,
  type ClaudeSettings,
} from "./claude-host-state-record";
import { UsageLimitResumeSpacing } from "../../usage-limit";
import { pausedClaudeWorkerItems } from "./claude-worker-delegation";
import {
  active,
  canRecoverClaudeSchedulePause,
  changedClaudeSchedule,
  checkClaudeQueueUpgrade,
  claudeScheduleBlocksWork,
  claudeSchedulePauseNeedsOwnership,
  claudeScheduleQuitPaused,
  claudeScheduleSignature,
  claudeUserScheduleStopped,
  clearClaudeSchedulePause,
  clearObservedClaudeSchedulePause,
  normalizeClaudeScheduleStop,
  normalizeSchedulePause,
  projectClaudeScheduleRestart,
  recoverClaudeScheduleBoot,
  retireLegacyArchive,
  retireScheduleWork,
  resumeClaudeScheduleQueue,
  stopClaudeUserSchedule,
  settlePreparedScheduleReceipt,
  setClaudeSchedulePause,
  unsettledWork,
  matchesScheduleReceipt,
  observeScheduledStart,
  receiptObject,
  receiptProvesScheduleDelivery,
  scheduleReceipt,
  unconfirmedQueuePause,
  type TaskStartObserver,
} from "./claude-schedule-recovery";
import {
  completeClaudeHostWork,
  dispatchedQueueItem,
  type ClaudeHostWorkCompletion,
} from "./claude-host-work-completion";
import {
  isProtectedSerialCompletion,
  rejectProtectedSerialCompletion,
  settleSerialDispatch,
  type SerialSettlement,
} from "./claude-serial-settlement";
import { recoverGoalUsage } from "./claude-goal-usage";
import { continueClaudeAfterLimit } from "./claude-usage-limit-recovery";
import { acceptNativeHandoverModel, beginNativeHandoverModel } from "./claude-handover-model-state";
import type { ReturnedTerminalReport, StoreReturnedTerminalReports } from "./claude-bridge-reports";
import {
  claudeReportsForTerminal,
  hostReportIds,
  importTerminalReportBatches,
  terminalReportReplay,
} from "./claude-terminal-handback";
import { z } from "zod";
import { claudeAuthPause } from "./claude-dispatch-auth";
import { claudeLoginContinuationId, isClaudeLoginContinuation } from "./claude-login-work";
import type { ClaudeLoginInterruptedTurn } from "./claude-login-hold";
import {
  canSteerClaudeQueueItem,
  pendingLoginContinuation,
  scheduledWorkToClaim,
  scheduledWorkToDispatch,
} from "./claude-schedule-claim";

const localTitleRequest = z.strictObject({
  operation: z.literal("rename"),
  sessionId: z.string().min(1).max(256),
  requestId: z.uuid(),
  deviceId: z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/),
  runtimeBootId: z.string(),
  expectedRevision: z.number().int().nonnegative(),
  experimentalEnabled: z.literal(true),
  publicInputHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  name: z.unknown(),
});

export type ClaudeLocalTitleScope = {
  sessionId: string;
  workspaceId: string;
  revision: number;
  executionMode: "claude-follower" | "claude-managed";
};

export {
  assertClaudeHostRevision,
  canSteerClaudeQueueItem,
  scheduleRequiresReconcile,
} from "./claude-schedule-claim";
export { claudeSessionTitle } from "./claude-host-title";

export type {
  ClaudeGoalReport,
  ClaudeHostGoal,
  ClaudeHostState,
  ClaudeHostWork,
  ClaudeSettings,
} from "./claude-host-state-record";

type ScheduleIdentity = { itemId: string; requestId: string; deviceId: string };
type QueueDispatchSettlement = (
  workId: string,
  status: "sent" | "not-dispatched" | "unknown",
  workerId?: string,
) => void;
type ScheduleDispatchState = "not-dispatched" | "dispatched" | "unknown";
/** Claude orchestration never enters managed_sessions: that catalog belongs to Codex. */
export class ClaudeHostStateStore {
  #resumeSpacing = new UsageLimitResumeSpacing();
  #reservations: SerialQueueReservations;

  constructor(
    readonly dataDir: string,
    readonly bootId: string,
    private readonly scheduling: {
      requireQueueConfirmation?: true;
      fenceSerialAcp?: true;
      turnMayHitLimit?: (sessionId: string) => boolean;
      quitContinuationPending?: (sessionId: string) => boolean;
      userDelegationPaused?: (sessionId: string) => boolean;
      scheduleChanged?: (sessionId: string) => void;
      workerSessionId?: (queueKey: string) => string;
      queuedReports?: () => QueuedLeadReportAuthority | undefined;
    } = {},
  ) {
    this.#reservations = new SerialQueueReservations(bootId, scheduling.queuedReports);
  }

  renameLocalTitle(value: Record<string, unknown>, scope: ClaudeLocalTitleScope) {
    const input = localTitleRequest.safeParse(value);
    if (
      !input.success ||
      value.sessionId !== scope.sessionId ||
      value.runtimeBootId !== this.bootId
    )
      throw new Error("invalid-managed-control");
    const name = claudeSessionTitle(value.name);
    const prior = admitControlReceipt(
      this.dataDir,
      input.data.requestId,
      claudeCommandFingerprintInput(value),
    );
    if (prior.previous) return { receipt: prior.previous, changed: false };
    if (value.expectedRevision !== scope.revision) throw new Error("stale-Claude-revision");
    const receipt = this.command(
      scope.sessionId,
      value,
      scope.workspaceId,
      (state) => {
        state.localTitle = name;
        return { name };
      },
      false,
      scope,
    );
    return { receipt, changed: true };
  }

  projectLocalTitles(rows: unknown[]): unknown[] {
    const sessions = rows.filter(isClaudeCatalogRow);
    if (!sessions.length) return rows;
    return (
      withManagedLedgerReader(this.dataDir, (database) => {
        if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
          return rows;
        const titles = database
          .prepare(`
        SELECT session_id, CASE WHEN json_valid(record) THEN json_extract(record, '$.localTitle') END AS title
        FROM claude_host_states WHERE session_id IN (SELECT value FROM json_each(?))
      `)
          .all(JSON.stringify(sessions.map(({ id }) => id)));
        const byId = new Map(titles.map(({ session_id, title }) => [session_id, title]));
        return rows.map((row) => {
          if (!isClaudeCatalogRow(row)) return row;
          const title = byId.get(row.id);
          return typeof title === "string" && title
            ? { ...row, title, notificationTitle: title }
            : row;
        });
      }) ?? rows
    );
  }

  #transaction<T>(
    sessionId: string,
    fn: (state: ClaudeHostState, database: DatabaseSync, settle: QueueDispatchSettlement) => T,
    writeState?: (result: T) => boolean,
    completingTurn = false,
    intent?: QueueStoreIntent | ((result: T) => QueueStoreIntent | undefined),
  ): T {
    const database = openManagedLedger(this.dataDir, true)!;
    const changedLeads = new Set<string>();
    let scheduleChanged = false;
    let result: T;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      registerManagedRecordGuard(database);
      beginManagedLedgerWrite(database);
      const row = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(sessionId) as { record: string } | undefined;
      const state: ClaudeHostState = row
        ? JSON.parse(row.record)
        : freshClaudeHostState(this.bootId);
      if (
        state.version !== 1 ||
        !Array.isArray(state.work) ||
        !Number.isSafeInteger(state.revision)
      )
        throw new Error("invalid-Claude-host-state");
      const commit = beginQueueStoreCommit(database, sessionId, row?.record, state);
      const before = this.scheduling.scheduleChanged && claudeScheduleSignature(state);
      if (retireLegacyArchive(state)) state.revision++;
      if (state.reason === unconfirmedQueuePause) state.queueResumeRequired = true;
      const turnMayHitLimit = this.scheduling.turnMayHitLimit?.(sessionId) === true;
      normalizeClaudeScheduleStop(
        state,
        this.scheduling.requireQueueConfirmation,
        completingTurn || turnMayHitLimit,
      );
      if (!this.scheduling.requireQueueConfirmation) checkClaudeQueueUpgrade(state);
      recoverClaudeScheduleBoot(
        state,
        this.bootId,
        () => this.scheduling.quitContinuationPending?.(sessionId) === true,
        this.scheduling.requireQueueConfirmation,
        this.scheduling.requireQueueConfirmation && this.scheduling.fenceSerialAcp === true,
      );
      state.settledRequests ??= [];
      recoverGoalUsage(state);
      const normalization = { action: "normalize", bootId: this.bootId } as const;
      commit.stage(state, normalization);
      const previousPause = state.paused ? state.reason : null;
      const hadWork = turnMayHitLimit && state.paused && state.work.some(active);
      result = fn(state, database, (workId, status, workerId = sessionId) => {
        const change = settleWorkerDispatchQueueItem(database, workerId, workId, {
          status,
          ...(status === "unknown" && { reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }),
        });
        if (change) changedLeads.add(change.lead_id);
      });
      const write = !writeState || writeState(result);
      if (write) commit.stage(state, typeof intent === "function" ? intent(result) : intent);
      normalizeClaudeScheduleStop(
        state,
        this.scheduling.requireQueueConfirmation,
        (state.paused && state.reason !== previousPause) || (turnMayHitLimit && !hadWork),
      );
      if (write) {
        commit.stage(state, normalization);
        if (commit.commit()) scheduleChanged = !!before && changedClaudeSchedule(before, state);
      }
      commitReadDeliveryFacts(database, this.dataDir, () => this.#queueReadChanged(sessionId));
    } catch (error) {
      try {
        if (database.isTransaction) database.exec("ROLLBACK");
      } catch {
        /* Preserve the operation failure. */
      }
      throw error;
    } finally {
      database.close();
    }
    if (scheduleChanged) this.publishQueueChange(sessionId);
    for (const leadId of changedLeads) notifyWorkerDispatchHistory(this.dataDir, leadId);
    return result;
  }

  publishQueueChange(sessionId: string): void {
    try {
      this.scheduling.scheduleChanged?.(sessionId);
    } catch {}
  }

  read(sessionId: string, observeOnly = false): ClaudeHostState {
    if (observeOnly) return this.peek(sessionId) ?? freshClaudeHostState(this.bootId);
    return this.#transaction(sessionId, (state, database, settle) => {
      if (!this.scheduling.workerSessionId)
        normalizeSchedulePause(database, sessionId, state, (workId) => settle(workId, "sent"));
      return structuredClone(state);
    });
  }

  forget(sessionId: string): void {
    const database = openManagedLedger(this.dataDir);
    if (!database) return;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      beginManagedLedgerWrite(database);
      deleteQueueStoreRecord(database, sessionId);
      commitReadDeliveryFacts(database, this.dataDir, () => this.#queueReadChanged(sessionId));
    } finally {
      database.close();
    }
  }

  #queueReadChanged = (id: string) =>
    queueReadFactsChanged(this.dataDir, "queue", [this.scheduling.workerSessionId?.(id) ?? id]);

  peek(sessionId: string, mode?: "no-wait", projectRestart = false) {
    const state = observeClaudeHostState(this.dataDir, sessionId, this.scheduling, mode);
    if (state && projectRestart) projectClaudeScheduleRestart(state, this.bootId);
    return state;
  }

  observeTaskStart(sessionId: string, requestId: string, notify?: TaskStartObserver): void {
    observeScheduledStart(this, sessionId, requestId, notify);
  }

  scheduleCandidateIds(): string[] {
    return claudeScheduleCandidateIds(this.dataDir);
  }

  keysWithPrefix(prefix: string): string[] {
    const database = openManagedLedger(this.dataDir);
    if (!database) return [];
    try {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
        return [];
      const rows = database
        .prepare("SELECT session_id FROM claude_host_states WHERE session_id>=? AND session_id<?")
        .all(prefix, `${prefix}\uffff`) as Array<{ session_id: string }>;
      return rows.map((row) => row.session_id);
    } finally {
      database.close();
    }
  }

  update<T>(sessionId: string, mutate: (state: ClaudeHostState) => T): T {
    return this.#update(sessionId, (state) => updateQueueStoreDraft(sessionId, state, mutate));
  }

  /** Migration may publish only the exact copy and cursor recorded in its journal. */
  submitSerialMigration<T>(
    sessionId: string,
    requestId: string,
    mutate: (state: ClaudeHostState, database: DatabaseSync) => T,
  ): T {
    return this.#update(sessionId, mutate, { action: "migration", requestId });
  }

  releaseSerialAttempt(scope: SerialQueueScope, item: ClaudeHostWork, sending: boolean) {
    assertSerialQueueScope(scope);
    this.#update(scope.key, (state) => releaseSerialQueueItem(state, item, sending), {
      action: "release",
      itemId: item.id,
    });
  }

  withdrawRefusedSerialAttempt(
    scope: SerialQueueScope,
    item: ClaudeHostWork,
    refusal: Parameters<typeof settleRefusedQueueWork>[4],
  ) {
    assertSerialQueueScope(scope);
    if (scope.agent !== "codex" && !refusal.serial) throw new Error("control-outcome-unconfirmed");
    return this.#update(
      scope.key,
      (state, database) =>
        settleRefusedQueueWork(state, database, item, serialQueueBinding(scope), refusal),
      (result) =>
        result && {
          action: "withdraw",
          itemId: item.id,
          proof: result.proof,
          ...(usesNativeSerialSchedule(scope) && { codexWithdrawal: true }),
        },
    );
  }

  settleCodexAttempt(
    scope: SerialQueueScope,
    original: ClaudeHostWork,
    observation: NativeQueueObservation,
  ) {
    assertSerialQueueScope(scope);
    if (scope.agent !== "codex" || this.scheduling.fenceSerialAcp)
      throw new Error("control-outcome-unconfirmed");
    let permit: QueueStoreIntent | undefined;
    return this.#update(
      scope.key,
      (state, database) => {
        const item = state.work.find((work) => sameQueuedDispatchAttempt(work, original));
        if (!item) return false;
        permit = authorizeNativeQueueEffect(
          database,
          scope,
          state,
          item,
          "settle-codex",
          stableClaudeHostValue(observation),
        );
        return applyNativeQueueObservation(state, database, scope, item, observation);
      },
      () => permit,
    );
  }

  #update<T>(
    sessionId: string,
    mutate: (state: ClaudeHostState, database: DatabaseSync) => T,
    intent?: QueueStoreIntent | ((result: T) => QueueStoreIntent | undefined),
  ): T {
    return this.#transaction(
      sessionId,
      (state, database) => {
        const result = mutate(state, database);
        state.revision++;
        return result;
      },
      undefined,
      false,
      intent,
    );
  }

  tryQueuePersonalSend(
    key: string,
    admission: PersonalSendAdmission,
    readInput: () => { input: unknown; requiresAttachments: boolean },
    policy: PersonalSendQueuePolicy,
    currentRuntimeBootId = this.bootId,
  ) {
    return this.#transaction(
      key,
      (state, database) =>
        enqueuePersonalSend(database, state, admission, readInput, policy, currentRuntimeBootId),
      (result) => result?.appended === true,
      false,
      { action: "admit", requestId: admission.requestId },
    );
  }

  command(...args: [sessionId: string, ...command: HostQueueCommand]): Record<string, unknown> {
    const [sessionId, ...command] = args;
    if (sessionId.startsWith(serialQueuePrefix)) throw new Error("invalid-managed-control");
    return this.#command(sessionId, command);
  }

  serialCommand(scope: SerialQueueScope, ...command: HostQueueCommand): Record<string, unknown> {
    assertSerialQueueScope(scope);
    return this.#command(scope.key, command, scope);
  }

  #command(sessionId: string, command: HostQueueCommand, scope?: SerialQueueScope) {
    const [value] = command;
    const { apply, requestId, intent } = localHostQueueCommand(
      sessionId,
      this.bootId,
      command,
      scope,
    );
    const result = this.#transaction(
      sessionId,
      apply,
      (reply) => reply.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched,
      false,
      intent,
    );
    if (value.operation === "queue-steer") notifyManagedCommandResolution(this.dataDir, requestId);
    return result;
  }

  next(sessionId: string, scope?: PersonalQueueScope): ClaudeHostWork | null {
    return this.#transaction(sessionId, (state, database, settle) => {
      if (!this.scheduling.workerSessionId)
        normalizeSchedulePause(database, sessionId, state, (workId) => settle(workId, "sent"));
      if (state.work.some(unsettledWork)) return null;
      const now = Date.now();
      const recovery = pendingLoginContinuation(state);
      if (recovery)
        return claudeUserScheduleStopped(state) ||
          claudeScheduleBlocksWork(state, "continue", now) ||
          this.#automaticWorkPaused(sessionId, "continue")
          ? null
          : structuredClone(recovery);
      const pending = (kind: ClaudeHostWork["kind"]) =>
        claudeScheduleBlocksWork(state, kind, now)
          ? undefined
          : state.work.find(
              (work) =>
                work.kind === kind && work.status === "pending" && !work.requiresUpgradeResume,
            );
      const queued = !claudeScheduleBlocksWork(state, "queue", now)
        ? this.#firstQueue(database, state, { key: sessionId, scope })
        : undefined;
      if (queued) return serialCandidateAvailable(database, state, queued, scope);
      let item = pending("report") ?? pending("continue");
      const goal =
        state.goal?.status === "active" && !claudeScheduleBlocksWork(state, "goal", now)
          ? state.goal
          : null;
      if (
        (!item && !goal) ||
        (!item?.independentReport && this.#automaticWorkPaused(sessionId, item?.kind ?? "goal"))
      )
        return null;
      if (!item && goal) {
        if (goal.tokenBudget !== null && goal.usageIncomplete) {
          goal.status = "paused";
          goal.reason = "usage-unavailable";
          state.revision++;
          return null;
        }
        if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) {
          goal.status = "budget-exhausted";
          goal.reason = "token-budget-exhausted";
          state.revision++;
          return null;
        }
        item = state.work.find(
          (work) =>
            work.kind === "goal" &&
            work.goalGeneration === goal.generation &&
            work.status === "pending",
        );
        if (!item) {
          item = {
            id: randomUUID(),
            requestId: randomUUID(),
            deviceId: goal.deviceId,
            originDeviceId: goal.deviceId,
            kind: "goal",
            goalGeneration: goal.generation,
            goalId: goal.id,
            usageAccounted: false,
            status: "pending",
            input: goal.objective,
            requiresAttachments: false,
            createdAt: new Date().toISOString(),
            report: null,
            usage: null,
          };
          state.work.push(item);
          state.revision++;
        }
      }
      return item ? structuredClone(item) : null;
    });
  }

  transferQueuedReports(sessionId: string): LeadReportBatch[] {
    return claudeTransferQueuedReports(this.peek(sessionId));
  }

  reportTransferBinding(sessionId: string) {
    return {
      queued: () => this.transferQueuedReports(sessionId),
      check: (reportId: string, requestId: string, withdraw: boolean, batch: LeadReportBatch) =>
        this.checkTransferredReport(sessionId, reportId, requestId, withdraw, batch),
    };
  }

  checkTransferredReport(
    sessionId: string,
    reportId: string,
    requestId: string,
    withdraw: boolean,
    expected: LeadReportBatch,
  ): LeadReportTransferState {
    const stateOf = (state: ClaudeHostState | null, duringWrite = false) =>
      claudeTransferReportState(state, reportId, expected, () =>
        duringWrite ||
        readManagedClaudeReportReplay(this.dataDir, sessionId, reportId, requestId) !== undefined
          ? "unknown"
          : "clear",
      );
    const status = stateOf(this.peek(sessionId));
    if (typeof status === "string") return status;
    if (!withdraw) return "withdrawable";
    return this.#transaction(
      sessionId,
      (state) => {
        const current = stateOf(state, true);
        if (typeof current === "string") return current;
        current.status = "cancelled";
        state.revision++;
        return "clear" as const;
      },
      (result) => result === "clear",
    );
  }

  /**
   * Queues a report for a lead, sent as its own turn once the lead is idle, on behalf of the
   * device that made it a lead. Reports not yet picked up are sent as one message.
   */
  addReport(
    sessionId: string,
    deviceId: string,
    text: string,
    reportId?: string,
    options?: LeadReportOptions,
  ): boolean {
    if (!validClaudeDeviceId(deviceId) || !text.trim()) throw new Error("invalid-report");
    const requestId = options?.requestId ?? reportId;
    const fingerprint = reportId
      ? controlReceiptFingerprint(
          JSON.stringify([
            "orchestration-report",
            sessionId,
            deviceId,
            text,
            ...(options?.independent ? [true] : []),
          ]),
        )
      : undefined;
    return this.#transaction(sessionId, (state, database) => {
      if (reportId && fingerprint) {
        const imported = terminalReportReplay(state, reportId, deviceId);
        if (imported !== undefined) return imported;
        const previous = replayControlReceiptInTransaction(
          database,
          requestId!,
          fingerprint,
          false,
        );
        if (previous) return previous.merged === true;
      }
      state.revision++;
      const merged = enqueueLeadReport(
        state,
        database,
        sessionId,
        deviceId,
        text,
        options?.reportIds ?? (reportId ? [reportId] : []),
        undefined,
        options?.independent,
      );
      if (requestId && fingerprint)
        finishControlReceiptInTransaction(database, {
          requestId,
          sessionId,
          deviceId,
          fingerprint,
          evidence: { operation: "orchestration-report", executionMode: "claude-managed" },
          result: { accepted: true, controlOutcome: "accepted", merged },
        });
      return merged;
    });
  }

  importTerminalHandover(
    sessionId: string,
    settings: ClaudeSettings,
    reports: readonly { id: string; text: string; mergedIds?: readonly string[] }[],
    reportDeviceId: string | undefined,
    continuation?: { id: string; deviceId: string; text: string },
  ): void {
    if (reports.length && !validClaudeDeviceId(reportDeviceId))
      throw new Error("claude-terminal-report-owner-unavailable");
    return this.#update(sessionId, (state, database) => {
      state.settings = settings;
      beginNativeHandoverModel(state);
      delete state.lastConfirmedOptions;
      if (state.reason === "released") clearClaudeSchedulePause(state);
      if (continuation && !state.work.some((work) => work.id === continuation.id)) {
        state.work.push({
          id: continuation.id,
          requestId: continuation.id,
          deviceId: continuation.deviceId,
          originDeviceId: continuation.deviceId,
          kind: "queue",
          status: "pending",
          input: continuation.text,
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
        });
      }
      if (reportDeviceId && reports.length)
        importTerminalReportBatches(state, database, sessionId, reportDeviceId, reports);
    });
  }

  restoreTerminalReports(
    sessionId: string,
    deviceId: string,
    reports: readonly ReturnedTerminalReport[],
  ): true {
    if (!validClaudeDeviceId(deviceId)) throw new Error("claude-terminal-report-owner-unavailable");
    this.#transaction(sessionId, (state, database) => {
      // An old host can return the report to the bridge and retain its import receipt.
      // Only the work row establishes that the hosted route still owns the batch.
      if (importTerminalReportBatches(state, database, sessionId, deviceId, reports))
        state.revision++;
    });
    return true;
  }

  ownedTerminalReportIds(sessionId: string): ReadonlySet<string> {
    return hostReportIds(this.peek(sessionId)?.work ?? []);
  }

  drainReturnedTerminalReports(sessionId: string, save: StoreReturnedTerminalReports): boolean {
    if (
      !this.peek(sessionId)?.work.some(
        (item) => item.kind === "report" && item.status === "pending",
      )
    )
      return false;
    return this.#transaction(sessionId, (state) => {
      const pending = claudeReportsForTerminal(state.work);
      if (!pending.length) return false;
      const { moved, remaining } = save(pending.map(({ report }) => report));
      const returned = pending.filter(({ report }) => moved.has(report));
      if (!returned.length) return remaining;
      const workIds = new Set(returned.map(({ workId }) => workId));
      const movedIds = new Set(
        returned.flatMap(({ report: { id, mergedIds } }) => [id, ...mergedIds]),
      );
      state.work = state.work.filter((item) => !workIds.has(item.id));
      const owned = hostReportIds(state.work);
      const imports = state.terminalReportImports;
      if (imports) {
        for (const [id, { mergedIds }] of Object.entries(imports)) {
          const reportIds = [id, ...mergedIds];
          if (
            reportIds.some((reportId) => movedIds.has(reportId)) &&
            !reportIds.some((reportId) => owned.has(reportId))
          )
            delete imports[id];
        }
        if (!Object.keys(imports).length) delete state.terminalReportImports;
      }
      state.revision++;
      return remaining;
    });
  }

  confirmNativeHandoverModel(sessionId: string, generation: number, turnId: string, model: string) {
    return this.#transaction(
      sessionId,
      (state) => acceptNativeHandoverModel(state, generation, turnId, model),
      (confirmed) => confirmed,
    );
  }

  isWorkerItemHeld(database: DatabaseSync, sessionId: string, item: ClaudeHostWork): boolean {
    const workerId = this.scheduling.workerSessionId?.(sessionId) ?? sessionId;
    return pausedClaudeWorkerItems(database, workerId, [item]).has(item.id);
  }

  #firstQueue(database: DatabaseSync, state: ClaudeHostState, binding: QueueSelection) {
    return firstQueueBeforeAutomaticWork(
      database,
      binding.key,
      state,
      this.scheduling.userDelegationPaused,
      this.scheduling.workerSessionId?.(binding.key),
      binding.scope,
    );
  }

  claim(sessionId: string, itemId: string, deviceId: string) {
    if (sessionId.startsWith(serialQueuePrefix)) throw new Error("invalid-schedule-request");
    return this.#update(sessionId, (state, database) => {
      const item = this.#scheduledClaim(database, sessionId, state, itemId, deviceId);
      item.status = "claimed";
      return structuredClone(item);
    });
  }

  reserveSerial(scope: SerialQueueScope, request: SerialQueuePreparation) {
    assertSerialQueueScope(scope);
    const target = usesNativeSerialSchedule(scope) ? undefined : serialQueueBinding(scope);
    const { item, frozenProof, workerTaskRequestId } = this.#transaction(
      scope.key,
      (state, database) => {
        const item = scheduledWorkToClaim(
          state,
          request.itemId,
          request.deviceId,
          () => this.#firstQueue(database, state, { key: scope.key, scope: target }),
          this.#scheduleConditions(database, scope.key),
        );
        assertSerialQueueCandidate(database, state, item, target);
        const frozenProof = target && freezeQueuedProof(database, item, target);
        const permit = this.#reservations.authorizePreparation(
          database,
          request,
          scope,
          item,
          state,
        );
        item.status = "claimed";
        state.revision++;
        return {
          item: structuredClone(item),
          permit,
          frozenProof,
          workerTaskRequestId: serialQueueWorkerTask(database, scope, item),
        };
      },
      undefined,
      false,
      ({ permit }) => ({ action: "claim", itemId: request.itemId, request, permit }),
    );
    return {
      item,
      frozenProof,
      workerTaskRequestId,
      ...this.#reservations.add(scope, request, item, workerTaskRequestId),
    };
  }

  releaseSerialReservation(reservation: SerialQueueReservation): void {
    this.#reservations.release(reservation);
  }

  #scheduledClaim(
    database: DatabaseSync,
    key: string,
    state: ClaudeHostState,
    itemId: string,
    deviceId: string,
  ) {
    return scheduledWorkToClaim(
      state,
      itemId,
      deviceId,
      () => this.#firstQueue(database, state, { key }),
      this.#scheduleConditions(database, key),
    );
  }

  #scheduleConditions(database: DatabaseSync, key: string) {
    return {
      held: (item: ClaudeHostWork) => this.isWorkerItemHeld(database, key, item),
      automaticWorkPaused: (kind: ClaudeHostWork["kind"]) => this.#automaticWorkPaused(key, kind),
    };
  }

  dispatched(sessionId: string, itemId: string): number {
    if (sessionId.startsWith(serialQueuePrefix)) throw new Error("invalid-schedule-request");
    return this.#update(sessionId, (state, database) => {
      const item = scheduledWorkToDispatch(
        database,
        state,
        itemId,
        sessionId,
        false,
        this.#scheduleConditions(database, sessionId),
      );
      item.status = "dispatched";
      item.dispatchedAt = Date.now();
      return item.dispatchedAt;
    });
  }

  dispatchSerial(
    scope: SerialQueueScope,
    itemId: string,
    reservation: SerialQueueReservation,
    request: ScheduledSend,
    registrationObserved: boolean,
  ): number {
    const { dispatchedAt } = this.#transaction(
      scope.key,
      (state, database) => {
        const item = scheduledWorkToDispatch(
          database,
          state,
          itemId,
          scope.sessionId,
          true,
          this.#scheduleConditions(database, scope.key),
        );
        const permit = this.#reservations.authorizeHandoff(
          database,
          state,
          item,
          reservation,
          scope,
          request,
          registrationObserved,
        );
        item.status = "dispatched";
        item.dispatchedAt = Date.now();
        state.revision++;
        return { dispatchedAt: item.dispatchedAt, permit };
      },
      undefined,
      false,
      ({ permit }) => ({ action: "handoff", itemId, request, permit }),
    );
    this.#reservations.release(reservation);
    return dispatchedAt;
  }

  dispatchQueueSteer(
    sessionId: string,
    queued: ClaudeHostWork,
    requestId: string,
    fingerprint: string,
    evidence: Record<string, unknown>,
  ): void {
    this.#transaction(sessionId, (state, database) => {
      const item = state.work.find((work) => work.id === queued.id);
      if (
        !item ||
        !canSteerClaudeQueueItem(item) ||
        item.deviceId !== queued.deviceId ||
        item.originRequestId !== queued.originRequestId ||
        item.input !== queued.input
      )
        throw new Error("queue-item-unavailable");
      if (replayControlReceiptInTransaction(database, requestId, fingerprint, false))
        throw new Error("control-outcome-unconfirmed");
      prepareManagedCommandInTransaction(
        database,
        requestId,
        sessionId,
        fingerprint,
        item.deviceId,
        evidence,
      );
      dispatchManagedCommandInTransaction(database, requestId);
      bindWorkerDispatchQueueSteer(database, sessionId, item.id, requestId);
      // As soon as the native write may take effect, the scheduled copy must never run.
      // The steer receipt alone tracks the native outcome, including an interrupted write.
      item.status = "cancelled";
      item.input = "";
      if (item.originRequestId) state.settledRequests.push(item.originRequestId);
      state.revision++;
    });
    notifyManagedCommandResolution(this.dataDir, requestId);
  }

  releaseClaim(sessionId: string, itemId: string): void {
    this.#update(
      sessionId,
      (state) => {
        const item = state.work.find((work) => work.id === itemId);
        if (item?.status === "claimed") item.status = "pending";
      },
      { action: "release", itemId },
    );
  }

  pauseScheduleForWorkspaceRefusal(sessionId: string, value: Record<string, unknown>): boolean {
    const { itemId, requestId, deviceId, reason } = value;
    return (
      reason === REMOTE_ERROR_CODES.workspaceNotAuthorized &&
      typeof itemId === "string" &&
      typeof requestId === "string" &&
      typeof deviceId === "string" &&
      this.pauseAfterScheduleRefusal(sessionId, { itemId, requestId, deviceId }, reason)
    );
  }

  pauseSerialQueueHead(
    sessionId: string,
    identity: { itemId?: string; requestId?: string; deviceId: string },
    reason: string | null,
  ): boolean {
    return this.#update(
      sessionId,
      (state) => {
        const next = state.work.find(({ status }) => status === "pending" || status === "claimed");
        if (
          state.paused ||
          !next ||
          next.id !== identity.itemId ||
          next.requestId !== identity.requestId ||
          next.deviceId !== identity.deviceId
        )
          return false;
        state.paused = true;
        state.reason = reason;
        return true;
      },
      { action: "pause" },
    );
  }

  resumeSerialQueueIf(
    sessionId: string,
    canResume: (state: Readonly<ClaudeHostState>) => boolean,
  ): void {
    this.#update(
      sessionId,
      (state) => {
        if (canResume(structuredClone(state)) && !state.queueResumeRequired)
          clearClaudeSchedulePause(state);
      },
      { action: "resume" },
    );
  }

  pauseAfterScheduleRefusal(
    sessionId: string,
    identity: ScheduleIdentity,
    reason: string,
  ): boolean {
    return this.#transaction(
      sessionId,
      (state) => {
        if (state.paused && state.reason !== "cancelled") return false;
        if (
          !state.work.some(
            (item) =>
              item.status === "pending" &&
              item.id === identity.itemId &&
              item.requestId === identity.requestId &&
              item.deviceId === identity.deviceId,
          )
        )
          return false;
        setClaudeSchedulePause(state, reason);
        state.revision++;
        return true;
      },
      (changed) => changed,
      false,
      { action: "pause" },
    );
  }

  pause(sessionId: string, reason: string): void {
    this.#update(
      sessionId,
      (state) => {
        const pauseReason =
          reason === "released" && state.reason === "user-paused" ? state.reason : reason;
        if (this.scheduling.requireQueueConfirmation) {
          state.paused = true;
          state.reason = pauseReason;
        } else if (!setClaudeSchedulePause(state, pauseReason)) return;
        for (const item of state.work) if (item.status === "claimed") item.status = "pending";
        if (state.goal?.status === "active") {
          state.goal.status = "paused";
          state.goal.reason = pauseReason;
        }
      },
      { action: "pause" },
    );
  }

  /** Lift only the login pause. The coordinator already matched this recovery generation. */
  resumeAfterLogin(sessionId: string, interrupted?: ClaudeLoginInterruptedTurn): void {
    this.#transaction(sessionId, (state) => {
      if (state.reason === claudeAuthPause) {
        clearClaudeSchedulePause(state);
        resumeClaudeScheduleQueue(state, false);
      }
      if (interrupted) {
        const id = claudeLoginContinuationId(interrupted.turnId);
        if (!state.work.some((work) => work.id === id))
          state.work.unshift({
            id,
            requestId: randomUUID(),
            deviceId: interrupted.deviceId,
            originDeviceId: interrupted.deviceId,
            kind: "continue",
            status: "pending",
            input: "Continue from where you left off.",
            requiresAttachments: false,
            createdAt: new Date().toISOString(),
            report: null,
            usage: null,
          });
      }
      if (
        state.goal?.status === "paused" &&
        state.goal.reason === claudeAuthPause &&
        !claudeScheduleBlocksWork(state, "goal")
      ) {
        state.goal.status = "active";
        state.goal.reason = null;
      }
      state.revision++;
    });
  }

  stopUserSchedule(sessionId: string): void {
    this.#update(sessionId, stopClaudeUserSchedule, { action: "pause" });
  }

  needsSchedulePauseObservation(sessionId: string): boolean {
    return claudeSchedulePauseNeedsOwnership(
      this.peek(sessionId),
      this.scheduling.quitContinuationPending?.(sessionId) === false,
    );
  }

  /** The owner verified that this managed session has no competing native writer. */
  recoverObservedPause(sessionId: string): boolean {
    return this.#transaction(sessionId, (state, database, settle) => {
      const quitFinished = this.scheduling.quitContinuationPending?.(sessionId) === false;
      if (!claudeSchedulePauseNeedsOwnership(state, quitFinished)) return false;
      normalizeSchedulePause(database, sessionId, state, (workId) => settle(workId, "sent"));
      if (!canRecoverClaudeSchedulePause(database, sessionId, state, quitFinished)) return false;
      clearObservedClaudeSchedulePause(state);
      return true;
    });
  }

  recoverReleasedPause(sessionId: string): void {
    try {
      if (this.peek(sessionId)?.reason === "released") this.recoverObservedPause(sessionId);
    } catch {}
  }

  /** Prevent the scheduler from using the gap between interrupting the turn and closing the host. */
  pauseQueueForQuit(sessionId: string): boolean {
    return this.#transaction(sessionId, (state) => {
      if (state.paused && state.reason !== "cancelled") return false;
      if (state.work.some(active) || state.goal?.status === "active") {
        if (!setClaudeSchedulePause(state, "host-stopped")) return false;
        for (const item of state.work) if (item.status === "claimed") item.status = "pending";
        state.revision++;
      }
      return true;
    });
  }

  /** The caller has fenced the exact permit and serialized against its native write. */
  recoverScheduleDispatch(sessionId: string, identity: ScheduleIdentity): ScheduleDispatchState {
    return this.#transaction(sessionId, (state, database, settle) => {
      const work = state.work.find(
        (item) =>
          item.id === identity.itemId &&
          item.requestId === identity.requestId &&
          item.deviceId === identity.deviceId,
      );
      const row = scheduleReceipt(database, identity.requestId);
      const matched = row && matchesScheduleReceipt(row, sessionId, identity.deviceId);
      const result = matched && row.phase === "resolved" ? receiptObject(row.result) : null;
      if (result?.accepted === true && result.controlOutcome === "accepted") {
        if (work?.kind === "queue" && receiptProvesScheduleDelivery(result))
          settle(work.id, "sent");
        if (work?.status === "pending" || work?.status === "claimed") {
          work.status = "dispatched";
          state.revision++;
        }
        return "dispatched";
      }
      const pending =
        (work?.status === "pending" || work?.status === "claimed") &&
        work.dispatchedAt === undefined;
      const refused = result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched;
      const prepared =
        work && active(work) && matched && row.phase === "prepared" && row.result === null;
      if (refused || (pending && !row) || prepared) {
        if (prepared) settlePreparedScheduleReceipt(database, sessionId, identity, this.bootId);
        if (work && active(work) && (row || work.status !== "pending")) {
          resetQueuedDispatchAttempt(database, sessionId, work, !!row);
          state.revision++;
        }
        return "not-dispatched";
      }
      if (!work || !active(work)) return "unknown";
      if (work.status !== "unknown") {
        work.status = "unknown";
        state.revision++;
      }
      return "unknown";
    });
  }

  unknownScheduleRequestIds(sessionId: string, state = this.peek(sessionId)): ReadonlySet<string> {
    return new Set(
      state?.work.flatMap((work) =>
        work.status === "unknown" || (state.bootId !== this.bootId && work.status === "dispatched")
          ? [work.requestId]
          : [],
      ),
    );
  }

  /** Only call after existing Claude reconciliation has verified the previous writer is gone. */
  retireScheduleDispatchAfterReconcile(
    sessionId: string,
    completedRequestIds: readonly string[] = [],
    deliveredRequestIds?: ReadonlySet<string>,
    holdUnproven = false,
  ): void {
    this.#transaction(sessionId, (state, database, settle) => {
      for (const work of state.work) {
        if (work.status !== "unknown") continue;
        const row = scheduleReceipt(database, work.requestId);
        if (row && row.phase !== "resolved") continue;
        if (row && !matchesScheduleReceipt(row, sessionId, work.deviceId)) continue;
        const result = receiptObject(row?.result ?? null);
        if (row && !result) continue;
        if (result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
          resetQueuedDispatchAttempt(database, sessionId, work, true);
        else {
          const delivered =
            receiptProvesScheduleDelivery(result) ||
            completedRequestIds.includes(work.requestId) ||
            deliveredRequestIds?.has(work.requestId) === true;
          if (!delivered && holdUnproven) continue;
          retireScheduleWork(state, work, delivered);
          if (delivered && work.kind === "queue") settle(work.id, "sent");
        }
        state.revision++;
      }
      normalizeSchedulePause(database, sessionId, state, (workId) => settle(workId, "sent"));
    });
  }

  retireUnconfirmedScheduleAttempt(scope: SerialQueueScope, requestId: string): boolean {
    assertSerialQueueScope(scope);
    if (!usesNativeSerialSchedule(scope) || this.scheduling.fenceSerialAcp)
      throw new Error("control-outcome-unconfirmed");
    const sessionId = scope.key;
    let permit: QueueStoreIntent | undefined;
    return this.#transaction(
      sessionId,
      (state, database, settle) => {
        const work = state.work.find(
          (item) => item.requestId === requestId && item.status === "unknown",
        );
        if (!work) return false;
        permit = authorizeNativeQueueEffect(
          database,
          scope,
          state,
          work,
          "retire",
          "retired-unconfirmed",
        );
        retireScheduleWork(state, work, false);
        if (work.kind === "queue")
          settle(work.id, "unknown", this.scheduling.workerSessionId?.(sessionId));
        state.revision++;
        return true;
      },
      (retired) => retired,
      false,
      () => permit,
    );
  }

  /** A confirmed quit continuation may lift the boot's pause, keeping other holds intact. */
  resumeQueueAfterQuit(sessionId: string): boolean {
    return this.#transaction(sessionId, (state) => {
      if (!claudeScheduleQuitPaused(state) || state.work.some(unsettledWork)) return false;
      clearClaudeSchedulePause(state);
      state.revision++;
      return true;
    });
  }

  /**
   * Continues a session its usage limit held once the continue is due (`usage-limit.ts`): the
   * queue resumes, a goal the limit paused resumes, and when neither has anything to send,
   * AgentKib queues `text` in the name of the device whose turn met the limit.
   */
  continueAfterLimit(
    sessionId: string,
    text: string,
    now = Date.now(),
    accountKey?: string | null,
  ): "continued" | "off" | "wait" | "never" {
    if (this.#automaticWorkPaused(sessionId, "continue")) return "wait";
    return this.#transaction(sessionId, (state, database) =>
      continueClaudeAfterLimit(
        state,
        this.dataDir,
        this.#resumeSpacing,
        text,
        now,
        accountKey,
        () =>
          hasPersonalQueuedSend(
            database,
            sessionId,
            state.work.filter(({ status }) => status === "pending"),
          ),
      ),
    );
  }

  #automaticWorkPaused(sessionId: string, kind: ClaudeHostWork["kind"]): boolean {
    return kind !== "queue" && this.scheduling.userDelegationPaused?.(sessionId) === true;
  }

  /**
   * The person sent a message: it takes over from the continue AgentKib armed, as typing does
   * in Claude Code, and the queue the limit held runs again after it.
   */
  personSent(sessionId: string): void {
    this.#transaction(sessionId, (state) => {
      if (!state.usageLimit) return;
      state.usageLimit = null;
      if (state.paused && state.reason === "usage-limit") clearClaudeSchedulePause(state);
      state.revision++;
    });
  }

  report(sessionId: string, itemId: string, report: ClaudeGoalReport): void {
    this.update(sessionId, (state) => {
      const item = state.work.find((work) => work.id === itemId);
      if (
        claudeScheduleBlocksWork(state, "goal") ||
        state.goal?.status !== "active" ||
        !item ||
        item.kind !== "goal" ||
        item.status !== "dispatched" ||
        item.id !== report.stepId ||
        item.goalGeneration !== state.goal?.generation
      )
        throw new Error("stale-goal-report");
      if (
        !report.summary ||
        !Array.isArray(report.evidence) ||
        !Array.isArray(report.remainingWork) ||
        !["continue", "complete", "blocked"].includes(report.outcome) ||
        (report.outcome === "complete"
          ? !report.evidence.length || report.remainingWork.length !== 0
          : !report.remainingWork.length)
      )
        throw new Error("invalid-goal-report");
      if (item.report && stableClaudeHostValue(item.report) !== stableClaudeHostValue(report))
        throw new Error("goal-report-conflict");
      item.report = structuredClone(report);
    });
  }

  completeCodexDispatch(scope: SerialQueueScope, requestId: string): boolean {
    assertSerialQueueScope(scope);
    if (scope.agent !== "codex" || this.scheduling.fenceSerialAcp)
      throw new Error("control-outcome-unconfirmed");
    return this.#complete(
      scope.key,
      requestId,
      { success: true, usage: null },
      scope.sessionId,
      undefined,
      scope,
    );
  }

  complete(
    sessionId: string,
    requestId: string,
    result: ClaudeHostWorkCompletion,
    queueWorkerId?: string,
    authorize?: (state: ClaudeHostState, database: DatabaseSync) => boolean,
  ): boolean {
    if (sessionId.startsWith(serialQueuePrefix)) throw new Error("control-outcome-unconfirmed");
    return this.#complete(sessionId, requestId, result, queueWorkerId, authorize);
  }

  #complete(
    sessionId: string,
    requestId: string,
    result: ClaudeHostWorkCompletion,
    queueWorkerId?: string,
    authorize?: (state: ClaudeHostState, database: DatabaseSync) => boolean,
    native?: SerialQueueScope,
  ): boolean {
    let permit: QueueStoreIntent | undefined;
    return this.#transaction(
      sessionId,
      (state, database, settle) => {
        rejectProtectedSerialCompletion(database, state, requestId, this.scheduling.fenceSerialAcp);
        if (authorize?.(state, database) === false) return false;
        const work = dispatchedQueueItem(state, requestId, queueWorkerId, result);
        if (work && native)
          permit = authorizeNativeQueueEffect(
            database,
            native,
            state,
            work,
            "settle-codex",
            stableClaudeHostValue(result),
          );
        if (work && queueWorkerId) settle(work.id, "sent", queueWorkerId);
        completeClaudeHostWork(
          state,
          database,
          sessionId,
          requestId,
          result,
          this.scheduling.requireQueueConfirmation === true,
        );
        return true;
      },
      undefined,
      true,
      () => permit,
    );
  }
  settleSerialDispatch(settlement: SerialSettlement) {
    return settleSerialDispatch(this.#transaction.bind(this), this.scheduling, settlement);
  }
}
