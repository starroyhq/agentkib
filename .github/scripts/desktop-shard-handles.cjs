const { createHook } = require("node:async_hooks");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

// Temporary diagnostics. Only the wrapper's own CI subprocesses get this preload.
function instrument(directory) {
  const ready = path.join(directory, String(process.pid));
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const now = Date.now.bind(Date);
  const timers = new Map();
  createHook({
    init(id, type, _trigger, resource) {
      if (type !== "Timeout" || timers.size >= 512) return;
      timers.set(id, { timer: new WeakRef(resource), at: now(), stack: new Error() });
    },
    destroy(id) {
      timers.delete(id);
    },
  }).enable();

  process.on("SIGUSR2", () => {
    const clocks = new Set([
      globalThis.setTimeout?.clock,
      globalThis.window?.setTimeout?.clock,
      require("node:timers").setTimeout.clock,
    ]);
    const snapshot = {
      pid: process.pid,
      entry: path.basename(process.argv[1] ?? ""),
      resources: process.getActiveResourcesInfo(),
      uv: process.report
        .getReport()
        .libuv.filter((entry) => entry.is_active && entry.is_referenced)
        .map(({ type, firesInMsFromNow, expired, pid }) => ({ type, firesInMsFromNow, expired, pid })),
      timers: [...timers.values()]
        .filter(({ timer }) => timer.deref()?.hasRef())
        .slice(0, 10)
        .map(({ timer, at, stack }) => ({
          ageMs: now() - at,
          delayMs: timer.deref()?._idleTimeout,
          stack: stack.stack?.split("\n")
            .filter((line) => line.includes(workspace))
            .slice(0, 4)
            .map((line) => line.trim().replace(workspace + "/", "")),
        })),
      fakeClocks: [...clocks].filter((clock) => typeof clock?.countTimers === "function").map((clock) => ({
        now: clock.now,
        pending: clock.countTimers(),
        timers: Object.values(clock.timers ?? {})
          .slice(0, 12)
          .map(({ type, callAt, delay, interval }) => ({ type, callAt, delay, interval })),
      })),
    };
    fs.writeFileSync(ready + ".json", JSON.stringify(snapshot) + "\n");
  });
  fs.closeSync(fs.openSync(ready, "w"));
  process.on("exit", () => fs.rmSync(ready, { force: true }));
}

async function run(args) {
  const { setTimeout: wait } = require("node:timers/promises");
  const directory = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "vitest-handles-"));
  const options = [process.env.NODE_OPTIONS, "--require=" + JSON.stringify(__filename)]
    .filter(Boolean).join(" ");
  const child = spawn("pnpm", [...args, "--reporter=hanging-process", "--reporter=dot"], {
    detached: true,
    stdio: "inherit",
    env: { ...process.env, NODE_OPTIONS: options, AGENTKIB_CI_HANDLES: directory },
  });
  let finished = false;

  function signal(pid, name) {
    try {
      process.kill(pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }

  async function snapshot(label) {
    if (finished) return;
    const ps = spawnSync(
      "ps",
      ["-eo", "pid=,ppid=,pgid=,stat=,etime=,pcpu=,wchan=,comm="],
      { encoding: "utf8", timeout: 4_000 },
    );
    const rows = (ps.stdout ?? "").split("\n").filter((line) =>
      Number(line.trim().split(/\s+/)[2]) === child.pid,
    );
    const pids = rows.map((line) => Number(line.trim().split(/\s+/)[0])).filter((pid) =>
      fs.existsSync(path.join(directory, String(pid))),
    );
    for (const pid of pids) {
      fs.rmSync(path.join(directory, pid + ".json"), { force: true });
      signal(pid, "SIGUSR2");
    }
    await wait(1_000);
    const lines = [
      `[active-handles] ${label}: PID PPID PGID STAT ELAPSED %CPU WCHAN NAME`,
      ...rows,
      ...pids.map((pid) => {
        const file = path.join(directory, pid + ".json");
        try {
          return fs.readFileSync(file, "utf8").trim();
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return `PID ${pid} did not answer SIGUSR2`;
        }
      }),
    ];
    console.error(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "\n```text\n" + lines.join("\n") + "\n```\n");
    }
  }

  console.error("[active-handles] enabled for", args.join(" "));
  const sampleAt = [120, 360, 600, 780];
  const timers = sampleAt.map((seconds) =>
    setTimeout(() => {
      snapshot(`+${seconds}s`).catch((error) => console.error("[active-handles]", error.message));
    }, seconds * 1_000),
  );
  timers.push(setTimeout(() => {
    snapshot("before deadline")
      .catch((error) => console.error("[active-handles]", error.message))
      .finally(() => {
        if (!finished) signal(-child.pid, "SIGTERM");
      });
  }, 840_000));
  timers.push(setTimeout(() => {
    if (!finished) signal(-child.pid, "SIGKILL");
  }, 850_000));
  function finish(code) {
    finished = true;
    for (const timer of timers) clearTimeout(timer);
    process.exitCode = code;
  }
  child.on("error", (error) => {
    console.error(error.message);
    finish(1);
  });
  child.on("exit", (code) => finish(code ?? 1));
}

if (require.main === module) {
  run(process.argv.slice(2));
} else if (process.env.AGENTKIB_CI_HANDLES) {
  instrument(process.env.AGENTKIB_CI_HANDLES);
}
