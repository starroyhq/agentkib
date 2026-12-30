// @vitest-environment node
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { runningCodexSessions } from "../../../packages/backend/src/agents/codex/codex-account-activity";
import { accountBlocking } from "../../../packages/backend/src/sessions/account-blocking";
import { Commands } from "../../../packages/backend/src/commands";
import * as commandResolution from "../../../packages/backend/src/command-resolution";
import { launchAccountTerminal } from "../../../packages/backend/src/sessions/interactive-terminal";
import {
  requestHostProviderAccount,
  requestProviderAccount,
} from "../../../packages/backend/src/sessions/providers";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("cross-spawn", () => ({ default: spawn }));

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  vi.restoreAllMocks();
  spawn.mockReset();
});

function fixture() {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ak-account-fixture-")));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const executable = path.join(home, "codex fake");
  const config = path.join(home, "scope's $profile");
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$CODEX_HOME" "$HOME" "$PWD" "$@"\n', {
    mode: 0o700,
  });
  vi.spyOn(commandResolution, "resolveCommand").mockReturnValue(executable);
  const commands = new Commands();
  vi.spyOn(commands, "run").mockResolvedValue({
    bytes: Buffer.alloc(0),
    error: "",
    success: true,
    truncated: false,
    exitCode: 0,
  });
  const context = {
    commands,
    runtime: { runningSessionIds: () => [], accountBlock: async () => undefined },
    environment: { HOME: home, CODEX_HOME: config },
    policy: { dataDir: home, isEnabled: vi.fn(() => true), launchRevision: vi.fn(() => 1) },
    launchClaude: vi.fn(async () => ({})),
  };
  return { context, home, config, executable };
}

function captureTerminalScript(exitCode = 0) {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  let script: string | undefined;
  spawn.mockImplementation((_launcher, args: string[]) => {
    script = args.at(-1)!;
    const folder = path.dirname(script);
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("exit", exitCode, null);
    });
    return child;
  });
  return () => script!;
}

it("starts Codex login in the host's scope and leaves the terminal interaction to the CLI", async () => {
  if (realPlatform.value === "win32") return;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home, config } = fixture();
  const script = captureTerminalScript();
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).resolves.toEqual({ started: "terminal" });
  const result = spawnSync("/bin/sh", [script()], {
    cwd: home,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: "/elsewhere", CODEX_HOME: "/different" },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trimEnd().split("\n")).toEqual([config, home, home, "login"]);
  expect(existsSync(script())).toBe(false);
  expect(spawn.mock.calls[0]?.[2]).toMatchObject({ stdio: "ignore" });
});

it("keeps the provider login lock after the terminal launcher returns", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home } = fixture();
  const script = captureTerminalScript();
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).resolves.toEqual({ started: "terminal" });

  // `/usr/bin/open -a Terminal.app` has returned, but the terminal command has
  // not run yet. A second window must still see the host-side intent lease.
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).rejects.toThrow("login-in-progress");

  // The launcher clears the lease only when its command exits.
  const result = spawnSync("/bin/sh", [script()], { cwd: home, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
});

it("keeps the provider login lock when the host runtime is rebuilt", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home } = fixture();
  const script = captureTerminalScript();
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).resolves.toEqual({ started: "terminal" });

  const rebuilt = {
    ...context,
    runtime: { runningSessionIds: () => [], accountBlock: context.runtime.accountBlock },
  };
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, rebuilt),
  ).rejects.toThrow("login-in-progress");

  const result = spawnSync("/bin/sh", [script()], { cwd: home, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
});

it("keeps a group marker when the child process is still alive", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home } = fixture();
  const marker = path.join(home, "account-login", "codex.active");
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, "111:222");
  const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (pid === -222) return true;
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  const runtime = { runningSessionIds: () => [], accountBlock: context.runtime.accountBlock };
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, { ...context, runtime }),
  ).rejects.toThrow("login-in-progress");
  expect(kill).toHaveBeenCalledWith(-222, 0);
});

