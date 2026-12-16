import type {
  AgentKind,
  AgentUsageBreakdown,
  HeatmapPoint,
  InsightsSummary,
  LocalCostProvider,
  LocalCostSnapshot,
} from "@/core/types";
import { agentHasNativeTokenMetrics } from "./insights";
import { shiftCalendarDate } from "./insights-range";
import type { InsightsAgentFilter, InsightsRange } from "./InsightsTypes";

export interface InsightsKpiMetrics {
  tokenDetailsUnavailable: boolean;
  effectiveTokens: number | null;
  totalTokens: number | null;
  hasCacheBreakdown: boolean;
  periodDeltaPercent: number | null;
  cacheHitRate: number | null;
  cachedTokens: number;
  cacheCoveredAgents: AgentKind[];
  todayTokens: number | null;
  dailyAverage14: number | null;
  todayBurnRatio: number | null;
  todayBurnElevated: boolean;
  estimatedApiCost30d: number | null;
  estimatedApiCostToday: number | null;
  costProviders: LocalCostProvider[];
  costPartial: boolean;
  activeDays: number;
  sessionCount: number;
}

const LOCAL_COST_PROVIDER_BY_AGENT: Partial<Record<AgentKind, LocalCostProvider>> = {
  codex: "codex",
  "claude-code": "claude",
};

/**
 * Explicit token-accounting semantics matching backend usage collectors:
 * - "cached-in-input": OpenAI/Codex where cached_input_tokens is a subset of input_tokens & total_tokens.
 * - "cached-in-total": DeepSeek Harness where input_tokens is uncached and total_tokens = input + output + cache.
 * - "cache-separate": Devin/Hermes/Claude Code/OpenClaw where total_tokens excludes cache read/write totals.
 */
type TokenAccountingMode = "cached-in-input" | "cached-in-total" | "cache-separate";

const TOKEN_ACCOUNTING_BY_AGENT: Partial<Record<AgentKind, TokenAccountingMode>> = {
  codex: "cached-in-input",
  "deepseek-harness": "cached-in-total",
  devin: "cache-separate",
  hermes: "cache-separate",
  "claude-code": "cache-separate",
  "open-claw": "cache-separate",
};

const ALL_COST_PROVIDERS: LocalCostProvider[] = ["codex", "claude"];
const ELEVATED_BURN_RATIO = 2;

interface TokenSplit {
  effective: number;
  total: number;
  cached: number;
  cacheDenominator: number;
  hasCache: boolean;
}

function resolveAccountingMode(
  agent: AgentKind | undefined,
  total: number,
  input: number,
  output: number,
  cache: number,
): TokenAccountingMode {
  if (agent && TOKEN_ACCOUNTING_BY_AGENT[agent]) {
    return TOKEN_ACCOUNTING_BY_AGENT[agent]!;
  }
  // When no per-agent row is present, only deduct cache if total strictly exceeds input + output.
  if (total > input + output && total >= input + output + cache) {
    return "cached-in-total";
  }
  return "cache-separate";
}

function splitUsageTokens(
  row: {
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    cache_tokens?: number;
  },
  agent?: AgentKind,
): TokenSplit {
  const total = Math.max(0, row.total_tokens ?? 0);
  const input = Math.max(0, row.input_tokens ?? 0);
  const output = Math.max(0, row.output_tokens ?? 0);
  const cache = Math.max(0, row.cache_tokens ?? 0);

  if (cache <= 0) {
    return { effective: total, total, cached: 0, cacheDenominator: 0, hasCache: false };
  }

  const mode = resolveAccountingMode(agent, total, input, output, cache);
  if (mode === "cached-in-input") {
    return {
      effective: Math.max(0, total - cache),
      total,
      cached: cache,
      cacheDenominator: Math.max(input, cache),
      hasCache: true,
    };
  }
  if (mode === "cached-in-total") {
    return {
      effective: Math.max(0, total - cache),
      total,
      cached: cache,
      cacheDenominator: input + cache,
      hasCache: true,
    };
  }

  // cache-separate: total_tokens never included cache read/write, so never deduct cache again.
  const effective = total > 0 ? total : input + output;
  return {
    effective,
    total: effective,
    cached: cache,
    cacheDenominator: input + cache,
    hasCache: true,
  };
}

function effectiveTokensFromRows(
  rows: AgentUsageBreakdown[],
  agentFilter: InsightsAgentFilter,
): number {
  const relevant = agentFilter === "all" ? rows : rows.filter((row) => row.agent === agentFilter);
  return relevant.reduce((sum, row) => sum + splitUsageTokens(row, row.agent).effective, 0);
}

