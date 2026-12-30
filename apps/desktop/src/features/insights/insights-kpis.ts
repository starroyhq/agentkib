import type {
  AgentKind,
  AgentUsageBreakdown,
  HeatmapPoint,
  InsightsSummary,
  LocalCostModel,
  LocalCostProvider,
  LocalCostSnapshot,
  ProviderStatus,
} from "@/core/types";
import { agentHasDailyTokenBreakdown, agentHasNativeTokenMetrics } from "./insights";
import { shiftCalendarDate } from "./insights-range";
import type { InsightsAgentFilter, InsightsRange } from "./InsightsTypes";

export type MetricCoverageMode = "full" | "partial" | "unprovable" | "empty" | "unavailable";
export type TodayBurnState =
  | "recorded"
  | "insufficient-baseline"
  | "unknown"
  | "mixed-accounting"
  | "no-daily-breakdown"
  | "unavailable"
  | "loading";

export interface InsightsKpiMetrics {
  tokenDetailsUnavailable: boolean;
  effectiveTokens: number | null;
  effectiveCoverage: MetricCoverageMode;
  effectiveCoveredAgents: AgentKind[];
  effectiveExcludedAgents: AgentKind[];
  verifiedEffectiveSubsetTokens: number | null;
  totalTokens: number | null;
  rawReportedTokens: number | null;
  hasCacheBreakdown: boolean;
  periodDeltaPercent: number | null;
  periodDeltaIncomplete: boolean;
  cacheHitRate: number | null;
  cacheCoverage: MetricCoverageMode;
  verifiedCacheSubsetRate: number | null;
  cachedTokens: number;
  cacheCoveredAgents: AgentKind[];
  cacheExcludedAgents: AgentKind[];
  hasCombinedCacheTelemetry: boolean;
  todayTokens: number | null;
  todayBurnState: TodayBurnState;
  dailyAverage14: number | null;
  baselineCoveredDays: number;
  todayBurnRatio: number | null;
  todayBurnElevated: boolean;
  estimatedApiCost30d: number | null;
  estimatedApiCostToday: number | null;
  costProviders: LocalCostProvider[];
  costTodayProviders: LocalCostProvider[];
  costRangeStart: string | null;
  costRangeEnd: string | null;
  costRangeOutdated: boolean;
  costPartial: boolean;
  costWorkspaceWideNote: boolean;
  activeDays: number;
  sessionCount: number;
}

const LOCAL_COST_PROVIDER_BY_AGENT: Partial<Record<AgentKind, LocalCostProvider>> = {
  codex: "codex",
  "claude-code": "claude",
};

/**
 * Contract-level accounting guarantees under the current RPC schema (cache_tokens = SUM(R + W)):
 * - "codex-exact-read-only": Codex detailed rows hardcode cache_write_tokens = 0, so exact rows prove R = cache_tokens and T = I + O with R inside I.
 * - "rw-combined-separate": Devin stores T = I + O and C = R + W; unified throughput is T + C, while effective & hit rate are only provable when C = 0.
 * - "rw-combined-in-total": DeepSeek Harness stores T = I + O + R + W and C = R + W; unified throughput is T, while effective & hit rate are only provable when C = 0.
 * - "unverified": Hermes, Claude Code, OpenClaw — either missing split verification or combined R + W prevents proving effective tokens or hit rate.
 */
type AgentContractKind =
  | "codex-exact-read-only"
  | "rw-combined-separate"
  | "rw-combined-in-total"
  | "unverified";

const AGENT_TOKEN_CONTRACT: Partial<Record<AgentKind, AgentContractKind>> = {
  codex: "codex-exact-read-only",
  devin: "rw-combined-separate",
  "deepseek-harness": "rw-combined-in-total",
  hermes: "unverified",
  "claude-code": "unverified",
  "open-claw": "unverified",
};

/** Distinct usage_daily.total_tokens regimes; never feed mixed regimes directly into burn rate. */
const DAILY_TOTAL_REGIME: Partial<Record<AgentKind, string>> = {
  codex: "codex-cached-in-input",
  devin: "devin-cache-separate",
  hermes: "hermes-raw",
  "claude-code": "claude-daily-model",
  "open-claw": "openclaw-passthrough",
};

const ALL_COST_PROVIDERS: LocalCostProvider[] = ["codex", "claude"];
const ELEVATED_BURN_RATIO = 2;
const MIN_BASELINE_DAYS = 7;

