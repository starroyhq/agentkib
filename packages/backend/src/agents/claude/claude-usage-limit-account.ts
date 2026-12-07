import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { userHome } from "../../mcp-config-read";
import { usageLimitAccountKey } from "../../sessions/usage-limit-account";
import { claudeGlobalConfigFile, resolveClaudeConfig } from "./claude-config";

const MAX_ACCOUNT_CONFIG_BYTES = 16 * 1024 * 1024;
export type ClaudeUsageLimitAccountCache = {
  entry?: { identity: string; accountKey: string | null };
};

export function createClaudeUsageLimitAccountReader(
  environment: () => NodeJS.ProcessEnv,
  salt: () => string,
): () => string | null {
  const cache: ClaudeUsageLimitAccountCache = {};
  return () => claudeUsageLimitAccount(environment(), salt, cache);
}

function fileIdentity(filename: string, stat: import("node:fs").BigIntStats): string {
  return [filename, stat.dev, stat.ino, stat.mtimeNs, stat.size].join("\0");
}

/** Claude Code's OAuth account metadata. Token and API-key sign-ins have no usable account key. */
export function claudeUsageLimitAccount(
  environment: NodeJS.ProcessEnv,
  salt: () => string,
  cache: ClaudeUsageLimitAccountCache,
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
  const filename = claudeGlobalConfigFile(config, home);
  try {
    const file = openSync(filename, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.size > MAX_ACCOUNT_CONFIG_BYTES) return null;
      const identity = fileIdentity(filename, stat);
      if (cache.entry?.identity === identity) return cache.entry.accountKey;
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const count = readSync(file, bytes);
      if (
        count !== Number(stat.size) ||
        fileIdentity(filename, fstatSync(file, { bigint: true })) !== identity
      )
        return null;
      const account = JSON.parse(bytes.subarray(0, count).toString("utf8"))?.oauthAccount;
      const organization =
        typeof account?.organizationUuid === "string" ? account.organizationUuid : "";
      const accountKey =
        typeof account?.accountUuid === "string" && account.accountUuid
          ? usageLimitAccountKey(salt(), "claude-code", [account.accountUuid, organization])
          : null;
      cache.entry = { identity, accountKey };
      return accountKey;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}
