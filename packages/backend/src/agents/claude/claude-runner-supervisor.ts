import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createNativeProcessStopPort,
  windowsProcessTree,
  type NativeProcessStop,
} from "../../native-process";

export type ClaudeProcessTree = {
  terminate(child: ChildProcess, stop: NativeProcessStop): Promise<void>;
  exitObservation?(): "pending" | "exited" | null;
};
export type SupervisedClaudeChild = ChildProcess & {
  ownedProcessTree?: ClaudeProcessTree & { cleanup(): Promise<void> };
  ready?: Promise<void>;
  nativePid?: number;
};

const COMMAND_EXIT_TIMEOUT_MS = 5_000;
const supervisorEntry = "backend-claude-supervisor.cjs";

function supervisorPath(): string {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const packaged = path.join(directory, supervisorEntry);
  if (existsSync(packaged)) return packaged;
  return path.resolve(directory, "../../../../../apps/desktop/dist-electron", supervisorEntry);
}

function sendLaunch(child: ChildProcess, message: object) {
  child.send(message, (error) => {
    // A lost IPC channel makes cleanup unconfirmed. Let the supervisor drain its children.
    if (error && child.connected) child.disconnect();
  });
}

export function spawnClaudeSupervisor(
  executable: string,
  args: string[],
  options: SpawnOptions,
): SupervisedClaudeChild {
  const env = options.env ?? process.env;
  const child: SupervisedClaudeChild = spawn(process.execPath, [supervisorPath()], {
    cwd: options.cwd,
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    },
    stdio: ["pipe", "pipe", "ignore", "ipc"],
    windowsHide: true,
  });
  if (!child.pid) return child;
  let job: ReturnType<typeof windowsProcessTree> | undefined;
  try {
    // The wrapper waits for IPC before starting the CLI, including on a busy machine.
    if (process.platform === "win32") job = windowsProcessTree(child.pid);
  } catch (error) {
    child.once("error", () => undefined);
    child.kill("SIGKILL");
    throw error;
  }
  let proven = false;
  let closed = false;
  let started!: () => void;
  let failed!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    started = resolve;
    failed = reject;
  });
  void ready.catch(() => undefined);
  const exited = new Promise<void>((resolve) => {
    child.on("message", (message) => {
      if (message === "owned-tree-exited") proven = true;
      else if (
        message &&
        typeof message === "object" &&
        "nativePid" in message &&
        typeof message.nativePid === "number" &&
        Number.isSafeInteger(message.nativePid) &&
        message.nativePid > 1
      ) {
        child.nativePid = message.nativePid;
        started();
      }
    });
    child.once("close", () => {
      closed = true;
      failed(new Error("Claude supervisor exited before starting the CLI"));
      resolve();
    });
  });
  sendLaunch(child, { executable, args, env });
  const terminateSupervisor = createNativeProcessStopPort(
    (command: "terminate") => command,
    (command) =>
      child.send(command, () => {
        // A naturally exiting supervisor may already have sent proof.
      }),
  );
  return Object.assign(child, {
    ready,
    ownedProcessTree: {
      exitObservation: () => (closed ? (proven ? "exited" : null) : "pending"),
      cleanup() {
        return this.terminate(child, "cleanup");
      },
      async terminate(_target: ChildProcess, stop: NativeProcessStop) {
        if (job && !proven) {
          if (stop === "cleanup") await job.terminateAndConfirm();
          else await job.terminateWorkerAndConfirm(stop, this);
          proven = true;
        } else if (!closed && child.connected) {
          terminateSupervisor(stop, this, "terminate", () => {
            if (closed || !child.connected) throw new Error("owned process tree exit unconfirmed");
          });
        }
        let timer: ReturnType<typeof setTimeout>;
        try {
          await Promise.race([
            exited,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("owned process tree exit timed out")),
                COMMAND_EXIT_TIMEOUT_MS,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer!);
        }
        if (!proven) throw new Error("owned process tree exit unconfirmed");
      },
    },
  });
}
