import {
  compactLeadReportDraft,
  deferLeadReport,
  pruneUnattemptedReports,
} from "./orchestration/lead-report-drafts";
import type { ProtectedReportWrite } from "./orchestration/lead-resume-guard";
import { LEAD_DEFAULTS, leadResumePolicy, type LeadScope } from "./orchestration/lead-scope";
export {
  LEAD_APPROVALS,
  LEAD_DEFAULTS,
  defaultLeadScope,
  effectiveLeadScope,
  requireLeadWorkspaces,
  leadScope,
  type LeadApproval,
  type LeadScope,
} from "./orchestration/lead-scope";
import type { LeadReportFields } from "./orchestration/lead-report-record";
import {
  commitLeadReportEffect,
  mutateLeadReport,
  openLeadReportDraft,
  returnedReportDeliveries,
  prepareDepartedReportRemoval,
  saveLeadWithReportCommit,
  type ReportDraftEvidence,
} from "./orchestration/lead-report-commit";
import { registerManagedRecordGuard } from "./managed/transition-write-sink";
import type { EffectSourceCheck } from "./managed/effect-permission";
import { stageEffectPermission } from "./managed/managed-write-epoch";
import {
  LEAD_REPORT_SUBMIT_SCHEMA,
  writeLeadReportSubmitGate,
} from "./orchestration/lead-report-submit-store";
import { queueReadFactsChanged } from "./sessions/queue-read-world";
import { commitReadDeliveryFacts } from "./sessions/read-delivery-write";
import {
  invalidateLeadReadAuthority,
  leadReadAuthority,
  publishRoleChanges,
  roleSnapshot,
} from "./orchestration/role-changes";
import {
  hasStagedReportView,
  reconcileTransferredView,
  workerReportAttemptProof,
} from "./worker-report-ledger";
import { leadReportAttemptId, leadReportRequestId } from "./orchestration/lead-report-identities";
import { LeadReportUnclaimed } from "./message-lead-reports";
import {
  prepareRoleReadPublication,
  protectedRoleBindings,
} from "./orchestration/role-read-observation";
import {
  bindReleasedWorkerTurn,
  forgetReleasedWorkerSession,
  retainReleasedWorkerTasks,
} from "./orchestration/released-worker-tasks";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import type { WorkerRoleDelivery } from "./orchestration/worker-role-delivery";
import type { DatabaseSync } from "node:sqlite";
import {
  readWorkerRestartWindow,
  WORKER_RESTART_WINDOW_MS,
  type WorkerRestartWindow,
} from "./sessions/worker-restart-budget";
import { activationReportKeys, recordActivationReports } from "./sessions/provider-activation-work";
import {
  REMOTE_ERROR_CODES,
  PROJECT_AGENT_MAX_WORKERS,
  type WorkerRole,
  type WorkerRoleChange,
} from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
  withManagedLedgerReader,
} from "./managed-ledger";
import {
  importReportKeys,
  latestWorkerQuotaHoldKey,
  readReportKeys,
  readWorkerQuotaTurns,
  REPORT_KEYS_TABLE,
  reportKeyWriter,
} from "./orchestration-report-keys";
import {
  bindWorkerTaskStart,
  discardUnstartedWorkerTask,
  expandWorkerHistoryTurns,
  hasUnsettledWorkerContinuationClaim,
  hasWorkerContinuationTask,
  hasWorkerTasksTable,
  pendingWorkerTaskRequestIds,
  readWorkerTurnSources,
  rememberWorkerTask,
  removeWorkerTurnSources,
  workerTurnsByNativeReceipt,
  WORKER_TURN_SOURCES_TABLES,
  type WorkerTaskSource,
} from "./orchestration-turn-sources";
import { readUnreportedStartedTasks } from "./orchestration-worker-task-recovery";
import { withdrawWorkerQueue } from "./sessions/worker-queue-withdrawal";
import {
  preferNativeReceiptPairs,
  sameNativeReportTurn,
} from "./orchestration/native-report-pairing";
import type { LaneEndedTurn } from "./orchestration-service";
import { markUserTodoSourceDeleted } from "./orchestration/deleted-leads";
import {
  commitLeadTransfer,
  hasReportTransferTarget,
  ownsTransferredReport,
  readReportTransferReceipt,
  type LeadTransferContext,
  type PrepareLeadTransfer,
} from "./orchestration/lead-transfer";
import type { WorkerNotice } from "./orchestration/worker-notice";
import {
  hasHeldReportAttempt,
  sameReportVersion,
  uniqueReportVersionIndex,
} from "./orchestration/report-sources";
import {
  awaitsProviderResume,
  orderReportForFirstAttempt,
  type LeadReportCanSend,
  migrateReportDelivery,
  type ReportDelivery,
  type ReportFailure,
} from "./report-delivery";

/**
 * Which managed sessions direct which (the "lead" and its "lanes"), and what the lead may do.
 * One row per lead in the managed-execution ledger, beside the Claude host states that deliver
 * its reports. A lead is a Claude Code or Codex session AgentKib runs; its lanes are Codex or
 * DeepSeek Harness sessions AgentKib runs. Nothing here starts a turn: the service checks this
 * record before every lane operation and every report it delivers.
 */

/** Codex permission presets a lead may choose for a lane; full access is never offered. */
export const LANE_POLICIES = ["workspace-write-on-request", "workspace-write-auto-review"] as const;
export type LanePolicy = (typeof LANE_POLICIES)[number];

const MAX_RECORDS = 200;
const MAX_REPORTED_TURNS = 64;
const MAX_PENDING_REPORTS = 32;
const MAX_REPORT_REFUSAL_PROOFS = 256;
const MAX_PENDING_TASK_TITLES = 256;

/** A record from before per-Worker agents has no agent field and represents Codex. */
export const LANE_AGENTS = [
  "codex",
  "deepseek-harness",
  "claude-code",
  "devin",
  "antigravity",
] as const;
export type LaneAgent = (typeof LANE_AGENTS)[number];

export function isLaneAgent(value: unknown): value is LaneAgent {
  return (LANE_AGENTS as readonly unknown[]).includes(value);
}

export type Lane = {
  /** Durable assignment-generation identity. A removed/reassigned lane never reuses this value. */
  id: string;
  name: string;
  /** The session AgentKib runs for it. */
  sessionId: string;
  /** Absent in records from before DeepSeek Harness lanes: those are Codex. */
  agent?: LaneAgent;
  workspaceId: string;
  /**
   * The Codex preset it was created with. Null when an existing session was taken over (it keeps
   * its own preset) and for a DeepSeek Harness lane, which starts in DSH's own workspace-write
   * preset whatever the lead's Codex presets are.
   */
  policyId: LanePolicy | null;
  /** The last task whose native start was confirmed, as the lead titled it. */
  title: string | null;
  pendingTaskTitles?: Array<{ requestId: string; title: string }>;
  role?: WorkerRole;
  roleDelivery?: WorkerRoleDelivery;
  latestTaskStart?: { requestId: string; turnId: string; bootId: string; startedAt: number };
  // Compatibility: Older hosts preserve the optional continuation claim in the lane JSON.
  continuationClaim?: { previousRequestId: string; requestId: string };
  createdAt: string;
  /** Bounded recent event keys for supervision. Durable report identity is stored separately. */
  reportedTurns: string[];
  lastReport: { at: string; preview: string } | null;
};

