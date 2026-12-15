import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CONTRACT,
  parseRemoteErrorCode,
} from "@agentkib/runtime-protocol";

// This label covers both paused queues and temporary preflight refusals.
export const SCHEDULE_DISPATCH_REFUSED = "scheduled-dispatch-refused";

const needsUser = new Set<string>([
  ...Object.values(REMOTE_ERROR_CONTRACT)
    .filter(({ retry }) => retry === "after-user-action")
    .map(({ code }) => code),
  "account_login_required",
  "claude-auth-failed",
  "permission_denied",
  "request_not_authorized",
  "unsupported_model",
  "unsupported_effort",
  "unsupported_permission_mode",
  "unsupported-permission-mode",
  "unsupported_service_tier",
  "workspace-not-allowed",
  "workspace_not_authorized",
]);

export function scheduleRejection(reason: unknown, outcome: unknown) {
  if (outcome !== REMOTE_CONTROL_OUTCOMES.notDispatched) return "unknown";
  return typeof reason === "string" && needsUser.has(reason) ? "user-action" : "transient";
}

export function scheduleRejectionReason(value: unknown) {
  if (typeof value === "string" && needsUser.has(value)) return value;
  return parseRemoteErrorCode(value) ?? SCHEDULE_DISPATCH_REFUSED;
}
