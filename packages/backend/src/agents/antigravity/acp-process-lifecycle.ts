import type { ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { windowsProcessTree, type WindowsProcessTree } from "../../native-process";

export type AcpProcessObservation = {
  pid: number | undefined;
  isAlive(): boolean;
  onExit(listener: () => void): void;
};

/** The leader can exit before the remaining members of its detached group. */
async function confirmGroupExit(pid: number, afterExit: () => void, shared: boolean) {
  const deadline = performance.now() + 2_000;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return afterExit();
      // Darwin can return EPERM while a shared group member is exiting.
      if (!shared || code !== "EPERM") return;
    }
    if (performance.now() >= deadline) return;
    await delay(25, undefined, { ref: false });
  }
}

type ProcessOptions = {
  afterExit?: () => void;
  stopChild?: (pid: number) => void;
  sharedSessions?: object;
};

/** Own only the launched process identity and its shutdown, without exposing streams. */
export class AcpProcessLifecycle {
  #tree?: WindowsProcessTree;

  readonly #child: ChildProcess;
  constructor(
    child: ChildProcess,
    private readonly options: ProcessOptions,
  ) {
    this.#child = child;
  }

  get pid() {
    return this.#child.pid;
  }

  watch(onError: (error: Error) => void, onClose: () => void): void {
    const child = this.#child;
    const options = this.options;
    child.on("error", onError);
    if (process.platform === "win32" && child.pid) {
      try {
        this.#tree = windowsProcessTree(child.pid);
      } catch (error) {
        onError(error as Error);
      }
    }
    if (options.afterExit) {
      const afterExit = options.afterExit;
      child.once("close", () => {
        onClose();
        if (!child.pid) afterExit();
        else if (process.platform !== "win32")
          void confirmGroupExit(
            child.pid,
            afterExit,
            process.platform === "darwin" && options.sharedSessions !== undefined,
          ).catch(() => undefined);
      });
    }
  }

  observe(): AcpProcessObservation {
    const child = this.#child;
    return {
      pid: child.pid,
      isAlive: () => child.exitCode === null && child.signalCode === null,
      onExit: (listener) => {
        child.once("exit", listener);
      },
    };
  }

  stop(): void {
    if (this.#tree) {
      const tree = this.#tree;
      this.#tree = undefined;
      if (this.options.afterExit) {
        void tree
          .terminateAndConfirm()
          .then(this.options.afterExit)
          .catch(() => tree.close());
      } else {
        tree.terminate();
        tree.close();
      }
    } else if (this.#child.pid && this.options.stopChild) {
      this.options.stopChild(this.#child.pid);
    } else if (this.#child.pid) {
      try {
        if (process.platform !== "win32") process.kill(-this.#child.pid, "SIGKILL");
        else this.#child.kill("SIGKILL");
      } catch {
        this.#child.kill("SIGKILL");
      }
    }
  }
}
