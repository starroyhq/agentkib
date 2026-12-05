import { randomUUID } from "node:crypto";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type ClaudePermissionMode,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import {
  dispatchManagedCommandInTransaction,
  beginManagedLedgerWrite,
  openManagedLedger,
  prepareManagedCommandInTransaction,
  withManagedLedgerReader,
} from "../../managed-ledger";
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
  type PersonalSendAdmission,
} from "../../sessions/queue-personal-send";
import type {
  ClaudeObservedPermissionMode,
  ClaudeRunnerOptionsSnapshot,
} from "./claude-managed-runner";
import {
  holdUsageLimit,
  UsageLimitResumeSpacing,
  type UsageLimit,
  type UsageLimitHit,
} from "../../usage-limit";
import { bindWorkerReportMessageInTransaction } from "../../worker-report-ledger";
import { claudeQueuedReviewAllowed, pausedClaudeWorkerItems } from "./claude-worker-delegation";
import type { ClaudeReviewClaim } from "./claude-review-delegation";
import { traceClaudeAdmissionRefusal } from "./claude-control-trace";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import {
  active,
  activeWorkStatuses,
  canRecoverClaudeSchedulePause,
  changedClaudeSchedule,
  checkClaudeQueueUpgrade,
  claudeScheduleBlocksWork,
  claudeSchedulePauseNeedsOwnership,
  claudeScheduleQuitPaused,
  claudeScheduleSignature,
  clearClaudeSchedulePause,
  clearObservedClaudeSchedulePause,
  noteClaudeAutomaticWorkCompletion,
  normalizeClaudeScheduleStop,
  normalizeSchedulePause,
  recoverClaudeScheduleBoot,
  resetScheduleWork,
  retireLegacyArchive,
  retireScheduleWork,
  scheduleRecheckReasons,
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
import { recoverGoalUsage } from "./claude-goal-usage";
import { continueClaudeAfterLimit } from "./claude-usage-limit-recovery";
import { claudeTurnTokens } from "./claude-context-usage";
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

/** Evidence owned by the managed route, read without creating or settling a receipt. */
export function readManagedClaudeReportReplay(
  dataDir: string,
  sessionId: string,
  reportId?: string,
): boolean | undefined {
  if (!reportId) return;
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (database.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_commands'").get()) {
        const row = database
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(reportId) as
          | {
              session_id: string;
              phase: string;
              evidence?: string | null;
              result: string | null;
            }
          | undefined;
        if (row?.session_id === sessionId && row.phase === "resolved") {
          const evidence = receiptObject(row.evidence ?? null);
          const result = receiptObject(row.result);
          if (
            evidence?.operation === "orchestration-report" &&
            evidence.executionMode === "claude-managed" &&
            result?.accepted === true &&
            result.controlOutcome === "accepted"
          )
            return result.merged === true;
        }
      }
      const state = peekClaudeHostState(database, sessionId);
      return state ? terminalReportReplay(state, reportId) : undefined;
    }) ?? undefined
  );
}

function peekClaudeHostState(database: DatabaseSync, sessionId: string): ClaudeHostState | null {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
    return null;
  const row = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(sessionId) as { record: string } | undefined;
  if (!row) return null;
  return JSON.parse(row.record) as ClaudeHostState;
}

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

