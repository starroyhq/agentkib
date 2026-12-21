// @vitest-environment jsdom
import { projectAgentRecoveryCopy, projectAgentRecoveryText } from "@agentkib/session-ui";
import { describe, expect, it } from "vitest";

describe("Worker recovery copy", () => {
  it.each([
    ["zh-CN", "重新核验"],
    ["zh-Hant", "重新核驗"],
    ["en-US", "Check again"],
    ["ja-JP", "再確認"],
  ])("explains each host blocker in %s", (locale, action) => {
    const copy = projectAgentRecoveryCopy(locale);
    expect(copy.recheck).toBe(action);
    const reasons = [
      "old-binding-unverified",
      "old-outcome-unconfirmed",
      "derived-work-unverified",
      "first-write-unverified",
      "binding-unverified",
      "native-store-unverified",
      "ledger-unavailable",
      "repair-unconfirmed",
      "antigravity-login-required",
      "session-unavailable",
      "slot-startup-unverified",
      "connection-unverified",
    ];
    for (const reason of reasons) {
      const text = projectAgentRecoveryText(locale, { status: "blocked", blocker: { reason } });
      expect(text).toBeTruthy();
      expect(text).not.toContain(reason);
      expect(text).not.toBe(copy.unknownBlocker);
    }
  });

  it("keeps the current send outcome separate from old work evidence", () => {
    const result = {
      status: "blocked",
      blocker: { reason: "old-binding-unverified", outcomeUnconfirmed: true },
    };
    const old = projectAgentRecoveryText("zh-CN", result);
    expect(old).toContain("结束或失去写入权限");
    expect(old).not.toContain("这次任务没有发出");
    expect(old).not.toContain("请勿重复发送");
  });

  it.each([
    ["zh-CN", "核验通过，可在发送时接回原会话。"],
    ["zh-Hant", "核驗通過，可在傳送時接回原對話。"],
    ["en-US", "Verified. Sending can reconnect to the original session."],
    ["ja-JP", "確認済みです。送信時に元のセッションへ再接続できます。"],
  ])("explains that sending may reconnect in %s", (locale, text) => {
    for (const attachment of ["eligible-for-send", "eligible-for-recovery"]) {
      expect(projectAgentRecoveryText(locale, { status: "verified", attachment })).toBe(text);
    }
  });

  it("distinguishes eligibility from a resident connection and keeps unknown reasons private", () => {
    expect(projectAgentRecoveryText("zh-CN", { status: "verified", attachment: "resident" })).toBe(
      "已确认会话连接。",
    );
    expect(
      projectAgentRecoveryText("en-US", { status: "blocked", blocker: { reason: "__proto__" } }),
    ).toBe(projectAgentRecoveryCopy("en-US").unknownBlocker);
    expect(
      projectAgentRecoveryText("zh-CN", { status: "verified", attachment: "other" }),
    ).toBeUndefined();
    expect(projectAgentRecoveryText("zh-CN", { status: "unsupported" })).toBeUndefined();
  });
});
