import type { DelegatedAcpRestart } from "../managed/effect-handoff";
import { captureWorkerIndexAuthority } from "../sessions/worker-index-authority";
import type { EffectSourceCheck } from "../managed/effect-permission";
import type { CodexFollowerControlSelection } from "../sessions/follower-approval-selection";
import type { AntigravityUpgradeBlockerScope } from "../agents/antigravity/upgrade-blocker-evidence";
import type { AntigravityRecoveryCheck } from "../sessions/antigravity-recovery-evidence";
import type { ProjectAgentUrgentTodo } from "@agentkib/runtime-protocol";
import type { ProviderRoleFacts, ProviderRolePurpose } from "../agents/project-agent-role-adapters";
import type { HostResourceSummary } from "../host-resource-summary";
import type { ConversationReadState } from "@agentkib/runtime-protocol";
import type { AssignmentProject } from "../orchestration-assignment-project";
import type { Lane, LaneAgent, Lead } from "../orchestration-registry";
import type { BackendStore } from "../store";
import type { WebReadRequests } from "../web-read";
import { readActiveWorkerSummary } from "./active-worker-snapshot";
import { isObject, type workerHostQueue } from "../orchestration-worker-state";
import type { WorkerRestartLease } from "../orchestration-worker-restart-recovery";
import type { WorkerEvidenceEvent } from "./worker-role-delivery";
import type { LeadReportTransferAdapter } from "./lead-report-transfer-types";
import { LeadResumeAffiliations, observeClaudeResumeAffiliation } from "./lead-resume-affiliation";
import type { ClaudeBridge } from "../agents/claude/claude-bridge";
import type { ClaudeManagedReadOwner } from "../agents/claude/claude-managed-read";
import { captureReadDeliveryWriteOwner } from "../sessions/read-delivery-write";
import path from "node:path";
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
  beforeWorkerDispatch?: EffectSourceCheck;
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

export const CODEX_OWNER_WAIT_REASON = "codex-waiting-for-owner";

export function deferredCodexSend(
  lane: Lane,
  live: Record<string, unknown> | null,
): { requestId: string; status: "waiting-for-owner" | "paused" } | null {
  const wait = live?.ownerWait;
  return isObject(wait) &&
    wait.source === "worker" &&
    wait.laneId === lane.id &&
    typeof wait.requestId === "string" &&
    (wait.status === "waiting-for-owner" || wait.status === "paused")
    ? { requestId: wait.requestId, status: wait.status }
    : null;
}

export type WorkerReadSnapshot = {
  sessionId: string;
  workspaceId: string;
  runtimeBootId: string;
  live: Record<string, unknown> | null;
  queue?: NonNullable<ReturnType<typeof workerHostQueue>>;
  settings?: Record<string, unknown>;
  replies: readonly Record<string, unknown>[];
  historyComplete: boolean;
  /** Reobserve the original provider binding at delivery, without resolving a new target. */
  refresh?(): WorkerReadSnapshot | undefined;
};

export function workerCatalogSession(
  store: BackendStore,
  claudeWorkspace: (id: string) => string | null | undefined,
  codexWorkspace: (id: string) => string | null | undefined,
): LaneHost["session"] {
  return (id) => {
    const summary = store.sessions.get(id);
    if (summary)
      return {
        agent: summary.agent,
        workspaceId: summary.workspace_id,
        title: summary.title ?? null,
      };
    const claude = claudeWorkspace(id);
    if (claude) return { agent: "claude-code", workspaceId: claude, title: null };
    const codex = codexWorkspace(id);
    return codex ? { agent: "codex", workspaceId: codex, title: null } : null;
  };
}

export function workerCatalogWithResumeAffiliations(
  store: BackendStore,
  claude: () => readonly [ClaudeManagedReadOwner | undefined, ClaudeBridge | undefined],
  codexWorkspace: (id: string) => string | null | undefined,
) {
  const index = store.readDeliveryIndex;
  const dataDir = index && path.dirname(index.entry);
  const claudeWorkspace = (id: string) => {
    const [managed, terminal] = claude();
    return managed?.managedWorkspace(id) ?? terminal?.workspaceOf(id);
  };
  const resumeAffiliations = new LeadResumeAffiliations(index, () => {
    const owner = dataDir ? captureReadDeliveryWriteOwner(dataDir) : undefined;
    const [managed, terminal] = claude();
    return (id) =>
      observeClaudeResumeAffiliation(
        owner,
        managed?.captureWorkspaceAffiliation(id),
        terminal?.captureWorkspaceAffiliation(id),
      );
  });
  return {
    session: workerCatalogSession(store, claudeWorkspace, codexWorkspace),
    resumeAffiliations,
    workerAffiliation: (lane: Lane) =>
      index
        ? captureWorkerIndexAuthority(index.entry, lane, (read) => resumeAffiliations.observe(read))
        : () => false,
  };
}

export function workerLaneObservations({
  session,
  providerLive,
  withWebRead,
}: {
  session: LaneHost["session"];
  providerLive(...args: Parameters<LaneHost["live"]>): ReturnType<LaneHost["live"]> | undefined;
  withWebRead<T>(read: (owner: WebReadRequests) => T): Promise<Awaited<T>>;
}) {
  const live: LaneHost["live"] = async (sessionId, intent) => {
    const direct = providerLive(sessionId, intent);
    if (direct) return direct;
    if (intent === "send")
      return withWebRead((owner) => owner.projectAgentWorkerSendLive(sessionId));
    const request = { operation: "live", sessionId, experimentalEnabled: true };
    const snapshot = await withWebRead((owner) => owner.request(request));
    return snapshot as Record<string, unknown>;
  };
  return {
    live,
    activeWorkerSummary: () =>
      readActiveWorkerSummary({
        runningSessionIds: (inspect) =>
          withWebRead((owner) => owner.sessionProviders.runningSessionIds(inspect)),
        live,
        session,
      }),
  };
}

