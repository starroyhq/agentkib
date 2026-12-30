import type {
  LocalAgentAccountProvider,
  LocalAgentAccountStatus,
} from "@agentkib/backend/local-runtime-ipc";

export const AGENT_ACCOUNT_PROVIDERS: readonly LocalAgentAccountProvider[] = [
  "codex",
  "claude-code",
  "devin",
  "antigravity",
  "deepseek-harness",
];

export type AccountNotInstalledHintKey =
  | "settings.accounts.hint.cliUnavailable"
  | "settings.accounts.hint.antigravityUnavailable"
  | "settings.accounts.hint.appUnavailable";

export type AccountUnavailableHintKey =
  | AccountNotInstalledHintKey
  | "settings.accounts.hint.loginUnavailable";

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
  /** Message key shown when explicit installation evidence proves the CLI/app is missing. */
  notInstalledHintKey: AccountNotInstalledHintKey;
  /** Optional standing hint shown while the provider is idle and available. */
  idleHintKey?: "settings.accounts.hint.antigravityTerminal";
};

export const AGENT_ACCOUNT_PROFILES: Record<LocalAgentAccountProvider, AgentAccountProfile> = {
  codex: {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    notInstalledHintKey: "settings.accounts.hint.cliUnavailable",
  },
  "claude-code": {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    notInstalledHintKey: "settings.accounts.hint.cliUnavailable",
  },
  devin: {
    launcher: "terminal",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    notInstalledHintKey: "settings.accounts.hint.cliUnavailable",
  },
  antigravity: {
    launcher: "terminal",
    supportsAuthRoot: true,
    terminalExcludesHost: true,
    unsupportedStateKey: "settings.accounts.state.checkInTerminal",
    notInstalledHintKey: "settings.accounts.hint.antigravityUnavailable",
    idleHintKey: "settings.accounts.hint.antigravityTerminal",
  },
  "deepseek-harness": {
    launcher: "application",
    supportsAuthRoot: false,
    terminalExcludesHost: false,
    unsupportedStateKey: "settings.accounts.state.managedInApp",
    notInstalledHintKey: "settings.accounts.hint.appUnavailable",
  },
};

const ACCOUNT_PROVIDER_SET = new Set<string>(AGENT_ACCOUNT_PROVIDERS);

export function isAgentAccountProvider(agent: string): agent is LocalAgentAccountProvider {
  return ACCOUNT_PROVIDER_SET.has(agent);
}

/**
 * Resolves the disabled reason key when `loginAvailable` is false without an explicit blocking guard.
 * Only reports "not installed" when there is positive evidence that the local CLI/app is absent and
 * the CLI did not just return an active account state (e.g., signed-in + queue recheck failure).
 */
export function resolveUnavailableHintKey(
  agent: LocalAgentAccountProvider,
  status: Pick<LocalAgentAccountStatus, "state"> | undefined,
  installed: boolean | undefined,
): AccountUnavailableHintKey {
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  const cliResponded =
    status?.state === "signed-in" || status?.state === "signed-out" || status?.state === "external";
  if (!cliResponded && installed === false) {
    return profile.notInstalledHintKey;
  }
  if (!cliResponded && status && profile.terminalExcludesHost) {
    return "settings.accounts.hint.antigravityUnavailable";
  }
  return "settings.accounts.hint.loginUnavailable";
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

/**
 * Whether an unavailability reason still indicates an unresolved external login flow for an
 * already-launched target. In addition to direct login refusals, host-exclusive terminal sign-in
 * (Antigravity) can temporarily report `session-open-elsewhere` while the user leaves `agy` open
 * in the login terminal and switches back before exiting it.
 */
export function isPendingLoginReturnReason(
  agent: string | null | undefined,
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  if (loginRefusalAgent(agent, reason)) return true;
  const normalized = reason.trim().toLowerCase().replaceAll("_", "-");
  if (
    normalized === "session-open-elsewhere" &&
    agent &&
    isAgentAccountProvider(agent) &&
    AGENT_ACCOUNT_PROFILES[agent].terminalExcludesHost
  ) {
    return true;
  }
  return false;
}
