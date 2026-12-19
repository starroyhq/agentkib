import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";
import {
  macProcessArguments,
  macProcessList,
  macProcessObservation,
} from "../../mac-owned-process-tree";
import { userHome } from "../../mcp-config-read";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { canonicalize } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import { readSharedSlotLease, retireSharedSlotLease } from "../../sessions/shared-slot-leases";
import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";

const unavailable = () => new Error("session-unavailable");
const ownerKey = (directory: string) => createHash("sha256").update(directory).digest("hex");
const ownerPrefix = "ledger-";
const pendingPrefix = "ledger-takeover-pending-";

function requirePrivateDirectory(directory: string) {
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0 ||
    canonicalize(directory) !== directory
  )
    throw unavailable();
}

export function ensurePrivateDirectory(directory: string) {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  requirePrivateDirectory(directory);
}

function authLock(authBase: string, existingOnly = false) {
  if (process.platform !== "darwin" || canonicalize(authBase) !== authBase) throw unavailable();
  const root = path.join(authBase, ".agentkib");
  if (existingOnly) requirePrivateDirectory(root);
  else ensurePrivateDirectory(root);
  return { root, unlock: acquirePortableFileLease(path.join(root, "shared-acp.lock")) };
}

function entries(root: string) {
  const names = readdirSync(root);
  return {
    owners: names.filter((name) => name.startsWith(ownerPrefix) && !name.startsWith(pendingPrefix)),
    pending: names.filter((name) => name.startsWith(pendingPrefix)),
  };
}

function checkedMarker(root: string, name: string) {
  const marker = path.join(root, name);
  requirePrivateDirectory(marker);
  if (readdirSync(marker).length) throw unavailable();
  return marker;
}

function putOwner(root: string, name: string) {
  const marker = path.join(root, name);
  ensurePrivateDirectory(marker);
  checkedMarker(root, name);
}

/** Login must never claim or transfer the root just to prove it is idle. */
export function readAntigravityLoginLease(dataDir: string, authBase: string) {
  const lease = readSharedSlotLease(dataDir, authBase);
  const root = path.join(authBase, ".agentkib");
  if (!lstatSync(root, { throwIfNoEntry: false })) return lease;
  requirePrivateDirectory(root);
  const { owners, pending } = entries(root);
  if (pending.length || owners.length > 1) throw unavailable();
  const owner = owners[0];
  if (owner) {
    // A missing row is not evidence of first use once the root has an owner.
    if (!lease || owner !== ownerPrefix + ownerKey(canonicalize(dataDir))) throw unavailable();
    checkedMarker(root, owner);
  }
  return lease;
}

export function acquireAntigravityAuthLease(authBase: string, dataDir: string) {
  return acquireAntigravityAuthOwnershipLease(authBase, dataDir).unlock;
}

export function acquireAntigravityAuthOwnershipLease(authBase: string, dataDir: string) {
  if (canonicalize(dataDir) !== dataDir) throw unavailable();
  const { root, unlock } = authLock(authBase);
  try {
    const owner = ownerPrefix + ownerKey(dataDir);
    const { owners, pending } = entries(root);
    if (pending.length || owners.some((name) => name !== owner)) throw unavailable();
    putOwner(root, owner);
    const identity = (file: string) => {
      const { dev, ino } = lstatSync(file, { bigint: true });
      return `${dev}:${ino}`;
    };
    const files = [
      authBase,
      dataDir,
      root,
      path.join(root, "shared-acp.lock"),
      path.join(root, owner),
    ];
    const original = files.map(identity);
    return {
      unlock,
      ownershipExisted: owners.length !== 0,
      assertCurrent: () => {
        requirePrivateDirectory(authBase);
        requirePrivateDirectory(root);
        const current = entries(root);
        if (current.pending.length || current.owners.length !== 1 || current.owners[0] !== owner)
          throw unavailable();
        checkedMarker(root, owner);
        if (files.some((file, index) => identity(file) !== original[index])) throw unavailable();
      },
    };
  } catch (error) {
    unlock();
    throw error;
  }
}

type AuthProcess = {
  pid: number;
  pgid: number;
  startTime: string;
  executable: string;
  argv: string[];
  classification: "suspicious" | "external";
};

type AuthProcessScan = {
  status: "clear" | "blocked";
  processes: AuthProcess[];
};

export class AuthProcessScanError extends Error {
  #report: AuthProcessScan | { status: "unavailable" };
  constructor(report: AuthProcessScan | { status: "unavailable" }) {
    super("session-unavailable");
    this.#report = report;
  }

  /** Available to the local takeover caller, without adding argv to failure logs or JSON. */
  get scan() {
    return this.#report;
  }
}

function externalParent(pid: number) {
  if (pid < 2 || pid === process.pid) return false;
  try {
    const parent = macProcessObservation(pid);
    return (
      parent &&
      parent.executable !== process.execPath &&
      !/^AgentKib(?: Helper(?: \(.*\))?)?$/i.test(path.basename(parent.executable))
    );
  } catch {
    return false;
  }
}

