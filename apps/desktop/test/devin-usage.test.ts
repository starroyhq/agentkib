// @vitest-environment node
import childProcesses from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  devinLimitReset,
  devinUsageWindows,
  readDevinUsage,
} from "../../../packages/backend/src/agents/devin/devin-usage";
import * as runtimeDiagnostics from "../../../packages/backend/src/local-runtime-activity";
import { ownFixturePtys } from "./fixtures/owned-pty-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  const results = await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  const errors = results
    .filter((result) => result.status === "rejected")
    .map(({ reason }) => reason);
  if (errors.length) throw new AggregateError(errors, "Devin PTY fixture cleanup failed");
});

// What Devin CLI 3000.12.59 printed in its terminal: the status line it shows from the start,
// then the panel `/usage` answers with (a Max plan has a weekly window only).
const STATUS_LINE =
  "\r\u001b[11A\u001b[6B\r\u001b[1C\u001b[38;2;124;124;124mMax · 34% remaining (resets in 5d 22h)\u001b[7B\r\u001b[67C";
const PANEL =
  "\r\u001b[3A\u001b[J \u001b[1mUsage\u001b[0m\r\n \u001b[38;2;124;124;124mWeekly\u001b[0m  ■■■■■■■■■■■■■\u001b[38;2;124;124;124m■■■■■■■\u001b[0m  66% used  \u001b[38;2;124;124;124m· resets Nov 22, 4:00 PM (UTC+8)\u001b[0m\r\n\r\n \u001b[38;2;124;124;124mNo usage yet in this session.\u001b[0m\r\n";
const NOW = Date.UTC(2026, 10, 16, 9, 0);
const hit = (message: string) => ({ resetsAt: null, kind: null, scope: null, message });

describe("Devin's /usage panel", () => {
  it("reads each window with when it resets, and nothing from the status line", () => {
    expect(devinUsageWindows(STATUS_LINE, NOW)).toEqual([]);
    expect(devinUsageWindows(STATUS_LINE + PANEL, NOW)).toEqual([
      { label: "Weekly", usedPercent: 66, resetsAt: Date.UTC(2026, 10, 22, 8, 0) },
    ]);
  });

  it.each([
    // Devin prints no year: the next such time, also across the new year.
    [
      "Daily  ■■■■  100% used  · resets Jan 2, 9:30 AM (UTC-5)",
      Date.UTC(2026, 11, 30, 12),
      Date.UTC(2027, 0, 2, 14, 30),
    ],
    ["Daily  ■■  100% used  · resets Nov 16, 12:05 AM (UTC)", NOW, Date.UTC(2026, 10, 16, 0, 5)],
    [
      "Weekly  ■■  40% used  · resets Nov 18, 11:15 PM (UTC+5:30)",
      NOW,
      Date.UTC(2026, 10, 18, 17, 45),
    ],
    [
      "Billing cycle  ■■  12% used  · resets Dec 1, 8:00 AM (UTC+0)",
      NOW,
      Date.UTC(2026, 11, 1, 8, 0),
    ],
    // Without an offset, the time is this computer's.
    ["Daily  ■■  100% used  · resets Nov 17, 1:00 PM", NOW, new Date(2026, 10, 17, 13).getTime()],
  ])("reads %j", (line, now, resetsAt) => {
    expect(devinUsageWindows(`${line}\n`, now)).toEqual([expect.objectContaining({ resetsAt })]);
  });

  it.each([
    "Weekly  ■■  66% used  · resets Feb 30, 4:00 PM (UTC+8)",
    "Weekly  ■■  66% used  · resets Nov 22, 13:00 PM (UTC+8)",
    "Weekly  ■■  66% used",
    "No quota data available.",
  ])("reads nothing from %j", (line) => {
    expect(devinUsageWindows(line, NOW)).toEqual([]);
  });

  const windows = [
    { label: "Daily", usedPercent: 100, resetsAt: NOW + 3_600_000 },
    { label: "Weekly", usedPercent: 81, resetsAt: NOW + 5 * 86_400_000 },
  ];
  it("takes the window Devin's message names", () => {
    expect(
      devinLimitReset(windows, hit("Your daily usage quota has been exhausted. Visit …")),
    ).toEqual({ resetsAt: NOW + 3_600_000, kind: null });
    expect(
      devinLimitReset(windows, hit("Your weekly usage quota has been exhausted. Visit …")),
    ).toEqual({ resetsAt: NOW + 5 * 86_400_000, kind: "weekly" });
    // A window the panel does not list is not guessed at.
    expect(
      devinLimitReset(windows.slice(1), hit("Your daily usage quota has been exhausted.")),
    ).toBe(null);
  });

  it("otherwise takes the used-up window that resets last, as for Codex", () => {
    expect(devinLimitReset(windows, hit("Quota exhausted"))).toEqual({
      resetsAt: NOW + 3_600_000,
      kind: null,
    });
    expect(
      devinLimitReset(
        [...windows, { label: "Weekly", usedPercent: 100, resetsAt: NOW + 2 * 86_400_000 }],
        hit("Usage limit reached"),
      ),
    ).toEqual({ resetsAt: NOW + 2 * 86_400_000, kind: "weekly" });
    expect(devinLimitReset(windows.slice(1), hit("Rate limited: Too many requests"))).toBeNull();
  });
});

