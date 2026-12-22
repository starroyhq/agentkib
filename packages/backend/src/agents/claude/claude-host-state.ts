import { validClaudeDeviceId } from "../../sessions/managed-control-device";
export { validClaudeDeviceId } from "../../sessions/managed-control-device";
import {
  assertSerialQueueCandidate,
  serialCandidateAvailable,
  reservedQueueCommandRefusal,
} from "../../sessions/serial-queue-dispatch";
import { claudeSessionTitle, isClaudeCatalogRow } from "./claude-host-title";
import { queueReadFactsChanged } from "../../sessions/queue-read-world";
import { commitReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { resetQueuedDispatchAttempt } from "../../sessions/queue-dispatch-attempt";
import type { PersonalQueueScope } from "../../sessions/personal-queue-attempt-facts";
import { recordDshQueueEdit, type DshQueueMigrationAnchor } from "../../sessions/dsh-queue-origin";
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
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type ClaudePermissionMode,
} from "@agentkib/runtime-protocol";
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
} from "../../sessions/queue-personal-send";
import type {
  ClaudeObservedPermissionMode,
  ClaudeRunnerOptionsSnapshot,
} from "./claude-managed-runner";
import { UsageLimitResumeSpacing, type UsageLimit } from "../../usage-limit";
import { claudeQueuedReviewAllowed, pausedClaudeWorkerItems } from "./claude-worker-delegation";
import type { ClaudeReviewClaim } from "./claude-review-delegation";
import { traceClaudeAdmissionRefusal } from "./claude-control-trace";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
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
import { recoverGoalUsage } from "./claude-goal-usage";
import { continueClaudeAfterLimit } from "./claude-usage-limit-recovery";
import {
  acceptNativeHandoverModel,
  beginNativeHandoverModel,
  type NativeHandoverModelState,
} from "./claude-handover-model-state";
import type { ReturnedTerminalReport, StoreReturnedTerminalReports } from "./claude-bridge-reports";
import {
  claudeReportsForTerminal,
  hostReportIds,
  terminalReportReplay,
} from "./claude-terminal-handback";
import { z } from "zod";
import { claudeAuthPause } from "./claude-dispatch-auth";
import { claudeLoginContinuationId, isClaudeLoginContinuation } from "./claude-login-work";
import type { ClaudeLoginInterruptedTurn } from "./claude-login-hold";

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

export { claudeSessionTitle } from "./claude-host-title";

export type ClaudeSettings = {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  permissionMode?: ClaudePermissionMode;
};
export type ClaudeGoalReport = {
  stepId: string;
  reportId: string;
  outcome: "continue" | "complete" | "blocked";
  summary: string;
  evidence: string[];
  remainingWork: string[];
};
export type ClaudeHostGoal = {
  id: string;
  generation: string;
  objective: string;
  status: "active" | "paused" | "completed" | "blocked" | "budget-exhausted" | "cancelled";
  deviceId: string;
  tokenBudget: number | null;
  tokensUsed: number;
  reason: string | null;
  lastReport: ClaudeGoalReport | null;
  noProgressCount?: number;
  elapsedMs?: number;
  usageIncomplete?: boolean;
  missingUsageStepIds?: string[];
};
export type ClaudeHostWork = {
  id: string;
  requestId: string;
  deviceId: string;
  originDeviceId: string;
  originRequestId?: string;
  // Compatibility: Older Claude queues have no Worker review claim.
  /** Immutable host-forwarded origin, kept even when a queue edit changes originRequestId. */
  workerReview?: ClaudeReviewClaim;
  withdrawnBy?: "worker-removed" | "delegation-paused";
  // Legacy queue readers accept this optional field on version 1 records.
  editedByDeviceId?: string;
  outcomeUnconfirmed?: true;
  /**
   * `report`: what a lead's lanes did, delivered to the lead (`orchestration-service.ts`).
   * `continue`: AgentKib continuing the session after a usage limit reset (`usage-limit.ts`).
   */
  kind: "queue" | "goal" | "report" | "continue";
  goalGeneration?: string;
  goalId?: string;
  usageAccounted?: boolean;
  status: "pending" | "claimed" | "dispatched" | "succeeded" | "failed" | "cancelled" | "unknown";
  input: unknown;
  requiresAttachments: boolean;
  dshQueueMigration?: DshQueueMigrationAnchor;
  createdAt: string;
  requiresUpgradeResume?: true;
  dispatchedAt?: number;
  report: ClaudeGoalReport | null;
  usage: Record<string, unknown> | null;
  /** Delivery IDs in the order in which their text was appended to this report. */
  workerReportIds?: readonly string[];
  // Compatibility: Older managed work can merge independent reports.
  independentReport?: true;
};
type TerminalReportImport = {
  deviceId: string;
  length: number;
  fingerprint: string;
  mergedIds: readonly string[];
};
export type ClaudeHostState = {
  version: 1;
  bootId: string;
  revision: number;
  title: string | null;
  /** An AgentKib-only title, distinct from the title synced to Claude Code. */
  localTitle?: string;
  settings: ClaudeSettings;
  nativeHandoverModel?: NativeHandoverModelState;
  lastConfirmedOptions?: {
    options: Omit<ClaudeRunnerOptionsSnapshot, "settingsAcknowledged">;
    selection: ClaudeSettings;
    permissionMode: ClaudeObservedPermissionMode | null;
  };
  paused: boolean;
  reason: string | null;
  /** Only an explicit queue resume may release an inconclusive retirement. */
  queueResumeRequired?: true;
  /** Stop keeps user-queued input and goals paused while reports and automatic continues can run. */
  userScheduleStopped?: true;
  queueUpgradeChecked?: true;
  automaticWorkFailures?: { count: number; retryAt: number | null };
  goal: ClaudeHostGoal | null;
  work: ClaudeHostWork[];
  settledRequests: string[];
  /** Only replays the original merge result for the same report ID. Work rows determine ownership. */
  terminalReportImports?: Record<string, TerminalReportImport>;
  /** The usage limit the last turn met, until a turn succeeds or the person sends something. */
  usageLimit?: UsageLimit | null;
};