/**
 * The existing session controls and reads. Calls about a Worker go to its assigned provider.
 */
export type LaneHost = {
  resumeAffiliations?: LeadResumeAffiliations;
  leadPauseDiagnostic?(
    id: string,
    event: import("../sessions/queue-pause-diagnostics").QueuePauseDiagnostic,
  ): void;
  workerReceipt?(receipt: unknown, deviceId: string): Promise<unknown> | undefined;
  reportTransfer?: LeadReportTransferAdapter;
  leadTransferred?(source: string, target: string): void;
  urgentTodo?(notice: ProjectAgentUrgentTodo): void;
  terminalLeadOwnsEndpoint?(id: string): boolean;
  terminalReportPause?(id: string): "checking" | "confirmed" | undefined;
  resumeDueUsageLimit?(sessionId: string): void;
  workerQueueChanged?(sessionId: string): void;
  dispatchHistoryChanged?(leadId: string): void;
  projectAgentPlatform?: NodeJS.Platform;
  antigravityAcpEnabled?: boolean;
  /** Current ACP host generation, independent of the Worker live snapshot. */
  acpWorkerRuntimeBootId?(): string | undefined;
  /** Host route restoration is a hint to reobserve, never a write or connection grant. */
  watchNetwork?(recovered: () => void): () => void;
  providerEnabled?(agent: string | undefined): boolean;
  workerAffiliation?(lane: Lane): () => boolean;
  workerProvider?(agent: string | undefined): () => boolean;
  hostResources?(): Promise<HostResourceSummary>;
  /** `send`, `steer`, `queue-add`, `stop`, `approve` and `answer` on a lane's session. */
  control(
    value: Record<string, unknown>,
    intent?: "desktop-owner-handoff" | "codex-worker-turn" | "person-stop",
    interaction?: Record<string, unknown>,
    beforeDispatch?: () => void,
    codexFollowerSelection?: CodexFollowerControlSelection,
  ): Promise<unknown>;
  restart?(
    request: WorkerRestartRequest,
    beforeDispatch: () => void,
    source: EffectSourceCheck,
    acpRestart?: DelegatedAcpRestart,
  ): Promise<WorkerRestartResult>;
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
    source?: EffectSourceCheck,
  ): Promise<boolean | "dismissed">;
  live(sessionId: string, intent?: "send"): Promise<Record<string, unknown>>;
  /** Read-only active Workers not represented by the assignment catalog, when available. */
  activeWorkerSummary?(): Promise<
    | ReadonlyArray<{
        sessionId: string;
        label: string;
        status: "running" | "awaiting-approval" | "waiting-input" | "unknown";
        workspaceId: string;
        runtimeBootId: string;
      }>
    | undefined
  >;
  /** Current host observation only. Never opens a provider or fetches native history. */
  workerReads?: Partial<
    Record<
      LaneAgent,
      (sessionId: string, workspaceId: string, limit: number) => WorkerReadSnapshot | undefined
    >
  >;
  workerRecovery?: Partial<
    Record<
      LaneAgent,
      (
        id: string,
        workspaceId: string,
        assigned: () => boolean,
        recheck: AntigravityUpgradeBlockerScope,
      ) => Promise<AntigravityRecoveryCheck>
    >
  >;
  /** The same typed settings read and control used by the conversation model picker. */
  sessionSettings?(value: Record<string, unknown>): Promise<unknown>;
  /** Only a Worker tool may wait for a cold model catalog. */
  sessionSettingsSummary?(id: string, source?: "worker"): Promise<unknown>;
  /** True if verified, false if unavailable, undefined if the provider has no refresh. */
  refreshWorkerUsageLimit?(sessionId: string, scope?: "cold-lead"): Promise<boolean | undefined>;
  /** The selected Provider can verify an empty cold quota record. */
  coldLeadQuotaAvailable?(sessionId: string): boolean;
  /** A lightweight live sample for unattended checks when the full read has extra work. */
  observe?(sessionId: string): Promise<Record<string, unknown>>;
  /** Immediate hint from the provider's resident, current native prompt. */
  workerTurnCurrent?(sessionId: string, requestId: string): boolean;
  /** Canonical path facts used by background worker-scan refusal diagnostics. */
  workspacePath?(workspaceId: string): string | undefined;
  workerNativeCwd?(sessionId: string): string | undefined;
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
  endedTurns?(sessionId: string, intent?: "supervision"): Promise<LaneEndedTurn[]>;
  /** Existing host evidence only. These readers must not contact or start an Agent. */
  workerEvidenceEvents?(sessionId: string, limit: number): Promise<readonly WorkerEvidenceEvent[]>;
  continuationResult?(sessionId: string): Promise<ConversationReadState | undefined>;
  personSend?(value: Record<string, unknown>): Promise<unknown>;
};

export function codexWorkerControlAction(
  intent: "desktop-owner-handoff" | "codex-worker-turn",
  operation: unknown,
  proveProvider: () => boolean,
) {
  if (!proveProvider() || (intent === "desktop-owner-handoff" && operation !== "send"))
    throw new Error("session-unavailable");
  return intent === "desktop-owner-handoff" ? "workerDesktopSend" : "workerTurnSend";
}
