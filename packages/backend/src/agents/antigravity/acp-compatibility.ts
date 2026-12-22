import { acpObject } from "../../acp-json";
import {
  acpPromptAttachmentSupport,
  type AcpPromptAttachmentSupport,
} from "../../acp-prompt-attachments";
import { versionAtLeast } from "../../native-version";

export interface AcpHandshakeCapabilities {
  loadSession: boolean;
  listSessions: boolean;
  deleteSession: boolean;
  closeSession: boolean;
  resumeSession: boolean;
  promptAttachments: AcpPromptAttachmentSupport | undefined;
}
export function readAcpHandshake(value: unknown): AcpHandshakeCapabilities {
  const result = acpObject(value);
  if (result.protocolVersion !== 1n)
    throw new Error("Unsupported ACP protocol version (requires ACP v1)");
  const caps = acpObject(result.agentCapabilities),
    sessions = caps.sessionCapabilities;
  const object = (value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  return {
    loadSession: caps.loadSession === true,
    listSessions: object(sessions) && object((sessions as Record<string, unknown>).list),
    deleteSession: object(sessions) && object((sessions as Record<string, unknown>).delete),
    closeSession: object(sessions) && object((sessions as Record<string, unknown>).close),
    resumeSession: object(sessions) && object((sessions as Record<string, unknown>).resume),
    promptAttachments: acpPromptAttachmentSupport(value),
  };
}
/** The newest Antigravity CLI (`agy acp`) whose control AgentKib verified end to end. */
export const ANTIGRAVITY_CLI_CONTROL_VERSION = "1.5.14";

/**
 * Control is offered only to verified servers: the standalone ACP server (`antigravity-acp`,
 * `agy_acp_server_X.Y.Z` from 1.1.1), or the CLI's own `agy acp` (`Antigravity ACP Server`,
 * `X.Y.Z` from 1.5.14, which shares its sessions with the Antigravity App).
 */
export function verifyAcpControlIdentity(value: unknown): string {
  const agent = acpObject(acpObject(value).agentInfo);
  const raw = typeof agent.version === "string" ? agent.version : "";
  const cli = /^(\d+\.\d+\.\d+)$/.exec(raw)?.[1];
  if (
    agent.name === "Antigravity ACP Server" &&
    cli &&
    versionAtLeast(cli, ANTIGRAVITY_CLI_CONTROL_VERSION)
  )
    return cli;
  throw new Error("Unverified Antigravity ACP server identity or version");
}
