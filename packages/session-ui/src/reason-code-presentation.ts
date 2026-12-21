import { ApiError, type ConversationHistoryFailure } from "@agentkib/web-client";
import { CLAUDE_MISSING_HISTORY_WARNING } from "@agentkib/conversation-state";
import type { InteractionLocale as Locale } from "./interaction-model";

export const CLAUDE_MISSING_HISTORY_REASON = "claude-transcript-missing";

export type ReasonCodeActionKind =
  | "refresh"
  | "retry"
  | "search-again"
  | "open-settings"
  | "reconcile"
  | "none";

export interface ReasonCodePresentation {
  /** Short localized status phrase with no explanatory prose or trailing period. */
  phrase: string;
  /** Action permitted by this reason code; callers still gate by authorized entry. */
  action: ReasonCodeActionKind;
  /** Short localized button label when action !== "none". */
  actionLabel?: string;
}

type LocalizedText = Record<Locale, string>;

interface ReasonCodeEntry {
  phrase: LocalizedText;
  action: ReasonCodeActionKind;
}

export const UNKNOWN_REASON_PHRASE: LocalizedText = {
  "zh-CN": "操作未完成",
  "zh-Hant": "操作未完成",
  "en-US": "Action not completed",
  "ja-JP": "操作を完了できませんでした",
};

const ACTION_LABELS: Record<Exclude<ReasonCodeActionKind, "none">, LocalizedText> = {
  refresh: {
    "zh-CN": "刷新",
    "zh-Hant": "重新整理",
    "en-US": "Refresh",
    "ja-JP": "更新",
  },
  retry: {
    "zh-CN": "重试",
    "zh-Hant": "重試",
    "en-US": "Retry",
    "ja-JP": "再試行",
  },
  "search-again": {
    "zh-CN": "重新搜索",
    "zh-Hant": "重新搜尋",
    "en-US": "Search again",
    "ja-JP": "再検索",
  },
  "open-settings": {
    "zh-CN": "打开设置",
    "zh-Hant": "開啟設定",
    "en-US": "Open settings",
    "ja-JP": "設定を開く",
  },
  reconcile: {
    "zh-CN": "核对",
    "zh-Hant": "核對",
    "en-US": "Reconcile",
    "ja-JP": "確認",
  },
};

const DSH_CACHED_HISTORY_PHRASE: LocalizedText = {
  "zh-CN": "正在显示上次读到的历史",
  "zh-Hant": "正在顯示上次讀到的歷史",
  "en-US": "Showing previously loaded history",
  "ja-JP": "前回読み込んだ履歴を表示中",
};

const CATALOG_INCOMPLETE_PHRASE: LocalizedText = {
  "zh-CN": "会话目录未完整读取",
  "zh-Hant": "對話目錄未完整讀取",
  "en-US": "Conversation list incomplete",
  "ja-JP": "会話一覧を完全に読み取れませんでした",
};

const CATALOG_NOT_UPDATED_PHRASE: LocalizedText = {
  "zh-CN": "目录未更新",
  "zh-Hant": "目錄未更新",
  "en-US": "Catalog not updated",
  "ja-JP": "一覧未更新",
};

const CATALOG_UNAVAILABLE_PHRASE: LocalizedText = {
  "zh-CN": "暂时读不到会话目录",
  "zh-Hant": "暫時讀不到對話目錄",
  "en-US": "Conversation list unavailable",
  "ja-JP": "会話一覧を一時的に読み取れません",
};

const CLAUDE_MISSING_HISTORY_ENTRY: ReasonCodeEntry = {
  action: "none",
  phrase: {
    "zh-CN": "原生历史已移除",
    "zh-Hant": "原生歷史已移除",
    "en-US": "Native history removed",
    "ja-JP": "元の履歴が削除されました",
  },
};

