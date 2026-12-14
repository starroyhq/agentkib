import { hasUnfinishedQueuedUpload } from "../../sessions/queued-acp-uploads";
import type { BackendStore } from "../../store";
import { DEVIN_EXECUTION_MODE, type DevinManagedRunner } from "./devin-managed-runner";

export function projectDevinLive(
  host: { dataDir: string; runtimeBootId: string },
  sessionId: string,
  workspaceId: string,
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  const fenced =
    snapshot.status === "idle" &&
    hasUnfinishedQueuedUpload(host.dataDir, sessionId, DEVIN_EXECUTION_MODE);
  return {
    ...snapshot,
    ...(fenced && {
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "control-outcome-unconfirmed",
    }),
    sessionId,
    runtimeBootId: host.runtimeBootId,
    // Restricted devices may control sessions in their workspaces only.
    workspaceId,
  };
}

export async function readDevinLive(
  host: { dataDir: string; runtimeBootId: string; store: BackendStore },
  sessionId: string,
  bind: () => Promise<{ runner: DevinManagedRunner; workspaceId: string }>,
): Promise<Record<string, unknown>> {
  try {
    const { runner, workspaceId } = await bind();
    return projectDevinLive(host, sessionId, workspaceId, runner.snapshot());
  } catch (error) {
    return {
      sessionId,
      executionMode: DEVIN_EXECUTION_MODE,
      runtimeBootId: host.runtimeBootId,
      workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
      status: "unsupported",
      revision: 0,
      turnId: null,
      sendEnabled: false,
      stopEnabled: false,
      approvals: [],
      questions: [],
      reason: error instanceof Error ? error.message : "open-in-original-client",
    };
  }
}
