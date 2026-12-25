import { desktopReadDelivery } from "./web/read-delivery";
import { conversationCatalogPatch } from "@agentkib/web-client";
import { DesktopAccountService } from "./account/service";
import { detectComputerName } from "./account/computer-name";
import type { DesktopAccountRequest } from "./account/state";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { homedir } from "node:os";
import { WebAccessService, createWebControlState } from "./web/service";
import { scopedSessionReadsEnabled } from "./web/session-scope-rollout";
import { SessionScopeShadow } from "./web/session-scope-shadow";
import {
  ANTIGRAVITY_ACP_DISABLED,
  antigravityAcpEnabled,
} from "@agentkib/backend/antigravity-acp-enabled";
import { nativeApprovalRules } from "@agentkib/backend/approval-rule-providers";
import { LocalRuntimeTrace } from "@agentkib/backend/local-runtime-trace";
import { readQueuedUploadCustody } from "@agentkib/backend/queued-upload-custody";
import { webAdminReply } from "./web/admin-errors";
import { attachHostScopeReplica, catalogScopeReader } from "./web/scope-runtime";
import { acceptanceSession } from "./web/acceptance";
import { ConversationHub } from "./conversation-hub";
import { registerConversationIpc } from "./ipc/conversation";
import { registerArtifactActions } from "./ipc/artifact-actions";
import { readClipboardAttachments } from "./clipboard-attachments";
import { requireRemoteRequest } from "./ipc/remote-validation";
import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  protocol,
  powerMonitor,
  session,
  shell,
  safeStorage,
  type IpcMainInvokeEvent,
} from "electron";
import type { QuotaSnapshot, RefreshJobStatus, SupportedLocale } from "../../src/core/types";
import { RUNTIME_METHODS, type RuntimeHandshakeResult } from "../generated/runtime-protocol";
import {
  DesktopRuntimeHost,
  RuntimeUnavailableError,
  retryRuntimeQueueRead,
  type RuntimeHostStatus,
  type RuntimeHost,
  type RuntimeStopReason,
} from "./runtime-host";
import { RuntimeRouter } from "./runtime-router";
import { resolveRuntimeLoginShell } from "./runtime-login-shell";
import { resolveDesktopRuntimeProfile } from "./application-data-dir";
import { createLocalRuntimeTransport, isRuntimePresence } from "./local-runtime-transport";
import { createUtilityTransport } from "./utility-runtime-transport";
import {
  hrtimeMs,
  LOCAL_RUNTIME_PRESENCE,
  LOCAL_RUNTIME_PRESENCE_CHANGED,
  type LocalRuntimePresence,
} from "@agentkib/backend/local-runtime-ipc";
import { registerRuntimeIpc } from "./ipc/runtime";
import { createIpcRegistrar } from "./ipc/registrar";
import { ElectronNativeShell, resolveNativeShellTrayIcon } from "./native-shell";
import { TraySessionWatcher, traySessionSource, type TraySessionSource } from "./tray-sessions";
import { createSessionNotifications } from "./push/session-notifications";
import { NotificationPolicyStore } from "./push/policy";
import { ElectronRefreshCoordinator } from "./refresh-coordinator";
import { CostObservation, requireLocalCostProvider } from "./cost-observation";
import { NativeMemoryObservation } from "./native-memory-observation";
import {
  NATIVE_MEMORY_CHANGED,
  QUIT_WORK_RESULTS_CHANGED,
  SCHEDULE_CHANGED,
  type AccentThemeId,
  type QuitWorkDecision,
  type QuitWorkPreview,
} from "@agentkib/runtime-protocol";
import type { QuitRequest } from "../api";
import {
  admitRuntimeQuit,
  cancelRuntimeQuit,
  prepareUpdateQuit,
  quitRuntimeDisposition,
  quitWorkConfirmation,
  readDesktopQuitWork,
  registerQuitWorkIpc,
} from "./quit-work-preview";
import { SkillSyncCoordinator } from "./skill-sync-coordinator";
import { StartupBenchmark } from "./startup-benchmark";
import { showStartupFailure } from "./startup-failure";
import { firstCloseDecision } from "./close-behavior";
import { normalizeSystemLocale } from "./native-shell-copy";
import { createNativeQuitConfirmation, quitWithoutRenderer } from "./native-quit-confirmation";
import { createQuitGuard } from "./quit-guard";
import { registerUpdateIpc } from "./app-updates";
import { allowLocalPreviewFraming } from "./live-preview-frames";
import { registerRendererProtocol } from "./renderer-protocol";
import { installDesktopPermissions } from "./desktop-permissions";
import { DesktopLivePreview } from "./desktop-live-preview";
import { DesktopWebLinkPreview } from "./web-link-preview";
import {
  desktopArtifactScheme,
  registerDesktopArtifactProtocol,
} from "./desktop-artifact-protocol";
import {
  optionalCloseBehavior,
  optionalPositiveInteger,
  optionalString,
  requireAccentThemePreference,
  requireAppIconPreference,
  requireBoolean,
  initialMainWindowHash,
  requireMainWindowRequest,
  requireObject,
  requirePositiveInteger,
  requireSidebarWidthPreference,
  requireString,
  requireText,
  requireThemePreference,
} from "./ipc/validation";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
  desktopArtifactScheme,
]);

const isDevelopmentApp = process.env.AGENTKIB_DEV === "1" || !app.isPackaged;
const updatesManagedByStore = process.windowsStore === true;
const devServerUrl = process.env.ELECTRON_RENDERER_URL ?? process.env.VITE_DEV_SERVER_URL;
const desktopLivePreview = new DesktopLivePreview();
const appDisplayName = isDevelopmentApp ? "AgentKib Dev" : "AgentKib";
const appFlavor = isDevelopmentApp ? "ai.agentkib.dev" : "ai.agentkib";
app.setName(appDisplayName);
const electronDataPath =
  process.env.AGENTKIB_BENCHMARK_USER_DATA ??
  path.join(app.getPath("appData"), appFlavor, "electron");
app.setPath("userData", electronDataPath);
app.setPath("sessionData", electronDataPath);

let mainWindow: BrowserWindow | undefined;
let systemSuspended = false;
let screenLocked = false;
let nativeShell: ElectronNativeShell | undefined;
/** Keeps the menu bar icon's counts; see TraySessionWatcher for when it reads the catalog. */
let traySessions: TraySessionWatcher | undefined;
let sessionNotifications: ReturnType<typeof createSessionNotifications> | undefined;
let viewingSession: string | null = null;
let notificationLocale: SupportedLocale = "en-US";
let sessionSource: TraySessionSource | undefined;
let refreshCoordinator: ElectronRefreshCoordinator | undefined;
let skillSyncCoordinator: SkillSyncCoordinator | undefined;
let runtimeHost: RuntimeHost | undefined;
let accountService: DesktopAccountService | undefined;
/** The account whose logins the web services last checked their bound pairings against. */
let checkedAccountId: string | undefined;
let webAccess: WebAccessService | undefined;
let lanWebAccess: WebAccessService | undefined;
let webRequestTrace: LocalRuntimeTrace | undefined;
let conversationHub: ConversationHub | undefined;
let runtimeHandshake: RuntimeHandshakeResult | undefined;
let usesSharedRuntime = false;
let runtimePresence: LocalRuntimePresence | undefined;
let shutdownStarted = false;
let quitApproved = false;
let quitWorkPreparing = false;
let pendingQuitRequest: QuitRequest | undefined;
let quitWorkDecision: QuitWorkDecision | undefined;
let quitAllowsUnconfirmed = false;
let shutdownReason: RuntimeStopReason | undefined;
let closeBehavior: "minimize-to-tray" | "quit" | undefined;
let appIconPreference: "white" | "black" = "white";
let applicationInitialized = false;
let applicationInitialization: Promise<void> | undefined;
let ipcHandlersRegistered = false;
let closePromptOpen = false;
let rendererUnresponsive = false;
const startupBenchmark = new StartupBenchmark(() => {
  quitApproved = true;
});
const { handle, forward } = createIpcRegistrar({ assertTrustedRenderer, runtime: requireRuntime });
const costObservation = new CostObservation(requireRuntime);
const nativeMemoryObservation = new NativeMemoryObservation(requireRuntime);