const REASON_ENTRIES: Readonly<Record<string, ReasonCodeEntry>> = {
  [CLAUDE_MISSING_HISTORY_REASON]: CLAUDE_MISSING_HISTORY_ENTRY,
  [CLAUDE_MISSING_HISTORY_WARNING]: CLAUDE_MISSING_HISTORY_ENTRY,
  // after-refresh
  stale_cursor: {
    action: "refresh",
    phrase: {
      "zh-CN": "历史已更新",
      "zh-Hant": "歷史已更新",
      "en-US": "History changed",
      "ja-JP": "履歴が更新されました",
    },
  },
  TRANSCRIPT_CURSOR_STALE: {
    action: "refresh",
    phrase: {
      "zh-CN": "历史已更新",
      "zh-Hant": "歷史已更新",
      "en-US": "History changed",
      "ja-JP": "履歴が更新されました",
    },
  },
  "devin-source-changed": {
    action: "refresh",
    phrase: {
      "zh-CN": "Devin 会话来源已变更",
      "zh-Hant": "Devin 對話來源已變更",
      "en-US": "Devin conversation source changed",
      "ja-JP": "Devin の会話ソースが変更されました",
    },
  },
  "history-read-missing": {
    action: "refresh",
    phrase: {
      "zh-CN": "会话记录暂时不可用",
      "zh-Hant": "對話記錄暫時無法使用",
      "en-US": "Conversation record temporarily unavailable",
      "ja-JP": "会話記録が一時的に利用できません",
    },
  },

  // after-backoff
  "history-read-failed": {
    action: "retry",
    phrase: {
      "zh-CN": "暂时读不到历史",
      "zh-Hant": "暫時讀不到歷史",
      "en-US": "History temporarily unavailable",
      "ja-JP": "履歴を一時的に読み取れません",
    },
  },
  runtime_read_timeout: {
    action: "retry",
    phrase: {
      "zh-CN": "历史读取超时",
      "zh-Hant": "歷史讀取逾時",
      "en-US": "History read timed out",
      "ja-JP": "履歴の読み込みがタイムアウトしました",
    },
  },
  catalog_read_timeout: {
    action: "retry",
    phrase: {
      "zh-CN": "会话目录读取超时",
      "zh-Hant": "對話目錄讀取逾時",
      "en-US": "Conversation list timed out",
      "ja-JP": "会話一覧の読み込みがタイムアウトしました",
    },
  },
  TRANSCRIPT_UNREADABLE: {
    action: "retry",
    phrase: {
      "zh-CN": "暂时读不到会话记录",
      "zh-Hant": "暫時讀不到對話記錄",
      "en-US": "Conversation record temporarily unreadable",
      "ja-JP": "会話記録を一時的に読み取れません",
    },
  },
  "dsh-history-unavailable": {
    action: "retry",
    phrase: {
      "zh-CN": "DeepSeek Harness 历史暂不可用",
      "zh-Hant": "DeepSeek Harness 歷史暫無法使用",
      "en-US": "DeepSeek Harness history temporarily unavailable",
      "ja-JP": "DeepSeek Harness の履歴が一時的に利用できません",
    },
  },
  "dsh-history-timeout": {
    action: "retry",
    phrase: {
      "zh-CN": "DeepSeek Harness 历史读取超时",
      "zh-Hant": "DeepSeek Harness 歷史讀取逾時",
      "en-US": "DeepSeek Harness history read timed out",
      "ja-JP": "DeepSeek Harness の履歴読み込みがタイムアウトしました",
    },
  },
  "devin-source-busy": {
    action: "retry",
    phrase: {
      "zh-CN": "Devin 会话来源正忙",
      "zh-Hant": "Devin 對話來源忙碌中",
      "en-US": "Devin conversation source busy",
      "ja-JP": "Devin の会話ソースが混み合っています",
    },
  },
  "devin-source-unavailable": {
    action: "retry",
    phrase: {
      "zh-CN": "暂时读不到 Devin 的会话",
      "zh-Hant": "暫時讀不到 Devin 的對話",
      "en-US": "Devin conversations temporarily unavailable",
      "ja-JP": "Devin の会話を一時的に読み取れません",
    },
  },
  "source-unavailable": {
    action: "retry",
    phrase: {
      "zh-CN": "暂时读不到会话来源",
      "zh-Hant": "暫時讀不到對話來源",
      "en-US": "Conversation source temporarily unavailable",
      "ja-JP": "会話ソースを一時的に読み取れません",
    },
  },
  "source-partial": {
    action: "retry",
    phrase: {
      "zh-CN": "已读到部分会话",
      "zh-Hant": "已讀到部分對話",
      "en-US": "Some conversations could not be read",
      "ja-JP": "一部の会話を読み取れませんでした",
    },
  },

  // after-user-action
  "host-queue-pending": {
    action: "none",
    phrase: {
      "zh-CN": "队列中有待发消息",
      "zh-Hant": "佇列中有待發訊息",
      "en-US": "Queued messages pending",
      "ja-JP": "送信待ちのメッセージがあります",
    },
  },
  "devin-source-corrupt": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话库已损坏",
      "zh-Hant": "Devin 對話庫已損毀",
      "en-US": "Devin conversation database is damaged",
      "ja-JP": "Devin の会話データベースが破損しています",
    },
  },
  "devin-source-denied": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话库读取权限不足",
      "zh-Hant": "Devin 對話庫讀取權限不足",
      "en-US": "Cannot access the Devin conversation database",
      "ja-JP": "Devin の会話データベースにアクセスできません",
    },
  },
  "devin-source-record": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话记录无法解析",
      "zh-Hant": "Devin 對話記錄無法解析",
      "en-US": "Cannot parse Devin conversation records",
      "ja-JP": "Devin の会話記録を解析できません",
    },
  },
  "devin-source-unsafe": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话库位置不可用",
      "zh-Hant": "Devin 對話庫位置無法使用",
      "en-US": "Devin conversation database location unavailable",
      "ja-JP": "Devin の会話データベースの場所が利用できません",
    },
  },
  "devin-source-unsupported": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话库格式不受支持",
      "zh-Hant": "Devin 對話庫格式不支援",
      "en-US": "Devin conversation database format unsupported",
      "ja-JP": "Devin の会話データベース形式は未対応です",
    },
  },

  // never & known coverage
  TRANSCRIPT_CURSOR_INVALID: {
    action: "none",
    phrase: {
      "zh-CN": "历史页位置无效",
      "zh-Hant": "歷史頁位置無效",
      "en-US": "Invalid history page position",
      "ja-JP": "履歴ページの位置が無効です",
    },
  },
  TRANSCRIPT_SCAN_STATE_LIMIT: {
    action: "none",
    phrase: {
      "zh-CN": "历史读取超出上限",
      "zh-Hant": "歷史讀取超出上限",
      "en-US": "History read exceeds the limit",
      "ja-JP": "履歴の読み込み上限を超えました",
    },
  },
  REMOTE_SESSION_NOT_FOUND: {
    action: "none",
    phrase: {
      "zh-CN": "会话记录不可用",
      "zh-Hant": "對話記錄無法使用",
      "en-US": "Conversation record unavailable",
      "ja-JP": "会話記録を利用できません",
    },
  },
  "transcript-size-limit": {
    action: "none",
    phrase: {
      "zh-CN": "会话记录超出读取上限",
      "zh-Hant": "對話記錄超出讀取上限",
      "en-US": "Conversation record exceeds the read limit",
      "ja-JP": "会話記録が読み込み上限を超えました",
    },
  },
  "devin-source-limit": {
    action: "none",
    phrase: {
      "zh-CN": "Devin 会话库超出读取上限",
      "zh-Hant": "Devin 對話庫超出讀取上限",
      "en-US": "Devin conversation database exceeds the read limit",
      "ja-JP": "Devin の会話データベースが読み込み上限を超えました",
    },
  },
  "antigravity-acp-disabled": {
    action: "none",
    phrase: {
      "zh-CN": "Antigravity 仅提供本地历史",
      "zh-Hant": "Antigravity 僅提供本機歷史",
      "en-US": "Antigravity local history only",
      "ja-JP": "Antigravity はローカル履歴のみ対応",
    },
  },

  // Antigravity catalog source reasons
  "antigravity-database-source": {
    action: "retry",
    phrase: {
      "zh-CN": "无法读取本地会话数据库",
      "zh-Hant": "無法讀取本機對話資料庫",
      "en-US": "Local session database unavailable",
      "ja-JP": "ローカル会話データベースを読み取れません",
    },
  },
  "antigravity-database-record": {
    action: "retry",
    phrase: {
      "zh-CN": "部分本地数据库记录无法读取",
      "zh-Hant": "部分本機資料庫記錄無法讀取",
      "en-US": "Some local database records unreadable",
      "ja-JP": "一部のローカルデータベース記録を読み取れません",
    },
  },
  "antigravity-summary-source": {
    action: "retry",
    phrase: {
      "zh-CN": "无法读取本地会话摘要库",
      "zh-Hant": "無法讀取本機對話摘要庫",
      "en-US": "Local session summary store unavailable",
      "ja-JP": "ローカル会話サマリーを読み取れません",
    },
  },
  "antigravity-summary-record": {
    action: "retry",
    phrase: {
      "zh-CN": "部分本地会话摘要无法读取",
      "zh-Hant": "部分本機對話摘要無法讀取",
      "en-US": "Some local session summaries unreadable",
      "ja-JP": "一部のローカル会話サマリーを読み取れません",
    },
  },
  "antigravity-trajectory-record": {
    action: "retry",
    phrase: {
      "zh-CN": "部分本地会话文件无法读取",
      "zh-Hant": "部分本機對話檔案無法讀取",
      "en-US": "Some local session files unreadable",
      "ja-JP": "一部のローカル会話ファイルを読み取れません",
    },
  },
  "antigravity-local-limit": {
    action: "none",
    phrase: {
      "zh-CN": "本地会话扫描已达上限",
      "zh-Hant": "本機對話掃描已達上限",
      "en-US": "Local session scan reached its limit",
      "ja-JP": "ローカル会話のスキャン上限に達しました",
    },
  },
  "antigravity-acp-list": {
    action: "retry",
    phrase: {
      "zh-CN": "无法读取 ACP 会话列表",
      "zh-Hant": "無法讀取 ACP 對話清單",
      "en-US": "ACP session list unavailable",
      "ja-JP": "ACP 会話一覧を読み取れません",
    },
  },
  "antigravity-acp-record": {
    action: "retry",
    phrase: {
      "zh-CN": "部分 ACP 会话记录无法读取",
      "zh-Hant": "部分 ACP 對話記錄無法讀取",
      "en-US": "Some ACP session records unreadable",
      "ja-JP": "一部の ACP 会話記録を読み取れません",
    },
  },
  "antigravity-native-list": {
    action: "retry",
    phrase: {
      "zh-CN": "无法读取原生会话列表",
      "zh-Hant": "無法讀取原生對話清單",
      "en-US": "Native session list unavailable",
      "ja-JP": "ネイティブ会話一覧を読み取れません",
    },
  },

  // History search & reference codes
  "history-source-stale": {
    action: "search-again",
    phrase: {
      "zh-CN": "搜索结果已过期",
      "zh-Hant": "搜尋結果已過期",
      "en-US": "Search results expired",
      "ja-JP": "検索結果の期限が切れました",
    },
  },
  "history-search-cursor-stale": {
    action: "search-again",
    phrase: {
      "zh-CN": "搜索结果已过期",
      "zh-Hant": "搜尋結果已過期",
      "en-US": "Search results expired",
      "ja-JP": "検索結果の期限が切れました",
    },
  },
  "history-source-changed": {
    action: "search-again",
    phrase: {
      "zh-CN": "历史来源已变更",
      "zh-Hant": "歷史來源已變更",
      "en-US": "History source changed",
      "ja-JP": "履歴ソースが変更されました",
    },
  },
  "history-source-owner-changed": {
    action: "search-again",
    phrase: {
      "zh-CN": "历史来源已变更",
      "zh-Hant": "歷史來源已變更",
      "en-US": "History source changed",
      "ja-JP": "履歴ソースが変更されました",
    },
  },
  "history-owner-changed": {
    action: "search-again",
    phrase: {
      "zh-CN": "历史来源已变更",
      "zh-Hant": "歷史來源已變更",
      "en-US": "History source changed",
      "ja-JP": "履歴ソースが変更されました",
    },
  },
  "history-search-cache-unavailable": {
    action: "none",
    phrase: {
      "zh-CN": "搜索索引暂不可用",
      "zh-Hant": "搜尋索引暫無法使用",
      "en-US": "Search index temporarily unavailable",
      "ja-JP": "検索インデックスが一時的に利用できません",
    },
  },
  "history-source-unavailable": {
    action: "retry",
    phrase: {
      "zh-CN": "当前历史来源不可用",
      "zh-Hant": "目前歷史來源無法使用",
      "en-US": "History source unavailable",
      "ja-JP": "履歴ソースが利用できません",
    },
  },
  "history-search-disabled": {
    action: "open-settings",
    phrase: {
      "zh-CN": "历史搜索已停用",
      "zh-Hant": "歷史搜尋已停用",
      "en-US": "History search disabled",
      "ja-JP": "履歴検索は無効です",
    },
  },
  "history-search-cursor-invalid": {
    action: "search-again",
    phrase: {
      "zh-CN": "搜索页位置无效",
      "zh-Hant": "搜尋頁位置無效",
      "en-US": "Invalid search page position",
      "ja-JP": "検索ページの位置が無効です",
    },
  },
  "history-reference-range-invalid": {
    action: "none",
    phrase: {
      "zh-CN": "引用范围无效或过大",
      "zh-Hant": "引用範圍無效或過大",
      "en-US": "Reference selection is invalid or too large",
      "ja-JP": "引用範囲が無効または大きすぎます",
    },
  },
  "history-references-too-large": {
    action: "none",
    phrase: {
      "zh-CN": "引用范围无效或过大",
      "zh-Hant": "引用範圍無效或過大",
      "en-US": "Reference selection is invalid or too large",
      "ja-JP": "引用範囲が無効または大きすぎます",
    },
  },
  "history-search-input-invalid": {
    action: "none",
    phrase: {
      "zh-CN": "搜索条件无效",
      "zh-Hant": "搜尋條件無效",
      "en-US": "Invalid search criteria",
      "ja-JP": "検索条件が無効です",
    },
  },

  // Catalog codes
  operation_busy: {
    action: "retry",
    phrase: {
      "zh-CN": "暂时繁忙",
      "zh-Hant": "暫時忙碌",
      "en-US": "Temporarily busy",
      "ja-JP": "一時的に混雑しています",
    },
  },
  rate_limited: {
    action: "retry",
    phrase: {
      "zh-CN": "会话目录正忙",
      "zh-Hant": "對話目錄忙碌中",
      "en-US": "Conversation list busy",
      "ja-JP": "会話一覧が混み合っています",
    },
  },
  catalog_stale: {
    action: "refresh",
    phrase: {
      "zh-CN": "会话目录已更新",
      "zh-Hant": "對話目錄已更新",
      "en-US": "Conversation list changed",
      "ja-JP": "会話一覧が更新されました",
    },
  },
  stale_boot: {
    action: "refresh",
    phrase: {
      "zh-CN": "会话目录已更新",
      "zh-Hant": "對話目錄已更新",
      "en-US": "Conversation list changed",
      "ja-JP": "会話一覧が更新されました",
    },
  },
  access_changed: {
    action: "refresh",
    phrase: {
      "zh-CN": "会话目录已更新",
      "zh-Hant": "對話目錄已更新",
      "en-US": "Conversation list changed",
      "ja-JP": "会話一覧が更新されました",
    },
  },
  access_ended: {
    action: "none",
    phrase: {
      "zh-CN": "会话访问已变更",
      "zh-Hant": "對話存取已變更",
      "en-US": "Conversation access changed",
      "ja-JP": "会話へのアクセスが変更されました",
    },
  },
  account_login_required: {
    action: "none",
    phrase: {
      "zh-CN": "会话访问已变更",
      "zh-Hant": "對話存取已變更",
      "en-US": "Conversation access changed",
      "ja-JP": "会話へのアクセスが変更されました",
    },
  },
  permission_denied: {
    action: "none",
    phrase: {
      "zh-CN": "会话访问已变更",
      "zh-Hant": "對話存取已變更",
      "en-US": "Conversation access changed",
      "ja-JP": "会話へのアクセスが変更されました",
    },
  },
  response_too_large: {
    action: "none",
    phrase: {
      "zh-CN": "会话目录超出读取上限",
      "zh-Hant": "對話目錄超出讀取上限",
      "en-US": "Conversation list exceeds the read limit",
      "ja-JP": "会話一覧が読み込み上限を超えました",
    },
  },
};

