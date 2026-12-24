import type { ConversationEvent } from "@agentkib/web-client";

export type CompactionCopyLocale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

export function normalizeCompactionLocale(locale: string): CompactionCopyLocale {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  if (locale.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export interface CompactionVisibilityDictionary {
  liveCompactingQueue: string;
  liveCompactingWait: string;
  liveCompactingReadOnly: string;
  completedAwaitingUsage: string;
  jumpToLatestBoundary: string;
  latestBoundaryNote: string;
  earlierBoundaryNote: string;
  outOfWindowBanner: string;
  showDetails: string;
  hideDetails: string;
  showSummary: string;
  hideSummary: string;
  detailTriggerLabel: string;
  detailTriggerAuto: string;
  detailTriggerManual: string;
  detailTriggerUnknown: string;
  detailTimeLabel: string;
  detailTimeUnknown: string;
  detailScopeLabel: string;
  detailScopeTurns: string;
  detailScopeTurnsSingle: string;
  detailScopeTurnsWithEarlier: string;
  detailScopeTurnsWithEarlierSingle: string;
  detailScopeOnlyEarlier: string;
  detailScopeNone: string;
  detailSummaryLabel: string;
  detailSummaryUnavailable: string;
  indexOutOfWindowBadge: string;
}

export const compactionVisibilityCopy: Record<
  CompactionCopyLocale,
  CompactionVisibilityDictionary
> = {
  "zh-CN": {
    liveCompactingQueue: "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，提交将加入待发队列",
    liveCompactingWait: "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，完成后即可发送",
    liveCompactingReadOnly: "正在整理上下文，历史记录会完整保留",
    completedAwaitingUsage: "上下文压缩已完成，正在等待新的上下文用量读数",
    jumpToLatestBoundary: "查看边界",
    latestBoundaryNote: "此线以上已出窗，不再以原文留在当前上下文中 · 以下为当前窗口内对话",
    earlierBoundaryNote: "更早一次上下文压缩边界",
    outOfWindowBanner: "早于最近一次压缩的历史 · 已出窗（原文完整保留供查阅）",
    showDetails: "边界详情",
    hideDetails: "收起详情",
    showSummary: "查看摘要",
    hideSummary: "收起摘要",
    detailTriggerLabel: "触发方式",
    detailTriggerAuto: "自动触发",
    detailTriggerManual: "手动触发（/compact）",
    detailTriggerUnknown: "未上报触发方式",
    detailTimeLabel: "发生时间",
    detailTimeUnknown: "未记录时间",
    detailScopeLabel: "出窗范围",
    detailScopeTurns: "上方 {count} 轮已加载对话已出窗，原文仍保留供查阅",
    detailScopeTurnsSingle: "上方 1 轮已加载对话已出窗，原文仍保留供查阅",
    detailScopeTurnsWithEarlier:
      "上方已加载 {count} 轮对话（另有未加载的更早历史）已出窗，原文仍保留供查阅",
    detailScopeTurnsWithEarlierSingle:
      "上方已加载 1 轮对话（另有未加载的更早历史）已出窗，原文仍保留供查阅",
    detailScopeOnlyEarlier: "此边界之前的更早历史尚未加载，已出窗内容仍可向上加载查阅",
    detailScopeNone: "此边界之前暂无更早对话记录",
    detailSummaryLabel: "压缩摘要",
    detailSummaryUnavailable: "当前未提供本次压缩生成的摘要正文，仅保留时间线标记与出窗边界",
    indexOutOfWindowBadge: "早于最近压缩 · 已出窗",
  },
  "zh-Hant": {
    liveCompactingQueue:
      "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，傳送後將加入待發佇列",
    liveCompactingWait: "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，完成後即可傳送",
    liveCompactingReadOnly: "正在整理上下文，歷史記錄會完整保留",
    completedAwaitingUsage: "上下文壓縮已完成，正在等待新的上下文用量讀數",
    jumpToLatestBoundary: "查看邊界",
    latestBoundaryNote: "此線以上已出窗，不再以原文留在目前上下文中 · 以下為目前視窗內對話",
    earlierBoundaryNote: "更早一次上下文壓縮邊界",
    outOfWindowBanner: "早於最近一次壓縮的歷史 · 已出窗（原文完整保留供查閱）",
    showDetails: "邊界詳情",
    hideDetails: "收合詳情",
    showSummary: "查看摘要",
    hideSummary: "收合摘要",
    detailTriggerLabel: "觸發方式",
    detailTriggerAuto: "自動觸發",
    detailTriggerManual: "手動觸發（/compact）",
    detailTriggerUnknown: "未回報觸發方式",
    detailTimeLabel: "發生時間",
    detailTimeUnknown: "未記錄時間",
    detailScopeLabel: "出窗範圍",
    detailScopeTurns: "上方 {count} 輪已載入對話已出窗，原文仍保留供查閱",
    detailScopeTurnsSingle: "上方 1 輪已載入對話已出窗，原文仍保留供查閱",
    detailScopeTurnsWithEarlier:
      "上方已載入 {count} 輪對話（另有未載入的更早歷史）已出窗，原文仍保留供查閱",
    detailScopeTurnsWithEarlierSingle:
      "上方已載入 1 輪對話（另有未載入的更早歷史）已出窗，原文仍保留供查閱",
    detailScopeOnlyEarlier: "此邊界之前的更早歷史尚未載入，已出窗內容仍可向上載入查閱",
    detailScopeNone: "此邊界之前暫無更早對話記錄",
    detailSummaryLabel: "壓縮摘要",
    detailSummaryUnavailable: "目前未提供本次壓縮產生的摘要正文，僅保留時間軸標記與出窗邊界",
    indexOutOfWindowBadge: "早於最近壓縮 · 已出窗",
  },
  "en-US": {
    liveCompactingQueue:
      "Organizing context while keeping full history · You can keep editing your draft and submit to queue",
    liveCompactingWait:
      "Organizing context while keeping full history · You can keep editing your draft and send once finished",
    liveCompactingReadOnly: "Organizing context while keeping full history",
    completedAwaitingUsage: "Context compaction finished · waiting for updated context usage",
    jumpToLatestBoundary: "View boundary",
    latestBoundaryNote:
      "Above this line is compacted out of the active context window · Below stays in context",
    earlierBoundaryNote: "Earlier context compaction boundary",
    outOfWindowBanner:
      "History before the latest compaction · Out of active context (kept here for reference)",
    showDetails: "Boundary details",
    hideDetails: "Hide details",
    showSummary: "View summary",
    hideSummary: "Hide summary",
    detailTriggerLabel: "Trigger",
    detailTriggerAuto: "Automatic",
    detailTriggerManual: "Manual (/compact)",
    detailTriggerUnknown: "Trigger not reported",
    detailTimeLabel: "Time",
    detailTimeUnknown: "Time not recorded",
    detailScopeLabel: "Out of window",
    detailScopeTurns:
      "{count} loaded turns above are out of active context; originals remain readable here",
    detailScopeTurnsSingle:
      "1 loaded turn above is out of active context; the original remains readable here",
    detailScopeTurnsWithEarlier:
      "{count} loaded turns above (plus earlier unloaded history) are out of active context",
    detailScopeTurnsWithEarlierSingle:
      "1 loaded turn above (plus earlier unloaded history) are out of active context",
    detailScopeOnlyEarlier: "Earlier history before this boundary has not been loaded yet",
    detailScopeNone: "No earlier turns recorded above this boundary",
    detailSummaryLabel: "Summary",
    detailSummaryUnavailable:
      "The summary text generated by this compaction is not exposed here; only the boundary marker is recorded",
    indexOutOfWindowBadge: "Before latest compaction · Out of window",
  },
  "ja-JP": {
    liveCompactingQueue:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、送信するとキューに入ります",
    liveCompactingWait:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、完了後に送信できます",
    liveCompactingReadOnly: "コンテキストを整理中です（履歴はそのまま残ります）",
    completedAwaitingUsage: "コンテキストの圧縮が完了しました · 新しい使用量の更新を待っています",
    jumpToLatestBoundary: "境界を見る",
    latestBoundaryNote:
      "この線より上は現在のコンテキストウィンドウ外です · 下のやり取りが現在のコンテキストに残ります",
    earlierBoundaryNote: "以前のコンテキスト圧縮の境界",
    outOfWindowBanner: "直近の圧縮より前の履歴 · ウィンドウ外（原文は閲覧用に残っています）",
    showDetails: "境界の詳細",
    hideDetails: "詳細を閉じる",
    showSummary: "要約を見る",
    hideSummary: "要約を閉じる",
    detailTriggerLabel: "実行方式",
    detailTriggerAuto: "自動",
    detailTriggerManual: "手動（/compact）",
    detailTriggerUnknown: "実行方式は未報告",
    detailTimeLabel: "発生時刻",
    detailTimeUnknown: "時刻は未記録",
    detailScopeLabel: "ウィンドウ外の範囲",
    detailScopeTurns:
      "上の読み込み済み {count} ターンがウィンドウ外です（原文はここで閲覧できます）",
    detailScopeTurnsSingle:
      "上の読み込み済み 1 ターンがウィンドウ外です（原文はここで閲覧できます）",
    detailScopeTurnsWithEarlier:
      "上の読み込み済み {count} ターンと未読み込みの履歴がウィンドウ外です",
    detailScopeTurnsWithEarlierSingle:
      "上の読み込み済み 1 ターンと未読み込みの履歴がウィンドウ外です",
    detailScopeOnlyEarlier: "この境界より前の履歴はまだ読み込まれていません",
    detailScopeNone: "この境界より前に記録されたやり取りはありません",
    detailSummaryLabel: "圧縮の要約",
    detailSummaryUnavailable:
      "この圧縮で生成された要約本文はここでは公開されておらず、境界の記録のみ保持されています",
    indexOutOfWindowBadge: "直近の圧縮より前 · ウィンドウ外",
  },
};

export function compactionVisibilityText(locale: string): CompactionVisibilityDictionary {
  return compactionVisibilityCopy[normalizeCompactionLocale(locale)];
}

export function compactionTriggerDetailText(
  locale: string,
  trigger?: ConversationEvent["compaction_trigger"],
): string {
  const words = compactionVisibilityText(locale);
  if (trigger === "auto") return words.detailTriggerAuto;
  if (trigger === "manual") return words.detailTriggerManual;
  return words.detailTriggerUnknown;
}

export function compactionBoundaryScopeText(
  locale: string,
  precedingLoadedTurns: number,
  hasUnloadedEarlier: boolean,
): string {
  const words = compactionVisibilityText(locale);
  if (precedingLoadedTurns > 0) {
    if (hasUnloadedEarlier) {
      return precedingLoadedTurns === 1
        ? words.detailScopeTurnsWithEarlierSingle
        : words.detailScopeTurnsWithEarlier.replace("{count}", String(precedingLoadedTurns));
    }
    return precedingLoadedTurns === 1
      ? words.detailScopeTurnsSingle
      : words.detailScopeTurns.replace("{count}", String(precedingLoadedTurns));
  }
  return hasUnloadedEarlier ? words.detailScopeOnlyEarlier : words.detailScopeNone;
}

export function formatCompactionBoundaryTimestamp(
  locale: string,
  timestamp?: string,
): string | undefined {
  if (!timestamp) return undefined;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  const loc = normalizeCompactionLocale(locale);
  try {
    return new Intl.DateTimeFormat(loc, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return undefined;
  }
}
