// @vitest-environment node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureNoWindowsClaudeRecoveryOwner } from "../../../packages/backend/src/agents/claude/claude-windows-recovery-owner";

const heldOpen = "process.send('ready'); process.once('message', () => process.disconnect());";

async function readVerdict(environment: NodeJS.ProcessEnv, nativeId: string) {
  try {
    await ensureNoWindowsClaudeRecoveryOwner(environment, nativeId);
    return { verdict: "idle" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { verdict: error.message, reason: error.cause };
  }
}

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
