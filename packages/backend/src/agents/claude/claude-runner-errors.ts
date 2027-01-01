import type { RemoteErrorCode } from "@agentkib/runtime-protocol";
import { ClaudeProtocolError, ClaudeTurnFailure } from "./claude-frame-policy";

export class ClaudeUndispatchedError extends Error {
  constructor(message = "session-compacting") {
    super(message);
  }
}

/** The guard refused before this Worker effect entered its native write primitive. */
export class ClaudeWorkerSourceRefused extends ClaudeUndispatchedError {
  constructor(readonly reason: RemoteErrorCode) {
    super(reason);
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

export function claudeRunnerVersionNumber(cliVersion?: string): string | null {
  return /^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(cliVersion ?? "")?.[1] ?? null;
}

export function logClaudeRunnerDiagnostics(
  diagnostics: { takeNew(): Array<{ label: string; key: string }> },
  cliVersion?: string,
): void {
  try {
    const version = claudeRunnerVersionNumber(cliVersion);
    for (const { label, key } of diagnostics.takeNew())
      console.warn(
        `Claude Code protocol: ${label} "${key}"${version ? ` (Claude Code ${version})` : ""}`,
      );
  } catch {
    // A log line must never change what happens to the frame.
  }
}

export function assertClaudeUserWritePermission(
  firstTurn: boolean,
  terminalHandover: boolean | undefined,
  wroteUserMessage: boolean,
  expected: string | null,
  observed: string | null,
): void {
  const resumesTerminal = terminalHandover && !wroteUserMessage;
  const auto = expected === "auto" && !wroteUserMessage;
  if (
    (firstTurn || resumesTerminal || auto) &&
    expected !== null &&
    (auto || observed !== null) &&
    observed !== expected
  )
    throw new ClaudeUndispatchedError(
      resumesTerminal
        ? "claude-terminal-handover-permission-unconfirmed"
        : auto
          ? "unsupported-permission-mode"
          : "create-permission-unconfirmed",
    );
}
