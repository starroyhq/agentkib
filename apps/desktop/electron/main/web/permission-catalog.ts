import {
  antigravityPermissionRequiresFullAccess,
  CLAUDE_PERMISSION_MODES,
  isAntigravityPermissionMode,
} from "@agentkib/runtime-protocol";

export const DEVIN_PERMISSION_MODES = ["auto", "accept-edits", "smart", "dangerous"];
export const CLAUDE_OBSERVED_PERMISSION_MODES = new Set<string>([
  ...CLAUDE_PERMISSION_MODES,
  "dontAsk",
  "bypassPermissions",
]);

export function knownPermissionMode(execution: unknown, value: string | undefined) {
  if (execution === "acp-managed") return isAntigravityPermissionMode(value);
  const ids: readonly string[] =
    execution === "devin-print"
      ? DEVIN_PERMISSION_MODES
      : execution === "claude-follower"
        ? [...CLAUDE_OBSERVED_PERMISSION_MODES]
        : CLAUDE_PERMISSION_MODES;
  return value !== undefined && ids.includes(value);
}

export function projectPermissionModes(
  execution: unknown,
  input: unknown,
  fullAccess: boolean,
  readString: (value: unknown, max: number) => string | undefined,
) {
  if (!Array.isArray(input)) return [];
  const native = execution === "acp-managed";
  return input.slice(0, native ? 256 : 4).flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const mode = value as Record<string, unknown>;
    const id = readString(mode.id, 128);
    if (
      !id ||
      !knownPermissionMode(execution === "claude-follower" ? "claude-managed" : execution, id)
    )
      return [];
    const name = readString(mode.name, 128) ?? id;
    const available = typeof mode.available === "boolean" ? mode.available : undefined;
    if (!native) return [{ id, name, ...(available !== undefined && { available }) }];
    const risky = antigravityPermissionRequiresFullAccess(id);
    const description = readString(mode.description, 1024);
    return [
      {
        id,
        name,
        risky,
        fullAccessOnly: risky,
        ...(description && { description }),
        available: available !== false && (fullAccess || !risky),
      },
    ];
  });
}
