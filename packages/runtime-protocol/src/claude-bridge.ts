/** Private local transport. These credentials never cross Renderer or Web RPC. */
export const CLAUDE_BRIDGE_PROTOCOL = 1 as const;
import {
  CLAUDE_BRIDGE_COMPATIBILITY,
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
  CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE,
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
  CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
} from "../../claude-bridge-plugin/hooks/compatibility.js";
import {
  CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
  CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
  CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
  CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
  CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
  CLAUDE_BRIDGE_USER_TODO_FEATURE,
  OPTIONAL_LEAD_TOOLS,
} from "../../claude-bridge-plugin/hooks/lead-tools.js";
export {
  CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
  CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
  CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
  CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
  CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
  CLAUDE_BRIDGE_USER_TODO_FEATURE,
  OPTIONAL_LEAD_TOOLS,
};
export {
  CLAUDE_BRIDGE_COMPATIBILITY,
  CLAUDE_BRIDGE_LEASE_REFUSALS,
  CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE,
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
  CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE,
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
  CLAUDE_BRIDGE_REQUIRED_CAPABILITIES,
  CLAUDE_BRIDGE_MANAGED_ENV,
  LEAD_REPORT_SUBMIT_PERMIT,
  CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
  claudeBridgeCompatibility,
  claudeBridgePluginCompatibility,
  missingClaudeBridgeCapabilities,
} from "../../claude-bridge-plugin/hooks/compatibility.js";
export const CLAUDE_BRIDGE_PLUGIN_VERSION = CLAUDE_BRIDGE_COMPATIBILITY.pluginVersion;
/** Minimum supported stable CLI; actual observed versions travel in identities. */
export const CLAUDE_BRIDGE_CLI_VERSION = CLAUDE_BRIDGE_COMPATIBILITY.minimumCliVersion;
export interface ClaudeBridgeNativeCapabilities {
  version: 1;
  available: string[];
}
export interface ClaudeBridgeCompatibilityStatus {
  cliVersion: string;
  status: "verified" | "unverified";
}
export interface ClaudeBridgeConnectionFailure {
  reason: string;
  cliVersion?: string;
  missingCapabilities?: string[];
}
export const CLAUDE_BRIDGE_PATHS = {
  pair: "/v1/pair",
  autoPair: "/v1/auto-pair",
  reconnect: "/v1/reconnect",
  events: "/v1/events",
  commands: "/v1/commands",
  results: "/v1/results",
  reportMessage: "/v1/report-message",
  /** A Project Agent's worker tool call (feature `lead-tools`). */
  leadCall: "/v1/lead-call",
} as const;

