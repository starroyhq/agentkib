import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeSessions } from "../../../packages/backend/src/agents/claude/claude-sessions";
import { createClaudeFixtureDirectoryGuard } from "./fixtures/claude-config-isolation";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-isolation-"));
  roots.push(root);
  const home = path.join(root, "home");
  mkdirSync(home);
  return { root, home, guard: createClaudeFixtureDirectoryGuard(home) };
}

describe("Claude fixture directory isolation", () => {
  it("rejects a direct configuration under the real home", () => {
    const guard = createClaudeFixtureDirectoryGuard();
    expect(() => guard(path.join(userInfo().homedir, ".claude"))).toThrow(
      "Unsafe Claude test configuration",
    );
  });

  it("rejects a nested configuration through a directory symlink into the home", () => {
    const { root, home, guard } = fixture();
    const alias = path.join(root, "alias");
    symlinkSync(home, alias, "junction");
    expect(() => guard(path.join(alias, "missing", ".claude"))).toThrow(
      "Unsafe Claude test configuration",
    );
  });

  it("allows a separate fixture config that has not been created yet", () => {
    const { root } = fixture();
    const config = path.join(root, "other", "claude");
    expect(new ClaudeSessions({ CLAUDE_CONFIG_DIR: config }).projects()).toBe(
      path.join(config, "projects"),
    );
  });
});
