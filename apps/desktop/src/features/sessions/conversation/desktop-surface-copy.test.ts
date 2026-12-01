import { describe, expect, it } from "vitest";
import { livePreviewCopy, sessionReason } from "@agentkib/session-ui";

const locales = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;
const browser = /浏览器|瀏覽器|ブラウザー|browser/i;

describe("desktop copy", () => {
  it.each(locales)("never mentions a browser in %s", (locale) => {
    const denied = sessionReason(locale, "permission_denied", "desktop", (reason) => reason);
    expect(denied.text).not.toMatch(browser);
    expect(livePreviewCopy(locale).denied).not.toMatch(browser);
  });

  it("reads 仅可查看 on the desktop while the Web keeps its own words", () => {
    expect(sessionReason("zh-CN", "permission_denied", "desktop", (r) => r).text).toBe("仅可查看");
    expect(sessionReason("zh-CN", "permission_denied", "web", (r) => r).text).toMatch(/浏览器/);
  });
});
