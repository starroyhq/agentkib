import type { Live } from "@agentkib/web-client";
import type { InteractionLocale as Locale } from "../../interaction-model";
import type { SessionPlatform } from "../../session-platform";
import type { SessionSurface } from "../../session-surface-copy";
import { SessionStatusSlot } from "../../session-status-slot";

type Retry = NonNullable<Live["apiRetry"]>;
type Agent = "Claude Code" | "Codex";
// Claude Code reports `authentication_failed`, Codex `unauthorized`; either may give only a status.
const authRejected = (retry: Retry) =>
  retry.error === "authentication_failed" || retry.error === "unauthorized" || retry.status === 401;

/** What the CLI is retrying, from its own report (`system/api_retry`, Codex `error`). */
export function retryText(locale: Locale, retry: Retry, agent: Agent = "Claude Code"): string {
  const max = retry.maxRetries;
  const status = retry.status;
  const auth = authRejected(retry);
  switch (locale) {
    case "en-US":
      return `${agent}'s request failed and is being retried (attempt ${retry.attempt}${max ? ` of ${max}` : ""}${status ? `, HTTP ${status}` : ""}).${auth ? ` Authentication was rejected: check ${agent}'s login or API key. You can stop this turn.` : ""}`;
    case "zh-Hant":
      return `${agent} 的請求失敗，正在重試（第 ${retry.attempt}${max ? `/${max}` : ""} 次${status ? `，HTTP ${status}` : ""}）。${auth ? `驗證遭拒：請檢查 ${agent} 的登入或 API key，可以先停止這一輪。` : ""}`;
    case "ja-JP":
      return `${agent} のリクエストが失敗したため再試行しています（${retry.attempt}${max ? `/${max}` : ""} 回目${status ? `、HTTP ${status}` : ""}）。${auth ? `認証が拒否されました。${agent} のログインまたは API キーを確認してください。このターンは停止できます。` : ""}`;
    default:
      return `${agent} 的请求失败了，正在重试（第 ${retry.attempt}${max ? `/${max}` : ""} 次${status ? `，HTTP ${status}` : ""}）。${auth ? `认证被拒绝：检查 ${agent} 的登录或 API key，可以先停止本轮。` : ""}`;
  }
}

const signedOut: Record<Locale, string> = {
  "zh-CN": "未登录",
  "zh-Hant": "未登入",
  "en-US": "Signed out",
  "ja-JP": "未ログイン",
};

/**
 * A Claude turn the CLI ended on a rejected login or key: Slot B 未登录, without the CLI's long
 * text. No client can open Claude Code's own login, so there is no button; sending stays as is.
 * A retry reads 重试中 beside the title instead (sessionTurnStatusLabel).
 */
export function ManagedTurnNotice({
  live,
  locale,
  retriesOnly = false,
}: {
  Button: SessionPlatform["components"]["Button"];
  unavailableReason: SessionPlatform["copy"]["unavailableReason"];
  live?: Live | null;
  locale: Locale;
  surface?: SessionSurface;
  /** Where the session's reason is already shown elsewhere. */
  retriesOnly?: boolean;
}) {
  if (
    live?.executionMode !== "claude-managed" ||
    retriesOnly ||
    live.status !== "idle" ||
    !live.reason?.startsWith("claude-auth-failed")
  )
    return null;
  return <SessionStatusSlot slot="B" tone="amber" label={signedOut[locale]} />;
}
