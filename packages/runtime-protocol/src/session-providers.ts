import type { ProjectAgentWorkerAction } from "./project-agent-eligibility";
import type { ManagedAgent } from "./agents";
import type { ApprovalRuleCapability } from "./approval-oversight";
import type { REMOTE_SESSION_ACTIVITIES_CONTRACT } from "./generated/remote-contract";
import type { SubagentStatus } from "./subagents";
import { claudeModelIdentity, claudeModelOption } from "./claude-models";
import { REMOTE_ERROR_CODES } from "./generated/remote-contract";

export const SESSION_RESOURCE_LIMIT = 10;
export const SESSION_OUTCOME_GRACE_MS = 2 * 60_000;

export type SessionQueueAction =
  | "list"
  | "add"
  | "update"
  | "delete"
  | "reorder"
  | "start"
  | "pause"
  | "resume"
  | "steer";

export type SessionManagementCapability = "rename" | "archive" | "unarchive" | "delete" | "fork";

export interface SessionExecution {
  owner: "agentkib" | "terminal" | "native-app" | "external" | null;
  observed: boolean;
  confidence: "live" | "inferred" | "unknown";
}

export interface SessionFeedback {
  code: string;
  params?: Readonly<Record<string, string | number | boolean>>;
}

export type SessionApprovalKind =
  | "command"
  | "files"
  | "network"
  | "permissions"
  | "tool"
  | "mcp"
  | "unknown";

export interface SessionActionAvailability {
  available: boolean;
  reason?: string;
}

export type SessionQueueItemActions = Partial<
  Record<"update" | "delete" | "reorder" | "steer", SessionActionAvailability>
>;

/** Host queue state, independent of the running turn and Project Agent delegation. */
export interface SessionSchedule {
  paused: boolean;
  reason: string | null;
  /** Queue revision only. Session controls use the live revision. */
  revision: number;
  /** The original queued dispatch needs verification before resuming. */
  requiresReconcile?: true;
  /** Whether new Worker queue work needs the user to resolve the pause. */
  workerQueueRequiresResume?: boolean;
}

export interface SessionCommandEntry {
  name: string;
  description?: string;
  argumentHint?: string;
  aliases?: readonly string[];
  /** A client command names an existing resolver, which can use the arguments to choose an action. */
  run: { kind: "native" } | { kind: "client"; command: string };
}

export type SessionCommandMenu =
  | { state: "unverified" }
  | { state: "ready"; entries: readonly SessionCommandEntry[] };

export type SessionActivityKind = (typeof REMOTE_SESSION_ACTIVITIES_CONTRACT.kinds)[number];

export interface SessionActivity {
  /** Opaque identity scoped to the parent session. */
  id: string;
  kind: SessionActivityKind;
  /** Localizable host event, separate from the title reported by an Agent. */
  event?: "terminal-auto-adopted";
  /** Host-selected label. Empty uses the client's localized activity kind. */
  title: string;
  /** Unknown means the host has no current status evidence. */
  status: SubagentStatus;
  startedAt?: string | null;
  endedAt?: string | null;
  /** A readable subagent's ID in this parent's subagents API. */
  childId?: string;
  actions?: { stop?: SessionActionAvailability };
}

export interface SessionActivityCapabilities {
  kinds: readonly SessionActivityKind[];
  canStopIndividually: boolean;
  canOpenSubagentHistory: boolean;
}

export interface SessionProjectAgentCapabilities {
  readonly lead: boolean;
  readonly worker: boolean;
  readonly workerServiceTiers?: true;
}

interface SessionProviderIntegrationCapabilities {
  /** Bundled clients can read provider enum values that older paired clients lack. */
  usageLimitNotice?: "bundled-only";

