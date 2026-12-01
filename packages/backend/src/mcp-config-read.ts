import path from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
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

function readMcpText(file: string): string | null {
  let metadata;
  try {
    metadata = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Unable to inspect MCP config ${file}`);
  }
  if (!metadata.isFile() || isReparseOrSymlink(file, metadata))
    throw new Error(`MCP config must be a regular file: ${file}`);
  if (metadata.size > 1024 * 1024)
    throw new Error(`MCP config exceeds the 1 MiB read limit: ${file}`);
  try {
    return readText(file, 1024 * 1024, false);
  } catch {
    throw new Error(`Invalid MCP JSON config ${file}`);
  }
}

export function readMcpDocument(file: string): McpServer[] {
  const text = readMcpText(file);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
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

export type McpSnapshot = { file: string; before: string | null };
type McpConfigRow = { id?: string; index: number; server?: McpServer; localValuesOnly: boolean };
export type McpManagementDocument = McpSnapshot & {
  servers: McpServer[];
  indexes: Map<string, number>;
  rawIds: Map<string, McpConfigRow[]>;
  invalid: McpConfigRow[];
  blockedIds: Set<string>;
  preserveRaw: boolean;
};

function managementRows(before: string | null): unknown[] {
  if (before === null) return [];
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
  return result.data.servers;
}

function classifiedMcpRows(
  rows: readonly McpConfigRow[],
  local: boolean,
  rejectedPublicIds: Set<string>,
) {
  const servers: McpServer[] = [];
  const indexes = new Map<string, number>();
  const invalid: McpConfigRow[] = [];
  const blockedIds = new Set<string>();
  const counts = new Map<string, number>();
  for (const { server } of rows)
    if (server) counts.set(server.id, (counts.get(server.id) ?? 0) + 1);
  for (const row of rows) {
    const { id, index, server } = row;
    if (!server || (counts.get(server.id) ?? 0) > 1) {
      invalid.push(row);
      if (id !== undefined) {
        if (!local) rejectedPublicIds.add(id);
        blockedIds.add(id);
      }
      continue;
    }
    // Keep private values from a rejected definition away from a surviving same-ID server.
    if (server.local_values_only && rejectedPublicIds.has(server.id)) continue;
    servers.push(server);
    indexes.set(server.id, index);
  }
  for (const { id, local_values_only } of servers) if (!local_values_only) blockedIds.delete(id);
  return { servers, indexes, invalid, blockedIds };
}

/** Check entries individually, while keeping whole-document and transport validation strict. */
export function readMcpManagementDocuments(snapshots: readonly McpSnapshot[]) {
  const documents: McpManagementDocument[] = [];
  let rejectedPublicIds = new Set<string>();
  for (const snapshot of snapshots) {
    const local = path.basename(snapshot.file) === "mcp.local.json";
    if (!local) rejectedPublicIds = new Set();
    const rawIds: McpManagementDocument["rawIds"] = new Map();
    const rows = managementRows(snapshot.before).map((row, index): McpConfigRow => {
      const id = rawMcpId(row);
      const result = serverSchema.safeParse(row);
      const server =
        result.success && !serverValidationError(result.data, local, false)
          ? result.data
          : undefined;
      const localValuesOnly =
        !!row &&
        typeof row === "object" &&
        "local_values_only" in row &&
        row.local_values_only === true;
      const candidate = { id, index, server, localValuesOnly };
      if (id !== undefined) {
        const matches = rawIds.get(id);
        if (matches) matches.push(candidate);
        else rawIds.set(id, [candidate]);
      }
      return candidate;
    });
    const classified = classifiedMcpRows(rows, local, rejectedPublicIds);
    documents.push({
      ...snapshot,
      ...classified,
      rawIds,
      preserveRaw: classified.servers.length !== rows.length,
    });
  }

  return {
    documents,
    servers: mergeMcpDocuments(
      documents.map(({ servers }) => servers),
      documents.map(({ blockedIds }) => blockedIds),
    ),
    own: new Set(
      documents
        .slice(-2)
        .flatMap(({ servers }) =>
          servers.filter((entry) => !entry.local_values_only).map((entry) => entry.id),
        ),
    ),
  };
}

function mcpConfigFiles(project: string | null, environment: NodeJS.ProcessEnv): string[] {
  const global = path.join(userHome(environment), ".agentkib");
  const roots = project === null ? [global] : [global, path.join(project, ".agentkib")];
  return roots.flatMap((root) =>
    ["mcp.json", "mcp.local.json"].map((name) => path.join(root, name)),
  );
}

export function readAvailableMcp(project: string | null, environment: NodeJS.ProcessEnv) {
  return readMcpManagementDocuments(
    mcpConfigFiles(project, environment).map((file) => ({ file, before: readMcpText(file) })),
  );
}

export function availableMcp(project: string | null, environment: NodeJS.ProcessEnv): McpServer[] {
  return readAvailableMcp(project, environment).servers;
}

export function effectiveMcp(project: string | null, environment: NodeJS.ProcessEnv): McpServer[] {
  return mergeMcpDocuments(mcpConfigFiles(project, environment).map(readMcpDocument));
}

function mergeMcpServer(base: McpServer | undefined, overlay: McpServer): McpServer | undefined {
  if (overlay.local_values_only) {
    if (!base) return;
    const env = { ...base.env, ...overlay.env },
      headers = { ...base.headers, ...overlay.headers };
    for (const key of overlay.deleted_env ?? []) delete env[key];
    for (const key of overlay.deleted_headers ?? []) delete headers[key];
    return {
      ...base,
      env,
      headers,
      oauth_credentials: overlay.clear_oauth
        ? undefined
        : (overlay.oauth_credentials ?? base.oauth_credentials),
    };
  }
  if (!base) return overlay;
  return {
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
  };
}

/** Shared by reads and write preflight so inherited private values have identical semantics. */
export function mergeMcpDocuments(
  documents: readonly (readonly McpServer[])[],
  blockedIds?: readonly ReadonlySet<string>[],
): McpServer[] {
  const servers = new Map<string, McpServer>();
  for (const [index, document] of documents.entries()) {
    for (const id of blockedIds?.[index] ?? []) servers.delete(id);
    for (const overlay of document) {
      const server = mergeMcpServer(servers.get(overlay.id), overlay);
      if (server) servers.set(server.id, server);
    }
  }
  return [...servers.entries()].sort(([a], [b]) => compareUtf8(a, b)).map(([, server]) => server);
}

type RemovedMcpRow = { document: McpManagementDocument; index: number };

function mcpBinding(
  documents: readonly McpManagementDocument[],
  id: string,
  removed: readonly RemovedMcpRow[] = [],
) {
  let rejectedPublicIds = new Set<string>();
  let current: McpServer | undefined;
  let owner: string | undefined;
  let privateSources = new Map<string, string | undefined>();
  // Re-evaluate only this ID, using the same validation and merging as a real read.
  for (const document of documents) {
    const local = path.basename(document.file) === "mcp.local.json";
    if (!local) rejectedPublicIds = new Set();
    const omitted = removed.find((row) => row.document === document)?.index;
    const rows = (document.rawIds.get(id) ?? []).filter(({ index }) => index !== omitted);
    const { servers, blockedIds } = classifiedMcpRows(rows, local, rejectedPublicIds);
    if (blockedIds.has(id)) {
      current = undefined;
      owner = undefined;
      privateSources.clear();
    }
    for (const overlay of servers) {
      const server = mergeMcpServer(current, overlay);
      if (!server) continue;
      if (!overlay.local_values_only) owner = document.file;
      const sources = new Map<string, string | undefined>();
      for (const field of ["env", "headers"] as const) {
        for (const key of Object.keys(server[field])) {
          const name = field + ":" + key;
          sources.set(
            name,
            Object.hasOwn(overlay[field], key) ? document.file : privateSources.get(name),
          );
        }
      }
      if (server.oauth_credentials != null)
        sources.set(
          "oauth",
          overlay.oauth_credentials != null ? document.file : privateSources.get("oauth"),
        );
      current = server;
      privateSources = sources;
    }
  }
  if (!current) return null;
  const connection =
    current.transport === "stdio"
      ? [current.transport, current.command, current.args, current.cwd ?? null]
      : [current.transport, current.url];
  return { owner, connection, privateSources };
}

export function mcpRepairKeepsPrivateBindings(
  documents: readonly McpManagementDocument[],
  id: string,
  removed: readonly RemovedMcpRow[],
): boolean {
  const before = mcpBinding(documents, id);
  const after = mcpBinding(documents, id, removed);
  if (!before?.privateSources.size && !after?.privateSources.size) return true;
  if (!after?.owner || [...after.privateSources.values()].some((source) => !source)) return false;
  // A workspace can uncover the unchanged global binding with its own private values.
  const proven = before ?? (documents.length > 2 ? mcpBinding(documents.slice(0, 2), id) : null);
  return isDeepStrictEqual(proven, after);
}
export function visibleMcpNames(
  project: string,
  agent: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  return availableMcp(project, environment)
    .filter(
      (server) =>
        server.enabled &&
        (!server.targets.length || server.targets.includes(agent as z.infer<typeof agentSchema>)),
    )
    .map((server) => server.name);
}
