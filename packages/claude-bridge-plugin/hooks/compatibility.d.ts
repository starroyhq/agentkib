export const CLAUDE_BRIDGE_COMPATIBILITY: Readonly<{
  minimumCliVersion: string;
  verifiedCliVersions: readonly string[];
  pluginVersion: string;
  minimumPluginVersion: string;
  capabilityVersion: 1;
}>;
export const CLAUDE_BRIDGE_REQUIRED_CAPABILITIES: readonly string[];
export const CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE: "terminal-lease-refusals";
export const CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE: "terminal-long-messages";
export const CLAUDE_BRIDGE_STEER_STARTED_FEATURE: "terminal-steer-started";
export const LEAD_REPORT_SUBMIT_PERMIT: "lead-report-submit-permit";
export const CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE: "lead-report-first-frame";
export const CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE: "reload-plugins";
export const CLAUDE_BRIDGE_MANAGED_ENV: "AGENTKIB_CLAUDE_MANAGED";
export const CLAUDE_BRIDGE_LEASE_REFUSALS: readonly [
  "held:writer-unconfirmed",
  "held:lease-pending",
  "held:input-pending",
  "held:terminal-unverified",
  "stale-instance",
];
export function claudeBridgeCompatibility(
  version: unknown,
): "verified" | "unverified" | "too-old" | "invalid";
export function claudeBridgePluginCompatibility(
  version: unknown,
): "supported" | "too-old" | "invalid";
export function missingClaudeBridgeCapabilities(report: unknown): string[];
