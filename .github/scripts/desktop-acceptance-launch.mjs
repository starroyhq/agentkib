import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { createIsolatedWorkerEnvironment } from "../../apps/desktop/scripts/backend-worker-smoke-environment.cjs";

import { spawnTestGroup } from "./spawn-test-group.mjs";

const exec = promisify(execFile);
const loopback = "127.0.0.1";
const portNames = ["mcp", "web", "cdp"];

function reservePort() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => resolve(server));
  });
}

function releasePort(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function untilReady(cdpUrl, browserEndpoint, signal) {
  for (;;) {
    signal.throwIfAborted();
    const endpoint = browserEndpoint();
    if (endpoint) {
      try {
        const request = { signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]) };
        const version = await fetch(new URL("/json/version", cdpUrl), request).then((res) =>
          res.json(),
        );
        if (version.webSocketDebuggerUrl === endpoint) {
          const targets = await fetch(new URL("/json/list", cdpUrl), request).then((res) =>
            res.json(),
          );
          if (
            targets.some(
              (target) =>
                target.type === "page" && target.url.startsWith("app://bundle/index.html"),
            )
          ) {
            return;
          }
        }
      } catch {
        // The renderer and debugger start independently.
      }
    }
    await delay(125, undefined, { signal });
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

export function hasLiveDesktopGroupMembers(processes, pid) {
  return processes.split("\n").some((line) => {
    const [group, state] = line.trim().split(/\s+/);
    return group === String(pid) && Boolean(state) && !state.startsWith("Z");
  });
}

async function desktopGroupIsRunning(pid) {
  // Darwin can return EPERM for kill(-pid, 0) while the group is shutting down.
  // A zombie has exited and can no longer use the fixture's data or sockets.
  const { stdout } = await exec("/bin/ps", ["-ax", "-o", "pgid=,state="], { timeout: 4_000 });
  return hasLiveDesktopGroupMembers(stdout, pid);
}

async function waitForGroupExit(pid) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!(await desktopGroupIsRunning(pid))) return true;
    await delay(100);
  }
  return !(await desktopGroupIsRunning(pid));
}

async function stopDesktop(child) {
  if (!child?.pid || !signalGroup(child.pid, "SIGTERM")) return;
  if (await waitForGroupExit(child.pid)) return;
  signalGroup(child.pid, "SIGKILL");
  if (!(await waitForGroupExit(child.pid))) {
    throw new Error("The isolated desktop process group is still running");
  }
}

// The broker binds outside the profile to stay within macOS's Unix socket limit.
export function acceptanceClaudeSocket(data) {
  const broker = path.join(data, "claude-bridge");
  const hash = createHash("sha256").update(broker).digest("hex").slice(0, 20);
  return path.join("/private/tmp", `akcb-${process.getuid()}-${hash}`, "b.sock");
}

async function removeClaudeSocket(data) {
  const socket = acceptanceClaudeSocket(data);
  const directory = path.dirname(socket);
  const owned = (info) => info.uid === process.getuid();
  const stat = await lstat(directory).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || !owned(stat))
    throw new Error("Unsafe Claude fixture socket directory");
  try {
    const entry = await lstat(socket);
    if (!entry.isSocket() || !owned(entry)) throw new Error("Unsafe Claude fixture socket");
    await rm(socket);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await rmdir(directory);
}