  approvalRules?: ApprovalRuleCapability;
  commands?: { source: "built-in" | "reported" | "none" };
  /** Structured steps from observed native turns. A live snapshot may have no plan yet. */
  planProgress?: { executionModes: readonly string[] };
  /** Native pending interactions the provider can describe. Live grants still determine availability. */
  pendingInteractions?: { approval?: true; question?: true };
  queue?: { actions: readonly SessionQueueAction[] };
  projectAgent?: SessionProjectAgentCapabilities;
  /** Local registration of Electron/Node host platform names, omitted when unrestricted. */
  projectAgentPlatforms?: readonly string[];
  projectAgentWorkerActions?: readonly ProjectAgentWorkerAction[];
  /** A locally managed turn may be resumed after an explicit desktop quit. */
  resumeAfterQuit?: boolean;
  /** The provider's native integration, even when no session is connected to it. */
  connection?: { kind: "native-app" | "terminal-bridge" | "plugin-bridge" | "acp" };
  permissionField?: "policyId" | "permissionMode";
  /** Catalog organization goes to the provider when native support has been verified. */
  pinning?: "native" | "native-with-local-fallback";
  activities?: SessionActivityCapabilities & {
    /** Activity kinds a connected terminal can observe independently of the managed runner. */
    terminal?: SessionActivityCapabilities;
  };
}

/**
 * Stable provider capabilities. A session's live capabilities and the device's grants still
 * determine what can be used now. Model lists and writable fields come from the provider's
 * runtime response.
 */
export interface SessionProviderCapabilities extends SessionProviderIntegrationCapabilities {
  history: {
    readState: boolean;
    /** Native history can supply read-only question cards. */
    questionnaire?: true;
  };
  operations: { execution: boolean };
  /** Stable session toolbar slots; live grants determine whether each action can run. */
  composer?: {
    modelPicker: boolean;
    permissionPicker: boolean;
    attachments: boolean;
    workspaceResources: boolean;
    plan: boolean;
    goal: boolean;
  };
  create: {
    mode: "empty" | "with-first-message";
    catalogScope: "host" | "workspace";
    attachments: boolean;
    serviceTiers: boolean;
    /** Fixed toolbar slots. The host supplies the choices and grants separately. */
    modelPicker?: boolean;
    permissionPicker?: boolean;
    agentPresets?: boolean;
    verifyStartupModel?: boolean;
    planMode?: "mode" | "permissionMode";
    workspaceResources?: boolean;
    goal?: boolean;
    goalBudget?: "rounds";
  };
  models: {
    selection: "independent" | "variants";
    modelDefault: boolean;
    effortDefault: boolean;
    clearEffort: boolean;
    fastTierIds: readonly string[];
    prepare?: boolean;
    nativePicker?: boolean;
  };
  contextUsage: "live" | "last-request" | "unsupported";
}

export interface BasicSessionProviderCapabilities extends SessionProviderIntegrationCapabilities {
  composer: { surface: "basic" };
  history: SessionProviderCapabilities["history"] & { readState: false };
  operations: { execution: false };
  contextUsage: SessionProviderCapabilities["contextUsage"];
  controls: readonly ("send" | "stop" | "approve")[];
}

