import { antigravityRecoveryBlockReasons } from "./sessions/antigravity-recovery-evidence";
import {
  isTraceFingerprint,
  lockDecisionStage,
  projectScheduleResultTrace,
  projectSessionLockFacts,
  type ScheduleResultTrace,
} from "./schedule-decision-trace";
import type { SessionLockEvidence, SessionLockFacts } from "./session-lock-evidence";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  HISTORY_SEARCH_METHODS,
  REMOTE_ERROR_CODES,
  REMOTE_MANAGED_ACTION_OPERATIONS,
  REMOTE_ROUTE,
  RUNTIME_METHODS,
  SESSION_SCOPE_REFUSAL_REASONS,
  type RemoteErrorCode,
  type SessionScopeRefusalReason,
} from "@agentkib/runtime-protocol";
import {
  catalogInvalidationReasons,
  catalogInvalidationModes,
  catalogReadCaller,
  catalogReadStages,
  type CatalogReadTraceEvent,
} from "./catalog-read-trace";
import {
  projectControlDeliveryTrace,
  type LocalControlDeliveryTrace,
} from "./control-delivery-trace";
import {
  projectClaudeQuitValidationTrace,
  type ClaudeQuitValidationTrace,
} from "./sessions/claude-quit-validation-trace";
import {
  LOCAL_RUNTIME_IDENTITY,
  LOCAL_RUNTIME_PRESENCE,
  LOCAL_RUNTIME_SCOPE_SHADOW,
} from "./local-runtime-ipc";
import { acquirePortableFileLease } from "./managed-session-lock";
import {
  BACKEND_DEFAULT_MANIFEST,
  BACKEND_INITIALIZE,
  BACKEND_INSPECT,
  BACKEND_PLAN_DISCOVERY,
  BACKEND_PLAN_PROJECT_ASSETS,
  BACKEND_PLAN_WORKSPACE,
  BACKEND_PREFERENCES,
  NATIVE_CONFIGURED_DISCOVERY,
  NATIVE_CONTEXT,
  NATIVE_SCAN_ROOT_DISCOVERY,
} from "./migration";
import { isReparseOrSymlinkAsync } from "./native-files";
import { isSessionOperation } from "./sessions/routing";

export type { CatalogReadCaller } from "./catalog-read-trace";

export const LOCAL_RUNTIME_TRACE_FILE_BYTES = 4 * 1024 * 1024;
export const LOCAL_RUNTIME_TRACE_MAX_ACTIVE = 8;
export const LOCAL_RUNTIME_TRACE_HOST_METHOD = "host.request";
export const LOCAL_RUNTIME_TRACE_REPORT_METHOD = "orchestration.report";
export const LOCAL_RUNTIME_TRACE_WORKER_METHOD = "orchestration.worker";
export const LOCAL_RUNTIME_TRACE_CODEX_RETIRE_METHOD = "codex.idle-retirement";
const FILE_COUNT = 4;
const QUEUE_LIMIT = 256;
const BATCH_LIMIT = 64;
const FLUSH_INTERVAL_MS = 250;
const RETRY_INTERVAL_MS = 5_000;
const LEASE_RETRY_MS = 15;
const LEASE_RETRY_LIMIT = 10;
const CLOSE_BUDGET_MS = 500;
const MAX_TIME_MS = 8.64e15;

export interface LocalRuntimeTraceContext {
  method: string;
  lane?: "read" | "batch";
  operation?: string;
  session?: string;
  workspaceId?: string;
  registeredPathIdentity?: string | null;
  nativeCwdIdentity?: string | null;
  launchRevision?: number | null;
  runtimeBootId?: string | null;
}

const traceStages = [
  "runtime-dispatch",
  "host-admission",
  "host-dispatch",
  "host-response",
  "host-stream-close",
  "report-delivery",
  "report-availability",
  "report-route",
  "report-enqueue",
  "report-confirmation",
  "report-restore-read",
  "report-restore-write",
  "report-restore-cleanup",
  "quit-work-prepare",
  "quit-work-candidate",
  "quit-work-check",
  "quit-work-account-timeout",
  "quit-work-dispatch",
  "quit-work-reconcile",
  "quit-work-bookkeeping",
  "quit-work-queue-restore",
  "worker-live-read",
  "worker-history-read",
  "worker-turn-scan",
  "worker-account-timeout",
  "worker-caller-abandoned",
  "worker-control",
  "worker-transport",
  "worker-bookkeeping",
  "lead-registration-read",
] as const;

export type LocalRuntimeTraceStage = (typeof traceStages)[number];
export interface LocalRuntimeTraceLockHolder {
  operation: string;
  startedAt: number;
}

type LocalRuntimeDecisionEvidence = {
  decisionStage?: SessionLockEvidence["stage"];
  requestFingerprint?: string;
  lock?: SessionLockFacts;
};
export type LocalRuntimeTraceResult = { stage: LocalRuntimeTraceStage } & (
  | { outcome: "completed" | "accepted"; reason?: never }
  | {
      outcome: "refused" | "failed" | "unknown" | "cancelled" | "partial";
      reason: RemoteErrorCode;
      lockHolder?: LocalRuntimeTraceLockHolder;
    }
);

const delegationAuthorizationSources = [
  "device-revoked",
  "access-downgraded",
  "pairing-ended",
  "relay-provider-changed",
  "lan-pairing-reset",
  "legacy-device-invalidation",
] as const;

export type DelegationAuthorizationSource = (typeof delegationAuthorizationSources)[number];