interface EvaluatedAgentRow {
  agent: AgentKind;
  total: number;
  cache: number;
  effective: number | null;
  unifiedThroughput: number | null;
  cacheHitProvable: boolean;
  cacheRead: number;
  cacheDenominator: number;
  hasCombinedCache: boolean;
}

function evaluateAgentRow(row: AgentUsageBreakdown): EvaluatedAgentRow {
  const total = Math.max(0, row.total_tokens ?? 0);
  const input = Math.max(0, row.input_tokens ?? 0);
  const output = Math.max(0, row.output_tokens ?? 0);
  const cache = Math.max(0, row.cache_tokens ?? 0);
  const contract = AGENT_TOKEN_CONTRACT[row.agent] ?? "unverified";

  if (contract === "codex-exact-read-only") {
    if (row.quality === "exact" && input > 0 && cache <= input && total >= cache) {
      return {
        agent: row.agent,
        total,
        cache,
        effective: Math.max(0, total - cache),
        unifiedThroughput: total,
        cacheHitProvable: true,
        cacheRead: cache,
        cacheDenominator: input,
        hasCombinedCache: false,
      };
    }
    return {
      agent: row.agent,
      total,
      cache,
      effective: null,
      unifiedThroughput: null,
      cacheHitProvable: false,
      cacheRead: 0,
      cacheDenominator: 0,
      hasCombinedCache: cache > 0,
    };
  }

  if (contract === "rw-combined-separate") {
    if (row.quality === "exact" && (total > 0 || cache > 0)) {
      const unifiedThroughput = total + cache;
      if (cache === 0 && (input > 0 || output > 0)) {
        return {
          agent: row.agent,
          total,
          cache: 0,
          effective: total,
          unifiedThroughput,
          cacheHitProvable: input > 0,
          cacheRead: 0,
          cacheDenominator: input,
          hasCombinedCache: false,
        };
      }
      return {
        agent: row.agent,
        total,
        cache,
        effective: null,
        unifiedThroughput,
        cacheHitProvable: false,
        cacheRead: 0,
        cacheDenominator: 0,
        hasCombinedCache: cache > 0,
      };
    }
    return {
      agent: row.agent,
      total,
      cache,
      effective: null,
      unifiedThroughput: null,
      cacheHitProvable: false,
      cacheRead: 0,
      cacheDenominator: 0,
      hasCombinedCache: cache > 0,
    };
  }

  if (contract === "rw-combined-in-total") {
    if (total > 0 && input + output + cache > 0) {
      if (cache === 0 && (input > 0 || output > 0)) {
        return {
          agent: row.agent,
          total,
          cache: 0,
          effective: total,
          unifiedThroughput: total,
          cacheHitProvable: input > 0,
          cacheRead: 0,
          cacheDenominator: input,
          hasCombinedCache: false,
        };
      }
      return {
        agent: row.agent,
        total,
        cache,
        effective: null,
        unifiedThroughput: total,
        cacheHitProvable: false,
        cacheRead: 0,
        cacheDenominator: 0,
        hasCombinedCache: cache > 0,
      };
    }
  }

  return {
    agent: row.agent,
    total,
    cache,
    effective: null,
    unifiedThroughput: null,
    cacheHitProvable: false,
    cacheRead: 0,
    cacheDenominator: 0,
    hasCombinedCache: cache > 0,
  };
}

interface ScopeEvaluation {
  effectiveTokens: number | null;
  effectiveCoverage: MetricCoverageMode;
  effectiveCoveredAgents: AgentKind[];
  effectiveExcludedAgents: AgentKind[];
  verifiedEffectiveSubsetTokens: number | null;
  totalTokens: number | null;
  rawReportedTokens: number | null;
  hasCacheBreakdown: boolean;
  cacheHitRate: number | null;
  cacheCoverage: MetricCoverageMode;
  verifiedCacheSubsetRate: number | null;
  cachedTokens: number;
  cacheCoveredAgents: AgentKind[];
  cacheExcludedAgents: AgentKind[];
  hasCombinedCacheTelemetry: boolean;
}

