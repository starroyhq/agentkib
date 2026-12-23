import type { DesktopReadDelivery } from "./read-delivery";
import type { SendScopeAdmission } from "./send-scope-admission";
import { createHash, randomBytes } from "node:crypto";
import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_HEADERS,
  type ManagedAgent,
  type RuntimeHandshakeResult,
  type SessionApprovalAuditContext,
  type ClaudeSendPhase,
  type SessionScopeClaim,
  type SendScope,
} from "@agentkib/runtime-protocol";
import type { AccountBinding } from "./access-state";
import type { ConversationDispatchControl } from "./managed-websocket";
import type { RemoteRateCategory } from "./rate-diagnostics";
import type { workspaceResumeConfirmation } from "./codex-workspace-resume";
import { HttpError } from "./http-error";
import type { codexPermission } from "./session-capability-projection";
import type { ConversationRequest, ConversationResponse } from "./conversation-transport";
import type { RelayStatus } from "./relay/manager";
import type { WebConfig } from "./web-access-config";
import type { LocalRuntimeTraceEvent } from "@agentkib/backend/local-runtime-trace";
import type { nativeApprovalRules } from "@agentkib/backend/approval-rule-providers";
import type { ConversationHub } from "../conversation-hub";
import type { NotificationPolicyStore } from "../push/policy";
import type { ReadCatalogRegistry } from "./catalog-read";
import type { HostScopeReplica } from "./scope-replica";
import type { SessionScopeShadow } from "./session-scope-shadow";
import type { lanAddresses } from "./service";
import type { createWebControlState } from "./web-control-state";
import type { QueuedUploadCustodyReader } from "./attachments";

export interface WebDevice {
  /** Code-authorized browsers follow the registered workspace catalog dynamically. */
  accessMode?: "full";
  id: string;
  name: string;
  send: boolean;
  approve: boolean;
  manage?: boolean;
  files?: boolean;
  attachments?: boolean;
  advancedControl?: boolean;
  organize?: boolean;
  settings?: boolean;
  extendedApproval?: boolean;
  createdAt: number;
}

export interface WebPending {
  id: string;
  name: string;
  verification: string;
  expiresAt: number;
}

export interface WebAdminStatus {
  pairingMode?: "code" | "confirmation";
  config: WebConfig;
  running: boolean;
  error?: string;
  localUrl: string;
  experimentalAvailable: boolean;
  acceptanceSessionId?: string;
  code?: { value: string; expiresAt: number; access: WebAccessLevel };
  pending: WebPending[];
  devices: WebAdminDevice[];
  mode?: "lan" | "local";
  addresses?: Array<{ name: string; address: string }>;
  connectionUrl?: string;
  workspaces?: { id: string; name: string; path: string }[];
  relay?: RelayStatus;
}

/** 授权码配对的权限档位；LAN 确认配对仍按单项权限逐个授予。 */
export type WebAccessLevel = "read" | "full";

/**
 * `accountBound`: the pairing ends when the phone's account login ends (and renews meanwhile).
 * `online`: the device follows a stream from this computer now, or made a request in the last
 * minute. Kept in memory only.
 */
export type WebAdminDevice = WebDevice & {
  accessLevel?: WebAccessLevel;
  accountBound?: boolean;
  online?: boolean;
};

export type WebAdminRequest = { target?: "lan" } & (
  | { operation: "status" }
  | { operation: "generate-code"; access?: WebAccessLevel }
  | { operation: "set-access"; id: string; access: WebAccessLevel }
  | {
      operation: "configure";
      enabled: boolean;
      port: number;
      externalOrigin: string;
      experimentalEnabled: boolean;
      lanAddress?: string;
      allowPlaintext?: boolean;
      allowedWorkspaceIds?: string[];
      extraRoots?: { id: string; name: string; path: string }[];
      previewBytesPerSecond?: number;
      relay?: WebConfig["relay"];
    }
  | {
      operation: "relay-start" | "remote-enable";
      brokerUrl: string;
      frpcPath?: string;
      inviteCode?: string;
      reenroll?: boolean;
    }
  | { operation: "relay-stop" }
  | {
      operation: "approve";
      id: string;
      send: boolean;
      approve: boolean;
      manage?: boolean;
      files?: boolean;
      attachments?: boolean;
      advancedControl?: boolean;
      organize?: boolean;
      settings?: boolean;
      extendedApproval?: boolean;
    }
  | { operation: "reject" | "revoke"; id: string }
);

