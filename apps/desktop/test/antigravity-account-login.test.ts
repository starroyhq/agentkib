// @vitest-environment node
import { ChildProcess, execFile } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import { requestProviderAccount } from "../../../packages/backend/src/sessions/providers";
import { prepareAntigravityAccountLogin } from "../../../packages/backend/src/agents/antigravity/account-login";
import { antigravityLoginGate } from "../../../packages/backend/src/sessions/native-login-handoff";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let root: string;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  root = mkdtempSync(path.join(tmpdir(), "agentkib-agy-login-"));
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.mocked(execFile).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function fixture(name = "agy") {
  const file = path.join(root, name);
  writeFileSync(file, "synthetic executable", { mode: 0o700 });
  return { file, environment: { HOME: root, AGENTKIB_ANTIGRAVITY_ACP_BIN: file } };
}

function verifySignature(change?: () => void, error: Error | null = null) {
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    const done = args.at(-1) as (error: Error | null) => void;
    queueMicrotask(() => {
      change?.();
      done(error);
    });
    return new ChildProcess();
  });
}

describe("Antigravity interactive account login", () => {
  it("prepares the installed CLI and the same signature check for the terminal", async () => {
    const { file } = fixture();
    verifySignature();
    const result = await prepareAntigravityAccountLogin({ HOME: root, PATH: root }, () => 1);
    expect(result.executable).toBe(realpathSync.native(file));
    expect(result.check).toEqual({
      executable: "/usr/bin/codesign",
      arguments: [
        "--verify",
        "--strict",
        expect.stringMatching(/^--arch=(arm64|x86_64)$/),
        expect.stringContaining('certificate leaf[subject.OU] = "EQHXZ8M8AV"'),
        result.executable,
      ],
    });
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      result.check.executable,
      result.check.arguments,
      expect.objectContaining({ timeout: 2_000 }),
      expect.any(Function),
    );
  });

  it("rejects a signature failure without forwarding the verifier's output", async () => {
    const { environment } = fixture();
    verifySignature(undefined, new Error("private verifier output"));
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      /^antigravity-cli-unavailable$/,
    );
  });

  it.each(["signature", "terminal", "available"] as const)(
    "advertises login according to the %s preflight result",
    async (preflight) => {
      const { environment } = fixture();
      const commands = new Commands();
      const terminal = vi.spyOn(commands, "run").mockResolvedValue({
        bytes: Buffer.alloc(0),
        error: "",
        success: preflight !== "terminal",
        truncated: false,
        exitCode: preflight === "terminal" ? 1 : 0,
      });
      verifySignature(undefined, preflight === "signature" ? new Error("unsigned") : null);
      await expect(
        requestProviderAccount(
          { agent: "antigravity", action: "status" },
          {
            commands,
            environment,
            policy: { isEnabled: () => true, launchRevision: () => 1 },
            launchClaude: vi.fn(),
          },
        ),
      ).resolves.toEqual({ state: "unsupported", loginAvailable: preflight === "available" });
      expect(terminal).toHaveBeenCalledExactlyOnceWith(
        "/usr/bin/open",
        ["-Ra", "Terminal.app"],
        expect.any(Object),
      );
      expect(execFile).toHaveBeenCalledTimes(preflight === "terminal" ? 0 : 1);
    },
  );

  it("does not run the verifier when the provider is disabled", async () => {
    const { environment } = fixture();
    await expect(prepareAntigravityAccountLogin(environment, () => undefined)).rejects.toThrow(
      "session-unavailable",
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it("reports the login terminal unavailable while a non-retirable ACP client is active", async () => {
    const { environment } = fixture();
    const login = antigravityLoginGate(environment);
    const closed = Promise.withResolvers<void>();
    login.gate.track({ closed: closed.promise });
    const commands = new Commands();
    const terminal = vi.spyOn(commands, "run");
    try {
      await expect(
        requestProviderAccount(
          { agent: "antigravity", action: "status" },
          {
            commands,
            environment,
            policy: { isEnabled: () => true, launchRevision: () => 1 },
            launchClaude: vi.fn(),
          },
        ),
      ).resolves.toEqual({ state: "unsupported", loginAvailable: false });
      expect(terminal).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      closed.resolve();
    }
  });

  it("rejects when the policy generation changes during verification", async () => {
    const { environment } = fixture();
    let revision = 1;
    verifySignature(() => revision++);
    await expect(prepareAntigravityAccountLogin(environment, () => revision)).rejects.toThrow(
      "session-unavailable",
    );
  });

  it("rejects when the executable changes during verification", async () => {
    const { file, environment } = fixture();
    verifySignature(() => {
      renameSync(file, path.join(root, "old-agy"));
      writeFileSync(file, "replacement executable", { mode: 0o700 });
    });
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "session-unavailable",
    );
  });

  it("does not use a standalone ACP server as a login command", async () => {
    const { environment } = fixture("agy_acp_server.par");
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "antigravity-cli-unavailable",
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("rejects login on %s before verifying", async (target) => {
    const { environment } = fixture();
    Object.defineProperty(process, "platform", { ...platform, value: target });
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "platform-unsupported",
    );
    expect(execFile).not.toHaveBeenCalled();
  });
});
