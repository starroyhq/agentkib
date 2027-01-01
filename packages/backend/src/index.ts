import { routeLeadReportTransfer } from "./agents/lead-report-transfer-adapter";
import { requestUserTodo } from "./orchestration/user-todo-request";
import { codexWorkspaceResume, withCodexWorkspaceResume } from "./agents/codex/workspace-resume";
import { withPersonStop } from "./sessions/person-stop";
import { Context } from "./context";
import { SessionReaders } from "./session-readers";
import type { NativeHistoryWork } from "./native-history-work";
import { SessionSubagentSnapshots } from "./session-subagent-snapshots";
import { withSessionActivities } from "./session-activities";
import {
  continueCursorNativeImport,
  CursorImportOutcomeUnknownError,
  reconcileCursorNativeImport,
} from "./cursor-native-import";
import { CursorBridge } from "./cursor-bridge";
import { ClaudeBridge, type ClaudeBridgeTarget } from "./agents/claude/claude-bridge";
import type { AccountLoginIntent, ClaudeLoginCoordinator } from "./agents/claude/claude-login-hold";
import { claudeBridgeTranscriptValidator } from "./agents/claude/claude-bridge-input-receipts";
import { claudeTerminalHandoverCallbacks } from "./agents/claude/claude-lease-recovery";
import { ClaudeBridgePluginUpdater } from "./agents/claude/claude-bridge-plugin-update";
import { readClaudeTranscriptObservation } from "./agents/claude/claude-context-usage";
import { ClaudeSessionProvider } from "./agents/claude/session-provider";
import type { CodexSessionProvider } from "./agents/codex/session-provider";
import { DSH_EXECUTION_MODE, DSH_NATIVE_TURN_OBSERVED, DshBridge } from "./agents/dsh/dsh-bridge";
import { DshHistoryImport, validateDshImportApplicationData } from "./agents/dsh/history-import";
import { dshLocalReaders } from "./agents/dsh/dsh-local-readers";
import { DshManagedRuntime, dshHome } from "./agents/dsh/dsh-managed-runtime";
import { probeDshWriter } from "./agents/dsh/dsh-writer";
import { DshLaneWatch, DshLeadWatch, dshTaskStarts } from "./agents/dsh/dsh-lanes";
import {
  continueNativeImport,
  reconcileNativeImport,
  NativeImportOutcomeUnknownError,
  validateNativeImportApplicationData,
} from "./session-native-import-owner";
import { prepareSessionHandoff } from "./session-continuation";
import { planSessionHandoff } from "./session-handoff-plan";
import { applySessionHandoff } from "./session-handoff-apply";
import {
  launchDshHandoff,
  launchDevinTerminal,
  launchPreparedHandoff,
  prepareHandoffLaunch,
} from "./session-handoff-launch";
import { SessionIndex } from "./session-index";
import { catalogCheckouts } from "./git-checkouts";
import { CATALOG_CHECKOUT_TIMEOUT_MS, CatalogCheckoutWork } from "./catalog-checkout-work";
import { HistorySearch } from "./history-search";
import { InsightRefreshWorker } from "./insight-refresh-worker";
import { ObsidianIntegration } from "./obsidian";
import { SkillsWorker } from "./skills-worker";
import { BoundedTaskQueue, BackendTaskError, commitTask, currentTask } from "./task-executor";
import { HandoffWork } from "./handoff-work";
import { AgentTools } from "./agent-tools";
import { McpManagement } from "./mcp-management";
import { McpConnectionBatch } from "./mcp-connection-batch";
import { McpManager } from "./mcp";
import { McpBuiltins } from "./mcp-builtin";
import { McpHub, type McpNetworkSettings } from "./mcp-hub";
import { McpOAuth } from "./mcp-oauth";
import { planSessionMcpConnection } from "./mcp-continuation";
import { mcpConnectionInfo, planMcpConnection, verifyMcpConnection } from "./mcp-connection";
import { planNativeMcpMigration } from "./mcp-migration-plan";
import { webDiff } from "./web-diff";
import { queryWithDeleteProtection as roleQuery } from "./sessions/capability-delete-protection";
import type { WebReadRequests } from "./web-read";
import { dshLeadReports } from "./agents/dsh/dsh-host-queue";
import { DshSessionProvider } from "./agents/dsh/session-provider";
import {
  isSessionMethod,
  legacySessionFields,
  isDesktopWorkspaceResumePreview,
  readHostSessionRequest,
  withSessionDeleteAdmission,
  readSessionRequest,
  requireHostSessionMethod,
  restrictSessionCommands,
  type HostSessionRequest,
  type SessionMethod,
  isScopedSessionRead,
  isWebSessionViewRead,
} from "./sessions/routing";
import { quitWorkProviderWiring } from "./sessions/quit-work-provider-wiring";
import { QuitWork, quitWorkDecisionSchema } from "./sessions/quit-work";
import { handleQuitWorkRoute, isQuitWorkRoute } from "./sessions/quit-work-routes";
import {
  observePriorCodexQuitWork,
  quitWorkSessions,
  resolveQuitWorkReceipt,
} from "./sessions/quit-work-sources";
import { SessionApprovalAuditStore } from "./sessions/approval-audit";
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
} from "./sessions/approval-audit-decisions";
import { hostControlValidationSchema, runProviderValidation } from "./sessions/validate/control";
import { RemoteGateways } from "./remote-gateways";
import { RemoteAgent } from "./remote-agent";
import { WorkspaceStorageOwner } from "./storage";
import { QuotaOwner } from "./quota";
import {
  ClaudeHostControlPreflightError,
  ClaudeManagedReadOwner,
} from "./agents/claude/claude-managed-read";
import { ProjectAgentCommandRefusal, projectAgentRpcRefusal } from "./project-agent-refusal";
import {
  observeOpenedWorker,
  projectAgentRoleAdapters,
} from "./agents/project-agent-role-adapters";
import { ClaudeHostStateStore } from "./agents/claude/claude-host-state";
import { routeLeadReports } from "./agents/lead-report-routing";
import { claudeWorkerControlInput } from "./agents/claude/claude-host-control-input";
import { claudeScheduleNeedsUser } from "./agents/claude/claude-schedule-recovery";
import { OrchestrationService, type LaneHost } from "./orchestration-service";
import {
  codexWorkerControlAction,
  workerCatalogWithResumeAffiliations,
  workerLaneObservations,
} from "./orchestration/lane-host";
import { delegatedWorkerControlOptions, enterDelegatedWorker } from "./orchestration/worker-effect";
import { watchMacHostRouteRecovery } from "./orchestration/worker-network-recovery";
import { workerToolTransportFailure } from "./orchestration-tool-results";
import { claudeProjectAgentBridge } from "./agents/claude/claude-project-agent-bridge";
import { workerObserver } from "./orchestration-worker-observer";
import {
  assertAssignmentWorkspace,
  authorizedLeadWorkspaces,
  assignmentOptionsInput,
  assignedWorkersInput,
  scopedProjectAgentRequest,
  type ProjectAgentRequestScope,
  projectAgentId,
  PROJECT_AGENT_LOCAL_OWNER,
} from "./orchestration-request";
import { readProjectAgentOverview, recheckLocalWorker } from "./orchestration/cold-worker-recovery";
import { resumeLeadRequest } from "./orchestration/lead-resume-request";
import { assignmentProjectLookup } from "./orchestration-assignment-project";
import { workerEndedTurns } from "./orchestration/worker-ended-turns";
import { parseDelegationAuthorizationSource } from "./local-runtime-trace";
import { createRelayCsr } from "./relay-csr";
import { readControlReceipt } from "./control-receipt";
import { ConversationReadStates } from "./conversation-read-state";
import { readStateRequest } from "./read-state-request";
import { isSessionPinRow, parseSessionPinRequest, SessionPins } from "./session-pins";
import { resolveClaudeConfig } from "./agents/claude/claude-config";
import { WorkspaceApplications } from "./workspace-applications";
import { nativeContext } from "./native-context";
import { discoverScanRoots } from "./discovery-scan-roots";
import { discoverConfiguredWorkspaces } from "./native-discovery-configured";
import { Doctor, StoredDoctorSummaries } from "./doctor";
import { planWorkspace, ensureGateway } from "./change-plan";
import { manifestSchema } from "./manifest";
import { userHome } from "./mcp-config-read";
import { applyRequest } from "./changes";
import { TYPESCRIPT_INSIGHT_METHODS, TYPESCRIPT_MCP_METHODS } from "./migration";
import { scanWorkspace, inspectWorkspace } from "./asset-scanner";
import { defaultManifest, prepareManifest } from "./default-manifest";
import { InstructionImports } from "./instruction-adoption";
import { z } from "zod";
import os from "node:os";
import { devinExecutable } from "./agents/devin/devin-executable";
import { ProviderPolicy } from "./sessions/provider-policy";
import { providerPolicyRequest } from "./sessions/provider-policy-control";
import { initializeProviderWork, parkProviderWork } from "./sessions/provider-policy-work";
import { antigravityAcpEnabled } from "./agents/antigravity/acp-enabled";
import type { AntigravitySessionProvider } from "./agents/antigravity/session-provider";
import { DEVIN_EXECUTION_MODE, devinChildEnvironment } from "./agents/devin/devin-managed-runner";
import { BACKEND_INSPECT } from "./migration";
import {
  invalidParams as invalid,
  objectParams as object,
  parameters,
  RpcFault,
  rpcFailure,
  stringField as string,
  unsignedField as unsigned,
  type RpcResponse,
} from "./rpc";
import { mcpReadMethods } from "./runtime-mcp-methods";
import { sessionTransferReadMethods } from "./runtime-session-transfer-methods";
import { RuntimeMethodScheduler } from "./runtime-method-scheduler";
import {
  batchMethod,
  localCostProvider,
  ownerReadMethods,
  readMethod,
  runtimeHandshake,
  runtimeInfo,
  runtimePreferences,
  updateRuntimeOnboarding,
  HANDOFF_TASK_METHODS,
  workspaceSessionsReadKey,
  workspaceSessionsRequest,
  type RuntimeMethodTracePolicy,
} from "./runtime-methods";
import { readSessionHistory } from "./session-history-errors";
import { Commands } from "./commands";
import { Git } from "./git";
import { TYPESCRIPT_CATALOG_METHODS } from "./migration";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  REMOTE_WORKER_ROLE_CONTRACT,
  REMOTE_ERROR_CONTRACT,
  HISTORY_SEARCH_METHODS,
  RUNTIME_METHODS,
  sessionCollection,
  managedAgentOf,
  isProjectAgentProtectedResumeControlOperation,
  type SessionApprovalAuditContext,
  sessionProviderDeclaration,
  type QuitWorkDecision,
  type SessionStreamEvent,
  type SessionSubscription,
  type SubagentCatalog,
  withoutClaudeUpdateSummaries,
} from "@agentkib/runtime-protocol";
import { readHostResourceSummary } from "./host-resource-summary";
import { SessionStreamHub, sessionStreamNotifier } from "./session-stream";
import {
  reconcilingSessionSnapshot,
  streamHistoryForLive,
  streamObservedHistory,
} from "./session-stream-reconciliation";
import { endedSessionState, invalidatesContent } from "./session-history-invalidation";
import { SessionNotificationObservations } from "./session-notification-observations";
import {
  afterCatalogMutation,
  catalogRequestParams,
  isCatalogRecord,
  SessionCatalogRead,
} from "./session-catalog-stream";
import { mergeCodexFollowerSnapshot } from "./agents/codex/codex-follower-stream";
import { SessionSnapshotHistory, snapshotHistoryFromNativePage } from "./session-snapshot-history";
import { carryHistoryDelivery, requireHistoryDelivery } from "./sessions/history-delivery";
import {
  observeManagedCommandResolutions,
  retainManagedLedgerReaders,
  startManagedCommandRetention,
} from "./managed-ledger";
import { projectCatalogRoles } from "./orchestration-notifications";
import {
  finishCatalogReadStage,
  recordCatalogInvalidation,
  startCatalogReadStage,
  type CatalogInvalidationReason,
} from "./catalog-read-trace";
import { mergeClaudeCatalogRows, readClaudeCatalog } from "./agents/claude/claude-catalog";
import { projectDshCatalogRow } from "./agents/dsh/dsh-catalog";
import {
  MessageLeadReports,
  leadReportReceiptReader,
  leadReportTransferReceiptReader,
} from "./message-lead-reports";
import { readSentAttachment, SessionSentAttachments } from "./session-sent-attachments";
import { workerReportProjectionVersion } from "./worker-report-ledger";
import { readDispatchProof, requestHostProviderAccount } from "./sessions/providers";
import type { LocalAgentAccountRequest } from "./local-runtime-ipc";
import { usageLimitAutoContinue, usageLimitView } from "./usage-limit";
import { BackendStore } from "./store";
import { observeCodexAttribution, ScopeVersions } from "./scope-versions";
import {
  checkedCatalogScope,
  runScopedSession,
  withScopeDispatch,
  type ScopeDispatchCheck,
} from "./sessions/session-scope";
import { watchScopeTarget } from "./sessions/scope-target-watch";
import { requestScopedCatalog, type CatalogSelection } from "./sessions/scoped-catalog";
import { canonicalize } from "./paths";
import {
  ACCENTS,
  writePreference,
  writePreferences,
  readPreferences,
  parseQuotaPreferences,
  normalizeQuotaPreferences,
  requestFollowUpPreference,
} from "./preferences";
import {
  refreshReceipt,
  type NativeContext,
  type WorkspacePlan,
  type WorkspaceInspection,
  type DiscoverySnapshot,
  type DiscoveryPlan,
  type InspectedWorkspace,
} from "./workspaces";
import {
  BACKEND_INITIALIZE,
  BACKEND_PREFERENCES,
  NATIVE_CONTEXT,
  NATIVE_SCAN_ROOT_DISCOVERY,
  NATIVE_CONFIGURED_DISCOVERY,
  BACKEND_PLAN_WORKSPACE,
  BACKEND_PLAN_DISCOVERY,
  BACKEND_DEFAULT_MANIFEST,
  BACKEND_PLAN_PROJECT_ASSETS,
} from "./migration";
import { handleLeadOwnTurn } from "./lead-turn-origin";
import { NativeMemoryOwner, nativeMemoryQuerySchema } from "./native-memory";
import {
  NATIVE_MEMORY_CHANGED,
  PROJECT_AGENT_URGENT_TODO,
  QUIT_WORK_RESULTS_CHANGED,
} from "@agentkib/runtime-protocol";
import { SCHEDULE_CHANGED, schedulesMayBeReady } from "@agentkib/runtime-protocol";
const directMethodSignal = new AbortController().signal;
export { quitWorkDecisionSchema };

