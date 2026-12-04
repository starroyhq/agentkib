import { canonicalize, pathIdentity } from "../../paths";
import type { BackendStore } from "../../store";
import type { SessionReaders } from "../../session-readers";
import { DEVIN_EXECUTION_MODE } from "./devin-managed-runner";

export async function devinWorkspaceResources(
  { sessions, store }: { sessions: SessionReaders; store: BackendStore },
  sessionId: string,
  workspaceId: string,
  revision: () => unknown,
) {
  const source = await sessions.resolve(sessionId);
  const workspace = canonicalize(store.workspacePath(workspaceId));
  const latest = store.sessions.get(sessionId);
  if (
    source.native.agent !== "devin" ||
    source.native.sidechain ||
    !latest ||
    latest.agent !== "devin" ||
    latest.workspace_id !== workspaceId ||
    source.summary.workspace_id !== workspaceId ||
    pathIdentity(canonicalize(source.workspace)) !== pathIdentity(workspace)
  )
    throw new Error("session-workspace-mismatch");
  return {
    available: true,
    executionMode: DEVIN_EXECUTION_MODE,
    revision: revision(),
    skills: [],
    plugins: [],
    apps: [],
    contextReferences: { supportedTypes: [] },
  };
}
