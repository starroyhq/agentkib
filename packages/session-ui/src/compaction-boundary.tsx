import type { ConversationEvent } from "@agentkib/web-client";
import { ArrowLeftRight, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import type { CompactionBoundaryMeta } from "./compaction-visibility";
import {
  compactionBoundaryScopeText,
  compactionTriggerDetailText,
  compactionVisibilityText,
  formatCompactionBoundaryTimestamp,
} from "./compaction-visibility-copy";
import { FoldRegion } from "./fold-region";
import "./compaction-visibility.css";

type BoundaryLocale = "zh-CN" | "zh-Hant" | "en-US" | "ja-JP";

function normalizeLocale(locale: string): BoundaryLocale {
  if (locale === "zh-Hant") return "zh-Hant";
  if (locale.startsWith("zh")) return "zh-CN";
  if (locale.startsWith("ja")) return "ja-JP";
  return "en-US";
}

const copy: Record<
  BoundaryLocale,
  {
    label: string;
    auto: string;
    manual: string;
    wrapTrigger: (base: string, trigger: string) => string;
  }
> = {
  "zh-CN": {
    label: "已压缩上下文",
    auto: "自动",
    manual: "手动",
    wrapTrigger: (base, trigger) => `${base}（${trigger}）`,
  },
  "zh-Hant": {
    label: "已壓縮上下文",
    auto: "自動",
    manual: "手動",
    wrapTrigger: (base, trigger) => `${base}（${trigger}）`,
  },
  "en-US": {
    label: "Context compacted",
    auto: "Auto",
    manual: "Manual",
    wrapTrigger: (base, trigger) => `${base} (${trigger})`,
  },
  "ja-JP": {
    label: "コンテキストを圧縮しました",
    auto: "自動",
    manual: "手動",
    wrapTrigger: (base, trigger) => `${base}（${trigger}）`,
  },
};

function formatClock(timestamp: string | undefined, locale: BoundaryLocale): string | undefined {
  if (!timestamp) return undefined;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return undefined;
  }
}

export function compactionBoundaryLabel(
  locale: string,
  timestamp?: string,
  trigger?: ConversationEvent["compaction_trigger"],
): string {
  const loc = normalizeLocale(locale);
  const words = copy[loc];
  const clock = formatClock(timestamp, loc);
  const base = clock ? `${words.label} · ${clock}` : words.label;
  if (trigger === "auto") return words.wrapTrigger(base, words.auto);
  if (trigger === "manual") return words.wrapTrigger(base, words.manual);
  return base;
}

export function CompactionBoundaryRow({
  event,
  locale,
  meta,
}: {
  event: Pick<ConversationEvent, "id" | "timestamp" | "compaction_trigger" | "content">;
  locale: string;
  meta?: CompactionBoundaryMeta;
}) {
  const trigger = event.compaction_trigger ?? "unknown";
  const label = compactionBoundaryLabel(locale, event.timestamp, trigger);
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const words = compactionVisibilityText(locale);
  const summaryText =
    meta?.summaryText ??
    (typeof event.content === "string" && event.content.trim() ? event.content.trim() : undefined);
  const isLatest = meta?.isLatest ?? false;
  const toggleLabel = summaryText
    ? expanded
      ? words.hideSummary
      : words.showSummary
    : expanded
      ? words.hideDetails
      : words.showDetails;
  const formattedTime =
    formatCompactionBoundaryTimestamp(locale, event.timestamp) ?? words.detailTimeUnknown;
  const triggerText = compactionTriggerDetailText(locale, trigger);
  const scopeText = meta
    ? compactionBoundaryScopeText(locale, {
        precedingLoadedMessages: meta.precedingLoadedMessages,
        precedingLoadedUserTurns: meta.precedingLoadedUserTurns,
        hasEarlierPage: meta.hasEarlierPage,
        canLoadEarlier: meta.canLoadEarlier,
      })
    : undefined;

  return (
    <div
      data-compaction-boundary-block={trigger}
      data-compaction-latest={meta ? (isLatest ? "true" : "false") : undefined}
      data-compaction-anchor={event.id}
      className="my-1.5 flex w-full max-w-3xl flex-col items-center gap-1.5"
    >
      <div
        role="separator"
        aria-label={label}
        data-event-id={event.id}
        data-compaction-boundary={trigger}
        className="flex w-full items-center gap-3"
      >
        <span aria-hidden="true" className="h-px flex-1 border-t border-dashed border-border/80" />
        <span
          data-compaction-pill="true"
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-border/75 bg-foreground/[0.03] px-2.5 text-[11.5px] font-medium text-muted-foreground"
        >
          <ArrowLeftRight aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          <span className="tabular-nums">{label}</span>
        </span>
        <span aria-hidden="true" className="h-px flex-1 border-t border-dashed border-border/80" />
      </div>
      {meta && (
        <>
          <div className="flex w-full flex-wrap items-center justify-center gap-x-2.5 gap-y-1 px-2 text-center text-[11.5px] leading-4 text-muted-foreground">
            <span data-compaction-note={isLatest ? "latest" : "earlier"}>
              {isLatest ? words.latestBoundaryNote : words.earlierBoundaryNote}
            </span>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={detailId}
              data-compaction-detail-toggle="true"
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setExpanded((open) => !open)}
            >
              <span>{toggleLabel}</span>
              <ChevronRight
                aria-hidden="true"
                className={`session-fold-chevron size-3 shrink-0 ${expanded ? "rotate-90" : ""}`}
              />
            </button>
          </div>
          <FoldRegion open={expanded} id={detailId} className="w-full">
            <dl
              data-compaction-detail="true"
              className="mx-auto mt-0.5 grid w-full max-w-xl gap-x-4 gap-y-1.5 rounded-xl border px-3.5 py-2.5 text-left text-xs leading-5 sm:grid-cols-[auto_1fr]"
            >
              <dt className="font-medium text-muted-foreground">{words.detailTriggerLabel}</dt>
              <dd className="min-w-0 text-foreground">{triggerText}</dd>
              <dt className="font-medium text-muted-foreground">{words.detailTimeLabel}</dt>
              <dd className="min-w-0 tabular-nums text-foreground">{formattedTime}</dd>
              {scopeText && (
                <>
                  <dt className="font-medium text-muted-foreground">{words.detailScopeLabel}</dt>
                  <dd className="min-w-0 text-foreground">{scopeText}</dd>
                </>
              )}
              <dt className="font-medium text-muted-foreground">{words.detailSummaryLabel}</dt>
              <dd className="min-w-0 text-foreground">
                {summaryText ? (
                  <p
                    data-compaction-summary="present"
                    className="whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs leading-5 text-foreground"
                  >
                    {summaryText}
                  </p>
                ) : (
                  <span data-compaction-summary="unavailable" className="text-muted-foreground">
                    {words.detailSummaryUnavailable}
                  </span>
                )}
              </dd>
            </dl>
          </FoldRegion>
        </>
      )}
    </div>
  );
}
