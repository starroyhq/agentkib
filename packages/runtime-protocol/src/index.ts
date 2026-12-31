// Shared runtime protocol source of truth; the Electron compatibility entry is generated.
import {
  CONVERSATION_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REMOTE_CONVERSATION_EVENTS,
} from "./generated/remote-contract";

export * from "./generated/remote-contract";
export * from "./desktop-appearance";
export * from "./remote-error";
export * from "./protected-read-refusal";
export * from "./agents";
export * from "./session-providers";
export * from "./model-availability";
export * from "./provider-policy";
export * from "./session-catalog";
export * from "./session-state-negotiation";
export * from "./session-message";
export * from "./send-acknowledgement";
export * from "./antigravity-permission-mode";
export * from "./session-plan-progress";
export * from "./session-interactions";
export * from "./session-notification-interactions";
export * from "./project-agent-notifications";
export * from "./worker-dispatch-receipt";
export * from "./public-content-protection";
export * from "./claude-commands";
export * from "./codex-commands";
export * from "./dsh-commands";
export * from "./claude-models";
export * from "./claude-permissions";
export * from "./conversation-tools";
export * from "./conversation-block-identity";
export * from "./conversation-blocks";
export * from "./subagents";
export * from "./history-search";
export * from "./history-projection";
export * from "./session-history-reasons";
export * from "./read-state";
export * from "./mcp-management";
export * from "./skill-sync";
export * from "./native-memory";
export * from "./quit-work";
export * from "./approval-oversight";
export * from "./notification-activity";
export * from "./notification-actions";
export * from "./notification-policy";
export * from "./scope-registry";
export * from "./peer-payload";
export * from "./claude-update-summary";
export {
  SESSION_COLLECTIONS,
  sessionCollection,
  type SessionCollection,
} from "./session-collections";

export type ConversationEventKind =
  (typeof REMOTE_CONVERSATION_EVENTS)[keyof typeof REMOTE_CONVERSATION_EVENTS]["kind"];
export type ConversationCompactionTrigger =
  (typeof REMOTE_CONVERSATION_EVENTS.compactionBoundary.triggers)[number];

/** Internal runtime handshake, independent of the public access version. */
export const SESSION_SEND_SCOPE_CAPABILITY = "session-send-scope-v1";
export const PROJECT_AGENT_MAX_WORKERS = 32;
export const PROJECT_AGENT_ASSIGN_BATCH_MAX = 10;
export const SESSION_EVENT_NOTIFICATION = "sessions.event" as const;
export const RUNTIME_HTTP_REQUEST_TIMEOUT_MS = 20_000;
export const SCHEDULE_CHANGED = "schedule.changed";
export function schedulesMayBeReady(
  type: string,
  payload: Record<string, unknown>,
  live?: Record<string, unknown>,
): boolean {
  return (
    (type === "state" && (live ?? payload).status === "idle") ||
    (type === "invalidate" && Array.isArray(payload.domains) && payload.domains.includes("queue"))
  );
}
// The desktop bridge and local conversation routes use different IDs for the same owner.
const localQueueDevices = new Set(["agentkib-local-owner", "desktop-local"]);

export function queueEditIsCrossDevice(
  editorDeviceId: string | undefined,
  dispatchDeviceId: string,
): boolean {
  return (
    editorDeviceId !== undefined &&
    editorDeviceId !== dispatchDeviceId &&
    !(localQueueDevices.has(editorDeviceId) && localQueueDevices.has(dispatchDeviceId))
  );
}

export type SendWhileRunning = "queue" | "steer";
export const DEFAULT_SEND_WHILE_RUNNING: SendWhileRunning = "queue";
export const SEND_WHILE_RUNNING_CHANGED = "send-while-running-changed";
export type SendWhileRunningWrite = { preference: SendWhileRunning; ifUnset?: true };
export function isSendWhileRunning(value: unknown): value is SendWhileRunning {
  return value === "queue" || value === "steer";
}
export function isSendWhileRunningWrite(
  value: Record<string, unknown>,
): value is SendWhileRunningWrite {
  return (
    isSendWhileRunning(value.preference) &&
    (value.ifUnset === undefined || value.ifUnset === true) &&
    Object.keys(value).every((key) => key === "preference" || key === "ifUnset")
  );
}

