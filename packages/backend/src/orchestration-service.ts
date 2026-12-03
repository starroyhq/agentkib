import { restoreParkedProviderReports } from "./sessions/provider-policy-work";
import { randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  PROJECT_AGENT_MAX_WORKERS,
  type RemoteErrorCode,
  type ProjectAgentLeadEligibility,
} from "@agentkib/runtime-protocol";
import type { ProviderRoleFacts, ProviderRolePurpose } from "./agents/project-agent-role-adapters";
import {
  boundRoleProbe,
  leadEligibility,
  readWorkerEligibility,
} from "./project-agent-eligibility";
import { WorkerReviewRuntime } from "./worker-review/runtime";
import {
  ActiveAssignmentAdmissions,
  assignmentWorkspaceAccess,
  verifyAssignmentProject,
  projectAssignmentOptions,
} from "./orchestration-assignment";
import type { AssignmentProject, AssignWorkersInput } from "./orchestration-assignment-project";
import { type WorkerRestartLease } from "./orchestration-worker-restart-recovery";
import { recordDelegationAuthorizationPause } from "./local-runtime-activity";
import type { DelegationAuthorizationSource } from "./local-runtime-trace";
import { type QuitWorkReportOutcome } from "./sessions/quit-work-result";
import type { HostResourceSummary } from "./host-resource-summary";
import { ANTIGRAVITY_ACP_DISABLED } from "./agents/antigravity/acp-enabled";
import { leadStatusReportTexts, pendingReportCount, queueHeldReports } from "./report-delivery";
import { CATCH_UP_MS } from "./orchestration/worker-scan";
import {
  openLeadEndpoint,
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
  LeadRegistry,
  type Lane,
  type LaneAgent,
  type Lead,
  type LeadScope,
} from "./orchestration-registry";
import { observeWorkerTool, type WorkerStopResult } from "./orchestration-tool-results";
import * as workerNotices from "./orchestration/worker-notice";
import { applyWorkerRole } from "./orchestration-worker-role";
import {
  OrchestrationNotifications,
  type WorkerNotificationKind,
} from "./orchestration-notifications";
import { leadInstructions, terminalWorkerToolSpecs, workerTools } from "./orchestration-tools";
import { workerStatus, type WorkerWatch } from "./orchestration-worker-state";
import { LeadTools } from "./orchestration/lead-tools";
import { ReportPipeline } from "./orchestration/report-pipeline";
import { LaneEvents } from "./orchestration/lane-events";
export { workerReport } from "./orchestration-report-content";
export type { SessionRole } from "./orchestration-notifications";
export { LEAD_INSTRUCTIONS, leadInstructions } from "./orchestration-tools";

export type LaneTurnEnd = {
  turnId: string;
  outcome: string;
  startedAt: string | null;
  endedAt: string | null;
  historyTurnId?: string;
  taskTurnId?: string;
};

