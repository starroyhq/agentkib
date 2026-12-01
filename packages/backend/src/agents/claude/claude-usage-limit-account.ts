import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { userHome } from "../../mcp-config-read";
import { usageLimitAccountKey } from "../../usage-limit-account";
import { claudeGlobalConfigFile, resolveClaudeConfig } from "./claude-config";

/** Claude Code's OAuth account metadata. Token and API-key sign-ins have no usable account key. */
export function claudeUsageLimitAccount(
  environment: NodeJS.ProcessEnv,
  salt: () => string,
): string | null {
  if (
    environment.ANTHROPIC_API_KEY ||
    environment.CLAUDE_CODE_OAUTH_TOKEN ||
    environment.ANTHROPIC_AUTH_TOKEN ||
    environment.CLAUDE_CODE_USE_BEDROCK ||
    environment.CLAUDE_CODE_USE_VERTEX ||
    environment.CLAUDE_CODE_USE_FOUNDRY
  )
    return null;
  const home = userHome(environment);
  const config = resolveClaudeConfig(environment, home);
  if (config.invalid) return null;
  try {
    const file = openSync(
      claudeGlobalConfigFile(config, home),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > 256 * 1024) return null;
      const bytes = Buffer.alloc(stat.size + 1);
      const count = readSync(file, bytes);
      if (count !== stat.size) return null;
      const account = JSON.parse(bytes.subarray(0, count).toString("utf8"))?.oauthAccount;
      if (typeof account?.accountUuid !== "string" || !account.accountUuid) return null;
      const organization =
        typeof account.organizationUuid === "string" ? account.organizationUuid : "";
      return usageLimitAccountKey(salt(), "claude-code", [account.accountUuid, organization]);
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}
