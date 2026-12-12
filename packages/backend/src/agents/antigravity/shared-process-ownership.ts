import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { canonicalize } from "../../paths";
import { readSharedSlotLease, retireSharedSlotLease } from "../../sessions/shared-slot-leases";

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

function authLock(authBase: string) {
  if (process.platform !== "darwin" || canonicalize(authBase) !== authBase) throw unavailable();
  const root = path.join(authBase, ".agentkib");
  ensurePrivateDirectory(root);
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

export function acquireAntigravityAuthLease(authBase: string, dataDir: string) {
  if (canonicalize(dataDir) !== dataDir) throw unavailable();
  const { root, unlock } = authLock(authBase);
  try {
    const owner = ownerPrefix + ownerKey(dataDir);
    const { owners, pending } = entries(root);
    if (pending.length || owners.some((name) => name !== owner)) throw unavailable();
    putOwner(root, owner);
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  }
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

/** The caller supplies the exact former canonical data path and obtains explicit confirmation. */
export function takeOverAntigravityAuthOwnership(
  authBase: string,
  dataDir: string,
  { oldDataDir, confirmed }: { oldDataDir: string; confirmed: boolean },
) {
  if (confirmed !== true || canonicalize(dataDir) !== dataDir || oldDataDir === dataDir)
    throw unavailable();
  const { root, unlock } = authLock(authBase);
  try {
    requireAbsentCanonicalDirectory(oldDataDir);
    const original = ownerKey(oldDataDir);
    const successor = ownerKey(dataDir);
    const oldOwner = ownerPrefix + original;
    const newOwner = ownerPrefix + successor;
    const { owners, pending } = entries(root);
    const inProgress = pendingTakeover(root, pending, original, successor);
    let marker: string;
    let archive: string;
    if (inProgress) {
      if (owners.some((name) => name !== newOwner)) throw unavailable();
      marker = inProgress.marker;
      archive = path.join(root, `takeover-${original}-${inProgress.timestamp}`);
    } else {
      if (owners.length !== 1 || owners[0] !== oldOwner) throw unavailable();
      const timestamp = Date.now();
      marker = path.join(root, `${pendingPrefix}${original}-${successor}-${timestamp}`);
      archive = path.join(root, `takeover-${original}-${timestamp}`);
      if (lstatSync(archive, { throwIfNoEntry: false })) throw unavailable();
      // Even a crash between the two mutations leaves an exclusive marker.
      // The ledger- prefix also fences older versions that do not support resuming it.
      renameSync(checkedMarker(root, oldOwner), marker);
    }
    if (lstatSync(archive, { throwIfNoEntry: false })) throw unavailable();
    requireAbsentCanonicalDirectory(oldDataDir);
    putOwner(root, newOwner);
    renameSync(marker, archive);
  } finally {
    unlock();
  }
}
