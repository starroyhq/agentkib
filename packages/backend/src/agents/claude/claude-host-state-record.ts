import type { ClaudePermissionMode } from "@agentkib/runtime-protocol";
import type { DshQueueMigrationAnchor } from "../../sessions/dsh-queue-origin";
import type { UsageLimit } from "../../usage-limit";
import type {
  ClaudeObservedPermissionMode,
  ClaudeRunnerOptionsSnapshot,
} from "./claude-managed-runner";
import type { NativeHandoverModelState } from "./claude-handover-model-state";
import type { ClaudeReviewClaim } from "./claude-review-delegation";

export type ClaudeSettings = {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  permissionMode?: ClaudePermissionMode;
};
export type ClaudeGoalReport = {
  stepId: string;
  reportId: string;
  outcome: "continue" | "complete" | "blocked";
  summary: string;
  evidence: string[];
  remainingWork: string[];
};
export type ClaudeHostGoal = {
  id: string;
  generation: string;
  objective: string;
  status: "active" | "paused" | "completed" | "blocked" | "budget-exhausted" | "cancelled";
  deviceId: string;
  tokenBudget: number | null;
  tokensUsed: number;
  reason: string | null;
  lastReport: ClaudeGoalReport | null;
  noProgressCount?: number;
  elapsedMs?: number;
  usageIncomplete?: boolean;
  missingUsageStepIds?: string[];
};
export type ClaudeHostWork = {
  id: string;
  requestId: string;
  deviceId: string;
  originDeviceId: string;
  originRequestId?: string;
  // Compatibility: Older Claude queues have no Worker review claim.
  /** Immutable host-forwarded origin, kept even when a queue edit changes originRequestId. */
  workerReview?: ClaudeReviewClaim;
  withdrawnBy?: "worker-removed" | "delegation-paused";
  // Legacy queue readers accept this optional field on version 1 records.
  editedByDeviceId?: string;
  outcomeUnconfirmed?: true;
  /**
   * `report`: what a lead's lanes did, delivered to the lead (`orchestration-service.ts`).
   * `continue`: AgentKib continuing the session after a usage limit reset (`usage-limit.ts`).
   */
  kind: "queue" | "goal" | "report" | "continue";
  goalGeneration?: string;
  goalId?: string;
  usageAccounted?: boolean;
  status: "pending" | "claimed" | "dispatched" | "succeeded" | "failed" | "cancelled" | "unknown";
  input: unknown;
  requiresAttachments: boolean;
  dshQueueMigration?: DshQueueMigrationAnchor;
  createdAt: string;
  requiresUpgradeResume?: true;
  dispatchedAt?: number;
  report: ClaudeGoalReport | null;
  usage: Record<string, unknown> | null;
  /** Delivery IDs in the order in which their text was appended to this report. */
  workerReportIds?: readonly string[];
  // Compatibility: Older managed work can merge independent reports.
  independentReport?: true;
};
type TerminalReportImport = {
  deviceId: string;
  length: number;
  fingerprint: string;
  mergedIds: readonly string[];
};
export type ClaudeHostState = {
  version: 1;
  bootId: string;
  revision: number;
  title: string | null;
  /** An AgentKib-only title, distinct from the title synced to Claude Code. */
  localTitle?: string;
  settings: ClaudeSettings;
  nativeHandoverModel?: NativeHandoverModelState;
  lastConfirmedOptions?: {
    options: Omit<ClaudeRunnerOptionsSnapshot, "settingsAcknowledged">;
    selection: ClaudeSettings;
    permissionMode: ClaudeObservedPermissionMode | null;
  };
  paused: boolean;
  reason: string | null;
  /** Only an explicit queue resume may release an inconclusive retirement. */
  queueResumeRequired?: true;
  /** Stop keeps user-queued input and goals paused while reports and automatic continues can run. */
  userScheduleStopped?: true;
  queueUpgradeChecked?: true;
  automaticWorkFailures?: { count: number; retryAt: number | null };
  goal: ClaudeHostGoal | null;
  work: ClaudeHostWork[];
  settledRequests: string[];
  /** Only replays the original merge result for the same report ID. Work rows determine ownership. */
  terminalReportImports?: Record<string, TerminalReportImport>;
  /** The usage limit the last turn met, until a turn succeeds or the person sends something. */
  usageLimit?: UsageLimit | null;
};

export const freshClaudeHostState = (bootId: string): ClaudeHostState => ({
  version: 1,
  bootId,
  revision: 0,
  title: null,
  settings: {},
  paused: false,
  reason: null,
  goal: null,
  work: [],
  settledRequests: [],
});
