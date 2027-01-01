import { workspaceResumeConsentSchema } from "../agents/codex/workspace-resume";
import {
  isProjectAgentProtectedResumeControlOperation,
  parseSendScope,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_CONTROL_OUTCOMES,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import {
  sessionResultProjectors,
  type SessionProviderOperation,
  type SessionProviderRequest,
  type SessionProviderResponse,
} from "../session-provider";
import { parameters, RpcFault } from "../rpc";
import { approvalAuditContextSchema } from "./approval-audit-decisions";
import { sessionScopeClaimSchema } from "./session-scope";
import type { LeadRegistry } from "../orchestration-registry";

export function isScopedSessionRead(operation: unknown): boolean {
  return ["desktop-events", "catalog-scope", "assignment-reply-scope"].includes(String(operation));
}

export function isWebSessionViewRead(operation: unknown): boolean {
  return (
    typeof operation === "string" &&
    ["live", "events", "subagents", "subagent-events", "usage"].includes(operation)
  );
}

export type SessionMethod =
  | typeof RUNTIME_METHODS.codexManaged
  | typeof RUNTIME_METHODS.claudeManaged
  | typeof RUNTIME_METHODS.webRequest
  | typeof RUNTIME_METHODS.sessionRequest;

const sessionMethods: ReadonlySet<string> = new Set<SessionMethod>([
  RUNTIME_METHODS.codexManaged,
  RUNTIME_METHODS.claudeManaged,
  RUNTIME_METHODS.webRequest,
  RUNTIME_METHODS.sessionRequest,
]);

export function isSessionMethod(method: string): method is SessionMethod {
  return sessionMethods.has(method);
}

export function requireHostSessionMethod(
  method: SessionMethod,
  request: Record<string, unknown>,
  scope?: HostSessionRequest["scope"],
) {
  const { operation } = request;
  if (
    method !== RUNTIME_METHODS.sessionRequest &&
    (isProjectAgentProtectedResumeControlOperation(operation) ||
      operation === "approval-audit-list" ||
      operation === "approval-audit-expired" ||
      operation === "notification-worker-status" ||
      operation === "notification-lead-report-wait" ||
      operation === "active-workers" ||
      operation === "user-todo" ||
      operation === "observe-worker" ||
      operation === "lead-worker-recheck" ||
      operation === "codex-workspace-resume-preview")
  )
    throw new RpcFault(REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode, "Method not found");
  if (!Object.hasOwn(request, "expectedSendScope")) return;
  const expected = parseSendScope(request.expectedSendScope);
  const refuse = (detail: string) => {
    throw new RpcFault(
      REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
      "AgentKib command failed",
      {
        detail,
        stage: REMOTE_CONTROL_OUTCOMES.notDispatched,
      },
    );
  };
  if (!expected || (operation !== "send" && operation !== "queue-add"))
    return refuse(REMOTE_ERROR_CONTRACT.invalidInput.ipc.detail);
  if (scope?.expect?.workspaceId !== expected.workspaceId)
    return refuse(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc.detail);
  // The runtime cannot accept a pinned request until the target can enforce it
  // both at direct dispatch and in the queue transaction.
  return refuse(REMOTE_ERROR_CODES.runtimeUnavailable);
}

const hostSessionEnvelope = z.strictObject({
  host: z.strictObject({
    target: z.enum(["codex", "claude-code"]).optional(),
    request: z.record(z.string(), z.unknown()),
    claudeSendPhase: z
      .union([z.literal("wait"), z.strictObject({ grant: z.string().min(1).max(64) })])
      .optional(),
    terminalDisplay: z.literal(true).optional(),
    catalogDisplay: z.literal(true).optional(),
    catalogProof: z.literal(true).optional(),
    // Host-derived device scope for native send policies stays outside the user's receipt fingerprint.
    restrictCodexNativePolicy: z.literal(true).optional(),
    standaloneDelete: z.literal(true).optional(),
    workspaceResume: workspaceResumeConsentSchema.optional(),
    approvalAudit: approvalAuditContextSchema.optional(),
    scope: sessionScopeClaimSchema.optional(),
  }),
});

export type HostSessionRequest = z.infer<typeof hostSessionEnvelope>["host"];

export function withSessionDeleteAdmission<T>(
  registry: Pick<LeadRegistry, "admitSessionDelete"> | undefined,
  request: Record<string, unknown>,
  standaloneOnly: boolean,
  run: () => T,
) {
  if (request.operation !== "delete" || typeof request.sessionId !== "string") return run();
  const release = registry?.admitSessionDelete(request.sessionId, standaloneOnly);
  if (standaloneOnly && !release)
    return {
      accepted: false,
      completed: false,
      sessionId: request.sessionId,
      requestId: request.requestId,
      runtimeBootId: request.runtimeBootId,
      reason: REMOTE_ERROR_CODES.permissionDenied,
      controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
    };
  return Promise.resolve().then(run).finally(release);
}

export function isDesktopWorkspaceResumePreview({ target, request, scope }: HostSessionRequest) {
  return (
    !scope &&
    target !== undefined &&
    request.deviceId === "agentkib-local-owner" &&
    request.operation === "codex-workspace-resume-preview"
  );
}

function validateWorkspaceResume(host: HostSessionRequest) {
  const { request, target, scope, workspaceResume, restrictCodexNativePolicy } = host;
  if (
    workspaceResume &&
    (scope ||
      restrictCodexNativePolicy ||
      !(
        (request.operation === "send" &&
          request.deviceId === "desktop-local" &&
          !target &&
          workspaceResume.requestId === request.requestId) ||
        (target !== undefined &&
          request.deviceId === "agentkib-local-owner" &&
          (request.operation === "lead-designate" || request.operation === "lead-assign-workers"))
      ))
  )
    throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
  return host;
}

/** Host calls keep raw results for admission. The HTTP live view can opt into display state. */
export function readHostSessionRequest(
  method: SessionMethod,
  params: Record<string, unknown>,
): HostSessionRequest | undefined {
  switch (method) {
    case RUNTIME_METHODS.sessionRequest:
      // The marker reserves the envelope even if its value is malformed.
      return Object.hasOwn(params, "host")
        ? validateWorkspaceResume(parameters(hostSessionEnvelope, params).host)
        : undefined;
    case RUNTIME_METHODS.codexManaged:
      return { target: "codex", request: params };
    case RUNTIME_METHODS.claudeManaged:
      return { target: "claude-code", request: params };
    case RUNTIME_METHODS.webRequest:
      return { request: params };
  }
}

const sessionId = z.string().min(1).max(256);
const deviceId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_:-]+$/);

