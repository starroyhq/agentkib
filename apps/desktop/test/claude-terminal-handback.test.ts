import { describe, expect, it } from "vitest";
import { assertNewClaudeForeground } from "../../../packages/backend/src/agents/claude/claude-terminal-handback";

describe("Claude terminal handback identity", () => {
  const record = {
    terminalHandoverAt: "2026-11-28T13:30:01.215Z",
    terminalHandoverInstanceId: "original-instance",
  };
  const newForeground = { pid: 30, start: "Sat Nov 28 13:30:02 2026" };

  it("requires positive and newer foreground ownership", () => {
    expect(() => assertNewClaudeForeground(record, undefined, "new-plugin")).toThrow(
      "held:terminal-unverified",
    );
    expect(() =>
      assertNewClaudeForeground(
        record,
        { ...newForeground, start: "Sat Nov 28 13:30:01 2026" },
        "reloaded-plugin",
      ),
    ).toThrow("stale-instance");
    expect(() => assertNewClaudeForeground(record, newForeground, "new-plugin")).not.toThrow();
  });

  it("rejects the original instance even when another foreground process has appeared", () => {
    expect(() =>
      assertNewClaudeForeground(record, newForeground, record.terminalHandoverInstanceId),
    ).toThrow("stale-instance");
  });
});