export type LeadRecord = {
  at: string;
  kind:
    | "open"
    | "send"
    | "stop"
    | "restart"
    | "approve"
    | "answer"
    | "report"
    | "report-delivery"
    | "worker-role"
    | "pause"
    | "warning"
    | "resume"
    /** A worker removed by the user or when its session is deleted. */
    | "close"
    /** The person changed the lead's scope. */
    | "update";
  laneId: string | null;
  requestId: string | null;
  outcome: string;
  reportFailure?: ReportFailure;
  previousTaskRequestId?: string;
  roleChange?: WorkerRoleChange;
};

export type Lead = LeadReportFields & {
  version: 1;
  /** The Claude Code session that directs the lanes. */
  sessionId: string;
  /** The device that made it a lead; its authorization governs every lane operation. */
  deviceId: string;
  bootId: string;
  createdAt: string;
  previousLeadSessionId?: string;
  transferredAt?: string;
  revision: number;
  paused: boolean;
  reason: string | null;
  /** A person's next message resumes the pause created by Stop. */
  resumeOnMessage?: true;
  scope: LeadScope;
  notice?: WorkerNotice;
  lanes: Lane[];
  records: LeadRecord[];
  reportKeysImported?: true;
};

export type LeadReleaseOptions = {
  expectedCreatedAt?: string;
  sessionDeleted?: boolean;
  onTodoSourcesChanged?: () => void;
};

type NewLead = Omit<
  Lead,
  | "version"
  | "bootId"
  | "revision"
  | "records"
  | "lanes"
  | "notice"
  | "autoTurns"
  | "pendingReports"
>;

const WORKER_ASSIGNMENT_FROM = `FROM orchestration_leads, json_each(orchestration_leads.record, '$.lanes') AS lane
  WHERE CASE WHEN lane.type = 'object' THEN json_extract(lane.value, '$.sessionId') END = ?`;
const TABLE =
  "CREATE TABLE IF NOT EXISTS orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)";
const RESTART_TABLE =
  "CREATE TABLE IF NOT EXISTS orchestration_worker_restarts(" +
  "request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, device_id TEXT NOT NULL, " +
  "attempted_at INTEGER NOT NULL, pending INTEGER NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS orchestration_worker_restarts_session " +
  "ON orchestration_worker_restarts(session_id, attempted_at)";

function retainReportedTurns(turns: string[], now: number): string[] {
  const recent = turns.slice(-MAX_REPORTED_TURNS);
  if (turns.length <= MAX_REPORTED_TURNS) return recent;
  // The longest unexpired quota window can outlast many other reports or a runner restart.
  let latestReset = now;
  let limitKey: string | undefined;
  for (const key of turns) {
    const reset = /^limit:(\d+)$/.exec(key);
    if (!reset) continue;
    const resetsAt = Number(reset[1]);
    if (Number.isSafeInteger(resetsAt) && resetsAt > latestReset) {
      latestReset = resetsAt;
      limitKey = key;
    }
  }
  const lastQuotaKey = latestWorkerQuotaHoldKey(turns);
  const quotaKeys = [limitKey, lastQuotaKey];
  const missing = quotaKeys.filter((key): key is string => !!key && !recent.includes(key));
  for (let slot = 0; missing.length; slot++)
    if (!quotaKeys.includes(recent[slot])) recent[slot] = missing.shift()!;
  return recent;
}

type ReportRefusal = {
  owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">;
  transferred: boolean;
  handoff?: ReturnType<typeof readReportTransferReceipt>;
  unclaimed: boolean;
};

type ReportAttemptCommit = {
  beforeCommit?: (database: DatabaseSync) => void;
  afterCommit?: () => void;
  commitUnknown?: () => void;
};

export class LeadRegistry {
  #deletingSessions = new Map<string, number>();
  #refusedReports = new Set<string>();
  #reportOrigins = new Map<string, ReportRefusal & { report: ReportDelivery }>();

  constructor(
    readonly dataDir: string,
    readonly bootId: string,
    private readonly recordsActivationWork = false,
  ) {}

