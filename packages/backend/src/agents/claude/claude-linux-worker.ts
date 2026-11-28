import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { nativeBindings } from "../../native-files";

const PR_SET_CHILD_SUBREAPER = 36;
const WAIT_NO_HANG = 1;
const WAIT_ALL_CHILDREN = 0x40000000; // Linux __WALL includes clone children.
const ECHILD = 10;
const EINTR = 4;
const DRAIN_TIMEOUT_MS = 2_000;

function readProcessFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
}

function signalAdoptedChildren(deadline: number) {
  const children = new Set<number>();
  for (const thread of readdirSync("/proc/self/task")) {
    if (performance.now() >= deadline) return;
    const listed = readProcessFile(`/proc/self/task/${thread}/children`);
    for (const value of listed?.trim().split(/\s+/) ?? []) {
      const pid = Number(value);
      if (Number.isSafeInteger(pid) && pid > 1) children.add(pid);
    }
  }

  for (const pid of children) {
    if (performance.now() >= deadline) return;
    const status = readProcessFile(`/proc/${pid}/status`);
    const parent = Number(/^PPid:\s*(\d+)$/m.exec(status ?? "")?.[1]);
    if (parent !== process.pid) continue;
    // The dedicated reaper owns these children and has no other waiters at
    // this point. Their PIDs cannot be reused before the next waitpid call.
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

/** Start before spawning Claude, in a dedicated process with no unrelated children. */
export function createLinuxClaudeSupervisor(): { drain(): Promise<void> } {
  if (process.platform !== "linux") throw new Error("Linux process supervisor is unavailable");
  const ffi = nativeBindings();
  const libc = ffi.load("libc.so.6");
  const prctl = libc.func(
    "int prctl(int operation, unsigned long first, unsigned long second, unsigned long third, unsigned long fourth)",
  );
  const waitpid = libc.func("int waitpid(int pid, void *status, int options)");
  if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0)
    throw new Error(`Cannot supervise Claude process descendants (${ffi.errno()})`);

  return {
    /** Invoke only after Node has reaped its direct Claude child. */
    async drain() {
      const deadline = performance.now() + DRAIN_TIMEOUT_MS;
      while (performance.now() < deadline) {
        const reaped = waitpid(-1, null, WAIT_NO_HANG | WAIT_ALL_CHILDREN);
        if (reaped > 0) continue;
        if (reaped < 0) {
          const code = ffi.errno();
          // Setsid and reparenting cannot escape the subreaper. Once the
          // kernel reports no children, there are no living descendants.
          if (code === ECHILD) return;
          if (code === EINTR) continue;
          throw new Error(`Cannot verify Claude process exit (${code})`);
        }
        // /proc enumeration can miss a child that exits or is reparented
        // during a read. It helps cleanup progress but cannot prove exit.
        signalAdoptedChildren(deadline);
        await delay(10);
      }
      throw new Error("Claude process descendants did not exit before the deadline");
    },
  };
}
