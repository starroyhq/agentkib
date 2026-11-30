import { REMOTE_CONVERSATION_EVENTS } from "./generated/remote-contract";

const legacyCatalogAgents037 = [
  "codex",
  "claude-code",
  "antigravity",
  "opencode",
  "open-claw",
  "hermes",
  "grok-build",
  "devin",
] as const;
const legacyEventKinds037 = ["user-message", "agent-message", "tool-summary"] as const;

export const PEER_CATALOG_AGENTS = [
  ...legacyCatalogAgents037,
  "cursor",
  "deepseek-harness",
] as const;
export const PEER_HISTORY_EVENT_KINDS = Object.values(REMOTE_CONVERSATION_EVENTS).map(
  ({ kind }) => kind,
);

export const PEER_RESPONSE_CAPABILITIES = {
  agents: PEER_CATALOG_AGENTS,
  eventKinds: PEER_HISTORY_EVENT_KINDS,
} as const;

export interface PeerResponseDeclaration {
  agents: readonly string[];
  eventKinds: readonly string[];
}

export function isPeerCatalogVersion(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/u.test(value);
}

function supportedList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every((item) => typeof item === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item))
  );
}

function capabilityRecord(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

export function isPeerResponseDeclaration(input: unknown): input is PeerResponseDeclaration {
  const declaration = capabilityRecord(input);
  return (
    Object.keys(declaration).length === 2 &&
    Object.hasOwn(declaration, "agents") &&
    Object.hasOwn(declaration, "eventKinds") &&
    supportedList(declaration.agents) &&
    supportedList(declaration.eventKinds)
  );
}

function acceptedValues(
  advertised: unknown,
  supported: readonly string[],
  defaults: readonly string[],
): ReadonlySet<string> {
  const values = supportedList(advertised)
    ? supported.filter((value) => advertised.includes(value))
    : defaults;
  return new Set(values);
}

/** Unqualified requests use the values understood by the 0.37 controller. */
export function peerResponseCapabilities(input: unknown) {
  const declaration = capabilityRecord(input);
  return {
    agents: acceptedValues(declaration.agents, PEER_CATALOG_AGENTS, legacyCatalogAgents037),
    eventKinds: acceptedValues(
      declaration.eventKinds,
      PEER_HISTORY_EVENT_KINDS,
      legacyEventKinds037,
    ),
  };
}