export function computeInsightsKpis({
  summary,
  agents,
  previousAgents,
  baselinePoints,
  localCosts,
  agentFilter,
  today,
  range,
}: {
  summary: InsightsSummary;
  agents: AgentUsageBreakdown[];
  previousAgents?: AgentUsageBreakdown[];
  baselinePoints: HeatmapPoint[];
  localCosts?: Partial<Record<LocalCostProvider, LocalCostSnapshot | null | undefined>>;
  agentFilter: InsightsAgentFilter;
  today: string;
  range: InsightsRange;
}): InsightsKpiMetrics {
  const filteredNoNativeTokens =
    agentFilter !== "all" &&
    !agentHasNativeTokenMetrics(agentFilter) &&
    (summary.total_tokens ?? 0) === 0;

  let effectiveTokens: number | null = null;
  let totalTokens: number | null = null;
  let hasCacheBreakdown = false;
  let cachedTokens = 0;
  let cacheDenominator = 0;
  const cacheCoveredAgents: AgentKind[] = [];

  if (!filteredNoNativeTokens) {
    const scopedAgents =
      agentFilter === "all" ? agents : agents.filter((row) => row.agent === agentFilter);
    if (scopedAgents.length > 0) {
      let effectiveSum = 0;
      let totalSum = 0;
      for (const row of scopedAgents) {
        const split = splitUsageTokens(row, row.agent);
        effectiveSum += split.effective;
        totalSum += split.total;
        if (split.hasCache) {
          hasCacheBreakdown = true;
          cachedTokens += split.cached;
          cacheDenominator += split.cacheDenominator;
          cacheCoveredAgents.push(row.agent);
        }
      }
      effectiveTokens = effectiveSum;
      totalTokens = Math.max(totalSum, summary.total_tokens ?? 0);
    } else {
      const split = splitUsageTokens(summary, agentFilter === "all" ? undefined : agentFilter);
      effectiveTokens = split.effective;
      totalTokens = split.total;
      hasCacheBreakdown = split.hasCache;
      cachedTokens = split.cached;
      cacheDenominator = split.cacheDenominator;
      if (split.hasCache && agentFilter !== "all") {
        cacheCoveredAgents.push(agentFilter);
      }
    }
  }

  let periodDeltaPercent: number | null = null;
  if (
    !filteredNoNativeTokens &&
    range !== "all" &&
    effectiveTokens !== null &&
    previousAgents !== undefined
  ) {
    const previousEffective = effectiveTokensFromRows(previousAgents, agentFilter);
    if (previousEffective > 0) {
      periodDeltaPercent = ((effectiveTokens - previousEffective) / previousEffective) * 100;
    }
  }

  const cacheHitRate =
    !filteredNoNativeTokens && hasCacheBreakdown && cacheDenominator > 0
      ? Math.min(100, (cachedTokens / cacheDenominator) * 100)
      : null;

  let todayTokens: number | null = null;
  let dailyAverage14: number | null = null;
  let todayBurnRatio: number | null = null;
  let todayBurnElevated = false;

  if (!filteredNoNativeTokens) {
    const byDate = new Map<string, number>();
    for (const point of baselinePoints) {
      if (Number.isFinite(point.tokens) && point.tokens >= 0) {
        byDate.set(point.date, point.tokens);
      }
    }
    if (byDate.has(today)) {
      todayTokens = byDate.get(today)!;
    }

    const windowStart = shiftCalendarDate(today, -14);
    const yesterday = shiftCalendarDate(today, -1);
    const priorValues: number[] = [];
    for (const [date, value] of byDate.entries()) {
      if (date >= windowStart && date <= yesterday) {
        priorValues.push(value);
      }
    }
    if (priorValues.length > 0) {
      const mean = priorValues.reduce((sum, value) => sum + value, 0) / priorValues.length;
      dailyAverage14 = mean;
      if (todayTokens !== null && mean > 0) {
        todayBurnRatio = todayTokens / mean;
        todayBurnElevated = todayBurnRatio >= ELEVATED_BURN_RATIO;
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
  let costPartial = false;

  if (!filteredNoNativeTokens && localCosts && targetCostProviders.length > 0) {
    let sum30d = 0;
    let sumToday = 0;
    let hasToday = false;
    for (const provider of targetCostProviders) {
      const snapshot = localCosts[provider];
      if (!snapshot || snapshot.last_30_days.cost_usd === null) continue;
      sum30d += snapshot.last_30_days.cost_usd;
      costProviders.push(provider);
      if (snapshot.last_30_days.partial || !snapshot.history_complete) costPartial = true;
      if (snapshot.today.date === today && snapshot.today.cost_usd !== null) {
        sumToday += snapshot.today.cost_usd;
        hasToday = true;
      }
    }
    if (costProviders.length > 0) {
      estimatedApiCost30d = sum30d;
      estimatedApiCostToday = hasToday ? sumToday : null;
    }
  }

  return {
    tokenDetailsUnavailable: filteredNoNativeTokens,
    effectiveTokens,
    totalTokens,
    hasCacheBreakdown,
    periodDeltaPercent,
    cacheHitRate,
    cachedTokens,
    cacheCoveredAgents,
    todayTokens,
    dailyAverage14,
    todayBurnRatio,
    todayBurnElevated,
    estimatedApiCost30d,
    estimatedApiCostToday,
    costProviders,
    costPartial,
    activeDays: summary.active_days ?? 0,
    sessionCount: summary.session_count ?? 0,
  };
}
