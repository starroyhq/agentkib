import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { markPossiblyOverwritten } from "./agents/claude/claude-global-writes";
import type { McpManager } from "./mcp";
import type { McpConnectionBatch } from "./mcp-connection-batch";
import type { McpManagement } from "./mcp-management";
import { scanNativeMcp } from "./mcp-native-scan";
import { optionalString, parameters } from "./rpc";
import { readMethod } from "./runtime-methods";
import type { BackendStore } from "./store";

const projectRequest = z.object({ project: optionalString });
const serverRequest = z.object({ serverId: z.string(), project: optionalString });
const policyRequest = z.object({ project: z.string().optional() }).strict();

export function mcpReadMethods({
  manager,
  management,
  connections,
  store,
  dataDir,
  environment,
}: {
  manager(): McpManager;
  management(): McpManagement;
  connections(): McpConnectionBatch;
  store(): BackendStore;
  dataDir(): string;
  environment(): NodeJS.ProcessEnv;
}) {
  const rpc = RUNTIME_METHODS;
  return {
    [rpc.mcpManagementState]: readMethod(async (params) => management().state(params)),
    [rpc.getMcpPolicy]: readMethod(async (params) => {
      const request = parameters(policyRequest, params);
      return manager().getPolicy(request.project);
    }),
    [rpc.listMcpServers]: readMethod(async (params) => {
      const request = parameters(projectRequest, params);
      return manager().list(request.project ?? undefined);
    }),
    [rpc.getMcpServer]: readMethod(async (params) => {
      const request = parameters(serverRequest, params);
      return manager().get(request.serverId, request.project ?? undefined);
    }),
    [rpc.listMcpInstallations]: readMethod(async () => manager().installations()),
    [rpc.scanNativeMcp]: readMethod(async (params) => {
      const request = parameters(projectRequest, params);
      return markPossiblyOverwritten(
        scanNativeMcp({ project: request.project ?? undefined }, store(), {
          ...process.env,
          ...environment(),
        }),
        dataDir(),
      );
    }),
    [rpc.checkMcpConnections]: readMethod(async (params) => connections().check(params)),
  };
}
