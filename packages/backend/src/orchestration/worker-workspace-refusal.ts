import type { Lane } from "../orchestration-registry";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../local-runtime-trace";
import {
  canonicalWorkerWorkspaceIdentity,
  type WorkerWorkspaceIdentity,
} from "./worker-workspace-identity";

type SessionSummary = { workspaceId: string } | null;
type WorkspaceRefusalReader = {
  session(id: string): SessionSummary;
  workspacePath?(workspaceId: string): string | undefined;
  nativeCwd?(sessionId: string): string | undefined;
  runtimeBootId?: string;
};
type RefusalState = { key: string; attempts: number; retryAt: number };

const INITIAL_RETRY_MS = 60_000;
const MAX_RETRY_MS = 5 * 60_000;

function identityKey(facts: WorkerWorkspaceIdentity): string {
  return JSON.stringify([
    facts.sessionId,
    facts.workspaceId,
    facts.registeredPath ?? null,
    facts.nativeCwd ?? null,
    facts.launchRevision ?? null,
    facts.runtimeBootId ?? null,
  ]);
}

/**
 * A workspace mismatch is retryable because a missing native source can return after a restart.
 * The identity key makes explicit rebinding/reassignment immediately eligible for a fresh probe.
 */
export function workerWorkspaceMismatchGate(reader: WorkspaceRefusalReader) {
  const states = new Map<string, RefusalState>();
  const factsFor = (lane: Pick<Lane, "sessionId" | "workspaceId">): WorkerWorkspaceIdentity => {
    const summary = reader.session(lane.sessionId);
    return canonicalWorkerWorkspaceIdentity({
      sessionId: lane.sessionId,
      workspaceId: summary?.workspaceId ?? lane.workspaceId,
      registeredPath: reader.workspacePath?.(lane.workspaceId),
      nativeCwd: reader.nativeCwd?.(lane.sessionId),
      runtimeBootId: reader.runtimeBootId,
    });
  };
  return {
    shouldRead(lane: Pick<Lane, "sessionId" | "workspaceId">): boolean {
      const facts = factsFor(lane);
      const state = states.get(lane.sessionId);
      if (!state || state.key !== identityKey(facts)) {
        states.delete(lane.sessionId);
        return true;
      }
      const allowed = Date.now() >= state.retryAt;
      return allowed;
    },
    refused(lane: Pick<Lane, "sessionId" | "workspaceId">): void {
      const facts = factsFor(lane);
      const key = identityKey(facts);
      const previous = states.get(lane.sessionId);
      const attempts = previous?.key === key ? previous.attempts + 1 : 1;
      const retryMs = Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** (attempts - 1));
      const retryAt = Date.now() + retryMs;
      states.set(lane.sessionId, { key, attempts, retryAt });
      if (previous?.key === key) return;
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
    },
    resolved(lane: Pick<Lane, "sessionId" | "workspaceId">): void {
      states.delete(lane.sessionId);
    },
  };
}

export function workerWorkspaceFacts(
  lanes: {
    workspacePath?(workspaceId: string): string | undefined;
    workerNativeCwd?(sessionId: string): string | undefined;
  },
  lane: Pick<Lane, "sessionId" | "workspaceId">,
  live: Record<string, unknown> | null | undefined,
  runtimeBootId?: string,
): WorkerWorkspaceIdentity {
  return canonicalWorkerWorkspaceIdentity({
    sessionId: lane.sessionId,
    workspaceId: lane.workspaceId,
    registeredPath: lanes.workspacePath?.(lane.workspaceId),
    nativeCwd:
      typeof live?.cwd === "string"
        ? live.cwd
        : typeof live?.workspace === "string"
          ? live.workspace
          : lanes.workerNativeCwd?.(lane.sessionId),
    runtimeBootId: typeof live?.runtimeBootId === "string" ? live.runtimeBootId : runtimeBootId,
  });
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
  return workerWorkspaceMismatchGate({ session, workspacePath: path, runtimeBootId });
}

export function workerWorkspaceMismatchForLaneHost(
  lanes: {
    session(id: string): { workspaceId: string } | null;
    workspacePath?(workspaceId: string): string | undefined;
    workerNativeCwd?(sessionId: string): string | undefined;
  },
  runtimeBootId: string,
) {
  return workerWorkspaceMismatchGate({
    session: (id) => {
      const summary = lanes.session(id);
      return summary ? { workspaceId: summary.workspaceId } : null;
    },
    workspacePath: lanes.workspacePath,
    nativeCwd: lanes.workerNativeCwd,
    runtimeBootId,
  });
}
