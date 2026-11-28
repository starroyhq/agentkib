import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { markPossiblyOverwritten } from "./agents/claude/claude-global-writes";
import type { McpManager } from "./mcp";
import type { McpConnectionBatch } from "./mcp-connection-batch";
import type { McpManagement } from "./mcp-management";
import { scanNativeMcp } from "./mcp-native-scan";
import { optionalString, parameters } from "./rpc";
import { readMethod } from "./runtime-methods";
import type { McpReadWork } from "./mcp-read-work";

const projectRequest = z.object({ project: optionalString });
const serverRequest = z.object({ serverId: z.string(), project: optionalString });
const policyRequest = z.object({ project: z.string().optional() }).strict();

interface McpReadOwners {
  manager(): McpManager;
  management(): McpManagement;
  connections(): McpConnectionBatch;
  environment(): NodeJS.ProcessEnv;
}

type McpReadHub = ReturnType<McpConnectionBatch["hubStatus"]>;

export function mcpReadHandlers({ manager, management, connections, environment }: McpReadOwners) {
  const rpc = RUNTIME_METHODS;
  return {
    [rpc.mcpManagementState]: (params: Record<string, unknown>) => management().state(params),
    [rpc.getMcpPolicy]: (params: Record<string, unknown>) => {
      const request = parameters(policyRequest, params);
      return manager().getPolicy(request.project);
    },
    [rpc.listMcpServers]: (params: Record<string, unknown>) => {
      const request = parameters(projectRequest, params);
      return manager().list(request.project ?? undefined);
    },
    [rpc.getMcpServer]: (params: Record<string, unknown>) => {
      const request = parameters(serverRequest, params);
      return manager().get(request.serverId, request.project ?? undefined);
    },
    [rpc.listMcpInstallations]: () => manager().installations(),
    [rpc.scanNativeMcp]: (params: Record<string, unknown>) => {
      const request = parameters(projectRequest, params);
      return markPossiblyOverwritten(
        scanNativeMcp({ project: request.project ?? undefined }, management().store, environment()),
        management().dataDir,
      );
    },
    [rpc.checkMcpConnections]: (params: Record<string, unknown>) => connections().check(params),
  };
}

export type McpReadMethod = keyof ReturnType<typeof mcpReadHandlers>;

export function mcpReadMethods({
  worker,
  hub,
  ...owners
}: McpReadOwners & { worker(): McpReadWork | undefined; hub(): McpReadHub }) {
  const scanEnvironment = () => ({ ...process.env, ...owners.environment() });
  const handlers = mcpReadHandlers({ ...owners, environment: scanEnvironment });
  return Object.fromEntries(
    (Object.keys(handlers) as McpReadMethod[]).map((method) => [
      method,
      readMethod(async (params) => {
        const work = worker();
        if (!work) return handlers[method](params);
        const environment =
          method === RUNTIME_METHODS.scanNativeMcp
            ? scanEnvironment()
            : owners.manager().environment;
        return work.read(
          { method, params, environment, dataDir: owners.management().dataDir },
          hub,
        );
      }),
    ]),
  );
}
