import { readAcpProcessStart } from "../acp/native-launch";
import type { AcpProcessObservation, AntigravityAcp } from "../antigravity/antigravity-acp";

export const DEVIN_EXIT_WAIT_MS = 2_000;

export type DevinProcess = {
  readonly transportOpen: boolean;
  startedAt: number;
  isAlive(): boolean;
  waitForExit(maxMs: number): Promise<boolean>;
  onExit(listener: () => void): void;
};
const children = new Map<number, DevinProcess>();
const transports = new WeakMap<DevinProcess, AntigravityAcp>();

export function acpStartTime(observation: string | null): number | undefined {
  const start = observation === null ? NaN : Date.parse(observation.slice(0, 24));
  return Number.isFinite(start) ? start : undefined;
}

export function registerDevinAcpProcess(client: AntigravityAcp, child: AcpProcessObservation) {
  const pid = child.pid;
  if (pid === undefined) return;
  const waiters = new Set<() => void>();
  let exited = false;
  const entry: DevinProcess = {
    get transportOpen() {
      return client.transportOpen;
    },
    // The child already exists when spawn returns, even before a process table read completes.
    startedAt: Date.now(),
    isAlive: () => child.isAlive(),
    onExit(listener) {
      if (exited) listener();
      else waiters.add(listener);
    },
    waitForExit(maxMs) {
      if (exited) return Promise.resolve(true);
      if (maxMs <= 0) return Promise.resolve(false);
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(done);
          resolve(false);
        }, maxMs);
        waiters.add(done);
      });
    },
  };
  children.set(pid, entry);
  transports.set(entry, client);
  child.onExit(() => {
    exited = true;
    if (children.get(pid) === entry) children.delete(pid);
    for (const done of waiters) done();
    waiters.clear();
  });
  if (process.platform !== "win32")
    void readAcpProcessStart(pid)
      .then((observation) => {
        const startedAt = acpStartTime(observation);
        if (children.get(pid) === entry && startedAt !== undefined) entry.startedAt = startedAt;
      })
      .catch(() => undefined);
  return entry;
}

export function devinAcpProcess(pid: number): DevinProcess | undefined {
  return children.get(pid);
}

export function devinWriterPid(client: AntigravityAcp | null): number | undefined {
  const pid = client?.childPid;
  const entry = pid === undefined ? undefined : children.get(pid);
  return entry && transports.get(entry) === client && entry.isAlive() ? pid : undefined;
}

export async function shutdownDevinAcp(client: AntigravityAcp): Promise<void> {
  const pid = devinWriterPid(client);
  const child = pid === undefined ? undefined : children.get(pid);
  client.shutdown();
  await child?.waitForExit(DEVIN_EXIT_WAIT_MS);
}
