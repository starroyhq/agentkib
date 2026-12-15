import { displayTerminalTime, verifiedEnd } from "./orchestration/report-order";
import type { LaneObserver } from "./sessions/lane-observer";
import { terminalOwnerKey, type TerminalClock } from "./sessions/event-clock";
import { PROJECT_AGENT_HOST_PLATFORM } from "./project-agent-platform";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import type { LeadTransferHandoff } from "./orchestration/lead-transfer-handoff";
import { codexWorkerSendOwner, type LaneHost } from "./orchestration/lane-host";
import type { LeadCallerWait } from "./orchestration/caller-wait";
export type { LaneHost } from "./orchestration/lane-host";
import { LeadReportTransfers } from "./orchestration/lead-report-transfer";
import type { BriefingEvidence } from "./orchestration/lead-transfer-briefing";
import { leadReportDispatchOptions } from "./orchestration/lead-report-identities";
import { queuedLeadReportAuthority } from "./orchestration/queued-lead-report";
import { LeadReportPumps } from "./orchestration/lead-report-pumps";
import { leadReportDeliveryArgs, type SendLeadReport } from "./orchestration/lead-report-wait";
import { LeadEndpointRegistry } from "./orchestration-lead-endpoints";
import { userTodoTool } from "./orchestration/user-todo-input";
import { UserTodoService } from "./orchestration/user-todo-service";
import { completeSessionDeletion } from "./orchestration/session-deletion";
import { leadOverview } from "./orchestration/lead-overview";
import { dispatchContinuation } from "./orchestration/worker-continue";
import {
  WorkerDispatchLedger,
  workerTaskRegistrationFailure,
} from "./orchestration/worker-dispatch-ledger";
import { workerRoleDelivery, workerRoleGeneration } from "./orchestration/worker-role-delivery";
import {
  clearLeadAutoTurns,
  countLeadAutoTurn,
  leadAutoTurnBlock,
} from "./orchestration/lead-auto-turns";
import {
  reportAllowedWithoutProviderControl,
  restoreParkedProviderReports,
} from "./sessions/provider-policy-work";
import {
  LeadReportNotDispatched,
  LeadReportUsageLimit,
  leadReportUsageHold,
} from "./message-lead-reports";
import { createHash, randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  PROJECT_AGENT_MAX_WORKERS,
  parseClaudeSlashCommand,
  sessionProjectAgentPlatformSupported,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  type RemoteErrorCode,
  type ProjectAgentLeadEligibility,
} from "@agentkib/runtime-protocol";
import type { ProviderRoleFacts, ProviderRolePurpose } from "./agents/project-agent-role-adapters";
import {
  boundRoleProbe,
  externalWorker,
  leadEligibility,
  readWorkerRole,
  workerEligibility,
} from "./project-agent-eligibility";
import { reviewLeadPause, type WorkerReview } from "./worker-review/model";
import { WorkerReviewRuntime } from "./worker-review/runtime";
import {
  ActiveAssignmentAdmissions,
  assignmentWorkspaceAccess,
  verifyAssignmentProject,
  projectAssignmentOptions,
} from "./orchestration-assignment";
import type { AssignWorkersInput } from "./orchestration-assignment-project";
import { ProjectAgentCommandRefusal } from "./project-agent-refusal";
import {
  settledWorkerRestart,
  unknownWorkerRestart,
} from "./orchestration-worker-restart-recovery";
import { recordDelegationAuthorizationPause } from "./local-runtime-activity";
import type { DelegationAuthorizationSource } from "./local-runtime-trace";
import {
  quitWorkReportMetadata,
  quitWorkReportSummary,
  type QuitWorkReportOutcome,
} from "./sessions/quit-work-result";
import { withClaudeReadSources } from "./sessions/claude-read-scope";
import {
  appendReportPart,
  canAppendReportPart,
  leadStatusReportTexts,
  leadReportPauseAllows,
  openReportBatch,
  orderUsageBacklog,
  selectLeadReportForDispatch,
  queueHeldReports,
  recordReports,
  ReportWakeTimers,
  reportFailure,
  sealReportBatch,
  traceReportDelivery,
  type QueuedReportRouting,
  type ReportDelivery,
  type ReportFailure,
  type ReportPart,
} from "./report-delivery";
import {
  CATCH_UP_GRACE_MS,
  CATCH_UP_MS,
  lateWorkerTurn,
  scanWorkers,
  type WorkerObservation,
  type WorkerSample,
} from "./orchestration/worker-scan";
import { rememberWorkerReport } from "./worker-report-ledger";
import { readyReportKeysByLane, type reportKeyWriter } from "./orchestration-report-keys";
import { observeWorkerQuota, WorkerQuotaReports } from "./orchestration/worker-quota-reports";
import {
  attributeTurnReport,
  MAX_REPLY,
  turnReport,
  workerReport,
  type LaneReport,
} from "./orchestration-report-content";
export { workerReport } from "./orchestration-report-content";
import { workerTaskTerminalKey, workerTaskUnknownKey } from "./orchestration-worker-task-recovery";
import {
  readWorkerSendReceipt,
  refuseWorkerQueueAppendWithoutScope,
} from "./orchestration/worker-send-receipt";
import {
  bounded,
  delegatedApproval,
  waitingItems,
  waitingReportDetails,
  workerReportPart,
  type WorkerReportDetails,
} from "./worker-report-parts";
import {
  type EndpointResult,
  type EndpointTool,
  type LeadEndpoint,
} from "./orchestration-endpoint";
import {
  addLeadRecord,
  defaultLeadScope,
  effectiveLeadScope,
  isLaneAgent,
  leadScope,
  requireLeadWorkspaces,
  LEAD_DEFAULTS,
  LeadRegistry,
  type Lane,
  type LaneAgent,
  type Lead,
  type LeadReleaseOptions,
  type LeadScope,
} from "./orchestration-registry";
import {
  observeWorkerTool,
  preserveWorkerOutcome,
  readWorkerState,
  recordWorkerControl,
  traceWorkerFailure,
  workerCallRefusal,
  workerControl,
  workerControlText,
  workerControlUnavailable,
  workerDecisionResult,
  workerRefusal as refuse,
  workerStopCancellationUnknown,
  workerStopPanelResult,
  workerStopRefusal,
  workerToolReason,
  type WorkerStopResult,
} from "./orchestration-tool-results";
import * as workerNotices from "./orchestration/worker-notice";
import {
  applyWorkerRole,
  assertWorkerRoleToolInput,
  workerTaskWithRole,
} from "./orchestration-worker-role";
import {
  leadHasOccupiedReports,
  OrchestrationNotifications,
  type WorkerNotificationKind,
} from "./orchestration-notifications";
export type { SessionRole } from "./orchestration-notifications";
import {
  leadInstructions,
  MAX_TEXT,
  MAX_TITLE,
  missingWorkerWriteArgumentReason,
  terminalWorkerToolSpecs,
  workerToolReadOnly,
  workerTools,
} from "./orchestration-tools";
export { LEAD_INSTRUCTIONS, leadInstructions } from "./orchestration-tools";
import {
  assertWorkerSettingsMutation,
  delegatedWorkerSettings,
  projectWorkerSettings,
  WorkerSettingsReads,
  workerSettingsInput,
  workerSettingsPatch,
} from "./orchestration-worker-settings";
import {
  awakeMs,
  codexExternalTurn,
  dateField,
  elapsed,
  stringField,
  isObject,
  progressSignal,
  reasonCode,
  ACCESS_REASONS,
  offlineState,
  observeWorkerOutage,
  observedTurn,
  visibleWorkerLimit,
  workerCommands,
  workerHostQueue,
  workerIsRunning,
  workerLimit,
  workerLimitBlocksAfterProbe,
  workerMessageOperation,
  workerReason,
  workerStatus,
  type WorkerOutage,
  type WorkerProgress,
  type WorkerWatch,
} from "./orchestration-worker-state";

export type LaneTurnEnd = {
  turnId: string;
  outcome: string;
  startedAt: string | null;
  endedAt: string | null;
  historyTurnId?: string;
  taskTurnId?: string;
};

export type LaneEndedTurn = LaneTurnEnd & {
  clockConflict?: true;
  /** This native input UUID identifies the completion without a time match. */
  exactNativeTurn?: true;
  /** Provisional time pairing. The assignment's native receipt can override this. */
  pairedNativeTurn?: LaneTurnEnd;
  /** An unverified history match for this scan, usable only to check for repeat delivery. */
  provisionalNativeTurn?: Pick<LaneTurnEnd, "turnId" | "taskTurnId">;
  /** Other verified IDs for this completion, scoped to the same Worker assignment. */
  reportTurnIds?: readonly string[];
  replyText?: string | null;
  /** Native history confirms a different turn started after this one ended. */
  superseded?: boolean;
};

export interface WorkerObserver extends Pick<
  LaneObserver,
  "taskStarted" | "turnEnded" | "waiting" | "terminalOwner"
> {
  controlled(sessionId: string, operation: string, nativeDispatched?: boolean): void;
  isWorker(sessionId: string): boolean;
}

/** Private control passed only from the Project Agent to the Worker owner. */
export type WorkerRestartRequest = {
  sessionId: string;
  workspaceId: string;
  requestId: string;
  deviceId: string;
  runtimeBootId: string;
  expectedRevision: number;
  turnId: string | null;
  experimentalEnabled: true;
};

export type WorkerRestartResult = {
  accepted: boolean;
  controlOutcome: "accepted" | "not-dispatched" | "unknown";
  requestId?: string;
  reason?: string;
};

/** The assignment and device that authorized a Worker send waiting for the Codex writer. */
export type DeferredCodexSendOwner = {
  leadId: string;
  laneId: string;
  sessionId: string;
  workspaceId: string;
  deviceId: string;
};

export type DeferredCodexSendResult =
  | { status: "sent"; interveningExternalTurns: boolean }
  | { status: "refused"; reason: string };

/**
 * What Claude sees: the session is a "Project Agent" and its lanes are "workers", the names the
 * person sees in AgentKib (docs/development/ui-terminology.md). The code keeps lead and lane, as
 * "worker" already names a runner's process.
 */
const SERVER_NAME = "agentkib_workers";
/** What a Project Agent's CLI runs without asking: every tool of its worker endpoint. */
export const LEAD_ALLOWED_TOOLS = Object.freeze([`mcp__${SERVER_NAME}`]);
/** One notice per worker and minute that the person worked on it directly. */
const INTERVENTION_QUIET_MS = 60_000;
const CODEX_OWNER_WAIT_REASON = "codex-waiting-for-owner";
/** The default 10-minute silence threshold gives commands one hour before a note. */
const LONG_COMMAND_FACTOR = 6;
/** Pauses that end when the person sends the lead a message (`userSpoke`). */
const RESUMED_BY_MESSAGE = new Set(["auto-turn-limit", "auto-turn-runaway", "usage-limit"]);

function deferredCodexSend(
  lane: Lane,
  live: Record<string, unknown> | null,
): { requestId: string; status: "waiting-for-owner" | "paused" } | null {
  const wait = live?.ownerWait;
  return isObject(wait) &&
    wait.source === "worker" &&
    wait.laneId === lane.id &&
    typeof wait.requestId === "string" &&
    (wait.status === "waiting-for-owner" || wait.status === "paused")
    ? { requestId: wait.requestId, status: wait.status }
    : null;
}

const text = (value: unknown) => ({ text: JSON.stringify(value) });
/** What decides which tools a lead has: whether it may decide approvals, and which, or answers. */
const toolSetOf = (scope: Pick<LeadScope, "approvals" | "answers">) =>
  JSON.stringify([[...(scope.approvals ?? [])].sort(), scope.answers === true]);

export class OrchestrationService {
  readonly registry: LeadRegistry;
  readonly userTodos: UserTodoService;
  #reviews: WorkerReviewRuntime;
  readonly assignmentAdmissions = new ActiveAssignmentAdmissions();
  #endpoints = new LeadEndpointRegistry();
  #interventions = new Map<string, number>();
  #workerWatch = new Map<string, WorkerWatch>();
  #quotaReports = new WorkerQuotaReports();
  #settingsReads = new WorkerSettingsReads();
  #workerSamples = new Map<string, WorkerSample>();
  #reportWake = new ReportWakeTimers((leadId) => this.#kickReports(leadId));
  #notifications: OrchestrationNotifications;
  #reportPumps = new LeadReportPumps();
  #reportTransfers?: LeadReportTransfers;
  #dispatches: WorkerDispatchLedger;
  #reservingReportTurn = new Set<string>();
  #readyUsageHolds = new Map<string, boolean>();
  #endedUsageHolds = new Set<string>();
  #workerRestarts = new Set<string>();
  #closed = false;
  #catchUp: ReturnType<typeof setInterval> | undefined;
  #catchingUp: Promise<void> | undefined;
  #missingTerminalSamples = new Map<string, number>();

  /** Usage-limit holds observed in this host run. */
  #leadUsageHolds = new Map<
    string,
    { resumeWhen: "native-reset" | "user" | "native-ready"; needsUser: boolean }
  >();