function pendingLoginContinuation(state: ClaudeHostState) {
  return state.work.find(
    (work) =>
      work.kind === "continue" && work.status === "pending" && isClaudeLoginContinuation(work.id),
  );
}
export function canSteerClaudeQueueItem(
  item: ClaudeHostWork,
): item is ClaudeHostWork & { input: string } {
  return (
    item.kind === "queue" &&
    item.status === "pending" &&
    !item.workerReview &&
    !item.requiresAttachments &&
    !item.requiresUpgradeResume &&
    typeof item.input === "string" &&
    !item.input.split("\n").some((line) => line.startsWith("User attached file "))
  );
}

const fresh = (bootId: string): ClaudeHostState => ({
  version: 1,
  bootId,
  revision: 0,
  title: null,
  settings: {},
  paused: false,
  reason: null,
  goal: null,
  work: [],
  settledRequests: [],
});
export const scheduleRequiresReconcile = (state: ClaudeHostState) =>
  state.work.some((item) => item.status === "unknown");

type ScheduleIdentity = { itemId: string; requestId: string; deviceId: string };
type QueueDispatchSettlement = (
  workId: string,
  status: "sent" | "not-dispatched" | "unknown",
  workerId?: string,
) => void;
type ScheduleDispatchState = "not-dispatched" | "dispatched" | "unknown";
function importTerminalReportBatches(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  reportDeviceId: string,
  reports: readonly ReturnedTerminalReport[],
): boolean {
  let imported = false;
  const imports = (state.terminalReportImports ??= Object.create(null));
  const owned = hostReportIds(state.work);
  for (const { id, text, mergedIds = [], independent } of reports) {
    const reportIds = [id, ...mergedIds];
    if (reportIds.every((reportId) => owned.has(reportId))) continue;
    const batchIds = new Set(reportIds);
    // An older host may have extended the terminal copy after a crash. Its batch
    // already contains any pending managed report fully covered by these IDs.
    state.work = state.work.filter(
      (work) =>
        work.kind !== "report" ||
        work.status !== "pending" ||
        !work.workerReportIds?.length ||
        work.workerReportIds.some((id) => !batchIds.has(id)),
    );
    const workId = state.work.some((work) => work.id === id) ? randomUUID() : id;
    enqueueLeadReport(
      state,
      database,
      sessionId,
      reportDeviceId,
      text,
      reportIds,
      workId,
      independent,
    );
    imported = true;
    for (const reportId of reportIds) owned.add(reportId);
    imports[id] = {
      deviceId: reportDeviceId,
      length: text.length,
      fingerprint: controlReceiptFingerprint(text),
      mergedIds: [...mergedIds],
    };
  }
  return imported;
}

