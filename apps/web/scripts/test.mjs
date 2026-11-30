import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export function macSleepTime(line, startedAt, finishedAt) {
  const event =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\s+Sleep\s+Entering Sleep state due to /.exec(
      line,
    );
  if (!event) return;
  const [, date, time, offsetHour, offsetMinute] = event;
  const at = Date.parse(`${date}T${time}${offsetHour}:${offsetMinute}`);
  if (at >= startedAt && at <= finishedAt) return at;
}

async function reportMacSleep(startedAt, finishedAt) {
  const log = spawn("/usr/bin/pmset", ["-g", "log"], { stdio: ["ignore", "pipe", "ignore"] });
  const lines = createInterface({ input: log.stdout });
  log.once("error", () => lines.close());
  const deadline = setTimeout(() => log.kill("SIGKILL"), 6_000);
  try {
    for await (const line of lines) {
      const at = macSleepTime(line, startedAt, finishedAt);
      if (at === undefined) continue;
      console.error(
        `Web test run interrupted by macOS system sleep at ${new Date(at).toISOString()}.`,
      );
      break;
    }
  } finally {
    clearTimeout(deadline);
    lines.close();
    log.kill();
  }
}

async function runWebTests() {
  const mac = process.platform === "darwin";
  const startedAt = Date.now();
  const { default: manifest } = await import("vitest/package.json", { with: { type: "json" } });
  const entry = fileURLToPath(
    new URL(manifest.bin.vitest, import.meta.resolve("vitest/package.json")),
  );
  const test = spawn(process.execPath, [entry, "run", ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  let assertion;
  if (mac && test.pid !== undefined) {
    // The assertion ends with this Vitest process, even if the launcher is killed.
    assertion = spawn("/usr/bin/caffeinate", ["-i", "-w", String(test.pid)], {
      stdio: "ignore",
    });
    assertion.once("error", () => console.error("Unable to inhibit idle sleep for Web tests."));
    assertion.unref();
  }

  const signals = ["SIGINT", "SIGTERM"];
  if (process.platform !== "win32") signals.push("SIGHUP");
  let interrupted = false;
  const forward = (signal) => {
    interrupted = true;
    test.kill(signal);
  };
  for (const signal of signals) process.on(signal, forward);
  let code;
  let signal;
  try {
    [code, signal] = await once(test, "exit");
  } finally {
    assertion?.kill();
    for (const signal of signals) process.off(signal, forward);
  }

  if (signal) process.kill(process.pid, signal);
  process.exitCode = code ?? 1;
  if (mac && code && !interrupted) {
    try {
      await reportMacSleep(startedAt, Date.now());
    } catch {
      // Diagnose the interruption when available and keep Vitest's exit status.
    }
  }
}

if (import.meta.main) await runWebTests();
