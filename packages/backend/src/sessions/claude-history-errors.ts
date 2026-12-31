import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";

export function claudeHistoryReadError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new Error(codes.historyReadMissing, { cause: error });
  if (code === "EAGAIN" || code === "EBUSY")
    return new Error(codes.operationBusy, { cause: error });
  if (code && ["EACCES", "EPERM", "EISDIR", "ENOTDIR", "ELOOP", "EIO"].includes(code))
    return new Error(codes.transcriptUnreadable, { cause: error });
  switch (error.message) {
    case "Unsafe history source":
    case "Claude projects path is not a directory":
    case "Claude transcript symlink unsupported":
    case "Transcript must be a regular file":
    case "unsafe transcript source":
      return new Error(codes.transcriptUnreadable, { cause: error });
    case "session-workspace-mismatch":
    case "session-identity-mismatch":
    case "auxiliary-session-not-controllable":
      return new Error(codes.historySourceOwnerChanged, { cause: error });
    case "transcript replaced while opening":
    case "claude-home-changed":
      return new Error(codes.historySourceChanged, { cause: error });
    case "Transcript exceeds the 256 MiB read limit":
      return new Error(codes.transcriptScanStateLimit, { cause: error });
    default:
      return error;
  }
}

export function readClaudeHistorySource<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw claudeHistoryReadError(error);
  }
}
