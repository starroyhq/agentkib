import type { LocalAgentAccountProvider } from "@agentkib/backend/local-runtime-ipc";

export const AGENT_ACCOUNT_PROVIDERS: readonly LocalAgentAccountProvider[] = [
  "codex",
  "claude-code",
  "devin",
  "antigravity",
  "deepseek-harness",
];

export type AgentAccountProfile = {
  /** Whether official sign-in opens a system terminal or a standalone desktop application. */
  launcher: "terminal" | "application";
  /** Whether status may carry an auth-root directory projection. */
  supportsAuthRoot: boolean;
  /** Whether keeping the official terminal process open blocks host task dispatch. */
  terminalExcludesHost: boolean;
  /** Message key shown when the backend reports status.state === "unsupported". */
  unsupportedStateKey:
    | "settings.accounts.state.checkInTerminal"
    | "settings.accounts.state.managedInApp";
  /** Message key shown when loginAvailable is false without an active running guard. */
  unavailableHintKey:
    | "settings.accounts.hint.cliUnavailable"
    | "settings.accounts.hint.antigravityUnavailable"
    | "settings.accounts.hint.appUnavailable";
  /** Optional standing hint shown while the provider is idle and available. */
  idleHintKey?: "settings.accounts.hint.antigravityTerminal";
};

export const AGENT_ACCOUNT_PROFILES: Record<LocalAgentAccountProvider, AgentAccountProfile> = {
  codex: {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    unavailableHintKey: "settings.accounts.hint.cliUnavailable",
  },
  "claude-code": {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    unavailableHintKey: "settings.accounts.hint.cliUnavailable",
  },
  devin: {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    unavailableHintKey: "settings.accounts.hint.cliUnavailable",
  },
  antigravity: {
    launcher: "terminal",
    supportsAuthRoot: true,
    terminalExcludesHost: true,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    unavailableHintKey: "settings.accounts.hint.antigravityUnavailable",
    idleHintKey: "settings.accounts.hint.antigravityTerminal",
  },
  "deepseek-harness": {
    launcher: "application",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.managedInApp",
    unavailableHintKey: "settings.accounts.hint.appUnavailable",
  },
};

const ACCOUNT_PROVIDER_SET = new Set<string>(AGENT_ACCOUNT_PROVIDERS);

export function isAgentAccountProvider(agent: string): agent is LocalAgentAccountProvider {
  return ACCOUNT_PROVIDER_SET.has(agent);
}

/**
 * Maps a creation or worker-assignment refusal reason to the local desktop Agent provider
 * that can resolve it via official sign-in. Returns undefined for non-login refusals
 * (e.g., workspace trust, CLI missing, policy disabled).
 */
export function loginRefusalAgent(
  agent: string | null | undefined,
  reason: string | null | undefined,
): LocalAgentAccountProvider | undefined {
  if (!reason) return undefined;
  const normalized = reason.trim().toLowerCase().replaceAll("_", "-");
  if (!normalized) return undefined;

  if (normalized === "devin-login-required") return "devin";
  if (normalized === "antigravity-login-required") return "antigravity";
  if (normalized === "claude-auth-failed" || normalized.startsWith("claude-auth-failed:")) {
    return "claude-code";
  }
  if (normalized === "account-unavailable" && agent && isAgentAccountProvider(agent)) {
    return agent;
  }
  return undefined;
}