function readAuthProcess(
  pid: number,
  uid: number,
  authBase: string,
  executable: string,
  zombies: ReadonlySet<number>,
): AuthProcess | undefined {
  const identity = macProcessObservation(pid);
  if (!identity || identity.uid !== uid || identity.executable !== executable) return;
  const argv = macProcessArguments(identity);
  if (
    !argv?.some(
      (value, index) =>
        index > 0 &&
        (value === `--gemini-dir=${authBase}` ||
          (value === "--gemini-dir" && argv[index + 1] === authBase)),
    )
  )
    return;
  const { ppid, pgid, startTime } = identity;
  const classification = !zombies.has(ppid) && externalParent(ppid) ? "external" : "suspicious";
  const current = macProcessObservation(pid);
  if (!current) return;
  if (
    current.uid !== uid ||
    current.executable !== executable ||
    current.ppid !== ppid ||
    current.pgid !== pgid ||
    current.startTime !== startTime
  )
    throw unavailable();
  return { pid, pgid, startTime, executable, argv, classification };
}

/** Call under the auth-root lock before changing ownership or starting without a recorded identity. */
export function scanAntigravityAuthProcesses(
  authBase: string,
  executable: string,
): AuthProcessScan {
  const uid = process.geteuid?.();
  let listed: ReturnType<typeof macProcessList>;
  try {
    if (
      uid === undefined ||
      canonicalize(authBase) !== authBase ||
      canonicalize(executable) !== executable
    )
      throw unavailable();
    listed = macProcessList();
  } catch {
    throw new AuthProcessScanError({ status: "unavailable" });
  }
  const zombies = new Set(listed.filter((entry) => entry.zombie).map((entry) => entry.pid));
  const processes: AuthProcess[] = [];
  let incomplete = false;
  for (const entry of listed) {
    if (entry.uid !== uid || entry.zombie) continue;
    try {
      const observed = readAuthProcess(entry.pid, uid, authBase, executable, zombies);
      if (observed) processes.push(observed);
    } catch {
      incomplete = true;
    }
  }
  // Keep actionable positive evidence even if another process could not be read.
  if (processes.some(({ classification }) => classification === "suspicious"))
    throw new AuthProcessScanError({ status: "blocked", processes });
  if (incomplete) throw new AuthProcessScanError({ status: "unavailable" });
  return { status: "clear", processes };
}

/** Presence, permission errors and unverified old paths cannot authorize a takeover. */
function requireAbsentCanonicalDirectory(directory: string) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw unavailable();
  let ancestor = directory;
  for (;;) {
    const stat = lstatSync(ancestor, { throwIfNoEntry: false });
    if (stat) {
      if (ancestor === directory || !stat.isDirectory() || canonicalize(ancestor) !== ancestor)
        throw unavailable();
      return;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw unavailable();
    ancestor = parent;
  }
}

function pendingTakeover(root: string, pending: string[], original: string, successor: string) {
  if (pending.length === 0) return null;
  const prefix = `${pendingPrefix}${original}-${successor}-`;
  const name = pending[0]!;
  const timestamp = name.slice(prefix.length);
  if (pending.length !== 1 || !name.startsWith(prefix) || !/^\d+$/.test(timestamp))
    throw unavailable();
  return { marker: checkedMarker(root, name), timestamp };
}

export function antigravityProcessGroupGone(pgid: number) {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
    // Darwin may report EPERM while a member is exiting. Only ESRCH proves absence.
    if (code === "EPERM") return false;
    throw error;
  }
}

/** Settle an existing owner after a crash or an interrupted quit, without launching a CLI. */
export function reconcileExitedAntigravityAuthLease(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
) {
  if (process.platform !== "darwin") return;
  const home = path.join(userHome(environment), ".gemini");
  const stat = lstatSync(home, { throwIfNoEntry: false });
  if (!stat?.isDirectory() && !stat?.isSymbolicLink()) return;
  const authBase = canonicalize(home);
  dataDir = canonicalize(dataDir);
  const previous = readSharedSlotLease(dataDir, authBase);
  if (previous?.state !== "active" || !antigravityProcessGroupGone(previous.process.pgid)) return;

  const { root, unlock } = authLock(authBase, true);
  try {
    const { owners, pending } = entries(root);
    const owner = ownerPrefix + ownerKey(dataDir);
    if (owners.length !== 1 || owners[0] !== owner || pending.length) return;
    checkedMarker(root, owner);
    const lease = readSharedSlotLease(dataDir, authBase);
    if (lease?.state === "active" && antigravityProcessGroupGone(lease.process.pgid))
      retireSharedSlotLease(dataDir, lease, Date.now(), { busyTimeout: 0 });
  } finally {
    unlock();
  }
}

