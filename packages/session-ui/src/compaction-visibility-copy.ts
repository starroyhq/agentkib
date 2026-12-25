import type { ConversationEvent } from "@agentkib/web-client";

export type CompactionCopyLocale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

export function normalizeCompactionLocale(locale: string): CompactionCopyLocale {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  if (locale.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export interface CompactionVisibilityDictionary {
  liveCompactingQueuePrimary: string;
  liveCompactingQueueAlternate: string;
  liveCompactingQueueSupported: string;
  liveCompactingEditOnly: string;
  liveCompactingReadOnly: string;
  awaitingUsage: string;
  completedAwaitingUsage: string;
  jumpToLatestBoundary: string;
  jumpToLoadedMarker: string;
  latestBoundaryNote: string;
  earlierBoundaryNote: string;
  beforeLatestBanner: string;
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
  detailScopeMessagesWithTurns: string;
  detailScopeMessagesWithTurnsSingle: string;
  detailScopeMessagesWithTurnsSingleTurn: string;
  detailScopeMessagesWithTurnsBothSingle: string;
  detailScopeMessagesNoTurns: string;
  detailScopeMessagesNoTurnsSingle: string;
  detailScopeNoLoadedMessages: string;
  detailScopeEarlierLoadable: string;
  detailScopeEarlierUnavailable: string;
  detailScopeNoEarlierPage: string;
  detailSummaryLabel: string;
  detailSummaryUnavailable: string;
  indexBeforeLatestBadge: string;
}

export const compactionVisibilityCopy: Record<
  CompactionCopyLocale,
  CompactionVisibilityDictionary
> = {
  "zh-CN": {
    liveCompactingQueuePrimary:
      "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，提交将加入待发队列",
    liveCompactingQueueAlternate:
      "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，当前支持排队（按 {shortcut} 加入待发队列）",
    liveCompactingQueueSupported:
      "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿，当前支持排队",
    liveCompactingEditOnly: "正在整理上下文，历史记录会完整保留 · 可继续编辑草稿",
    liveCompactingReadOnly: "正在整理上下文，历史记录会完整保留",
    awaitingUsage: "正在等待新的上下文用量读数",
    completedAwaitingUsage: "上下文压缩已完成，正在等待新的上下文用量读数",
    jumpToLatestBoundary: "查看边界",
    jumpToLoadedMarker: "查看最近已加载的压缩标记",
    latestBoundaryNote:
      "以上位于已加载的最近压缩标记之前 · 以下位于已加载的最近压缩标记之后（仅按记录顺序区分，不代表模型实际保留范围）",
    earlierBoundaryNote: "更早的已加载压缩标记",
    beforeLatestBanner:
      "已加载的最近压缩标记之前的记录 · 原文完整保留供查阅（不代表模型实际保留范围）",
    showDetails: "标记详情",
    hideDetails: "收起详情",
    showSummary: "查看摘要",
    hideSummary: "收起摘要",
    detailTriggerLabel: "触发方式",
    detailTriggerAuto: "自动触发",
    detailTriggerManual: "手动触发（/compact）",
    detailTriggerUnknown: "未上报触发方式",
    detailTimeLabel: "发生时间",
    detailTimeUnknown: "未记录时间",
    detailScopeLabel: "标记前记录",
    detailScopeMessagesWithTurns: "此标记之前已加载 {messages} 条消息（含 {turns} 轮用户对话）",
    detailScopeMessagesWithTurnsSingle: "此标记之前已加载 1 条消息（含 {turns} 轮用户对话）",
    detailScopeMessagesWithTurnsSingleTurn: "此标记之前已加载 {messages} 条消息（含 1 轮用户对话）",
    detailScopeMessagesWithTurnsBothSingle: "此标记之前已加载 1 条消息（含 1 轮用户对话）",
    detailScopeMessagesNoTurns: "此标记之前已加载 {messages} 条消息（其中 0 轮用户对话）",
    detailScopeMessagesNoTurnsSingle: "此标记之前已加载 1 条消息（其中 0 轮用户对话）",
    detailScopeNoLoadedMessages: "当前已加载记录中此标记之前暂无消息",
    detailScopeEarlierLoadable: "另有更早记录页，可向上加载",
    detailScopeEarlierUnavailable: "另有更早记录页（当前视图暂无法加载）",
    detailScopeNoEarlierPage: "无更早记录页",
    detailSummaryLabel: "压缩摘要",
    detailSummaryUnavailable: "当前未提供本次压缩生成的摘要正文，仅保留时间线压缩标记",
    indexBeforeLatestBadge: "已加载的最近压缩标记之前",
  },
  "zh-Hant": {
    liveCompactingQueuePrimary:
      "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，傳送後將加入待發佇列",
    liveCompactingQueueAlternate:
      "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，目前支援佇列（按 {shortcut} 加入待發佇列）",
    liveCompactingQueueSupported:
      "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿，目前支援佇列",
    liveCompactingEditOnly: "正在整理上下文，歷史記錄會完整保留 · 可繼續編輯草稿",
    liveCompactingReadOnly: "正在整理上下文，歷史記錄會完整保留",
    awaitingUsage: "正在等待新的上下文用量讀數",
    completedAwaitingUsage: "上下文壓縮已完成，正在等待新的上下文用量讀數",
    jumpToLatestBoundary: "查看邊界",
    jumpToLoadedMarker: "查看最近已載入的壓縮標記",
    latestBoundaryNote:
      "以上位於已載入的最近壓縮標記之前 · 以下位於已載入的最近壓縮標記之後（僅按記錄順序區分，不代表模型實際保留範圍）",
    earlierBoundaryNote: "更早的已載入壓縮標記",
    beforeLatestBanner:
      "已載入的最近壓縮標記之前的記錄 · 原文完整保留供查閱（不代表模型實際保留範圍）",
    showDetails: "標記詳情",
    hideDetails: "收合詳情",
    showSummary: "查看摘要",
    hideSummary: "收合摘要",
    detailTriggerLabel: "觸發方式",
    detailTriggerAuto: "自動觸發",
    detailTriggerManual: "手動觸發（/compact）",
    detailTriggerUnknown: "未回報觸發方式",
    detailTimeLabel: "發生時間",
    detailTimeUnknown: "未記錄時間",
    detailScopeLabel: "標記前記錄",
    detailScopeMessagesWithTurns: "此標記之前已載入 {messages} 則訊息（含 {turns} 輪使用者對話）",
    detailScopeMessagesWithTurnsSingle: "此標記之前已載入 1 則訊息（含 {turns} 輪使用者對話）",
    detailScopeMessagesWithTurnsSingleTurn:
      "此標記之前已載入 {messages} 則訊息（含 1 輪使用者對話）",
    detailScopeMessagesWithTurnsBothSingle: "此標記之前已載入 1 則訊息（含 1 輪使用者對話）",
    detailScopeMessagesNoTurns: "此標記之前已載入 {messages} 則訊息（其中 0 輪使用者對話）",
    detailScopeMessagesNoTurnsSingle: "此標記之前已載入 1 則訊息（其中 0 輪使用者對話）",
    detailScopeNoLoadedMessages: "目前已載入記錄中此標記之前暫無訊息",
    detailScopeEarlierLoadable: "另有更早記錄頁，可向上載入",
    detailScopeEarlierUnavailable: "另有更早記錄頁（目前檢視暫無法載入）",
    detailScopeNoEarlierPage: "無更早記錄頁",
    detailSummaryLabel: "壓縮摘要",
    detailSummaryUnavailable: "目前未提供本次壓縮產生的摘要正文，僅保留時間軸壓縮標記",
    indexBeforeLatestBadge: "已載入的最近壓縮標記之前",
  },
  "en-US": {
    liveCompactingQueuePrimary:
      "Organizing context while keeping full history · You can keep editing your draft and submit to queue",
    liveCompactingQueueAlternate:
      "Organizing context while keeping full history · You can keep editing your draft; queueing is available via {shortcut}",
    liveCompactingQueueSupported:
      "Organizing context while keeping full history · You can keep editing your draft; queueing is currently supported",
    liveCompactingEditOnly:
      "Organizing context while keeping full history · You can keep editing your draft",
    liveCompactingReadOnly: "Organizing context while keeping full history",
    awaitingUsage: "Waiting for updated context usage",
    completedAwaitingUsage: "Context compaction finished · waiting for updated context usage",
    jumpToLatestBoundary: "View boundary",
    jumpToLoadedMarker: "View latest loaded compaction marker",
    latestBoundaryNote:
      "Above precedes the latest loaded compaction marker · Below follows it (loaded order only, not exact model retention)",
    earlierBoundaryNote: "Earlier loaded compaction marker",
    beforeLatestBanner:
      "Records before the latest loaded compaction marker · Originals kept here (loaded order only, not exact model retention)",
    showDetails: "Marker details",
    hideDetails: "Hide details",
    showSummary: "View summary",
    hideSummary: "Hide summary",
    detailTriggerLabel: "Trigger",
    detailTriggerAuto: "Automatic",
    detailTriggerManual: "Manual (/compact)",
    detailTriggerUnknown: "Trigger not reported",
    detailTimeLabel: "Time",
    detailTimeUnknown: "Time not recorded",
    detailScopeLabel: "Records before marker",
    detailScopeMessagesWithTurns:
      "{messages} loaded messages ({turns} user turns) appear before this marker",
    detailScopeMessagesWithTurnsSingle:
      "1 loaded message ({turns} user turns) appears before this marker",
    detailScopeMessagesWithTurnsSingleTurn:
      "{messages} loaded messages (1 user turn) appear before this marker",
    detailScopeMessagesWithTurnsBothSingle:
      "1 loaded message (1 user turn) appears before this marker",
    detailScopeMessagesNoTurns:
      "{messages} loaded messages (0 user turns) appear before this marker",
    detailScopeMessagesNoTurnsSingle: "1 loaded message (0 user turns) appears before this marker",
    detailScopeNoLoadedMessages: "No loaded messages appear before this marker",
    detailScopeEarlierLoadable: "Earlier pages exist and can be loaded upward",
    detailScopeEarlierUnavailable:
      "Earlier pages exist, but loading earlier pages is unavailable in this view",
    detailScopeNoEarlierPage: "No earlier pages",
    detailSummaryLabel: "Summary",
    detailSummaryUnavailable:
      "The summary text generated by this compaction is not exposed here; only the timeline marker is recorded",
    indexBeforeLatestBadge: "Before latest loaded compaction marker",
  },
  "ja-JP": {
    liveCompactingQueuePrimary:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、送信するとキューに入ります",
    liveCompactingQueueAlternate:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、{shortcut} でキューに追加できます",
    liveCompactingQueueSupported:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられ、現在キュー追加に対応しています",
    liveCompactingEditOnly:
      "コンテキストを整理中です（履歴はそのまま残ります） · 下書きの編集を続けられます",
    liveCompactingReadOnly: "コンテキストを整理中です（履歴はそのまま残ります）",
    awaitingUsage: "新しいコンテキスト使用量の更新を待っています",
    completedAwaitingUsage: "コンテキストの圧縮が完了しました · 新しい使用量の更新を待っています",
    jumpToLatestBoundary: "境界を見る",
    jumpToLoadedMarker: "読み込み済みの直近の圧縮マーカーを見る",
    latestBoundaryNote:
      "上は読み込み済みの直近の圧縮マーカーより前 · 下はそれより後です（読み込み順の区切りであり、モデルの実際の保持範囲とは限りません）",
    earlierBoundaryNote: "より前の読み込み済み圧縮マーカー",
    beforeLatestBanner:
      "読み込み済みの直近の圧縮マーカーより前の記録 · 原文は閲覧用に残っています（モデルの実際の保持範囲とは限りません）",
    showDetails: "マーカーの詳細",
    hideDetails: "詳細を閉じる",
    showSummary: "要約を見る",
    hideSummary: "要約を閉じる",
    detailTriggerLabel: "実行方式",
    detailTriggerAuto: "自動",
    detailTriggerManual: "手動（/compact）",
    detailTriggerUnknown: "実行方式は未報告",
    detailTimeLabel: "発生時刻",
    detailTimeUnknown: "時刻は未記録",
    detailScopeLabel: "マーカーより前の記録",
    detailScopeMessagesWithTurns:
      "このマーカーより前に読み込み済み {messages} 件のメッセージ（うちユーザー発話 {turns} 回）があります",
    detailScopeMessagesWithTurnsSingle:
      "このマーカーより前に読み込み済み 1 件のメッセージ（うちユーザー発話 {turns} 回）があります",
    detailScopeMessagesWithTurnsSingleTurn:
      "このマーカーより前に読み込み済み {messages} 件のメッセージ（うちユーザー発話 1 回）があります",
    detailScopeMessagesWithTurnsBothSingle:
      "このマーカーより前に読み込み済み 1 件のメッセージ（うちユーザー発話 1 回）があります",
    detailScopeMessagesNoTurns:
      "このマーカーより前に読み込み済み {messages} 件のメッセージ（ユーザー発話 0 回）があります",
    detailScopeMessagesNoTurnsSingle:
      "このマーカーより前に読み込み済み 1 件のメッセージ（ユーザー発話 0 回）があります",
    detailScopeNoLoadedMessages:
      "現在読み込まれている記録では、このマーカーより前にメッセージはありません",
    detailScopeEarlierLoadable: "さらに前の履歴ページがあり、上にスクロールして読み込めます",
    detailScopeEarlierUnavailable: "さらに前の履歴ページがありますが、この表示では読み込めません",
    detailScopeNoEarlierPage: "これより前の履歴ページはありません",
    detailSummaryLabel: "圧縮の要約",
    detailSummaryUnavailable:
      "この圧縮で生成された要約本文はここでは公開されておらず、タイムライン上の圧縮マーカーのみ保持されています",
    indexBeforeLatestBadge: "読み込み済みの直近の圧縮マーカーより前",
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
  {
    precedingLoadedMessages,
    precedingLoadedUserTurns,
    hasEarlierPage,
    canLoadEarlier,
  }: {
    precedingLoadedMessages: number;
    precedingLoadedUserTurns: number;
    hasEarlierPage: boolean;
    canLoadEarlier: boolean;
  },
): string {
  const words = compactionVisibilityText(locale);
  let loadedPart: string;
  if (precedingLoadedMessages <= 0) {
    loadedPart = words.detailScopeNoLoadedMessages;
  } else if (precedingLoadedUserTurns <= 0) {
    loadedPart =
      precedingLoadedMessages === 1
        ? words.detailScopeMessagesNoTurnsSingle
        : words.detailScopeMessagesNoTurns.replace("{messages}", String(precedingLoadedMessages));
  } else if (precedingLoadedMessages === 1 && precedingLoadedUserTurns === 1) {
    loadedPart = words.detailScopeMessagesWithTurnsBothSingle;
  } else if (precedingLoadedMessages === 1) {
    loadedPart = words.detailScopeMessagesWithTurnsSingle.replace(
      "{turns}",
      String(precedingLoadedUserTurns),
    );
  } else if (precedingLoadedUserTurns === 1) {
    loadedPart = words.detailScopeMessagesWithTurnsSingleTurn.replace(
      "{messages}",
      String(precedingLoadedMessages),
    );
  } else {
    loadedPart = words.detailScopeMessagesWithTurns
      .replace("{messages}", String(precedingLoadedMessages))
      .replace("{turns}", String(precedingLoadedUserTurns));
  }

  const pagePart = hasEarlierPage
    ? canLoadEarlier
      ? words.detailScopeEarlierLoadable
      : words.detailScopeEarlierUnavailable
    : words.detailScopeNoEarlierPage;

  return `${loadedPart} · ${pagePart}`;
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
