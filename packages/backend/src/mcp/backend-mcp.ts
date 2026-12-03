import { McpManager } from "../mcp";
import type { McpNetworkSettings } from "../mcp-hub";
import { mcpConnectionInfo, planMcpConnection, verifyMcpConnection } from "../mcp-connection";
import { planNativeMcpMigration } from "../mcp-migration-plan";
import { z } from "zod";
import { parameters } from "../rpc";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { writePreference, readPreferences } from "../preferences";
import type { BackendRoutingDependencies } from "../sessions/backend-routing-dependencies";

export class BackendMcp {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  async mcpRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const manager = this.deps.mcp!;
    switch (method) {
      case RUNTIME_METHODS.previewMcpMigration:
        return this.deps.mcpManagement!.previewMigration(params, this.deps.mcpHub!.status());
      case RUNTIME_METHODS.applyMcpMigration:
        return this.deps.mcpManagement!.applyMigration(params, this.deps.mcpHub!.status());
      case RUNTIME_METHODS.saveMcpConfiguration:
        return this.deps.mcpManagement!.save(params);
      case RUNTIME_METHODS.removeMcpConfiguration:
        return this.deps.mcpManagement!.remove(params);
      case RUNTIME_METHODS.previewMcpImport:
        return this.deps.mcpManagement!.previewImport(params);
      case RUNTIME_METHODS.applyMcpImport:
        return this.deps.mcpManagement!.applyImport(params);
      case RUNTIME_METHODS.planMcpConnections:
        return this.deps.mcpConnections!.plan(params);
      case RUNTIME_METHODS.applyMcpConnections:
        return this.deps.mcpConnections!.apply(params);
      case RUNTIME_METHODS.saveMcpPolicy: {
        const request = parameters(
          z
            .object({
              project: z.string().optional(),
              revision: z.string(),
              rules: z.array(z.unknown()),
            })
            .strict(),
          params,
        );
        return manager.savePolicy(
          { revision: request.revision, rules: request.rules },
          request.project,
        );
      }
      case RUNTIME_METHODS.mcpHubStatus:
        return this.deps.mcpHub!.status();
      case RUNTIME_METHODS.updateMcpNetwork: {
        const request = parameters(z.object({ settings: z.unknown() }), params);
        const settings = parameters(
          z.object({
            port: z.number().int().min(1).max(65535),
            lan_enabled: z.boolean(),
            lan_risk_accepted: z.boolean(),
          }),
          request.settings,
        );
        const previous = this.deps.mcpHub!.status();
        const previousSettings: McpNetworkSettings = {
          port: previous.port,
          lan_enabled: previous.lan_enabled,
          lan_risk_accepted:
            z
              .object({ lan_risk_accepted: z.boolean() })
              .safeParse(readPreferences(this.deps.dataDir!).mcp_network).data?.lan_risk_accepted ??
            false,
        };
        const status = await this.deps.mcpHub!.update(settings);
        try {
          writePreference(this.deps.dataDir!, "mcp_network", settings);
          manager.setNetwork(settings);
          return status;
        } catch (error) {
          await this.deps.mcpHub!.update(previousSettings).catch(() => undefined);
          manager.setNetwork(previousSettings);
          throw error;
        }
      }
      case RUNTIME_METHODS.startMcpOAuth: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return this.deps.mcpOAuth!.start(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.mcpConnectionInfo:
        return mcpConnectionInfo(params, this.deps.store!, this.deps.mcpHub!.status(), {
          ...process.env,
          ...this.deps.environment,
        });
      case RUNTIME_METHODS.planMcpConnection:
        return planMcpConnection(params, this.deps.store!, this.deps.mcpHub!.status(), {
          ...process.env,
          ...this.deps.environment,
        });
      case RUNTIME_METHODS.verifyMcpConnection:
        return verifyMcpConnection(params, this.deps.store!, () => this.deps.mcpHub!.status(), {
          ...process.env,
          ...this.deps.environment,
        });
      case RUNTIME_METHODS.saveMcpServer: {
        const request = parameters(
          z.object({ server: z.unknown(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.save(
          request.server as Parameters<McpManager["save"]>[0],
          request.project ?? undefined,
        );
      }
      case RUNTIME_METHODS.saveMcpLocalValues: {
        const request = parameters(
          z.object({
            serverId: z.string(),
            env: z.record(z.string(), z.string()),
            headers: z.record(z.string(), z.string()),
            project: z.string().nullable().optional(),
          }),
          params,
        );
        return manager.saveLocal(
          request.serverId,
          request.env,
          request.headers,
          request.project ?? undefined,
        );
      }
      case RUNTIME_METHODS.removeMcpServer: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.remove(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.probeMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.probe(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.listMcpRuntimes:
        return manager.runtimes();
      case RUNTIME_METHODS.restartMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string(), project: z.string().nullable().optional() }),
          params,
        );
        return manager.restart(request.serverId, request.project ?? undefined);
      }
      case RUNTIME_METHODS.stopMcpRuntime: {
        const request = parameters(
          z.object({ serverId: z.string().nullable().optional() }),
          params,
        );
        return manager.stop(request.serverId ?? undefined);
      }
      case RUNTIME_METHODS.planMcpMigration:
        return planNativeMcpMigration(params, this.deps.store!, manager, {
          ...process.env,
          ...this.deps.environment,
        });
      case RUNTIME_METHODS.searchMcpRegistry:
      case RUNTIME_METHODS.refreshMcpRegistry: {
        const request = parameters(z.object({ query: z.string() }), params);
        return manager.searchRegistry(request.query, method === RUNTIME_METHODS.refreshMcpRegistry);
      }
      case RUNTIME_METHODS.installMcp: {
        const request = parameters(
          z.object({
            entry: z.unknown(),
            project: z.string().nullable().optional(),
            confirmed: z.boolean(),
          }),
          params,
        );
        return manager.install(
          request.entry as import("../mcp").RegistryEntry,
          request.project ?? undefined,
          request.confirmed,
        );
      }
      case RUNTIME_METHODS.updateMcp: {
        const request = parameters(
          z.object({
            installationId: z.string(),
            entry: z.unknown(),
            project: z.string().nullable().optional(),
            confirmed: z.boolean(),
          }),
          params,
        );
        return manager.update(
          request.installationId,
          request.entry as import("../mcp").RegistryEntry,
          request.project ?? undefined,
          request.confirmed,
        );
      }
      case RUNTIME_METHODS.uninstallMcp: {
        const request = parameters(
          z.object({ installationId: z.string(), confirmed: z.boolean() }),
          params,
        );
        return manager.uninstall(request.installationId, request.confirmed);
      }
      default:
        return undefined;
    }
  }
}
