// One policy shared by the shipped plugin and Runtime. Only add a verified
// version after recording native read-only acceptance evidence in QA.
// Within protocol 1 a plugin and a Runtime of other releases still connect: the
// Runtime takes any plugin from `minimumPluginVersion` on, newer ones included.
// Raise it only to retire a plugin that must no longer connect; the rules for
// changing the protocol are in docs/agents/claude-code-terminal.md.
export const CLAUDE_BRIDGE_COMPATIBILITY = Object.freeze({
  minimumCliVersion: "2.1.301",
  verifiedCliVersions: Object.freeze(["2.1.301", "2.1.310"]),
  pluginVersion: "0.5.27",
  minimumPluginVersion: "0.4.0",
  capabilityVersion: 1,
});

export const CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE = "terminal-lease-refusals";
export const CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE = "terminal-long-messages";
export const CLAUDE_BRIDGE_STEER_STARTED_FEATURE = "terminal-steer-started";
export const LEAD_REPORT_SUBMIT_PERMIT = "lead-report-submit-permit";
export const CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE = "lead-report-first-frame";
export const CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE = "reload-plugins";
export const CLAUDE_BRIDGE_MANAGED_ENV = "AGENTKIB_CLAUDE_MANAGED";
export const CLAUDE_BRIDGE_LEASE_REFUSALS = Object.freeze([
  "held:writer-unconfirmed",
  "held:lease-pending",
  "held:input-pending",
  "held:terminal-unverified",
  "stale-instance",
]);

const STABLE_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** Whether a Runtime takes a plugin of this version; plugins newer than the Runtime's own connect too. */
export function claudeBridgePluginCompatibility(version) {
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) return "invalid";
  const actual = version.split(".").map(Number);
  const minimum = CLAUDE_BRIDGE_COMPATIBILITY.minimumPluginVersion.split(".").map(Number);
  for (let index = 0; index < minimum.length; index++)
    if (actual[index] !== minimum[index])
      return actual[index] < minimum[index] ? "too-old" : "supported";
  return "supported";
}

export const CLAUDE_BRIDGE_REQUIRED_CAPABILITIES = Object.freeze([
  "session-identity",
  "session-messages",
  "session-usage",
  "credential-store",
  "credential-read",
]);

export function claudeBridgeCompatibility(version) {
  // Reject ambiguous/prerelease versions instead of coercing them into a
  // supported stable release. Bound each component before numeric comparison.
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) return "invalid";
  const actual = version.split(".").map(Number);
  const minimum = CLAUDE_BRIDGE_COMPATIBILITY.minimumCliVersion.split(".").map(Number);
  for (let index = 0; index < minimum.length; index++) {
    if (actual[index] < minimum[index]) return "too-old";
    if (actual[index] > minimum[index]) break;
  }
  return CLAUDE_BRIDGE_COMPATIBILITY.verifiedCliVersions.includes(version)
    ? "verified"
    : "unverified";
}

export function missingClaudeBridgeCapabilities(report) {
  if (
    report?.version !== CLAUDE_BRIDGE_COMPATIBILITY.capabilityVersion ||
    !Array.isArray(report.available) ||
    report.available.length > 32 ||
    report.available.some((name) => typeof name !== "string" || name.length > 64)
  )
    return [...CLAUDE_BRIDGE_REQUIRED_CAPABILITIES];
  return CLAUDE_BRIDGE_REQUIRED_CAPABILITIES.filter((name) => !report.available.includes(name));
}
