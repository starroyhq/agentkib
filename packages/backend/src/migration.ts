import { HISTORY_SEARCH_METHODS, RUNTIME_METHODS } from "@agentkib/runtime-protocol";

export const BACKEND_INITIALIZE = "backend.initialize";
export const BACKEND_PREFERENCES = "backend.preferences";
export const BACKEND_PLAN_WORKSPACE = "backend.planWorkspace";
export const BACKEND_PLAN_DISCOVERY = "backend.planDiscovery";
export const BACKEND_PREFILL_EXPLICIT_WORKSPACES = "backend.prefillExplicitWorkspaces";
export const BACKEND_SIDEBAR_WORKSPACES = "backend.sidebarWorkspaces";
export const BACKEND_REMOVE_SIDEBAR_WORKSPACE = "backend.removeSidebarWorkspace";
export const BACKEND_SUGGESTED_WORKSPACES = "backend.suggestedWorkspaces";
export const BACKEND_DEFAULT_MANIFEST = "backend.defaultManifest";
export const BACKEND_PLAN_PROJECT_ASSETS = "backend.planProjectAssets";
export const NATIVE_CONTEXT = "backend.nativeContext";
export const NATIVE_DISCOVERY = "backend.nativeDiscovery";
export const NATIVE_SCAN_ROOT_DISCOVERY = "backend.nativeScanRootDiscovery";
export const NATIVE_CONFIGURED_DISCOVERY = "backend.nativeConfiguredDiscovery";
export const NATIVE_INSPECT = "backend.nativeInspect";
export const BACKEND_INSPECT = "backend.inspectWorkspaces";
export const NATIVE_REMOTE_SESSION_INDEX_CHANGED = "backend.remoteSessionIndexChanged";
export const TYPESCRIPT_READ_METHODS = new Set<string>([
  RUNTIME_METHODS.listWorkspaces,
  RUNTIME_METHODS.scopeRegistry,
  RUNTIME_METHODS.scopeVersion,
  RUNTIME_METHODS.listActivity,
  RUNTIME_METHODS.listScanRoots,
  RUNTIME_METHODS.listExcludedWorkspaces,
  RUNTIME_METHODS.discoveryReport,
  RUNTIME_METHODS.quotaPreferences,
  RUNTIME_METHODS.quotaSnapshot,
  RUNTIME_METHODS.quotaCollectorStatus,
  RUNTIME_METHODS.storageOverview,
  RUNTIME_METHODS.storageChildren,
  RUNTIME_METHODS.resolveStoragePath,
]);

export const TYPESCRIPT_QUOTA_METHODS = new Set<string>([
  RUNTIME_METHODS.refreshQuota,
  RUNTIME_METHODS.localCostSnapshot,
  RUNTIME_METHODS.localCostStatus,
  RUNTIME_METHODS.refreshLocalCost,
  RUNTIME_METHODS.observeLocalCosts,
]);

export const TYPESCRIPT_STORAGE_METHODS = new Set<string>([
  RUNTIME_METHODS.refreshStorage,
  RUNTIME_METHODS.cancelStorage,
]);
export const TYPESCRIPT_PREFERENCE_METHODS = new Set<string>([
  RUNTIME_METHODS.setCloseBehavior,
  RUNTIME_METHODS.setQuitResumePreference,
  RUNTIME_METHODS.setLocale,
  RUNTIME_METHODS.setThemePreference,
  RUNTIME_METHODS.setAccentThemePreference,
  RUNTIME_METHODS.setSidebarWidthPreference,
  RUNTIME_METHODS.setAppIconPreference,
  RUNTIME_METHODS.setSessionIndexEnabled,
  RUNTIME_METHODS.setQuotaAutoRefresh,
  RUNTIME_METHODS.setLocalAutoRefresh,
  RUNTIME_METHODS.setQuotaPromptSeen,
  RUNTIME_METHODS.updateOnboarding,
]);

export const TYPESCRIPT_WORKSPACE_METHODS = new Set<string>([
  RUNTIME_METHODS.addWorkspace,
  RUNTIME_METHODS.refreshWorkspace,
  RUNTIME_METHODS.excludeWorkspace,
  RUNTIME_METHODS.restoreExcludedWorkspace,
  RUNTIME_METHODS.addScanRoot,
  RUNTIME_METHODS.removeScanRoot,
  RUNTIME_METHODS.refreshDiscovery,
  BACKEND_PREFILL_EXPLICIT_WORKSPACES,
  BACKEND_SIDEBAR_WORKSPACES,
  BACKEND_REMOVE_SIDEBAR_WORKSPACE,
  BACKEND_SUGGESTED_WORKSPACES,
  RUNTIME_METHODS.openWorkspaceWithApp,
  RUNTIME_METHODS.cursorBridge,
]);

export const TYPESCRIPT_WORKSPACE_OPENER_METHODS = new Set<string>([
  RUNTIME_METHODS.listWorkspaceOpeners,
  RUNTIME_METHODS.openWorkspaceWithApp,
]);