/**
 * What a Runtime takes beyond the 0.4.0 messages, named in its pairing and reconnect replies
 * (`features`). A plugin uses a feature only when the Runtime named it.
 * - `lead-tools`: the session may be a Project Agent (docs/agents/project-agent.md). The plugin
 *   says `leadTools: true` in its command polls when it can register tools; the poll reply then
 *   carries `lead` (its worker tools, the reports to queue and why delegation is paused), tool
 *   calls go to `leadCall`, and `turn-start` events say whether the terminal or AgentKib started
 *   the turn (`origin`; none for a turn no one typed, which counts as an automatic turn).
 * - `lead-tools-registration`: the plugin sends `leadToolsRegistration: null` until it has
 *   registered the complete native tool list. It then echoes the offered `toolsRegistrationId`
 *   in `leadToolsRegistration` on its next polls for that lease.
 * - `lead-report-acks`: command polls include `reportAckIds` (empty when there is no receipt).
 *   An offered report stays at the host until the terminal confirms native submission by ID.
 * - `lead-report-message-ids`: confirmed reports can also provide the native user message UUID
 *   in `reportAckMessages`. Reports without a verified UUID still use `reportAckIds`.
 * - `lead-report-first-frame`: the offered report and its native row can be bound before append.
 *   This is a presentation binding. Native delivery is still confirmed by the command poll.
 * - `lead-worker-settings`: the plugin confirms `leadWorkerSettings: true` in its command
 *   poll before the host offers `worker_settings` or accepts a call to it.
 * - `lead-worker-review`: opt-in for `worker_review` via `leadWorkerReview` on the same lease.
 * - `lead-user-todo`: the plugin opts into `worker_usertodo` via `leadUserTodo`.
 * - `lead-worker-notice`: the plugin opts into `worker_notice` via `leadWorkerNotice`.
 *   Hosts advertise it once they provide the tool.
 * - `lead-host-resources`: a `worker_list` call can include `leadHostResources: true` to
 *   request the host's resource snapshot.
 * - `open-model-picker`: a plugin may advertise the terminal's built-in interactive model picker.
 * - `terminal-subagents`: a plugin may report a bounded list of observed subagents in snapshots.
 * - `terminal-worker-activity`: a plugin may report the current turn's observed tool calls and
 *   an opaque activity counter in snapshots.
 * - `terminal-approval-observation`: a plugin may describe a pending native approval for display.
 * - `terminal-attachments`: a plugin may accept text containing links to attachments in its workspace.
 * - `terminal-long-messages`: Runtime and plugin both confirm the expanded prompt byte limit.
 * - `terminal-handover`: a foreground plugin may invoke the native exit command when requested.
 * - `reload-plugins`: an idle foreground lease may invoke the native reload command on request.
 * - `terminal-steer-started`: a native append with a message UUID can confirm a Worker's
 *   input joined its existing turn, independently of the command's queue receipt.
 * - `terminal-transcript-history`: the host gets durable history from the transcript and live tools
 *   from events, so the plugin may leave the snapshot's message and tool previews empty.
 * - `input-message-ids`: an input result may return its native transcript UUID as `messageId`
 *   with the original `inputRequestId`. It is distinct from the engine turn ID.
 */
export const CLAUDE_BRIDGE_FEATURES = [
  "lead-tools",
  CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
  "lead-report-acks",
  "lead-report-message-ids",
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
  "open-model-picker",
  CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE,
  "terminal-subagents",
  "terminal-worker-activity",
  "terminal-approval-observation",
  "terminal-attachments",
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
  "terminal-handover",
  "terminal-transcript-history",
  CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
  "input-message-ids",
  "lead-rate-limit-pause",
  CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
  CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
  CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
  CLAUDE_BRIDGE_USER_TODO_FEATURE,
  CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
] as const;

const PROJECT_AGENT_FEATURES: ReadonlySet<string> = new Set([
  "lead-tools",
  CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
  "lead-report-acks",
  "lead-report-message-ids",
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
  "lead-rate-limit-pause",
  CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
  CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
  CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
  CLAUDE_BRIDGE_USER_TODO_FEATURE,
  CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
]);

export function claudeBridgeFeatures(
  projectAgent: boolean,
  clientFeatures?: readonly string[],
): string[] {
  return CLAUDE_BRIDGE_FEATURES.filter(
    (feature) =>
      (projectAgent || !PROJECT_AGENT_FEATURES.has(feature)) &&
      ((feature !== "input-message-ids" &&
        feature !== CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE &&
        feature !== CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE) ||
        clientFeatures?.includes(feature) === true),
  );
}

export interface ClaudeBridgeTicket {
  protocol: 1;
  socketPath: string;
  ticket: string;
}

export interface ClaudeBridgeIdentity {
  protocol: 1;
  nativeId: string;
  cwd: string;
  cliVersion: string;
  instanceId: string;
  pluginVersion: string;
  nativeCapabilities: ClaudeBridgeNativeCapabilities;
  /** Optional wire features understood by this plugin, including refusal reasons before a lease. */
  clientFeatures?: string[];
}

export interface ClaudeBridgePairRequest extends ClaudeBridgeIdentity {
  ticket: string;
}

