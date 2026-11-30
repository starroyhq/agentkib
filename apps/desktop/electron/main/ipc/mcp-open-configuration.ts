import { shell } from "electron";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { McpManagementState } from "@agentkib/runtime-protocol";
import { RUNTIME_METHODS } from "../../generated/runtime-protocol";
import type { RuntimeHost } from "../runtime-host";
import { mcpInvalidEntryTarget } from "./mcp-management-validation";
import type { IpcRegistrar } from "./registrar";

export function registerMcpOpenConfigurationIpc(
  handle: IpcRegistrar["handle"],
  runtime: () => Pick<RuntimeHost, "request">,
) {
  handle("agentkib:mcp:open-configuration", async (_event, value) => {
    const { project, revision, invalidKey } = mcpInvalidEntryTarget(value);
    const snapshot = await runtime().request<McpManagementState>(
      RUNTIME_METHODS.mcpManagementState,
      { project },
    );
    const entry = snapshot.invalidServers?.find(
      (item) => item.key === invalidKey && item.scope === (project ? "workspace" : "global"),
    );
    if (!entry || snapshot.revision !== revision) throw new Error("MCP configuration changed");

    // Resolve from the current backend snapshot and check the file again before handing it to the OS.
    const { configPath } = entry;
    if (
      !path.isAbsolute(configPath) ||
      path.basename(path.dirname(configPath)) !== ".agentkib" ||
      !["mcp.json", "mcp.local.json"].includes(path.basename(configPath)) ||
      !lstatSync(configPath).isFile() ||
      path.relative(configPath, realpathSync.native(configPath)) !== ""
    )
      throw new Error("MCP configuration unavailable");
    if (await shell.openPath(configPath)) throw new Error("MCP configuration unavailable");
  });
}