  constructor(
    dataDir: string,
    bootId: string,
    readonly lanes: LaneHost,
    /** Whether this is a Claude Code session AgentKib runs, which a lead must be. */
    readonly isLeadCapable: (sessionId: string) => boolean,
    /**
     * Queues a report as a turn of the lead, sent once it is idle on behalf of `deviceId`;
     * returns whether it joined a report still waiting (`ClaudeManagedReadOwner.queueReport`).
     */
    readonly sendReport: SendLeadReport = () => false,
    /** Reports queued for a lead's next turn (`ClaudeManagedReadOwner.queuedReports`). */
    readonly queuedReports: (leadSessionId: string) => number = () => 0,
    /**
     * Whether the lead is waiting at its usage limit. Some providers need an
     * explicit user action before their native queue becomes ready again.
     */
    readonly leadLimited: (leadSessionId: string) => boolean | "manual-resume" = () => false,
    readonly delegationChanged: () => void = () => undefined,
    readonly isUpgradeInterruption: (sessionId: string, turnId: string) => boolean = () => false,
    readonly isUpgradeDispatching: (
      sessionId: string,
      assignment: { leadId: string; laneId: string },
    ) => boolean = () => false,
  ) {
    this.registry = new LeadRegistry(dataDir, bootId, lanes.antigravityAcpEnabled === true);
    this.#dispatches = new WorkerDispatchLedger(this.registry, lanes.dispatchHistoryChanged);
    if (lanes.reportTransfer)
      this.#reportTransfers = new LeadReportTransfers(this.registry, lanes.reportTransfer, (id) =>
        this.#kickReports(id),
      );
    this.userTodos = new UserTodoService(
      dataDir,
      {
        session: lanes.session,
        changed: delegationChanged,
        urgent: ({ origin, id }) =>
          lanes.urgentTodo?.({ sessionId: origin.leadSessionId, todoId: id }),
      },
      bootId,
    );
    this.#reviews = new WorkerReviewRuntime(
      this.registry,
      {
        closed: () => this.#closed,
        enabledLead: (id) => this.#enabledLead(id),
        inAssignedWorkspace: (lane) => this.#inAssignedWorkspace(lane),
        readState: (id) => this.#readState(id, "send"),
        refreshQuota: (id) => this.lanes.refreshWorkerUsageLimit?.(id),
        send: (lead, worker, review, wait) =>
          this.#send(lead, { worker, mode: "queue", text: review.delivery.text }, review, wait),
      },
      (id) => this.#kickReports(id),
      (lead, keys, report) => this.#appendLiveReportDetails(lead, keys, report),
      (lead) => this.#sortAvailableUsageReports(lead),
    );
    this.#notifications = new OrchestrationNotifications({
      leads: () => this.registry.list(),
      lead: (id) => this.registry.get(id),
      workspace: (id) => this.lanes.session(id)?.workspaceId,
      leadEnabled: (id) => this.#enabledLead(id),
      workerEnabled: (agent) => this.#enabledProvider(agent),
      matchesAssignedWorkspace: (lane) => this.#matchesAssignedWorkspace(lane),
      inAssignedWorkspace: (lane, live) => this.#inAssignedWorkspace(lane, live),
      leadReachable: (id) => this.isLeadCapable(id),
      leadLimitNeedsUser: (id) => this.#leadNeedsUser(id),
      managedLeadNeedsUser: (id) => this.lanes.managedLeadNeedsUser?.(id),
      workerWatch: (id) => this.#workerWatch.get(id),
      queuedReports: (id) => this.queuedReports(id),
      queuedReportTiming: (id, pending) => this.lanes.queuedReportTiming?.(id, pending) ?? [],
      readWorker: (id) => this.#state(id),
      changed: () => this.delegationChanged(),
      closed: () => this.#closed,
    });
    this.#catchUp = setInterval(() => void this.catchUp().catch(() => undefined), CATCH_UP_MS);
    this.#catchUp.unref?.();
    try {
      for (const lead of this.registry.list()) {
        if (!lead.paused)
          this.#reportWake.schedule(lead.sessionId, openReportBatch(lead)?.notBefore);
      }
    } catch {
      // Periodic catch-up retries after a startup ledger read failure.
    }
  }

  #providerBlock(agent: string | undefined) {
    if (
      !sessionProjectAgentPlatformSupported(
        agent,
        this.lanes.projectAgentPlatform ?? PROJECT_AGENT_HOST_PLATFORM,
      )
    )
      return REMOTE_ERROR_CODES.platformUnsupported;
    if (this.lanes.providerEnabled?.(agent) === false) return REMOTE_ERROR_CODES.sessionUnavailable;
    if (agent === "antigravity" && this.lanes.antigravityAcpEnabled !== true)
      return REMOTE_ERROR_CODES.antigravityAcpDisabled;
  }

  #enabledProvider(agent: string | undefined): boolean {
    return !this.#providerBlock(agent);
  }

  #enabledLead(sessionId: string): boolean {
    return this.#enabledProvider(this.lanes.session(sessionId)?.agent);
  }

  #requireProvider(agent: string | undefined) {
    const reason = this.#providerBlock(agent);
    if (reason) throw new Error(reason);
  }

  async leadEligibility(
    sessionId: string,
    workspaceId?: string,
  ): Promise<ProjectAgentLeadEligibility> {
    const blocked = this.#providerBlock(this.lanes.session(sessionId)?.agent);
    const read = blocked ? undefined : this.lanes.projectAgentRole?.(sessionId, "lead");
    const facts = read
      ? await boundRoleProbe(read)
      : ({
          executionSide: null,
          reason:
            blocked ??
            (this.isLeadCapable(sessionId) ? undefined : REMOTE_ERROR_CODES.leadNotControllable),
        } satisfies ProviderRoleFacts);
    facts.reason = this.#providerBlock(this.lanes.session(sessionId)?.agent) ?? facts.reason;
    if (this.registry.leadOfLane(sessionId)) facts.reason = REMOTE_ERROR_CODES.sessionIsAWorker;
    else if (!workspaceId || !this.lanes.workspaces().some(({ id }) => id === workspaceId))
      facts.reason ??= REMOTE_ERROR_CODES.sessionWorkspaceUnavailable;
    return leadEligibility(facts);
  }

  #workerEligibility = async (
    id: string,
    agent: LaneAgent | undefined,
    purpose: ProviderRolePurpose,
    live?: Record<string, unknown> | null,
  ) => workerEligibility(agent, await readWorkerRole(this.lanes, id, agent, purpose, live), live);

  designate(input: {
    sessionId: string;
    deviceId: string;
    scope?: Partial<LeadScope>;
    workspaceId: string;
  }): Lead {
    this.#requireProvider(this.lanes.session(input.sessionId)?.agent);
    if (!this.isLeadCapable(input.sessionId))
      throw new Error(REMOTE_ERROR_CODES.leadNotControllable);
    if (!this.lanes.workspaces().some(({ id }) => id === input.workspaceId))
      throw new Error(REMOTE_ERROR_CODES.invalidLeadWorkspaces);
    return this.registry.create({
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      createdAt: new Date().toISOString(),
      paused: false,
      reason: null,
      scope: leadScope(defaultLeadScope([input.workspaceId]), input.scope),
    });
  }

  assignmentOptions(
    sessionId: string,
    workspaceId: string,
    candidateIds: string[],
    authorizedWorkspaceIds?: readonly string[],
  ) {
    return projectAssignmentOptions({
      sessionId,
      workspaceId,
      candidateIds,
      authorizedWorkspaceIds,
      snapshot: () => this.registry.assignmentSnapshot(sessionId),
      workspaceOf: (id) => this.lanes.session(id)?.workspaceId,
      leadEligibility: () => this.leadEligibility(sessionId, workspaceId),
      workerEligibility: (id) =>
        this.#workerEligibility(id, this.#workerSession(id).agent, "assign"),
    });
  }

  /** Attach existing sessions directly, without creating or sending to any worker. */
  async assignWorkers({
    sessionId,
    deviceId,
    workspaceId,
    workers,
    authorizedWorkspaceIds,
    assignmentProject,
    mayDelegateApprovals,
    admission,
    beforeRegistration,
    prepareLead,
  }: AssignWorkersInput): Promise<{ designated: boolean }> {
    if (!workers.length || new Set(workers).size !== workers.length)
      throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
    if (workers.length > PROJECT_AGENT_ASSIGN_BATCH_MAX)
      throw new Error(REMOTE_ERROR_CODES.workerLimitReached);
    if (workers.includes(sessionId)) throw new Error(REMOTE_ERROR_CODES.sessionIsAProjectAgent);
    const access = assignmentWorkspaceAccess(
      authorizedWorkspaceIds,
      (id) => this.lanes.session(id)?.workspaceId,
    );
    const verifyProject = () =>
      verifyAssignmentProject(
        sessionId,
        assignmentProject,
        authorizedWorkspaceIds,
        this.lanes,
        access,
      );
    const requireScope = (lead: Lead | null) => {
      access.require(sessionId, workspaceId);
      if (!lead) return [];
      const scope = this.#effectiveScope(lead, workspaceId);
      requireLeadWorkspaces(scope, authorizedWorkspaceIds);
      if (scope.approvals?.length && !mayDelegateApprovals)
        throw new Error(REMOTE_ERROR_CODES.permissionDenied);
      for (const lane of lead.lanes) access.require(lane.sessionId, lane.workspaceId);
      return scope.workspaceIds;
    };
    admission?.throwIfAborted();
    if (authorizedWorkspaceIds) requireScope(this.registry.get(sessionId));
    verifyProject();
    this.#requireProvider(this.lanes.session(sessionId)?.agent);
    const candidates = await Promise.all(
      workers.map(async (id) => {
        access.require(id);
        const summary = this.#workerSession(id);
        const role = await readWorkerRole(this.lanes, id, summary.agent, "assign");
        if (role.reason) throw new Error(role.reason);
        return { ...summary, id, verifyAssignment: role.verifyAssignment };
      }),
    );
    admission?.throwIfAborted();
    const { availability } = await this.leadEligibility(sessionId, workspaceId);
    admission?.throwIfAborted();
    if (!availability.available) throw new Error(availability.reason);
    const candidateWorkspaces = [workspaceId, ...candidates.map((worker) => worker.workspaceId)];
    const requireRegistered = (existing: readonly string[] = []) => {
      const registered = new Set(this.lanes.workspaces().map(({ id }) => id));
      if ([...candidateWorkspaces, ...existing].some((id) => !registered.has(id)))
        throw new Error(REMOTE_ERROR_CODES.invalidLeadWorkspaces);
    };
    requireRegistered(authorizedWorkspaceIds ? requireScope(this.registry.get(sessionId)) : []);
    const register = () => {
      admission?.throwIfAborted();
      verifyProject();
      return this.registry.registerWorkers(
        sessionId,
        (lead, names) => {
          if (authorizedWorkspaceIds) requireRegistered(requireScope(lead));
          if (lead.paused) throw new Error(REMOTE_ERROR_CODES.delegationPaused);
          if (lead.lanes.length + candidates.length > PROJECT_AGENT_MAX_WORKERS)
            throw new Error(REMOTE_ERROR_CODES.workerLimitReached);
          let number = 1;
          const assigned = candidates.map((worker) => {
            access.require(worker.id);
            const current = this.#workerSession(worker.id);
            if (current.agent !== worker.agent || current.workspaceId !== worker.workspaceId)
              throw new Error(REMOTE_ERROR_CODES.workerAssignmentChanged);
            worker.verifyAssignment?.();
            while (names.has(`worker-${number}`)) number++;
            const name = `worker-${number++}`;
            return this.#newLane(name, worker.id, worker.workspaceId, worker.agent);
          });
          // The owner who assigns the sessions authorizes the expanded scope.
          lead.deviceId = deviceId;
          lead.scope = this.#effectiveScope(lead, workspaceId, assigned);
          return assigned;
        },
        null,
        () => ({
          sessionId,
          deviceId,
          createdAt: new Date().toISOString(),
          paused: false,
          reason: null,
          scope: defaultLeadScope([workspaceId]),
        }),
        beforeRegistration,
      );
    };
    return prepareLead ? prepareLead(register) : register();
  }

  /** Changes delegation settings and the device responsible for them. */
  async update(input: {
    sessionId: string;
    deviceId: string;
    scope: Partial<LeadScope>;
    authorizedWorkspaceIds?: readonly string[];
    workspaceId?: string;
  }): Promise<boolean> {
    this.#requireProvider(this.lanes.session(input.sessionId)?.agent);
    const toolsChanged = this.registry.update(input.sessionId, (lead) => {
      const current = this.#effectiveScope(lead, input.workspaceId);
      requireLeadWorkspaces(current, input.authorizedWorkspaceIds);
      const scope = leadScope(current, input.scope);
      const changed = toolSetOf(current) !== toolSetOf(scope);
      lead.scope = scope;
      lead.deviceId = input.deviceId;
      addLeadRecord(lead, "update", null, null, changed ? "tools-changed" : "updated");
      return changed;
    });
    // The next CLI of this lead gets an endpoint that offers the new tools and says so in its
    // instructions; the one running now keeps its endpoint until then (`leadTools`).
    if (toolsChanged) this.#endpoints.retire(input.sessionId);
    return toolsChanged;
  }

  #effectiveScope(
    lead: Lead,
    workspaceId = this.lanes.session(lead.sessionId)?.workspaceId,
    assigned: readonly Lane[] = [],
  ): LeadScope {
    return effectiveLeadScope(lead, workspaceId, assigned);
  }

  /** The person changes a Worker role with the same workspace authority as lead settings. */
  setWorkerRole(
    sessionId: string,
    worker: string,
    role: unknown,
    authorized?: readonly string[],
    workspaceId?: string,
  ) {
    if (!this.#enabledLead(sessionId)) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    this.registry.update(sessionId, (lead) => {
      requireLeadWorkspaces(this.#effectiveScope(lead, workspaceId), authorized);
      const lane = lead.lanes.find((item) => item.sessionId === worker);
      if (!lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
      this.#checkAssignedWorkspace(lane, REMOTE_ERROR_CODES.workspaceNotAuthorized);
      applyWorkerRole(lead, lane, role, "user");
    });
  }

  acceptsTransferredReports(...args: Parameters<LeadReportTransfers["acceptsReturned"]>) {
    return this.#reportTransfers?.acceptsReturned(...args) === true;
  }

  /** Internal staging only. The public transfer route still requires separate approval. */
  async transferLeadReports(
    request: ProjectAgentLeadTransferInput,
    handoff: LeadTransferHandoff,
    evidence: BriefingEvidence,
  ) {
    const reports = this.#reportTransfers;
    if (!reports) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
    const { sessionId, targetSessionId } = request;
    const { result, replayed } = await reports.handoff(
      this.#reportPumps,
      request,
      handoff,
      evidence,
      (lead, entry) => this.#enabledReport(lead, entry),
    );
    if (replayed && this.registry.get(targetSessionId)?.createdAt !== result.createdAt)
      return result;
    if (!this.registry.get(sessionId)) await this.#clearLeadState(sessionId);
    const target = this.registry.get(targetSessionId);
    if (target?.createdAt !== result.createdAt) return result;
    this.lanes.leadTransferred?.(sessionId, targetSessionId);
    this.delegationChanged();
    this.#kickReports(targetSessionId);
    void reports.recheck(target).catch(() => undefined);
    return result;
  }

  /** Ends the lead role; its lanes stay as ordinary sessions. */
  async release(sessionId: string, options: LeadReleaseOptions = {}): Promise<boolean> {
    const queueChanged = (id: string) => this.lanes.workerQueueChanged?.(id);
    const removed = this.registry.remove(sessionId, { ...options, queueChanged });
    if (options.expectedCreatedAt !== undefined && !removed) return false;
    await this.#clearLeadState(sessionId);
    return removed;
  }

  async #clearLeadState(sessionId: string) {
    this.#leadUsageHolds.delete(sessionId);
    this.#readyUsageHolds.delete(sessionId);
    this.#endedUsageHolds.delete(sessionId);
    this.#reportWake.schedule(sessionId);
    this.#notifications.remove(sessionId);
    await this.#endpoints.revoke(sessionId);
  }

  /**
   * Lets a worker go: its session stays an ordinary session (a turn it runs goes on), it reports
   * no more, and its place under the limit is free again.
   */
  removeWorker(sessionId: string, worker: string, outcome = "removed"): void {
    const laneId = this.registry.update(
      sessionId,
      (lead) => {
        const index = lead.lanes.findIndex((lane) => lane.sessionId === worker);
        if (index < 0) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
        const [lane] = lead.lanes.splice(index, 1);
        addLeadRecord(lead, "close", lane!.id, null, outcome);
        return lane!.id;
      },
      outcome === "session-deleted" ? worker : undefined,
    );
    this.#interventions.delete(worker);
    this.#notifications.remove(sessionId, laneId);
    this.lanes.workerQueueChanged?.(worker);
  }

  async continueWorker(
    sessionId: string,
    worker: string,
    deviceId: string,
    params: Record<string, unknown>,
    authorize: (workspaceId: string) => void,
  ) {
    const lead = this.registry.get(sessionId);
    const lane = this.#enabledLead(sessionId)
      ? lead?.lanes.find((lane) => lane.sessionId === worker)
      : undefined;
    return dispatchContinuation(
      this.registry,
      this.lanes,
      sessionId,
      worker,
      deviceId,
      params,
      lane,
      () => {
        authorize(lane!.workspaceId);
        return this.#currentAssignment(lead!, lane!, false);
      },
      async () => (await this.#readState(worker)).live,
      (lane, live) => this.#inAssignedWorkspace(lane, live),
    );
  }

  /**
   * The person stops a worker's turn from the Project Agent's panel, in their own device's name
   * and also while delegation is paused. The lead hears of it as of any stop the person makes.
   */
  async stopWorker(sessionId: string, worker: string, deviceId: string): Promise<WorkerStopResult> {
    if (!this.#enabledLead(sessionId)) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    const lead = this.registry.get(sessionId);
    if (!lead) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    const lane = lead.lanes.find((item) => item.sessionId === worker);
    if (!lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
    if (!this.#enabledProvider(lane.agent)) throw new Error("worker-agent-unsupported");
    const result = await this.#stopLane(lead, lane, deviceId);
    if (result.accepted && !result.cancelled && !result.dismissed)
      this.laneControlled(lane.sessionId, "stop");
    return result;
  }

  /** AgentKib deleted a session: a worker it was is let go, and a lead it was ends. */
  async sessionGone(sessionId: string): Promise<void> {
    this.#dispatches.removeLead(sessionId);
    return completeSessionDeletion(this, sessionId);
  }

  pause(sessionId: string, reason = "user-paused", resumeOnMessage = false): Lead {
    const paused = this.registry.updateReports(sessionId, (lead, keys) => {
      // Pausing again cannot restore the device's authorization.
      if (lead.reason === "authorization-changed") return structuredClone(lead);
      if (lead.paused && lead.reason === "user-paused" && reason !== "authorization-changed") {
        // A later Stop cannot turn the person's explicit pause into a message-resumable one.
        if (resumeOnMessage || reason !== "user-paused") return structuredClone(lead);
      }
      if (!lead.paused) addLeadRecord(lead, "pause", null, null, reason);
      const report = openReportBatch(lead);
      if (report)
        sealReportBatch(report, (batch) => this.#appendLiveReportDetails(lead, keys, batch));
      lead.paused = true;
      lead.reason = reason;
      if (reason === "user-paused" && resumeOnMessage) lead.resumeOnMessage = true;
      else delete lead.resumeOnMessage;
      return structuredClone(lead);
    });
    this.#reportWake.schedule(sessionId);
    if (reason !== "usage-limit") {
      this.#leadUsageHolds.delete(sessionId);
      this.#readyUsageHolds.delete(sessionId);
      this.#endedUsageHolds.delete(sessionId);
    }
    return paused;
  }

  userDelegationPaused(sessionId: string): boolean {
    return this.registry.userDelegationPaused(sessionId);
  }
  leadPauseReason(sessionId: string): string | null | undefined {
    return this.registry.pauseReason(sessionId);
  }

  resume(
    sessionId: string,
    deviceId: string,
    authorizedWorkspaceIds?: readonly string[],
    workspaceId?: string,
  ): Lead {
    this.#requireProvider(this.lanes.session(sessionId)?.agent);
    this.registry.updateReports(sessionId, (lead, keys) => {
      const scope = this.#effectiveScope(lead, workspaceId);
      requireLeadWorkspaces(scope, authorizedWorkspaceIds);
      lead.scope = scope;
      const report = openReportBatch(lead);
      if (report && lead.paused)
        sealReportBatch(report, (batch) => this.#appendLiveReportDetails(lead, keys, batch));
      restoreParkedProviderReports(lead, (agent) => this.#enabledProvider(agent));
      if (lead.reason === "usage-limit") this.#sortUsageReports(lead);
      else queueHeldReports(lead, (entry) => this.#enabledReport(lead, entry));
      lead.paused = false;
      lead.reason = null;
      delete lead.resumeOnMessage;
      clearLeadAutoTurns(lead);
      // Whoever resumes now answers for what the lead does.
      lead.deviceId = deviceId;
      addLeadRecord(lead, "resume", null, null, "resumed");
    });
    this.#leadUsageHolds.delete(sessionId);
    this.#readyUsageHolds.delete(sessionId);
    this.#endedUsageHolds.delete(sessionId);
    this.lanes.resumeDueUsageLimit?.(sessionId);
    this.#kickReports(sessionId, Date.now(), true, true);
    this.#kickReviews();
    return this.registry.get(sessionId)!;
  }

  /** Release eligible reports and resume collaboration after a native quota update. */
  limitEnded(sessionId: string): Promise<void> | void {
    const owner = this.registry.leadOfLane(sessionId);
    if (owner) {
      const sample = this.#workerSamples.get(owner.lane.id);
      if (sample) sample.quotaEnded = true;
      this.#quotaReports.end(this.registry, owner);
      this.#kickReviews();
    }
    if (this.registry.get(sessionId)?.reason !== "usage-limit") {
      this.#releaseUsageHold(sessionId, Date.now());
      return;
    }
    // Native catch-up can discover earlier completions that were missed during the hold.
    this.#endedUsageHolds.add(sessionId);
    return this.catchUp().catch(() => undefined);
  }

  #leadNeedsUser(sessionId: string): boolean {
    return this.#leadUsageHolds.get(sessionId)?.needsUser === true;
  }

  async #checkReportRecovery(sessionId: string): Promise<void> {
    const current = this.registry.get(sessionId);
    void this.#reportTransfers?.recheck(current).catch(() => undefined);
    if (current?.reason !== "usage-limit") return;
    if (this.#endedUsageHolds.delete(sessionId)) {
      this.#releaseUsageHold(sessionId, Date.now());
      return;
    }
    const hold = this.#leadUsageHolds.get(sessionId);
    const live = await this.#state(sessionId);
    if (this.#closed || this.#leadUsageHolds.get(sessionId) !== hold) return;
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
        this.#leadUsageHolds.set(sessionId, {
          resumeWhen: needsUser ? "user" : "native-reset",
          needsUser,
        });
        this.delegationChanged();
      }
      return;
    }
    // A disconnect or unavailable projection can omit the limit without clearing it.
    if (
      !hold ||
      live.usageLimit !== null ||
      live.ownershipReason != null ||
      (live.sendEnabled !== true && live.stopEnabled !== true) ||
      this.leadLimited(sessionId)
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
    if (!this.#enabledLead(sessionId)) return;
    let resumeAfterStop = false;
    const hold = this.#leadUsageHolds.get(sessionId);
    const dsh = hold
      ? hold.resumeWhen !== "native-reset"
      : this.lanes.session(sessionId)?.agent === "deepseek-harness";
    const waitForUsage = this.registry.update(sessionId, (lead) => {
      clearLeadAutoTurns(lead);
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
      queueHeldReports(lead, (entry) => this.#enabledReport(lead, entry));
      return false;
    });
    if (resumeAfterStop) this.lanes.resumeDueUsageLimit?.(sessionId);
    if (waitForUsage) {
      this.#leadUsageHolds.set(sessionId, {
        resumeWhen: dsh ? "native-ready" : "native-reset",
        needsUser: false,
      });
    } else {
      this.#kickReports(sessionId);
    }
  }

  /** Count a turn started by the lead's CLI, without recording a turn that we refuse. */
  leadSelfTurn(sessionId: string): boolean {
    if (!this.#enabledLead(sessionId)) return false;
    if (this.registry.pauseReason(sessionId) === undefined) return true;
    let changed = false;
    const allowed = this.registry.update(sessionId, (lead) => {
      if (lead.paused && lead.reason !== "usage-limit") return false;
      const reason = leadAutoTurnBlock(lead, Number(this.#reservingReportTurn.has(sessionId)));
      if (!reason) {
        changed = countLeadAutoTurn(lead);
        return true;
      }
      if (!lead.paused) {
        lead.paused = true;
        lead.reason = reason;
        addLeadRecord(lead, "pause", null, null, reason);
        changed = true;
      }
      return false;
    });
    if (changed) this.delegationChanged();
    return allowed;
  }

  // ---- reports -----------------------------------------------------------------------------

  #deferredCodexAssignment(owner: DeferredCodexSendOwner): { lead: Lead; lane: Lane } | null {
    if (this.#closed || !this.#enabledLead(owner.leadId)) return null;
    const lead = this.registry.get(owner.leadId);
    const lane = lead?.lanes.find(
      (item) =>
        item.id === owner.laneId &&
        item.sessionId === owner.sessionId &&
        item.workspaceId === owner.workspaceId &&
        (item.agent ?? "codex") === "codex",
    );
    if (!lead || lead.deviceId !== owner.deviceId || !lane || !this.#inAssignedWorkspace(lane))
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
      this.#report(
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
    clock?: TerminalClock,
  ): Promise<void> {
    if (this.#closed) return;
    const owner = this.registry.leadOfLane(sessionId);
    if (
      !owner ||
      (!residentTerminal && !this.#enabledProvider(owner.lane.agent)) ||
      this.isUpgradeInterruption(sessionId, turnId) ||
      this.registry.reportedKeys(owner.lead, owner.lane, [turnId]).has(turnId)
    )
      return;
    const now = Date.now();
    // Compatibility: Use receipt time when a bridge completion has no native timestamp.
    const endedAt =
      occurredAt !== undefined && occurredAt > 0 && occurredAt <= now ? occurredAt : now;
    if (outcome === "usage-limit") {
      if (!this.#matchesAssignedWorkspace(owner.lane)) return;
      this.#clearStall(owner.lane.id, turnId, historyTurnId);
      this.#quotaReports.observe(
        this.registry,
        owner,
        turnId,
        durationMs,
        historyTurnId,
        replyText,
        endedAt,
      );
      return;
    }
    const eventClock = verifiedEnd(turnId, outcome, now, clock);
    const history =
      now - endedAt >= CATCH_UP_GRACE_MS
        ? await lateWorkerTurn(this.lanes, this.registry, owner.lead.sessionId, owner.lane, turnId)
        : undefined;
    this.#clearStall(owner.lane.id, turnId, historyTurnId);
    await this.#notifications.prepareReport(
      owner.lead.sessionId,
      owner.lane.id,
      replyText === undefined,
      () =>
        turnReport(
          this.lanes,
          owner.lane,
          turnId,
          outcome,
          durationMs,
          historyTurnId,
          residentTerminal && !this.#enabledProvider(owner.lane.agent)
            ? (replyText ?? null)
            : replyText,
          endedAt,
        ).then((report) =>
          this.#reviews.withFailureEvidence(owner.lead.sessionId, owner.lane, report),
        ),
      (report) => {
        if (report && !this.isUpgradeInterruption(sessionId, turnId))
          this.#reportBatch(owner.lead.sessionId, [
            {
              ...report,
              clock: history?.clockConflict ? undefined : eventClock,
              clockOwner: terminalOwnerKey(owner),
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
    if (this.#closed || !this.#enabledLead(assignment.leadId)) return;
    const owner = this.registry.leadOfLane(sessionId);
    if (!owner || owner.lead.sessionId !== assignment.leadId || owner.lane.id !== assignment.laneId)
      return;
    this.registry.updateReports(assignment.leadId, (lead, keys) => {
      const lane = lead.lanes.find((item) => item.id === assignment.laneId);
      const key = `quit:${turnId}`;
      if (!lane || !this.#inAssignedWorkspace(lane) || keys.has(lane, key)) return;
      const tasks = keys
        .taskSources(lane, turnId)
        .map(({ requestId }) => workerTaskTerminalKey(requestId));
      if (tasks.some((task) => keys.has(lane, task))) return;
      keys.remember(lane, key);
      for (const task of tasks) keys.rememberDurable(lane, task);
      const open = openReportBatch(lead);
      if (open) sealReportBatch(open, (batch) => this.#appendLiveReportDetails(lead, keys, batch));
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
    this.#kickReports(assignment.leadId);
  }

  /**
   * Checks on assigned workers and catches up on missed turns. Only turns begun after the lane
   * joined count, and recent endings are left to live observers.
   */
  async catchUp(now = Date.now()): Promise<void> {
    if (this.#closed) return;
    return (this.#catchingUp ??= this.#scanWorkers(now)
      .then(() => {
        if (this.#closed) return;
        this.#dispatches.reconcile();
        this.userTodos.reconcile(now);
        return this.#reviews.pump.run();
      })
      .finally(() => {
        this.#catchingUp = undefined;
      }));
  }

  #kickReviews(): void {
    if (!this.#closed) void this.#reviews.pump.run().catch(() => undefined);
  }

  workerTaskStarted(
    sessionId: string,
    requestId: string,
    turnId?: string,
    updateTitle?: boolean,
    continuation?: boolean,
    queueItemId?: string,
  ): void {
    if (turnId) this.#dispatches.started(sessionId, requestId, queueItemId);
    if (!this.registry.taskStarted(sessionId, requestId, turnId, updateTitle) && !continuation)
      return;
    const owner = this.registry.leadOfLane(sessionId);
    if (turnId && owner)
      this.#reviews.start(owner.lead.sessionId, owner.lane, requestId, continuation);
    this.delegationChanged();
  }

  #scanWorkers(now: number): Promise<void> {
    const previousSamples = this.#missingTerminalSamples;
    this.#missingTerminalSamples = new Map();
    return scanWorkers(
      {
        registry: this.registry,
        lanes: this.lanes,
        watch: this.#workerWatch,
        quota: this.#quotaReports,
        samples: this.#workerSamples,
        missingTerminalSamples: this.#missingTerminalSamples,
        closed: () => this.#closed,
        restarting: (id) => this.#workerRestarts.has(id),
        releaseDeletedLead: (id, expectedCreatedAt) =>
          this.release(id, { expectedCreatedAt, sessionDeleted: true }),
        delegationChanged: () => this.delegationChanged(),
        enabledLead: (id) => this.#enabledLead(id),
        requireHistoryStart: (lane) => lane.agent === "devin",
        inAssignedWorkspace: (lane, live) => this.#inAssignedWorkspace(lane, live),
        state: (id, intent) => this.#state(id, intent),
        isUpgradeInterruption: (id, turnId) => this.isUpgradeInterruption(id, turnId),
        supervise: (...args) => this.#supervise(...args),
        report: (id, reports, at) => this.#reportBatch(id, reports, at),
        checkReportRecovery: (id) => this.#checkReportRecovery(id),
        maybeAutoAdoptTerminalLead: (lead, observations) =>
          this.#maybeAutoAdoptTerminalLead(lead, observations),
        kickReports: (id, at) => this.#kickReports(id, at),
      },
      previousSamples,
      now,
    );
  }

  async #maybeAutoAdoptTerminalLead(lead: Lead, observations: readonly WorkerObservation[]) {
    const id = lead.sessionId;
    const provider = sessionProviderDeclaration(this.lanes.session(id)?.agent);
    if (!this.lanes.autoAdoptTerminalLead || provider?.connection?.kind !== "terminal-bridge")
      return;
    const running = observations.filter(({ live }) => workerStatus(live) === "running");
    const canAdopt = () => {
      if (this.#closed) return false;
      const current = this.registry.get(id);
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
                this.#inAssignedWorkspace(assigned, live),
            ),
        ) ||
        current.pendingReports.length > 0 ||
        current.reportDeliveries?.some((report) => this.#enabledReport(current, report)) === true ||
        this.queuedReports(id) > 0
      );
    };
    try {
      if (canAdopt()) await this.lanes.autoAdoptTerminalLead(id, canAdopt);
    } catch {
      // A stale or unverified source stays in the terminal queue and is checked next time.
    }
  }

  #inAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean {
    return this.#enabledProvider(lane.agent) && this.#matchesAssignedWorkspace(lane, live);
  }

  #matchesAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean {
    if (typeof live?.workspaceId === "string" && live.workspaceId !== lane.workspaceId)
      return false;
    const session = this.lanes.session(lane.sessionId);
    return (
      !session ||
      (session.workspaceId === lane.workspaceId && session.agent === (lane.agent ?? "codex"))
    );
  }

  #supervise(
    lane: Lane,
    live: Record<string, unknown> | null,
    stallMinutes: number = LEAD_DEFAULTS.stallMinutes,
    now: number,
    current: boolean,
  ): { watch: WorkerWatch; reports: LaneReport[] } {
    const before = this.#workerWatch.get(lane.id);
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
      const offlineFor = awakeMs(now, since);
      watch.offline = offline;
      if (offline.reported && !lastOffline?.reported)
        add(
          `offline:${since}`,
          `offline for ${elapsed(offlineFor)} (${offline.reason}).${
            watch.offline.userOnly ? " Requires user action to reconnect or restore access." : ""
          }`,
          {
            kind: "offline",
            durationMs: offlineFor,
            requiresUser: watch.offline.userOnly,
            reasonCode: offline.reason,
          },
        );
    } else if (lastOffline?.reported) {
      add(`online:${lastOffline.since}`, "connection recovered.", { kind: "recovered" });
    }

    const limit = workerLimit(live);
    observeWorkerQuota(lane, live, now, before, watch, add);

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
        const ran = awakeMs(now, since);
        if (ran <= LONG_COMMAND_FACTOR * threshold) continue;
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
          text: workerReport(lane, `a command ran for at least ${elapsed(ran)}.`),
          reply: null,
          meta: workerReportPart(lane, now, { kind: "long-command", durationMs: ran }),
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
    const duration = awakeMs(now, since);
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

  #clearStall(laneId: string, turnId: string | null, historyTurnId?: string): void {
    const sample = this.#workerSamples.get(laneId);
    if (sample) sample.current = false;
    const watch = this.#workerWatch.get(laneId);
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
    const owner = this.registry.leadOfLane(sessionId);
    const key = `${turnId ?? "?"}:${status === "waiting-approval" ? "awaiting-approval" : status}`;
    if (
      !owner ||
      !this.#enabledLead(owner.lead.sessionId) ||
      !this.#enabledProvider(owner.lane.agent) ||
      owner.lane.reportedTurns.includes(key)
    )
      return;
    this.#clearStall(owner.lane.id, turnId);
    const live = await this.#state(sessionId);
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
    this.#report(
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
    const reason = this.registry.pauseReason(sessionId);
    if (reason !== undefined && this.#enabledLead(sessionId)) {
      if (operation === "stop") {
        if (!nativeDispatched) return;
        if (reason === "user-paused" || reason === "authorization-changed") return;
        this.pause(sessionId, "user-paused", true);
        this.delegationChanged();
      } else this.userSpoke(sessionId);
      return;
    }
    if (nativeDispatched) return;
    const owner = this.registry.leadOfLane(sessionId);
    if (!owner) return;
    if (operation === "send" || operation === "stop") this.#clearStall(owner.lane.id, null);
    const last = this.#interventions.get(sessionId) ?? 0;
    if (Date.now() - last < INTERVENTION_QUIET_MS) return;
    this.#interventions.set(sessionId, Date.now());
    const event =
      operation === "stop"
        ? "the user stopped its turn directly"
        : "the user sent it a message directly";
    this.#report(owner.lead.sessionId, owner.lane, null, workerReport(owner.lane, event), {
      kind: "user-intervention",
      meta: { operation },
    });
  }

  #report(
    leadId: string,
    lane: Lane,
    key: string | null,
    text: string,
    details: WorkerReportDetails,
  ): void {
    const occurredAt = Date.now();
    const meta = workerReportPart(lane, occurredAt, details);
    this.#reportBatch(leadId, [{ laneId: lane.id, occurredAt, key, text, reply: null, meta }]);
  }

  #reportBatch(leadId: string, reports: LaneReport[], now = Date.now()): void {
    if (
      !reports.length ||
      this.#closed ||
      (!this.#enabledLead(leadId) && !reports.some(({ residentTerminal }) => residentTerminal))
    )
      return;
    let fresh: number;
    let reviewChanged = false;
    try {
      fresh = this.registry.updateReports(leadId, (lead, keys, database) => {
        const lanes = new Map(
          lead.lanes
            .filter((lane) => this.#matchesAssignedWorkspace(lane))
            .map((lane) => [lane.id, lane]),
        );
        const ready: LaneReport[] = [];
        for (const report of reports) {
          const lane = lanes.get(report.laneId);
          if (!lane || (!report.residentTerminal && !this.#enabledProvider(lane.agent))) continue;
          const turnKeys =
            report.turnKeys &&
            keys.turnKeys(
              lane,
              report.turnKeys[0]!,
              report.turnKeys.slice(1),
              report.taskTurnId,
              report.pairedNativeTurnId,
              report.historyTurnId,
            );
          if (turnKeys === null) continue;
          if (turnKeys?.some((key) => keys.has(lane, key))) {
            if (!report.missingTerminalTask) keys.rememberTurn(lane, turnKeys);
            keys.forgetQuotaTurns(lane, turnKeys);
            continue;
          }
          if (keys.has(lane, report.key) || (!report.quotaEnd && keys.hasQuotaTurn(lane, turnKeys)))
            continue;
          ready.push(displayTerminalTime({ ...report, turnKeys }, { lead, lane }));
        }
        const parts: ReportPart[] = [];
        const records: Array<{ laneId: string; key: string }> = [];
        const clocks: (TerminalClock | undefined)[] = [];
        const readyKeys = readyReportKeysByLane(ready);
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
          if (report.quotaEnd) keys.forgetQuotaTurns(lane, turnKeys);
          const review =
            turnId && (meta?.kind === "turn-ended" || report.quotaEnd)
              ? this.#reviews.observeEnd(
                  database,
                  lead,
                  lane,
                  turnId,
                  sources,
                  report.quotaEnd ? "failed" : (meta?.outcome ?? ""),
                  report.quotaEnd ? undefined : report.reviewReply,
                  report.reviewLimit,
                )
              : this.#reviews.observeLimit(database, lead, lane, meta);
          reviewChanged ||= review?.changed === true;
          if (text === null || (!report.quotaEnd && review?.suppress)) continue;
          if (report.quotaKey) {
            if (!keys.remember(lane, report.quotaKey)) continue;
            const limit = this.#reviews.observeLimit(database, lead, lane, meta);
            reviewChanged ||= limit?.changed === true;
          }
          const content =
            turnId && meta
              ? attributeTurnReport(lane, text, meta, turnId, taskRequests)
              : { text, ...(meta && { meta }) };
          lane.lastReport = {
            at: new Date().toISOString(),
            preview: (reply ?? text).slice(0, 200),
          };
          const recordKey = report.quotaKey ?? (missingTerminalTask ? key : (turnId ?? key));
          records.push({ laneId, key: recordKey ?? "notice" });
          clocks.push(review || report.reviewReply || report.quotaEnd ? undefined : report.clock);
          parts.push({
            ...content,
            ...(review?.annotation && { text: `${review.annotation}\n\n${content.text}` }),
            occurredAt,
            sourceLaneIds: [laneId],
          });
        }
        const batchIds = recordReports(lead, randomUUID(), parts, lead.paused, now, (batch) =>
          this.#appendLiveReportDetails(lead, keys, batch),
        );
        this.registry.reportOrder.observe(lead, parts, batchIds, clocks);
        records.forEach(({ laneId, key }, index) =>
          addLeadRecord(lead, "report", laneId, batchIds[index] ?? null, key),
        );
        if (parts.length) this.#sortAvailableUsageReports(lead);
        return parts.length;
      });
    } catch (error) {
      if (error instanceof Error && error.message === REMOTE_ERROR_CODES.leadUnavailable) return;
      throw error;
    }
    if (reviewChanged) this.#kickReviews();
    if (fresh) {
      this.delegationChanged();
      this.#kickReports(leadId, now);
    }
  }

  #appendLiveReportDetails(
    lead: Lead,
    keys: ReturnType<typeof reportKeyWriter>,
    batch: ReportDelivery,
  ): void {
    for (const lane of lead.lanes) {
      if (!this.#enabledProvider(lane.agent) || !this.#matchesAssignedWorkspace(lane)) continue;
      const watch = this.#workerWatch.get(lane.id);
      for (const extra of [...(watch?.longCommands ?? []), watch?.progress?.notice]) {
        if (!extra?.text || !canAppendReportPart(batch, extra.text) || keys.has(lane, extra.key))
          continue;
        if (extra.key !== null && !keys.remember(lane, extra.key)) continue;
        appendReportPart(batch, {
          text: extra.text,
          occurredAt: extra.occurredAt,
          sourceLaneIds: [lane.id],
          meta: extra.meta,
        });
        addLeadRecord(lead, "report", lane.id, batch.reportId, extra.key ?? "notice");
      }
    }
  }

  #releaseUsageHold(leadId: string, now: number, allowManualUsage = false): void {
    if (!this.#enabledLead(leadId)) return;
    if (this.registry.get(leadId)?.reason === "usage-limit") {
      this.registry.update(leadId, (lead) => this.#sortUsageReports(lead));
      this.#readyUsageHolds.set(leadId, allowManualUsage);
    }
    this.#kickReports(leadId, now, allowManualUsage, true);
  }
  #sortAvailableUsageReports(lead: Lead): void {
    if (lead.reason === "usage-limit" && this.#readyUsageHolds.has(lead.sessionId))
      this.#sortUsageReports(lead);
  }
  #sortUsageReports(lead: Lead): void {
    orderUsageBacklog(
      lead,
      (entry) => this.#enabledReport(lead, entry) && this.#assignedReport(lead, entry),
    );
  }

  #assignedReport(lead: Lead, { quitLaneId, sourceLaneIds }: QueuedReportRouting): boolean {
    if (quitLaneId)
      return lead.lanes.some((lane) => lane.id === quitLaneId && this.#inAssignedWorkspace(lane));
    return (
      sourceLaneIds?.every((id) =>
        lead.lanes.some((lane) => lane.id === id && this.#matchesAssignedWorkspace(lane)),
      ) ?? true
    );
  }

  #finishUsageHold(leadId: string): void {
    if (
      !this.#readyUsageHolds.delete(leadId) ||
      this.registry.get(leadId)?.reason !== "usage-limit"
    )
      return;
    this.registry.update(leadId, (lead) => {
      lead.paused = false;
      lead.reason = null;
      queueHeldReports(lead, (entry) => this.#enabledReport(lead, entry));
      addLeadRecord(lead, "resume", null, null, "usage-limit-reset");
    });
    this.#leadUsageHolds.delete(leadId);
    this.delegationChanged();
  }

  #enabledReport(
    lead: Lead,
    report: Pick<ReportDelivery, "text" | "quitLaneId" | "sourceLaneIds">,
  ): boolean {
    return (
      this.lanes.antigravityAcpEnabled === true ||
      reportAllowedWithoutProviderControl(lead, report, "antigravity")
    );
  }

  serialLeadReports = queuedLeadReportAuthority({
    registry: (id) => (!this.#closed && this.#enabledLead(id) ? this.registry : undefined),
    enabled: (lead, report) =>
      this.#enabledReport(lead, report) && this.#assignedReport(lead, report),
    ready: (id) => this.#readyUsageHolds.has(id),
    wake: (id) => this.#kickReports(id),
  });

  #kickReports(
    leadId: string,
    now = Date.now(),
    allowManualUsage = false,
    usageReady = false,
  ): void {
    if (this.#closed || this.#reportPumps.busy(leadId) || !this.#enabledLead(leadId)) return;
    const lead = this.registry.get(leadId);
    if (!lead || lead.reason === "authorization-changed") return;
    if (!lead.reportDeliveries?.some((report) => this.#enabledReport(lead, report)))
      return this.#finishUsageHold(leadId);
    this.#reportPumps.start(leadId);
    void this.#drainReports(leadId, now, allowManualUsage, usageReady).catch(() => undefined);
  }

  async #drainReports(
    leadId: string,
    now: number,
    allowManualUsage: boolean,
    usageReady: boolean,
  ): Promise<void> {
    try {
      while (!this.#closed && !this.#reportPumps.transferring(leadId)) {
        if (!this.#enabledLead(leadId)) return;
        const lead = this.registry.get(leadId);
        if (!lead || lead.reason === "authorization-changed") return;
        const nowAt = Math.max(now, Date.now());
        const open = openReportBatch(lead);
        if (open?.notBefore !== undefined && open.notBefore <= nowAt) {
          this.registry.updateReports(leadId, (current, keys) => {
            const batch = openReportBatch(current);
            if (batch?.notBefore !== undefined && batch.notBefore <= nowAt)
              sealReportBatch(batch, (item) => this.#appendLiveReportDetails(current, keys, item));
          });
          continue;
        }
        this.#reportWake.schedule(leadId, open?.notBefore);
        const report = selectLeadReportForDispatch(lead, {
          now: nowAt,
          usageReady: usageReady || this.#readyUsageHolds.has(leadId),
          regular: leadReportPauseAllows(lead, {}, this.#readyUsageHolds.has(leadId)),
          enabled: (entry) => this.#enabledReport(lead, entry),
          upgrading: (lane) =>
            this.isUpgradeDispatching(lane.sessionId, { leadId, laneId: lane.id }),
        });
        if (!report) return this.#finishUsageHold(leadId);
        const started = performance.now();
        const briefing = report.kind === "lead-briefing";
        const allowed = (current: Lead) =>
          leadReportPauseAllows(current, report, this.#readyUsageHolds.has(leadId)) &&
          (briefing || this.#assignedReport(current, report));
        if (!allowed(lead)) {
          if (!report.quitLaneId) {
            if (this.registry.pruneDepartedReportSources(lead, report)) {
              this.delegationChanged();
              continue;
            }
            this.#delayReport(lead, report, now, started, {
              phase: "route",
              code: "report-authorization-changed",
            });
            continue;
          }
          this.registry.update(leadId, (current) => {
            current.reportDeliveries = current.reportDeliveries?.filter(
              ({ reportId }) => reportId !== report.reportId,
            );
          });
          continue;
        }
        const turnBlock = !briefing && !report.quitLaneId && leadAutoTurnBlock(lead);
        if (turnBlock) {
          this.pause(leadId, turnBlock);
          this.delegationChanged();
          return;
        }
        const usageHold = () =>
          leadReportUsageHold(
            this.leadLimited(leadId),
            allowManualUsage || this.#readyUsageHolds.get(leadId),
          );
        const canSend = () => {
          const current = this.registry.get(leadId);
          if (
            this.#closed ||
            !this.#enabledLead(leadId) ||
            current?.createdAt !== lead.createdAt ||
            current.deviceId !== lead.deviceId ||
            current.reason === "authorization-changed" ||
            !allowed(current) ||
            !current.reportDeliveries?.some(({ reportId }) => reportId === report.reportId) ||
            !this.#enabledReport(current, report)
          )
            return false;
          const hold = usageHold();
          if (hold) throw hold;
          return true;
        };
        try {
          const hold = usageHold();
          if (hold) {
            this.#readyUsageHolds.delete(leadId);
            const resumeWhen = hold.resumeWhen;
            const needsUser = resumeWhen === "user";
            const failure = reportFailure(hold);
            this.#delayReport(lead, report, now, started, failure);
            // This is the lead's configured usage hold, not a report delivery failure.
            if (!lead.paused && !report.quitLaneId) {
              this.pause(leadId, "usage-limit");
              this.#leadUsageHolds.set(leadId, { resumeWhen, needsUser });
              this.delegationChanged();
            }
            return;
          }
        } catch (error) {
          this.#delayReport(lead, report, now, started, reportFailure(error, "availability"));
          return this.#finishUsageHold(leadId);
        }
        let priorAttemptsRefused = false;
        try {
          if (!canSend()) return;
          const attempt = this.registry.beginReportAttempt(leadId, report, lead);
          if (!attempt) continue;
          const { delivery } = attempt;
          priorAttemptsRefused = attempt.priorAttemptsRefused;
          if (!report.quitLaneId) this.#reservingReportTurn.add(leadId);
          if (!attempt.viewStored) rememberWorkerReport(this.registry.dataDir, leadId, delivery);
          const result = this.sendReport(
            ...leadReportDeliveryArgs(
              leadId,
              lead.deviceId,
              delivery,
              canSend,
              leadReportDispatchOptions(this.registry.dataDir, lead, delivery)[0],
            ),
          );
          const merged = typeof result === "boolean" ? result : await result;
          const stillAssigned = this.registry.get(leadId)?.createdAt === lead.createdAt;
          if (
            stillAssigned &&
            this.registry.update(leadId, (current) => {
              current.reportDeliveries = current.reportDeliveries?.filter(
                ({ reportId }) => reportId !== report.reportId,
              );
              return (
                (!merged && countLeadAutoTurn(current)) ||
                report.failure?.code === "session-open-elsewhere"
              );
            })
          )
            this.delegationChanged();
          traceReportDelivery(started);
          if (!stillAssigned) return;
        } catch (error) {
          if (this.registry.get(leadId)?.createdAt !== lead.createdAt) return;
          if (priorAttemptsRefused && error instanceof LeadReportNotDispatched)
            this.registry.noteReportRefusal(report);
          const failure = reportFailure(error);
          this.#delayReport(lead, report, now, started, failure);
          if (error instanceof LeadReportUsageLimit) {
            this.#readyUsageHolds.delete(leadId);
            if (!report.quitLaneId && !this.registry.get(leadId)?.paused) {
              this.pause(leadId, "usage-limit");
              this.#leadUsageHolds.set(leadId, {
                resumeWhen: error.resumeWhen,
                needsUser: error.resumeWhen === "user",
              });
              this.delegationChanged();
            }
            return;
          }
          this.#finishUsageHold(leadId);
        } finally {
          this.#reservingReportTurn.delete(leadId);
        }
      }
    } finally {
      this.#reportPumps.finish(leadId);
    }
  }

  #delayReport(
    lead: Lead,
    report: ReportDelivery,
    now: number,
    started: number,
    failure: ReportFailure,
  ): void {
    if (this.registry.get(lead.sessionId)?.createdAt !== lead.createdAt) return;
    this.registry.delayReportDelivery(lead.sessionId, report.reportId, now, failure);
    if (report.failure?.code !== failure.code || report.failure.resumeWhen !== failure.resumeWhen)
      this.delegationChanged();
    traceReportDelivery(started, failure);
  }

  /** A device lost or changed its authorization: what it set going stops until resumed. */
  invalidateDevice(
    deviceId: string,
    source: DelegationAuthorizationSource = "legacy-device-invalidation",
  ): void {
    this.assignmentAdmissions.invalidate(deviceId);
    for (const lead of this.registry.list()) {
      if (lead.deviceId !== deviceId || lead.reason === "authorization-changed") continue;
      this.pause(lead.sessionId, "authorization-changed");
      recordDelegationAuthorizationPause(deviceId, source);
    }
  }

  roles(hiddenAssignments?: Set<string>) {
    return this.#notifications.roles(hiddenAssignments);
  }

  catalogLeadSummaries(...args: Parameters<OrchestrationNotifications["catalogLeadSummaries"]>) {
    return this.#notifications.catalogLeadSummaries(...args);
  }

  workerNotificationStatus(sessionIds: readonly string[], kind: WorkerNotificationKind) {
    return this.#notifications.workerStatus(sessionIds, kind);
  }

  status(sessionId: string): Lead | null {
    if (!this.#enabledLead(sessionId)) return null;
    const lead = this.registry.get(sessionId);
    return lead
      ? {
          ...lead,
          scope: this.#effectiveScope(lead),
          pendingReports: leadStatusReportTexts(lead),
        }
      : null;
  }

  notificationReportWait(sessionId: string, workspaceIds?: readonly string[]) {
    return this.#notifications.authorizedReportWait(sessionId, workspaceIds);
  }

  /**
   * The lead as the desktop shows it: its scope and state, and each worker's live status;
   * no report text leaves the registry.
   */
  async overview(
    sessionId: string,
    workspaceId?: string,
    authorizedWorkspaceIds?: readonly string[],
  ): Promise<Record<string, unknown> | null> {
    return leadOverview(
      this.registry,
      this.lanes,
      this.#enabledLead(sessionId),
      {
        matchesWorkspace: (lane, live) => this.#matchesAssignedWorkspace(lane, live),
        enabledProvider: (agent) => this.#enabledProvider(agent),
        readState: (id) => this.#readState(id),
        eligibility: (lane, live) =>
          this.#workerEligibility(lane.sessionId, lane.agent, "dispatch", live),
        settings: (lane, live) => this.#settingsSummary(lane, live),
        leadLimitNeedsUser: (id) => this.#leadNeedsUser(id),
        reportWait: (lead, ids) => this.#notifications.reportWait(lead, ids),
        scope: (lead, id) => this.#effectiveScope(lead, id),
        reviews: (lead, ids) => this.#reviews.overview(lead, ids),
      },
      sessionId,
      workspaceId,
      authorizedWorkspaceIds,
    );
  }

  /**
   * A lead in a terminal registers its tools through AgentKib's connection plugin, which has no
   * MCP `instructions`: what the endpoint says there leads `worker_list`'s description here.
   */
  leadToolSpecs(
    sessionId: string,
    { workerNotice = false }: { workerNotice?: boolean } = {},
  ): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> | null {
    if (!this.#enabledLead(sessionId)) return null;
    const lead = this.registry.get(sessionId);
    if (!lead) return null;
    const tools = [...this.tools(lead.scope), userTodoTool];
    if (workerNotice) tools.push(workerNotices.workerNoticeTool);
    return terminalWorkerToolSpecs(tools, lead.scope);
  }

  /**
   * The `--mcp-config` content that gives a lead session its tools, or null for any other
   * session.
   */
  async leadTools(sessionId: string): Promise<Record<string, unknown> | null> {
    return (await this.leadEndpoint(sessionId))?.mcpConfig ?? null;
  }

  canAttachTerminalLead(id: string, workspaceId: string): boolean {
    if (
      this.#closed ||
      !this.#enabledLead(id) ||
      this.lanes.session(id)?.workspaceId !== workspaceId
    )
      return false;
    const pause = this.registry.pauseReason(id);
    return pause !== undefined && pause !== "authorization-changed";
  }

  terminalLeadAttached(id: string): void {
    void this.#endpoints.revoke(id);
    void Promise.resolve()
      .then(() => this.#kickReports(id))
      .catch(() => undefined);
  }

  /** Opens or reuses the endpoint with the tool registration for the current lead scope. */
  async leadEndpoint(sessionId: string): Promise<LeadEndpoint | null> {
    if (
      this.#closed ||
      this.lanes.terminalLeadOwnsEndpoint?.(sessionId) ||
      !this.#enabledLead(sessionId)
    )
      return null;
    const lead = this.registry.get(sessionId);
    if (!lead) return null;
    const { scope } = lead;
    return this.#endpoints.open(sessionId, () => ({
      serverName: SERVER_NAME,
      instructions: leadInstructions(scope),
      tools: [...this.tools(scope), workerNotices.workerNoticeTool, userTodoTool],
      call: (name, input, callerWait) => this.call(sessionId, name, input, { callerWait }),
    }));
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#catchUp);
    this.#dispatches.close();
    this.#workerWatch.clear();
    this.#workerSamples.clear();
    this.#reportWake.clear();
    this.#notifications.clear();
    this.#endedUsageHolds.clear();
    await this.#endpoints.close();
  }

  // ---- tools -------------------------------------------------------------------------------

  /** The tools of a lead's endpoint; deciding approvals and answers only where it may. */
  tools(scope: Pick<LeadScope, "approvals" | "answers"> = {}): EndpointTool[] {
    return workerTools(scope);
  }

  call(
    leadId: string,
    name: string,
    input: Record<string, unknown>,
    options: { hostResources?: boolean; callerWait?: LeadCallerWait } = {},
  ): Promise<EndpointResult> {
    return observeWorkerTool(name, input, () => this.#call(leadId, name, input, options));
  }

  async #call(
    leadId: string,
    name: string,
    input: Record<string, unknown>,
    options: { hostResources?: boolean; callerWait?: LeadCallerWait },
  ): Promise<EndpointResult> {
    try {
      // Older CLI contexts can call names that are no longer offered.
      if (name === "worker_open" || name === "worker_close") return refuse("tool-not-offered");
      if (!this.#enabledLead(leadId)) return refuse("not-a-project-agent");
      const lead = this.registry.get(leadId);
      if (!lead) return refuse(this.registry.missingLeadToolReason(leadId));
      if (name === userTodoTool.name) return text(this.userTodos.tool(lead, input));
      const mutating = !workerToolReadOnly(name, input);
      const cancelReview =
        name === "worker_review" &&
        input.cancel === true &&
        lead.reason !== "authorization-changed";
      if (mutating && lead.paused && !cancelReview)
        return refuse("delegation-paused", { why: lead.reason });
      const reasonDetail = missingWorkerWriteArgumentReason(name, input);
      if (reasonDetail) return refuse(REMOTE_ERROR_CODES.invalidRequestDetail, { reasonDetail });
      switch (name) {
        case "worker_review": {
          const call = async () =>
            this.#reviews.tool(lead, input, (worker) => this.#lane(lead, { worker }));
          if (!mutating) return this.#authorizedWorkerRead(lead, name, call);
          const result = await call();
          if (!result.isError) this.#kickReviews();
          return result;
        }
        case "worker_notice":
          return workerNotices.applyWorkerNotice(this, lead, input);
        case "worker_list":
          return await this.#authorizedWorkerRead(lead, name, () =>
            withClaudeReadSources(() => this.#list(lead, options.hostResources !== false)),
          );
        case "worker_send":
          return await this.#send(lead, input, undefined, options.callerWait);
        case "worker_read":
          return await this.#authorizedWorkerRead(lead, name, () => this.#read(lead, input));
        case "worker_settings":
          if (Object.hasOwn(input, "role")) {
            assertWorkerRoleToolInput(input);
            return this.registry.update(leadId, (current) => {
              const lane = this.#lane(current, input);
              return text({
                accepted: true,
                role: applyWorkerRole(current, lane, input.role, "project-agent"),
              });
            });
          }
          if (mutating) return await this.#workerSettings(lead, input, true);
          return await this.#authorizedWorkerRead(lead, name, () =>
            this.#workerSettings(lead, input, false),
          );
        case "worker_stop":
          return await this.#stop(lead, input);
        case "worker_restart":
          return await this.#restart(lead, input);
        case "worker_approve":
          return await this.#approve(lead, input);
        case "worker_answer":
          return await this.#answer(lead, input);
        default:
          return refuse("unknown-tool");
      }
    } catch (error) {
      // A missing assignment or workspace grant is a
      // refusal like any other, whichever way the lead reaches its tools.
      return workerCallRefusal(error);
    }
  }

  async #authorizedWorkerRead(
    lead: Lead,
    name: "worker_list" | "worker_read" | "worker_settings" | "worker_review",
    read: () => Promise<EndpointResult>,
  ): Promise<EndpointResult> {
    const revoked = () =>
      name === "worker_list"
        ? text({ paused: true, reason: "authorization-changed", workers: [] })
        : refuse("delegation-paused", { why: "authorization-changed" });
    if (lead.reason === "authorization-changed") return revoked();
    const result = await read().catch(workerCallRefusal);
    // The authorization or the lead itself can change while its provider reads are in flight.
    const current = this.registry.get(lead.sessionId);
    if (!current || current.createdAt !== lead.createdAt || !this.#enabledLead(lead.sessionId))
      return refuse("not-a-project-agent");
    if (current.deviceId !== lead.deviceId) return refuse("delegation-paused");
    return current.reason === "authorization-changed" ? revoked() : result;
  }

  #lane(lead: Lead, input: Record<string, unknown>): Lane {
    const name = stringField(input, "worker", 48);
    const lane = lead.lanes.find((item) => item.name === name);
    if (!lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
    if (!this.#enabledProvider(lane.agent)) throw new Error("worker-agent-unsupported");
    this.#checkAssignedWorkspace(lane);
    return lane;
  }

  #checkAssignedWorkspace(lane: Lane, reason = "workspace-not-allowed"): void {
    const indexed = this.lanes.session(lane.sessionId);
    if (indexed && indexed.workspaceId !== lane.workspaceId) throw new Error(reason);
  }

  /** A user may remove a worker while its native state is being read. */
  #currentAssignment(lead: Lead, lane: Lane, delegated: boolean, review = false): Lead {
    const current = this.registry.get(lead.sessionId);
    if (!current?.lanes.some((worker) => worker.id === lane.id))
      throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
    if (!this.#enabledLead(lead.sessionId) || !this.#enabledProvider(lane.agent))
      throw new Error("worker-agent-unsupported");
    this.#checkAssignedWorkspace(lane);
    if (
      delegated &&
      ((current.paused && (!review || reviewLeadPause(current) !== undefined)) ||
        current.deviceId !== lead.deviceId)
    )
      throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    return current;
  }

  async #readState(sessionId: string, intent?: "supervision" | "send") {
    return this.#enabledLead(sessionId)
      ? readWorkerState(this.lanes, sessionId, intent)
      : { live: null, reason: REMOTE_ERROR_CODES.workerStateUnavailable };
  }

  async #state(sessionId: string, intent?: "supervision" | "send") {
    const { live, reason } = await this.#readState(sessionId, intent);
    return intent === "supervision" && reason && ACCESS_REASONS.has(reason)
      ? { status: "unavailable", reason }
      : live;
  }

  async #controlState(sessionId: string, intent?: "send") {
    const { live, reason } = await this.#readState(sessionId, intent);
    if (!live)
      throw new ProjectAgentCommandRefusal(
        reason ?? REMOTE_ERROR_CODES.workerNotControllable,
        REMOTE_ERROR_CODES.workerNotControllable,
      );
    return live;
  }

  async #healthView(lane: Lane, live: Record<string, unknown> | null) {
    if (!this.#inAssignedWorkspace(lane, live)) return {};
    const watch = this.#workerWatch.get(lane.id);
    const limit = visibleWorkerLimit(live, Date.now());
    const offline =
      offlineState(live) ?? (live?.executionMode === "claude-managed" ? watch?.offline : undefined);
    const turnId = offline || limit ? null : observedTurn(live);
    const observed =
      turnId && watch?.progress?.turnId === turnId && !workerCommands(live)
        ? await this.#state(lane.sessionId, "supervision")
        : live;
    const now = Date.now();
    const progress = this.#workerWatch.get(lane.id)?.progress;
    const queue = workerHostQueue(live);
    return {
      ...(limit ? { usageLimit: limit } : {}),
      ...(queue && { queue }),
      ...(offline
        ? {
            offline: {
              durationMs: awakeMs(now, watch?.offline?.since ?? now),
              reason: offline.reason,
            },
          }
        : {}),
      ...(turnId &&
      progress?.turnId === turnId &&
      observed &&
      observedTurn(observed) === turnId &&
      !visibleWorkerLimit(observed, now) &&
      !offlineState(observed) &&
      this.#inAssignedWorkspace(lane, observed) &&
      workerCommands(observed)?.length === 0 &&
      progress.signal === progressSignal(observed, turnId)
        ? {
            noProgressForMs: awakeMs(now, progress.since),
          }
        : {}),
    };
  }

  async #list(lead: Lead, includeHost: boolean): Promise<EndpointResult> {
    const lanes = await Promise.all(
      lead.lanes.map(async (lane) => {
        const enabled = this.#enabledProvider(lane.agent);
        const { live, reason: stateReason } = enabled
          ? await this.#readState(lane.sessionId)
          : { live: null, reason: undefined };
        const wait = deferredCodexSend(lane, live);
        const reason = !enabled
          ? "worker-agent-unsupported"
          : wait
            ? CODEX_OWNER_WAIT_REASON
            : (stateReason ?? workerToolReason(workerReason(live)));
        return {
          id: lane.id,
          view: {
            worker: lane.name,
            agent: lane.agent ?? "codex",
            session: lane.sessionId,
            status: wait?.status ?? workerStatus(live, "tool"),
            ...(reason ? { reason } : {}),
            ...(await this.#healthView(lane, live)),
            settings: await this.#settingsSummary(lane, live, lead.paused, "worker"),
            lastReport: lane.lastReport,
          },
        };
      }),
    );
    const host = includeHost ? await this.lanes.hostResources?.() : undefined;
    const current = this.registry.get(lead.sessionId);
    if (!current) return refuse("not-a-project-agent");
    const assigned = new Map(current.lanes.map((lane) => [lane.id, lane]));
    const reviews = this.#reviews.list(lead.sessionId);
    return text({
      paused: current.paused,
      ...(reviews.length && { reviews }),
      ...workerNotices.workerNoticeView(current.notice),
      ...(current.reason ? { reason: current.reason } : {}),
      workers: lanes.flatMap(({ id, view }) => {
        const lane = assigned.get(id);
        if (!lane) return [];
        const { title, role } = lane;
        return [{ ...view, title, ...(role && { role }) }];
      }),
      ...(host && { host }),
    });
  }

  #workerSession(sessionId: string): { agent: LaneAgent; workspaceId: string } {
    const summary = this.lanes.session(sessionId);
    const agent = summary?.agent;
    if (!summary || !isLaneAgent(agent)) throw new Error(REMOTE_ERROR_CODES.workerAgentUnsupported);
    this.#requireProvider(agent);
    return { agent, workspaceId: summary.workspaceId };
  }
  #newLane(name: string, sessionId: string, workspaceId: string, agent: LaneAgent): Lane {
    return {
      id: randomUUID(),
      name,
      sessionId,
      agent,
      workspaceId,
      policyId: null,
      title: null,
      createdAt: new Date().toISOString(),
      reportedTurns: [],
      lastReport: null,
    };
  }

  async #send(
    lead: Lead,
    input: Record<string, unknown>,
    review?: WorkerReview,
    callerWait?: LeadCallerWait,
  ): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const revalidate = () => {
      const current = this.#currentAssignment(lead, lane, true, !!review);
      if (review && !this.#reviews.canDispatch(current, review))
        throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
      return current;
    };
    const body = stringField(input, "text", MAX_TEXT);
    if (!body) return refuse("missing-text");
    const title = stringField(input, "title", MAX_TITLE);
    const mode = input.mode === undefined ? "queue" : input.mode;
    if (mode !== "queue" && mode !== "steer") return refuse("invalid-mode");
    let { live, reason: stateReason } = await this.#readState(lane.sessionId, "send");
    if (this.lanes.projectAgentRole) {
      const { availability } = await this.#workerEligibility(
        lane.sessionId,
        lane.agent,
        "dispatch",
        live,
      );
      if (!availability.available)
        return availability.reason === REMOTE_ERROR_CODES.workerNotControllable
          ? workerControlUnavailable(stateReason ?? workerToolReason(workerReason(live)))
          : refuse(availability.reason);
    }
    if (!live) return workerControlUnavailable(stateReason);
    let limit = workerLimit(live);
    let queue = workerHostQueue(live);
    const quotaBlocksTask = () =>
      mode !== "queue" || !(queue?.canQueue && queue.reason === "usage-limit");
    if (limit && quotaBlocksTask()) {
      revalidate();
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      const refreshed = await this.lanes
        .refreshWorkerUsageLimit?.(lane.sessionId)
        .catch(() => false);
      if (refreshed)
        ({ live, reason: stateReason } = await this.#readState(lane.sessionId, "send"));
      revalidate();
      if (!live) return workerControlUnavailable(stateReason);
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      limit = workerLimit(live);
      queue = workerHostQueue(live);
      if (limit && quotaBlocksTask() && workerLimitBlocksAfterProbe(limit, refreshed, Date.now()))
        return refuse("worker-usage-limited", {
          resetsAt: limit.resetsAt,
          continueAt: limit.continueAt,
        });
    }
    const running = workerIsRunning(workerStatus(live));
    const agent = lane.agent ?? "codex";
    const existingWait = deferredCodexSend(lane, live);
    const resumeWait =
      existingWait?.status === "paused" &&
      agent === "codex" &&
      mode === "queue" &&
      this.lanes.deferCodexSend !== undefined;
    if (existingWait && !resumeWait) {
      revalidate();
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(CODEX_OWNER_WAIT_REASON, {
        status: existingWait.status,
        requestId: existingWait.requestId,
      });
    }
    const canWait =
      resumeWait ||
      (agent === "codex" &&
        this.lanes.deferCodexSend !== undefined &&
        live.ownerWaitAvailable === true &&
        (!running ||
          (mode === "queue" &&
            live.queueEnabled !== true &&
            (codexExternalTurn(live) !== null || live.executionMode === "codex-follower"))));
    const actions = sessionProviderDeclaration(agent)?.projectAgentWorkerActions;
    if (running && mode === "steer" && !actions?.includes("steer"))
      return refuse("steer-unsupported");
    if (
      agent === "codex" &&
      !canWait &&
      (codexExternalTurn(live) || (running && live.executionMode === "codex-follower")) &&
      (!running || (mode === "queue" ? live.queueEnabled !== true : live.steerEnabled !== true))
    ) {
      revalidate();
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(
        workerReason(live) ??
          (live.activity === "compacting" ? "session-compacting" : "follower-operation-unverified"),
      );
    }
    if (lane.agent === "claude-code" && parseClaudeSlashCommand(body))
      return refuse("worker-command-unsupported");
    const queuesFollowupsOnly = actions?.includes("queue") && !actions.includes("steer");
    if (queue?.canQueue === false && (running ? mode === "queue" : queuesFollowupsOnly)) {
      revalidate();
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(REMOTE_ERROR_CODES.workerQueuePaused);
    }
    const operation = workerMessageOperation(live, mode, running, canWait, queue);
    if (review && live.workerReviewSendOnly === true && operation !== "send")
      return refuse(REMOTE_ERROR_CODES.workerRunning);
    if (operation === "send" && live.sendEnabled !== true && !canWait)
      return refuse(workerReason(live) ?? "worker-busy");
    const requestId = review?.delivery.requestId ?? randomUUID();
    const managedQueueAppend = operation === "queue-add" && live.executionMode === "claude-managed";
    const queueAppendScope =
      managedQueueAppend && typeof live.queueAppendScope === "string"
        ? live.queueAppendScope
        : null;
    if (managedQueueAppend && !queueAppendScope) {
      revalidate();
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuseWorkerQueueAppendWithoutScope(this.registry, lead, lane, requestId, live);
    }
    const generation = !review && lane.role ? workerRoleGeneration(live) : null;
    const events = generation
      ? ((await this.lanes.workerEvidenceEvents?.(lane.sessionId, 50).catch(() => [])) ?? [])
      : [];
    const current = revalidate();
    const assigned = current.lanes.find(({ id }) => id === lane.id)!;
    const { delivery, includeDescription } = workerRoleDelivery(
      assigned.roleDelivery,
      assigned.role,
      generation,
      events,
      requestId,
      operation === "send",
    );
    const task = workerTaskWithRole(body, assigned.role, current.notice, includeDescription);
    if (task.length > MAX_TEXT)
      return refuse("invalid-text", { maxLength: MAX_TEXT - (task.length - body.length) });
    const codexWorkerTurn =
      operation !== "send" && agent === "codex" && live.executionMode === "codex-managed";
    const defer = agent === "codex" && operation === "send" ? this.lanes.deferCodexSend : undefined;
    if (defer && !this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
    const request = {
      operation,
      sessionId: lane.sessionId,
      requestId,
      deviceId: lead.deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      ...(queueAppendScope && { expectedQueueAppendScope: queueAppendScope }),
      experimentalEnabled: true,
      ...(operation === "steer" || codexWorkerTurn ? { turnId: live.turnId } : {}),
      text: task,
    };
    const desktopOwnerHandoff =
      agent === "codex" && operation === "send" && live.ownerHandoff === true;
    const intent = codexWorkerTurn
      ? "codex-worker-turn"
      : desktopOwnerHandoff
        ? "desktop-owner-handoff"
        : undefined;
    const reply = await workerControl(this.registry.dataDir, request, async () => {
      const remember = this.#dispatches.registerTask(
        lead,
        assigned,
        request,
        title,
        body.length,
        delivery,
        review ? revalidate : undefined,
      );
      if (!remember) return workerTaskRegistrationFailure;
      if (!resumeWait) remember();
      if (defer)
        return defer.call(
          this.lanes,
          request,
          codexWorkerSendOwner(lead, lane),
          desktopOwnerHandoff,
          ...(resumeWait || callerWait
            ? [{ beforeNewSend: resumeWait ? remember : undefined, callerWait }]
            : []),
        );
      if (intent) return this.lanes.control(request, intent);
      if (operation === "send" && queuesFollowupsOnly)
        return this.lanes.control(request, undefined, undefined, revalidate);
      return this.lanes.control(request);
    });
    const { result } = reply;
    if (result.controlOutcome === "not-dispatched")
      preserveWorkerOutcome(() =>
        this.registry.discardUnstartedWorkerTask(lead.sessionId, lane.id, request.requestId),
      );
    const waiting =
      result.accepted && isObject(reply.raw) && reply.raw.status === "waiting-for-owner";
    this.#dispatches.initial(request, result, isObject(reply.raw) ? reply.raw.status : undefined);
    if (result.accepted && !waiting && operation === "send") this.#clearStall(lane.id, null);
    recordWorkerControl(
      this.registry,
      lead.sessionId,
      lane.id,
      "send",
      request.requestId,
      waiting ? CODEX_OWNER_WAIT_REASON : result.controlOutcome,
    );
    return workerControlText(result, {
      operation,
      ...(waiting && { status: "waiting-for-owner", reason: CODEX_OWNER_WAIT_REASON }),
    });
  }
  async #read(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    if (Object.hasOwn(input, "requestId"))
      return readWorkerSendReceipt(this, lead, lane, input.requestId);
    const limit = Number.isSafeInteger(input.limit)
      ? Math.min(10, Math.max(1, Number(input.limit)))
      : 3;
    let replies: Array<{ turn: unknown; text: string }> = [];
    let repliesReason: ReturnType<typeof workerToolReason>;
    const started = performance.now();
    try {
      replies = (await this.lanes.events(lane.sessionId, 50))
        .filter((event) => event.kind === "agent-message" && typeof event.content === "string")
        .slice(-limit)
        .map((event) => ({
          turn: event.turn_id ?? null,
          text: bounded(String(event.content), MAX_REPLY),
        }));
    } catch (error) {
      repliesReason = workerToolReason(error) ?? REMOTE_ERROR_CODES.workerHistoryReadFailed;
      traceWorkerFailure("worker-history-read", started, repliesReason);
    }
    const { live, reason: stateReason } = await this.#readState(lane.sessionId);
    const health = await this.#healthView(lane, live);
    const settings = await this.#settingsSummary(lane, live, lead.paused, "worker");
    const current = this.#currentAssignment(lead, lane, false);
    const currentLane = current.lanes.find(({ id }) => id === lane.id);
    const waiting = live ? waitingItems(live, current.scope) : [];
    const wait = deferredCodexSend(lane, live);
    const reason = wait
      ? CODEX_OWNER_WAIT_REASON
      : (stateReason ?? workerToolReason(workerReason(live)));
    return text({
      worker: lane.name,
      agent: lane.agent ?? "codex",
      status: wait?.status ?? workerStatus(live, "tool"),
      ...(reason ? { reason } : {}),
      ...health,
      settings,
      title: currentLane?.title ?? null,
      ...(currentLane?.role && { role: currentLane.role }),
      waitingForUser: waiting,
      replies,
      ...(repliesReason ? { repliesReason } : {}),
    });
  }

  async #settingsSummary(
    lane: Lane,
    live: Record<string, unknown> | null,
    paused = false,
    source?: "worker",
  ) {
    if (!this.#inAssignedWorkspace(lane, live)) return undefined;
    const read = this.lanes.sessionSettings;
    const raw =
      live && read
        ? await this.#settingsReads.summary(
            lane.sessionId,
            live,
            source,
            async () =>
              (await this.lanes.sessionSettingsSummary?.(lane.sessionId, source)) ??
              read({ operation: "settings-state", sessionId: lane.sessionId }),
          )
        : null;
    if (!this.#inAssignedWorkspace(lane, live)) return undefined;
    const { settings } = projectWorkerSettings(
      lane.agent ?? "codex",
      live,
      raw,
      workerStatus(live),
    );
    return delegatedWorkerSettings(settings, paused);
  }

  async #workerSettings(lead: Lead, input: Record<string, unknown>, changing: boolean) {
    const change = workerSettingsInput(input);
    const lane = this.#lane(lead, input);
    const route = this.lanes.sessionSettings;
    const live = await this.#controlState(lane.sessionId);
    if (!this.#inAssignedWorkspace(lane, live))
      return refuse(REMOTE_ERROR_CODES.workerNotControllable);
    const status = workerStatus(live);
    if (changing) assertWorkerSettingsMutation(live, status);
    if (!route) return refuse("worker-settings-unavailable");
    const session = { sessionId: lane.sessionId };
    const agent = lane.agent ?? "codex";
    this.#currentAssignment(lead, lane, changing);
    let raw = await route({ operation: "settings-state", ...session });
    const current = this.#currentAssignment(lead, lane, changing);
    let view = projectWorkerSettings(agent, live, raw, status);
    if (
      current.deviceId === lead.deviceId &&
      !current.paused &&
      status === "idle" &&
      !view.options.models.length &&
      sessionProviderCapabilities(agent)?.models.prepare === true &&
      isObject(raw) &&
      raw.available === true &&
      view.expected.revision !== undefined &&
      view.expected.runtimeBootId
    ) {
      raw = await route({
        operation: "settings-prepare",
        ...session,
        deviceId: lead.deviceId,
        runtimeBootId: view.expected.runtimeBootId,
        expectedRevision: view.expected.revision,
        experimentalEnabled: true,
      });
      view = projectWorkerSettings(agent, live, raw, status);
    }
    if (!changing) {
      const allowed = this.#currentAssignment(lead, lane, false);
      if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      const settings = delegatedWorkerSettings(view.settings, allowed.paused);
      return text({
        agent,
        settings,
        writable: {
          modelId: settings.editable && view.canEdit.model,
          reasoningEffort: settings.editable && view.canEdit.effort,
          serviceTierId: settings.editable && view.canEdit.serviceTier,
        },
        options: view.options,
      });
    }

    const latest = await this.#controlState(lane.sessionId);
    this.#currentAssignment(lead, lane, true);
    if (!this.#inAssignedWorkspace(lane, latest))
      return refuse(REMOTE_ERROR_CODES.workerNotControllable);
    const latestStatus = workerStatus(latest);
    assertWorkerSettingsMutation(latest, latestStatus);
    const patch = workerSettingsPatch(change, view);
    if (!view.settings.editable || latestStatus !== "idle" || latest.activity === "compacting")
      return refuse("worker-settings-unavailable");
    const { revision, runtimeBootId, writeScope } = view.expected;
    if (
      revision === undefined ||
      latest.revision !== revision ||
      (runtimeBootId && latest.runtimeBootId && latest.runtimeBootId !== runtimeBootId)
    )
      return refuse("stale-or-disabled-control");
    // The Provider guards the same revision until dispatch, including any racing native turn.
    const request = {
      operation: "settings",
      ...session,
      sessionId: lane.sessionId,
      ...patch,
      requestId: randomUUID(),
      deviceId: lead.deviceId,
      expectedRevision: revision,
      experimentalEnabled: true,
      ...(runtimeBootId ? { runtimeBootId } : {}),
      ...(writeScope ? { expectedSettingsScope: writeScope } : {}),
    };
    const { result } = await workerControl(this.registry.dataDir, request, () => route(request));
    this.#settingsReads.invalidate(lane.sessionId);
    return workerControlText(result);
  }

  #decisionScope(lead: Lead, lane: Lane) {
    const current = this.#currentAssignment(lead, lane, true);
    if (leadHasOccupiedReports(current)) throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    return current.scope;
  }

  /** Decides an approval where the provider offers a single-use choice and the user delegated it. */
  async #approve(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const id = stringField(input, "approval", 256);
    const decision = input.decision;
    if (!id) return refuse("missing-approval");
    if (decision !== "accept" && decision !== "decline") return refuse("invalid-decision");
    const live = await this.#controlState(lane.sessionId);
    const item = waitingItems(live, this.#decisionScope(lead, lane)).find(
      (entry) => entry.kind === "approval" && entry.id === id,
    );
    if (!item) return refuse("approval-not-waiting");
    if (!item.youMayDecide) return refuse("approval-not-delegated", { approval: item.approval });
    const approval = (live.approvals as unknown[])
      .filter(isObject)
      .find((entry) => String(entry.requestId) === id)!;
    const delegated = delegatedApproval(live, approval);
    if (!delegated) return refuse("approval-not-delegated");
    return this.#decide(
      lead,
      lane,
      "approve",
      {
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        turnId: approval.turnId,
        approvalId: approval.requestId,
        decision: delegated[decision],
      },
      approval,
      () => {
        if (!this.#decisionScope(lead, lane).approvals?.includes(delegated.kind))
          throw new Error(REMOTE_ERROR_CODES.approvalNotDelegated);
      },
    );
  }

  async #answer(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const id = stringField(input, "question", 256);
    if (!id) return refuse("missing-question");
    const given = input.answers;
    if (
      !isObject(given) ||
      Object.keys(given).length > 32 ||
      Object.values(given).some(
        (value) => typeof value !== "string" || !value.trim() || value.length > 4000,
      )
    )
      return refuse("invalid-answers");
    const live = await this.#controlState(lane.sessionId);
    const item = waitingItems(live, this.#decisionScope(lead, lane)).find(
      (entry) => entry.kind === "question" && entry.id === id,
    );
    if (!item) return refuse("question-not-waiting");
    if (!item.youMayDecide) return refuse("question-not-delegated");
    const question = (live.questions as unknown[])
      .filter(isObject)
      .find((entry) => String(entry.requestId) === id)!;
    return this.#decide(
      lead,
      lane,
      "answer",
      {
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        turnId: question.turnId,
        questionId: question.requestId,
        answers: Object.fromEntries(
          Object.entries(given).map(([questionId, answer]) => [questionId, [answer as string]]),
        ),
      },
      question,
      () => {
        if (this.#decisionScope(lead, lane).answers !== true)
          throw new Error(REMOTE_ERROR_CODES.questionNotDelegated);
      },
    );
  }

  async #decide(
    lead: Lead,
    lane: Lane,
    operation: "approve" | "answer",
    fields: Record<string, unknown>,
    interaction: Record<string, unknown>,
    beforeDispatch: () => void,
  ): Promise<EndpointResult> {
    const request = {
      operation,
      sessionId: lane.sessionId,
      requestId: randomUUID(),
      deviceId: lead.deviceId,
      experimentalEnabled: true,
      ...fields,
    };
    return workerDecisionResult(this.registry, lead.sessionId, lane.id, request, () =>
      this.lanes.control(request, undefined, interaction, beforeDispatch),
    );
  }

  async #stop(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const result = await this.#stopLane(lead, this.#lane(lead, input), lead.deviceId, true);
    return workerControlText({
      controlOutcome: result.accepted ? "accepted" : "not-dispatched",
      ...result,
    });
  }

  #restartUserOnly(lead: Lead, lane: Lane): EndpointResult {
    this.#report(
      lead.sessionId,
      lane,
      "restart:user-only",
      workerReport(lane, "requires user action to reconnect or restart this session."),
      { kind: "restart-user-only", requiresUser: true, reasonCode: "worker-restart-user-only" },
    );
    return refuse("worker-restart-user-only");
  }

  #restartRateLimit(lead: Lead, lane: Lane, retryAt: number): EndpointResult {
    this.#report(
      lead.sessionId,
      lane,
      `restart:limit:${retryAt}`,
      workerReport(lane, "reached three restart attempts in the last hour. Requires user action."),
      {
        kind: "restart-rate-limit",
        requiresUser: true,
        reasonCode: "worker-restart-rate-limit",
        meta: { retryAt: new Date(retryAt).toISOString() },
      },
    );
    return refuse("worker-restart-rate-limit", { retryAt });
  }

  async #restart(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const { live, reason: stateReason } = await this.#readState(lane.sessionId);
    this.#currentAssignment(lead, lane, true);
    if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
    if (externalWorker(live) || (!live && this.#workerWatch.get(lane.id)?.terminal))
      return this.#restartUserOnly(lead, lane);
    if (
      !sessionProviderDeclaration(lane.agent ?? "codex")?.projectAgentWorkerActions?.includes(
        "restart",
      ) ||
      !this.lanes.restart
    )
      return refuse("worker-restart-unsupported");
    if (
      !live ||
      typeof live.runtimeBootId !== "string" ||
      !live.runtimeBootId ||
      typeof live.revision !== "number" ||
      !Number.isSafeInteger(live.revision) ||
      live.revision < 0
    )
      return workerControlUnavailable(stateReason);
    if (this.#workerRestarts.has(lane.sessionId)) return refuse("worker-restart-in-progress");

    const { pending, retryAt: initialRetryAt } = this.registry.workerRestartWindow(lane.sessionId);
    if (pending) {
      const settled = settledWorkerRestart(this.registry.dataDir, pending, lane);
      if (!settled) return unknownWorkerRestart(pending.requestId);
      this.registry.finishWorkerRestart(lead.sessionId, lane, pending.requestId, settled);
    }
    const retryAt = pending
      ? this.registry.workerRestartWindow(lane.sessionId).retryAt
      : initialRetryAt;
    if (retryAt !== null) return this.#restartRateLimit(lead, lane, retryAt);

    const request: WorkerRestartRequest = {
      sessionId: lane.sessionId,
      workspaceId: lane.workspaceId,
      requestId: randomUUID(),
      deviceId: lead.deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      turnId: typeof live.turnId === "string" && live.turnId ? live.turnId : null,
      experimentalEnabled: true,
    };
    this.#workerRestarts.add(lane.sessionId);
    let reserved = false;
    let laterRetry: number | null = null;
    let pendingRequestId: string | undefined;
    let outcome: WorkerRestartResult;
    try {
      outcome = await this.lanes.restart(request, () => {
        if (this.#closed) throw new Error(REMOTE_ERROR_CODES.workerNotControllable);
        this.#currentAssignment(lead, lane, true);
        if (!this.#inAssignedWorkspace(lane)) throw new Error("workspace-not-allowed");
        if (reserved) return;
        const window = this.registry.reserveWorkerRestart(
          lead.sessionId,
          lane,
          lead.deviceId,
          request.requestId,
        );
        if (window.pending) {
          pendingRequestId = window.pending.requestId;
          throw new Error("worker-restart-outcome-unknown");
        }
        if (window.retryAt !== null) {
          laterRetry = window.retryAt;
          throw new Error("worker-restart-rate-limit");
        }
        reserved = true;
      });
    } catch (error) {
      outcome = {
        accepted: false,
        controlOutcome: reserved ? "unknown" : "not-dispatched",
        reason: error instanceof Error ? error.message : "worker-restart-failed",
      };
    } finally {
      this.#workerRestarts.delete(lane.sessionId);
    }
    if (laterRetry !== null) return this.#restartRateLimit(lead, lane, laterRetry);
    if (pendingRequestId) return unknownWorkerRestart(pendingRequestId);
    if (outcome.reason === "worker-restart-user-only") return this.#restartUserOnly(lead, lane);
    const result = outcome.controlOutcome;
    const reason = workerToolReason(outcome.reason);
    if (reserved) {
      preserveWorkerOutcome(() =>
        this.registry.finishWorkerRestart(lead.sessionId, lane, request.requestId, result),
      );
      const report =
        result === "accepted"
          ? "restart action accepted. Check the Worker before sending further work."
          : result === "unknown"
            ? "restart outcome is unknown. AgentKib will verify the writer before another attempt."
            : `restart was refused${reason ? ` (${reason})` : ""}.`;
      preserveWorkerOutcome(() =>
        this.#report(
          lead.sessionId,
          lane,
          `restart:${request.requestId}`,
          workerReport(lane, report),
          {
            kind: "restart-result",
            outcome: result,
            requiresUser: false,
            reasonCode: reason ?? undefined,
          },
        ),
      );
    } else if (result === "unknown") {
      preserveWorkerOutcome(() =>
        this.#report(
          lead.sessionId,
          lane,
          "restart:unconfirmed-control",
          workerReport(
            lane,
            "has an unconfirmed control outcome. AgentKib will check the session owner.",
          ),
          {
            kind: "restart-result",
            outcome: "unconfirmed-control",
            requiresUser: false,
            reasonCode: "control-outcome-unconfirmed",
          },
        ),
      );
    }
    if (outcome.accepted && reserved)
      return workerControlText({
        accepted: true,
        controlOutcome: "accepted",
        requestId: request.requestId,
      });
    return refuse(
      reason ?? (result === "unknown" ? "control-outcome-unconfirmed" : "worker-restart-failed"),
      {
        requestId: outcome.requestId ?? request.requestId,
        ...(result === "unknown" ? { outcome: "unknown" } : {}),
      },
    );
  }

  /** Stops a lane's turn in a device's name: the lead's, or the person's from the panel. */
  async #stopLane(
    lead: Lead,
    lane: Lane,
    deviceId: string,
    delegated = false,
  ): Promise<WorkerStopResult> {
    const { live, reason: stateReason } = await this.#readState(lane.sessionId);
    const wait = deferredCodexSend(lane, live);
    if (wait) {
      this.#currentAssignment(lead, lane, delegated);
      if (!this.#inAssignedWorkspace(lane, live))
        return workerStopRefusal(
          "workspace-not-allowed",
          REMOTE_ERROR_CODES.projectAgentFailed,
          delegated,
        );
      const cancelled = await this.lanes
        .cancelDeferredCodexSend?.(codexWorkerSendOwner(lead, lane, deviceId), wait.requestId)
        .catch((error: unknown) => ({ error }));
      if (cancelled === "dismissed" || typeof cancelled === "object")
        return workerStopCancellationUnknown(wait.requestId, cancelled, delegated);
      if (!cancelled)
        return workerStopRefusal(
          "codex-owner-wait-not-cancelled",
          REMOTE_ERROR_CODES.projectAgentFailed,
          delegated,
        );
      recordWorkerControl(
        this.registry,
        lead.sessionId,
        lane.id,
        "stop",
        wait.requestId,
        "cancelled",
      );
      return { accepted: true, requestId: wait.requestId, cancelled: true };
    }
    if (!live || typeof live.turnId !== "string" || live.stopEnabled !== true) {
      const { availability } = await this.#workerEligibility(
        lane.sessionId,
        lane.agent,
        "dispatch",
        live,
      );
      const reason = availability.available
        ? REMOTE_ERROR_CODES.workerNotRunning
        : availability.reason;
      const specific =
        availability.available || reason === REMOTE_ERROR_CODES.workerNotControllable
          ? (stateReason ?? reason)
          : reason;
      return workerStopRefusal(specific, reason, delegated);
    }
    this.#currentAssignment(lead, lane, delegated);
    const request = {
      operation: "stop",
      sessionId: lane.sessionId,
      requestId: randomUUID(),
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      turnId: live.turnId,
    };
    const { raw, result } = await workerControl(this.registry.dataDir, request, () =>
      this.lanes.control(request),
    );
    recordWorkerControl(
      this.registry,
      lead.sessionId,
      lane.id,
      "stop",
      request.requestId,
      result.controlOutcome,
    );
    return workerStopPanelResult(raw, result, delegated);
  }
}

export { mergeMcpConfigs } from "./orchestration-endpoint";
