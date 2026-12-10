// @vitest-environment node
import { ChildProcess, execFile, type ExecFileException } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";

vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, execFile: vi.fn(childProcess.execFile) };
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

describe("ACP launch boundary", () => {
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
      const stages = trace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.kind === "antigravity-worker-admission")
        .map(({ stage, result }) => [stage, result]);
      expect(stages).toEqual([
        ["list-command", "ready"],
        ["list-permit", "ready"],
        ["list-ticket-permit", "ready"],
        ["list-ticket-identity", "ready"],
        ["codesign", "ready"],
        ["list-spawn-permit", "ready"],
        ["list-spawn-identity", "ready"],
        ["list-spawn", "ready"],
        ["list-initialize", "ready"],
        ["list-rpc", "ready"],
      ]);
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
