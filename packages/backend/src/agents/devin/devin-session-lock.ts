import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { reportSessionLockEvidence, type SessionLockFacts } from "../../session-lock-evidence";
import { readAcpProcessStart } from "../acp/native-launch";
import { acpStartTime, devinAcpProcess, DEVIN_EXIT_WAIT_MS } from "./devin-acp-processes";
import { devinSessionHome } from "./devin-sessions";

export const DEVIN_NATIVE_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Lock = { pid: number; identity: string; modifiedAt: number };
export type DevinLockState = "free" | "owned" | "external" | "unverified";

function directory(environment: NodeJS.ProcessEnv) {
  return path.join(devinSessionHome(environment), "session_locks");
}

export async function devinSessionLockIds(environment: NodeJS.ProcessEnv): Promise<string[]> {
  const root = directory(environment);
  const original = await lockDirectory(root);
  if (!original) return [];
  const names = await readdir(root);
  const current = await lockDirectory(root);
  if (!current || current.dev !== original.dev || current.ino !== original.ino)
    throw new Error("changed-devin-lock-directory");
  return names
    .filter((name) => name.endsWith(".lock"))
    .map((name) => name.slice(0, -5))
    .filter((id) => DEVIN_NATIVE_ID.test(id));
}

async function lockDirectory(root: string) {
  const stat = await lstat(root, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat && !stat.isDirectory()) throw new Error("invalid-devin-lock-directory");
  return stat;
}

async function lockAt(file: string): Promise<Lock | null> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size < 1n || stat.size > 32n) throw new Error("invalid-devin-lock");
    const bytes = Buffer.alloc(33);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const current = await lstat(file, { bigint: true });
    const identity = (value: typeof stat) =>
      [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":");
    if (
      !current.isFile() ||
      bytesRead !== Number(stat.size) ||
      identity(stat) !== identity(current)
    )
      throw new Error("changed-devin-lock");
    const text = bytes.toString("utf8", 0, bytesRead).trim();
    if (!/^[1-9]\d{0,9}$/.test(text) || Number(text) > 2_147_483_647)
      throw new Error("invalid-devin-lock");
    return { pid: Number(text), identity: identity(stat), modifiedAt: Number(stat.mtimeMs) };
  } finally {
    await handle.close();
  }
}

function processExists(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : null;
  }
}

async function externalOwner(lock: Lock, facts: SessionLockFacts): Promise<DevinLockState> {
  if (process.platform === "win32") return "unverified";
  const observation = await readAcpProcessStart(lock.pid);
  const alive = processExists(lock.pid);
  facts.processAlive = alive === true;
  if (alive === false) return "free";
  if (alive !== true || !observation) return "unverified";
  const start = acpStartTime(observation);
  if (start === undefined) return "unverified";
  // ps reports whole seconds. A process that started after the lock was written reused its PID.
  facts.processStartedBeforeLock = start <= lock.modifiedAt;
  facts.devinProcess = /^devin(?:\.exe)?$/i.test(path.basename(observation.slice(24).trim()));
  if (!facts.processStartedBeforeLock) return "free";
  return facts.devinProcess ? "external" : "unverified";
}

export async function devinSessionLock(
  environment: NodeJS.ProcessEnv,
  nativeId: string,
  ownPid?: number,
  stage?: "eligibility" | "pre-send",
): Promise<DevinLockState> {
  if (!DEVIN_NATIVE_ID.test(nativeId)) return "unverified";
  const root = directory(environment);
  const file = path.join(root, `${nativeId}.lock`);
  const deadline = performance.now() + DEVIN_EXIT_WAIT_MS;
  const facts: SessionLockFacts = {
    currentWriter: false,
    localExiting: false,
    processAlive: false,
    devinProcess: false,
    processStartedBeforeLock: false,
  };
  const inspect = async (mayWait: boolean): Promise<DevinLockState> => {
    if (!(await lockDirectory(root))) return "free";
    const lock = await lockAt(file);
    if (!lock) return "free";
    const alive = processExists(lock.pid);
    const local = devinAcpProcess(lock.pid);
    facts.currentWriter = local !== undefined && local.isAlive() && lock.pid === ownPid;
    facts.localExiting = local !== undefined && !local.client.transportOpen;
    facts.processAlive = alive === true;
    facts.devinProcess = local !== undefined;
    facts.processStartedBeforeLock =
      local?.startedAt !== undefined && local.startedAt <= lock.modifiedAt;
    let state: DevinLockState;
    if (alive === false) {
      state = "free";
    } else if (
      alive === true &&
      facts.currentWriter &&
      !facts.localExiting &&
      facts.processStartedBeforeLock
    ) {
      state = "owned";
    } else if (local) {
      const exited = mayWait && (await local.waitForExit(deadline - performance.now()));
      return exited ? inspect(false) : "unverified";
    } else {
      state = alive === true ? await externalOwner(lock, facts) : "unverified";
    }
    const current = await lockAt(file);
    if (current?.identity !== lock.identity || current.pid !== lock.pid) return "unverified";
    if (
      state === "owned" &&
      (!local?.isAlive() || !local.client.transportOpen || devinAcpProcess(lock.pid) !== local)
    )
      return "unverified";
    return state;
  };
  let timer: NodeJS.Timeout | undefined;
  let state: DevinLockState;
  try {
    state = await Promise.race([
      inspect(true).catch(() => "unverified" as const),
      new Promise<DevinLockState>((resolve) => {
        timer = setTimeout(() => resolve("unverified"), DEVIN_EXIT_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (stage && (state === "external" || state === "unverified"))
    reportSessionLockEvidence({ stage, facts: { ...facts } });
  return state;
}