// The legacy options and settings responses serialize this declaration verbatim.
const MANAGED_CAPABILITIES = {
  codex: {
    history: { readState: true },
    pendingInteractions: { approval: true, question: true },
    operations: { execution: true },
    composer: {
      modelPicker: true,
      permissionPicker: true,
      attachments: true,
      workspaceResources: true,
      plan: true,
      goal: true,
    },
    create: {
      mode: "empty",
      catalogScope: "host",
      attachments: true,
      serviceTiers: true,
      modelPicker: true,
      permissionPicker: true,
      planMode: "mode",
      workspaceResources: true,
      goal: true,
    },
    models: {
      selection: "independent",
      modelDefault: false,
      effortDefault: false,
      clearEffort: false,
      fastTierIds: ["fast", "priority"],
    },
    contextUsage: "live",
  },
  "claude-code": {
    history: { readState: true },
    pendingInteractions: { approval: true, question: true },
    operations: { execution: true },
    composer: {
      modelPicker: true,
      permissionPicker: true,
      attachments: true,
      workspaceResources: true,
      plan: true,
      goal: true,
    },
    create: {
      mode: "empty",
      catalogScope: "workspace",
      attachments: true,
      serviceTiers: false,
      modelPicker: true,
      permissionPicker: true,
      verifyStartupModel: true,
      planMode: "permissionMode",
      workspaceResources: true,
      goal: true,
    },
    models: {
      selection: "independent",
      modelDefault: true,
      effortDefault: true,
      clearEffort: true,
      fastTierIds: [],
      prepare: true,
      nativePicker: true,
    },
    contextUsage: "live",
  },
  "deepseek-harness": {
    history: { readState: false },
    pendingInteractions: { approval: true, question: true },
    operations: { execution: true },
    composer: {
      modelPicker: true,
      permissionPicker: true,
      attachments: true,
      workspaceResources: true,
      plan: true,
      goal: true,
    },
    create: {
      mode: "empty",
      catalogScope: "workspace",
      attachments: true,
      serviceTiers: false,
      modelPicker: true,
      permissionPicker: true,
      agentPresets: true,
      goal: true,
      goalBudget: "rounds",
    },
    models: {
      selection: "independent",
      modelDefault: true,
      effortDefault: true,
      clearEffort: false,
      fastTierIds: [],
    },
    contextUsage: "live",
  },
  devin: {
    history: { readState: true },
    pendingInteractions: { approval: true },
    operations: { execution: false },
    composer: {
      modelPicker: true,
      permissionPicker: true,
      attachments: true,
      workspaceResources: true,
      plan: false,
      goal: false,
    },
    create: {
      mode: "with-first-message",
      catalogScope: "workspace",
      attachments: false,
      serviceTiers: true,
      modelPicker: true,
      permissionPicker: true,
    },
    models: {
      selection: "variants",
      modelDefault: true,
      effortDefault: true,
      clearEffort: false,
      fastTierIds: ["fast", "priority", "lightning"],
    },
    contextUsage: "last-request",
  },
  // Antigravity CLI's `agy acp` (1.5.14): a session's model, thought level and mode are its own
  // ACP options; a new session starts with its first message.
  antigravity: {
    history: { readState: false },
    pendingInteractions: { approval: true },
    operations: { execution: false },
    composer: {
      modelPicker: true,
      permissionPicker: true,
      attachments: true,
      workspaceResources: false,
      plan: false,
      goal: false,
    },
    create: {
      mode: "with-first-message",
      catalogScope: "workspace",
      attachments: false,
      serviceTiers: false,
      modelPicker: true,
      permissionPicker: true,
    },
    models: {
      selection: "independent",
      modelDefault: true,
      effortDefault: true,
      clearEffort: false,
      fastTierIds: [],
    },
    contextUsage: "live",
  },
} satisfies Record<ManagedAgent, SessionProviderCapabilities>;

