import {
  parseRemoteErrorCode,
  type DesktopNotificationSettingsPatch,
  type NativeMemoryQuery,
  type ProviderPolicyRequest,
  type QuitWorkDecision,
} from "@agentkib/runtime-protocol";
import type { WebAdminReply } from "../main/web/admin-errors";
import type { WebAdminRequest } from "../main/web/service";
import type { DesktopAccountRequest, DesktopAccountStatus } from "../main/account/state";
import type { LocalAgentAccountRequest } from "@agentkib/backend/local-runtime-ipc";
import { contextBridge } from "electron";
import { ipcRenderer } from "./ipc";
import type {
  DesktopApi,
  DesktopRuntimeStatus,
  DesktopConversationApi,
  LiquidGlassSettings,
  NativeActionMenuRequest,
  PopoverMaterial,
  QuitRequest,
  WebLinkPreviewRequest,
  WebLinkPreviewUpdate,
} from "../api";
import type {
  AgentKind,
  AppMenuCommandRequest,
  AppNavigationRequest,
  AppUpdateProgress,
  QuotaSnapshot,
  LocalCostProvider,
  LocalCostUpdate,
  RefreshJobStatus,
  SkillSyncCoordinatorState,
  SkillSyncComparison,
} from "../../src/core/types";

/** The work a quit would stop, as the main process names it; anything malformed names none. */
function quitRequest(value: unknown): QuitRequest {
  const { work, ticket, resumeByDefault, reason } = (value ?? {}) as {
    work?: unknown;
    reason?: unknown;
    ticket?: unknown;
    resumeByDefault?: unknown;
  };
  const code = parseRemoteErrorCode(reason);
  return {
    ...(code && { reason: code }),
    ...(typeof ticket === "string" && ticket.length <= 128 && typeof resumeByDefault === "boolean"
      ? { ticket, resumeByDefault }
      : {}),
    work: Array.isArray(work)
      ? work
          .filter(
            (
              item,
            ): item is { title: string; agent: string; resumable?: boolean; reason?: unknown } =>
              typeof item?.title === "string" && typeof item?.agent === "string",
          )
          .slice(0, 50)
          .map((item) => {
            const code = parseRemoteErrorCode(item.reason);
            return {
              title: item.title.slice(0, 200),
              agent: item.agent.slice(0, 64),
              resumable: item.resumable === true,
              ...(code && { reason: code }),
            };
          })
      : [],
  };
}

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const ipcListener = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, ipcListener);
  return () => ipcRenderer.removeListener(channel, ipcListener);
}

const windowActivityChannel = "agentkib:window-activity";
let windowActivity: boolean | undefined;
subscribe<boolean>(windowActivityChannel, (active) => {
  windowActivity = active;
});

// Only a real paste in this renderer can request native file references.
let lastPasteAt = -Infinity;
if (typeof window !== "undefined")
  window.addEventListener(
    "paste",
    (event) => {
      if (event.isTrusted) lastPasteAt = performance.now();
    },
    { capture: true },
  );

