import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  windowsProcessTree,
  type WindowsProcessTree,
} from "../../../../packages/backend/src/native-process";

const launcher = `
const { spawn } = require("node:child_process");
// The test owner releases this gate only after the kernel assigns us to its Job.
process.once("message", ({ executable, args }) => {
  const command = spawn(executable, args, { stdio: "inherit", windowsHide: true });
  const finish = (code) => {
    process.exitCode = code ?? 1;
    if (process.connected) process.disconnect();
  };
  command.once("error", (error) => {
    process.stderr.write(error.message + "\\n");
    finish(1);
  });
  command.once("exit", finish);
});
`;

export async function spawnWindowsJobCommand(executable: string, args: readonly string[]) {
  const child = spawn(process.execPath, ["-e", launcher], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let job: WindowsProcessTree | undefined;
  try {
    await once(child, "spawn");
    if (!child.pid) throw new Error("Test command launcher has no process ID");
    job = windowsProcessTree(child.pid);
    await new Promise<void>((resolve, reject) => {
      child.send({ executable, args }, (error) => (error ? reject(error) : resolve()));
    });
  } catch (error) {
    if (job) job.close();
    else child.kill();
    await closed;
    throw error;
  }
  const ownedJob = job;
  let closing: Promise<void> | undefined;
  return {
    child,
    close: () =>
      (closing ??= (async () => {
        try {
          await ownedJob.terminateAndConfirm();
        } finally {
          ownedJob.close();
          await closed;
        }
      })()),
  };
}
