import { spawn } from "node:child_process";
import { createLinuxClaudeSupervisor } from "./claude-linux-worker";

type Launch = { executable: string; args: string[]; env: NodeJS.ProcessEnv };

function finish(code: number) {
  process.exitCode = code;
  if (process.connected) process.disconnect();
}

process.once("message", (launch: Launch) => {
  void run(launch).catch(() => finish(1));
});

async function run({ executable, args, env }: Launch) {
  const containment = process.platform === "linux" ? createLinuxClaudeSupervisor() : undefined;
  // The native CLI receives the protocol pipes but never inherits the proof channel.
  const child = spawn(executable, args, {
    env,
    stdio: [0, 1, 2],
    detached: process.platform === "linux",
    windowsHide: true,
  });
  child.once("spawn", () => {
    if (process.connected)
      process.send!({ nativePid: child.pid }, (error) => {
        if (error) stop();
      });
  });
  const stop = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // The parent's deadline covers failure to exit.
    }
  };
  const onMessage = (message: unknown) => {
    if (message === "terminate") stop();
  };
  process.on("message", onMessage);
  process.once("disconnect", stop);
  const code = await new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
    child.once("error", () => resolve(1));
  });
  process.off("message", onMessage);
  process.off("disconnect", stop);
  if (containment) {
    await containment.drain();
    if (process.connected)
      await new Promise<void>((resolve, reject) => {
        process.send!("owned-tree-exited", (error) => (error ? reject(error) : resolve()));
      });
  }
  finish(code);
}
