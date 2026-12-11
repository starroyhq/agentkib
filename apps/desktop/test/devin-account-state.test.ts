// @vitest-environment node
import { ChildProcess, execFile } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDevinAccountState } from "../../../packages/backend/src/agents/devin/devin-role-login";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

type AuthStatusCallback = (error: Error | null, stdout: string, stderr: string) => void;

function holdAuthStatusReply() {
  const reply = Promise.withResolvers<Parameters<AuthStatusCallback>>();
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    const callback = args.at(-1) as AuthStatusCallback;
    void reply.promise.then((result) => callback(...result));
    return new ChildProcess();
  });
  return reply.resolve;
}

let root: string;
let executable: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-devin-account-")));
  executable = path.join(root, "devin");
  writeFileSync(executable, "synthetic executable", { mode: 0o700 });
});

afterEach(() => {
  vi.mocked(execFile).mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe("Devin account state", () => {
  it.each([
    ["the CLI reports a login on stdout", null, "Logged in as fixture-user\n", "", "signed-in"],
    ["the CLI reports a login on stderr", null, "", "Authenticated as fixture-user\n", "signed-in"],
    ["the CLI reports no login", new Error("exit status 1"), "", "Not logged in.\n", "signed-out"],
    [
      "stdout contains a malformed status",
      null,
      "Diagnostic: Logged in as fixture-user",
      "",
      "unknown",
    ],
    [
      "the CLI fails despite printing a login",
      new Error("exit status 1"),
      "Logged in",
      "",
      "unknown",
    ],
    [
      "the CLI cannot be started",
      Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
      "",
      "",
      "unknown",
    ],
  ] as const)(
    "reports the account state when %s",
    async (_scenario, error, stdout, stderr, expected) => {
      const reply = holdAuthStatusReply();
      const state = readDevinAccountState(executable, { HOME: root, ACP_BACKEND: "1" });
      reply([error, stdout, stderr]);
      await expect(state).resolves.toBe(expected);
      expect(execFile).toHaveBeenCalledExactlyOnceWith(
        executable,
        ["auth", "status"],
        expect.objectContaining({ env: { HOME: root } }),
        expect.any(Function),
      );
    },
  );

  it("rejects an unavailable executable before probing", async () => {
    await expect(readDevinAccountState(path.join(root, "missing"), { HOME: root })).rejects.toThrow(
      /^session-unavailable$/,
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it("rejects a login reply if the executable was replaced during the probe", async () => {
    const reply = holdAuthStatusReply();
    const state = readDevinAccountState(executable, { HOME: root });
    expect(execFile).toHaveBeenCalledTimes(1);
    renameSync(executable, path.join(root, "original-devin"));
    writeFileSync(executable, "replacement executable identity", { mode: 0o700 });
    reply([null, "Logged in as fixture-user", ""]);
    await expect(state).rejects.toThrow(/^session-unavailable$/);
  });
});
