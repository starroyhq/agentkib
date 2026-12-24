import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ownFixturePtys } from "./fixtures/owned-pty-fixture";

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "isolated native test command",
  () => {
    it.each([
      { launch: "native", suspendSupervisor: false },
      { launch: "native", suspendSupervisor: true },
      { launch: "pty", suspendSupervisor: false },
      { launch: "pty", suspendSupervisor: true },
    ] as const)(
      "reaps the entire $launch group after owner death (supervisor suspended: $suspendSupervisor)",
      async ({ launch, suspendSupervisor }) => {
        const root = mkdtempSync(path.join(tmpdir(), "agentkib-owner-death-"));
        const payload = path.join(root, "payload.cjs");
        writeFileSync(
          payload,
          `
          const { spawn } = require("node:child_process");
          const group = process.ppid;
          const leader = process.pid;
          spawn(process.execPath, ["-e", \`
            console.log(JSON.stringify({ group: \${group}, leader: \${leader}, leaf: process.pid }));
            setInterval(() => {}, 1000);
          \`], { stdio: "inherit" });
          setInterval(() => {}, 1000);
          `,
        );
        // Pass the simulated owner PID into the lease after spawning, and share
        // its stdout with the fixture so "close" witnesses EOF from all peers.
        const owner = spawn(
          process.execPath,
          [
            "-e",
            `process.once("message", ([file, args]) => {
              require("node:child_process").spawn(file, args, {
                detached: true, stdio: ["ignore", 1, 2]
              });
            }); setInterval(() => {}, 1000);`,
          ],
          { stdio: ["ignore", "pipe", "inherit", "ipc"] },
        );
        const scope = ownFixturePtys(root, owner.pid!);
        const output = createInterface({ input: owner.stdout! });
        const deadline = new AbortController();
        const done = once(owner, "close");
        let group: number | undefined;
        let resumeForCleanup = false;
        try {
          owner.send(
            launch === "native"
              ? [process.execPath, scope.nativeCommand(process.execPath, [payload])]
              : ["/bin/sh", ["-c", scope.command + " " + JSON.stringify(payload)]],
          );
          const [line] = await once(output, "line", { signal: AbortSignal.timeout(3_000) });
          const started = JSON.parse(line) as { group: number; leader: number; leaf: number };
          group = started.group;
          const members = [group, started.leader, started.leaf];
          for (const pid of members) process.kill(pid, 0);
          if (suspendSupervisor) {
            process.kill(group, "SIGSTOP");
            resumeForCleanup = true;
          }
          owner.kill("SIGKILL");
          await Promise.race([
            done,
            delay(2_000, undefined, { signal: deadline.signal }).then(() => {
              throw new Error("Fixture group kept running two seconds after owner death");
            }),
          ]);
          resumeForCleanup = false;
          await scope.close();
          for (const pid of members) {
            expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
          }
        } finally {
          deadline.abort();
          owner.kill("SIGKILL");
          // On a broken implementation, the suspended supervisor is still
          // the verified group leader. Resume it and let the lease reap it.
          if (resumeForCleanup && group) {
            try {
              process.kill(group, "SIGCONT");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
          try {
            await scope.close();
          } finally {
            output.close();
            rmSync(root, { recursive: true, force: true });
          }
        }
      },
    );

    it.each([
      { failure: "none", ran: true, result: [23, null] },
      { failure: "before-ready", ran: false, result: [1, null] },
      { failure: "after-ready", ran: true, result: [1, null] },
      { failure: "supervisor-exit", ran: true, result: [1, null] },
      { failure: "caller-exit", ran: true, result: [46, null] },
    ] as const)(
      "drains descendants with a watchdog failure of $failure",
      async ({ failure, ran, result }) => {
        const root = mkdtempSync(path.join(tmpdir(), "agentkib-watchdog-test-"));
        const scope = ownFixturePtys(root);
        const marker = path.join(root, "watchdog-exit");
        const started = path.join(root, "started");
        const natural = path.join(root, "descendant-outlasted-cleanup");
        const preload = path.join(root, "watchdog-injection.cjs");
        const native = path.join(root, "native.cjs");
        const descendant = path.join(root, "descendant.cjs");
        writeFileSync(
          preload,
          `
        const mode = ${JSON.stringify(failure)};
        const role = process.argv[2];
        if (mode === "before-ready" && role === "--watch-command") {
          require("node:child_process").execFileSync = () => { throw new Error("watchdog identity unavailable"); };
        }
        if (
          (mode === "after-ready" && role === "--watch-command") ||
          (mode === "supervisor-exit" && role === "--supervise-command") ||
          (mode === "caller-exit" && role === "--command")
        ) {
          require("node:fs").watch(${JSON.stringify(root)}, (_, name) => {
            if (name === "watchdog-exit") process.exit(46);
          });
        }
      `,
        );
        writeFileSync(
          descendant,
          `
        process.on("SIGHUP", () => {});
        process.send("ready");
        process.disconnect();
        setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(natural)}, "ran"), 2_500);
      `,
        );
        writeFileSync(
          native,
          `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(started)}, "ran");
        const child = require("node:child_process").fork(${JSON.stringify(descendant)});
        child.once("message", () => {
          if (${JSON.stringify(failure)} !== "none") {
            fs.writeFileSync(${JSON.stringify(marker)}, "stop");
            setTimeout(() => process.exit(23), 1_000);
          } else {
            process.exit(23);
          }
        });
      `,
        );
        const child = spawn(process.execPath, scope.nativeCommand(process.execPath, [native]), {
          cwd: root,
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
        });
        child.stdout?.resume();
        const done = once(child, "close");
        try {
          expect(await done).toEqual(result);
          expect(existsSync(started)).toBe(ran);
          expect(existsSync(natural)).toBe(false);
        } finally {
          try {
            await scope.close();
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }
      },
    );
  },
);

it("reaps a blocked test fork when the runner dies without sending shutdown", async () => {
  const guard = new URL("./fixtures/fork-owner-lifetime.mjs", import.meta.url).href;
  const runner = spawn(
    process.execPath,
    [
      "-e",
      `
      const fork = require("node:child_process").spawn(process.execPath, [
        "--import", process.argv[1], "-e",
        "console.log(process.pid); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);"
      ], { stdio: ["ignore", 1, 2, "ipc"] });
      fork.on("exit", (code) => { process.exitCode = code; });
      `,
      guard,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const output = createInterface({ input: runner.stdout! });
  const deadline = new AbortController();
  const done = once(runner, "close");
  let forkPid: number | undefined;
  let closed = false;
  try {
    const [line] = await once(output, "line", { signal: AbortSignal.timeout(3_000) });
    forkPid = Number(line);
    expect(forkPid).toBeGreaterThan(1);
    process.kill(forkPid, 0);
    runner.kill("SIGKILL");
    await Promise.race([
      done,
      delay(2_000, undefined, { signal: deadline.signal }).then(() => {
        throw new Error("Test fork survived its runner for two seconds");
      }),
    ]);
    closed = true;
    expect(() => process.kill(forkPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    deadline.abort();
    runner.kill("SIGKILL");
    if (forkPid && !closed) {
      try {
        process.kill(forkPid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    output.close();
    await done;
  }
});
