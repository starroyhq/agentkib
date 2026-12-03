import type { CodexSessionProvider } from "../agents/codex/session-provider";
import { ProjectAgentCommandRefusal } from "../project-agent-refusal";
import { OrchestrationService, type LaneHost } from "../orchestration-service";
import {
  assertAssignmentWorkspace,
  authorizedLeadWorkspaces,
  assignmentOptionsInput,
  assignedWorkersInput,
  scopedProjectAgentRequest,
  type ProjectAgentRequestScope,
  projectAgentId,
  PROJECT_AGENT_LOCAL_OWNER,
} from "../orchestration-request";
import { assignmentProjectLookup } from "../orchestration-assignment-project";
import type { AntigravitySessionProvider } from "../agents/antigravity/session-provider";
import { REMOTE_ERROR_CODES, REMOTE_WORKER_ROLE_CONTRACT } from "@agentkib/runtime-protocol";
import { readHostResourceSummary } from "../host-resource-summary";
import { usageLimitView } from "../usage-limit";
import { BackendStore } from "../store";
import { handleLeadOwnTurn } from "../lead-turn-origin";
import type { BackendRoutingDependencies } from "../sessions/backend-routing-dependencies";

export class ProjectAgentHost {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  async requestLead(params: Record<string, unknown>) {
    const orchestration = this.deps.orchestration;
    if (!orchestration) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
    return scopedProjectAgentRequest(params, orchestration.assignmentAdmissions, (scope) =>
      this.#executeLeadRequest(params, orchestration, scope),
    );
  }