export function parseDelegationAuthorizationSource(
  value: unknown,
): DelegationAuthorizationSource | undefined {
  return delegationAuthorizationSources.find((source) => source === value);
}

const pushOperations = ["alert", "start", "update", "end"] as const;
const pushRefusalReasons = [
  "account_login_required",
  "activity_unknown",
  "http_400",
  "http_403",
  "http_413",
  "http_429",
  "http_5xx",
  "invalid_collapse_id",
  "invalid_content_state",
  "invalid_date",
  "invalid_envelope",
  "invalid_event",
  "invalid_kind",
  "invalid_session",
  "payload_too_large",
  "push_rejected",
  "push_target_gone",
  "push_target_unavailable",
  "push_throttled",
  "push_unavailable",
  "relay_unavailable",
  "relay_unreachable",
  "request_failed",
] as const;
const pushSkipReasons = [
  "activity_cooldown",
  "activity_delay",
  "activity_not_subscribed",
  "activity_token_lost",
  "activity_token_unconfirmed",
  "device_unavailable",
  "no_active_sessions",
  "no_push_targets",
  "notification_disabled",
  "quiet_hours",
  "snapshot_stale",
  "snapshot_unavailable",
] as const;
type PushTraceOperation = (typeof pushOperations)[number];
type PushRefusalReason = (typeof pushRefusalReasons)[number];
export type PushSkipReason = (typeof pushSkipReasons)[number];
export type LocalPushTraceEvent = { kind: "push"; count: number } & (
  | { operation: PushTraceOperation; outcome: "delivered" }
  | {
      operation: PushTraceOperation;
      outcome: "refused" | "unconfirmed";
      reason: PushRefusalReason;
      retryAt?: number;
    }
  | { operation: "start"; outcome: "skipped"; reason: PushSkipReason; retryAt?: number }
);

export function localPushRefusalReason(value: unknown): PushRefusalReason {
  if (typeof value === "string" && /^http_5\d\d$/.test(value)) return "http_5xx";
  return pushRefusalReasons.find((reason) => reason === value) ?? "request_failed";
}

export interface RuntimeReadDeadlineTrace {
  kind: "read-deadline";
  method: string;
  phase: "released" | "settled";
  durationMs: number;
}

const sessionScopeShadowOperations = [
  "read-state",
  "live",
  "capabilities",
  "events",
  "session-image",
] as const;
const sessionScopeShadowOutcomes = [
  "match",
  "shadow-wider",
  "current-wider",
  "skipped",
  "window",
  "inconclusive",
] as const;
const sessionScopeShadowTiers = ["full", "allowlist", "lan"] as const;

export interface SessionScopeShadowTrace {
  kind: "session-scope-shadow";
  operation: (typeof sessionScopeShadowOperations)[number];
  outcome: (typeof sessionScopeShadowOutcomes)[number];
  tier?: (typeof sessionScopeShadowTiers)[number];
  refusal?: SessionScopeRefusalReason;
}

function scopeShadowMismatch(outcome: SessionScopeShadowTrace["outcome"]): boolean {
  return outcome === "shadow-wider" || outcome === "current-wider";
}

const shellEnvironmentFailures = [
  "timeout",
  "spawn-failed",
  "shell-failed",
  "invalid-output",
] as const;
export type RuntimeShellEnvironmentFailure = (typeof shellEnvironmentFailures)[number];

const claudeSendRetireReasons = [
  "settings-changed",
  "lead-tools-changed",
  "goal-tools-changed",
  "external-owner",
] as const;
export type ClaudeSendRetireReason = (typeof claudeSendRetireReasons)[number];
export const claudeSendTimingStages = [
  "ownershipMs",
  "retireMs",
  "transcriptMs",
  "spawnMs",
  "initializeMs",
  "getSettingsMs",
  "stdinMs",
  "receiptMs",
] as const;
export type ClaudeSendTimingTrace = {
  kind: "claude-send-timing";
  durationMs: number;
  spawned: boolean;
  retireReason: ClaudeSendRetireReason | null;
} & Record<(typeof claudeSendTimingStages)[number], number>;

const claudeOwnerProbeFailures = [
  "process-table-timeout",
  "process-table-unavailable",
  "process-table-invalid",
  "registry-unreadable",
  "registry-replaced",
  "identity-unverified",
  "supplement-timeout",
] as const;
export type ClaudeOwnerProbeFailure = (typeof claudeOwnerProbeFailures)[number];

export type SessionSnapshotReadTrace = {
  kind: "session-snapshot-read";
  session: string;
  phase: "slow" | "failed" | "recovered";
  durationMs: number;
  consecutiveFailures: number;
  reason?: RemoteErrorCode;
};

const devinUsageProbeFailures = [
  "platform-unsupported",
  "pty-unavailable",
  "spawn-failed",
  "workspace-trust-required",
  "terminal-not-ready",
  "terminal-exited",
  "not-logged-in",
  "no-quota-data",
  "quota-fetch-timeout",
  "response-timeout",
  "panel-unrecognized",
  "output-limit",
  "cancelled",
] as const;
export type DevinUsageProbeFailure = (typeof devinUsageProbeFailures)[number];

const reviewObservations = ["advanced", "finished", "no-verdict", "duplicate", "late"] as const;

