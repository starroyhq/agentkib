import { describe, expect, it } from "vitest";
import {
  extractProjectAgentFailure,
  projectAgentReasonPhrase,
  projectAgentReasonRetry,
  projectAgentRecoveryKind,
} from "@agentkib/session-ui";
import { ApiError } from "@agentkib/web-client";

describe("project-agent-reasons Devin workspace trust codes", () => {
  it.each([
    ["zh-CN", "未信任", "信任状态无法确认"],
    ["zh-Hant", "未信任", "信任狀態無法確認"],
    ["en-US", "Untrusted", "Trust unverified"],
    ["ja-JP", "未信頼", "信頼状態を確認できません"],
  ] as const)(
    "maps both Devin workspace trust reasons to U68 short phrases in %s",
    (locale, untrusted, unverified) => {
      expect(projectAgentReasonPhrase(locale, "devin-workspace-untrusted")).toBe(untrusted);
      expect(projectAgentReasonPhrase(locale, "devin-workspace-trust-unverified")).toBe(unverified);
      expect(untrusted).not.toBe(projectAgentReasonPhrase(locale, "unknown"));
      expect(unverified).not.toBe(projectAgentReasonPhrase(locale, "unknown"));
      expect(untrusted).not.toMatch(/[。.!！]$/);
      expect(unverified).not.toMatch(/[。.!！]$/);
    },
  );

  it("maps devin-workspace-untrusted to devin-trust recovery and gives unverified no recovery action", () => {
    expect(projectAgentReasonRetry("devin-workspace-untrusted")).toBe("after-user-action");
    expect(projectAgentRecoveryKind("devin-workspace-untrusted", "after-user-action")).toBe(
      "devin-trust",
    );

    expect(projectAgentRecoveryKind("devin-workspace-trust-unverified", "after-user-action")).toBe(
      "none",
    );
    expect(projectAgentRecoveryKind("devin-workspace-trust-unverified", "after-refresh")).toBe(
      "none",
    );
    expect(projectAgentRecoveryKind("devin-workspace-trust-unverified", "after-backoff")).toBe(
      "none",
    );
    expect(projectAgentRecoveryKind("devin-workspace-untrusted", "after-user-action", true)).toBe(
      "reconcile",
    );
  });

  it("extracts both Devin workspace trust failures cleanly from API and IPC errors", () => {
    expect(
      extractProjectAgentFailure(new ApiError(409, "devin-workspace-untrusted"), "zh-CN"),
    ).toEqual({
      code: "devin-workspace-untrusted",
      phrase: "未信任",
      retry: "after-user-action",
      recovery: "devin-trust",
      outcomeUnknown: false,
    });

    expect(
      extractProjectAgentFailure({ reason: "devin-workspace-trust-unverified" }, "zh-CN"),
    ).toEqual({
      code: "devin-workspace-trust-unverified",
      phrase: "信任状态无法确认",
      retry: "after-user-action",
      recovery: "none",
      outcomeUnknown: false,
    });
  });
});
