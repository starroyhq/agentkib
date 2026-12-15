import type { LeadUsageState } from "../usage-limit";
import type { ProjectAgentUrgentTodo } from "@agentkib/runtime-protocol";
import type { ProviderRoleFacts, ProviderRolePurpose } from "../agents/project-agent-role-adapters";
import type { HostResourceSummary } from "../host-resource-summary";
import type { ConversationReadState } from "@agentkib/runtime-protocol";
import type { AssignmentProject } from "../orchestration-assignment-project";
import type { Lane, Lead } from "../orchestration-registry";
import type { WorkerRestartLease } from "../orchestration-worker-restart-recovery";
import type { WorkerEvidenceEvent } from "./worker-role-delivery";
import type { LeadReportTransferAdapter } from "./lead-report-transfer-types";
import type { QueuedReportTiming } from "./lead-report-wait";
import type { LeadCallerWait } from "./caller-wait";
import type {
  DeferredCodexSendOwner,
  LaneEndedTurn,
  WorkerRestartRequest,
  WorkerRestartResult,
} from "../orchestration-service";

export type CodexWorkerSendOptions = {
  /** Register the dispatch only if this creates a send instead of resuming one. */
  beforeNewSend?: () => void;
  callerWait?: LeadCallerWait;
};

export function codexWorkerSendOwner(
  lead: Lead,
  lane: Lane,
  deviceId = lead.deviceId,
): DeferredCodexSendOwner {
  return {
    leadId: lead.sessionId,
    laneId: lane.id,
    sessionId: lane.sessionId,
    workspaceId: lane.workspaceId,
    deviceId,
  };
}

/**
 * The existing session controls and reads. Calls about a Worker go to its assigned provider.
 */
export type LaneHost = {
  workerReceipt?(receipt: unknown, deviceId: string): Promise<unknown> | undefined;
  reportTransfer?: LeadReportTransferAdapter;
  leadTransferred?(source: string, target: string): void;
  urgentTodo?(notice: ProjectAgentUrgentTodo): void;
  terminalLeadOwnsEndpoint?(id: string): boolean;
  resumeDueUsageLimit?(sessionId: string): void;
  leadUsage?(sessionId: string): LeadUsageState | undefined;
  loadLeadUsage?(): Promise<unknown> | undefined;
  workerQueueChanged?(sessionId: string): void;
  dispatchHistoryChanged?(leadId: string): void;
  projectAgentPlatform?: NodeJS.Platform;
  antigravityAcpEnabled?: boolean;
  providerEnabled?(agent: string | undefined): boolean;
  hostResources?(): Promise<HostResourceSummary>;
  /** `send`, `steer`, `queue-add`, `stop`, `approve` and `answer` on a lane's session. */
  control(
    value: Record<string, unknown>,
    intent?: "desktop-owner-handoff" | "codex-worker-turn",
    interaction?: Record<string, unknown>,
    beforeDispatch?: () => void,
  ): Promise<unknown>;
  restart?(request: WorkerRestartRequest, beforeDispatch: () => void): Promise<WorkerRestartResult>;
  reconcileWorkerRestart?(lease: WorkerRestartLease): Promise<boolean>;
  deferCodexSend?(
    request: Record<string, unknown>,
    owner: DeferredCodexSendOwner,
    desktopOwnerHandoff: boolean,
    options?: CodexWorkerSendOptions,
  ): Promise<unknown>;
  cancelDeferredCodexSend?(
    owner: DeferredCodexSendOwner,
    requestId: string,
  ): Promise<boolean | "dismissed">;
  live(sessionId: string, intent?: "send"): Promise<Record<string, unknown>>;
  /** The same typed settings read and control used by the conversation model picker. */
  sessionSettings?(value: Record<string, unknown>): Promise<unknown>;
  /** Only a Worker tool may wait for a cold model catalog. */
  sessionSettingsSummary?(id: string, source?: "worker"): Promise<unknown>;
  /** True if verified, false if unavailable, undefined if the provider has no refresh. */
  refreshWorkerUsageLimit?(sessionId: string): Promise<boolean | undefined>;
  /** A lightweight live sample for unattended checks when the full read has extra work. */
  observe?(sessionId: string): Promise<Record<string, unknown>>;
  /** The provider must recheck delegation before committing a verified terminal handover. */
  autoAdoptTerminalLead?(sessionId: string, canAdopt: () => boolean): Promise<boolean>;
  /** A managed Claude lead's own queue holds its reports. Read its limit only for attention. */
  managedLeadNeedsUser?(sessionId: string): boolean;
  queuedReportTiming?: QueuedReportTiming;
  /** The latest events of a session, oldest first. */
  events(sessionId: string, limit: number): Promise<Array<Record<string, unknown>>>;
  /** An indexed session's agent and workspace, or null. */
  session(sessionId: string): { agent: string; workspaceId: string; title: string | null } | null;
  /** Whether a session reachable only through a specific provider can be assigned now. */
  managed?(sessionId: string): Promise<boolean>;
  projectAgentRole?(
    id: string,
    role: "lead" | "worker",
    live?: Record<string, unknown> | null,
    purpose?: ProviderRolePurpose,
  ): Promise<ProviderRoleFacts>;
  workspaces(): Array<{ id: string; name: string }>;
  assignmentProjectKey?(
    participants: AssignmentProject["workers"],
    authorizedWorkspaceIds: readonly string[],
  ): string | undefined;
  /**
   * The latest turns of a lane whose end its agent recorded, whoever ran them, oldest first: the
   * ones no live observer reported, as when the Codex app ran the lane, are reported late
   * (`catchUp`). A turn whose start is not known has a null `startedAt`.
   */
  endedTurns?(sessionId: string): Promise<LaneEndedTurn[]>;
  /** Existing host evidence only. These readers must not contact or start an Agent. */
  workerEvidenceEvents?(sessionId: string, limit: number): Promise<readonly WorkerEvidenceEvent[]>;
  continuationResult?(sessionId: string): Promise<ConversationReadState | undefined>;
  personSend?(value: Record<string, unknown>): Promise<unknown>;
};