export function claudeSessionTitle(name: unknown): string {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    Buffer.byteLength(name) > 512 ||
    [...name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    throw new Error("invalid-session-name");
  return name;
}

function isClaudeCatalogRow(row: unknown): row is Record<string, unknown> & { id: string } {
  return (
    !!row &&
    typeof row === "object" &&
    "id" in row &&
    typeof row.id === "string" &&
    "agent" in row &&
    row.agent === "claude-code"
  );
}

export const validClaudeDeviceId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_:-]{1,256}$/.test(value);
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
  dshQueueMigration?: { requestId: string; cursor: number | null };
  createdAt: string;
  requiresUpgradeResume?: true;
  dispatchedAt?: number;
  report: ClaudeGoalReport | null;
  usage: Record<string, unknown> | null;
  /** Delivery IDs in the order in which their text was appended to this report. */
  workerReportIds?: readonly string[];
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
type ScheduleDispatchState = "not-dispatched" | "dispatched" | "unknown";
function enqueueLeadReport(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  deviceId: string,
  text: string,
  reportIds: readonly string[],
  sourceId?: string,
) {
  // Appending to an earlier batch would let this report overtake the tail.
  const waiting = state.work.filter((work) => work.kind === "report" && active(work)).at(-1);
  if (
    waiting?.status === "pending" &&
    waiting.deviceId === deviceId &&
    Boolean(waiting.workerReportIds?.length) === Boolean(reportIds.length) &&
    typeof waiting.input === "string" &&
    waiting.input.length + 2 + text.length < 32_000 &&
    !hasPersonalQueuedSend(database, sessionId, state.work.slice(state.work.indexOf(waiting) + 1))
  ) {
    const input = `${waiting.input}\n\n${text}`;
    waiting.input = input;
    if (waiting.workerReportIds?.length && reportIds.length) {
      waiting.workerReportIds = [...waiting.workerReportIds, ...reportIds];
      bindWorkerReportMessageInTransaction(
        database,
        sessionId,
        { type: "native-message", id: waiting.requestId },
        waiting.workerReportIds,
        input,
      );
    }
    return true;
  }
  const requestId = randomUUID();
  state.work.push({
    id: sourceId ?? randomUUID(),
    requestId,
    deviceId,
    originDeviceId: deviceId,
    kind: "report",
    status: "pending",
    input: text,
    requiresAttachments: false,
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
    ...(reportIds.length ? { workerReportIds: [...reportIds] } : {}),
  });
  bindWorkerReportMessageInTransaction(
    database,
    sessionId,
    { type: "native-message", id: requestId },
    reportIds,
    text,
  );
  return false;
}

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
  for (const { id, text, mergedIds = [] } of reports) {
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
    enqueueLeadReport(state, database, sessionId, reportDeviceId, text, reportIds, workId);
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

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
};
export function claudeCommandFingerprintInput(value: Record<string, unknown>): string {
  const copy = { ...value };
  delete copy.runtimeBootId;
  return stable(copy);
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
      turnMayHitLimit?: (sessionId: string) => boolean;
      quitContinuationPending?: (sessionId: string) => boolean;
      userDelegationPaused?: (sessionId: string) => boolean;
      scheduleChanged?: (sessionId: string) => void;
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
    fn: (state: ClaudeHostState, database: DatabaseSync) => T,
    writeState?: (result: T) => boolean,
    completingTurn = false,
  ): T {
    const database = openManagedLedger(this.dataDir, true)!;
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
      );
      state.settledRequests ??= [];
      recoverGoalUsage(state);
      const previousPause = state.paused ? state.reason : null;
      const hadWork = turnMayHitLimit && state.paused && state.work.some(active);
      result = fn(state, database);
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
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        /* Preserve the operation failure. */
      }
      throw error;
    } finally {
      database.close();
    }
    if (scheduleChanged) {
      try {
        this.scheduling.scheduleChanged!(sessionId);
      } catch {
        // The commit has succeeded. The scheduler also scans without notifications.
      }
    }
    return result;
  }

  read(sessionId: string, observeOnly = false): ClaudeHostState {
    if (observeOnly) return this.peek(sessionId) ?? fresh(this.bootId);
    return this.#transaction(sessionId, (state, database) => {
      normalizeSchedulePause(database, sessionId, state);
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
      database.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(sessionId);
    } finally {
      database.close();
    }
  }

  /** Catalog readers must not take over another process's recovery generation. */
  peek(sessionId: string): ClaudeHostState | null {
    return withManagedLedgerReader(this.dataDir, (database) => {
      const state = peekClaudeHostState(database, sessionId);
      if (state) {
        retireLegacyArchive(state);
        normalizeClaudeScheduleStop(
          state,
          this.scheduling.requireQueueConfirmation,
          this.scheduling.turnMayHitLimit?.(sessionId),
        );
      }
      return state;
    });
  }

  observeTaskStart(sessionId: string, requestId: string, notify?: TaskStartObserver): void {
    observeScheduledStart(this, sessionId, requestId, notify);
  }

  /** A read-only shortlist. The session owner still validates the row and its live state. */
  scheduleCandidateIds(): string[] {
    return (
      withManagedLedgerReader(this.dataDir, (database) => {
        if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
          return [];
        const limit = 20_000;
        // Serial providers share the table with colon-delimited keys, which cannot name a
        // managed Claude record. Malformed JSON must not suppress unrelated work.
        const rows = database
          .prepare(`
            SELECT session_id
            FROM claude_host_states
            WHERE instr(session_id, ':') = 0
              AND CASE WHEN json_valid(record) THEN
                json_extract(record, '$.version') = 1 AND (
                  json_extract(record, '$.goal.status') = 'active'
                  OR (json_extract(record, '$.paused') = 1 AND (
                    json_extract(record, '$.reason') IN (${[...scheduleRecheckReasons].map(() => "?").join(",")})
                    OR (json_extract(record, '$.reason') = 'usage-limit'
                      AND json_type(record, '$.usageLimit.continueAt') IN ('integer', 'real')
                      AND json_type(record, '$.usageLimit.manual') = 'null')
                  ))
                  OR EXISTS (
                    SELECT 1 FROM json_each(record, '$.work') AS item
                    WHERE CASE WHEN item.type = 'object'
                      THEN json_extract(item.value, '$.status') IN (${activeWorkStatuses.map(() => "?").join(",")})
                    END
                  )
                )
              END
            ORDER BY session_id
            LIMIT ?
          `)
          .all(...scheduleRecheckReasons, ...activeWorkStatuses, limit + 1);
        if (rows.length > limit) throw new Error("Claude managed schedule exceeds limit");
        return rows.flatMap(({ session_id }) =>
          typeof session_id === "string" ? [session_id] : [],
        );
      }) ?? []
    );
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
  ) {
    return this.#transaction(
      key,
      (state, database) =>
        enqueuePersonalSend(database, state, admission, readInput, () =>
          this.#automaticWorkPaused(key, "report"),
        ),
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
    receipt?: { sessionId: string; executionMode: string; runtimeBootId?: string },
  ): Record<string, unknown> {
    const requestId = value.requestId;
    if (typeof requestId !== "string" || !validClaudeDeviceId(value.deviceId))
      throw new Error("invalid-managed-control");
    const fingerprint = controlReceiptFingerprint(claudeCommandFingerprintInput(value));
    const receiptSessionId = receipt?.sessionId ?? sessionId;
    const runtimeBootId = receipt?.runtimeBootId ?? this.bootId;
    const apply = (state: ClaudeHostState, database: DatabaseSync) => {
      const previous = replayControlReceiptInTransaction(
        database,
        requestId,
        fingerprint,
        resolveDispatched,
      );
      if (previous !== undefined) return previous;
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
    return this.#transaction(
      sessionId,
      apply,
      (result) => result.controlOutcome !== REMOTE_CONTROL_OUTCOMES.notDispatched,
    );
  }

  next(sessionId: string): ClaudeHostWork | null {
    return this.#transaction(sessionId, (state, database) => {
      normalizeSchedulePause(database, sessionId, state);
      if (state.work.some(unsettledWork)) return null;
      const now = Date.now();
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
      if (queued) return structuredClone(queued);
      let item = pending("report") ?? pending("continue");
      const goal =
        state.goal?.status === "active" && !claudeScheduleBlocksWork(state, "goal", now)
          ? state.goal
          : null;
      if ((!item && !goal) || this.#automaticWorkPaused(sessionId, item?.kind ?? "goal"))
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

  /**
   * Queues a report for a lead, sent as its own turn once the lead is idle, on behalf of the
   * device that made it a lead. Reports not yet picked up are sent as one message.
   */
  addReport(sessionId: string, deviceId: string, text: string, reportId?: string): boolean {
    if (!validClaudeDeviceId(deviceId) || !text.trim()) throw new Error("invalid-report");
    const fingerprint = reportId
      ? controlReceiptFingerprint(
          JSON.stringify(["orchestration-report", sessionId, deviceId, text]),
        )
      : undefined;
    return this.#transaction(sessionId, (state, database) => {
      if (reportId && fingerprint) {
        const imported = terminalReportReplay(state, reportId, deviceId);
        if (imported !== undefined) return imported;
        const previous = replayControlReceiptInTransaction(database, reportId, fingerprint, false);
        if (previous) return previous.merged === true;
      }
      state.revision++;
      const merged = enqueueLeadReport(
        state,
        database,
        sessionId,
        deviceId,
        text,
        reportId ? [reportId] : [],
      );
      if (reportId && fingerprint)
        finishControlReceiptInTransaction(database, {
          requestId: reportId,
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

  #firstQueue(database: DatabaseSync, sessionId: string, state: ClaudeHostState) {
    return firstQueueBeforeAutomaticWork(database, sessionId, state, () =>
      this.#automaticWorkPaused(sessionId, "report"),
    );
  }

  claim(sessionId: string, itemId: string, deviceId: string): ClaudeHostWork {
    return this.update(sessionId, (state, database) => {
      if (state.work.some(unsettledWork)) throw new Error("schedule-paused");
      const item = state.work.find((work) => work.id === itemId);
      if (!item || item.status !== "pending" || item.deviceId !== deviceId)
        throw new Error("stale-schedule-item");
      if (
        item.requiresUpgradeResume ||
        this.#automaticWorkPaused(sessionId, item.kind) ||
        claudeScheduleBlocksWork(state, item.kind) ||
        pausedClaudeWorkerItems(database, sessionId, [item]).has(item.id)
      )
        throw new Error("schedule-paused");
      if (
        item.kind === "goal" &&
        (state.goal?.status !== "active" || state.goal.generation !== item.goalGeneration)
      )
        throw new Error("stale-goal-generation");
      if (item.kind === "goal" && state.goal?.tokenBudget !== null && state.goal?.usageIncomplete)
        throw new Error("usage-unavailable");
      const firstQueue = this.#firstQueue(database, sessionId, state);
      if (firstQueue && firstQueue.id !== item.id && !claudeScheduleBlocksWork(state, "queue"))
        throw new Error("stale-queue-order");
      item.status = "claimed";
      return structuredClone(item);
    });
  }

  dispatched(sessionId: string, itemId: string): void {
    this.update(sessionId, (state, database) => {
      const item = state.work.find((work) => work.id === itemId);
      if (item?.withdrawnBy) throw new ClaudeUndispatchedError(item.withdrawnBy);
      if (item && !claudeQueuedReviewAllowed(database, sessionId, item))
        throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.delegationPaused);
      if (
        !item ||
        item.status !== "claimed" ||
        item.requiresUpgradeResume ||
        this.#automaticWorkPaused(sessionId, item.kind) ||
        claudeScheduleBlocksWork(state, item.kind) ||
        pausedClaudeWorkerItems(database, sessionId, [item]).has(item.id)
      )
        throw new Error("schedule-paused");
      if (item.kind === "goal" && state.goal?.tokenBudget !== null && state.goal?.usageIncomplete)
        throw new Error("usage-unavailable");
      item.status = "dispatched";
      item.dispatchedAt = Date.now();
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
      // As soon as the native write may take effect, the scheduled copy must never run.
      // The steer receipt alone tracks the native outcome, including an interrupted write.
      item.status = "cancelled";
      item.input = "";
      if (item.originRequestId) state.settledRequests.push(item.originRequestId);
      state.revision++;
    });
  }

  releaseClaim(sessionId: string, itemId: string): void {
    this.update(sessionId, (state) => {
      const item = state.work.find((work) => work.id === itemId);
      if (item?.status === "claimed") item.status = "pending";
    });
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
    return this.#transaction(sessionId, (state, database) => {
      const quitFinished = this.scheduling.quitContinuationPending?.(sessionId) === false;
      if (!claudeSchedulePauseNeedsOwnership(state, quitFinished)) return false;
      normalizeSchedulePause(database, sessionId, state);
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
    return this.#transaction(sessionId, (state, database) => {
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
          resetScheduleWork(database, sessionId, work, !!row);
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
    this.#transaction(sessionId, (state, database) => {
      for (const work of state.work) {
        if (work.status !== "unknown") continue;
        const row = scheduleReceipt(database, work.requestId);
        if (row && row.phase !== "resolved") continue;
        if (row && !matchesScheduleReceipt(row, sessionId, work.deviceId)) continue;
        const result = receiptObject(row?.result ?? null);
        if (row && !result) continue;
        if (result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
          resetScheduleWork(database, sessionId, work, true);
        else {
          const delivered =
            receiptProvesScheduleDelivery(result) ||
            completedRequestIds.includes(work.requestId) ||
            deliveredRequestIds?.has(work.requestId) === true;
          if (!delivered && holdUnproven) continue;
          retireScheduleWork(state, work, delivered);
        }
        state.revision++;
      }
      normalizeSchedulePause(database, sessionId, state);
    });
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
    return this.#transaction(sessionId, (state) =>
      continueClaudeAfterLimit(state, this.dataDir, this.#resumeSpacing, text, now, accountKey),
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
      if (item.report && stable(item.report) !== stable(report))
        throw new Error("goal-report-conflict");
      item.report = structuredClone(report);
    });
  }

  complete(
    sessionId: string,
    requestId: string,
    result: {
      success: boolean;
      usage: Record<string, unknown> | null;
      cancelled?: boolean;
      unknown?: boolean;
      /** The turn met the account's usage limit; `deviceId` sent it. */
      usageLimit?: UsageLimitHit | null;
      deviceId?: string | null;
      accountKey?: string | null;
      /** Whether to continue after the reset, as chosen for this computer. */
      autoContinue?: boolean;
    },
  ): void {
    const completeTurn = (state: ClaudeHostState) => {
      const item = state.work.find((work) => work.requestId === requestId);
      const closing =
        item?.status === "dispatched" || (item?.status === "unknown" && !result.unknown);
      // A duplicate scheduled completion must not replay its hold or automatic failure.
      const limited =
        (!item || closing) && !result.unknown && !result.success && !!result.usageLimit;
      if (limited) {
        state.usageLimit = holdUsageLimit("claude-code", result.usageLimit!, {
          deviceId: item?.deviceId ?? result.deviceId ?? state.usageLimit?.deviceId ?? "",
          bootId: state.bootId,
          accountKey: result.accountKey,
          // Work AgentKib sent by itself (a continue, a report, a goal step) counts toward the
          // three in a row; the person's own message starts again from zero.
          previous: item && item.kind !== "queue" ? state.usageLimit : null,
          autoContinue: result.autoContinue,
        });
        // Nothing queued goes out into the limit; the scheduler resumes at the continue time.
        setClaudeSchedulePause(state, "usage-limit");
        if (state.goal?.status === "active") {
          state.goal.status = "paused";
          state.goal.reason = "usage-limit";
        }
        state.revision++;
      } else if ((!item || closing) && result.success && state.usageLimit) {
        state.usageLimit = null;
        state.revision++;
      }
      if (!item) return;
      const goal = state.goal;
      const belongsToGoal =
        item.kind === "goal" &&
        goal &&
        (item.goalId === goal.id ||
          item.goalGeneration === goal.generation ||
          goal.missingUsageStepIds?.includes(item.id));
      const used = result.unknown ? null : claudeTurnTokens(result.usage);
      const accountUsage = () => {
        if (!belongsToGoal || !goal || item.usageAccounted) return;
        goal.missingUsageStepIds ??= [];
        if (used === null) {
          if (!goal.missingUsageStepIds.includes(item.id)) goal.missingUsageStepIds.push(item.id);
          goal.usageIncomplete = true;
        } else {
          const trackedGap = goal.missingUsageStepIds.includes(item.id);
          goal.tokensUsed += used;
          item.usageAccounted = true;
          goal.missingUsageStepIds = goal.missingUsageStepIds.filter(
            (stepId) => stepId !== item.id,
          );
          if (trackedGap) goal.usageIncomplete = goal.missingUsageStepIds.length > 0;
        }
      };
      if (!closing) {
        // A later native usage record may repair accounting; never replay the turn or its outcome.
        if (
          !belongsToGoal ||
          used === null ||
          item.usageAccounted ||
          !goal?.missingUsageStepIds?.includes(item.id)
        )
          return;
        item.usage = result.usage;
        accountUsage();
        if (!goal.usageIncomplete && goal.reason === "usage-unavailable")
          goal.reason = "usage-reconciled-requires-resume";
        state.revision++;
        return;
      }
      item.status = result.unknown
        ? "unknown"
        : result.cancelled
          ? "cancelled"
          : result.success
            ? "succeeded"
            : "failed";
      item.usage = result.usage;
      if (!result.unknown) item.input = "";
      if (
        !result.unknown &&
        item.originRequestId &&
        !state.settledRequests.includes(item.originRequestId)
      )
        state.settledRequests.push(item.originRequestId);
      state.revision++;
      if (
        this.scheduling.requireQueueConfirmation &&
        !limited &&
        (result.unknown || !result.success)
      ) {
        state.paused = true;
        state.reason = result.unknown
          ? "control-outcome-unconfirmed"
          : result.cancelled
            ? "cancelled"
            : "turn-failed";
      } else if (!result.unknown && !limited && !result.cancelled) {
        noteClaudeAutomaticWorkCompletion(state, item.kind, result.success);
      }
      if (!belongsToGoal || !goal) return;
      accountUsage();
      if (!result.unknown && item.dispatchedAt !== undefined)
        goal.elapsedMs = (goal.elapsedMs ?? 0) + Math.max(0, Date.now() - item.dispatchedAt);
      if (goal.status !== "active" && !result.unknown && result.success) {
        if (item.report) goal.lastReport = item.report;
        return;
      }
      if (result.unknown || !result.success) {
        goal.status = "paused";
        goal.reason = limited
          ? "usage-limit"
          : result.unknown
            ? "control-outcome-unconfirmed"
            : result.cancelled
              ? "cancelled"
              : "turn-failed";
      } else if (goal.tokenBudget !== null && goal.usageIncomplete) {
        goal.status = "paused";
        goal.reason = "usage-unavailable";
      } else if (!item.report) {
        goal.noProgressCount = (goal.noProgressCount ?? 0) + 1;
        goal.status = goal.noProgressCount >= 3 ? "blocked" : "paused";
        goal.reason = goal.noProgressCount >= 3 ? "no-progress" : "report-required";
      } else {
        const progressed =
          item.report.outcome === "complete" ||
          item.report.evidence.some((evidence) => !goal.lastReport?.evidence.includes(evidence));
        goal.noProgressCount = progressed ? 0 : (goal.noProgressCount ?? 0) + 1;
        goal.lastReport = item.report;
        goal.status =
          item.report.outcome === "complete"
            ? "completed"
            : item.report.outcome === "blocked" || goal.noProgressCount >= 3
              ? "blocked"
              : claudeScheduleBlocksWork(state, "goal")
                ? "paused"
                : "active";
        goal.reason =
          item.report.outcome === "blocked"
            ? item.report.summary
            : goal.noProgressCount >= 3
              ? "no-progress"
              : null;
      }
      if (
        goal.status === "active" &&
        goal.tokenBudget !== null &&
        goal.tokensUsed >= goal.tokenBudget
      ) {
        goal.status = "budget-exhausted";
        goal.reason = "token-budget-exhausted";
      }
      // Bound retained terminal work without dropping unresolved execution evidence.
      if (state.work.length > 200)
        state.work = state.work
          .filter((work) => active(work) || goal.missingUsageStepIds?.includes(work.id))
          .concat(
            state.work
              .filter((work) => !active(work) && !goal.missingUsageStepIds?.includes(work.id))
              .slice(-100),
          );
    };
    this.#transaction(sessionId, completeTurn, undefined, true);
  }
}
