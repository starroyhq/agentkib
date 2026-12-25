// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { CodexAppServerSession } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { McpStdioTransport } from "../../../packages/backend/src/mcp-stdio-transport";
import { nativeBindings } from "../../../packages/backend/src/native-files";
import {
  windowsProcessTree,
  type WindowsProcessTree,
} from "../../../packages/backend/src/native-process";
import { spawnWindowsJobCommand } from "./fixtures/windows-job-command";

const argvFixture = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id } = JSON.parse(line);
    if (id === undefined) return;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id, result: { cwd: process.cwd(), args: process.argv.slice(2) },
    }) + "\\n");
  });
`;

function makeLaunchFixture() {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib launch fixture ")));
  const windows = process.platform === "win32";
  const script = path.join(cwd, "fixture server.cjs");
  const wrapper = path.join(cwd, windows ? "fixture launcher.cmd" : "fixture launcher");
  writeFileSync(script, argvFixture);
  writeFileSync(
    wrapper,
    windows
      ? '@echo off\r\n"%AK_FIXTURE_NODE%" "%AK_FIXTURE_SCRIPT%" %*\r\n'
      : '#!/bin/sh\nexec "$AK_FIXTURE_NODE" "$AK_FIXTURE_SCRIPT" "$@"\n',
    { mode: 0o755 },
  );
  const { SystemRoot, PATH } = process.env;
  return {
    cwd,
    script,
    wrapper,
    env: {
      ...(SystemRoot ? { SystemRoot } : {}),
      ...(PATH ? { PATH } : {}),
      AK_FIXTURE_NODE: process.execPath,
      AK_FIXTURE_SCRIPT: script,
    },
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

describe("Agent and MCP process launch with spaces in paths", () => {
  it("opens a Codex app-server via the installed command shape", async () => {
    const fixture = makeLaunchFixture();
    try {
      const session = await CodexAppServerSession.start(
        fixture.wrapper,
        fixture.cwd,
        fixture.cwd,
        fixture.env,
      );
      try {
        expect(await session.request("thread/list", {})).toEqual({
          cwd: fixture.cwd,
          args: ["app-server", "--stdio"],
        });
      } finally {
        await session.close();
      }
      expect(session.closed).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it.each(["launcher", "executable"] as const)(
    "round-trips MCP arguments through the %s",
    async (kind) => {
      const fixture = makeLaunchFixture();
      const args = ["--workspace", fixture.cwd];
      if (kind === "executable") args.push("--label", 'local "fixture"');
      const transport = new McpStdioTransport({
        command: kind === "launcher" ? fixture.wrapper : process.execPath,
        args: kind === "launcher" ? args : [fixture.script, ...args],
        env: fixture.env,
        cwd: fixture.cwd,
      });
      try {
        await transport.start();
        const reply = Promise.withResolvers<unknown>();
        const deadline = AbortSignal.timeout(4000);
        deadline.addEventListener("abort", () => reply.reject(deadline.reason), { once: true });
        transport.onmessage = reply.resolve;
        transport.onerror = reply.reject;
        await transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
        expect(await reply.promise).toEqual({
          jsonrpc: "2.0",
          id: 1,
          result: { cwd: fixture.cwd, args },
        });
      } finally {
        await transport.close();
        fixture.cleanup();
      }
    },
  );
});

const gatedLauncher = `
  process.once("message", () => {
    const { spawn } = require("node:child_process");
    const detached = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    detached.once("error", () => {
      process.exitCode = 1;
      process.disconnect();
    });
    detached.once("spawn", () => {
      detached.unref();
      process.send(detached.pid, () => process.disconnect());
    });
  });
`;

describe.skipIf(process.platform !== "win32")("owned process tree on Windows", () => {
  it("contains the relay-style command and its detached descendant before opening the launch gate", async () => {
    const fixture = await spawnWindowsJobCommand(process.execPath, [
      "-e",
      `
        const child = require("node:child_process").spawn(process.execPath, [
          "-e", "setTimeout(() => {}, 20000)"
        ], { detached: true, stdio: "ignore", windowsHide: true });
        child.once("spawn", () => {
          console.log(child.pid);
          child.unref();
        });
      `,
    ]);
    const output = createInterface({ input: fixture.child.stdout! });
    try {
      const [line] = await once(output, "line", { signal: AbortSignal.timeout(5_000) });
      const pid = Number(line);
      expect(pid).toBeGreaterThan(1);
      expect(process.kill(pid, 0)).toBe(true);
      await fixture.close();
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      output.close();
      await fixture.close();
    }
  });

  it("confirms a detached member exited even after the gated launcher already exited", async () => {
    const deadline = AbortSignal.timeout(10000);
    const launcher = spawn(process.execPath, ["-e", gatedLauncher], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    let tree: WindowsProcessTree | undefined;
    try {
      await once(launcher, "spawn", { signal: deadline });
      tree = windowsProcessTree(launcher.pid!);
      const exited = once(launcher, "exit", { signal: deadline });
      const childReported = once(launcher, "message", { signal: deadline });
      launcher.send("start");
      const [[code], [pid]] = await Promise.all([exited, childReported]);
      expect(code).toBe(0);
      expect(Number.isSafeInteger(pid)).toBe(true);

      const kernel32 = nativeBindings().load("kernel32.dll");
      const open = kernel32.func("__stdcall", "OpenProcess", "intptr_t", [
        "uint32_t",
        "int",
        "uint32_t",
      ]);
      const wait = kernel32.func("__stdcall", "WaitForSingleObject", "uint32_t", [
        "intptr_t",
        "uint32_t",
      ]);
      const close = kernel32.func("__stdcall", "CloseHandle", "int", ["intptr_t"]);
      const child = open(0x00100000, 0, pid);
      expect(child).toBeTruthy();
      try {
        expect(wait(child, 0)).toBe(258); // WAIT_TIMEOUT
      } finally {
        close(child);
      }
      await tree.terminateAndConfirm(); // The kernel confirms the original Job is empty.
      await tree.terminateAndConfirm(); // The recorded proof survives releasing the Job handle.
    } finally {
      tree?.close();
      if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    }
  });
});
