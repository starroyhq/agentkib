// @vitest-environment node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ensureNoWindowsClaudeRecoveryOwner,
  verifyWindowsRecoveryOwner,
} from "../../../packages/backend/src/agents/claude/claude-windows-recovery-owner";
import { nativeBindings } from "../../../packages/backend/src/native-files";

const heldOpen = "process.send('ready'); process.once('message', () => process.disconnect());";

function windowsProcessStart(pid: number): string {
  const kernel = nativeBindings().load("kernel32.dll");
  const open = kernel.func("__stdcall", "OpenProcess", "intptr_t", ["uint32_t", "int", "uint32_t"]);
  const times = kernel.func("__stdcall", "GetProcessTimes", "int", [
    "intptr_t",
    "void *",
    "void *",
    "void *",
    "void *",
  ]);
  const close = kernel.func("__stdcall", "CloseHandle", "int", ["intptr_t"]);
  const handle = open(0x1000, 0, pid);
  if (!handle) throw new Error("Could not open the Windows fixture process");
  try {
    const created = Buffer.alloc(8);
    if (!times(handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)))
      throw new Error("Could not read the Windows fixture process creation time");
    return created.readBigUInt64LE(0).toString();
  } finally {
    close(handle);
  }
}

async function readVerdict(environment: NodeJS.ProcessEnv, nativeId: string) {
  try {
    await ensureNoWindowsClaudeRecoveryOwner(environment, nativeId);
    return { verdict: "idle" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { verdict: error.message, reason: error.cause };
  }
}

describe("Windows recovery ownership observations", () => {
  type Probe = Parameters<typeof verifyWindowsRecoveryOwner>[1];
  const pid = process.pid === 42_000 ? 42_004 : 42_000;
  const target = randomUUID();
  const other = randomUUID();
  const snapshot = (image: string) => new Map([[pid, image]]);
  const registration = (sessionId: string, processStartedAt: bigint | null = 100n) => ({
    sessionId,
    pidDomain: `win32:${hostname().toLowerCase()}`,
    exactProcessStart: processStartedAt !== null,
    processStartedAt,
  });
  const registry = (
    entry?: ReturnType<typeof registration>,
  ): ReturnType<Probe["registrations"]> => ({
    entries: new Map(entry ? [[pid, entry]] : []),
    unreadable: new Set<number>(),
  });
  const processHandle = (image: string, createdAt = 100n) => ({
    state: "opened" as const,
    image,
    createdAt,
    commandReadable: true,
    claudeEntry: false,
    namesTarget: false,
    running: vi.fn(() => true),
    close: vi.fn(),
  });

  it("reads the replacement's identity on the live handle after a PID is reused", () => {
    const handle = processHandle("claude.exe");
    const open = vi.fn(() => handle);
    const probe = {
      open,
      snapshot: vi
        .fn()
        .mockReturnValueOnce(snapshot("editor.exe"))
        .mockReturnValue(snapshot("claude.exe")),
      registrations: () => registry(),
    };
    expect(() => verifyWindowsRecoveryOwner(target, probe)).toThrow("claude-owner-busy");
    expect(open).toHaveBeenCalledExactlyOnceWith(pid, target);
    expect(handle.running).toHaveBeenCalledOnce();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("blocks when the replacement's handle is denied and only the newer snapshot names Claude", () => {
    const open = vi.fn(() => ({ state: "unavailable" as const }));
    const probe = {
      open,
      snapshot: vi
        .fn()
        .mockReturnValueOnce(snapshot("editor.exe"))
        .mockReturnValue(snapshot("claude.exe")),
      registrations: () => registry(),
    };
    expect(() => verifyWindowsRecoveryOwner(target, probe)).toThrow(
      "claude-owner-check-unavailable",
    );
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each(["unavailable", "exited"] as const)(
    "detects a replacement visible only after the second handle open reports %s",
    (state) => {
      const open = vi.fn().mockReturnValueOnce({ state: "unavailable" }).mockReturnValue({ state });
      const observed = vi
        .fn()
        .mockReturnValueOnce(snapshot("editor.exe"))
        .mockReturnValueOnce(snapshot("editor.exe"))
        .mockReturnValue(snapshot("claude.exe"));
      expect(() =>
        verifyWindowsRecoveryOwner(target, {
          snapshot: observed,
          registrations: () => registry(),
          open,
        }),
      ).toThrow("claude-owner-check-unavailable");
      expect(open).toHaveBeenCalledTimes(2);
    },
  );

  it("does not mistake stable access-denied system processes for a replacement writer", () => {
    const open = vi.fn(() => ({ state: "unavailable" as const }));
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("csrss.exe"),
        registrations: () => registry(),
        open,
      }),
    ).not.toThrow();
  });

  it("blocks when a process first appears in the final observation without a live handle", () => {
    const system = snapshot("csrss.exe");
    const newWriter = new Map([...system, [pid + 4, "claude.exe"]]);
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: vi
          .fn()
          .mockReturnValueOnce(system)
          .mockReturnValueOnce(system)
          .mockReturnValue(newWriter),
        registrations: () => registry(),
        open: () => ({ state: "unavailable" }),
      }),
    ).toThrow("claude-owner-check-unavailable");
  });

  it("discards an old target registration after an unrelated process reuses the PID", () => {
    const handle = processHandle("editor.exe", 300n);
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("editor.exe"),
        registrations: () => registry(registration(target, 100n)),
        open: () => handle,
      }),
    ).not.toThrow();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("keeps a target registration with an unverified process generation blocked", () => {
    const handle = processHandle("launcher.exe", 300n);
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("launcher.exe"),
        registrations: () => registry(registration(target, null)),
        open: () => handle,
      }),
    ).toThrow("claude-owner-busy");
  });

  it("does not use an OS-only PID domain to exclude a live process or discard a target registration", () => {
    const claude = processHandle("claude.exe");
    const otherOnUnknownHost = { ...registration(other), pidDomain: "win32" };
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("claude.exe"),
        registrations: () => registry(otherOnUnknownHost),
        open: () => claude,
      }),
    ).toThrow("claude-owner-busy");

    const replacement = processHandle("editor.exe", 300n);
    const targetOnUnknownHost = { ...registration(target, 100n), pidDomain: "win32" };
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("editor.exe"),
        registrations: () => registry(targetOnUnknownHost),
        open: () => replacement,
      }),
    ).toThrow("claude-owner-busy");
  });

  it("excludes a live Claude process only with a current registration for a different session", () => {
    const handle = processHandle("claude.exe");
    const probe = {
      snapshot: () => snapshot("claude.exe"),
      registrations: () => registry(registration(other)),
      open: () => handle,
    };
    expect(() => verifyWindowsRecoveryOwner(target, probe)).not.toThrow();
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        ...probe,
        registrations: () => registry(registration(other, 50n)),
      }),
    ).toThrow("claude-owner-busy");
  });

  it("uses a stable live registration after interactive resume instead of stale launch arguments", () => {
    const handle = { ...processHandle("claude.exe"), namesTarget: true };
    const probe = {
      snapshot: () => snapshot("claude.exe"),
      registrations: () => registry(registration(other)),
      open: () => handle,
    };
    expect(() => verifyWindowsRecoveryOwner(target, probe)).not.toThrow();
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        ...probe,
        registrations: vi
          .fn()
          .mockReturnValueOnce(registry(registration(target)))
          .mockReturnValue(registry(registration(other))),
      }),
    ).toThrow("claude-owner-busy");
  });

  it.each(["first", "latest", "both"] as const)(
    "does not exclude a live writer when %s registration times are inexact even if the value matches",
    (inexact) => {
      const exact = registration(other);
      const inexactRegistration = { ...exact, exactProcessStart: false };
      const registrations = vi
        .fn()
        .mockReturnValueOnce(registry(inexact === "latest" ? exact : inexactRegistration))
        .mockReturnValue(registry(inexact === "first" ? exact : inexactRegistration));
      expect(() =>
        verifyWindowsRecoveryOwner(target, {
          snapshot: () => snapshot("claude.exe"),
          registrations,
          open: () => ({ ...processHandle("claude.exe"), namesTarget: true }),
        }),
      ).toThrow("claude-owner-busy");
    },
  );

  it("blocks if a process registers the target between the two observations", () => {
    const handle = processHandle("launcher.exe");
    const registrations = vi
      .fn()
      .mockReturnValueOnce(registry(registration(other)))
      .mockReturnValue(registry(registration(target)));
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("launcher.exe"),
        registrations,
        open: () => handle,
      }),
    ).toThrow("claude-owner-busy");
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("checks a target registration published after both process snapshots", () => {
    const handle = processHandle("claude.exe");
    const open = vi.fn(() => handle);
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => new Map(),
        registrations: vi
          .fn()
          .mockReturnValueOnce(registry())
          .mockReturnValue(registry(registration(target))),
        open,
      }),
    ).toThrow("claude-owner-busy");
    expect(open).toHaveBeenCalledExactlyOnceWith(pid, target);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("keeps blocking when a target registration has a different machine's PID domain", () => {
    const handle = processHandle("claude.exe");
    const foreign = { ...registration(target), pidDomain: "win32:other-recovery-host" };
    expect(() =>
      verifyWindowsRecoveryOwner(target, {
        snapshot: () => snapshot("claude.exe"),
        registrations: () => registry(foreign),
        open: () => handle,
      }),
    ).toThrow("claude-owner-check-unavailable");
    expect(handle.close).toHaveBeenCalledOnce();
  });
});