const PROVIDERS = {
  codex: {
    ...MANAGED_CAPABILITIES.codex,
    planProgress: { executionModes: ["codex-managed", "codex-follower"] },
    approvalRules: { list: true, revoke: false },
    resumeAfterQuit: true,
    history: { ...MANAGED_CAPABILITIES.codex.history, questionnaire: true },
    commands: { source: "built-in" },
    projectAgent: { lead: true, worker: true, workerServiceTiers: true },
    projectAgentWorkerActions: ["send", "queue", "steer", "stop", "restart"],
    queue: { actions: ["list", "add", "update", "delete", "reorder", "start", "resume"] },
    connection: { kind: "native-app" },
    pinning: "native-with-local-fallback",
    permissionField: "policyId",
    activities: {
      kinds: ["subagent"],
      canStopIndividually: false,
      canOpenSubagentHistory: true,
    },
  },
  "claude-code": {
    ...MANAGED_CAPABILITIES["claude-code"],
    planProgress: { executionModes: ["claude-managed"] },
    approvalRules: { list: true, revoke: true },
    resumeAfterQuit: true,
    history: { ...MANAGED_CAPABILITIES["claude-code"].history, questionnaire: true },
    commands: { source: "reported" },
    projectAgent: { lead: true, worker: true },
    projectAgentWorkerActions: ["send", "queue", "steer", "stop", "restart"],
    queue: { actions: ["list", "add", "update", "delete", "reorder", "pause", "resume", "steer"] },
    connection: { kind: "terminal-bridge" },
    permissionField: "permissionMode",
    activities: {
      kinds: ["background-task", "subagent", "terminal"],
      canStopIndividually: false,
      canOpenSubagentHistory: true,
      // The Mods getter lists retained subagents. Shell and Monitor tasks lack a complete API.
      terminal: {
        kinds: ["subagent"],
        canStopIndividually: false,
        canOpenSubagentHistory: false,
      },
    },
  },
  "deepseek-harness": {
    ...MANAGED_CAPABILITIES["deepseek-harness"],
    approvalRules: { list: false, revoke: false },
    resumeAfterQuit: true,
    history: { ...MANAGED_CAPABILITIES["deepseek-harness"].history, questionnaire: true },
    commands: { source: "reported" },
    projectAgent: { lead: true, worker: true },
    projectAgentWorkerActions: ["send", "queue", "steer", "stop"],
    queue: { actions: ["list", "add", "update", "delete", "resume", "steer"] },
    connection: { kind: "plugin-bridge" },
    pinning: "native",
    permissionField: "policyId",
    activities: { kinds: ["subagent"], canStopIndividually: false, canOpenSubagentHistory: true },
  },
  devin: {
    ...MANAGED_CAPABILITIES.devin,
    planProgress: { executionModes: ["devin-print"] },
    approvalRules: { list: true, revoke: false },
    commands: { source: "none" },
    projectAgent: { lead: true, worker: true },
    projectAgentWorkerActions: ["send", "queue", "stop", "restart"],
    queue: { actions: ["list", "add", "update", "delete", "reorder", "pause", "resume"] },
    permissionField: "permissionMode",
    activities: { kinds: ["subagent"], canStopIndividually: false, canOpenSubagentHistory: true },
  },
  antigravity: {
    ...MANAGED_CAPABILITIES.antigravity,
    usageLimitNotice: "bundled-only",
    planProgress: { executionModes: ["acp-managed"] },
    approvalRules: { list: true, revoke: false },
    commands: { source: "none" },
    projectAgent: { lead: true, worker: true },
    projectAgentPlatforms: ["darwin"],
    projectAgentWorkerActions: ["send", "queue", "stop", "restart"],
    queue: { actions: ["list", "add", "update", "delete", "reorder", "pause", "resume"] },
    connection: { kind: "acp" },
    permissionField: "permissionMode",
    activities: { kinds: [], canStopIndividually: false, canOpenSubagentHistory: false },
  },
} satisfies Record<ManagedAgent, SessionProviderCapabilities>;

export type SessionProviderAgent = keyof typeof MANAGED_CAPABILITIES;
export type LiveSessionAgent = keyof typeof PROVIDERS;

const modelCatalogPolicies: Partial<
  Record<
    LiveSessionAgent,
    { option: typeof claudeModelOption; identity: typeof claudeModelIdentity }
  >
> = {
  "claude-code": { option: claudeModelOption, identity: claudeModelIdentity },
};

/** Model matching policy stays local to the provider registry, outside the wire declaration. */
export function sessionModelCatalogPolicy(agent: unknown) {
  return typeof agent === "string" && Object.hasOwn(modelCatalogPolicies, agent)
    ? modelCatalogPolicies[agent as LiveSessionAgent]
    : undefined;
}

export type SessionProviderDeclaration =
  | SessionProviderCapabilities
  | BasicSessionProviderCapabilities;