const confirmNativeQuit = createNativeQuitConfirmation(
  () => notificationLocale,
  (options) => dialog.showMessageBox(options),
);
const quitGuard = createQuitGuard({
  onTimeout: () =>
    process.stderr.write("AgentKib renderer did not acknowledge the quit request.\n"),
});

// Keep the desktop window comfortably above the renderer's 1024px compact breakpoint.
// 1280px is Tailwind's default `xl` breakpoint and leaves room for the desktop layout.
const MAIN_WINDOW_MIN_WIDTH = 1280;

interface ElectronRuntimeInfo {
  close_behavior?: "minimize-to-tray" | "quit";
  app_icon_preference?: "white" | "black";
  theme_preference?: "system" | "light" | "dark";
  accent_theme_preference?: AccentThemeId | null;
  sidebar_width_preference?: number | null;
  effective_theme?: "light" | "dark";
  effective_locale?: SupportedLocale;
  quota_auto_refresh_enabled?: boolean;
  local_auto_refresh_enabled?: boolean;
}

if (updatesManagedByStore && process.argv.includes("--agentkib-store-runtime")) {
  void app
    .whenReady()
    .then(startStoreRuntime)
    .then(
      () => app.exit(0),
      () => app.exit(1),
    );
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });
  app.whenReady().then(startApplication).catch(handleStartupFailure);
}

app.on("activate", () => {
  if (!applicationInitialized) return;
  if (!mainWindow || mainWindow.isDestroyed()) void createMainWindow();
  else showMainWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (shutdownStarted || !runtimeHost) return;
  if (!quitApproved) {
    event.preventDefault();
    requestRendererQuitGuard();
    return;
  }
  event.preventDefault();
  shutdownStarted = true;
  accountService?.shutdown();
  refreshCoordinator?.stop();
  skillSyncCoordinator?.stop();
  applyRuntimeClientRole();
  traySessions?.stop();
  nativeShell?.destroy();
  void (async () => {
    try {
      // Ends the phones' Live Activities while the relay still runs.
      await sessionNotifications?.stop();
      await Promise.allSettled([webAccess?.dispose(), lanWebAccess?.dispose()]);
    } finally {
      await Promise.all([
        runtimeHost?.stop(
          quitRuntimeDisposition(quitWorkDecision, shutdownReason, quitAllowsUnconfirmed),
        ),
        webRequestTrace?.close(),
      ]);
    }
  })().finally(() => app.quit());
});

nativeTheme.on("updated", () => {
  if (process.platform !== "darwin" && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitleBarOverlay(mainWindowTitleBarOverlay());
  }
  sendRendererEvent("agentkib:theme-changed", nativeTheme.shouldUseDarkColors ? "dark" : "light");
});

function runtimeEnvironment(
  shared: Awaited<ReturnType<typeof resolveDesktopRuntimeProfile>>["shared"],
  webDataDir: string,
) {
  const hostAttachmentDirs = new Set([path.join(webDataDir, "attachments")]);
  if (shared)
    // Stable and Dev can attach to the same runtime while keeping their web data separate.
    for (const flavor of ["ai.agentkib", "ai.agentkib.dev"])
      hostAttachmentDirs.add(
        path.join(app.getPath("appData"), flavor, "electron", "web", "attachments"),
      );
  return {
    AGENTKIB_APP_FLAVOR: shared ? "ai.agentkib" : appFlavor,
    AGENTKIB_APP_NAME: shared ? "AgentKib" : appDisplayName,
    ...(shared ? { AGENTKIB_LEGACY_DEV_DATA_DIR: shared.legacyDevDataDir } : {}),
    AGENTKIB_APP_VERSION: app.getVersion(),
    AGENTKIB_HOST_ATTACHMENTS_DIRS: JSON.stringify([...hostAttachmentDirs]),
    AGENTKIB_LOCALE: normalizeSystemLocale(app.getLocale()),
    AGENTKIB_SYSTEM_THEME: nativeTheme.shouldUseDarkColors ? "dark" : "light",
    AGENTKIB_QUOTA_SIDECAR: resolveQuotaSidecar(),
    AGENTKIB_CLAUDE_PLUGIN_DIR: app.isPackaged
      ? path.join(process.resourcesPath, "claude-bridge")
      : path.resolve(__dirname, "../build/claude-bridge"),
    AGENTKIB_DSH_PLUGIN_DIR: app.isPackaged
      ? path.join(process.resourcesPath, "dsh-bridge")
      : path.resolve(__dirname, "../build/dsh-bridge"),
  };
}

async function startStoreRuntime(): Promise<void> {
  const { dataDir, shared } = await resolveDesktopRuntimeProfile(
    process.env,
    process.platform,
    false,
  );
  if (!shared) throw new Error("Windows Store runtime requires a shared profile");
  const backend = createRequire(__filename)(
    path.join(__dirname, "backend.cjs"),
  ) as typeof import("../backend-entry");
  const environment = {
    ...process.env,
    ...runtimeEnvironment(shared, path.join(electronDataPath, "web")),
  };
  try {
    await backend.startLocalService(shared.root, dataDir, environment);
  } catch (error) {
    if (!(error instanceof Error && error.message === "session-managed-by-another-runtime"))
      throw error;
  }
}