const PAGE_WARNING_PHRASES: Readonly<Record<string, LocalizedText>> = {
  TRANSCRIPT_SCAN_BUDGET: {
    "zh-CN": "当前仅显示部分历史",
    "zh-Hant": "目前僅顯示部分歷史",
    "en-US": "Showing partial history",
    "ja-JP": "一部の履歴のみ表示中",
  },
  TRANSCRIPT_OVERSIZED_LINES: {
    "zh-CN": "已跳过过大记录",
    "zh-Hant": "已略過過大記錄",
    "en-US": "Skipped oversized records",
    "ja-JP": "大きすぎる記録をスキップしました",
  },
  TRANSCRIPT_DAMAGED_LINES: {
    "zh-CN": "已跳过损坏记录",
    "zh-Hant": "已略過損毀記錄",
    "en-US": "Skipped damaged records",
    "ja-JP": "破損した記録をスキップしました",
  },
  TRANSCRIPT_ASSOCIATION_WINDOW: {
    "zh-CN": "部分记录关联未完整识别",
    "zh-Hant": "部分記錄關聯未完整辨識",
    "en-US": "Some record links incomplete",
    "ja-JP": "一部の記録の関連付けが不完全です",
  },
  "source-content-truncated": {
    "zh-CN": "部分内容已截短",
    "zh-Hant": "部分內容已截短",
    "en-US": "Some content truncated",
    "ja-JP": "一部の内容を省略しました",
  },
  SUBAGENT_LIVE_WINDOW: {
    "zh-CN": "仅显示近期子代理活动",
    "zh-Hant": "僅顯示近期子代理活動",
    "en-US": "Recent subagent activity only",
    "ja-JP": "最近のサブエージェント活動のみ表示",
  },
};