function evaluateAgentScope(
  rows: AgentUsageBreakdown[],
  agentFilter: InsightsAgentFilter,
  hasCollectedCoverage: boolean,
  summaryTotalTokens: number,
  summarySessionCount: number,
): ScopeEvaluation {
  const scoped = agentFilter === "all" ? rows : rows.filter((row) => row.agent === agentFilter);
  const activeRows = scoped
    .filter(
      (row) =>
        (agentHasNativeTokenMetrics(row.agent) || row.total_tokens > 0 || row.cache_tokens > 0) &&
        (row.total_tokens > 0 || row.cache_tokens > 0 || row.session_count > 0),
    )
    .map(evaluateAgentRow);

  const tokenBearingRows = activeRows.filter((row) => row.total > 0 || row.cache > 0);

  // 会话行只能证明有活动，不能证明总 token 为零。没有 token 证据时保持未知。
  if (activeRows.length > 0 && tokenBearingRows.length === 0) {
    return {
      effectiveTokens: null,
      effectiveCoverage: "unprovable",
      effectiveCoveredAgents: [],
      effectiveExcludedAgents: activeRows.map((row) => row.agent),
      verifiedEffectiveSubsetTokens: null,
      totalTokens: null,
      rawReportedTokens: null,
      hasCacheBreakdown: false,
      cacheHitRate: null,
      cacheCoverage: "unprovable",
      verifiedCacheSubsetRate: null,
      cachedTokens: 0,
      cacheCoveredAgents: [],
      cacheExcludedAgents: activeRows.map((row) => row.agent),
      hasCombinedCacheTelemetry: false,
    };
  }

  if (activeRows.length === 0) {
    if (summaryTotalTokens > 0) {
      return {
        effectiveTokens: null,
        effectiveCoverage: "unprovable",
        effectiveCoveredAgents: [],
        effectiveExcludedAgents: agentFilter === "all" ? [] : [agentFilter],
        verifiedEffectiveSubsetTokens: null,
        totalTokens: null,
        rawReportedTokens: summaryTotalTokens,
        hasCacheBreakdown: false,
        cacheHitRate: null,
        cacheCoverage: "unprovable",
        verifiedCacheSubsetRate: null,
        cachedTokens: 0,
        cacheCoveredAgents: [],
        cacheExcludedAgents: agentFilter === "all" ? [] : [agentFilter],
        hasCombinedCacheTelemetry: false,
      };
    }
    if (!hasCollectedCoverage && summarySessionCount === 0) {
      return {
        effectiveTokens: null,
        effectiveCoverage: "empty",
        effectiveCoveredAgents: [],
        effectiveExcludedAgents: [],
        verifiedEffectiveSubsetTokens: null,
        totalTokens: null,
        rawReportedTokens: null,
        hasCacheBreakdown: false,
        cacheHitRate: null,
        cacheCoverage: "empty",
        verifiedCacheSubsetRate: null,
        cachedTokens: 0,
        cacheCoveredAgents: [],
        cacheExcludedAgents: [],
        hasCombinedCacheTelemetry: false,
      };
    }
    return {
      effectiveTokens: null,
      effectiveCoverage: "empty",
      effectiveCoveredAgents: [],
      effectiveExcludedAgents: [],
      verifiedEffectiveSubsetTokens: null,
      totalTokens: null,
      rawReportedTokens: null,
      hasCacheBreakdown: false,
      cacheHitRate: null,
      cacheCoverage: "empty",
      verifiedCacheSubsetRate: null,
      cachedTokens: 0,
      cacheCoveredAgents: [],
      cacheExcludedAgents: [],
      hasCombinedCacheTelemetry: false,
    };
  }

  const provableEffective = tokenBearingRows.filter((row) => row.effective !== null);
  const unprovableEffective = tokenBearingRows.filter((row) => row.effective === null);

  let effectiveTokens: number | null = null;
  let effectiveCoverage: MetricCoverageMode = "empty";
  let verifiedEffectiveSubsetTokens: number | null = null;

  if (unprovableEffective.length === 0) {
    effectiveTokens = provableEffective.reduce((sum, row) => sum + (row.effective ?? 0), 0);
    effectiveCoverage = "full";
  } else {
    effectiveTokens = null;
    effectiveCoverage = provableEffective.length > 0 ? "partial" : "unprovable";
    if (provableEffective.length > 0) {
      verifiedEffectiveSubsetTokens = provableEffective.reduce(
        (sum, row) => sum + (row.effective ?? 0),
        0,
      );
    }
  }

  const allUnifiedThroughput =
    tokenBearingRows.length > 0 && tokenBearingRows.every((row) => row.unifiedThroughput !== null);
  const totalTokens = allUnifiedThroughput
    ? tokenBearingRows.reduce((sum, row) => sum + (row.unifiedThroughput ?? 0), 0)
    : null;
  const rawReportedTokens =
    totalTokens === null && tokenBearingRows.length === 1 ? tokenBearingRows[0].total : null;

  const provableCache = tokenBearingRows.filter(
    (row) => row.cacheHitProvable && row.cacheDenominator > 0,
  );
  const unprovableCache = tokenBearingRows.filter(
    (row) => !row.cacheHitProvable || row.cacheDenominator <= 0,
  );
  const cachedTokens = provableCache.reduce((sum, row) => sum + row.cacheRead, 0);
  const cacheDenominator = provableCache.reduce((sum, row) => sum + row.cacheDenominator, 0);
  const computedSubsetRate =
    cacheDenominator > 0 ? Math.min(100, (cachedTokens / cacheDenominator) * 100) : null;

  let cacheHitRate: number | null = null;
  let cacheCoverage: MetricCoverageMode = "empty";
  let verifiedCacheSubsetRate: number | null = null;

  if (tokenBearingRows.length > 0) {
    if (unprovableCache.length === 0 && computedSubsetRate !== null) {
      cacheHitRate = computedSubsetRate;
      cacheCoverage = "full";
    } else if (provableCache.length > 0 && computedSubsetRate !== null) {
      cacheHitRate = null;
      cacheCoverage = "partial";
      verifiedCacheSubsetRate = computedSubsetRate;
    } else {
      cacheHitRate = null;
      cacheCoverage = "unprovable";
    }
  }

  const hasCombinedCacheTelemetry = tokenBearingRows.some((row) => row.hasCombinedCache);

  return {
    effectiveTokens,
    effectiveCoverage,
    effectiveCoveredAgents: provableEffective.map((row) => row.agent),
    effectiveExcludedAgents: unprovableEffective.map((row) => row.agent),
    verifiedEffectiveSubsetTokens,
    totalTokens,
    rawReportedTokens,
    hasCacheBreakdown: cacheCoverage === "full" || cacheCoverage === "partial",
    cacheHitRate,
    cacheCoverage,
    verifiedCacheSubsetRate,
    cachedTokens,
    cacheCoveredAgents: provableCache.map((row) => row.agent),
    cacheExcludedAgents: unprovableCache.map((row) => row.agent),
    hasCombinedCacheTelemetry,
  };
}