describe.skipIf(process.platform !== "win32")("Windows external Claude recovery owner", () => {
  it.each(["session flag", "native registry", "official Node entry"] as const)(
    "requires a fresh process scan after a live writer identified by %s exits",
    async (kind) => {
      const root = mkdtempSync(path.join(tmpdir(), "ak-win-claude-owner-"));
      const nativeId = randomUUID();
      const config = path.join(root, ".claude");
      const sessions = path.join(config, "sessions");
      const environment = { HOME: root, CLAUDE_CONFIG_DIR: config, PATH: root };
      mkdirSync(sessions, { recursive: true });

      let args = ["-e", heldOpen];
      if (kind === "session flag") args.push("--", "--resume", nativeId);
      if (kind === "official Node entry") {
        const entry = path.join(root, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
        mkdirSync(path.dirname(entry), { recursive: true });
        writeFileSync(entry, heldOpen);
        args = [entry];
      }
      const child = spawn(process.execPath, args, {
        cwd: root,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
      const finished = once(child, "close");
      void finished.catch(() => undefined);
      try {
        const [message] = await once(child, "message", { signal: AbortSignal.timeout(5_000) });
        expect(message).toBe("ready");
        if (kind === "native registry") {
          writeFileSync(
            path.join(sessions, `${child.pid}.json`),
            JSON.stringify({ pid: child.pid, pidDomain: "win32", sessionId: nativeId }),
          );
        }
        expect(await readVerdict(environment, nativeId)).toEqual({
          verdict: "claude-owner-busy",
          reason: undefined,
        });
        child.send("exit");
        const [code] = await finished;
        expect(code).toBe(0);
        expect(await readVerdict(environment, nativeId)).toEqual({ verdict: "idle" });
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await finished.catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("leaves another session's registered Claude process running while checking this session", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ak-win-claude-other-owner-"));
    const nativeId = randomUUID();
    const config = path.join(root, ".claude");
    const sessions = path.join(config, "sessions");
    const entry = path.join(root, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, heldOpen);
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const finished = once(child, "close");
    void finished.catch(() => undefined);
    try {
      const [message] = await once(child, "message", { signal: AbortSignal.timeout(5_000) });
      expect(message).toBe("ready");
      const registrationPath = path.join(sessions, `${child.pid}.json`);
      const identity = {
        pid: child.pid,
        pidDomain: `win32:${hostname().toLowerCase()}`,
        sessionId: nativeId,
      };
      const environment = { HOME: root, CLAUDE_CONFIG_DIR: config, PATH: root };
      const otherSession = randomUUID();
      const procStartFt = windowsProcessStart(child.pid!);
      const dotNetEpochOffset = 504_911_232_000_000_000n;
      writeFileSync(
        registrationPath,
        JSON.stringify({
          ...identity,
          procStart: (BigInt(procStartFt) + dotNetEpochOffset).toString(),
        }),
      );
      expect(await readVerdict(environment, otherSession)).toMatchObject({
        verdict: "claude-owner-busy",
      });
      writeFileSync(registrationPath, JSON.stringify({ ...identity, procStartFt }));
      expect(await readVerdict(environment, otherSession)).toEqual({ verdict: "idle" });
      expect(await readVerdict(environment, nativeId)).toMatchObject({
        verdict: "claude-owner-busy",
      });
    } finally {
      if (child.connected) child.send("exit");
      await finished.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed with a safe diagnostic for a matching session registered across PID domains", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ak-win-claude-owner-error-"));
    const nativeId = randomUUID();
    const config = path.join(root, ".claude");
    const sessions = path.join(config, "sessions");
    try {
      mkdirSync(sessions, { recursive: true });
      writeFileSync(
        path.join(sessions, process.pid + ".json"),
        JSON.stringify({
          pid: process.pid,
          pidDomain: "linux",
          sessionId: nativeId,
          project: "synthetic private path",
        }),
      );
      expect(await readVerdict({ HOME: root, CLAUDE_CONFIG_DIR: config }, nativeId)).toEqual({
        verdict: "claude-owner-check-unavailable",
        reason: "session-registry-foreign-pid",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