  #open(busyTimeout?: number) {
    const database = openManagedLedger(this.dataDir, true, busyTimeout)!;
    try {
      database.exec(`${TABLE};${REPORT_KEYS_TABLE}${WORKER_TURN_SOURCES_TABLES}`);
      registerManagedRecordGuard(database);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  prepareResumeWrite(): DatabaseSync {
    return this.#open(0);
  }

  /** The primary runtime owns role writes and holds this admission through native deletion and cleanup. */
  admitSessionDelete(sessionId: string, standaloneOnly: boolean): (() => void) | undefined {
    if (standaloneOnly) {
      try {
        const database = this.#open();
        try {
          const isLead = database
            .prepare("SELECT 1 FROM orchestration_leads WHERE session_id=?")
            .get(sessionId);
          if (isLead || this.#hasWorker(database, sessionId)) return;
        } finally {
          database.close();
        }
      } catch {
        return;
      }
    }
    this.#deletingSessions.set(sessionId, (this.#deletingSessions.get(sessionId) ?? 0) + 1);
    return () => {
      const remaining = (this.#deletingSessions.get(sessionId) ?? 1) - 1;
      if (remaining === 0) this.#deletingSessions.delete(sessionId);
      else this.#deletingSessions.set(sessionId, remaining);
    };
  }

  #assertRoleAdmission(sessionId: string) {
    if (this.#deletingSessions.has(sessionId)) throw new Error(REMOTE_ERROR_CODES.sessionBusy);
  }

  /**
   * Reads and writes one lead atomically, including any migration from the previous boot.
   */
  #transaction<T>(
    sessionId: string,
    fn: (
      lead: Lead | null,
      database: DatabaseSync,
      unsupportedLanes: unknown[],
    ) => { lead: Lead | null; value: T; unchanged?: true } & ReportAttemptCommit,
    deletedSessionId?: string,
    prepared?: DatabaseSync,
  ) {
    const database = prepared ?? this.#open();
    try {
      beginManagedLedgerWrite(database);
      const row = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(sessionId) as { record: string } | undefined;
      const stored = row ? this.#readRecord(row.record, false, database) : null;
      const previousRoles = roleSnapshot(stored?.lead ?? null);
      const previousRoleBindings = protectedRoleBindings(
        sessionId,
        stored?.lead ?? null,
        stored?.unsupportedLanes,
      );
      const previousReadAuthority = leadReadAuthority(stored?.lead ?? null);
      const previousReports =
        this.recordsActivationWork && stored ? activationReportKeys(stored.lead) : undefined;
      const previousLanes = stored?.lead.lanes.slice() ?? [];
      const settled: string[] = [];
      const withdrawn = new Set<string>();
      let trimmed = 0;
      const withdraw = (lane: Lane) => {
        withdrawn.add(lane.sessionId);
        const tasks = withdrawWorkerQueue(database, sessionId, lane);
        for (const task of tasks) {
          settled.push(task.origin);
          if (task.attempt) settled.push(task.attempt);
        }
        if (lane.sessionId !== deletedSessionId)
          trimmed += retainReleasedWorkerTasks(database, sessionId, lane.id, lane.sessionId);
        return tasks;
      };
      if (stored) importReportKeys(database, stored.lead);
      const { lead, value, unchanged, beforeCommit, afterCommit, commitUnknown } = fn(
        stored?.lead ?? null,
        database,
        stored?.unsupportedLanes ?? [],
      );
      if (unchanged) {
        database.exec("ROLLBACK");
        return value;
      }
      if (lead === null) {
        if (row) {
          for (const lane of previousLanes) withdraw(lane);
          saveLeadWithReportCommit(database, sessionId, row.record, null, stored!.lead, "release");
        }
      } else {
        compactLeadReportDraft(lead, MAX_PENDING_REPORTS);
        const now = Date.now();
        for (const lane of lead.lanes)
          lane.reportedTurns = retainReportedTurns(lane.reportedTurns, now);
        const removedLanes = previousLanes.filter(
          ({ id }) => !lead.lanes.some((lane) => lane.id === id),
        );
        if (removedLanes.length) {
          for (const lane of removedLanes) {
            for (const task of withdraw(lane)) {
              addLeadRecord(lead, "send", lane.id, task.origin, "not-dispatched");
            }
          }
          const removedLaneIds = removedLanes.map(({ id }) => id);
          mutateLeadReport(lead, "prune", () =>
            pruneUnattemptedReports(lead, new Set(removedLaneIds), addLeadRecord),
          );
          const removed = JSON.stringify(removedLaneIds);
          database
            .prepare(
              "DELETE FROM orchestration_report_keys WHERE lead_id=? AND lane_id IN (SELECT value FROM json_each(?))",
            )
            .run(sessionId, removed);
          removeWorkerTurnSources(database, sessionId, removed);
        }
        if (this.recordsActivationWork) recordActivationReports(database, lead, previousReports);
        lead.records = lead.records.slice(-MAX_RECORDS);
        saveLeadWithReportCommit(
          database,
          sessionId,
          row?.record ?? null,
          {
            ...lead,
            lanes: [...lead.lanes, ...(stored?.unsupportedLanes ?? [])],
          },
          lead,
        );
      }
      if (deletedSessionId) forgetReleasedWorkerSession(database, deletedSessionId);
      const publishReadRoles = prepareRoleReadPublication(
        this.dataDir,
        previousRoleBindings,
        protectedRoleBindings(sessionId, lead, stored?.unsupportedLanes),
      );
      commitReadDeliveryFacts(
        database,
        this.dataDir,
        () => {
          publishReadRoles();
          if (withdrawn.size) queueReadFactsChanged(this.dataDir, "queue", [...withdrawn]);
        },
        { beforeCommit, committed: afterCommit, unknown: commitUnknown },
      );
      if (leadReadAuthority(lead) !== previousReadAuthority)
        invalidateLeadReadAuthority(this.dataDir, sessionId);
      publishRoleChanges(this.dataDir, previousRoles, roleSnapshot(lead));
      if (trimmed) console.warn(`AgentKib trimmed ${trimmed} released Worker task identities`);
      for (const id of settled) notifyManagedCommandResolution(this.dataDir, id);
      return value;
    } catch (error) {
      try {
        if (database.isTransaction) database.exec("ROLLBACK");
      } catch {
        /* Preserve the operation failure. */
      }
      throw error;
    } finally {
      // A rollback failure must close the write transaction before its catalog caller unfreezes.
      if (!prepared || database.isTransaction) database.close();
    }
  }

  #readRecord(
    record: string,
    observeOnly = false,
    database?: DatabaseSync,
  ): { lead: Lead; unsupportedLanes: unknown[] } {
    const { lanes, ...stored } = JSON.parse(record) as Omit<Lead, "lanes"> & { lanes?: unknown };
    if (stored.version !== 1 || !Array.isArray(lanes)) throw new Error("invalid-lead-record");
    const lead: Lead = {
      ...stored,
      scope: {
        ...stored.scope,
        stallMinutes: stored.scope.stallMinutes ?? LEAD_DEFAULTS.stallMinutes,
      },
      pendingReports: stored.pendingReports ?? [],
      lanes: [],
    };
    const unsupportedLanes: unknown[] = [];
    for (const lane of lanes as unknown[]) {
      if (lane && typeof lane === "object" && !Array.isArray(lane)) {
        const agent = "agent" in lane ? lane.agent : undefined;
        if (agent === undefined || isLaneAgent(agent)) {
          lead.lanes.push(lane as Lane);
          continue;
        }
      }
      // Keep future Workers on disk so reading or updating a project cannot discard them.
      unsupportedLanes.push(lane);
    }
    if (observeOnly) return { lead, unsupportedLanes };
    this.#restarted(lead);
    if (!lead.paused) delete lead.resumeOnMessage;
    // Compatibility: An old host applied its default limit as a hard pause.
    if (
      lead.paused &&
      lead.reason === "auto-turn-limit" &&
      lead.scope.maxAutoTurns === LEAD_DEFAULTS.maxAutoTurns
    ) {
      lead.paused = false;
      lead.reason = null;
      addLeadRecord(lead, "resume", null, null, "default-auto-turn-limit-removed");
      lead.revision++;
    }
    if (database) openLeadReportDraft(database, lead);
    mutateLeadReport(lead, "upgrade", () =>
      migrateReportDelivery(lead, (kind, outcome, failure) =>
        addLeadRecord(lead, kind, null, null, outcome, failure),
      ),
    );
    return { lead, unsupportedLanes };
  }

  #restarted(lead: Lead): void {
    const oldBoot = lead.bootId !== this.bootId;
    const oldRestartPause = lead.paused && lead.reason === "restart-confirmation-required";
    if (!oldBoot && !oldRestartPause) return;
    lead.bootId = this.bootId;
    if (oldRestartPause) {
      lead.paused = false;
      lead.reason = null;
      addLeadRecord(lead, "resume", null, null, "restart-confirmation-removed");
    }
    lead.revision++;
  }