/** Explicit original-owner release. Preserve the marker until exit and retirement are proven. */
export function releaseAntigravityAuthOwnership(authBase: string, dataDir: string) {
  if (canonicalize(dataDir) !== dataDir) throw unavailable();
  const { root, unlock } = authLock(authBase);
  try {
    const owner = ownerPrefix + ownerKey(dataDir);
    const { owners, pending } = entries(root);
    if (pending.length || owners.length !== 1 || owners[0] !== owner) throw unavailable();
    const marker = checkedMarker(root, owner);
    const lease = readSharedSlotLease(dataDir, authBase);
    // An abandoned intent has no identity. Its same-ledger retirement is not
    // evidence that a different ledger can safely launch another process.
    if (!lease?.process || !antigravityProcessGroupGone(lease.process.pgid)) throw unavailable();
    if (lease.state === "active" && !retireSharedSlotLease(dataDir, lease)) throw unavailable();
    rmdirSync(marker);
  } finally {
    unlock();
  }
}

type TakeoverConfirmation = {
  oldDataDir: string;
  dataDir: string;
  oldDirectoryAbandoned: true;
  residualRiskAccepted: true;
};

function takeoverState(root: string, dataDir: string, oldDataDir: string) {
  if (canonicalize(dataDir) !== dataDir || oldDataDir === dataDir) throw unavailable();
  requireAbsentCanonicalDirectory(oldDataDir);
  const original = ownerKey(oldDataDir);
  const successor = ownerKey(dataDir);
  const oldOwner = ownerPrefix + original;
  const newOwner = ownerPrefix + successor;
  const { owners, pending } = entries(root);
  const inProgress = pendingTakeover(root, pending, original, successor);
  if (inProgress) {
    if (owners.some((name) => name !== newOwner)) throw unavailable();
  } else {
    if (owners.length !== 1 || owners[0] !== oldOwner) throw unavailable();
    checkedMarker(root, oldOwner);
  }
  return { original, successor, oldOwner, newOwner, inProgress };
}

type ControlSessions = Pick<SessionReaders, "antigravityControlExecutable">;

async function scanWithNativeExecutable(authBase: string, sessions: ControlSessions) {
  let executable: string;
  try {
    // Resolve under the lock using the same host overrides as the shared process.
    const candidate = sessions.antigravityControlExecutable();
    ({ executable } = await prepareAntigravityTerminalLaunch(candidate, () => 0));
  } catch {
    throw new AuthProcessScanError({ status: "unavailable" });
  }
  return scanAntigravityAuthProcesses(authBase, executable);
}

/** Local display evidence only. Takeover always scans again under its own lock. */
export async function previewAntigravityAuthTakeover(
  sessions: ControlSessions,
  authBase: string,
  dataDir: string,
  oldDataDir: string,
) {
  const { root, unlock } = authLock(authBase);
  try {
    const { original, inProgress } = takeoverState(root, dataDir, oldDataDir);
    const scan = await scanWithNativeExecutable(authBase, sessions).catch((error: unknown) => {
      if (error instanceof AuthProcessScanError) return error.scan;
      throw error;
    });
    return { oldDataDir, dataDir, owner: original, resuming: inProgress !== null, scan };
  } finally {
    unlock();
  }
}

/** Local takeover only. The two confirmations concern abandonment and residual risk. */
export async function takeOverAntigravityAuthOwnership(
  sessions: ControlSessions,
  authBase: string,
  dataDir: string,
  { oldDataDir, confirmation }: { oldDataDir: string; confirmation?: TakeoverConfirmation },
) {
  const { root, unlock } = authLock(authBase);
  try {
    const { original, successor, oldOwner, newOwner, inProgress } = takeoverState(
      root,
      dataDir,
      oldDataDir,
    );
    if (
      !inProgress &&
      (confirmation?.oldDirectoryAbandoned !== true ||
        confirmation.residualRiskAccepted !== true ||
        confirmation.oldDataDir !== oldDataDir ||
        confirmation.dataDir !== dataDir)
    )
      throw unavailable();

    const scan = await scanWithNativeExecutable(authBase, sessions);
    // The native signature check awaited under the lock. Recheck the directory before mutation.
    requireAbsentCanonicalDirectory(oldDataDir);
    if (canonicalize(dataDir) !== dataDir) throw unavailable();
    const timestamp = inProgress?.timestamp ?? Date.now();
    const marker =
      inProgress?.marker ??
      path.join(root, `${pendingPrefix}${original}-${successor}-${timestamp}`);
    const archive = path.join(root, `takeover-${original}-${timestamp}`);
    if (lstatSync(archive, { throwIfNoEntry: false })) throw unavailable();
    // Even a crash between the mutations leaves an exclusive marker. The
    // ledger- prefix also fences older versions that cannot resume a takeover.
    if (!inProgress) renameSync(checkedMarker(root, oldOwner), marker);
    putOwner(root, newOwner);
    renameSync(marker, archive);
    return { oldDataDir, dataDir, owner: original, scan };
  } finally {
    unlock();
  }
}
