import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Commands } from "../../commands";
import type { ClaudeHostStateStore } from "./claude-host-state";
import { ClaudeUndispatchedError } from "./claude-runner-errors";

export const claudeAuthPause = "claude-auth-failed";

type ClaudeAuthRuntime = { commands: Commands; environment: NodeJS.ProcessEnv };

export type ClaudeLoginStatus =
  | { state: "signed-in"; account?: { id: string; organization: string } }
  | { state: "external" }
  | { state: "signed-out" }
  | { state: "unknown" };

/** The CLI owns the credentials. Read only its projected login status for the same profile. */
export async function readClaudeLoginStatus(
  runtime: ClaudeAuthRuntime,
  executable: string,
  workspace: string,
): Promise<ClaudeLoginStatus> {
  try {
    const status = await runtime.commands.run(executable, ["auth", "status", "--json"], {
      cwd: workspace,
      env: { ...runtime.environment, DISABLE_AUTOUPDATER: "1" },
      timeout: 3_000,
      limit: 16 * 1024,
      strictOutput: true,
      allowFailure: true,
      terminateDescendantsOnExit: true,
    });
    if (status.truncated) return { state: "unknown" };
    const auth = JSON.parse(status.bytes.toString("utf8"));
    if (auth?.loggedIn === false && (status.success || status.exitCode === 1))
      return { state: "signed-out" };
    if (!status.success || auth?.loggedIn !== true) return { state: "unknown" };
    if (
      (auth.apiProvider && auth.apiProvider !== "firstParty") ||
      (auth.authMethod && auth.authMethod !== "claude.ai")
    )
      return { state: "external" };
    // Supported versions do not always publish an account ID. Email or just an org ID
    // cannot distinguish members of the same organization or prove who signed in again.
    const id = auth.accountId ?? auth.accountUuid;
    const organization = auth.orgId;
    return auth.authMethod === "claude.ai" && stableIdentifier(id) && stableIdentifier(organization)
      ? { state: "signed-in", account: { id, organization } }
      : { state: "signed-in" };
  } catch {
    // Error text from the native command may contain private account details.
    return { state: "unknown" };
  }
}

function stableIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

export async function requireClaudeDispatchAuth(
  runtime: ClaudeAuthRuntime,
  executable: string,
  record: { id: string; workspace: string },
  host: Pick<ClaudeHostStateStore, "pause">,
): Promise<void> {
  const { state } = await readClaudeLoginStatus(runtime, executable, record.workspace);
  if (state === "signed-in" || state === "external") return;
  if (state === "signed-out") host.pause(record.id, claudeAuthPause);
  throw new ClaudeUndispatchedError(REMOTE_ERROR_CODES.accountUnavailable);
}
