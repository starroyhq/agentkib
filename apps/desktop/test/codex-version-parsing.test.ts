import { describe, expect, it } from "vitest";
import {
  codexServerVersion,
  codexVersionSupportsWriterLock,
} from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";

describe("Codex writer preflight", () => {
  it.each([
    ["codex-cli 0.146.9", false],
    ["codex-cli 0.147.0-alpha.1", false],
    ["codex-cli 0.147.0", true],
    ["codex-cli 0.155.1", true],
    ["codex-cli 0.163.0-alpha.1", true],
    ["codex 0.147.0", true],
    ["0.155.1", false],
    ["codex-cli 0.155.1 unexpected", true],
    ["codex-cli 1.0.0 (abc123)", true],
    ["Codex CLI v1.2.3", true],
    ["codex-cli 0.146.0 (abc123)", false],
    ["codex-cli 01.2.3", false],
  ])("checks %s against the first stable writer-lock release", (version, expected) => {
    expect(codexVersionSupportsWriterLock(version)).toBe(expected);
  });

  it("reads the release from the app-server's user agent", () => {
    expect(
      codexServerVersion(
        "agentkib/0.167.0 (Mac OS 27.0.1; arm64) iTerm.app/3.7.7 (agentkib; 0.13.0)",
      ),
    ).toBe("0.167.0");
    expect(codexServerVersion("agentkib/0.167.0-alpha.4.1 (Mac OS 27.0.1; arm64)")).toBe(
      "0.167.0-alpha.4.1",
    );
    for (const value of [undefined, 42, "", "agentkib", "agentkib/latest (Mac OS)"])
      expect(codexServerVersion(value)).toBeNull();
  });
});
