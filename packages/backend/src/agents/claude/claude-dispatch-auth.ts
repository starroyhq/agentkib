import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Commands } from "../../commands";
import type { ClaudeHostStateStore } from "./claude-host-state";
import { ClaudeUndispatchedError } from "./claude-runner-errors";

export const claudeAuthPause = "claude-auth-failed";

/** The CLI owns the credentials. Read only its projected login status for the same profile. */
export async function requireClaudeDispatchAuth(
  runtime: { commands: Commands; environment: NodeJS.ProcessEnv },
  executable: string,
  record: { id: string; workspace: string },
  host: Pick<ClaudeHostStateStore, "pause">,
): Promise<void> {
  let loggedIn: unknown;
  try {
    const status = await runtime.commands.run(executable, ["auth", "status", "--json"], {
      cwd: record.workspace,
      env: { ...runtime.environment, DISABLE_AUTOUPDATER: "1" },
      timeout: 3_000,
      limit: 16 * 1024,
      strictOutput: true,
      allowFailure: true,
      terminateDescendantsOnExit: true,
    });
    const result = JSON.parse(status.bytes.toString("utf8"));
    if (!status.truncated && status.success && result?.loggedIn === true) return;
    if (!status.truncated && (status.success || status.exitCode === 1)) loggedIn = result?.loggedIn;
  } catch {
    // Error text from the native command may contain private account details.
  }
  if (loggedIn === false) {
    host.pause(record.id, claudeAuthPause);
  }
  throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.accountUnavailable);
}