export class TypeScriptBackend {
  #instructionImports = new InstructionImports();
  #store?: BackendStore;
  #scope = new ScopeVersions((method, params) => {
    this.#sessionStream?.scopeChanged();
    this.notify(method, params);
  });
  #stopObservingCodexAttribution?: () => void;
  #nativeMemory?: NativeMemoryOwner;
  #quitWork?: QuitWork;
  #dataDir?: string;
  #approvalAudit?: SessionApprovalAuditStore;
  #releaseManagedLedgerReaders?: () => void;
  #stopManagedCommandRetention?: () => void;
  #commands = new Commands();
  #git?: Git;
  #context?: Context;
  #doctor?: Doctor;
  #sessions?: SessionReaders;
  #sessionStream?: SessionStreamHub;
  #noticeStates = new SessionNotificationObservations((...args) => this.notify(...args));
  #snapshotHistory?: SessionSnapshotHistory;
  #sentAttachments?: SessionSentAttachments;
  #childSnapshots = new SessionSubagentSnapshots();
  #activitySnapshots = new SessionSubagentSnapshots(2_000, new Set(["deepseek-harness", "devin"]));
  #cursorBridge?: CursorBridge;
  #claudeBridge?: ClaudeBridge;
  #claudeSessionProvider?: ClaudeSessionProvider;
  #dshBridge?: DshBridge;
  #dshSessionProvider = new DshSessionProvider();
  /** Reports DeepSeek Harness workers' turns from the states the DSH bridge publishes. */
  #dshLanes?: DshLaneWatch;
  /** A DSH Project Agent's turns, counted when nobody sent them (`DshLeadWatch`). */
  #dshLeads?: DshLeadWatch;
  #roleSource = () => this.#orchestration;
  #catalogScope = () => this.#scope.stamp();
  #catalogIndex = () => this.#sessionIndex?.catalogGeneration();
  #catalogRead = new SessionCatalogRead(this.#catalogScope, this.#catalogIndex);
  #catalogCheckoutWork?: CatalogCheckoutWork;
  #catalogChanged(reason: CatalogInvalidationReason, full = true, activity = false) {
    recordCatalogInvalidation(reason, full ? "full" : "reconcile");
    if (reason !== "read-state") this.#catalogRead.invalidate(activity);
    this.#sessionStream?.invalidateCatalog(reason === "read-state" ? reason : full);
  }
  #webRead?: WebReadRequests;
  #providerPolicy?: ProviderPolicy;
  #readStates?: ConversationReadStates;
  #sessionPins?: SessionPins;
  #sessionIndex?: SessionIndex;
  #nativeHistory?: NativeHistoryWork;
  #historySearch?: HistorySearch;
  #insightRefresh?: InsightRefreshWorker;
  #obsidian?: ObsidianIntegration;
  #skills?: SkillsWorker;
  #handoffQueue = new BoundedTaskQueue({ name: "Session handoff" });
  #handoffWork = new HandoffWork();
  #stopping = false;
  #agentTools?: AgentTools;
  #mcp?: McpManager;
  #mcpManagement?: McpManagement;
  #mcpConnections?: McpConnectionBatch;
  #mcpHub?: McpHub;
  #mcpOAuth?: McpOAuth;
  #remoteGateways?: RemoteGateways;
  #remoteAgent?: RemoteAgent;
  #storage?: WorkspaceStorageOwner;
  #quota?: QuotaOwner;
  #claudeManaged?: ClaudeManagedReadOwner;
  /** Leads and their lanes (`orchestration-service.ts`). */
  #orchestration?: OrchestrationService;
  #workspaceApplications?: WorkspaceApplications;
  #closing?: Promise<void>;
  #methodScheduler = new RuntimeMethodScheduler();
  #registeredMethods = this.#registerReadAndBatchMethods();
  constructor(
    readonly environment: NodeJS.ProcessEnv = process.env,
    readonly notify: (method: string, params: unknown) => void = () => {},
    readonly createNativeHistory?: () => NativeHistoryWork,
    readonly catalogCheckoutWorkerFilename?: string,
    readonly claudeLogin?: ClaudeLoginCoordinator,
    readonly projectAgentPlatform?: NodeJS.Platform,
  ) {}

  launchClaudeLogin(scope?: string, check?: () => void, loginIntent?: AccountLoginIntent) {
    if (!this.#claudeManaged) throw new Error("backend-not-ready");
    return this.#claudeManaged.launchLogin(scope, check, loginIntent);
  }
  requestAgentAccount = (input: LocalAgentAccountRequest) =>
    this.#withWebRead(({ sessionProviders }) => {
      const policy = this.#stopping ? undefined : this.#providerPolicy;
      return requestHostProviderAccount(input, this, policy, sessionProviders.get(input.agent));
    });
  async applyClaudeLoginRecovery(scope: string, generation: string, id: string) {
    return (await this.#claudeManaged?.applyLoginRecovery(scope, generation, id)) ?? false;
  }

  /** Cancel producers before draining RPC requests; keep their stores open until they settle. */
  cancelPendingOperations(): void {
    this.#stopping = true;
    this.#dshBridge?.beginShutdown();
    this.#stopManagedCommandRetention?.();
    this.#stopManagedCommandRetention = undefined;
    this.#methodScheduler.stop();
    this.#nativeMemory?.close();
    this.#skills?.stop();
    this.#insightRefresh?.stop();
    this.#historySearch?.stop();
    this.#catalogCheckoutWork?.stop();
    this.#handoffQueue.stop();
    this.#storage?.cancel();
    this.#quota?.stop();
    this.#sessionIndex?.close();
    this.#commands.close();
    this.#mcp?.close();
  }

  activateQuitWork(): void {
    if (!this.#stopping) this.#quitWork?.start();
  }

  async prepareUpgradeQuitWork(): Promise<QuitWorkDecision | undefined> {
    this.#dshBridge?.beginShutdown();
    return this.#quitWork?.prepareUpgrade();
  }
  admitQuit(ticket?: string, reserve = false, allowUnconfirmed = false): Promise<boolean> {
    return (
      this.#quitWork?.admitQuit(
        (queue, verify) =>
          this.#dshBridge?.admitQuit(queue, reserve, allowUnconfirmed, verify) ??
          Promise.resolve(true),
        ticket,
      ) ?? Promise.resolve(true)
    );
  }
  cancelQuitAdmission(): null {
    this.#dshBridge?.cancelQuitAdmission();
    return null;
  }
  close(): Promise<void> {
    return this.closeAsync();
  }
  #reset(): void {
    this.#quitWork = undefined;
    this.#instructionImports.clear();
    this.#nativeMemory?.close();
    this.#nativeMemory = undefined;
    this.#sessionStream?.close();
    this.#sessionStream = undefined;
    this.#noticeStates.clear();
    this.#catalogRead = new SessionCatalogRead(this.#catalogScope, this.#catalogIndex);
    this.#catalogCheckoutWork = undefined;
    this.#snapshotHistory?.invalidate();
    this.#snapshotHistory = undefined;
    this.#sentAttachments = undefined;
    this.#childSnapshots.invalidate();
    this.#activitySnapshots.invalidate();
    this.#storage?.cancel();
    this.#storage = undefined;
    this.#quota = undefined;
    this.#claudeManaged?.close();
    void this.#orchestration?.close();
    this.#orchestration = undefined;
    this.#dshLanes?.close();
    this.#dshLanes = undefined;
    this.#dshLeads?.close();
    this.#dshLeads = undefined;
    void this.#claudeBridge?.close();
    this.#claudeBridge = undefined;
    this.#claudeSessionProvider = undefined;
    void this.#dshBridge?.close();
    this.#dshBridge = undefined;
    this.#dshSessionProvider = new DshSessionProvider();
    this.#claudeManaged = undefined;
    this.#sessionIndex?.close();
    this.#sessionIndex = undefined;
    this.#nativeHistory = undefined;
    this.#historySearch = undefined;
    this.#insightRefresh = undefined;
    this.#obsidian = undefined;
    this.#skills = undefined;
    this.#agentTools = undefined;
    this.#mcp?.close();
    this.#mcp = undefined;
    this.#mcpManagement = undefined;
    this.#mcpConnections = undefined;
    this.#mcpHub = undefined;
    this.#mcpOAuth = undefined;
    this.#remoteGateways = undefined;
    this.#remoteAgent = undefined;
    this.#sessions?.close();
    this.#sessions = undefined;
    this.#cursorBridge?.close();
    this.#cursorBridge = undefined;
    this.#webRead = undefined;
    this.#providerPolicy = undefined;
    void this.#readStates?.close().catch(() => undefined);
    this.#readStates = undefined;
    this.#sessionPins = undefined;
    this.#commands.close();
    this.#git = undefined;
    this.#context = undefined;
    this.#doctor = undefined;
    this.#releaseManagedLedgerReaders?.();
    this.#releaseManagedLedgerReaders = undefined;
    this.#stopObservingCodexAttribution?.();
    this.#stopObservingCodexAttribution = undefined;
    this.#store?.close();
    this.#store = undefined;
    this.#dataDir = undefined;
    this.#approvalAudit = undefined;
  }

  closeAsync(quitWorkDecision?: QuitWorkDecision, upgrade = false): Promise<void> {
    if (this.#closing) return this.#closing;
    this.cancelPendingOperations();
    const claudeManaged = this.#claudeManaged;
    const claudeBridge = this.#claudeBridge;
    const dshBridge = this.#dshBridge;
    const mcp = this.#mcp;
    const mcpHub = this.#mcpHub;
    const remoteAgent = this.#remoteAgent;
    const webRead = this.#webRead;
    const sessions = this.#sessions;
    const readStates = this.#readStates;
    const orchestration = this.#orchestration;
    this.#readStates = undefined;
    this.#sessionPins = undefined;
    this.#orchestration = undefined;
    this.#dshLanes?.close();
    this.#dshLanes = undefined;
    this.#dshLeads?.close();
    this.#dshLeads = undefined;
    this.#claudeManaged = undefined;
    this.#claudeSessionProvider = undefined;
    this.#dshBridge = undefined;
    this.#dshSessionProvider = new DshSessionProvider();
    this.#mcpHub = undefined;
    this.#remoteAgent = undefined;
    const closing = (async () => {
      await this.#quitWork?.saveOnShutdown(quitWorkDecision, upgrade);
      this.#claudeBridge = undefined;
      const methodsDrained = this.#methodScheduler.drain();
      const results = await Promise.allSettled([
        methodsDrained,
        this.#skills?.close(),
        this.#insightRefresh?.close(),
        orchestration?.close(),
        this.#historySearch?.close(),
        this.#catalogCheckoutWork?.close(),
        this.#nativeHistory?.close(),
        this.#handoffQueue.drain().then(() => this.#handoffWork.close()),
        Promise.resolve().then(() => mcp?.closeAsync()),
        Promise.resolve().then(() => claudeManaged?.shutdown()),
        Promise.resolve().then(() => claudeBridge?.close()),
        Promise.resolve().then(() => dshBridge?.close()),
        Promise.resolve().then(() => mcpHub?.close()),
        Promise.resolve().then(() => remoteAgent?.close()),
        // Native CLI processes must release their workspace before shutdown is
        // acknowledged and the backing stores (or temporary workspace) close.
        Promise.resolve().then(async () => {
          try {
            await webRead?.closeAsync();
          } finally {
            await methodsDrained;
            await sessions?.closeSharedProcesses();
          }
        }),
        Promise.resolve().then(() => readStates?.close()),
      ]);
      this.#reset();
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    this.#closing = closing;
    void closing
      .finally(() => {
        if (this.#closing === closing) this.#closing = undefined;
      })
      .catch(() => undefined);
    return closing;
  }

  handle(value: unknown) {
    return this.#handle(value, false);
  }

  #handle(value: unknown, scheduled: boolean): RpcResponse {
    const id = typeof value === "object" && value !== null && "id" in value ? value.id : null;
    try {
      if (
        typeof value !== "object" ||
        value === null ||
        !("jsonrpc" in value) ||
        value.jsonrpc !== "2.0" ||
        !("method" in value) ||
        typeof value.method !== "string"
      ) {
        throw new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcInvalidRequest.ipc.rpcCode,
          "Invalid JSON-RPC request",
        );
      }
      const params = object("params" in value ? value.params : {});
      return { jsonrpc: "2.0", id, result: this.#request(value.method, params, scheduled) };
    } catch (error) {
      return rpcFailure(id, error);
    }
  }

  async handleAsync(
    value: unknown,
    onAbort?: () => void,
  ): Promise<ReturnType<TypeScriptBackend["handle"]>> {
    const response = this.#handle(value, true);
    if (response.error) return response;
    try {
      return { ...response, result: await response.result };
    } catch (error) {
      if (onAbort && error instanceof DOMException && error.name === "AbortError") onAbort();
      return rpcFailure(response.id, error);
    }
  }
  #registerReadAndBatchMethods() {
    const rpc = RUNTIME_METHODS;
    return new Map(
      Object.entries({
        ...ownerReadMethods({
          store: () => this.#store!,
          git: () => this.#git!,
          doctor: () => this.#doctor!,
          quota: () => this.#quota!,
          dataDir: () => this.#dataDir!,
        }),
        ...mcpReadMethods({
          manager: () => this.#mcp!,
          management: () => this.#mcpManagement!,
          connections: () => this.#mcpConnections!,
          worker: () => this.#nativeHistory?.mcpReads,
          hub: () => this.#mcpHub!.connectionStatus(),
          environment: () => this.environment,
        }),
        ...sessionTransferReadMethods({
          store: () => this.#store!,
          dataDir: () => this.#dataDir!,
          work: () => this.#nativeHistory?.sessionTransferReads,
        }),
        [rpc.listActivity]: readMethod(({ limit = 200 }) => {
          if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
            invalid("Activity limit must be a nonnegative integer");
          return this.#store!.listActivity(limit as number);
        }),
        [BACKEND_PREFERENCES]: readMethod(() => this.#preferences()),
        [rpc.listWorkspaceOpeners]: readMethod((params) =>
          this.#workspaceApplications!.list(string(params, "workspaceId")),
        ),
        [rpc.listRemoteGateways]: readMethod(() => this.#remoteGateways!.list()),
        [rpc.obsidianIntegration]: readMethod(() => this.#obsidian!.integration()),
        [rpc.workspaceSessions]: readMethod(
          async (params) => {
            const { workspaceId, readerScope } = parameters(workspaceSessionsRequest, params);
            const readStates = this.#readStates!;
            const rows = await this.#sessionIndex!.read(workspaceId);
            currentTask()?.checkpoint();
            const projected = await this.#withIndexedPins(rows);
            return readStates.project(projected, readerScope, workspaceId);
          },
          { key: workspaceSessionsReadKey, until: "start" },
        ),
        [rpc.sessionEvents]: readMethod((params) =>
          readSessionHistory(() => this.#sessions!.events(params)).then(
            withoutClaudeUpdateSummaries,
          ),
        ),
        [rpc.sessionDocument]: readMethod((params) => {
          const { sessionId } = parameters(z.object({ sessionId: z.string() }), params);
          return this.#sessions!.document(sessionId);
        }),
        [rpc.storageOverview]: readMethod(() => this.#storage!.overview()),
        [rpc.storageChildren]: readMethod((params) =>
          this.#storage!.children(string(params, "workspaceId"), string(params, "relativePath")),
        ),
        [rpc.resolveStoragePath]: readMethod((params) =>
          this.#storage!.resolve(string(params, "workspaceId"), string(params, "relativePath")),
        ),
        [rpc.refreshInsights]: batchMethod(() => this.#insightRefresh!.refresh(), {
          key: () => "",
          until: "settled",
        }),
        [rpc.refreshDoctorSummaries]: batchMethod((params) => {
          const { maxAgeMs } = parameters(
            z.object({ maxAgeMs: z.number().int().nonnegative().optional() }),
            params,
          );
          return this.#doctor!.refresh(this.#store!.workspaceIds(), maxAgeMs);
        }),
        [rpc.refreshStorage]: batchMethod(() => this.#storage!.refresh()),
      }),
    );
  }
  runtimeMethodPolicy(method: string): RuntimeMethodTracePolicy | undefined {
    return this.#registeredMethods.get(method);
  }
  finalizeScopedSubscription(seed: SessionSubscription) {
    const result = this.#sessionStream!.finalizeScopedSubscription(seed);
    return { result, stamp: this.#scope.stamp() };
  }
  #request(method: string, params: Record<string, unknown>, scheduled = false): unknown {
    if (method === RUNTIME_METHODS.handshake)
      return runtimeHandshake(params, this.environment, this.#scope.boot);
    if (method === RUNTIME_METHODS.shutdown) {
      const decision = quitWorkDecisionSchema.safeParse(params.quitWork).data;
      if (params.reason === "application-update")
        return (decision ? Promise.resolve(decision) : this.prepareUpgradeQuitWork())
          .then((prepared) => this.closeAsync(prepared, true))
          .then(() => null);
      return this.closeAsync(decision).then(() => null);
    }
    if (method === NATIVE_SCAN_ROOT_DISCOVERY)
      return discoverScanRoots(params.roots, this.environment);
    if (method === NATIVE_CONFIGURED_DISCOVERY)
      return discoverConfiguredWorkspaces(this.environment);
    if (method === BACKEND_INITIALIZE) {
      if (typeof params.dataDir !== "string" || !path.isAbsolute(params.dataDir))
        invalid("Backend data directory must be absolute");
      const dataDir = params.dataDir as string;
      return this.closeAsync().then(() => {
        this.#methodScheduler = new RuntimeMethodScheduler();
        const databasePath = path.join(dataDir, "agentkib.db");
        const store = new BackendStore(databasePath, {
          initializeSessionAffiliation: true,
          onWorkspaceRegistryChanged: this.#scope.registryChanged,
          onSessionAttributionChanged: this.#scope.attributionChanged,
        });
        initializeProviderWork(dataDir, store, this.environment);
        this.#stopObservingCodexAttribution = observeCodexAttribution(dataDir, (change) =>
          this.#scope.attributionChanged({ ...change, agent: "codex" }),
        );
        this.#commands = new Commands();
        this.#handoffQueue = new BoundedTaskQueue({ name: "Session handoff" });
        this.#handoffWork = new HandoffWork();
        if (this.catalogCheckoutWorkerFilename)
          this.#catalogCheckoutWork = new CatalogCheckoutWork(this.catalogCheckoutWorkerFilename);
        this.#store = store;
        this.#dataDir = dataDir;
        const environment = { ...process.env, ...this.environment };
        this.#providerPolicy = new ProviderPolicy(dataDir, environment, this.projectAgentPlatform);
        this.#providerPolicy.parkForced((database, agent) =>
          parkProviderWork(database, agent, (id) => store.sessions.get(id)),
        );
        const sentAttachments = new SessionSentAttachments(dataDir, environment, readDispatchProof);
        this.#sentAttachments = sentAttachments;
        const nativeHistory = (this.#nativeHistory ??= this.createNativeHistory?.());
        this.#approvalAudit = new SessionApprovalAuditStore(dataDir);
        this.#releaseManagedLedgerReaders = retainManagedLedgerReaders(dataDir);
        this.#stopManagedCommandRetention = startManagedCommandRetention(dataDir);
        this.#nativeMemory = new NativeMemoryOwner({
          store,
          environment: { ...process.env, ...this.environment },
          notify: () => this.notify(NATIVE_MEMORY_CHANGED, {}),
        });
        this.#cursorBridge = new CursorBridge(dataDir, store);
        this.#cursorBridge.initialize();
        this.#storage = new WorkspaceStorageOwner({
          listWorkspaces: () => store.listWorkspaces(),
          workspaceStorageOverview: () => store.workspaceStorageOverview(),
          saveWorkspaceStorage: (value) => store.saveWorkspaceStorage(value),
          recordWorkspaceStorageFailure: (id, at, key, detail) =>
            store.recordWorkspaceStorageFailure(id, at, key, detail),
          getWorkspace: (id) => store.getWorkspace(id),
        });
        this.#quota = new QuotaOwner(
          store,
          this.#commands,
          dataDir,
          { ...process.env, ...this.environment },
          this.notify,
        );
        this.#quota.setCostAutoRefresh(
          readPreferences(dataDir).quota_auto_refresh_enabled === true,
        );
        this.#git = new Git(this.#commands, (id) => store.workspacePath(id), environment);
        this.#insightRefresh = new InsightRefreshWorker(databasePath, environment);
        this.#obsidian = new ObsidianIntegration(dataDir);
        this.#skills = new SkillsWorker({ ...process.env, ...this.environment }, dataDir, () =>
          store.listWorkspaces(),
        );
        this.#agentTools = new AgentTools(dataDir);
        this.#mcp = new McpManager(
          store.sql,
          { ...process.env, ...this.environment },
          dataDir,
          this.#commands,
        );
        this.#context = new Context(store.catalog, this.#commands, {
          ...process.env,
          ...this.environment,
        });
        const storedNetwork = readPreferences(dataDir).mcp_network;
        const validNetwork = z
          .object({
            port: z.number().int().min(1).max(65535),
            lan_enabled: z.boolean(),
            lan_risk_accepted: z.boolean(),
          })
          .safeParse(storedNetwork);
        const network: McpNetworkSettings = validNetwork.success
          ? validNetwork.data
          : {
              port: this.environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev" ? 47654 : 47653,
              lan_enabled: false,
              lan_risk_accepted: false,
            };
        this.#mcp.setNetwork(network);
        this.#mcpOAuth = new McpOAuth(this.#mcp, () => this.#mcpHub?.status().port ?? network.port);
        this.#mcpHub = new McpHub(
          this.#mcp,
          store,
          new McpBuiltins(store, this.#context, dataDir),
          this.#mcpOAuth,
          network,
        );
        this.#mcpManagement = new McpManagement(
          store,
          { ...process.env, ...this.environment },
          dataDir,
          this.#mcp,
        );
        this.#mcpConnections = new McpConnectionBatch(
          store,
          dataDir,
          { ...process.env, ...this.environment },
          () => this.#mcpHub!.status(),
        );
        this.#remoteGateways = new RemoteGateways(dataDir);
        this.#doctor = new Doctor(
          this.#context,
          (id) => store.workspacePath(id),
          new StoredDoctorSummaries(store.sql),
          this.#skills.doctorSummary.bind(this.#skills),
        );
        this.#workspaceApplications = new WorkspaceApplications(
          dataDir,
          this.#commands,
          { ...process.env, ...this.environment },
          (id) => store.workspacePath(id),
        );
        const agentkibHome =
          this.environment.AGENTKIB_HOME ??
          path.join(
            userHome({ ...process.env, ...this.environment }),
            this.environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev"
              ? ".agentkib-dev"
              : ".agentkib",
          );
        // The innermost registered workspace containing a native working directory.
        const registeredWorkspace = (cwd: string) => {
          let directory: string;
          try {
            directory = canonicalize(cwd);
          } catch {
            return null;
          }
          return (
            (store.listWorkspaces() as { id: string; path: string }[])
              .filter(
                (row) => directory === row.path || directory.startsWith(`${row.path}${path.sep}`),
              )
              .sort((a, b) => b.path.length - a.path.length)[0] ?? null
          );
        };
        const dshPluginDirectory = this.environment.AGENTKIB_DSH_PLUGIN_DIR ?? "";
        const dshEnvironment = { ...process.env, ...this.environment };
        const dshStorage = dshHome(dshEnvironment);
        // DSH started in the background when none of the user's runs; the bridge decides when
        // and stops it on close.
        const dshManaged = dshPluginDirectory
          ? new DshManagedRuntime({
              dataDir,
              agentkibHome,
              pluginDirectory: dshPluginDirectory,
              env: dshEnvironment,
              onExit: (pid) => dshBridge.managedExited(pid),
            })
          : undefined;
        const dshBridge = new DshBridge({
          dataDir,
          bootId: randomUUID(),
          pluginDirectory: dshPluginDirectory,
          discoveryFile: path.join(agentkibHome, "dsh-bridge", "discovery-v1.json"),
          ...(dshManaged ? { managed: { runtime: dshManaged } } : {}),
          sessionId: (nativeId) => store.sessions.id("deepseek-harness", nativeId),
          writerStatus: (nativeId, cwd) => probeDshWriter(nativeId, cwd, dshStorage),
          ...dshLocalReaders(dshStorage, nativeHistory),
          workspaceFor: registeredWorkspace,
          workspacePath: (workspaceId) => {
            try {
              return store.workspacePath(workspaceId);
            } catch {
              return null;
            }
          },
          queueObserved: (id) =>
            void this.#withWebRead((owner) => owner.observeDshQueue(id)).catch(() => {}),
          sessionsChanged: (workspaceIds) => {
            // Write only the DSH listing; a full refresh would rescan every other source too.
            if (this.#store !== store || readPreferences(dataDir).session_index_enabled === false)
              return;
            let changed = false;
            for (const workspaceId of workspaceIds)
              try {
                store.sessions.sync(
                  workspaceId,
                  "deepseek-harness",
                  dshBridge.list(store.workspacePath(workspaceId)).sessions,
                  true,
                );
                changed = true;
              } catch {
                // A removed workspace or closed store; the next index pass lists it again.
              }
            if (changed) this.#catalogChanged("source", false);
          },
          publish: (id, type, payload, live) => {
            this.#publishSession(id, type, payload, live);
            if (type === "state" && live.reason !== DSH_NATIVE_TURN_OBSERVED) {
              this.#dshLanes?.observe(id, live);
              this.#dshLeads?.observe(id, live);
            } else if (type === "invalidate") this.#dshLanes?.observeTasks(id, payload.domains);
          },
          lead: {
            registered: (id) => !!this.#orchestration?.registry.observeLead(id),
            sessions: () =>
              (this.#orchestration?.registry.list() ?? [])
                .map((lead) => lead.sessionId)
                .filter((sessionId) => dshBridge.handles(sessionId)),
            tools: (sessionId) => this.#orchestration?.leadToolSpecs(sessionId) ?? null,
            call: async (sessionId, name, input, callerWait) =>
              this.#orchestration
                ? this.#orchestration.call(sessionId, name, input, { callerWait })
                : workerToolTransportFailure(
                    name,
                    input,
                    performance.now(),
                    "not-dispatched",
                    REMOTE_ERROR_CODES.orchestrationUnavailable,
                  ),
          },
        });
        this.#dshBridge = dshBridge;
        const dshProvider = new DshSessionProvider(
          dshBridge,
          this.#workerObserver.controlled,
          (...args) => this.#withWebRead((owner) => owner.dshQueueRequest(...args)),
        );
        this.#dshSessionProvider = dshProvider;
        this.#sessions = new SessionReaders(
          store.sessions,
          this.#commands,
          {
            ...process.env,
            ...this.environment,
          },
          this.#cursorBridge,
          dshBridge,
          nativeHistory,
          this.#providerPolicy,
        );
        this.#sessions.reconcileAntigravitySharedLease();
        this.#claudeManaged = new ClaudeManagedReadOwner(
          store,
          this.#sessions,
          this.#commands,
          dataDir,
          { ...process.env, ...this.environment },
          undefined,
          {
            publish: (sessionId, type, payload, live, observationOnly) =>
              this.#publishSession(
                sessionId,
                type,
                payload,
                live,
                undefined,
                false,
                observationOnly,
              ),
            alias: (sessionId, previousId, itemId, live) =>
              this.#sessionStream?.aliasItem(
                sessionId,
                previousId,
                itemId,
                withSessionActivities(live, this.#childSnapshots.current(sessionId, live)),
              ),
            catalogChanged: () => this.#catalogChanged("session-publish", false),
            attributionChanged: (change) =>
              this.#scope.attributionChanged({ ...change, agent: "claude-code" }),
            forgetIndexed: (ids) =>
              this.#sessionIndex ? this.#sessionIndex.forget(ids) : store.sessions.forget(ids),
          },
          {
            login: this.claudeLogin,
            isSessionObserved: (id) => this.#sessionStream?.hasSubscribers(id) ?? false,
            isCatalogObserved: () => this.#sessionStream?.hasSubscribers("") ?? false,
            isProjectAgentMember: (id) => {
              const registry = this.#orchestration?.registry;
              return !!(registry?.get(id) || registry?.leadOfLane(id));
            },
            quitContinuationPending: (id) => this.#quitWork?.continuationPending(id) ?? true,
            isSessionBridged: (sessionId, ignoreManagedReceipts) => {
              this.#claudeBridge?.assertRegistryValid();
              return (
                this.#claudeBridge?.blocksManagedResume(sessionId, ignoreManagedReceipts) ?? false
              );
            },
            reconcileTerminalReports: (...args) =>
              this.#claudeBridge?.reconcileManagedReports(...args),
            terminalHandover: claudeTerminalHandoverCallbacks(
              () => this.#claudeBridge,
              (sessionId) => this.#orchestration?.status(sessionId)?.deviceId,
            ),
            retainedTerminalUsage: (sessionId, source, observation, readEarlier) =>
              this.#claudeBridge?.retainedUsage(sessionId, source, observation, readEarlier),
            // On unless the person turned it off; a worker reads it when it starts.
            backgroundTasks: () => readPreferences(dataDir).claude_background_tasks !== false,
            userDelegationPaused: (id) => this.#orchestration?.userDelegationPaused(id) === true,
            leadTools: (sessionId) =>
              this.#orchestration?.leadTools(sessionId) ?? Promise.resolve(null),
            userSent: (sessionId) => {
              if (this.#orchestration?.status(sessionId)) this.#orchestration.userSpoke(sessionId);
            },
            selfTurn: (sessionId) => this.#orchestration?.leadSelfTurn(sessionId) ?? true,
          },
        );
        const leadOwner = this.#claudeManaged;
        // Claude Leads can use a managed session or the terminal plugin's Worker tools.
        const claudeExecution = (id: string) => this.#claudeSessionProvider?.executionSource(id);
        const codex = (sessionId: string) => this.#webRead?.codexLeadCapable(sessionId) === true;
        // A DSH session whose DSH gives a lead its tools (plugin 0.8.0), or one AgentKib can start.
        const dsh = (sessionId: string) => dshBridge.leadCapable(sessionId);
        const devin = (sessionId: string) => this.#webRead?.devinLeadCapable(sessionId) === true;
        const antigravity = (sessionId: string) =>
          this.#webRead?.antigravityLeadCapable(sessionId) === true;
        this.#orchestration = new OrchestrationService(
          dataDir,
          leadOwner.bootId,
          this.#laneHost(store, dataDir, leadOwner.bootId),
          (sessionId) =>
            (claudeExecution(sessionId) === "terminal"
              ? this.#claudeBridge?.leadCapable(sessionId) === true
              : claudeExecution(sessionId) === "agentkib") ||
            codex(sessionId) ||
            dsh(sessionId) ||
            devin(sessionId) ||
            antigravity(sessionId),
          routeLeadReports({
            dataDir,
            managedClaude: leadOwner,
            bridge: () => this.#claudeBridge,
            managedClaudeExecution: (id) => claudeExecution(id) === "agentkib",
            loadWebIfNeeded: () => (this.#webRead ? undefined : this.#withWebRead(() => undefined)),
            usesDsh: (id) => dshBridge.handles(id),
            usesManagedControl: (id) => codex(id) || devin(id) || antigravity(id),
            usesAntigravity: antigravity,
            dshReports: this.#dshLeadReports,
            managedReports: this.#codexLeadReports,
          }),
          (sessionId) =>
            leadOwner.queuedReports(sessionId) +
            (this.#claudeBridge?.queuedReports(sessionId) ?? 0),
          (sessionId) => {
            if (this.#claudeBridge?.leadReportsPaused(sessionId)) return true;
            if (dshBridge.handles(sessionId))
              return dshBridge.live(sessionId, false).usageLimit != null ? "manual-resume" : false;
            return this.#webRead?.usageLimited(sessionId) === true;
          },
          () => this.#catalogChanged("orchestration"),
          (sessionId, turnId) => this.#quitWork?.isUpgradeInterruption(sessionId, turnId) === true,
          (sessionId, assignment) =>
            this.#quitWork?.isUpgradeDispatching(sessionId, assignment) === true,
        );
        leadOwner.observeWorkers(this.#workerObserver);
        this.#dshLeads?.close();
        this.#dshLeads = new DshLeadWatch({
          isLead: (sessionId) => !!this.#orchestration?.status(sessionId),
          turnOrigin: (sessionId, turnId) => dshBridge.turnOrigin(sessionId, turnId),
          userSpoke: (sessionId) => this.#orchestration?.userSpoke(sessionId),
          ownTurn: (sessionId, turnId) => this.#leadOwnTurn(sessionId, turnId),
        });
        this.#dshLanes?.close();
        const registry = () => this.#orchestration?.registry;
        this.#dshLanes = new DshLaneWatch({
          taskStarts: dshTaskStarts(dshBridge, registry, this.#workerObserver.taskStarted),
          isLane: (sessionId) => !!this.#orchestration?.registry.leadOfLane(sessionId),
          endedTurns: (sessionId) => dshBridge.endedTurns(sessionId),
          turnEnded: async (sessionId, turnId, outcome, durationMs) =>
            this.#orchestration?.laneTurnEnded(sessionId, turnId, outcome, durationMs),
          waiting: async (sessionId, turnId, status) =>
            this.#orchestration?.laneWaiting(sessionId, turnId, status),
        });
        const claudeOwner = this.#claudeManaged;
        const codexPinProvider = () =>
          this.#webRead?.codexSessionProvider() as CodexSessionProvider | undefined;
        this.#sessionPins = new SessionPins(store.sql, {
          codex: {
            states: (sessionIds) => codexPinProvider()?.pinStates(sessionIds) ?? new Map(),
            set: async (sessionId, pinned) => {
              const provider = codexPinProvider();
              if (!provider) throw new Error("session-pin-unavailable");
              return provider.setPinned(sessionId, pinned);
            },
          },
          "deepseek-harness": {
            states: (sessionIds) =>
              new Map(
                sessionIds.flatMap((id) => {
                  const state = dshBridge.pinState(id);
                  return state ? [[id, state] as const] : [];
                }),
              ),
            set: (sessionId, pinned) => dshBridge.setPinned(sessionId, pinned),
          },
        });
        this.#readStates = new ConversationReadStates(
          store,
          this.#sessions,
          dataDir,
          { ...process.env, ...this.environment },
          (id) => claudeOwner.readStateTarget(id),
          () => this.#catalogChanged("read-state"),
          (id) => this.#sessionStream?.hasSubscribers(id) ?? false,
          (target) => this.#webRead?.codexActiveTurn(target) ?? null,
        );
        const readers = this.#sessions!;
        const readTerminalObservation = (target: ClaudeBridgeTarget, searchEarlier: boolean) => {
          const source = readers.claudeControlWorkspace(
            target.nativeId,
            target.registeredWorkspace,
          );
          return readers.observeClaudeNativeLookup(target.nativeId, source, () => {
            const transcript = readers.verifiedClaudeControlTarget(target.nativeId, source);
            if (target.workspace !== source)
              readers.verifyClaudeBridgeWorktree(target.nativeId, source, target.workspace);
            const observation = readClaudeTranscriptObservation(
              transcript,
              target.nativeId,
              searchEarlier ? "terminal-usage" : false,
            );
            // Recheck the source after the bounded optional read, without touching a native worker.
            readers.verifiedClaudeControlTarget(target.nativeId, source);
            if (target.workspace !== source)
              readers.verifyClaudeBridgeWorktree(target.nativeId, source, target.workspace);
            return observation;
          });
        };
        const claudePluginDirectory = this.environment.AGENTKIB_CLAUDE_PLUGIN_DIR ?? "";
        this.#claudeBridge = new ClaudeBridge({
          dataDir,
          legacyDataDir: this.environment.AGENTKIB_LEGACY_DEV_DATA_DIR,
          sessionIdForNative: (nativeId) => store.sessions.id("claude-code", nativeId),
          bootId: claudeOwner.bootId,
          pluginDirectory: claudePluginDirectory,
          ...(claudePluginDirectory && {
            pluginUpdate: new ClaudeBridgePluginUpdater({
              dataDir,
              environment: { ...process.env, ...this.environment },
              pluginDirectory: claudePluginDirectory,
            }),
          }),
          lead: claudeProjectAgentBridge(claudeOwner, () => this.#orchestration),
          target: (id, nativeId, activeWorkspace, acquiring) =>
            claudeOwner.nativeBridgeTarget(id, nativeId, activeWorkspace, acquiring),
          acquireTerminal: (target, claim, accept) =>
            claudeOwner.acquireNativeTerminal(target, claim, accept),
          discoveryFile: path.join(
            this.environment.AGENTKIB_HOME ??
              path.join(
                userHome({ ...process.env, ...this.environment }),
                this.environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev"
                  ? ".agentkib-dev"
                  : ".agentkib",
              ),
            "claude-bridge",
            "auto-v1.json",
          ),
          autoTarget: async (nativeId, cwd, acquiring) => {
            // The terminal's directory selects the innermost registered workspace.
            const directory = canonicalize(cwd);
            const workspace = (store.listWorkspaces() as { id: string; path: string }[])
              .filter(
                (row) => directory === row.path || directory.startsWith(`${row.path}${path.sep}`),
              )
              .sort((a, b) => b.path.length - a.path.length)[0];
            if (!workspace) throw new Error("workspace-not-registered");
            const id = store.sessions.id("claude-code", nativeId);
            if (!store.sessions.get(id))
              await this.#sessionIndex?.refreshSource(workspace.id, "claude-code");
            const target = await claudeOwner
              .nativeBridgeTarget(id, nativeId, cwd, acquiring)
              .catch((error) => {
                // A managed record can resolve without an index row. Diagnose absence only
                // after resolution fails, and keep other identity failures generic.
                if (
                  error instanceof Error &&
                  error.message === "session-not-controllable" &&
                  !store.sessions.get(id)
                )
                  throw new Error("session-not-indexed");
                throw error;
              });
            if (target.workspaceId !== workspace.id) throw new Error("session-workspace-mismatch");
            return target;
          },
          validate: claudeBridgeTranscriptValidator(dataDir, claudeOwner, readers),
          observeDisplay: ({ nativeId, registeredWorkspace }, read) =>
            readers.observeClaudeWorkspaceLookup(nativeId, registeredWorkspace, read),
          observation: (target) => readTerminalObservation(target, true),
          permission: (target) => {
            const recent = readTerminalObservation(target, false).permissionMode;
            // A long tool result can push the last mode marker beyond the small usage tail.
            return recent === undefined
              ? (readTerminalObservation(target, true).permissionMode ?? null)
              : recent;
          },
          publish: (id, type, payload, live) => {
            if (claudeProvider.executionSource(id) !== "agentkib")
              this.#publishSession(id, type, payload, live, undefined, true);
            else if (type === "invalidate" || (type === "snapshot" && payload.replaceItemIds))
              this.#publishSession(
                id,
                type,
                { ...payload, live: undefined },
                undefined,
                undefined,
                true,
              );
          },
          publishCatalog: (id, live) => {
            if (claudeProvider.executionSource(id) !== "agentkib") {
              this.#noticeStates.update(id, live);
              this.#sessionStream?.catalogContinuation(id, live);
            } else this.#catalogChanged("session-publish", false);
          },
          completed: (target, turnId, aborted, timing) =>
            this.#readStates?.recordTerminal(
              {
                provider: "claude-code",
                home: resolveClaudeConfig(
                  { ...process.env, ...this.environment },
                  userHome({ ...process.env, ...this.environment }),
                ).dir,
                nativeId: target.nativeId,
                workspace: target.workspace,
              },
              {
                id: `turn:${turnId}`,
                turnId,
                itemId: null,
                outcome: aborted ? "cancelled" : "ended",
                completedAt: timing.occurredAt ? new Date(timing.occurredAt).toISOString() : null,
              },
              { turnStartedAt: timing.startedAt ? new Date(timing.startedAt).toISOString() : null },
            ),
        });
        const claudeProvider = new ClaudeSessionProvider(
          claudeOwner,
          this.#claudeBridge,
          (params, result) => this.#deleted(params, result),
          this.#workerObserver.controlled,
          (sessionId) => this.#orchestration?.status(sessionId)?.deviceId,
        );
        this.#claudeSessionProvider = claudeProvider;
        const orchestration = this.#orchestration;
        const withQuitProvider = async <T>(
          agent: string,
          run: (provider: ClaudeSessionProvider | CodexSessionProvider | DshSessionProvider) => T,
        ): Promise<Awaited<T> | undefined> => {
          if (!sessionProviderDeclaration(agent)?.resumeAfterQuit) return;
          if (agent === "claude-code") return await run(claudeProvider);
          if (agent === "deepseek-harness") return await run(dshProvider);
          if (agent === "codex")
            return this.#withWebRead((owner) => run(owner.codexSessionProvider()));
        };
        this.#quitWork = new QuitWork(dataDir, {
          observeReceipts: (listener) => observeManagedCommandResolutions(dataDir, listener),
          resultsChanged: () => this.notify(QUIT_WORK_RESULTS_CHANGED, {}),
          sessions: () => this.#quitWorkSessions(),
          nativeQueue: () => dshBridge.quitQueue(),
          manualCandidates: () => claudeOwner.manualQuitCandidates(),
          resumeByDefault: () => readPreferences(dataDir).resume_after_quit !== false,
          candidate: ({ sessionId, agent }, note) =>
            withQuitProvider(agent, (provider) => provider.quitCandidate(sessionId, note)),
          assignment: (sessionId) => {
            const owner = orchestration.registry.leadOfLane(sessionId);
            return owner ? { leadId: owner.lead.sessionId, laneId: owner.lane.id } : undefined;
          },
          ...quitWorkProviderWiring(withQuitProvider, (id, assignment) =>
            orchestration.canContinueQuitWorker(id, assignment),
          ),
          priorReceipt: (entry) => observePriorCodexQuitWork(dataDir, entry),
          receipt: (entry, note) =>
            resolveQuitWorkReceipt(dataDir, entry, note, () => {
              claudeProvider.restoreQuitQueue(entry.sessionId, entry.evidence, note);
            }),
          report: ({ sessionId, turnId, upgrade, reason }, assignment, outcome) =>
            orchestration.workerInterruptedByQuit(
              sessionId,
              turnId,
              outcome,
              assignment,
              upgrade,
              reason,
            ),
        });
        this.#claudeBridge.observeWorkers(this.#workerObserver);
        this.#claudeBridge.initialize();
        dshBridge.initialize();
        this.#historySearch = new HistorySearch(
          store,
          dataDir,
          { ...process.env, ...this.environment },
          this.#cursorBridge,
          { dsh: () => this.#dshBridge },
        );
        this.#sessionIndex = new SessionIndex(
          store.sessions,
          this.#sessions,
          () => {
            const value = readPreferences(dataDir).session_index_enabled;
            return typeof value === "boolean" ? value : true;
          },
          () => this.#historySearch?.refresh(),
          () => this.#claudeManaged?.managedNativeIds() ?? new Set(),
          () => this.#catalogChanged("source"),
          () => this.#catalogChanged("source", false),
        );
        this.#stopping = false;
        const runtimeBootId = randomUUID();
        const snapshotHistory = new SessionSnapshotHistory(
          (ids) => this.#sessions?.hasImageReferences(ids) === true,
          (sessionId) => workerReportProjectionVersion(dataDir, sessionId),
        );
        this.#snapshotHistory = snapshotHistory;
        this.#sessionStream = new SessionStreamHub(
          runtimeBootId,
          async (sessionId, signal) => {
            if (sessionId === "") {
              const catalog = await this.#requestWebSession({
                operation: "catalog",
                catalogCaller: "stream-reconcile",
              });
              return {
                live: isCatalogRecord(catalog) ? catalog : {},
                items: [],
                completeItems: true,
              };
            }
            // Claude's live and history reads share an ownership lock. Keep them
            // sequential so this runtime does not contend with itself on restart.
            const liveValue = await this.#request(RUNTIME_METHODS.sessionRequest, {
              host: { request: { operation: "live", sessionId, experimentalEnabled: true } },
            });
            signal.throwIfAborted();
            const live =
              liveValue && typeof liveValue === "object" && !Array.isArray(liveValue)
                ? (liveValue as Record<string, unknown>)
                : { sessionId, status: "unsupported" };
            // Optional child summaries must not fail the stream or keep an unverified count.
            delete live.subagents;
            const checking = reconcilingSessionSnapshot(live);
            if (checking) return checking;
            const observation = this.#webRead
              ?.antigravitySessionProvider()
              .observedHistory(sessionId, live);
            if (observation) return streamObservedHistory(live, observation);
            const subagents = await this.#readStreamSubagents(sessionId, live);
            signal.throwIfAborted();
            live.subagents = subagents;
            // Cache the native events. Availability and opaque references are projected on each read.
            const project = (page: unknown) =>
              page && typeof page === "object" && !Array.isArray(page)
                ? snapshotHistoryFromNativePage(page as Record<string, unknown>)
                : snapshotHistoryFromNativePage({});
            const readNativeHistory = async () =>
              project(
                await this.#requestHostSession({
                  request: {
                    operation: "events",
                    sessionId,
                    cursor: null,
                    limit: 100,
                    retainCursor: false,
                  },
                }),
              );
            const readHistory = () => streamHistoryForLive(live, readNativeHistory, project);
            const claude = this.#claudeManaged;
            const index = this.#sessionIndex;
            const web = this.#webRead;
            const isClaude =
              this.#store?.sessions.get(sessionId)?.agent === "claude-code" ||
              claude?.hasManagedSession(sessionId);
            const history =
              isClaude && claude && index
                ? await snapshotHistory.read(
                    sessionId,
                    async () => {
                      const generation = index.generation();
                      if (
                        this.#claudeManaged !== claude ||
                        this.#sessionIndex !== index ||
                        (!index.enabled() && !claude.hasManagedSession(sessionId))
                      )
                        throw new Error("session-unavailable");
                      const version = await claude.historyVersion(sessionId);
                      if (
                        this.#claudeManaged !== claude ||
                        this.#sessionIndex !== index ||
                        (!index.enabled() && !claude.hasManagedSession(sessionId)) ||
                        index.generation() !== generation
                      )
                        throw new Error("session-unavailable");
                      return version === null
                        ? null
                        : JSON.stringify([String(generation), version]);
                    },
                    readHistory,
                    signal,
                  )
                : web
                  ? await snapshotHistory.read(
                      sessionId,
                      async () => {
                        if (this.#webRead !== web) throw new Error("session-unavailable");
                        const agent = web.store.sessions.get(sessionId)?.agent;
                        const provider = web.sessionProviders.get(agent);
                        const version =
                          provider?.snapshotHistoryVersion && index?.enabled()
                            ? provider.snapshotHistoryVersion(sessionId, live, index.generation())
                            : await web.indexedCodexHistoryVersion(sessionId);
                        if (this.#webRead !== web) throw new Error("session-unavailable");
                        return version;
                      },
                      readHistory,
                      signal,
                    )
                  : await readHistory();
            signal.throwIfAborted();
            const follower = this.#webRead?.readFollowerSnapshot(sessionId);
            return carryHistoryDelivery(history, {
              live: withSessionActivities(
                (await this.#claudeBridge?.displayLive(sessionId, live)) ?? live,
                this.#usesStreamSubagents(live)
                  ? subagents
                  : this.#currentActivitySubagents(sessionId, live),
              ),
              ...sentAttachments.project(
                sessionId,
                follower ? mergeCodexFollowerSnapshot(history, follower) : history,
              ),
            });
          },
          sessionStreamNotifier(this.notify, (id) => this.#historySearch?.refresh(id)),
          (sessionId) => {
            this.#webRead?.observeSession(sessionId);
            this.#claudeManaged?.observeSession(sessionId);
          },
          this.#catalogScope,
          (updates, scope) => this.#catalogRead.continuationChanged(updates, scope),
          this.#catalogRead.activityRevision,
        );
        this.#remoteAgent = RemoteAgent.open(
          dataDir,
          store,
          this.#sessions,
          this.#sessionIndex,
          this.#readStates,
          () => this.#scope.stamp(),
          () => this.#catalogRead.revision(),
          this.#catalogCheckoutWork,
        );
        this.#historySearch.refresh();
        return Promise.all([
          leadOwner.recordStartupWriterBoots(() => this.#store === store && !this.#stopping),
          this.#mcpHub.start(),
          this.#remoteAgent?.start(),
          this.#historySearch.enabled() ? undefined : this.#historySearch.clear(),
        ]);
      });
    }
    if (this.#stopping) throw new BackendTaskError("backend-closing");
    if (!this.#store || !this.#dataDir)
      throw new RpcFault(
        REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        "AgentKib command failed",
        {
          detail: "TypeScript backend has not been initialized",
        },
      );
    const registration = this.#registeredMethods.get(method);
    if (registration)
      return scheduled
        ? this.#methodScheduler.run(method, registration, params)
        : registration.handler(params, directMethodSignal);
    if (isQuitWorkRoute(method)) return handleQuitWorkRoute(method, params, this.#quitWork!, this);
    if (method === RUNTIME_METHODS.nativeMemoryList)
      return this.#nativeMemory!.snapshot(parameters(nativeMemoryQuerySchema, params));
    if (method === RUNTIME_METHODS.nativeMemorySearch)
      return this.#nativeMemory!.search(parameters(nativeMemoryQuerySchema, params));
    if (method === RUNTIME_METHODS.nativeMemoryRead) {
      const value = parameters(z.object({ fileId: z.string().min(1).max(256) }).strict(), params);
      return this.#nativeMemory!.read(value.fileId);
    }
    if (method === RUNTIME_METHODS.nativeMemoryRefresh) {
      parameters(z.object({}).strict(), params);
      return this.#nativeMemory!.refresh();
    }
    if (method === RUNTIME_METHODS.nativeMemoryObserve) {
      const value = parameters(z.object({ active: z.boolean() }).strict(), params);
      this.#nativeMemory!.observe("desktop", value.active);
      return null;
    }
    if (method === RUNTIME_METHODS.agentProviderPolicy) {
      const request = providerPolicyRequest(params);
      if (request.action === "status")
        return { status: "ok", providers: this.#providerPolicy!.rows() };
      return this.#withWebRead((owner) => owner.providerSettings.request(request));
    }
    if (method === RUNTIME_METHODS.sessionsSubscribe) {
      const request = parameters(
        z.object({ sessionId: z.string().max(256), afterCursor: z.string().max(1024).optional() }),
        params,
      );
      return this.#sessionStream!.subscribe(request.sessionId, request.afterCursor);
    }
    if (method === RUNTIME_METHODS.sessionsUnsubscribe) {
      const request = parameters(z.object({ subscriptionId: z.string().uuid() }), params);
      return this.#sessionStream!.unsubscribe(request.subscriptionId);
    }
    if (method === RUNTIME_METHODS.controlReceipt) {
      const receipt = readControlReceipt(this.#dataDir, params);
      const deviceId = string(params, "deviceId");
      return (async () => {
        const providerReceipt =
          (await this.#webRead?.sessionProviders.reconcileReceipt(receipt, deviceId)) ?? receipt;
        const dshReceipt = this.#dshBridge?.receipt(providerReceipt) ?? providerReceipt;
        const nativeReceipt = this.#claudeBridge
          ? await this.#claudeBridge.reconcileReceipt(dshReceipt, deviceId)
          : dshReceipt;
        const result = this.#claudeManaged
          ? await this.#claudeManaged.receipt(nativeReceipt, deviceId)
          : nativeReceipt;
        this.#settleApprovalAuditReceipt(result, deviceId);
        return this.#webRead?.serialQueueReceipt(result) ?? result;
      })();
    }
    if (isSessionMethod(method)) return this.#routeSession(method, params);
    if (method === RUNTIME_METHODS.openWorkspaceWithApp) {
      const request = parameters(
        z.object({ workspaceId: z.string(), openerId: z.string().optional() }),
        params,
      );
      return this.#workspaceApplications!.open(request.workspaceId, request.openerId);
    }
    if (method.startsWith("skills.")) return this.#skills!.request(method, params);
    if (method === RUNTIME_METHODS.agentToolsStatus)
      return this.#agentTools!.snapshot(params.force === true);
    if (method === RUNTIME_METHODS.agentToolExecute) return this.#agentTools!.execute(params);
    if (method === RUNTIME_METHODS.remoteRequest) {
      if (this.#remoteAgent) return this.#remoteAgent.request(params);
      throw new RpcFault(
        REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        "AgentKib command failed",
        { detail: REMOTE_ERROR_CODES.invalidSavedConfiguration, stage: "not-dispatched" },
      );
    }
    if (method === RUNTIME_METHODS.saveRemoteGateway) {
      const request = parameters(z.object({ input: z.unknown() }), params);
      return this.#remoteGateways!.save(request.input);
    }
    if (method === RUNTIME_METHODS.refreshRemoteGateway)
      return this.#remoteGateways!.refresh(params);
    if (method === RUNTIME_METHODS.removeRemoteGateway) return this.#remoteGateways!.remove(params);
    if (method === RUNTIME_METHODS.relayCreateCsr) return createRelayCsr(params);
    if (TYPESCRIPT_MCP_METHODS.has(method)) return this.#mcpRequest(method, params);
    if (method === RUNTIME_METHODS.addObsidianVault) {
      const request = parameters(z.object({ path: z.string() }), params);
      return this.#obsidian!.addVault(request.path);
    }
    if (method === RUNTIME_METHODS.linkObsidianWorkspace) {
      const request = parameters(
        z.object({
          workspaceId: z.string(),
          vaultPath: z.string(),
          relativeTarget: z.string().nullable().optional(),
        }),
        params,
      );
      return this.#obsidian!.linkWorkspace(
        request.workspaceId,
        request.vaultPath,
        request.relativeTarget,
      );
    }
    if (method === RUNTIME_METHODS.unlinkObsidianWorkspace) {
      const request = parameters(z.object({ id: z.string() }), params);
      return this.#obsidian!.unlinkWorkspace(request.id);
    }
    if (method === RUNTIME_METHODS.openObsidian) return this.#obsidian!.openApp();
    if (method === RUNTIME_METHODS.openObsidianWorkspace) {
      const request = parameters(z.object({ id: z.string() }), params);
      return this.#obsidian!.openWorkspace(request.id);
    }
    if (
      Object.values(HISTORY_SEARCH_METHODS).includes(
        method as (typeof HISTORY_SEARCH_METHODS)[keyof typeof HISTORY_SEARCH_METHODS],
      )
    )
      return this.#historySearch!.request(method, params);
    if (method === RUNTIME_METHODS.cursorBridge)
      return this.#cursorBridge!.request(params).then((result) => {
        if (params.action === "disconnect") this.#historySearch?.invalidate();
        return result;
      });
    if (method === RUNTIME_METHODS.sessionSourceCapability) {
      const { sessionId } = parameters(z.object({ sessionId: z.string() }), params);
      return this.#sessions!
        .resolve(sessionId)
        .then(({ native }) =>
          // A DSH session is read whole through the running DSH; asking whether it can be read
          // must not read it every time a session is shown.
          native.agent === "deepseek-harness"
            ? (this.#dshBridge?.documentStatus(native.native_ref) ?? {
                status: "unavailable",
                reason: REMOTE_ERROR_CODES.dshRuntimeOffline,
              })
            : this.#sessions!.document(sessionId).then(() => ({
                status: "supported",
                ...(native.agent === "cursor"
                  ? {
                      source_surface: native.native_ref.startsWith("cursor-ide-v1-")
                        ? "cursor-ide"
                        : "cursor-cli",
                    }
                  : {}),
              })),
        )
        .then(
          (result) => result,
          (error: unknown) => ({
            status: "unavailable",
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    if (method === RUNTIME_METHODS.planSessionMcpConnection)
      return planSessionMcpConnection(params, this.#store, { ...process.env, ...this.environment });
    if (HANDOFF_TASK_METHODS.has(method))
      return this.#handoffQueue.run((task) =>
        this.#handoffWork.run(task, () => this.#requestHandoff(method, params)),
      );
    if (TYPESCRIPT_INSIGHT_METHODS.has(method)) return this.#store.insights.request(method, params);
    if (TYPESCRIPT_CATALOG_METHODS.has(method)) return this.#store.catalog.request(method, params);
    switch (method) {
      case NATIVE_CONTEXT:
        return nativeContext({ ...process.env, ...this.environment });
      case RUNTIME_METHODS.refreshWorkspaceSessions:
        return this.#sessionIndex!.refresh(params).then((rows) => this.#withIndexedPins(rows));
      case RUNTIME_METHODS.clearSessionIndex:
        this.#snapshotHistory?.invalidate();
        this.#sessionIndex!.clear(params);
        this.#scope.registryChanged();
        this.#catalogChanged("source");
        return this.#historySearch!.clear().then(() => null);
      case RUNTIME_METHODS.applyChanges: {
        const request = params as { launchRequest?: { mode?: unknown; target_agent?: unknown } };
        const environment = { ...process.env, ...this.environment };
        return applyRequest(
          params,
          this.#store,
          this.#dataDir,
          environment,
          request.launchRequest?.mode === "native-import"
            ? (plan, applicationId, dataDir) => {
                if (request.launchRequest?.target_agent === "deepseek-harness")
                  return [
                    validateDshImportApplicationData(
                      plan,
                      request.launchRequest,
                      applicationId,
                      dataDir,
                    ),
                  ];
                const validated = validateNativeImportApplicationData(
                  plan,
                  request.launchRequest,
                  applicationId,
                  dataDir,
                );
                return [path.join(validated.directory, "plan.json")];
              }
            : undefined,
        );
      }
      case RUNTIME_METHODS.planChanges: {
        const { project, manifest, includeHome } = parameters(
          z.object({ project: z.string(), manifest: manifestSchema, includeHome: z.boolean() }),
          params,
        );
        const network = readPreferences(this.#dataDir).mcp_network;
        const parsed = z.object({ port: z.number().int().min(1).max(65535) }).safeParse(network);
        ensureGateway(manifest, parsed.success ? parsed.data.port : 47653);
        const home = userHome({ ...process.env, ...this.environment });
        return planWorkspace(project, manifest, {
          instructionImport: this.#instructionImports.get(project, manifest.workspace.id),
          reconcileImportedInstructions: true,
          skillHomes: [nativeContext({ ...process.env, ...this.environment }).agentkib_home].filter(
            (root): root is string => typeof root === "string",
          ),
          ...(includeHome
            ? {
                openclaw_config: path.join(home, ".openclaw/openclaw.json"),
                hermes_config: path.join(home, ".hermes/config.yaml"),
              }
            : {}),
        });
      }
      case RUNTIME_METHODS.workspaceDoctorReport:
        return this.#doctor!.request(method, params);
      case RUNTIME_METHODS.resolveContext:
        return this.#context!.request(params);
      case BACKEND_INSPECT:
        return parameters(
          z.object({ workspaces: z.array(z.object({ id: z.string(), path: z.string() })) }),
          params,
        ).workspaces.map(({ id, path }) => ({ id, inspection: inspectWorkspace(id, path) }));
      case RUNTIME_METHODS.scanWorkspace:
        return scanWorkspace(string(params, "project"));
      case RUNTIME_METHODS.prepareManifest: {
        const project = string(params, "project"),
          manifest = prepareManifest(project);
        this.#instructionImports.record(project, manifest);
        return manifest;
      }
      case BACKEND_DEFAULT_MANIFEST:
        return defaultManifest(string(params, "project"));
      case BACKEND_PLAN_PROJECT_ASSETS: {
        const { project, manifest } = parameters(
          z.object({ project: z.string(), manifest: manifestSchema }),
          params,
        );
        return planWorkspace(project, manifest, {
          skillHomes: [nativeContext({ ...process.env, ...this.environment }).agentkib_home].filter(
            (root): root is string => typeof root === "string",
          ),
        });
      }
      case BACKEND_PLAN_WORKSPACE: {
        if (params.operation !== "add" && params.operation !== "refresh")
          invalid("Invalid workspace operation");
        const value = string(params, params.operation === "add" ? "path" : "id");
        const context = object(params.context) as unknown as NativeContext;
        return this.#store.workspaces.prepareWorkspace(params.operation, value, context);
      }
      case BACKEND_PLAN_DISCOVERY:
        return this.#store.workspaces.prepareDiscovery(
          object(params.snapshot) as unknown as DiscoverySnapshot,
          object(params.context) as unknown as NativeContext,
        );
      case RUNTIME_METHODS.addWorkspace:
      case RUNTIME_METHODS.refreshWorkspace: {
        string(params, method === RUNTIME_METHODS.addWorkspace ? "path" : "id");
        const plan = object(params._plan) as unknown as WorkspacePlan;
        const inspection = object(params._inspection) as unknown as WorkspaceInspection;
        const id =
          method === RUNTIME_METHODS.addWorkspace
            ? this.#store.workspaces.addWorkspace(plan, inspection)
            : this.#store.workspaces.refreshWorkspace(plan, inspection);
        this.#catalogChanged("registration");
        if (method === RUNTIME_METHODS.addWorkspace) return this.#store.getWorkspace(id);
        // Workspace lists read kept summaries, so a workspace the user refreshes is diagnosed now
        // rather than keeping its old result until the next background refresh. An added one is
        // opened next, and its page runs the full report, which keeps its summary.
        return this.#doctor!.update(id).then(() => this.#store!.getWorkspace(id));
      }
      case RUNTIME_METHODS.excludeWorkspace:
        this.#store.workspaces.excludeWorkspace(string(params, "id"));
        this.#historySearch?.invalidate();
        this.#catalogChanged("registration");
        return null;
      case RUNTIME_METHODS.restoreExcludedWorkspace:
        this.#store.workspaces.restoreExcludedWorkspace(string(params, "path"));
        this.#catalogChanged("registration");
        return null;
      case RUNTIME_METHODS.addScanRoot: {
        const value = string(params, "path");
        const depth = unsigned(params.maxDepth, "maxDepth");
        return this.#store.workspaces.addScanRoot(value, depth);
      }
      case RUNTIME_METHODS.removeScanRoot:
        this.#store.workspaces.removeScanRoot(string(params, "id"));
        return null;
      case RUNTIME_METHODS.refreshDiscovery: {
        const plan = object(params._plan) as unknown as DiscoveryPlan;
        const snapshot = object(params._snapshot) as unknown as DiscoverySnapshot;
        if (!Array.isArray(params._inspections)) invalid("Missing workspace inspections");
        const queued = string(params, "_queuedAt");
        const started = string(params, "_startedAt");
        this.#store.workspaces.syncDiscovery(
          plan,
          snapshot,
          params._inspections as InspectedWorkspace[],
          started,
        );
        this.#catalogChanged("registration");
        return refreshReceipt(queued, started);
      }
      case RUNTIME_METHODS.cancelStorage:
        return this.#storage!.cancel();
      case RUNTIME_METHODS.refreshQuota:
        return this.#quota!.refresh(
          params.provider === undefined ? undefined : string(params, "provider"),
        );
      case RUNTIME_METHODS.refreshLocalCost:
        if (params.force !== undefined && typeof params.force !== "boolean")
          invalid("Expected boolean force");
        return this.#quota!.refreshCost(localCostProvider(params.provider), params.force === true);
      case RUNTIME_METHODS.observeLocalCosts:
        return this.#quota!.observeCosts(
          params.provider === null ? null : localCostProvider(params.provider),
          readPreferences(this.#dataDir).quota_auto_refresh_enabled === true,
        );
      case RUNTIME_METHODS.setQuotaPreferences: {
        const preferences = parseQuotaPreferences(params.preferences);
        if (!preferences) invalid("Invalid quota preferences");
        const normalized = normalizeQuotaPreferences(preferences);
        writePreference(this.#dataDir, "quota_popover", normalized);
        return normalized;
      }
      case RUNTIME_METHODS.setSessionIndexEnabled:
      case RUNTIME_METHODS.setLocalAutoRefresh:
      case RUNTIME_METHODS.setQuotaPromptSeen:
      case RUNTIME_METHODS.setQuotaAutoRefresh: {
        const keys: Record<string, string> = {
          [RUNTIME_METHODS.setSessionIndexEnabled]: "session_index_enabled",
          [RUNTIME_METHODS.setLocalAutoRefresh]: "local_auto_refresh_enabled",
          [RUNTIME_METHODS.setQuotaPromptSeen]: "quota_auto_refresh_prompt_seen",
          [RUNTIME_METHODS.setQuotaAutoRefresh]: "quota_auto_refresh_enabled",
        };
        const aliases = ["value", "enabled", "seen"].filter((key) => key in params);
        if (aliases.length !== 1 || typeof params[aliases[0]!] !== "boolean")
          invalid("Expected exactly one boolean value");
        if (method === RUNTIME_METHODS.setSessionIndexEnabled) {
          this.#snapshotHistory?.invalidate();
          this.#sessionIndex!.invalidate();
          this.#catalogChanged("source");
        }
        writePreferences(
          this.#dataDir,
          {
            [keys[method]!]: params[aliases[0]!],
            ...(method === RUNTIME_METHODS.setQuotaAutoRefresh
              ? { quota_auto_refresh_prompt_seen: true }
              : {}),
          },
          method === RUNTIME_METHODS.setSessionIndexEnabled
            ? this.#scope.indexedPolicyChanged
            : undefined,
        );
        if (method === RUNTIME_METHODS.setQuotaAutoRefresh)
          this.#quota!.setCostAutoRefresh(params[aliases[0]!] === true);
        if (method === RUNTIME_METHODS.setSessionIndexEnabled && !params[aliases[0]!]) {
          this.#store.sessions.clear(null);
          return this.#historySearch!.clear().then(() => this.#preferences());
        }
        if (method === RUNTIME_METHODS.setSessionIndexEnabled) this.#historySearch?.refresh();
        return this.#preferences();
      }
      case RUNTIME_METHODS.updateOnboarding:
        updateRuntimeOnboarding(this.#dataDir, params.event);
        return this.#preferences();
      case RUNTIME_METHODS.listWorkspaces:
        return catalogCheckouts(this.#store, { ...process.env, ...this.environment }).workspaces(
          this.#store.listWorkspaces() as Array<{ id: unknown }>,
        );
      case RUNTIME_METHODS.scopeRegistry:
        return this.#scope.registry(this.#store.workspaces, this.#dataDir);
      case RUNTIME_METHODS.scopeVersion:
        return this.#scope.version(this.#store.workspaces, this.#dataDir);
      case RUNTIME_METHODS.runtimeInfo:
        return runtimeInfo(
          this.#dataDir!,
          this.environment,
          this.#preferences(),
          this.#mcpHub!.status(),
          this.#scope.boot,
        );
      case RUNTIME_METHODS.setCloseBehavior: {
        const value = params.value ?? null;
        if (value !== null && value !== "minimize-to-tray" && value !== "quit")
          invalid("Invalid close behavior");
        writePreference(this.#dataDir, "close_behavior", value);
        return this.#preferences();
      }
      case RUNTIME_METHODS.setQuitResumePreference: {
        const { value } = parameters(z.object({ value: z.boolean() }).strict(), params);
        writePreference(this.#dataDir, "resume_after_quit", value);
        return this.#preferences();
      }
      case RUNTIME_METHODS.setLocale: {
        if (typeof params.preference !== "string") invalid("Locale preference must be a string");
        // An older client still names Traditional Chinese "zh-TW"; it is saved as "zh-Hant".
        if (params.preference === "zh-TW") params = { ...params, preference: "zh-Hant" };
        if (!["system", "en-US", "zh-CN", "zh-Hant", "ja-JP"].includes(params.preference as string))
          throw new Error(`Unsupported locale preference: ${String(params.preference)}`);
        return this.#setChoice(params, "locale_preference", [
          "system",
          "en-US",
          "zh-CN",
          "zh-Hant",
          "ja-JP",
        ]);
      }
      case RUNTIME_METHODS.sendWhileRunningPreference:
        return requestFollowUpPreference(this.#dataDir, params);
      case RUNTIME_METHODS.setThemePreference:
        return this.#setChoice(params, "theme_preference", ["system", "light", "dark"]);
      case RUNTIME_METHODS.setAccentThemePreference:
        return this.#setChoice(params, "accent_theme_preference", ACCENTS);
      case RUNTIME_METHODS.setAppIconPreference:
        return this.#setChoice(params, "app_icon_preference", ["white", "black"]);
      case RUNTIME_METHODS.setSidebarWidthPreference: {
        const value = params.preference;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 65535)
          invalid("Sidebar width preference must be an unsigned 16-bit integer");
        if (value < 240 || value > 380)
          throw new Error("Sidebar width preference must be an integer between 240 and 380");
        writePreference(this.#dataDir, "sidebar_width_preference", value);
        return this.#preferences();
      }
      default:
        throw new RpcFault(REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode, "Method not found");
    }
  }
  async #mcpRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const manager = this.#mcp!;
    switch (method) {
      case RUNTIME_METHODS.previewMcpMigration:
        return this.#mcpManagement!.previewMigration(params, this.#mcpHub!.status());
      case RUNTIME_METHODS.applyMcpMigration:
        return this.#mcpManagement!.applyMigration(params, this.#mcpHub!.status());
      case RUNTIME_METHODS.saveMcpConfiguration:
        return this.#mcpManagement!.save(params);
      case RUNTIME_METHODS.removeMcpConfiguration:
        return this.#mcpManagement!.remove(params);
      case RUNTIME_METHODS.previewMcpImport:
        return this.#mcpManagement!.previewImport(params);
      case RUNTIME_METHODS.applyMcpImport:
        return this.#mcpManagement!.applyImport(params);
      case RUNTIME_METHODS.planMcpConnections:
        return this.#mcpConnections!.plan(params);
      case RUNTIME_METHODS.applyMcpConnections:
        return this.#mcpConnections!.apply(params);
      case RUNTIME_METHODS.saveMcpPolicy: {
        const request = parameters(
          z
            .object({
              project: z.string().optional(),
              revision: z.string(),
              rules: z.array(z.unknown()),
            })
            .strict(),
          params,
        );
        return manager.savePolicy(
          { revision: request.revision, rules: request.rules },
          request.project,
        );
      }
      case RUNTIME_METHODS.mcpHubStatus:
        return this.#mcpHub!.status();
      case RUNTIME_METHODS.updateMcpNetwork: {
        const request = parameters(z.object({ settings: z.unknown() }), params);
        const settings = parameters(
          z.object({
            port: z.number().int().min(1).max(65535),
            lan_enabled: z.boolean(),
            lan_risk_accepted: z.boolean(),
          }),
          request.settings,
        );
        const previous = this.#mcpHub!.status();
        const previousSettings: McpNetworkSettings = {
          port: previous.port,
          lan_enabled: previous.lan_enabled,
          lan_risk_accepted:
            z
              .object({ lan_risk_accepted: z.boolean() })
              .safeParse(readPreferences(this.#dataDir!).mcp_network).data?.lan_risk_accepted ??
            false,
        };
        const status = await this.#mcpHub!.update(settings);
        try {
          writePreference(this.#dataDir!, "mcp_network", settings);
          manager.setNetwork(settings);
          return status;
        } catch (error) {
          await this.#mcpHub!.update(previousSettings).catch(() => undefined);
          manager.setNetwork(previousSettings);
          throw error;
        }
      }
      case RUNTIME_METHODS.startMcpOAuth: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return this.#mcpOAuth!.start(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.mcpConnectionInfo:
        return mcpConnectionInfo(params, this.#store!, this.#mcpHub!.status(), {
          ...process.env,
          ...this.environment,
        });
      case RUNTIME_METHODS.planMcpConnection:
        return planMcpConnection(params, this.#store!, this.#mcpHub!.status(), {
          ...process.env,
          ...this.environment,
        });
      case RUNTIME_METHODS.verifyMcpConnection:
        return verifyMcpConnection(params, this.#store!, () => this.#mcpHub!.status(), {
          ...process.env,
          ...this.environment,
        });
      case RUNTIME_METHODS.saveMcpServer: {
        const request = parameters(
          z.object({ server: z.unknown(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.save(
          request.server as Parameters<McpManager["save"]>[0],
          request.project ?? undefined,
        );
      }
      case RUNTIME_METHODS.saveMcpLocalValues: {
        const request = parameters(
          z.object({
            serverId: z.string(),
            env: z.record(z.string(), z.string()),
            headers: z.record(z.string(), z.string()),
            project: z.string().nullable().optional(),
          }),
          params,
        );
        return manager.saveLocal(
          request.serverId,
          request.env,
          request.headers,
          request.project ?? undefined,
        );
      }
      case RUNTIME_METHODS.removeMcpServer: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.remove(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.probeMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.probe(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.listMcpRuntimes:
        return manager.runtimes();
      case RUNTIME_METHODS.restartMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.restart(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.stopMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string().nullable().optional() }),
          params,
        );
        return manager.stop(request.serverId ?? undefined);
      }
      case RUNTIME_METHODS.planMcpMigration:
        return planNativeMcpMigration(params, this.#store!, manager, {
          ...process.env,
          ...this.environment,
        });
      case RUNTIME_METHODS.searchMcpRegistry:
      case RUNTIME_METHODS.refreshMcpRegistry: {
        const request = parameters(z.object({ query: z.string() }), params);
        return manager.searchRegistry(request.query, method === RUNTIME_METHODS.refreshMcpRegistry);
      }
      case RUNTIME_METHODS.installMcp: {
        const request = parameters(
          z.object({
            entry: z.unknown(),
            project: z.string().nullable().optional(),
            confirmed: z.boolean(),
          }),
          params,
        );
        return manager.install(
          request.entry as import("./mcp").RegistryEntry,
          request.project ?? undefined,
          request.confirmed,
        );
      }
      case RUNTIME_METHODS.updateMcp: {
        const request = parameters(
          z.object({
            installationId: z.string(),
            entry: z.unknown(),
            project: z.string().nullable().optional(),
            confirmed: z.boolean(),
          }),
          params,
        );
        return manager.update(
          request.installationId,
          request.entry as import("./mcp").RegistryEntry,
          request.project ?? undefined,
          request.confirmed,
        );
      }
      case RUNTIME_METHODS.uninstallMcp: {
        const request = parameters(
          z.object({ installationId: z.string(), confirmed: z.boolean() }),
          params,
        );
        return manager.uninstall(request.installationId, request.confirmed);
      }
      default:
        return undefined;
    }
  }
  async #requestHandoff(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === RUNTIME_METHODS.prepareSessionHandoff)
      return prepareSessionHandoff(
        params,
        this.#sessions!,
        this.#store!.sessions,
        this.#store!,
        this.#handoffWork.commands,
        { ...process.env, ...this.environment },
        this.#cursorBridge,
        this.#dshBridge,
      );
    if (method === RUNTIME_METHODS.planSessionHandoff)
      return planSessionHandoff(
        params,
        this.#sessions!,
        this.#store!.sessions,
        this.#store!,
        this.#dataDir!,
        { ...process.env, ...this.environment },
        this.#handoffWork.commands,
        this.#cursorBridge,
        this.#dshBridge,
      );
    // DSH continues a handoff file as a new session in the running DSH, not in a terminal.
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "handoff-file" &&
      params.target_agent === "deepseek-harness"
    )
      return launchDshHandoff(params, this.#store!, this.#dshBridge);
    if (method === RUNTIME_METHODS.continueSessionHandoff)
      return this.#continueSessionHandoff(params);
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "native-import" &&
      params.target_agent === "deepseek-harness"
    )
      return this.#dshHistoryImport().launch(params);
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "native-import" &&
      params.target_agent === "cursor"
    )
      return reconcileCursorNativeImport(
        params,
        this.#sessions!,
        this.#store!.sessions,
        this.#store!,
        this.#dataDir!,
        this.#cursorBridge!,
        { ...process.env, ...this.environment },
      );
    if (method === RUNTIME_METHODS.launchSessionHandoff && params.mode === "native-import")
      await reconcileNativeImport(
        this.#dataDir!,
        params,
        this.#handoffWork.commands,
        { ...process.env, ...this.environment },
        this.#store!,
      );
    if (method === RUNTIME_METHODS.launchSessionHandoff)
      return prepareHandoffLaunch(
        params,
        this.#store!,
        this.#handoffWork.commands,
        {
          ...process.env,
          ...this.environment,
        },
        this.#dataDir,
      ).then((prepared) =>
        launchPreparedHandoff(prepared, this.#dataDir!, { ...process.env, ...this.environment }),
      );
    throw new Error("Unknown session handoff method");
  }
  #dshHistoryImport(): DshHistoryImport {
    return new DshHistoryImport(this.#dataDir!, this.#store!, this.#sessions!, this.#dshBridge, {
      ...process.env,
      ...this.environment,
    });
  }

  async #continueSessionHandoff(value: unknown): Promise<unknown> {
    const environment = { ...process.env, ...this.environment };
    const request = z.object({ launchRequest: z.unknown() }).passthrough().parse(value);
    const launchRequest = request.launchRequest as { mode?: unknown; target_agent?: unknown };
    if (launchRequest?.mode === "native-import") {
      if (launchRequest.target_agent === "cursor") {
        try {
          return await continueCursorNativeImport(
            value,
            this.#sessions!,
            this.#store!.sessions,
            this.#store!,
            this.#dataDir!,
            this.#cursorBridge!,
            environment,
          );
        } catch (error) {
          if (!(error instanceof CursorImportOutcomeUnknownError)) throw error;
          return {
            status: "import-outcome-unknown",
            error: {
              key: "errors.handoff.importOutcomeUnknown",
              params: {},
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }
      try {
        if (launchRequest.target_agent === "deepseek-harness") {
          const receipt = await this.#dshHistoryImport().continue(value);
          return { status: "launched", receipt };
        }
        await continueNativeImport(
          value,
          this.#sessions!,
          this.#store!.sessions,
          this.#store!,
          this.#dataDir!,
          environment,
          this.#handoffWork.commands,
        );
      } catch (error) {
        if (!(error instanceof NativeImportOutcomeUnknownError)) throw error;
        return {
          status: "import-outcome-unknown",
          error: {
            key: "errors.handoff.importOutcomeUnknown",
            params: {},
            detail: error instanceof Error ? error.message : String(error),
          },
        };
      }
      try {
        const prepared = await prepareHandoffLaunch(
          request.launchRequest,
          this.#store!,
          this.#handoffWork.commands,
          environment,
          this.#dataDir,
        );
        const receipt = await launchPreparedHandoff(prepared, this.#dataDir!, environment);
        return { status: "launched", receipt };
      } catch (error) {
        return {
          status: "applied-launch-failed",
          error: {
            key: "errors.handoff.launchAfterApplyFailed",
            params: {},
            detail: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    const dsh =
      launchRequest?.mode === "handoff-file" &&
      (launchRequest as { target_agent?: unknown }).target_agent === "deepseek-harness";
    const prepared = dsh
      ? null
      : await prepareHandoffLaunch(
          request.launchRequest,
          this.#store!,
          this.#handoffWork.commands,
          environment,
          this.#dataDir,
        );
    await commitTask(() => applySessionHandoff(value, this.#store!, this.#dataDir!, environment));
    try {
      const receipt = prepared
        ? await launchPreparedHandoff(prepared, this.#dataDir!, environment)
        : await launchDshHandoff(request.launchRequest, this.#store!, this.#dshBridge);
      return { status: "launched", receipt };
    } catch (error) {
      return {
        status: "applied-launch-failed",
        error: {
          key: "errors.handoff.launchAfterApplyFailed",
          params: {},
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  #withIndexedPins<T>(rows: T[]): Promise<T[]> {
    const projected = this.#store
      ? catalogCheckouts(this.#store, { ...process.env, ...this.environment }).sessions(rows)
      : rows;
    return this.#withWebRead(() => this.#sessionPins?.project(projected) ?? projected);
  }

  async #requestLead(params: Record<string, unknown>) {
    const orchestration = this.#orchestration;
    if (!orchestration) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
    return scopedProjectAgentRequest(params, orchestration.assignmentAdmissions, (scope) =>
      params.operation === "lead-worker-recheck"
        ? recheckLocalWorker(orchestration, scope, params.worker)
        : this.#executeLeadRequest(params, orchestration, scope),
    );
  }

  async #executeLeadRequest(
    params: Record<string, unknown>,
    orchestration: OrchestrationService,
    scope: ProjectAgentRequestScope,
  ): Promise<unknown> {
    const { sessionId, deviceId } = scope;
    const { operation } = params;
    if (codexWorkspaceResume() && deviceId === PROJECT_AGENT_LOCAL_OWNER)
      return this.#withWebRead((owner) =>
        owner.confirmCodexWorkspaceRoles(params, () =>
          this.#executeLeadRequest(params, orchestration, scope),
        ),
      );
    const agent = this.#store?.sessions.get(sessionId)?.agent;
    if (agent === undefined || agent === "codex" || agent === "devin" || agent === "antigravity")
      await this.#withWebRead(() => undefined);
    const codex =
      operation === "lead-status" || operation === "lead-assignment-options"
        ? undefined
        : await this.#webRead?.codexLeadReadiness(sessionId);
    const workspaceId =
      this.#claudeManaged?.managedWorkspace(sessionId) ??
      this.#claudeBridge?.workspaceOf(sessionId) ??
      codex?.workspaceId ??
      this.#store?.sessions.get(sessionId)?.workspace_id ??
      this.#webRead?.managedWorkspace(sessionId) ??
      undefined;
    assertAssignmentWorkspace(scope, workspaceId);
    if (
      agent === "antigravity" &&
      antigravityAcpEnabled(this.environment) &&
      (operation === "lead-designate" || operation === "lead-assign-workers")
    )
      await this.#webRead?.prepareAntigravityLead(sessionId);
    const confirmCodex = async <T>(workspaceId: string, confirm: () => T | Promise<T>) =>
      codex?.requiresAdoption
        ? this.#webRead!.adoptCodexLead(
            sessionId,
            workspaceId,
            deviceId !== PROJECT_AGENT_LOCAL_OWNER,
            confirm,
          )
        : confirm();
    let resume: ReturnType<typeof resumeLeadRequest> | undefined;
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
      case "lead-resume-if-paused":
      case "lead-reauthorize-if-paused": {
        resume = resumeLeadRequest(orchestration, scope, workspaceId, params);
        break;
      }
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
      case "lead-worker-continue":
        return orchestration.continueWorker(
          sessionId,
          projectAgentId(params.worker),
          deviceId,
          params,
          (id) => assertAssignmentWorkspace(scope, id),
        );
      case "lead-worker-stop": {
        const worker = projectAgentId(params.worker);
        const result = await orchestration.stopWorker(sessionId, worker, deviceId);
        if (!result.accepted)
          throw new ProjectAgentCommandRefusal(
            result.reason ?? REMOTE_ERROR_CODES.projectAgentFailed,
            result.rpcReason,
          );
        if (!result.cancelled && !result.dismissed) this.#claudeManaged?.recordPersonStop(worker);
        break;
      }
      default:
        throw new Error("unsupported-lead-operation");
    }
    this.#claudeBridge?.leadChanged(sessionId);
    this.#dshBridge?.leadChanged();
    if (codex && (operation === "lead-designate" || operation === "lead-release" || toolsChanged))
      await this.#webRead?.restartManagedRunner(sessionId).catch(() => undefined);
    if (operation !== "lead-status") this.#catalogChanged("orchestration");
    if (isProjectAgentProtectedResumeControlOperation(operation)) return resume;
    if (
      operation === "lead-pause" &&
      params.terminalReportPauseVersion !== 1 &&
      this.#claudeBridge?.terminalReportPause(sessionId) === "checking"
    )
      throw new ProjectAgentCommandRefusal(REMOTE_ERROR_CODES.claudeTerminalReportUnconfirmed);
    return {
      ...(await readProjectAgentOverview(orchestration, scope, workspaceId, params)),
      ...resume,
    };
  }

  #leadOwnTurn(sessionId: string, turnId: string) {
    return handleLeadOwnTurn(sessionId, turnId, this.#orchestration, this.#dshBridge, (read) =>
      this.#withWebRead(read),
    );
  }

  /**
   * A session AgentKib deleted is let go by delegation: as a worker its place is free, as a lead
   * it ends (`OrchestrationService.sessionGone`).
   */
  #deleted<T>(params: Record<string, unknown>, result: Promise<T>): Promise<T> {
    return result.then(async (value) => {
      if (
        typeof params.sessionId === "string" &&
        value &&
        typeof value === "object" &&
        (value as { deleted?: unknown }).deleted === true
      )
        await this.#orchestration?.sessionGone(params.sessionId).catch(() => undefined);
      return value;
    });
  }

  #codexLeadReports = new MessageLeadReports({
    dataDir: () => this.#dataDir,
    receipt: leadReportReceiptReader(() => this.#dataDir),
    transferReceipt: leadReportTransferReceiptReader(() => this.#dataDir),
    live: (sessionId) =>
      this.#withWebRead((owner) =>
        owner.request({ operation: "live", sessionId, experimentalEnabled: true }),
      ) as Promise<Record<string, unknown>>,
    control: (value, report) =>
      this.#withWebRead((owner) => owner.managedControl(value, false, { report })) as Promise<
        Record<string, unknown>
      >,
    queue: (sessionId) =>
      this.#withWebRead((owner) =>
        owner.managedQueueList({ operation: "queue-list", sessionId, limit: 100 }),
      ) as Promise<{
        data?: Array<Record<string, unknown>>;
      }>,
  });
  #dshLeadReports = dshLeadReports(
    () => this.#dataDir,
    () => this.#dshSessionProvider,
  );

  /**
   * A control from a person's device. When the session is a lead's lane,
   * the lead hears that the person stepped in; the service's own controls do not come here.
   */
  #codexControl(params: Record<string, unknown>, restrictCodexNativePolicy = false) {
    const sessionId = params.sessionId;
    const operation = String(params.operation);
    const noteControl = () => {
      if (typeof sessionId === "string") this.#workerObserver.controlled(sessionId, operation);
    };
    const run = (restrict: boolean) =>
      withPersonStop(
        params,
        () =>
          this.#withWebRead((owner) =>
            restrict ? owner.managedControl(params, true) : owner.managedControl(params),
          ),
        (id) => this.#workerObserver.controlled(id, "stop", true),
      );
    const agent =
      typeof sessionId === "string" ? this.#store?.sessions.get(sessionId)?.agent : undefined;
    if (!restrictCodexNativePolicy && agent !== "devin" && agent !== "antigravity") {
      noteControl();
      return run(false);
    }
    // Worker bookkeeping still follows acceptance. A lead's stop waits for a fresh dispatch.
    return run(restrictCodexNativePolicy).then((result) => {
      if (result && typeof result === "object" && "accepted" in result && result.accepted === true)
        noteControl();
      return result;
    });
  }
  readonly #workerObserver = workerObserver(() => this.#orchestration);
  #laneHost(store: BackendStore, dataDir: string, claudeBootId: string): LaneHost {
    const startedAt = Date.now();
    const claudeHostState = new ClaudeHostStateStore(dataDir, claudeBootId);
    const dsh = (sessionId: string) =>
      this.#dshBridge?.handles(sessionId) ? this.#dshBridge : null;
    const { session, ...affiliations } = workerCatalogWithResumeAffiliations(
      store,
      () => [this.#claudeManaged, this.#claudeBridge],
      (id) => this.#webRead?.managedWorkspace(id),
    );
    const { live, activeWorkerSummary } = workerLaneObservations({
      session,
      providerLive: (id, intent) => {
        if (dsh(id)) return this.#withWebRead((owner) => owner.dshQueueLive(id));
        const agent = session(id)?.agent;
        if (agent === "codex")
          return this.#withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).workerLive(id, true, intent),
          );
        if (agent === "claude-code") return this.#claudeSessionProvider!.workerLive(id, intent);
      },
      withWebRead: (read) => this.#withWebRead(read),
    });
    const claudeLimit = (sessionId: string) =>
      usageLimitView(claudeHostState.peek(sessionId)?.usageLimit, claudeBootId);
    return {
      ...affiliations,
      leadPauseDiagnostic: (id, queuePauseDiagnostic) =>
        this.#sessionStream?.publish(id, "invalidate", { domains: [], queuePauseDiagnostic }),
      terminalLeadOwnsEndpoint: (id) => this.#claudeBridge?.holdsLeadEndpoint(id) === true,
      reportTransfer: routeLeadReportTransfer({
        provider: (id) => sessionProviderDeclaration(session(id)?.agent),
        bridge: () => this.#claudeBridge,
        managed: () => this.#claudeManaged,
        usesDsh: (id) => !!dsh(id),
        dshReports: this.#dshLeadReports,
        managedReports: this.#codexLeadReports,
      }),
      leadTransferred: (source, target) => {
        this.#claudeBridge?.leadChanged(source);
        this.#claudeBridge?.leadChanged(target);
      },
      resumeDueUsageLimit: (id) => {
        this.#webRead?.resumeDueUsageLimit(id);
        this.#claudeBridge?.leadChanged(id);
        this.#publishSession(id, "invalidate", { domains: ["queue"] });
      },
      dispatchHistoryChanged: (id) =>
        this.#publishSession(id, "invalidate", { domains: ["history"] }),
      workerQueueChanged: (id) =>
        this.#publishSession(id, "invalidate", { domains: ["queue", "receipts"] }),
      projectAgentPlatform: this.#providerPolicy?.projectAgentPlatform,
      antigravityAcpEnabled: antigravityAcpEnabled(this.environment),
      acpWorkerRuntimeBootId: () => this.#webRead?.runtimeBootId,
      providerEnabled: (agent) => this.#providerPolicy?.isEnabled(agent) ?? true,
      workerProvider: (agent) => this.#providerPolicy!.captureEffect(agent),
      assignmentProjectKey: assignmentProjectLookup(
        store,
        dataDir,
        this.environment,
        (sessionId) => this.#claudeManaged?.catalog(sessionId, false)[0]?.indexedSessionId,
      ),
      hostResources: () => {
        const running =
          this.#webRead?.sessionProviders.runningSessionIds() ??
          new Set([
            ...(this.#claudeSessionProvider?.runningSessionIds() ?? []),
            ...this.#dshSessionProvider.runningSessionIds(),
          ]);
        return readHostResourceSummary(running.size);
      },
      activeWorkerSummary,
      session,
      live,
      workspacePath: (workspaceId) => store.workspacePath(workspaceId),
      watchNetwork: watchMacHostRouteRecovery,
      workerReads: {
        antigravity: (id, workspaceId, limit) =>
          (
            this.#webRead?.antigravitySessionProvider() as AntigravitySessionProvider | undefined
          )?.workerReadSnapshot(id, workspaceId, limit),
      },
      workerRecovery: {
        antigravity: (...args) =>
          this.#withWebRead((owner) =>
            owner.antigravitySessionProvider().recheckAssignedWorker(...args),
          ),
      },
      sessionSettings: async (value) => (await this.#requestTypedSession(value, "worker")).result,
      sessionSettingsSummary: (id, source) =>
        this.#withWebRead((owner) =>
          owner.workerSettingsObservation(id, session(id)?.agent, source),
        ),
      autoAdoptTerminalLead: (sessionId, canAdopt) =>
        this.#claudeSessionProvider?.autoAdoptTerminalLead(sessionId, canAdopt) ??
        Promise.resolve(false),
      deferCodexSend: (...args) =>
        this.#withWebRead((owner) =>
          enterDelegatedWorker(args[3]?.beforeWorkerDispatch, () =>
            (owner.codexSessionProvider() as CodexSessionProvider).deferCodexSend(...args),
          ),
        ),
      cancelDeferredCodexSend: (...args) =>
        this.#withWebRead((owner) => owner.codexSessionProvider().cancelDeferredCodexSend(...args)),
      refreshWorkerUsageLimit: (id, scope) =>
        this.#withWebRead((owner) => owner.refreshWorkerUsageLimit(id, session(id)?.agent, scope)),
      coldLeadQuotaAvailable: (id) =>
        !!this.#webRead?.sessionProviders.get(session(id)?.agent)?.refreshWorkerUsageLimit,
      workerTurnCurrent: (id, requestId) =>
        this.#webRead?.antigravitySessionProvider().workerTurnCurrent(id, requestId) === true,
      observe: async (sessionId) => {
        const bridge = dsh(sessionId);
        if (bridge) return bridge.live(sessionId, false);
        const indexed = store.sessions.get(sessionId);
        const agent = indexed?.agent ?? session(sessionId)?.agent;
        if (agent === "codex")
          return this.#withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).workerLive(sessionId, false),
          );
        if (agent === "devin")
          return indexed?.availability !== "readable"
            ? { status: "unavailable", reason: "session-unavailable" }
            : this.#withWebRead((owner) =>
                owner.devinSessionProvider().observeWorkerUsage(sessionId, startedAt),
              );
        if (agent === "antigravity")
          return this.#withWebRead((owner) =>
            (owner.antigravitySessionProvider() as AntigravitySessionProvider).workerLive(
              sessionId,
            ),
          );
        if (agent === "claude-code")
          return this.#claudeSessionProvider!.observeWorker(sessionId, () =>
            claudeLimit(sessionId),
          );
        return (await this.#withWebRead((owner) =>
          owner.request({ operation: "live", sessionId }),
        )) as Record<string, unknown>;
      },
      queuedReportTiming: (id, pending) =>
        this.#claudeBridge?.queuedReportTiming(id, pending) ?? [],
      urgentTodo: (notice) => this.notify(PROJECT_AGENT_URGENT_TODO, notice),
      managedLeadNeedsUser: (sessionId) => {
        if (!this.#claudeManaged?.managedWorkspace(sessionId)) return false;
        const state = claudeHostState.peek(sessionId);
        const limit = usageLimitView(state?.usageLimit, claudeBootId);
        return (
          (limit !== null && limit.continueAt === null && limit.manual !== null) ||
          (state !== null && claudeScheduleNeedsUser(state))
        );
      },
      control: (value, intent, interaction, beforeDispatch, codexFollowerSelection) => {
        if (typeof value.sessionId !== "string") throw new Error("session-unavailable");
        const sessionId = value.sessionId;
        // oxfmt-ignore
        const enter = <T>(invoke: () => T) => intent === "person-stop" ? invoke() : enterDelegatedWorker(beforeDispatch, invoke);
        if (intent && intent !== "person-stop")
          return this.#withWebRead((owner) => {
            const provider = owner.codexSessionProvider();
            const isCodex = () => session(sessionId)?.agent === "codex";
            const action = codexWorkerControlAction(intent, value.operation, isCodex);
            return enter(() => provider[action](value, beforeDispatch));
          });
        const dispatch = function dispatchWorkerControl(this: TypeScriptBackend) {
          if (dsh(sessionId)) {
            const request = { ...value, sessionId };
            return enter(() =>
              this.#dshSessionProvider.orchestrationRequest(request, !intent, beforeDispatch),
            );
          }
          // oxfmt-ignore
          if (session(sessionId)?.agent === "claude-code") return intent
            ? this.#claudeSessionProvider!.native(claudeWorkerControlInput(value))
            : enter(() => this.#claudeSessionProvider!.nativeWorker(claudeWorkerControlInput(value), beforeDispatch));
          // oxfmt-ignore
          return enter(() => this.#withWebRead((owner) => owner.managedControl(value, false, intent ? undefined : delegatedWorkerControlOptions(beforeDispatch, codexFollowerSelection))));
        };
        const source = { kind: "project-agent" as const };
        return this.#auditApprovalDecision(value, { source }, dispatch.bind(this), interaction);
      },
      workerReceipt: (receipt, deviceId) =>
        this.#webRead?.codexSessionProvider().receipt(receipt, deviceId),
      reconcileWorkerRestart: async (lease) => {
        const settled = await (lease.executionMode === "claude-managed"
          ? this.#claudeManaged!.reconcileWorkerRestart(lease)
          : this.#withWebRead((owner) => owner.reconcileWorkerRestart(lease)));
        if (settled)
          this.#publishSession(lease.sessionId, "invalidate", {
            domains: ["receipts", "ownership"],
          });
        return settled;
      },
      restart: async (request, verify, source, grant) => {
        const target = session(request.sessionId);
        if (!target || target.workspaceId !== request.workspaceId)
          return {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "workspace-not-allowed",
          };
        const claude = target.agent === "claude-code" ? this.#claudeSessionProvider : undefined;
        return claude
          ? enterDelegatedWorker(source, () => claude.restartWorker(request, verify, source))
          : this.#withWebRead((owner) =>
              enterDelegatedWorker(source, () =>
                owner.sessionProviders.restartWorker(target.agent, request, verify, source, grant),
              ),
            );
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
          const events = await this.#withWebRead((owner) =>
            owner.antigravityWorkerEvents(sessionId, limit),
          );
          if (events) return events;
        }
        const request = { operation: "events", sessionId, limit };
        const page = (await (session(sessionId)?.agent === "claude-code"
          ? this.#claudeManaged?.hasManagedSession(sessionId)
            ? this.#claudeManaged.request(request)
            : this.#readIndexedClaudeEvents(request, sessionId)
          : this.#withWebRead((owner) => owner.request({ ...request, retainCursor: false })))) as {
          events?: unknown;
        };
        return Array.isArray(page?.events) ? (page.events as Array<Record<string, unknown>>) : [];
      },
      projectAgentRole: projectAgentRoleAdapters({
        session,
        claude: this.#claudeManaged,
        bridge: () => this.#claudeBridge,
        dsh: this.#dshBridge,
        web: (read) => this.#withWebRead(read),
        antigravityEnabled: antigravityAcpEnabled(this.environment),
      }),
      continuationResult: async (id) => this.#readStates?.workerContinuationResult(id),
      workerEvidenceEvents: async (id, limit) =>
        (await (dsh(id)?.workerEvidenceEvents(id, limit) ??
          this.#readStates?.workerEvidenceEvents(id, limit))) ?? [],
      personSend: async (request) =>
        this.#requestWebSession(request, { restrictCodexNativePolicy: true }),
      endedTurns: workerEndedTurns({
        dsh,
        isClaude: (id) => session(id)?.agent === "claude-code",
        isDevin: (id) => session(id)?.agent === "devin",
        isAntigravity: (id) => session(id)?.agent === "antigravity",
        claude: this.#claudeManaged,
        web: (read) => this.#withWebRead(read),
      }),
      workspaces: () =>
        (store.listWorkspaces() as Array<{ id: string; name?: string; path: string }>).map(
          (workspace) => ({ id: workspace.id, name: workspace.name ?? workspace.path }),
        ),
    };
  }
  #routeSession(method: SessionMethod, params: Record<string, unknown>) {
    const host = readHostSessionRequest(method, params);
    const hostOperation = host?.request.operation;
    requireHostSessionMethod(method, host?.request ?? params, host?.scope);
    if (host?.request.operation === "observe-worker" && !host.target && !host.scope)
      return observeOpenedWorker(
        host.request,
        this.#orchestration?.registry,
        this.#claudeSessionProvider,
      );
    const invoke = () =>
      withCodexWorkspaceResume(host?.workspaceResume, () => {
        if (host && (hostOperation === "events" || hostOperation === "desktop-events"))
          return readSessionHistory(() => this.#requestHostSession(host));
        return withSessionDeleteAdmission(
          this.#orchestration?.registry,
          host?.request ?? params,
          host?.standaloneDelete === true,
          () => (host ? this.#requestHostSession(host) : this.#requestTypedSession(params)),
        );
      });
    const dispatch = (check?: ScopeDispatchCheck) => {
      const run = withScopeDispatch(invoke, check);
      const result = this.#auditApprovalDecision(host?.request ?? params, host?.approvalAudit, run);
      return (
        this.#sentAttachments?.response(host?.request, result) ??
        afterCatalogMutation(hostOperation ?? params.operation, result, !!host, () =>
          this.#catalogChanged("session-publish", false),
        )
      );
    };
    if (!host?.scope) return dispatch();
    const store = this.#store!;
    const registration = (id: string) =>
      this.#store === store ? store.workspaces.scopeRegistration(id) : undefined;
    return runScopedSession(
      {
        stamp: () => this.#scope.stamp(),
        registration,
        watch: ({ workspaceId, session, nativeId }) =>
          watchScopeTarget(
            this.#scope,
            store,
            this.#dataDir!,
            () => registration(workspaceId) || undefined,
            session,
            nativeId,
            (id) => this.#claudeManaged?.savedScope(id),
          ),
        session: (id, captureNative) =>
          this.#withWebRead(async (owner) =>
            checkedCatalogScope(
              await owner.catalogScope(id, this.#claudeManaged!, captureNative, true),
              store.sessions.get(id),
              this.#claudeManaged!.savedScope(id),
              this.#dshBridge?.boundScope(id),
              owner.devinSessionProvider().boundScope(id),
            ),
          ),
        subscribe: (id, cursor, scope) => this.#sessionStream!.subscribe(id, cursor, scope),
        catalog: (claim) =>
          requestScopedCatalog(
            host.request,
            claim,
            () => this.#scope.registry(store.workspaces, this.#dataDir!, { unambiguous: true }),
            (params, selection) => this.#readCatalog(params, selection),
            (rows, readerScope, source) => this.#readStates!.project(rows, readerScope, source),
            this.#catalogRead.activityRevision,
          ),
      },
      { ...host, scope: host.scope },
      dispatch,
    );
  }
  #requestHostSession({ target, request, ...options }: HostSessionRequest) {
    const { restrictCodexNativePolicy, approvalAudit, terminalDisplay } = options;
    if (target === "claude-code" && options.claudeSendPhase && request.operation === "send")
      return this.#claudeSessionProvider!.hostSend(request, options.claudeSendPhase);
    if (isDesktopWorkspaceResumePreview({ target, request, ...options }))
      return this.#withWebRead((owner) => owner.prepareCodexWorkspaceResume(request));
    const params =
      terminalDisplay && request.operation === "live" ? { ...request, terminalDisplay } : request;
    const attachment = readSentAttachment(this.#sentAttachments, params);
    if (attachment) return attachment;
    if (!target && params.operation === "approval-audit-list") {
      const input = parameters(approvalAuditListSchema, params);
      return this.#approvalAudit!.list({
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
    if (!target && params.operation === "notification-lead-report-wait") {
      const input = parameters(
        z.strictObject({
          operation: z.literal("notification-lead-report-wait"),
          sessionId: z.string().min(1).max(256),
          workspaceIds: z.array(z.string().min(1).max(256)).optional(),
        }),
        params,
      );
      return this.#orchestration?.notificationReportWait(input.sessionId, input.workspaceIds);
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
      if (!this.#orchestration) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
      return this.#orchestration.workerNotificationStatus(input.sessionIds, input.kind);
    }
    if (!target && params.operation === "user-todo")
      return requestUserTodo(this.#orchestration?.userTodos, params);
    if (target === "claude-code") return this.#requestClaudeManaged(params);
    if (target === "codex") return this.#requestCodexSession(params, restrictCodexNativePolicy);
    if (params.operation === "provider-validate-control") {
      const call = hostControlValidationSchema.parse(params.call);
      const agent =
        this.#store!.sessions.get(call.sessionId)?.agent ??
        (this.#claudeManaged?.hasManagedSession(call.sessionId) ? "claude-code" : "codex");
      return this.#withWebRead((owner) =>
        runProviderValidation(call, agent, owner.sessionProviders.typed(agent)?.validateControl),
      );
    }
    if (
      typeof params.sessionId === "string" &&
      typeof params.operation === "string" &&
      this.#store!.sessions.get(params.sessionId)?.agent === "deepseek-harness"
    ) {
      const handled = this.#dshSessionProvider.legacy(params.operation, params);
      if (handled !== undefined) return handled;
    }
    return this.#requestWebSession(params, options);
  }

  #approvalAuditTarget(sessionId: string): ApprovalAuditTarget | undefined {
    const store = this.#store;
    if (!store) return;
    const indexed = store.sessions.get(sessionId);
    let agent = managedAgentOf(indexed?.agent);
    let workspaceId = indexed?.workspace_id ?? null;
    if (!indexed) {
      workspaceId =
        this.#claudeManaged?.managedWorkspace(sessionId) ??
        this.#claudeBridge?.workspaceOf(sessionId) ??
        null;
      if (workspaceId) agent = "claude-code";
      if (!agent && this.#dshBridge?.handles(sessionId)) {
        const live = this.#dshBridge.live(sessionId, false);
        agent = "deepseek-harness";
        workspaceId = typeof live.workspaceId === "string" ? live.workspaceId : null;
      }
      if (!agent && this.#webRead) {
        workspaceId = this.#webRead.managedWorkspace(sessionId);
        if (workspaceId || this.#webRead.codexLeadCapable(sessionId)) agent = "codex";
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

  #auditApprovalDecision<T>(
    params: Record<string, unknown>,
    metadata: SessionApprovalAuditContext | undefined,
    run: () => T,
    interaction?: Record<string, unknown>,
  ): T | Promise<Awaited<T>> {
    const audit = this.#approvalAudit;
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
    const bridge = this.#dshBridge;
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
        this.#approvalAudit!,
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

  #settleApprovalAuditReceipt(receipt: unknown, deviceId: unknown): void {
    const update = approvalAuditReceipt(receipt);
    const audit = this.#approvalAudit;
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

  async #requestTypedSession(params: Record<string, unknown>, source?: "worker") {
    const { agent: requestedAgent, request } = readSessionRequest(params);
    const agent =
      request.operation === "create"
        ? requestedAgent === undefined
          ? "codex"
          : requestedAgent
        : (this.#store!.sessions.get(request.sessionId)?.agent ??
          (this.#claudeManaged?.hasManagedSession(request.sessionId) ? "claude-code" : "codex"));
    const response =
      agent === "deepseek-harness"
        ? await this.#dshSessionProvider.request(request)
        : agent === "claude-code"
          ? await this.#claudeSessionProvider!.request(request, source)
          : await this.#withWebRead((owner) => {
              const provider = owner.sessionProviders.typed(
                agent,
                request.operation === "create" || request.operation === "settings-prepare"
                  ? undefined
                  : async (value) => this.#requestWebSession(legacySessionFields(value)),
              );
              if (!provider) throw new Error("unsupported-session-provider");
              return source && request.operation === "settings-state"
                ? provider.request(request, source)
                : provider.request(request);
            });
    return restrictSessionCommands(request, response);
  }

  #requestCodexSession(params: Record<string, unknown>, restrictCodexNativePolicy = false) {
    if (typeof params.sessionId === "string") {
      const agent = this.#store!.sessions.get(params.sessionId)?.agent;
      if (agent && agent !== "codex") throw new Error("unsupported-session-provider");
    }
    if (params.operation === "options") return this.#withWebRead((owner) => owner.managedOptions());
    if (params.operation === "reconcile")
      return this.#withWebRead((owner) =>
        owner.managedReconcile(params, restrictCodexNativePolicy),
      );
    if (params.operation === "resume")
      return this.#withWebRead((owner) => owner.managedResume(params, restrictCodexNativePolicy));
    if (params.operation === "queue-list")
      return this.#withWebRead((owner) => owner.managedQueueList(params));
    if (params.operation === "unarchive")
      return this.#withWebRead((owner) => owner.managedUnarchive(params));
    if (params.operation === "delete")
      return this.#deleted(
        params,
        this.#withWebRead((owner) => owner.managedDelete(params)),
      );
    if (params.operation === "settings-state")
      return this.#withWebRead((owner) => owner.managedSettingsState(params));
    if (["capabilities", "inspect"].includes(String(params.operation)))
      return this.#withWebRead((owner) => roleQuery(owner, params, this.#roleSource));
    if (params.operation === "create")
      return this.#withWebRead((owner) => owner.sessionProviderCreate("codex", params));
    if (params.operation === "release")
      return this.#withWebRead((owner) => owner.managedLifecycle(params));
    if (
      [
        "send",
        "stop",
        "approve",
        "answer",
        "steer",
        "queue-add",
        "queue-update",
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
      return this.#codexControl(params, restrictCodexNativePolicy);
    throw new RpcFault(REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode, "Method not found");
  }

  #requestWebSession(params: Record<string, unknown>, host?: Omit<HostSessionRequest, "request">) {
    const { restrictCodexNativePolicy: restrictPolicy, scope, ...catalog } = host ?? {};
    if (params.operation === "session-pin") {
      const input = parseSessionPinRequest(params);
      return this.#setSessionPin(input.sessionId, input.workspaceId, input.pinned);
    }
    if (params.operation === "active-workers")
      return OrchestrationService.activeWorkerSnapshotRequest(this.#orchestration);
    if (isScopedSessionRead(params.operation))
      return this.#withWebRead((owner) => owner.scopedSessionRead(params, this.#claudeManaged!));
    if (params.operation === "read-state" || params.operation === "read-state-update")
      return readStateRequest(this.#readStates, params);
    const {
      readerScope,
      assignmentScopeCheck,
      caller,
      params: unscoped,
    } = catalogRequestParams(params);
    params = unscoped;
    if (params.operation === "diff") return webDiff(params, this.#store!, this.#git!);
    if (params.operation === "session-image")
      return typeof params.sessionId === "string" &&
        this.#claudeManaged!.hasManagedSession(params.sessionId)
        ? this.#claudeManaged!.request(params)
        : this.#withWebRead((owner) => owner.request(params));
    if (params.operation === "session-directory")
      return typeof params.sessionId === "string" &&
        this.#claudeManaged!.hasManagedSession(params.sessionId)
        ? { cwd: null }
        : this.#withWebRead((owner) => owner.request(params));
    if (params.operation === "provider-options") {
      const { agent, operation: _operation, ...scope } = params;
      return this.#withWebRead((owner) => owner.sessionProviderOptions(agent, scope));
    }
    if (params.operation === "provider-workspace-resources") {
      const { agent, operation: _operation, ...scope } = params;
      return this.#withWebRead((owner) => owner.sessionProviderWorkspaceResources(agent, scope));
    }
    if (params.operation === "provider-create") {
      const { agent, operation: _operation, ...fields } = params;
      return this.#withWebRead((owner) => owner.sessionProviderCreate(agent, fields));
    }
    if (params.operation === "dsh-create" || params.operation === "dsh-options")
      return this.#dshSessionProvider.legacy(params.operation, params);
    // A Devin session has no ID until its first turn has run; the web reader starts it.
    if (params.operation === "devin-create")
      return this.#withWebRead((owner) => owner.devinCreate(params));
    // Devin CLI's own login or workspace trust, run in a terminal for the person to finish.
    if (params.operation === "devin-terminal") {
      const action = params.action === "login" || params.action === "trust" ? params.action : null;
      if (!action) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
      const environment = devinChildEnvironment({ ...process.env, ...this.environment });
      const executable = devinExecutable(environment);
      if (!executable) throw new Error(REMOTE_ERROR_CODES.devinCliUnavailable);
      const cwd =
        action === "trust"
          ? this.#store!.workspacePath(z.string().min(1).max(256).parse(params.workspaceId))
          : (environment.HOME ?? environment.USERPROFILE ?? os.homedir());
      return launchDevinTerminal(action, executable, cwd, this.#handoffWork.commands, environment);
    }
    if (params.operation === "devin-options")
      return this.#withWebRead((owner) => owner.devinOptions());
    // Resolve the provider from persisted identity, never from a browser-supplied agent.
    // Fresh Claude sessions are not indexed until their first native transcript exists.
    if (typeof params.sessionId === "string" && params.operation !== "catalog") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const claudeSession =
        this.#store!.sessions.get(sessionId)?.agent === "claude-code" ||
        this.#claudeManaged!.hasManagedSession(sessionId);
      if (claudeSession) {
        if (params.operation === "subagents" || params.operation === "subagent-events")
          return this.#claudeManaged!.request(params);
        if (
          params.operation === "events" &&
          this.#store!.sessions.get(sessionId)?.agent === "claude-code" &&
          !this.#claudeManaged!.hasManagedSession(sessionId)
        )
          return this.#readIndexedClaudeEvents(params, sessionId);
        return this.#requestClaudeManaged(params);
      }
    }
    if (isWebSessionViewRead(params.operation))
      return this.#withWebRead((owner) => owner.request(params));
    if (params.operation === "settings-state")
      return this.#withWebRead((owner) => owner.sessionProviderSettingsState(params));
    if (params.operation === "queue-list")
      return this.#withWebRead((owner) => owner.managedQueueList(params));
    if (["capabilities", "inspect"].includes(String(params.operation)))
      return this.#withWebRead((owner) => roleQuery(owner, params, this.#roleSource));
    if (params.operation === "resume")
      return this.#withWebRead((owner) => owner.managedResume(params, restrictPolicy));
    if (params.operation === "unarchive")
      return this.#withWebRead((owner) => owner.managedUnarchive(params));
    if (params.operation === "delete")
      return this.#deleted(
        params,
        this.#withWebRead((owner) => owner.managedDelete(params)),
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
      return this.#codexControl(params, restrictPolicy);
    if (params.operation !== "catalog" || Object.keys(params).length !== 1)
      return this.#withWebRead((owner) => owner.request(params));
    return this.#catalogRead.readProjection(
      () => this.#readCatalog(params),
      { ...(!scope && catalog), assignmentScopeCheck, readerScope, caller },
      (rows, scope) => this.#readStates!.project(rows, scope),
    );
  }

  #readCatalog(params: Record<string, unknown>, selection?: CatalogSelection) {
    return this.#withWebRead(async (owner) => {
      const checkoutDeadline = Date.now() + CATALOG_CHECKOUT_TIMEOUT_MS;
      const catalog = await owner.request(params, checkoutDeadline, selection);
      if (!isCatalogRecord(catalog)) return catalog;
      const claude = this.#claudeManaged!;
      if (!selection) void claude.refreshExternalTurns().catch(() => undefined);
      const claudeStartedAt = startCatalogReadStage();
      const rows = readClaudeCatalog(claude, this.#claudeBridge, selection);
      finishCatalogReadStage("claude-records", claudeStartedAt);
      const merged = await mergeClaudeCatalogRows(
        catalog.sessions,
        rows,
        (records) =>
          owner.annotateCatalogWorktrees(records, checkoutDeadline, selection?.workspaces),
        (row, id) =>
          row.agent === "deepseek-harness" ? projectDshCatalogRow(this.#dshBridge, id, row) : row,
      );
      const scoped = this.#store!.sessions.scopeRows(merged, this.environment);
      const projectionStartedAt = startCatalogReadStage();
      const { sessions: withRoles, ...orchestration } = projectCatalogRoles(
        scoped,
        this.#orchestration,
        selection && new Map(),
      );
      const pinned = this.#sessionPins?.project(withRoles) ?? withRoles;
      const organized = claude.projectLocalTitles(pinned);
      finishCatalogReadStage("projection", projectionStartedAt);
      return { ...catalog, ...orchestration, sessions: organized };
    });
  }

  async #quitWorkSessions(): Promise<{ sessionId: string; title: string; agent: string }[]> {
    const catalog = await this.#request(RUNTIME_METHODS.sessionRequest, {
      host: { request: { operation: "catalog", catalogCaller: "task-summary" } },
    });
    return quitWorkSessions(catalog);
  }

  async #setSessionPin(sessionId: string, workspaceId: string | undefined, pinned: boolean) {
    const pins = this.#sessionPins;
    if (!pins) throw new Error("session-pin-unavailable");
    const row = workspaceId
      ? await this.#catalogPinRow(sessionId, workspaceId)
      : await this.#withWebRead(() => {
          // Only trusted desktop requests can omit the workspace scope. These virtual
          // collections aren't visible or addressable by a paired caller.
          const indexed = this.#store?.sessions.get(sessionId);
          const enabled = this.#dataDir
            ? readPreferences(this.#dataDir).session_index_enabled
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
    if (this.#sessionPins !== pins) throw new Error("session-pin-unavailable");
    if (!row) throw new Error("session-not-found");
    const confirmed = await pins.set(row, pinned);
    if (this.#sessionPins !== pins) throw new Error("session-pin-unavailable");
    this.#catalogChanged("session-publish", false);
    return { pinned: confirmed };
  }

  async #catalogPinRow(sessionId: string, workspaceId: string) {
    const catalog = (await this.#requestWebSession({
      operation: "catalog",
      catalogCaller: "pin",
    })) as {
      sessions?: unknown[];
    };
    return catalog.sessions
      ?.filter(isSessionPinRow)
      .find((session) => session.id === sessionId && session.workspace_id === workspaceId);
  }

  async #withWebRead<T>(operation: (owner: WebReadRequests) => T): Promise<Awaited<T>> {
    if (!this.#webRead) {
      const store = this.#store,
        sessions = this.#sessions,
        dataDir = this.#dataDir;
      if (!store || !sessions || !dataDir)
        throw new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          "TypeScript backend has not been initialized",
        );
      const { assembleRuntimeProviders } = await import("./sessions/runtime-providers");
      currentTask()?.checkpoint();
      if (this.#stopping) throw new BackendTaskError("backend-closing");
      // Initialization or shutdown can run during import. Attach only to the same open store.
      if (this.#store !== store)
        throw new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          "Backend initialization changed while loading web services",
        );
      const checkoutWork = this.#catalogCheckoutWork;
      this.#webRead ??= assembleRuntimeProviders(
        [
          store,
          sessions,
          dataDir,
          () => this.#sessionIndex?.generation() ?? -1n,
          { ...process.env, ...this.environment },
          (sessionId, type, payload, live, item) =>
            this.#publishSession(sessionId, type, payload, live, item),
          (sessionId) => this.#sessionStream?.hasSubscribers(sessionId) ?? false,
          this.#sessionIndex,
          (activity) => this.#catalogChanged("session-publish", false, activity === "activity"),
          this.#claudeSessionProvider,
          this.#dshSessionProvider,
          this.#workerObserver.controlled,
          async (request) => this.#requestWebSession(request),
          {
            userDelegationPaused: (id) => this.#orchestration?.userDelegationPaused(id) === true,
            leadPauseReason: (id) => this.#orchestration?.leadPauseReason(id),
            serialLeadReports: () => this.#orchestration?.serialLeadReports,
            checkDeferredCodexSend: (owner) =>
              this.#orchestration?.checkDeferredCodexSend(owner) ?? "revoked",
            deferredCodexSendResult: (owner, requestId, result) =>
              this.#orchestration?.deferredCodexSendResult(owner, requestId, result),
          },
          checkoutWork && ((input, deadlineAt) => checkoutWork.read(input, deadlineAt)),
          this.#providerPolicy,
          async (id) => this.#orchestration?.sessionGone(id),
        ],
        {
          lanes: {
            watchNativeTurn: this.#workerObserver.watchNativeTurn,
            taskStarted: this.#workerObserver.taskStarted,
            turnEnded: this.#workerObserver.turnEnded,
            waiting: this.#workerObserver.waiting,
            ownTurn: (sessionId, turnId) => void this.#leadOwnTurn(sessionId, turnId),
            limitEnded: (sessionId) => this.#orchestration?.limitEnded(sessionId),
          },
          results: (target, result, timing) =>
            this.#readStates?.recordTerminal(target, result, timing),
          leadEndpoint: (sessionId) =>
            this.#orchestration?.leadEndpoint(sessionId) ?? Promise.resolve(null),
        },
      );
    }
    return await operation(this.#webRead);
  }

  #requestClaudeManaged(params: Record<string, unknown>) {
    return this.#claudeSessionProvider!.legacy(params) ?? this.#requestClaudeHost(params);
  }

  /** Compatibility operations the desktop historically carries on claude.managed. */
  async #requestClaudeHost(params: Record<string, unknown>) {
    try {
      const operation = String(params.operation);
      if (operation === "schedule-list") {
        let skipped = false;
        const serial = this.#withWebRead(async (owner) => [
          ...(await owner.serialScheduleList(() => (skipped = true))),
          ...(await (owner.codexSessionProvider() as CodexSessionProvider).ownerWaitScheduleList()),
        ]);
        if (params.serialOnly === true) return { sessions: await serial, skipped };
        const [claude, queued] = await Promise.all([
          this.#claudeManaged!.request(params) as Promise<{ sessions?: unknown[] }>,
          serial.catch(() => null),
        ]);
        return {
          ...claude,
          sessions: [...(claude.sessions ?? []), ...(queued ?? [])],
          ...(queued === null ? { serialQueueUnavailable: true } : skipped ? { skipped } : {}),
        };
      }
      if (operation.startsWith("schedule-") && typeof params.sessionId === "string") {
        if (params.agent === "codex")
          return this.#withWebRead((owner) =>
            (owner.codexSessionProvider() as CodexSessionProvider).ownerWaitSchedule(params),
          );
        const agent = this.#store?.sessions.get(params.sessionId)?.agent;
        if (
          agent === "devin" ||
          agent === "antigravity" ||
          this.#dshBridge?.handles(params.sessionId)
        )
          return this.#withWebRead((owner) => owner.serialSchedule(params));
      }
      if (params.operation === "schedule-invalidate") {
        const deviceId = typeof params.deviceId === "string" ? params.deviceId : undefined;
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        // Old schedulers sent this for any dispatch failure. Neither synthetic local
        // identity is paired, so a Web host cannot change its device authorization.
        if (deviceId === PROJECT_AGENT_LOCAL_OWNER || deviceId === "desktop-local")
          return { ok: true };
        const authorizationSource =
          params.authorizationSource === undefined
            ? "legacy-device-invalidation"
            : parseDelegationAuthorizationSource(params.authorizationSource);
        if (!authorizationSource) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
        // Recheck an in-flight Claude settings commit before awaiting other providers.
        this.#claudeManaged?.invalidateSchedulePermits(sessionId, deviceId);
        this.#claudeBridge?.invalidate(deviceId, sessionId);
        this.#dshBridge?.invalidate(deviceId, sessionId);
        // Quitting changes no device's access. Keep the paired lead's authorization.
        if (deviceId && params.quitting !== true) {
          this.#orchestration?.invalidateDevice(deviceId, authorizationSource);
          // Nor does AgentKib continue a Codex session in its name after a usage limit.
          await this.#withWebRead(async (owner) =>
            owner.invalidateUsageLimitDevice(deviceId),
          ).catch(() => undefined);
        }
        if (deviceId)
          await this.#withWebRead((owner) => {
            if (params.quitting === true)
              (owner.codexSessionProvider() as CodexSessionProvider).suspendOwnerWaitDevice(
                deviceId,
              );
            return owner.invalidateSerialSchedule(deviceId, params.quitting === true);
          }).catch(() => undefined);
      }
      if (typeof params.operation === "string" && params.operation.startsWith("lead-"))
        return await this.#requestLead(params).catch((error) => {
          throw projectAgentRpcRefusal(error, String(params.operation));
        });
      if (params.operation === "dsh-bridge-status") {
        if (!this.#dshBridge) throw new Error("dsh-bridge-unavailable");
        return this.#dshBridge.management(params);
      }
      // Whether sessions continue after a usage limit resets, for this computer (on by default).
      if (params.operation === "usage-limit-auto-continue") {
        if (!this.#dataDir) throw new Error("claude-managed-unavailable");
        if (typeof params.enabled === "boolean")
          writePreference(this.#dataDir, "usage_limit_auto_continue", params.enabled);
        return { autoContinue: usageLimitAutoContinue(this.#dataDir) };
      }
      // Whether managed Claude sessions keep background tasks, for this computer.
      if (params.operation === "background-tasks") {
        if (!this.#claudeManaged || !this.#dataDir) throw new Error("claude-managed-unavailable");
        if (typeof params.enabled === "boolean")
          writePreference(this.#dataDir, "claude_background_tasks", params.enabled);
        return { backgroundTasks: await this.#claudeManaged.backgroundTasksStatus() };
      }
      if (
        [
          "bridge-status",
          "bridge-challenge",
          "bridge-disconnect",
          "bridge-auto-connect",
          "bridge-plugin-retry",
          "bridge-plugin-reload",
          "bridge-plugin-status",
          "bridge-plugin-auto-update",
        ].includes(operation)
      )
        return this.#claudeBridge!.management(params);
      return this.#claudeSessionProvider!.native(params);
    } catch (error) {
      if (error instanceof ClaudeHostControlPreflightError) return error.result;
      throw error;
    }
  }

  async #readIndexedClaudeEvents(params: Record<string, unknown>, sessionId: string) {
    const store = this.#store;
    const index = this.#sessionIndex;
    const claude = this.#claudeManaged;
    const before = store?.sessions.get(sessionId);
    if (!store || !index || !claude || before?.agent !== "claude-code" || !index.enabled())
      throw new Error("session-unavailable");
    const generation = index.generation();
    const result = await claude.request(params);
    const after = store.sessions.get(sessionId);
    // Catalog activity can advance while reading the verified transcript.
    if (
      this.#store !== store ||
      this.#sessionIndex !== index ||
      index.generation() !== generation ||
      !index.enabled() ||
      after?.agent !== "claude-code" ||
      after.sidechain ||
      after.workspace_id !== before.workspace_id ||
      after.created_at !== before.created_at
    )
      throw new Error("session-unavailable");
    return requireHistoryDelivery(result);
  }
  #setChoice(params: Record<string, unknown>, key: string, values: readonly string[]): unknown {
    if (typeof params.preference !== "string" || !values.includes(params.preference))
      invalid(`Invalid ${key}`);
    writePreference(this.#dataDir!, key, params.preference);
    return this.#preferences();
  }
  #usesStreamSubagents(live: Record<string, unknown>): boolean {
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
    if (live.executionMode === DEVIN_EXECUTION_MODE) return { ...live, activityBinding: undefined };
    if (live.executionMode !== DSH_EXECUTION_MODE) return undefined;
    const activityBinding = this.#dshBridge?.activitySubagentScope(sessionId);
    return activityBinding ? { ...live, activityBinding } : undefined;
  }
  async #readStreamSubagents(sessionId: string, live: Record<string, unknown>) {
    const scope = this.#activityScope(sessionId, live);
    const readLegacy = async () =>
      this.#request(RUNTIME_METHODS.sessionRequest, {
        host: { request: { operation: "subagents", sessionId } },
      });
    let devinRead: Promise<SubagentCatalog | undefined> | undefined;
    const readDevin = async () =>
      (devinRead ??= this.#sessions?.activitySubagentsForDevin(sessionId));
    // Share the Devin chain read. The legacy stream cache still applies its original agent filter.
    const legacy = this.#childSnapshots.read(
      sessionId,
      live,
      live.executionMode === DEVIN_EXECUTION_MODE ? readDevin : readLegacy,
    );
    const activities = scope
      ? this.#activitySnapshots.read(sessionId, scope, async () =>
          scope.activityBinding
            ? this.#dshBridge?.activitySubagents(sessionId, scope.activityBinding)
            : readDevin(),
        )
      : undefined;
    const [subagents] = await Promise.all([legacy, activities]);
    return subagents;
  }
  #currentActivitySubagents(sessionId: string, live: Record<string, unknown>) {
    if (this.#usesStreamSubagents(live)) return this.#childSnapshots.current(sessionId, live);
    const scope = this.#activityScope(sessionId, live);
    return scope ? this.#activitySnapshots.current(sessionId, scope) : undefined;
  }
  #publishSession(
    sessionId: string,
    type: SessionStreamEvent["type"],
    payload: Record<string, unknown>,
    live?: Record<string, unknown>,
    textItem?: Record<string, unknown>,
    catalogFromBridge = false,
    observationOnly = false,
  ) {
    if (observationOnly && type === "state") {
      this.#sessionStream?.publish(sessionId, type, payload, live, undefined, true);
      return;
    }
    if (schedulesMayBeReady(type, payload, live)) this.notify(SCHEDULE_CHANGED, {});
    const contentInvalidated = invalidatesContent(type, payload.domains);
    if (contentInvalidated) {
      this.#childSnapshots.invalidate(sessionId || undefined);
      this.#activitySnapshots.invalidate(sessionId || undefined);
      this.#snapshotHistory?.invalidate(sessionId || undefined);
      // Claude's completion already invalidates the catalog via read-state recording.
      const { domains } = payload;
      if (!catalogFromBridge && Array.isArray(domains) && domains.includes("catalog"))
        this.#catalogChanged("session-publish");
    } else if (type !== "invalidate") {
      const state = live ?? payload;
      this.#childSnapshots.publish(sessionId, state);
      // CLI notifications can have partial child lists. Keep the children
      // already known in this binding when projecting a replacement activities array.
      const withActivities = withSessionActivities(
        state,
        this.#currentActivitySubagents(sessionId, state),
        type === "state" &&
          (this.#usesStreamSubagents(state) ||
            state.executionMode === DSH_EXECUTION_MODE ||
            state.executionMode === DEVIN_EXECUTION_MODE),
      );
      if (payload === state) payload = withActivities;
      if (live) live = withActivities;
    }
    if (type === "item-upsert" || type === "snapshot")
      payload = this.#sentAttachments?.projectConversation(sessionId, payload) ?? payload;
    if (!catalogFromBridge && live && (type === "state" || type === "snapshot"))
      this.#noticeStates.update(sessionId, live);
    this.#sessionStream?.publish(sessionId, type, payload, live, textItem);
    if (!catalogFromBridge && sessionId && (type === "state" || (type === "snapshot" && live)))
      this.#sessionStream?.catalogContinuation(sessionId, live ?? payload);
    if (contentInvalidated || endedSessionState(type, live ?? payload, observationOnly))
      this.#historySearch?.refresh(sessionId);
  }
  #preferences() {
    return runtimePreferences(this.#dataDir!, this.environment);
  }
}