const SEARCH_CODE_ALIASES: Readonly<Record<string, string>> = {
  history_source_stale: "history-source-stale",
  history_search_cursor_stale: "history-search-cursor-stale",
  history_source_changed: "history-source-changed",
  history_source_owner_changed: "history-source-owner-changed",
  history_owner_changed: "history-owner-changed",
  history_search_cache_unavailable: "history-search-cache-unavailable",
  history_source_unavailable: "history-source-unavailable",
  history_session_unavailable: "history-source-unavailable",
  history_reference_unavailable: "history-source-unavailable",
  history_search_disabled: "history-search-disabled",
  history_search_cursor_invalid: "history-search-cursor-invalid",
  history_reference_range_invalid: "history-reference-range-invalid",
  history_references_too_large: "history-references-too-large",
  history_search_input_invalid: "history-search-input-invalid",
};

const DSH_HISTORY_WARNINGS = new Set(["dsh-history-unavailable", "dsh-history-timeout"]);

export function reasonCodeActionLabel(
  action: ReasonCodeActionKind,
  locale: Locale,
): string | undefined {
  return action === "none" ? undefined : ACTION_LABELS[action][locale];
}

function buildPresentation(
  phrase: string,
  action: ReasonCodeActionKind,
  locale: Locale,
): ReasonCodePresentation {
  const actionLabel = reasonCodeActionLabel(action, locale);
  return actionLabel ? { phrase, action, actionLabel } : { phrase, action: "none" };
}

