import { setTimeout as delay } from "node:timers/promises";
import { acquireManagedSessionLease } from "../../managed-session-lock";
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
  sessionId: string | undefined,
  verify: () => void,
  ...args: Parameters<typeof AntigravityManagedRunner.connect>
) {
  if (!sessionId) return { runner: await AntigravityManagedRunner.connect(...args) };
  const lease = new AntigravitySessionLease(acquireAntigravitySessionLease(dataDir, sessionId));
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