  get(sessionId: string): Lead | null {
    return this.#transaction(sessionId, (lead) => ({ lead, value: lead && structuredClone(lead) }));
  }

  /** A display read leaves prior boot evidence and the report queue untouched. */
  observeLead(sessionId: string, snapshot?: DatabaseSync): Lead | null {
    const read = (database: DatabaseSync) => {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_leads'").get())
        return null;
      const row = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(sessionId);
      return typeof row?.record === "string" ? this.#readRecord(row.record, true).lead : null;
    };
    return snapshot ? read(snapshot) : withManagedLedgerReader(this.dataDir, read, "no-wait");
  }

  /** Read-only assignment evidence for notifications on the native write path. */
  observeWorkerAssignment(sessionId: string): { lead: Lead; lane: Lane } | null {
    return withManagedLedgerReader(
      this.dataDir,
      (database) => {
        if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_leads'").get())
          return null;
        const rows = database
          .prepare(`SELECT record ${WORKER_ASSIGNMENT_FROM} LIMIT 2`)
          .all(sessionId);
        if (rows.length !== 1 || typeof rows[0]?.record !== "string") return null;
        const { lead } = this.#readRecord(rows[0].record, true);
        const lane = lead.lanes.find((item) => item.sessionId === sessionId);
        return lane && lead.reason !== "authorization-changed" ? { lead, lane } : null;
      },
      "no-wait",
    );
  }

  /** Read the lead at the serial queue's existing write boundary without opening another writer. */
  readReportLead(database: DatabaseSync, sessionId: string): Lead | null {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(sessionId);
    return typeof row?.record === "string" ? this.#readRecord(row.record).lead : null;
  }

  terminalMayAttach(id: string, database?: DatabaseSync): boolean {
    const reason = database ? this.readReportLead(database, id)?.reason : this.pauseReason(id);
    return reason !== undefined && reason !== "authorization-changed";
  }

  userDelegationPaused(sessionId: string): boolean {
    return this.pauseReason(sessionId) === "user-paused";
  }