async function startApplication(): Promise<void> {
  startupBenchmark.mark("app-ready");
  installDesktopPermissions(app, () => mainWindow?.webContents, devServerUrl);
  const runtimeLoginShell = resolveRuntimeLoginShell(process.env);
  await registerRendererProtocol(desktopLivePreview);
  registerDesktopArtifactProtocol(protocol, () => webAccess?.desktopArtifactOrigin());
  allowLocalPreviewFraming(
    session.defaultSession,
    (contents) => !!mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents,
    (parent, destination) => {
      if (devServerUrl) return parent.parent === null;
      return (
        parent.parent?.parent === null && desktopLivePreview.allowsFrame(parent.url, destination)
      );
    },
  );

  const profile = await resolveDesktopRuntimeProfile(
    process.env,
    process.platform,
    isDevelopmentApp,
  );
  const shared = profile.shared;
  usesSharedRuntime = shared !== undefined;
  webRequestTrace = new LocalRuntimeTrace(profile.dataDir);
  const webDataDir = path.join(electronDataPath, "web");
  notificationLocale = normalizeSystemLocale(app.getLocale());
  const notificationPolicy = new NotificationPolicyStore(webDataDir);
  await notificationPolicy.initialize();
  const loginShell = await runtimeLoginShell;
  if (loginShell.failure)
    webRequestTrace.record({ kind: "runtime-shell-environment", reason: loginShell.failure });
  const typescriptHost = new DesktopRuntimeHost({
    executablePath: path.join(__dirname, "backend.cjs"),
    clientVersion: app.getVersion(),
    createTransport: shared
      ? (options) =>
          createLocalRuntimeTransport(options, {
            root: shared.root,
            dataDir: profile.dataDir,
            electronPath: process.execPath,
            confirmReplacement: async (preview, signal) => {
              const decision = await confirmNativeQuit(preview, signal);
              if (!decision && !signal.aborted && !applicationInitialized) {
                quitApproved = true;
                app.quit();
              }
              return decision;
            },
          })
      : createUtilityTransport,
    environment: { ...loginShell.environment, ...runtimeEnvironment(shared, webDataDir) },
  });
  const selectedRuntimeHost: RuntimeHost = new RuntimeRouter(typescriptHost, profile.dataDir);
  runtimeHost = selectedRuntimeHost;
  // 本机与 LAN 两个 Web 服务共用同一个 runtime 与控制栅栏，只有传输和数据目录不同。
  const sharedControl = createWebControlState();
  const scopeReplica = attachHostScopeReplica(selectedRuntimeHost, requestWhenRuntimeReady, () => {
    sharedControl.claudeScheduler?.authorizationChanged();
    conversationHub?.scopesChanged();
  });
  const scopeShadow = new SessionScopeShadow({
    runtime: () => runtimeHandshake,
    watermark: () => scopeReplica()?.watermark(),
    request: (params) => typescriptHost.requestScopeShadow(params),
    record: (event) => webRequestTrace?.record(event),
  });
  selectedRuntimeHost.on("ready", (handshake: RuntimeHandshakeResult) => {
    runtimeHandshake = handshake;
    observeVisibleWorker();
    sharedControl.claudeScheduler?.wake();
    startupBenchmark.setRuntimePid(handshake.pid);
    startupBenchmark.mark("runtime-handshake");
    refreshCoordinator?.setRuntimeAvailable(true);
    costObservation.setRuntimeAvailable(true);
    nativeMemoryObservation.setRuntimeAvailable(true);
    applyRuntimeClientRole();
    traySessions?.refresh(0);
    void initializeRuntimeServices().catch((error: unknown) => {
      process.stderr.write(`AgentKib runtime services failed: ${String(error)}\n`);
    });
  });
  selectedRuntimeHost.on("state", (status: RuntimeHostStatus) => {
    sendRendererEvent("agentkib:runtime:status", status);
  });
  selectedRuntimeHost.on("exit", ({ expected }: { expected: boolean }) => {
    runtimeHandshake = undefined;
    runtimePresence = undefined;
    applyRuntimeClientRole();
    costObservation.setRuntimeAvailable(false);
    nativeMemoryObservation.setRuntimeAvailable(false);
    conversationHub?.unavailable();
    webAccess?.runtimeUnavailable();
    lanWebAccess?.runtimeUnavailable();
    if (!expected) refreshCoordinator?.setRuntimeAvailable(false);
  });
  selectedRuntimeHost.on("restart-error", (error: unknown) => {
    process.stderr.write(`AgentKib runtime restart failed: ${String(error)}\n`);
  });
  selectedRuntimeHost.on("crash-loop", (error: Error) => {
    process.stderr.write(`AgentKib runtime entered a crash loop: ${error.message}\n`);
  });
  conversationHub = new ConversationHub((method, params) => {
    if (!runtimeHandshake) return Promise.reject(new Error("runtime_unavailable"));
    return requireRuntime().request(method, params);
  });
  selectedRuntimeHost.on("notification", (method: string, params: unknown) => {
    if (method === LOCAL_RUNTIME_PRESENCE_CHANGED && usesSharedRuntime) {
      if (isRuntimePresence(params)) {
        runtimePresence = params;
        applyRuntimeClientRole();
      }
    } else if (method === SCHEDULE_CHANGED) sharedControl.claudeScheduler?.wake();
    else if (method === NATIVE_MEMORY_CHANGED)
      sendRendererEvent("agentkib:native-memory-changed", {});
    else if (method === QUIT_WORK_RESULTS_CHANGED)
      sendRendererEvent("agentkib:home:quit-work-results-changed", {});
    else if (method === "quota.updated") sendRendererEvent("agentkib:quota-updated", params);
    else if (method === "quota.costUpdated")
      sendRendererEvent("agentkib:local-cost-updated", params);
    else conversationHub?.notification(method, params);
  });
  selectedRuntimeHost.on("request-completed", (method: string) => {
    const workspaceChanged = new Set<string>([
      RUNTIME_METHODS.addWorkspace,
      RUNTIME_METHODS.excludeWorkspace,
      RUNTIME_METHODS.restoreExcludedWorkspace,
    ]).has(method);
    if (workspaceChanged) sharedControl.claudeScheduler?.authorizationChanged();
    if (
      workspaceChanged ||
      method === RUNTIME_METHODS.clearSessionIndex ||
      method === RUNTIME_METHODS.setSessionIndexEnabled
    )
      conversationHub?.scopesChanged();
  });
  // Read again after a while, so a rename in system settings reaches the phones.
  let computerNameRead: { at: number; name: Promise<string | undefined> } | undefined;
  const computerName = () => {
    if (!computerNameRead || Date.now() - computerNameRead.at >= 10 * 60_000)
      computerNameRead = { at: Date.now(), name: detectComputerName() };
    return computerNameRead.name;
  };
  const sharedWebOptions = {
    readQueuedUploadCustody: (pins) => readQueuedUploadCustody(profile.dataDir, pins),
    traceRequest: webRequestTrace.record.bind(webRequestTrace),
    scopeShadow,
    scopeRuntime: () => runtimeHandshake,
    scopedSessionReads: () => scopedSessionReadsEnabled(webDataDir),
    notificationPolicy,
    onNotificationRead: (sessionId, resultId) =>
      sessionNotifications?.desktop.acknowledge(sessionId, resultId),
    approvalRules: nativeApprovalRules,
    historyRequest: requestWhenRuntimeReady,
    sendWhileRunningPreference: (params) =>
      requestWhenRuntimeReady(RUNTIME_METHODS.sendWhileRunningPreference, params),
    computerName,
    conversationHub,
    desktopOrigin: devServerUrl ? new URL(devServerUrl).origin : "app://bundle",
    sharedControl,
    scopeReplica,
    receiptRequest: (params) => requestWhenRuntimeReady(RUNTIME_METHODS.controlReceipt, params),
    workspaceRequest: () =>
      requestWhenRuntimeReady<{ id: string; name: string; path: string }[]>(
        RUNTIME_METHODS.listWorkspaces,
        {},
      ),
    sessionRequest: (params) => requestWhenRuntimeReady(RUNTIME_METHODS.sessionRequest, params),
    readDelivery: desktopReadDelivery(profile.dataDir, selectedRuntimeHost, () => runtimeHandshake),
    supportsCatalogScope: true,
    catalogRegistry: () => catalogScopeReader(runtimeHandshake, scopeReplica()),
    verifiedCodex: process.platform === "darwin",
    verifiedClaudeManaged: process.platform === "darwin",
    enableClaudeScheduler: process.platform === "darwin",
    enableSerialSessionScheduler: true,
    verifiedAntigravityManaged: true,
    disabledSessionProviders: antigravityAcpEnabled(process.env)
      ? undefined
      : { antigravity: ANTIGRAVITY_ACP_DISABLED },
    verifiedDshFollower: process.platform === "darwin",
    verifiedDevinManaged: true,
    accountSessions: () => {
      if (!accountService) return Promise.reject(new Error("account_unavailable"));
      return accountService.liveSessions();
    },
  } satisfies Partial<ConstructorParameters<typeof WebAccessService>[0]>;
  webAccess = new WebAccessService({
    ...sharedWebOptions,
    account: {
      signedIn: () => accountService?.signedIn ?? false,
      accountId: () => accountService?.accountId,
      ensureDeviceOwner: async (id) => {
        if (id && !accountService) throw new Error("account_login_required");
        await accountService?.ensureDeviceOwner(id);
      },
      registerDevice: (input) => {
        if (!accountService) throw new Error("account_login_required");
        return accountService.registerDevice(input);
      },
    },
    onPairingRequested: showMainWindow,
    bundledFrpcPath: app.isPackaged
      ? path.join(process.resourcesPath, "bin", process.platform === "win32" ? "frpc.exe" : "frpc")
      : path.resolve(
          app.getAppPath(),
          "build/frpc",
          process.platform === "win32" ? "frpc.exe" : "frpc",
        ),
    createRelayCsr: (params) =>
      requestWhenRuntimeReady<{ csrPem: string }>(RUNTIME_METHODS.relayCreateCsr, params),
    acceptanceSessionId: acceptanceSession(process.env),
    dataDir: webDataDir,
    staticDir: app.isPackaged
      ? path.join(process.resourcesPath, "web")
      : path.resolve(app.getAppPath(), "../web/dist"),
  });
  if (usesSharedRuntime) webAccess.setSharedRuntimePrimary(false);
  accountService = new DesktopAccountService({
    directory: path.join(electronDataPath, "account"),
    storage:
      process.platform === "darwin"
        ? {
            // Keychain access may require user interaction. Keep it off the main thread.
            available: () => safeStorage.isAsyncEncryptionAvailable(),
            encrypt: (value) => safeStorage.encryptStringAsync(value),
            decrypt: async (value) => (await safeStorage.decryptStringAsync(value)).result,
          }
        : {
            available: () =>
              safeStorage.isEncryptionAvailable() &&
              (process.platform !== "linux" ||
                safeStorage.getSelectedStorageBackend() !== "basic_text"),
            encrypt: (value) => safeStorage.encryptString(value),
            decrypt: (value) => safeStorage.decryptString(value),
          },
    openExternal: (url) => shell.openExternal(url),
    pauseRemote: () => webAccess!.request({ operation: "relay-stop" }),
    identity: () => webAccess!.accountIdentity(),
    bindIdentity: (id) => webAccess!.bindAccountIdentity(id),
    prepareIdentityClaim: (id) => webAccess!.prepareAccountClaim(id),
    computerName,
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.webContents.send("agentkib:account:status", status);
      nativeShell?.sendToPopover("agentkib:account:status", status);
      if (status.phase === "signed-in")
        void webAccess?.updateOfficialRelayAccount(true).catch(() => undefined);
      if (status.phase === "signed-out" && status.error === "account_login_required")
        void webAccess?.updateOfficialRelayAccount(false).catch(() => undefined);
      // Signing in to another account ends the phones bound to the previous one.
      const accountId = status.account?.id;
      if (accountId && accountId !== checkedAccountId) {
        checkedAccountId = accountId;
        for (const service of [webAccess, lanWebAccess])
          void service?.checkAccountBindings().catch(() => undefined);
      }
    },
  });
  // Account network availability must not delay local conversations or window startup.
  void accountService.initialize().catch(() => {
    process.stderr.write("AgentKib account initialization failed\n");
  });
  await webAccess.initialize();
  lanWebAccess = new WebAccessService({
    ...sharedWebOptions,
    mode: "lan",
    dataDir: path.join(electronDataPath, "web-lan"),
    staticDir: "",
  });
  if (usesSharedRuntime) lanWebAccess.setSharedRuntimePrimary(false);
  await lanWebAccess.initialize();
  registerConversationIpc({ service: webAccess, hub: conversationHub, assertTrustedRenderer });
  registerArtifactActions(handle, () => mainWindow, webAccess);
  sessionSource = traySessionSource(
    webAccess,
    conversationHub,
    async () =>
      !!runtimeHandshake &&
      (
        await requireRuntime().request<{ session_index_enabled?: boolean }>(
          RUNTIME_METHODS.runtimeInfo,
          {},
        )
      ).session_index_enabled === true,
  );
  sessionNotifications = createSessionNotifications(selectedRuntimeHost, {
    policy: notificationPolicy,
    remote: webAccess,
    workerStatus: (sessionIds, kind) =>
      requestWhenRuntimeReady(RUNTIME_METHODS.sessionRequest, {
        host: { request: { operation: "notification-worker-status", sessionIds, kind } },
      }),
    trace: webRequestTrace.record.bind(webRequestTrace),
    computerName,
    locale: () => notificationLocale,
    isViewing: (id) => id === viewingSession && mainWindow?.isFocused() === true && !screenLocked,
    open: (id) => openMainWindowAt({ page: "sessions", session_id: id }),
    handle,
    observeSession: (event, id) => {
      if (event.sender !== mainWindow?.webContents) return;
      viewingSession = id;
      observeVisibleWorker();
    },
    refreshCatalog: () => traySessions?.refresh(0),
  });
  traySessions = new TraySessionWatcher(
    sessionSource,
    (status) => nativeShell?.setSessionStatus(status),
    {
      onSessions: sessionNotifications.update,
      keepFollowing: sessionNotifications.keepFollowing,
    },
  );
  conversationHub.on("catalog-invalidated", (event) =>
    traySessions?.otherObserverChanged(conversationCatalogPatch(event.payload)),
  );
  conversationHub.on("unavailable", () => traySessions?.restart());
  webAccess.onControlChanged(() => {
    sessionNotifications?.refresh();
    if (!conversationHub?.hasCatalogObserver() || sessionNotifications?.desktop.hasDelivered)
      traySessions?.refresh();
  });
  registerApplicationIpc(profile.dataDir);
  refreshCoordinator = new ElectronRefreshCoordinator({
    runtime: requireRuntime,
    loadQuotaSchedule: async () =>
      JSON.parse(await readFile(path.join(electronDataPath, "refresh-state.json"), "utf8")),
    saveQuotaSchedule: async (state) => {
      await mkdir(electronDataPath, { recursive: true });
      const destination = path.join(electronDataPath, "refresh-state.json");
      await writeFile(`${destination}.tmp`, JSON.stringify(state), { mode: 0o600 });
      await rename(`${destination}.tmp`, destination);
    },
    isMainWindowVisible: () =>
      Boolean(
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized(),
      ),
    onStatus: emitElectronRefreshState,
    onQuotaSnapshot: (snapshot: QuotaSnapshot) =>
      sendRendererEvent("agentkib:quota-updated", snapshot),
  });
  skillSyncCoordinator = new SkillSyncCoordinator({
    runtime: requireRuntime,
    onState: (state) => sendRendererEvent("agentkib:skills:sync-state-changed", state),
  });
  applyRuntimeClientRole();
  const updatePowerActivity = () => {
    observeVisibleWorker();
    const paused = systemSuspended || screenLocked;
    const active = !paused && Boolean(mainWindow?.isVisible() && !mainWindow?.isMinimized());
    costObservation.setActive(active);
    nativeMemoryObservation.setActive(active);
    refreshCoordinator?.setSuspended(paused);
    skillSyncCoordinator?.setSuspended(paused);
    sendRendererEvent("agentkib:window-activity", active);
    if (!paused) void lanWebAccess?.checkLanAddress();
  };
  powerMonitor.on("suspend", () => {
    typescriptHost.notifyPower("suspend", hrtimeMs());
    systemSuspended = true;
    void webAccess?.suspendRelay();
    updatePowerActivity();
  });
  powerMonitor.on("lock-screen", () => {
    screenLocked = true;
    updatePowerActivity();
  });
  powerMonitor.on("resume", () => {
    typescriptHost.notifyPower("resume", hrtimeMs());
    systemSuspended = false;
    sharedControl.claudeScheduler?.wake();
    void webAccess?.resumeRelay();
    updatePowerActivity();
  });
  powerMonitor.on("unlock-screen", () => {
    screenLocked = false;
    updatePowerActivity();
  });
  startupBenchmark.mark("runtime-spawn");
  void selectedRuntimeHost.start().catch((error: unknown) => {
    if (!startupBenchmark.enabled) return;
    process.stderr.write(`AgentKib benchmark runtime startup failed: ${String(error)}\n`);
    app.exit(1);
  });
  await createMainWindow();
  applicationInitialized = true;
}

