import type { LocalReadDelivery } from "./local-desktop";
import { completeConversationJson } from "./read-delivery";
import { isSerialQueueMode } from "@agentkib/backend/session-control-validation";
import { unwrapPinnedSend } from "./send-scope-admission";
import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import { webControlLock } from "./web-control-state";
import { InteractionDecisionEvidence } from "./interaction-decision-evidence";
import { disabledSessionProviderReader } from "./disabled-session-providers";
import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  ACP_QUEUE_ATTACHMENTS_CAPABILITY,
  ACP_SEND_QUEUE_CAPABILITY,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_HEADERS,
  REMOTE_VERSIONS,
  REMOTE_LEGACY_CODEX,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  SESSION_MESSAGE_LIMITS,
  type SessionApprovalAuditContext,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import type { ArtifactService } from "./artifacts";
import { AttachmentStore } from "./attachments";
import type { LivePreviewService } from "./live-preview";
import { matchFollowUpPreference } from "./follow-up-preference";
import { WebAccessSnapshot, type Credential } from "./access-state";
import {
  claudeSendAccess,
  requestSessionThroughHost,
  requestSessionWithoutHost,
  WEB_ADMISSION_RELEASED,
} from "./claude-dispatch";
import { ControlReceiptObservation, controlReceipt } from "./control-receipt-observation";
import { ClaudeHostScheduler, type ScheduleInvalidationSource } from "./claude-scheduler";
import { RemoteRateDiagnostics, remoteRateCategory } from "./rate-diagnostics";
import { HttpError, rejectAccessRead } from "./http-error";
import {
  type PairedRateClass,
  type RequestRateWindow,
  REQUEST_RATE_WINDOW_MS,
  MAX_REQUEST_RATE_KEYS,
  PAIRED_REQUEST_LIMIT,
  PAIRED_STREAM_LIMIT,
  PAIRED_PROBE_LIMIT,
  API_REQUEST_LIMIT,
  PAIRED_REST_LIMIT,
  pairedRateClass,
  requestRateError,
} from "./request-rate";
import type { PairingCode } from "./pairing-code";
import { settleClaudeAttachments, UploadReceiptRecovery } from "./claude-attachment-receipts";
import { workspaceFileLease, type WorkspaceFileLease } from "./workspace-file-scope";
import { isCodexMode } from "./session-capability-projection";
import {
  conversationMessagePermission,
  isControlRequest,
  lanPreflightAllowed,
  readConversationJson,
  writeConversationJson,
  type ConversationRequest,
  type ConversationResponse,
} from "./conversation-transport";
import {
  closeStreamResponse,
  streamTerminationReason,
  type RegisteredStream,
  type StreamTermination,
} from "./stream-termination";
import { WebRequestTraces } from "./request-trace";
import { CatalogHttpReads, waitForSessionRequest } from "./catalog-read";
import { canShareCatalogRequest, snapshotField } from "./catalog-stream";
import type { SessionStreamEvent, SessionSubscription } from "../../generated/runtime-protocol";
import type { RelayManager, Registration, PushSendInput, PushSendResult } from "./relay/manager";
import type { PushAlertContext, PushAlertKind, PushTarget } from "../push/notifier";
import { PushApprovalActions } from "../push/actions";
import type { NotificationActivitySession } from "../push/activity";
import { notificationPolicyVersion } from "../push/policy";
import { HOSTED_ORIGIN, isPrivateIPv4, type WebConfig } from "./web-access-config";
import {
  type WebDevice,
  type WebAdminStatus,
  type WebAdminRequest,
  type Browser,
  type RememberedContextResource,
  type ActionOutcome,
  requireConversationProtocol,
  token,
  digest,
  MAX_AGE,
  WORKSPACE_SCOPED_MODES,
  type WebAccessOptions,
  type SessionTarget,
  type SessionDispatch,
  type HostSessionRequest,
} from "./service-types";
import {
  ACCOUNT_CHECK_MS,
  request,
  queueAdmin,
  updateOfficialRelayAccount,
  accountLoginRequired,
  requireCloudLoginContext,
  validCloudBinding,
  checkAccountBindings,
  revokeCredentials,
  changeAuthorization,
  save,
  accountIdentity,
  prepareAccountClaim,
  bindAccountIdentity,
} from "./accounts-admin";
import {
  setSharedRuntimePrimary,
  localClaude,
  localArtifactScope,
  ownsScheduledDevice,
  authorizeScheduledWork,
  invalidateScheduledDevice,
  localRequest,
  localSubscribe,
  onControlChanged,
  notifyControlChanged,
} from "./local-desktop";
import {
  canDownloadDesktopArtifact,
  dispose,
  start,
  checkLanAddress,
  shutdown,
  runtimeUnavailable,
  suspendRelay,
  resumeRelay,
  relayTargets,
  startRelay,
  setRelayOrigins,
  desktopArtifactOrigin,
  previewPorts,
  registeredWorkspaces,
  workspaceDetails,
  readFiles,
  serveStatic,
} from "./server-lifecycle";
import {
  pushTargets,
  pushRecoveringTargets,
  pushDeviceId,
  pushSend,
  notificationAlertContext,
  notificationActivityForTarget,
  terminalInteractionPushSummary,
  onPushChanged,
  pushReady,
  matchAttachmentUpload,
  matchDeviceSessionWrite,
  matchDevicePost,
  matchNotificationRead,
  matchReadState,
  matchAttachmentList,
} from "./routes/device";
import { lanCodexScopeAllowed, historyAccessScope } from "./session-history";
import {
  shadowSessionRead,
  claimedSessionRead,
  scopedSessionRead,
  catalogSession,
  scopeCatalog,
  matchHistoryPost,
  matchApprovalRead,
  matchSessionImage,
  matchSessionMedia,
  matchHistoryStatus,
  matchSessionRead,
} from "./routes/session-reads";
import { taskSummary, handleStreams } from "./routes/streams";
import { matchUserTodoRead, matchUserTodoWrite } from "./routes/user-todos";
import { matchControlPreflight, matchManagedAction, handleControlPost } from "./routes/controls";

export { HOSTED_ORIGIN, isPrivateIPv4, type WebConfig } from "./web-access-config";
export { rememberRequest, createWebControlState } from "./web-control-state";
export type {
  WebDevice,
  WebPending,
  WebAdminStatus,
  WebAccessLevel,
  WebAdminDevice,
  WebAdminRequest,
  AccountSessions,
  HostSessionRequest,
} from "./service-types";

export function lanAddresses(): Array<{ name: string; address: string }> {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter((entry) => entry.family === "IPv4" && !entry.internal && isPrivateIPv4(entry.address))
      .map((entry) => ({ name, address: entry.address })),
  );
}

/** A paired device counts as online this long after its last request, or while it holds a stream. */
const ONLINE_WINDOW_MS = 60_000;

const CODEX_READ_ALIASES = new Map(Object.entries(REMOTE_LEGACY_CODEX.getAliases));

