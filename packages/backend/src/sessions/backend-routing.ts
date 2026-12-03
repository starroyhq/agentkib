import { withSessionActivities } from "../session-activities";
import { launchDevinTerminal } from "../session-handoff-launch";
import { CATALOG_CHECKOUT_TIMEOUT_MS } from "../catalog-checkout-work";
import { BackendTaskError, currentTask } from "../task-executor";
import { webDiff } from "../web-diff";
import type { WebReadRequests } from "../web-read";
import {
  legacySessionFields,
  isDesktopWorkspaceResumePreview,
  readHostSessionRequest,
  readSessionRequest,
  requireHostSessionMethod,
  restrictSessionCommands,
  type HostSessionRequest,
  type SessionMethod,
  isScopedSessionRead,
  isWebSessionViewRead,
} from "./routing";
import { quitWorkSessions } from "./quit-work-sources";
import {
  approvalAuditDecision,
  approvalAuditEvidence,
  approvalAuditIdentitySchema,
  approvalAuditListSchema,
  approvalAuditReceipt,
  classifyAuditDecision,
  expiredApprovalAuditSchema,
  isApprovalDecision,
  recordApprovalDecision,
  recordExpiredApproval,
  type ApprovalAuditTarget,
} from "./approval-audit-decisions";
import { hostControlValidationSchema, runProviderValidation } from "./validate/control";
import { readStateRequest } from "../read-state-request";
import { isSessionPinRow, parseSessionPinRequest } from "../session-pins";
import { z } from "zod";
import os from "node:os";
import { parameters, RpcFault } from "../rpc";
import { readSessionHistory } from "../session-history-errors";
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  RUNTIME_METHODS,
  sessionCollection,
  managedAgentOf,
  type SessionApprovalAuditContext,
  type SessionStreamEvent,
  type SubagentCatalog,
} from "@agentkib/runtime-protocol";
import { endedSessionState, invalidatesContent } from "../session-history-invalidation";
import {
  afterCatalogMutation,
  catalogRequestParams,
  isCatalogRecord,
} from "../session-catalog-stream";
import { projectCatalogRoles } from "../orchestration-notifications";
import { finishCatalogReadStage, startCatalogReadStage } from "../catalog-read-trace";
import {
  checkedCatalogScope,
  runScopedSession,
  withScopeDispatch,
  type ScopeDispatchCheck,
} from "./session-scope";
import { watchScopeTarget } from "./scope-target-watch";
import { requestScopedCatalog, type CatalogSelection } from "./scoped-catalog";
import { readPreferences } from "../preferences";
import { SCHEDULE_CHANGED, schedulesMayBeReady } from "@agentkib/runtime-protocol";
import type { BackendRoutingDependencies } from "./backend-routing-dependencies";

export class BackendSessionRouting {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  /**
   * A session AgentKib deleted is let go by delegation: as a worker its place is free, as a lead
   * it ends (`OrchestrationService.sessionGone`).
   */
  deleted<T>(params: Record<string, unknown>, result: Promise<T>): Promise<T> {
    return result.then(async (value) => {
      if (
        typeof params.sessionId === "string" &&
        value &&
        typeof value === "object" &&
        (value as { deleted?: unknown }).deleted === true
      )
        await this.deps.orchestration?.sessionGone(params.sessionId).catch(() => undefined);
      return value;
    });
  }