export function assertClaudeHostRevision(
  request: Record<string, unknown>,
  workspaceId: string,
  live: Record<string, unknown>,
): void {
  const scope = request.expectedQueueAppendScope;
  const scopedAppend =
    request.operation === "queue-add" &&
    typeof scope === "string" &&
    /^[0-9a-f]{64}$/.test(scope) &&
    scope === live.queueAppendScope &&
    live.workspaceId === workspaceId &&
    live.executionMode === "claude-managed" &&
    (live.executionLocation === "agentkib" || live.executionLocation === null) &&
    live.ownershipReason === null;
  if (scope !== undefined && !scopedAppend) {
    traceClaudeAdmissionRefusal(request, "queue-scope-mismatch");
    throw new Error(REMOTE_ERROR_CODES.staleClaudeRevision);
  }
  const expected = request.expectedRevision;
  const current = live.revision;
  if (expected === current) return;
  // A scoped append targets the current session's queue independently of its live turn.
  if (
    scopedAppend &&
    typeof expected === "number" &&
    typeof current === "number" &&
    expected >= 0 &&
    expected < current
  )
    return;
  traceClaudeAdmissionRefusal(request, "exact-revision-mismatch");
  throw new Error(REMOTE_ERROR_CODES.staleClaudeRevision);
}

