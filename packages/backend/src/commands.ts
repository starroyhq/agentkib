import type { ChildProcess } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import spawn from "cross-spawn";
import { windowsProcessTree, type NativeProcessTree } from "./native-process";
import { resolveCommand } from "./command-resolution";
import { currentTask } from "./task-executor";
export interface CommandOutput {
  bytes: Buffer;
  error: string;
  success: boolean;
  truncated: boolean;
  exitCode: number | null;
}
export class CommandTimeoutError extends Error {}
/** Drain both pipes without retaining unbounded output, and supervise the whole process group. */
export class Commands {
  #running = new Set<ChildProcess>();
  #trees = new Map<ChildProcess, NativeProcessTree>();
  #closed = false;
  close(): void {
    this.#closed = true;
    for (const child of this.#running) this.#kill(child);
  }
  async run(
    program: string,
    args: string[],
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      limit?: number;
      timeout?: number;
      allowFailure?: boolean;
      /** An exchange owns stdin and ends it after the final input frame. Output is still bounded. */
      input?: Buffer | ((stdin: Writable, stdout: Readable) => void);
      strictOutput?: boolean;
      terminateDescendantsOnExit?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<CommandOutput> {
    if (this.#closed) throw new Error("Backend command supervisor is closed");
    const task = currentTask();
    task?.checkpoint();
    const signal = options.signal ?? (task?.committing ? undefined : task?.signal);
    if (signal?.aborted) throw signal.reason;
    const timeout =
      task && !task.committing
        ? task.remainingMs(options.timeout ?? 15000)
        : (options.timeout ?? 15000);
    const limit = options.limit ?? 2 * 1024 * 1024;
    const environment = options.env ?? process.env;
    const executable =
      resolveCommand(program, environment, options.cwd ?? process.cwd()) ?? program;
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        cwd: options.cwd,
        env: environment,
        stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      this.#running.add(child);
      let supervisionError: unknown;
      if (process.platform === "win32" && options.terminateDescendantsOnExit && child.pid) {
        try {
          this.#trees.set(child, windowsProcessTree(child.pid));
        } catch (error) {
          supervisionError = error;
          child.kill("SIGKILL");
        }
      }
      const output: Buffer[] = [],
        errors: Buffer[] = [];
      let count = 0,
        errorCount = 0,
        truncated = false,
        expired = false,
        failure: string | null = null;
      const overflow = (maximum: number) => {
        if (!options.strictOutput || failure !== null) return;
        failure = `${program} output exceeds the ${maximum}-byte limit`;
        this.#kill(child);
      };
      child.stdout!.on("data", (chunk: Buffer) => {
        const room = Math.max(0, limit - count);
        if (chunk.length > room) {
          truncated = true;
          overflow(limit);
        }
        if (room) output.push(chunk.subarray(0, room));
        count += Math.min(room, chunk.length);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        const room = Math.max(0, 65536 - errorCount);
        if (chunk.length > room) overflow(65536);
        if (room) errors.push(chunk.subarray(0, room));
        errorCount += Math.min(room, chunk.length);
      });
      const abort = () => this.#kill(child);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timer = setTimeout(() => {
        expired = true;
        this.#kill(child);
      }, timeout);
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.#running.delete(child);
        this.#trees.get(child)?.close();
        this.#trees.delete(child);
      };
      child.once("error", (error) => {
        finish();
        reject(error);
      });
      child.once("exit", () => {
        if (options.terminateDescendantsOnExit) this.#kill(child);
      });
      child.once("close", (code) => {
        finish();
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        if (supervisionError !== undefined) {
          reject(supervisionError);
          return;
        }
        if (failure !== null) {
          reject(new Error(failure));
          return;
        }
        if (expired) {
          reject(new CommandTimeoutError(`${program} command timed out`));
          return;
        }
        const error = [...Buffer.concat(errors).toString("utf8").trim()].slice(0, 500).join("");
        const result = {
          bytes: Buffer.concat(output),
          error,
          success: code === 0,
          truncated,
          exitCode: code,
        };
        if (!result.success && !options.allowFailure)
          reject(new Error(`${program} command failed: ${error}`));
        else resolve(result);
      });
      if (options.input) {
        child.stdin!.on("error", () => {});
        try {
          if (typeof options.input === "function") options.input(child.stdin!, child.stdout!);
          else child.stdin!.end(options.input);
        } catch (error) {
          supervisionError = error;
          this.#kill(child);
        }
      }
    });
  }
  #kill(child: ChildProcess): void {
    if (!child.pid) return;
    if (process.platform === "win32") {
      const tree = this.#trees.get(child);
      if (tree) {
        tree.terminate();
        return;
      }
      // Commands may run with a deliberately isolated PATH. Resolve the Windows
      // cleanup executable independently so killing a CMD shim also kills its CLI.
      const systemRoot =
        process.env[
          Object.keys(process.env).find((key) => key.toLowerCase() === "systemroot") ?? "SystemRoot"
        ];
      const executable = systemRoot
        ? path.win32.join(systemRoot, "System32", "taskkill.exe")
        : "taskkill.exe";
      const killer = spawn(executable, ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => child.kill("SIGKILL"));
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
}
