import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";

export type CodexLocationRefusalReason =
  | "codex-home-unavailable"
  | "codex-home-changed"
  | "session-workspace-mismatch"
  | "codex-session-directory-unverified"
  | "codex-session-directory-not-directory"
  | "codex-session-directory-missing"
  | "codex-session-directory-unavailable"
  | "codex-session-directory-unsafe"
  | "codex-context-outside-workspace";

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
    throw new CodexLocationRefusal("codex-session-directory-unverified");
  let cwd: string;
  let isDirectory: boolean;
  try {
    cwd = canonicalize(value);
    isDirectory = statSync(cwd).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new CodexLocationRefusal(
      code === "ENOENT" || code === "ENOTDIR"
        ? "codex-session-directory-missing"
        : "codex-session-directory-unavailable",
    );
  }
  if (!isDirectory) throw new CodexLocationRefusal("codex-session-directory-not-directory");
  const userHomes = [homedir(), environment.HOME, environment.USERPROFILE].filter(
    (home): home is string => typeof home === "string" && path.isAbsolute(home),
  );
  if (
    pathIdentity(cwd) === pathIdentity(path.parse(cwd).root) ||
    userHomes.some((home) => pathIdentity(cwd) === pathIdentity(home))
  )
    throw new CodexLocationRefusal("codex-session-directory-unsafe");
  return cwd;
}
