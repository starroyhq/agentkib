import type { InteractionLocale as Locale } from "../../interaction-model";
import { surfaceCopy, type SessionSurface } from "../../session-surface-copy";
export const managedErrorCopy: Record<
  Locale,
  { failed: string; connection: string; unconfirmed: string; details: string }
> = {
  "zh-CN": {
    failed: "操作未完成",
    connection: "连接中断",
    unconfirmed: "结果未确认",
    details: "错误详情",
  },
  "zh-Hant": {
    failed: "操作未完成",
    connection: "連線中斷",
    unconfirmed: "結果未確認",
    details: "錯誤詳細資料",
  },
  "en-US": {
    failed: "Action not completed",
    connection: "Connection lost",
    unconfirmed: "Outcome unconfirmed",
    details: "Error details",
  },
  "ja-JP": {
    failed: "操作を完了できませんでした",
    connection: "接続が切れました",
    unconfirmed: "結果未確認",
    details: "エラーの詳細",
  },
};

export function managedErrorCopyForSurface(locale: Locale, surface: SessionSurface = "desktop") {
  return surfaceCopy(managedErrorCopy[locale], surface, locale);
}
