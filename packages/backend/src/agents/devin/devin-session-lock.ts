import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { readAcpProcessStart } from "../acp/native-launch";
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

async function externalOwner(lock: Lock): Promise<DevinLockState> {
  const alive = processExists(lock.pid);
  if (alive === false) return "free";
  if (alive === null) return "unverified";
  // Without an exact process identity, a live PID remains a possible owner on Windows.
  if (process.platform === "win32") return "external";
  const observation = await readAcpProcessStart(lock.pid);
  if (!observation) return processExists(lock.pid) === false ? "free" : "unverified";
  const start = Date.parse(observation.slice(0, 24));
  if (!Number.isFinite(start)) return "unverified";
  // ps reports whole seconds. A process that started after the lock was written reused its PID.
  if (start > lock.modifiedAt) return "free";
  return /^devin(?:\.exe)?$/i.test(path.basename(observation.slice(24).trim()))
    ? "external"
    : "unverified";
}

export async function devinSessionLock(
  environment: NodeJS.ProcessEnv,
  nativeId: string,
  ownPid?: number,
): Promise<DevinLockState> {
  if (!DEVIN_NATIVE_ID.test(nativeId)) return "unverified";
  const root = directory(environment);
  const file = path.join(root, `${nativeId}.lock`);
  try {
    if (!(await lockDirectory(root))) return "free";
    const lock = await lockAt(file);
    if (!lock) return "free";
    if (lock.pid === ownPid && processExists(lock.pid) === true) return "owned";
    const state = await externalOwner(lock);
    const current = await lockAt(file);
    return current?.identity === lock.identity && current.pid === lock.pid ? state : "unverified";
  } catch {
    return "unverified";
  }
}
