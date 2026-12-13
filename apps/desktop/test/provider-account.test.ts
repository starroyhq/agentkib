// @vitest-environment node
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { Commands } from "../../../packages/backend/src/commands";
import * as commandResolution from "../../../packages/backend/src/command-resolution";
import { launchAccountTerminal } from "../../../packages/backend/src/sessions/interactive-terminal";
import { requestProviderAccount } from "../../../packages/backend/src/sessions/providers";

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