  routeSession(method: SessionMethod, params: Record<string, unknown>) {
    const host = readHostSessionRequest(method, params);
    const hostOperation = host?.request.operation;
    requireHostSessionMethod(method, hostOperation);
    if (host?.request.operation === "observe-worker" && !host.target && !host.scope)
      return this.deps.observeOpenedWorker(
        host.request,
        this.deps.orchestration?.registry,
        this.deps.claudeSessionProvider,
      );
    const invoke = () =>
      this.deps.withCodexWorkspaceResume(host?.workspaceResume, () => {
        if (host && (hostOperation === "events" || hostOperation === "desktop-events"))
          return readSessionHistory(() => this.requestHostSession(host));
        return host ? this.requestHostSession(host) : this.requestTypedSession(params);
      });
    const dispatch = (check?: ScopeDispatchCheck) => {
      const run = withScopeDispatch(invoke, check);
      const result = this.auditApprovalDecision(host?.request ?? params, host?.approvalAudit, run);
      return (
        this.deps.sentAttachments?.response(host?.request, result) ??
        afterCatalogMutation(hostOperation ?? params.operation, result, !!host, () =>
          this.deps.catalogChanged("session-publish", false),
        )
      );
    };
    if (!host?.scope) return dispatch();
    const store = this.deps.store!;
    const registration = (id: string) =>
      this.deps.store === store ? store.workspaces.scopeRegistration(id) : undefined;
    return runScopedSession(
      {
        stamp: () => this.deps.scope.stamp(),
        registration,
        watch: ({ workspaceId, session, nativeId }) =>
          watchScopeTarget(
            this.deps.scope,
            store,
            this.deps.dataDir!,
            () => registration(workspaceId) || undefined,
            session,
            nativeId,
            (id) => this.deps.claudeManaged?.savedScope(id),
          ),
        session: (id, captureNative) =>
          this.withWebRead(async (owner) =>
            checkedCatalogScope(
              await owner.catalogScope(id, this.deps.claudeManaged!, captureNative, true),
              store.sessions.get(id),
              this.deps.claudeManaged!.savedScope(id),
              this.deps.dshBridge?.boundScope(id),
              owner.devinSessionProvider().boundScope(id),
            ),
          ),
        subscribe: (id, cursor, scope) => this.deps.sessionStream!.subscribe(id, cursor, scope),
        catalog: (claim) =>
          requestScopedCatalog(
            host.request,
            claim,
            () =>
              this.deps.scope.registry(store.workspaces, this.deps.dataDir!, { unambiguous: true }),
            (params, selection) => this.#readCatalog(params, selection),
            (rows, readerScope, source) => this.deps.readStates!.project(rows, readerScope, source),
          ),
      },
      { ...host, scope: host.scope },
      dispatch,
    );
  }

  requestHostSession({ target, request, ...options }: HostSessionRequest) {
    const { restrictCodexNativePolicy, approvalAudit, terminalDisplay } = options;
    if (target === "claude-code" && options.claudeSendPhase && request.operation === "send")
      return this.deps.claudeSessionProvider!.hostSend(request, options.claudeSendPhase);
    if (isDesktopWorkspaceResumePreview({ target, request, ...options }))
      return this.withWebRead((owner) => owner.prepareCodexWorkspaceResume(request));
    const params =
      terminalDisplay && request.operation === "live" ? { ...request, terminalDisplay } : request;
    const image = this.deps.sentAttachments?.image(params);
    if (image) return image;
    if (!target && params.operation === "approval-audit-list") {
      const input = parameters(approvalAuditListSchema, params);
      return this.deps.approvalAudit!.list({
        before: input.before,
        limit: input.limit,
        workspaceScopes: input.workspaces,
      });
    }
    if (!target && params.operation === "approval-audit-expired") {
      const input = parameters(expiredApprovalAuditSchema, params);
      if (!approvalAudit) throw new Error("invalid-approval-audit-source");
      return this.#recordExpiredApproval(input, approvalAudit);
    }
    if (!target && params.operation === "notification-worker-status") {
      const input = parameters(
        z.strictObject({
          operation: z.literal("notification-worker-status"),
          sessionIds: z.array(z.string().min(1).max(256)).min(1).max(16),
          kind: z.enum(["completed", "failed", "approval", "question"]),
        }),
        params,
      );
      if (!this.deps.orchestration) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
      return this.deps.orchestration.workerNotificationStatus(input.sessionIds, input.kind);
    }
    if (target === "claude-code") return this.deps.claudeRouting.requestClaudeManaged(params);
    if (target === "codex")
      return this.deps.codexRouting.requestCodexSession(params, restrictCodexNativePolicy);
    if (params.operation === "provider-validate-control") {
      const call = hostControlValidationSchema.parse(params.call);
      const agent =
        this.deps.store!.sessions.get(call.sessionId)?.agent ??
        (this.deps.claudeManaged?.hasManagedSession(call.sessionId) ? "claude-code" : "codex");
      return this.withWebRead((owner) =>
        runProviderValidation(call, agent, owner.sessionProviders.typed(agent)?.validateControl),
      );
    }
    if (
      typeof params.sessionId === "string" &&
      typeof params.operation === "string" &&
      this.deps.store!.sessions.get(params.sessionId)?.agent === "deepseek-harness"
    ) {
      const handled = this.deps.dshSessionProvider.legacy(params.operation, params);
      if (handled !== undefined) return handled;
    }
    return this.requestWebSession(params, options);
  }

