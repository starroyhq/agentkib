import path from "node:path";
import type { Commands } from "./commands";
import { McpManager } from "./mcp";
import { McpConnectionBatch } from "./mcp-connection-batch";
import { McpManagement } from "./mcp-management";
import { RpcFault } from "./rpc";
import { mcpReadHandlers, type McpReadMethod } from "./runtime-mcp-methods";
import { BackendStore } from "./store";

export interface McpCatalogReadInput {
  method: McpReadMethod;
  params: Record<string, unknown>;
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  hub?: { running: boolean; port: number };
}

export function executeMcpCatalogRead(input: McpCatalogReadInput, commands: Commands) {
  const { dataDir, environment, hub } = input;
  const store = new BackendStore(path.join(dataDir, "agentkib.db"), { readOnly: true });
  const manager = new McpManager(store.sql, environment, dataDir, commands);
  try {
    const handlers = mcpReadHandlers({
      manager: () => manager,
      management: () => new McpManagement(store, environment, dataDir, manager),
      connections: () =>
        new McpConnectionBatch(store, dataDir, environment, () => {
          if (!hub) throw new Error("MCP Hub status is unavailable");
          return hub;
        }),
      environment: () => environment,
    });
    return { value: handlers[input.method](input.params) };
  } catch (error) {
    if (error instanceof RpcFault)
      return { fault: { code: error.code, message: error.message, data: error.data } };
    throw error;
  } finally {
    manager.close();
    store.close();
  }
}
