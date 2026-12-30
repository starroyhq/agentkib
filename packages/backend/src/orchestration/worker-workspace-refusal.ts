import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../local-runtime-trace";
import { canonicalWorkerWorkspaceIdentity } from "./worker-workspace-identity";

type SessionSummary = { workspaceId: string } | null;

type WorkspaceRefusalReader = {
  session(id: string): SessionSummary;
  workspacePath?(workspaceId: string): string | undefined;
  nativeCwd?(sessionId: string): string | undefined;
  runtimeBootId?: string;
};

/** Emits one refusal per identity and forgets it after a verified read. */
export function workerWorkspaceMismatchEvidence(reader: WorkspaceRefusalReader) {
  const reported = new Set<string>();
  return (sessionId: string, resolved = false) => {
    if (resolved) {
      reported.delete(sessionId);
      return;
    }
    if (reported.has(sessionId)) return;
    const summary = reader.session(sessionId);
    const facts = canonicalWorkerWorkspaceIdentity({
      sessionId,
      workspaceId: summary?.workspaceId ?? "unknown",
      registeredPath: summary?.workspaceId
        ? reader.workspacePath?.(summary.workspaceId)
        : undefined,
      nativeCwd: reader.nativeCwd?.(sessionId),
      runtimeBootId: reader.runtimeBootId,
    });
    reported.add(sessionId);
    recordLocalRuntimeTrace({
      kind: "request",
      method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
      stage: "worker-turn-scan",
      outcome: "failed",
      reason: "session-workspace-mismatch",
      durationMs: 0,
      session: facts.sessionId,
      workspaceId: facts.workspaceId,
      registeredPathIdentity: facts.registeredPath ?? null,
      nativeCwdIdentity: facts.nativeCwd ?? null,
      launchRevision: facts.launchRevision ?? null,
      runtimeBootId: facts.runtimeBootId ?? null,
    });
  };
}

type WorkspaceStore = { workspacePath(workspaceId: string): string };

export function workerWorkspaceMismatchForStore(
  store: WorkspaceStore,
  session: (id: string) => SessionSummary,
  runtimeBootId: string,
) {
  const path = (workspaceId: string) => {
    try {
      return store.workspacePath(workspaceId);
    } catch {
      return undefined;
    }
  };
  return workerWorkspaceMismatchEvidence({
    session,
    workspacePath: path,
    runtimeBootId,
  });
}