  async #executeLeadRequest(
    params: Record<string, unknown>,
    orchestration: OrchestrationService,
    scope: ProjectAgentRequestScope,
  ): Promise<unknown> {
    const { sessionId, deviceId, assignmentWorkspaces } = scope;
    const { operation } = params;
    if (this.deps.codexWorkspaceResume() && deviceId === PROJECT_AGENT_LOCAL_OWNER)
      return this.deps.sessionRouting.withWebRead((owner) =>
        owner.confirmCodexWorkspaceRoles(params, () =>
          this.#executeLeadRequest(params, orchestration, scope),
        ),
      );
    const agent = this.deps.store?.sessions.get(sessionId)?.agent;
    if (agent === undefined || agent === "codex" || agent === "devin" || agent === "antigravity")
      await this.deps.sessionRouting.withWebRead(() => undefined);
    const codex =
      operation === "lead-status" || operation === "lead-assignment-options"
        ? undefined
        : await this.deps.webRead?.codexLeadReadiness(sessionId);
    const workspaceId =
      this.deps.claudeManaged?.managedWorkspace(sessionId) ??
      this.deps.claudeBridge?.workspaceOf(sessionId) ??
      codex?.workspaceId ??
      this.deps.store?.sessions.get(sessionId)?.workspace_id ??
      this.deps.webRead?.managedWorkspace(sessionId) ??
      undefined;
    assertAssignmentWorkspace(scope, workspaceId);
    if (
      agent === "antigravity" &&
      this.deps.antigravityAcpEnabled(this.deps.environment) &&
      (operation === "lead-designate" || operation === "lead-assign-workers")
    )
      await this.deps.webRead?.prepareAntigravityLead(sessionId);
    const confirmCodex = async <T>(workspaceId: string, confirm: () => T) =>
      codex?.requiresAdoption
        ? this.deps.webRead!.adoptCodexLead(
            sessionId,
            workspaceId,
            deviceId !== PROJECT_AGENT_LOCAL_OWNER,
            confirm,
          )
        : confirm();
    let toolsChanged = false;
    switch (operation) {
      case "lead-status":
        break;
      case "lead-assignment-options":
        return orchestration.assignmentOptions(
          ...assignmentOptionsInput(params, scope, workspaceId),
        );
      case "lead-assign-workers": {
        const input = assignedWorkersInput(params, scope, workspaceId);
        const result = await orchestration.assignWorkers({
          ...input,
          ...(codex?.requiresAdoption && {
            prepareLead: (confirm) => confirmCodex(input.workspaceId, confirm),
          }),
        });
        toolsChanged = result.designated;
        break;
      }
      case "lead-designate": {
        const { availability } = await orchestration.leadEligibility(sessionId, workspaceId);
        if (!availability.available) throw new Error(availability.reason);
        if (!workspaceId) throw new Error(REMOTE_ERROR_CODES.sessionWorkspaceUnavailable);
        const scope = params.scope && typeof params.scope === "object" ? params.scope : undefined;
        await confirmCodex(workspaceId, () =>
          orchestration.designate({
            sessionId,
            deviceId,
            workspaceId,
            scope: scope as Parameters<OrchestrationService["designate"]>[0]["scope"],
          }),
        );
        break;
      }
      case "lead-release":
        await orchestration.release(sessionId);
        break;
      case "lead-pause":
        orchestration.pause(sessionId, "user-paused", params.resumeOnMessage === true);
        break;
      case "lead-resume":
        orchestration.resume(sessionId, deviceId, authorizedLeadWorkspaces(params), workspaceId);
        break;
      case "lead-update": {
        const scope = params.scope;
        if (!scope || typeof scope !== "object" || Array.isArray(scope))
          throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
        toolsChanged = await orchestration.update({
          sessionId,
          deviceId,
          scope: scope as Parameters<OrchestrationService["update"]>[0]["scope"],
          authorizedWorkspaceIds: authorizedLeadWorkspaces(params),
          workspaceId,
        });
        break;
      }
      case REMOTE_WORKER_ROLE_CONTRACT.controlOperation:
        orchestration.setWorkerRole(
          sessionId,
          projectAgentId(params.worker),
          params.role,
          authorizedLeadWorkspaces(params),
          workspaceId,
        );
        break;
      case "lead-worker-remove":
        orchestration.removeWorker(sessionId, projectAgentId(params.worker));
        break;
      case "lead-worker-stop": {
        const worker = projectAgentId(params.worker);
        const result = await orchestration.stopWorker(sessionId, worker, deviceId);
        if (!result.accepted)
          throw new ProjectAgentCommandRefusal(
            result.reason ?? REMOTE_ERROR_CODES.projectAgentFailed,
            result.rpcReason,
          );
        if (!result.cancelled && !result.dismissed)
          this.deps.claudeManaged?.recordPersonStop(worker);
        break;
      }
      default:
        throw new Error("unsupported-lead-operation");
    }
    this.deps.claudeBridge?.leadChanged(sessionId);
    this.deps.dshBridge?.leadChanged();
    if (codex && (operation === "lead-designate" || operation === "lead-release" || toolsChanged))
      await this.deps.webRead?.restartManagedRunner(sessionId).catch(() => undefined);
    if (operation !== "lead-status") this.deps.catalogChanged("orchestration");
    const eligibility = await orchestration.leadEligibility(sessionId, workspaceId);
    return {
      lead: await orchestration.overview(
        sessionId,
        workspaceId,
        operation === "lead-status" ? authorizedLeadWorkspaces(params) : assignmentWorkspaces,
      ),
      capable: eligibility.availability.available,
      eligibility,
    };
  }

  leadOwnTurn(sessionId: string, turnId: string) {
    return handleLeadOwnTurn(
      sessionId,
      turnId,
      this.deps.orchestration,
      this.deps.dshBridge,
      (read) => this.deps.sessionRouting.withWebRead(read),
    );
  }

  laneHost(store: BackendStore, dataDir: string, claudeBootId: string): LaneHost {
    const startedAt = Date.now();
    const claudeHostState = new this.deps.ClaudeHostStateStore(dataDir, claudeBootId);
    const dsh = (sessionId: string) =>
      this.deps.dshBridge?.handles(sessionId) ? this.deps.dshBridge : null;
    const session = (sessionId: string) => {
      const summary = store.sessions.get(sessionId);
      if (summary)
        return {
          agent: summary.agent,
          workspaceId: summary.workspace_id,
          title: summary.title ?? null,
        };
      const claude =
        this.deps.claudeManaged?.managedWorkspace(sessionId) ??
        this.deps.claudeBridge?.workspaceOf(sessionId);
      if (claude) return { agent: "claude-code", workspaceId: claude, title: null };
      const codex = this.deps.webRead?.managedWorkspace(sessionId);
      return codex ? { agent: "codex", workspaceId: codex, title: null } : null;
    };
    const live: LaneHost["live"] = async (sessionId, intent) => {
      const bridge = dsh(sessionId);
      if (bridge) return bridge.live(sessionId, true);
      const agent = session(sessionId)?.agent;
      if (agent === "codex")
        return this.deps.sessionRouting.withWebRead((owner) =>
          (owner.codexSessionProvider() as CodexSessionProvider).workerLive(
            sessionId,
            true,
            intent,
          ),
        );
      const request = { operation: "live", sessionId, experimentalEnabled: true };
      if (agent === "claude-code")
        return this.deps.claudeSessionProvider!.workerLive(sessionId, intent);
      return (await this.deps.sessionRouting.withWebRead((owner) =>
        owner.request(request),
      )) as Record<string, unknown>;
    };
    const claudeLimit = (sessionId: string) =>
      usageLimitView(claudeHostState.peek(sessionId)?.usageLimit, claudeBootId);
    return {
      resumeDueUsageLimit: (id) => {
        this.deps.webRead?.resumeDueUsageLimit(id);
        this.deps.claudeBridge?.leadChanged(id);
        this.deps.sessionRouting.publishSession(id, "invalidate", { domains: ["queue"] });
      },
      workerQueueChanged: (id) =>
        this.deps.sessionRouting.publishSession(id, "invalidate", {
          domains: ["queue", "receipts"],
        }),
      antigravityAcpEnabled: this.deps.antigravityAcpEnabled(this.deps.environment),
      providerEnabled: (agent) => this.deps.providerPolicy?.isEnabled(agent) ?? true,
      assignmentProjectKey: assignmentProjectLookup(
        store,
        dataDir,
        this.deps.environment,
        (sessionId) => this.deps.claudeManaged?.catalog(sessionId, false)[0]?.indexedSessionId,
      ),
      hostResources: () => {
        const running =
          this.deps.webRead?.sessionProviders.runningSessionIds() ??
          new Set([
            ...(this.deps.claudeSessionProvider?.runningSessionIds() ?? []),
            ...this.deps.dshSessionProvider.runningSessionIds(),
          ]);
        return readHostResourceSummary(running.size);
      },
      session,
      live,
      sessionSettings: async (value) =>
        (await this.deps.sessionRouting.requestTypedSession(value, "worker")).result,
      sessionSettingsSummary: (id, source) =>
        this.deps.sessionRouting.withWebRead((owner) =>
          owner.workerSettingsObservation(id, session(id)?.agent, source),
        ),
      autoAdoptTerminalLead: (sessionId, canAdopt) =>
        this.deps.claudeSessionProvider?.autoAdoptTerminalLead(sessionId, canAdopt) ??
        Promise.resolve(false),
      deferCodexSend: (value, binding, handoff) =>
        this.deps.sessionRouting.withWebRead((owner) =>
          (owner.codexSessionProvider() as CodexSessionProvider).deferCodexSend(
            value,
            binding,
            handoff,
          ),
        ),
      cancelDeferredCodexSend: (binding, requestId) =>
        this.deps.sessionRouting.withWebRead((owner) =>
          owner.codexSessionProvider().cancelDeferredCodexSend(binding, requestId),
        ),
      refreshWorkerUsageLimit: (id) =>
        this.deps.sessionRouting.withWebRead((owner) =>
          owner.refreshWorkerUsageLimit(id, session(id)?.agent),
        ),
      observe: async (sessionId) => {
        const bridge = dsh(sessionId);
        if (bridge) return bridge.live(sessionId, false);
        const indexed = store.sessions.get(sessionId);
        const agent = indexed?.agent ?? session(sessionId)?.agent;
        if (agent === "codex")
          return this.deps.sessionRouting.withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).workerLive(sessionId, false),
          );
        if (agent === "devin") {
          if (indexed?.availability !== "readable")
            return { status: "unavailable", reason: "session-unavailable" };
          return this.deps.observeDevinWorkerUsage(dataDir, sessionId, startedAt);
        }
        if (agent === "antigravity")
          return this.deps.sessionRouting.withWebRead((owner) =>
            (owner.antigravitySessionProvider() as AntigravitySessionProvider).workerLive(
              sessionId,
            ),
          );
        if (agent === "claude-code")
          return this.deps.claudeSessionProvider!.observeWorker(sessionId, () =>
            claudeLimit(sessionId),
          );
        return (await this.deps.sessionRouting.withWebRead((owner) =>
          owner.request({ operation: "live", sessionId }),
        )) as Record<string, unknown>;
      },
      managedLeadNeedsUser: (sessionId) => {
        if (!this.deps.claudeManaged?.managedWorkspace(sessionId)) return false;
        const state = claudeHostState.peek(sessionId);
        const limit = usageLimitView(state?.usageLimit, claudeBootId);
        return (
          (limit !== null && limit.continueAt === null && limit.manual !== null) ||
          (state !== null && this.deps.claudeScheduleNeedsUser(state))
        );
      },
      control: (value, intent, interaction, beforeAcpDispatch) => {
        if (typeof value.sessionId !== "string") throw new Error("session-unavailable");
        if (intent === "desktop-owner-handoff") {
          if (value.operation !== "send" || session(value.sessionId)?.agent !== "codex")
            throw new Error("session-unavailable");
          return this.deps.sessionRouting.withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).workerDesktopSend(value),
          );
        }
        if (intent === "codex-worker-turn") {
          if (session(value.sessionId)?.agent !== "codex") throw new Error("session-unavailable");
          return this.deps.sessionRouting.withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).workerTurnSend(value),
          );
        }
        const sessionId = value.sessionId;
        return this.deps.sessionRouting.auditApprovalDecision(
          value,
          { source: { kind: "project-agent" } },
          () => {
            const bridge = dsh(sessionId);
            if (bridge) return bridge.request(value);
            if (session(sessionId)?.agent === "claude-code")
              return this.deps.claudeSessionProvider!.native(
                this.deps.claudeWorkerControlInput(value),
              );
            return this.deps.sessionRouting.withWebRead((owner) =>
              owner.managedControl(value, false, { delegated: true, beforeAcpDispatch }),
            );
          },
          interaction,
        );
      },
      reconcileWorkerRestart: async (lease) => {
        const settled = await (lease.executionMode === "claude-managed"
          ? this.deps.claudeManaged!.reconcileWorkerRestart(lease)
          : this.deps.sessionRouting.withWebRead((owner) => owner.reconcileWorkerRestart(lease)));
        if (settled)
          this.deps.sessionRouting.publishSession(lease.sessionId, "invalidate", {
            domains: ["receipts", "ownership"],
          });
        return settled;
      },
      restart: async (request, beforeDispatch) => {
        const target = session(request.sessionId);
        if (!target || target.workspaceId !== request.workspaceId)
          return {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "workspace-not-allowed",
          };
        switch (target.agent) {
          case "claude-code":
            if (this.deps.claudeSessionProvider)
              return this.deps.claudeSessionProvider.restartWorker(request, beforeDispatch);
            break;
          case "codex":
            return this.deps.sessionRouting.withWebRead((owner) =>
              (owner.codexSessionProvider() as CodexSessionProvider).restartWorker(
                request,
                beforeDispatch,
              ),
            );
          case "devin":
            return this.deps.sessionRouting.withWebRead((owner) =>
              owner.devinSessionProvider().restartWorker(request, beforeDispatch),
            );
        }
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "worker-restart-unsupported",
        };
      },
      events: async (sessionId, limit) => {
        const bridge = dsh(sessionId);
        if (bridge) {
          const nativeId = bridge.nativeId(sessionId);
          return nativeId
            ? ((await bridge.events(nativeId, null, limit)).events as unknown as Array<
                Record<string, unknown>
              >)
            : [];
        }
        if (session(sessionId)?.agent === "antigravity") {
          const events = await this.deps.sessionRouting.withWebRead((owner) =>
            owner.antigravityWorkerEvents(sessionId, limit),
          );
          if (events) return events;
        }
        const request = { operation: "events", sessionId, limit };
        const page = (await (session(sessionId)?.agent === "claude-code"
          ? this.deps.claudeManaged?.hasManagedSession(sessionId)
            ? this.deps.claudeManaged.request(request)
            : this.deps.claudeRouting.readIndexedClaudeEvents(request, sessionId)
          : this.deps.sessionRouting.withWebRead((owner) =>
              owner.request({ ...request, retainCursor: false }),
            ))) as {
          events?: unknown;
        };
        return Array.isArray(page?.events) ? (page.events as Array<Record<string, unknown>>) : [];
      },
      projectAgentRole: this.deps.projectAgentRoleAdapters({
        session,
        claude: this.deps.claudeManaged,
        bridge: () => this.deps.claudeBridge,
        dsh: this.deps.dshBridge,
        web: (read) => this.deps.sessionRouting.withWebRead(read),
        antigravityEnabled: this.deps.antigravityAcpEnabled(this.deps.environment),
      }),
      endedTurns: async (sessionId) => {
        const bridge = dsh(sessionId);
        if (bridge) return bridge.endedTurns(sessionId);
        switch (session(sessionId)?.agent) {
          case "claude-code":
            return (await this.deps.claudeManaged?.endedTurns(sessionId)) ?? [];
          case "devin":
            return this.deps.sessionRouting.withWebRead((owner) =>
              owner.devinEndedTurns(sessionId),
            );
          case "antigravity":
            // ACP replay has messages and tool calls, without a persisted turn outcome.
            return [];
          default:
            return this.deps.sessionRouting.withWebRead((owner) => owner.endedTurns(sessionId));
        }
      },
      workspaces: () =>
        (store.listWorkspaces() as Array<{ id: string; name?: string; path: string }>).map(
          (workspace) => ({ id: workspace.id, name: workspace.name ?? workspace.path }),
        ),
    };
  }
}