export const RUNTIME_METHODS = {
  sessionsSubscribe: "sessions.subscribe",
  sessionsUnsubscribe: "sessions.unsubscribe",
  handshake: "agentkib.handshake",
  shutdown: "agentkib.shutdown",
  scanWorkspace: "workspace.scan",
  prepareManifest: "workspace.prepareManifest",
  resolveContext: "workspace.resolveContext",
  addWorkspace: "workspace.add",
  refreshWorkspace: "workspace.refresh",
  excludeWorkspace: "workspace.exclude",
  restoreExcludedWorkspace: "workspace.restoreExcluded",
  workspaceDoctorReport: "workspace.doctorReport",
  workspaceGitSummary: "workspace.gitSummary",
  workspaceGitHistory: "workspace.gitHistory",
  gitCommitFiles: "workspace.gitCommitFiles",
  gitDiff: "workspace.gitDiff",
  workspaceSessions: "workspace.sessions",
  cursorBridge: "workspace.cursorBridge",
  workspaceSessionStatus: "workspace.sessionStatus",
  refreshWorkspaceSessions: "workspace.refreshSessions",
  listWorkspaceOpeners: "workspace.openers",
  openWorkspaceWithApp: "workspace.openWith",
  sessionEvents: "session.events",
  sessionDocument: "sessions.readDocument",
  runtimeInfo: "runtime.info",
  scopeRegistry: "scope.registry",
  scopeVersion: "scope.version",
  listWorkspaces: "workspaces.list",
  listAgentInstallations: "agents.listInstallations",
  agentToolsStatus: "agents.toolsStatus",
  agentProviderPolicy: "agents.providerPolicy",
  agentToolExecute: "agents.toolExecute",
  searchCatalogAssets: "catalog.searchAssets",
  listSkillCatalog: "skills.listCatalog",
  discoverSkills: "skills.discover",
  listInstalledSkills: "skills.listInstalled",
  prepareSkillInstall: "skills.prepareInstall",
  applySkillOperation: "skills.applyOperation",
  checkSkillUpdates: "skills.checkUpdates",
  prepareSkillUpdate: "skills.prepareUpdate",
  listSkillVersions: "skills.listVersions",
  prepareSkillVersionChange: "skills.prepareVersionChange",
  discardSkillPreview: "skills.discardPreview",
  rollbackSkill: "skills.rollback",
  uninstallSkill: "skills.uninstall",
  listRemovedSkills: "skills.listRemoved",
  restoreSkill: "skills.restore",
  readSkillFile: "skills.readFile",
  skillInventory: "skills.inventory",
  skillTargets: "skills.targets",
  skillDetail: "skills.getDetail",
  readSkillDetailFile: "skills.readDetailFile",
  prepareSkillImport: "skills.prepareImport",
  prepareSkillImports: "skills.prepareImports",
  applySkillImports: "skills.applyImports",
  readSkillPreviewFile: "skills.readPreviewFile",
  listSkillDeployments: "skills.listDeployments",
  prepareSkillDeployment: "skills.prepareDeployment",
  applySkillDeployment: "skills.applyDeployment",
  skillSyncState: "skills.syncState",
  prepareSkillSync: "skills.prepareSync",
  applySkillSync: "skills.applySync",
  skillSyncPolicy: "skills.syncPolicy",
  saveSkillSyncPolicy: "skills.saveSyncPolicy",
  skillSyncRuns: "skills.syncRuns",
  recoverSkillSync: "skills.recoverSync",
  runDueSkillSync: "skills.runDueSync",
  listGlobalMemories: "memories.listGlobal",
  nativeMemoryList: "memories.nativeList",
  nativeMemoryRead: "memories.nativeRead",
  nativeMemorySearch: "memories.nativeSearch",
  nativeMemoryRefresh: "memories.nativeRefresh",
  nativeMemoryObserve: "memories.nativeObserve",
  listActivity: "activity.list",
  listScanRoots: "discovery.listScanRoots",
  addScanRoot: "discovery.addScanRoot",
  removeScanRoot: "discovery.removeScanRoot",
  refreshDiscovery: "discovery.refresh",
  discoveryReport: "discovery.report",
  listExcludedWorkspaces: "discovery.listExcludedWorkspaces",
  listRemoteGateways: "gateways.list",
  saveRemoteGateway: "gateways.save",
  refreshRemoteGateway: "gateways.refresh",
  removeRemoteGateway: "gateways.remove",
  obsidianIntegration: "obsidian.integration",
  addObsidianVault: "obsidian.addVault",
  linkObsidianWorkspace: "obsidian.linkWorkspace",
  unlinkObsidianWorkspace: "obsidian.unlinkWorkspace",
  openObsidian: "obsidian.open",
  openObsidianWorkspace: "obsidian.openWorkspace",
  setCloseBehavior: "settings.setCloseBehavior",
  setQuitResumePreference: "settings.setQuitResumePreference",
  quitWorkPrepare: "quitWork.prepare",
  quitWorkList: "quitWork.list",
  quitWorkResume: "quitWork.resume",
  setLocale: "settings.setLocale",
  setThemePreference: "settings.setThemePreference",
  sendWhileRunningPreference: "settings.sendWhileRunningPreference",
  setAccentThemePreference: "settings.setAccentThemePreference",
  setSidebarWidthPreference: "settings.setSidebarWidthPreference",
  remoteRequest: "remote.request",
  webRequest: "web.request",
  sessionRequest: "session.request",
  claudeManaged: "claude.managed",
  codexManaged: "codex.managed",
  relayCreateCsr: "relay.createCsr",
  controlReceipt: "control.receipt",
  setAppIconPreference: "settings.setAppIconPreference",
  planChanges: "changes.plan",
  applyChanges: "changes.apply",
  listMemories: "memories.list",
  searchMemories: "memories.search",
  proposeMemory: "memories.propose",
  reviewMemory: "memories.review",
  sessionSourceCapability: "sessions.sourceCapability",
  listNativeImports: "sessions.nativeImports",
  prepareSessionHandoff: "sessions.prepareHandoff",
  sanitizeSessionHandoff: "sessions.sanitizeHandoff",
  planSessionHandoff: "sessions.planHandoff",
  planSessionMcpConnection: "sessions.planMcpConnection",
  continueSessionHandoff: "sessions.continueHandoff",
  launchSessionHandoff: "sessions.launchHandoff",
  clearSessionIndex: "sessions.clearIndex",
  setSessionIndexEnabled: "sessions.setIndexEnabled",
  mcpManagementState: "mcp.managementState",
  saveMcpConfiguration: "mcp.saveConfiguration",
  removeMcpConfiguration: "mcp.removeConfiguration",
  previewMcpImport: "mcp.previewImport",
  applyMcpImport: "mcp.applyImport",
  checkMcpConnections: "mcp.checkConnections",
  planMcpConnections: "mcp.planConnections",
  applyMcpConnections: "mcp.applyConnections",
  getMcpPolicy: "mcp.getPolicy",
  saveMcpPolicy: "mcp.savePolicy",
  previewMcpMigration: "mcp.previewMigration",
  applyMcpMigration: "mcp.applyMigration",
  mcpHubStatus: "mcp.hubStatus",
  mcpConnectionInfo: "mcp.connectionInfo",
  planMcpConnection: "mcp.planConnection",
  verifyMcpConnection: "mcp.verifyConnection",
  updateMcpNetwork: "mcp.updateNetwork",
  listMcpServers: "mcp.listServers",
  getMcpServer: "mcp.getServer",
  saveMcpServer: "mcp.saveServer",
  saveMcpLocalValues: "mcp.saveLocalValues",
  removeMcpServer: "mcp.removeServer",
  probeMcpRuntime: "mcp.probeRuntime",
  startMcpOAuth: "mcp.startOAuth",
  listMcpRuntimes: "mcp.listRuntimes",
  restartMcpRuntime: "mcp.restartRuntime",
  stopMcpRuntime: "mcp.stopRuntime",
  searchMcpRegistry: "mcp.searchRegistry",
  refreshMcpRegistry: "mcp.refreshRegistry",
  installMcp: "mcp.install",
  updateMcp: "mcp.update",
  listMcpInstallations: "mcp.listInstallations",
  uninstallMcp: "mcp.uninstall",
  scanNativeMcp: "mcp.scanNative",
  planMcpMigration: "mcp.planMigration",
  insightsHeatmap: "insights.heatmap",
  agentUsageBreakdown: "insights.agentUsage",
  modelUsageBreakdown: "insights.modelUsage",
  workspaceUsageBreakdown: "insights.workspaceUsage",
  repositoryCommitBreakdown: "insights.repositoryCommits",
  achievements: "insights.achievements",
  gitIdentities: "insights.gitIdentities",
  addGitIdentityAlias: "insights.addGitIdentityAlias",
  setGitIdentityEnabled: "insights.setGitIdentityEnabled",
  workspaceDoctorSummaries: "workspace.doctorSummaries",
  refreshDoctorSummaries: "workspace.refreshDoctorSummaries",
  insightsView: "insights.view",
  refreshInsights: "insights.refresh",
  insightsSummary: "insights.summary",
  insightsStatus: "insights.status",
  quotaCollectorStatus: "quota.collectorStatus",
  quotaSnapshot: "quota.snapshot",
  localCostSnapshot: "quota.costSnapshot",
  localCostStatus: "quota.costStatus",
  refreshLocalCost: "quota.refreshCost",
  observeLocalCosts: "quota.observeCosts",
  quotaPreferences: "quota.preferences",
  setQuotaPreferences: "quota.setPreferences",
  refreshQuota: "quota.refresh",
  setQuotaAutoRefresh: "quota.setAutoRefresh",
  setLocalAutoRefresh: "set_local_auto_refresh",
  setQuotaPromptSeen: "quota.setPromptSeen",
  storageOverview: "storage.overview",
  storageChildren: "storage.children",
  refreshStorage: "storage.refresh",
  resolveStoragePath: "storage.resolvePath",
  cancelStorage: "storage.cancel",
  updateOnboarding: "onboarding.update",
} as const;