it("keeps an EPERM marker as unknown and blocks login", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home } = fixture();
  const marker = path.join(home, "account-login", "codex.active");
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, "333:444");
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("permission denied"), { code: "EPERM" });
  });
  const runtime = { runningSessionIds: () => [], accountBlock: context.runtime.accountBlock };
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, { ...context, runtime }),
  ).rejects.toThrow("login-in-progress");
  expect(kill).toHaveBeenCalled();
});

it("refuses a Codex login without an account evidence reader", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context } = fixture();
  const runtime = { runningSessionIds: () => [] };
  captureTerminalScript();
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, { ...context, runtime }),
  ).rejects.toThrow("account_unavailable");
  expect(spawn).not.toHaveBeenCalled();
});

it("rejects a failed macOS terminal handoff and removes the launcher", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context } = fixture();
  const script = captureTerminalScript(1);
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).rejects.toThrow("Terminal.app could not open the launcher");
  expect(existsSync(path.dirname(script()))).toBe(false);
});

it("rejects in the login script when the terminal's executable check fails", async () => {
  if (realPlatform.value === "win32") return;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context, home, executable } = fixture();
  const script = captureTerminalScript();
  const marker = path.join(home, "check");
  writeFileSync(marker, '#!/bin/sh\nprintf "checked\\n"\nexit 1\n', { mode: 0o700 });
  await launchAccountTerminal(context.commands, context.environment, () => ({
    executable,
    cwd: home,
    arguments: [],
    check: { executable: marker, arguments: [] },
  }));
  const result = spawnSync("/bin/sh", [script()], { cwd: home, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("checked\n");
  expect(existsSync(script())).toBe(false);
});

it.each([
  [{ account: { type: "chatgpt", email: "fixture-private@example.test" } }, "signed-in"],
  [{ account: null, requiresOpenaiAuth: false }, "external"],
  [{ account: null, requiresOpenaiAuth: true }, "signed-out"],
  [{ account: null }, "signed-out"],
  [{}, "unknown"],
] as const)("projects only Codex account state from %j", async (reply, state) => {
  const { context, config, executable } = fixture();
  const request = vi.fn(async () => reply);
  const close = vi.fn(async () => {});
  const start = vi
    .spyOn(CodexAppServerSession, "start")
    .mockResolvedValue({ request, close } as unknown as CodexAppServerSession);
  await expect(
    requestProviderAccount({ agent: "codex", action: "status" }, context),
  ).resolves.toEqual({ state, loginAvailable: true });
  expect(start).toHaveBeenCalledExactlyOnceWith(
    executable,
    expect.any(String),
    config,
    context.environment,
    undefined,
    expect.any(Function),
  );
  expect(request).toHaveBeenCalledExactlyOnceWith("account/read", { refreshToken: false });
  expect(close).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

it("uses Claude's existing local recovery launcher", async () => {
  const { context } = fixture();
  await expect(
    requestProviderAccount({ agent: "claude-code", action: "login" }, context),
  ).resolves.toEqual({ started: "terminal" });
  expect(context.launchClaude).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

it("rechecks the native queue even when the previous Codex status was available", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context } = fixture();
  captureTerminalScript();
  const native = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue({ reason: "codex-native-queue" });
  const guarded = { ...context, runtime: { ...context.runtime, accountBlock: native } };
  vi.spyOn(CodexAppServerSession, "start").mockResolvedValue({
    request: async () => ({ account: { type: "chatgpt" } }),
    close: async () => {},
  } as unknown as CodexAppServerSession);
  const request = (action: "status" | "login") =>
    requestProviderAccount({ agent: "codex", action }, guarded);
  await expect(request("status")).resolves.toEqual({ state: "signed-in", loginAvailable: true });
  await expect(request("login")).rejects.toThrow("codex-native-queue");
  await expect(request("status")).resolves.toEqual({
    state: "signed-in",
    loginAvailable: false,
    blocking: { reason: "codex-native-queue" },
  });
  native.mockRejectedValueOnce(new Error("private native error"));
  await expect(request("status")).resolves.toEqual({ state: "signed-in", loginAvailable: false });
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["codex", "claude-code", "deepseek-harness", "devin", "antigravity"] as const)(
  "blocks %s account launch from another window while resident work is active",
  async (agent) => {
    const { context } = fixture();
    vi.spyOn(Commands.prototype, "run").mockRejectedValue(new Error("unexpected launch"));
    const host = { environment: context.environment, launchClaudeLogin: context.launchClaude };
    const runtime = {
      *runningSessionIds(inspect?: (id: string) => void) {
        inspect?.("approval");
        inspect?.("running");
        yield "running";
      },
    };
    await expect(
      requestHostProviderAccount({ agent, action: "login" }, host, context.policy, runtime),
    ).rejects.toThrow("running-turn");
    expect(context.launchClaude).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("counts waiting and running sessions once each in the status returned to another window", async () => {
  const { context } = fixture();
  const runtime = {
    *runningSessionIds(inspect?: (id: string) => void) {
      inspect?.("approval");
      inspect?.("running");
      yield "running";
    },
  };
  await expect(
    requestHostProviderAccount(
      { agent: "deepseek-harness", action: "status" },
      { environment: context.environment, launchClaudeLogin: context.launchClaude },
      context.policy,
      runtime,
    ),
  ).resolves.toMatchObject({
    loginAvailable: false,
    blocking: { reason: "running-turn", count: 2 },
  });
});

it("counts resident Codex work awaiting input for login without inflating the running turn metric", () => {
  const resident = (status: string, connected = true, closed = false) => ({
    session: { connected, closed },
    state: { status, turnId: null },
  });
  const starting = new Map([["opening", resident("starting", false)]]);
  const runners = new Map([
    ["turn", resident("running")],
    ["approval", resident("awaiting-approval")],
    ["question", resident("waiting-input")],
    ["idle", resident("idle")],
    ["closed", resident("running", false, true)],
  ]);
  expect([...runningCodexSessions(starting, runners)]).toEqual(["turn"]);
  expect(
    accountBlocking({
      runningSessionIds: (inspect) => runningCodexSessions(starting, runners, inspect),
    }),
  ).toEqual({ reason: "running-turn", count: 4 });
});

it("refuses another login on the same host provider only until the handoff settles", async () => {
  const { context } = fixture();
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const launchClaudeLogin = vi.fn().mockReturnValueOnce(held);
  const host = { environment: context.environment, launchClaudeLogin };
  const runtime = { runningSessionIds: () => [] };
  const launch = () =>
    requestHostProviderAccount(
      { agent: "claude-code", action: "login" },
      host,
      context.policy,
      runtime,
    );
  const first = launch();
  try {
    await expect(launch()).rejects.toThrow("login-in-progress");
    expect(launchClaudeLogin).toHaveBeenCalledOnce();
  } finally {
    finish();
    await first;
  }
  await expect(launch()).resolves.toEqual({ started: "terminal" });
});

it("rechecks the host before launching if a turn started during terminal preparation", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context } = fixture();
  const sessions: string[] = [];
  const runtime = { runningSessionIds: () => sessions };
  captureTerminalScript();
  vi.mocked(context.commands.run).mockImplementationOnce(async () => {
    sessions.push("other-window");
    return { bytes: Buffer.alloc(0), error: "", success: true, truncated: false, exitCode: 0 };
  });
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, { ...context, runtime }),
  ).rejects.toThrow("running-turn");
  expect(spawn).not.toHaveBeenCalled();
});

it("refuses a relative Codex profile before opening a terminal", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const { context } = fixture();
  context.environment.CODEX_HOME = "relative-codex-home";
  await expect(
    requestProviderAccount({ agent: "codex", action: "status" }, context),
  ).resolves.toEqual({ state: "unknown", loginAvailable: false });
  await expect(
    requestProviderAccount({ agent: "codex", action: "login" }, context),
  ).rejects.toThrow("account_unavailable");
  expect(spawn).not.toHaveBeenCalled();
});