/** Claude orchestration never enters managed_sessions: that catalog belongs to Codex. */
export class ClaudeHostStateStore {
  #resumeSpacing = new UsageLimitResumeSpacing();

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
    } = {},
  ) {}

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
  ): T {
    const database = openManagedLedger(this.dataDir, true)!;
    const changedLeads = new Set<string>();
    let scheduleChanged = false;
    let result: T;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      beginManagedLedgerWrite(database);
      const row = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(sessionId) as { record: string } | undefined;
      const state: ClaudeHostState = row ? JSON.parse(row.record) : fresh(this.bootId);
      if (
        state.version !== 1 ||
        !Array.isArray(state.work) ||
        !Number.isSafeInteger(state.revision)
      )
        throw new Error("invalid-Claude-host-state");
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
      const previousPause = state.paused ? state.reason : null;
      const hadWork = turnMayHitLimit && state.paused && state.work.some(active);
      result = fn(state, database, (workId, status, workerId = sessionId) => {
        const change = settleWorkerDispatchQueueItem(database, workerId, workId, {
          status,
          ...(status === "unknown" && { reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }),
        });
        if (change) changedLeads.add(change.lead_id);
      });
      // A new pause can precede the turn's quota result. Removing the final scheduled
      // item retires the queue pause, unless a quota continuation already needs it.
      normalizeClaudeScheduleStop(
        state,
        this.scheduling.requireQueueConfirmation,
        (state.paused && state.reason !== previousPause) || (turnMayHitLimit && !hadWork),
      );
      if (!writeState || writeState(result)) {
        const record = JSON.stringify(state);
        if (record !== row?.record)
          database
            .prepare(
              "INSERT INTO claude_host_states(session_id,record) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record",
            )
            .run(sessionId, record);
        scheduleChanged =
          !!before && record !== row?.record && changedClaudeSchedule(before, state);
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
    } catch {
      // A notification cannot change committed work. The scheduler also scans without it.
    }
  }

  read(sessionId: string, observeOnly = false): ClaudeHostState {
    if (observeOnly) return this.peek(sessionId) ?? fresh(this.bootId);
    return this.#transaction(sessionId, (state, database, settle) => {
      if (!this.scheduling.fenceSerialAcp)
        normalizeSchedulePause(database, sessionId, state, (workId) => settle(workId, "sent"));
      return structuredClone(state);
    });
  }

  /** A deleted session's queue, goal and settings go with it. */
  forget(sessionId: string): void {
    const database = openManagedLedger(this.dataDir);
    if (!database) return;
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      beginManagedLedgerWrite(database);
      database.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(sessionId);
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

  update<T>(sessionId: string, mutate: (state: ClaudeHostState, database: DatabaseSync) => T): T {
    return this.#transaction(sessionId, (state, database) => {
      const result = mutate(state, database);
      state.revision++;
      return result;
    });
  }

  tryQueuePersonalSend(
    key: string,
    admission: PersonalSendAdmission,
    readInput: () => { input: unknown; requiresAttachments: boolean },
    policy: PersonalSendQueuePolicy,
  ) {
    return this.#transaction(
      key,
      (state, database) => enqueuePersonalSend(database, state, admission, readInput, policy),
      (result) => result?.appended === true,
    );
  }

  /** Host-only mutations and their device-bound receipts commit together. */
  command(
    sessionId: string,
    value: Record<string, unknown>,
    workspaceId: string,
    mutate: (state: ClaudeHostState, database: DatabaseSync) => Record<string, unknown>,
    resolveDispatched = false,
    receipt?: {
      sessionId: string;
      executionMode: string;
      runtimeBootId?: string;
      expectedRevision?: number;
      projectAgentLeadCreatedAt?: string | null;
      projectAgentReportRouting?: QueuedReportRouting;
      queuedWithdrawal?: import("../../sessions/personal-queue-attempt-facts").QueuedWithdrawalProof;
    },
  ): Record<string, unknown> {
    const requestId = value.requestId;
    if (typeof requestId !== "string" || !validClaudeDeviceId(value.deviceId))
      throw new Error("invalid-managed-control");
    const fingerprint = controlReceiptFingerprint(claudeCommandFingerprintInput(value));
    const receiptSessionId = receipt?.sessionId ?? sessionId;
    const runtimeBootId = receipt?.runtimeBootId ?? this.bootId;
    const apply = (
      state: ClaudeHostState,
      database: DatabaseSync,
      settle: QueueDispatchSettlement,
    ) => {
      const previous = replayControlReceiptInTransaction(
        database,
        requestId,
        fingerprint,
        resolveDispatched,
      );
      if (previous !== undefined) return previous;
      const reserved = reservedQueueCommandRefusal(
        database,
        requestId,
        receiptSessionId,
        runtimeBootId,
      );
      if (reserved) return reserved;
      const deleting =
        value.operation === "queue-delete"
          ? state.work.find(
              (item) =>
                item.kind === "queue" &&
                item.id === value.queuedSubmissionId &&
                item.status === "pending",
            )
          : undefined;
      const payload = mutate(state, database);
      if (payload.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched) state.revision++;
      const result = {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId,
        sessionId: receiptSessionId,
        runtimeBootId,
        ...(typeof value.publicInputHash === "string"
          ? { publicInputHash: value.publicInputHash }
          : {}),
        ...payload,
      };
      if (
        result.accepted &&
        result.controlOutcome === "accepted" &&
        deleting &&
        (deleting.status === "cancelled" || !state.work.includes(deleting))
      )
        settle(deleting.id, "not-dispatched", receiptSessionId);
      finishControlReceiptInTransaction(database, {
        requestId,
        sessionId: receiptSessionId,
        fingerprint,
        result,
        deviceId: value.deviceId as string,
        evidence: {
          operation: value.operation,
          workspaceId,
          executionMode: receipt?.executionMode ?? "claude-managed",
          runtimeBootId,
          ...(receipt?.expectedRevision !== undefined && {
            expectedRevision: receipt.expectedRevision,
          }),
          ...recordDshQueueEdit(state.work, value, fingerprint, result, receipt?.executionMode),
          ...(receipt?.queuedWithdrawal && { queuedWithdrawal: receipt.queuedWithdrawal }),
          ...(receipt?.projectAgentLeadCreatedAt !== undefined && {
            projectAgentLeadCreatedAt: receipt.projectAgentLeadCreatedAt,
            projectAgentReportRouting: receipt.projectAgentReportRouting,
          }),
          ...(typeof value.publicInputHash === "string"
            ? { publicInputHash: value.publicInputHash }
            : {}),
          ...(typeof value.historyInputHash === "string"
            ? { historyInputHash: value.historyInputHash }
            : {}),
        },
      });
      return result;
    };
    // A pre-dispatch refusal commits only the device-bound receipt.
    const result = this.#transaction(
      sessionId,
      apply,
      (result) => result.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched,
    );
    if (value.operation === "queue-steer") notifyManagedCommandResolution(this.dataDir, requestId);
    return result;
  }

  next(sessionId: string, scope?: PersonalQueueScope): ClaudeHostWork | null {
    return this.#transaction(sessionId, (state, database, settle) => {
      if (!this.scheduling.fenceSerialAcp)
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
        ? this.#firstQueue(database, sessionId, state)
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
    return this.update(sessionId, (state, database) => {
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

  #firstQueue(database: DatabaseSync, sessionId: string, state: ClaudeHostState) {
    return firstQueueBeforeAutomaticWork(
      database,
      sessionId,
      state,
      this.scheduling.userDelegationPaused,
      this.scheduling.workerSessionId?.(sessionId),
    );
  }

  claim(sessionId: string, itemId: string, deviceId: string, scope?: PersonalQueueScope) {
    return this.update(sessionId, (state, database) => {
      if (state.work.some(unsettledWork)) throw new Error("schedule-paused");
      const item = state.work.find((work) => work.id === itemId);
      if (!item || item.status !== "pending" || item.deviceId !== deviceId)
        throw new Error("stale-schedule-item");
      if (
        item.requiresUpgradeResume ||
        (!item.independentReport && this.#automaticWorkPaused(sessionId, item.kind)) ||
        claudeScheduleBlocksWork(state, item.kind) ||
        this.isWorkerItemHeld(database, sessionId, item)
      )
        throw new Error("schedule-paused");
      if (
        item.kind === "goal" &&
        (state.goal?.status !== "active" || state.goal.generation !== item.goalGeneration)
      )
        throw new Error("stale-goal-generation");
      if (item.kind === "goal" && state.goal?.tokenBudget !== null && state.goal?.usageIncomplete)
        throw new Error("usage-unavailable");
      const recovery = pendingLoginContinuation(state);
      const first = recovery ?? this.#firstQueue(database, sessionId, state);
      if (
        (recovery && claudeUserScheduleStopped(state)) ||
        (first && first.id !== item.id && (recovery || !claudeScheduleBlocksWork(state, "queue")))
      )
        throw new Error("stale-queue-order");
      assertSerialQueueCandidate(database, state, item, scope);
      item.status = "claimed";
      return structuredClone(item);
    });
  }

  dispatched(
    sessionId: string,
    itemId: string,
    authorize?: (database: DatabaseSync, item: ClaudeHostWork, state: ClaudeHostState) => void,
  ): number {
    return this.update(sessionId, (state, database) => {
      const item = state.work.find((work) => work.id === itemId);
      if (item?.withdrawnBy) throw new ClaudeUndispatchedError(item.withdrawnBy);
      const workerId = this.scheduling.workerSessionId?.(sessionId) ?? sessionId;
      if (item && !claudeQueuedReviewAllowed(database, workerId, item))
        throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
      const held = item?.status === "claimed" && this.isWorkerItemHeld(database, sessionId, item);
      if (held && this.scheduling.workerSessionId)
        throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
      if (
        !item ||
        item.status !== "claimed" ||
        item.requiresUpgradeResume ||
        (item.kind === "continue" &&
          isClaudeLoginContinuation(item.id) &&
          claudeUserScheduleStopped(state)) ||
        (!item.independentReport && this.#automaticWorkPaused(sessionId, item.kind)) ||
        claudeScheduleBlocksWork(state, item.kind) ||
        held
      )
        throw new Error("schedule-paused");
      if (item.kind === "goal" && state.goal?.tokenBudget !== null && state.goal?.usageIncomplete)
        throw new Error("usage-unavailable");
      authorize?.(database, item, state);
      item.status = "dispatched";
      item.dispatchedAt = Date.now();
      return item.dispatchedAt;
    });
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
    this.update(sessionId, (state) => {
      const item = state.work.find((work) => work.id === itemId);
      if (item?.status === "claimed") item.status = "pending";
    });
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

  pauseAfterScheduleRefusal(
    sessionId: string,
    identity: ScheduleIdentity,
    reason: string,
  ): boolean {
    return this.#transaction(
      sessionId,
      (state) => {
        // An earlier hold (authentication, quota, a receipt or the user's pause) wins.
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
    );
  }

  pause(sessionId: string, reason: string): void {
    this.update(sessionId, (state) => {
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
    });
  }

  /** Lift only the login pause. The coordinator already matched this recovery generation. */
  resumeAfterLogin(sessionId: string, interrupted?: ClaudeLoginInterruptedTurn): void {
    this.#transaction(sessionId, (state) => {
      if (state.reason === claudeAuthPause) {
        clearClaudeSchedulePause(state);
        resumeClaudeScheduleQueue(state, false);
      }
      // A quota, explicit pause or unresolved write still takes priority over this continuation.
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
    this.update(sessionId, stopClaudeUserSchedule);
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
    } catch {
      // The scheduler rechecks independently of the accepted send.
    }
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
        if (prepared)
          settlePreparedScheduleReceipt(database, sessionId, identity.requestId, this.bootId);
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

  retireUnconfirmedScheduleAttempt(sessionId: string, requestId: string): boolean {
    return this.#transaction(
      sessionId,
      (state, _database, settle) => {
        const work = state.work.find(
          (item) => item.requestId === requestId && item.status === "unknown",
        );
        if (!work) return false;
        retireScheduleWork(state, work, false);
        if (work.kind === "queue")
          settle(work.id, "unknown", this.scheduling.workerSessionId?.(sessionId));
        state.revision++;
        return true;
      },
      (retired) => retired,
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

  complete(
    sessionId: string,
    requestId: string,
    result: ClaudeHostWorkCompletion,
    queueWorkerId?: string,
    authorize?: (state: ClaudeHostState, database: DatabaseSync) => boolean,
  ): boolean {
    return this.#transaction(
      sessionId,
      (state, database, settle) => {
        if (authorize?.(state, database) === false) return false;
        const work = dispatchedQueueItem(state, requestId, queueWorkerId, result);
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
    );
  }
}
