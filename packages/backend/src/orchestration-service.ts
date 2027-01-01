import {
  delegatedAcpRestartHost,
  finishDelegatedAcpRestart,
  issueDelegatedAcpRestart,
} from "./managed/effect-handoff";
import type { WorkerQuotaAuthority } from "./sessions/lane-observer";
import {
  enqueueLeadReportDraft,
  orderLeadReportDraft,
  sealLeadReportDraft,
} from "./orchestration/lead-report-drafts";
import { mutateLeadReport } from "./orchestration/lead-report-commit";
import {
  needsColdCodexProof,
  retainColdQuotaPause,
  type LeadUsageHold,
} from "./orchestration/codex-quota-recovery";
import { PROJECT_AGENT_HOST_PLATFORM } from "./project-agent-platform";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import type { LeadTransferHandoff } from "./orchestration/lead-transfer-handoff";
import {
  CODEX_OWNER_WAIT_REASON,
  codexWorkerSendOwner,
  deferredCodexSend,
  type LaneHost,
} from "./orchestration/lane-host";
import {
  captureCodexFollowerApproval,
  captureCodexFollowerStop,
  type CodexFollowerApprovalSelection,
} from "./sessions/follower-approval-selection";
import {
  captureWorkerAuthority,
  prepareWorkerStop,
  prepareWorkerDecision,
  workerEffectSource,
} from "./orchestration/worker-effect";
import { recordCodexWorkerEntryRefusal } from "./orchestration/codex-worker-entry-refusal";
import {
  readActiveWorkerSnapshot,
  type ActiveWorkerSnapshot,
} from "./orchestration/active-worker-snapshot";
import { authorizeWorkerRead, deliverWorkerRead } from "./orchestration/worker-read-delivery";
import {
  captureWorkerRead,
  hasWorkerReadSnapshot,
  projectWorkerList,
  readWorkerListLane,
  readWorkerReplies,
  usesScopedWorkerRead,
} from "./orchestration/worker-reads";
import type { LeadCallerWait } from "./orchestration/caller-wait";
import { LeadCallerAbandonedError } from "./orchestration/lead-caller-abandoned";
export type { LaneHost } from "./orchestration/lane-host";
import { LeadReportTransfers } from "./orchestration/lead-report-transfer";
import type { BriefingEvidence } from "./orchestration/lead-transfer-briefing";
import { leadReportDispatchOptions } from "./orchestration/lead-report-identities";
import { queuedLeadReportAuthority } from "./orchestration/queued-lead-report";
import { LeadReportPumps } from "./orchestration/lead-report-pumps";
import {
  leadReportDeliveryArgs,
  reportDeliveryBoundary,
  removeUnauthorizedQuitReport,
  type SendLeadReport,
} from "./orchestration/lead-report-wait";
import { LeadEndpointRegistry } from "./orchestration-lead-endpoints";
import { userTodoTool } from "./orchestration/user-todo-input";
import { UserTodoService } from "./orchestration/user-todo-service";
import { completeSessionDeletion } from "./orchestration/session-deletion";
import { leadOverview } from "./orchestration/lead-overview";
import type { DatabaseSync } from "node:sqlite";
import {
  initializeLeadResumePersistence,
  LeadResumeGuards,
  type ProtectedReportWrite,
  type LeadResumeAuthority,
  type ProtectedLeadResume,
} from "./orchestration/lead-resume-guard";
import { resumeLeadResult } from "./orchestration/lead-resume-request";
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
import { randomUUID } from "node:crypto";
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
import type { ProviderRoleFacts } from "./agents/project-agent-role-adapters";
import {
  boundRoleProbe,
  externalWorker,
  leadEligibility,
  readWorkerEligibility,
  readWorkerRole,
} from "./project-agent-eligibility";
import { reviewLeadPause, type WorkerReview } from "./worker-review/model";
import { WorkerReviewRuntime } from "./worker-review/runtime";
import {
  ActiveAssignmentAdmissions,
  assignmentWorkspaceAccess,
  createWorkerLane,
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
  leadStatusReportTexts,
  leadReportPauseAllows,
  nextReportWindow,
  openReportBatch,
  sealDueReportWindows,
  selectLeadReportForDispatch,
  queueHeldReports,
  recordQuitReport,
  recordReports,
  ReportWakeTimers,
  reportFailure,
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
import { createLiveReportDetailsAppender } from "./orchestration/lead-report-live-details";
import { findDeferredCodexAssignment } from "./orchestration/deferred-codex-assignment";
import { readyReportKeysByLane, type reportKeyWriter } from "./orchestration-report-keys";
import {
  LeadUsageCycles,
  type TerminalUsageObservation,
  type UsageReadiness,
  type UsageRecovery,
} from "./orchestration/lead-usage-cycles";
import { WorkerQuotaReports } from "./orchestration/worker-quota-reports";
import { superviseWorker, workerHealthView } from "./orchestration/worker-supervision-state";
import {
  attributeTurnReport,
  MAX_REPLY,
  turnReport,
  workerReport,
  workerRestartAttention,
  type LaneReport,
} from "./orchestration-report-content";
export { workerReport } from "./orchestration-report-content";
import { workerTaskTerminalKey, workerTaskUnknownKey } from "./orchestration-worker-task-recovery";
import {
  readWorkerSendReceipt,
  refuseWorkerQueueAppendWithoutScope,
  sendReceiptScope,
} from "./orchestration/worker-send-receipt";
import { observeWorkerSendReceipt } from "./orchestration/worker-receipt-observation";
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
import { currentWorkerSendRequestId } from "./control-delivery-trace";
import { assertWorkerDispatchProvider } from "./orchestration/worker-send-admission";
import { preserveWorkerUnknown } from "./orchestration/worker-unknown-preservation";
import {
  matchesAssignedWorkspace,
  WorkerAdmissionObservation,
} from "./orchestration/worker-admission-observation";
import {
  workerWorkspaceFacts,
  workerWorkspaceMismatchForLaneHost,
} from "./orchestration/worker-workspace-refusal";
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
  codexExternalTurn,
  stringField,
  isObject,
  reasonCode,
  ACCESS_REASONS,
  workerHostQueue,
  workerIsRunning,
  workerLimit,
  workerLimitBlocksAfterProbe,
  workerMessageOperation,
  workerReason,
  workerStatus,
  type WorkerWatch,
} from "./orchestration-worker-state";

import type {
  LaneEndedTurn,
  WorkerObserver,
  WorkerRestartRequest,
  WorkerRestartResult,
  DeferredCodexSendOwner,
  DeferredCodexSendResult,
} from "./orchestration/worker-runtime-types";
export type {
  LaneTurnEnd,
  LaneEndedTurn,
  WorkerObserver,
  WorkerRestartRequest,
  WorkerRestartResult,
  DeferredCodexSendOwner,
  DeferredCodexSendResult,
} from "./orchestration/worker-runtime-types";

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
/** The default 10-minute silence threshold gives commands one hour before a note. */
const LONG_COMMAND_FACTOR = 6;
/** Pauses that end when the person sends the lead a message (`userSpoke`). */
const RESUMED_BY_MESSAGE = new Set(["auto-turn-limit", "auto-turn-runaway", "usage-limit"]);

