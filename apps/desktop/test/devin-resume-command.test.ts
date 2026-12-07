// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  devinResumeCommand,
  formatDevinResumeCommand,
} from "../../../packages/backend/src/agents/devin/devin-resume-command";

it.skipIf(process.platform === "win32")(
  "copies a literal POSIX command without running Devin",
  () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-devin-resume-")));
    try {
      const bin = path.join(root, "Devin's CLI");
      const workspace = path.join(root, "User's workspace $(unused)");
      const sessions = path.join(root, "Local user's sessions");
      const marker = path.join(root, "cli-started");
      mkdirSync(bin);
      mkdirSync(workspace);
      writeFileSync(
        path.join(bin, "devin"),
        '#!/bin/sh\nprintf "called" > "$TEST_DEVIN_START"\nprintf "%s\\n" "$PWD" "$DEVIN_SESSIONS_DIR" "$@"\n',
        { mode: 0o755 },
      );
      const environment = { PATH: bin, HOME: root, DEVIN_SESSIONS_DIR: sessions };
      const result = devinResumeCommand(workspace, "devin_session-42", environment);
      expect(result).toMatchObject({ available: true, shell: "posix", runOn: "host" });
      expect(existsSync(marker)).toBe(false);
      expect(
        execFileSync("/bin/sh", ["-c", result.command], {
          env: { PATH: bin, HOME: root, TEST_DEVIN_START: marker },
          encoding: "utf8",
        }).trimEnd(),
      ).toBe([workspace, sessions, "--resume", "devin_session-42"].join("\n"));
      expect(existsSync(marker)).toBe(true);
      expect(() => devinResumeCommand(path.join(root, "missing"), "session", environment)).toThrow(
        "session-unavailable",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("uses literal PowerShell paths and preserves only an explicit sessions override", () => {
  const workspace = String.raw`C:\User's workspace`;
  const executable = String.raw`C:\Program Files\Editor's Devin\devin.exe`;
  const sessions = String.raw`D:\Devin's sessions`;
  const result = formatDevinResumeCommand(workspace, executable, "abc-123", sessions, "win32");
  expect(result).toEqual({
    available: true,
    command: String.raw`try { Set-Location -LiteralPath 'C:\User''s workspace' -ErrorAction Stop; $env:DEVIN_SESSIONS_DIR = 'D:\Devin''s sessions'; & 'C:\Program Files\Editor''s Devin\devin.exe' --resume 'abc-123' } catch { Write-Error $_ }`,
    shell: "powershell",
    runOn: "host",
  });
  expect(
    formatDevinResumeCommand(workspace, executable, "abc-123", undefined, "win32").command,
  ).not.toContain("DEVIN_SESSIONS_DIR");
  for (const delimiter of ["\u2018", "\u2019", "\u201a", "\u201b"]) {
    const workspace = `C:\\before${delimiter}after`;
    expect(
      formatDevinResumeCommand(workspace, executable, "abc-123", undefined, "win32").command,
    ).toContain(`-LiteralPath 'C:\\before${delimiter}${delimiter}after'`);
  }
});

it("refuses unverified identities and ambiguous paths", () => {
  for (const nativeId of ["name with spaces", "--help", "$(literal)"])
    expect(() => formatDevinResumeCommand("/workspace", "/bin/devin", nativeId)).toThrow(
      "unverified-session-identity",
    );
  expect(() => formatDevinResumeCommand("/workspace", "devin", "session")).toThrow(
    "session-unavailable",
  );
  expect(() =>
    formatDevinResumeCommand("/workspace", "/bin/devin", "session", "relative-sessions"),
  ).toThrow("session-unavailable");
});
