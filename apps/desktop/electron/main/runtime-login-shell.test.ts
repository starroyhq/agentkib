// @vitest-environment node
import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimeLoginShell } from "./runtime-login-shell";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node:child_process", () => ({ spawn }));

const environment = {
  SHELL: "/bin/zsh",
  PATH: "/usr/bin:/bin",
  HOME: "/isolated-home",
  CLAUDE_CONFIG_DIR: "/isolated-home/claude",
  AGENTKIB_APP_VERSION: "0.37.0",
  ELECTRON_RUN_AS_NODE: "1",
};

function shell() {
  const child = Object.assign(new EventEmitter(), {
    pid: 48123,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  let reportSpawn!: (invocation: { file: string; args: string[]; options: SpawnOptions }) => void;
  const spawned = new Promise<{ file: string; args: string[]; options: SpawnOptions }>(
    (resolve) => {
      reportSpawn = resolve;
    },
  );
  spawn.mockImplementation((file: string, args: string[], options: SpawnOptions) => {
    reportSpawn({ file, args, options });
    return child;
  });
  return {
    child,
    spawned,
    finish(code: number) {
      child.stdout.end();
      child.stderr.end();
      child.emit("exit", code, null);
      child.emit("close", code, null);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  spawn.mockReset();
});

describe("resolveRuntimeLoginShell", () => {
  it("uses the framed login PATH and new variables while preserving the desktop configuration", async () => {
    const fixture = shell();
    const result = resolveRuntimeLoginShell(environment, "darwin");
    const { file, args, options } = await fixture.spawned;

    expect(file).toBe("/bin/zsh");
    expect(args.slice(0, 3)).toEqual(["-i", "-l", "-c"]);
    expect(options).toMatchObject({ detached: true, env: environment });
    expect(args[3]).toContain("/usr/bin/env -0");

    const marker = args[3]?.match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i)?.[0];
    if (!marker) throw new Error("Expected a login shell frame marker");

    fixture.child.stdout.write("PATH=/ignored-banner\nA login message\0");
    fixture.child.stdout.write(marker.slice(0, 12));
    fixture.child.stdout.write(marker.slice(12) + "\0PATH=/tools/bin:/usr/bin:/bin\0");
    fixture.child.stdout.write(
      [
        "HOME=/different-home",
        "CLAUDE_CONFIG_DIR=/different-config",
        "AGENTKIB_APP_VERSION=0.0.1",
        "AGENTKIB_SHELL_ONLY=ignored",
        "ELECTRON_RUN_AS_NODE=0",
        "ELECTRON_SHELL_ONLY=ignored",
        "GOPATH=/login-only/go",
        "MULTILINE=first line\nsecond line=still the value",
        "",
        marker,
        "PATH=/ignored-trailer\0",
      ].join("\0"),
    );
    fixture.finish(0);

    await expect(result).resolves.toEqual({
      environment: {
        PATH: "/tools/bin:/usr/bin:/bin",
        GOPATH: "/login-only/go",
        MULTILINE: "first line\nsecond line=still the value",
      },
    });
  });

  it.each([
    [0, "invalid-output"],
    [1, "shell-failed"],
  ] as const)(
    "uses the inherited environment after a shell exits with status %d without a frame",
    async (code, failure) => {
      const fixture = shell();
      const result = resolveRuntimeLoginShell(environment, "darwin");
      await fixture.spawned;

      fixture.child.stdout.write("PATH=/banner-only\n");
      fixture.child.stderr.write("local shell details");
      fixture.finish(code);

      await expect(result).resolves.toEqual({ environment: {}, failure });
    },
  );

  it("uses the inherited environment after a spawn error", async () => {
    const fixture = shell();
    const result = resolveRuntimeLoginShell(environment, "darwin");
    await fixture.spawned;

    fixture.child.emit("error", new Error("shell details from the operating system"));

    await expect(result).resolves.toEqual({ environment: {}, failure: "spawn-failed" });
  });

  it("kills a stalled shell's process group at the deadline and closes the stdout reader", async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const fixture = shell();
    const result = resolveRuntimeLoginShell(environment, "darwin");
    const settled = vi.fn();
    void result.then(settled);
    await fixture.spawned;

    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ environment: {}, failure: "timeout" });
    expect(kill).toHaveBeenCalledExactlyOnceWith(-fixture.child.pid, "SIGKILL");
    expect(fixture.child.stdout.destroyed).toBe(true);
  });

  it("keeps the Windows environment without running a shell", async () => {
    await expect(resolveRuntimeLoginShell(environment, "win32")).resolves.toEqual({
      environment: {},
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});
