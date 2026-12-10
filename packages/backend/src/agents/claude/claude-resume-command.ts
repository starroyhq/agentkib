import { lstatSync } from "node:fs";
import { pathIdentity } from "../../paths";

/** A copyable command is data: every host path and native ID is a literal shell argument. */
export function claudeResumeCommand(
  cwd: string,
  config: string | undefined,
  nativeId: string,
  platform: NodeJS.Platform = process.platform,
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nativeId))
    throw new Error("unverified-session-identity");
  if (!cwd || cwd.includes("\0") || (config !== undefined && (!config || config.includes("\0"))))
    throw new Error("claude-context-unavailable");
  const shell = platform === "win32" ? "powershell" : "posix";
  const quote = (value: string) =>
    shell === "powershell"
      ? `'${value.replaceAll("'", "''")}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  // Even the default directory changes Claude's global-config lookup when explicitly set.
  const configAssignment =
    config === undefined
      ? ""
      : shell === "powershell"
        ? `$env:CLAUDE_CONFIG_DIR = ${quote(config)}; `
        : `CLAUDE_CONFIG_DIR=${quote(config)} `;
  const command =
    shell === "powershell"
      ? `try { Set-Location -LiteralPath ${quote(cwd)} -ErrorAction Stop; ${configAssignment}& claude --resume ${quote(nativeId)} } catch { Write-Error $_ }`
      : `cd -- ${quote(cwd)} && ${configAssignment}claude --resume ${quote(nativeId)}`;
  return { available: true as const, command, shell, runOn: "host" as const };
}

export async function verifiedClaudeResumeCommand(
  resolve: () => { workspaceId: string; workspace: string; nativeId: string },
  resolveConfig: () => { config: string; configOverridden: boolean },
) {
  const target = async () => {
    const native = resolve();
    const { config, configOverridden } = resolveConfig();
    const directories = [native.workspace, config].map((directory) => {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("claude-context-unavailable");
      return [pathIdentity(directory), info.dev, info.ino];
    });
    return {
      ...native,
      config,
      configOverridden,
      key: JSON.stringify([native.workspaceId, native.nativeId, directories, configOverridden]),
    };
  };
  const before = await target();
  const after = await target();
  if (before.key !== after.key) throw new Error("session-unavailable");
  // Generating a command must remain possible on unsupported CLI/platforms and
  // while another client owns the session. It never checks out a runner or a lease.
  return claudeResumeCommand(
    after.workspace,
    after.configOverridden ? after.config : undefined,
    after.nativeId,
  );
}
