import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { macProcessExecutableIdentity } from "../../mac-owned-process-tree";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { canonicalize } from "../../paths";
import { prepareAntigravityControlLaunch } from "../acp/native-launch";
import { AntigravityAcp } from "./antigravity-acp";
import {
  AntigravitySharedProcess,
  type AntigravitySharedProcessHost,
  type AntigravitySharedProcessOptions,
} from "./shared-process";

const owners = new Map<string, AntigravitySharedProcess>();
const EXIT_GRACE_MS = 400;
const EXIT_CONFIRM_MS = 2_000;

function ensurePrivateDirectory(directory: string) {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0 ||
    canonicalize(directory) !== directory
  )
    throw new Error("session-unavailable");
}

export function acquireAntigravityAuthLease(authBase: string, dataDir: string) {
  if (process.platform !== "darwin" || canonicalize(authBase) !== authBase)
    throw new Error("session-unavailable");
  const root = path.join(authBase, ".agentkib");
  ensurePrivateDirectory(root);
  if (canonicalize(dataDir) !== dataDir) throw new Error("session-unavailable");
  const unlock = acquirePortableFileLease(path.join(root, "shared-acp.lock"));
  try {
    // The lock and ledger have one owner even after a crash releases the live lock.
    const owner = "ledger-" + createHash("sha256").update(dataDir).digest("hex");
    const owners = readdirSync(root).filter((name) => name.startsWith("ledger-"));
    if (owners.some((name) => name !== owner)) throw new Error("session-unavailable");
    ensurePrivateDirectory(path.join(root, owner));
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  }
}

function groupGone(pgid: number) {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
    // Darwin can report EPERM while an exiting member has not been reaped.
    // Keep waiting for positive absence; a persistent EPERM cannot release the lock.
    if (code === "EPERM") return false;
    throw error;
  }
}

export async function terminateOwnedAntigravityGroup(
  owned: { pid: number; pgid: number; startTime: string },
  executable: string,
) {
  if (owned.pid < 2 || owned.pgid !== owned.pid) return false;
  const signal = (name: NodeJS.Signals) => {
    const observed = macProcessExecutableIdentity(owned.pid);
    if (!observed) return groupGone(owned.pgid);
    if (observed.startTime !== owned.startTime) return true;
    if (observed.pgid !== owned.pgid || observed.executable !== executable) return false;
    try {
      process.kill(-owned.pgid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    return undefined;
  };
  const first = signal("SIGTERM");
  if (first !== undefined) return first;
  const deadline = performance.now() + EXIT_CONFIRM_MS;
  const grace = performance.now() + EXIT_GRACE_MS;
  let escalated = false;
  while (performance.now() < deadline) {
    if (groupGone(owned.pgid)) return true;
    if (!escalated && performance.now() >= grace) {
      escalated = true;
      const result = signal("SIGKILL");
      if (result === true) return true;
    }
    await delay(25, undefined, { ref: false });
  }
  return groupGone(owned.pgid);
}

const host: AntigravitySharedProcessHost = {
  lock: acquireAntigravityAuthLease,
  inspect(pid) {
    const identity = macProcessExecutableIdentity(pid);
    return identity ? { kind: "live", ...identity } : { kind: "gone" };
  },
  async terminate(owned, options) {
    // Recovery can signal an orphan only when the selected executable is still trusted.
    await prepareAntigravityControlLaunch(
      options.executable,
      options.launchRevision,
      options.environment,
    );
    return terminateOwnedAntigravityGroup(owned, options.executable);
  },
  now: Date.now,
  wait: (ms) => delay(ms),
  async spawn(options, slotDir, onExit, beforeLoginRetirement) {
    const { dataDir, authBase, executable, environment, launchRevision } = options;
    if (canonicalize(dataDir) !== dataDir) throw new Error("session-unavailable");
    ensurePrivateDirectory(path.join(dataDir, "antigravity"));
    ensurePrivateDirectory(path.join(dataDir, "antigravity", "shared-slots"));
    ensurePrivateDirectory(slotDir);
    const ticket = await prepareAntigravityControlLaunch(executable, launchRevision, environment);
    let confirmExit!: () => void;
    const exitConfirmed = new Promise<void>((resolve) => {
      confirmExit = resolve;
    });
    let childIdentity: ReturnType<typeof macProcessExecutableIdentity>;
    return AntigravityAcp.spawn(
      ticket,
      ["acp", "--gemini-dir", authBase, "--app-data-dir", path.relative(authBase, slotDir)],
      slotDir,
      environment,
      {
        timeout: 10_000,
        sharedSessions: {},
        beforeLoginRetirement,
        exitConfirmed,
        afterExit: () => {
          if (onExit()) confirmExit();
        },
        onSpawn: (_client, child) => {
          if (!child.pid) return;
          try {
            const observed = macProcessExecutableIdentity(child.pid);
            if (observed?.pgid === child.pid && observed.executable === executable)
              childIdentity = observed;
          } catch {
            // No identity means no group signal. Closing stdin still lets ACP exit.
          }
        },
        stopChild: (pid) => {
          if (!childIdentity || childIdentity.pid !== pid) return;
          void terminateOwnedAntigravityGroup(childIdentity, executable).catch(() => undefined);
        },
      },
    );
  },
};

/** There is one in-process owner per canonical auth root across provider instances. */
export function antigravitySharedProcess(options: AntigravitySharedProcessOptions) {
  if (
    process.platform !== "darwin" ||
    canonicalize(options.authBase) !== options.authBase ||
    canonicalize(options.executable) !== options.executable
  )
    throw new Error("session-unavailable");
  const previous = owners.get(options.authBase);
  if (previous) {
    if (
      previous.options.dataDir !== options.dataDir ||
      previous.options.bindingHostId !== options.bindingHostId ||
      previous.options.executable !== options.executable
    )
      throw new Error("session-unavailable");
    return previous;
  }
  const owner = new AntigravitySharedProcess(options, host);
  owners.set(options.authBase, owner);
  return owner;
}
