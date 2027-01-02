import { userInfo } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { macProcessExecutableIdentity, macProcessObservation } from "../../mac-owned-process-tree";
import { canonicalize } from "../../paths";
import { prepareAntigravityControlLaunch } from "../acp/native-launch";
import { traceAntigravityFrame } from "./admission-trace";
import { AntigravitySharedWriterDomain } from "./antigravity-writer";
import { prepareSharedWriteEvidence } from "./shared-write-evidence";
import { AntigravityAcp, AcpUndispatchedError } from "./antigravity-acp";
import { prepareAntigravitySlotCredential } from "./auth-supply";
import {
  acquireAntigravityAuthOwnershipLease,
  antigravityProcessGroupGone,
  ensurePrivateDirectory,
  scanAntigravityAuthProcesses,
} from "./shared-process-ownership";
import {
  AntigravitySharedProcess,
  type AntigravitySharedProcessHost,
  type AntigravitySharedProcessOptions,
} from "./shared-process";

export { acquireAntigravityAuthLease } from "./shared-process-ownership";

const owners = new Map<string, AntigravitySharedProcess>();
const writerDomain = new AntigravitySharedWriterDomain();
export function holdAntigravitySharedWriterConflict() {
  writerDomain.holdConflict();
}

const EXIT_GRACE_MS = 400;
const EXIT_CONFIRM_MS = 2_000;

export async function terminateOwnedAntigravityGroup(
  owned: { pid: number; pgid: number; startTime: string },
  executable: string,
) {
  if (owned.pid < 2 || owned.pgid !== owned.pid) return false;
  const signal = (name: NodeJS.Signals) => {
    const observed = macProcessExecutableIdentity(owned.pid);
    if (!observed) return antigravityProcessGroupGone(owned.pgid);
    // A PID reused by a different process is already fenced. Do not signal it,
    // and treat the owned process as safely gone for the caller's settlement.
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
    if (antigravityProcessGroupGone(owned.pgid)) return true;
    if (!escalated && performance.now() >= grace) {
      escalated = true;
      const result = signal("SIGKILL");
      if (result === true) return true;
    }
    await delay(25, undefined, { ref: false });
  }
  return antigravityProcessGroupGone(owned.pgid);
}

const host: AntigravitySharedProcessHost = {
  lock: acquireAntigravityAuthOwnershipLease,
  scanOwnership: scanAntigravityAuthProcesses,
  groupGone: antigravityProcessGroupGone,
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
  prepareWriteTarget: (options, slot) =>
    prepareSharedWriteEvidence(options.environment, slot, options.authBase),
  sampleRetiredWriteDomain: () => writerDomain.sample(() => false),
  wait: (ms, signal) => delay(ms, undefined, { signal }),
  async spawn(options, slotDir, lifecycle, beforeLoginRetirement) {
    const { dataDir, authBase, executable, environment, launchRevision } = options;
    if (canonicalize(dataDir) !== dataDir) throw new Error("session-unavailable");
    const ticket = await prepareAntigravityControlLaunch(
      executable,
      launchRevision,
      environment,
      lifecycle.signature,
    );
    const beforeSupply = await writerDomain.sample(() => false);
    beforeSupply();
    lifecycle.assertOwnership();
    ensurePrivateDirectory(path.join(dataDir, "antigravity"));
    ensurePrivateDirectory(path.join(dataDir, "antigravity", "shared-slots"));
    ensurePrivateDirectory(slotDir);
    const credential = prepareAntigravitySlotCredential(authBase, slotDir);
    lifecycle.ownCredentialCleanup(credential.cleanup);
    if (!credential.supply()) throw new AcpUndispatchedError("antigravity-login-required");
    const assertWriter = await writerDomain.sample(() => false);
    assertWriter();
    lifecycle.beforeSpawn();
    assertWriter();
    let childIdentity: ReturnType<typeof macProcessExecutableIdentity>;
    return AntigravityAcp.spawn(
      ticket,
      ["acp", "--gemini-dir", authBase, "--app-data-dir", path.relative(authBase, slotDir)],
      slotDir,
      childEnvironment(environment),
      {
        timeout: 10_000,
        sharedSessions: {},
        traceRequest: traceAntigravityFrame,
        observeD4Write: options.observeD4Write,
        async checkSharedWriteDomain() {
          const expected = childIdentity;
          const current = () => {
            if (!expected) return false;
            try {
              const observed = macProcessObservation(expected.pid);
              return (
                observed?.startTime === expected.startTime &&
                observed.pgid === expected.pgid &&
                observed.executable === expected.executable &&
                observed.uid === process.geteuid?.()
              );
            } catch {
              return false;
            }
          };
          const assertWriter = await writerDomain.sample(
            (pid, program) => pid === expected?.pid && program === expected.executable && current(),
          );
          return () => {
            assertWriter();
            if (!current()) throw new AcpUndispatchedError("writer-ownership-unverified");
          };
        },
        beforeLoginRetirement,
        ownLoginRelease: lifecycle.ownLoginRelease,
        loginEnvironment: environment,
        beforeProcessStart: lifecycle.beforeProcessStart,
        afterExit: lifecycle.onExit,
        onSpawn: (_client, child) => {
          // afterExit is supplied to ACP so settlement waits for group-exit
          // confirmation rather than racing the child's individual close event.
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

// The sandbox needs HOME. A temporary host HOME can hide the macOS login keychain.
// Keep the login gate and the explicit Gemini and slot roots scoped to the host.
function childEnvironment(environment: NodeJS.ProcessEnv) {
  const inherited: NodeJS.ProcessEnv = { ...environment, HOME: userInfo().homedir };
  for (const key of ["USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "GEMINI_HOME"])
    delete inherited[key];
  return inherited;
}

/** There is one in-process owner per canonical auth root across provider instances. */
export function antigravitySharedProcess(
  options: AntigravitySharedProcessOptions,
): AntigravitySharedProcess;
export function antigravitySharedProcess(
  options: AntigravitySharedProcessOptions,
  mode: "existing" | undefined,
): AntigravitySharedProcess | undefined;
export function antigravitySharedProcess(
  options: AntigravitySharedProcessOptions,
  mode?: "existing",
) {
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
  if (mode === "existing") return;
  const owner = new AntigravitySharedProcess(options, host);
  owners.set(options.authBase, owner);
  return owner;
}

/** Includes shared connections opened for history before a control provider was created. */
export async function closeAntigravitySharedProcesses(dataDir: string) {
  if (!owners.size) return;
  const directory = canonicalize(dataDir);
  await Promise.all(
    [...owners].map(async ([authBase, owner]) => {
      if (owner.options.dataDir !== directory) return;
      if (await owner.close()) owners.delete(authBase);
      else console.warn("Antigravity shutdown: shared process retirement unconfirmed");
    }),
  );
}
