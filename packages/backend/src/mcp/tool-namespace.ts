import { readAvailableMcp, type McpServer } from "../mcp-config-read";

export function publicToolNamespace(
  scope: string | null,
  environment: NodeJS.ProcessEnv,
  cachedCatalog: (server: McpServer) => readonly { name: string }[] | null,
) {
  const { servers, documents } = readAvailableMcp(scope, environment);
  const blockedIds = new Set(documents.flatMap(({ blockedIds }) => [...blockedIds]));
  const namespace = servers.map((server) => {
    blockedIds.delete(server.id);
    const catalog = cachedCatalog(server);
    return {
      serverId: server.id,
      prefix: `${server.id}__`,
      tools: catalog === null ? null : new Set(catalog.map((tool) => tool.name)),
    };
  });
  // Reserve broken definitions' prefixes so stale public tool names cannot change owners.
  for (const serverId of blockedIds)
    namespace.push({ serverId, prefix: `${serverId}__`, tools: null });
  return namespace;
}

export function resolvePublicTool(
  namespace: ReturnType<typeof publicToolNamespace>,
  publicName: string,
) {
  const candidates = namespace.flatMap(({ serverId, prefix, tools }) => {
    if (!publicName.startsWith(prefix) || publicName.length === prefix.length) return [];
    const toolName = publicName.slice(prefix.length);
    // Disabled, unreadable and unprobed services can also own this name.
    return tools === null || tools.has(toolName) ? [{ serverId, toolName }] : [];
  });
  if (candidates.length > 1)
    throw new Error("Ambiguous MCP tool name; rename the conflicting service before calling it");
  if (!candidates.length) throw new Error("Unknown MCP tool");
  return candidates[0]!;
}