function isUsableCostAmount(
  costUsd: number | null | undefined,
  tokens: number | null | undefined,
  partial: boolean,
  unpricedModels: string[],
  models: LocalCostModel[],
): costUsd is number {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return false;
  if (costUsd > 0) return true;
  const hasUnpricedEvidence =
    partial || unpricedModels.length > 0 || models.some((model) => model.cost_usd === null);
  const hasUnpricedUsage =
    (tokens ?? 0) > 0 ||
    unpricedModels.length > 0 ||
    models.some((model) => model.cost_usd === null);
  return !(hasUnpricedEvidence && hasUnpricedUsage);
}

export function computeInsightsKpis({
  summary,
  agents,
  previousAgents,
  baselinePoints,
  providers: _providers,
  localCosts,
  agentFilter,
  today,
  range,
  periodEndsToday = false,
  workspaceFiltered = false,
  baselineAgent,
}: {
  summary: InsightsSummary;
  agents: AgentUsageBreakdown[];
  previousAgents?: AgentUsageBreakdown[];
  baselinePoints?: HeatmapPoint[];
  providers?: ProviderStatus[];
  localCosts?: Partial<Record<LocalCostProvider, LocalCostSnapshot | null | undefined>>;
  agentFilter: InsightsAgentFilter;
  today: string;
  range: InsightsRange;
  periodEndsToday?: boolean;
  workspaceFiltered?: boolean;
  baselineAgent?: InsightsAgentFilter;
}): InsightsKpiMetrics {
  const scopedAgentRows =
    agentFilter === "all" ? agents : agents.filter((row) => row.agent === agentFilter);
  const scopedSummaryTotalTokens =
    agentFilter === "all"
      ? (summary.total_tokens ?? 0)
      : scopedAgentRows.reduce((sum, row) => sum + Math.max(0, row.total_tokens ?? 0), 0);
  const scopedSummarySessionCount =
    agentFilter === "all"
      ? (summary.session_count ?? 0)
      : scopedAgentRows.reduce((sum, row) => sum + Math.max(0, row.session_count ?? 0), 0);
  const filteredNoNativeTokens =
    agentFilter !== "all" &&
    !agentHasNativeTokenMetrics(agentFilter) &&
    scopedSummaryTotalTokens === 0;

  const hasPositiveBaselinePoint = (baselinePoints ?? []).some((point) => point.tokens > 0);
  const hasSummaryDailyCoverage = (summary.active_days ?? 0) > 0 || Boolean(summary.coverage_from);
  const hasDailyCoverage =
    hasPositiveBaselinePoint || ((summary.total_tokens ?? 0) > 0 && hasSummaryDailyCoverage);
  const hasCollectedCoverage =
    scopedSummaryTotalTokens > 0 ||
    scopedAgentRows.some((row) => (row.total_tokens ?? 0) > 0 || (row.cache_tokens ?? 0) > 0);

  const scopeEval: ScopeEvaluation = filteredNoNativeTokens
    ? {
        effectiveTokens: null,
        effectiveCoverage: "unavailable",
        effectiveCoveredAgents: [],
        effectiveExcludedAgents: [],
        verifiedEffectiveSubsetTokens: null,
        totalTokens: null,
        rawReportedTokens: null,
        hasCacheBreakdown: false,
        cacheHitRate: null,
        cacheCoverage: "unavailable",
        verifiedCacheSubsetRate: null,
        cachedTokens: 0,
        cacheCoveredAgents: [],
        cacheExcludedAgents: [],
        hasCombinedCacheTelemetry: false,
      }
    : evaluateAgentScope(
        agents,
        agentFilter,
        hasCollectedCoverage,
        scopedSummaryTotalTokens,
        scopedSummarySessionCount,
      );

  let periodDeltaPercent: number | null = null;
  if (
    !filteredNoNativeTokens &&
    range !== "all" &&
    scopeEval.effectiveCoverage === "full" &&
    scopeEval.effectiveTokens !== null &&
    previousAgents !== undefined
  ) {
    const previousEval = evaluateAgentScope(previousAgents, agentFilter, true, 0, 0);
    if (
      previousEval.effectiveCoverage === "full" &&
      previousEval.effectiveTokens !== null &&
      previousEval.effectiveTokens > 0
    ) {
      periodDeltaPercent =
        ((scopeEval.effectiveTokens - previousEval.effectiveTokens) /
          previousEval.effectiveTokens) *
        100;
    }
  }

  let todayTokens: number | null = null;
  let dailyAverage14: number | null = null;
  let baselineCoveredDays = 0;
  let todayBurnRatio: number | null = null;
  let todayBurnElevated = false;
  let todayBurnState: TodayBurnState = "unknown";
  const baselineScopeMismatch =
    baselineAgent !== undefined && agentFilter !== "all" && baselineAgent !== agentFilter;

  if (filteredNoNativeTokens) {
    todayBurnState = "unavailable";
  } else if (agentFilter !== "all" && !agentHasDailyTokenBreakdown(agentFilter)) {
    todayBurnState = "no-daily-breakdown";
  } else if (baselineScopeMismatch) {
    todayBurnState = "unknown";
  } else if (baselinePoints === undefined) {
    todayBurnState = "loading";
  } else {
    const dailyRegimes = new Set<string>();
    if (agentFilter !== "all") {
      const regime = DAILY_TOTAL_REGIME[agentFilter];
      if (regime) dailyRegimes.add(regime);
    } else {
      for (const row of agents) {
        if (
          agentHasDailyTokenBreakdown(row.agent) &&
          (row.total_tokens > 0 || row.cache_tokens > 0)
        ) {
          const regime = DAILY_TOTAL_REGIME[row.agent];
          if (regime) dailyRegimes.add(regime);
        }
      }
    }

    if (dailyRegimes.size > 1) {
      todayBurnState = "mixed-accounting";
    } else if (!hasDailyCoverage) {
      todayBurnState = "unknown";
    } else if (!hasPositiveBaselinePoint) {
      todayBurnState = "unknown";
    } else {
      const byDate = new Map<string, number>();
      let earliestPositivePoint: string | null = null;
      for (const point of baselinePoints) {
        if (Number.isFinite(point.tokens) && point.tokens >= 0) {
          byDate.set(point.date, point.tokens);
          if (
            point.tokens > 0 &&
            (earliestPositivePoint === null || point.date < earliestPositivePoint)
          ) {
            earliestPositivePoint = point.date;
          }
        }
      }
      if (byDate.has(today)) {
        todayTokens = byDate.get(today)!;
      }

      const coverageStarts: string[] = [];
      if (summary.coverage_from) coverageStarts.push(summary.coverage_from);
      if (earliestPositivePoint) coverageStarts.push(earliestPositivePoint);
      const observedSince = coverageStarts.length ? coverageStarts.sort()[0] : null;

      const windowStart = shiftCalendarDate(today, -14);
      const yesterday = shiftCalendarDate(today, -1);
      const priorValues: number[] = [];
      for (const [date, value] of byDate.entries()) {
        if (date >= windowStart && date <= yesterday) {
          if (observedSince === null || date >= observedSince) {
            priorValues.push(value);
          }
        }
      }
      baselineCoveredDays = priorValues.length;
      if (baselineCoveredDays > 0) {
        dailyAverage14 = priorValues.reduce((sum, value) => sum + value, 0) / baselineCoveredDays;
      }

      if (baselineCoveredDays < MIN_BASELINE_DAYS) {
        todayBurnState = "insufficient-baseline";
      } else {
        todayBurnState = "recorded";
        if (todayTokens !== null && dailyAverage14 !== null && dailyAverage14 > 0) {
          todayBurnRatio = todayTokens / dailyAverage14;
          todayBurnElevated = todayBurnRatio >= ELEVATED_BURN_RATIO;
        }
      }
    }
  }

  const targetCostProviders: LocalCostProvider[] =
    agentFilter === "all"
      ? ALL_COST_PROVIDERS
      : LOCAL_COST_PROVIDER_BY_AGENT[agentFilter]
        ? [LOCAL_COST_PROVIDER_BY_AGENT[agentFilter]!]
        : [];

  let estimatedApiCost30d: number | null = null;
  let estimatedApiCostToday: number | null = null;
  const costProviders: LocalCostProvider[] = [];
  const costTodayProviders: LocalCostProvider[] = [];
  let costRangeStart: string | null = null;
  let costRangeEnd: string | null = null;
  let costPartial = false;

  if (!filteredNoNativeTokens && localCosts && targetCostProviders.length > 0) {
    let sum30d = 0;
    let sumToday = 0;
    for (const provider of targetCostProviders) {
      const snapshot = localCosts[provider];
      if (!snapshot) continue;
      if (
        !isUsableCostAmount(
          snapshot.last_30_days.cost_usd,
          snapshot.last_30_days.tokens,
          snapshot.last_30_days.partial,
          snapshot.unpriced_models,
          snapshot.models,
        )
      ) {
        continue;
      }
      sum30d += snapshot.last_30_days.cost_usd;
      costProviders.push(provider);
      if (snapshot.last_30_days.partial || !snapshot.history_complete) costPartial = true;
      if (costRangeStart === null || snapshot.range_start < costRangeStart) {
        costRangeStart = snapshot.range_start;
      }
      if (costRangeEnd === null || snapshot.range_end > costRangeEnd) {
        costRangeEnd = snapshot.range_end;
      }
      if (
        snapshot.today.date === today &&
        isUsableCostAmount(
          snapshot.today.cost_usd,
          snapshot.today.tokens,
          snapshot.today.partial,
          snapshot.unpriced_models,
          snapshot.today.models,
        )
      ) {
        sumToday += snapshot.today.cost_usd;
        costTodayProviders.push(provider);
      }
    }
    if (costProviders.length > 0) {
      estimatedApiCost30d = sum30d;
      estimatedApiCostToday = costTodayProviders.length > 0 ? sumToday : null;
    }
  }

  return {
    tokenDetailsUnavailable: filteredNoNativeTokens,
    ...scopeEval,
    periodDeltaPercent,
    periodDeltaIncomplete: periodEndsToday && range !== "all",
    todayTokens,
    todayBurnState,
    dailyAverage14,
    baselineCoveredDays,
    todayBurnRatio,
    todayBurnElevated,
    estimatedApiCost30d,
    estimatedApiCostToday,
    costProviders,
    costTodayProviders,
    costRangeStart,
    costRangeEnd,
    costRangeOutdated: costRangeEnd !== null && costRangeEnd < today,
    costPartial,
    costWorkspaceWideNote: workspaceFiltered && estimatedApiCost30d !== null,
    activeDays: summary.active_days ?? 0,
    sessionCount: summary.session_count ?? 0,
  };
}
