import { ClaudeProtocolError, ClaudeTurnFailure } from "./claude-frame-policy";

export class ClaudeUndispatchedError extends Error {
  constructor(message = "session-compacting") {
    super(message);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Classify a failure to read CLI frames as a protocol error. Callers keep outbound writes
 * and host callbacks outside this wrapper so those errors retain their own meaning.
 */
export function inbound<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (
      error instanceof ClaudeProtocolError ||
      error instanceof ClaudeTurnFailure ||
      error instanceof ClaudeUndispatchedError
    )
      throw error;
    throw new ClaudeProtocolError("claude-protocol-violation", errorMessage(error));
  }
}
