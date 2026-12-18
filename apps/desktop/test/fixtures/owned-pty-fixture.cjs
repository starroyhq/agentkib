// The in-group watchdog survives a PTY hangup independently of the synthetic REPL.
const { execFileSync, spawn } = require("node:child_process");
const { appendFileSync, existsSync } = require("node:fs");

const CHECK_MS = 50;
const MAX_LIFETIME_MS = 60_000;

function killOwnGroup(group) {
  // Callers verified membership and are still alive in this group. Their presence
  // pins the group ID until the kernel delivers the signal to the group.
  process.kill(-group, "SIGKILL");
}

function scopeOpen(lease, ownerPid, deadline) {
  if (!existsSync(lease) || Date.now() >= deadline) return false;
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch {
    return false;
  }
}

function processGroup() {
  return Number(
    execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1_000,
    }).trim(),
  );
}

function watchGroup(group) {
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    process.on(signal, () => {});
  }
  if (!Number.isSafeInteger(group) || group <= 1 || processGroup() !== group) {
    throw new Error("Test command watchdog is outside its process group");
  }

  const check = () => {
    if (process.ppid !== group) killOwnGroup(group);
  };
  check();
  setInterval(check, CHECK_MS);
  if (process.connected) process.send("ready", () => {});
}

function runNativeCommand(args) {
  // Keep the caller outside the command group so cleanup can signal the entire
  // group synchronously while still returning the native exit status.
  const supervisor = spawn(process.execPath, [__filename, "--supervise-command", ...args], {
    detached: true,
    stdio: [0, 1, 2, "ipc"],
  });
  let result = 1;
  supervisor.on("message", (code) => {
    if (Number.isSafeInteger(code)) result = code;
  });
  supervisor.once("error", () => {
    process.exitCode = 1;
  });
  supervisor.once("close", () => {
    process.exitCode = result;
  });
}

function supervise(args, raw) {
  const [lease, ownerArg, executable, ...commandArgs] = args;
  const ownerPid = Number(ownerArg);
  const deadline = Date.now() + (raw ? 2 * MAX_LIFETIME_MS : MAX_LIFETIME_MS);
  const open = () => scopeOpen(lease, ownerPid, deadline);

  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || !open()) {
    if (raw && process.connected) process.send(0);
    return;
  }
  const group = processGroup();
  if (group !== process.pid) throw new Error("Test command does not own its process group");
  appendFileSync(lease + ".groups", group + "\n");

  const watcher = spawn(process.execPath, [__filename, "--watch-command", String(group)], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let child;
  let finishing = false;
  const finish = (code) => {
    if (finishing) return;
    finishing = true;
    clearInterval(timer);
    if (raw && process.connected) process.send(code, () => killOwnGroup(group));
    else killOwnGroup(group);
  };
  const stop = () => {
    if (!child) finish(0);
    else if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const timer = setInterval(() => {
    if (!open()) stop();
  }, CHECK_MS);
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    process.on(signal, stop);
  }
  if (raw) process.once("disconnect", stop);

  watcher.once("error", () => finish(1));
  watcher.once("exit", () => finish(1));
  watcher.once("message", (message) => {
    if (finishing) return;
    if (message !== "ready") return finish(1);
    if (!open() || (raw && !process.connected)) return finish(0);

    child = raw
      ? spawn(executable, commandArgs, { stdio: "inherit" })
      : spawn(process.execPath, [executable], { stdio: "inherit" });
    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(code ?? 1));
  });
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "--watch-command") watchGroup(Number(args[0]));
else if (mode === "--command") runNativeCommand(args);
else if (mode === "--supervise-command") supervise(args, true);
else supervise([mode, ...args], false);
