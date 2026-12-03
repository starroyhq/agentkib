import { randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  REMOTE_CONTROL_OUTCOMES,
  parseClaudeSlashCommand,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
} from "@agentkib/runtime-protocol";
import type { ProviderRolePurpose } from "../agents/project-agent-role-adapters";
import { externalWorker, type readWorkerEligibility } from "../project-agent-eligibility";
import type { WorkerReviewRuntime } from "../worker-review/runtime";
import type { WorkerReview } from "../worker-review/model";
import { ProjectAgentCommandRefusal } from "../project-agent-refusal";
import {
  settledWorkerRestart,
  unknownWorkerRestart,
} from "../orchestration-worker-restart-recovery";
import { withClaudeReadSources } from "../sessions/claude-read-scope";
import { MAX_REPLY, workerReport } from "../orchestration-report-content";
import {
  bounded,
  delegatedApproval,
  workerApprovalDispatch,
  waitingItems,
} from "../worker-report-parts";
import { type EndpointResult } from "../orchestration-endpoint";
import { type LeadRegistry, type Lane, type LaneAgent, type Lead } from "../orchestration-registry";
import {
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
} from "../orchestration-tool-results";
import * as workerNotices from "./worker-notice";
import {
  applyWorkerRole,
  assertWorkerRoleToolInput,
  workerTaskWithRole,
} from "../orchestration-worker-role";
import { MAX_TEXT, MAX_TITLE, workerToolReadOnly } from "../orchestration-tools";
import {
  assertWorkerSettingsMutation,
  delegatedWorkerSettings,
  projectWorkerSettings,
  WorkerSettingsReads,
  workerSettingsInput,
  workerSettingsPatch,
} from "../orchestration-worker-settings";
import {
  codexExternalTurn,
  stringField,
  isObject,
  progressSignal,
  ACCESS_REASONS,
  offlineState,
  observedTurn,
  visibleWorkerLimit,
  workerCommands,
  workerHostQueue,
  workerIsRunning,
  workerLimit,
  workerMessageOperation,
  workerReason,
  workerStatus,
  type WorkerWatch,
} from "../orchestration-worker-state";
import type {
  LaneHost,
  OrchestrationService,
  DeferredCodexSendOwner,
  WorkerRestartRequest,
  WorkerRestartResult,
} from "../orchestration-service";
import type { ReportPipeline } from "./report-pipeline";
import type { LaneEvents } from "./lane-events";

const CODEX_OWNER_WAIT_REASON = "codex-waiting-for-owner";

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

type LeadToolsDependencies = {
  registry: LeadRegistry;
  delegationChanged: OrchestrationService["delegationChanged"];
  lanes: LaneHost;
  workerWatch: Map<string, WorkerWatch>;
  closed(): boolean;
  reviews(): WorkerReviewRuntime;
  enabledLead(sessionId: string): boolean;
  enabledProvider(agent: string | undefined): boolean;
  inAssignedWorkspace(lane: Lane, live?: Record<string, unknown> | null): boolean;
  workerEligibility(
    id: string,
    agent: LaneAgent | undefined,
    purpose: ProviderRolePurpose,
    live?: Record<string, unknown> | null,
  ): ReturnType<typeof readWorkerEligibility>;
  laneEvents(): Pick<LaneEvents, "clearStall" | "kickReviews">;
  reportPipeline(): Pick<ReportPipeline, "report">;
};

export class LeadTools {
  #settingsReads = new WorkerSettingsReads();
  readonly workerRestarts = new Set<string>();

  constructor(private readonly deps: LeadToolsDependencies) {}