export type LaneEndedTurn = LaneTurnEnd & {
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

export interface WorkerObserver {
  taskStarted?(sessionId: string, requestId: string, turnId?: string, updateTitle?: boolean): void;
  turnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    durationMs: number | null,
    historyTurnId?: string,
    replyText?: string | null,
    occurredAt?: number,
    residentTerminal?: true,
  ): void;
  waiting(sessionId: string, turnId: string | null, status: string): void;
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
 * The existing session controls and reads. Calls about a Worker go to its assigned provider.
 */
export type LaneHost = {
  resumeDueUsageLimit?(sessionId: string): void;
  workerQueueChanged?(sessionId: string): void;
  antigravityAcpEnabled?: boolean;
  providerEnabled?(agent: string | undefined): boolean;
  hostResources?(): Promise<HostResourceSummary>;
  /** `send`, `steer`, `queue-add`, `stop`, `approve` and `answer` on a lane's session. */
  control(
    value: Record<string, unknown>,
    intent?: "desktop-owner-handoff" | "codex-worker-turn",
    interaction?: Record<string, unknown>,
    beforeAcpDispatch?: () => void,
  ): Promise<unknown>;
  restart?(request: WorkerRestartRequest, beforeDispatch: () => void): Promise<WorkerRestartResult>;
  reconcileWorkerRestart?(lease: WorkerRestartLease): Promise<boolean>;
  deferCodexSend?(
    request: Record<string, unknown>,
    owner: DeferredCodexSendOwner,
    desktopOwnerHandoff: boolean,
  ): Promise<unknown>;
  cancelDeferredCodexSend?(
    owner: DeferredCodexSendOwner,
    requestId: string,
  ): Promise<boolean | "dismissed">;
  live(sessionId: string, intent?: "send"): Promise<Record<string, unknown>>;
  /** The same typed settings read and control used by the conversation model picker. */
  sessionSettings?(value: Record<string, unknown>): Promise<unknown>;
  /** Only a Worker tool may wait for a cold model catalog. */
  sessionSettingsSummary?(id: string, source?: "worker"): Promise<unknown>;
  /** True if verified, false if unavailable, undefined if the provider has no refresh. */
  refreshWorkerUsageLimit?(sessionId: string): Promise<boolean | undefined>;
  /** A lightweight live sample for unattended checks when the full read has extra work. */
  observe?(sessionId: string): Promise<Record<string, unknown>>;
  /** The provider must recheck delegation before committing a verified terminal handover. */
  autoAdoptTerminalLead?(sessionId: string, canAdopt: () => boolean): Promise<boolean>;
  /** A managed Claude lead's own queue holds its reports. Read its limit only for attention. */
  managedLeadNeedsUser?(sessionId: string): boolean;
  /** The latest events of a session, oldest first. */
  events(sessionId: string, limit: number): Promise<Array<Record<string, unknown>>>;
  /** An indexed session's agent and workspace, or null. */
  session(sessionId: string): { agent: string; workspaceId: string; title: string | null } | null;
  /** Whether a session reachable only through a specific provider can be assigned now. */
  managed?(sessionId: string): Promise<boolean>;
  projectAgentRole?(
    id: string,
    role: "lead" | "worker",
    live?: Record<string, unknown> | null,
    purpose?: ProviderRolePurpose,
  ): Promise<ProviderRoleFacts>;
  workspaces(): Array<{ id: string; name: string }>;
  assignmentProjectKey?(
    participants: AssignmentProject["workers"],
    authorizedWorkspaceIds: readonly string[],
  ): string | undefined;
  /**
   * The latest turns of a lane whose end its agent recorded, whoever ran them, oldest first: the
   * ones no live observer reported, as when the Codex app ran the lane, are reported late
   * (`catchUp`). A turn whose start is not known has a null `startedAt`.
   */
  endedTurns?(sessionId: string): Promise<LaneEndedTurn[]>;
};

/**
 * What Claude sees: the session is a "Project Agent" and its lanes are "workers", the names the
 * person sees in AgentKib (docs/development/ui-terminology.md). The code keeps lead and lane, as
 * "worker" already names a runner's process.
 */
const SERVER_NAME = "agentkib_workers";
/** What a Project Agent's CLI runs without asking: every tool of its worker endpoint. */
export const LEAD_ALLOWED_TOOLS = Object.freeze([`mcp__${SERVER_NAME}`]);

/** What decides which tools a lead has: whether it may decide approvals, and which, or answers. */
const toolSetOf = (scope: Pick<LeadScope, "approvals" | "answers">) =>
  JSON.stringify([[...(scope.approvals ?? [])].sort(), scope.answers === true]);

export class OrchestrationService {
  readonly registry: LeadRegistry;
  #reviews: WorkerReviewRuntime;
  #leadTools: LeadTools;
  #reportPipeline: ReportPipeline;
  #laneEvents: LaneEvents;
  readonly assignmentAdmissions = new ActiveAssignmentAdmissions();
  #endpoints = new Map<string, Promise<LeadEndpoint>>();
  /** Endpoints of leads whose tools changed, still used by the CLI that runs (`update`). */
  #retiredEndpoints = new Map<string, Array<Promise<LeadEndpoint>>>();
  #workerWatch = new Map<string, WorkerWatch>();
  #notifications: OrchestrationNotifications;
  #closed = false;
  #catchUp: ReturnType<typeof setInterval> | undefined;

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
    readonly sendReport: (
      leadSessionId: string,
      deviceId: string,
      text: string,
      canSend?: () => boolean,
      reportId?: string,
    ) => boolean | Promise<boolean> = () => false,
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

    const service = this;
    const dependencies = {
      registry: this.registry,
      lanes: this.lanes,
      workerWatch: this.#workerWatch,
      get closed() {
        return service.#closed;
      },
      get reviews() {
        return service.#reviews;
      },
      get notifications() {
        return service.#notifications;
      },
      get leadTools() {
        return service.#leadTools;
      },
      get reportPipeline() {
        return service.#reportPipeline;
      },
      get laneEvents() {
        return service.#laneEvents;
      },
      enabledLead: (id: string) => this.#enabledLead(id),
      enabledProvider: (agent: string | undefined) => this.#enabledProvider(agent),
      inAssignedWorkspace: (lane: Lane, live?: Record<string, unknown> | null) =>
        this.#inAssignedWorkspace(lane, live),
      matchesAssignedWorkspace: (lane: Lane, live?: Record<string, unknown> | null) =>
        this.#matchesAssignedWorkspace(lane, live),
      workerEligibility: (
        id: string,
        agent: LaneAgent | undefined,
        purpose: ProviderRolePurpose,
        live?: Record<string, unknown> | null,
      ) => this.#workerEligibility(id, agent, purpose, live),
      delegationChanged: () => this.delegationChanged(),
      isUpgradeDispatching: (...args: Parameters<typeof this.isUpgradeDispatching>) =>
        this.isUpgradeDispatching(...args),
      isUpgradeInterruption: (...args: Parameters<typeof this.isUpgradeInterruption>) =>
        this.isUpgradeInterruption(...args),
      leadLimited: (id: string) => this.leadLimited(id),
      pause: (...args: Parameters<OrchestrationService["pause"]>) => this.pause(...args),
      queuedReports: (id: string) => this.queuedReports(id),
      sendReport: (...args: Parameters<typeof this.sendReport>) => this.sendReport(...args),
      catchUp: (now?: number) => this.catchUp(now),
      userSpoke: (id: string) => this.userSpoke(id),
    };
    this.#leadTools = new LeadTools(dependencies);
    this.#reportPipeline = new ReportPipeline(dependencies);
    this.#laneEvents = new LaneEvents(dependencies);
    this.#reviews = new WorkerReviewRuntime(
      this.registry,
      {
        closed: () => this.#closed,
        enabledLead: (id) => this.#enabledLead(id),
        inAssignedWorkspace: (lane) => this.#inAssignedWorkspace(lane),
        readState: (id) => this.#leadTools.readState(id, "send"),
        send: (lead, worker, review) =>
          this.#leadTools.send(lead, { worker, mode: "queue", text: review.delivery.text }, review),
      },
      (id) => this.#reportPipeline.kickReports(id),
    );
    this.#notifications = new OrchestrationNotifications({
      leads: () => this.registry.list(),
      leadEnabled: (id) => this.#enabledLead(id),
      workerEnabled: (agent) => this.#enabledProvider(agent),
      inAssignedWorkspace: (lane, live) => this.#inAssignedWorkspace(lane, live),
      leadReachable: (id) => this.isLeadCapable(id),
      leadLimitNeedsUser: (id) => this.#reportPipeline.leadNeedsUser(id),
      managedLeadNeedsUser: (id) => this.lanes.managedLeadNeedsUser?.(id),
      workerWatch: (id) => this.#workerWatch.get(id),
      queuedReports: (id) => this.queuedReports(id),
      completionReports: (id) => this.#reportPipeline.completions.get(id)?.reports,
      readWorker: (id) => this.#leadTools.state(id),
      changed: () => this.delegationChanged(),
      closed: () => this.#closed,
    });
    this.#catchUp = setInterval(() => void this.catchUp().catch(() => undefined), CATCH_UP_MS);
    this.#catchUp.unref?.();
  }

  #providerBlock(agent: string | undefined) {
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

  #workerEligibility = (
    id: string,
    agent: LaneAgent | undefined,
    purpose: ProviderRolePurpose,
    live?: Record<string, unknown> | null,
  ) => readWorkerEligibility(this.lanes, id, agent, purpose, live);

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
      leads: () => this.registry.list(),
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
    if (workers.length > PROJECT_AGENT_MAX_WORKERS)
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
        const { availability } = await this.#workerEligibility(id, summary.agent, "assign");
        if (!availability.available) throw new Error(availability.reason);
        return { ...summary, id };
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
    if (toolsChanged) {
      const endpoint = this.#endpoints.get(input.sessionId);
      this.#endpoints.delete(input.sessionId);
      if (endpoint)
        this.#retiredEndpoints.set(input.sessionId, [
          ...(this.#retiredEndpoints.get(input.sessionId) ?? []),
          endpoint,
        ]);
    }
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
      this.#leadTools.checkAssignedWorkspace(lane, REMOTE_ERROR_CODES.workspaceNotAuthorized);
      applyWorkerRole(lead, lane, role, "user");
    });
  }

  /** Ends the lead role; its lanes stay as ordinary sessions. */
  async release(sessionId: string): Promise<boolean> {
    const removed = this.registry.remove(sessionId);
    this.#reportPipeline.leadUsageHolds.delete(sessionId);
    this.#reportPipeline.readyUsageHolds.delete(sessionId);
    this.#reportPipeline.endedUsageHolds.delete(sessionId);
    this.#reportPipeline.completions.delete(sessionId);
    this.#notifications.remove(sessionId);
    const endpoint = this.#endpoints.get(sessionId);
    this.#endpoints.delete(sessionId);
    await Promise.all(
      [endpoint, ...this.#closeRetired(sessionId)].map((value) =>
        value?.then((open) => open.close()).catch(() => undefined),
      ),
    );
    return removed;
  }

  /**
   * Lets a worker go: its session stays an ordinary session (a turn it runs goes on), it reports
   * no more, and its place under the limit is free again.
   */
  removeWorker(sessionId: string, worker: string, outcome = "removed"): void {
    const laneId = this.registry.update(sessionId, (lead) => {
      const index = lead.lanes.findIndex((lane) => lane.sessionId === worker);
      if (index < 0) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
      const [lane] = lead.lanes.splice(index, 1);
      addLeadRecord(lead, "close", lane!.id, null, outcome);
      return lane!.id;
    });
    this.#laneEvents.interventions.delete(worker);
    this.#notifications.remove(sessionId, laneId);
    this.lanes.workerQueueChanged?.(worker);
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
    const result = await this.#leadTools.stopLane(lead, lane, deviceId);
    if (result.accepted && !result.cancelled && !result.dismissed)
      this.laneControlled(lane.sessionId, "stop");
    return result;
  }

  /** AgentKib deleted a session: a worker it was is let go, and a lead it was ends. */
  async sessionGone(sessionId: string): Promise<void> {
    const owner = this.registry.leadOfLane(sessionId);
    if (owner)
      try {
        this.removeWorker(owner.lead.sessionId, sessionId, "session-deleted");
      } catch {
        /* Let go meanwhile. */
      }
    if (this.registry.get(sessionId)) await this.release(sessionId);
  }

  pause(sessionId: string, reason = "user-paused", resumeOnMessage = false): Lead {
    const paused = this.registry.update(sessionId, (lead) => {
      // Pausing again cannot restore the device's authorization.
      if (lead.reason === "authorization-changed") return structuredClone(lead);
      if (lead.paused && lead.reason === "user-paused" && reason !== "authorization-changed") {
        // A later Stop cannot turn the person's explicit pause into a message-resumable one.
        if (resumeOnMessage || reason !== "user-paused") return structuredClone(lead);
      }
      if (!lead.paused) addLeadRecord(lead, "pause", null, null, reason);
      lead.paused = true;
      lead.reason = reason;
      if (reason === "user-paused" && resumeOnMessage) lead.resumeOnMessage = true;
      else delete lead.resumeOnMessage;
      return structuredClone(lead);
    });
    if (reason !== "usage-limit") {
      this.#reportPipeline.leadUsageHolds.delete(sessionId);
      this.#reportPipeline.readyUsageHolds.delete(sessionId);
      this.#reportPipeline.endedUsageHolds.delete(sessionId);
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
    this.registry.update(sessionId, (lead) => {
      const scope = this.#effectiveScope(lead, workspaceId);
      requireLeadWorkspaces(scope, authorizedWorkspaceIds);
      lead.scope = scope;
      restoreParkedProviderReports(lead, (agent) => this.#enabledProvider(agent));
      queueHeldReports(lead, (entry) => this.#reportPipeline.enabledReport(lead, entry));
      if (lead.reason === "usage-limit") this.#reportPipeline.sortUsageReports(lead);
      lead.paused = false;
      lead.reason = null;
      delete lead.resumeOnMessage;
      lead.autoTurns = 0;
      // Whoever resumes now answers for what the lead does.
      lead.deviceId = deviceId;
      addLeadRecord(lead, "resume", null, null, "resumed");
    });
    this.#reportPipeline.leadUsageHolds.delete(sessionId);
    this.#reportPipeline.readyUsageHolds.delete(sessionId);
    this.#reportPipeline.endedUsageHolds.delete(sessionId);
    this.lanes.resumeDueUsageLimit?.(sessionId);
    this.#reportPipeline.kickReports(sessionId, Date.now(), true, true);
    this.#laneEvents.kickReviews();
    return this.registry.get(sessionId)!;
  }

  limitEnded(sessionId: string) {
    return this.#reportPipeline.limitEnded(sessionId);
  }

  userSpoke(sessionId: string) {
    return this.#reportPipeline.userSpoke(sessionId);
  }

  leadSelfTurn(sessionId: string) {
    return this.#reportPipeline.leadSelfTurn(sessionId);
  }

  checkDeferredCodexSend(owner: DeferredCodexSendOwner) {
    return this.#reportPipeline.checkDeferredCodexSend(owner);
  }

  deferredCodexSendResult(
    owner: DeferredCodexSendOwner,
    requestId: string,
    result: DeferredCodexSendResult,
  ) {
    return this.#reportPipeline.deferredCodexSendResult(owner, requestId, result);
  }

  laneTurnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    ...details: [
      durationMs?: number | null,
      historyTurnId?: string,
      replyText?: string | null,
      occurredAt?: number,
      residentTerminal?: true,
    ]
  ) {
    return this.#laneEvents.laneTurnEnded(sessionId, turnId, outcome, ...details);
  }

  workerInterruptedByQuit(
    sessionId: string,
    turnId: string,
    outcome: QuitWorkReportOutcome,
    assignment: { leadId: string; laneId: string },
    ...details: [upgrade?: boolean, reason?: RemoteErrorCode]
  ) {
    return this.#laneEvents.workerInterruptedByQuit(
      sessionId,
      turnId,
      outcome,
      assignment,
      ...details,
    );
  }

  catchUp(now?: number) {
    return this.#laneEvents.catchUp(now);
  }

  workerTaskStarted(sessionId: string, requestId: string, turnId?: string, updateTitle?: boolean) {
    return this.#laneEvents.workerTaskStarted(sessionId, requestId, turnId, updateTitle);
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

  laneWaiting(sessionId: string, turnId: string | null, status: string) {
    return this.#laneEvents.laneWaiting(sessionId, turnId, status);
  }

  laneControlled(sessionId: string, operation: string, ...details: [nativeDispatched?: boolean]) {
    return this.#laneEvents.laneControlled(sessionId, operation, ...details);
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

  roles() {
    return this.#notifications.roles();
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

  #showsRecovery(lead: Lead): boolean {
    return (
      lead.paused &&
      lead.reason === "usage-limit" &&
      !this.#reportPipeline.leadNeedsUser(lead.sessionId)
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
  ): Promise<Record<string, unknown> | null> {
    const lead = this.registry.get(sessionId);
    if (!lead) return null;
    const authorized = authorizedWorkspaceIds && new Set(authorizedWorkspaceIds);
    const resolveWorkspace = () => this.lanes.session(sessionId)?.workspaceId ?? workspaceId;
    const canReadLead = () => {
      if (!authorized) return true;
      const current = resolveWorkspace();
      return !!current && authorized.has(current) && (!workspaceId || authorized.has(workspaceId));
    };
    if (!canReadLead()) return null;
    const enabled = this.#enabledLead(sessionId);
    const candidates = authorized
      ? lead.lanes.filter(
          (lane) => authorized.has(lane.workspaceId) && this.#matchesAssignedWorkspace(lane),
        )
      : lead.lanes;
    const rows = await Promise.all(
      candidates.map(async (lane) => {
        const { live, reason: stateReason } =
          enabled && this.#enabledProvider(lane.agent)
            ? await this.#leadTools.readState(lane.sessionId)
            : { live: null, reason: undefined };
        if (authorized && !this.#matchesAssignedWorkspace(lane, live)) return;
        return {
          lane,
          live,
          view: {
            name: lane.name,
            sessionId: lane.sessionId,
            status: workerStatus(live, "panel"),
            ...(stateReason ? { stateReason } : {}),
            // Whether a turn runs that the person can stop from the panel.
            stopEnabled: typeof live?.turnId === "string" && live.stopEnabled === true,
            ...(enabled &&
              this.lanes.projectAgentRole && {
                eligibility: await this.#workerEligibility(
                  lane.sessionId,
                  lane.agent,
                  "dispatch",
                  live,
                ),
              }),
            title: lane.title,
            lastReportAt: lane.lastReport?.at ?? null,
            settings: await this.#leadTools.settingsSummary(lane, live),
          },
        };
      }),
    );
    const current = authorized ? this.registry.get(sessionId) : lead;
    if (!current || current.createdAt !== lead.createdAt || !canReadLead()) return null;
    const currentLanes = new Map(current.lanes.map((lane) => [lane.id, lane]));
    const visibleIds = new Set<string>();
    const visible = rows.flatMap((row) => {
      const lane = row && currentLanes.get(row.lane.id);
      if (!row || !lane || (authorized && !this.#matchesAssignedWorkspace(lane, row.live)))
        return [];
      visibleIds.add(lane.id);
      return [{ lane, view: { ...row.view, ...(lane.role && { role: lane.role }) } }];
    });
    return {
      sessionId,
      // Keep dormant assignments accessible for removal from the project panel.
      paused: !enabled || current.paused,
      reason: enabled ? current.reason : ANTIGRAVITY_ACP_DISABLED,
      ...(enabled && this.#showsRecovery(current) ? { recovering: true } : {}),
      scope: authorized
        ? this.#effectiveScope(
            { ...current, lanes: visible.map(({ lane }) => lane) },
            resolveWorkspace(),
          )
        : this.#effectiveScope(current, workspaceId),
      autoTurns: current.autoTurns,
      ...workerNotices.workerNoticeView(current.notice),
      pendingReports: pendingReportCount(current, authorized ? visibleIds : undefined),
      workers: visible.map(({ view }) => view),
      ...(enabled && this.#reviews.overview(current, visibleIds)),
      roleChanges: current.records.flatMap(({ laneId, roleChange }) =>
        roleChange && (!authorized || (laneId && visibleIds.has(laneId))) ? [roleChange] : [],
      ),
    };
  }

  /**
   * A lead in a terminal registers its tools through AgentKib's connection plugin, which has no
   * MCP `instructions`: what the endpoint says there leads `worker_list`'s description here.
   */
  leadToolSpecs(
    sessionId: string,
  ): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> | null {
    if (!this.#enabledLead(sessionId)) return null;
    const lead = this.registry.get(sessionId);
    if (!lead) return null;
    return terminalWorkerToolSpecs(this.tools(lead.scope), lead.scope);
  }

  /**
   * The `--mcp-config` content that gives a lead session its tools, or null for any other
   * session.
   */
  async leadTools(sessionId: string): Promise<Record<string, unknown> | null> {
    return (await this.leadEndpoint(sessionId))?.mcpConfig ?? null;
  }

  /** Opens or reuses the endpoint with the tool registration for the current lead scope. */
  async leadEndpoint(sessionId: string): Promise<LeadEndpoint | null> {
    if (this.#closed || !this.#enabledLead(sessionId) || !this.registry.get(sessionId)) return null;
    let endpoint = this.#endpoints.get(sessionId);
    if (!endpoint) {
      // A CLI that asks starts with these tools; the one an older endpoint served is retired.
      for (const retired of this.#closeRetired(sessionId))
        void retired.then((open) => open.close()).catch(() => undefined);
      const { scope } = this.registry.get(sessionId)!;
      endpoint = openLeadEndpoint({
        serverName: SERVER_NAME,
        instructions: leadInstructions(scope),
        tools: [...this.tools(scope), workerNotices.workerNoticeTool],
        call: (name, input) => this.call(sessionId, name, input),
      });
      this.#endpoints.set(sessionId, endpoint);
      endpoint.catch(() => this.#endpoints.delete(sessionId));
    }
    return endpoint;
  }

  /** Takes a lead's retired endpoints off the books, for the caller to close. */
  #closeRetired(sessionId: string): Array<Promise<LeadEndpoint>> {
    const retired = this.#retiredEndpoints.get(sessionId) ?? [];
    this.#retiredEndpoints.delete(sessionId);
    return retired;
  }

  async close(): Promise<void> {
    // Preserve an open completion window in the existing restart-pause queue.
    try {
      for (const leadId of this.#reportPipeline.completions.keys())
        this.#reportPipeline.reportBatch(leadId, [], Date.now(), true);
    } finally {
      this.#closed = true;
      clearInterval(this.#catchUp);
      const endpoints = [
        ...this.#endpoints.values(),
        ...[...this.#retiredEndpoints.values()].flat(),
      ];
      this.#endpoints.clear();
      this.#retiredEndpoints.clear();
      this.#workerWatch.clear();
      this.#laneEvents.workerSamples.clear();
      this.#reportPipeline.completions.clear();
      this.#notifications.clear();
      this.#reportPipeline.endedUsageHolds.clear();
      await Promise.all(
        endpoints.map((endpoint) => endpoint.then((value) => value.close()).catch(() => undefined)),
      );
    }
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
    options: { hostResources?: boolean } = {},
  ): Promise<EndpointResult> {
    return observeWorkerTool(name, input, () => this.#leadTools.call(leadId, name, input, options));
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
}

export { mergeMcpConfigs } from "./orchestration-endpoint";