const DEFAULT: WebConfig = {
  enabled: false,
  port: 1421,
  externalOrigin: "",
  experimentalEnabled: false,
};

/** Local-only transport. Authentication is independent of native certificate pairing. */
export class WebAccessService {
  /** @internal */
  readonly localDevice: WebDevice = {
    id: "desktop-local",
    name: "Desktop",
    accessMode: "full",
    createdAt: 0,
    send: true,
    approve: true,
    manage: true,
    files: true,
    attachments: true,
    advancedControl: true,
    organize: true,
    settings: true,
    extendedApproval: true,
  };
  /** @internal */
  previewStarting?: Promise<void>;
  /** @internal */
  desktopPreviewStarting?: Promise<void>;
  /** @internal */
  config = { ...DEFAULT };
  /** @internal */
  server?: Server;
  /** @internal */
  error?: string;
  /** @internal */
  code?: PairingCode;
  /** @internal */
  credentials: Credential[] = [];
  /** @internal */
  browsers = new Map<string, Browser>();
  // 按建立顺序登记；evict 走该流自己的 unavailable 清理路径。
  /** @internal */
  streams = new Map<ConversationResponse, RegisteredStream>();
  /** When each paired credential last made an API request, for the device's online state. */
  private seen = new Map<string, number>();
  /** @internal */
  active = new Map<string, LocalRuntimeTraceLockHolder>();
  // Some controls still reserve the shared worker across preflight and dispatch.
  // Settings use only the session reservation in active.
  private controlAdmission?: LocalRuntimeTraceLockHolder;
  // Receipt tracking survives backend replacement and listener restarts within this host.
  /** @internal */
  receiptObservation = new ControlReceiptObservation();
  /** @internal */
  interactionDecisions = new InteractionDecisionEvidence();
  /** @internal */
  requests = new Set<string>();
  /** @internal */
  controlEvents = new EventEmitter().setMaxListeners(64);
  /** @internal */
  pushEvents = new EventEmitter();
  /** @internal */
  pushSubscriptionAt = 0;
  /** @internal */
  readonly pushApprovalActions = new PushApprovalActions();
  // 正在进行的目录读取（按 runtime 启动区分）；同时到达的权限检查共用它。
  /** @internal */
  catalogFlight?: { boot: string; readerScope: string; read: Promise<unknown> };
  /** @internal */
  readonly catalogHttpReads = new CatalogHttpReads(
    (params) => this.runtimeCall(params, false),
    (hash) => this.grantStamp(hash),
  );
  /** @internal */
  pendingControlNotifications = new Set<string>();
  private rates = new Map<string, RequestRateWindow>();
  /** @internal */
  readonly rateDiagnostics = new RemoteRateDiagnostics();
  /** @internal */
  adminQueue: Promise<unknown> = Promise.resolve();
  /** @internal */
  persistence: Promise<void> = Promise.resolve();
  /** @internal */
  readonly accessSnapshot = new WebAccessSnapshot();
  /** @internal */
  revocationPending = false;
  /** @internal */
  expiringDeviceIds = new Set<string>();
  /** @internal */
  serviceGrantEpoch = 0;
  /** @internal */
  readonly deviceGrantEpochs = new Map<string, number>();
  /** @internal */
  bootId = token();
  /** @internal */
  addressTimer?: ReturnType<typeof setInterval>;
  /** @internal */
  accountTimer?: ReturnType<typeof setInterval>;
  /** @internal */
  lanAddressMisses = 0;
  /** @internal */
  artifacts?: ArtifactService;
  /** @internal */
  desktopArtifacts?: ArtifactService;
  /** @internal */
  attachmentStore: AttachmentStore;
  /** @internal */
  readonly uploadRecovery?: UploadReceiptRecovery;
  /** @internal */
  previewOrigin = "";
  /** @internal */
  previewServer?: Server;
  /** @internal */
  desktopPreviewServer?: Server;
  /** Remote browsers' web preview, on the same isolated origin as artifact previews. */
  /** @internal */
  livePreview?: LivePreviewService;
  /** @internal */
  relay?: RelayManager;
  /** @internal */
  relayAccountPaused = false;
  /** @internal */
  relayAccountChange = 0;
  /** @internal */
  relayOwnerAccountId?: string;
  /** @internal */
  relayEpoch = 0;
  /** @internal */
  disposed = false;
  /** @internal */
  remotePairingInitialized = false;
  /** @internal */
  scheduler?: ClaudeHostScheduler;
  /** @internal */
  sharedRuntimePrimary?: boolean;
  /** @internal */
  unregisterScheduler?: () => void;
  /** @internal */
  managedSocket?: { close(): void };
  /** @internal */
  contextArtifactRefs = new Map<string, RememberedContextResource>();
  /** @internal */
  readonly codexSessionRequest?: SessionDispatch;
  /** @internal */
  readonly claudeSessionRequest?: SessionDispatch;
  /** @internal */
  readonly requestTraces: WebRequestTraces;
  /** @internal */
  readonly readDisabledSessionProviders: ReturnType<typeof disabledSessionProviderReader>;
  constructor(/** @internal */ readonly options: WebAccessOptions) {
    this.requestTraces = new WebRequestTraces(options.traceRequest);
    this.readDisabledSessionProviders = disabledSessionProviderReader(options);
    if (options.sessionRequest || options.managedRequest)
      this.codexSessionRequest = (params) => this.requestSession(params, "codex");
    if (options.sessionRequest || options.claudeManagedRequest)
      this.claudeSessionRequest = (params) => this.requestSession(params, "claude-code");
    this.attachmentStore = new AttachmentStore(
      join(options.dataDir, "attachments"),
      options.readQueuedUploadCustody,
    );
    if (options.receiptRequest && options.sessionRequest)
      this.uploadRecovery = new UploadReceiptRecovery(
        this.attachmentStore,
        options.receiptRequest,
        (id) => this.active.has(id),
      );
    if (options.sharedControl) {
      this.active = options.sharedControl.active;
      this.receiptObservation = options.sharedControl.receiptObservation;
      this.interactionDecisions = options.sharedControl.interactionDecisions;
      this.requests = options.sharedControl.requests;
      this.controlEvents = options.sharedControl.events;
    }
    if (options.mode === "lan") {
      if (options.acceptanceSessionId) throw new Error("acceptance_is_local_only");
      void changeAuthorization(this, {
        config: {
          ...DEFAULT,
          port: 1422,
          externalOrigin: HOSTED_ORIGIN,
          lanAddress: "",
          allowPlaintext: false,
        },
      });
    }
    if (
      options.acceptanceSessionId !== undefined &&
      !/^[a-f0-9]{64}$/.test(options.acceptanceSessionId)
    )
      throw new Error("invalid_acceptance_session");
    if (
      (options.enableClaudeScheduler || options.enableSerialSessionScheduler) &&
      this.claudeSessionRequest
    ) {
      this.scheduler =
        options.sharedControl?.claudeScheduler ??
        new ClaudeHostScheduler(this.claudeSessionRequest, !options.enableClaudeScheduler);
      if (options.sharedControl) options.sharedControl.claudeScheduler = this.scheduler;
    }
  }
  /** @internal */
  get supportsQueuedUploads() {
    // Compatibility: Older shells cannot pin queued uploads.
    return (
      !!this.options.sessionRequest &&
      !!this.options.receiptRequest &&
      this.options.scopeRuntime?.()?.capabilities.includes(ACP_QUEUE_ATTACHMENTS_CAPABILITY) ===
        true
    );
  }
  negotiateQueueAttachments(params: unknown) {
    if (snapshotField(params, "operation") === "capabilities" && this.supportsQueuedUploads)
      return { ...(params as Record<string, unknown>), queueAttachmentVersion: 1 };
    return params;
  }
  /** @internal */
  readonly requestSession = (
    params: unknown,
    target?: SessionTarget,
    restrictCodexNativePolicy = false,
    approvalAudit?: SessionApprovalAuditContext,
    controls: Pick<
      HostSessionRequest["host"],
      "claudeSendPhase" | "workspaceResume" | "standaloneDelete" | "scope"
    > = {},
  ): Promise<unknown> => {
    const pinned = snapshotField(params, "expectedSendScope") !== undefined;
    if (pinned && (!controls.scope || !this.options.sessionRequest))
      return Promise.reject(HttpError.fromContract(REMOTE_ERROR_CONTRACT.runtimeUnavailable));
    if (this.options.sessionRequest) {
      const boot = pinned ? this.options.scopeRuntime?.()?.boot : undefined;
      const result = requestSessionThroughHost(
        this.options.sessionRequest,
        this.negotiateQueueAttachments(params),
        {
          target,
          restrictCodexNativePolicy,
          approvalAudit,
          ...controls,
        },
      );
      return pinned
        ? result.then((reply) =>
            unwrapPinnedSend(
              reply,
              params,
              controls.scope?.expect?.workspaceId,
              boot,
              controls.claudeSendPhase === "wait",
            ),
          )
        : result;
    }
    if (controls.workspaceResume)
      return Promise.reject(HttpError.fromContract(REMOTE_ERROR_CONTRACT.runtimeUnavailable));
    return requestSessionWithoutHost(this.options, params, target);
  };
  /** @internal */
  get admission() {
    return this.options.sharedControl?.admission ?? !!this.controlAdmission;
  }
  /** @internal */
  get admissionHolder() {
    return this.options.sharedControl
      ? this.options.sharedControl.admissionHolder
      : this.controlAdmission;
  }
  /** @internal */
  setAdmissionHolder(holder?: LocalRuntimeTraceLockHolder) {
    if (this.options.sharedControl) {
      this.options.sharedControl.admission = !!holder;
      this.options.sharedControl.admissionHolder = holder;
    } else this.controlAdmission = holder;
    if (!holder) this.controlEvents.emit(WEB_ADMISSION_RELEASED);
  }
  /** @internal */
  get addresses() {
    return (this.options.addresses ?? lanAddresses)();
  }

