import { useI18n } from "@/core/useI18n";
import { Button } from "@agentkib/ui/button";
import { Badge } from "@agentkib/ui/badge";
import { InsightsSkeleton } from "./InsightsSkeleton";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useEffect, useMemo, useState } from "react";
import { DelayedSpinner, useDelayedBusy } from "@agentkib/session-ui";
import { CalendarDays, CircleAlert, Flame, Sparkles } from "lucide-react";
import type { AgentKind, InsightsQuery, WorkspaceSummary } from "@/core/types";
import { agentSupportsInsights } from "@/features/insights/insights";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { AGENT_LABELS as agentLabels } from "@/core/agents";
import { useInsightsRefreshJob, useInsightsView } from "./insights-query";
import { InsightsFilters } from "./InsightsFilters";
import {
  AchievementMetric,
  ActivityHeatmap,
  AgentUsageSummary,
  BreakdownPanel,
  heatmapCellClass,
  TokenTrendCard,
} from "./InsightsComponents";
import { AchievementWall } from "./InsightsAchievements";
import { ProviderRow } from "./InsightsProviderRow";
import {
  insightsDates,
  dateSpan,
  localDate,
  readInsightsRange,
  saveInsightsRange,
  validCustomDates,
} from "./insights-range";
import type { HeatmapMetric, InsightsSection, InsightsRange } from "./InsightsTypes";

export type { InsightsSection } from "./InsightsTypes";