const antigravityAdmissionResults = {
  "directory-source": [
    "cached",
    "refresh",
    "joined",
    "unavailable",
    "disabled",
    "started",
    "handshake",
    "requested",
    "complete",
    "partial",
    "list-failed",
    "writer-refused",
    "not-scanned",
    // Keep parsing traces emitted before the hotfix.
    "failed",
    "disabled",
  ],
  "target-scope": ["default", "shared", "local-reference", "unverified"],
  "binding-evidence": ["verified", "missing", "changed", "unverified"],
  "runner-path": ["resident", "cold"],
  "writer-evidence": [
    "clear",
    "self",
    "external-writer",
    "process-table-unverified",
    "ownership-unverified",
  ],
  "store-evidence": [
    "unchanged",
    "version-changed",
    "identity-changed",
    "read-only",
    "source-conflict",
    "unverified",
  ],
  "command-claim": ["claimed", "replayed", "refused", "unverified"],
  "management-frame": ["not-written", "possibly-written", "acknowledged", "unconfirmed"],
  "business-frame": ["not-written", "possibly-written", "acknowledged", "unconfirmed"],
  recovery: ["resumed", "refused", "unconfirmed"],
  "prompt-terminal": ["recorded", "unverified"],
  "upgrade-admission": antigravityRecoveryBlockReasons,
  "recovery-binding": ["verified", "binding-unverified"],
  "recovery-store": ["verified", "native-store-unverified"],
  "recovery-ledger": ["verified", ...antigravityRecoveryBlockReasons],
  "recovery-transport": [
    "verified",
    "slot-startup-unverified",
    "connection-unverified",
    "shallow-support-operation-disabled",
  ],
  "recovery-recheck": ["verified", ...antigravityRecoveryBlockReasons],
  "initial-live": ["read", "refused"],
  eligibility: ["ready", "refused"],
  "dispatch-check": ["ready", "refused", "skipped"],
  "dispatch-refusal": [
    "connection-closing",
    "slot-retirement-unconfirmed",
    "slot-locked",
    "approval-blocked",
  ],
  "native-list": [
    "matched",
    "not-matched",
    "incomplete",
    "unavailable",
    "disabled",
    "writer-refused",
  ],
  "list-command": ["ready", "unavailable", "failed"],
  "list-permit": ["ready", "failed"],
  "list-ticket-permit": ["ready", "failed"],
  "list-ticket-identity": ["ready", "failed"],
  "list-spawn-permit": ["ready", "failed"],
  "list-spawn-identity": ["ready", "failed"],
  codesign: ["ready", "failed", "timeout"],
  "list-spawn": ["ready", "failed"],
  "list-initialize": ["ready", "failed"],
  "list-rpc": ["ready", "incomplete", "failed"],
} as const;

const antigravityAdmissionChecks = [
  "initial-live",
  "eligibility",
  "dispatch-check",
  "reattach-check",
  "post-dispatch",
  "history",
] as const;
type AntigravityAdmissionCheck = (typeof antigravityAdmissionChecks)[number];

export type AntigravityAdmissionResult = {
  [Stage in keyof typeof antigravityAdmissionResults]: {
    stage: Stage;
    result: (typeof antigravityAdmissionResults)[Stage][number];
  };
}[keyof typeof antigravityAdmissionResults] & {
  check?: AntigravityAdmissionCheck;
  sourceGeneration?: number;
  sourceReason?: "antigravity-acp-list" | "writer-refused" | "source-partial" | "not-scanned";
  /** Redacted names of binding facts that prevented admission. */
  failureFields?: string[];
  sessionId?: string;
  workspaceId?: string;
  registeredPathIdentity?: string | null;
  nativeCwdIdentity?: string | null;
  launchRevision?: number | null;
  runtimeBootId?: string | null;
};

export type AntigravityAdmissionTrace = AntigravityAdmissionResult & {
  kind: "antigravity-worker-admission";
  durationMs: number;
  requestFingerprint?: string;
  blockingRequestFingerprint?: string;
};

const antigravitySharedProcessOutcomes = {
  signature: ["ready", "failed", "timeout"],
  spawn: ["ready", "failed"],
  handshake: ["ready", "failed"],
  "group-exit": ["confirmed", "waiting", "unverified"],
  "lease-retirement": ["retired", "retrying", "unverified"],
  "credential-cleanup": ["retrying", "unverified"],
} as const;

export type AntigravitySharedProcessPhase = {
  [Stage in keyof typeof antigravitySharedProcessOutcomes]: {
    stage: Stage;
    outcome: (typeof antigravitySharedProcessOutcomes)[Stage][number];
  };
}[keyof typeof antigravitySharedProcessOutcomes];

type AntigravitySharedProcessTrace = AntigravitySharedProcessPhase & {
  kind: "antigravity-shared-process";
  leaseEpoch: number;
  cliVersion?: string;
  durationMs: number;
};

const codexAccountReadFailures = [
  "timeout",
  "rpc-error",
  "disconnected",
  "read-error",
  "invalid-response",
  "not-logged-in",
  "credentials-changed",
] as const;

export type CodexAccountReadFailure =
  | { reason: Exclude<(typeof codexAccountReadFailures)[number], "rpc-error"> }
  | { reason: "rpc-error"; rpcCode?: number };

type CodexAccountReadTrace = {
  kind: "codex-account-read";
  durationMs: number;
  startupProbe?: "quit-work" | "worker-send";
} & (
  | ({ attempt: 1 | 2; outcome: "failed" } & CodexAccountReadFailure)
  | { attempt: 1; outcome: "retrying"; reason: "timeout" }
  | { attempt: 2; outcome: "recovered" }
);

const antigravityApprovalPhases = [
  "requested",
  "decision-written",
  "cancelled",
  "timed-out",
  "disconnected",
  "closed",
] as const;

