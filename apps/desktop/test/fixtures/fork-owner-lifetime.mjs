// Loaded only by the desktop test setup. A fork can block its own event loop,
// so IPC disconnect alone cannot enforce its lifetime.
import { Worker, isMainThread, workerData } from "node:worker_threads";

if (isMainThread) {
  const installed = Symbol.for("agentkib.test.fork-owner-lifetime");
  if (typeof process.send === "function" && !process[installed]) {
    const owner = process.ppid;
    if (!process.connected || owner <= 1) process.kill(process.pid, "SIGKILL");
    process[installed] = new Worker(new URL(import.meta.url), { workerData: owner, execArgv: [] });
    process[installed].unref();
  }
} else if (Number.isSafeInteger(workerData)) {
  const checkOwner = () => {
    if (process.ppid === workerData) {
      try {
        // Windows may continue to report the original parent PID after exit.
        process.kill(workerData, 0);
        return;
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    process.kill(process.pid, "SIGKILL");
  };
  checkOwner();
  setInterval(checkOwner, 250);
}
