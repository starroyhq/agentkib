import { isAbsolute } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

export const HOSTED_ORIGIN = "https://remote.agentkib.com";

export interface WebConfig {
  enabled: boolean;
  port: number;
  externalOrigin: string;
  experimentalEnabled: boolean;
  lanAddress?: string;
  allowPlaintext?: boolean;
  allowedWorkspaceIds?: string[];
  extraRoots?: { id: string; name: string; path: string }[];
  previewBytesPerSecond?: number;
  relay?: { enabled: boolean; brokerUrl: string; frpcPath?: string };
}

export function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255))
    return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * relay broker 只能是 HTTPS origin（可带结尾的 "/"），返回规范化后的 origin。
 * 类型不对或无法解析时抛 invalid_relay_configuration，而不是把 URL 的 TypeError 原样抛给设置页。
 */
export function relayBrokerOrigin(value: unknown): string {
  let url: URL | undefined;
  try {
    if (typeof value === "string") url = new URL(value.trim());
  } catch {
    url = undefined;
  }
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("invalid_relay_configuration");
  return url.origin;
}

export function validateWebConfig(
  input: WebConfig,
  mode?: "lan",
  acceptanceSessionId?: string,
): WebConfig {
  if (
    !input ||
    typeof input.enabled !== "boolean" ||
    typeof input.experimentalEnabled !== "boolean" ||
    !Number.isInteger(input.port) ||
    input.port < 1024 ||
    input.port > 65535 ||
    typeof input.externalOrigin !== "string"
  )
    throw new Error("invalid_configuration");
  if (mode === "lan") {
    if (input.externalOrigin !== HOSTED_ORIGIN) throw new Error("invalid_external_origin");
    if (
      typeof input.lanAddress !== "string" ||
      (input.lanAddress !== "" && !isPrivateIPv4(input.lanAddress))
    )
      throw new Error(REMOTE_ERROR_CODES.invalidLanAddress);
    if (typeof input.allowPlaintext !== "boolean") throw new Error("invalid_configuration");
    if (input.enabled && (!input.allowPlaintext || !input.lanAddress))
      throw new Error("plaintext_confirmation_required");
    return {
      enabled: input.enabled,
      port: input.port,
      externalOrigin: HOSTED_ORIGIN,
      experimentalEnabled: input.experimentalEnabled,
      lanAddress: input.lanAddress,
      allowPlaintext: input.allowPlaintext,
    };
  }
  const allowedWorkspaceIds = input.allowedWorkspaceIds ?? [];
  const extraRoots = input.extraRoots ?? [];
  if (
    !Array.isArray(allowedWorkspaceIds) ||
    allowedWorkspaceIds.length > 128 ||
    allowedWorkspaceIds.some((id) => typeof id !== "string" || !id || id.length > 256) ||
    !Array.isArray(extraRoots) ||
    extraRoots.length > 32 ||
    extraRoots.some(
      (root) =>
        !root ||
        !/^extra-[a-zA-Z0-9_-]{1,80}$/.test(root.id) ||
        typeof root.name !== "string" ||
        !root.name.trim() ||
        root.name.length > 128 ||
        typeof root.path !== "string" ||
        !root.path.startsWith("/") ||
        root.path.includes("\0"),
    )
  )
    throw new Error("invalid_workspace_grants");
  if (input.relay) {
    const relay = input.relay;
    relayBrokerOrigin(relay.brokerUrl);
    if (
      typeof relay.enabled !== "boolean" ||
      (relay.frpcPath !== undefined &&
        (typeof relay.frpcPath !== "string" ||
          !isAbsolute(relay.frpcPath) ||
          relay.frpcPath.includes("\0")))
    )
      throw new Error("invalid_relay_configuration");
  }
  if (
    input.previewBytesPerSecond !== undefined &&
    (!Number.isSafeInteger(input.previewBytesPerSecond) ||
      input.previewBytesPerSecond < 16 * 1024 ||
      input.previewBytesPerSecond > 1024 * 1024 * 1024)
  )
    throw new Error("invalid_preview_bandwidth");
  let externalOrigin = "";
  if (acceptanceSessionId && input.externalOrigin) throw new Error("acceptance_is_local_only");
  if (input.externalOrigin) {
    let url: URL;
    try {
      url = new URL(input.externalOrigin);
    } catch {
      throw new Error("invalid_external_origin");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error("invalid_external_origin");
    externalOrigin = url.origin;
  }
  return {
    enabled: input.enabled,
    port: input.port,
    externalOrigin,
    experimentalEnabled: input.experimentalEnabled,
    allowedWorkspaceIds: [...new Set(allowedWorkspaceIds)],
    extraRoots: extraRoots.map((root) => ({ ...root })),
    previewBytesPerSecond: input.previewBytesPerSecond ?? 2 * 1024 * 1024,
    ...(input.relay
      ? {
          relay: {
            enabled: input.relay.enabled,
            brokerUrl: relayBrokerOrigin(input.relay.brokerUrl),
            ...(input.relay.frpcPath ? { frpcPath: input.relay.frpcPath } : {}),
          },
        }
      : {}),
  };
}
