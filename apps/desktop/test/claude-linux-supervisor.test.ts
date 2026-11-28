import childProcesses, { type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { spawnClaudeSupervisor } from "../../../packages/backend/src/agents/claude/claude-runner-supervisor";

it.skipIf(process.platform !== "linux")(
  "keeps the exit proof readable when terminate races natural exit",
  async () => {
    const supervisor = Object.assign(new EventEmitter(), {
      pid: 42,
      connected: true,
      send(message: unknown, callback: (error: Error | null) => void) {
        const error =
          message === "terminate"
            ? Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
            : null;
        callback(error);
        return !error;
      },
      disconnect() {
        supervisor.connected = false;
      },
    });
    const spawn = vi
      .spyOn(childProcesses, "spawn")
      .mockReturnValue(supervisor as unknown as ChildProcess);
    syncBuiltinESMExports();

    try {
      const child = spawnClaudeSupervisor("claude", [], {});
      supervisor.emit("message", { nativePid: 43 });
      await child.ready;
      const terminated = child.ownedProcessTree!.terminate();
      // The supervisor has exited, but its already written proof is still in the IPC buffer.
      if (supervisor.connected) supervisor.emit("message", "owned-tree-exited");
      supervisor.emit("close");
      await expect(terminated).resolves.toBeUndefined();
    } finally {
      spawn.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "confirms the supervised Claude tree exited after a detached grandchild was orphaned",
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agentkib-claude-supervisor-test-"));
    const launcher = `
      const child = require("node:child_process").spawn(process.execPath, [
        "-e", "setInterval(() => {}, 1000)"
      ], { detached: true, stdio: "ignore" });
      child.once("spawn", () => { console.log(child.pid); child.unref(); });
    `;
    const script = `
      const middle = require("node:child_process").spawn(process.execPath, [
        "-e", ${JSON.stringify(launcher)}
      ], { stdio: ["ignore", "pipe", "inherit"] });
      let descendant = "";
      middle.stdout.on("data", (data) => descendant += data);
      middle.on("close", (code) => {
        if (code !== 0) process.exit(1);
        process.stdout.write(descendant);
        setInterval(() => {}, 1000);
      });
    `;
    const child = spawnClaudeSupervisor(process.execPath, ["-e", script], {
      cwd: directory,
      env: { HOME: directory },
    });
    const output = createInterface({ input: child.stdout! });
    try {
      const [line] = await once(output, "line");
      const pid = Number(line);
      expect(pid).toBeGreaterThan(1);
      expect(existsSync(`/proc/${pid}`)).toBe(true);
      await child.ownedProcessTree!.terminate();
      expect(existsSync(`/proc/${pid}`)).toBe(false);
    } finally {
      output.close();
      await child.ownedProcessTree?.terminate();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps reading exit proof when the terminate write hits a closing supervisor",
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agentkib-claude-supervisor-test-"));
    const child = spawnClaudeSupervisor(
      process.execPath,
      ["-e", "process.stdin.once('data', () => process.exit(0)); console.log('ready');"],
      { cwd: directory, env: { HOME: directory } },
    );
    const output = createInterface({ input: child.stdout! });
    child.stdin!.on("error", () => undefined);
    try {
      expect((await once(output, "line"))[0]).toBe("ready");
      const send = vi.spyOn(child, "send").mockImplementation((message, ...args) => {
        expect(message).toBe("terminate");
        const callback = args.at(-1);
        if (typeof callback !== "function") throw new Error("Expected a terminate write callback");
        const error = Object.assign(new Error("IPC peer already closed"), { code: "EPIPE" });
        queueMicrotask(() => callback(error));
        return false;
      });
      const cleanup = child.ownedProcessTree!.terminate();
      child.stdin!.end("exit\n");
      await cleanup;
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      output.close();
      child.stdin!.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  10_000,
);
