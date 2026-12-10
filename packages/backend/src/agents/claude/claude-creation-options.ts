import { CLAUDE_CREATION_PERMISSION_MODES, claudeModelOption } from "@agentkib/runtime-protocol";
import { projectClaudeModelOptions } from "./claude-host-state-projection";
import type { ClaudeRunnerOptionsSnapshot } from "./claude-managed-runner";
import { supportsClaudeVersion } from "./claude-version";

export async function readClaudeCreationOptions(
  workspaceId: unknown,
  read: {
    version(): Promise<string | null>;
    catalog(workspaceId: string, version: string): Promise<ClaudeRunnerOptionsSnapshot | undefined>;
    workspaces(): unknown[];
  },
): Promise<Record<string, unknown>> {
  const cliVersion = await read.version();
  const available = cliVersion !== null;
  const supportsSettings = cliVersion !== null && supportsClaudeVersion(cliVersion, "2.1.286");
  if (
    workspaceId !== undefined &&
    (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 256)
  )
    throw new Error("invalid-workspace-id");
  const catalog =
    supportsSettings && typeof workspaceId === "string"
      ? await read.catalog(workspaceId, cliVersion).catch(() => undefined)
      : undefined;
  const models = catalog?.settingsAcknowledged ? catalog.models : [];
  const reportedModel = catalog?.settings.model;
  const model = reportedModel ? claudeModelOption(models, reportedModel) : undefined;
  const effort = catalog?.settings.effort;
  return {
    available,
    ...(available ? {} : { reason: "unverified-installation" }),
    workspaces: available
      ? (read.workspaces() as Array<Record<string, unknown>>).map(({ id, name }) => ({
          id,
          name,
        }))
      : [],
    models: projectClaudeModelOptions(models),
    ...(model
      ? {
          defaults: {
            model: model.value,
            effort: effort && model.supportedEffortLevels?.includes(effort) ? effort : null,
          },
        }
      : {}),
    permissionModes: supportsSettings
      ? CLAUDE_CREATION_PERMISSION_MODES.map((id) => ({ id, name: id }))
      : [],
    cliVersion,
    permissionMode: "cli-configured",
  };
}
