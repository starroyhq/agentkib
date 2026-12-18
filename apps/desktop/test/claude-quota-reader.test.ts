import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeQuotaReader } from "../../../packages/backend/src/agents/claude/claude-quota-reader";
import * as resolution from "../../../packages/backend/src/command-resolution";
import { Commands } from "../../../packages/backend/src/commands";

const account = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "test@example.invalid",
  orgId: "fixture-org",
  subscriptionType: "max",
};
const report = {
  rate_limits: {
    limits: [
      { kind: "session", percent: 25.5, resets_at: "2026-12-04T20:00:00Z" },
      { kind: "weekly_all", percent: 0, resets_at: "1234" },
      {
        kind: "weekly_scoped",
        scope: { model: { display_name: "Sonnet" } },
        percent: 109,
        resets_at: "2026-02-30T00:00:00Z",
      },
      { kind: "future", percent: 10 },
    ],
    extra_usage: { is_enabled: false, used_credits: 0, monthly_limit: null, currency: null },
  },
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(plan: Record<string, unknown> = {}, createReader = createClaudeQuotaReader) {
  const root = mkdtempSync(path.join(tmpdir(), "ak-fixture-claude-quota-"));
  const script = path.join(root, "cli.cjs");
  const transcript = path.join(root, "frames.jsonl");
  const commands = new Commands();
  cleanups.push(() => {
    commands.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = vi.spyOn(commands, "run");
  writeFileSync(
    script,
    `const fs = require("node:fs");
    const path = require("node:path");
    const readline = require("node:readline");
    const plan = ${JSON.stringify({ account, report, ...plan })};
    const root = process.env.CLAUDE_CONFIG_DIR;
    const log = path.join(root, "frames.jsonl");
    const emit = value => console.log(JSON.stringify(value));
    const record = value => fs.appendFileSync(log, JSON.stringify(value) + "\\n");
    const args = process.argv.slice(2);
    if (args[0] === 'auth') {
      const prior = fs.existsSync(log);
      const account = prior ? plan.after ?? plan.account : plan.account;
      record({ auth: true, args });
      emit(account);
      process.exitCode = account.loggedIn === false ? 1 : 0;
    } else {
      record({ spawn: true, args, cwd: process.cwd(), leaked: [
        'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE',
      ].filter(key => key in process.env) });
      readline.createInterface({ input: process.stdin }).on('close', () => process.exit(0))
        .on('line', line => {
        const frame = JSON.parse(line);
        record(frame);
        if (frame.type === 'control_request') {
          const response = { subtype: 'success', request_id: frame.request_id,
            response: { commands: plan.noCommand ? [] : [{ name: 'usage' }],
              account: { email: plan.initEmail ?? plan.account.email } } };
          emit({ type: 'control_response', response: { ...response, request_id: 'wrong-request' } });
          if (!plan.wrongRequest) emit({ type: 'control_response', response });
        } else {
          if (plan.hang) { setInterval(() => {}, 1000); return; }
          emit({ type: 'assistant', usage_report: plan.report });
          emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 0,
            total_cost_usd: 0, duration_api_ms: 0, ...plan.result });
        }
      });
    }
    `,
  );
  if (process.platform === "win32") {
    writeFileSync(path.join(root, "claude.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      path.join(root, "claude"),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
      { mode: 0o700 },
    );
  }
  const environment = {
    PATH: root,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    CLAUDE_CONFIG_DIR: root,
    ANTHROPIC_API_KEY: "fixture-api-key",
    CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token",
    ANTHROPIC_BASE_URL: "https://fixture.invalid",
    CLAUDECODE: "1",
  };
  return {
    root,
    commands,
    run,
    read: createReader(commands, environment),
    frames: (): Record<string, unknown>[] =>
      existsSync(transcript)
        ? readFileSync(transcript, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  };
}

describe("Claude native quota", () => {
  it("runs one disposable slash command after initialize and projects verified quota fields", async () => {
    const cli = fixture();
    const before = Date.now();
    const result = await cli.read(new AbortController().signal);
    expect(result).toEqual({
      state: "ready",
      sample: {
        accountKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        identity: { accountEmail: account.email, plan: "max" },
        sampledAtMs: expect.any(Number),
        windows: [
          { kind: "session", usedPercent: 25.5, resetAtMs: Date.parse("2026-12-04T20:00:00Z") },
          { kind: "weekly", usedPercent: 0, resetAtMs: null },
          { kind: "weekly_scoped", scope: "Sonnet", usedPercent: null, resetAtMs: null },
        ],
        extraUsage: { spent: 0, limit: null, currency: null },
      },
    });
    if (result.state === "ready") expect(result.sample.sampledAtMs).toBeGreaterThanOrEqual(before);
    const [auth, spawn, init, prompt, authAgain] = cli.frames();
    expect(cli.frames()).toHaveLength(5);
    expect(auth).toEqual({ auth: true, args: ["auth", "status", "--json"] });
    expect(spawn).toMatchObject({
      spawn: true,
      leaked: [],
      args: [
        "-p",
        "--no-session-persistence",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--tools",
        "",
        "--settings",
        '{"disableAllHooks":true,"autoMemoryEnabled":false}',
      ],
    });
    expect(String(spawn?.cwd)).not.toBe(cli.root);
    expect(existsSync(String(spawn?.cwd))).toBe(false);
    expect(init).toMatchObject({ type: "control_request", request: { subtype: "initialize" } });
    expect(prompt).toEqual({
      type: "user",
      session_id: "",
      uuid: expect.any(String),
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: "/usage" }] },
    });
    expect(authAgain).toEqual(auth);
  });

  it("uses a process-local account key that keeps distinct organizations separate", async () => {
    const readKey = async (profile: typeof account, createReader = createClaudeQuotaReader) => {
      const result = await fixture({ account: profile }, createReader).read(
        new AbortController().signal,
      );
      expect(result.state).toBe("ready");
      if (result.state !== "ready") throw new Error(result.reason);
      return result.sample.accountKey;
    };
    const key = await readKey(account);
    const oldFingerprint = createHash("sha256")
      .update(JSON.stringify(["claude", account.email, account.orgId]))
      .digest("hex");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(oldFingerprint);
    expect(await readKey({ ...account, email: account.email.toUpperCase() })).toBe(key);
    expect(await readKey({ ...account, orgId: "different-org" })).not.toBe(key);
    vi.resetModules();
    const reloaded =
      await import("../../../packages/backend/src/agents/claude/claude-quota-reader");
    expect(await readKey(account, reloaded.createClaudeQuotaReader)).not.toBe(key);
  });

  it.each([
    [{ account: { loggedIn: false } }, "not-signed-in", false],
    [{ account: { ...account, authMethod: "api-key" } }, "unsupported", false],
    [{ account: { error: "bad output" } }, "read-failed", false],
    [{ noCommand: true }, "unsupported", false],
    [{ initEmail: "other@example.invalid" }, "read-failed", false],
    [{ report: null }, "unsupported", true],
    [{ report: { rate_limits: null } }, "read-failed", true],
    [{ report: { rate_limits: { limits: [{ kind: "future" }] } } }, "read-failed", true],
    [{ result: { num_turns: 1 } }, "read-failed", true],
    [{ after: { ...account, orgId: "another-org" } }, "read-failed", true],
    [{ after: { loggedIn: false } }, "not-signed-in", true],
  ] as const)("reports the expected refusal for %j", async (plan, reason, sent) => {
    const cli = fixture(plan);
    await expect(cli.read(new AbortController().signal)).resolves.toEqual({
      state: "unavailable",
      reason,
    });
    expect(cli.frames().filter((frame) => frame.type === "user")).toHaveLength(Number(sent));
  });

  it("preserves known empty windows and spend when account scope cannot be verified", async () => {
    const cli = fixture({
      account: { ...account, orgId: null },
      report: {
        rate_limits: {
          limits: [],
          extra_usage: { is_enabled: true, used_credits: 125, monthly_limit: 900, currency: "USD" },
        },
      },
    });
    await expect(cli.read(new AbortController().signal)).resolves.toMatchObject({
      state: "ready",
      sample: {
        accountKey: null,
        windows: [],
        extraUsage: { spent: 125, limit: 900, currency: "USD" },
      },
    });
  });

  it("refuses a stale snapshot with no limits even when it includes extra usage", async () => {
    const cli = fixture({
      report: {
        rate_limits: { limits: null, extra_usage: report.rate_limits.extra_usage },
      },
    });
    await expect(cli.read(new AbortController().signal)).resolves.toEqual({
      state: "unavailable",
      reason: "read-failed",
    });
  });

  it("reports a CLI that cannot be located without starting a process", async () => {
    const cli = fixture();
    vi.spyOn(resolution, "resolveCommand").mockReturnValue(null);
    await expect(cli.read(new AbortController().signal)).resolves.toEqual({
      state: "unavailable",
      reason: "not-installed",
    });
    expect(cli.run).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancel", "wrong request"] as const)(
    "stops the process on %s",
    async (reason) => {
      const cli = fixture({ hang: true, wrongRequest: reason === "wrong request" });
      const controller = new AbortController();
      const cutoff = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(cutoff.signal);
      const reading = cli.read(controller.signal);
      const sent = reason !== "wrong request";
      await expect
        .poll(
          () => cli.frames().some((frame) => frame.type === (sent ? "user" : "control_request")),
          { timeout: 5_000 },
        )
        .toBe(true);
      (reason === "cancel" ? controller : cutoff).abort();
      await expect(reading).resolves.toEqual({ state: "unavailable", reason: "read-failed" });
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(cli.frames().filter((frame) => frame.type === "user")).toHaveLength(Number(sent));
      expect(cli.frames().filter((frame) => frame.auth)).toHaveLength(1);
      expect(existsSync(String(cli.frames().find((entry) => entry.spawn)?.cwd))).toBe(false);
    },
  );
});
