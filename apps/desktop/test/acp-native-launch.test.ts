// @vitest-environment node
import { once } from "node:events";
import { ChildProcess, execFile, type ExecFileException } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as nativeLaunch from "../../../packages/backend/src/agents/acp/native-launch";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import {
  antigravitySharedProcess,
  closeAntigravitySharedProcesses,
} from "../../../packages/backend/src/agents/antigravity/shared-process-host";
import { macProcessExecutableIdentity } from "../../../packages/backend/src/mac-owned-process-tree";
import { acquireManagedSessionLease } from "../../../packages/backend/src/managed-session-lock";
import * as nativeProcess from "../../../packages/backend/src/native-process";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { antigravityAcpEnabled } from "../../../packages/backend/src/agents/antigravity/acp-enabled";
import {
  prepareAntigravityLaunch,
  prepareAntigravityControlLaunch,
  prepareDevinLaunch,
  spawnVerifiedAcp,
  type AcpLaunchTicket,
} from "../../../packages/backend/src/agents/acp/native-launch";
import { antigravityLoginGate } from "../../../packages/backend/src/sessions/native-login-handoff";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import { readSharedSlotLease } from "../../../packages/backend/src/sessions/shared-slot-leases";

vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, execFile: vi.fn(childProcess.execFile) };
});

vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function fixture() {
  const cwd = (root = mkdtempSync(path.join(tmpdir(), "agentkib-acp-launch-")));
  const file = path.join(cwd, "native");
  writeFileSync(file, "synthetic executable identity", { mode: 0o700 });
  return { cwd, file };
}

