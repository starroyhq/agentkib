import {
  CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE,
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
} from "./compatibility.js";
import { SESSION_MESSAGE_LIMITS } from "./message-limits.generated.js";

const encoder = new TextEncoder();
const canDigest = typeof crypto.subtle?.digest === "function";

export function terminalInputFeatures() {
  return canDigest
    ? [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE, CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE]
    : [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE];
}

export function validSend(command, connection) {
  const longMessages =
    canDigest && connection?.features?.includes(CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE);
  return (
    typeof command?.text === "string" &&
    command.text.trim().length > 0 &&
    !command.text.trimStart().startsWith("/") &&
    (longMessages || command.text.length <= SESSION_MESSAGE_LIMITS.legacyCharacters) &&
    encoder.encode(command.text).length <=
      (longMessages ? SESSION_MESSAGE_LIMITS.bytes : SESSION_MESSAGE_LIMITS.legacyBytes) &&
    typeof command.requestId === "string" &&
    command.requestId.length > 0 &&
    command.requestId.length <= 256
  );
}

/** Deduplicate without retaining each original prompt for the lifetime of the terminal lease. */
export function terminalCommandFingerprint(command) {
  const frame = JSON.stringify(command);
  return canDigest
    ? crypto.subtle
        .digest("SHA-256", encoder.encode(frame))
        .then((hash) => new Uint8Array(hash).join(","))
    : frame;
}
