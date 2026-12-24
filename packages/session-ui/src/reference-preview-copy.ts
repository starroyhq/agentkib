import type { HistoryRecordKind } from "@agentkib/web-client";

export type ReferencePreviewLocale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

export interface ReferencePreviewCopy {
  readonly quoteRegion: string;
  readonly quoteRegionBy: (author: string) => string;
  readonly unattributed: string;
  readonly historyBadge: string;
  readonly historyRegion: (title: string) => string;
  readonly historyOriginHint: string;
  readonly sameSessionBadge: string;
  readonly sameSessionRegion: (title: string) => string;
  readonly sameSessionOriginHint: string;
  readonly crossSessionBadge: string;
  readonly crossSessionRegion: (title: string) => string;
  readonly untitledSession: string;
  readonly jumpToSource: string;
  readonly jumpToSourceLabel: (author: string) => string;
  readonly sourceAmbiguous: string;
  readonly sourceAmbiguousHint: string;
  readonly sourceNotInView: string;
  readonly sourceNotInViewHint: string;
  readonly openSourceSession: string;
  readonly crossSessionOriginHint: string;
  readonly expandQuote: (lines: number) => string;
  readonly expandQuoteShort: string;
  readonly collapseQuote: string;
  readonly hoverPreviewLabel: string;
  readonly nestedQuoteLabel: (depth: number) => string;
  readonly expandNested: (depth: number) => string;
  readonly collapseNested: string;
  readonly kindUser: string;
  readonly kindAssistant: string;
  readonly kindToolInput: string;
  readonly kindToolOutput: string;
  readonly jumpedAnnouncement: string;
}

