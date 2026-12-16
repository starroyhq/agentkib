import { useEffect, useState } from "react";
import { ArrowUpRight, Gauge, PauseCircle } from "lucide-react";
import { Button } from "@agentkib/ui/button";
import { Badge } from "@agentkib/ui/badge";
import { useI18n } from "@/core/useI18n";
import type { QuotaSnapshot } from "@/core/types";
import { relativeReset } from "@/features/quota/QuotaDisplay";
import { cn } from "cn";
import { buildQuotaRunway, quotaClockHorizon, type QuotaRunwayItem } from "./insights-runway";

function useRunwayClock(snapshot: QuotaSnapshot | undefined, fixedNow: number | undefined): number {
  const [clockNow, setClockNow] = useState(Date.now);
  useEffect(() => {
    if (fixedNow !== undefined || !snapshot) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setClockNow(current);
      const { nextTransitionAt } = quotaClockHorizon(snapshot, current);
      if (Number.isFinite(nextTransitionAt) && nextTransitionAt > current) {
        timer = setTimeout(tick, Math.min(60_000, Math.max(1, nextTransitionAt - current)));
      }
    };
    tick();
    return () => clearTimeout(timer);
  }, [fixedNow, snapshot]);
  return fixedNow ?? clockNow;
}

export function InsightsRunwayStrip({
  snapshot,
  now: fixedNow,
  limitedSessionCount,
  onOpenQuota,
}: {
  snapshot?: QuotaSnapshot;
  now?: number;
  limitedSessionCount?: number;
  onOpenQuota?: (providerId?: string) => void;
}) {
  const { tr } = useI18n();
  const now = useRunwayClock(snapshot, fixedNow);
  const runway = buildQuotaRunway(snapshot, now);
  const hasLimited = typeof limitedSessionCount === "number" && limitedSessionCount > 0;

  if (!runway.items.length && !hasLimited) return null;

  const visibleItems = runway.items.slice(0, 2);
  const primaryProviderId = visibleItems[0]?.providerId;

  return (
    <section
      aria-label={tr("insights.runway.title")}
      className="grid gap-3 rounded-2xl border border-border bg-card px-5 py-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Gauge size={15} className="text-primary-text" aria-hidden="true" />
            {tr("insights.runway.title")}
          </span>
          {hasLimited && (
            <Badge
              variant="outline"
              className="gap-1 border-border bg-status-waiting-soft text-status-waiting-text"
            >
              <PauseCircle size={12} aria-hidden="true" />
              {tr("insights.runway.limitedSessions", { count: limitedSessionCount })}
            </Badge>
          )}
        </div>
        {onOpenQuota && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 rounded-lg px-2.5 text-xs"
            onClick={() => onOpenQuota(primaryProviderId)}
          >
            {tr("insights.runway.openQuota")}
            <ArrowUpRight size={13} aria-hidden="true" />
          </Button>
        )}
      </div>
      {visibleItems.length > 0 && (
        <div className={cn("grid gap-3", visibleItems.length > 1 && "lg:grid-cols-2")}>
          {visibleItems.map((item) => (
            <RunwayItemCard
              key={`${item.providerId}:${item.windowKind}:${item.windowLabel}`}
              item={item}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function RunwayItemCard({ item }: { item: QuotaRunwayItem }) {
  const { tr } = useI18n();
  const usedRounded = Math.round(item.usedPercent);
  const elapsedRounded =
    item.timeElapsedPercent === null ? null : Math.round(item.timeElapsedPercent);
  const windowName = item.windowLabel || tr(`quota.window.${item.windowKind}`);
  const resetText = item.stale
    ? tr("quota.staleReset")
    : item.msUntilReset === null
      ? tr("quota.noReset")
      : item.msUntilReset <= 0
        ? tr("quota.resetElapsed")
        : tr("quota.resets", { time: relativeReset(item.msUntilReset, tr) });

  let statusText: string;
  switch (item.status) {
    case "reset-elapsed":
      statusText = tr("insights.runway.resetElapsedPending");
      break;
    case "stale":
      statusText = tr("insights.runway.stale", { reset: resetText });
      break;
    case "exhausted":
      statusText = tr("insights.runway.exhausted", { reset: resetText });
      break;
    case "projected-hit-pending":
      statusText = tr("insights.runway.projectedHitPending", { reset: resetText });
      break;
    case "projected-hit":
      statusText = tr("insights.runway.projectedHit", {
        eta: relativeReset(item.msUntilExhaustion ?? 0, tr),
        reset: resetText,
      });
      break;
    case "above-pace-unalerted":
      statusText = tr("insights.runway.abovePaceUnalerted", {
        eta: relativeReset(item.msUntilExhaustion ?? 0, tr),
        reset: resetText,
      });
      break;
    case "insufficient-data":
      statusText = tr("insights.runway.insufficientData", { reset: resetText });
      break;
    case "on-track":
      statusText = tr("insights.runway.onTrack", { reset: resetText });
      break;
  }

  const mutedReading = item.stale || item.resetElapsed;
  const barTone = mutedReading
    ? "bg-muted-foreground/45"
    : item.severity === "danger"
      ? "bg-status-failed"
      : item.severity === "warning"
        ? "bg-status-waiting"
        : "bg-primary";

  const valueTone = mutedReading
    ? "text-muted-foreground"
    : item.severity === "danger"
      ? "text-destructive-text"
      : item.severity === "warning"
        ? "text-status-waiting-text"
        : "text-foreground";

  const emphasizeStatus =
    item.status === "exhausted" ||
    item.status === "projected-hit" ||
    item.status === "projected-hit-pending";

  return (
    <article className="grid gap-2 rounded-xl border border-border bg-background px-3.5 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <strong className="text-sm font-semibold text-foreground">
            {item.providerName} · {windowName}
          </strong>
          {item.accountLabel && (
            <span className="ml-2 text-xs text-muted-foreground">{item.accountLabel}</span>
          )}
        </div>
        <span className={cn("text-xs font-semibold tabular-nums", valueTone)}>
          {mutedReading
            ? tr("insights.runway.priorReadingPercent", { value: usedRounded })
            : tr("insights.runway.usedPercent", { value: usedRounded })}
        </span>
      </div>
      <div
        className="relative h-2 w-full overflow-visible rounded-full bg-muted"
        role="progressbar"
        aria-label={`${item.providerName} ${windowName}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={usedRounded}
        aria-valuetext={
          elapsedRounded === null
            ? tr("insights.runway.usedPercent", { value: usedRounded })
            : tr("insights.runway.timeVsQuota", {
                elapsed: elapsedRounded,
                used: usedRounded,
              })
        }
      >
        <div
          className={cn("h-full rounded-full", barTone)}
          style={{ width: `${Math.max(0, Math.min(100, item.usedPercent))}%` }}
        />
        {elapsedRounded !== null && (
          <span
            data-runway-time-marker="true"
            aria-hidden="true"
            title={tr("insights.runway.timeElapsed", { value: elapsedRounded })}
            className="pointer-events-none absolute -top-0.5 bottom-[-2px] w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={{ left: `${Math.max(0, Math.min(100, item.timeElapsedPercent!))}%` }}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
        <span className="text-muted-foreground tabular-nums">
          {elapsedRounded !== null
            ? tr("insights.runway.timeVsQuota", {
                elapsed: elapsedRounded,
                used: usedRounded,
              })
            : tr("quota.remaining", { value: Math.round(item.remainingPercent) })}
        </span>
        <span className={cn("tabular-nums", emphasizeStatus ? valueTone : "text-muted-foreground")}>
          {statusText}
        </span>
      </div>
    </article>
  );
}
