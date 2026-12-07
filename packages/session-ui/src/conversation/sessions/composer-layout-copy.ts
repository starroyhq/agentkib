import { composerModelCopy } from "../../composer-model-copy";
import type { InteractionLocale as Locale } from "../../interaction-model";

const copy = {
  "zh-CN": {
    sendShortcut: "Enter 发送，Shift+Enter 换行。",
    resourceNeedsMessage: "请先输入消息再发送",
    details: "诊断详情",
    tryResume: "尝试恢复",
    nativeChanged: "会话已更新",
    reloadDraft: "重新载入",
    retry: "重试",
    done: "完成",
    selected: "已选",
    pending: "结果未确认",
    offline: "连接已断开，恢复后才能发送。",
    connecting: "正在检查会话状态，请稍候。",
    readOnly: "当前会话仅可查看，发送能力尚不可用。",
    permission: "当前访问没有发送权限。",
    waiting: "请先处理待审批或回答的请求。",
  },
  "zh-Hant": {
    sendShortcut: "Enter 傳送，Shift+Enter 換行。",
    resourceNeedsMessage: "請先輸入訊息再傳送",
    details: "診斷詳情",
    tryResume: "嘗試恢復",
    nativeChanged: "對話已更新",
    reloadDraft: "重新載入",
    retry: "重試",
    done: "完成",
    selected: "已選",
    pending: "結果未確認",
    offline: "連線已中斷，恢復後才能傳送。",
    connecting: "正在檢查對話狀態，請稍候。",
    readOnly: "目前對話僅可檢視，傳送能力尚不可用。",
    permission: "目前存取沒有傳送權限。",
    waiting: "請先處理待核准或回答的請求。",
  },
  "en-US": {
    sendShortcut: "Enter to send, Shift+Enter for a new line.",
    resourceNeedsMessage: "Enter a message before sending",
    details: "Diagnostic details",
    tryResume: "Try resuming",
    nativeChanged: "Conversation updated",
    reloadDraft: "Reload",
    retry: "Retry",
    done: "Done",
    selected: "Selected",
    pending: "Outcome unconfirmed",
    offline: "Disconnected. Reconnect before sending.",
    connecting: "Checking the session state…",
    readOnly: "This session is view-only; sending is unavailable.",
    permission: "This access does not include permission to send.",
    waiting: "Resolve the pending approval or question first.",
  },
  "ja-JP": {
    sendShortcut: "Enter で送信、Shift+Enter で改行。",
    resourceNeedsMessage: "メッセージを入力してから送信してください",
    details: "診断の詳細",
    tryResume: "再開を試す",
    nativeChanged: "会話が更新されました",
    reloadDraft: "再読み込み",
    retry: "再試行",
    done: "完了",
    selected: "選択済み",
    pending: "結果未確認",
    offline: "接続が切れました。再接続後に送信できます。",
    connecting: "会話の状態を確認しています…",
    readOnly: "この会話は閲覧のみです。送信は利用できません。",
    permission: "現在のアクセスでは送信できません。",
    waiting: "保留中の承認または質問に先に対応してください。",
  },
} satisfies Record<Locale, Record<string, string>>;
export const composerLayoutCopy = copy;

type SettingsFeedback = { status: "writing" | "uncertain" | "notDispatched"; reason?: string };

export function composerSettingsStatus(
  notice: SettingsFeedback | undefined,
  explain: (reason: string) => string,
  notDispatched: string,
) {
  if (!notice) return undefined;
  switch (notice.status) {
    case "writing":
    case "uncertain":
      return undefined;
    case "notDispatched":
      return notice.reason ? explain(notice.reason) : notDispatched;
  }
}

const terms: Record<Locale, Record<string, string>> = {
  "zh-CN": {
    ...composerModelCopy["zh-CN"].efforts,
    file: "文件",
    directory: "文件夹",
    skill: "技能",
    plugin: "插件",
    app: "应用",
    active: "进行中",
    paused: "已暂停",
    complete: "已完成",
    completed: "已完成",
    blocked: "受阻",
    budget_exhausted: "预算耗尽",
    "budget-exhausted": "预算耗尽",
    budgetLimited: "预算受限",
    usageLimited: "用量受限",
  },
  "zh-Hant": {
    ...composerModelCopy["zh-Hant"].efforts,
    file: "檔案",
    directory: "資料夾",
    skill: "技能",
    plugin: "外掛",
    app: "應用",
    active: "進行中",
    paused: "已暫停",
    complete: "已完成",
    completed: "已完成",
    blocked: "受阻",
    budget_exhausted: "預算耗盡",
    "budget-exhausted": "預算耗盡",
    budgetLimited: "預算受限",
    usageLimited: "用量受限",
  },
  "en-US": {
    ...composerModelCopy["en-US"].efforts,
    file: "File",
    directory: "Folder",
    skill: "Skill",
    plugin: "Plugin",
    app: "App",
    active: "Active",
    paused: "Paused",
    complete: "Complete",
    completed: "Complete",
    blocked: "Blocked",
    budget_exhausted: "Budget exhausted",
    "budget-exhausted": "Budget exhausted",
    budgetLimited: "Budget limited",
    usageLimited: "Usage limited",
  },
  "ja-JP": {
    ...composerModelCopy["ja-JP"].efforts,
    file: "ファイル",
    directory: "フォルダー",
    skill: "スキル",
    plugin: "プラグイン",
    app: "アプリ",
    active: "実行中",
    paused: "一時停止",
    complete: "完了",
    completed: "完了",
    blocked: "ブロック中",
    budget_exhausted: "予算上限",
    "budget-exhausted": "予算上限",
    budgetLimited: "予算制限",
    usageLimited: "使用量制限",
  },
};
export function composerTerm(locale: Locale, term: string) {
  return terms[locale][term] ?? term;
}