async function writeSandbox(scratch, bundles) {
  const homes = new Set(
    await Promise.all([homedir(), userInfo().homedir].map((home) => realpath(home))),
  );
  const quoted = (file) => JSON.stringify(file);
  const personalState = [
    ".claude",
    ".claude.json",
    ".codex",
    ".agentkib",
    ".agentkib-dev",
    ".dsh",
    ".deepseek-harness",
    "Library/Application Support/ai.agentkib",
    "Library/Application Support/ai.agentkib.dev",
    "Library/Application Support/AgentKib",
    "Library/Application Support/com.agentkib.desktop",
    "Library/Keychains",
  ];
  const clauses = [
    "(version 1)",
    "(allow default)",
    ...[...homes].flatMap((home) =>
      personalState.map(
        (entry) => `(deny file-read* file-write* (subpath ${quoted(path.join(home, entry))}))`,
      ),
    ),
    '(deny file-read* (subpath "/Applications/AgentKib.app"))',
    '(deny file-write* (subpath "/Applications"))',
    ...bundles.map((bundle) => `(deny file-write* (subpath ${quoted(bundle)}))`),
    '(deny process-exec (literal "/usr/bin/security"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc"))',
    '(deny mach-lookup (global-name "com.apple.usernoted.daemon") (global-name "com.apple.usernoted.agent") (global-name "com.apple.usernotifications.usernotificationservice"))',
    '(allow process-exec (with no-sandbox) (literal "/bin/ps"))',
    '(deny network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    "(allow network* (local unix-socket))",
    "(allow network* (remote unix-socket))",
  ];
  const sandbox = path.join(scratch, "acceptance.sb");
  await writeFile(sandbox, clauses.join("\n") + "\n", { mode: 0o600 });
  return sandbox;
}

async function inspectExecutable(executable) {
  const target = await realpath(executable);
  const bundle = path.resolve(path.dirname(target), "../..");
  if (!bundle.endsWith(".app") || path.dirname(target) !== path.join(bundle, "Contents/MacOS")) {
    throw new Error("Expected an executable inside a macOS application bundle");
  }
  if (bundle.startsWith("/Applications/")) {
    throw new Error("Supply a separately unpacked AgentKib application");
  }
  const { stdout: architecture } = await exec("/usr/bin/lipo", ["-archs", target], {
    timeout: 4_000,
  });
  if (architecture.trim() !== "arm64") {
    throw new Error("Packaged desktop acceptance requires an arm64 application");
  }
  return { target, bundle };
}

async function waitForSharedEndpoint(child, runtime, key, socket, previousKey, signal) {
  const ready = Promise.withResolvers();
  const readEntry = (entry) =>
    lstat(entry, { bigint: true }).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
  const check = () => {
    void Promise.all([readEntry(key), readEntry(socket)]).then(([keyEntry, socketEntry]) => {
      if (
        keyEntry?.isFile() &&
        socketEntry?.isSocket() &&
        (!previousKey ||
          previousKey.ino !== keyEntry.ino ||
          previousKey.birthtimeNs !== keyEntry.birthtimeNs)
      )
        ready.resolve(keyEntry);
    }, ready.reject);
  };
  const failed = () => ready.reject(new Error("Packaged shared runtime exited before serving"));
  const cancelled = () => ready.reject(signal.reason);
  const watcher = watch(runtime, check);
  watcher.once("error", ready.reject);
  child.once("error", failed);
  child.once("exit", failed);
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    if (signal.aborted) cancelled();
    else if (child.exitCode !== null || child.signalCode !== null) failed();
    else check();
    return await ready.promise;
  } finally {
    watcher.close();
    child.off("error", failed);
    child.off("exit", failed);
    signal.removeEventListener("abort", cancelled);
  }
}