/**
 * Per-user discovery file for automatic pairing, written by Backend with mode 0600.
 * The key rotates with every Runtime start and only pairs sessions of registered
 * workspaces whose automatic connection is enabled.
 */
export interface ClaudeBridgeDiscovery {
  protocol: 1;
  socketPath: string;
  autoKey: string;
}

export interface ClaudeBridgeAutoPairRequest extends ClaudeBridgeIdentity {
  autoKey: string;
}

export interface ClaudeBridgeConnection {
  protocol: 1;
  bindingId: string;
  token: string;
  leaseId: string;
  credentialPath: string;
}

/** Backend writes this file with mode 0600; the plugin only reads it using $.fs. */
export interface ClaudeBridgeCredential {
  protocol: 1;
  socketPath: string;
  bindingId: string;
  token: string;
  nativeId: string;
  cwd: string;
  cliVersion: string;
  pluginVersion: string;
}

export interface ClaudeBridgeReconnectRequest extends ClaudeBridgeIdentity {
  bindingId: string;
}

/** Every authenticated request also carries Authorization: Bearer <token>. */
export interface ClaudeBridgeLease {
  bindingId: string;
  leaseId: string;
  nativeId: string;
  cwd: string;
  instanceId: string;
}

export interface ClaudeBridgeCapabilities {
  read: boolean;
  /** A message that starts a turn now: the terminal is verified idle. */
  send: boolean;
  /** A message joining the running turn at its next tool call, or opening the next turn. */
  steer: boolean;
  /** A message that starts a turn of its own after the running one, in order. */
  queue: boolean;
  stop: boolean;
  /** Absent from snapshots of plugins without the native model picker. */
  modelPicker?: boolean;
  /** Present only after the Runtime and plugin agree on workspace attachment links. */
  attachments?: true;
  /** Whether this foreground terminal can invoke Claude Code's native exit command. */
  handover?: true;
  approve: false;
  answer: false;
}

/** Runtime control input prepared by the host. The plugin receives only the resulting text. */
export interface ClaudeTerminalAttachmentInput {
  type: "claude-terminal-attachments";
  cwd: string;
  text: string;
}

/** A message AgentKib sent that the terminal has not taken into a turn yet. */
export interface ClaudeBridgeOutboxItem {
  /** The command that sent it, which also withdraws it. */
  id: string;
  kind: "steer" | "queue";
  /** A bounded preview; the full text stays in the terminal. */
  text: string;
  /** `unknown` was handed over without confirmation and is never sent again. */
  status: "pending" | "dispatching" | "unknown";
  createdAt: number;
}

export interface ClaudeBridgeMessage {
  role: "user" | "assistant";
  text: string;
}

export interface ClaudeBridgeTool {
  id: string;
  name: string;
  input: string;
  output?: string;
  status: "running" | "completed" | "failed";
}

export interface ClaudeBridgeUsage {
  tokens: number | null;
  window: number | null;
  percent: number | null;
  observedAt: number;
}

export interface ClaudeBridgeTerminalSubagent {
  /** Plugin-generated identity. The native task, agent and tool IDs stay in the terminal. */
  id: string;
  title: string;
  status: "starting" | "running" | "completed" | "failed" | "stopped" | "unknown";
}

