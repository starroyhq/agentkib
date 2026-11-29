import { SESSION_MESSAGE_LIMITS } from "./generated/remote-contract";

const encoder = new TextEncoder();

// The native Codex App follower, DSH bridge and the ACP adapters keep their smaller envelopes.
const restrictedTransports = new Set([
  "claude-follower",
  "codex-follower",
  "dsh-follower",
  "devin-print",
  "acp-managed",
]);

export function sessionRouteMessageLimit(executionMode: unknown): number | undefined {
  if (typeof executionMode === "string" && restrictedTransports.has(executionMode))
    return SESSION_MESSAGE_LIMITS.legacyBytes;
}

export function sessionMessageLimit(hostLimit: unknown, routeLimit?: unknown): number {
  const known = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  return Math.min(
    known(hostLimit) ? hostLimit : SESSION_MESSAGE_LIMITS.legacyBytes,
    known(routeLimit) ? routeLimit : SESSION_MESSAGE_LIMITS.bytes,
    SESSION_MESSAGE_LIMITS.bytes,
  );
}

export function sessionMessageFits(text: string, advertisedLimit?: number): boolean {
  const bytes = sessionMessageLimit(advertisedLimit);
  if (
    bytes <= SESSION_MESSAGE_LIMITS.legacyBytes &&
    text.length > SESSION_MESSAGE_LIMITS.legacyCharacters
  )
    return false;
  return text.length <= bytes && encoder.encode(text).byteLength <= bytes;
}
