import type { ComponentType } from "react";
import { DollarSign, Flame, Layers, Sparkles } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Badge } from "@agentkib/ui/badge";
import { useI18n } from "@/core/useI18n";
import { AGENT_LABELS as agentLabels } from "@/core/agents";
import type { LocalCostProvider } from "@/core/types";
import { cn } from "cn";
import type { InsightsKpiMetrics } from "./insights-kpis";

const COST_PROVIDER_LABELS: Record<LocalCostProvider, string> = {
  codex: "Codex",
  claude: "Claude Code",
};

function formatUsd(value: number, locale: string): string {
  if (value > 0 && value < 0.01) {
    return `<${new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(0.01)}`;
  }
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}

function formatPercent(value: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)}%`;
}

function formatMultiplier(value: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(value)}×`;
}

export function InsightsKpiRow({
  kpis,
  rangeLabel,
}: {
  kpis: InsightsKpiMetrics;
  rangeLabel: string;
}) {
  const { formatCompactNumber, locale, tr } = useI18n();

  const effectiveValue =
    kpis.effectiveTokens === null ? "—" : formatCompactNumber(kpis.effectiveTokens);
  const effectiveCovered = kpis.effectiveCoveredAgents
    .map((agent) => agentLabels[agent])
    .join(" · ");
  const effectiveExcluded = kpis.effectiveExcludedAgents
    .map((agent) => agentLabels[agent])
    .join(" · ");

  let effectiveDetail: string;
  if (kpis.tokenDetailsUnavailable) {
    effectiveDetail = tr("insights.noTokenBreakdown");
  } else if (kpis.effectiveCoverage === "empty") {
    effectiveDetail = tr("insights.kpi.noDataInRange", { range: rangeLabel });
  } else if (kpis.effectiveCoverage === "full") {
    effectiveDetail =
      kpis.hasCacheBreakdown && kpis.totalTokens !== null
        ? tr("insights.kpi.totalThroughput", {
            total: formatCompactNumber(kpis.totalTokens),
            range: rangeLabel,
          })
        : rangeLabel;
  } else if (
    kpis.effectiveCoverage === "partial" &&
    kpis.verifiedEffectiveSubsetTokens !== null &&
    effectiveCovered
  ) {
    effectiveDetail =
      kpis.totalTokens !== null
        ? tr("insights.kpi.partialEffectiveWithThroughput", {
            covered: effectiveCovered,
            subset: formatCompactNumber(kpis.verifiedEffectiveSubsetTokens),
            total: formatCompactNumber(kpis.totalTokens),
            excluded: effectiveExcluded,
          })
        : tr("insights.kpi.partialEffectiveMixed", {
            covered: effectiveCovered,
            subset: formatCompactNumber(kpis.verifiedEffectiveSubsetTokens),
            excluded: effectiveExcluded,
          });
  } else if (kpis.totalTokens !== null) {
    effectiveDetail = tr("insights.kpi.unsplitThroughput", {
      total: formatCompactNumber(kpis.totalTokens),
      range: rangeLabel,
    });
  } else if (kpis.rawReportedTokens !== null) {
    effectiveDetail = tr("insights.kpi.rawReportedOnly", {
      raw: formatCompactNumber(kpis.rawReportedTokens),
      range: rangeLabel,
    });
  } else {
    effectiveDetail = tr("insights.kpi.unverifiedEffective", { range: rangeLabel });
  }

  const deltaRounded =
    kpis.periodDeltaPercent === null ? null : Math.round(kpis.periodDeltaPercent);
  const deltaBadge =
    deltaRounded !== null
      ? {
          label: tr(
            kpis.periodDeltaIncomplete
              ? "insights.kpi.periodDeltaToDate"
              : "insights.kpi.periodDelta",
            {
              delta: `${deltaRounded > 0 ? "+" : ""}${deltaRounded}%`,
            },
          ),
          tone: (deltaRounded >= 50
            ? "warning"
            : deltaRounded < 0 && !kpis.periodDeltaIncomplete
              ? "positive"
              : "neutral") as KpiBadgeTone,
        }
      : kpis.effectiveCoverage === "partial"
        ? { label: tr("insights.kpi.partialCoverage"), tone: "neutral" as KpiBadgeTone }
        : undefined;

  const cacheValue = kpis.cacheHitRate === null ? "—" : formatPercent(kpis.cacheHitRate, locale);
  const cacheSources = kpis.cacheCoveredAgents.map((agent) => agentLabels[agent]).join(" · ");
  const cacheExcluded = kpis.cacheExcludedAgents.map((agent) => agentLabels[agent]).join(" · ");
  let cacheDetail: string;
  if (kpis.tokenDetailsUnavailable) {
    cacheDetail = tr("insights.noTokenBreakdown");
  } else if (kpis.cacheCoverage === "full" && kpis.cacheHitRate !== null) {
    cacheDetail = cacheSources
      ? tr("insights.kpi.cacheDetail", {
          cached: formatCompactNumber(kpis.cachedTokens),
          sources: cacheSources,
        })
      : tr("insights.kpi.cacheCachedOnly", {
          cached: formatCompactNumber(kpis.cachedTokens),
        });
  } else if (
    kpis.cacheCoverage === "partial" &&
    kpis.verifiedCacheSubsetRate !== null &&
    cacheSources
  ) {
    cacheDetail = tr("insights.kpi.cachePartialDetail", {
      sources: cacheSources,
      rate: formatPercent(kpis.verifiedCacheSubsetRate, locale),
      excluded: cacheExcluded,
    });
  } else if (kpis.hasCombinedCacheTelemetry) {
    cacheDetail = tr("insights.kpi.cacheRwUnsplit", {
      sources: cacheExcluded || tr("workspace.allAgents"),
    });
  } else {
    cacheDetail = tr("insights.kpi.noCacheBreakdown");
  }
  const cacheBadge =
    kpis.cacheCoverage === "partial"
      ? { label: tr("insights.kpi.partialCoverage"), tone: "neutral" as KpiBadgeTone }
      : undefined;

  const todayValue = kpis.todayTokens === null ? "—" : formatCompactNumber(kpis.todayTokens);
  const todayBadge =
    kpis.todayBurnRatio !== null
      ? {
          label: tr("insights.kpi.burnRatio", {
            ratio: formatMultiplier(kpis.todayBurnRatio, locale),
          }),
          tone: (kpis.todayBurnElevated ? "warning" : "neutral") as KpiBadgeTone,
        }
      : undefined;

  let todayDetail: string;
  switch (kpis.todayBurnState) {
    case "unavailable":
      todayDetail = tr("insights.noTokenBreakdown");
      break;
    case "no-daily-breakdown":
      todayDetail = tr("insights.kpi.todayAggregateOnly");
      break;
    case "mixed-accounting":
      todayDetail = tr("insights.kpi.todayMixedAccounting");
      break;
    case "loading":
      todayDetail = tr("insights.refreshing");
      break;
    case "unknown":
      todayDetail = tr("insights.kpi.todayUnknownCoverage");
      break;
    case "insufficient-baseline":
      todayDetail = tr("insights.kpi.todayInsufficientBaseline", {
        days: kpis.baselineCoveredDays,
      });
      break;
    case "recorded":
      todayDetail =
        kpis.dailyAverage14 !== null
          ? kpis.baselineCoveredDays < 14
            ? tr("insights.kpi.avg14PartialDetail", {
                days: kpis.baselineCoveredDays,
                avg: formatCompactNumber(Math.round(kpis.dailyAverage14)),
              })
            : tr("insights.kpi.avg14Detail", {
                avg: formatCompactNumber(Math.round(kpis.dailyAverage14)),
              })
          : tr("insights.kpi.todayNoBaseline");
      break;
  }

  const costValue =
    kpis.estimatedApiCost30d === null ? "—" : formatUsd(kpis.estimatedApiCost30d, locale);
  const costProviderNames = kpis.costProviders
    .map((provider) => COST_PROVIDER_LABELS[provider])
    .join(" · ");
  const costTodayProviderNames = kpis.costTodayProviders
    .map((provider) => COST_PROVIDER_LABELS[provider])
    .join(" · ");
  const costWindowRange =
    kpis.costRangeStart && kpis.costRangeEnd ? `${kpis.costRangeStart} — ${kpis.costRangeEnd}` : "";
  const costScopeSegments: string[] = [];
  if (kpis.estimatedApiCostToday !== null) {
    const todaySubset = kpis.costTodayProviders.length < kpis.costProviders.length;
    costScopeSegments.push(
      todaySubset
        ? tr("insights.kpi.apiCostTodaySubset", {
            providers: costTodayProviderNames,
            today: formatUsd(kpis.estimatedApiCostToday, locale),
          })
        : tr("insights.kpi.apiCostToday", {
            today: formatUsd(kpis.estimatedApiCostToday, locale),
          }),
    );
  }
  if (costWindowRange) costScopeSegments.push(costWindowRange);
  if (kpis.costWorkspaceWideNote) costScopeSegments.push(tr("insights.kpi.apiCostMachineWide"));
  costScopeSegments.push(tr("insights.kpi.apiCostListPrice"));
  if (costProviderNames) costScopeSegments.push(costProviderNames);

  const costDetail =
    kpis.estimatedApiCost30d === null
      ? tr("insights.kpi.noApiCostEstimate")
      : costScopeSegments.join(" · ");
  const costBadge = kpis.costPartial
    ? { label: tr("quota.cost.partial"), tone: "warning" as KpiBadgeTone }
    : kpis.costRangeOutdated
      ? { label: tr("insights.kpi.costWindowStale"), tone: "neutral" as KpiBadgeTone }
      : undefined;

  return (
    <div className="grid grid-cols-4 gap-3 max-[1120px]:grid-cols-2 max-[560px]:grid-cols-1">
      <KpiCard
        icon={Sparkles}
        tone="blue"
        label={tr("insights.kpi.effectiveTokens")}
        value={effectiveValue}
        badge={deltaBadge}
        detail={effectiveDetail}
      />
      <KpiCard
        icon={Layers}
        tone="green"
        label={tr("insights.kpi.cacheHitRate")}
        value={cacheValue}
        badge={cacheBadge}
        detail={cacheDetail}
      />
      <KpiCard
        icon={Flame}
        tone="amber"
        label={tr("insights.kpi.todayBurn")}
        value={todayValue}
        badge={todayBadge}
        detail={todayDetail}
      />
      <KpiCard
        icon={DollarSign}
        tone="violet"
        label={tr("insights.kpi.estimatedApiCost")}
        value={costValue}
        badge={costBadge}
        detail={costDetail}
      />
    </div>
  );
}