function registerApplicationIpc(dataDir: string): void {
  if (ipcHandlersRegistered) return;
  handle("agentkib:runtime:handshake", () => {
    if (!runtimeHandshake) throw new Error("AgentKib runtime is not ready");
    return runtimeHandshake;
  });
  handle("agentkib:runtime:status", () => {
    return requireRuntime().status;
  });
  handle("agentkib:runtime:retry", async () => {
    await requireRuntime().retry();
  });
  startupBenchmark.registerIpc(handle, () => mainWindow);
  registerRuntimeIpc({
    runtime: requireRuntime,
    mainWindow: () => mainWindow,
    assertTrustedRenderer,
    withRuntimeCapabilities: withElectronRuntimeCapabilities,
    dataDir,
  });
  registerHomeIpc();
  registerShellIpc();
  if (!updatesManagedByStore) {
    nativeAutoUpdater.on("before-quit-for-update", () => {
      shutdownReason ??= "application-update";
      quitApproved = true;
    });
  }
  registerUpdateIpc(handle, isDevelopmentApp, updatesManagedByStore, () =>
    prepareUpdateQuit(admitDesktopQuit, () => shutdownStarted),
  );
  ipcHandlersRegistered = true;
}

async function initializeRuntimeServices(): Promise<void> {
  if (applicationInitialization) return applicationInitialization;

  applicationInitialization = (async () => {
    const runtime = await requireRuntime().request<ElectronRuntimeInfo>(
      RUNTIME_METHODS.runtimeInfo,
      {},
    );
    startupBenchmark.mark("runtime-info");
    if (runtime.effective_locale) notificationLocale = runtime.effective_locale;
    closeBehavior = runtime.close_behavior;
    appIconPreference = runtime.app_icon_preference ?? "white";
    applyApplicationIcon(appIconPreference);
    if (runtime.theme_preference) nativeTheme.themeSource = runtime.theme_preference;
    else if (runtime.effective_theme) nativeTheme.themeSource = runtime.effective_theme;

    if (!nativeShell) {
      nativeShell = new ElectronNativeShell({
        mainWindow: () => mainWindow,
        preloadPath: path.join(__dirname, "preload.cjs"),
        rendererUrl,
        trayIconPath: resolveNativeShellTrayIcon(),
        locale: runtime.effective_locale ?? normalizeSystemLocale(app.getLocale()),
        showMainWindow,
        requestQuit: requestRendererQuitGuard,
        onPopoverShown: () => traySessions?.refresh(0),
      });
      nativeShell.create();
      if (traySessions) nativeShell.setSessionStatus(traySessions.status);
    }
    traySessions?.start();
    refreshCoordinator?.start();
    skillSyncCoordinator?.start();
  })();

  try {
    await applicationInitialization;
  } catch (error) {
    applicationInitialization = undefined;
    throw error;
  }
}

