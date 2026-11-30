import path from "node:path";
import { homedir } from "node:os";
import { lstatSync } from "node:fs";
import { isReparseOrSymlink } from "./native-files";
import { z } from "zod";
import { agentSchema, unsigned } from "./rpc";
import { readText } from "./files";
import { compareUtf8 } from "./workspaces";
export function userHome(environment: NodeJS.ProcessEnv): string {
  return environment.HOME ?? environment.USERPROFILE ?? homedir();
}
const common = {
  id: z.string(),
  name: z.string(),
  enabled: z.boolean().default(true),
  env: z.record(z.string(), z.string()).default({}),
  headers: z.record(z.string(), z.string()).default({}),
  oauth_credentials: z.unknown().optional(),
  targets: z.array(agentSchema).default([]),
  allow_tools: z.array(z.string()).default([]),
  lan_allow_tools: z.array(z.string()).default([]),
  supports_parallel_tool_calls: z.boolean().default(false),
  required_env: z.array(z.string()).optional(),
  required_headers: z.array(z.string()).optional(),
  native_source: z
    .object({ candidate_id: z.string(), fingerprint: z.string(), agent: agentSchema })
    .optional(),
  local_values_only: z.literal(true).optional(),
  deleted_env: z.array(z.string()).optional(),
  deleted_headers: z.array(z.string()).optional(),
  clear_oauth: z.literal(true).optional(),
  package: z
    .object({
      kind: z.enum(["npm", "pypi", "remote", "local"]),
      identifier: z.string(),
      version: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
};
export const serverSchema = z.discriminatedUnion("transport", [
  z.object({
    ...common,
    transport: z.literal("stdio"),
    command: z.string(),
    args: z.array(z.string()).default([]),
    cwd: z.string().nullable().optional(),
  }),
  z.object({ ...common, transport: z.literal("streamable-http"), url: z.string() }),
  z.object({ ...common, transport: z.literal("sse"), url: z.string() }),
]);
export const mcpDocumentSchema = z.object({
  schema_version: unsigned.max(4294967295).default(1),
  servers: z.array(serverSchema).default([]),
});
const managementDocumentSchema = mcpDocumentSchema.extend({
  servers: z.array(z.unknown()).default([]),
});
export type McpServer = z.infer<typeof serverSchema>;

function serverValidationError(
  server: McpServer,
  local: boolean,
  duplicate: boolean,
): string | undefined {
  if (!server.id.trim() || !server.name.trim()) return "MCP server id and name cannot be empty";
  if (duplicate) return `Duplicate MCP server id: ${server.id}`;
  if (
    !local &&
    (Object.keys(server.env).length ||
      Object.keys(server.headers).length ||
      server.oauth_credentials != null)
  )
    return "env and headers must be stored in mcp.local.json";
  if (server.transport === "stdio" && !server.command.trim())
    return "MCP stdio command cannot be empty";
  if (
    server.transport !== "stdio" &&
    !server.url.startsWith("http://") &&
    !server.url.startsWith("https://")
  )
    return "MCP HTTP URL is invalid";
}

export function readMcpDocument(file: string): McpServer[] {
  let metadata;
  try {
    metadata = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Unable to inspect MCP config ${file}`);
  }
  if (!metadata.isFile() || isReparseOrSymlink(file, metadata))
    throw new Error(`MCP config must be a regular file: ${file}`);
  if (metadata.size > 1024 * 1024)
    throw new Error(`MCP config exceeds the 1 MiB read limit: ${file}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readText(file, 1024 * 1024, false));
  } catch {
    throw new Error(`Invalid MCP JSON config ${file}`);
  }
  const result = mcpDocumentSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Invalid MCP JSON config ${file}`);
  if (result.data.schema_version !== 1)
    throw new Error("Only MCP config schema_version 1 is supported");
  const ids = new Set<string>(),
    local = path.basename(file) === "mcp.local.json";
  for (const server of result.data.servers) {
    const validationError = serverValidationError(server, local, ids.has(server.id));
    if (validationError) throw new Error(validationError);
    ids.add(server.id);
  }
  return result.data.servers;
}

function rawMcpId(entry: unknown): string | undefined {
  if (entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string")
    return entry.id;
}

/** Management-only inventory. Runtime and write callers use strict document validation. */
export function readMcpManagementDocuments(
  snapshots: readonly { file: string; before: string | null }[],
): { servers: McpServer[]; own: Set<string>; invalid: number } {
  const documents: McpServer[][] = [];
  let invalid = 0;
  let rejectedPublicIds = new Set<string>();
  for (const { file, before } of snapshots) {
    const local = path.basename(file) === "mcp.local.json";
    if (!local) rejectedPublicIds = new Set();
    const accepted: McpServer[] = [];
    documents.push(accepted);
    if (before === null) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(before);
    } catch {
      throw new Error("Invalid MCP JSON config");
    }
    const result = managementDocumentSchema.safeParse(parsed);
    if (!result.success) throw new Error("Invalid MCP JSON config");
    if (result.data.schema_version !== 1)
      throw new Error("Only MCP config schema_version 1 is supported");

    const counts = new Map<string, number>();
    for (const row of result.data.servers) {
      const id = rawMcpId(row);
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const row of result.data.servers) {
      const id = rawMcpId(row);
      const server = serverSchema.safeParse(row);
      if (
        !server.success ||
        (server.data.local_values_only && rejectedPublicIds.has(server.data.id)) ||
        serverValidationError(server.data, local, (counts.get(server.data.id) ?? 0) > 1)
      ) {
        invalid++;
        // Keep a rejected public definition's private values away from an inherited server.
        if (!local && id !== undefined) rejectedPublicIds.add(id);
        continue;
      }
      accepted.push(server.data);
    }
  }
  return {
    servers: mergeMcpDocuments(documents),
    own: new Set(
      documents
        .slice(-2)
        .flatMap((document) =>
          document.filter((entry) => !entry.local_values_only).map((entry) => entry.id),
        ),
    ),
    invalid,
  };
}
export function effectiveMcp(project: string | null, environment: NodeJS.ProcessEnv): McpServer[] {
  const global = path.join(userHome(environment), ".agentkib"),
    roots = project === null ? [global] : [global, path.join(project, ".agentkib")];
  return mergeMcpDocuments(
    roots.flatMap((root) =>
      ["mcp.json", "mcp.local.json"].map((name) => readMcpDocument(path.join(root, name))),
    ),
  );
}

/** Shared by reads and write preflight so inherited private values have identical semantics. */
export function mergeMcpDocuments(documents: readonly (readonly McpServer[])[]): McpServer[] {
  const servers = new Map<string, McpServer>();
  for (const document of documents)
    for (const overlay of document) {
      const base = servers.get(overlay.id);
      if (overlay.local_values_only) {
        if (!base) continue;
        const env = { ...base.env, ...overlay.env },
          headers = { ...base.headers, ...overlay.headers };
        for (const key of overlay.deleted_env ?? []) delete env[key];
        for (const key of overlay.deleted_headers ?? []) delete headers[key];
        servers.set(overlay.id, {
          ...base,
          env,
          headers,
          oauth_credentials: overlay.clear_oauth
            ? undefined
            : (overlay.oauth_credentials ?? base.oauth_credentials),
        });
        continue;
      }
      if (!base) {
        servers.set(overlay.id, overlay);
        continue;
      }
      servers.set(overlay.id, {
        ...overlay,
        targets: overlay.targets.length ? overlay.targets : base.targets,
        allow_tools: overlay.allow_tools.length ? overlay.allow_tools : base.allow_tools,
        lan_allow_tools: overlay.lan_allow_tools.length
          ? overlay.lan_allow_tools
          : base.lan_allow_tools,
        package: overlay.package ?? base.package,
        env: { ...base.env, ...overlay.env },
        headers: { ...base.headers, ...overlay.headers },
        oauth_credentials: overlay.clear_oauth
          ? undefined
          : (overlay.oauth_credentials ?? base.oauth_credentials),
      });
    }
  return [...servers.entries()].sort(([a], [b]) => compareUtf8(a, b)).map(([, server]) => server);
}
export function visibleMcpNames(
  project: string,
  agent: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  return effectiveMcp(project, environment)
    .filter(
      (server) =>
        server.enabled &&
        (!server.targets.length || server.targets.includes(agent as z.infer<typeof agentSchema>)),
    )
    .map((server) => server.name);
}
