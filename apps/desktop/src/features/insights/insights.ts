import type {
  AgentInstallation,
  AgentKind,
  AgentUsageBreakdown,
  HeatmapPoint,
  ProviderStatus,
  RefreshJobStatus,
} from "@/core/types";

export const insightsAgentKinds: AgentKind[] = [
  "codex",
  "claude-code",
  "antigravity",
  "cursor",
  "open-claw",
  "hermes",
  "deepseek-harness",
  "devin",
];

/** Agents that do not emit native per-turn token counts; never display a fabricated 0. */
export const agentsWithoutNativeTokenMetrics: ReadonlySet<AgentKind> = new Set<AgentKind>([
  "antigravity",
  "cursor",
]);

/** Agents whose collectors only emit undated aggregates (no per-day usage_daily rows). */
export const agentsWithoutDailyTokenBreakdown: ReadonlySet<AgentKind> = new Set<AgentKind>([
  "deepseek-harness",
]);

export function agentSupportsInsights(agent: AgentKind) {
  return insightsAgentKinds.includes(agent);
}

export function agentHasNativeTokenMetrics(agent: AgentKind): boolean {
  return !agentsWithoutNativeTokenMetrics.has(agent);
}

export function agentHasDailyTokenBreakdown(agent: AgentKind): boolean {
  return agentHasNativeTokenMetrics(agent) && !agentsWithoutDailyTokenBreakdown.has(agent);
}

export function filterVisibleInsightAgents({
  agents,
  providers,
  installations,
  selected,
}: {
  agents: AgentUsageBreakdown[];
  providers?: ProviderStatus[];
  installations?: AgentInstallation[];
  selected: "all" | AgentKind;
}): AgentKind[] {
  const present = new Set<AgentKind>();
  for (const row of agents) {
    if (agentSupportsInsights(row.agent)) present.add(row.agent);
  }
  for (const provider of providers ?? []) {
    if (
      agentSupportsInsights(provider.agent) &&
      (provider.available || provider.imported_events > 0)
    ) {
      present.add(provider.agent);
    }
  }
  for (const installation of installations ?? []) {
    if (installation.installed && agentSupportsInsights(installation.agent)) {
      present.add(installation.agent);
    }
  }
  if (selected !== "all" && agentSupportsInsights(selected)) {
    present.add(selected);
  }
  if (!present.size) {
    return providers !== undefined || installations !== undefined ? [] : insightsAgentKinds;
  }
  return insightsAgentKinds.filter((kind) => present.has(kind));
}

const INSIGHTS_REFRESH_MAX_AGE_MS = 15 * 60_000;

export function providerInsightsRefreshDue(provider: ProviderStatus) {
  const refreshedAt = provider.refreshed_at;
  return (
    refreshedAt === null ||
    (refreshedAt !== undefined &&
      Date.now() - Date.parse(refreshedAt) > INSIGHTS_REFRESH_MAX_AGE_MS)
  );
}

export function providerInsightsFailed(provider: ProviderStatus) {
  return Boolean(
    provider.error ||
    (provider.error_key &&
      !["errors.providerUnavailable", "insights.providerUnavailable"].includes(provider.error_key)),
  );
}

export interface HeatmapMonthMarker {
  key: string;
  label: string;
  column: number;
}

export function buildHeatmapMonthMarkers(
  points: HeatmapPoint[],
  padding: number,
  locale: string,
): HeatmapMonthMarker[] {
  const markers = new Map<string, HeatmapMonthMarker>();
  for (const [index, point] of points.entries()) {
    const date = new Date(`${point.date}T00:00:00`);
    if (Number.isNaN(date.getTime())) continue;
    const key = `${date.getFullYear()}-${date.getMonth()}`;
    if (markers.has(key)) continue;
    markers.set(key, {
      key,
      label: new Intl.DateTimeFormat(locale, { month: "short" }).format(date),
      column: Math.floor((padding + index) / 7) + 1,
    });
  }
  return [...markers.values()];
}

/**
 * 52 周几乎总会跨 13 个自然月：保留最近的 12 个（当月最重要），而不是丢掉当月。
 * 开头的残月如果离下一个标签不足 2 列，文字会重叠，也去掉。
 */
export function trimHeatmapMonthMarkers(markers: HeatmapMonthMarker[], limit = 12) {
  const readable =
    markers.length > 1 && markers[1].column - markers[0].column < 2 ? markers.slice(1) : markers;
  return readable.slice(-limit);
}

/**
 * 统计页顶部唯一的刷新错误：手动刷新失败用 mutation 的错误，自动刷新失败用任务状态里的错误，
 * 都经过 localize。手动错误在之后任何一次刷新成功时消失，不会一直挂着。
 */
export function insightsRefreshError(
  manual: { message: string; at: number } | undefined,
  job: RefreshJobStatus | undefined,
  localize: (error: unknown) => string,
) {
  const succeededAt = job?.state === "succeeded" ? Date.parse(job.finished_at ?? "") : NaN;
  if (manual && !(succeededAt > manual.at)) return manual.message;
  return job?.state === "failed" && job.error ? localize(job.error) : "";
}

export function insightsMetadataLabel(value: string, tr: (key: string) => string) {
  if (value === "__unknown_model__") return tr("insights.unknownModel");
  if (value === "__unlinked_workspace__") return tr("insights.unlinkedWorkspace");
  return value;
}
