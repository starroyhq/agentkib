import type { ChildProcess } from "node:child_process";

export class UnixProcessGroup {
  constructor(readonly processGroupId: number) {}

  static attach(child: ChildProcess): UnixProcessGroup {
    if (!child.pid) throw new Error("owned process has no PID");
    return new UnixProcessGroup(child.pid);
  }

  async terminate(child: ChildProcess): Promise<void> {
    let failure: unknown;
    try {
      process.kill(-this.processGroupId, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = error;
    }
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure ??= error;
    }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.off("close", onClose);
          reject(new Error("owned process group exit unconfirmed"));
        }, 2000);
        const onClose = () => {
          clearTimeout(timer);
          resolve();
        };
        child.once("close", onClose);
      }).catch((error: unknown) => {
        failure ??= error;
      });
    }
    if (failure) throw failure;
  }
}