  async call(
    leadId: string,
    name: string,
    input: Record<string, unknown>,
    options: { hostResources?: boolean },
  ): Promise<EndpointResult> {
    try {
      // Older CLI contexts can call names that are no longer offered.
      if (name === "worker_open" || name === "worker_close") return refuse("tool-not-offered");
      if (!this.deps.enabledLead(leadId)) return refuse("not-a-project-agent");
      const lead = this.deps.registry.get(leadId);
      if (!lead) return refuse("not-a-project-agent");
      const mutating = !workerToolReadOnly(name, input);
      const cancelReview =
        name === "worker_review" &&
        input.cancel === true &&
        lead.reason !== "authorization-changed";
      if (mutating && lead.paused && !cancelReview)
        return refuse("delegation-paused", { why: lead.reason });
      switch (name) {
        case "worker_review": {
          const call = async () =>
            this.deps.reviews().tool(lead, input, (worker) => this.#lane(lead, { worker }));
          if (!mutating) return this.#authorizedWorkerRead(lead, name, call);
          const result = await call();
          if (!result.isError) this.deps.laneEvents().kickReviews();
          return result;
        }
        case "worker_notice":
          return workerNotices.applyWorkerNotice(this.deps, lead, input);
        case "worker_list":
          return await this.#authorizedWorkerRead(lead, name, () =>
            withClaudeReadSources(() => this.#list(lead, options.hostResources !== false)),
          );
        case "worker_send":
          return await this.send(lead, input);
        case "worker_read":
          return await this.#authorizedWorkerRead(lead, name, () => this.#read(lead, input));
        case "worker_settings":
          if (Object.hasOwn(input, "role")) {
            assertWorkerRoleToolInput(input);
            return this.deps.registry.update(leadId, (current) => {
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
    const current = this.deps.registry.get(lead.sessionId);
    if (!current || current.createdAt !== lead.createdAt || !this.deps.enabledLead(lead.sessionId))
      return refuse("not-a-project-agent");
    if (current.deviceId !== lead.deviceId) return refuse("delegation-paused");
    return current.reason === "authorization-changed" ? revoked() : result;
  }

  #lane(lead: Lead, input: Record<string, unknown>): Lane {
    const name = stringField(input, "worker", 48);
    const lane = lead.lanes.find((item) => item.name === name);
    if (!lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
    if (!this.deps.enabledProvider(lane.agent)) throw new Error("worker-agent-unsupported");
    this.checkAssignedWorkspace(lane);
    return lane;
  }

  checkAssignedWorkspace(lane: Lane, reason = "workspace-not-allowed"): void {
    const indexed = this.deps.lanes.session(lane.sessionId);
    if (indexed && indexed.workspaceId !== lane.workspaceId) throw new Error(reason);
  }

  /** A user may remove a worker while its native state is being read. */
  #currentAssignment(lead: Lead, lane: Lane, delegated: boolean, review = false): Lead {
    const current = this.deps.registry.get(lead.sessionId);
    if (!current?.lanes.some((worker) => worker.id === lane.id))
      throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
    if (!this.deps.enabledLead(lead.sessionId) || !this.deps.enabledProvider(lane.agent))
      throw new Error("worker-agent-unsupported");
    this.checkAssignedWorkspace(lane);
    if (
      delegated &&
      ((current.paused && (!review || current.reason !== "usage-limit")) ||
        current.deviceId !== lead.deviceId)
    )
      throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    return current;
  }

  async readState(sessionId: string, intent?: "supervision" | "send") {
    return this.deps.enabledLead(sessionId)
      ? readWorkerState(this.deps.lanes, sessionId, intent)
      : { live: null, reason: REMOTE_ERROR_CODES.workerStateUnavailable };
  }

  async state(sessionId: string, intent?: "supervision" | "send") {
    const { live, reason } = await this.readState(sessionId, intent);
    return intent === "supervision" && reason && ACCESS_REASONS.has(reason)
      ? { status: "unavailable", reason }
      : live;
  }

  async #controlState(sessionId: string, intent?: "send") {
    const { live, reason } = await this.readState(sessionId, intent);
    if (!live)
      throw new ProjectAgentCommandRefusal(
        reason ?? REMOTE_ERROR_CODES.workerNotControllable,
        REMOTE_ERROR_CODES.workerNotControllable,
      );
    return live;
  }

  async #healthView(lane: Lane, live: Record<string, unknown> | null) {
    if (!this.deps.inAssignedWorkspace(lane, live)) return {};
    const watch = this.deps.workerWatch.get(lane.id);
    const limit = visibleWorkerLimit(live, Date.now());
    const offline =
      offlineState(live) ?? (live?.executionMode === "claude-managed" ? watch?.offline : undefined);
    const turnId = offline || limit ? null : observedTurn(live);
    const observed =
      turnId && watch?.progress?.turnId === turnId && !workerCommands(live)
        ? await this.state(lane.sessionId, "supervision")
        : live;
    const now = Date.now();
    const progress = this.deps.workerWatch.get(lane.id)?.progress;
    const queue = workerHostQueue(live);
    return {
      ...(limit ? { usageLimit: limit } : {}),
      ...(queue && { queue }),
      ...(offline
        ? {
            offline: {
              durationMs: Math.max(0, now - (watch?.offline?.since ?? now)),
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
      this.deps.inAssignedWorkspace(lane, observed) &&
      workerCommands(observed)?.length === 0 &&
      progress.signal === progressSignal(observed, turnId)
        ? {
            noProgressForMs: Math.max(0, now - progress.since),
          }
        : {}),
    };
  }

  async #list(lead: Lead, includeHost: boolean): Promise<EndpointResult> {
    const lanes = await Promise.all(
      lead.lanes.map(async (lane) => {
        const enabled = this.deps.enabledProvider(lane.agent);
        const { live, reason: stateReason } = enabled
          ? await this.readState(lane.sessionId)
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
            settings: await this.settingsSummary(lane, live, lead.paused, "worker"),
            lastReport: lane.lastReport,
          },
        };
      }),
    );
    const host = includeHost ? await this.deps.lanes.hostResources?.() : undefined;
    const current = this.deps.registry.get(lead.sessionId);
    if (!current) return refuse("not-a-project-agent");
    const assigned = new Map(current.lanes.map((lane) => [lane.id, lane]));
    const reviews = this.deps.reviews().list(lead.sessionId);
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

  async send(
    lead: Lead,
    input: Record<string, unknown>,
    review?: WorkerReview,
  ): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const revalidate = () => {
      const current = this.#currentAssignment(lead, lane, true, !!review);
      if (review && !this.deps.reviews().canDispatch(current, review))
        throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
      return current;
    };
    const body = stringField(input, "text", MAX_TEXT);
    if (!body) return refuse("missing-text");
    const title = stringField(input, "title", MAX_TITLE);
    const mode = input.mode === undefined ? "queue" : input.mode;
    if (mode !== "queue" && mode !== "steer") return refuse("invalid-mode");
    let { live, reason: stateReason } = await this.readState(lane.sessionId, "send");
    if (this.deps.lanes.projectAgentRole) {
      const { availability } = await this.deps.workerEligibility(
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
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      const refreshed = await this.deps.lanes
        .refreshWorkerUsageLimit?.(lane.sessionId)
        .catch(() => false);
      if (refreshed) ({ live, reason: stateReason } = await this.readState(lane.sessionId, "send"));
      revalidate();
      if (!live) return workerControlUnavailable(stateReason);
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      limit = workerLimit(live);
      queue = workerHostQueue(live);
      if (
        limit &&
        quotaBlocksTask() &&
        (refreshed !== undefined || limit.resetsAt === null || limit.resetsAt > Date.now())
      )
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
      this.deps.lanes.deferCodexSend !== undefined;
    if (existingWait && !resumeWait) {
      revalidate();
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(CODEX_OWNER_WAIT_REASON, {
        status: existingWait.status,
        requestId: existingWait.requestId,
      });
    }
    const canWait =
      resumeWait ||
      (agent === "codex" &&
        this.deps.lanes.deferCodexSend !== undefined &&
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
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(
        workerReason(live) ??
          (live.activity === "compacting" ? "session-compacting" : "follower-operation-unverified"),
      );
    }
    if (lane.agent === "claude-code" && parseClaudeSlashCommand(body))
      return refuse("worker-command-unsupported");
    if (running && mode === "queue" && queue?.canQueue === false) {
      revalidate();
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
      return refuse(REMOTE_ERROR_CODES.workerQueuePaused);
    }
    const operation = workerMessageOperation(live, mode, running, canWait, queue);
    if (operation === "send" && live.sendEnabled !== true && !canWait)
      return refuse(workerReason(live) ?? "worker-busy");
    const current = revalidate();
    const role = current.lanes.find(({ id }) => id === lane.id)?.role;
    const task = workerTaskWithRole(body, role, current.notice);
    if (task.length > MAX_TEXT)
      return refuse("invalid-text", { maxLength: MAX_TEXT - (task.length - body.length) });
    const codexWorkerTurn =
      operation !== "send" && agent === "codex" && live.executionMode === "codex-managed";
    const defer =
      agent === "codex" && operation === "send" ? this.deps.lanes.deferCodexSend : undefined;
    if (defer && !this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
    const request = {
      operation,
      sessionId: lane.sessionId,
      requestId: review?.delivery.requestId ?? randomUUID(),
      deviceId: lead.deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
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
    const reply = await workerControl(this.deps.registry.dataDir, request, async () => {
      try {
        if (review) revalidate();
        this.deps.registry.rememberWorkerTask(
          lead.sessionId,
          lane.id,
          request.requestId,
          title,
          review ? "host-forwarded" : "worker-send",
        );
      } catch {
        return {
          accepted: false,
          controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
          reason: REMOTE_ERROR_CODES.workerTaskRegistrationFailed,
        };
      }
      return defer
        ? defer.call(
            this.deps.lanes,
            request,
            this.#deferredCodexOwner(lead, lane),
            desktopOwnerHandoff,
          )
        : intent
          ? this.deps.lanes.control(request, intent)
          : this.deps.lanes.control(request);
    });
    const { result } = reply;
    if (result.controlOutcome === "not-dispatched")
      preserveWorkerOutcome(() =>
        this.deps.registry.discardUnstartedWorkerTask(lead.sessionId, lane.id, request.requestId),
      );
    const waiting =
      result.accepted && isObject(reply.raw) && reply.raw.status === "waiting-for-owner";
    if (result.accepted && !waiting && operation === "send")
      this.deps.laneEvents().clearStall(lane.id, null);
    recordWorkerControl(
      this.deps.registry,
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

  #deferredCodexOwner(lead: Lead, lane: Lane, deviceId = lead.deviceId): DeferredCodexSendOwner {
    return {
      leadId: lead.sessionId,
      laneId: lane.id,
      sessionId: lane.sessionId,
      workspaceId: lane.workspaceId,
      deviceId,
    };
  }

  async #read(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const limit = Number.isSafeInteger(input.limit)
      ? Math.min(10, Math.max(1, Number(input.limit)))
      : 3;
    let replies: Array<{ turn: unknown; text: string }> = [];
    let repliesReason: ReturnType<typeof workerToolReason>;
    const started = performance.now();
    try {
      replies = (await this.deps.lanes.events(lane.sessionId, 50))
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
    const { live, reason: stateReason } = await this.readState(lane.sessionId);
    const health = await this.#healthView(lane, live);
    const settings = await this.settingsSummary(lane, live, lead.paused, "worker");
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

  async settingsSummary(
    lane: Lane,
    live: Record<string, unknown> | null,
    paused = false,
    source?: "worker",
  ) {
    if (!this.deps.inAssignedWorkspace(lane, live)) return undefined;
    const read = this.deps.lanes.sessionSettings;
    const raw =
      live && read
        ? await this.#settingsReads.summary(
            lane.sessionId,
            live,
            source,
            async () =>
              (await this.deps.lanes.sessionSettingsSummary?.(lane.sessionId, source)) ??
              read({ operation: "settings-state", sessionId: lane.sessionId }),
          )
        : null;
    if (!this.deps.inAssignedWorkspace(lane, live)) return undefined;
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
    const route = this.deps.lanes.sessionSettings;
    const live = await this.#controlState(lane.sessionId);
    if (!this.deps.inAssignedWorkspace(lane, live))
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
      if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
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
    if (!this.deps.inAssignedWorkspace(lane, latest))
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
    const { result } = await workerControl(this.deps.registry.dataDir, request, () =>
      route(request),
    );
    this.#settingsReads.invalidate(lane.sessionId);
    return workerControlText(result);
  }

  /** Decides an approval where the provider offers a single-use choice and the user delegated it. */
  async #approve(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const lane = this.#lane(lead, input);
    const id = stringField(input, "approval", 256);
    const decision = input.decision;
    if (!id) return refuse("missing-approval");
    if (decision !== "accept" && decision !== "decline") return refuse("invalid-decision");
    const live = await this.#controlState(lane.sessionId);
    const current = this.#currentAssignment(lead, lane, true);
    const item = waitingItems(live, current.scope).find(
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
      workerApprovalDispatch(
        live,
        delegated.kind,
        () => this.#currentAssignment(lead, lane, true).scope,
      ),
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
    const current = this.#currentAssignment(lead, lane, true);
    const item = waitingItems(live, current.scope).find(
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
    );
  }

  async #decide(
    lead: Lead,
    lane: Lane,
    operation: "approve" | "answer",
    fields: Record<string, unknown>,
    interaction: Record<string, unknown>,
    beforeAcpDispatch?: () => void,
  ): Promise<EndpointResult> {
    const request = {
      operation,
      sessionId: lane.sessionId,
      requestId: randomUUID(),
      deviceId: lead.deviceId,
      experimentalEnabled: true,
      ...fields,
    };
    return workerDecisionResult(this.deps.registry, lead.sessionId, lane.id, request, () =>
      beforeAcpDispatch
        ? this.deps.lanes.control(request, undefined, interaction, beforeAcpDispatch)
        : this.deps.lanes.control(request, undefined, interaction),
    );
  }

  async #stop(lead: Lead, input: Record<string, unknown>): Promise<EndpointResult> {
    const result = await this.stopLane(lead, this.#lane(lead, input), lead.deviceId, true);
    return workerControlText({
      controlOutcome: result.accepted ? "accepted" : "not-dispatched",
      ...result,
    });
  }

  #restartUserOnly(lead: Lead, lane: Lane): EndpointResult {
    this.deps
      .reportPipeline()
      .report(
        lead.sessionId,
        lane,
        "restart:user-only",
        workerReport(lane, "requires user action to reconnect or restart this session."),
        { kind: "restart-user-only", requiresUser: true, reasonCode: "worker-restart-user-only" },
      );
    return refuse("worker-restart-user-only");
  }

  #restartRateLimit(lead: Lead, lane: Lane, retryAt: number): EndpointResult {
    this.deps
      .reportPipeline()
      .report(
        lead.sessionId,
        lane,
        `restart:limit:${retryAt}`,
        workerReport(
          lane,
          "reached three restart attempts in the last hour. Requires user action.",
        ),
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
    const { live, reason: stateReason } = await this.readState(lane.sessionId);
    this.#currentAssignment(lead, lane, true);
    if (!this.deps.inAssignedWorkspace(lane, live)) return refuse("workspace-not-allowed");
    if (externalWorker(live) || (!live && this.deps.workerWatch.get(lane.id)?.terminal))
      return this.#restartUserOnly(lead, lane);
    if (
      !sessionProviderDeclaration(lane.agent ?? "codex")?.projectAgentWorkerActions?.includes(
        "restart",
      ) ||
      !this.deps.lanes.restart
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
    if (this.workerRestarts.has(lane.sessionId)) return refuse("worker-restart-in-progress");

    const { pending, retryAt: initialRetryAt } = this.deps.registry.workerRestartWindow(
      lane.sessionId,
    );
    if (pending) {
      const settled = settledWorkerRestart(this.deps.registry.dataDir, pending, lane);
      if (!settled) return unknownWorkerRestart(pending.requestId);
      this.deps.registry.finishWorkerRestart(lead.sessionId, lane, pending.requestId, settled);
    }
    const retryAt = pending
      ? this.deps.registry.workerRestartWindow(lane.sessionId).retryAt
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
    this.workerRestarts.add(lane.sessionId);
    let reserved = false;
    let laterRetry: number | null = null;
    let pendingRequestId: string | undefined;
    let outcome: WorkerRestartResult;
    try {
      outcome = await this.deps.lanes.restart(request, () => {
        if (this.deps.closed()) throw new Error(REMOTE_ERROR_CODES.workerNotControllable);
        this.#currentAssignment(lead, lane, true);
        if (!this.deps.inAssignedWorkspace(lane)) throw new Error("workspace-not-allowed");
        if (reserved) return;
        const window = this.deps.registry.reserveWorkerRestart(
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
      this.workerRestarts.delete(lane.sessionId);
    }
    if (laterRetry !== null) return this.#restartRateLimit(lead, lane, laterRetry);
    if (pendingRequestId) return unknownWorkerRestart(pendingRequestId);
    if (outcome.reason === "worker-restart-user-only") return this.#restartUserOnly(lead, lane);
    const result = outcome.controlOutcome;
    const reason = workerToolReason(outcome.reason);
    if (reserved) {
      preserveWorkerOutcome(() =>
        this.deps.registry.finishWorkerRestart(lead.sessionId, lane, request.requestId, result),
      );
      const report =
        result === "accepted"
          ? "restart action accepted. Check the Worker before sending further work."
          : result === "unknown"
            ? "restart outcome is unknown. AgentKib will verify the writer before another attempt."
            : `restart was refused${reason ? ` (${reason})` : ""}.`;
      preserveWorkerOutcome(() =>
        this.deps
          .reportPipeline()
          .report(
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
        this.deps
          .reportPipeline()
          .report(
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
  async stopLane(
    lead: Lead,
    lane: Lane,
    deviceId: string,
    delegated = false,
  ): Promise<WorkerStopResult> {
    const { live, reason: stateReason } = await this.readState(lane.sessionId);
    const wait = deferredCodexSend(lane, live);
    if (wait) {
      this.#currentAssignment(lead, lane, delegated);
      if (!this.deps.inAssignedWorkspace(lane, live))
        return workerStopRefusal(
          "workspace-not-allowed",
          REMOTE_ERROR_CODES.projectAgentFailed,
          delegated,
        );
      const cancelled = await this.deps.lanes
        .cancelDeferredCodexSend?.(this.#deferredCodexOwner(lead, lane, deviceId), wait.requestId)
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
        this.deps.registry,
        lead.sessionId,
        lane.id,
        "stop",
        wait.requestId,
        "cancelled",
      );
      return { accepted: true, requestId: wait.requestId, cancelled: true };
    }
    if (!live || typeof live.turnId !== "string" || live.stopEnabled !== true) {
      const { availability } = await this.deps.workerEligibility(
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
    const { raw, result } = await workerControl(this.deps.registry.dataDir, request, () =>
      this.deps.lanes.control(request),
    );
    recordWorkerControl(
      this.deps.registry,
      lead.sessionId,
      lane.id,
      "stop",
      request.requestId,
      result.controlOutcome,
    );
    return workerStopPanelResult(raw, result, delegated);
  }
}
