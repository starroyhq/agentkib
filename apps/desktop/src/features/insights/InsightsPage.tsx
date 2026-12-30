import { useI18n } from "@/core/useI18n";
import { Button } from "@agentkib/ui/button";
import { Badge } from "@agentkib/ui/badge";
import { InsightsSkeleton } from "./InsightsSkeleton";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useEffect, useMemo, useState } from "react";
import { DelayedSpinner, useDelayedBusy } from "@agentkib/session-ui";
import { CircleAlert } from "lucide-react";
import type {
  AgentKind,
  AgentUsageBreakdown,
  HeatmapPoint,
  InsightsQuery,
  LocalCostProvider,
  LocalCostSnapshot,
  QuotaSnapshot,
  WorkspaceSummary,
} from "@/core/types";
import {
  agentHasDailyTokenBreakdown,
  agentHasNativeTokenMetrics,
  agentSupportsInsights,
  filterVisibleInsightAgents,
} from "@/features/insights/insights";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { AGENT_LABELS as agentLabels } from "@/core/agents";
import { useInsightsRefreshJob, useInsightsView } from "./insights-query";
import {
  useInsightsBaselineHeatmap,
  useInsightsInstalledAgents,
  useInsightsLocalCosts,
  useInsightsPreviousUsage,
  useInsightsQuotaSnapshot,
} from "./insights-supplement-query";
import { InsightsFilters } from "./InsightsFilters";
import {
  ActivityHeatmap,
  AgentUsageSummary,
  BreakdownPanel,
  heatmapCellClass,
  TokenTrendCard,
} from "./InsightsComponents";
import { InsightsRunwayStrip } from "./InsightsRunwayStrip";
import { InsightsKpiRow } from "./InsightsKpiRow";
import { computeInsightsKpis } from "./insights-kpis";
import { findActiveQuotaWeekDates } from "./insights-runway";
import { AchievementWall } from "./InsightsAchievements";
import { ProviderRow } from "./InsightsProviderRow";
import {
  insightsDates,
  insightsQueryDates,
  insightsQuerySignature,
  insightsRangeLabelKey,
  dateSpan,
  localDate,
  previousPeriodDates,
  readInsightsRange,
  saveInsightsRange,
  shiftCalendarDate,
  validCustomDates,
} from "./insights-range";
import type { HeatmapMetric, InsightsSection, InsightsRange } from "./InsightsTypes";

export type { InsightsSection } from "./InsightsTypes";

const EMPTY_POINTS: HeatmapPoint[] = [];
const EMPTY_AGENTS: AgentUsageBreakdown[] = [];

