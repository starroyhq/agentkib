// @vitest-environment node
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import * as commandResolution from "../../../packages/backend/src/command-resolution";
import { launchClaudeLoginTerminal } from "../../../packages/backend/src/session-handoff-launch";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("cross-spawn", () => ({ default: spawn }));

const hostPlatform = process.platform;
const platformProperty = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platformProperty);
  vi.restoreAllMocks();
  spawn.mockReset();
});

it.each([
  ["darwin", "Terminal.app", true],
  ["linux", "xdg-terminal-exec", true],
  ["win32", "Windows Terminal", true],
  ["darwin", "Terminal.app", false],
  ["win32", "Windows Terminal", false],
] as const)(
  "opens the host's Claude login in the %s system terminal (%s, explicit config: %s)",
  async (platform, terminal, override) => {
    Object.defineProperty(process, "platform", { value: platform });
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentkib-claude-login-")));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const executable = path.join(root, "fixture claude");
    const configDirectory = override ? path.join(root, "profile's 100% settings") : null;
    const launcher = path.join(root, "native terminal");
    const env = { HOME: root, CLAUDE_CONFIG_DIR: path.join(root, "other profile") };

    writeFileSync(launcher, "synthetic terminal");
    writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$CLAUDE_CONFIG_DIR" "$PWD" "$@"\n', {
      mode: 0o700,
    });
    vi.spyOn(commandResolution, "resolveCommand").mockReturnValue(launcher);
    const commands = new Commands();
    vi.spyOn(commands, "run").mockResolvedValue({
      bytes: Buffer.alloc(0),
      error: "",
      success: true,
      truncated: false,
      exitCode: 0,
    });
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    let script: string | undefined;
    spawn.mockImplementation((_launcher: string, args: string[]) => {
      script = args.at(-1)!;
      const folder = path.dirname(script);
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      queueMicrotask(() => {
        child.emit("spawn");
        if (platform === "darwin") child.emit("exit", 0, null);
      });
      return child;
    });

    await expect(
      launchClaudeLoginTerminal(executable, configDirectory, root, commands, env),
    ).resolves.toEqual({ terminal });
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(
      platform === "darwin" ? "/usr/bin/open" : launcher,
      platform === "darwin"
        ? ["-a", "Terminal.app", script]
        : platform === "win32"
          ? ["/d", "/k", script]
          : [script],
      expect.objectContaining({ stdio: "ignore" }),
    );
    expect(child.unref).toHaveBeenCalledOnce();
    if (platform === "win32") {
      const batch = readFileSync(script!, "utf8");
      expect(batch).toContain(
        `set "CLAUDE_CONFIG_DIR=${configDirectory?.replaceAll("%", "%%") ?? ""}"`,
      );
      expect(batch).toContain(`"${executable.replaceAll("%", "%%")}" "auth" "login"`);
    } else if (hostPlatform !== "win32") {
      const result = spawnSync("/bin/sh", [script!], {
        cwd: root,
        encoding: "utf8",
        env: { ...env, PATH: "/usr/bin:/bin" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        configDirectory ?? "",
        root,
        "auth",
        "login",
      ]);
      expect(existsSync(script!)).toBe(false);
    }
  },
);