/** All current runtime entry points that can mutate preferences.json. */
export const PREFERENCE_WRITE_METHODS = new Set<string>([
  ...TYPESCRIPT_PREFERENCE_METHODS,
  RUNTIME_METHODS.setSessionIndexEnabled,
  RUNTIME_METHODS.setQuotaPreferences,
  RUNTIME_METHODS.setQuotaAutoRefresh,
  RUNTIME_METHODS.setLocalAutoRefresh,
  RUNTIME_METHODS.setQuotaPromptSeen,
  RUNTIME_METHODS.updateOnboarding,
  RUNTIME_METHODS.openWorkspaceWithApp,
  RUNTIME_METHODS.updateMcpNetwork,
  HISTORY_SEARCH_METHODS.configure,
]);

export type {
  NativeContext,
  WorkspacePlan,
  InspectedWorkspace,
  DiscoverySnapshot,
  DiscoveryPlan,
} from "./workspaces";

export const TYPESCRIPT_GIT_METHODS = new Set<string>([
  RUNTIME_METHODS.workspaceGitSummary,
  RUNTIME_METHODS.workspaceGitHistory,
  RUNTIME_METHODS.gitCommitFiles,
  RUNTIME_METHODS.gitDiff,
]);

export const TYPESCRIPT_NATIVE_MEMORY_METHODS = new Set<string>([
  RUNTIME_METHODS.nativeMemoryList,
  RUNTIME_METHODS.nativeMemoryRead,
  RUNTIME_METHODS.nativeMemorySearch,
  RUNTIME_METHODS.nativeMemoryRefresh,
  RUNTIME_METHODS.nativeMemoryObserve,
]);

export const TYPESCRIPT_CATALOG_METHODS = new Set<string>([
  RUNTIME_METHODS.listAgentInstallations,
  RUNTIME_METHODS.searchCatalogAssets,
  RUNTIME_METHODS.listGlobalMemories,
  RUNTIME_METHODS.listMemories,
  RUNTIME_METHODS.searchMemories,
  RUNTIME_METHODS.proposeMemory,
  RUNTIME_METHODS.reviewMemory,
]);

export const TYPESCRIPT_ASSET_METHODS = new Set<string>([
  RUNTIME_METHODS.scanWorkspace,
  RUNTIME_METHODS.prepareManifest,
  RUNTIME_METHODS.resolveContext,
  RUNTIME_METHODS.workspaceDoctorReport,
  RUNTIME_METHODS.workspaceDoctorSummaries,
  RUNTIME_METHODS.refreshDoctorSummaries,
  RUNTIME_METHODS.planChanges,
  RUNTIME_METHODS.applyChanges,
]);

export const TYPESCRIPT_INSIGHT_METHODS = new Set<string>([
  RUNTIME_METHODS.refreshInsights,
  RUNTIME_METHODS.insightsSummary,
  RUNTIME_METHODS.insightsHeatmap,
  RUNTIME_METHODS.agentUsageBreakdown,
  RUNTIME_METHODS.modelUsageBreakdown,
  RUNTIME_METHODS.workspaceUsageBreakdown,
  RUNTIME_METHODS.repositoryCommitBreakdown,
  RUNTIME_METHODS.achievements,
  RUNTIME_METHODS.gitIdentities,
  RUNTIME_METHODS.addGitIdentityAlias,
  RUNTIME_METHODS.setGitIdentityEnabled,
  RUNTIME_METHODS.insightsView,
  RUNTIME_METHODS.insightsStatus,
]);

export const TYPESCRIPT_SESSION_READ_METHODS = new Set<string>([
  RUNTIME_METHODS.workspaceSessions,
  RUNTIME_METHODS.workspaceSessionStatus,
  RUNTIME_METHODS.sessionEvents,
  RUNTIME_METHODS.sessionDocument,
  RUNTIME_METHODS.sessionSourceCapability,
]);

export const TYPESCRIPT_SESSION_INDEX_METHODS = new Set<string>([
  RUNTIME_METHODS.setSessionIndexEnabled,
  RUNTIME_METHODS.refreshWorkspaceSessions,
  RUNTIME_METHODS.clearSessionIndex,
]);

export const TYPESCRIPT_HISTORY_SEARCH_METHODS = new Set<string>(
  Object.values(HISTORY_SEARCH_METHODS),
);

export const TYPESCRIPT_SESSION_HANDOFF_METHODS = new Set<string>([
  RUNTIME_METHODS.listNativeImports,
  RUNTIME_METHODS.prepareSessionHandoff,
  RUNTIME_METHODS.planSessionMcpConnection,
  RUNTIME_METHODS.sanitizeSessionHandoff,
  RUNTIME_METHODS.planSessionHandoff,
  RUNTIME_METHODS.continueSessionHandoff,
  RUNTIME_METHODS.launchSessionHandoff,
]);