/** Exercise the packaged shared backend without changing how the renderer fixture starts. */
export async function withPackagedSharedRuntime({ executables, exercise, afterStop, crashStage }) {
  const applications = await Promise.all(executables.map(inspectExecutable));
  const scratch = await realpath(await mkdtemp("/private/tmp/ak-shared-persistence-"));
  const home = path.join(scratch, "home");
  const dataDir = path.join(scratch, "data");
  const profileDir = path.join(scratch, "profile");
  const runtime = path.join(scratch, "runtime");
  const env = {
    ...createIsolatedWorkerEnvironment(home),
    CFFIXED_USER_HOME: home,
    AGENTKIB_DATA_DIR: dataDir,
    ELECTRON_RUN_AS_NODE: "1",
  };
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Packaged shared runtime interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let child;
  try {
    for (const directory of [home, dataDir, profileDir, runtime, env.TMPDIR]) {
      await mkdir(directory, { mode: 0o700, recursive: true });
    }
    const mcp = await reservePort();
    try {
      await writeFile(
        path.join(dataDir, "preferences.json"),
        JSON.stringify({
          mcp_network: { port: mcp.address().port, lan_enabled: false, lan_risk_accepted: false },
          local_auto_refresh_enabled: false,
          quota_auto_refresh_enabled: false,
        }),
        { mode: 0o600 },
      );
    } finally {
      await releasePort(mcp);
    }
    const sandbox = await writeSandbox(scratch, [
      ...new Set(applications.map(({ bundle }) => bundle)),
    ]);
    const key = path.join(runtime, "runtime-v1.key");
    const socket = path.join(runtime, "runtime-v1.sock");
    let previousKey;
    for (const [stage, { target, bundle }] of applications.entries()) {
      const backend = path.join(bundle, "Contents/Resources/app.asar/dist-electron/backend.cjs");
      const signal = AbortSignal.any([AbortSignal.timeout(12_000), controller.signal]);
      signal.throwIfAborted();
      child = spawnTestGroup(
        "/usr/bin/sandbox-exec",
        ["-f", sandbox, target, backend, "--local-runtime", runtime, dataDir],
        { cwd: home, env, stdio: "ignore" },
      );
      previousKey = await waitForSharedEndpoint(child, runtime, key, socket, previousKey, signal);
      const context = { stage, dataDir, profileDir };
      await exercise(context);
      if (stage === crashStage) {
        if (!signalGroup(child.pid, "SIGKILL") || !(await waitForGroupExit(child.pid)))
          throw new Error("Cannot confirm isolated shared runtime crash");
      } else {
        await stopDesktop(child);
        for (const entry of [key, socket]) {
          try {
            await lstat(entry);
          } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
          }
          throw new Error("Stopped shared runtime left its endpoint active");
        }
      }
      child = undefined;
      await afterStop?.(context);
      controller.signal.throwIfAborted();
    }
  } finally {
    try {
      await stopDesktop(child);
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
    }
  }
}