export function dshCachedHistoryPhrase(locale: Locale): string {
  return DSH_CACHED_HISTORY_PHRASE[locale];
}

export function catalogIncompletePhrase(locale: Locale): string {
  return CATALOG_INCOMPLETE_PHRASE[locale];
}

export function presentCatalogNotUpdated(locale: Locale): ReasonCodePresentation {
  return buildPresentation(CATALOG_NOT_UPDATED_PHRASE[locale], "retry", locale);
}

export function lookupRegisteredReasonPhrase(
  code: string | null | undefined,
  locale: Locale,
): string | undefined {
  if (!code) return undefined;
  const entry = Object.hasOwn(REASON_ENTRIES, code) ? REASON_ENTRIES[code] : undefined;
  return entry?.phrase[locale];
}

export function presentReasonCode(
  code: string | null | undefined,
  locale: Locale,
): ReasonCodePresentation {
  const entry = code && Object.hasOwn(REASON_ENTRIES, code) ? REASON_ENTRIES[code] : undefined;
  if (entry) return buildPresentation(entry.phrase[locale], entry.action, locale);
  return buildPresentation(UNKNOWN_REASON_PHRASE[locale], "none", locale);
}

const BUSY_HISTORY_PHRASE: Record<Locale, string> = {
  "zh-CN": "会话忙碌，历史暂不可读",
  "zh-Hant": "對話忙碌，暫時無法讀取歷史",
  "en-US": "Session busy. History is temporarily unavailable.",
  "ja-JP": "セッションが処理中のため、履歴を一時的に読み取れません。",
};