  #approvalAuditTarget(sessionId: string): ApprovalAuditTarget | undefined {
    const store = this.deps.store;
    if (!store) return;
    const indexed = store.sessions.get(sessionId);
    let agent = managedAgentOf(indexed?.agent);
    let workspaceId = indexed?.workspace_id ?? null;
    if (!indexed) {
      workspaceId =
        this.deps.claudeManaged?.managedWorkspace(sessionId) ??
        this.deps.claudeBridge?.workspaceOf(sessionId) ??
        null;
      if (workspaceId) agent = "claude-code";
      if (!agent && this.deps.dshBridge?.handles(sessionId)) {
        const live = this.deps.dshBridge.live(sessionId, false);
        agent = "deepseek-harness";
        workspaceId = typeof live.workspaceId === "string" ? live.workspaceId : null;
      }
      if (!agent && this.deps.webRead) {
        workspaceId = this.deps.webRead.managedWorkspace(sessionId);
        if (workspaceId || this.deps.webRead.codexLeadCapable(sessionId)) agent = "codex";
      }
    }
    if (!agent) return;
    let workspacePath: string | undefined;
    if (workspaceId)
      try {
        workspacePath = store.workspacePath(workspaceId);
      } catch {
        // Projectless sessions and removed workspaces have no registered path.
      }
    return { agent, workspaceId: workspaceId ?? undefined, workspacePath };
  }

  auditApprovalDecision<T>(
    params: Record<string, unknown>,
    metadata: SessionApprovalAuditContext | undefined,
    run: () => T,
    interaction?: Record<string, unknown>,
  ): T | Promise<Awaited<T>> {
    const audit = this.deps.approvalAudit;
    const { operation } = params;
    if (!audit || !isApprovalDecision(operation)) return run();
    const request = approvalAuditIdentitySchema.safeParse(params);
    if (!request.success) return run();
    let target: ApprovalAuditTarget | undefined;
    try {
      target = this.#approvalAuditTarget(request.data.sessionId);
    } catch {
      // An unavailable audit target must not break the provider's existing admission path.
      return run();
    }
    if (!target) return run();
    const source = metadata?.source ?? { kind: "desktop" };
    const fallback = {
      source,
      risk: metadata?.risk,
      decision: metadata?.decision ?? approvalAuditDecision(operation, params, interaction),
    };
    const matched = target;
    let evidence = interaction
      ? classifyAuditDecision(matched.agent, operation, params, interaction, matched.workspacePath)
      : undefined;
    const bridge = this.deps.dshBridge;
    if (
      !evidence &&
      !metadata?.decision &&
      operation === "answer" &&
      matched.agent === "deepseek-harness" &&
      bridge?.handles(request.data.sessionId)
    ) {
      try {
        evidence = approvalAuditEvidence(
          bridge.live(request.data.sessionId, false),
          params,
          matched.workspacePath,
        );
      } catch {
        // The native control still owns admission if the audit cannot project the card.
      }
    }
    if (!evidence)
      return recordApprovalDecision(audit, operation, request.data, matched, fallback, run);
    return evidence
      .catch(() => ({}))
      .then((evidence) =>
        recordApprovalDecision(
          audit,
          operation,
          request.data,
          matched,
          { ...fallback, ...evidence },
          run,
        ),
      );
  }

  async #recordExpiredApproval(
    input: z.infer<typeof expiredApprovalAuditSchema>,
    metadata: NonNullable<HostSessionRequest["approvalAudit"]>,
  ) {
    const target = this.#approvalAuditTarget(input.sessionId);
    if (target)
      await recordExpiredApproval(
        this.deps.approvalAudit!,
        input.interactionKind === "approval" ? "approve" : "answer",
        input,
        target,
        {
          ...metadata,
          decision:
            metadata.decision ??
            approvalAuditDecision(
              input.interactionKind === "approval" ? "approve" : "answer",
              input,
            ),
        },
      );
    return null;
  }

  settleApprovalAuditReceipt(receipt: unknown, deviceId: unknown): void {
    const update = approvalAuditReceipt(receipt);
    const audit = this.deps.approvalAudit;
    if (!update || !audit || typeof deviceId !== "string") return;
    try {
      const target = this.#approvalAuditTarget(update.sessionId);
      if (target)
        void audit
          .finishReceipt({ ...update, agent: target.agent, deviceId })
          .catch(() => undefined);
    } catch {
      // Receipt delivery does not depend on being able to update the audit history.
    }
  }

  async requestTypedSession(params: Record<string, unknown>, source?: "worker") {
    const { agent: requestedAgent, request } = readSessionRequest(params);
    const agent =
      request.operation === "create"
        ? requestedAgent === undefined
          ? "codex"
          : requestedAgent
        : (this.deps.store!.sessions.get(request.sessionId)?.agent ??
          (this.deps.claudeManaged?.hasManagedSession(request.sessionId)
            ? "claude-code"
            : "codex"));
    const response =
      agent === "deepseek-harness"
        ? await this.deps.dshSessionProvider.request(request)
        : agent === "claude-code"
          ? await this.deps.claudeSessionProvider!.request(request, source)
          : await this.withWebRead((owner) => {
              const provider = owner.sessionProviders.typed(
                agent,
                request.operation === "create" || request.operation === "settings-prepare"
                  ? undefined
                  : async (value) => this.requestWebSession(legacySessionFields(value)),
              );
              if (!provider) throw new Error("unsupported-session-provider");
              return source && request.operation === "settings-state"
                ? provider.request(request, source)
                : provider.request(request);
            });
    return restrictSessionCommands(request, response);
  }

  requestWebSession(params: Record<string, unknown>, host?: Omit<HostSessionRequest, "request">) {
    const { restrictCodexNativePolicy: restrictPolicy, scope, ...catalog } = host ?? {};
    if (params.operation === "session-pin") {
      const input = parseSessionPinRequest(params);
      return this.#setSessionPin(input.sessionId, input.workspaceId, input.pinned);
    }
    if (isScopedSessionRead(params.operation))
      return this.withWebRead((owner) => owner.scopedSessionRead(params, this.deps.claudeManaged!));
    if (params.operation === "read-state" || params.operation === "read-state-update")
      return readStateRequest(this.deps.readStates, params);
    const {
      readerScope,
      assignmentScopeCheck,
      caller,
      params: unscoped,
    } = catalogRequestParams(params);
    params = unscoped;
    if (params.operation === "diff") return webDiff(params, this.deps.store!, this.deps.git!);
    if (params.operation === "session-image")
      return typeof params.sessionId === "string" &&
        this.deps.claudeManaged!.hasManagedSession(params.sessionId)
        ? this.deps.claudeManaged!.request(params)
        : this.withWebRead((owner) => owner.request(params));
    // Claude managed sessions run in their registered workspace root, so they have no
    // narrower directory; every other session reads it from the index or Codex ledger.
    if (params.operation === "session-directory")
      return typeof params.sessionId === "string" &&
        this.deps.claudeManaged!.hasManagedSession(params.sessionId)
        ? { cwd: null }
        : this.withWebRead((owner) => owner.request(params));
    if (params.operation === "provider-options") {
      const { agent, operation: _operation, ...scope } = params;
      return this.withWebRead((owner) => owner.sessionProviderOptions(agent, scope));
    }
    if (params.operation === "provider-workspace-resources") {
      const { agent, operation: _operation, ...scope } = params;
      return this.withWebRead((owner) => owner.sessionProviderWorkspaceResources(agent, scope));
    }
    if (params.operation === "provider-create") {
      const { agent, operation: _operation, ...fields } = params;
      return this.withWebRead((owner) => owner.sessionProviderCreate(agent, fields));
    }
    if (params.operation === "dsh-create" || params.operation === "dsh-options")
      return this.deps.dshSessionProvider.legacy(params.operation, params);
    // A Devin session has no ID until its first turn has run; the web reader starts it.
    if (params.operation === "devin-create")
      return this.withWebRead((owner) => owner.devinCreate(params));
    // Devin CLI's own login or workspace trust, run in a terminal for the person to finish.
    if (params.operation === "devin-terminal") {
      const action = params.action === "login" || params.action === "trust" ? params.action : null;
      if (!action) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
      const environment = this.deps.devinChildEnvironment({
        ...process.env,
        ...this.deps.environment,
      });
      const executable = this.deps.devinExecutable(environment);
      if (!executable) throw new Error(REMOTE_ERROR_CODES.devinCliUnavailable);
      const cwd =
        action === "trust"
          ? this.deps.store!.workspacePath(z.string().min(1).max(256).parse(params.workspaceId))
          : (environment.HOME ?? environment.USERPROFILE ?? os.homedir());
      return launchDevinTerminal(
        action,
        executable,
        cwd,
        this.deps.handoffWork.commands,
        environment,
      );
    }
    if (params.operation === "devin-options")
      return this.withWebRead((owner) => owner.devinOptions());
    // Resolve the provider from persisted identity, never from a browser-supplied agent.
    // Fresh Claude sessions are not indexed until their first native transcript exists.
    if (typeof params.sessionId === "string" && params.operation !== "catalog") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const claudeSession =
        this.deps.store!.sessions.get(sessionId)?.agent === "claude-code" ||
        this.deps.claudeManaged!.hasManagedSession(sessionId);
      if (claudeSession) {
        if (params.operation === "subagents" || params.operation === "subagent-events")
          return this.deps.claudeManaged!.request(params);
        if (
          params.operation === "events" &&
          this.deps.store!.sessions.get(sessionId)?.agent === "claude-code" &&
          !this.deps.claudeManaged!.hasManagedSession(sessionId)
        )
          return this.deps.claudeRouting.readIndexedClaudeEvents(params, sessionId);
        return this.deps.claudeRouting.requestClaudeManaged(params);
      }
    }
    if (isWebSessionViewRead(params.operation))
      return this.withWebRead((owner) => owner.request(params));
    if (params.operation === "settings-state")
      return this.withWebRead((owner) => owner.sessionProviderSettingsState(params));
    if (params.operation === "queue-list")
      return this.withWebRead((owner) => owner.managedQueueList(params));
    if (["capabilities", "inspect"].includes(String(params.operation)))
      return this.withWebRead((owner) => owner.managedQuery(params));
    if (params.operation === "resume")
      return this.withWebRead((owner) => owner.managedResume(params, restrictPolicy));
    if (params.operation === "unarchive")
      return this.withWebRead((owner) => owner.managedUnarchive(params));
    if (params.operation === "delete")
      return this.deleted(
        params,
        this.withWebRead((owner) => owner.managedDelete(params)),
      );
    if (
      [
        "send",
        "stop",
        "approve",
        "answer",
        "steer",
        "queue-add",
        "queue-update",
        "queue-pause",
        "queue-resume",
        "queue-delete",
        "queue-reorder",
        "rename",
        "archive",
        "settings",
        "goal-set",
        "goal-pause",
        "goal-resume",
        "goal-clear",
        "fork",
        "compact",
        "terminals-clean",
      ].includes(String(params.operation))
    )
      return this.deps.codexRouting.codexControl(params, restrictPolicy);
    if (params.operation !== "catalog" || Object.keys(params).length !== 1)
      return this.withWebRead((owner) => owner.request(params));
    return this.deps.catalogRead.readProjection(
      () => this.#readCatalog(params),
      { ...(!scope && catalog), assignmentScopeCheck, readerScope, caller },
      (rows, scope) => this.deps.readStates!.project(rows, scope),
    );
  }

  #readCatalog(params: Record<string, unknown>, selection?: CatalogSelection) {
    return this.withWebRead(async (owner) => {
      const checkoutDeadline = Date.now() + CATALOG_CHECKOUT_TIMEOUT_MS;
      const catalog = await owner.request(params, checkoutDeadline, selection);
      if (!isCatalogRecord(catalog)) return catalog;
      const claude = this.deps.claudeManaged!;
      if (!selection) void claude.refreshExternalTurns().catch(() => undefined);
      const claudeStartedAt = startCatalogReadStage();
      const rows = this.deps.readClaudeCatalog(claude, this.deps.claudeBridge, selection);
      finishCatalogReadStage("claude-records", claudeStartedAt);
      const merged = await this.deps.mergeClaudeCatalogRows(
        catalog.sessions,
        rows,
        (records) =>
          owner.annotateCatalogWorktrees(records, checkoutDeadline, selection?.workspaces),
        (row, id) =>
          row.agent === "deepseek-harness"
            ? this.deps.projectDshCatalogRow(this.deps.dshBridge, id, row)
            : row,
      );
      const projectionStartedAt = startCatalogReadStage();
      const { sessions: withRoles, orchestrationUnavailable } = projectCatalogRoles(
        merged,
        this.deps.orchestration,
      );
      const pinned = this.deps.sessionPins?.project(withRoles) ?? withRoles;
      const organized = claude.projectLocalTitles(pinned);
      finishCatalogReadStage("projection", projectionStartedAt);
      return {
        ...catalog,
        ...(orchestrationUnavailable && { orchestrationUnavailable }),
        sessions: organized,
      };
    });
  }

  async quitWorkSessions(): Promise<{ sessionId: string; title: string; agent: string }[]> {
    const catalog = await this.deps.request(RUNTIME_METHODS.sessionRequest, {
      host: { request: { operation: "catalog", catalogCaller: "task-summary" } },
    });
    return quitWorkSessions(catalog);
  }

  async #setSessionPin(sessionId: string, workspaceId: string | undefined, pinned: boolean) {
    const pins = this.deps.sessionPins;
    if (!pins) throw new Error("session-pin-unavailable");
    const row = workspaceId
      ? await this.#catalogPinRow(sessionId, workspaceId)
      : await this.withWebRead(() => {
          // Only trusted desktop requests can omit the workspace scope. These virtual
          // collections aren't visible or addressable by a paired caller.
          const indexed = this.deps.store?.sessions.get(sessionId);
          const enabled = this.deps.dataDir
            ? readPreferences(this.deps.dataDir).session_index_enabled
            : false;
          if (
            !indexed ||
            indexed.agent !== "codex" ||
            !sessionCollection(indexed.workspace_id) ||
            (enabled !== undefined && enabled !== true)
          )
            return undefined;
          return indexed;
        });
    if (this.deps.sessionPins !== pins) throw new Error("session-pin-unavailable");
    if (!row) throw new Error("session-not-found");
    const confirmed = await pins.set(row, pinned);
    if (this.deps.sessionPins !== pins) throw new Error("session-pin-unavailable");
    this.deps.catalogChanged("session-publish", false);
    return { pinned: confirmed };
  }

  async #catalogPinRow(sessionId: string, workspaceId: string) {
    const catalog = (await this.requestWebSession({
      operation: "catalog",
      catalogCaller: "pin",
    })) as {
      sessions?: unknown[];
    };
    return catalog.sessions
      ?.filter(isSessionPinRow)
      .find((session) => session.id === sessionId && session.workspace_id === workspaceId);
  }

  async withWebRead<T>(operation: (owner: WebReadRequests) => T): Promise<Awaited<T>> {
    if (!this.deps.webRead) {
      const store = this.deps.store,
        sessions = this.deps.sessions,
        dataDir = this.deps.dataDir;
      if (!store || !sessions || !dataDir)
        throw new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          "TypeScript backend has not been initialized",
        );
      const { assembleRuntimeProviders } = await import("./runtime-providers");
      currentTask()?.checkpoint();
      if (this.deps.stopping) throw new BackendTaskError("backend-closing");
      // Initialization or shutdown can run during import. Attach only to the same open store.
      if (this.deps.store !== store)
        throw new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          "Backend initialization changed while loading web services",
        );
      const checkoutWork = this.deps.catalogCheckoutWork;
      this.deps.webRead ??= assembleRuntimeProviders(
        [
          store,
          sessions,
          dataDir,
          () => this.deps.sessionIndex?.generation() ?? -1n,
          { ...process.env, ...this.deps.environment },
          (sessionId, type, payload, live, item) =>
            this.publishSession(sessionId, type, payload, live, item),
          (sessionId) => this.deps.sessionStream?.hasSubscribers(sessionId) ?? false,
          this.deps.sessionIndex,
          () => this.deps.catalogChanged("session-publish", false),
          this.deps.claudeSessionProvider,
          this.deps.dshSessionProvider,
          this.deps.workerObserver.controlled,
          async (request) => this.requestWebSession(request),
          {
            userDelegationPaused: (id) =>
              this.deps.orchestration?.userDelegationPaused(id) === true,
            checkDeferredCodexSend: (owner) =>
              this.deps.orchestration?.checkDeferredCodexSend(owner) ?? "revoked",
            deferredCodexSendResult: (owner, requestId, result) =>
              this.deps.orchestration?.deferredCodexSendResult(owner, requestId, result),
          },
          checkoutWork && ((input, deadlineAt) => checkoutWork.read(input, deadlineAt)),
          this.deps.providerPolicy,
        ],
        {
          lanes: {
            taskStarted: this.deps.workerObserver.taskStarted,
            turnEnded: this.deps.workerObserver.turnEnded,
            waiting: this.deps.workerObserver.waiting,
            ownTurn: (sessionId, turnId) => void this.deps.leadHost.leadOwnTurn(sessionId, turnId),
            limitEnded: (sessionId) => this.deps.orchestration?.limitEnded(sessionId),
          },
          results: (target, result, timing) =>
            this.deps.readStates?.recordTerminal(target, result, timing),
          leadEndpoint: (sessionId) =>
            this.deps.orchestration?.leadEndpoint(sessionId) ?? Promise.resolve(null),
        },
      );
    }
    return await operation(this.deps.webRead);
  }

  usesStreamSubagents(live: Record<string, unknown>): boolean {
    return (
      live.executionMode === "claude-managed" ||
      live.executionMode === "codex-managed" ||
      live.executionMode === "codex-follower"
    );
  }

  #activityScope(
    sessionId: string,
    live: Record<string, unknown>,
  ): (Record<string, unknown> & { activityBinding?: string }) | undefined {
    if (live.executionMode === this.deps.DEVIN_EXECUTION_MODE)
      return { ...live, activityBinding: undefined };
    if (live.executionMode !== this.deps.DSH_EXECUTION_MODE) return undefined;
    const activityBinding = this.deps.dshBridge?.activitySubagentScope(sessionId);
    return activityBinding ? { ...live, activityBinding } : undefined;
  }

  async readStreamSubagents(sessionId: string, live: Record<string, unknown>) {
    const scope = this.#activityScope(sessionId, live);
    const readLegacy = async () =>
      this.deps.request(RUNTIME_METHODS.sessionRequest, {
        host: { request: { operation: "subagents", sessionId } },
      });
    let devinRead: Promise<SubagentCatalog | undefined> | undefined;
    const readDevin = async () =>
      (devinRead ??= this.deps.sessions?.activitySubagentsForDevin(sessionId));
    // Share the Devin chain read. The legacy stream cache still applies its original agent filter.
    const legacy = this.deps.childSnapshots.read(
      sessionId,
      live,
      live.executionMode === this.deps.DEVIN_EXECUTION_MODE ? readDevin : readLegacy,
    );
    const activities = scope
      ? this.deps.activitySnapshots.read(sessionId, scope, async () =>
          scope.activityBinding
            ? this.deps.dshBridge?.activitySubagents(sessionId, scope.activityBinding)
            : readDevin(),
        )
      : undefined;
    const [subagents] = await Promise.all([legacy, activities]);
    return subagents;
  }

  currentActivitySubagents(sessionId: string, live: Record<string, unknown>) {
    if (this.usesStreamSubagents(live)) return this.deps.childSnapshots.current(sessionId, live);
    const scope = this.#activityScope(sessionId, live);
    return scope ? this.deps.activitySnapshots.current(sessionId, scope) : undefined;
  }

  publishSession(
    sessionId: string,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
    textItem?: Record<string, unknown>,
    catalogFromBridge = false,
    observationOnly = false,
  ) {
    if (observationOnly && type === "state") {
      this.deps.sessionStream?.publish(sessionId, type, payload, live, undefined, true);
      return;
    }
    if (schedulesMayBeReady(type, payload, live)) this.deps.notify(SCHEDULE_CHANGED, {});
    const contentInvalidated = invalidatesContent(type, payload.domains);
    if (contentInvalidated) {
      this.deps.childSnapshots.invalidate(sessionId || undefined);
      this.deps.activitySnapshots.invalidate(sessionId || undefined);
      this.deps.snapshotHistory?.invalidate(sessionId || undefined);
      // Claude's completion already invalidates the catalog via read-state recording.
      const { domains } = payload;
      if (!catalogFromBridge && Array.isArray(domains) && domains.includes("catalog"))
        this.deps.catalogChanged("session-publish");
    } else if (type !== "invalidate") {
      const state = live ?? payload;
      this.deps.childSnapshots.publish(sessionId, state);
      // CLI notifications can have partial child lists. Keep the children
      // already known in this binding when projecting a replacement activities array.
      const withActivities = withSessionActivities(
        state,
        this.currentActivitySubagents(sessionId, state),
        type === "state" &&
          (this.usesStreamSubagents(state) ||
            state.executionMode === this.deps.DSH_EXECUTION_MODE ||
            state.executionMode === this.deps.DEVIN_EXECUTION_MODE),
      );
      if (payload === state) payload = withActivities;
      if (live) live = withActivities;
    }
    if (type === "item-upsert" || type === "snapshot")
      payload = this.deps.sentAttachments?.projectConversation(sessionId, payload) ?? payload;
    if (!catalogFromBridge && live && (type === "state" || type === "snapshot"))
      this.deps.noticeStates.update(sessionId, live);
    this.deps.sessionStream?.publish(sessionId, type, payload, live, textItem);
    if (!catalogFromBridge && sessionId && (type === "state" || (type === "snapshot" && live)))
      this.deps.sessionStream?.catalogContinuation(sessionId, live ?? payload);
    if (contentInvalidated || endedSessionState(type, live ?? payload, observationOnly))
      this.deps.historySearch?.refresh(sessionId);
  }
}
