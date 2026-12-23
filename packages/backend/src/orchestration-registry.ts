import {
  authorizeLeadReportCommit,
  deleteLeadWithReportCommit,
  saveLeadWithReportCommit,
  permitReportRemoval,
} from "./orchestration/report-transition-authority";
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
  bindReleasedWorkerTurn,
  forgetReleasedWorkerSession,
  retainReleasedWorkerTasks,
} from "./orchestration/released-worker-tasks";
import type {
  ProjectAgentAutoTurnWarning,
  ProjectAgentLeadTransferInput,
} from "@agentkib/runtime-protocol";
import type { WorkerRoleDelivery } from "./orchestration/worker-role-delivery";
import { randomUUID } from "node:crypto";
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
  compactHeldReports,
  removeUnattemptedReportParts,
  retainReportTexts,
  reportRetryDelay,
  type LeadReportCanSend,
  takeHeldReports,
  withheldReportNotice,
  type ReportDelivery,
  type ReportFailure,
  type ReportPart,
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

/**
 * Approvals a lead may decide for its lanes, when the person allows it: a file change, or a
 * command run outside the sandbox. Only a plain approval qualifies (accept once or decline);
 * one asking for network access, more permissions or a policy change always goes to the person.
 */
export const LEAD_APPROVALS = ["file-change", "command"] as const;
export type LeadApproval = (typeof LEAD_APPROVALS)[number];

export const LEAD_DEFAULTS = Object.freeze({
  maxLanes: PROJECT_AGENT_MAX_WORKERS,
  maxAutoTurns: 25,
  stallMinutes: 10,
});
const MAX_RECORDS = 200;
const MAX_REPORTED_TURNS = 64;
const MAX_PENDING_REPORTS = 32;
const MAX_REPORT_REFUSAL_PROOFS = 256;
const departedReportFailure = {
  phase: "route",
  code: "report-authorization-changed",
} as const satisfies ReportFailure;
const MAX_PENDING_TASK_TITLES = 256;

export type LeadScope = {
  /** Workspaces new lanes may be created in; the lead's own one by default. */
  workspaceIds: string[];
  /** Codex permission presets a lane may be created with. */
  policies: LanePolicy[];
  maxLanes: number;
  /** Turns the lead may be started in a row without the user speaking (reports and its own). */
  maxAutoTurns: number;
  /** Minutes a running Worker may go without progress before it is reported as stalled. */
  stallMinutes?: number;
  /** Approvals the lead may decide for its lanes; none when absent, as in earlier records. */
  approvals?: LeadApproval[];
  /** Whether the lead may answer its lanes' question cards; no when absent. */
  answers?: boolean;
};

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

export type QuitReport = {
  laneId: string;
  turnId: string;
  text: string;
  /** The provider may have accepted the report. Do not retry automatically. */
  attempted?: true;
};