function onTransportPlatform<T>(platform: NodeJS.Platform, action: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return action();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

function leaseFixture(platform: NodeJS.Platform, pid?: number, shared = false) {
  const { cwd } = fixture();
  mkdirSync(path.join(cwd, "codex-managed"), { mode: 0o700 });
  const acquire = () => acquireManagedSessionLease(cwd, "antigravity-exit-proof");
  const release = acquire();
  onTestFinished(release);
  const afterExit = vi.fn(release);
  const child = Object.assign(new ChildProcess(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
  const childKill = vi.spyOn(child, "kill").mockReturnValue(true);
  vi.spyOn(nativeLaunch, "spawnVerifiedAcp").mockReturnValue(child);
  const client = onTransportPlatform(platform, () =>
    AntigravityAcp.spawn(
      {} as AcpLaunchTicket,
      [],
      cwd,
      {},
      { afterExit, ...(shared ? { sharedSessions: {} } : {}) },
    ),
  );
  return {
    acquire,
    afterExit,
    child,
    childKill,
    close: () => onTransportPlatform(platform, () => child.emit("close", 0, null)),
    shutdown: () => onTransportPlatform(platform, () => client.shutdown()),
  };
}

const processProbeError = (code: string) => Object.assign(new Error(code), { code });

describe("Antigravity ACP transport exit proof", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(delay).mockReset();
  });

  it.each(["ESRCH", "EPERM"] as const)(
    "retains the Unix lease until exit is proven (%s)",
    async (code) => {
      // Only the transport sees a simulated platform. Lease checks use the real host.
      const pid = 61_048;
      const paused = Promise.withResolvers<void>();
      const probe = vi.spyOn(process, "kill").mockReturnValue(true);
      const timer = vi.mocked(delay).mockImplementation(() => paused.promise);
      const f = leaseFixture("linux", pid);
      try {
        f.shutdown();
        expect(f.afterExit).not.toHaveBeenCalled();
        expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
        f.close();
        expect(f.afterExit).not.toHaveBeenCalled();
        expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
        expect(probe.mock.calls).toEqual([
          [-pid, "SIGKILL"],
          [-pid, 0],
        ]);
        expect(timer).toHaveBeenCalledExactlyOnceWith(25, undefined, { ref: false });

        probe.mockImplementation(() => {
          throw processProbeError(code);
        });
        paused.resolve();
        await paused.promise;
        expect(probe.mock.calls).toEqual([
          [-pid, "SIGKILL"],
          [-pid, 0],
          [-pid, 0],
        ]);
        expect(timer).toHaveBeenCalledTimes(1);
        if (code === "ESRCH") {
          expect(f.afterExit).toHaveBeenCalledTimes(1);
          f.acquire()();
        } else {
          expect(f.afterExit).not.toHaveBeenCalled();
          expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
        }
      } finally {
        probe.mockImplementation(() => {
          throw processProbeError("EPERM");
        });
        paused.resolve();
        await paused.promise;
      }
    },
  );

  it("waits through a transient EPERM before settling a shared macOS process", async () => {
    const pid = 61_049;
    const paused = Promise.withResolvers<void>();
    const probe = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      if (signal === 0) throw processProbeError("EPERM");
      return true;
    });
    vi.mocked(delay).mockImplementation(() => paused.promise);
    const f = leaseFixture("darwin", pid, true);
    f.close();
    expect(f.afterExit).not.toHaveBeenCalled();
    expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
    probe.mockImplementation(() => {
      throw processProbeError("ESRCH");
    });
    paused.resolve();
    await paused.promise;
    expect(f.afterExit).toHaveBeenCalledTimes(1);
    f.acquire()();
  });

  it("bounds retries while the Unix group stays alive", async () => {
    const pid = 61_050;
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const probe = vi.spyOn(process, "kill").mockReturnValue(true);
    const timer = vi.mocked(delay).mockImplementation(async (ms) => {
      elapsed += Number(ms);
      if (elapsed > 2_000) throw new Error("fixture exceeded the exit deadline");
    });
    const f = leaseFixture("linux", pid);
    f.close();
    // Drain the simulated timer chain without waiting for its wall-clock deadline.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(elapsed).toBe(2_000);
    expect(probe).toHaveBeenCalledTimes(82); // shutdown plus 81 probes, including the deadline
    expect(f.afterExit).not.toHaveBeenCalled();
    expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
  });

  it("releases after the failed spawn closes when there is no child PID", () => {
    const f = leaseFixture("linux");
    const probe = vi.spyOn(process, "kill").mockReturnValue(true);
    f.child.emit("error", new Error("fixture spawn failed"));
    expect(f.afterExit).not.toHaveBeenCalled();
    f.close();
    expect(f.afterExit).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
    f.acquire()();
  });

  it.each(["confirmed", "unconfirmed"] as const)(
    "waits for the Windows job object proof (%s)",
    async (outcome) => {
      // Only the ACP call sees Windows. The assertion uses the host's real file lease.
      const finished = Promise.withResolvers<void>();
      const tree = {
        terminate: vi.fn(),
        close: vi.fn(),
        terminateAndConfirm: vi.fn(() => finished.promise),
      };
      vi.spyOn(nativeProcess, "windowsProcessTree").mockReturnValue(tree);
      const f = leaseFixture("win32", 61_049);
      try {
        f.shutdown();
        expect(f.childKill).not.toHaveBeenCalled();
        expect(tree.terminateAndConfirm).toHaveBeenCalledTimes(1);
        expect(f.afterExit).not.toHaveBeenCalled();
        expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
        f.close();
        expect(f.afterExit).not.toHaveBeenCalled();

        if (outcome === "confirmed") {
          finished.resolve();
          await finished.promise;
          expect(f.afterExit).toHaveBeenCalledTimes(1);
          f.acquire()();
        } else {
          finished.reject(new Error("fixture job exit unconfirmed"));
          await finished.promise.catch(() => undefined);
          expect(tree.close).toHaveBeenCalledTimes(1);
          expect(f.afterExit).not.toHaveBeenCalled();
          expect(() => f.acquire()).toThrow("session-managed-by-another-runtime");
        }
      } finally {
        finished.resolve();
        await finished.promise.catch(() => undefined);
      }
    },
  );
});

