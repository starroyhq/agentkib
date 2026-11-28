import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { spawnClaudeSupervisor } from "../../../packages/backend/src/agents/claude/claude-runner-supervisor";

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
