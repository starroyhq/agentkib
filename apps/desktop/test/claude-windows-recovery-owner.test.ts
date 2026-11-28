// @vitest-environment node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ensureNoWindowsClaudeRecoveryOwner } from "../../../packages/backend/src/agents/claude/claude-windows-recovery-owner";
import { Commands } from "../../../packages/backend/src/commands";

const heldOpen = "process.send('ready'); process.once('message', () => process.disconnect());";

describe.skipIf(process.platform !== "win32")("Windows external Claude recovery owner", () => {
  it.each(["session flag", "native registry", "official Node entry"] as const)(
    "requires a fresh process scan after a live writer identified by %s exits",
    async (kind) => {
      const root = mkdtempSync(path.join(tmpdir(), "ak-win-claude-owner-"));
      const nativeId = randomUUID();
      const config = path.join(root, ".claude");
      const sessions = path.join(config, "sessions");
      const environment = { HOME: root, CLAUDE_CONFIG_DIR: config, PATH: root };
      const commands = new Commands();
      const read = () => ensureNoWindowsClaudeRecoveryOwner(commands, environment, nativeId);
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
        await expect(read()).rejects.toThrow("claude-owner-busy");
        child.send("exit");
        const [code] = await finished;
        expect(code).toBe(0);
        await expect(read()).resolves.toBeUndefined();
      } finally {
        commands.close();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await finished.catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("fails closed on incomplete process results and never forwards stderr", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ak-win-claude-owner-error-"));
    const nativeId = randomUUID();
    const commands = {
      run: vi.fn().mockResolvedValue({
        bytes: Buffer.from("idle"),
        error: "synthetic raw process output",
        success: false,
        truncated: true,
        exitCode: 1,
      }),
    };
    try {
      await expect(
        ensureNoWindowsClaudeRecoveryOwner(commands, { HOME: root }, nativeId),
      ).rejects.toThrow(/^claude-owner-check-unavailable$/);
      expect(commands.run).toHaveBeenCalledOnce();
      const [executable, args, options] = commands.run.mock.calls[0]!;
      expect(path.win32.basename(executable)).toBe("powershell.exe");
      expect(args).toEqual(expect.arrayContaining(["-NoProfile", "-NonInteractive"]));
      expect(Buffer.from(args.at(-1), "base64").toString("utf16le")).not.toContain(nativeId);
      expect(options).not.toHaveProperty("input");
      expect(JSON.parse(options.env.AGENTKIB_CLAUDE_RECOVERY_PROBE)).toEqual({
        nativeId,
        registered: [],
        unreadable: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