const text = (value: unknown) => ({ text: JSON.stringify(value) });

/** What decides which tools a lead has: whether it may decide approvals, and which, or answers. */
const toolSetOf = (scope: Pick<LeadScope, "approvals" | "answers">) =>
  JSON.stringify([[...(scope.approvals ?? [])].sort(), scope.answers === true]);

export class OrchestrationService {
  readonly registry: LeadRegistry;
  readonly userTodos: UserTodoService;
  readonly workerAdmission: WorkerAdmissionObservation;
  #reviews: WorkerReviewRuntime;
  readonly assignmentAdmissions = new ActiveAssignmentAdmissions();
  #resumeGuards = new LeadResumeGuards();
  #endpoints = new LeadEndpointRegistry();
  #interventions = new Map<string, number>();
  #workerWatch = new Map<string, WorkerWatch>();
  #appendLiveReportDetails = createLiveReportDetailsAppender(
    (agent) => this.#enabledProvider(agent),
    (lane) => matchesAssignedWorkspace(this.lanes, lane),
    (laneId) => this.#workerWatch.get(laneId),
  );
  #quotaReports = new WorkerQuotaReports();
  #settingsReads = new WorkerSettingsReads();
  #workerSamples = new Map<string, WorkerSample>();
  #reportWake = new ReportWakeTimers((leadId) => this.#kickReports(leadId));
  #notifications: OrchestrationNotifications;
  #reportPumps = new LeadReportPumps();
  #reportTransfers?: LeadReportTransfers;
  #dispatches: WorkerDispatchLedger;
  #reservingReportTurn = new Set<string>();
  #usageCycles: LeadUsageCycles;
  #workerRestarts = new Set<string>();
  #closed = false;
  #catchUp: ReturnType<typeof setInterval> | undefined;
  #catchingUp: Promise<void> | undefined;
  #missingTerminalSamples = new Map<string, number>();
  /** Usage-limit holds observed in this host run. */
  #leadUsageHolds = new Map<string, LeadUsageHold>();
  #workspaceRefusal: ReturnType<typeof workerWorkspaceMismatchForLaneHost>;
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
    this.#usageCycles = new LeadUsageCycles(this.registry);
    this.#workspaceRefusal = workerWorkspaceMismatchForLaneHost(lanes, bootId);
    this.workerAdmission = new WorkerAdmissionObservation(this.registry, lanes, () => {
      void (this.#catchingUp ?? Promise.resolve())
        .finally(() => this.catchUp())
        .catch(() => undefined);
    });
    this.#dispatches = new WorkerDispatchLedger(this.registry, lanes.dispatchHistoryChanged, true);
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
      (lead) => {
        if (this.#usageCycles.ready(lead.sessionId)) this.#sortUsageReports(lead);
      },
    );
    this.#notifications = new OrchestrationNotifications({
      leads: () => this.registry.list(),
      lead: (id) => this.registry.get(id),
      workspace: (id) => this.lanes.session(id)?.workspaceId,
      leadEnabled: (id) => this.#enabledLead(id),
      workerEnabled: (agent) => this.#enabledProvider(agent),
      matchesAssignedWorkspace: (lane) => matchesAssignedWorkspace(this.lanes, lane),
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
    initializeLeadResumePersistence(this.registry, lanes.resumeAffiliations !== undefined);
    try {
      for (const lead of this.registry.list()) {
        if (!lead.paused) this.#reportWake.schedule(lead.sessionId, nextReportWindow(lead));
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
        readWorkerEligibility(this.lanes, id, this.#workerSession(id).agent, "assign"),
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
        return {
          ...summary,
          id,
          verifyAssignment: role.verifyAssignment,
          bindAssignment: role.bindAssignment,
          identityFacts: role.identityFacts,
        };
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
    const register = async () => {
      admission?.throwIfAborted();
      verifyProject();
      await Promise.all(
        candidates.map(async (worker) => {
          const refreshed = await worker.verifyAssignment?.();
          if (refreshed) worker.identityFacts = refreshed;
        }),
      );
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
            while (names.has(`worker-${number}`)) number++;
            const name = `worker-${number++}`;
            const lane = createWorkerLane(name, worker.id, worker.workspaceId, worker.agent);
            if (worker.identityFacts) {
              const bound = worker.bindAssignment?.(deviceId, lane.id);
              if (worker.bindAssignment && !bound)
                throw new Error(REMOTE_ERROR_CODES.workerProbeFailed);
              worker.identityFacts = bound ?? worker.identityFacts;
            }
            return lane;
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
    this.#usageCycles.remove(sessionId);
    this.#reportWake.schedule(sessionId);
    this.#notifications.remove(sessionId);
    this.workerAdmission.reset(sessionId);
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
    this.workerAdmission.reset(sessionId, laneId);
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
        sealLeadReportDraft(lead, report, (batch) =>
          this.#appendLiveReportDetails(lead, keys, batch),
        );
      lead.paused = true;
      lead.reason = reason;
      if (reason === "user-paused" && resumeOnMessage) lead.resumeOnMessage = true;
      else delete lead.resumeOnMessage;
      return structuredClone(lead);
    });
    this.#reportWake.schedule(sessionId);
    if (reason !== "usage-limit") {
      if (this.#leadUsageHolds.get(sessionId)?.coldUntil === undefined)
        this.#leadUsageHolds.delete(sessionId);
      this.#usageCycles.invalidate(sessionId);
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
    assertAuthorization?: (lead: Lead) => void,
    protectedResume?: ProtectedLeadResume,
  ): Lead {
    this.#requireProvider(this.lanes.session(sessionId)?.agent);
    const hold = this.#leadUsageHolds.get(sessionId);
    let committed: Lead | undefined;
    const update = (protectedWrite?: ProtectedReportWrite) =>
      this.registry.updateReports(
        sessionId,
        (lead, keys, _database, scope = this.#effectiveScope(lead, workspaceId)) => {
          assertAuthorization?.(lead);
          requireLeadWorkspaces(scope, authorizedWorkspaceIds);
          lead.scope = scope;
          if (
            (lead.reason === "usage-limit" || hold?.coldUntil !== undefined) &&
            needsColdCodexProof(this.lanes, sessionId, hold)
          ) {
            lead.deviceId = deviceId;
            return retainColdQuotaPause(lead);
          }
          const report = openReportBatch(lead);
          if (report && lead.paused)
            sealLeadReportDraft(lead, report, (batch) =>
              this.#appendLiveReportDetails(lead, keys, batch),
            );
          mutateLeadReport(lead, "resume", () =>
            restoreParkedProviderReports(lead, (agent) => this.#enabledProvider(agent)),
          );
          if (lead.reason === "usage-limit") this.#sortUsageReports(lead);
          else
            mutateLeadReport(lead, "resume", () =>
              queueHeldReports(lead, (entry) => this.#enabledReport(lead, entry)),
            );
          lead.paused = false;
          lead.reason = null;
          delete lead.resumeOnMessage;
          mutateLeadReport(lead, "resetCount", () => clearLeadAutoTurns(lead));
          // Whoever resumes now answers for what the lead does.
          lead.deviceId = deviceId;
          addLeadRecord(lead, "resume", null, null, "resumed");
          if (protectedResume)
            committed = structuredClone({ ...lead, revision: lead.revision + 1 });
        },
        protectedResume ? REMOTE_ERROR_CODES.staleState : undefined,
        protectedWrite,
      );
    const recheckQuota = protectedResume
      ? this.#resumeGuards.commit(
          this.registry,
          this.lanes.resumeAffiliations,
          protectedResume,
          (lead, id) => !!this.#resumeWorkspace(lead, id),
          update,
        )
      : update();
    this.#leadUsageHolds.delete(sessionId);
    this.#usageCycles.invalidate(sessionId);
    this.workerAdmission.reset(sessionId);
    this.lanes.resumeDueUsageLimit?.(sessionId);
    if (recheckQuota) void this.#checkReportRecovery(sessionId, undefined).catch(() => undefined);
    else this.#kickReports(sessionId, Date.now(), "manual");
    this.#kickReviews();
    return committed ?? this.registry.get(sessionId)!;
  }

  #resumeWorkspace(lead: Lead, workspace: string | undefined) {
    const hold = this.#leadUsageHolds.get(lead.sessionId);
    if (
      !workspace ||
      !this.#enabledLead(lead.sessionId) ||
      (hold?.coldUntil !== undefined && needsColdCodexProof(this.lanes, lead.sessionId, hold)) ||
      lead.lanes.some((lane) => !matchesAssignedWorkspace(this.lanes, lane))
    )
      return;
    return workspace;
  }

  resumeResult(
    sessionId: string,
    deviceId: string,
    authorizedWorkspaceIds?: readonly string[],
    workspaceId?: string,
    protectedResume?: ProtectedLeadResume,
  ) {
    return resumeLeadResult(
      this,
      sessionId,
      deviceId,
      authorizedWorkspaceIds,
      workspaceId,
      protectedResume,
    );
  }

  terminalUsageObserved(sessionId: string, source: TerminalUsageObservation) {
    if (this.#closed || !source.current()) return;
    this.#usageCycles.observe(sessionId, source);
    if (source.recovered) return this.limitEnded(sessionId, source);
    if (!source.paused) return;
    const lead = this.registry.observeLead(sessionId);
    if (lead && !lead.paused) this.pause(sessionId, "usage-limit");
  }

  /** Release eligible reports and resume collaboration after a native quota update. */
  limitEnded(sessionId: string, source?: TerminalUsageObservation): Promise<void> | void {
    const owner = this.registry.leadOfLane(sessionId);
    if (owner && !source) {
      const sample = this.#workerSamples.get(owner.lane.id);
      if (sample) sample.quotaEnded = true;
      this.#quotaReports.end(this.registry, owner);
      this.#kickReviews();
    }
    if (this.registry.get(sessionId)?.reason !== "usage-limit") {
      if (!source && !this.#usageCycles.hasTerminal(sessionId))
        this.#kickReports(sessionId, Date.now(), "limit-ended");
      return;
    }
    return this.#usageCycles
      .scanEnded(sessionId, source, () => this.catchUp())
      .catch(() => undefined);
  }

  #leadNeedsUser(sessionId: string): boolean {
    return this.#leadUsageHolds.get(sessionId)?.needsUser === true;
  }

  #checkReportRecovery(id: string, recovery: UsageRecovery | undefined): Promise<void> {
    const lead = this.registry.get(id);
    void this.#reportTransfers?.recheck(lead).catch(() => undefined);
    return this.#usageCycles.checkRecovery(
      lead,
      recovery,
      this,
      this.#leadUsageHolds,
      () => this.#state(id),
      (proof, manual) => this.#releaseUsageHold(id, proof, manual),
    );
  }

  /**
   * The person spoke to the lead: its count of turns started without them restarts, and
   * reports held at a turn or usage limit can go on. Pauses the person chose
   * or that concern device authorization wait for the panel.
   */
  userSpoke(sessionId: string, assertSource?: () => void): void {
    if (!this.#enabledLead(sessionId)) return;
    let resumeAfterStop = false;
    const hold = this.#leadUsageHolds.get(sessionId);
    const dsh = hold
      ? hold.resumeWhen !== "native-reset"
      : this.lanes.session(sessionId)?.agent === "deepseek-harness";
    const resume = (lead: Lead) => {
      mutateLeadReport(lead, "resetCount", () => clearLeadAutoTurns(lead));
      if (
        !lead.paused ||
        (!RESUMED_BY_MESSAGE.has(lead.reason ?? "") &&
          !(lead.reason === "user-paused" && lead.resumeOnMessage))
      )
        return false;
      // Wait for the person's native send before using its next control revision.
      if (hold?.coldUntil !== undefined) return retainColdQuotaPause(lead);
      if (lead.reason === "usage-limit") return true;
      resumeAfterStop = lead.resumeOnMessage === true;
      lead.paused = false;
      lead.reason = null;
      delete lead.resumeOnMessage;
      addLeadRecord(lead, "resume", null, null, "user-message");
      mutateLeadReport(lead, "resume", () =>
        queueHeldReports(lead, (entry) => this.#enabledReport(lead, entry)),
      );
      return false;
    };
    const waitForUsage = this.registry.update(sessionId, resume, undefined, assertSource);
    if (resumeAfterStop) this.lanes.resumeDueUsageLimit?.(sessionId);
    if (waitForUsage) {
      if (needsColdCodexProof(this.lanes, sessionId, hold)) return;
      this.#leadUsageHolds.set(sessionId, {
        resumeWhen: dsh ? "native-ready" : "native-reset",
        needsUser: false,
      });
    } else {
      this.#kickReports(sessionId);
    }
  }

  /** Count a turn started by the lead's CLI, without recording a turn that we refuse. */
  leadSelfTurn(sessionId: string, assertSource?: () => void): boolean {
    if (!this.#enabledLead(sessionId)) return false;
    if (this.registry.pauseReason(sessionId) === undefined) return true;
    let changed = false;
    const count = (lead: Lead) => {
      if (lead.paused && lead.reason !== "usage-limit") return false;
      const reason = leadAutoTurnBlock(lead, Number(this.#reservingReportTurn.has(sessionId)));
      if (!reason) {
        changed = mutateLeadReport(lead, "count", () => countLeadAutoTurn(lead));
        return true;
      }
      if (!lead.paused) {
        lead.paused = true;
        lead.reason = reason;
        addLeadRecord(lead, "pause", null, null, reason);
        changed = true;
      }
      return false;
    };
    const allowed = this.registry.update(sessionId, count, undefined, assertSource);
    if (changed) this.delegationChanged();
    return allowed;
  }

  // ---- reports -----------------------------------------------------------------------------

  #deferredCodexAssignment(owner: DeferredCodexSendOwner): { lead: Lead; lane: Lane } | null {
    return findDeferredCodexAssignment(owner, {
      closed: this.#closed,
      enabledLead: (leadId) => this.#enabledLead(leadId),
      lead: (leadId) => this.registry.observeLead(leadId),
      inAssignedWorkspace: (lane) => this.#inAssignedWorkspace(lane),
      isCodexLane: (lane) => (lane.agent ?? "codex") === "codex",
    });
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
    quotaAuthority?: WorkerQuotaAuthority,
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
    const nativeEndedAt = occurredAt !== undefined && occurredAt > 0 && occurredAt <= now;
    const endedAt = nativeEndedAt ? occurredAt : now;
    if (outcome === "usage-limit") {
      if (!matchesAssignedWorkspace(this.lanes, owner.lane)) return;
      this.#clearStall(owner.lane.id, turnId, historyTurnId);
      this.#quotaReports.observe(
        this.registry,
        owner,
        turnId,
        durationMs,
        historyTurnId,
        replyText,
        endedAt,
        quotaAuthority,
      );
      return;
    }
    const history =
      now - endedAt >= CATCH_UP_GRACE_MS
        ? await lateWorkerTurn(
            this.lanes,
            this.registry,
            owner.lead.sessionId,
            owner.lane,
            turnId,
            this.#workspaceRefusal,
          )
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
          false,
          nativeEndedAt ? "native" : "observed",
        ).then((report) =>
          this.#reviews.withFailureEvidence(owner.lead.sessionId, owner.lane, report),
        ),
      (report) => {
        if (report && !this.isUpgradeInterruption(sessionId, turnId))
          this.#reportBatch(owner.lead.sessionId, [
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

  canContinueQuitWorker(sessionId: string, assignment?: { leadId: string; laneId: string }) {
    const owner = this.registry.leadOfLane(sessionId);
    if (!assignment) return !owner;
    return (
      !this.#closed &&
      !!owner &&
      owner.lead.sessionId === assignment.leadId &&
      owner.lane.id === assignment.laneId &&
      !owner.lead.paused &&
      this.#enabledLead(assignment.leadId) &&
      this.#inAssignedWorkspace(owner.lane)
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
      if (open)
        sealLeadReportDraft(lead, open, (batch) =>
          this.#appendLiveReportDetails(lead, keys, batch),
        );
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
      const reportId = mutateLeadReport(lead, "collect", () =>
        recordQuitReport(lead, lane.id, { text, occurredAt, meta }),
      );
      addLeadRecord(lead, "report", lane.id, reportId, key);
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
    if (turnId && owner) {
      this.workerAdmission.forget(owner.lead, owner.lane);
      this.#reviews.start(owner.lead.sessionId, owner.lane, requestId, continuation);
    }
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
        state: (lead, lane, intent) =>
          this.workerAdmission.supervise(lead, lane, () => this.#state(lane.sessionId, intent)),
        isUpgradeInterruption: (id, turnId) => this.isUpgradeInterruption(id, turnId),
        supervise: (...args) => this.#supervise(...args),
        report: (id, reports, at) => this.#reportBatch(id, reports, at),
        usageRecovery: (id) => this.#usageCycles.peekEnded(id),
        checkReportRecovery: (id, cycle) => this.#checkReportRecovery(id, cycle),
        maybeAutoAdoptTerminalLead: (lead, observations) =>
          this.#maybeAutoAdoptTerminalLead(lead, observations),
        kickReports: (id, at) => this.#kickReports(id, at),
        workspaceFacts: (lane, live) =>
          workerWorkspaceFacts(this.lanes, lane, live, this.registry.bootId),
        workspaceRefusal: this.#workspaceRefusal,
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
    return this.#enabledProvider(lane.agent) && matchesAssignedWorkspace(this.lanes, lane, live);
  }

  #supervise(
    lane: Lane,
    live: Record<string, unknown> | null,
    stallMinutes: number = LEAD_DEFAULTS.stallMinutes,
    now: number,
    current: boolean,
  ): { watch: WorkerWatch; reports: LaneReport[] } {
    return superviseWorker(
      lane,
      live,
      this.#workerWatch.get(lane.id),
      stallMinutes,
      now,
      current,
      LONG_COMMAND_FACTOR,
    );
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
            .filter((lane) => matchesAssignedWorkspace(this.lanes, lane))
            .map((lane) => [lane.id, lane]),
        );
        const ready: LaneReport[] = [];
        for (const report of reports) {
          const lane = lanes.get(report.laneId);
          if (!lane || (!report.residentTerminal && !this.#enabledProvider(lane.agent))) continue;
          if (report.quotaAuthority && !report.quotaAuthority(database)) continue;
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
          ready.push({ ...report, turnKeys });
        }
        const parts: ReportPart[] = [];
        const records: Array<{ laneId: string; key: string }> = [];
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
          parts.push({
            ...content,
            ...(review?.annotation && { text: `${review.annotation}\n\n${content.text}` }),
            occurredAt,
            sourceLaneIds: [laneId],
          });
        }
        const batchIds = mutateLeadReport(lead, "collect", () =>
          recordReports(lead, randomUUID(), parts, lead.paused, now, (batch) =>
            this.#appendLiveReportDetails(lead, keys, batch),
          ),
        );
        records.forEach(({ laneId, key }, index) =>
          addLeadRecord(lead, "report", laneId, batchIds[index] ?? null, key),
        );
        if (parts.length && this.#usageCycles.ready(leadId, database)) this.#sortUsageReports(lead);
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

  #releaseUsageHold(id: string, proof: UsageRecovery, allowManualUsage = false): boolean {
    if (this.#closed || !this.#enabledLead(id)) return false;
    const ready = this.#usageCycles.allow(proof, allowManualUsage, (lead) =>
      this.#sortUsageReports(lead),
    );
    if (ready && this.#usageCycles.ready(id) === ready) this.#kickReports(id);
    return !!ready;
  }
  #sortUsageReports(lead: Lead): void {
    orderLeadReportDraft(
      lead,
      (entry) => this.#enabledReport(lead, entry) && this.#assignedReport(lead, entry),
    );
  }

  #assignedReport(lead: Lead, { quitLaneId, sourceLaneIds }: QueuedReportRouting): boolean {
    if (quitLaneId)
      return lead.lanes.some((lane) => lane.id === quitLaneId && this.#inAssignedWorkspace(lane));
    return (
      sourceLaneIds?.every((id) =>
        lead.lanes.some((lane) => lane.id === id && matchesAssignedWorkspace(this.lanes, lane)),
      ) ?? true
    );
  }

  #finishUsageHold(id: string, ready: UsageReadiness | undefined): void {
    if (!this.#usageCycles.finish(id, ready, (lead, entry) => this.#enabledReport(lead, entry)))
      return;
    this.#leadUsageHolds.delete(id);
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
    ready: (id, database) => !!this.#usageCycles.ready(id, database),
    wake: (id) => this.#kickReports(id),
  });

  #kickReports(leadId: string, now = Date.now(), retry?: "manual" | "limit-ended"): void {
    if (this.#closed || this.#reportPumps.busy(leadId) || !this.#enabledLead(leadId)) return;
    const lead = this.registry.get(leadId);
    if (!lead || lead.reason === "authorization-changed") return;
    const ready = this.#usageCycles.ready(leadId);
    if (!lead.reportDeliveries?.some((report) => this.#enabledReport(lead, report)))
      return this.#finishUsageHold(leadId, ready);
    this.#reportPumps.start(leadId);
    void this.#drainReports(leadId, now, ready, retry).catch(() => undefined);
  }

  async #drainReports(
    leadId: string,
    now: number,
    ready: UsageReadiness | undefined,
    retry?: "manual" | "limit-ended",
  ): Promise<void> {
    const currentRecovery = () => !!ready && this.#usageCycles.ready(leadId) === ready;
    try {
      while (!this.#closed && !this.#reportPumps.transferring(leadId)) {
        if (!this.#enabledLead(leadId)) return;
        const lead = this.registry.get(leadId);
        if (!lead || lead.reason === "authorization-changed") return;
        if (ready && !currentRecovery()) return;
        const nowAt = Math.max(now, Date.now());
        const window = nextReportWindow(lead);
        if (window !== undefined && window <= nowAt) {
          this.registry.updateReports(leadId, (current, keys) => {
            sealDueReportWindows(current, nowAt, (batch, quitLaneId) =>
              sealLeadReportDraft(current, batch, (item) => {
                if (quitLaneId) item.quitLaneId = quitLaneId;
                this.#appendLiveReportDetails(current, keys, item);
              }),
            );
          });
          continue;
        }
        this.#reportWake.schedule(leadId, window);
        const report = selectLeadReportForDispatch(lead, {
          now: nowAt,
          usageReady: !!ready || retry !== undefined,
          regular: leadReportPauseAllows(lead, {}, !!ready),
          enabled: (entry) => this.#enabledReport(lead, entry),
          upgrading: (lane) =>
            this.isUpgradeDispatching(lane.sessionId, { leadId, laneId: lane.id }),
        });
        if (!report) return this.#finishUsageHold(leadId, ready);
        const started = performance.now();
        let currentReport = report;
        const briefing = report.kind === "lead-briefing";
        const allowed = (current: Lead) =>
          leadReportPauseAllows(current, currentReport, currentRecovery()) &&
          (briefing || this.#assignedReport(current, currentReport));
        if (!allowed(lead)) {
          if (!report.quitLaneId) {
            const provider = sessionProviderDeclaration(this.lanes.session(leadId)?.agent);
            if (
              this.registry.pruneDepartedReportSources(
                lead,
                report,
                provider?.connection?.kind === "acp",
              )
            ) {
              this.delegationChanged();
              continue;
            }
            this.#delayReport(lead, report, now, started, {
              phase: "route",
              code: "report-authorization-changed",
            });
            continue;
          }
          removeUnauthorizedQuitReport(this.registry, lead, report, allowed);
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
            (retry === "manual" && !this.registry.pauseReason(leadId)) ||
              (currentRecovery() && ready?.allowManualUsage),
          );
        const canSend = () => {
          const current = this.registry.observeLead(leadId);
          if (
            this.#closed ||
            !this.#enabledLead(leadId) ||
            !current ||
            (ready && !currentRecovery()) ||
            !this.registry.ownsReportVersion(lead, currentReport, undefined, true) ||
            current.reason === "authorization-changed" ||
            !allowed(current) ||
            !this.#enabledReport(current, currentReport)
          )
            return false;
          const hold = usageHold();
          if (hold) throw hold;
          return true;
        };
        try {
          const hold = usageHold();
          if (hold) {
            this.#usageCycles.forgetReady(leadId, ready);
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
          return this.#finishUsageHold(leadId, ready);
        }
        let attempt: ReturnType<LeadRegistry["beginReportAttempt"]>;
        let attemptedReport = report;
        try {
          if (!canSend()) return;
          attempt = this.registry.beginReportAttempt(lead, report);
          if (!attempt) return;
          attemptedReport = attempt.report;
          currentReport = attemptedReport;
          if (!report.quitLaneId) this.#reservingReportTurn.add(leadId);
          rememberWorkerReport(
            this.registry.dataDir,
            leadId,
            attemptedReport,
            attemptedReport.sourceLaneIds,
          );
          const boundary = reportDeliveryBoundary(
            this.registry,
            lead,
            attemptedReport,
            countLeadAutoTurn,
          );
          const result = this.sendReport(
            ...leadReportDeliveryArgs(
              leadId,
              lead.deviceId,
              attemptedReport,
              Object.assign(canSend, boundary, {
                transferredReport: attempt.transferredReport,
                assertDeliverySource: ready && this.#usageCycles.deliverySource(ready),
              }),
              leadReportDispatchOptions(this.registry.dataDir, lead, attemptedReport)[0],
              lead.createdAt,
            ),
          );
          const merged = typeof result === "boolean" ? result : await result;
          const settlement = boundary.settle(!merged);
          if (settlement === "changed") this.delegationChanged();
          traceReportDelivery(started);
          if (settlement === undefined) return;
        } catch (error) {
          if (!this.registry.ownsReportVersion(lead, attemptedReport)) return;
          if (attempt?.fresh && error instanceof LeadReportNotDispatched)
            this.registry.noteReportRefusal(attemptedReport, attempt.refusal(error));
          if (ready && !currentRecovery()) return;
          const failure = reportFailure(error);
          this.#delayReport(lead, attemptedReport, now, started, failure);
          if (error instanceof LeadReportUsageLimit) {
            this.#usageCycles.forgetReady(leadId, ready);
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
          this.#finishUsageHold(leadId, ready);
        } finally {
          this.#reservingReportTurn.delete(leadId);
        }
      }
    } finally {
      this.#reportPumps.finish(leadId);
      const next = this.#usageCycles.ready(leadId);
      if (next && next !== ready) this.#kickReports(leadId);
    }
  }

  #delayReport(
    lead: Lead,
    report: ReportDelivery,
    now: number,
    started: number,
    failure: ReportFailure,
  ): void {
    if (!this.registry.delayReportDelivery(lead, report, now, failure)) return;
    if (report.failure?.code !== failure.code || report.failure.resumeWhen !== failure.resumeWhen)
      this.delegationChanged();
    traceReportDelivery(started, failure);
  }

  /** A device lost or changed its authorization: what it set going stops until resumed. */
  invalidateDevice(
    deviceId: string,
    source: DelegationAuthorizationSource = "legacy-device-invalidation",
  ): void {
    this.#resumeGuards.invalidate(deviceId);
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

  /** Read-only snapshot for upgrade confirmation. It never starts or mutates a Worker. */
  activeWorkerSnapshot(): Promise<ActiveWorkerSnapshot> {
    return readActiveWorkerSnapshot(this.registry, this.lanes);
  }

  static activeWorkerSnapshotRequest(service: OrchestrationService | undefined) {
    return (
      service?.activeWorkerSnapshot() ??
      Promise.resolve({ known: false, reason: "runtime-unavailable" } as const)
    );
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

  observeResumeGuard(sessionId: string, authority: LeadResumeAuthority) {
    return this.#resumeGuards.observe(
      this.registry,
      sessionId,
      authority,
      this.lanes.resumeAffiliations,
      (lead, workspaceId) =>
        this.#resumeWorkspace(lead, workspaceId)
          ? this.#effectiveScope(lead, workspaceId)
          : undefined,
    );
  }

  /**
   * The lead as the desktop shows it: its scope and state, and each worker's live status;
   * no report text leaves the registry.
   */
  async overview(
    sessionId: string,
    workspaceId?: string,
    authorizedWorkspaceIds?: readonly string[],
    resumeAuthority?: LeadResumeAuthority,
  ): Promise<Record<string, unknown> | null> {
    return leadOverview(
      this.registry,
      this.lanes,
      this.#enabledLead(sessionId),
      {
        matchesWorkspace: (lane, live) => matchesAssignedWorkspace(this.lanes, lane, live),
        enabledProvider: (agent) => this.#enabledProvider(agent),
        readState: (lead, lane) =>
          this.workerAdmission.overview(lead, lane, authorizedWorkspaceIds !== undefined),
        settings: (lane, live) => this.#settingsSummary(lane, live),
        leadLimitNeedsUser: (id) => this.#leadNeedsUser(id),
        reportWait: (lead, ids) => this.#notifications.reportWait(lead, ids),
        scope: (lead, id) => this.#effectiveScope(lead, id),
        reviews: (lead, ids) => this.#reviews.overview(lead, ids),
        resumeObservation:
          resumeAuthority && (() => this.observeResumeGuard(sessionId, resumeAuthority)),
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
    const lead = this.registry.observeLead(sessionId);
    if (!lead) return null;
    const tools = [...this.tools(lead.scope), userTodoTool];
    if (workerNotice) tools.push(workerNotices.workerNoticeTool);
    return terminalWorkerToolSpecs(tools, lead.scope);
  }

  /** The MCP configuration for a registered lead. */
  async leadTools(sessionId: string): Promise<Record<string, unknown> | null> {
    return (await this.leadEndpoint(sessionId))?.mcpConfig ?? null;
  }

  canAttachTerminalLead(
    id: string,
    workspaceId: string,
    db?: import("node:sqlite").DatabaseSync,
  ): boolean {
    return (
      !this.#closed &&
      this.#enabledLead(id) &&
      this.lanes.session(id)?.workspaceId === workspaceId &&
      this.registry.terminalMayAttach(id, db)
    );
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
    this.workerAdmission.clear();
    this.#usageCycles.clear();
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
    return observeWorkerTool(name, input, () => this.#call(leadId, name, input, options)).then(
      deliverWorkerRead,
    );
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
      const preview = this.lanes.workerReads && (name === "worker_list" || name === "worker_read");
      const observed = preview ? this.registry.observeLead(leadId) : null;
      const scoped = !!preview && usesScopedWorkerRead(this.lanes, observed, name, input.worker);
      const lead = scoped ? observed : this.registry.get(leadId);
      if (!lead)
        return refuse(
          preview ? "not-a-project-agent" : this.registry.missingLeadToolReason(leadId),
        );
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
            this.#reviews.tool(
              lead,
              input,
              (worker) => this.#lane(lead, { worker }),
              options.callerWait?.assertSource ?? options.callerWait?.assertWaiting,
            );
          if (!mutating) return this.#authorizedWorkerRead(lead, name, call);
          const result = await call();
          if (!result.isError) this.#kickReviews();
          return result;
        }
        case "worker_notice":
          return workerNotices.applyWorkerNotice(this, lead, input);
        case "worker_list":
          return await this.#authorizedWorkerRead(
            lead,
            name,
            () => withClaudeReadSources(() => this.#list(lead, options.hostResources !== false)),
            scoped,
          );
        case "worker_send":
          return await this.#send(lead, input, undefined, options.callerWait);
        case "worker_read":
          return await this.#authorizedWorkerRead(
            lead,
            name,
            () => this.#read(lead, input),
            scoped,
            input.worker,
          );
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
          return await this.#stop(lead, input, options.callerWait);
        case "worker_restart":
          return await this.#restart(lead, input, options.callerWait);
        case "worker_approve":
          return await this.#approve(lead, input, options.callerWait);
        case "worker_answer":
          return await this.#answer(lead, input, options.callerWait);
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
    read: () => Promise<EndpointResult | ((current: Lead) => EndpointResult)>,
    scoped = false,
    worker?: unknown,
  ): Promise<EndpointResult> {
    return authorizeWorkerRead(
      this,
      () => !this.#closed && this.#enabledLead(lead.sessionId),
      lead,
      name,
      read,
      scoped,
      worker,
    );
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
  #currentAssignment(
    lead: Lead,
    lane: Lane,
    delegated: boolean,
    review = false,
    readOnly = false,
  ): Lead {
    const current = readOnly
      ? this.registry.observeLead(lead.sessionId)
      : this.registry.get(lead.sessionId);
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

  #healthView(lane: Lane, live: Record<string, unknown> | null) {
    return workerHealthView(live, {
      readWatch: () => this.#workerWatch.get(lane.id),
      observe: () => this.#state(lane.sessionId, "supervision"),
      inAssignedWorkspace: (state) => this.#inAssignedWorkspace(lane, state),
    });
  }

  async #list(lead: Lead, includeHost: boolean) {
    const lanes = await Promise.all(
      lead.lanes.map(async (lane) => {
        if (hasWorkerReadSnapshot(this.lanes, lane))
          return { id: lane.id, snapshot: captureWorkerRead(this, lead, lane, 0) };
        return readWorkerListLane(lane, {
          enabled: this.#enabledProvider(lane.agent),
          readState: () => this.#readState(lane.sessionId),
          health: (live) => this.#healthView(lane, live),
          settings: (live) => this.#settingsSummary(lane, live, lead.paused, "worker"),
        });
      }),
    );
    const host = includeHost ? await this.lanes.hostResources?.() : undefined;
    const reviews = (visible: ReadonlySet<string>) => this.#reviews.list(lead.sessionId, visible);
    return (current: Lead) => text(projectWorkerList(this, lead, current, lanes, reviews, host));
  }

  #workerSession(sessionId: string): { agent: LaneAgent; workspaceId: string } {
    const summary = this.lanes.session(sessionId);
    const agent = summary?.agent;
    if (!summary || !isLaneAgent(agent)) throw new Error(REMOTE_ERROR_CODES.workerAgentUnsupported);
    this.#requireProvider(agent);
    return { agent, workspaceId: summary.workspaceId };
  }
  async #send(
    lead: Lead,
    input: Record<string, unknown>,
    review?: WorkerReview,
    callerWait?: LeadCallerWait,
  ): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const { worker: authority } = captureWorkerAuthority(
      this.registry.dataDir,
      lead,
      lane,
      this.lanes,
    );
    const revalidate = (readOnly = false) => {
      const current = this.#currentAssignment(lead, lane, true, !!review, readOnly);
      assertWorkerDispatchProvider(lane, current, this.lanes.session(lane.sessionId));
      if (review && !this.#reviews.canDispatch(current, review))
        throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
      return current;
    };
    const body = stringField(input, "text", MAX_TEXT);
    if (!body) return refuse("missing-text");
    const title = stringField(input, "title", MAX_TITLE);
    const mode = input.mode === undefined ? "queue" : input.mode;
    if (mode !== "queue" && mode !== "steer") return refuse("invalid-mode");
    const requestId = currentWorkerSendRequestId() ?? review?.delivery.requestId ?? randomUUID();
    let { live, reason: stateReason } = await this.#readState(lane.sessionId, "send");
    if (this.lanes.projectAgentRole) {
      const { availability } = await readWorkerEligibility(
        this.lanes,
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
    if (review && this.#dispatches.hasUnknown(lead.sessionId, assigned.sessionId, assigned.id))
      return refuse(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed, {
        outcome: "unknown",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
      });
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
    const beforeDispatch = workerEffectSource(authority, () => revalidate(true), callerWait);
    const receiptRequest = sendReceiptScope(request, lead, assigned, live, !!review);
    const { raw, result: controlResult } = await workerControl(
      this.registry.dataDir,
      receiptRequest,
      async () => {
        let remember: ReturnType<WorkerDispatchLedger["registerTask"]>;
        try {
          beforeDispatch();
          remember = this.#dispatches.registerTask(
            lead,
            assigned,
            receiptRequest,
            title,
            body.length,
            delivery,
            review ? revalidate : undefined,
            this.lanes.acpWorkerRuntimeBootId,
            beforeDispatch,
          );
          if (!remember) return workerTaskRegistrationFailure;
          if (!resumeWait) remember();
          beforeDispatch();
        } catch (error) {
          if (error instanceof LeadCallerAbandonedError) {
            if (defer && !review && callerWait?.abandoned())
              return recordCodexWorkerEntryRefusal(
                this.registry.dataDir,
                request,
                assigned.workspaceId,
                error.reason,
              );
            return { ...workerTaskRegistrationFailure, reason: error.reason };
          }
          throw error;
        }
        if (defer) {
          const result = await defer.call(
            this.lanes,
            request,
            codexWorkerSendOwner(lead, lane),
            desktopOwnerHandoff,
            {
              beforeNewSend: resumeWait ? remember : undefined,
              callerWait,
              beforeWorkerDispatch: beforeDispatch,
            },
          );
          if (
            !review &&
            callerWait?.abandoned() &&
            isObject(result) &&
            result.controlOutcome === "not-dispatched" &&
            result.reason === REMOTE_ERROR_CODES.leadUnavailable
          )
            return recordCodexWorkerEntryRefusal(
              this.registry.dataDir,
              request,
              assigned.workspaceId,
              REMOTE_ERROR_CODES.leadUnavailable,
            );
          return result;
        }
        const dispatch = () => this.lanes.control(request, intent, undefined, beforeDispatch);
        return !intent && operation === "send" && queuesFollowupsOnly
          ? remember.dispatch(dispatch)
          : dispatch();
      },
    );
    let result = controlResult;
    if (result.controlOutcome === "unknown") {
      const preserved = preserveWorkerUnknown(
        this.registry.dataDir,
        request.requestId,
        result.reason,
        Date.now(),
        {
          leadId: lead.sessionId,
          laneId: assigned.id,
          workerId: assigned.sessionId,
          workspaceId: assigned.workspaceId,
          deviceId: lead.deviceId,
          runtimeBootId: typeof live.runtimeBootId === "string" ? live.runtimeBootId : "",
        },
      );
      result = {
        ...result,
        unknownSince: preserved?.unknownSince ?? Date.now(),
      };
    }
    if (result.controlOutcome === "not-dispatched")
      preserveWorkerOutcome(() =>
        this.registry.discardUnstartedWorkerTask(lead.sessionId, lane.id, request.requestId),
      );
    const waiting = result.accepted && isObject(raw) && raw.status === "waiting-for-owner";
    this.#dispatches.initial(request, result, isObject(raw) ? raw.status : undefined);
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
  async #read(lead: Lead, input: Record<string, unknown>) {
    const lane = this.#lane(lead, input);
    const observe = hasWorkerReadSnapshot(this.lanes, lane);
    if (Object.hasOwn(input, "requestId"))
      return observe
        ? () => observeWorkerSendReceipt(this, lead, lane, input.requestId)
        : readWorkerSendReceipt(this, lead, lane, input.requestId);
    const limit = Number.isSafeInteger(input.limit)
      ? Math.min(10, Math.max(1, Number(input.limit)))
      : 3;
    if (observe) {
      const read = captureWorkerRead(this, lead, lane, limit);
      return () => {
        const snapshot = read?.();
        return snapshot ? text(snapshot) : refuse("worker-not-assigned");
      };
    }
    const replies = await readWorkerReplies(this.lanes, lane.sessionId, limit);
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
      ...replies,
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
    let view = projectWorkerSettings(agent, live, raw, status, "worker-settings");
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
      view = projectWorkerSettings(agent, live, raw, status, "worker-settings");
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

  #decisionScope(lead: Lead, lane: Lane, readOnly = false) {
    const current = this.#currentAssignment(lead, lane, true, false, readOnly);
    if (leadHasOccupiedReports(current)) throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    return current.scope;
  }

  /** Decides an approval where the provider offers a single-use choice and the user delegated it. */
  async #approve(
    lead: Lead,
    input: Record<string, unknown>,
    caller?: LeadCallerWait,
  ): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const id = stringField(input, "approval", 256);
    const decision = input.decision;
    if (!id) return refuse("missing-approval");
    if (decision !== "accept" && decision !== "decline") return refuse("invalid-decision");
    const source = prepareWorkerDecision(this.registry.dataDir, lead, lane, caller, this.lanes);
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
      source(delegated.kind, () =>
        this.#decisionScope(lead, lane, true).approvals?.includes(delegated.kind),
      ),
      captureCodexFollowerApproval(lane.sessionId, live, approval),
    );
  }

  async #answer(
    lead: Lead,
    input: Record<string, unknown>,
    caller?: LeadCallerWait,
  ): Promise<EndpointResult> {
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
    const source = prepareWorkerDecision(this.registry.dataDir, lead, lane, caller, this.lanes);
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
      source("answers", () => this.#decisionScope(lead, lane, true).answers),
    );
  }

  async #decide(
    lead: Lead,
    lane: Lane,
    operation: "approve" | "answer",
    fields: Record<string, unknown>,
    interaction: Record<string, unknown>,
    beforeDispatch: () => void,
    codexFollowerSelection?: CodexFollowerApprovalSelection,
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
      this.lanes.control(request, undefined, interaction, beforeDispatch, codexFollowerSelection),
    );
  }

  async #stop(lead: Lead, input: Record<string, unknown>, callerWait?: LeadCallerWait) {
    const lane = this.#lane(lead, input);
    const result = await this.#stopLane(lead, lane, lead.deviceId, true, callerWait);
    return workerControlText({
      controlOutcome: result.accepted ? "accepted" : "not-dispatched",
      ...result,
    });
  }

  #restartAttention(lead: Lead, lane: Lane, retryAt?: number): EndpointResult {
    const { key, message, details } = workerRestartAttention(retryAt);
    this.#report(lead.sessionId, lane, key, workerReport(lane, message), details);
    return refuse(details.reasonCode, retryAt === undefined ? undefined : { retryAt });
  }

  async #restart(lead: Lead, input: Record<string, unknown>, callerWait?: LeadCallerWait) {
    const lane = this.#lane(lead, input);
    const source = prepareWorkerStop(this.registry.dataDir, lead, lane, this.lanes, callerWait);
    const { live, reason: stateReason } = await this.#readState(lane.sessionId);
    source();
    this.#currentAssignment(lead, lane, true, false, true);
    if (!this.#inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
    if (externalWorker(live) || (!live && this.#workerWatch.get(lane.id)?.terminal))
      return this.#restartAttention(lead, lane);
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

    const {
      pending,
      repairPending,
      retryAt: initialRetryAt,
    } = this.registry.workerRestartWindow(lane.sessionId);
    if (repairPending) return refuse("control-outcome-unconfirmed");
    if (pending) {
      const settled = settledWorkerRestart(this.registry.dataDir, pending, lane);
      if (!settled) return unknownWorkerRestart(pending.requestId);
      this.registry.finishWorkerRestart(lead.sessionId, lane, pending.requestId, settled);
    }
    const retryAt = pending
      ? this.registry.workerRestartWindow(lane.sessionId).retryAt
      : initialRetryAt;
    if (retryAt !== null) return this.#restartAttention(lead, lane, retryAt);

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
    const acpHost = delegatedAcpRestartHost(lane.agent);
    if (acpHost && !callerWait) return refuse(REMOTE_ERROR_CODES.leadUnavailable);
    const acpRestart = acpHost ? issueDelegatedAcpRestart(request, acpHost, source) : undefined;
    this.#workerRestarts.add(lane.sessionId);
    let reserved = false;
    let laterRetry: number | null = null;
    let pendingRequestId: string | undefined;
    let outcome: WorkerRestartResult;
    try {
      outcome = await this.lanes.restart(
        request,
        () => {
          source();
          if (this.#closed) throw new Error(REMOTE_ERROR_CODES.workerNotControllable);
          this.#currentAssignment(lead, lane, true, false, true);
          if (!this.#inAssignedWorkspace(lane)) throw new Error("workspace-not-allowed");
          if (reserved) return;
          const window = this.registry.reserveWorkerRestart(
            lead.sessionId,
            lane,
            lead.deviceId,
            request.requestId,
            source,
          );
          if (window.repairPending) throw new Error("control-outcome-unconfirmed");
          if (window.pending) {
            pendingRequestId = window.pending.requestId;
            throw new Error("worker-restart-outcome-unknown");
          }
          if (window.retryAt !== null) {
            laterRetry = window.retryAt;
            throw new Error("worker-restart-rate-limit");
          }
          reserved = true;
        },
        source,
        acpRestart,
      );
    } catch (error) {
      outcome = {
        accepted: false,
        controlOutcome: reserved ? "unknown" : "not-dispatched",
        reason: error instanceof Error ? error.message : "worker-restart-failed",
      };
    } finally {
      if (acpRestart) finishDelegatedAcpRestart(acpRestart);
      this.#workerRestarts.delete(lane.sessionId);
    }
    if (laterRetry !== null) return this.#restartAttention(lead, lane, laterRetry);
    if (pendingRequestId) return unknownWorkerRestart(pendingRequestId);
    if (outcome.reason === "worker-restart-user-only") return this.#restartAttention(lead, lane);
    if (outcome.controlOutcome === "accepted") this.workerAdmission.forget(lead, lane);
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
    callerWait?: LeadCallerWait,
  ): Promise<WorkerStopResult> {
    const source = delegated
      ? prepareWorkerStop(this.registry.dataDir, lead, lane, this.lanes, callerWait)
      : undefined;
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
      const owner = codexWorkerSendOwner(lead, lane, deviceId);
      const cancelled = await this.lanes
        .cancelDeferredCodexSend?.(owner, wait.requestId, source)
        .catch((error: unknown) => ({ error }));
      if (cancelled === "dismissed" || typeof cancelled === "object")
        return workerStopCancellationUnknown(wait.requestId, cancelled, delegated);
      if (!cancelled)
        return workerStopRefusal(
          "codex-owner-wait-not-cancelled",
          REMOTE_ERROR_CODES.projectAgentFailed,
          delegated,
        );
      const { requestId } = wait;
      recordWorkerControl(this.registry, lead.sessionId, lane.id, "stop", requestId, "cancelled");
      return { accepted: true, requestId, cancelled: true };
    }
    if (!live || typeof live.turnId !== "string" || live.stopEnabled !== true) {
      const { availability } = await readWorkerEligibility(
        this.lanes,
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
    const selection = source && captureCodexFollowerStop(lane.sessionId, live);
    const { raw, result } = await workerControl(this.registry.dataDir, request, () =>
      source
        ? this.lanes.control(request, undefined, undefined, source, selection)
        : this.lanes.control(request, "person-stop"),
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
