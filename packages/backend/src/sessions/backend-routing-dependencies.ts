import type {
  codexWorkspaceResume,
  withCodexWorkspaceResume,
} from "../agents/codex/workspace-resume";
import type { SessionReaders } from "../session-readers";
import type { SessionSubagentSnapshots } from "../session-subagent-snapshots";
import type { CursorBridge } from "../cursor-bridge";
import type { ClaudeBridge } from "../agents/claude/claude-bridge";
import type { ClaudeSessionProvider } from "../agents/claude/session-provider";
import type { DSH_EXECUTION_MODE, DshBridge } from "../agents/dsh/dsh-bridge";
import type { DshHistoryImport } from "../agents/dsh/history-import";
import type { SessionIndex } from "../session-index";
import type { CatalogCheckoutWork } from "../catalog-checkout-work";
import type { HistorySearch } from "../history-search";
import type { HandoffWork } from "../handoff-work";
import type { McpManagement } from "../mcp-management";
import type { McpConnectionBatch } from "../mcp-connection-batch";
import type { McpManager } from "../mcp";
import type { McpHub } from "../mcp-hub";
import type { McpOAuth } from "../mcp-oauth";
import type { WebReadRequests } from "../web-read";
import type { DshSessionProvider } from "../agents/dsh/session-provider";
import type { SessionApprovalAuditStore } from "./approval-audit";
import type { ClaudeManagedReadOwner } from "../agents/claude/claude-managed-read";
import type {
  observeOpenedWorker,
  projectAgentRoleAdapters,
} from "../agents/project-agent-role-adapters";
import type { ClaudeHostStateStore } from "../agents/claude/claude-host-state";
import type { claudeWorkerControlInput } from "../agents/claude/claude-host-control-input";
import type { claudeScheduleNeedsUser } from "../agents/claude/claude-schedule-recovery";
import type { OrchestrationService } from "../orchestration-service";
import type { workerObserver } from "../orchestration-worker-observer";
import type { ConversationReadStates } from "../conversation-read-state";
import type { SessionPins } from "../session-pins";
import type { devinExecutable } from "../agents/devin/devin-executable";
import type { ProviderPolicy } from "./provider-policy";
import type { antigravityAcpEnabled } from "../agents/antigravity/acp-enabled";
import type {
  DEVIN_EXECUTION_MODE,
  devinChildEnvironment,
} from "../agents/devin/devin-managed-runner";
import type { Git } from "../git";
import type { SessionStreamHub } from "../session-stream";
import type { SessionNotificationObservations } from "../session-notification-observations";
import type { SessionCatalogRead } from "../session-catalog-stream";
import type { SessionSnapshotHistory } from "../session-snapshot-history";
import type { CatalogInvalidationReason } from "../catalog-read-trace";
import type { mergeClaudeCatalogRows, readClaudeCatalog } from "../agents/claude/claude-catalog";
import type { projectDshCatalogRow } from "../agents/dsh/dsh-catalog";
import type { observeDevinWorkerUsage } from "../agents/devin/devin-usage";
import type { SessionSentAttachments } from "../session-sent-attachments";
import type { BackendStore } from "../store";
import type { ScopeVersions } from "../scope-versions";
import type { BackendMcp } from "../mcp/backend-mcp";
import type { SessionHandoffHost } from "./session-handoff-host";
import type { ProjectAgentHost } from "../orchestration/lead-host";
import type { BackendSessionRouting } from "./backend-routing";
import type { CodexBackendRouting } from "../agents/codex/backend-routing";
import type { ClaudeBackendRouting } from "../agents/claude/backend-routing";

export type BackendRoutingDependencies = {
  readonly activitySnapshots: SessionSubagentSnapshots;
  readonly approvalAudit: SessionApprovalAuditStore | undefined;
  readonly catalogChanged: (reason: CatalogInvalidationReason, full?: boolean) => void;
  readonly catalogCheckoutWork: CatalogCheckoutWork | undefined;
  readonly catalogRead: SessionCatalogRead;
  readonly childSnapshots: SessionSubagentSnapshots;
  readonly claudeBridge: ClaudeBridge | undefined;
  readonly claudeManaged: ClaudeManagedReadOwner | undefined;
  readonly claudeSessionProvider: ClaudeSessionProvider | undefined;
  readonly cursorBridge: CursorBridge | undefined;
  readonly dataDir: string | undefined;
  readonly dshBridge: DshBridge | undefined;
  readonly dshSessionProvider: DshSessionProvider;
  readonly environment: NodeJS.ProcessEnv;
  readonly git: Git | undefined;
  readonly handoffWork: HandoffWork;
  readonly historySearch: HistorySearch | undefined;
  readonly mcp: McpManager | undefined;
  readonly mcpConnections: McpConnectionBatch | undefined;
  readonly mcpHub: McpHub | undefined;
  readonly mcpManagement: McpManagement | undefined;
  readonly mcpOAuth: McpOAuth | undefined;
  readonly noticeStates: SessionNotificationObservations;
  readonly notify: (method: string, params: unknown) => void;
  readonly orchestration: OrchestrationService | undefined;
  readonly providerPolicy: ProviderPolicy | undefined;
  readonly readStates: ConversationReadStates | undefined;
  readonly request: (
    method: string,
    params: Record<string, unknown>,
    scheduled?: boolean,
  ) => unknown;
  readonly scope: ScopeVersions;
  readonly sentAttachments: SessionSentAttachments | undefined;
  readonly sessionIndex: SessionIndex | undefined;
  readonly sessionPins: SessionPins | undefined;
  readonly sessionStream: SessionStreamHub | undefined;
  readonly sessions: SessionReaders | undefined;
  readonly snapshotHistory: SessionSnapshotHistory | undefined;
  readonly stopping: boolean;
  readonly store: BackendStore | undefined;
  webRead: WebReadRequests | undefined;
  readonly workerObserver: ReturnType<typeof workerObserver>;
  readonly DshHistoryImport: typeof DshHistoryImport;
  readonly codexWorkspaceResume: typeof codexWorkspaceResume;
  readonly antigravityAcpEnabled: typeof antigravityAcpEnabled;
  readonly ClaudeHostStateStore: typeof ClaudeHostStateStore;
  readonly observeDevinWorkerUsage: typeof observeDevinWorkerUsage;
  readonly claudeScheduleNeedsUser: typeof claudeScheduleNeedsUser;
  readonly claudeWorkerControlInput: typeof claudeWorkerControlInput;
  readonly projectAgentRoleAdapters: typeof projectAgentRoleAdapters;
  readonly observeOpenedWorker: typeof observeOpenedWorker;
  readonly withCodexWorkspaceResume: typeof withCodexWorkspaceResume;
  readonly devinChildEnvironment: typeof devinChildEnvironment;
  readonly devinExecutable: typeof devinExecutable;
  readonly readClaudeCatalog: typeof readClaudeCatalog;
  readonly mergeClaudeCatalogRows: typeof mergeClaudeCatalogRows;
  readonly projectDshCatalogRow: typeof projectDshCatalogRow;
  readonly DEVIN_EXECUTION_MODE: typeof DEVIN_EXECUTION_MODE;
  readonly DSH_EXECUTION_MODE: typeof DSH_EXECUTION_MODE;
  readonly mcpRouting: BackendMcp;
  readonly handoffHost: SessionHandoffHost;
  readonly leadHost: ProjectAgentHost;
  readonly sessionRouting: BackendSessionRouting;
  readonly codexRouting: CodexBackendRouting;
  readonly claudeRouting: ClaudeBackendRouting;
};
