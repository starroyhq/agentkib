// The in-group watchdog survives a PTY hangup independently of the synthetic REPL.
const { execFileSync, spawn } = require("node:child_process");
const { appendFileSync, existsSync } = require("node:fs");
const { processBirth, sameLiveProcess } = require("./process-birth.cjs");

const CHECK_MS = 50;
const MAX_LIFETIME_NS = 60_000_000_000n;

function killOwnGroup(group) {
  // Callers verified membership and are still alive in this group. Their presence
  // pins the group ID until the kernel delivers the signal to the group.
  process.kill(-group, "SIGKILL");
}

function leaseOpen(lease, deadline) {
  return process.hrtime.bigint() < deadline && existsSync(lease);
}

function runtimeOpen(lease, deadline) {
  return (
    process.hrtime.bigint() < deadline && (existsSync(lease) || existsSync(lease + ".closing"))
  );
}

function registrationOpen(lease, deadline) {
  return leaseOpen(lease, deadline) && !existsSync(lease + ".closing");
}

function processGroup() {
  return Number(
    execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1_000,
    }).trim(),
  );
}

function watchGroup(group, leaseIsOpen) {
  if (!Number.isSafeInteger(group) || group <= 1 || processGroup() !== group) {
    throw new Error("Test command watchdog is outside its process group");
  }

  process.once("exit", () => killOwnGroup(group));
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    process.on(signal, () => {});
  }
  // The supervisor may be suspended or waiting for native exit or IPC. This
  // process must be able to revoke the lease without either of those callbacks.
  const check = () => {
    if (process.ppid !== group || !leaseIsOpen()) killOwnGroup(group);
  };
  check();
  setInterval(check, CHECK_MS);
  if (process.connected) process.send("ready", () => {});
}

function spawnWatcher(mode, ...args) {
  return spawn(process.execPath, [__filename, mode, String(process.pid), ...args], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

function execOwnedCommand([ownerArg, executable, ...args]) {
  const owner = Number(ownerArg);
  const birth = processBirth(owner);
  if (!birth || process.ppid !== owner || processGroup() !== process.pid) {
    throw new Error("Test launcher does not have a live owner and isolated process group");
  }
  const watcher = spawnWatcher("--watch-exec", ownerArg, birth);
  watcher.once("message", (message) => {
    if (message !== "ready" || process.ppid !== owner || !sameLiveProcess(owner, birth))
      process.exit(1);
    // Preserve the original app PID, process group, stdio and exit status for
    // readiness probes. The watchdog stays in the group across exec.
    process.execve(executable, [executable, ...args], process.env);
  });
  watcher.once("exit", () => process.exit(1));
}

function runNativeCommand(args) {
  // Keep the caller outside the command group so cleanup can signal the entire
  // group synchronously while still returning the native exit status.
  const caller = process.ppid;
  if (caller <= 1) return;
  const supervisor = spawn(process.execPath, [__filename, "--supervise-command", ...args], {
    detached: true,
    stdio: [0, 1, 2, "ipc"],
  });
  let result = 1;
  supervisor.on("message", (code) => {
    if (Number.isSafeInteger(code)) result = code;
  });
  // Exiting closes the supervisor's IPC even if the test owner never ran cleanup.
  const stop = () => process.exit(1);
  const timer = setInterval(() => {
    if (process.ppid !== caller) stop();
  }, CHECK_MS);
  timer.unref();
  // SIGTERM is the graceful close request sent to the whole group. Keep the
  // launcher alive so the supervisor can forward it to the child and report
  // the child's normal slow exit before the final group kill.
  process.once("SIGTERM", () => {
    if (!existsSync(args[0] + ".closing")) stop();
  });
  process.once("SIGHUP", stop);
  process.once("SIGINT", stop);
  supervisor.once("error", () => {
    process.exitCode = 1;
  });
  supervisor.once("close", () => {
    clearInterval(timer);
    process.exitCode = result;
  });
}

function supervise(args, raw) {
  const [lease, ownerArg, executable, ...commandArgs] = args;
  const ownerPid = Number(ownerArg);
  const deadline = process.hrtime.bigint() + (raw ? 2n : 1n) * MAX_LIFETIME_NS;
  const parent = process.ppid;
  const ownerBirth = processBirth(ownerPid);
  const parentBirth = parent === ownerPid ? ownerBirth : processBirth(parent);
  const ownerAlive = () => process.ppid === parent && sameLiveProcess(ownerPid, ownerBirth);
  const runtimeAlive = () => ownerAlive() && runtimeOpen(lease, deadline);
  const openForRegistration = () => ownerAlive() && registrationOpen(lease, deadline);

  if (!parentBirth || !openForRegistration()) {
    if (raw && process.connected) process.send(0);
    return;
  }
  const group = processGroup();
  if (group !== process.pid) throw new Error("Test command does not own its process group");
  const groupBirth = processBirth(process.pid);
  if (!groupBirth) {
    killOwnGroup(group);
    return;
  }
  appendFileSync(
    lease + ".groups",
    JSON.stringify({ group, pid: process.pid, birth: groupBirth }) + "\n",
  );
  // Close can revoke the lease between the open check and registration. Do not
  // leave a group behind after a late registration wins that race.
  if (!openForRegistration()) {
    killOwnGroup(group);
    return;
  }

  process.once("exit", () => killOwnGroup(group));
  const watcher = spawnWatcher(
    "--watch-command",
    lease,
    ownerArg,
    ownerBirth,
    String(parent),
    parentBirth,
    String(deadline),
  );
  let child;
  let finishing = false;
  const finish = (code) => {
    if (finishing) return;
    finishing = true;
    clearInterval(timer);
    if (raw && process.connected) process.send(code, () => killOwnGroup(group));
    else killOwnGroup(group);
  };
  const stop = (signal = "SIGKILL") => {
    if (!child) finish(0);
    else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const timer = setInterval(() => {
    if (!runtimeAlive()) stop();
  }, CHECK_MS);
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGHUP", () => stop("SIGKILL"));
  process.on("SIGINT", () => stop("SIGKILL"));
  if (raw) process.once("disconnect", stop);

  watcher.once("error", () => finish(1));
  watcher.once("exit", () => finish(1));
  watcher.once("message", (message) => {
    if (finishing) return;
    if (message !== "ready") return finish(1);
    if (!openForRegistration() || (raw && !process.connected)) return finish(0);

    child = raw
      ? spawn(executable, commandArgs, { stdio: "inherit" })
      : spawn(process.execPath, [executable], { stdio: "inherit" });
    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(code ?? 1));
  });
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "--watch-command") {
  const [group, lease, ownerArg, ownerBirth, parentArg, parentBirth, deadlineArg] = args;
  const owner = Number(ownerArg);
  const parent = Number(parentArg);
  const deadline = BigInt(deadlineArg);
  watchGroup(
    Number(group),
    () =>
      runtimeOpen(lease, deadline) &&
      sameLiveProcess(owner, ownerBirth) &&
      (parent === owner || sameLiveProcess(parent, parentBirth)),
  );
} else if (mode === "--watch-exec") {
  const [group, owner, birth] = args;
  watchGroup(Number(group), () => sameLiveProcess(Number(owner), birth));
} else if (mode === "--exec-command") execOwnedCommand(args);
else if (mode === "--command") runNativeCommand(args);
else if (mode === "--supervise-command") supervise(args, true);
else supervise([mode, ...args], false);