type KpiBadgeTone = "neutral" | "warning" | "positive";

function KpiCard({
  icon: Icon,
  tone,
  label,
  value,
  badge,
  detail,
}: {
  icon: ComponentType<{ size?: number; className?: string }>;
  tone: "blue" | "violet" | "green" | "amber";
  label: string;
  value: string;
  badge?: { label: string; tone: KpiBadgeTone };
  detail: string;
}) {
  const toneClasses = {
    blue: {
      icon: "bg-status-running-soft text-status-running-text",
      border: "hover:border-border-strong",
    },
    violet: {
      icon: "bg-muted text-foreground",
      border: "hover:border-border-strong",
    },
    green: {
      icon: "bg-status-completed-soft text-status-completed-text",
      border: "hover:border-border-strong",
    },
    amber: {
      icon: "bg-status-waiting-soft text-status-waiting-text",
      border: "hover:border-border-strong",
    },
  }[tone];

  const badgeToneClass: Record<KpiBadgeTone, string> = {
    neutral: "border-border bg-muted text-muted-foreground",
    warning: "border-border bg-status-waiting-soft text-status-waiting-text",
    positive: "border-border bg-status-completed-soft text-status-completed-text",
  };

  return (
    <Card
      className={cn(
        "grid min-h-[132px] grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_auto_auto] gap-x-3 gap-y-1 rounded-2xl border border-border bg-card p-4 shadow-sm transition-colors",
        toneClasses.border,
      )}
    >
      <span
        className={cn("row-span-3 grid size-9 place-items-center rounded-xl", toneClasses.icon)}
        aria-hidden="true"
      >
        <Icon size={17} />
      </span>
      <span className="truncate text-xs font-medium text-muted-foreground" title={label}>
        {label}
      </span>
      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
        <strong className="text-[24px] leading-tight tracking-[-.04em] text-foreground tabular-nums">
          {value}
        </strong>
        {badge && (
          <Badge
            variant="outline"
            className={cn(
              "h-5 px-1.5 text-[10px] font-medium tabular-nums",
              badgeToneClass[badge.tone],
            )}
          >
            {badge.label}
          </Badge>
        )}
      </div>
      <small className="truncate text-[11px] text-muted-foreground" title={detail}>
        {detail}
      </small>
    </Card>
  );
}
