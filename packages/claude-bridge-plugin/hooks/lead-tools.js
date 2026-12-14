export const CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE = "lead-host-resources";
export const CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE = "lead-tools-registration";
export const CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE = "lead-worker-settings";
export const CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE = "lead-worker-review";
export const CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE = "lead-worker-notice";
export const CLAUDE_BRIDGE_USER_TODO_FEATURE = "lead-user-todo";
export const WORKER_SETTINGS_TOOL = "worker_settings";
export const OPTIONAL_LEAD_TOOLS = {
  worker_settings: { feature: CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE, field: "leadWorkerSettings" },
  worker_review: { feature: CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE, field: "leadWorkerReview" },
  worker_usertodo: { feature: CLAUDE_BRIDGE_USER_TODO_FEATURE, field: "leadUserTodo" },
  worker_notice: { feature: CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE, field: "leadWorkerNotice" },
};

export const LEAD_TOOLS = [
  "worker_list",
  "worker_open",
  "worker_send",
  "worker_read",
  "worker_stop",
  "worker_approve",
  "worker_answer",
  // Keep accepting both tools even when a host offers one at a time.
  "worker_close",
  "worker_restart",
  ...Object.keys(OPTIONAL_LEAD_TOOLS),
];

export function acceptsLeadTool(name, features) {
  if (!LEAD_TOOLS.includes(name)) return false;
  const optional = OPTIONAL_LEAD_TOOLS[name];
  return !optional || (Array.isArray(features) && features.includes(optional.feature));
}

export function optionalLeadToolClaims(features) {
  // Compatibility: Only claim optional tools advertised by the host.
  if (!Array.isArray(features)) return {};
  return Object.fromEntries(
    Object.values(OPTIONAL_LEAD_TOOLS).flatMap(({ feature, field }) =>
      features.includes(feature) ? [[field, true]] : [],
    ),
  );
}

export function validLeadTool(tool, features) {
  return (
    tool &&
    typeof tool === "object" &&
    acceptsLeadTool(tool.name, features) &&
    typeof tool.description === "string" &&
    tool.description.length > 0 &&
    tool.description.length <= 8192 &&
    tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    !Array.isArray(tool.inputSchema)
  );
}

export const refusedLeadTool = (reason, controlOutcome = "not-dispatched", message) => ({
  deny: JSON.stringify({
    accepted: false,
    reason,
    controlOutcome,
    ...(message && { message }),
    ...(controlOutcome === "unknown" && { outcome: "unknown" }),
  }),
});

function leadToolReadOnly(name, input) {
  return name === WORKER_SETTINGS_TOOL
    ? !["modelId", "reasoningEffort", "serviceTierId", "role"].some((key) =>
        Object.hasOwn(input, key),
      )
    : name === "worker_list" ||
        name === "worker_read" ||
        (name === "worker_review" && typeof input.exchange === "string" && input.cancel !== true) ||
        (name === "worker_usertodo" && input.action === "list");
}

export async function leadToolResult(name, input, call) {
  try {
    const answer = await call();
    if (typeof answer?.text === "string")
      return answer.isError ? { deny: answer.text } : { result: answer.text };
  } catch {
    // A lost response does not prove that the host did not receive the call.
  }
  return leadToolReadOnly(name, input)
    ? refusedLeadTool("worker-probe-failed")
    : refusedLeadTool("control-outcome-unconfirmed", "unknown");
}

const LEAD_PAUSES = {
  "auto-turn-limit":
    "AgentKib paused this Project Agent's delegation: its automatic turns reached the limit. Type a message here to continue.",
  "restart-confirmation-required":
    "AgentKib paused this Project Agent's delegation after it restarted. Type a message here to continue.",
  "report-undelivered":
    "AgentKib paused this Project Agent's delegation: it could not confirm a report reached this session. Resume it in AgentKib.",
  "authorization-changed":
    "AgentKib paused this Project Agent's delegation: the device that set it up no longer has the access it needs. Resume it in AgentKib.",
  "usage-limit":
    "AgentKib is holding Project Agent reports while Claude Code waits after a rate limit.",
};

export function leadPauseNote(reason) {
  if (!reason) return "AgentKib resumed this Project Agent's delegation.";
  return (
    LEAD_PAUSES[reason] ?? "AgentKib paused this Project Agent's delegation. Resume it in AgentKib."
  );
}

export function applyLeadPause(state, lead) {
  const previous = state.leadPaused;
  state.leadPaused =
    !lead || typeof lead !== "object"
      ? undefined
      : typeof lead.paused === "string"
        ? lead.paused.slice(0, 64)
        : null;
  if (state.leadPaused !== previous) state.dirty = true;
  return previous;
}

export function holdsLeadReport(reason, independent) {
  return (
    reason === undefined ||
    reason === "authorization-changed" ||
    reason === "usage-limit" ||
    (reason === "user-paused" && independent !== true)
  );
}
