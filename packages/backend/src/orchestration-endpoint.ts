import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { workerToolTransportFailure } from "./orchestration-tool-results";
import { createLeadCallerWait, type LeadCallerWait } from "./orchestration/caller-wait";
import { deliverWorkerRead } from "./orchestration/worker-read-delivery";
import { LeadMcpDelivery } from "./orchestration/lead-mcp-delivery";

export type EndpointTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};
export type EndpointResult = { text: string; isError?: boolean };

/** The MCP server identity and exact tool names registered for this lead. */
export type LeadToolRegistration = {
  readonly url: string;
  readonly serverName: string;
  readonly toolNames: readonly string[];
  validateToolInput?(name: string, input: Record<string, unknown>): boolean;
};

export type LeadEndpoint = LeadToolRegistration & {
  /** `--mcp-config` content naming only this endpoint. */
  mcpConfig: Record<string, unknown>;
  close(): Promise<void>;
};

const MAX_BODY = 256 * 1024;
const MAX_CONNECTIONS = 4;
type Connection = {
  server: Server;
  transport: StreamableHTTPServerTransport;
  /** When it last made a request, by a counter of requests to this endpoint. */
  lastUsed: number;
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function workerSendOutcomeNote(name: string, result: EndpointResult): string | undefined {
  if (name !== "worker_send" || !result.isError) return;
  try {
    const ack: unknown = JSON.parse(result.text);
    if (!isObject(ack)) return;
    if (
      ack.controlOutcome === "not-dispatched" &&
      (ack.reason === "control-outcome-unconfirmed" ||
        ack.reasonDetail === "control-outcome-unconfirmed")
    )
      return "This request was not sent. The session still has a control operation to verify.";
    if (ack.controlOutcome === "unknown")
      return typeof ack.requestId === "string"
        ? "This request might have been sent. Use worker_read with the original requestId before sending again."
        : "This request might have been sent. Do not send again while it is unconfirmed.";
  } catch {
    // Only the structured result can establish a dispatch outcome.
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * A private MCP endpoint for one lead session: loopback only, at a random capability path that
 * exists only in this process and in that session's private configuration, as the goal reporter's
 * (`claude-goal-report.ts`). The tools act for the session the endpoint was opened for; a call
 * cannot name another session or device.
 */
export async function openLeadEndpoint(options: {
  serverName: string;
  instructions: string;
  tools: readonly EndpointTool[];
  call: (
    name: string,
    input: Record<string, unknown>,
    callerWait: LeadCallerWait,
  ) => Promise<EndpointResult>;
}): Promise<LeadEndpoint> {
  const [
    { Server: McpServer },
    { StreamableHTTPServerTransport: McpTransport },
    { CallToolRequestSchema, ListToolsRequestSchema },
    { AjvJsonSchemaValidator },
  ] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/types.js"),
    import("@modelcontextprotocol/sdk/validation/ajv"),
  ]);
  const schemas = new Map(options.tools.map(({ name, inputSchema }) => [name, inputSchema]));
  const validators = new Map<string, JsonSchemaValidator<unknown>>();
  let validator: InstanceType<typeof AjvJsonSchemaValidator> | undefined;
  const endpointPath = `/lead/${randomBytes(32).toString("hex")}`;
  const sessions = new Map<string, Connection>();
  const connections = new Set<Connection>();
  const delivery = new LeadMcpDelivery();
  let closed = false;
  let host = "";
  let requests = 0;
  // The endpoint outlives the lead's CLI processes, and the host ends those with SIGKILL, so a
  // CLI never ends its session. Only the lead's own CLI knows the path and one runs at a time:
  // when the endpoint is full, the session that went longest without a request is a dead
  // process's, and it gives way (a live client that still used it would get 404 and start over).
  const evictLeastRecent = async () => {
    let oldest: Connection | undefined;
    for (const connection of connections)
      if (!oldest || connection.lastUsed < oldest.lastUsed) oldest = connection;
    if (!oldest) return;
    connections.delete(oldest);
    await oldest.transport.close().catch(() => undefined);
  };

  const http = createServer((request, response) => {
    void (async () => {
      if (
        closed ||
        request.url !== endpointPath ||
        request.headers.host !== host ||
        request.headers.origin !== undefined ||
        request.socket.remoteAddress !== "127.0.0.1"
      ) {
        response.writeHead(404).end();
        return;
      }
      const sessionId = request.headers["mcp-session-id"];
      if (sessionId !== undefined) {
        const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
        if (!session) {
          response.writeHead(404).end();
          return;
        }
        session.lastUsed = ++requests;
        const body = request.method === "POST" ? await readBody(request) : undefined;
        await delivery.serve(body, response, () =>
          session.transport.handleRequest(request, response, body),
        );
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(400).end();
        return;
      }
      const body = await readBody(request);
      if (closed || !isObject(body) || body.method !== "initialize") {
        response.writeHead(400).end();
        return;
      }
      while (connections.size >= MAX_CONNECTIONS) await evictLeastRecent();
      if (closed) {
        response.writeHead(400).end();
        return;
      }
      const server = new McpServer(
        { name: options.serverName, version: "1.0.0" },
        { capabilities: { tools: {} }, instructions: options.instructions },
      );
      let createdId: string | undefined;
      const transport = new McpTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [host],
        allowedOrigins: [],
        onsessioninitialized: (id) => {
          createdId = id;
          sessions.set(id, connection);
        },
      });
      delivery.observe(transport);
      const connection: Connection = { server, transport, lastUsed: ++requests };
      connections.add(connection);
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: options.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: {
            readOnlyHint: tool.readOnly,
            destructiveHint: false,
            idempotentHint: tool.readOnly,
            openWorldHint: false,
          },
        })),
      }));
      server.setRequestHandler(CallToolRequestSchema, async (message, { signal, requestId }) => {
        const { name, arguments: args } = message.params;
        const input = isObject(args) ? args : {};
        const started = performance.now();
        const callerWait = createLeadCallerWait(() => signal.aborted);
        let result: EndpointResult;
        try {
          result = closed
            ? workerToolTransportFailure(name, input, started, "not-dispatched")
            : await options.call(name, input, callerWait);
        } catch {
          result = workerToolTransportFailure(name, input, started, "unknown");
        } finally {
          callerWait.settle();
        }
        result = deliverWorkerRead(result);
        const note = workerSendOutcomeNote(name, result);
        delivery.reply(result, requestId, signal);
        return {
          ...(result.isError ? { isError: true } : {}),
          content: [
            { type: "text", text: result.text },
            ...(note ? [{ type: "text", text: note }] : []),
          ],
        };
      });
      transport.onclose = () => {
        if (createdId) sessions.delete(createdId);
        connections.delete(connection);
        void server.close();
      };
      try {
        await server.connect(transport);
        if (closed) throw new Error("lead endpoint closed");
        await transport.handleRequest(request, response, body);
      } catch (error) {
        await server.close();
        connections.delete(connection);
        throw error;
      }
    })().catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  http.requestTimeout = 30_000;
  http.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address();
  if (!address || typeof address === "string") {
    http.close();
    throw new Error("lead endpoint listener unavailable");
  }
  host = `127.0.0.1:${address.port}`;
  const url = `http://${host}${endpointPath}`;
  let closing: Promise<void> | undefined;
  return {
    url,
    serverName: options.serverName,
    toolNames: Object.freeze([...schemas.keys()]),
    validateToolInput(name, input) {
      const schema = schemas.get(name);
      if (!schema || closed) return false;
      try {
        let check = validators.get(name);
        if (!check) {
          validator ??= new AjvJsonSchemaValidator();
          check = validator.getValidator(schema as JsonSchemaType);
          validators.set(name, check);
        }
        return check(input).valid;
      } catch {
        return false;
      }
    },
    mcpConfig: { mcpServers: { [options.serverName]: { type: "http", url } } },
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        for (const session of connections) {
          await session.transport.close().catch(() => undefined);
          await session.server.close().catch(() => undefined);
        }
        connections.clear();
        sessions.clear();
        await new Promise<void>((resolve) => {
          http.close(() => resolve());
          http.closeAllConnections();
        });
      })();
      return closing;
    },
  };
}

/** Merges `--mcp-config` documents; later servers of the same name win. */
export function mergeMcpConfigs(
  ...configs: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> | undefined {
  const servers: Record<string, unknown> = {};
  for (const config of configs) {
    const entries = config?.mcpServers;
    if (entries && typeof entries === "object" && !Array.isArray(entries))
      Object.assign(servers, entries);
  }
  return Object.keys(servers).length ? { mcpServers: servers } : undefined;
}