describe("ACP launch boundary", () => {
  it.skipIf(process.platform !== "darwin")(
    "gives the shared Antigravity sandbox the OS login HOME while keeping the host auth and slot roots",
    async () => {
      const { cwd, file } = fixture();
      const dataDir = realpathSync(cwd);
      const home = path.join(dataDir, "isolated home");
      const authBase = path.join(home, ".gemini");
      mkdirSync(authBase, { recursive: true });
      const environment = {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        GEMINI_HOME: home,
        PATH: "/usr/bin:/bin",
      };
      vi.stubEnv("HOME", home);
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        expect(args[0]).toBe("/usr/bin/codesign");
        queueMicrotask(() => (args.at(-1) as (error: null) => void)(null));
        return new ChildProcess();
      });
      const spawn = vi.spyOn(nativeLaunch, "spawnVerifiedAcp").mockImplementation(() => {
        throw new Error("stop at the native launch boundary");
      });
      try {
        const owner = antigravitySharedProcess({
          dataDir,
          authBase,
          environment,
          executable: realpathSync(file),
          bindingHostId: "synthetic-host",
        });
        await expect(owner.create({ workspace: dataDir, onEvent: vi.fn() })).rejects.toMatchObject({
          reason: "session-unavailable",
        });
        expect(spawn).toHaveBeenCalledOnce();
        const [, args, slot, child, , , login] = spawn.mock.calls[0]!;
        expect(child).toEqual({ HOME: userInfo().homedir, PATH: environment.PATH });
        expect(login).toBe(environment);
        expect(environment.HOME).toBe(home);
        expect(path.dirname(slot)).toBe(path.join(dataDir, "antigravity", "shared-slots"));
        expect(args).toEqual([
          "acp",
          "--gemini-dir",
          authBase,
          "--app-data-dir",
          path.relative(authBase, slot),
        ]);
      } finally {
        spawn.mockRestore();
        vi.unstubAllEnvs();
        await closeAntigravitySharedProcesses(dataDir);
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "releases the real slot and login locks after a killed group and dispatches on the same owner",
    async () => {
      const { cwd } = fixture();
      const dataDir = realpathSync(cwd);
      const home = path.join(dataDir, "isolated-home");
      const authBase = path.join(home, ".gemini");
      mkdirSync(authBase, { recursive: true });
      const executable = realpathSync(process.execPath);
      const environment = { HOME: home };
      const jobs: ChildProcess[] = [];
      let slotDir: string | undefined;
      // The native spawn, process identity, OS locks and SQLite are real. No AGY
      // executable is started: replace its arguments with a local ACP peer.
      const script = `
        const fs = require('node:fs');
        const readline = require('node:readline');
        const lines = readline.createInterface({ input: process.stdin });
        const result = { protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.31' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } } };
        lines.on('line', (line) => {
          const frame = JSON.parse(line);
          if (frame.method === 'session/prompt') fs.appendFileSync('observed', frame.params.prompt[0].text + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id,
            result: frame.method === 'initialize' ? result : { stopReason: 'end_turn' } }) + '\\n');
        });
      `;
      const codesign = vi.mocked(execFile);
      const permitTestExecutable = () => {
        codesign.mockImplementationOnce((...args) => {
          expect(args[0]).toBe("/usr/bin/codesign");
          queueMicrotask(() => (args.at(-1) as (error: null) => void)(null));
          return new ChildProcess();
        });
      };
      const originalSpawn = nativeLaunch.spawnVerifiedAcp;
      const spawnFixture = vi
        .spyOn(nativeLaunch, "spawnVerifiedAcp")
        .mockImplementation((ticket, _args, slot, _childEnvironment, ...rest) => {
          slotDir = slot;
          const child = originalSpawn(ticket, ["-e", script], slot, environment, ...rest);
          jobs.push(child);
          return child;
        });
      const diagnostics = startLocalRuntimeDiagnostics(dataDir);
      const target = { nativeId: "synthetic-native-id", workspace: dataDir, onEvent: vi.fn() };
      const owner = antigravitySharedProcess({
        dataDir,
        authBase,
        environment,
        executable,
        bindingHostId: "synthetic-host",
      });
      try {
        permitTestExecutable();
        const original = await owner.connect(target);
        expect(
          registerSharedManagedBinding(
            dataDir,
            {
              sessionId: "synthetic-session",
              provider: "antigravity",
              nativeId: target.nativeId,
              workspaceId: "synthetic-workspace",
              verifiedCwd: dataDir,
              workspaceRoot: dataDir,
              hostId: "synthetic-host",
              slotId: original.lease.slotId,
              storageScope: "shared-slot",
              ownershipMode: "agentkib-managed",
            },
            original.lease,
          ),
        ).toMatchObject({ status: "created" });
        expect(antigravityLoginGate(environment).hasClients()).toBe(true);
        const childExited = once(jobs[0]!, "exit");
        expect(jobs[0]!.kill("SIGKILL")).toBe(true);
        await childExited;
        await vi.waitFor(() => {
          expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
            ...original.lease,
            state: "retired",
          });
          expect(antigravityLoginGate(environment).hasClients()).toBe(false);
        });
        // No wall-clock sleep for the existing 15s launch-spacing rule.
        vi.mocked(delay).mockResolvedValueOnce(undefined);
        permitTestExecutable(); // new launch ticket
        const replacement = await owner.connect({ ...target, slotId: original.lease.slotId });
        expect(replacement.lease.leaseEpoch).toBe(original.lease.leaseEpoch + 1);
        const prompt = await replacement.prompt("new independent task");
        await vi.waitFor(() =>
          expect(target.onEvent).toHaveBeenCalledWith(
            expect.objectContaining({ type: "response", id: prompt, sessionId: target.nativeId }),
          ),
        );
        expect(readFileSync(path.join(slotDir!, "observed"), "utf8")).toBe(
          "new independent task\n",
        );
        expect(jobs).toHaveLength(2);
        await replacement.close();
      } finally {
        for (const child of jobs)
          if (child.exitCode === null && child.signalCode === null) child.kill();
        await closeAntigravitySharedProcesses(dataDir);
        await diagnostics.close();
        spawnFixture.mockRestore();
      }
      const trace = readFileSync(localRuntimeTracePaths(dataDir)[0]!, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.kind === "antigravity-shared-process");
      expect(
        trace
          .filter((row) => row.leaseEpoch === 1 && row.outcome !== "waiting")
          .map(({ stage, outcome }) => [stage, outcome]),
      ).toEqual([
        ["signature", "ready"],
        ["spawn", "ready"],
        ["handshake", "ready"],
        ["group-exit", "confirmed"],
        ["lease-retirement", "retired"],
      ]);
      expect(trace.filter((row) => row.stage === "handshake").map((row) => row.cliVersion)).toEqual(
        ["1.5.31", "1.5.31"],
      );
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "rejects ACP preparation before signing during login",
    async () => {
      const { cwd, file } = fixture();
      const environment = { HOME: cwd };
      const login = antigravityLoginGate(environment);
      const signing = vi.mocked(execFile);
      signing.mockClear();
      const entered = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      const handoff = login.gate.launch(login, async () => {
        entered.resolve();
        await done.promise;
        throw new Error("fixture ends without launching a terminal");
      });
      const rejected = expect(handoff).rejects.toThrow("fixture ends without launching a terminal");
      try {
        await entered.promise;
        await expect(prepareAntigravityLaunch(file, undefined, false, environment)).rejects.toThrow(
          "session-unavailable",
        );
        expect(signing).not.toHaveBeenCalled();
      } finally {
        done.resolve();
        await rejected;
      }
      const unlock = login.reserve();
      try {
        await expect(prepareAntigravityLaunch(file, undefined, false, environment)).rejects.toThrow(
          "session-managed-by-another-runtime",
        );
        expect(signing).not.toHaveBeenCalled();
      } finally {
        unlock();
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "launches Antigravity ACP as a kernel-confirmed process group leader",
    async () => {
      const { cwd, file } = fixture();
      writeFileSync(file, "#!" + process.execPath + "\nprocess.stdin.resume();\n", { mode: 0o700 });
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        expect(args[0]).toBe("/usr/bin/codesign");
        const callback = args.at(-1) as (error: null) => void;
        queueMicrotask(() => callback(null));
        return new ChildProcess();
      });
      const environment = { HOME: cwd };
      const ticket = await prepareAntigravityControlLaunch(file, () => 1, environment);
      const closed = Promise.withResolvers<void>();
      const client = AntigravityAcp.spawn(ticket, [], cwd, environment, {
        sharedSessions: {},
        onSpawn: (_client, child) => child.once("close", () => closed.resolve()),
      });
      try {
        const pid = client.childPid;
        if (!pid) throw new Error("fixture ACP child did not start");
        expect(macProcessExecutableIdentity(pid)).toMatchObject({ pid, pgid: pid });
      } finally {
        // Close this known fixture by PID, even if the separate-group assertion fails.
        if (client.childPid) process.kill(client.childPid, "SIGTERM");
        await closed.promise;
      }
    },
  );

  it("rejects a fabricated ticket", () => {
    const { cwd } = fixture();
    expect(() => spawnVerifiedAcp({} as AcpLaunchTicket, [], cwd, {})).toThrow(
      "session-unavailable",
    );
  });

  it("cannot launch after the policy changes, even if the provider becomes enabled again", () => {
    const { cwd, file } = fixture();
    let revision = 1;
    const ticket = prepareDevinLaunch(file, () => revision);
    revision = 3;
    expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
    expect(() => prepareDevinLaunch(file, () => undefined)).toThrow("session-unavailable");
  });

  it("cannot launch a replacement even when size and modification time are unchanged", () => {
    const { cwd, file } = fixture();
    const ticket = prepareDevinLaunch(file);
    const timestamp = new Date("2026-11-30T00:00:00Z");
    utimesSync(file, timestamp, timestamp);
    const { atime, mtime } = statSync(file);
    renameSync(file, path.join(cwd, "original"));
    copyFileSync(path.join(cwd, "original"), file);
    utimesSync(file, atime, mtime);
    expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
  });

  it("consumes a successful ticket only once", async () => {
    const { cwd } = fixture();
    const ticket = prepareDevinLaunch(process.execPath);
    const child = spawnVerifiedAcp(ticket, ["-e", "process.stdout.write('fixture')"], cwd, {});
    const reply = new Promise<string>((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (bytes: Buffer) => {
        output += bytes.toString();
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve(output) : reject(new Error(String(code))),
      );
    });
    try {
      expect(() => spawnVerifiedAcp(ticket, [], cwd, {})).toThrow("session-unavailable");
      await expect(reply).resolves.toBe("fixture");
    } finally {
      child.kill();
    }
  });

  it.each([
    ["darwin", {}, true],
    ["linux", {}, false],
    ["win32", {}, false],
    ["darwin", { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" }, false],
    ["darwin", { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "invalid" }, false],
    ["linux", { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" }, true],
  ] as const)("applies the ACP default and overrides on %s with %j", (platform, env, enabled) => {
    expect(antigravityAcpEnabled(env, platform)).toBe(enabled);
  });

  it.skipIf(process.platform !== "darwin")(
    "records a timed-out signature check separately without recording its output or target",
    async () => {
      const { cwd, file } = fixture();
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        const [command] = args;
        expect(command).toBe("/usr/bin/codesign");
        const callback = args.at(-1) as (error: ExecFileException) => void;
        queueMicrotask(() =>
          callback(
            Object.assign(new Error("private verifier output"), {
              killed: true,
              signal: "SIGKILL" as const,
              code: null,
            }),
          ),
        );
        return new ChildProcess();
      });
      const diagnostics = startLocalRuntimeDiagnostics(cwd);
      try {
        await expect(prepareAntigravityLaunch(file, () => 1, true)).rejects.toThrow(
          "antigravity-cli-unavailable",
        );
      } finally {
        await diagnostics.close();
      }

      const trace = readFileSync(localRuntimeTracePaths(cwd)[0]!, "utf8");
      const parsed = trace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(parsed).toContainEqual(
        expect.objectContaining({
          kind: "antigravity-worker-admission",
          stage: "codesign",
          result: "timeout",
          durationMs: expect.any(Number),
        }),
      );
      expect(trace).not.toContain(file);
      expect(trace).not.toContain("private verifier output");
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "records each launch check once and in order for an Antigravity list",
    async () => {
      const { cwd, file } = fixture();
      writeFileSync(
        file,
        [
          "#!" + process.execPath,
          "const input = require('node:readline').createInterface({ input: process.stdin });",
          "input.on('line', (line) => {",
          "  const request = JSON.parse(line);",
          "  let result;",
          "  if (request.method === 'initialize') result = {",
          "    protocolVersion: 1, agentInfo: { name: 'fixture', version: '1.0.0' },",
          "    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },",
          "  };",
          "  if (request.method === 'session/list') result = { sessions: [] };",
          "  if (!result) process.exit(1);",
          "  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));",
          "});",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        expect(args[0]).toBe("/usr/bin/codesign");
        const callback = args.at(-1) as (error: null) => void;
        queueMicrotask(() => callback(null));
        return new ChildProcess();
      });

      const source = new AntigravitySessions({}, () => 1, undefined, file);
      const diagnostics = startLocalRuntimeDiagnostics(cwd);
      try {
        await expect(source.list(cwd)).resolves.toEqual({ incomplete: false, sessions: [] });
      } finally {
        source.close();
        await diagnostics.close();
      }
      const trace = readFileSync(localRuntimeTracePaths(cwd)[0]!, "utf8");
      const stages = trace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.kind === "antigravity-worker-admission")
        .map(({ stage, result }) => [stage, result]);
      expect(stages).toEqual([
        ["list-command", "ready"],
        ["list-permit", "ready"],
        ["list-ticket-permit", "ready"],
        ["list-ticket-identity", "ready"],
        ["codesign", "ready"],
        ["list-spawn-permit", "ready"],
        ["list-spawn-identity", "ready"],
        ["list-spawn", "ready"],
        ["list-initialize", "ready"],
        ["list-rpc", "ready"],
      ]);
    },
  );

  it.each([
    ["read", prepareAntigravityLaunch],
    ["control", prepareAntigravityControlLaunch],
  ] as const)("requires an official Antigravity signature for %s", async (_, prepare) => {
    const { file } = fixture();
    await expect(prepare(file)).rejects.toThrow(
      process.platform === "darwin" ? "antigravity-cli-unavailable" : "platform-unsupported",
    );
  });
});