  /** Each desktop still owns its browser grants. Only one may schedule local desktop work. */
  setSharedRuntimePrimary(primary: boolean): void {
    return setSharedRuntimePrimary(this, primary);
  }

  localClaude(input: unknown): Promise<unknown> {
    return localClaude(this, input);
  }
  /** @internal */
  localArtifactScope(sessionId: string, view?: Parameters<typeof localArtifactScope>[2]) {
    return localArtifactScope(this, sessionId, view);
  }
  /** @internal */
  isFullAccess(device?: WebDevice) {
    return this.options.mode !== "lan" && device?.accessMode === "full";
  }
  /**
   * A message naming one of DeepSeek Harness's slash commands runs as that command, decided in
   * DSH with the session's own registry. Those that change the session's permission preset or
   * goal, or that other DSH plugins add, need what AgentKib's own settings and goal controls
   * need: a device with full access. DSH applies this answer (`dsh-bridge-plugin/commands.js`).
   */
  /** @internal */
  dshCommandAccess(device: WebDevice): "all" | "session" {
    return this.isFullAccess(device) ? "all" : "session";
  }
  /** @internal */
  fullAccess(hash: string, permission?: "advancedControl" | "settings") {
    const device = this.grant(hash, permission);
    if (!this.isFullAccess(device))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.permissionDenied);
    return device;
  }
  /** @internal */
  workspaceAllowed(workspaceId: string, device?: WebDevice): boolean | Promise<boolean> {
    if (!this.isFullAccess(device))
      return this.config.allowedWorkspaceIds?.includes(workspaceId) === true;
    return registeredWorkspaces(this).then((workspaces) =>
      workspaces.some((workspace) => workspace.id === workspaceId),
    );
  }
  /** @internal */
  controlsEnabled(sessionId?: string, device?: WebDevice) {
    const scope = this.options.acceptanceSessionId;
    return (
      (this.config.experimentalEnabled || this.isFullAccess(device)) &&
      (scope
        ? !this.config.externalOrigin && (sessionId === undefined || sessionId === scope)
        : this.options.verifiedExperimental === true ||
          this.options.verifiedCodex === true ||
          this.options.verifiedClaudeManaged === true ||
          this.options.verifiedAntigravityManaged === true ||
          this.options.verifiedDshFollower === true)
    );
  }
  /** @internal */
  controlWorkspaceAllowed(
    sessionId: string | undefined,
    snapshot: unknown,
    device?: WebDevice,
    streamWorkspaceId?: string | null,
  ): boolean | Promise<boolean> {
    const executionMode = snapshotField(snapshot, "executionMode");
    // A session belongs to the workspace its live state names; a device controls it only when
    // allowed that workspace, also when it knows the ID of a session elsewhere.
    const codex = isCodexMode(executionMode);
    if (!codex && !WORKSPACE_SCOPED_MODES.includes(String(executionMode))) return true;
    const workspaceId = snapshotField(snapshot, "workspaceId");
    if (typeof workspaceId !== "string") return false;
    if (this.options.mode === "lan" && codex && sessionId)
      return lanCodexScopeAllowed(this, sessionId, workspaceId);
    // Full-access streams validated their registered workspace on admission.
    // Registration changes cancel them through ConversationHub.scopesChanged.
    if (streamWorkspaceId !== undefined && this.isFullAccess(device))
      return workspaceId === streamWorkspaceId;
    return this.workspaceAllowed(workspaceId, device);
  }
  /** @internal */
  async controlsEnabledForSnapshot(
    sessionId: string | undefined,
    snapshot: unknown,
    device?: WebDevice,
  ) {
    return (
      (await this.controlWorkspaceAllowed(sessionId, snapshot, device)) &&
      this.controlsEnabledForProvider(sessionId, snapshot, device)
    );
  }
  /** @internal */
  controlsEnabledForProvider(sessionId: string | undefined, snapshot: unknown, device?: WebDevice) {
    const executionMode = snapshotField(snapshot, "executionMode");
    return (
      this.controlsEnabled(sessionId, device) &&
      (!!this.options.acceptanceSessionId ||
        this.options.verifiedExperimental === true ||
        (this.options.verifiedCodex === true && isCodexMode(executionMode)) ||
        (this.options.verifiedClaudeManaged === true &&
          (executionMode === "managed-resume" ||
            executionMode === "claude-managed" ||
            executionMode === "claude-follower")) ||
        (this.options.verifiedAntigravityManaged === true && executionMode === "acp-managed") ||
        (this.options.verifiedDshFollower === true && executionMode === "dsh-follower") ||
        (this.options.verifiedDevinManaged === true && executionMode === "devin-print"))
    );
  }

  async initialize() {
    await mkdir(this.options.dataDir, { recursive: true, mode: 0o700 });
    try {
      const state = await this.accessSnapshot.load(this.options.dataDir, this.options);
      if (state) await changeAuthorization(this, state);
      if (this.error === REMOTE_ERROR_CODES.invalidSavedConfiguration) this.error = undefined;
    } catch {
      await changeAuthorization(this, {
        config: { ...this.config, enabled: false },
        credentials: [],
      });
      this.error = REMOTE_ERROR_CODES.invalidSavedConfiguration;
    }
    this.uploadRecovery?.schedule(0);
    this.checkCredentialExpiry();
    if (this.config.enabled) await this.start();
    if (this.options.accountSessions && !this.accountTimer) {
      this.accountTimer = setInterval(
        () => void this.checkAccountBindings().catch(() => undefined),
        ACCOUNT_CHECK_MS,
      );
      this.accountTimer.unref?.();
    }
    if (this.scheduler && !this.unregisterScheduler) {
      this.unregisterScheduler = this.scheduler.register({
        owns: (deviceId, agent) => ownsScheduledDevice(this, deviceId, agent),
        authorize: (session) => authorizeScheduledWork(this, session),
        trace: this.options.traceRequest,
        hasWaitingUsers: () => (this.options.sharedControl?.waitingUserAdmissions ?? 0) > 0,
        reserve: (sessionId) => {
          if (this.disposed || this.admission || this.active.has(sessionId)) return false;
          const holder = webControlLock("schedule-dispatch");
          this.setAdmissionHolder(holder);
          this.active.set(sessionId, holder);
          return true;
        },
        release: (sessionId) => {
          this.active.delete(sessionId);
          this.setAdmissionHolder();
          notifyControlChanged(this, sessionId);
        },
        settled: async (sessionId) => {
          if (this.options.receiptRequest)
            return settleClaudeAttachments(
              this.attachmentStore,
              this.options.receiptRequest,
              sessionId,
            );
        },
      });
    }
  }

  /** @internal */
  invalidateScheduledDevice(deviceId: string, source: ScheduleInvalidationSource) {
    return invalidateScheduledDevice(this, deviceId, source);
  }

  /** Called only after the Electron sender check; shares all command admission and receipts. */
  localRequest(
    path: string,
    body?: unknown,
    upload?: Uint8Array,
    readSignal?: AbortSignal,
    destination?: LocalReadDelivery,
  ) {
    return localRequest(this, path, body, upload, readSignal, destination);
  }

  sendQueueVersion(executionMode?: string) {
    if (this.options.acceptanceSessionId) return;
    const scope = this.options.scopeRuntime;
    const capabilities = scope?.()?.capabilities;
    // Compatibility: Older runtimes advertise queued sends only for Claude and DSH.
    const acp = isSerialQueueMode(executionMode);
    if (
      !scope ||
      (capabilities?.includes(REMOTE_CAPABILITIES.access.sendQueueVersion) &&
        (!acp || capabilities.includes(ACP_SEND_QUEUE_CAPABILITY)))
    )
      return REMOTE_FEATURE_VERSIONS.sendQueueVersion;
  }

  localSubscribe(
    sessionId: string,
    afterCursor: string | undefined,
    listener: (event: SessionStreamEvent) => void,
  ): Promise<SessionSubscription> {
    return localSubscribe(this, sessionId, afterCursor, listener);
  }

  canDownloadDesktopArtifact(url: string) {
    return canDownloadDesktopArtifact(this, url);
  }

  onControlChanged(listener: (sessionId: string) => void): () => void {
    return onControlChanged(this, listener);
  }

  /**
   * The phones that asked for notifications and can get them now: paired over the relay, bound
   * to an account login of the account this computer is signed in to. One entry per login; the
   * latest subscription wins when a phone paired more than once.
   */
  pushTargets(): PushTarget[] {
    return pushTargets(this);
  }

  /** Subscriptions to retain during automatic recovery, never targets to send to. */
  pushRecoveringTargets(): PushTarget[] {
    return pushRecoveringTargets(this);
  }

  /** This computer's relay device id while it can send notifications. */
  pushDeviceId(): string | undefined {
    return pushDeviceId(this);
  }

  pushSend(input: PushSendInput): Promise<PushSendResult> {
    return pushSend(this, input);
  }

  /** Authorize the catalog entry before a preview or a signed decision leaves this host. */
  notificationAlertContext(
    target: PushTarget,
    session: NotificationActivitySession,
    kind: PushAlertKind,
    forActivity = false,
  ): Promise<PushAlertContext | undefined> {
    return notificationAlertContext(this, target, session, kind, forActivity);
  }

  notificationActivityForTarget(
    target: PushTarget,
    sessions: readonly NotificationActivitySession[],
    observedStart?: (id: string) => number | undefined,
  ) {
    return notificationActivityForTarget(this, target, sessions, observedStart);
  }

  /** Native preview data follows the receiving phone's read scope. */
  terminalInteractionPushSummary(
    target: PushTarget,
    sessionId: string,
    kind: Parameters<typeof terminalInteractionPushSummary>[3],
    forActivity = false,
  ): Promise<string | undefined> {
    return terminalInteractionPushSummary(this, target, sessionId, kind, forActivity);
  }

  /** A subscription or its transport availability changed. */
  onPushChanged(listener: (resubscribed?: PushTarget) => void): () => void {
    return onPushChanged(this, listener);
  }

  request(input: WebAdminRequest): Promise<WebAdminStatus> {
    return request(this, input);
  }
  /** Account recovery suspends the official transport without clearing Web configuration or grants. */
  updateOfficialRelayAccount(available: boolean): Promise<void> {
    return updateOfficialRelayAccount(this, available);
  }
  /**
   * 应用退出时调用。排在正在执行的桌面操作之后：否则进行到一半的 remote-enable 会在
   * shutdown 之后重新监听端口、再建一个 RelayManager（连带一个 frpc）。之后的操作一律拒绝。
   */
  dispose(): Promise<void> {
    this.uploadRecovery?.close();
    return dispose(this);
  }
  /** Online: the device follows a stream from this computer now, or made a request lately. */
  /** @internal */
  isOnline(hash: string) {
    return (
      [...this.streams.values()].some((stream) => stream.hash === hash) ||
      Date.now() - (this.seen.get(hash) ?? -Infinity) < ONLINE_WINDOW_MS
    );
  }
  /** Supplemental receipts belong to the computer's owner, never the paired browser. */
  /** @internal */
  readerScope(): string {
    const accountId =
      this.relay?.accountLoginContext?.accountId ??
      (this.options.account?.signedIn() ? this.options.account.accountId() : undefined);
    return accountId ? `account:${accountId}` : "local";
  }
  /** Internal authorization revision. Keep route checks and wire scope tokens unchanged. */
  grantStamp(hash: string): string {
    return JSON.stringify([
      this.bootId,
      this.serviceGrantEpoch,
      this.deviceGrantEpochs.get(hash) ?? 0,
      this.readerScope(),
    ]);
  }
  /**
   * Ends bound pairings whose login ended (signed out, revoked, expired) or belongs to another
   * account than the one this computer is now signed in to, and renews the others. Signed out
   * or offline, nothing changes: no pairing ends, none is renewed.
   */
  checkAccountBindings() {
    return checkAccountBindings(this);
  }
  /** Ends these pairings as if revoked here: streams close and the browsers must pair again. */
  /** @internal */
  revokeCredentials(revoked: Credential[], source: ScheduleInvalidationSource) {
    return revokeCredentials(this, revoked, source);
  }
  /** @internal */
  save(
    config?: WebConfig,
    remotePairingInitialized?: boolean,
    credentials?: Credential[],
    revoking?: boolean,
  ) {
    return save(this, config, remotePairingInitialized, credentials, revoking);
  }
  /** @internal */
  start(connectRelay?: boolean, wakeSchedules?: boolean) {
    return start(this, connectRelay, wakeSchedules);
  }
  /** Also called on OS resume and when settings request their current status. */
  checkLanAddress(): Promise<void> {
    return checkLanAddress(this);
  }
  shutdown(invalidation?: Parameters<typeof shutdown>[1]) {
    return shutdown(this, invalidation);
  }
  runtimeUnavailable() {
    return runtimeUnavailable(this);
  }
  suspendRelay() {
    return suspendRelay(this);
  }
  resumeRelay() {
    return resumeRelay(this);
  }
  /** Loopback destinations used only by the managed TLS tunnel. */
  relayTargets() {
    return relayTargets(this);
  }
  /** Main-process account bridge only. Never included in WebAdminStatus or HTTP routes. */
  accountIdentity(): Promise<Registration | undefined> {
    return accountIdentity(this);
  }
  prepareAccountClaim(accountId: string): Promise<void> {
    return prepareAccountClaim(this, accountId);
  }
  bindAccountIdentity(accountId: string): Promise<void> {
    return bindAccountIdentity(this, accountId);
  }
  /** @internal */
  startRelay(inviteCode?: string, reenroll?: boolean) {
    return startRelay(this, inviteCode, reenroll);
  }
  setRelayOrigins(appOrigin: string, previewOrigin: string) {
    return setRelayOrigins(this, appOrigin, previewOrigin);
  }
  desktopArtifactOrigin() {
    return desktopArtifactOrigin(this);
  }
  previewPorts() {
    return previewPorts(this);
  }
  /** @internal */
  workspaceDetails() {
    return workspaceDetails(this);
  }
  /** @internal */
  workspaceFileLease = (verified = false) =>
    workspaceFileLease(this.options.scopeReplica?.(), verified);
  /** @internal */
  readFiles(device: WebDevice, path: string, url: URL, lease?: WorkspaceFileLease) {
    return readFiles(this, device, path, url, lease);
  }
  /** @internal */
  controlReceipt(
    requestId: string,
    deviceId: string,
    control: { priorUncertain: boolean },
  ): Promise<Record<string, unknown> | undefined> {
    return controlReceipt(this, requestId, deviceId, control);
  }
  /** @internal */
  expire() {
    const now = Date.now();
    if (this.code && this.code.expiresAt <= now) this.code = undefined;
    for (const [hash, browser] of this.browsers) {
      if (browser.expiresAt <= now) {
        this.browsers.delete(hash);
        this.endStreams(hash);
      } else if (browser.pending && browser.pending.expiresAt <= now) browser.pending = undefined;
    }
    for (const [key, rate] of this.rates) if (rate.until <= now) this.rates.delete(key);
  }
  /** @internal */
  credentialExpired(credential: Credential, now = Date.now()): boolean {
    return credential.expiresAt <= now || this.expiringDeviceIds.has(credential.device.id);
  }

  private fenceExpiredCredentials(): boolean {
    const now = Date.now();
    let discovered = false;
    for (const credential of this.credentials) {
      const { id } = credential.device;
      if (credential.expiresAt > now || this.expiringDeviceIds.has(id)) continue;
      discovered = true;
      void changeAuthorization(this, {
        devices: [credential],
        source: "pairing-ended",
        fenceExpiry: true,
      }).catch(() => undefined);
    }
    return discovered;
  }

  /** @internal */
  async expireCredentials() {
    this.fenceExpiredCredentials();
    if (!this.expiringDeviceIds.size) return;
    // Only the serialized writer removes records, since a pairing update can have a save in flight.
    const expired = this.credentials.filter(({ device }) => this.expiringDeviceIds.has(device.id));
    if (expired.length)
      await this.revokeCredentials(expired, "pairing-ended").catch(() => {
        // The in-memory fence and original expiry still apply if the snapshot cannot be replaced.
      });
  }

  /** @internal */
  checkCredentialExpiry(): void {
    // Fence the expired device now. Disk writes and backend cleanup never gate another request.
    if (this.fenceExpiredCredentials()) void queueAdmin(this, () => this.expireCredentials());
  }
  /** @internal */
  rate(key: string, limit: number, traffic?: PairedRateClass) {
    const now = Date.now();
    const previous = this.rates.get(key);
    // 表满时只拒绝新建 key；已有额度的客户端不能因为别人把表撑满而被 429。
    if (!previous && this.rates.size >= MAX_REQUEST_RATE_KEYS) {
      let earliest = now + REQUEST_RATE_WINDOW_MS;
      for (const entry of this.rates.values()) earliest = Math.min(earliest, entry.until);
      throw requestRateError(earliest, now);
    }
    const rate =
      previous && previous.until > now
        ? previous
        : { count: 0, until: now + REQUEST_RATE_WINDOW_MS };
    if (rate.count >= limit) throw requestRateError(rate.until, now);
    if (traffic) {
      const classified = (rate.paired ??= { api: 0, stream: 0, probe: 0 });
      const exhausted =
        traffic === "stream"
          ? classified.stream >= PAIRED_STREAM_LIMIT
          : traffic === "probe"
            ? classified.probe >= PAIRED_PROBE_LIMIT
            : rate.count - classified.stream - classified.probe >= PAIRED_REST_LIMIT ||
              (traffic === "api" && classified.api >= API_REQUEST_LIMIT);
      if (exhausted) throw requestRateError(rate.until, now);
      if (traffic !== "other") classified[traffic]++;
    }
    rate.count++;
    this.rates.set(key, rate);
  }
  /** @internal */
  endStreams(hash?: string, event: StreamTermination | null = "access-ended") {
    for (const [res, stream] of this.streams)
      if (!hash || hash === stream.hash) {
        if (event) this.requestTraces.streamTerminated(res, streamTerminationReason(event));
        closeStreamResponse(res, event);
        this.streams.delete(res);
      }
  }
  /** @internal */
  json(
    res: ConversationResponse,
    status: number,
    data: unknown,
    options?: { compress?: boolean; maxBytes?: number; capabilitiesOutsideScope?: boolean },
  ) {
    writeConversationJson(res, status, data, options?.compress ?? false, options?.maxBytes);
    completeConversationJson(this, res, status, data, options?.capabilitiesOutsideScope);
  }
  /** @internal */
  grant(
    hash: string,
    permission?:
      | "send"
      | "approve"
      | "manage"
      | "files"
      | "attachments"
      | "advancedControl"
      | "organize"
      | "settings"
      | "extendedApproval",
    observeOnly = false,
  ) {
    if (hash === "desktop-local" && this.options.mode !== "lan") return this.localDevice;
    const credential = this.credentials.find((c) => c.hash === hash);
    const expired = credential && this.credentialExpired(credential);
    if (expired && !observeOnly) this.checkCredentialExpiry();
    if (!this.server || !credential || expired || this.browsers.get(hash)?.ended) {
      if (!observeOnly) this.endStreams(hash);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    }
    if (accountLoginRequired(this)) {
      requireCloudLoginContext(this);
      if (!validCloudBinding(this, credential.account)) {
        if (!observeOnly) this.endStreams(hash);
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginRequired);
      }
    }
    if (
      permission &&
      ((permission !== "files" && !this.controlsEnabled(undefined, credential.device)) ||
        credential.device[permission] !== true)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.permissionDenied);
    return credential.device;
  }
  /** @internal */
  field(value: unknown, max = 256): string {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > max ||
      [...value].some((character) => character.charCodeAt(0) <= 0x1f)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
    return value;
  }
  /** @internal */
  async runtime(params: unknown, existing?: Promise<unknown>, scope?: SessionScopeClaim) {
    // Reads use the runtime's own limits. Control entries enforce write admission before dispatch.
    return waitForSessionRequest(
      existing ??
        (scope
          ? claimedSessionRead(this, this.negotiateQueueAttachments(params), scope)
          : this.runtimeCall(params)),
      snapshotField(params, "operation"),
    );
  }
  /** @internal */
  scopedSessionRead(
    res: ConversationResponse,
    hash: string,
    sessionId: string,
    registeredLan?: boolean,
    codexOnly?: boolean,
    acceptGrantChange?: (stamp: string) => boolean,
  ) {
    return scopedSessionRead(
      this,
      res,
      hash,
      sessionId,
      registeredLan,
      codexOnly,
      acceptGrantChange,
    );
  }
  private runtimeCall(params: unknown, shareForScope = true): Promise<unknown> {
    const catalog = snapshotField(params, "operation") === "catalog";
    const readerScope = this.readerScope();
    const read = this.requestSession(
      catalog ? { ...(params as Record<string, unknown>), readerScope } : params,
    );
    if (shareForScope && catalog && canShareCatalogRequest(params as object)) {
      const flight = { boot: this.bootId, readerScope, read };
      this.catalogFlight = flight;
      const release = () => {
        if (this.catalogFlight === flight) this.catalogFlight = undefined;
      };
      read.then(release, release);
    }
    return read;
  }
  /** @internal */
  catalogSession(sessionId: string) {
    return catalogSession(this, sessionId);
  }
  /** @internal */
  scopeCatalog(): Promise<unknown> {
    return scopeCatalog(this);
  }
  /** @internal */
  taskSummary(
    hash: string,
    catalog?: Parameters<typeof taskSummary>[2],
  ): ReturnType<typeof taskSummary> {
    return taskSummary(this, hash, catalog);
  }
  /** @internal */
  async handle(
    req: ConversationRequest,
    res: ConversationResponse,
    control: ActionOutcome,
    trustedLocal = false,
  ) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob: ${this.previewOrigin}; media-src blob:${this.previewOrigin ? ` ${this.previewOrigin}` : ""}; frame-src ${this.previewOrigin || "'none'"}; connect-src 'self' ${this.previewOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    this.expire();
    this.checkCredentialExpiry();
    const lan = this.options.mode === "lan";
    // 地址暂时不在网卡列表里时只拒绝本次请求；是否停止监听由 checkLanAddress 的连续缺失计数决定。
    if (lan && !this.addresses.some((entry) => entry.address === this.config.lanAddress))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.lanAddressUnavailable);
    const localOrigin = `http://${lan ? this.config.lanAddress : "127.0.0.1"}:${this.config.port}`;
    const host = req.headers.host;
    const external =
      !lan && !!this.config.externalOrigin && host === new URL(this.config.externalOrigin).host;
    if (host !== new URL(localOrigin).host && !external)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHost);
    const origin = lan ? HOSTED_ORIGIN : external ? this.config.externalOrigin : localOrigin;
    if (lan && req.headers.origin !== origin)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidOrigin);
    if (req.headers.origin && req.headers.origin !== origin)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidOrigin);
    // External apps may open the public shell. This exception never covers API or embedded reads.
    const navigationPath = (req.url || "/").split("?")[0];
    const pageNavigation =
      (req.method === "GET" || req.method === "HEAD") &&
      (navigationPath === "/" || navigationPath === "/index.html") &&
      req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "document";
    if (!lan && req.headers["sec-fetch-site"] === "cross-site" && !pageNavigation)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.crossSiteRequest);
    const cookieName = external ? "ak_web_secure" : "ak_web_local";
    let raw = lan
      ? req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
      : req.headers.cookie
          ?.split(";")
          .map((v) => v.trim())
          .find((v) => v.startsWith(`${cookieName}=`))
          ?.slice(cookieName.length + 1);
    let hash = trustedLocal
      ? "desktop-local"
      : raw && /^[A-Za-z0-9_-]{43}$/.test(raw)
        ? digest(raw)
        : "";
    // 已配对设备各自一份额度；未认证流量（含静态资源、预检、配对）共享一个池。
    // 经 relay 进来的请求都来自本机 frpc，拿不到真实客户端地址，无法再按 IP 细分。
    const pairedCredential =
      !trustedLocal && hash
        ? this.credentials.find((c) => c.hash === hash && !this.credentialExpired(c))
        : undefined;
    const paired = pairedCredential !== undefined;
    const url = new URL(req.url || "/", origin);
    // Classified before the first limit, so a control it turns away still says it was never
    // dispatched; without an outcome the client has to treat the request as unknown.
    control.request =
      url.pathname.startsWith(`${REMOTE_ROUTE_BASE}/`) &&
      isControlRequest(
        req.method,
        url.pathname.slice(REMOTE_ROUTE_BASE.length),
        url.searchParams.get("operation"),
      );
    if (lan) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Expose-Headers", "Retry-After");
      res.setHeader("Vary", "Origin");
    }
    if (!trustedLocal) {
      const category = remoteRateCategory(req.method, url.pathname);
      const at = Date.now();
      const deviceId = pairedCredential?.device.id;
      control.rateDiagnostic = { deviceId, category, at };
      this.rateDiagnostics.observe(deviceId, category, false, at);
      if (paired)
        this.rate(
          `paired:${hash}`,
          PAIRED_REQUEST_LIMIT,
          pairedRateClass(req.method, url.pathname, lan),
        );
      else this.rate("anonymous", 600);
    }
    if (paired && url.pathname.startsWith("/api/")) this.seen.set(hash, Date.now());
    if (!url.pathname.startsWith("/api/")) {
      if (lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
      return serveStatic(this, req, res);
    }
    res.setHeader("Cache-Control", "no-store");
    if (!url.pathname.startsWith(`${REMOTE_ROUTE_BASE}/`))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
    const requestedPath = url.pathname.slice(REMOTE_ROUTE_BASE.length);
    if (lan && req.method === "OPTIONS") {
      const method = req.headers["access-control-request-method"];
      const headers = String(req.headers["access-control-request-headers"] ?? "")
        .split(",")
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);
      if (
        !lanPreflightAllowed(method, requestedPath) ||
        headers.some(
          (header) =>
            !(requestedPath === REMOTE_ROUTE.sessionMedia && header === "range") &&
            ![
              "authorization",
              "content-type",
              "x-csrf-token",
              REMOTE_HEADERS.protocol.toLowerCase(),
              "x-agentkib-client",
              "last-event-id",
            ].includes(header),
        )
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidPreflight);
      res.setHeader("Access-Control-Allow-Methods", method!);
      res.setHeader(
        "Access-Control-Allow-Headers",
        `Authorization, Content-Type, X-CSRF-Token, ${REMOTE_HEADERS.protocol}, Last-Event-ID${requestedPath === REMOTE_ROUTE.sessionMedia ? ", Range" : ""}`,
      );
      if (req.headers["access-control-request-private-network"] === "true")
        res.setHeader("Access-Control-Allow-Private-Network", "true");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && requestedPath === REMOTE_ROUTE.info)
      return this.json(res, 200, {
        // Legacy hosted clients check this before authentication or any reads.
        // Negotiate realtime separately so their history and receipt access survives.
        protocolVersion: REMOTE_VERSIONS.hostDiscovery.advertised,
        conversationProtocolVersion: CONVERSATION_PROTOCOL_VERSION,
        transport: lan ? "lan" : "local",
        capabilities: {
          [REMOTE_CAPABILITIES.info.read]: true,
          [REMOTE_CAPABILITIES.info.send]: this.controlsEnabled(),
          [REMOTE_CAPABILITIES.info.approve]: this.controlsEnabled(),
        },
      });
    control.request = isControlRequest(
      req.method,
      requestedPath,
      url.searchParams.get("operation"),
    );
    if (control.request) requireConversationProtocol(req);
    // Protocol and LAN rules use the public route. The shared handlers keep its Codex scope.
    const legacyOperation =
      req.method === "POST" && requestedPath.startsWith(REMOTE_LEGACY_CODEX.prefix)
        ? requestedPath.slice(REMOTE_LEGACY_CODEX.prefix.length)
        : undefined;
    const path =
      legacyOperation !== undefined
        ? REMOTE_LEGACY_CODEX.postTarget
        : req.method === "GET"
          ? (CODEX_READ_ALIASES.get(requestedPath) ?? requestedPath)
          : requestedPath;
    const legacyCodex = path !== requestedPath;
    let browser = trustedLocal
      ? ({ csrf: "desktop-local", expiresAt: Number.MAX_SAFE_INTEGER } as Browser)
      : this.browsers.get(hash);
    let bearerToken: string | undefined;
    if (lan && req.headers.authorization && !browser && !pairedCredential)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (!browser && hash && pairedCredential) {
      browser = { csrf: token(), expiresAt: Date.now() + MAX_AGE };
      this.browsers.set(hash, browser);
    }
    if (req.method === "GET" && path === REMOTE_ROUTE.access) {
      if (!browser) {
        this.rate("bootstrap", 60);
        if (this.browsers.size >= 1024)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.clientLimit);
        raw = token();
        hash = digest(raw);
        browser = { csrf: token(), expiresAt: Date.now() + 300_000 };
        this.browsers.set(hash, browser);
        if (lan) bearerToken = raw;
        else
          res.setHeader(
            "Set-Cookie",
            `${cookieName}=${raw}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE / 1000}${external ? "; Secure" : ""}`,
          );
      }
      const credential = pairedCredential;
      const loginRequired = !trustedLocal && accountLoginRequired(this);
      const loginContext = loginRequired ? requireCloudLoginContext(this) : undefined;
      const binding = credential ? credential.account : browser.account;
      const bound = validCloudBinding(this, binding);
      browser.accountChallenge ??= binding?.hostChallenge ?? token();
      const device = trustedLocal
        ? this.localDevice
        : !loginRequired || bound
          ? credential?.device
          : undefined;
      // A pairing bound to an account login is renewed here; its cookie follows the new lifetime.
      if (!lan && raw && credential?.account && !browser.ended)
        res.setHeader(
          "Set-Cookie",
          `${cookieName}=${raw}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((credential.expiresAt - Date.now()) / 1000))}${external ? "; Secure" : ""}`,
        );
      const historyAccess =
        device && !browser.ended && this.options.historyRequest
          ? await historyAccessScope(this, hash).catch((error: unknown) =>
              rejectAccessRead(error, () => this.grant(hash)),
            )
          : undefined;
      const directConnection =
        external && device && !browser.ended ? this.relay?.directConnection : undefined;
      const [computerName, disabledSessionProviders] =
        device && !browser.ended
          ? await Promise.all([
              this.options.computerName?.().catch(() => undefined),
              this.readDisabledSessionProviders(),
            ])
          : [];
      return this.json(res, 200, {
        status: browser.ended
          ? "ended"
          : device
            ? "approved"
            : browser.pending
              ? "pending"
              : REMOTE_ERROR_CODES.unpaired,
        protocolVersion: CONVERSATION_PROTOCOL_VERSION,
        ...(device && !browser.ended
          ? { [REMOTE_CAPABILITIES.access.messageTextLimitBytes]: SESSION_MESSAGE_LIMITS.bytes }
          : {}),
        ...(device &&
          !browser.ended && {
            [REMOTE_CAPABILITIES.access.sendQueueVersion]: this.sendQueueVersion(),
          }),
        [REMOTE_CAPABILITIES.access.readStateVersion]: REMOTE_FEATURE_VERSIONS.readStateVersion,
        ...(device && !browser.ended && !this.options.acceptanceSessionId
          ? {
              [REMOTE_CAPABILITIES.access.readStateMarkVersion]:
                REMOTE_FEATURE_VERSIONS.readStateMarkVersion,
            }
          : {}),
        ...(device && !lan && !browser.ended && this.claudeSessionRequest
          ? {
              [REMOTE_CAPABILITIES.access.projectAgentAssignmentVersion]:
                REMOTE_FEATURE_VERSIONS.projectAgentAssignmentVersion,
            }
          : {}),
        ...(device && !trustedLocal && !browser.ended
          ? {
              [REMOTE_CAPABILITIES.access.pendingInteractions]: {
                version: REMOTE_FEATURE_VERSIONS.pendingInteractions,
              },
            }
          : {}),
        ...(device &&
        !browser.ended &&
        this.options.verifiedClaudeManaged &&
        this.options.sessionRequest &&
        !this.options.acceptanceSessionId
          ? {
              [REMOTE_CAPABILITIES.access.answerNotesVersion]:
                REMOTE_FEATURE_VERSIONS.answerNotesVersion,
              ...claudeSendAccess(this.options.scopeRuntime),
            }
          : {}),
        ...(device && !browser.ended && this.options.conversationHub
          ? {
              [REMOTE_CAPABILITIES.access.taskSummaryVersion]:
                REMOTE_FEATURE_VERSIONS.taskSummaryVersion,
            }
          : {}),
        ...(device &&
        !browser.ended &&
        this.options.approvalRules &&
        !this.options.acceptanceSessionId
          ? {
              [REMOTE_CAPABILITIES.access.approvalRulesVersion]:
                REMOTE_FEATURE_VERSIONS.approvalRulesVersion,
            }
          : {}),
        ...(device &&
        !browser.ended &&
        this.options.sessionRequest &&
        !this.options.acceptanceSessionId
          ? {
              [REMOTE_CAPABILITIES.access.approvalAuditVersion]:
                REMOTE_FEATURE_VERSIONS.approvalAuditVersion,
            }
          : {}),
        ...(device &&
        !browser.ended &&
        this.options.notificationPolicy &&
        !this.options.acceptanceSessionId
          ? {
              [REMOTE_CAPABILITIES.access.pushPolicyVersion]: notificationPolicyVersion(url),
              [REMOTE_CAPABILITIES.access.pushActivityVersion]:
                REMOTE_FEATURE_VERSIONS.pushActivityVersion,
            }
          : {}),
        csrfToken: browser.csrf,
        bootId: this.bootId,
        device: browser.ended ? undefined : device,
        pending: browser.pending,
        pairingMode: lan ? "confirmation" : "code",
        experimentalEnabled: this.controlsEnabled(undefined, device),
        ...(device && !browser.ended && disabledSessionProviders
          ? { [REMOTE_CAPABILITIES.access.disabledSessionProviders]: disabledSessionProviders }
          : {}),
        ...(computerName ? { computerName } : {}),
        ...(historyAccess
          ? {
              [REMOTE_CAPABILITIES.access.historySearch]: true,
              historySearchScope: historyAccess.token,
            }
          : {}),
        ...(directConnection &&
        directConnection.controlOrigin === this.config.externalOrigin &&
        directConnection.previewOrigin === this.previewOrigin
          ? { [REMOTE_CAPABILITIES.access.directConnection]: directConnection }
          : {}),
        ...(bearerToken ? { bearerToken } : {}),
        ...(url.searchParams.get("rateDiagnostics") === "1" &&
        device &&
        credential &&
        !browser.ended
          ? { rateDiagnostics: this.rateDiagnostics.snapshot(this.grant(hash).id) }
          : {}),
        // Additive: only a pairing that can be notified learns that it can subscribe.
        ...(device && credential && !browser.ended && pushReady(this, credential)
          ? {
              [REMOTE_CAPABILITIES.access.push]: {
                version: REMOTE_FEATURE_VERSIONS.push,
                activityEnvelopeVersion: REMOTE_FEATURE_VERSIONS.activityEnvelopeVersion,
                subscribed: !!credential.push,
                ...(this.options.notificationPolicy && !this.options.acceptanceSessionId
                  ? { approvalActionsVersion: REMOTE_FEATURE_VERSIONS.approvalActionsVersion }
                  : {}),
                ...(credential.push
                  ? { alerts: credential.push.alerts, liveActivity: credential.push.liveActivity }
                  : {}),
              },
            }
          : {}),
        ...(loginRequired && loginContext
          ? {
              [REMOTE_CAPABILITIES.access.accountLogin]: {
                required: true,
                proofVersion: REMOTE_FEATURE_VERSIONS.accountLoginProofVersion,
                deviceId: loginContext.deviceId,
                challenge: browser.accountChallenge,
                bound,
                ...(bound ? { accountId: loginContext.accountId } : {}),
              },
            }
          : {}),
      });
    }
    if (!browser) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unpaired);
    // Trusted IPC GETs still use the runtime read limits and route-specific limits.
    // Catalog and transcript refreshes must not exhaust the desktop's write budget.
    if (!paired && (!trustedLocal || req.method !== "GET")) this.rate(hash, API_REQUEST_LIMIT);
    const route = { req, res, control, url, path, hash, trustedLocal, lan, legacyCodex };
    if (req.method === "POST") {
      if (req.headers.origin !== origin || req.headers["x-csrf-token"] !== browser.csrf)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.csrfRejected);
      // This upload consumes the request stream instead of the JSON body.
      const upload = matchAttachmentUpload(this, route);
      if (upload) return upload();
      const messagePermission = conversationMessagePermission(path, legacyOperation, lan);
      const body = await readConversationJson(
        req,
        res,
        messagePermission && (trustedLocal || paired)
          ? { path, legacyOperation, authorize: () => this.grant(hash, messagePermission) }
          : undefined,
      );
      const context = { ...route, body, legacyOperation };
      // Each matcher claims its branch synchronously, before the handler can suspend.
      const match =
        matchFollowUpPreference(this, route, body) ??
        matchUserTodoWrite(this, context) ??
        matchControlPreflight(this, context) ??
        matchDeviceSessionWrite(this, context) ??
        matchHistoryPost(this, context) ??
        matchManagedAction(this, context) ??
        matchDevicePost(this, { ...context, browser, external, cookieName });
      if (match) return match();
      return handleControlPost(this, context);
    }
    if (req.method !== "GET") throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.methodNotAllowed);
    this.grant(hash);
    shadowSessionRead(this, res, path, url, hash, legacyCodex);
    const match =
      matchFollowUpPreference(this, route) ??
      matchUserTodoRead(this, route) ??
      matchNotificationRead(this, route) ??
      matchApprovalRead(this, route) ??
      matchReadState(this, route) ??
      matchSessionImage(this, route) ??
      matchSessionMedia(this, route) ??
      matchHistoryStatus(this, route) ??
      matchAttachmentList(this, route) ??
      matchSessionRead(this, route);
    if (match) return match();
    return handleStreams(this, route);
  }
}