export function InsightsPage({
  section,
  workspaces,
  quotaSnapshot: providedQuotaSnapshot,
  localCosts: providedLocalCosts,
  previousAgents: providedPreviousAgents,
  baselinePoints: providedBaselinePoints,
  limitedSessionCount,
  onOpenQuota,
}: {
  section: InsightsSection;
  workspaces: WorkspaceSummary[];
  quotaSnapshot?: QuotaSnapshot;
  localCosts?: Partial<Record<LocalCostProvider, LocalCostSnapshot | null>>;
  previousAgents?: AgentUsageBreakdown[];
  baselinePoints?: HeatmapPoint[];
  limitedSessionCount?: number;
  onOpenQuota?: (providerId?: string) => void;
}) {
  const { formatCompactNumber, formatNumber, localizeMessage, tr } = useI18n();
  const [agent, setAgent] = useState<"all" | AgentKind>("all");
  const [workspaceId, setWorkspaceId] = useState("all");
  const [selection, setSelection] = useState(() => readInsightsRange(localDate(new Date())));
  const range = selection.range;
  const [customDraft, setCustomDraft] = useState(selection.custom);
  const setRange = (nextRange: InsightsRange) =>
    setSelection((previous) => ({ ...previous, range: nextRange }));
  useEffect(() => saveInsightsRange(selection), [selection]);
  const [metric, setMetric] = useState<HeatmapMetric>("tokens");
  // 选中的工作区被移除后，标签会回落成"全部"；查询也必须按"全部"发，不能继续带着旧 id。
  const activeWorkspaceId = workspaces.some((value) => value.id === workspaceId)
    ? workspaceId
    : "all";
  const { day, nowMs } = useLocalClock();

  const fetchedQuotaSnapshot = useInsightsQuotaSnapshot(providedQuotaSnapshot !== undefined);
  const quotaSnapshot = providedQuotaSnapshot ?? fetchedQuotaSnapshot;
  const quotaWeekDates = useMemo(
    () => findActiveQuotaWeekDates(quotaSnapshot, day, nowMs, agent),
    [quotaSnapshot, day, nowMs, agent],
  );
  const quotaWeekDowngraded = range === "quota-week" && !quotaWeekDates;

  const query = useMemo<InsightsQuery>(() => {
    const dates = insightsQueryDates(range, day, selection.custom, quotaWeekDates);
    const tokenView = section === "overview" || section === "tokens";
    return {
      ...dates,
      agent: tokenView && agent !== "all" ? agent : undefined,
      workspace_id: tokenView && activeWorkspaceId !== "all" ? activeWorkspaceId : undefined,
    };
  }, [agent, activeWorkspaceId, range, section, day, selection.custom, quotaWeekDates]);

  const viewQuery = useInsightsView(query);
  const refreshJobQuery = useInsightsRefreshJob();
  const stale = viewQuery.isPlaceholderData === true;
  const expectedViewKey = insightsQuerySignature(query);
  const viewAligned =
    !stale && (viewQuery.resultKey === undefined || viewQuery.resultKey === expectedViewKey);
  const view = viewAligned ? viewQuery.data : undefined;
  const summary = view?.summary;
  const points = view?.heatmap ?? EMPTY_POINTS;
  const agents = view?.agents ?? EMPTY_AGENTS;
  const models = view?.models ?? [];
  const workspaceUsage = view?.workspaces ?? [];
  const achievements = view?.achievements ?? [];
  const status = view?.status;

  const scopedAgents = useMemo(
    () => (agent === "all" ? agents : agents.filter((row) => row.agent === agent)),
    [agents, agent],
  );

  const displayDates = useMemo(() => {
    if (query.from && query.to) return { from: query.from, to: query.to };
    if (points.length) {
      return { from: points[0].date, to: points[points.length - 1].date };
    }
    return insightsDates(range, day, selection.custom, quotaWeekDates);
  }, [query.from, query.to, points, range, day, selection.custom, quotaWeekDates]);

  const previousQuery = useMemo<InsightsQuery | null>(() => {
    if (section !== "overview" || !query.from || !query.to) return null;
    const prior = previousPeriodDates({ from: query.from, to: query.to });
    return {
      ...prior,
      workspace_id: query.workspace_id,
    };
  }, [section, query.from, query.to, query.workspace_id]);

  const fetchedPrevious = useInsightsPreviousUsage(
    previousQuery,
    providedPreviousAgents !== undefined || section !== "overview",
  );
  const expectedPreviousKey = insightsQuerySignature(previousQuery);
  const previousAligned =
    viewAligned &&
    !fetchedPrevious.isFetching &&
    fetchedPrevious.resultKey === expectedPreviousKey &&
    (viewQuery.generation === undefined || fetchedPrevious.generation === viewQuery.generation);
  const previousAgents = !viewAligned
    ? undefined
    : providedPreviousAgents !== undefined
      ? providedPreviousAgents
      : previousAligned
        ? fetchedPrevious.data
        : undefined;

  const coversRecent15Days = useMemo(() => {
    if (!viewAligned) return false;
    const start14 = shiftCalendarDate(day, -14);
    return (
      points.length >= 15 && points[0].date <= start14 && points[points.length - 1].date >= day
    );
  }, [viewAligned, points, day]);

  const baselineQuery = useMemo<InsightsQuery | null>(() => {
    if (section !== "overview" || coversRecent15Days) return null;
    return {
      from: shiftCalendarDate(day, -14),
      to: day,
      agent: query.agent,
      workspace_id: query.workspace_id,
    };
  }, [section, coversRecent15Days, day, query.agent, query.workspace_id]);

  const fetchedBaseline = useInsightsBaselineHeatmap(
    baselineQuery,
    providedBaselinePoints !== undefined || section !== "overview" || coversRecent15Days,
  );
  const expectedBaselineKey = insightsQuerySignature(baselineQuery);
  const baselineAligned =
    viewAligned &&
    !fetchedBaseline.isFetching &&
    fetchedBaseline.resultKey === expectedBaselineKey &&
    (viewQuery.generation === undefined || fetchedBaseline.generation === viewQuery.generation);

  const kpiBaselinePoints = !viewAligned
    ? undefined
    : providedBaselinePoints !== undefined
      ? providedBaselinePoints
      : coversRecent15Days
        ? points
        : baselineAligned
          ? fetchedBaseline.data
          : undefined;

  // Trend baseline must stay anchored to the selected range; never leak today-anchored KPI data into historical custom ranges.
  const trendBaselinePoints =
    displayDates.to === day && kpiBaselinePoints ? kpiBaselinePoints : undefined;

  const fetchedLocalCosts = useInsightsLocalCosts(
    providedLocalCosts !== undefined || section !== "overview",
  );
  const localCosts = providedLocalCosts ?? fetchedLocalCosts;

  const installedAgents = useInsightsInstalledAgents(
    section !== "overview" && section !== "tokens",
  );

  const availableAgents = useMemo(
    () =>
      filterVisibleInsightAgents({
        agents,
        providers: status?.providers,
        installations: installedAgents,
        selected: agent,
      }),
    [agents, status?.providers, installedAgents, agent],
  );

  const preparing = !summary && !viewQuery.isError;
  const showInitialSkeleton = useDelayedBusy(preparing);
  const slowPreparation = useDelayedBusy(preparing, 3000);
  const refreshing =
    refreshJobQuery.data?.state === "queued" || refreshJobQuery.data?.state === "running";
  // 刷新任务失败由路由顶部统一提示（那里也有手动刷新的错误），这里不再重复一份。
  const error =
    (viewQuery.error ? localizeMessage(viewQuery.error) : "") ||
    (refreshJobQuery.error ? localizeMessage(refreshJobQuery.error) : "");
  const metricLabels: Record<HeatmapMetric, string> = {
    tokens: tr("insights.tokens"),
    sessions: tr("common.sessions"),
  };
  const showRange = !["milestones", "sources"].includes(section);
  const max = Math.max(1, ...points.map((point) => point[metric]));
  const padding = points.length ? (new Date(`${points[0].date}T00:00:00`).getDay() + 6) % 7 : 0;
  // 年份取自请求本身：切换到"今年"时，旧的 52 周数据还作为占位显示，points[0] 可能是去年。
  const heatmapYear = Number(displayDates.from.slice(0, 4));
  const heatmapPadding =
    range === "year" ? (new Date(heatmapYear, 0, 1).getDay() + 6) % 7 : padding;
  // 全年天数（365/366）。new Date(y + 1, 0, 0).getDate() 只是 12 月的天数 31。
  const heatmapDays =
    range === "year"
      ? (Date.UTC(heatmapYear + 1, 0, 1) - Date.UTC(heatmapYear, 0, 1)) / 86_400_000
      : points.length;
  const heatmapColumns = Math.max(1, Math.ceil((heatmapPadding + heatmapDays) / 7));
  const displaySpan = dateSpan(displayDates);
  const compactHeatmap = range !== "year" && range !== "all" && displaySpan <= 100;

  const rangeBadgeLabel = !showRange
    ? tr("nav.insights")
    : range === "all"
      ? tr("insights.heatmapAllRangeBadge", {
          from: displayDates.from,
          to: displayDates.to,
        })
      : quotaWeekDowngraded
        ? tr("insights.rangeQuotaWeekDowngraded")
        : range === "custom"
          ? `${displayDates.from} — ${displayDates.to}`
          : tr(insightsRangeLabelKey(range));

  const kpiRangeLabel =
    range === "all"
      ? tr("insights.rangeAll")
      : quotaWeekDowngraded
        ? `${tr("insights.rangeQuotaWeekDowngraded")} (${displayDates.from} — ${displayDates.to})`
        : `${displayDates.from} — ${displayDates.to}`;

  const undatedAgentsInScope = useMemo(
    () =>
      scopedAgents
        .filter(
          (row) =>
            !agentHasDailyTokenBreakdown(row.agent) &&
            agentHasNativeTokenMetrics(row.agent) &&
            (row.total_tokens > 0 || row.session_count > 0),
        )
        .map((row) => agentLabels[row.agent]),
    [scopedAgents],
  );

  const dailyCoverageNote = useMemo(() => {
    const notes: string[] = [];
    if (range === "all") {
      notes.push(
        tr("insights.allTimeDailyCoverage", {
          from: displayDates.from,
          to: displayDates.to,
        }),
      );
    }
    if (undatedAgentsInScope.length > 0 && agent === "all") {
      notes.push(
        tr("insights.excludesAggregateOnly", {
          sources: undatedAgentsInScope.join(" · "),
        }),
      );
    }
    return notes.join(" · ");
  }, [range, displayDates.from, displayDates.to, undatedAgentsInScope, agent, tr]);

  const selectedNoNativeTokens =
    agent !== "all" &&
    !agentHasNativeTokenMetrics(agent) &&
    !agents.some(
      (row) => row.agent === agent && ((row.total_tokens ?? 0) > 0 || (row.cache_tokens ?? 0) > 0),
    );
  const selectedNoDailyBreakdown =
    agent !== "all" && agentHasNativeTokenMetrics(agent) && !agentHasDailyTokenBreakdown(agent);
  const chartUnavailableText = selectedNoNativeTokens
    ? `— · ${tr("insights.noTokenBreakdown")}`
    : selectedNoDailyBreakdown
      ? tr("insights.kpi.todayAggregateOnly")
      : undefined;
  const hasTokenEvidence = agents.some(
    (row) => (row.total_tokens ?? 0) > 0 || (row.cache_tokens ?? 0) > 0,
  );
  const tokenChartUnavailableText =
    metric === "tokens" && !hasTokenEvidence && agents.some((row) => row.session_count > 0)
      ? `— · ${tr("insights.noTokenBreakdown")}`
      : chartUnavailableText;

  const kpis = useMemo(
    () =>
      summary
        ? computeInsightsKpis({
            summary,
            agents,
            previousAgents,
            baselinePoints: kpiBaselinePoints,
            providers: status?.providers,
            localCosts,
            agentFilter: agent,
            today: day,
            range,
            periodEndsToday: displayDates.to === day,
            workspaceFiltered: activeWorkspaceId !== "all",
            baselineAgent: agent,
          })
        : null,
    [
      summary,
      agents,
      previousAgents,
      kpiBaselinePoints,
      status?.providers,
      localCosts,
      agent,
      day,
      range,
      displayDates.to,
      activeWorkspaceId,
    ],
  );

  if (!view) {
    // 首次加载（或切换筛选后）失败时没有旧数据可显示；不能一直停在骨架屏，要给出错误和重试入口。
    if (viewQuery.isError)
      return (
        <Card className="rounded-2xl border-border bg-card shadow-sm">
          <div
            role="alert"
            className="grid justify-items-center gap-3 px-6 py-10 text-center text-sm"
          >
            <CircleAlert size={20} className="text-destructive-icon" />
            <strong>{tr("insights.loadFailed")}</strong>
            <p className="text-muted-foreground">{localizeMessage(viewQuery.error)}</p>
            <Button
              variant="outline"
              disabled={viewQuery.isFetching}
              onClick={() => void viewQuery.refetch()}
            >
              {tr("insights.retry")}
            </Button>
          </div>
        </Card>
      );
    return showInitialSkeleton ? (
      <>
        <InsightsSkeleton section={section} />
        {slowPreparation && (
          <p className="text-xs text-muted-foreground">{tr("insights.preparingText")}</p>
        )}
      </>
    ) : null;
  }

  return (
    <div className="relative grid gap-5" aria-busy={stale || undefined}>
      <section className="grid gap-3">
        {error && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive-text"
            >
              <CircleAlert size={16} />
              {error}
            </div>
          </div>
        )}
        <InsightsFilters
          section={section}
          workspaces={workspaces}
          availableAgents={availableAgents}
          hasQuotaWeek={Boolean(quotaWeekDates)}
          metric={metric}
          onMetricChange={setMetric}
          agent={agent}
          onAgentChange={setAgent}
          workspaceId={activeWorkspaceId}
          onWorkspaceChange={setWorkspaceId}
          range={range}
          onRangeChange={setRange}
          custom={customDraft}
          onCustomChange={setCustomDraft}
          onApplyCustom={() => {
            if (validCustomDates(customDraft, day))
              setSelection({ range: "custom", custom: { ...customDraft } });
          }}
          today={day}
          trailing={
            showRange && (
              <span
                className="grid size-4 shrink-0 place-items-center text-muted-foreground"
                aria-label={stale ? tr("insights.refreshing") : undefined}
                role={stale ? "status" : undefined}
              >
                <DelayedSpinner active={stale} />
              </span>
            )
          }
        />
      </section>
      {!summary && section !== "milestones" && showInitialSkeleton && (
        <>
          <InsightsSkeleton section={section} />
          {slowPreparation && (
            <p className="text-xs text-muted-foreground">{tr("insights.preparingText")}</p>
          )}
        </>
      )}
      {summary && kpis && section === "overview" && (
        <>
          <div className="grid gap-4">
            <InsightsRunwayStrip
              snapshot={quotaSnapshot}
              limitedSessionCount={limitedSessionCount}
              onOpenQuota={onOpenQuota}
            />
            <InsightsKpiRow kpis={kpis} rangeLabel={kpiRangeLabel} />
            <div
              className={
                compactHeatmap
                  ? "grid items-stretch gap-4 lg:grid-cols-[minmax(320px,0.7fr)_minmax(0,1.3fr)]"
                  : undefined
              }
            >
              <Card className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
                <CardHeader className="flex min-h-[62px] flex-row items-center justify-between gap-3 border-b border-border px-5 py-3">
                  <div>
                    <h2 className="text-base font-semibold text-foreground">
                      {tr("insights.heatmap")}
                    </h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {dailyCoverageNote
                        ? `${metricLabels[metric]} · ${dailyCoverageNote}`
                        : metricLabels[metric]}
                    </p>
                  </div>
                  <Badge variant="outline">{rangeBadgeLabel}</Badge>
                </CardHeader>
                <CardContent className="p-0">
                  {tokenChartUnavailableText ? (
                    <div className="grid min-h-[140px] place-items-center px-5 py-8 text-sm text-muted-foreground">
                      {tokenChartUnavailableText}
                    </div>
                  ) : (
                    <>
                      <ActivityHeatmap
                        points={points}
                        metric={metric}
                        range={range}
                        year={heatmapYear}
                        from={displayDates.from}
                        to={displayDates.to}
                        padding={heatmapPadding}
                        columns={heatmapColumns}
                        days={heatmapDays}
                        max={max}
                      />
                      <div className="flex items-center justify-end gap-1 border-t border-border px-5 py-3 text-[10px] text-muted-foreground">
                        <span>{tr("insights.less")}</span>
                        {[0, 1, 2, 3, 4].map((level) => (
                          <i key={level} className={heatmapCellClass(level)} aria-hidden="true" />
                        ))}
                        <span>{tr("insights.more")}</span>
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>
              {compactHeatmap && <AgentUsageSummary agents={scopedAgents} selectedAgent={agent} />}
            </div>
            <div
              className={
                compactHeatmap
                  ? undefined
                  : "grid items-stretch gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(280px,0.6fr)]"
              }
            >
              <TokenTrendCard
                key={`${range}:${query.from ?? "all"}:${query.to ?? day}`}
                points={points}
                baselinePoints={trendBaselinePoints}
                metric={metric}
                metricLabel={metricLabels[metric]}
                today={day}
                coverageNote={dailyCoverageNote || undefined}
                unavailableText={tokenChartUnavailableText}
                granularity={
                  range === "all"
                    ? "month"
                    : displaySpan <= 31
                      ? "day"
                      : displaySpan <= 100
                        ? "week"
                        : "month"
                }
              />
              {!compactHeatmap && <AgentUsageSummary agents={scopedAgents} selectedAgent={agent} />}
            </div>
          </div>
        </>
      )}
      {summary && section === "tokens" && (
        <>
          <Card className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
            <CardHeader className="flex min-h-[58px] items-center border-b border-border px-5 py-4">
              <h2 className="m-0 text-base font-semibold">{tr("insights.agentUsage")}</h2>
            </CardHeader>
            <CardContent className="p-0">
              <div className="divide-y divide-border">
                {scopedAgents.map((value) => {
                  const lacksTokenBreakdown =
                    !agentHasNativeTokenMetrics(value.agent) && value.total_tokens === 0;
                  return (
                    <div
                      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
                      key={value.agent}
                    >
                      <AgentIcon agent={value.agent} />
                      <span className="grid min-w-0 gap-0.5">
                        <strong className="truncate text-sm">{agentLabels[value.agent]}</strong>
                        <small className="text-xs text-muted-foreground">
                          {lacksTokenBreakdown
                            ? tr("insights.noTokenBreakdown")
                            : tr("insights.sessions", {
                                count: value.session_count,
                                value: formatNumber(value.session_count),
                              })}
                        </small>
                      </span>
                      <div className="grid justify-items-end">
                        <strong className="text-sm tabular-nums">
                          {lacksTokenBreakdown || value.total_tokens <= 0
                            ? "—"
                            : formatCompactNumber(value.total_tokens)}
                        </strong>
                        <small className="text-xs text-muted-foreground">
                          {lacksTokenBreakdown
                            ? tr("insights.noTokenBreakdown")
                            : tr("insights.tokens")}
                        </small>
                      </div>
                    </div>
                  );
                })}
                {!scopedAgents.length && (
                  <p className="px-4 py-6 text-sm text-muted-foreground">
                    {agent !== "all" && !agentHasNativeTokenMetrics(agent)
                      ? `— · ${tr("insights.noTokenBreakdown")}`
                      : tr("insights.noToken")}
                  </p>
                )}
              </div>
            </CardContent>
          </Card>
          <div className="grid gap-4 lg:grid-cols-2">
            <BreakdownPanel
              title={tr("insights.modelUsage")}
              values={models.map((value) => ({
                key: value.model,
                label: value.model,
                detail: tr("insights.sessions", {
                  count: value.session_count,
                  value: formatNumber(value.session_count),
                }),
                value: value.total_tokens > 0 ? value.total_tokens : null,
              }))}
            />
            <BreakdownPanel
              title={tr("insights.workspaceUsage")}
              values={workspaceUsage.map((value) => ({
                key: value.workspace_id ?? "unlinked",
                label: value.name,
                detail: tr("insights.sessions", {
                  count: value.session_count,
                  value: formatNumber(value.session_count),
                }),
                value: value.total_tokens > 0 ? value.total_tokens : null,
              }))}
            />
          </div>
        </>
      )}
      {section === "milestones" && (
        <>
          <AchievementWall achievements={achievements} preparing={preparing || refreshing} />
          {slowPreparation && (
            <p className="text-xs text-muted-foreground">{tr("insights.preparingText")}</p>
          )}
        </>
      )}
      {section === "sources" && (
        <Card className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
          <CardHeader className="flex min-h-[58px] items-center justify-between border-b border-border px-5 py-4">
            <h2 className="m-0 text-base font-semibold">{tr("insights.providers")}</h2>
            <LastRefreshed value={status?.refreshed_at} />
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border">
              {status?.providers
                .filter((provider) => agentSupportsInsights(provider.agent))
                .map((provider) => (
                  <ProviderRow key={provider.agent} provider={provider} />
                ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function LastRefreshed({ value }: { value?: string }) {
  const { formatRelativeTime, formatDateTime, tr } = useI18n();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!value) return;
    const update = () => tick((previous) => previous + 1);
    const timer = window.setInterval(update, 30_000);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, [value]);
  return (
    <Badge variant="outline" title={value ? formatDateTime(value) : undefined}>
      {value
        ? tr("home.updated", { time: formatRelativeTime(value) })
        : tr("insights.notRefreshed")}
    </Badge>
  );
}

function useLocalClock() {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return { day: localDate(new Date(nowMs)), nowMs };
}