/**
 * A stand-in for Devin's interactive CLI in a pseudo-terminal: it marks itself idle as Devin
 * does (OSC 7501), answers `/usage` typed and then entered, and logs the keys it got.
 */
function fakeRepl(
  mode: "panel" | "silent" | "logged-out" | "logged-out-start" | "held",
  ownerPid?: number,
) {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-devin-usage-"));
  const ptys = ownFixturePtys(root, ownerPid);
  const close = async () => {
    await ptys.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  const log = path.join(root, "keys.log");
  writeFileSync(
    path.join(root, "repl.mjs"),
    `import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const log = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n");
// The terminal adds a carriage return to each line feed, also to Devin's own "\\r\\n".
const out = (text) => process.stdout.write(text);
writeFileSync(${JSON.stringify(path.join(root, "pid"))}, String(process.pid));
log("start " + process.stdin.isTTY + " " + process.stdout.columns);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const mode = ${JSON.stringify(mode)};
if (mode === "held") {
  const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(path.join(root, "descendant"))}, String(descendant.pid));
  setTimeout(() => process.exit(0), 8_000);
}
if (mode === "logged-out-start") {
  process.stdout.write(" Not logged in.\\n", () => process.exit(0));
}
else if (mode !== "silent") out(${JSON.stringify(STATUS_LINE)} + "\\u001b]7501;state=idle:app=devin\\u001b\\\\");
let typed = "";
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  log("keys " + JSON.stringify(text));
  if (text !== "\\r") {
    // A burst that ends in Enter is a paste: it adds a line, it runs nothing.
    typed = text.includes("\\r") ? "" : typed + text;
    return;
  }
  if (typed === "/usage")
    setTimeout(() => out(mode === "logged-out" ? " Not logged in.\\n" : ${JSON.stringify(PANEL)}), 100);
  typed = "";
});
process.on("SIGHUP", () => process.exit(0));
`,
  );
  const executable = path.join(root, "devin");
  writeFileSync(executable, `#!/bin/sh\nexec ${ptys.command} "$(dirname "$0")/repl.mjs"\n`);
  chmodSync(executable, 0o755);
  const keys = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  const alive = () => {
    try {
      process.kill(Number(readFileSync(path.join(root, "pid"), "utf8")), 0);
      return true;
    } catch {
      return false;
    }
  };
  return { root, executable, keys, alive, close };
}

const ended = async (alive: () => boolean) => {
  for (let attempt = 0; attempt < 100 && alive(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  return !alive();
};

function fakeTerminal() {
  const terminal = new childProcesses.ChildProcess();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.assign(terminal, { stdin, stdout });
  const spawn = vi.spyOn(childProcesses, "spawn").mockReturnValue(terminal);
  syncBuiltinESMExports();
  return {
    terminal,
    stdin,
    stdout,
    restore: () => {
      spawn.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

// The fake CLI fixtures start Node in macOS's BSD `script` or Linux's util-linux `script`.
describe.runIf(["darwin", "linux"].includes(process.platform))(
  "reading /usage",
  { timeout: 20_000 },
  () => {
    it.each([
      "pass",
      "failure",
      "timeout",
      "owner crash",
      "REPL crash",
      "supervisor crash",
    ] as const)("releases the test REPL and its descendant on %s", async (scenario) => {
      const owner =
        scenario === "owner crash"
          ? childProcesses.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
              stdio: "pipe",
            })
          : undefined;
      const ownerExited = owner && once(owner, "close");
      const devin = fakeRepl("held", owner?.pid);
      // No PTY is needed to exercise the out-of-band guard or the independently owned group.
      const child = childProcesses.spawn(devin.executable, [], {
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const exited = once(child, "close");
      try {
        await once(child.stdout!, "data", { signal: AbortSignal.timeout(3_000) });
        const replPid = Number(readFileSync(path.join(devin.root, "pid"), "utf8"));
        const descendant = Number(readFileSync(path.join(devin.root, "descendant"), "utf8"));
        expect(replPid).toBeGreaterThan(1);
        expect(descendant).toBeGreaterThan(1);
        process.kill(descendant, 0);
        if (scenario === "owner crash") {
          owner!.kill("SIGKILL");
          await ownerExited;
        } else if (scenario === "REPL crash") {
          process.kill(replPid, "SIGKILL");
        } else if (scenario === "supervisor crash") {
          child.kill("SIGKILL");
        } else {
          const failure = new Error("synthetic test assertion");
          const timeout = AbortSignal.abort(new Error("synthetic test timeout"));
          const attempt = async () => {
            try {
              if (scenario === "failure") throw failure;
              if (scenario === "timeout") timeout.throwIfAborted();
            } finally {
              await devin.close();
            }
          };
          if (scenario === "pass") await attempt();
          else
            await expect(attempt()).rejects.toBe(scenario === "failure" ? failure : timeout.reason);
        }
        await expect.poll(() => child.exitCode ?? child.signalCode).not.toBeNull();
        await expect
          .poll(() => {
            try {
              process.kill(descendant, 0);
              return true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
              return false;
            }
          })
          .toBe(false);
      } finally {
        owner?.stdin.end();
        // Test-owned emergency bound even if the guard implementation regresses.
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        await Promise.all([exited, ownerExited]);
      }
    });

    it("preserves a supervised native command's exit code and drains its group", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "agentkib-devin-usage-"));
      const scope = ownFixturePtys(root);
      cleanups.push(async () => {
        await scope.close();
        rmSync(root, { recursive: true, force: true });
      });
      const child = childProcesses.spawn(
        process.execPath,
        scope.nativeCommand(process.execPath, ["-e", 'process.stdout.write("finished");']),
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const exited = once(child, "close");
      const output: Buffer[] = [];
      child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
      expect(await exited).toEqual([0, null]);
      expect(Buffer.concat(output).toString()).toBe("finished");
      await scope.close();
    });

    it("types /usage in Devin's terminal once it is idle, reads the panel and closes it", async () => {
      const devin = fakeRepl("panel");
      const windows = await readDevinUsage(devin.executable, devin.root, { ...process.env });
      expect(windows).toEqual([expect.objectContaining({ label: "Weekly", usedPercent: 66 })]);
      // Enter apart from the text, as a key press; the terminal has a size.
      expect(devin.keys()).toContain('start true 120\nkeys "/usage"\nkeys "\\r"\n');
      expect(await ended(devin.alive)).toBe(true);
    });

    it("reads the final panel when the child exits before stdout drains", async () => {
      const { terminal, stdin, stdout, restore } = fakeTerminal();
      try {
        stdin.on("data", (chunk) => {
          if (chunk.toString("utf8") !== "\r") return;
          terminal.emit("exit", 0, null);
          stdout.end(PANEL);
        });
        stdout.once("end", () => terminal.emit("close", 0, null));
        const read = readDevinUsage("fixture-devin", tmpdir(), {});
        stdout.write("\u001b]7501;state=idle:app=devin\u001b\\");
        await expect(read).resolves.toEqual([
          expect.objectContaining({ label: "Weekly", usedPercent: 66 }),
        ]);
      } finally {
        restore();
      }
    });

    it("never answers a question Devin asks first, such as trusting the folder", async () => {
      const { terminal, stdin, stdout, restore } = fakeTerminal();
      const processGroup = 12345;
      Object.assign(terminal, { pid: processGroup });
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      const write = vi.spyOn(stdin, "write");
      const trace = vi.spyOn(runtimeDiagnostics, "recordLocalRuntimeTrace");
      try {
        const read = readDevinUsage("fixture-devin", tmpdir(), {});
        stdout.write(" Do you trust the authors of this directory?\n 1 Yes, trust\n 2 No, exit\n");
        await expect(read).resolves.toBeNull();
        expect(trace).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ kind: "devin-usage-probe", stage: "workspace-trust-required" }),
        );
        expect(write).not.toHaveBeenCalled();
        expect(stdin.writableEnded).toBe(true);
        expect(kill).toHaveBeenCalledExactlyOnceWith(-processGroup, "SIGKILL");
      } finally {
        restore();
      }
    });

    it("gives up in time when Devin never takes input", async () => {
      const devin = fakeRepl("silent");
      const trace = vi.spyOn(runtimeDiagnostics, "recordLocalRuntimeTrace");
      const started = Date.now();
      expect(
        await readDevinUsage(
          devin.executable,
          devin.root,
          { ...process.env },
          { timeoutMs: 1_500 },
        ),
      ).toBeNull();
      expect(trace).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "devin-usage-probe", stage: "terminal-not-ready" }),
      );
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(devin.keys()).not.toContain("keys");
      expect(await ended(devin.alive)).toBe(true);
    });

    it.each(["logged-out", "logged-out-start"] as const)("reports a %s CLI", async (mode) => {
      const devin = fakeRepl(mode);
      const trace = vi.spyOn(runtimeDiagnostics, "recordLocalRuntimeTrace");
      expect(
        await readDevinUsage(
          devin.executable,
          devin.root,
          { ...process.env },
          { timeoutMs: 1_500 },
        ),
      ).toBeNull();
      expect(trace).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "devin-usage-probe", stage: "not-logged-in" }),
      );
      if (mode === "logged-out-start") expect(devin.keys()).not.toContain("keys");
      expect(await ended(devin.alive)).toBe(true);
    });

    it("stops a REPL in its own PTY group when the caller cancels", async () => {
      const devin = fakeRepl("silent");
      const abort = new AbortController();
      const launch = vi.spyOn(childProcesses, "spawn");
      syncBuiltinESMExports();
      const read = readDevinUsage(
        devin.executable,
        devin.root,
        { ...process.env },
        { signal: abort.signal },
      );
      try {
        await expect.poll(devin.keys).toContain("start true");
        const wrapper = launch.mock.results[0]?.value;
        const pid = readFileSync(path.join(devin.root, "pid"), "utf8");
        const group = Number(
          childProcesses
            .execFileSync("ps", ["-o", "pgid=", "-p", pid], {
              encoding: "utf8",
            })
            .trim(),
        );
        expect(group).toBeGreaterThan(1);
        expect(wrapper?.pid).toEqual(expect.any(Number));
        expect(group).not.toBe(wrapper.pid);
      } finally {
        abort.abort();
        await read;
        launch.mockRestore();
        syncBuiltinESMExports();
      }
      await expect(read).resolves.toBeNull();
      expect(await ended(devin.alive)).toBe(true);
    });
  },
);