export type AntigravityApprovalPhase = (typeof antigravityApprovalPhases)[number];

export type LocalRuntimeTraceEvent =
  | ({ kind: "request"; durationMs: number; budgetExceeded?: true } & LocalRuntimeTraceContext &
      LocalRuntimeDecisionEvidence &
      (LocalRuntimeTraceResult | { stage?: never; outcome?: never; reason?: never }))
  | {
      kind: "stall";
      durationMs: number;
      active: LocalRuntimeTraceContext[];
      activeCount?: number;
    }
  | {
      kind: "sqlite";
      operation: "begin-immediate";
      database: "shared-store" | "managed-ledger";
      waitMs: number;
      outcome: "acquired" | "busy" | "locked";
    }
  | {
      kind: "delegation-pause";
      reason: "authorization-changed";
      source: DelegationAuthorizationSource;
      device: string;
    }
  | AntigravityAdmissionTrace
  | { kind: "antigravity-approval"; phase: AntigravityApprovalPhase }
  | AntigravitySharedProcessTrace
  | CodexAccountReadTrace
  | ScheduleResultTrace
  | { kind: "worker-review"; observation: (typeof reviewObservations)[number]; count: number }
  | { kind: "runtime"; state: "started" }
  | { kind: "runtime-shell-environment"; reason: RuntimeShellEnvironmentFailure }
  | { kind: "event-loop-delay"; samples: number; p50Ms: number; p99Ms: number }
  | CatalogReadTraceEvent
  | RuntimeReadDeadlineTrace
  | SessionSnapshotReadTrace
  | LocalControlDeliveryTrace
  | ClaudeSendTimingTrace
  | ClaudeQuitValidationTrace
  | { kind: "devin-usage-probe"; stage: DevinUsageProbeFailure; cliVersion?: string }
  | {
      kind: "claude-owner-probe";
      reason: ClaudeOwnerProbeFailure;
      temporary: boolean;
      supplement: boolean;
      durationMs: number;
    }
  | SessionScopeShadowTrace
  | LocalPushTraceEvent;

export type LocalRuntimeTraceRow = { v: 1; at: number } & (
  | LocalRuntimeTraceEvent
  | { kind: "dropped"; count: number }
);

const traceMethods = new Set<string>([
  ...Object.values(RUNTIME_METHODS),
  ...Object.values(HISTORY_SEARCH_METHODS),
  LOCAL_RUNTIME_IDENTITY,
  LOCAL_RUNTIME_PRESENCE,
  LOCAL_RUNTIME_SCOPE_SHADOW,
  LOCAL_RUNTIME_TRACE_HOST_METHOD,
  LOCAL_RUNTIME_TRACE_REPORT_METHOD,
  LOCAL_RUNTIME_TRACE_WORKER_METHOD,
  LOCAL_RUNTIME_TRACE_CODEX_RETIRE_METHOD,
  BACKEND_DEFAULT_MANIFEST,
  BACKEND_INITIALIZE,
  BACKEND_INSPECT,
  BACKEND_PLAN_DISCOVERY,
  BACKEND_PLAN_PROJECT_ASSETS,
  BACKEND_PLAN_WORKSPACE,
  BACKEND_PREFERENCES,
  NATIVE_CONFIGURED_DISCOVERY,
  NATIVE_CONTEXT,
  NATIVE_SCAN_ROOT_DISCOVERY,
  "other",
]);

const traceSessionOperations = new Set<string>([
  ...REMOTE_MANAGED_ACTION_OPERATIONS,
  "approval-audit-expired",
  "approval-audit-list",
  "catalog",
  "catalog-scope",
  "context",
  "desktop-events",
  "devin-create",
  "devin-options",
  "devin-terminal",
  "diff",
  "dsh-create",
  "dsh-options",
  "events",
  "goal",
  "provider-create",
  "provider-options",
  "provider-validate-control",
  "provider-workspace-resources",
  "read-state",
  "read-state-update",
  "resources",
  "resume-command",
  "schedule-dispatch",
  "schedule-list",
  "schedule-prepare",
  "schedule-recover",
  "session-directory",
  "session-image",
  "session-pin",
  "session-pin-set",
  "subagent-events",
  "subagents",
]);
const traceWorkerWrites = new Set([
  "worker_send",
  "worker_notice",
  "worker_usertodo",
  "worker_stop",
  "worker_restart",
  "worker_settings",
  "worker_approve",
  "worker_answer",
]);
const traceHostRoutes = new Set([...Object.keys(REMOTE_ROUTE), "other"]);
const traceReasons = new Map<string, RemoteErrorCode>(
  Object.values(REMOTE_ERROR_CODES).map((code) => [code, code]),
);

export function isTraceMethod(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && traceMethods.has(value);
}

/** Runtime dispatch includes fixed host operations as well as provider operations. */
export function isTraceSessionOperation(value: unknown): value is string {
  return (
    typeof value === "string" && (traceSessionOperations.has(value) || isSessionOperation(value))
  );
}

export function isTraceWorkerWrite(value: unknown): value is string {
  return typeof value === "string" && traceWorkerWrites.has(value);
}

export function isTraceHostOperation(value: unknown): value is string {
  return (
    typeof value === "string" && (traceHostRoutes.has(value) || isTraceSessionOperation(value))
  );
}

export function localRuntimeTraceReason(value: unknown): RemoteErrorCode | undefined {
  return typeof value === "string" ? traceReasons.get(value) : undefined;
}

