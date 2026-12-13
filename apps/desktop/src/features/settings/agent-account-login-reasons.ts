import type { LocalAgentAccountProvider } from "@agentkib/backend/local-runtime-ipc";

export const AGENT_ACCOUNT_PROVIDERS: readonly LocalAgentAccountProvider[] = [
  "codex",
  "claude-code",
  "devin",
  "antigravity",
  "deepseek-harness",
];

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
