import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";

export type CodexLocationRefusalReason =
  | typeof REMOTE_ERROR_CODES.codexHomeUnavailable
  | typeof REMOTE_ERROR_CODES.codexHomeChanged
  | typeof REMOTE_ERROR_CODES.nativeSessionWorkspaceMismatch
  | typeof REMOTE_ERROR_CODES.codexSessionDirectoryUnverified
  | typeof REMOTE_ERROR_CODES.codexSessionDirectoryNotDirectory
  | typeof REMOTE_ERROR_CODES.codexSessionDirectoryMissing
  | "codex-session-directory-unavailable"
  | typeof REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe
  | typeof REMOTE_ERROR_CODES.codexContextOutsideWorkspace;

export class CodexLocationRefusal extends Error {
  constructor(readonly reason: CodexLocationRefusalReason) {
    super(reason);
  }
}

/** Only an established location refusal may supply a public capability reason. */
export function codexLocationReason(error: unknown) {
  return error instanceof CodexLocationRefusal
    ? error.reason
    : REMOTE_ERROR_CODES.sessionUnavailable;
}

export function checkedCodexControlDirectory(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
): string {
  if (!value || !path.isAbsolute(value))
    throw new CodexLocationRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified);
  let cwd: string;
  let isDirectory: boolean;
  try {
    cwd = canonicalize(value);
    isDirectory = statSync(cwd).isDirectory();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new CodexLocationRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryMissing);
    if (code === "EACCES" || code === "EPERM")
      throw new CodexLocationRefusal("codex-session-directory-unavailable");
    throw error;
  }
  if (!isDirectory)
    throw new CodexLocationRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryNotDirectory);
  const userHomes = [homedir(), environment.HOME, environment.USERPROFILE].filter(
    (home): home is string => typeof home === "string" && path.isAbsolute(home),
  );
  if (
    pathIdentity(cwd) === pathIdentity(path.parse(cwd).root) ||
    userHomes.some((home) => pathIdentity(cwd) === pathIdentity(home))
  )
    throw new CodexLocationRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe);
  return cwd;
}
