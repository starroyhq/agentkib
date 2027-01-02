// @vitest-environment node
import { once } from "node:events";
import { ChildProcess, execFile, type ExecFileException } from "node:child_process";
import * as files from "node:fs";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
import * as processIdentity from "../../../packages/backend/src/mac-owned-process-tree";
const { macProcessExecutableIdentity } = processIdentity;
import { acquireManagedSessionLease } from "../../../packages/backend/src/managed-session-lock";
import * as nativeProcess from "../../../packages/backend/src/native-process";
import { Commands } from "../../../packages/backend/src/commands";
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
import { prepareAntigravitySlotCredential } from "../../../packages/backend/src/agents/antigravity/auth-supply";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import * as sharedSlotLeases from "../../../packages/backend/src/sessions/shared-slot-leases";
import { readSharedSlotLease } from "../../../packages/backend/src/sessions/shared-slot-leases";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";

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

function isolateSharedWriterProcessTable() {
  const run = Commands.prototype.run;
  const observation = vi
    .spyOn(Commands.prototype, "run")
    .mockImplementation(function (this: Commands, program, args, options) {
      if (program !== "/bin/ps") return run.call(this, program, args, options);
      return Promise.resolve({
        bytes: Buffer.from(`1 0 /sbin/launchd\n${process.pid} 1 /fixture/backend\n`),
        error: "",
        success: true,
        truncated: false,
        exitCode: 0,
      });
    });
  onTestFinished(() => observation.mockRestore());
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

async function onTransportPlatformAsync<T>(
  platform: NodeJS.Platform,
  action: () => Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return await action();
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
    "forwards D4 write observations through the production shared host",
    async () => {
      isolateSharedWriterProcessTable();
      const { cwd, file } = fixture();
      const dataDir = realpathSync(cwd);
      const authBase = path.join(dataDir, ".gemini");
      mkdirSync(authBase);
      mkdirSync(path.join(authBase, "antigravity-cli"));
      writeFileSync(
        path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
        "fixture-token",
      );
      const events: { phase: string; method: string; sessionId?: string }[] = [];
      const toNative = new PassThrough();
      const fromNative = new PassThrough();
      const fixturePid = 2_000_000_000;
      const nativeId = "d15dac12-564d-47d8-a5e1-99920120d4bd";
      const child = Object.assign(new ChildProcess(), {
        pid: fixturePid,
        stdin: toNative,
        stdout: fromNative,
      });
      const spawn = vi.spyOn(nativeLaunch, "spawnVerifiedAcp").mockReturnValue(child);
      const identity = vi.spyOn(processIdentity, "macProcessExecutableIdentity").mockReturnValue({
        pid: fixturePid,
        pgid: fixturePid,
        startTime: "fixture-start",
        executable: realpathSync(file),
      });
      const observed = vi.spyOn(processIdentity, "macProcessObservation").mockReturnValue({
        pid: fixturePid,
        pgid: fixturePid,
        ppid: process.pid,
        uid: process.geteuid?.() ?? 501,
        startTime: "fixture-start",
        executable: realpathSync(file),
      });
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        queueMicrotask(() => (args.at(-1) as (error: null) => void)(null));
        return new ChildProcess();
      });
      toNative.setEncoding("utf8");
      toNative.on("data", (chunk: string) => {
        for (const line of chunk.trim().split("\n")) {
          if (!line) continue;
          const frame = JSON.parse(line) as { id?: number; method?: string };
          const result =
            frame.method === "initialize"
              ? {
                  protocolVersion: 1,
                  agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
                  agentCapabilities: {
                    loadSession: true,
                    sessionCapabilities: { resume: {}, close: {} },
                  },
                }
              : frame.method === "session/new"
                ? { sessionId: nativeId }
                : {};
          fromNative.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
        }
      });
      try {
        await onTransportPlatformAsync("darwin", async () => {
          const owner = antigravitySharedProcess({
            dataDir,
            authBase,
            environment: { HOME: cwd },
            executable: realpathSync(file),
            bindingHostId: "production-shared-observer",
            observeD4Write: (event) => events.push(event),
          });
          const session = await owner.create({
            workspace: dataDir,
            onEvent: vi.fn(),
            beforeDispatch: () => {},
          });
          await session.prompt("production shared prompt");
          expect(events.filter(({ method }) => method === "session/new")).toEqual([
            { phase: "before-dispatch", method: "session/new" },
            { phase: "permit-consumed", method: "session/new" },
            { phase: "native-frame", method: "session/new" },
          ]);
          expect(events.filter(({ method }) => method === "session/prompt")).toEqual([
            { phase: "before-dispatch", method: "session/prompt", sessionId: nativeId },
            { phase: "permit-consumed", method: "session/prompt", sessionId: nativeId },
            { phase: "native-frame", method: "session/prompt", sessionId: nativeId },
          ]);
          const closed = owner.close();
          child.emit("close", 0, null);
          await expect(closed).resolves.toBe(true);
        });
      } finally {
        spawn.mockRestore();
        identity.mockRestore();
        observed.mockRestore();
        await closeAntigravitySharedProcesses(dataDir).catch(() => undefined);
      }
    },
  );

  it("holds an old staged credential without deleting existing slot data", () => {
    const { cwd } = fixture();
    const authBase = path.join(cwd, ".gemini");
    const slot = path.join(cwd, "slot");
    const staged = path.join(slot, "antigravity-oauth-token-unified.tmp-123");
    const database = path.join(slot, "conversation_summaries.db");
    mkdirSync(slot);
    writeFileSync(staged, "isolated residue");
    writeFileSync(database, "isolated rows");
    expect(() => prepareAntigravitySlotCredential(authBase, slot)).toThrow(
      "slot-credential-cleanup-unconfirmed",
    );
    expect(readFileSync(staged, "utf8")).toBe("isolated residue");
    expect(readFileSync(database, "utf8")).toBe("isolated rows");
  });

  it.skipIf(process.platform !== "darwin").each(["signature", "reservation", "cleanup retry"])(
    "C3 accounts for the startup copy when %s prevents a child",
    async (scenario) => {
      isolateSharedWriterProcessTable();
      const { cwd } = fixture();
      const dataDir = realpathSync(cwd);
      const authBase = path.join(dataDir, ".gemini");
      const tokenName = "antigravity-oauth-token-unified";
      const source = path.join(authBase, "antigravity-cli", tokenName);
      mkdirSync(path.dirname(source), { recursive: true });
      writeFileSync(source, "fixture credential", { mode: 0o600 });
      const roots = path.join(dataDir, "antigravity", "shared-slots");
      const neighbor = path.join(roots, "fixture-neighbor", "conversation_summaries.db");
      mkdirSync(path.dirname(neighbor), { recursive: true });
      writeFileSync(neighbor, "fixture neighbor rows");
      const signature = vi.mocked(execFile).mockImplementationOnce((...args) => {
        const error = scenario === "signature" ? new Error("fixture signature refusal") : null;
        queueMicrotask(() => (args.at(-1) as (error: Error | null) => void)(error));
        return new ChildProcess();
      });
      const spawn = vi.spyOn(nativeLaunch, "spawnVerifiedAcp");
      let target: string | undefined;
      let cleanupAttempts = 0;
      let failCleanup = scenario === "cleanup retry";
      const reserve = vi
        .spyOn(sharedSlotLeases, "beginSharedSlotLease")
        .mockImplementationOnce((_directory, { slotId }) => {
          target = path.join(roots, slotId, tokenName);
          expect(readFileSync(target, "utf8")).toBe("fixture credential");
          throw new Error("fixture reservation refusal");
        });
      const unlink = files.unlinkSync;
      const cleanup = vi.spyOn(files, "unlinkSync").mockImplementation((file) => {
        if (file === target && target !== undefined) {
          cleanupAttempts++;
          if (failCleanup) throw new Error("fixture cleanup unavailable");
        }
        return unlink(file);
      });
      const owner = antigravitySharedProcess({
        dataDir,
        authBase,
        environment: { HOME: dataDir },
        executable: realpathSync(process.execPath),
        bindingHostId: "c3-startup-fixture",
      });
      const attempt = () => owner.create({ workspace: dataDir, onEvent: vi.fn() });
      try {
        await expect(attempt()).rejects.toThrow();
        expect(signature).toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(readSharedSlotLease(dataDir, authBase)).toBeNull();
        if (scenario === "signature") {
          expect(reserve).not.toHaveBeenCalled();
          expect(readdirSync(roots)).toEqual(["fixture-neighbor"]);
        } else {
          expect(reserve).toHaveBeenCalledOnce();
          expect(cleanupAttempts).toBe(1);
          if (scenario === "cleanup retry") {
            expect(existsSync(target!)).toBe(true);
            expect(owner.hasProcess).toBe(true);
            await expect(attempt()).rejects.toThrow("session-unavailable");
            expect(reserve).toHaveBeenCalledOnce();
            failCleanup = false;
            await vi.waitFor(() => expect(owner.hasProcess).toBe(false), { timeout: 5_000 });
            expect(cleanupAttempts).toBe(2);
          }
          expect(existsSync(target!)).toBe(false);
          expect(readdirSync(path.dirname(target!))).toEqual([]);
        }
        expect(readFileSync(source, "utf8")).toBe("fixture credential");
        expect(readFileSync(neighbor, "utf8")).toBe("fixture neighbor rows");
        expect(readSharedSlotLease(dataDir, authBase)).toBeNull();
      } finally {
        failCleanup = false;
        cleanup.mockRestore();
        reserve.mockRestore();
        spawn.mockRestore();
        await closeAntigravitySharedProcesses(dataDir);
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "fails closed when shared spawn has no file credential supply",
    async () => {
      isolateSharedWriterProcessTable();
      const { cwd, file } = fixture();
      const authBase = path.join(cwd, ".gemini");
      mkdirSync(authBase, { recursive: true });
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        queueMicrotask(() => (args.at(-1) as (error: null) => void)(null));
        return new ChildProcess();
      });
      const spawn = vi.spyOn(nativeLaunch, "spawnVerifiedAcp").mockImplementation(() => {
        throw new Error("native spawn must not be reached");
      });
      try {
        const owner = antigravitySharedProcess({
          dataDir: realpathSync(cwd),
          authBase: realpathSync(authBase),
          environment: { HOME: cwd },
          executable: realpathSync(file),
          bindingHostId: "missing-token-host",
        });
        await expect(owner.create({ workspace: cwd, onEvent: vi.fn() })).rejects.toMatchObject({
          reason: "antigravity-login-required",
        });
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        spawn.mockRestore();
        await closeAntigravitySharedProcesses(cwd);
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "C3 observes the real shared child roots and the intent, active and retired lease",
    async () => {
      isolateSharedWriterProcessTable();
      const { cwd } = fixture();
      const dataDir = realpathSync(cwd);
      const home = path.join(dataDir, "isolated home");
      const authBase = path.join(home, ".gemini");
      const executable = realpathSync(process.execPath);
      mkdirSync(authBase, { recursive: true });
      mkdirSync(path.join(authBase, "antigravity-cli"), { recursive: true });
      writeFileSync(
        path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
        "fixture-token",
        { mode: 0o600 },
      );
      const environment = {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        GEMINI_HOME: home,
        PATH: "/usr/bin:/bin",
      };
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        expect(args[0]).toBe("/usr/bin/codesign");
        expect(args[1]).toContain(executable);
        queueMicrotask(() => (args.at(-1) as (error: null) => void)(null));
        return new ChildProcess();
      });
      const observeLease = () => readSharedSlotLease(dataDir, authBase);
      const spawnVerified = nativeLaunch.spawnVerifiedAcp;
      let intent: ReturnType<typeof observeLease> = null;
      let child: ChildProcess | undefined;
      let exited: Promise<unknown> | undefined;
      const spawn = vi.spyOn(nativeLaunch, "spawnVerifiedAcp").mockImplementation((...input) => {
        const [, , slot] = input;
        intent = observeLease();
        writeFileSync(
          path.join(slot, "acp"),
          `
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const [authFlag, auth, appDataFlag, relative] = process.argv.slice(2);
const effectiveSlot = fs.realpathSync(path.resolve(auth, relative));
const credential = fs.readFileSync(path.join(effectiveSlot, "antigravity-oauth-token-unified"), "utf8");
const peerLog = path.join(process.cwd(), "peer.json");
const input = require("node:readline").createInterface({ input: process.stdin });
const database = new DatabaseSync(${JSON.stringify(managedLedgerPath(dataDir))}, { readOnly: true });
input.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    const lease = database.prepare(
      "SELECT state, slot_id AS slotId, lease_epoch AS leaseEpoch, pid FROM managed_shared_slot_leases WHERE auth_base=?",
    ).get(auth);
    fs.writeFileSync(peerLog, JSON.stringify({
      home: process.env.HOME, userProfile: process.env.USERPROFILE,
      xdgConfig: process.env.XDG_CONFIG_HOME, xdgData: process.env.XDG_DATA_HOME,
      geminiHome: process.env.GEMINI_HOME,
      authFlag, auth, appDataFlag, relative, effectiveSlot, cwd: process.cwd(),
      executable: fs.realpathSync(process.execPath), credentialSupplied: credential === "fixture-token",
      pid: process.pid, lease,
    }));
  }
  const result = method === "initialize"
    ? {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      }
    : method === "session/new" ? { sessionId: "fixture-shared" } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
input.on("close", () => database.close());
`,
        );
        child = spawnVerified(...input);
        exited = once(child, "close");
        return child;
      });
      try {
        const options = {
          dataDir,
          authBase,
          environment,
          executable,
          bindingHostId: "synthetic-host",
        };
        const owner = antigravitySharedProcess(options);
        const session = await owner.create({ workspace: dataDir, onEvent: vi.fn() });
        expect(session.nativeId).toBe("fixture-shared");
        expect(spawn).toHaveBeenCalledOnce();
        const [, , slot, , , , login] = spawn.mock.calls[0]!;
        expect(login).toBe(environment);
        expect(environment.HOME).toBe(home);
        expect(path.dirname(slot)).toBe(path.join(dataDir, "antigravity", "shared-slots"));
        const slotId = path.basename(slot);
        expect(intent).toMatchObject({
          authBase,
          bindingHostId: options.bindingHostId,
          slotId,
          leaseEpoch: 1,
          hostInstanceId: expect.any(String),
          state: "intent",
          process: null,
        });
        const peer = JSON.parse(readFileSync(path.join(slot, "peer.json"), "utf8"));
        expect(peer).toStrictEqual({
          home: userInfo().homedir,
          authFlag: "--gemini-dir",
          auth: authBase,
          appDataFlag: "--app-data-dir",
          relative: path.relative(authBase, slot),
          effectiveSlot: realpathSync(slot),
          cwd: realpathSync(slot),
          executable,
          credentialSupplied: true,
          pid: child?.pid,
          lease: { state: "active", slotId, leaseEpoch: 1, pid: child?.pid },
        });
        const birth = macProcessExecutableIdentity(peer.pid);
        expect(birth).toMatchObject({ pid: peer.pid, pgid: peer.pid, executable });
        const active = observeLease();
        expect(active).toMatchObject({
          ...intent,
          state: "active",
          process: { pid: peer.pid, pgid: peer.pid, startTime: birth?.startTime },
          recordedAt: expect.any(Number),
        });
        expect(() =>
          antigravitySharedProcess({ ...options, bindingHostId: "another-host" }),
        ).toThrow("session-unavailable");
        expect(spawn).toHaveBeenCalledOnce();

        await expect(owner.close()).resolves.toBe(true);
        await exited;
        expect(observeLease()).toMatchObject({
          ...active,
          state: "retired",
          recordedAt: expect.any(Number),
        });
      } finally {
        child?.stdin?.end();
        try {
          await exited;
          await closeAntigravitySharedProcesses(dataDir);
        } finally {
          spawn.mockRestore();
        }
      }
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
        afterExit: () => closed.resolve(),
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
      const events = trace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.kind === "antigravity-worker-admission");
      const stages = events.map(({ stage, result }) => [stage, result]);
      expect(stages).toEqual([
        ["list-command", "ready"],
        ["list-permit", "ready"],
        ["directory-source", "started"],
        ["list-ticket-permit", "ready"],
        ["list-ticket-identity", "ready"],
        ["codesign", "ready"],
        ["list-spawn-permit", "ready"],
        ["list-spawn-identity", "ready"],
        ["list-spawn", "ready"],
        ["list-initialize", "ready"],
        ["directory-source", "handshake"],
        ["directory-source", "requested"],
        ["directory-source", "complete"],
        ["list-rpc", "ready"],
      ]);
      expect(
        events
          .filter(({ stage }) => stage === "directory-source")
          .map(({ sourceGeneration }) => sourceGeneration),
      ).toEqual([1, 1, 1, 1]);
      expect(trace).not.toMatch(/fixture|private|native/);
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