export interface ClaudeBridgeSnapshot extends ClaudeBridgeIdentity {
  revision: number;
  currentTurnId: string | null;
  status: "idle" | "running" | "waiting" | "disconnected";
  waiting: "permission" | "question" | "unknown" | null;
  messages: ClaudeBridgeMessage[];
  toolItems: ClaudeBridgeTool[];
  streamText: string;
  /** Optional native getter; omitted by older plugins rather than inferred from defaults. */
  model?: string | null;
  /** The terminal read the current model from the native session as it was exiting. */
  terminalModelAtExit?: true;
  /** The terminal's interactive model command is open. */
  modelPickerOpen?: boolean;
  compacting?: boolean;
  /** Local native clock, retained after the latest compaction so buffered snapshots keep its order. */
  compactStartedAt?: number;
  /** Feature `terminal-subagents`: present when the plugin can observe the current list. */
  terminalSubagents?: ClaudeBridgeTerminalSubagent[];
  /** Feature `terminal-worker-activity`: absent when observation cannot cover the current turn. */
  terminalWorkerActivity?: {
    revision: number;
    commands: { id: string; startedAt: number }[];
  };
  /** Optional observation only. The plugin retains the native permission prompt and its decisions. */
  pendingApprovalDetails?: {
    toolUseId: string;
    turnId: string;
    toolName: string;
    input: Record<string, unknown>;
  };
  /** Short first question for a notification. The conversation keeps its native question card. */
  pendingQuestionSummary?: string;
  usage: ClaudeBridgeUsage | null;
  outbox: ClaudeBridgeOutboxItem[];
  capabilities: ClaudeBridgeCapabilities;
}

export type ClaudeBridgeEvent =
  | { type: "gap"; revision: number }
  | { type: "snapshot"; snapshot: ClaudeBridgeSnapshot }
  | {
      type: "turn-start";
      turnId: string;
      revision: number;
      taskRequestId?: string;
      /** Feature `lead-tools`: who started the turn. */
      origin?: "terminal" | "agentkib";
    }
  | { type: "steer-started"; turnId: string; taskRequestId: string; revision: number }
  | { type: "text"; turnId: string; text: string; revision: number }
  | {
      type: "turn-complete";
      turnId: string;
      text: string;
      aborted: boolean;
      revision: number;
      occurredAt?: number;
      startedAt?: number;
    }
  | {
      type: "tool-start" | "tool-complete";
      turnId?: string;
      tool: ClaudeBridgeTool;
      revision: number;
    }
  | { type: "invalidated"; reason: string; revision: number };

export interface ClaudeBridgeSequencedEvent {
  seq: number;
  event: ClaudeBridgeEvent;
}

export interface ClaudeBridgeEventsRequest extends ClaudeBridgeLease {
  events: ClaudeBridgeSequencedEvent[];
}

export interface ClaudeBridgeEventsResponse {
  ackSeq: number;
}

export type ClaudeBridgeCommand =
  | {
      commandId: string;
      kind: "handover-exit";
      turnId?: string;
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "open-model-picker";
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "send";
      requestId: string;
      text: string;
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "stop";
      turnId: string;
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "steer";
      requestId: string;
      text: string;
      turnId: string;
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "queue";
      requestId: string;
      text: string;
      expectedRevision: number;
    }
  | {
      commandId: string;
      kind: "cancel";
      /** The outbox item, which is the command ID that sent it. */
      itemId: string;
      expectedRevision: number;
    };

export interface ClaudeBridgeCommandsRequest extends ClaudeBridgeLease {
  afterCommandId: string | null;
  waitMs: number;
  /** Negotiated intake proof. Legacy takenReports names report IDs only. */
  takenReportAttempts?: string[];
  leadWorkerSettings?: true;
  leadWorkerReview?: true;
  leadWorkerNotice?: true;
  leadUserTodo?: true;
}

export interface ClaudeBridgeCommandsResponse {
  commands: ClaudeBridgeCommand[];
  /** At most one offer, on the original idle lease. A new instance proves completion. */
  reloadPlugins?: { commandId: string; expectedRevision: number };
}

export type ClaudeBridgePluginReloadStatus = {
  activeVersion: string;
  installedVersion: string;
  state: "pending" | "reloading" | "unconfirmed";
  action?: "reload" | "copy-command";
  enabled: boolean;
};

export interface ClaudeBridgeResultRequest extends ClaudeBridgeLease {
  commandId: string;
  status: "accepted" | "rejected" | "unknown" | "exit-initiated";
  reason?: string;
  revision: number;
  turnId?: string;
}
