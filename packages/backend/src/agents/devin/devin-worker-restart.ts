import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BackendStore } from "../../store";
import type { SessionReaders } from "../../session-readers";
import {
  retireWorkerRestartLease,
  type WorkerRestartLease,
} from "../../orchestration-worker-restart-recovery";
import { devinSessionHome } from "./devin-sessions";

export function devinWorkerRestartEvidence(
  environment: NodeJS.ProcessEnv,
  runner: { nativeId: string | null; writerPid: number | undefined },
) {
  return {
    nativeId: runner.nativeId,
    sessionHome: devinSessionHome(environment),
    writerPid: runner.writerPid,
  };
}

function processAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function ownedWriterExited(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff)
    return false;
  // A recycled PID is treated as still busy. Missing native locks and closed pipes
  // do not prove exit, since ACP shutdown signals the process without waiting.
  // On POSIX the detached child also owns a process group, including descendants.
  return processAbsent(pid) && (process.platform === "win32" || processAbsent(-pid));
}

async function nativeLockFree(environment: NodeJS.ProcessEnv, nativeId: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(nativeId)) return false;
  const file = path.join(devinSessionHome(environment), "session_locks", `${nativeId}.lock`);
  let text: string;
  try {
    text = (await readFile(file, "utf8")).trim();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const pid = Number(text);
  return /^[1-9]\d{0,9}$/.test(text) && pid <= 0x7fffffff && processAbsent(pid);
}

export async function reconcileDevinWorkerRestart(
  host: {
    dataDir: string;
    environment: NodeJS.ProcessEnv;
    sessions: SessionReaders;
    store: BackendStore;
  },
  lease: WorkerRestartLease,
  active: () => boolean | undefined,
): Promise<boolean> {
  const { sessionId, workspaceId } = lease;
  if (active()) return false;
  const { native, summary } = await host.sessions.resolve(sessionId);
  if (native.agent !== "devin" || summary.workspace_id !== workspaceId) return false;
  const expectedHome = devinSessionHome(host.environment);
  const evidence = JSON.parse(lease.evidence) as Record<string, unknown>;
  if (
    evidence.nativeId !== native.native_ref ||
    evidence.sessionHome !== expectedHome ||
    !ownedWriterExited(evidence.writerPid)
  )
    return false;
  return (
    (await nativeLockFree(host.environment, native.native_ref)) &&
    !active() &&
    expectedHome === devinSessionHome(host.environment) &&
    host.store.sessions.get(sessionId)?.workspace_id === workspaceId &&
    retireWorkerRestartLease(host.dataDir, lease)
  );
}