export const TYPESCRIPT_OBSIDIAN_METHODS = new Set<string>([
  RUNTIME_METHODS.obsidianIntegration,
  RUNTIME_METHODS.addObsidianVault,
  RUNTIME_METHODS.linkObsidianWorkspace,
  RUNTIME_METHODS.unlinkObsidianWorkspace,
  RUNTIME_METHODS.openObsidian,
  RUNTIME_METHODS.openObsidianWorkspace,
]);

export const TYPESCRIPT_SKILL_METHODS = new Set<string>([
  RUNTIME_METHODS.listSkillCatalog,
  RUNTIME_METHODS.discoverSkills,
  RUNTIME_METHODS.listInstalledSkills,
  RUNTIME_METHODS.prepareSkillInstall,
  RUNTIME_METHODS.applySkillOperation,
  RUNTIME_METHODS.checkSkillUpdates,
  RUNTIME_METHODS.prepareSkillUpdate,
  RUNTIME_METHODS.listSkillVersions,
  RUNTIME_METHODS.prepareSkillVersionChange,
  RUNTIME_METHODS.discardSkillPreview,
  RUNTIME_METHODS.prepareSkillImports,
  RUNTIME_METHODS.applySkillImports,
  RUNTIME_METHODS.rollbackSkill,
  RUNTIME_METHODS.uninstallSkill,
  RUNTIME_METHODS.listRemovedSkills,
  RUNTIME_METHODS.restoreSkill,
  RUNTIME_METHODS.readSkillFile,
  RUNTIME_METHODS.skillInventory,
  RUNTIME_METHODS.skillTargets,
  RUNTIME_METHODS.skillDetail,
  RUNTIME_METHODS.readSkillDetailFile,
  RUNTIME_METHODS.prepareSkillImport,
  RUNTIME_METHODS.readSkillPreviewFile,
  RUNTIME_METHODS.listSkillDeployments,
  RUNTIME_METHODS.prepareSkillDeployment,
  RUNTIME_METHODS.applySkillDeployment,
  RUNTIME_METHODS.skillSyncState,
  RUNTIME_METHODS.prepareSkillSync,
  RUNTIME_METHODS.applySkillSync,
  RUNTIME_METHODS.skillSyncPolicy,
  RUNTIME_METHODS.saveSkillSyncPolicy,
  RUNTIME_METHODS.skillSyncRuns,
  RUNTIME_METHODS.recoverSkillSync,
  RUNTIME_METHODS.runDueSkillSync,
]);

export const TYPESCRIPT_AGENT_TOOL_METHODS = new Set<string>([
  RUNTIME_METHODS.agentToolsStatus,
  RUNTIME_METHODS.agentToolExecute,
  RUNTIME_METHODS.agentProviderPolicy,
]);

export const TYPESCRIPT_MCP_METHODS = new Set<string>([
  RUNTIME_METHODS.previewMcpMigration,
  RUNTIME_METHODS.applyMcpMigration,

  RUNTIME_METHODS.mcpManagementState,
  RUNTIME_METHODS.saveMcpConfiguration,
  RUNTIME_METHODS.removeMcpConfiguration,
  RUNTIME_METHODS.previewMcpImport,
  RUNTIME_METHODS.applyMcpImport,
  RUNTIME_METHODS.checkMcpConnections,
  RUNTIME_METHODS.planMcpConnections,
  RUNTIME_METHODS.applyMcpConnections,
  RUNTIME_METHODS.getMcpPolicy,
  RUNTIME_METHODS.saveMcpPolicy,

  RUNTIME_METHODS.mcpConnectionInfo,
  RUNTIME_METHODS.planMcpConnection,
  RUNTIME_METHODS.verifyMcpConnection,
  RUNTIME_METHODS.mcpHubStatus,
  RUNTIME_METHODS.updateMcpNetwork,
  RUNTIME_METHODS.startMcpOAuth,
  RUNTIME_METHODS.listMcpServers,
  RUNTIME_METHODS.getMcpServer,
  RUNTIME_METHODS.saveMcpServer,
  RUNTIME_METHODS.saveMcpLocalValues,
  RUNTIME_METHODS.removeMcpServer,
  RUNTIME_METHODS.probeMcpRuntime,
  RUNTIME_METHODS.listMcpRuntimes,
  RUNTIME_METHODS.restartMcpRuntime,
  RUNTIME_METHODS.stopMcpRuntime,
  RUNTIME_METHODS.scanNativeMcp,
  RUNTIME_METHODS.planMcpMigration,
  RUNTIME_METHODS.searchMcpRegistry,
  RUNTIME_METHODS.refreshMcpRegistry,
  RUNTIME_METHODS.listMcpInstallations,
  RUNTIME_METHODS.installMcp,
  RUNTIME_METHODS.updateMcp,
  RUNTIME_METHODS.uninstallMcp,
]);

export const TYPESCRIPT_REMOTE_GATEWAY_METHODS = new Set<string>([
  RUNTIME_METHODS.listRemoteGateways,
  RUNTIME_METHODS.saveRemoteGateway,
  RUNTIME_METHODS.refreshRemoteGateway,
  RUNTIME_METHODS.removeRemoteGateway,
]);
