import type { ConversationEvent } from "@agentkib/web-client";
import { interactionCardCopy, type InteractionLocale } from "./interaction-model";
import { formatToolDuration, toolDetailCopy } from "./tool-details";

const copies = {
  "zh-CN": {
    completed: "已完成",
    aborted: "已中断",
    failed: "执行失败",
    earlierDetails: "加载此轮更早的过程",
    claudeUpdateSummary: "摘要",
    showMore: "显示更多",
  },
  "zh-Hant": {
    completed: "已完成",
    aborted: "已中斷",
    failed: "執行失敗",
    earlierDetails: "載入這一輪更早的過程",
    claudeUpdateSummary: "摘要",
    showMore: "顯示更多",
  },
  "en-US": {
    completed: "Completed",
    aborted: "Interrupted",
    failed: "Failed",
    earlierDetails: "Load earlier activity for this turn",
    claudeUpdateSummary: "Summary",
    showMore: "Show more",
  },
  "ja-JP": {
    completed: "完了",
    aborted: "中断",
    failed: "実行失敗",
    earlierDetails: "このターンの以前の処理を読み込む",
    claudeUpdateSummary: "要約",
    showMore: "もっと見る",
  },
};

function normalizeTranscriptLocale(locale: string): InteractionLocale {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  if (locale.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export function transcriptProcessCopy(locale: string) {
  const normalized = normalizeTranscriptLocale(locale);
  return {
    ...copies[normalized],
    collapse: interactionCardCopy(normalized).collapse,
  };
}

export function transcriptProcessLabel(
  locale: string,
  fallback: string,
  outcome: "completed" | "aborted" | "failed" | undefined,
  durationMs: number | undefined,
  hasVisibleReply: boolean,
): string {
  const duration = durationMs === undefined ? undefined : formatToolDuration(durationMs, locale);
  if (outcome && (outcome !== "completed" || !hasVisibleReply)) {
    const status = transcriptProcessCopy(locale)[outcome];
    return duration ? `${status} · ${duration}` : status;
  }
  return duration ? toolDetailCopy(locale).worked(duration) : fallback;
}

const activeToolStatuses = new Set(["running", "in-progress", "inprogress", "pending", "queued"]);

export function isActiveToolEvent(event: Pick<ConversationEvent, "kind" | "tool_status">): boolean {
  return (
    event.kind === "tool-summary" &&
    activeToolStatuses.has(event.tool_status?.trim().toLowerCase() ?? "")
  );
}

/**
 * Picks the active tool step of a running process segment, falling back to the
 * segment's most recent tool step so the row stays stable between tool calls.
 */
export function currentProcessStep<T extends Pick<ConversationEvent, "kind" | "tool_status">>(
  events: readonly T[],
): T | undefined {
  let latestTool: T | undefined;
  let activeTool: T | undefined;
  for (const event of events) {
    if (event.kind !== "tool-summary") continue;
    latestTool = event;
    if (isActiveToolEvent(event)) activeTool = event;
  }
  return activeTool ?? latestTool;
}