const copyByLocale: Record<ReferencePreviewLocale, ReferencePreviewCopy> = {
  "zh-CN": {
    quoteRegion: "引用内容",
    quoteRegionBy: (author) => `引用自 ${author}`,
    unattributed: "未标注来源",
    historyBadge: "历史引用",
    historyRegion: (title) => `历史引用：${title}`,
    historyOriginHint: "历史记录引用片段",
    sameSessionBadge: "本会话历史",
    sameSessionRegion: (title) => `本会话历史引用：${title}`,
    sameSessionOriginHint: "来自当前会话的历史片段",
    crossSessionBadge: "跨会话引用",
    crossSessionRegion: (title) => `跨会话引用：${title}`,
    untitledSession: "未命名会话",
    jumpToSource: "定位原消息",
    jumpToSourceLabel: (author) => `定位到 ${author} 的原消息`,
    sourceAmbiguous: "无法确定原消息",
    sourceAmbiguousHint: "当前视图存在多条相近消息或缺少时间依据，无法确认原消息",
    sourceNotInView: "原消息未在当前视图",
    sourceNotInViewHint: "原消息可能位于更早的未加载历史中，或已不在当前会话",
    openSourceSession: "打开来源会话",
    crossSessionOriginHint: "来自其他会话的引用片段",
    expandQuote: (lines) => `展开全部（${lines} 行）`,
    expandQuoteShort: "展开全部引用",
    collapseQuote: "收起引用",
    hoverPreviewLabel: "引用完整预览",
    nestedQuoteLabel: (depth) => `嵌套引用（第 ${depth} 层）`,
    expandNested: (depth) => `展开第 ${depth} 层嵌套引用`,
    collapseNested: "收起嵌套引用",
    kindUser: "用户",
    kindAssistant: "助手",
    kindToolInput: "工具输入",
    kindToolOutput: "工具输出",
    jumpedAnnouncement: "已定位到原消息",
  },
  "zh-Hant": {
    quoteRegion: "引用內容",
    quoteRegionBy: (author) => `引用自 ${author}`,
    unattributed: "未標註來源",
    historyBadge: "歷史引用",
    historyRegion: (title) => `歷史引用：${title}`,
    historyOriginHint: "歷史紀錄引用片段",
    sameSessionBadge: "目前對話歷史",
    sameSessionRegion: (title) => `目前對話歷史引用：${title}`,
    sameSessionOriginHint: "來自目前對話的歷史片段",
    crossSessionBadge: "跨對話引用",
    crossSessionRegion: (title) => `跨對話引用：${title}`,
    untitledSession: "未命名對話",
    jumpToSource: "定位原訊息",
    jumpToSourceLabel: (author) => `定位到 ${author} 的原訊息`,
    sourceAmbiguous: "無法確定原訊息",
    sourceAmbiguousHint: "目前檢視中存在多則相近訊息或缺少時間依據，無法確認原訊息",
    sourceNotInView: "原訊息未在目前檢視中",
    sourceNotInViewHint: "原訊息可能位於較早的未載入歷史中，或已不在目前對話",
    openSourceSession: "開啟來源對話",
    crossSessionOriginHint: "來自其他對話的引用片段",
    expandQuote: (lines) => `展開全部（${lines} 行）`,
    expandQuoteShort: "展開全部引用",
    collapseQuote: "收合引用",
    hoverPreviewLabel: "引用完整預覽",
    nestedQuoteLabel: (depth) => `巢狀引用（第 ${depth} 層）`,
    expandNested: (depth) => `展開第 ${depth} 層巢狀引用`,
    collapseNested: "收合巢狀引用",
    kindUser: "使用者",
    kindAssistant: "助手",
    kindToolInput: "工具輸入",
    kindToolOutput: "工具輸出",
    jumpedAnnouncement: "已定位到原訊息",
  },
  "en-US": {
    quoteRegion: "Quoted message",
    quoteRegionBy: (author) => `Quoted from ${author}`,
    unattributed: "Source unspecified",
    historyBadge: "History reference",
    historyRegion: (title) => `History reference: ${title}`,
    historyOriginHint: "Referenced history excerpt",
    sameSessionBadge: "Current session history",
    sameSessionRegion: (title) => `Current session history reference: ${title}`,
    sameSessionOriginHint: "History excerpt from this session",
    crossSessionBadge: "Cross-session",
    crossSessionRegion: (title) => `Cross-session reference: ${title}`,
    untitledSession: "Untitled session",
    jumpToSource: "Jump to original",
    jumpToSourceLabel: (author) => `Jump to original message from ${author}`,
    sourceAmbiguous: "Original message ambiguous",
    sourceAmbiguousHint:
      "Multiple matching messages or missing timestamp metadata prevent confirming the original message",
    sourceNotInView: "Original not in view",
    sourceNotInViewHint:
      "The original message may be in earlier unloaded history or outside this session",
    openSourceSession: "Open source session",
    crossSessionOriginHint: "Referenced excerpt from another session",
    expandQuote: (lines) => `Show all (${lines} lines)`,
    expandQuoteShort: "Expand quote",
    collapseQuote: "Collapse quote",
    hoverPreviewLabel: "Full quote preview",
    nestedQuoteLabel: (depth) => `Nested quote (level ${depth})`,
    expandNested: (depth) => `Show level ${depth} nested quote`,
    collapseNested: "Hide nested quote",
    kindUser: "User",
    kindAssistant: "Assistant",
    kindToolInput: "Tool input",
    kindToolOutput: "Tool output",
    jumpedAnnouncement: "Jumped to original message",
  },
  "ja-JP": {
    quoteRegion: "引用メッセージ",
    quoteRegionBy: (author) => `${author} からの引用`,
    unattributed: "引用元不明",
    historyBadge: "履歴引用",
    historyRegion: (title) => `履歴引用：${title}`,
    historyOriginHint: "履歴からの引用抜粋",
    sameSessionBadge: "この会話の履歴",
    sameSessionRegion: (title) => `この会話の履歴引用：${title}`,
    sameSessionOriginHint: "この会話からの履歴抜粋",
    crossSessionBadge: "別の会話から引用",
    crossSessionRegion: (title) => `別の会話からの引用：${title}`,
    untitledSession: "無題の会話",
    jumpToSource: "元のメッセージへ移動",
    jumpToSourceLabel: (author) => `${author} の元のメッセージへ移動`,
    sourceAmbiguous: "元のメッセージを特定できません",
    sourceAmbiguousHint:
      "表示範囲内に類似するメッセージが複数あるか、時刻情報が不足しているため特定できません",
    sourceNotInView: "元のメッセージは表示範囲外",
    sourceNotInViewHint: "元のメッセージは未読み込みの過去の履歴にあるか、この会話にありません",
    openSourceSession: "引用元の会話を開く",
    crossSessionOriginHint: "別の会話からの引用抜粋",
    expandQuote: (lines) => `すべて表示（${lines} 行）`,
    expandQuoteShort: "引用をすべて表示",
    collapseQuote: "引用を折りたたむ",
    hoverPreviewLabel: "引用の全体プレビュー",
    nestedQuoteLabel: (depth) => `入れ子の引用（第 ${depth} 階層）`,
    expandNested: (depth) => `第 ${depth} 階層の入れ子引用を表示`,
    collapseNested: "入れ子引用を折りたたむ",
    kindUser: "ユーザー",
    kindAssistant: "アシスタント",
    kindToolInput: "ツール入力",
    kindToolOutput: "ツール出力",
    jumpedAnnouncement: "元のメッセージに移動しました",
  },
};

export function normalizeReferencePreviewLocale(locale?: string): ReferencePreviewLocale {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale?.startsWith("zh")) return "zh-CN";
  if (locale?.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export function referencePreviewCopy(locale?: string): ReferencePreviewCopy {
  return copyByLocale[normalizeReferencePreviewLocale(locale)];
}

export function referenceRecordKindLabel(kind: HistoryRecordKind, locale?: string): string {
  const copy = referencePreviewCopy(locale);
  switch (kind) {
    case "user":
      return copy.kindUser;
    case "assistant":
      return copy.kindAssistant;
    case "tool-input":
      return copy.kindToolInput;
    case "tool-output":
      return copy.kindToolOutput;
  }
}