function openMainWindowAt(navigation?: ReturnType<typeof requireMainWindowRequest>): void {
  if (shutdownStarted) return;
  if (!mainWindow || mainWindow.isDestroyed())
    return void createMainWindow(navigation).catch(() => undefined);
  if (nativeShell) nativeShell.openMainWindow(navigation);
  else {
    showMainWindow();
    if (navigation) mainWindow.webContents.send("agentkib:navigate", navigation);
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (process.platform === "darwin") app.dock?.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function requestRendererQuitGuard(): void {
  if (confirmNativeQuit.isOpen()) return;
  if (quitWorkPreparing || (pendingQuitRequest?.ticket && !rendererUnresponsive)) {
    showMainWindow();
    return;
  }
  quitWorkPreparing = true;
  void quitWork()
    .then((request) => {
      if (quitApproved || shutdownStarted) return;
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      quitGuard.request(
        window && {
          isAlive: () => !window.isDestroyed() && !window.webContents.isCrashed(),
          isUnresponsive: () => rendererUnresponsive,
          show: showMainWindow,
          sendQuitRequest: () => {
            pendingQuitRequest = request;
            window.webContents.send("agentkib:quit-requested", request);
          },
        },
        () => {
          pendingQuitRequest = undefined;
          void quitWithoutRenderer(
            request,
            quitWork,
            confirmNativeQuit,
            (decision, allowUnconfirmed) => approveDesktopQuit(decision, true, allowUnconfirmed),
          ).catch(() =>
            process.stderr.write(
              "AgentKib quit was deferred because work could not be verified.\n",
            ),
          );
        },
      );
    })
    .finally(() => {
      quitWorkPreparing = false;
    });
}
async function quitWork(): Promise<QuitRequest> {
  if (!runtimeHandshake) return { work: [] };
  return readDesktopQuitWork({
    ...(usesSharedRuntime && {
      peers: async () =>
        (await requireRuntime().request<LocalRuntimePresence>(LOCAL_RUNTIME_PRESENCE, {})).peers,
    }),
    prepare: () => requireRuntime().request<QuitWorkPreview>(RUNTIME_METHODS.quitWorkPrepare, {}),
    catalog: async () => (await sessionSource?.readSessions())?.sessions,
    record: (event) => webRequestTrace?.record(event),
  });
}
const admitDesktopQuit = (ticket?: string, allowUnconfirmed = false) =>
  runtimeHandshake && admitRuntimeQuit(requireRuntime(), true, { ticket, allowUnconfirmed });
async function approveDesktopQuit(
  decision?: QuitWorkDecision,
  userQuit = false,
  allowUnconfirmed = false,
): Promise<void> {
  if (quitApproved || shutdownStarted) return;
  const release = await admitDesktopQuit(decision?.ticket, allowUnconfirmed);
  quitWorkDecision = decision;
  quitAllowsUnconfirmed = allowUnconfirmed;
  if (userQuit) shutdownReason = "user-quit";
  pendingQuitRequest = undefined;
  quitApproved = true;
  app.quit();
  if (!shutdownStarted) {
    quitApproved = false;
    quitWorkDecision = shutdownReason = undefined;
    quitAllowsUnconfirmed = false;
    if (release) await release();
  }
}

function applyRuntimeClientRole(): void {
  const ready = !shutdownStarted && runtimeHandshake !== undefined;
  const primary = ready && (!usesSharedRuntime || runtimePresence?.primary === true);
  refreshCoordinator?.setAutomaticEnabled(primary);
  skillSyncCoordinator?.setRuntimeAvailable(primary);
  if (usesSharedRuntime) {
    webAccess?.setSharedRuntimePrimary(primary);
    lanWebAccess?.setSharedRuntimePrimary(primary);
  }
}

function withElectronRuntimeCapabilities(runtime: unknown): unknown {
  if (runtime === null || typeof runtime !== "object" || Array.isArray(runtime)) return runtime;
  const enriched = { ...(runtime as Record<string, unknown>) };
  enriched.app_name = appDisplayName;
  enriched.app_version = app.getVersion();
  enriched.app_channel = isDevelopmentApp ? "development" : "stable";
  enriched.updates_enabled = !isDevelopmentApp && !updatesManagedByStore;
  enriched.updates_managed_by_store = updatesManagedByStore;
  enriched.tray_available = nativeShell?.trayAvailable ?? false;
  if (enriched.theme_preference === "system") {
    enriched.effective_theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  }
  return enriched;
}

function emitElectronRefreshState(status: RefreshJobStatus): void {
  sendRendererEvent("agentkib:electron-refresh-state", status);
}

function sendRendererEvent(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

function registerShellIpc(): void {
  new DesktopWebLinkPreview(() =>
    (webAccess?.previewPorts() ?? []).concat(lanWebAccess?.previewPorts() ?? []),
  ).register(handle, () => mainWindow);
  desktopLivePreview.register(
    handle,
    () => mainWindow,
    (port) => webAccess?.previewPorts().includes(port) === false,
  );
  handle("agentkib:paths:display-context", () => ({ homeDirectory: homedir() }));
  handle("agentkib:shell:open-directory", async (_event, title: unknown) => {
    const window = mainWindow;
    if (!window) throw new Error("AgentKib window is not ready");
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory"],
      title: title === undefined ? undefined : requireText(title, "title"),
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle("agentkib:shell:open-external", async (_event, value: unknown) => {
    const target = new URL(requireText(value, "url"));
    if (target.protocol !== "https:" && target.protocol !== "http:")
      throw new Error("Only HTTP(S) external URLs are supported");
    await shell.openExternal(target.toString());
  });
  handle("agentkib:shell:open-files-and-folders-settings", () => {
    const settingsUrl =
      process.platform === "darwin"
        ? "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        : process.platform === "win32"
          ? "ms-settings:privacy-broadfilesystemaccess"
          : undefined;
    if (!settingsUrl) throw new Error("Opening file and folder settings is not supported");
    return shell.openExternal(settingsUrl);
  });
  handle("agentkib:shell:hide-window", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.hide();
  });
  handle("agentkib:shell:open-main", (_event, request: unknown) =>
    openMainWindowAt(request === undefined ? undefined : requireMainWindowRequest(request)),
  );
  handle("agentkib:shell:popover-height", (event, height: unknown) => {
    if (typeof height !== "number") throw new TypeError("height must be a number");
    nativeShell?.resizePopover(event.sender, height);
  });
  handle("agentkib:shell:popover-material", () => nativeShell?.activePopoverMaterial() ?? "solid");
  handle("agentkib:shell:quit", async (event, input: unknown) => {
    const trusted =
      event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame;
    const confirmed = quitWorkConfirmation(pendingQuitRequest, input, trusted);
    quitGuard.acknowledged();
    await approveDesktopQuit(
      confirmed,
      trusted,
      trusted && pendingQuitRequest?.reason !== undefined,
    );
  });
  handle("agentkib:shell:cancel-quit", (event, ticket: unknown) => {
    if (
      event.sender === mainWindow?.webContents &&
      event.senderFrame === event.sender.mainFrame &&
      ticket === pendingQuitRequest?.ticket
    ) {
      pendingQuitRequest = undefined;
      if (runtimeHandshake) return cancelRuntimeQuit(requireRuntime());
    }
  });
  ipcMain.on("agentkib:quit-acknowledged", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    quitGuard.acknowledged();
  });
  handle("agentkib:settings:set-close-behavior", (_event, value: unknown) => {
    const next = optionalCloseBehavior(value);
    closeBehavior = next;
    return requireRuntime().request(RUNTIME_METHODS.setCloseBehavior, { value: next ?? null });
  });
  forward(
    "agentkib:settings:set-quit-resume-preference",
    RUNTIME_METHODS.setQuitResumePreference,
    (value: unknown) => ({ value: requireBoolean(value, "value") }),
  );
  handle("agentkib:settings:set-locale", (_event, preference: unknown) => {
    return requireRuntime()
      .request<ElectronRuntimeInfo>(RUNTIME_METHODS.setLocale, {
        preference: requireString(preference, "preference"),
      })
      .then((runtime) => {
        if (runtime.effective_locale) {
          notificationLocale = runtime.effective_locale;
          nativeShell?.setLocale(runtime.effective_locale);
        }
        return withElectronRuntimeCapabilities(runtime);
      });
  });
  handle("agentkib:settings:set-theme", (_event, preference: unknown) => {
    const next = requireThemePreference(preference);
    nativeTheme.themeSource = next;
    return requireRuntime()
      .request(RUNTIME_METHODS.setThemePreference, { preference: next })
      .then(withElectronRuntimeCapabilities);
  });
  handle("agentkib:settings:set-accent-theme", (_event, preference: unknown) => {
    const next = requireAccentThemePreference(preference);
    return requireRuntime()
      .request(RUNTIME_METHODS.setAccentThemePreference, { preference: next })
      .then(withElectronRuntimeCapabilities);
  });
  handle("agentkib:settings:set-app-icon", (_event, preference: unknown) => {
    const next = requireAppIconPreference(preference);
    return requireRuntime()
      .request(RUNTIME_METHODS.setAppIconPreference, { preference: next })
      .then((runtime) => {
        appIconPreference = next;
        applyApplicationIcon(appIconPreference);
        return withElectronRuntimeCapabilities(runtime);
      });
  });
  handle("agentkib:settings:set-sidebar-width", (_event, preference: unknown) => {
    const next = requireSidebarWidthPreference(preference);
    return requireRuntime()
      .request(RUNTIME_METHODS.setSidebarWidthPreference, { preference: next })
      .then(withElectronRuntimeCapabilities);
  });
}

function registerHomeIpc(): void {
  ipcMain.handle("agentkib:account:request", (event, input: unknown) => {
    assertTrustedRenderer(event);
    const fromMainWindow =
      !!mainWindow &&
      event.sender === mainWindow.webContents &&
      event.senderFrame === mainWindow.webContents.mainFrame;
    // The menu bar popover only reads the status, so read states follow the same account.
    const statusFromPopover =
      !!nativeShell?.ownsWebContents(event.sender) &&
      event.senderFrame === event.sender.mainFrame &&
      isAccountStatusRequest(input);
    if (!fromMainWindow && !statusFromPopover) throw new Error("account_untrusted_renderer");
    if (!accountService) throw new Error("account_unavailable");
    return accountService.request(input as DesktopAccountRequest);
  });
  handle("agentkib:clipboard:attachment-files", async (event) => {
    if (
      process.platform !== "darwin" ||
      event.senderFrame !== event.sender.mainFrame ||
      !event.sender.isFocused()
    )
      return undefined;
    if (!(await clipboard.has("text/uri-list"))) return undefined;
    return readClipboardAttachments(await clipboard.read());
  });
  ipcMain.handle("agentkib:claude:request", (event, input: unknown) => {
    assertTrustedRenderer(event);
    if (!webAccess) throw new Error("runtime_unavailable");
    return webAccess.localClaude(input);
  });
  forward("agentkib:remote:request", RUNTIME_METHODS.remoteRequest, (input: unknown) =>
    requireRemoteRequest(input),
  );
  handle("agentkib:web:request", (_event, input: unknown) =>
    webAdminReply(() => {
      const request = input as Parameters<WebAccessService["request"]>[0];
      if (request?.target !== undefined && request.target !== "lan")
        throw new Error("invalid_web_target");
      const service = request?.target === "lan" ? lanWebAccess : webAccess;
      if (!service) throw new Error("web_unavailable");
      return service.request(request);
    }),
  );
  handle("agentkib:home:runtime", async () => {
    const runtime = await requireRuntime().request(RUNTIME_METHODS.runtimeInfo, {});
    return withElectronRuntimeCapabilities(runtime);
  });
  registerQuitWorkIpc(forward);
  forward("agentkib:home:workspaces", RUNTIME_METHODS.listWorkspaces);
  forward("agentkib:home:agent-installations", RUNTIME_METHODS.listAgentInstallations);
  forward("agentkib:home:agent-tools", RUNTIME_METHODS.agentToolsStatus, (force: unknown) => ({
    force: force === undefined ? false : requireBoolean(force, "force"),
  }));
  forward(
    "agentkib:home:execute-agent-tool",
    RUNTIME_METHODS.agentToolExecute,
    (agent: unknown, actionId: unknown) => ({
      agent: requireString(agent, "agent"),
      action_id: requireText(actionId, "actionId"),
      confirmed: true,
    }),
  );
  handle("agentkib:home:catalog-assets", (_event, input: unknown) => {
    const value = requireObject(input, "catalog query");
    return requireRuntime().request(RUNTIME_METHODS.searchCatalogAssets, {
      query: value.query === undefined ? "" : requireText(value.query, "query"),
      agent: optionalString(value.agent, "agent"),
      workspaceId: optionalString(value.workspaceId, "workspaceId"),
      limit: optionalPositiveInteger(value.limit, "limit") ?? 500,
    });
  });
  handle("agentkib:home:global-memories", (_event, status: unknown) => {
    if (status !== undefined && !MEMORY_STATUSES.has(requireString(status, "status"))) {
      throw new Error(`Unsupported memory status: ${String(status)}`);
    }
    return requireRuntime().request(RUNTIME_METHODS.listGlobalMemories, { status });
  });
  forward("agentkib:native-memory:list", RUNTIME_METHODS.nativeMemoryList, (query: unknown) =>
    requireObject(query ?? {}, "native memory query"),
  );
  forward("agentkib:native-memory:search", RUNTIME_METHODS.nativeMemorySearch, (query: unknown) =>
    requireObject(query ?? {}, "native memory query"),
  );
  forward("agentkib:native-memory:read", RUNTIME_METHODS.nativeMemoryRead, (fileId: unknown) => ({
    fileId: requireString(fileId, "file ID"),
  }));
  forward("agentkib:native-memory:refresh", RUNTIME_METHODS.nativeMemoryRefresh);
  handle("agentkib:native-memory:observe", (event, active: unknown) =>
    nativeMemoryObservation.observe(event.sender.id, requireBoolean(active, "active")),
  );
  forward("agentkib:home:activity", RUNTIME_METHODS.listActivity, (limit: unknown) => ({
    limit: optionalPositiveInteger(limit, "limit") ?? 200,
  }));
  forward("agentkib:home:scan-roots", RUNTIME_METHODS.listScanRoots);
  forward(
    "agentkib:home:add-scan-root",
    RUNTIME_METHODS.addScanRoot,
    (rootPath: unknown, maxDepth: unknown) => ({
      path: requireString(rootPath, "path"),
      maxDepth: requirePositiveInteger(maxDepth, "maxDepth"),
    }),
  );
  forward("agentkib:home:remove-scan-root", RUNTIME_METHODS.removeScanRoot, (id: unknown) => ({
    id: requireString(id, "id"),
  }));
  handle("agentkib:home:refresh-discovery", (_event, force: unknown, waitForCurrent: unknown) =>
    requireRefreshCoordinator().requestDiscovery(
      force === undefined ? true : requireBoolean(force, "force"),
      waitForCurrent === undefined ? false : requireBoolean(waitForCurrent, "waitForCurrent"),
    ),
  );
  forward("agentkib:home:discovery-report", RUNTIME_METHODS.discoveryReport);
  forward("agentkib:home:excluded-workspaces", RUNTIME_METHODS.listExcludedWorkspaces);
  forward("agentkib:home:remote-gateways", RUNTIME_METHODS.listRemoteGateways);
  handle("agentkib:home:refresh-gateways", (_event, force: unknown) => {
    return requireRefreshCoordinator().request(
      "gateways",
      force === undefined ? true : requireBoolean(force, "force"),
    );
  });
  forward(
    "agentkib:home:save-remote-gateway",
    RUNTIME_METHODS.saveRemoteGateway,
    (input: unknown) => ({
      input: requireObject(input, "remote gateway"),
    }),
  );
  forward(
    "agentkib:home:refresh-remote-gateway",
    RUNTIME_METHODS.refreshRemoteGateway,
    (id: unknown) => ({
      id: requireString(id, "id"),
    }),
  );
  forward(
    "agentkib:home:remove-remote-gateway",
    RUNTIME_METHODS.removeRemoteGateway,
    (id: unknown) => ({
      id: requireString(id, "id"),
    }),
  );
  forward("agentkib:home:insights-view", RUNTIME_METHODS.insightsView, (query: unknown) => ({
    query: requireObject(query, "insights query"),
  }));
  handle("agentkib:home:refresh-insights", (_event, force: unknown) => {
    return requireRefreshCoordinator().request(
      "insights",
      force === undefined ? true : requireBoolean(force, "force"),
    );
  });
  forward("agentkib:home:insights-status", RUNTIME_METHODS.insightsStatus);
  forward("agentkib:home:quota-collector-status", RUNTIME_METHODS.quotaCollectorStatus);
  forward("agentkib:home:quota-snapshot", RUNTIME_METHODS.quotaSnapshot);
  forward("agentkib:home:quota-preferences", RUNTIME_METHODS.quotaPreferences);
  forward(
    "agentkib:home:set-quota-preferences",
    RUNTIME_METHODS.setQuotaPreferences,
    (preferences: unknown) => ({
      preferences: requireObject(preferences, "quota preferences"),
    }),
  );
  handle("agentkib:home:refresh-quota", (_event, force: unknown, provider: unknown) => {
    return requireRefreshCoordinator().requestQuota(
      provider === undefined ? undefined : requireString(provider, "provider"),
      force === undefined ? true : requireBoolean(force, "force"),
    );
  });
  forward("agentkib:home:local-cost-snapshot", RUNTIME_METHODS.localCostSnapshot, (provider) => ({
    provider: requireLocalCostProvider(provider),
  }));
  forward("agentkib:home:local-cost-status", RUNTIME_METHODS.localCostStatus, (provider) => ({
    provider: requireLocalCostProvider(provider),
  }));
  forward(
    "agentkib:home:refresh-local-cost",
    RUNTIME_METHODS.refreshLocalCost,
    (provider, force) => ({
      provider: requireLocalCostProvider(provider),
      force: force === undefined ? true : requireBoolean(force, "force"),
    }),
  );
  handle("agentkib:home:observe-local-costs", (event, provider) =>
    costObservation.observe(
      event.sender.id,
      provider === null ? null : requireLocalCostProvider(provider),
    ),
  );
  handle("agentkib:home:set-local-auto-refresh", async (_event, enabled: unknown) => {
    const runtime = await requireRuntime().request<ElectronRuntimeInfo>(
      RUNTIME_METHODS.setLocalAutoRefresh,
      {
        value: requireBoolean(enabled, "enabled"),
      },
    );
    requireRefreshCoordinator().activityChanged();
    return withElectronRuntimeCapabilities(runtime);
  });
  handle("agentkib:home:set-quota-auto-refresh", (_event, enabled: unknown) => {
    return requireRuntime()
      .request<ElectronRuntimeInfo>(RUNTIME_METHODS.setQuotaAutoRefresh, {
        value: requireBoolean(enabled, "enabled"),
      })
      .then((runtime) => {
        if (runtime.quota_auto_refresh_enabled) {
          void requireRefreshCoordinator().refreshIfDue();
        }
        return withElectronRuntimeCapabilities(runtime);
      });
  });
  handle("agentkib:home:set-quota-prompt-seen", (_event, seen: unknown) => {
    return requireRuntime()
      .request(RUNTIME_METHODS.setQuotaPromptSeen, {
        value: requireBoolean(seen, "seen"),
      })
      .then(withElectronRuntimeCapabilities);
  });
  handle("agentkib:home:refresh-status", () => {
    return requireRefreshCoordinator().statuses();
  });
  forward("agentkib:home:storage-overview", RUNTIME_METHODS.storageOverview);
  forward(
    "agentkib:home:storage-children",
    RUNTIME_METHODS.storageChildren,
    (workspaceId: unknown, relativePath: unknown) => ({
      workspaceId: requireString(workspaceId, "workspaceId"),
      relativePath: requireText(relativePath, "relativePath"),
    }),
  );
  handle("agentkib:home:refresh-storage", (_event, force: unknown) => {
    return requireRefreshCoordinator().request(
      "storage",
      force === undefined ? true : requireBoolean(force, "force"),
    );
  });
  handle("agentkib:home:refresh-doctor", (_event, force: unknown) => {
    return requireRefreshCoordinator().request(
      "doctor",
      force === undefined ? true : requireBoolean(force, "force"),
    );
  });
  handle(
    "agentkib:home:open-storage-path",
    async (_event, workspaceId: unknown, relativePath: unknown) => {
      const request = {
        workspaceId: requireString(workspaceId, "workspaceId"),
        relativePath: requireText(relativePath, "relativePath"),
      };
      const target = await retryRuntimeQueueRead(() =>
        requireRuntime().request<string>(RUNTIME_METHODS.resolveStoragePath, request),
      );
      const error = await shell.openPath(target);
      if (error) throw new Error(error);
    },
  );
  forward("agentkib:home:cancel-storage", RUNTIME_METHODS.cancelStorage);
  handle("agentkib:home:update-onboarding", (_event, onboardingEvent: unknown) => {
    return requireRuntime()
      .request(RUNTIME_METHODS.updateOnboarding, {
        event: requireObject(onboardingEvent, "onboarding event"),
      })
      .then(withElectronRuntimeCapabilities);
  });
  forward("agentkib:home:obsidian-integration", RUNTIME_METHODS.obsidianIntegration);
  forward(
    "agentkib:home:add-obsidian-vault",
    RUNTIME_METHODS.addObsidianVault,
    (vaultPath: unknown) => ({
      path: requireString(vaultPath, "path"),
    }),
  );
  forward(
    "agentkib:home:link-obsidian-workspace",
    RUNTIME_METHODS.linkObsidianWorkspace,
    (workspaceId: unknown, vaultPath: unknown, relativeTarget: unknown) => ({
      workspaceId: requireString(workspaceId, "workspaceId"),
      vaultPath: requireString(vaultPath, "vaultPath"),
      relativeTarget: optionalString(relativeTarget, "relativeTarget"),
    }),
  );
  forward(
    "agentkib:home:unlink-obsidian-workspace",
    RUNTIME_METHODS.unlinkObsidianWorkspace,
    (workspaceId: unknown) => ({
      id: requireString(workspaceId, "workspaceId"),
    }),
  );
  forward("agentkib:home:open-obsidian", RUNTIME_METHODS.openObsidian);
  forward(
    "agentkib:home:open-obsidian-workspace",
    RUNTIME_METHODS.openObsidianWorkspace,
    (workspaceId: unknown) => ({
      id: requireString(workspaceId, "workspaceId"),
    }),
  );
  handle("agentkib:workspace:doctor-summaries", (_event, ids: unknown) => {
    if (!Array.isArray(ids)) throw new TypeError("workspaceIds must be an array");
    const workspaceIds = ids.map((id) => requireString(id, "workspaceId"));
    if (workspaceIds.length > 100) throw new RangeError("workspaceIds cannot exceed 100 items");
    return requireRuntime().request(RUNTIME_METHODS.workspaceDoctorSummaries, { workspaceIds });
  });
}

const MEMORY_STATUSES = new Set(["pending", "approved", "rejected", "invalidated"]);
function assertTrustedRenderer(event: IpcMainInvokeEvent): void {
  if (mainWindow && event.sender === mainWindow.webContents) return;
  if (nativeShell?.ownsWebContents(event.sender)) return;
  throw new Error("Rejected IPC from an unknown renderer");
}

function requireRuntime(): RuntimeHost {
  if (!runtimeHost) throw new Error("AgentKib runtime host is not initialized");
  return runtimeHost;
}

/**
 * Web 服务使用的 runtime 请求：握手完成前立即以 runtime_unavailable 失败，
 * 不像 IPC 那样排队等待，避免远程请求在 runtime 重启期间堆积。
 */
async function requestWhenRuntimeReady<TResult = unknown>(
  method: string,
  params: unknown,
): Promise<TResult> {
  if (!runtimeHandshake) throw new RuntimeUnavailableError(new Error("runtime_unavailable"));
  return requireRuntime().request<TResult>(method, params);
}

function observeVisibleWorker(): void {
  const sessionId =
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized() &&
    !screenLocked &&
    !systemSuspended
      ? viewingSession
      : null;
  void requestWhenRuntimeReady(RUNTIME_METHODS.sessionRequest, {
    host: { request: { operation: "observe-worker", sessionId } },
  }).catch(() => undefined);
}

function requireRefreshCoordinator(): ElectronRefreshCoordinator {
  if (!refreshCoordinator) throw new Error("AgentKib refresh coordinator is not ready");
  return refreshCoordinator;
}

// 必须与 styles.css 中窗口工具栏的高度（52px）一致，否则系统标题栏按钮与页面顶栏错位。
const WINDOW_TOOLBAR_HEIGHT = 52;

function mainWindowTitleBarOverlay() {
  return {
    color: "#00000000",
    symbolColor: nativeTheme.shouldUseDarkColors ? "#f4f4f5" : "#1f2937",
    height: WINDOW_TOOLBAR_HEIGHT,
  };
}

async function createMainWindow(initialNavigation?: Parameters<typeof initialMainWindowHash>[0]) {
  const window = new BrowserWindow({
    title: "AgentKib",
    width: 1360,
    height: 860,
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: 680,
    show: false,
    backgroundColor: "#0a0a0a",
    ...(process.platform !== "darwin" ? { icon: resolveApplicationIcon() } : {}),
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 15, y: 17 },
        }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: mainWindowTitleBarOverlay(),
        }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  startupBenchmark.mark("window-created");
  mainWindow = window;
  sessionNotifications?.watchWindow(window);
  viewingSession = null;

  window.on("close", (event) => {
    if (shutdownStarted || quitApproved) return;
    event.preventDefault();
    if (closeBehavior === "minimize-to-tray") {
      if (nativeShell?.trayAvailable) nativeShell.hideMainWindow();
      else window.minimize();
      return;
    }
    if (closeBehavior === "quit") {
      requestRendererQuitGuard();
      return;
    }
    void showFirstClosePrompt(window);
  });
  const updateWindowActivity = () => {
    if (mainWindow === window) observeVisibleWorker();
    refreshCoordinator?.activityChanged();
    costObservation.setActive(
      !systemSuspended && !screenLocked && window.isVisible() && !window.isMinimized(),
    );
    nativeMemoryObservation.setActive(
      !systemSuspended && !screenLocked && window.isVisible() && !window.isMinimized(),
    );
    sendRendererEvent(
      "agentkib:window-activity",
      !systemSuspended && !screenLocked && window.isVisible() && !window.isMinimized(),
    );
  };
  window.on("focus", () => sessionNotifications?.windowFocused());
  window.on("show", updateWindowActivity);
  window.on("hide", updateWindowActivity);
  window.on("minimize", updateWindowActivity);
  window.on("restore", updateWindowActivity);
  // renderer 卡死或崩溃时，等待中的退出请求不必再等回执。
  rendererUnresponsive = false;
  window.on("unresponsive", () => {
    rendererUnresponsive = true;
    quitGuard.rendererUnavailable();
  });
  window.on("responsive", () => {
    rendererUnresponsive = false;
  });
  window.webContents.on("render-process-gone", () => {
    if (mainWindow === window) {
      pendingQuitRequest = undefined;
      viewingSession = null;
      observeVisibleWorker();
    }
    costObservation.forget(window.webContents.id);
    nativeMemoryObservation.forget(window.webContents.id);
    quitGuard.rendererUnavailable();
  });
  const costOwnerId = window.webContents.id;
  window.webContents.on("destroyed", () => {
    costObservation.forget(costOwnerId);
    nativeMemoryObservation.forget(costOwnerId);
  });
  window.webContents.on("context-menu", (_event, params) => {
    nativeShell?.showSelectionMenu(window, params);
  });
  window.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      if (mainWindow === window) {
        viewingSession = null;
        observeVisibleWorker();
      }
      costObservation.forget(costOwnerId);
      nativeMemoryObservation.forget(costOwnerId);
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (webAccess?.canDownloadDesktopArtifact(url)) window.webContents.downloadURL(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, targetUrl) => {
    const allowedOrigin = devServerUrl ? new URL(devServerUrl).origin : "app://bundle";
    if (new URL(targetUrl).origin !== allowedOrigin) event.preventDefault();
  });
  window.once("ready-to-show", () => {
    startupBenchmark.mark("window-shown");
    if (!window.isVisible()) window.show();
    void startupBenchmark.completeWhenReady();
  });
  window.once("closed", () => {
    if (mainWindow === window) {
      mainWindow = undefined;
      desktopLivePreview.clear();
      viewingSession = null;
      observeVisibleWorker();
      pendingQuitRequest = undefined;
    }
  });

  const location = new URL(rendererUrl());
  location.hash = initialMainWindowHash(initialNavigation) ?? "";
  await window.loadURL(location.href);
}

async function showFirstClosePrompt(window: BrowserWindow): Promise<void> {
  if (closePromptOpen || window.isDestroyed()) return;
  closePromptOpen = true;
  const appName = app.getName();
  const trayAvailable = nativeShell?.trayAvailable ?? false;
  const isLinuxTray = trayAvailable && process.platform === "linux";
  const translate = (key: string) => nativeShell?.translate(key, { appName }) ?? key;
  try {
    const result = await dialog.showMessageBox(window, {
      type: "question",
      title: translate("dialog.close.title"),
      message: translate(
        trayAvailable
          ? isLinuxTray
            ? "dialog.close.messageSystemTray"
            : "dialog.close.message"
          : "dialog.close.messageNoTray",
      ),
      buttons: [
        translate(
          trayAvailable
            ? isLinuxTray
              ? "dialog.close.hideSystemTray"
              : "dialog.close.hide"
            : "dialog.close.minimize",
        ),
        translate("dialog.close.quit"),
        translate("dialog.close.cancel"),
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    const decision = firstCloseDecision(result.response, trayAvailable);
    if (!decision) return;
    persistCloseBehaviorBestEffort(decision.behavior);
    if (decision.action === "hide") {
      if (nativeShell?.trayAvailable) nativeShell.hideMainWindow();
      else window.minimize();
    } else if (decision.action === "minimize") window.minimize();
    else requestRendererQuitGuard();
  } finally {
    closePromptOpen = false;
  }
}

function persistCloseBehaviorBestEffort(value: "minimize-to-tray" | "quit"): void {
  closeBehavior = value;
  if (!runtimeHost) return;
  void runtimeHost
    .request(RUNTIME_METHODS.setCloseBehavior, { value })
    .catch((error: unknown) =>
      process.stderr.write(`AgentKib could not persist close behavior: ${String(error)}\n`),
    );
}

function rendererUrl(surface?: "menubar"): string {
  const base = devServerUrl ?? "app://bundle/index.html";
  if (!surface) return base;
  const url = new URL(base);
  url.searchParams.set("surface", surface);
  return url.toString();
}

function resolveQuotaSidecar(): string {
  if (process.env.AGENTKIB_QUOTA_SIDECAR) return process.env.AGENTKIB_QUOTA_SIDECAR;
  if (app.isPackaged) {
    return path.join(
      process.resourcesPath,
      "bin",
      process.platform === "win32" ? "agentkib-quota-sidecar.exe" : "agentkib-quota-sidecar",
    );
  }
  return path.resolve(
    process.cwd(),
    "build/quota",
    process.platform === "win32" ? "agentkib-quota-sidecar.exe" : "agentkib-quota-sidecar",
  );
}

function resolveApplicationIcon(preference = appIconPreference): string {
  const suffix = process.platform === "darwin" ? "-macos" : "";
  const filename = `app-icon-${preference}${suffix}.png`;
  if (app.isPackaged) return path.join(process.resourcesPath, "icons", filename);
  return path.resolve(__dirname, "../resources/icons", filename);
}

function applyApplicationIcon(preference: "white" | "black"): void {
  const image = nativeImage.createFromPath(resolveApplicationIcon(preference));
  if (image.isEmpty()) return;
  if (process.platform === "darwin") {
    app.dock?.setIcon(image);
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(image);
}

async function handleStartupFailure(error: unknown): Promise<void> {
  if (startupBenchmark.enabled) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`AgentKib benchmark startup failed: ${message}\n`);
    app.exit(1);
    return;
  }
  if (!shutdownStarted) await showStartupFailure(error);
}

function isAccountStatusRequest(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    Object.keys(input).length === 1 &&
    (input as { operation?: unknown }).operation === "status"
  );
}
