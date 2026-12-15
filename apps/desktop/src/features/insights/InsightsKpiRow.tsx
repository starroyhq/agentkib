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
  const effectiveDetail = kpis.tokenDetailsUnavailable
    ? tr("insights.noTokenBreakdown")
    : kpis.hasCacheBreakdown && kpis.totalTokens !== null
      ? tr("insights.kpi.totalThroughput", {
          total: formatCompactNumber(kpis.totalTokens),
          range: rangeLabel,
        })
      : rangeLabel;

  const deltaRounded =
    kpis.periodDeltaPercent === null ? null : Math.round(kpis.periodDeltaPercent);
  const deltaBadge =
    deltaRounded === null
      ? undefined
      : {
          label: tr("insights.kpi.periodDelta", {
            delta: `${deltaRounded > 0 ? "+" : ""}${deltaRounded}%`,
          }),
          tone: (deltaRounded >= 50
            ? "warning"
            : deltaRounded < 0
              ? "positive"
              : "neutral") as KpiBadgeTone,
        };

  const cacheValue = kpis.cacheHitRate === null ? "—" : formatPercent(kpis.cacheHitRate, locale);
  const cacheSources = kpis.cacheCoveredAgents.map((agent) => agentLabels[agent]).join(" · ");
  const cacheDetail =
    kpis.cacheHitRate === null
      ? tr("insights.kpi.noCacheBreakdown")
      : cacheSources
        ? tr("insights.kpi.cacheDetail", {
            cached: formatCompactNumber(kpis.cachedTokens),
            sources: cacheSources,
          })
        : tr("insights.kpi.cacheCachedOnly", {
            cached: formatCompactNumber(kpis.cachedTokens),
          });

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
  const todayDetail = kpis.tokenDetailsUnavailable
    ? tr("insights.noTokenBreakdown")
    : kpis.dailyAverage14 !== null
      ? tr("insights.kpi.avg14Detail", {
          avg: formatCompactNumber(Math.round(kpis.dailyAverage14)),
        })
      : tr("insights.kpi.todayNoBaseline");

  const costValue =
    kpis.estimatedApiCost30d === null ? "—" : formatUsd(kpis.estimatedApiCost30d, locale);
  const costProviderNames = kpis.costProviders
    .map((provider) => COST_PROVIDER_LABELS[provider])
    .join(" · ");
  const costDetail =
    kpis.estimatedApiCost30d === null
      ? tr("insights.kpi.noApiCostEstimate")
      : kpis.estimatedApiCostToday !== null
        ? tr("insights.kpi.apiCostDetailWithToday", {
            today: formatUsd(kpis.estimatedApiCostToday, locale),
            providers: costProviderNames,
          })
        : tr("insights.kpi.apiCostDetail", {
            providers: costProviderNames,
          });
  const costBadge = kpis.costPartial
    ? { label: tr("quota.cost.partial"), tone: "warning" as KpiBadgeTone }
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