export function presentHistoryFailure(
  failure: ConversationHistoryFailure | undefined,
  locale: Locale,
): ReasonCodePresentation | undefined {
  if (!failure) return undefined;
  if (failure.unregistered) return presentReasonCode(undefined, locale);
  if (failure.reason === "session-busy")
    return buildPresentation(BUSY_HISTORY_PHRASE[locale], "retry", locale);
  return presentReasonCode(failure.reason, locale);
}

export interface HistoryPageWarningItem {
  code: string;
  phrase: string;
  action: ReasonCodeActionKind;
  actionLabel?: string;
}

export interface HistoryPageWarningsPresentation {
  items: HistoryPageWarningItem[];
  suppressEmptyState: boolean;
}

export function presentHistoryPageWarnings(
  warnings: readonly string[],
  hasEvents: boolean,
  locale: Locale,
): HistoryPageWarningsPresentation {
  const items: HistoryPageWarningItem[] = [];
  const seenPhrases = new Set<string>();
  let suppressEmptyState = false;
  for (const warning of warnings) {
    let presented: ReasonCodePresentation;
    if (warning === CLAUDE_MISSING_HISTORY_WARNING && !hasEvents) suppressEmptyState = true;
    if (DSH_HISTORY_WARNINGS.has(warning)) {
      if (hasEvents) {
        presented = buildPresentation(DSH_CACHED_HISTORY_PHRASE[locale], "retry", locale);
      } else {
        suppressEmptyState = true;
        presented = presentReasonCode(warning, locale);
      }
    } else if (Object.hasOwn(PAGE_WARNING_PHRASES, warning)) {
      presented = buildPresentation(PAGE_WARNING_PHRASES[warning][locale], "none", locale);
    } else {
      presented = presentReasonCode(warning, locale);
    }
    if (seenPhrases.has(presented.phrase)) continue;
    seenPhrases.add(presented.phrase);
    items.push({ code: warning, ...presented });
  }
  return { items, suppressEmptyState };
}