export type AccountSessions = { accountId: string; sessions: { id: string; kind: string }[] };

export type Browser = {
  csrf: string;
  expiresAt: number;
  pending?: WebPending;
  ended?: boolean;
  accountChallenge?: string;
  account?: AccountBinding;
};

export type Availability = { available: boolean; reason?: string };

export type ContextResourceReference = {
  kind: "file" | "directory" | "skill" | "plugin" | "app";
  id?: string;
  relativePath?: string;
};

export type ContextResourceScope = { deviceId: string; sessionId: string; workspaceId: string };

export type RememberedContextResource = ContextResourceScope &
  (
    | { draftAgent?: ManagedAgent; artifactId: string; revision: string }
    | { draftAgent: ManagedAgent; reference: ContextResourceReference }
  );

export type ActionOutcome = ConversationDispatchControl & {
  rateDiagnostic?: { deviceId?: string; category: RemoteRateCategory; at: number };
};

export function requireConversationProtocol(req: ConversationRequest) {
  if (req.headers[REMOTE_HEADERS.protocol.toLowerCase()] !== String(CONVERSATION_PROTOCOL_VERSION))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.incompatibleProtocol);
}

export type ActionAdmission = {
  hash: string;
  grantStamp: string;
  operation: string;
  body: Record<string, unknown>;
  control: ActionOutcome;
  permission: ReturnType<typeof codexPermission>;
  device: WebDevice;
  sessionId: string;
  requestId: string;
  workspaceId: string;
  removeDeletedUploads?: () => Promise<void>;
  legacyCodex: boolean;
  opensPicker: boolean;
  settingsControl: boolean;
  expectedSendScope: SendScope | undefined;
  sendScope: SendScopeAdmission;
  prior: Record<string, unknown> | undefined;
  publicInputHash: string | undefined;
};

export type ActionDispatch = {
  dispatched: boolean;
  executionMode?: string;
  terminalAttachments?: true;
  newlyPinnedDevice?: string;
  historyScopeKey?: string;
};

export const token = () => randomBytes(32).toString("base64url");

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

export type DevicePermissions = Required<Pick<WebDevice, keyof typeof REMOTE_CAPABILITIES.device>>;

// 只读仍保留 accessMode: "full" 的工作区范围（跟随已登记工作区），
// 但所有写操作权限关闭；服务端每次请求都按这些标志重新授权。
export const CODE_ACCESS_PERMISSIONS: Record<WebAccessLevel, DevicePermissions> = {
  read: {
    send: false,
    approve: false,
    manage: false,
    files: true,
    attachments: false,
    advancedControl: false,
    organize: false,
    settings: false,
    extendedApproval: false,
  },
  full: {
    send: true,
    approve: true,
    manage: true,
    files: true,
    attachments: true,
    advancedControl: true,
    organize: true,
    settings: true,
    extendedApproval: true,
  },
};

/**
 * Besides Codex, these execution modes scope controls to the workspace the provider reports.
 */
export const WORKSPACE_SCOPED_MODES: readonly string[] = [
  "claude-managed",
  "claude-follower",
  "acp-managed",
  "devin-print",
  "dsh-follower",
];

export type SessionTarget = "codex" | "claude-code";

export type HostSessionRequest = {
  host: {
    target?: SessionTarget;
    request: Record<string, unknown>;
    terminalDisplay?: true;
    claudeSendPhase?: ClaudeSendPhase;
    restrictCodexNativePolicy?: true;
    standaloneDelete?: true;
    workspaceResume?: ReturnType<typeof workspaceResumeConfirmation>;
    approvalAudit?: SessionApprovalAuditContext;
    scope?: SessionScopeClaim;
  };
};