  /** Null means an active lead, undefined means this session has no lead record. */
  pauseReason(sessionId: string): string | null | undefined {
    return withManagedLedgerReader(this.dataDir, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_leads'").get()) return;
      const row = db
        .prepare(`
        SELECT CASE WHEN json_extract(record, '$.paused')
          AND NOT (json_extract(record, '$.reason') IS 'auto-turn-limit'
            AND json_extract(record, '$.scope.maxAutoTurns') IS ${LEAD_DEFAULTS.maxAutoTurns})
          THEN coalesce(json_extract(record, '$.reason'), 'paused') END AS reason
        FROM orchestration_leads WHERE session_id=?
      `)
        .get(sessionId) as { reason: string | null } | undefined;
      return row;
    })?.reason;
  }

  #listRecords() {
    const database = this.#open();
    try {
      return (
        database.prepare("SELECT record FROM orchestration_leads").all() as Array<{
          record: string;
        }>
      ).map((row) => this.#readRecord(row.record));
    } finally {
      database.close();
    }
  }

  /** Every lead, with any restart migration projected without writing it back. */
  list(): Lead[] {
    return this.#listRecords().map(({ lead }) => lead);
  }

  // Compatibility: Trusted startup may attest a persisted Lead pause written before resume gates.
  syncMissingResumeGates(): void {
    const database = this.#open();
    try {
      beginManagedLedgerWrite(database);
      database.exec(LEAD_REPORT_SUBMIT_SCHEMA);
      const missing = database
        .prepare(`
        SELECT lead.session_id,lead.record FROM orchestration_leads AS lead
        WHERE NOT EXISTS (
          SELECT 1 FROM lead_report_submit_gates AS gate WHERE gate.session_id=lead.session_id
        )
      `)
        .all();
      for (const { session_id: id, record } of missing) {
        if (typeof id !== "string" || typeof record !== "string") continue;
        let lead: Lead;
        try {
          const observed = this.#readRecord(record, true);
          if (observed.unsupportedLanes.length) continue;
          lead = observed.lead;
        } catch {
          continue;
        }
        if (
          lead.sessionId !== id ||
          lead.paused !== true ||
          (lead.reason !== "user-paused" &&
            lead.reason !== REMOTE_ERROR_CODES.authorizationChanged) ||
          !Number.isFinite(Date.parse(lead.createdAt)) ||
          leadResumePolicy(lead) === undefined
        )
          continue;
        writeLeadReportSubmitGate(database, id, lead, "registration");
      }
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    } finally {
      database.close();
    }
  }

  /** Workers hidden from the projection still occupy slots in the assignment ledger. */
  assignmentSnapshot(sessionId: string): { leads: Lead[]; assignedWorkers: number } {
    const records = this.#listRecords();
    const target = records.find(({ lead }) => lead.sessionId === sessionId);
    return {
      leads: records.map(({ lead }) => lead),
      assignedWorkers: target ? target.lead.lanes.length + target.unsupportedLanes.length : 0,
    };
  }

  /** The lead a session is a lane of, if any. */
  leadOfLane(laneSessionId: string): { lead: Lead; lane: Lane } | null {
    for (const lead of this.list()) {
      const lane = lead.lanes.find((item) => item.sessionId === laneSessionId);
      if (lane) return { lead, lane };
    }
    return null;
  }

  /** Changes one lead; `fn` may return null to remove it. Throws `lead-unavailable` when absent. */
  update<T>(
    sessionId: string,
    fn: (lead: Lead) => T,
    deletedSessionId?: string,
    assertSource?: EffectSourceCheck,
  ): T {
    return this.#transaction(
      sessionId,
      (lead, database) => {
        if (!lead) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
        if (assertSource) stageEffectPermission(database, assertSource);
        const value = fn(lead);
        lead.revision++;
        return { lead, value };
      },
      deletedSessionId,
    );
  }

  /** Register a lead send or a host-forwarded message before sending it to its Worker. */
  rememberWorkerTask(
    leadId: string,
    laneId: string,
    requestId: string,
    title?: string,
    source: WorkerTaskSource["source"] = "worker-send",
    roleDelivery?: WorkerRoleDelivery,
    assertSource?: EffectSourceCheck,
  ): boolean {
    return this.#transaction(leadId, (lead, database) => {
      const lane = lead?.lanes.find(({ id }) => id === laneId);
      if (!lead || !lane) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
      const fresh = rememberWorkerTask(database, leadId, laneId, requestId, source, assertSource);
      if (source === "worker-send") {
        if (roleDelivery) lane.roleDelivery = roleDelivery;
        else delete lane.roleDelivery;
      }
      if (title) {
        lane.pendingTaskTitles = [...(lane.pendingTaskTitles ?? []), { requestId, title }].slice(
          -MAX_PENDING_TASK_TITLES,
        );
        lead.revision++;
      }
      return { lead, value: fresh };
    });
  }

  claimWorkerContinuation(
    leadId: string,
    laneId: string,
    requestId: string,
    turnId: string,
  ): boolean {
    return this.#transaction(leadId, (lead, database) => {
      const lane = lead?.lanes.find(({ id }) => id === laneId);
      if (
        !lead ||
        !lane ||
        lead.paused ||
        (lane.latestTaskStart && lane.latestTaskStart.turnId !== turnId)
      )
        return { lead, value: false };
      const previous = readWorkerTurnSources(database, leadId, laneId, turnId).at(-1);
      if (!previous) return { lead, value: false };
      if (hasUnsettledWorkerContinuationClaim(database, leadId, lane, previous.requestId))
        return { lead, value: false };
      if (!rememberWorkerTask(database, leadId, laneId, requestId, "user-continue"))
        return { lead, value: false };
      lane.continuationClaim = { previousRequestId: previous.requestId, requestId };
      addLeadRecord(lead, "send", laneId, requestId, "user-continue");
      lead.records.at(-1)!.previousTaskRequestId = previous.requestId;
      lead.revision++;
      return { lead, value: true };
    });
  }

  discardUnstartedWorkerTask(leadId: string, laneId: string, requestId: string): void {
    this.#transaction(leadId, (lead, database) => {
      discardUnstartedWorkerTask(database, leadId, laneId, requestId);
      return { lead, value: undefined };
    });
  }

  taskStarted(sessionId: string, requestId: string, turnId?: string, updateTitle = true): boolean {
    if (turnId && bindReleasedWorkerTurn(this.dataDir, sessionId, requestId, turnId)) return false;
    const owner = this.leadOfLane(sessionId);
    if (
      !owner ||
      (!turnId && !owner.lane.pendingTaskTitles?.some((task) => task.requestId === requestId))
    )
      return false;
    return this.#transaction(owner.lead.sessionId, (lead, database) => {
      const lane = lead?.lanes.find(({ id }) => id === owner.lane.id);
      if (!lead || !lane) return { lead, value: false };
      const task = lane.pendingTaskTitles?.find((entry) => entry.requestId === requestId);
      // Compatibility: Recover task sources from titles recorded by older hosts.
      if (turnId && task)
        rememberWorkerTask(database, lead.sessionId, lane.id, requestId, "worker-send");
      const bound = turnId
        ? bindWorkerTaskStart(database, lead.sessionId, lane.id, requestId, turnId)
        : false;
      if (bound && turnId) {
        if (updateTitle)
          lane.latestTaskStart = { requestId, turnId, bootId: this.bootId, startedAt: Date.now() };
        if (lane.roleDelivery?.requestId === requestId) lane.roleDelivery.confirmed = true;
      }
      if (!task) return { lead, value: bound };
      if (updateTitle) lane.title = task.title;
      discardWorkerTaskTitle(lead, lane.id, requestId);
      lead.revision++;
      return { lead, value: true };
    });
  }

  hasStartedWorkerTask(leadId: string, laneId: string): boolean {
    return (
      withManagedLedgerReader(
        this.dataDir,
        (database) =>
          hasWorkerTasksTable(database) &&
          database
            .prepare(
              "SELECT 1 FROM orchestration_worker_tasks WHERE lead_id=? AND lane_id=? AND turn_id IS NOT NULL LIMIT 1",
            )
            .get(leadId, laneId) !== undefined,
      ) === true
    );
  }

  hasWorkerContinuation(leadId: string, laneId: string, requestId: string): boolean {
    return (
      withManagedLedgerReader(
        this.dataDir,
        (database) =>
          hasWorkerTasksTable(database) &&
          hasWorkerContinuationTask(database, leadId, laneId, requestId),
      ) === true
    );
  }

  pendingWorkerTaskRequestIds(leadId: string, laneId: string): string[] {
    return (
      withManagedLedgerReader(this.dataDir, (database) => {
        const row = database
          .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
          .get(leadId);
        if (typeof row?.record !== "string") return [];
        const lane = this.#readRecord(row.record).lead.lanes.find(({ id }) => id === laneId);
        const pending = lane?.pendingTaskTitles?.map(({ requestId }) => requestId) ?? [];
        return [...new Set([...pending, ...pendingWorkerTaskRequestIds(database, leadId, laneId)])];
      }) ?? []
    );
  }

  /** Look up verified dispatch origins using either the live or the native-history turn ID. */
  workerTurnTaskSources(leadId: string, laneId: string, turnId: string): WorkerTaskSource[] {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        readWorkerTurnSources(database, leadId, laneId, turnId),
      ) ?? []
    );
  }

  unreportedStartedTasks(leadId: string, laneId: string) {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        hasWorkerTasksTable(database) ? readUnreportedStartedTasks(database, leadId, laneId) : [],
      ) ?? []
    );
  }

  workerHistoryTurnIds(leadId: string, lane: Lane, turns: readonly LaneEndedTurn[]): Set<string> {
    const turnIds = new Set(
      turns.flatMap(({ turnId, reportTurnIds }) => [turnId, ...(reportTurnIds ?? [])]),
    );
    const promptIds = turns.flatMap(({ taskTurnId }) => (taskTurnId ? [taskTurnId] : []));
    for (const promptId of promptIds) turnIds.add(promptId);
    if (turnIds.size > 0)
      withManagedLedgerReader(this.dataDir, (database) => {
        if (hasWorkerTasksTable(database))
          expandWorkerHistoryTurns(database, leadId, lane, turnIds, promptIds);
      });
    return turnIds;
  }

  /** A verified dispatch takes precedence over a provisional time match. */
  workerReportHistory(leadId: string, lane: Lane, turns: LaneEndedTurn[]): LaneEndedTurn[] {
    const promptIds = turns.flatMap(({ pairedNativeTurn, taskTurnId }) => {
      const prompt = pairedNativeTurn?.taskTurnId ?? taskTurnId;
      return prompt ? [prompt] : [];
    });
    const receipts = promptIds.length
      ? withManagedLedgerReader(this.dataDir, (database) =>
          hasWorkerTasksTable(database)
            ? workerTurnsByNativeReceipt(database, leadId, lane, promptIds)
            : undefined,
        )
      : undefined;
    const confirmed = receipts?.size ? preferNativeReceiptPairs(turns, receipts) : turns;
    return confirmed.map(({ pairedNativeTurn, ...turn }) => {
      // A time match can keep two candidates together in this scan, but cannot
      // reserve the other candidate's report keys, task origin or native reply.
      const proven =
        pairedNativeTurn &&
        (sameNativeReportTurn(pairedNativeTurn, turn) ||
          (!!pairedNativeTurn.taskTurnId &&
            receipts?.get(pairedNativeTurn.taskTurnId) === turn.turnId))
          ? pairedNativeTurn
          : undefined;
      const prompt = proven?.taskTurnId ?? turn.taskTurnId;
      const receipt = prompt ? receipts?.get(prompt) : undefined;
      if (!proven) {
        const aliases = [receipt, prompt].filter((id): id is string => !!id);
        return {
          ...turn,
          provisionalNativeTurn: pairedNativeTurn,
          ...(aliases.length && { reportTurnIds: aliases }),
        };
      }
      return {
        ...turn,
        pairedNativeTurn: proven,
        historyTurnId: turn.historyTurnId ?? proven.historyTurnId,
        taskTurnId: prompt,
        reportTurnIds: [proven.turnId, ...(prompt ? [prompt] : [])],
      };
    });
  }

  /** Reserve the event keys in the same write as holding or enqueuing their reports. */
  updateReports<T>(
    sessionId: string,
    fn: (
      lead: Lead,
      keys: ReturnType<typeof reportKeyWriter>,
      database: DatabaseSync,
      scope?: LeadScope,
    ) => T,
    missingReason: string = REMOTE_ERROR_CODES.leadUnavailable,
    protectedWrite?: ProtectedReportWrite,
  ): T {
    return this.#transaction(
      sessionId,
      (lead, database) => {
        if (!lead) throw new Error(missingReason);
        const permit = protectedWrite?.authorize(lead);
        const value = fn(lead, reportKeyWriter(database, sessionId), database, permit?.scope);
        lead.revision++;
        return { lead, value, beforeCommit: permit?.beforeCommit };
      },
      undefined,
      protectedWrite?.database,
    );
  }

  /** An inactive or replaced report leaves the current report version untouched. */
  updateMatchingReport<T>(
    owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">,
    original: ReportDelivery,
    update: (
      lead: Lead,
      index: number,
      database: DatabaseSync,
      commit: ReportAttemptCommit,
    ) => T | undefined,
    requireProgress = false,
  ): T | undefined {
    return this.#transaction(owner.sessionId, (lead, database) => {
      const index = uniqueReportVersionIndex(database, owner, lead, original);
      if (
        !lead ||
        index < 0 ||
        (requireProgress && !awaitsProviderResume(lead.reportDeliveries![index]!))
      )
        return { lead, value: undefined, unchanged: true };
      const commit: ReportAttemptCommit = {};
      const value = update(lead, index, database, commit);
      if (value === undefined) return { lead, value, unchanged: true };
      lead.revision++;
      return { lead, value, ...commit };
    });
  }

  /** Recheck the same identity before crossing an external write or withdrawal boundary. */
  ownsReportVersion(
    owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">,
    report: ReportDelivery,
    snapshot?: DatabaseSync,
    requireProgress = false,
  ): boolean {
    const check = (database: DatabaseSync) => {
      const current = this.observeLead(owner.sessionId, database);
      const index = uniqueReportVersionIndex(database, owner, current, report);
      return (
        index >= 0 && (!requireProgress || awaitsProviderResume(current!.reportDeliveries![index]!))
      );
    };
    return snapshot
      ? check(snapshot)
      : withManagedLedgerReader(this.dataDir, check, "no-wait") === true;
  }

  /** A local queue return must acquire the report and release the queue row atomically. */
  returnQueuedReport(
    database: DatabaseSync,
    sessionId: string,
    report: ReportDelivery,
    expectedGeneration: string,
    verify: (lead: Readonly<Lead>) => ReportDraftEvidence | undefined,
  ): boolean {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(sessionId);
    if (typeof row?.record !== "string") return false;
    const { lead, unsupportedLanes } = this.#readRecord(row.record, false, database);
    const previous = this.recordsActivationWork ? activationReportKeys(lead) : undefined;
    if (
      lead.createdAt !== expectedGeneration ||
      lead.reason === "authorization-changed" ||
      lead.reportDeliveries?.some(({ reportId }) => reportId === report.reportId)
    )
      return false;
    const evidence = verify(structuredClone(lead));
    if (!evidence) return false;
    commitLeadReportEffect(lead, "return", evidence, () => {
      lead.reportDeliveries = returnedReportDeliveries(lead, report);
    });
    if (this.recordsActivationWork) recordActivationReports(database, lead, previous);
    lead.revision++;
    saveLeadWithReportCommit(
      database,
      sessionId,
      row.record,
      {
        ...lead,
        lanes: [...lead.lanes, ...unsupportedLanes],
      },
      lead,
    );
    return true;
  }

  reportedKeys(lead: Lead, lane: Lane, candidates: readonly string[]): Set<string> {
    if (!candidates.length) return new Set();
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        readReportKeys(database, lead, lane, candidates),
      ) ?? new Set()
    );
  }

  unresolvedWorkerQuotaTurns(leadId: string, laneId: string): string[] {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        readWorkerQuotaTurns(database, leadId, laneId),
      ) ?? []
    );
  }

  beginReportAttempt(
    owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">,
    report: ReportDelivery,
  ):
    | (Pick<LeadReportCanSend, "transferredReport"> & {
        fresh: boolean;
        report: ReportDelivery;
        refusal(error: unknown): ReportRefusal;
      })
    | undefined {
    // A pending attempt cannot count as a refusal. After a restart or an unknown
    // result, later explicit refusals cannot establish the outcome of earlier attempts.
    return this.updateMatchingReport(
      owner,
      report,
      (lead, index, database, commit) => {
        const current = lead.reportDeliveries![index]!;
        const ordered = orderReportForFirstAttempt(current);
        const entry = ordered ?? current;
        const wasAttempted = entry.attempted === true;
        const fresh = !wasAttempted || this.#refusedReports.has(report.reportId);
        const prior = this.#reportOrigins.get(report.reportId);
        const sameOrigin =
          !!prior &&
          prior.owner.sessionId === owner.sessionId &&
          prior.owner.createdAt === owner.createdAt &&
          prior.owner.deviceId === owner.deviceId &&
          sameReportVersion(prior.report, report);
        const retryUnclaimed = sameOrigin && prior.unclaimed;
        const requestId = leadReportRequestId(entry.reportId, lead);
        if (!wasAttempted && lead.transferredAt)
          reconcileTransferredView(database, lead, entry, requestId);
        const staged = hasStagedReportView(database, lead.sessionId, entry.reportId);
        const projected = () =>
          workerReportAttemptProof(database, lead.sessionId, requestId, entry, true) !== "missing";
        const hasTransfer =
          lead.transferredAt ||
          lead.previousLeadSessionId ||
          (staged && hasReportTransferTarget(database, lead));
        // A staged transfer must retain its evidence on every attempt. A missing
        // projection on a previously attempted report cannot prove ordinary origin.
        const requiresHandoff = sameOrigin
          ? prior.transferred
          : !!hasTransfer && (wasAttempted || staged || projected());
        const unclaimedRoot =
          fresh &&
          (!wasAttempted || retryUnclaimed) &&
          !database
            .prepare("SELECT 1 FROM managed_commands WHERE request_id IN (?,?)")
            .get(requestId, leadReportAttemptId(requestId, 1));
        const handoff = requiresHandoff
          ? sameOrigin && prior.transferred
            ? (prior.handoff ?? readReportTransferReceipt(database, lead))
            : readReportTransferReceipt(database, lead)
          : undefined;
        // Only the committed attempt consumes the transient no-control witness.
        // A rollback leaves the previous handoff and its retry qualification intact.
        const origin = { owner, transferred: requiresHandoff, handoff, unclaimed: false };
        commit.afterCommit = () => {
          this.#refusedReports.delete(entry.reportId);
          this.#rememberReportOrigin(entry, origin);
        };
        commit.commitUnknown = () => {
          this.#refusedReports.delete(entry.reportId);
          this.#reportOrigins.delete(entry.reportId);
        };
        mutateLeadReport(lead, "attempt", () => {
          if (ordered) lead.reportDeliveries![index] = ordered;
          entry.attempted = true;
        });
        return {
          fresh,
          report: entry,
          refusal: (error) => ({
            ...origin,
            unclaimed: unclaimedRoot && error instanceof LeadReportUnclaimed,
          }),
          ...(requiresHandoff && {
            transferredReport: {
              retryUnclaimed: unclaimedRoot,
              owns: (snapshot, target, device, batch) =>
                ownsTransferredReport(
                  snapshot,
                  lead,
                  report,
                  requestId,
                  handoff,
                  target,
                  device,
                  batch,
                ),
            } satisfies NonNullable<LeadReportCanSend["transferredReport"]>,
          }),
        };
      },
      true,
    );
  }

  noteReportRefusal(report: ReportDelivery, origin?: ReportRefusal): void {
    if (report.quitLaneId) return;
    this.#refusedReports.add(report.reportId);
    if (origin) this.#rememberReportOrigin(report, origin);
    if (this.#refusedReports.size > MAX_REPORT_REFUSAL_PROOFS)
      this.#refusedReports.delete(this.#refusedReports.values().next().value!);
  }

  #rememberReportOrigin(report: ReportDelivery, origin: ReportRefusal) {
    this.#reportOrigins.set(report.reportId, { ...origin, report });
    if (this.#reportOrigins.size > MAX_REPORT_REFUSAL_PROOFS)
      this.#reportOrigins.delete(this.#reportOrigins.keys().next().value!);
  }

  pruneDepartedReportSources(lead: Lead, report: ReportDelivery, freezeAttempt = false): boolean {
    if (report.quitLaneId) return false;
    const departed = new Set(
      report.sourceLaneIds?.filter((id) => !lead.lanes.some((lane) => lane.id === id)),
    );
    if (!departed.size) return false;
    if (freezeAttempt) {
      this.updateMatchingReport(
        lead,
        report,
        (current, index, database) => {
          const draft = prepareDepartedReportRemoval(
            database,
            current,
            index,
            report,
            true,
            false,
            addLeadRecord,
          );
          if (!draft) return;
          commitLeadReportEffect(current, "clear", draft.permit, () => {
            Object.assign(current, draft.proposal);
          });
          return true;
        },
        true,
      );
      return true;
    }
    const id = report.reportId;
    const refused = this.#refusedReports.has(id);
    const changed = this.updateMatchingReport(lead, report, (current, index, database) => {
      const draft = prepareDepartedReportRemoval(
        database,
        current,
        index,
        report,
        false,
        refused,
        addLeadRecord,
      );
      if (!draft) return;
      return commitLeadReportEffect(current, "clear", draft.permit, () => {
        Object.assign(current, draft.proposal);
        return true;
      });
    });
    if (changed) {
      this.#refusedReports.delete(id);
      this.#reportOrigins.delete(id);
    }
    return true;
  }

  delayReportDelivery(
    owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">,
    report: ReportDelivery,
    now: number,
    failure: ReportFailure,
  ): boolean {
    return (
      this.updateMatchingReport(owner, report, (lead, index) => {
        const waiting = lead.reportDeliveries![index]!;
        if (!awaitsProviderResume(waiting)) return;
        return deferLeadReport(lead, waiting, now, failure, addLeadRecord);
      }) ?? false
    );
  }

  workerRestartWindow(sessionId: string, now = Date.now()): WorkerRestartWindow {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        readWorkerRestartWindow(database, sessionId, now),
      ) ?? { retryAt: null, pending: null }
    );
  }

  /** The Worker session keeps its budget when the person changes its assignment or host restarts. */
  reserveWorkerRestart(
    leadId: string,
    lane: Pick<Lane, "id" | "sessionId">,
    deviceId: string,
    requestId: string,
    source?: EffectSourceCheck,
    now = Date.now(),
  ): WorkerRestartWindow {
    return this.#transaction(leadId, (lead, database) => {
      if (!lead?.lanes.some((item) => item.id === lane.id && item.sessionId === lane.sessionId))
        throw new Error(REMOTE_ERROR_CODES.workerUnavailable);
      if (lead.paused || lead.deviceId !== deviceId) throw new Error("delegation-paused");
      if (source) stageEffectPermission(database, source);
      database.exec(RESTART_TABLE);
      const window = readWorkerRestartWindow(database, lane.sessionId, now);
      if (window.pending || window.repairPending || window.retryAt !== null)
        return { lead, value: window };
      database
        .prepare("DELETE FROM orchestration_worker_restarts WHERE attempted_at<=? AND pending=0")
        .run(now - WORKER_RESTART_WINDOW_MS);
      database
        .prepare(
          "INSERT INTO orchestration_worker_restarts(request_id,session_id,device_id,attempted_at,pending) VALUES(?,?,?,?,1)",
        )
        .run(requestId, lane.sessionId, deviceId, now);
      addLeadRecord(lead, "restart", lane.id, requestId, "pending");
      lead.revision++;
      return { lead, value: window };
    });
  }

  finishWorkerRestart(
    leadId: string,
    lane: Pick<Lane, "id" | "sessionId">,
    requestId: string,
    outcome: "accepted" | "not-dispatched" | "unknown",
  ): void {
    this.#transaction(leadId, (lead, database) => {
      if (outcome !== "unknown") {
        const action =
          outcome === "accepted"
            ? "UPDATE orchestration_worker_restarts SET pending=0"
            : "DELETE FROM orchestration_worker_restarts";
        database
          .prepare(`${action} WHERE request_id=? AND session_id=?`)
          .run(requestId, lane.sessionId);
      }
      const record = lead?.records.find(
        (item) => item.requestId === requestId && item.kind === "restart",
      );
      if (record && lead) {
        record.outcome = outcome;
        lead.revision++;
      }
      return { lead, value: undefined };
    });
  }

  #newLead(lead: NewLead): Lead {
    return {
      ...lead,
      version: 1,
      bootId: this.bootId,
      revision: 1,
      autoTurns: 0,
      lanes: [],
      records: [],
      reportKeysImported: true,
      pendingReports: [],
    };
  }

  #hasWorker(database: DatabaseSync, sessionId: string): boolean {
    return !!database.prepare(`SELECT 1 ${WORKER_ASSIGNMENT_FROM} LIMIT 1`).get(sessionId);
  }

  create(lead: NewLead) {
    return this.#transaction(lead.sessionId, (current, database) => {
      this.#assertRoleAdmission(lead.sessionId);
      if (current) throw new Error(REMOTE_ERROR_CODES.leadExists);
      if (this.#hasWorker(database, lead.sessionId))
        throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);
      const created = this.#newLead(lead);
      openLeadReportDraft(database, created);
      return { lead: created, value: structuredClone(created) };
    });
  }

  /**
   * Register a batch of workers and, if needed, its lead in one write. Every path that
   * assigns a worker uses this check so a concurrent assignment cannot claim the same session.
   */
  registerWorkers(
    sessionId: string,
    workers: (lead: Lead, usedNames: ReadonlySet<string>) => Lane[],
    requestId: string | null,
    create?: () => NewLead,
    beforePersist?: () => void,
  ): { designated: boolean } {
    return this.#transaction(sessionId, (current, database, unsupportedLanes) => {
      this.#assertRoleAdmission(sessionId);
      if (this.#hasWorker(database, sessionId))
        throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);
      let lead = current;
      if (!lead) {
        if (!create) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
        lead = this.#newLead(create());
        openLeadReportDraft(database, lead);
      }
      const names = new Set(lead.lanes.map((lane) => lane.name));
      for (const lane of unsupportedLanes)
        if (lane && typeof lane === "object" && "name" in lane && typeof lane.name === "string")
          names.add(lane.name);
      const lanes = workers(lead, names);
      if (lead.lanes.length + unsupportedLanes.length + lanes.length > PROJECT_AGENT_MAX_WORKERS)
        throw new Error("worker-limit-reached");
      const sessions = new Set<string>();
      const hasLead = database.prepare("SELECT 1 FROM orchestration_leads WHERE session_id = ?");
      for (const lane of lanes) {
        this.#assertRoleAdmission(lane.sessionId);
        if (lane.sessionId === sessionId || hasLead.get(lane.sessionId))
          throw new Error("session-is-a-project-agent");
        if (sessions.has(lane.sessionId) || this.#hasWorker(database, lane.sessionId))
          throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);
        if (names.has(lane.name)) throw new Error("worker-name-taken");
        sessions.add(lane.sessionId);
        names.add(lane.name);
        lead.lanes.push(lane);
        addLeadRecord(lead, "open", lane.id, requestId, "accepted");
      }
      if (current) lead.revision++;
      beforePersist?.();
      return { lead, value: { designated: current === null } };
    });
  }

  /** Old-session UI callers must scope the destination independently of the retired source. */
  transferredLeadTarget(sessionId: string, canRead: (id: string) => boolean): string | null {
    const leads = this.list();
    if (leads.some((lead) => lead.sessionId === sessionId)) return null;
    const target = leads
      .filter((lead) => lead.previousLeadSessionId === sessionId && lead.transferredAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.sessionId;
    return target && canRead(target) ? target : null;
  }

  missingLeadToolReason(sessionId: string) {
    return this.transferredLeadTarget(sessionId, () => true)
      ? REMOTE_ERROR_CODES.leadTransferred
      : "not-a-project-agent";
  }

  transfer(
    request: ProjectAgentLeadTransferInput,
    context: LeadTransferContext,
    prepare?: PrepareLeadTransfer,
  ) {
    this.#assertRoleAdmission(request.sessionId);
    this.#assertRoleAdmission(request.targetSessionId);
    const database = this.#open();
    let moved: { before: Map<string, string>; after: Map<string, string> } | undefined;
    try {
      const result = commitLeadTransfer(
        database,
        this.dataDir,
        request,
        context,
        (id) => this.#hasWorker(database, id),
        (source, next, connection, todos) => {
          const before = roleSnapshot(source);
          prepare?.(source, next, connection, todos);
          moved = { before, after: roleSnapshot(next) };
        },
      );
      if (moved) publishRoleChanges(this.dataDir, moved.before, moved.after);
      return result;
    } finally {
      database.close();
    }
  }

  remove(
    sessionId: string,
    {
      expectedCreatedAt,
      sessionDeleted,
      onTodoSourcesChanged,
      queueChanged,
    }: LeadReleaseOptions & { queueChanged?: (worker: string) => void } = {},
  ): boolean {
    const { workers, todoSourcesChanged } = this.#transaction(sessionId, (lead, database) => {
      if (expectedCreatedAt !== undefined && lead?.createdAt !== expectedCreatedAt)
        return { lead, value: { workers: null, todoSourcesChanged: false } };
      // Keep the deletion proof actionable if marking the sources or the release fails.
      const todoSourcesChanged =
        (sessionDeleted || expectedCreatedAt !== undefined) &&
        markUserTodoSourceDeleted(database, sessionId);
      if (sessionDeleted) forgetReleasedWorkerSession(database, sessionId);
      return {
        lead: null,
        value: { workers: lead?.lanes.map((lane) => lane.sessionId) ?? null, todoSourcesChanged },
      };
    });
    if (todoSourcesChanged) onTodoSourcesChanged?.();
    for (const worker of workers ?? []) queueChanged?.(worker);
    return workers !== null;
  }

  forgetReleasedSession(sessionId: string): void {
    this.#transaction(sessionId, (lead) => ({ lead, value: undefined }), sessionId);
  }
}

export function discardWorkerTaskTitle(lead: Lead, laneId: string, requestId: string): void {
  const lane = lead.lanes.find(({ id }) => id === laneId);
  if (!lane?.pendingTaskTitles) return;
  lane.pendingTaskTitles = lane.pendingTaskTitles.filter((task) => task.requestId !== requestId);
  if (!lane.pendingTaskTitles.length) delete lane.pendingTaskTitles;
}

export function addLeadRecord(
  lead: Lead,
  kind: LeadRecord["kind"],
  laneId: string | null,
  requestId: string | null,
  outcome: string,
  reportFailure?: ReportFailure,
): void {
  lead.records.push({
    at: new Date().toISOString(),
    kind,
    laneId,
    requestId,
    outcome,
    ...(reportFailure ? { reportFailure } : {}),
  });
}
