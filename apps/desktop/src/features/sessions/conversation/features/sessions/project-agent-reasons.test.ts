import { describe, expect, it } from "vitest";
import {
  extractProjectAgentFailure,
  projectAgentReasonPhrase,
  projectAgentReasonRetry,
  projectAgentRecoveryKind,
  projectAgentWorkerEligibilityReason,
} from "@agentkib/session-ui";
import { ApiError } from "@agentkib/web-client";

describe("project-agent-reasons Devin workspace trust codes", () => {
  it("keeps M1 refusal aliases explainable and reads only live availability", () => {
    expect(projectAgentReasonPhrase("en-US", "workerAgentUnsupported")).toBe("Role unavailable");
    expect(projectAgentReasonPhrase("en-US", "sessionOpenElsewhere")).toBe("In use");
    expect(projectAgentReasonPhrase("en-US", "sessionWorkspaceMismatch")).toBe(
      "Workspace mismatch",
    );
    expect(projectAgentReasonPhrase("en-US", "sessionUnavailable")).toBe("Disconnected");
    expect(projectAgentReasonPhrase("en-US", "controlOutcomeUnconfirmed")).toBe(
      "Outcome unconfirmed",
    );
    expect(
      projectAgentWorkerEligibilityReason({
        executionSide: "agentkib",
        actions: { send: true },
        availability: { available: false, reason: "session-unavailable" },
      }),
    ).toBe("session-unavailable");
    expect(
      projectAgentWorkerEligibilityReason({
        executionSide: "agentkib",
        actions: { send: true },
        availability: { available: true },
      }),
    ).toBeUndefined();
  });

  it.each([
    ["zh-CN", "Devin 未信任这个项目目录", "无法确认 Devin 的工作区信任"],
    ["zh-Hant", "Devin 未信任這個專案目錄", "無法確認 Devin 的工作區信任"],
    ["en-US", "Devin does not trust this project folder", "Unable to verify Devin workspace trust"],
    [
      "ja-JP",
      "Devin はこのプロジェクトフォルダーを信頼していません",
      "Devin のワークスペース信頼を確認できません",
    ],
  ] as const)("maps both Devin workspace trust reasons in %s", (locale, untrusted, unverified) => {
    expect(projectAgentReasonPhrase(locale, "devin-workspace-untrusted")).toBe(untrusted);
    expect(projectAgentReasonPhrase(locale, "devin-workspace-trust-unverified")).toBe(unverified);
    expect(untrusted).not.toBe(projectAgentReasonPhrase(locale, "unknown"));
    expect(unverified).not.toBe(projectAgentReasonPhrase(locale, "unknown"));
    expect(untrusted).not.toMatch(/[。.!！]$/);
    expect(unverified).not.toMatch(/[。.!！]$/);
  });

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
  });

  it("extracts both Devin workspace trust failures cleanly from API and IPC errors", () => {
    expect(
      extractProjectAgentFailure(new ApiError(409, "devin-workspace-untrusted"), "zh-CN"),
    ).toEqual({
      code: "devin-workspace-untrusted",
      phrase: "Devin 未信任这个项目目录",
      retry: "after-user-action",
      recovery: "devin-trust",
      outcomeUnknown: false,
    });

    expect(
      extractProjectAgentFailure({ reason: "devin-workspace-trust-unverified" }, "zh-CN"),
    ).toEqual({
      code: "devin-workspace-trust-unverified",
      phrase: "无法确认 Devin 的工作区信任",
      retry: "after-user-action",
      recovery: "none",
      outcomeUnknown: false,
    });
  });
});