export type Lead = {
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
  autoTurns: number;
  recentAutoTurns?: number[];
  autoTurnWarning?: ProjectAgentAutoTurnWarning;
  lanes: Lane[];
  records: LeadRecord[];
  reportKeysImported?: true;
  /** Reports held while delegation is paused, sent together when it resumes. */
  pendingReports: string[];
  pendingReportParts?: Array<ReportPart[] | null>;
  /** Legacy same-version flag used to recognize a confirmed unattempted delivery. */
  reportRetryable?: boolean;
  /** A recovery batch may have reached the provider if the host stopped before its reply. */
  deliveringReports?: string[];
  reportDeliveries?: ReportDelivery[];
  /** Existing reports parked by a Provider switch, released by explicit delegation resume. */
  providerParkedReports?: ReportDelivery[];
  /** Report bodies held out of delivery because replay or selective delivery is unsafe. */
  legacyUnconfirmedReports?: string[];
  /** Quit status survives a restart and has its own delivery rules. */
  pendingQuitReports?: QuitReport[];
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

export class LeadRegistry {
  #deletingSessions = new Map<string, number>();
  #refusedReports = new Set<string>();
  #reportOrigins = new Map<string, ReportRefusal & { report: ReportDelivery }>();

  constructor(
    readonly dataDir: string,
    readonly bootId: string,
    private readonly recordsActivationWork = false,
  ) {}

  #open() {
    const database = openManagedLedger(this.dataDir, true)!;
    database.exec(`${TABLE};${REPORT_KEYS_TABLE}${WORKER_TURN_SOURCES_TABLES}`);
    return database;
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
    ) => { lead: Lead | null; value: T; unchanged?: true },
    deletedSessionId?: string,
  ) {
    const database = this.#open();
    try {
      beginManagedLedgerWrite(database);
      const row = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(sessionId) as { record: string } | undefined;
      const stored = row ? this.#readRecord(row.record) : null;
      const previousRoles = roleSnapshot(stored?.lead ?? null);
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
      const { lead, value, unchanged } = fn(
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
          deleteLeadWithReportCommit(database, sessionId, JSON.parse(row.record));
        }
      } else {
        lead.pendingReports ??= [];
        if (lead.reason !== "usage-limit" && !lead.reportRetryable && !lead.deliveringReports)
          compactHeldReports(lead, MAX_PENDING_REPORTS);
        if (lead.pendingQuitReports && lead.pendingQuitReports.length > MAX_PENDING_REPORTS)
          lead.pendingQuitReports = lead.pendingQuitReports.slice(-MAX_PENDING_REPORTS);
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
          pruneUnattemptedReports(lead, new Set(removedLaneIds));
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
        saveLeadWithReportCommit(database, sessionId, row ? JSON.parse(row.record) : null, {
          ...lead,
          lanes: [...lead.lanes, ...(stored?.unsupportedLanes ?? [])],
        });
      }
      if (deletedSessionId) forgetReleasedWorkerSession(database, deletedSessionId);
      commitReadDeliveryFacts(database, this.dataDir, () => {
        if (withdrawn.size) queueReadFactsChanged(this.dataDir, "queue", [...withdrawn]);
      });
      if (leadReadAuthority(lead) !== previousReadAuthority)
        invalidateLeadReadAuthority(this.dataDir, sessionId);
      publishRoleChanges(this.dataDir, previousRoles, roleSnapshot(lead));
      if (trimmed) console.warn(`AgentKib trimmed ${trimmed} released Worker task identities`);
      for (const id of settled) notifyManagedCommandResolution(this.dataDir, id);
      return value;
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
  }

  #readRecord(record: string, observeOnly = false): { lead: Lead; unsupportedLanes: unknown[] } {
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
    migrateReportDelivery(lead);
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

  /** Read the lead at the serial queue's existing write boundary without opening another writer. */
  readReportLead(database: DatabaseSync, sessionId: string): Lead | null {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(sessionId);
    return typeof row?.record === "string" ? this.#readRecord(row.record).lead : null;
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
  update<T>(sessionId: string, fn: (lead: Lead) => T, deletedSessionId?: string): T {
    return this.#transaction(
      sessionId,
      (lead) => {
        if (!lead) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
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
  ): boolean {
    return this.#transaction(leadId, (lead, database) => {
      const lane = lead?.lanes.find(({ id }) => id === laneId);
      if (!lead || !lane) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
      const fresh = rememberWorkerTask(database, leadId, laneId, requestId, source);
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
    fn: (lead: Lead, keys: ReturnType<typeof reportKeyWriter>, database: DatabaseSync) => T,
  ): T {
    return this.#transaction(sessionId, (lead, database) => {
      if (!lead) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
      const value = fn(lead, reportKeyWriter(database, sessionId), database);
      lead.revision++;
      return { lead, value };
    });
  }

  /** An inactive or replaced report leaves the current report version untouched. */
  updateMatchingReport<T>(
    owner: Pick<Lead, "sessionId" | "createdAt" | "deviceId">,
    original: ReportDelivery,
    update: (lead: Lead, index: number, database: DatabaseSync) => T | undefined,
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
      const value = update(lead, index, database);
      if (value === undefined) return { lead, value, unchanged: true };
      lead.revision++;
      return { lead, value };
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
  editReturnedReports(
    database: DatabaseSync,
    sessionId: string,
    update: (lead: Lead) => boolean,
  ): boolean {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(sessionId);
    if (typeof row?.record !== "string") return false;
    const { lead, unsupportedLanes } = this.#readRecord(row.record);
    const previous = this.recordsActivationWork ? activationReportKeys(lead) : undefined;
    if (!update(lead)) return false;
    if (this.recordsActivationWork) recordActivationReports(database, lead, previous);
    lead.revision++;
    authorizeLeadReportCommit(database, sessionId, JSON.parse(row.record), lead);
    return (
      database
        .prepare("UPDATE orchestration_leads SET record=? WHERE session_id=?")
        .run(JSON.stringify({ ...lead, lanes: [...lead.lanes, ...unsupportedLanes] }), sessionId)
        .changes === 1
    );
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
        refusal(error: unknown): ReportRefusal;
      })
    | undefined {
    // A pending attempt cannot count as a refusal. After a restart or an unknown
    // result, later explicit refusals cannot establish the outcome of earlier attempts.
    return this.updateMatchingReport(
      owner,
      report,
      (lead, index, database) => {
        const entry = lead.reportDeliveries![index]!;
        const wasAttempted = entry.attempted === true;
        const fresh = !wasAttempted || this.#refusedReports.delete(report.reportId);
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
        // Consume only the transient no-control witness. A failed recheck must
        // not forget the original handoff identity for the next due scan.
        const origin = { owner, transferred: requiresHandoff, handoff, unclaimed: false };
        this.#rememberReportOrigin(report, origin);
        entry.attempted = true;
        return {
          fresh,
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
          const entry = current.reportDeliveries![index]!;
          if (!permitReportRemoval(database, current, entry, report, "retain")) return;
          if (entry.attempted)
            entry.failure = { phase: "confirmation", code: "legacy-outcome-unknown" };
          else pruneUnattemptedReports(current, departed);
          return true;
        },
        true,
      );
      return true;
    }
    const id = report.reportId;
    const refused = this.#refusedReports.has(id);
    const changed = this.updateMatchingReport(lead, report, (current, index, database) => {
      const entry = current.reportDeliveries![index]!;
      const stillDeparted = new Set(
        entry.sourceLaneIds?.filter((laneId) => !current.lanes.some((lane) => lane.id === laneId)),
      );
      if (!stillDeparted.size || !awaitsProviderResume(entry)) return;
      const disposition = !entry.attempted ? "remove" : refused ? "renew" : "retain";
      if (!permitReportRemoval(database, current, entry, report, disposition)) return;
      if (!entry.attempted) {
        pruneUnattemptedReports(current, stillDeparted);
        return true;
      }
      if (!refused) {
        current.reportDeliveries = current.reportDeliveries!.filter((item) => item !== entry);
        retainReportTexts(current, [entry.text]);
        addLeadRecord(current, "report-delivery", null, id, "retained", {
          phase: "confirmation",
          code: "control-outcome-unconfirmed",
        });
        return true;
      }
      delete entry.attempted;
      pruneUnattemptedReports(current, stillDeparted);
      if (!current.reportDeliveries?.includes(entry)) return true;
      // The original ID may already bind the old body in the receipt or report-view ledger.
      addLeadRecord(current, "report-delivery", null, id, "not-dispatched", departedReportFailure);
      entry.reportId = randomUUID();
      delete entry.failure;
      delete entry.attempts;
      delete entry.retryAt;
      return true;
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
        const retained = failure.code === "legacy-outcome-unknown";
        waiting.attempts = (waiting.attempts ?? 0) + 1;
        if (retained) delete waiting.retryAt;
        else waiting.retryAt = Math.max(now, Date.now()) + reportRetryDelay(waiting.attempts);
        if (waiting.failure?.phase !== failure.phase || waiting.failure.code !== failure.code)
          addLeadRecord(
            lead,
            "report-delivery",
            waiting.quitLaneId ?? null,
            waiting.reportId,
            retained ? "retained" : "retrying",
            failure,
          );
        waiting.failure = failure;
        return true;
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
    now = Date.now(),
  ): WorkerRestartWindow {
    return this.#transaction(leadId, (lead, database) => {
      if (!lead?.lanes.some((item) => item.id === lane.id && item.sessionId === lane.sessionId))
        throw new Error(REMOTE_ERROR_CODES.workerUnavailable);
      if (lead.paused || lead.deviceId !== deviceId) throw new Error("delegation-paused");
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
    return !!database
      .prepare(
        `SELECT 1 FROM orchestration_leads, json_each(orchestration_leads.record, '$.lanes') AS lane
         WHERE CASE WHEN lane.type = 'object' THEN json_extract(lane.value, '$.sessionId') END = ? LIMIT 1`,
      )
      .get(sessionId);
  }

  create(lead: NewLead) {
    return this.#transaction(lead.sessionId, (current, database) => {
      this.#assertRoleAdmission(lead.sessionId);
      if (current) throw new Error(REMOTE_ERROR_CODES.leadExists);
      if (this.#hasWorker(database, lead.sessionId))
        throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);
      const created = this.#newLead(lead);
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

function pruneUnattemptedReports(lead: Lead, removedLaneIds: ReadonlySet<string>): void {
  removeUnattemptedReportParts(lead, removedLaneIds, (report) => {
    const canSplit = Boolean(report.parts?.length);
    addLeadRecord(
      lead,
      "report-delivery",
      null,
      report.reportId,
      canSplit ? "not-dispatched" : "retained",
      departedReportFailure,
    );
    if (canSplit) return [];
    retainReportTexts(lead, [report.text]);
    return [withheldReportNotice(lead, report)];
  });
}

function migrateReportDelivery(lead: Lead): void {
  lead.pendingReports ??= [];
  const uncertain = lead.deliveringReports ?? [];
  delete lead.deliveringReports;
  if (lead.reason === "report-undelivered" && !lead.reportRetryable)
    uncertain.push(...takeHeldReports(lead).map(({ text }) => text));
  for (const report of lead.pendingQuitReports ?? []) {
    if (report.attempted) uncertain.push(report.text);
    else
      (lead.reportDeliveries ??= []).push({
        reportId: randomUUID(),
        text: report.text,
        quitLaneId: report.laneId,
      });
  }
  delete lead.pendingQuitReports;
  if (uncertain.length) {
    retainReportTexts(lead, uncertain);
    addLeadRecord(lead, "report-delivery", null, null, "retained", {
      phase: "confirmation",
      code: "legacy-outcome-unknown",
    });
  }
  if (lead.reason === "report-undelivered") {
    lead.paused = false;
    lead.reason = null;
    addLeadRecord(lead, "resume", null, null, "report-retry-enabled");
  }
  if (!lead.paused && lead.pendingReports.length)
    (lead.reportDeliveries ??= []).push(...takeHeldReports(lead));
  delete lead.reportRetryable;
}

export function defaultLeadScope(workspaceIds: string[]): LeadScope {
  return {
    workspaceIds,
    policies: [],
    maxLanes: PROJECT_AGENT_MAX_WORKERS,
    maxAutoTurns: LEAD_DEFAULTS.maxAutoTurns,
    stallMinutes: LEAD_DEFAULTS.stallMinutes,
    approvals: [],
    answers: false,
  };
}

export function effectiveLeadScope(
  lead: Lead,
  workspaceId: string | undefined,
  assigned: readonly Lane[],
): LeadScope {
  // Keep these response keys for older clients. The persisted values no longer grant authority.
  const workspaceIds = new Set(lead.lanes.concat(assigned).map((lane) => lane.workspaceId));
  if (workspaceId) workspaceIds.delete(workspaceId);
  return {
    ...defaultLeadScope([...(workspaceId ? [workspaceId] : []), ...workspaceIds]),
    maxAutoTurns: lead.scope.maxAutoTurns,
    stallMinutes: lead.scope.stallMinutes ?? LEAD_DEFAULTS.stallMinutes,
    approvals: lead.scope.approvals ?? [],
    answers: lead.scope.answers === true,
  };
}

export function requireLeadWorkspaces(
  scope: LeadScope,
  authorized: readonly string[] | undefined,
): void {
  if (authorized && scope.workspaceIds.some((id) => !authorized.includes(id)))
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
}

/** Only delegation settings are writable. Older clients may still send the old scope keys. */
export function leadScope(base: LeadScope, given: Partial<LeadScope> | undefined): LeadScope {
  const approvals = given?.approvals === undefined ? (base.approvals ?? []) : given.approvals;
  const answers = given?.answers === undefined ? base.answers === true : given.answers;
  const maxAutoTurns = given?.maxAutoTurns ?? base.maxAutoTurns;
  const stallMinutes =
    given?.stallMinutes === undefined
      ? (base.stallMinutes ?? LEAD_DEFAULTS.stallMinutes)
      : given.stallMinutes;
  if (
    !Array.isArray(approvals) ||
    approvals.some((kind) => !(LEAD_APPROVALS as readonly string[]).includes(kind)) ||
    typeof answers !== "boolean" ||
    !Number.isSafeInteger(stallMinutes) ||
    stallMinutes < 3 ||
    stallMinutes > 120
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadDelegation);
  if (!Number.isSafeInteger(maxAutoTurns) || maxAutoTurns < 1 || maxAutoTurns > 100)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadTurnLimit);
  return {
    ...base,
    maxAutoTurns,
    stallMinutes,
    approvals: [...new Set<LeadApproval>(approvals)],
    answers,
  };
}