const desktopApi = Object.freeze({
  platform: process.platform,
  diagnostics: Object.freeze({
    exportReport: () => ipcRenderer.invoke("agentkib:diagnostics:export"),
  }),
  paths: Object.freeze({
    displayContext: () => ipcRenderer.invoke("agentkib:paths:display-context"),
  }),
  account: Object.freeze({
    request: (input: DesktopAccountRequest) =>
      ipcRenderer.invoke("agentkib:account:request", input),
    onStatus: (listener: (status: DesktopAccountStatus) => void) =>
      subscribe("agentkib:account:status", listener),
  }),
  events: Object.freeze({
    onWebLinkPreviewChanged: (listener: (update: WebLinkPreviewUpdate) => void) =>
      subscribe("agentkib:shell:web-link-preview-changed", listener),
    onWindowActivity: (listener: (active: boolean) => void) => {
      const unsubscribe = subscribe(windowActivityChannel, listener);
      if (windowActivity !== undefined) listener(windowActivity);
      return unsubscribe;
    },
    onQuitRequested: (listener: (request: QuitRequest) => void) =>
      subscribe("agentkib:quit-requested", (value: unknown) => {
        // 先回执再处理：主进程据此区分"renderer 正在询问用户"和"renderer 已卡死"。
        ipcRenderer.send("agentkib:quit-acknowledged");
        listener(quitRequest(value));
      }),
    onQuitWorkResultsChanged: (listener: () => void) =>
      subscribe("agentkib:home:quit-work-results-changed", listener),
    onThemeChanged: (listener: (theme: "light" | "dark") => void) =>
      subscribe("agentkib:theme-changed", listener),
    onPopoverMaterialChanged: (listener: (material: PopoverMaterial) => void) =>
      subscribe("agentkib:popover-material-changed", listener),
    onLiquidGlassChanged: (listener: (settings: LiquidGlassSettings) => void) =>
      subscribe("agentkib:liquid-glass-changed", listener),
    onRefreshState: (listener: (status: RefreshJobStatus) => void) =>
      subscribe("agentkib:electron-refresh-state", listener),
    onSkillSyncState: (listener: (status: SkillSyncCoordinatorState) => void) =>
      subscribe("agentkib:skills:sync-state-changed", listener),
    onQuotaUpdated: (listener: (snapshot: QuotaSnapshot) => void) =>
      subscribe("agentkib:quota-updated", listener),
    onNativeMemoryChanged: (listener: () => void) =>
      subscribe("agentkib:native-memory-changed", listener),
    onLocalCostUpdated: (listener: (update: LocalCostUpdate) => void) =>
      subscribe("agentkib:local-cost-updated", listener),
    onNavigate: (listener: (request: AppNavigationRequest) => void) =>
      subscribe("agentkib:navigate", listener),
    onMenuCommand: (listener: (request: AppMenuCommandRequest) => void) =>
      subscribe("agentkib:app-command", listener),
    onRuntimeStatus: (listener: (status: DesktopRuntimeStatus) => void) =>
      subscribe("agentkib:runtime:status", listener),
  }),
  runtime: Object.freeze({
    handshake: () => ipcRenderer.invoke("agentkib:runtime:handshake"),
    status: () => ipcRenderer.invoke("agentkib:runtime:status"),
    retry: () => ipcRenderer.invoke("agentkib:runtime:retry"),
  }),
  benchmark: Object.freeze({
    mark: (name: "renderer-first-commit" | "home-data-ready" | "home-data-failed") =>
      ipcRenderer.invoke("agentkib:benchmark:mark", name),
  }),
  updates: Object.freeze({
    check: () => ipcRenderer.invoke("agentkib:updates:check"),
    install: (version: string, onEvent: (event: AppUpdateProgress) => void) => {
      const channel = "agentkib:updates:progress";
      const listener = (_event: Electron.IpcRendererEvent, value: AppUpdateProgress) =>
        onEvent(value);
      ipcRenderer.on(channel, listener);
      return ipcRenderer.invoke("agentkib:updates:install", version).finally(() => {
        ipcRenderer.removeListener(channel, listener);
      });
    },
  }),
  changes: Object.freeze({
    plan: (project: string, manifest: unknown, includeHome: boolean) =>
      ipcRenderer.invoke("agentkib:changes:plan", project, manifest, includeHome),
    apply: (changeSet: unknown, approveHome: boolean, launchRequest?: unknown) =>
      ipcRenderer.invoke("agentkib:changes:apply", changeSet, approveHome, launchRequest),
  }),
  memories: Object.freeze({
    list: (project: string, status?: string) =>
      ipcRenderer.invoke("agentkib:memories:list", project, status),
    search: (project: string, query: string, limit?: number) =>
      ipcRenderer.invoke("agentkib:memories:search", project, query, limit),
    propose: (project: string, proposal: unknown) =>
      ipcRenderer.invoke("agentkib:memories:propose", project, proposal),
    review: (id: string, status: string, editedContent?: string) =>
      ipcRenderer.invoke("agentkib:memories:review", id, status, editedContent),
  }),
  sessions: Object.freeze({
    clearIndex: (workspaceId?: string) =>
      ipcRenderer.invoke("agentkib:sessions:clear-index", workspaceId),
    setIndexEnabled: (enabled: boolean) =>
      ipcRenderer.invoke("agentkib:sessions:set-index-enabled", enabled),
  }),
  skills: Object.freeze({
    catalog: (force = false) => ipcRenderer.invoke("agentkib:skills:catalog", force),
    discover: (url: string) => ipcRenderer.invoke("agentkib:skills:discover", url),
    installed: () => ipcRenderer.invoke("agentkib:skills:installed"),
    prepareInstall: (source: unknown) =>
      ipcRenderer.invoke("agentkib:skills:prepare-install", source),
    applyOperation: (token: string, allowModified = false) =>
      ipcRenderer.invoke("agentkib:skills:apply-operation", token, allowModified),
    checkUpdates: () => ipcRenderer.invoke("agentkib:skills:check-updates"),
    prepareUpdate: (name: string) => ipcRenderer.invoke("agentkib:skills:prepare-update", name),
    listVersions: (request: unknown) =>
      ipcRenderer.invoke("agentkib:skills:list-versions", request),
    prepareVersionChange: (libraryId: string, selector: unknown) =>
      ipcRenderer.invoke("agentkib:skills:prepare-version-change", libraryId, selector),
    discardPreview: (token: string) => ipcRenderer.invoke("agentkib:skills:discard-preview", token),
    rollback: (name: string) => ipcRenderer.invoke("agentkib:skills:rollback", name),
    uninstall: (name: string) => ipcRenderer.invoke("agentkib:skills:uninstall", name),
    removed: () => ipcRenderer.invoke("agentkib:skills:removed"),
    restore: (id: string) => ipcRenderer.invoke("agentkib:skills:restore", id),
    readFile: (name: string, path: string) =>
      ipcRenderer.invoke("agentkib:skills:read-file", name, path),
    inventory: () => ipcRenderer.invoke("agentkib:skills:inventory"),
    targets: () => ipcRenderer.invoke("agentkib:skills:targets"),
    getDetail: (request: unknown) => ipcRenderer.invoke("agentkib:skills:get-detail", request),
    readDetailFile: (request: unknown) =>
      ipcRenderer.invoke("agentkib:skills:read-detail-file", request),
    prepareImport: (observationId: string) =>
      ipcRenderer.invoke("agentkib:skills:prepare-import", observationId),
    prepareImports: (observationIds: string[]) =>
      ipcRenderer.invoke("agentkib:skills:prepare-imports", observationIds),
    applyImports: (token: string) => ipcRenderer.invoke("agentkib:skills:apply-imports", token),
    readPreviewFile: (
      token: string,
      path: string,
      targetId?: string,
      itemId?: string,
      comparison?: SkillSyncComparison,
    ) =>
      ipcRenderer.invoke(
        "agentkib:skills:read-preview-file",
        token,
        path,
        targetId,
        itemId,
        comparison,
      ),
    listDeployments: () => ipcRenderer.invoke("agentkib:skills:list-deployments"),
    prepareDeployment: (request: unknown) =>
      ipcRenderer.invoke("agentkib:skills:prepare-deployment", request),
    applyDeployment: (token: string, approveHome: boolean) =>
      ipcRenderer.invoke("agentkib:skills:apply-deployment", token, approveHome),
    syncState: () => ipcRenderer.invoke("agentkib:skills:sync-state"),
    syncPolicy: () => ipcRenderer.invoke("agentkib:skills:sync-policy"),
    prepareSync: (request: unknown) => ipcRenderer.invoke("agentkib:skills:prepare-sync", request),
    applySync: (token: string, approveHome: boolean) =>
      ipcRenderer.invoke("agentkib:skills:apply-sync", token, approveHome),
    saveSyncPolicy: (request: unknown) =>
      ipcRenderer.invoke("agentkib:skills:save-sync-policy", request),
    syncRuns: (limit?: number) => ipcRenderer.invoke("agentkib:skills:sync-runs", limit),
    recoverSync: (operationId: string, approveHome: boolean) =>
      ipcRenderer.invoke("agentkib:skills:recover-sync", operationId, approveHome),
  }),
  mcp: Object.freeze({
    previewMigration: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:preview-migration", request),
    applyMigration: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:apply-migration", request),

    managementState: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:management-state", request),
    saveConfiguration: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:save-configuration", request),
    removeConfiguration: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:remove-configuration", request),
    openConfiguration: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:open-configuration", request),
    previewImport: (request: unknown) => ipcRenderer.invoke("agentkib:mcp:preview-import", request),
    applyImport: (request: unknown) => ipcRenderer.invoke("agentkib:mcp:apply-import", request),
    checkConnections: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:check-connections", request),
    planConnections: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:plan-connections", request),
    applyConnections: (request: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:apply-connections", request),
    getPolicy: (request: unknown) => ipcRenderer.invoke("agentkib:mcp:get-policy", request),
    savePolicy: (request: unknown) => ipcRenderer.invoke("agentkib:mcp:save-policy", request),

    hubStatus: () => ipcRenderer.invoke("agentkib:mcp:hub-status"),
    connectionInfo: (workspaceId: string, targetAgent: AgentKind) =>
      ipcRenderer.invoke("agentkib:mcp:connection-info", workspaceId, targetAgent),
    planConnection: (workspaceId: string, targetAgent: AgentKind) =>
      ipcRenderer.invoke("agentkib:mcp:plan-connection", workspaceId, targetAgent),
    verifyConnection: (workspaceId: string, targetAgent: AgentKind) =>
      ipcRenderer.invoke("agentkib:mcp:verify-connection", workspaceId, targetAgent),
    updateNetwork: (settings: unknown) =>
      ipcRenderer.invoke("agentkib:mcp:update-network", settings),
    listServers: (project?: string) => ipcRenderer.invoke("agentkib:mcp:list-servers", project),
    getServer: (serverId: string, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:get-server", serverId, project),
    saveServer: (server: unknown, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:save-server", server, project),
    saveLocalValues: (
      serverId: string,
      env: Record<string, string>,
      headers: Record<string, string>,
      project?: string,
    ) => ipcRenderer.invoke("agentkib:mcp:save-local-values", serverId, env, headers, project),
    removeServer: (serverId: string, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:remove-server", serverId, project),
    probeRuntime: (serverId: string, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:probe-runtime", serverId, project),
    startOAuth: (serverId: string, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:start-oauth", serverId, project),
    runtimes: () => ipcRenderer.invoke("agentkib:mcp:list-runtimes"),
    restartRuntime: (serverId: string, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:restart-runtime", serverId, project),
    stopRuntime: (serverId?: string) => ipcRenderer.invoke("agentkib:mcp:stop-runtime", serverId),
    searchRegistry: (query: string) => ipcRenderer.invoke("agentkib:mcp:search-registry", query),
    refreshRegistry: (query: string) => ipcRenderer.invoke("agentkib:mcp:refresh-registry", query),
    install: (entry: unknown, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:install", entry, project),
    update: (installationId: string, entry: unknown, project?: string) =>
      ipcRenderer.invoke("agentkib:mcp:update", installationId, entry, project),
    installations: () => ipcRenderer.invoke("agentkib:mcp:list-installations"),
    uninstall: (installationId: string) =>
      ipcRenderer.invoke("agentkib:mcp:uninstall", installationId),
    scanNative: (project?: string) => ipcRenderer.invoke("agentkib:mcp:scan-native", project),
    planMigration: (project: string, candidateIds: string[]) =>
      ipcRenderer.invoke("agentkib:mcp:plan-migration", project, candidateIds),
  }),
  insights: Object.freeze({
    heatmap: (query: unknown) => ipcRenderer.invoke("agentkib:insights:heatmap", query),
    agentUsage: (query: unknown) => ipcRenderer.invoke("agentkib:insights:agent-usage", query),
    modelUsage: (query: unknown) => ipcRenderer.invoke("agentkib:insights:model-usage", query),
    workspaceUsage: (query: unknown) =>
      ipcRenderer.invoke("agentkib:insights:workspace-usage", query),
    repositoryCommits: (query: unknown) =>
      ipcRenderer.invoke("agentkib:insights:repository-commits", query),
    achievements: () => ipcRenderer.invoke("agentkib:insights:achievements"),
    gitIdentities: () => ipcRenderer.invoke("agentkib:insights:git-identities"),
    addGitIdentityAlias: (email: string) =>
      ipcRenderer.invoke("agentkib:insights:add-git-identity-alias", email),
    setGitIdentityEnabled: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("agentkib:insights:set-git-identity-enabled", id, enabled),
  }),
  workspace: Object.freeze({
    cursorBridge: (request: import("../../src/core/types").CursorBridgeRequest) =>
      ipcRenderer.invoke("agentkib:workspace:cursor-bridge", request),
    bridgeBundle: () => ipcRenderer.invoke("agentkib:cursor:bridge-bundle"),
    revealBridgeBundle: () => ipcRenderer.invoke("agentkib:cursor:reveal-bridge-bundle"),
    scan: (project: string) => ipcRenderer.invoke("agentkib:workspace:scan", project),
    prepareManifest: (project: string) =>
      ipcRenderer.invoke("agentkib:workspace:prepare-manifest", project),
    resolveContext: (project: string, cwd: string, agent: string) =>
      ipcRenderer.invoke("agentkib:workspace:resolve-context", project, cwd, agent),
    add: (path: string) => ipcRenderer.invoke("agentkib:workspace:add", path),
    refresh: (id: string) => ipcRenderer.invoke("agentkib:workspace:refresh", id),
    exclude: (id: string) => ipcRenderer.invoke("agentkib:workspace:exclude", id),
    restoreExcluded: (path: string) =>
      ipcRenderer.invoke("agentkib:workspace:restore-excluded", path),
    doctorReport: (id: string) => ipcRenderer.invoke("agentkib:workspace:doctor-report", id),
    gitSummary: (id: string) => ipcRenderer.invoke("agentkib:workspace:git-summary", id),
    gitHistory: (id: string, query: unknown) =>
      ipcRenderer.invoke("agentkib:workspace:git-history", id, query),
    gitCommitFiles: (id: string, oid: string) =>
      ipcRenderer.invoke("agentkib:workspace:git-commit-files", id, oid),
    gitDiff: (id: string, request: unknown) =>
      ipcRenderer.invoke("agentkib:workspace:git-diff", id, request),
    sessions: (id: string) => ipcRenderer.invoke("agentkib:workspace:sessions", id),
    sessionStatus: (id: string) => ipcRenderer.invoke("agentkib:workspace:session-status", id),
    refreshSessions: (id: string, force?: boolean) =>
      ipcRenderer.invoke("agentkib:workspace:refresh-sessions", id, force),
    sessionEvents: (id: string, cursor?: string, limit?: number) =>
      ipcRenderer.invoke("agentkib:session:events", id, cursor, limit),
    sourceCapability: (sessionId: string) =>
      ipcRenderer.invoke("agentkib:session:source-capability", sessionId),
    nativeImports: (workspaceId: string) =>
      ipcRenderer.invoke("agentkib:session:native-imports", workspaceId),
    prepareHandoff: (request: unknown) =>
      ipcRenderer.invoke("agentkib:session:prepare-handoff", request),
    planMcpConnection: (workspaceId: string, targetAgent: string) =>
      ipcRenderer.invoke("agentkib:session:plan-mcp-connection", workspaceId, targetAgent),
    sanitizeHandoff: (format: string, editedContent: string) =>
      ipcRenderer.invoke("agentkib:session:sanitize-handoff", format, editedContent),
    planHandoff: (
      sessionId: string,
      workspaceId: string,
      filename: string,
      format: string,
      editedContent: string | undefined,
      targetAgent: string,
      mode: string,
      sourceFingerprint: string,
      acceptLosses: boolean,
      historyBudgetTokens: number,
      archiveId: string | undefined,
      targetFingerprint?: string,
      targetSurface?: "cursor-ide",
      bindingId?: string,
      includePreCompactionHistory?: boolean,
    ) =>
      ipcRenderer.invoke(
        "agentkib:session:plan-handoff",
        sessionId,
        workspaceId,
        filename,
        format,
        editedContent,
        targetAgent,
        mode,
        sourceFingerprint,
        acceptLosses,
        historyBudgetTokens,
        archiveId,
        targetFingerprint,
        targetSurface,
        bindingId,
        includePreCompactionHistory,
      ),
    continueHandoff: (changeSet: unknown, launchRequest: unknown, approveHome: boolean) =>
      ipcRenderer.invoke(
        "agentkib:session:continue-handoff",
        changeSet,
        launchRequest,
        approveHome,
      ),
    launchHandoff: (launchRequest: unknown) =>
      ipcRenderer.invoke("agentkib:session:launch-handoff", launchRequest),
    openers: (id: string) => ipcRenderer.invoke("agentkib:workspace:openers", id),
    open: (id: string, openerId?: string) =>
      ipcRenderer.invoke("agentkib:workspace:open", id, openerId),
    doctorSummaries: (workspaceIds: string[]) =>
      ipcRenderer.invoke("agentkib:workspace:doctor-summaries", workspaceIds),
  }),
  shell: Object.freeze({
    readClipboardAttachmentFiles: () => {
      if (performance.now() - lastPasteAt > 1_000) return Promise.resolve(undefined);
      lastPasteAt = -Infinity;
      return ipcRenderer.invoke("agentkib:clipboard:attachment-files");
    },
    openDirectory: (title?: string) => ipcRenderer.invoke("agentkib:shell:open-directory", title),
    openExternal: (url: string) => ipcRenderer.invoke("agentkib:shell:open-external", url),
    artifactAction: (request: unknown) =>
      ipcRenderer.invoke("agentkib:shell:artifact-action", request),
    webLinkPreview: (request: WebLinkPreviewRequest) =>
      ipcRenderer.invoke("agentkib:shell:web-link-preview", request),
    prepareLivePreview: (url: string) =>
      ipcRenderer.invoke("agentkib:shell:prepare-live-preview", url),
    openFilesAndFoldersSettings: () =>
      ipcRenderer.invoke("agentkib:shell:open-files-and-folders-settings"),
    openMain: (request?: unknown) => ipcRenderer.invoke("agentkib:shell:open-main", request),
    setPopoverHeight: (height: number) =>
      ipcRenderer.invoke("agentkib:shell:popover-height", height),
    popoverMaterial: () => ipcRenderer.invoke("agentkib:shell:popover-material"),
    liquidGlass: () => ipcRenderer.invoke("agentkib:shell:liquid-glass"),
    setLiquidGlass: (enabled: boolean) =>
      ipcRenderer.invoke("agentkib:shell:set-liquid-glass", enabled),
    popupActionMenu: (request: NativeActionMenuRequest) =>
      ipcRenderer.invoke("agentkib:shell:popup-action-menu", request),
    hideWindow: () => ipcRenderer.invoke("agentkib:shell:hide-window"),
    quit: (decision?: QuitWorkDecision) => ipcRenderer.invoke("agentkib:shell:quit", decision),
    cancelQuit: (ticket: string) => ipcRenderer.invoke("agentkib:shell:cancel-quit", ticket),
  }),
  remote: Object.freeze({
    request: (request: unknown) => ipcRenderer.invoke("agentkib:remote:request", request),
  }),
  claude: Object.freeze({
    request: (request: unknown) => ipcRenderer.invoke("agentkib:claude:request", request),
  }),
  web: Object.freeze({
    request: async (request: WebAdminRequest) => {
      const result: WebAdminReply = await ipcRenderer.invoke("agentkib:web:request", request);
      if (!result.ok) throw new Error(result.reason);
      return result.status;
    },
  }),
  notifications: Object.freeze({
    status: () => ipcRenderer.invoke("agentkib:notifications:status"),
    update: (patch: DesktopNotificationSettingsPatch) =>
      ipcRenderer.invoke("agentkib:notifications:update", patch),
    requestPermission: () => ipcRenderer.invoke("agentkib:notifications:request-permission"),
    reportStartupReady: (ready: boolean) =>
      ipcRenderer.invoke("agentkib:notifications:startup-ready", ready),
    onPermissionChanged: (listener: () => void) =>
      subscribe("agentkib:notifications:permission-changed", listener),
    openSettings: () => ipcRenderer.invoke("agentkib:notifications:open-settings"),
    observeSession: (sessionId: string | null) =>
      ipcRenderer.invoke("agentkib:notifications:observe-session", sessionId),
  }),
  settings: Object.freeze({
    setCloseBehavior: (value: unknown) =>
      ipcRenderer.invoke("agentkib:settings:set-close-behavior", value),
    setQuitResumePreference: (value: boolean) =>
      ipcRenderer.invoke("agentkib:settings:set-quit-resume-preference", value),
    setLocale: (preference: string) =>
      ipcRenderer.invoke("agentkib:settings:set-locale", preference),
    setThemePreference: (preference: string) =>
      ipcRenderer.invoke("agentkib:settings:set-theme", preference),
    setAccentThemePreference: (preference: string) =>
      ipcRenderer.invoke("agentkib:settings:set-accent-theme", preference),
    setSidebarWidthPreference: (preference: number) =>
      ipcRenderer.invoke("agentkib:settings:set-sidebar-width", preference),
    setAppIconPreference: (preference: string) =>
      ipcRenderer.invoke("agentkib:settings:set-app-icon", preference),
  }),
  home: Object.freeze({
    runtime: () => ipcRenderer.invoke("agentkib:home:runtime"),
    interruptedQuitWork: (includeTerminalResults?: boolean) =>
      ipcRenderer.invoke("agentkib:home:interrupted-quit-work", includeTerminalResults),
    resumeInterruptedQuitWork: (id: string) =>
      ipcRenderer.invoke("agentkib:home:resume-interrupted-quit-work", id),
    workspaces: () => ipcRenderer.invoke("agentkib:home:workspaces"),
    agentInstallations: () => ipcRenderer.invoke("agentkib:home:agent-installations"),
    providerPolicy: (request: ProviderPolicyRequest) =>
      ipcRenderer.invoke("agentkib:home:provider-policy", request),
    agentTools: (force?: boolean) => ipcRenderer.invoke("agentkib:home:agent-tools", force),
    agentAccount: (input: LocalAgentAccountRequest) =>
      ipcRenderer.invoke("agentkib:home:agent-account", input),
    executeAgentTool: (agent: string, actionId: string) =>
      ipcRenderer.invoke("agentkib:home:execute-agent-tool", agent, actionId),
    catalogAssets: (input: unknown) => ipcRenderer.invoke("agentkib:home:catalog-assets", input),
    globalMemories: (status?: string) =>
      ipcRenderer.invoke("agentkib:home:global-memories", status),
    nativeMemoryList: (query?: NativeMemoryQuery) =>
      ipcRenderer.invoke("agentkib:native-memory:list", query),
    nativeMemorySearch: (query: NativeMemoryQuery) =>
      ipcRenderer.invoke("agentkib:native-memory:search", query),
    nativeMemoryRead: (fileId: string) => ipcRenderer.invoke("agentkib:native-memory:read", fileId),
    nativeMemoryRefresh: () => ipcRenderer.invoke("agentkib:native-memory:refresh"),
    nativeMemoryObserve: (active: boolean) =>
      ipcRenderer.invoke("agentkib:native-memory:observe", active),
    activity: (limit?: number) => ipcRenderer.invoke("agentkib:home:activity", limit),
    scanRoots: () => ipcRenderer.invoke("agentkib:home:scan-roots"),
    addScanRoot: (path: string, maxDepth: number) =>
      ipcRenderer.invoke("agentkib:home:add-scan-root", path, maxDepth),
    removeScanRoot: (id: string) => ipcRenderer.invoke("agentkib:home:remove-scan-root", id),
    refreshDiscovery: (force?: boolean, waitForCurrent?: boolean) =>
      ipcRenderer.invoke("agentkib:home:refresh-discovery", force, waitForCurrent),
    discoveryReport: () => ipcRenderer.invoke("agentkib:home:discovery-report"),
    excludedWorkspaces: () => ipcRenderer.invoke("agentkib:home:excluded-workspaces"),
    remoteGateways: () => ipcRenderer.invoke("agentkib:home:remote-gateways"),
    refreshGateways: (force?: boolean) =>
      ipcRenderer.invoke("agentkib:home:refresh-gateways", force),
    saveRemoteGateway: (input: unknown) =>
      ipcRenderer.invoke("agentkib:home:save-remote-gateway", input),
    refreshRemoteGateway: (id: string) =>
      ipcRenderer.invoke("agentkib:home:refresh-remote-gateway", id),
    removeRemoteGateway: (id: string) =>
      ipcRenderer.invoke("agentkib:home:remove-remote-gateway", id),
    insightsView: (query: unknown) => ipcRenderer.invoke("agentkib:home:insights-view", query),
    refreshInsights: (force?: boolean) =>
      ipcRenderer.invoke("agentkib:home:refresh-insights", force),
    insightsStatus: () => ipcRenderer.invoke("agentkib:home:insights-status"),
    quotaCollectorStatus: () => ipcRenderer.invoke("agentkib:home:quota-collector-status"),
    quotaSnapshot: () => ipcRenderer.invoke("agentkib:home:quota-snapshot"),
    quotaPreferences: () => ipcRenderer.invoke("agentkib:home:quota-preferences"),
    setQuotaPreferences: (preferences: unknown) =>
      ipcRenderer.invoke("agentkib:home:set-quota-preferences", preferences),
    refreshQuota: (force?: boolean, provider?: string) =>
      ipcRenderer.invoke("agentkib:home:refresh-quota", force, provider),
    localCostSnapshot: (provider: LocalCostProvider) =>
      ipcRenderer.invoke("agentkib:home:local-cost-snapshot", provider),
    localCostStatus: (provider: LocalCostProvider) =>
      ipcRenderer.invoke("agentkib:home:local-cost-status", provider),
    refreshLocalCost: (provider: LocalCostProvider, force?: boolean) =>
      ipcRenderer.invoke("agentkib:home:refresh-local-cost", provider, force),
    observeLocalCosts: (provider: LocalCostProvider | null) =>
      ipcRenderer.invoke("agentkib:home:observe-local-costs", provider),
    setLocalAutoRefresh: (enabled: boolean) =>
      ipcRenderer.invoke("agentkib:home:set-local-auto-refresh", enabled),
    setQuotaAutoRefresh: (enabled: boolean) =>
      ipcRenderer.invoke("agentkib:home:set-quota-auto-refresh", enabled),
    setQuotaPromptSeen: (seen: boolean) =>
      ipcRenderer.invoke("agentkib:home:set-quota-prompt-seen", seen),
    refreshStatus: () => ipcRenderer.invoke("agentkib:home:refresh-status"),
    storageOverview: () => ipcRenderer.invoke("agentkib:home:storage-overview"),
    storageChildren: (workspaceId: string, relativePath: string) =>
      ipcRenderer.invoke("agentkib:home:storage-children", workspaceId, relativePath),
    refreshStorage: (force?: boolean) => ipcRenderer.invoke("agentkib:home:refresh-storage", force),
    refreshDoctor: (force?: boolean) => ipcRenderer.invoke("agentkib:home:refresh-doctor", force),
    openStoragePath: (workspaceId: string, relativePath: string) =>
      ipcRenderer.invoke("agentkib:home:open-storage-path", workspaceId, relativePath),
    cancelStorage: () => ipcRenderer.invoke("agentkib:home:cancel-storage"),
    updateOnboarding: (event: unknown) =>
      ipcRenderer.invoke("agentkib:home:update-onboarding", event),
    obsidianIntegration: () => ipcRenderer.invoke("agentkib:home:obsidian-integration"),
    addObsidianVault: (path: string) =>
      ipcRenderer.invoke("agentkib:home:add-obsidian-vault", path),
    linkWorkspaceToObsidian: (workspaceId: string, vaultPath: string, relativeTarget?: string) =>
      ipcRenderer.invoke(
        "agentkib:home:link-obsidian-workspace",
        workspaceId,
        vaultPath,
        relativeTarget,
      ),
    unlinkWorkspaceFromObsidian: (workspaceId: string) =>
      ipcRenderer.invoke("agentkib:home:unlink-obsidian-workspace", workspaceId),
    openObsidian: () => ipcRenderer.invoke("agentkib:home:open-obsidian"),
    openWorkspaceInObsidian: (workspaceId: string) =>
      ipcRenderer.invoke("agentkib:home:open-obsidian-workspace", workspaceId),
  }),
}) satisfies DesktopApi;

contextBridge.exposeInMainWorld("agentkibDesktop", desktopApi);
contextBridge.exposeInMainWorld(
  "desktopConversation",
  Object.freeze({
    request: (path, body, requestId) =>
      requestId === undefined
        ? ipcRenderer.invoke("agentkib:conversation:request", path, body)
        : ipcRenderer.invoke("agentkib:conversation:request", path, body, requestId),
    cancelRead: (requestId) => ipcRenderer.invoke("agentkib:conversation:cancel-read", requestId),
    upload: (input) => ipcRenderer.invoke("agentkib:conversation:upload", input),
    subscribe: (sessionId, cursor, requestId, claudeUpdates) =>
      claudeUpdates === true
        ? ipcRenderer.invoke("agentkib:conversation:subscribe", sessionId, cursor, requestId, true)
        : requestId === undefined
          ? ipcRenderer.invoke("agentkib:conversation:subscribe", sessionId, cursor)
          : ipcRenderer.invoke("agentkib:conversation:subscribe", sessionId, cursor, requestId),
    cancelSubscribe: (requestId) =>
      ipcRenderer.invoke("agentkib:conversation:cancel-subscribe", requestId),
    acknowledge: (id, cursor) =>
      ipcRenderer.invoke("agentkib:conversation:acknowledge", id, cursor),
    unsubscribe: (id) => ipcRenderer.invoke("agentkib:conversation:unsubscribe", id),
    onEvent: (listener) => subscribe("agentkib:conversation:event", listener),
    onUnavailable: (listener) => subscribe("agentkib:conversation:unavailable", listener),
    onSendWhileRunningChanged: (listener) =>
      subscribe("agentkib:conversation:send-while-running-changed", listener),
    onControlChanged: (listener) =>
      subscribe<{ sessionId: string; notificationId: string }>(
        "agentkib:conversation:control-changed",
        ({ sessionId, notificationId }) => {
          try {
            listener(sessionId);
          } finally {
            void ipcRenderer
              .invoke("agentkib:conversation:acknowledge-control", notificationId)
              .catch(() => {});
          }
        },
      ),
  } satisfies DesktopConversationApi),
);