export type SessionDispatch = (params: unknown) => Promise<unknown>;

export interface WebAccessOptions {
  projectAgentPlatform?: NodeJS.Platform;
  catalogRegistry?: () => ReadCatalogRegistry | undefined;
  conversationHub?: ConversationHub;
  desktopOrigin?: string;
  dataDir: string;
  readQueuedUploadCustody?: QueuedUploadCustodyReader;
  staticDir: string;
  traceRequest?: (event: LocalRuntimeTraceEvent) => void;
  scopeShadow?: SessionScopeShadow;
  sessionRequest?: (input: HostSessionRequest) => Promise<unknown>;
  readDelivery?: DesktopReadDelivery;
  historyRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** In-process request fakes can supply only the session targets they implement. */
  runtimeRequest?: SessionDispatch;
  managedRequest?: SessionDispatch;
  claudeManagedRequest?: SessionDispatch;
  sessionProviderRequest?: SessionDispatch;
  receiptRequest?: (params: { requestId: string; deviceId: string }) => Promise<unknown>;
  createRelayCsr?: (params: {
    privateKeyDer: string;
    hosts: string[];
  }) => Promise<{ csrPem: string }>;
  bundledFrpcPath?: string;
  account?: {
    signedIn(): boolean;
    accountId(): string | undefined;
    ensureDeviceOwner(accountId?: string): Promise<void>;
    registerDevice(input: {
      registrationId: string;
      credential: string;
    }): Promise<Record<string, unknown>>;
  };
  /**
   * The live logins of the account this computer is signed in to; throws when signed out.
   * Phones paired during one of those logins lose their pairing when it ends.
   */
  accountSessions?: () => Promise<AccountSessions>;
  /**
   * The computer's name as its system settings show it. Approved devices get it with their
   * access, so a phone names the computer without an account.
   */
  computerName?: () => Promise<string | undefined>;
  workspaceRequest?: () => Promise<{ id: string; name: string; path: string }[]>;
  scopeReplica?: () => HostScopeReplica | undefined;
  scopeRuntime?: () => Pick<RuntimeHandshakeResult, "boot" | "capabilities"> | undefined;
  scopedSessionReads?: () => Promise<boolean>;
  supportsCatalogScope?: boolean;
  notificationPolicy?: NotificationPolicyStore;
  sendWhileRunningPreference?: (
    params: import("@agentkib/runtime-protocol").SendWhileRunningWrite | Record<string, never>,
  ) => Promise<{
    preference: import("@agentkib/runtime-protocol").SendWhileRunning | null;
    changed?: boolean;
  }>;
  onNotificationRead?: (sessionId: string, resultId: string) => void;
  approvalRules?: typeof nativeApprovalRules;
  verifiedCodex?: boolean;
  verifiedExperimental?: boolean;
  verifiedClaudeManaged?: boolean;
  enableClaudeScheduler?: boolean;
  enableSerialSessionScheduler?: boolean;
  verifiedAntigravityManaged?: boolean;
  disabledSessionProviders?: Partial<Record<ManagedAgent, string>>;
  /** DeepSeek Harness sessions connected through the AgentKib plugin (macOS only for now). */
  verifiedDshFollower?: boolean;
  /** Devin sessions run by AgentKib, one `devin -p` turn at a time. */
  verifiedDevinManaged?: boolean;
  acceptanceSessionId?: string;
  mode?: "lan";
  sharedControl?: ReturnType<typeof createWebControlState>;
  addresses?: typeof lanAddresses;
  onPairingRequested?: () => void;
}

export type RouteContext = {
  req: ConversationRequest;
  res: ConversationResponse;
  control: ActionOutcome;
  url: URL;
  path: string;
  hash: string;
  trustedLocal: boolean;
  lan: boolean;
  legacyCodex: boolean;
};

export type PostRouteContext = RouteContext & {
  body: Record<string, unknown>;
  legacyOperation: string | undefined;
};

export type DevicePostRouteContext = PostRouteContext & {
  browser: Browser;
  external: boolean;
  cookieName: string;
};

export type RouteHandler = () => void | Promise<void>;
