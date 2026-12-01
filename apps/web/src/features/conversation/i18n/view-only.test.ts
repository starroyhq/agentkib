import { describe, expect, it } from "vitest";
import { dictionaries } from ".";

describe("a conversation that cannot be continued", () => {
  it("reads 仅可查看, not a browser permission", () => {
    expect(dictionaries["zh-CN"].readOnly).toBe("仅可查看");
    expect(dictionaries["zh-Hant"].readOnly).toBe("僅可查看");
    expect(dictionaries["ja-JP"].readOnly).toBe("閲覧のみ");
    expect(dictionaries["en-US"].readOnly).toBe("View only");
    for (const words of Object.values(dictionaries))
      expect(words.readOnly).not.toMatch(/浏览器|瀏覽器|ブラウザー|browser/i);
  });
});