function extractErrorCode(error: unknown): string | undefined {
  if (error instanceof ApiError) {
    const candidate = error.reason || error.code;
    return candidate?.trim() || undefined;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.trim().match(/(?:^|:\s*)([a-z][a-z0-9_.-]*)$/i)?.[1];
}

export function presentHistorySearchError(error: unknown, locale: Locale): ReasonCodePresentation {
  const rawCode = extractErrorCode(error);
  const normalized =
    rawCode && Object.hasOwn(SEARCH_CODE_ALIASES, rawCode) ? SEARCH_CODE_ALIASES[rawCode] : rawCode;
  if (normalized && Object.hasOwn(REASON_ENTRIES, normalized)) {
    const entry = REASON_ENTRIES[normalized];
    // For search/locate/reference, an unavailable source is retried via a fresh search or locate.
    const action = normalized === "history-source-unavailable" ? "search-again" : entry.action;
    return buildPresentation(entry.phrase[locale], action, locale);
  }
  if (
    error instanceof Error &&
    /reference.*(?:limit|large)|too_many.*reference/i.test(error.message)
  ) {
    return presentReasonCode("history-references-too-large", locale);
  }
  return buildPresentation(UNKNOWN_REASON_PHRASE[locale], "none", locale);
}

export function presentCatalogSourceReason(
  reason: string,
  locale: Locale,
): ReasonCodePresentation | undefined {
  if (reason === "antigravity-acp-disabled") return undefined;
  return presentReasonCode(reason, locale);
}

export function presentCatalogReadError(error: unknown, locale: Locale): ReasonCodePresentation {
  if (error instanceof ApiError) {
    if (
      error.status === 504 &&
      (error.code === "catalog_read_timeout" || error.code === "outcome_unknown")
    ) {
      return presentReasonCode("catalog_read_timeout", locale);
    }
    if (error.status === 429) return presentReasonCode("rate_limited", locale);
    if (error.status === 401) return presentReasonCode("account_login_required", locale);
    if (error.status === 403) return presentReasonCode("permission_denied", locale);
  }
  const code = extractErrorCode(error);
  if (code) {
    if (code === "outcome_unknown" && !(error instanceof ApiError)) {
      return presentReasonCode("catalog_read_timeout", locale);
    }
    if (
      code === "session-index-stale" ||
      code === "session-catalog-stale" ||
      code === "catalog-resync-required"
    ) {
      return presentReasonCode("catalog_stale", locale);
    }
    if (Object.hasOwn(REASON_ENTRIES, code)) {
      return presentReasonCode(code, locale);
    }
  }
  return buildPresentation(CATALOG_UNAVAILABLE_PHRASE[locale], "retry", locale);
}
