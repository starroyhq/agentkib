import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dictionaries } from "../conversation/i18n";

const BANNED_PATTERNS: readonly RegExp[] = [
  // zh-CN
  /不会自动重发/,
  /不会自动重复提交/,
  /勿重复提交/,
  /请勿重复提交/,
  /请勿重复发送/,
  /勿重复操作/,
  /请刷新.*后重试/,
  /请刷新.*核对/,
  /请核对.*再/,
  /请先核对/,
  /队列不会自动继续/,
  /请先确认最新状态/,
  /请重新加载此表单/,
  /本次消息尚未发送/,
  /本次操作尚未执行/,
  /已核对，解锁输入/,
  /解锁输入/,
  /重试核对/,
  /核对失败/,
  /核对不可用/,
  // zh-Hant
  /不會自動重傳/,
  /不會自動重送/,
  /不會自動重複提交/,
  /勿重複提交/,
  /請勿重複提交/,
  /請勿重複傳送/,
  /勿重複操作/,
  /請重新整理.*重試/,
  /請重新整理.*核對/,
  /請先核對/,
  /佇列不會自動繼續/,
  /請先確認最新狀態/,
  /請重新載入此表單/,
  /本次訊息尚未傳送/,
  /本次操作尚未執行/,
  /已核對，解鎖輸入/,
  /解鎖輸入/,
  /重試核對/,
  /核對失敗/,
  /核對不可用/,
  // ja-JP
  /自動で再送/,
  /自動再送/,
  /再送しないでください/,
  /再送信しないでください/,
  /更新して.*確認/,
  /確認してから.*再試行/,
  /結果を確認してから/,
  /このメッセージは送信されていません/,
  /確認済み・入力を解除/,
  /入力を解除/,
  /再照合/,
  /照合失敗/,
  // en-US
  /will not (be )?(re)?sen[td].*automatically/i,
  /do not (resubmit|resend|repeat|submit.*again)/i,
  /refresh.*(and|before|to) (check|retry)/i,
  /verify.*before (sending|retrying|making)/i,
  /check.*outcome before resuming/i,
  /(this|the) message was not sent/i,
  /unlock input/i,
  /retry reconcile/i,
  /verification failed/i,
  /reconcile unavailable/i,
];

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === "dist-hosted") continue;
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|json)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

describe("web and shared session-ui outcome copy gate", () => {
  it("reserves the approved send outcome phrase for the AGY transcript fallback", () => {
    const webRoot = path.resolve(import.meta.dirname, "../../..");
    const sessionUiRoot = path.resolve(webRoot, "../../packages/session-ui/src");
    const files = [
      ...collectSourceFiles(path.join(webRoot, "src")),
      ...collectSourceFiles(sessionUiRoot),
    ];

    const hits: string[] = [];
    const agyCopyFile = path.join(sessionUiRoot, "agents/antigravity/session-degradation.ts");
    const agyTailSentences = [
      'outcomeSend: "本次发送结果未确认 · 不会自动重发",',
      'outcomeSend: "今回の送信結果は未確認 · 自動再送なし",',
    ];
    // Approved archived-draft copy from the archive queue UI specification §6.1.
    const archiveCopyFile = path.join(sessionUiRoot, "conversation/sessions/archive-queue-copy.ts");
    const archiveApprovedLines = [
      'archiveDiscardConflict: "队列状态已变化，请核对最新列表后再操作",',
      'archiveTrayInert: "Will not send automatically",',
      '"Unsent messages preserved from an earlier version. They will not send automatically or affect this session",',
      '"Could not reload the list. Refresh manually before checking again",',
      '"Could not confirm whether this draft was discarded. Refresh manually to check",',
      '"一覧を再読み込みできませんでした。手動で更新してから確認してください",',
      '"破棄の結果を確認できませんでした。手動で一覧を更新して確認してください",',
    ];
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // The AGY split specification approves these exact flow-tail strings only.
        if (file === agyCopyFile && agyTailSentences.includes(line.trim())) continue;
        if (file === archiveCopyFile && archiveApprovedLines.includes(line.trim())) continue;
        for (const pattern of BANNED_PATTERNS) {
          if (pattern.test(line)) {
            hits.push(`${path.relative(webRoot, file)}:${i + 1} [${pattern}] ${line.trim()}`);
          }
        }
      }
    }

    expect(hits).toEqual([]);
  });

  it("uses short D7/U118 phrases in web i18n across all four locales", () => {
    expect(dictionaries["zh-CN"].controlUnconfirmed).toBe("结果未确认");
    expect(dictionaries["zh-CN"].uncertain).toBe("结果未确认");
    expect(dictionaries["zh-CN"].notDispatched).toBe("未发送");
    expect(dictionaries["zh-Hant"].controlUnconfirmed).toBe("結果未確認");
    expect(dictionaries["zh-Hant"].notDispatched).toBe("未傳送");
    expect(dictionaries["en-US"].controlUnconfirmed).toBe("Outcome unconfirmed");
    expect(dictionaries["en-US"].notDispatched).toBe("Not sent");
    expect(dictionaries["ja-JP"].controlUnconfirmed).toBe("結果未確認");
    expect(dictionaries["ja-JP"].notDispatched).toBe("未送信");
  });
});