export function InsightsPage({
  section,
  workspaces,
}: {
  section: InsightsSection;
  workspaces: WorkspaceSummary[];
}) {
  const { formatCompactNumber, formatNumber, localizeMessage, tr } = useI18n();
  const [agent, setAgent] = useState<"all" | AgentKind>("all");
  const [workspaceId, setWorkspaceId] = useState("all");
  const [selection, setSelection] = useState(() => readInsightsRange(localDate(new Date())));
  const range = selection.range;
  const [customDraft, setCustomDraft] = useState(selection.custom);
  const setRange = (range: InsightsRange) => setSelection((previous) => ({ ...previous, range }));
  useEffect(() => saveInsightsRange(selection), [selection]);
  const [metric, setMetric] = useState<HeatmapMetric>("tokens");
  // 选中的工作区被移除后，标签会回落成"全部"；查询也必须按"全部"发，不能继续带着旧 id。
  const activeWorkspaceId = workspaces.some((value) => value.id === workspaceId)
    ? workspaceId
    : "all";
  const day = useLocalDay();
  const query = useMemo<InsightsQuery>(() => {
    const dates = insightsDates(range, day, selection.custom);
    const tokenView = section === "overview" || section === "tokens";
    return {
      ...dates,
      agent: tokenView && agent !== "all" ? agent : undefined,
      workspace_id: tokenView && activeWorkspaceId !== "all" ? activeWorkspaceId : undefined,
    };
  }, [agent, activeWorkspaceId, range, section, day, selection.custom]);
  const viewQuery = useInsightsView(query);
  const refreshJobQuery = useInsightsRefreshJob();
  const view = viewQuery.data;
  const summary = view?.summary;
  const points = view?.heatmap ?? [];
  const agents = view?.agents ?? [];
  const models = view?.models ?? [];
  const workspaceUsage = view?.workspaces ?? [];
  const achievements = view?.achievements ?? [];
  const status = view?.status;
  // 换了筛选条件、新数据还没到时，显示的是上一组条件的数据（keepPreviousData）。
  // 必须标出来，否则旧的总数会顶着新的筛选标签显示。
  const stale = viewQuery.isPlaceholderData === true;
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
  const heatmapYear = Number(query.from!.slice(0, 4));
  const heatmapPadding =
    range === "year" ? (new Date(heatmapYear, 0, 1).getDay() + 6) % 7 : padding;
  // 全年天数（365/366）。new Date(y + 1, 0, 0).getDate() 只是 12 月的天数 31。
  const heatmapDays =
    range === "year"
      ? (Date.UTC(heatmapYear + 1, 0, 1) - Date.UTC(heatmapYear, 0, 1)) / 86_400_000
      : points.length;
  const heatmapColumns = Math.max(1, Math.ceil((heatmapPadding + heatmapDays) / 7));
  const compactHeatmap = range !== "year" && dateSpan({ from: query.from!, to: query.to! }) <= 100;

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
      {summary && section === "overview" && (
        <>
          <div className="grid gap-4">
            <div className="grid grid-cols-3 gap-3 max-[900px]:grid-cols-2 max-[560px]:grid-cols-1">
              <AchievementMetric
                icon={Sparkles}
                tone="blue"
                label={tr("insights.periodTokens")}
                value={formatCompactNumber(summary.total_tokens)}
                detail={`${query.from} — ${query.to}`}
              />
              <AchievementMetric
                icon={CalendarDays}
                tone="green"
                label={tr("insights.activeDays")}
                value={tr("insights.days", {
                  count: summary.active_days,
                  value: formatNumber(summary.active_days),
                })}
                detail={tr("insights.recordedSessions", {
                  count: summary.session_count,
                  value: formatCompactNumber(summary.session_count),
                })}
              />
              <AchievementMetric
                icon={Flame}
                tone="amber"
                label={tr("insights.currentStreak")}
                value={tr("insights.days", {
                  count: summary.current_streak,
                  value: formatNumber(summary.current_streak),
                })}
                detail={tr("insights.streakScope", {
                  count: summary.longest_streak,
                  value: formatNumber(summary.longest_streak),
                })}
              />
            </div>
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
                    <p className="mt-0.5 text-xs text-muted-foreground">{metricLabels[metric]}</p>
                  </div>
                  <Badge variant="outline">
                    {showRange
                      ? range === "year"
                        ? tr("insights.rangeYear")
                        : range === "custom"
                          ? `${query.from} — ${query.to}`
                          : tr(`insights.range${range}`)
                      : tr("nav.insights")}
                  </Badge>
                </CardHeader>
                <CardContent className="p-0">
                  <ActivityHeatmap
                    points={points}
                    metric={metric}
                    range={range}
                    year={heatmapYear}
                    from={query.from!}
                    to={query.to!}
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
                </CardContent>
              </Card>
              {compactHeatmap && <AgentUsageSummary agents={agents} />}
            </div>
            <div
              className={
                compactHeatmap
                  ? undefined
                  : "grid items-stretch gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(280px,0.6fr)]"
              }
            >
              <TokenTrendCard
                key={`${query.from}:${query.to}`}
                points={points}
                metric={metric}
                metricLabel={metricLabels[metric]}
                granularity={
                  dateSpan({ from: query.from!, to: query.to! }) <= 31
                    ? "day"
                    : dateSpan({ from: query.from!, to: query.to! }) <= 100
                      ? "week"
                      : "month"
                }
              />
              {!compactHeatmap && <AgentUsageSummary agents={agents} />}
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
                {agents.map((value) => (
                  <div
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
                    key={value.agent}
                  >
                    <AgentIcon agent={value.agent} />
                    <span className="grid min-w-0 gap-0.5">
                      <strong className="truncate text-sm">{agentLabels[value.agent]}</strong>
                      <small className="text-xs text-muted-foreground">
                        {tr("insights.sessions", {
                          count: value.session_count,
                          value: formatNumber(value.session_count),
                        })}
                      </small>
                    </span>
                    <div className="grid justify-items-end">
                      <strong className="text-sm tabular-nums">
                        {formatCompactNumber(value.total_tokens)}
                      </strong>
                      <small className="text-xs text-muted-foreground">
                        {tr("insights.tokens")}
                      </small>
                    </div>
                  </div>
                ))}
                {!agents.length && (
                  <p className="px-4 py-6 text-sm text-muted-foreground">
                    {tr("insights.noToken")}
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
                value: value.total_tokens,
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
                value: value.total_tokens,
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

function useLocalDay() {
  const [day, setDay] = useState(() => localDate(new Date()));
  useEffect(() => {
    const timer = window.setInterval(() => setDay(localDate(new Date())), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return day;
}
