import path from "node:path";
import {
  PROTOCOL_VERSION,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  type RuntimeHandshakeResult,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { Doctor } from "./doctor";
import type { OrchestrationService } from "./orchestration-service";
import type { Git } from "./git";
import { userHome } from "./mcp-config-read";
import {
  parseQuotaPreferences,
  preferenceSnapshot,
  readOnboarding,
  readPreferences,
  writePreference,
} from "./preferences";
import type { QuotaOwner } from "./quota";
import {
  invalidParams,
  objectParams,
  parameters,
  RpcFault,
  stringField,
  unsignedField,
} from "./rpc";
import type { RuntimeMethodRegistration } from "./runtime-method-scheduler";
import type { BackendStore } from "./store";

export const HANDOFF_TASK_METHODS = new Set<string>([
  RUNTIME_METHODS.prepareSessionHandoff,
  RUNTIME_METHODS.planSessionHandoff,
  RUNTIME_METHODS.continueSessionHandoff,
  RUNTIME_METHODS.launchSessionHandoff,
]);

export type RuntimeMethodTracePolicy = Pick<
  RuntimeMethodRegistration,
  "trace" | "lane" | "timeoutMs"
>;

export function readMethod(
  handler: RuntimeMethodRegistration["handler"],
  coalesce?: RuntimeMethodRegistration["coalesce"],
): RuntimeMethodRegistration {
  return { lane: "read", timeoutMs: 30_000, concurrency: 8, trace: "method", handler, coalesce };
}

export function batchMethod(
  handler: RuntimeMethodRegistration["handler"],
  coalesce?: RuntimeMethodRegistration["coalesce"],
): RuntimeMethodRegistration {
  return { lane: "batch", timeoutMs: 120_000, concurrency: 1, trace: "method", handler, coalesce };
}

export const workspaceSessionsRequest = z.object({
  workspaceId: z.string(),
  readerScope: z.string().min(1).max(512).optional(),
});

export function workspaceSessionsReadKey(params: Record<string, unknown>) {
  const request = workspaceSessionsRequest.safeParse(params);
  if (request.success && request.data.workspaceId.length <= 256)
    return JSON.stringify([request.data.workspaceId, request.data.readerScope]);
}

export function ownerReadMethods({
  store,
  git,
  doctor,
  quota,
  dataDir,
}: {
  store(): BackendStore;
  git(): Git;
  doctor(): Doctor;
  quota(): QuotaOwner;
  dataDir(): string;
}) {
  const rpc = RUNTIME_METHODS;
  const insight = (method: string) =>
    readMethod((params) => store().insights.request(method, params));
  const gitRead = (method: string) => readMethod((params) => git().request(method, params));
  return {
    [rpc.listScanRoots]: readMethod(() => store().listScanRoots()),
    [rpc.listExcludedWorkspaces]: readMethod(() => store().listExcludedWorkspaces()),
    [rpc.discoveryReport]: readMethod(() => store().workspaces.discoveryReport()),
    [rpc.workspaceSessionStatus]: readMethod((params) =>
      store().sessions.request(rpc.workspaceSessionStatus, params),
    ),
    [rpc.insightsSummary]: insight(rpc.insightsSummary),
    [rpc.insightsStatus]: insight(rpc.insightsStatus),
    [rpc.insightsHeatmap]: insight(rpc.insightsHeatmap),
    [rpc.agentUsageBreakdown]: insight(rpc.agentUsageBreakdown),
    [rpc.modelUsageBreakdown]: insight(rpc.modelUsageBreakdown),
    [rpc.workspaceUsageBreakdown]: insight(rpc.workspaceUsageBreakdown),
    [rpc.repositoryCommitBreakdown]: insight(rpc.repositoryCommitBreakdown),
    [rpc.gitIdentities]: insight(rpc.gitIdentities),
    [rpc.workspaceGitSummary]: gitRead(rpc.workspaceGitSummary),
    [rpc.workspaceGitHistory]: gitRead(rpc.workspaceGitHistory),
    [rpc.gitCommitFiles]: gitRead(rpc.gitCommitFiles),
    [rpc.gitDiff]: gitRead(rpc.gitDiff),
    [rpc.workspaceDoctorSummaries]: readMethod((params) =>
      doctor().request(rpc.workspaceDoctorSummaries, params),
    ),
    [rpc.quotaSnapshot]: readMethod(() => quota().snapshot()),
    [rpc.quotaCollectorStatus]: readMethod(() => quota().status()),
    [rpc.quotaPreferences]: readMethod(
      () =>
        parseQuotaPreferences(readPreferences(dataDir()).quota_popover) ?? {
          hidden_providers: [],
          hidden_windows: [],
        },
    ),
  };
}

export function runtimePreferences(dataDir: string, environment: NodeJS.ProcessEnv) {
  return {
    ...preferenceSnapshot(dataDir, environment),
    mcp_network: readPreferences(dataDir).mcp_network ?? {
      port: environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev" ? 47654 : 47653,
      lan_enabled: false,
      lan_risk_accepted: false,
    },
  };
}

export function updateRuntimeOnboarding(dataDir: string, value: unknown): void {
  const event = objectParams(value);
  const preferences = readOnboarding(readPreferences(dataDir).onboarding);
  switch (event.event) {
    case "doctor-completed": {
      const id = stringField(event, "workspace_id");
      const count = unsignedField(event.repairable_count, "repairable_count");
      if (preferences.workspace_id !== id) preferences.repair_applied = false;
      preferences.workspace_id = id;
      preferences.doctor_completed = true;
      preferences.repairable_count = count;
      if (count === 0) preferences.acknowledged_version = 1;
      break;
    }
    case "repair-applied":
      preferences.workspace_id = stringField(event, "workspace_id");
      preferences.repair_applied = true;
      break;
    case "dismissed":
      preferences.acknowledged_version = 1;
      break;
    case "restarted":
      Object.assign(preferences, readOnboarding(null));
      break;
    default:
      invalidParams("Invalid onboarding event");
  }
  const { workspace_id, ...rest } = preferences;
  writePreference(dataDir, "onboarding", {
    ...rest,
    ...(workspace_id === null ? {} : { workspace_id }),
  });
}

export function runtimeHandshake(
  params: Record<string, unknown>,
  environment: NodeJS.ProcessEnv,
  boot: string,
  historyProjection = false,
): RuntimeHandshakeResult {
  const client = objectParams(params.client);
  if (
    !Number.isInteger(params.protocolVersion) ||
    typeof client.name !== "string" ||
    typeof client.version !== "string"
  )
    throw new RpcFault(
      REMOTE_ERROR_CONTRACT.rpcInvalidParams.ipc.rpcCode,
      "Invalid handshake parameters",
    );
  if (params.protocolVersion !== PROTOCOL_VERSION)
    throw new RpcFault(
      REMOTE_ERROR_CONTRACT.rpcIncompatibleProtocol.ipc.rpcCode,
      "Incompatible protocol version",
      { expected: PROTOCOL_VERSION, received: params.protocolVersion, client },
    );
  return {
    protocolVersion: PROTOCOL_VERSION,
    runtime: { name: "agentkib-typescript", version: environment.AGENTKIB_APP_VERSION ?? "0.13.0" },
    pid: process.pid,
    capabilities: [
      ...REMOTE_CAPABILITIES.runtime,
      REMOTE_CAPABILITIES.access.sendQueueVersion,
      ...(historyProjection
        ? [
            REMOTE_CAPABILITIES.access.sessionHistoryOutline,
            REMOTE_CAPABILITIES.access.sessionSummary,
          ]
        : []),
    ],
    boot,
  };
}

export function runtimeInfo(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  preferences: object,
  mcpHub: unknown,
  boot: string,
) {
  const home = userHome({ ...process.env, ...environment });
  const development = environment.AGENTKIB_APP_FLAVOR === "ai.agentkib.dev";
  return {
    app_name: development ? "AgentKib Dev" : "AgentKib",
    app_version: environment.AGENTKIB_APP_VERSION ?? "0.13.0",
    app_channel: development ? "development" : "stable",
    updates_enabled: !development,
    data_dir: dataDir,
    database_path: path.join(dataDir, "agentkib.db"),
    mcp_package_root: path.join(dataDir, "mcp", "packages"),
    mcp_hub: mcpHub,
    openclaw_config: path.join(home, ".openclaw", "openclaw.json"),
    hermes_config: path.join(home, ".hermes", "config.yaml"),
    tray_available: false,
    ...preferences,
    boot,
  };
}

export function requestSessionNotification(
  params: Record<string, unknown>,
  orchestration?: Pick<OrchestrationService, "notificationReportWait" | "workerNotificationStatus">,
) {
  if (params.operation === "notification-lead-report-wait") {
    const input = parameters(
      z.strictObject({
        operation: z.literal("notification-lead-report-wait"),
        sessionId: z.string().min(1).max(256),
        workspaceIds: z.array(z.string().min(1).max(256)).optional(),
      }),
      params,
    );
    return orchestration?.notificationReportWait(input.sessionId, input.workspaceIds);
  }
  if (params.operation === "notification-worker-status") {
    const input = parameters(
      z.strictObject({
        operation: z.literal("notification-worker-status"),
        sessionIds: z.array(z.string().min(1).max(256)).min(1).max(16),
        kind: z.enum(["completed", "failed", "approval", "question"]),
      }),
      params,
    );
    if (!orchestration) throw new Error(REMOTE_ERROR_CODES.orchestrationUnavailable);
    return orchestration.workerNotificationStatus(input.sessionIds, input.kind);
  }
}
