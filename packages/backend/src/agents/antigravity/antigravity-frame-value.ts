import path from "node:path";
import type { AcpPermission } from "../acp/permission-request";

type JsonRecord = Record<string, unknown>;

export function textUpdate(update: JsonRecord): string | null {
  if (
    update.sessionUpdate !== "agent_message_chunk" ||
    !isRecord(update.content) ||
    update.content.type !== "text" ||
    typeof update.content.text !== "string"
  )
    return null;
  return update.content.text;
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type AcpId = bigint | string;

export function acpIdText(value: AcpId): string {
  return typeof value === "bigint" ? value.toString() : value;
}

export function id(value: unknown): AcpId {
  if (typeof value === "string") return value;
  if (typeof value === "bigint" && value >= -9223372036854775808n && value <= 9223372036854775807n)
    return value;
  throw new Error("ACP protocol error: invalid RPC id");
}
export function sessionId(value: string): void {
  if (!value || Buffer.byteLength(value) > 4096) throw new Error("Invalid ACP session id");
}
export function absolute(value: string): string {
  if (!path.isAbsolute(value)) throw new Error("ACP cwd must be absolute");
  return value;
}

/** An MCP server the client offers to one ACP session, for example a host's own tools. */
export interface AcpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

export type AcpEvent =
  | {
      type: "response";
      id: AcpId;
      method: string;
      sessionId?: string;
      generation?: number;
      result?: unknown;
      error?: { code: bigint; message: string; data?: unknown };
    }
  | {
      type: "request-unknown";
      id: AcpId;
      sessionId: string | null;
      method: string;
      generation: number;
      reason: "timeout" | "closed" | "connection";
    }
  | {
      type: "session-update";
      sessionId: string;
      generation?: number;
      inputPosition?: number;
      update: Record<string, unknown>;
    }
  | { type: "permission"; id: AcpId; generation?: number; request: AcpPermission }
  | { type: "permission-cancelled"; id: AcpId; sessionId: string }
  | { type: "unsupported-request"; id: AcpId; method: string }
  | { type: "notification"; method: string; params: unknown };

export const PROMPT_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
