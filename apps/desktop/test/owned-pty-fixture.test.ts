import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ownFixturePtys, signalFixtureProcessGroups } from "./fixtures/owned-pty-fixture";
import { armProcessExit, waitForFixtureExit } from "./fixtures/process-exit-witness.mjs";

const ownerScript = fileURLToPath(new URL("./fixtures/owned-pty-test-owner.cjs", import.meta.url));
const posix = process.platform === "darwin" || process.platform === "linux";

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
        // its stdout with the fixture so the pipe stays open for all writers.
        const owner = spawn(process.execPath, [ownerScript], {
          stdio: ["ignore", "pipe", "inherit", "ipc"],
        });
        const scope = ownFixturePtys(root, owner.pid!);
        const output = createInterface({ input: owner.stdout! });
        const eof = once(owner.stdout!, "end");
        const ownerExited = once(owner, "exit");
        let group: number | undefined;
        let witness: Awaited<ReturnType<typeof armProcessExit>> | undefined;
        let resumeForCleanup = false;
        let shutdownConfirmed = false;
        try {
          const readySignal = AbortSignal.timeout(3_000);
          const [ownerReady] = await once(owner, "message", { signal: readySignal });
          expect(ownerReady).toEqual({ phase: "ready", pid: owner.pid });
          const launched = once(owner, "message", { signal: readySignal });
          const payloadReady = Promise.race([
            once(output, "line", { signal: readySignal }),
            new Promise<never>((_, reject) => {
              owner.on("message", (report: { phase: string }) => {
                if (report.phase === "child-exit" || report.phase === "launch-error") {
                  reject(
                    new Error(`Fixture command exited before readiness: ${JSON.stringify(report)}`),
                  );
                }
              });
            }),
          ]);
          owner.send(
            launch === "native"
              ? [process.execPath, scope.nativeCommand(process.execPath, [payload])]
              : ["/bin/sh", ["-c", `exec ${scope.command} "$1"`, "agentkib-fixture", payload]],
          );
          const [[command], [line]] = await Promise.all([launched, payloadReady]);
          expect(command.phase).toBe("launched");
          const started = JSON.parse(line) as { group: number; leader: number; leaf: number };
          group = started.group;
          witness = await armProcessExit({
            group,
            pids: [owner.pid!, command.pid, group, started.leader, started.leaf],
          });
          expect(
            witness.members.filter((member) => member.group === group).length,
          ).toBeGreaterThanOrEqual(4);
          expect(witness.members.every((member) => !member.state.startsWith("Z"))).toBe(true);
          if (suspendSupervisor) {
            process.kill(group, "SIGSTOP");
            resumeForCleanup = true;
          }
          const deadline = performance.now() + 2_000;
          owner.kill("SIGKILL");
          await waitForFixtureExit(witness, eof, deadline);
          shutdownConfirmed = true;
          resumeForCleanup = false;
        } finally {
          owner.kill("SIGKILL");
          await witness?.close();
          if (resumeForCleanup && group) {
            try {
              process.kill(group, "SIGCONT");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
          try {
            // Lease revocation is cleanup after a failed witness, not a condition
            // that can make the tested parent-death recovery succeed.
            if (!shutdownConfirmed) await scope.close();
          } finally {
            output.close();
            await ownerExited;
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

it.runIf(posix)(
  "reaps a blocked test fork when the runner dies without sending shutdown",
  async () => {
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
    const eof = once(runner.stdout!, "end");
    const runnerExited = once(runner, "exit");
    let forkPid: number | undefined;
    let witness: Awaited<ReturnType<typeof armProcessExit>> | undefined;
    let shutdownConfirmed = false;
    try {
      const [line] = await once(output, "line", { signal: AbortSignal.timeout(3_000) });
      forkPid = Number(line);
      expect(forkPid).toBeGreaterThan(1);
      witness = await armProcessExit({ pids: [forkPid] });
      expect(witness.members.every((member) => !member.state.startsWith("Z"))).toBe(true);
      const deadline = performance.now() + 2_000;
      runner.kill("SIGKILL");
      await waitForFixtureExit(witness, eof, deadline);
      shutdownConfirmed = true;
    } finally {
      runner.kill("SIGKILL");
      await witness?.close();
      if (forkPid && !shutdownConfirmed) {
        try {
          process.kill(forkPid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      output.close();
      await runnerExited;
    }
  },
);

it("continues signaling other groups after EPERM and classifies denied groups", () => {
  const calls: number[] = [];
  const denied = signalFixtureProcessGroups([11, 22, 33], "SIGTERM", (pid) => {
    calls.push(pid);
    if (pid === -11) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    if (pid === -22) throw Object.assign(new Error("already gone"), { code: "ESRCH" });
  });
  expect(calls).toEqual([-11, -22, -33]);
  expect(denied).toEqual([11]);
});

it.runIf(posix)("allows a SIGTERM handler to finish within the teardown deadline", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-slow-term-"));
  const scope = ownFixturePtys(root);
  const done = path.join(root, "slow-term-done");
  const started = path.join(root, "slow-term-started");
  const groups = path.join(root, "pty-lifetime.groups");
  const child = spawn(
    process.execPath,
    scope.nativeCommand(process.execPath, [
      "-e",
      `const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(started)},"started"); process.on("SIGTERM",()=>{setTimeout(()=>{fs.writeFileSync(${JSON.stringify(done)},"done"); process.exit(0)},800)}); setInterval(()=>{},1000);`,
    ]),
    { stdio: "ignore" },
  );
  try {
    const registrationDeadline = performance.now() + 2_000;
    while (
      (!existsSync(groups) || !existsSync(started)) &&
      performance.now() < registrationDeadline
    ) {
      await delay(20);
    }
    expect(existsSync(groups)).toBe(true);
    expect(existsSync(started)).toBe(true);
    const childClosed = once(child, "close");
    await scope.close();
    await childClosed;
    expect(existsSync(done)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    await scope.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(posix)("rejects a late registration after the closing gate is set", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-closing-gate-"));
  const scope = ownFixturePtys(root);
  const closing = path.join(root, "pty-lifetime.closing");
  const groups = path.join(root, "pty-lifetime.groups");
  writeFileSync(closing, "closing");
  const child = spawn(
    process.execPath,
    scope.nativeCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
    { stdio: "ignore" },
  );
  try {
    await once(child, "close");
    expect(existsSync(groups)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    await scope.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(posix)("does not signal a resurrected group at the production teardown call", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-reused-group-"));
  const groups = path.join(root, "pty-lifetime.groups");
  const signals: NodeJS.Signals[] = [];
  let birthReads = 0;
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid, signal) => {
    if (pid === -4242 && signal !== 0) signals.push(signal as NodeJS.Signals);
    return true;
  }) as typeof process.kill);
  const scope = ownFixturePtys(root, process.pid, () =>
    ++birthReads === 1 ? "birth-1" : "birth-2",
  );
  writeFileSync(groups, JSON.stringify({ group: 4242, pid: 4242, birth: "birth-1" }) + "\n");
  try {
    await scope.close();
    expect(birthReads).toBeGreaterThanOrEqual(2);
    expect(signals).toEqual([]);
  } finally {
    kill.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(posix)("retains a legacy group ledger with an explicit downgrade marker", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-legacy-groups-"));
  const scope = ownFixturePtys(root);
  const groups = path.join(root, "pty-lifetime.groups");
  const marker = path.join(root, "pty-lifetime.groups.legacy");
  writeFileSync(groups, "4242\n");
  try {
    await expect(scope.close()).rejects.toThrow("legacy group records");
    expect(existsSync(groups)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