/** Start each packaged desktop in order, preserving only the isolated fixture paths. */
export async function withDesktopAcceptanceSequence({
  executables,
  prepare,
  exercise,
  afterStop,
  captureReadState = false,
  timeoutMs = 90_000,
}) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Packaged desktop acceptance requires native macOS arm64");
  }
  if (!Array.isArray(executables) || !executables.length || typeof exercise !== "function") {
    throw new Error("Expected packaged desktop executables and an exercise callback");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
    throw new Error("Desktop acceptance timeout must be between 1 and 300000 ms");
  }

  const apps = await Promise.all(executables.map(inspectExecutable));

  const scratch = await realpath(await mkdtemp("/private/tmp/agentkib-desktop-acceptance-"));
  const home = path.join(scratch, "home");
  const data = path.join(scratch, "data");
  const profile = path.join(scratch, "profile");
  const fixtureBin = path.join(scratch, "bin");
  const localWeb = path.join(profile, "web");
  const env = {
    ...createIsolatedWorkerEnvironment(home),
    CFFIXED_USER_HOME: home,
    AGENTKIB_DATA_DIR: data,
    AGENTKIB_BENCHMARK_DATA_DIR: data,
    AGENTKIB_BENCHMARK_USER_DATA: profile,
    DISABLE_AUTOUPDATER: "1",
    PATH: [fixtureBin, process.env.PATH].filter(Boolean).join(path.delimiter),
    ...(captureReadState && { AGENTKIB_DESKTOP_ACCEPTANCE_READ_STATE: "1" }),
  };
  const controller = new AbortController();
  const { signal } = controller;
  const aborted = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  // The deadline can fire before a callback's promise is available to race.
  void aborted.catch(() => {});
  const interrupt = () => controller.abort(new Error("Packaged desktop acceptance interrupted"));
  const timer = setTimeout(
    () =>
      controller.abort(new Error(`Packaged desktop acceptance timed out after ${timeoutMs} ms`)),
    timeoutMs,
  );
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  const reservations = [];
  let child;
  let result;
  let failure;
  try {
    for (const name of portNames) {
      signal.throwIfAborted();
      reservations.push([name, await reservePort()]);
    }
    const ports = Object.fromEntries(
      reservations.map(([name, server]) => [name, server.address().port]),
    );
    await Promise.all(
      [
        home,
        data,
        profile,
        fixtureBin,
        localWeb,
        env.TMPDIR,
        env.CLAUDE_CONFIG_DIR,
        env.CODEX_HOME,
      ].map((folder) => mkdir(folder, { mode: 0o700, recursive: true })),
    );
    await writeFile(
      path.join(data, "preferences.json"),
      JSON.stringify({
        mcp_network: { port: ports.mcp, lan_enabled: false, lan_risk_accepted: false },
        local_auto_refresh_enabled: false,
        quota_auto_refresh_enabled: false,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(localWeb, "web-access.json"),
      JSON.stringify({
        config: { enabled: false, port: ports.web, externalOrigin: "", experimentalEnabled: false },
        credentials: [],
        remotePairingInitialized: false,
      }),
      { mode: 0o600 },
    );
    const sandbox = await writeSandbox(scratch, [...new Set(apps.map(({ bundle }) => bundle))]);
    const context = { scratch, home, data, profile, fixtureBin, ports, sandbox, signal };
    const prepared = await Promise.race([Promise.resolve(prepare?.(context)), aborted]);
    await Promise.all(reservations.map(([, server]) => releasePort(server)));
    signal.throwIfAborted();

    const cdpUrl = `http://${loopback}:${ports.cdp}`;
    const results = [];
    for (const [stage, { target }] of apps.entries()) {
      let stopping = false;
      signal.throwIfAborted();
      child = spawnTestGroup(
        "/usr/bin/sandbox-exec",
        [
          "-f",
          sandbox,
          target,
          // The outer Seatbelt profile applies to Electron and its descendants.
          "--no-sandbox",
          "--use-mock-keychain",
          `--remote-debugging-address=${loopback}`,
          `--remote-debugging-port=${ports.cdp}`,
        ],
        { cwd: home, env, stdio: ["ignore", "ignore", "pipe"] },
      );
      let logTail = "";
      let browserEndpoint;
      child.stderr.on("data", (chunk) => {
        logTail = (logTail + chunk).slice(-4_096);
        browserEndpoint ??= logTail.match(
          /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/,
        )?.[1];
      });
      child.once("error", (error) => controller.abort(error));
      child.once("exit", (code, reason) => {
        if (!signal.aborted && !stopping) {
          controller.abort(
            new Error(`Packaged desktop exited during acceptance (${reason ?? code})\n${logTail}`),
          );
        }
      });
      await untilReady(cdpUrl, () => browserEndpoint, signal);
      results.push(
        await Promise.race([
          Promise.resolve(exercise({ ...context, cdpUrl, prepared, stage })),
          aborted,
        ]),
      );
      stopping = true;
      await stopDesktop(child);
      await removeClaudeSocket(data);
      child.stderr.destroy();
      child = undefined;
      await Promise.race([Promise.resolve(afterStop?.({ ...context, prepared, stage })), aborted]);
    }
    result = results;
  } catch (error) {
    failure = signal.reason ?? error;
  } finally {
    controller.abort();
    clearTimeout(timer);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    try {
      await stopDesktop(child);
      await removeClaudeSocket(data);
      await Promise.all(
        reservations
          .filter(([, server]) => server.listening)
          .map(([, server]) => releasePort(server)),
      );
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], "Desktop acceptance failed") : error;
    } finally {
      child?.stderr?.destroy();
    }
  }
  if (failure) throw failure;
  return result;
}

export async function withDesktopAcceptance({ executable, ...options }) {
  const [result] = await withDesktopAcceptanceSequence({ ...options, executables: [executable] });
  return result;
}
