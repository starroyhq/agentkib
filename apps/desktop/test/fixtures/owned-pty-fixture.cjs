// Runs outside the fake REPL so a hung or crashing stand-in cannot keep its PTY alive.
const { execFileSync, spawn } = require("node:child_process");
const { appendFileSync, existsSync } = require("node:fs");

const CHECK_MS = 50;
const MAX_LIFETIME_MS = 60_000;
const supervisorVariable = "AGENTKIB_TEST_PTY_SUPERVISOR";

function killGroup(group) {
  // Only used by members of the group we verified before starting the stand-in.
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

if (require.main === module && process.argv[2] === "--watch-command") {
  const group = Number(process.argv[3]);
  if (group <= 1 || processGroup() !== group)
    throw new Error("Test command watchdog is outside its process group");
  const check = () => {
    if (process.ppid !== group) killGroup(group);
  };
  check();
  setInterval(check, CHECK_MS);
} else if (require.main === module) {
  const argv = process.argv.slice(2);
  const raw = argv[0] === "--command";
  const [lease, ownerArg, executable, ...args] = raw ? argv.slice(1) : argv;
  const ownerPid = Number(ownerArg);
  const deadline = Date.now() + (raw ? 2 * MAX_LIFETIME_MS : MAX_LIFETIME_MS);
  const open = () => scopeOpen(lease, ownerPid, deadline);

  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || !open()) process.exit(0);
  const group = processGroup();
  if (group !== process.pid) throw new Error("Test command does not own its process group");
  appendFileSync(lease + ".groups", group + "\n");
  if (!open()) process.exit(0);

  // A native binary cannot preload a parent watcher. Give it a sibling in
  // the same group that also closes descendants when this wrapper exits.
  const watcher = raw
    ? spawn(process.execPath, [__filename, "--watch-command", String(group)], { stdio: "ignore" })
    : undefined;
  const child = raw
    ? spawn(executable, args, { stdio: "inherit" })
    : spawn(process.execPath, ["--require", __filename, executable], {
        stdio: "inherit",
        env: { ...process.env, [supervisorVariable]: String(group) },
      });
  child.once("exit", (code) => {
    if (!watcher) return killGroup(group);
    clearInterval(timer);
    watcher.unref();
    process.exitCode = code ?? 1;
  });
  child.once("error", () => killGroup(group));
  watcher?.once("error", () => killGroup(group));
  const stop = () => {
    clearInterval(timer);
    // Reap the direct REPL before terminating any other members of this group.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const timer = setInterval(() => {
    if (!open()) stop();
  }, CHECK_MS);
  process.once("SIGHUP", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} else {
  const supervisor = Number(process.env[supervisorVariable]);
  if (!Number.isSafeInteger(supervisor) || supervisor <= 1)
    throw new Error("Test PTY process supervisor is missing");
  const check = () => {
    if (process.ppid !== supervisor) killGroup(supervisor);
  };
  check();
  setInterval(check, CHECK_MS).unref();
}
