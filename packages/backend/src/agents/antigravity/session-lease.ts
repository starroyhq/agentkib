import { mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireManagedSessionLease, acquirePortableFileLease } from "../../managed-session-lock";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityManagedRunner } from "./antigravity-managed-runner";

export function acquireAntigravitySessionLease(dataDir: string, sessionId: string): () => void {
  try {
    return acquireManagedSessionLease(dataDir, sessionId);
  } catch (error) {
    throw new AcpUndispatchedError(
      error instanceof Error && error.message === "session-managed-by-another-runtime"
        ? error.message
        : "session-unavailable",
    );
  }
}

export function acquireAntigravityDefaultLibraryLease(dataDir: string, fileId: string) {
  if (!/^\d+:\d+$/.test(fileId)) throw new AcpUndispatchedError("session-unavailable");
  try {
    const root = path.join(dataDir, "codex-managed");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return acquirePortableFileLease(
      path.join(root, `agy-library-${fileId.replace(":", "-")}.lock`),
    );
  } catch (error) {
    throw new AcpUndispatchedError(
      error instanceof Error && error.message === "session-managed-by-another-runtime"
        ? "session-open-elsewhere"
        : "session-unavailable",
    );
  }
}

/** Transfer an attached process's lease to its deletion only after native exit is proven. */
export class AntigravitySessionLease {
  #settleExit!: () => void;
  readonly #exit = new Promise<void>((resolve) => {
    this.#settleExit = resolve;
  });
  #exited = false;
  #retiring = false;

  constructor(private readonly unlock: () => void) {}

  confirmExit = () => {
    if (this.#exited) return;
    this.#exited = true;
    try {
      if (!this.#retiring) this.unlock();
    } finally {
      this.#settleExit();
    }
  };

  waitForExit() {
    return waitForAntigravityExit(this.#exit);
  }

  holdForExit() {
    if (this.#exited) return;
    this.#retiring = true;
    return {
      exited: this.#exit,
      release: () => {
        this.#retiring = false;
        if (this.#exited) this.unlock();
      },
    };
  }
}

/** A missing exit event leaves the lock with the process, even after the caller times out. */
export async function waitForAntigravityExit(exited: Promise<void | boolean>): Promise<boolean> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      exited.then((confirmed) => confirmed !== false),
      delay(2_500, false, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

export async function closeBoundAntigravityRunners(
  records: Iterable<{
    runner: AntigravityManagedRunner;
    lease?: AntigravitySessionLease;
  }>,
): Promise<void> {
  const closing = [...records].map(({ runner, lease }) => {
    if (runner.sharedLease) return waitForAntigravityExit(runner.closeShared().catch(() => false));
    runner.close();
    return lease?.waitForExit();
  });
  if ((await Promise.all(closing)).includes(false))
    console.warn("Antigravity shutdown: bound runner exit unconfirmed");
}

export async function connectAntigravityWithLease(
  dataDir: string,
  target: {
    sessionId: string | undefined;
    defaultLibraryId: string | null;
    defaultLibraryLeaseRoot?: string;
  },
  verify: () => void,
  ...args: Parameters<typeof AntigravityManagedRunner.connect>
) {
  const { sessionId, defaultLibraryId } = target;
  const releaseBinding = sessionId ? acquireAntigravitySessionLease(dataDir, sessionId) : undefined;
  let releaseLibrary: (() => void) | undefined;
  try {
    releaseLibrary = defaultLibraryId
      ? acquireAntigravityDefaultLibraryLease(
          target.defaultLibraryLeaseRoot ?? dataDir,
          defaultLibraryId,
        )
      : undefined;
  } catch (error) {
    releaseBinding?.();
    throw error;
  }
  if (!releaseBinding && !releaseLibrary)
    return { runner: await AntigravityManagedRunner.connect(...args) };
  const lease = new AntigravitySessionLease(() => {
    try {
      releaseBinding?.();
    } finally {
      releaseLibrary?.();
    }
  });
  const [executable, workspace, nativeId, env, publish, recover, revision, observe, options] = args;
  let ownsLease = true;
  try {
    verify();
    const runner = await AntigravityManagedRunner.connect(
      executable,
      workspace,
      nativeId,
      env,
      publish,
      recover,
      revision,
      observe,
      {
        ...options,
        lease: {
          release: lease.confirmExit,
          transfer: () => {
            ownsLease = false;
          },
        },
      },
    );
    return { runner, lease };
  } finally {
    if (ownsLease) lease.confirmExit();
  }
}

/** History projection for an older standalone CLI transport. */
export async function recoverUnboundAntigravityHistory(
  sessions: Pick<import("../../session-readers").SessionReaders, "antigravityReadHandoff">,
  nativeId: string,
) {
  const replay = await sessions.antigravityReadHandoff(nativeId).catch((error: unknown) => {
    // If the App appeared mid-turn, the resident reply is still usable.
    if (error instanceof Error && error.message === "session-open-elsewhere") return;
    throw error;
  });
  if (!replay) return;
  const events = replay.messages;
  if (events.length > 100_000) throw new Error("Antigravity history recovery limit exceeded");
  let bytes = 0;
  return events.map((event) => {
    const item = { ...event, turn_id: event.turn_id ?? event.id, ephemeral: false };
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > 16 * 1024 * 1024) throw new Error("Antigravity history recovery limit exceeded");
    return item;
  });
}