export function localRuntimeTracePaths(dataDir: string): string[] {
  const file = path.join(dataDir, "diagnostics", "runtime-trace.ndjson");
  return Array.from({ length: FILE_COUNT }, (_, index) => (index ? `${file}.${index}` : file));
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function duration(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= MAX_TIME_MS;
}

function context(value: Record<string, unknown> | undefined): LocalRuntimeTraceContext | undefined {
  if (!value || !isTraceMethod(value.method)) return;
  const { method, operation, session, lane } = value;
  if (method === LOCAL_RUNTIME_SCOPE_SHADOW) return { method };
  const isOperation =
    method === LOCAL_RUNTIME_TRACE_HOST_METHOD
      ? isTraceHostOperation
      : method === LOCAL_RUNTIME_TRACE_WORKER_METHOD
        ? isTraceWorkerWrite
        : isTraceSessionOperation;
  return {
    method,
    ...(lane === "read" || lane === "batch" ? { lane } : {}),
    ...(isOperation(operation) ? { operation } : {}),
    ...(typeof session === "string" && /^[0-9a-f]{16}$/.test(session) ? { session } : {}),
  };
}

function projectResult(value: Record<string, unknown>): LocalRuntimeTraceResult | undefined {
  const stage = traceStages.find((candidate) => candidate === value.stage);
  if (!stage) return;
  const { outcome } = value;
  switch (outcome) {
    case "completed":
    case "accepted":
      return { stage, outcome };
    case "refused":
    case "failed":
    case "unknown":
    case "cancelled":
    case "partial":
      return {
        stage,
        outcome,
        reason: localRuntimeTraceReason(value.reason) ?? REMOTE_ERROR_CODES.requestFailed,
      };
  }
}

function projectEvent(input: unknown): LocalRuntimeTraceEvent | undefined {
  const value = object(input);
  if (!value) return;
  switch (value.kind) {
    case "schedule-result":
      return projectScheduleResultTrace(value);
    case "control-delivery":
      return projectControlDeliveryTrace(value);
    case "claude-quit-validation":
      return projectClaudeQuitValidationTrace(value);
    case "codex-account-read": {
      const { attempt, outcome, rpcCode, durationMs, startupProbe } = value;
      if (!duration(durationMs) || (attempt !== 1 && attempt !== 2)) break;
      const event: Pick<CodexAccountReadTrace, "kind" | "durationMs" | "startupProbe"> = {
        kind: "codex-account-read",
        durationMs,
        ...(startupProbe === "quit-work" || startupProbe === "worker-send" ? { startupProbe } : {}),
      };
      if (attempt === 2 && outcome === "recovered") return { ...event, attempt, outcome };
      const reason = codexAccountReadFailures.find((candidate) => candidate === value.reason);
      if (attempt === 1 && outcome === "retrying" && reason === "timeout")
        return { ...event, attempt, outcome, reason };
      if (outcome === "failed" && reason)
        return {
          ...event,
          attempt,
          outcome,
          reason,
          ...(reason === "rpc-error" &&
            typeof rpcCode === "number" &&
            Number.isInteger(rpcCode) &&
            (rpcCode | 0) === rpcCode && { rpcCode }),
        };
      break;
    }
    case "devin-usage-probe": {
      const stage = devinUsageProbeFailures.find((entry) => entry === value.stage);
      if (!stage) break;
      const { cliVersion } = value;
      return {
        kind: "devin-usage-probe",
        stage,
        ...(typeof cliVersion === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(cliVersion)
          ? { cliVersion }
          : {}),
      };
    }
    case "antigravity-approval": {
      const phase = antigravityApprovalPhases.find((entry) => entry === value.phase);
      if (phase) return { kind: "antigravity-approval", phase };
      break;
    }
    case "antigravity-shared-process": {
      const { stage, outcome, leaseEpoch, cliVersion, durationMs } = value;
      const knownStage = (
        Object.keys(antigravitySharedProcessOutcomes) as AntigravitySharedProcessTrace["stage"][]
      ).find((candidate) => candidate === stage);
      if (
        knownStage &&
        antigravitySharedProcessOutcomes[knownStage].some((entry) => entry === outcome) &&
        counter(leaseEpoch) &&
        (leaseEpoch > 0 || stage === "credential-cleanup") &&
        duration(durationMs)
      )
        return {
          kind: "antigravity-shared-process",
          stage: knownStage,
          outcome,
          leaseEpoch,
          durationMs,
          ...(typeof cliVersion === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(cliVersion)
            ? { cliVersion }
            : {}),
        } as AntigravitySharedProcessTrace;
      break;
    }
    case "antigravity-worker-admission": {
      const { stage, result, durationMs, requestFingerprint, blockingRequestFingerprint } = value;
      const check = antigravityAdmissionChecks.find((candidate) => candidate === value.check);
      const stages = Object.keys(
        antigravityAdmissionResults,
      ) as AntigravityAdmissionTrace["stage"][];
      const knownStage = stages.find((candidate) => candidate === stage);
      if (
        knownStage &&
        antigravityAdmissionResults[knownStage].some((candidate) => candidate === result) &&
        duration(durationMs)
      )
        return {
          kind: "antigravity-worker-admission",
          stage,
          result,
          durationMs,
          ...(isTraceFingerprint(requestFingerprint) && { requestFingerprint }),
          ...(isTraceFingerprint(blockingRequestFingerprint) && { blockingRequestFingerprint }),
          ...(counter(value.sourceGeneration) && { sourceGeneration: value.sourceGeneration }),
          ...(typeof value.sourceReason === "string" &&
            ["antigravity-acp-list", "writer-refused", "source-partial", "not-scanned"].includes(
              value.sourceReason,
            ) && { sourceReason: value.sourceReason }),
          ...(Array.isArray(value.failureFields) && {
            failureFields: value.failureFields
              .filter(
                (field): field is string =>
                  typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(field),
              )
              .slice(0, 16),
          }),
          ...(check && { check }),
        } as AntigravityAdmissionTrace;
      break;
    }
    case "catalog-read-stage": {
      const stage = catalogReadStages.find((entry) => entry === value.stage);
      if (stage && duration(value.durationMs))
        return { kind: "catalog-read-stage", stage, durationMs: value.durationMs };
      break;
    }
    case "catalog-invalidation": {
      const reason = catalogInvalidationReasons.find((entry) => entry === value.reason);
      const mode = catalogInvalidationModes.find((entry) => entry === value.mode);
      if (reason && mode && counter(value.count) && value.count > 0)
        return { kind: "catalog-invalidation", reason, mode, count: value.count };
      break;
    }
    case "catalog-read": {
      const caller = catalogReadCaller(value.caller);
      if (caller && counter(value.count) && value.count > 0)
        return { kind: "catalog-read", caller, count: value.count };
      break;
    }
    case "event-loop-delay": {
      const { samples, p50Ms, p99Ms } = value;
      if (counter(samples) && samples > 0 && duration(p50Ms) && duration(p99Ms) && p99Ms >= p50Ms)
        return { kind: "event-loop-delay", samples, p50Ms, p99Ms };
      break;
    }
    case "claude-owner-probe": {
      const { durationMs, temporary, supplement } = value;
      const reason = claudeOwnerProbeFailures.find((entry) => entry === value.reason);
      if (
        reason &&
        duration(durationMs) &&
        typeof temporary === "boolean" &&
        typeof supplement === "boolean"
      )
        return { kind: "claude-owner-probe", reason, temporary, supplement, durationMs };
      break;
    }
    case "claude-send-timing": {
      const { durationMs, spawned } = value;
      const retireReason = claudeSendRetireReasons.find((reason) => reason === value.retireReason);
      if (
        !duration(durationMs) ||
        typeof spawned !== "boolean" ||
        (value.retireReason !== null && !retireReason)
      )
        break;
      const stages = {} as Record<(typeof claudeSendTimingStages)[number], number>;
      for (const stage of claudeSendTimingStages) {
        const elapsed = value[stage];
        if (!duration(elapsed)) return;
        stages[stage] = elapsed;
      }
      return {
        kind: "claude-send-timing",
        durationMs,
        spawned,
        retireReason: retireReason ?? null,
        ...stages,
      };
    }
    case "session-scope-shadow": {
      const operation = sessionScopeShadowOperations.find((entry) => entry === value.operation);
      const outcome = sessionScopeShadowOutcomes.find((entry) => entry === value.outcome);
      const tier = sessionScopeShadowTiers.find((entry) => entry === value.tier);
      const refusal = SESSION_SCOPE_REFUSAL_REASONS.find((entry) => entry === value.refusal);
      if (operation && outcome)
        return {
          kind: "session-scope-shadow",
          operation,
          outcome,
          ...(tier && { tier }),
          ...(tier &&
            refusal &&
            (outcome === "match" || outcome === "current-wider") && { refusal }),
        };
      break;
    }
    case "read-deadline": {
      const { method, phase, durationMs } = value;
      if (
        isTraceMethod(method) &&
        (phase === "released" || phase === "settled") &&
        duration(durationMs)
      )
        return { kind: "read-deadline", method, phase, durationMs };
      break;
    }
    case "session-snapshot-read": {
      const { session, phase, durationMs, consecutiveFailures } = value;
      if (
        typeof session !== "string" ||
        !/^[0-9a-f]{16}$/.test(session) ||
        !duration(durationMs) ||
        !counter(consecutiveFailures)
      )
        break;
      if (phase === "slow" || phase === "recovered")
        return { kind: "session-snapshot-read", session, phase, durationMs, consecutiveFailures };
      if (phase === "failed")
        return {
          kind: "session-snapshot-read",
          session,
          phase,
          durationMs,
          consecutiveFailures,
          reason: localRuntimeTraceReason(value.reason) ?? REMOTE_ERROR_CODES.requestFailed,
        };
      break;
    }
    case "request": {
      const projected = context(value);
      if (!projected || !duration(value.durationMs)) break;
      const base = {
        kind: "request" as const,
        durationMs: value.durationMs,
        ...projected,
        ...(projected.lane && value.budgetExceeded === true && { budgetExceeded: true as const }),
      };
      const result = projectResult(value);
      if (result) {
        delete base.session;
        const holder = object(value.lockHolder);
        const lockHolder =
          base.method === LOCAL_RUNTIME_TRACE_HOST_METHOD &&
          result.reason === REMOTE_ERROR_CODES.operationBusy &&
          isTraceHostOperation(holder?.operation) &&
          counter(holder?.startedAt) &&
          holder.startedAt <= MAX_TIME_MS
            ? { operation: holder.operation, startedAt: holder.startedAt }
            : undefined;
        const workerControl =
          base.method === LOCAL_RUNTIME_TRACE_WORKER_METHOD && result.stage === "worker-control";
        const leadReport =
          base.method === LOCAL_RUNTIME_TRACE_REPORT_METHOD && result.stage === "report-delivery";
        const decisionStage = workerControl ? lockDecisionStage(value.decisionStage) : undefined;
        const lock =
          decisionStage && decisionStage !== "native"
            ? projectSessionLockFacts(value.lock)
            : undefined;
        return {
          ...base,
          ...result,
          ...(lockHolder && { lockHolder }),
          ...(decisionStage && { decisionStage }),
          ...(lock && { lock }),
          ...((workerControl || leadReport) &&
            isTraceFingerprint(value.requestFingerprint) && {
              requestFingerprint: value.requestFingerprint,
            }),
        };
      }
      if (value.stage !== undefined || value.outcome !== undefined || value.reason !== undefined)
        break;
      // Read legacy timing-only request rows.
      return base;
    }
    case "stall": {
      if (!duration(value.durationMs) || !Array.isArray(value.active)) break;
      const active = value.active.slice(0, LOCAL_RUNTIME_TRACE_MAX_ACTIVE).flatMap((item) => {
        const projected = context(object(item));
        return projected ? [projected] : [];
      });
      return {
        kind: "stall",
        durationMs: value.durationMs,
        active,
        ...(counter(value.activeCount) && value.activeCount >= active.length
          ? { activeCount: value.activeCount }
          : {}),
      };
    }
    case "sqlite":
      if (
        value.operation === "begin-immediate" &&
        (value.database === "shared-store" || value.database === "managed-ledger") &&
        (value.outcome === "acquired" || value.outcome === "busy" || value.outcome === "locked") &&
        duration(value.waitMs)
      )
        return {
          kind: "sqlite",
          operation: value.operation,
          database: value.database,
          outcome: value.outcome,
          waitMs: value.waitMs,
        };
      break;
    case "delegation-pause": {
      const source = parseDelegationAuthorizationSource(value.source);
      const device = value.device;
      if (
        source &&
        value.reason === "authorization-changed" &&
        typeof device === "string" &&
        (device === "local-owner" || /^[0-9a-f]{16}$/.test(device))
      )
        return { kind: "delegation-pause", reason: "authorization-changed", source, device };
      break;
    }
    case "runtime":
      if (value.state === "started") return { kind: "runtime", state: "started" };
      break;
    case "worker-review": {
      const observation = reviewObservations.find((entry) => entry === value.observation);
      if (observation && counter(value.count) && value.count > 0)
        return { kind: "worker-review", observation, count: value.count };
      break;
    }
    case "runtime-shell-environment": {
      const reason = shellEnvironmentFailures.find((entry) => entry === value.reason);
      if (reason) return { kind: "runtime-shell-environment", reason };
      break;
    }
    case "push": {
      const operation = pushOperations.find((entry) => entry === value.operation);
      if (!operation || !counter(value.count) || !value.count) break;
      const base = { kind: "push" as const, count: value.count };
      const retry =
        counter(value.retryAt) && value.retryAt <= MAX_TIME_MS ? { retryAt: value.retryAt } : {};
      if (value.outcome === "delivered") return { ...base, operation, outcome: value.outcome };
      if (value.outcome === "refused" || value.outcome === "unconfirmed")
        return {
          ...base,
          operation,
          outcome: value.outcome,
          reason: localPushRefusalReason(value.reason),
          ...retry,
        };
      if (value.outcome === "skipped" && operation === "start") {
        const reason = pushSkipReasons.find((entry) => entry === value.reason);
        if (reason) return { ...base, operation, outcome: value.outcome, reason, ...retry };
      }
      break;
    }
  }
}

/** Use the same closed schema when reading rotated files for a diagnostic export. */
export function parseLocalRuntimeTraceRow(input: unknown): LocalRuntimeTraceRow | undefined {
  const value = object(input);
  if (!value || value.v !== 1 || !counter(value.at) || value.at > MAX_TIME_MS) return;
  const row = { v: 1 as const, at: value.at };
  if (value.kind === "dropped" && counter(value.count))
    return { ...row, kind: "dropped", count: value.count };
  const event = projectEvent(value);
  if (event) return { ...row, ...event };
}

function privateTraceFile(stat: Stats) {
  return stat.isFile() && stat.nlink === 1 && privateOwner(stat);
}

function privateOwner(stat: Stats) {
  return !process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

async function traceFileStat(file: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(file);
    if (!privateTraceFile(stat) || (await isReparseOrSymlinkAsync(file, stat)))
      throw new Error("Invalid runtime trace file");
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function traceDirectoryStat(directory: string): Promise<Stats> {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    !privateOwner(stat) ||
    (await isReparseOrSymlinkAsync(directory, stat))
  ) {
    throw new Error("Invalid runtime trace directory");
  }
  return stat;
}

async function acquireTraceLease(file: string, signal: AbortSignal): Promise<() => void> {
  for (let attempt = 0; ; attempt++) {
    // Refuse unexpected owners, permissions, links and special files before the lease opens it.
    await traceFileStat(file);
    signal.throwIfAborted();
    try {
      return acquirePortableFileLease(file);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "session-managed-by-another-runtime" ||
        attempt >= LEASE_RETRY_LIMIT
      ) {
        throw error;
      }
      await delay(LEASE_RETRY_MS, undefined, { signal, ref: false });
    }
  }
}

/** The host and runtime share one rotation. Request handlers only enqueue compact metadata. */
export class LocalRuntimeTrace {
  readonly #paths: string[];
  readonly #queue: LocalRuntimeTraceRow[] = [];
  readonly #shutdown = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;
  #write?: Promise<boolean>;
  #closing?: Promise<void>;
  #closed = false;
  #prepared = false;
  #dropped = 0;

  constructor(dataDir: string) {
    this.#paths = localRuntimeTracePaths(dataDir);
  }

  record(event: LocalRuntimeTraceEvent): void {
    if (this.#closed) return;
    if (
      this.#queue.length >= QUEUE_LIMIT &&
      event.kind !== "stall" &&
      event.kind !== "delegation-pause" &&
      !(event.kind === "session-scope-shadow" && scopeShadowMismatch(event.outcome))
    ) {
      this.#addDropped(1);
      return;
    }
    const safe = projectEvent(event);
    if (!safe) return;
    if (this.#queue.length >= QUEUE_LIMIT) {
      const routine = this.#queue.findIndex(
        (row) =>
          row.kind === "request" ||
          row.kind === "sqlite" ||
          row.kind === "push" ||
          (row.kind === "session-scope-shadow" && !scopeShadowMismatch(row.outcome)),
      );
      this.#queue.splice(Math.max(0, routine), 1);
      this.#addDropped(1);
    }
    this.#queue.push({ v: 1, at: Date.now(), ...safe });
    this.#schedule(FLUSH_INTERVAL_MS);
  }

  #addDropped(count: number): void {
    this.#dropped = Math.min(Number.MAX_SAFE_INTEGER, this.#dropped + count);
  }

  #schedule(delay: number): void {
    if (this.#closed || this.#timer || this.#write || !this.#queue.length) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#write = this.#flush();
      void this.#write.then((written) => {
        this.#write = undefined;
        this.#schedule(written ? FLUSH_INTERVAL_MS : RETRY_INTERVAL_MS);
      });
    }, delay).unref();
  }

  async #flush(): Promise<boolean> {
    const batch = this.#queue.splice(0, BATCH_LIMIT);
    const dropped = this.#dropped;
    this.#dropped = 0;
    if (dropped) batch.push({ v: 1, at: Date.now(), kind: "dropped", count: dropped });
    try {
      await this.#append(batch.map((row) => `${JSON.stringify(row)}\n`).join(""));
      return true;
    } catch {
      // An inaccessible or full filesystem must not interrupt a live runtime.
      if (!this.#shutdown.signal.aborted)
        this.#addDropped(dropped + batch.length - (dropped ? 1 : 0));
      return false;
    }
  }

  async #append(contents: string): Promise<void> {
    const { signal } = this.#shutdown;
    signal.throwIfAborted();
    const file = this.#paths[0]!;
    const directory = path.dirname(file);
    if (!this.#prepared) await mkdir(directory, { recursive: true, mode: 0o700 });
    const dir = await traceDirectoryStat(directory);
    const lease = path.join(directory, "runtime-trace.lock");
    const release = await acquireTraceLease(lease, signal);
    try {
      const lockedDir = await traceDirectoryStat(directory);
      if (dir.dev !== lockedDir.dev || dir.ino !== lockedDir.ino || !(await traceFileStat(lease)))
        throw new Error("Invalid runtime trace lease");
      await this.#appendWithLease(file, contents);
    } finally {
      release();
    }
  }

  async #appendWithLease(file: string, contents: string): Promise<void> {
    const { signal } = this.#shutdown;
    signal.throwIfAborted();
    if (!this.#prepared) {
      for (const item of this.#paths) {
        const stat = await traceFileStat(item);
        signal.throwIfAborted();
        if (stat && stat.size > LOCAL_RUNTIME_TRACE_FILE_BYTES) await unlink(item);
      }
      this.#prepared = true;
    }
    let previous = await traceFileStat(file);
    const bytes = Buffer.byteLength(contents);
    if (previous && previous.size + bytes + 1 > LOCAL_RUNTIME_TRACE_FILE_BYTES) {
      await this.#rotate();
      previous = undefined;
    }
    signal.throwIfAborted();
    const handle = await open(
      file,
      constants.O_APPEND |
        constants.O_RDWR |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) |
        (previous ? 0 : constants.O_CREAT | constants.O_EXCL),
      0o600,
    );
    try {
      const stat = await handle.stat();
      if (
        !privateTraceFile(stat) ||
        (previous && (previous.dev !== stat.dev || previous.ino !== stat.ino)) ||
        stat.size + bytes + 1 > LOCAL_RUNTIME_TRACE_FILE_BYTES
      )
        throw new Error("Invalid runtime trace destination");
      // The other writer could have stopped in the middle of its last record.
      if (stat.size) {
        const tail = Buffer.alloc(1);
        await handle.read(tail, 0, 1, stat.size - 1);
        if (tail[0] !== 10) contents = `\n${contents}`;
      }
      signal.throwIfAborted();
      await handle.writeFile(contents, "utf8");
    } finally {
      await handle.close();
    }
  }

  async #rotate(): Promise<void> {
    for (let index = this.#paths.length - 1; index >= 0; index--) {
      this.#shutdown.signal.throwIfAborted();
      const file = this.#paths[index]!;
      if (!(await traceFileStat(file))) continue;
      this.#shutdown.signal.throwIfAborted();
      const next = this.#paths[index + 1];
      if (next) await rename(file, next);
      else await unlink(file);
    }
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#finish());
  }

  async #finish(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#finishWrites(),
        new Promise<void>((resolve) => {
          deadline = setTimeout(() => {
            this.#shutdown.abort();
            resolve();
          }, CLOSE_BUDGET_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
      this.#queue.length = 0;
      this.#dropped = 0;
    }
  }

  async #finishWrites(): Promise<void> {
    await this.#write;
    while (!this.#shutdown.signal.aborted && (this.#queue.length || this.#dropped))
      if (!(await this.#flush())) break;
  }
}
