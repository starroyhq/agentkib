import { afterEach, vi } from "vitest";
import path from "node:path";
import type * as claudeConfig from "../../../../packages/backend/src/agents/claude/claude-config";
import { createClaudeFixtureDirectoryGuard } from "./claude-config-isolation";

const violations: unknown[] = [];
const guardDirectory = createClaudeFixtureDirectoryGuard();

vi.mock("../../../../packages/backend/src/agents/claude/claude-config", async (original) => {
  const config = await original<typeof claudeConfig>();
  return {
    ...config,
    resolveClaudeConfig(...args: Parameters<typeof config.resolveClaudeConfig>) {
      const result = config.resolveClaudeConfig(...args);
      // A foreign OS path is only virtual when it cannot name an absolute local path.
      if (args[2] && args[2] !== process.platform && !path.isAbsolute(result.dir)) return result;
      try {
        guardDirectory(result.dir);
      } catch (error) {
        violations.push(error);
        throw error;
      }
      return result;
    },
  };
});

afterEach(() => {
  // Some production readers intentionally catch I/O exceptions. Ensure a
  // rejected fixture path still fails the test even when its caller catches it.
  const [violation] = violations.splice(0);
  if (violation) throw violation;
});