export interface RuntimePeer {
  name: string;
  version: string;
}

export interface RuntimeHandshakeRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  client: RuntimePeer;
}

export interface SessionStreamEvent {
  protocolVersion: typeof CONVERSATION_PROTOCOL_VERSION;
  subscriptionId: string;
  sessionId: string;
  runtimeBootId: string;
  epoch: string;
  seq: number;
  cursor: string;
  type: "snapshot" | "state" | "text-delta" | "item-upsert" | "invalidate" | "resync-required";
  payload: Record<string, unknown>;
}

export interface SessionSubscription {
  subscriptionId: string;
  events: SessionStreamEvent[];
  cursor: string;
}

export const ACP_QUEUE_ATTACHMENTS_CAPABILITY = "acp-queued-attachments-v1";
export const ACP_SEND_QUEUE_CAPABILITY = "acp-send-queue-v1";

/** These live states still belong to the current turn, including its cancellation. */
export function sessionTurnInProgress(status: unknown): boolean {
  return (
    status === "running" ||
    status === "stopping" ||
    status === "awaiting-approval" ||
    status === "waiting-approval" ||
    status === "waiting-input"
  );
}

export interface RuntimeHandshakeResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  runtime: RuntimePeer;
  pid: number;
  capabilities: string[];
  /** Omitted by runtimes that predate the workspace registry. */
  boot?: string;
}

export interface RuntimeRpcError {
  code: number;
  message: string;
  data?: unknown;
}
export * from "./claude-bridge";
export * from "./quota-cost";
export * from "./dsh-bridge";
export * from "./session-attachments";
export * from "./diff-context";
export * from "./file-read-policy";

export * from "./project-agent-eligibility";
export * from "./project-assignment-group";