export type ReadStateProvider = {
  [Agent in SessionProviderAgent]: (typeof PROVIDERS)[Agent]["history"]["readState"] extends true
    ? Agent
    : never;
}[SessionProviderAgent];

export function isSessionProviderAgent(agent: unknown): agent is SessionProviderAgent {
  return typeof agent === "string" && Object.hasOwn(MANAGED_CAPABILITIES, agent);
}

const MANAGEMENT_CAPABILITIES = {
  codex: ["rename", "archive", "unarchive", "delete", "fork"],
  "claude-code": ["rename", "delete", "fork"],
  "deepseek-harness": ["rename", "archive", "unarchive", "fork"],
  devin: ["rename", "delete"],
  antigravity: [],
} satisfies Record<SessionProviderAgent, readonly SessionManagementCapability[]>;

const CONDITIONAL_MANAGEMENT_CAPABILITIES: Partial<
  Record<SessionProviderAgent, { action: SessionManagementCapability; reason?: string }>
> = {
  "claude-code": { action: "archive", reason: REMOTE_ERROR_CODES.claudeTranscriptMissing },
  antigravity: { action: "delete" },
};

/** A conditional action occupies a menu slot only when the host offers it for this session. */
export function sessionManagementCapabilities(
  agent: unknown,
  capabilities?: {
    reason?: string | null;
    features?: Partial<Record<SessionManagementCapability, { available: boolean }>>;
  },
): readonly SessionManagementCapability[] {
  if (!isSessionProviderAgent(agent)) return [];
  const registered = MANAGEMENT_CAPABILITIES[agent];
  const conditional = CONDITIONAL_MANAGEMENT_CAPABILITIES[agent];
  if (!conditional) return registered;
  const feature = capabilities?.features?.[conditional.action];
  const offered = conditional.reason
    ? capabilities?.reason === conditional.reason && feature?.available === true
    : feature !== undefined;
  return offered ? [...registered, conditional.action] : registered;
}

const resumeCommandScopes: Readonly<
  Partial<Record<LiveSessionAgent, "workspace" | "desktop-local">>
> = {
  codex: "workspace",
  "claude-code": "workspace",
  devin: "desktop-local",
};

/** Host authorization policy, kept outside the Provider declaration sent to clients. */
export function sessionResumeCommandScope(agent: unknown) {
  return typeof agent === "string" && Object.hasOwn(resumeCommandScopes, agent)
    ? resumeCommandScopes[agent as LiveSessionAgent]
    : undefined;
}

/** The providers wired through the shared session registry. */
export function sessionProviderCapabilities(
  agent: unknown,
): SessionProviderCapabilities | undefined {
  return isSessionProviderAgent(agent) ? MANAGED_CAPABILITIES[agent] : undefined;
}

/** Includes the basic provider and integration capabilities for the typed session API. */
export function sessionProviderDeclaration(agent: unknown): SessionProviderDeclaration | undefined {
  if (agent === "antigravity") return PROVIDERS.antigravity;
  return isSessionProviderAgent(agent) ? PROVIDERS[agent] : undefined;
}

/** Providers with a platform restriction require a known host platform. */
export function sessionProjectAgentPlatformSupported(
  agent: unknown,
  hostPlatform: string | undefined,
): boolean {
  const platforms = sessionProviderDeclaration(agent)?.projectAgentPlatforms;
  return !platforms || (hostPlatform !== undefined && platforms.includes(hostPlatform));
}

export function sessionDetailCapabilities(agent: unknown): {
  composer?: { surface: "managed" | "basic" };
  history: SessionProviderCapabilities["history"];
  operations: { execution: boolean };
} {
  const provider = sessionProviderCapabilities(agent);
  if (provider)
    return {
      composer: { surface: "managed" },
      history: provider.history,
      operations: provider.operations,
    };
  return {
    history: { readState: false },
    operations: { execution: false },
  };
}

export function isReadStateProvider(agent: unknown): agent is ReadStateProvider {
  return sessionDetailCapabilities(agent).history.readState;
}