export const sessionQuerySchema = z.strictObject({
  operation: z.enum(["capabilities", "inspect"]),
  queueAttachmentVersion: z.literal(1).optional(),
  sessionId,
  deviceId: deviceId.optional(),
  experimentalEnabled: z.boolean().optional(),
});

export const sessionSettingsStateSchema = z
  .object({
    operation: z.literal("settings-state"),
    sessionId: z.string().min(1).max(256),
    includeHistorical: z.boolean().optional(),
  })
  .strict();

export function isSessionOperation(operation: unknown): operation is SessionProviderOperation {
  return typeof operation === "string" && Object.hasOwn(sessionResultProjectors, operation);
}

export function readSessionRequest(value: Record<string, unknown>): {
  agent: unknown;
  request: SessionProviderRequest;
} {
  const { operation, agent, ...fields } = value;
  if (!isSessionOperation(operation)) throw new Error("unsupported-session-provider-operation");
  if (operation === "create") {
    sessionId.parse(fields.workspaceId);
    z.string().uuid().parse(fields.requestId);
    deviceId.parse(fields.deviceId);
  } else {
    sessionId.parse(fields.sessionId);
    if (agent !== undefined) throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
    deviceId.optional().parse(fields.deviceId);
    z.boolean().optional().parse(fields.experimentalEnabled);
  }
  // Native validators handle the operation payload and fingerprint the original field values.
  return { agent, request: { operation, ...fields } as SessionProviderRequest };
}

export function restrictSessionCommands(
  request: SessionProviderRequest,
  response: SessionProviderResponse,
): SessionProviderResponse {
  // Stage 10 will apply the host's device grants. A device ID alone cannot authorize a catalog.
  if (response.operation !== "capabilities" || !("deviceId" in request) || !request.deviceId)
    return response;
  const { commands: _commands, commandMenu: _menu, ...result } = response.result;
  return { operation: response.operation, result };
}

export function legacySessionFields(request: SessionProviderRequest): Record<string, unknown> {
  // Existing readers validate the fields they have always accepted, even though the new
  // read envelope also carries the host's device identity.
  if (request.operation === "live") {
    const { operation, sessionId, experimentalEnabled } = request;
    return { operation, sessionId, experimentalEnabled };
  }
  if (request.operation === "queue-list") {
    const { operation, sessionId, limit } = request;
    return { operation, sessionId, limit };
  }
  return request;
}
