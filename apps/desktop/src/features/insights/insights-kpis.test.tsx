// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type {
  AgentUsageBreakdown,
  HeatmapPoint,
  InsightsSummary,
  LocalCostSnapshot,
} from "@/core/types";
import { computeInsightsKpis } from "./insights-kpis";
import { InsightsKpiRow } from "./InsightsKpiRow";

const baseSummary: InsightsSummary = {
  total_tokens: 1_921_650_000,
  input_tokens: 1_911_490_000,
  output_tokens: 13_858_000,
  cache_tokens: 2_000_500_000,
  reasoning_tokens: 8_000_000,
  session_count: 140,
  my_commits: 0,
  all_commits: 0,
  attributed_commits: 0,
  active_days: 22,
  current_streak: 9,
  longest_streak: 14,
  quality: "exact",
};

const mixedAgents: AgentUsageBreakdown[] = [
  // OpenAI/Codex semantics: cache_tokens <= input_tokens, total_tokens includes cached input.
  {
    agent: "codex",
    total_tokens: 1_920_000_000,
    input_tokens: 1_910_000_000,
    output_tokens: 13_700_000,
    cache_tokens: 1_810_000_000,
    reasoning_tokens: 8_000_000,
    session_count: 100,
    quality: "exact",
  },
  // Anthropic/Devin semantics: cache_tokens > input_tokens, total_tokens is non-cached input + output.
  {
    agent: "devin",
    total_tokens: 1_650_000,
    input_tokens: 1_490_000,
    output_tokens: 158_000,
    cache_tokens: 190_500_000,
    reasoning_tokens: 0,
    session_count: 40,
    quality: "exact",
  },
];

function dailyPoints(today: string, priorValue: number, todayValue: number): HeatmapPoint[] {
  const start = Date.parse(`${today}T12:00:00Z`) - 14 * 86_400_000;
  return Array.from({ length: 15 }, (_, index) => {
    const date = new Date(start + index * 86_400_000).toISOString().slice(0, 10);
    return {
      date,
      tokens: index === 14 ? todayValue : priorValue,
      my_commits: 0,
      all_commits: 0,
      attributed_commits: 0,
      sessions: 1,
      quality: "exact",
    };
  });
}

function costSnapshot(
  provider: "codex" | "claude",
  last30: number,
  todayUsd: number,
): LocalCostSnapshot {
  return {
    schema_version: 1,
    provider,
    scope_key: `${provider}:default`,
    data_version: "1",
    source: "native-local",
    currency: "USD",
    timezone: "UTC",
    period_days: 30,
    range_start: "2026-11-17",
    range_end: "2026-12-16",
    updated_at: "2026-12-16T12:00:00Z",
    fetched_at: "2026-12-16T12:00:00Z",
    today: { date: "2026-12-16", cost_usd: todayUsd, tokens: 1000, partial: false, models: [] },
    last_30_days: { cost_usd: last30, tokens: 30000, partial: false },
    daily: [],
    models: [],
    history_complete: true,
    unpriced_models: [],
  };
}

describe("insights KPI math", () => {
  it("computes per-agent effective tokens, cache hit rate, period delta, today burn ratio, and 30d API estimate", () => {
    const kpis = computeInsightsKpis({
      summary: baseSummary,
      agents: mixedAgents,
      previousAgents: [
        {
          ...mixedAgents[0],
          total_tokens: 960_000_000,
          input_tokens: 955_000_000,
          cache_tokens: 905_000_000,
        },
      ],
      baselinePoints: dailyPoints("2026-12-16", 10_000, 26_000),
      localCosts: {
        codex: costSnapshot("codex", 120.5, 4.25),
        claude: costSnapshot("claude", 63.7, 1.75),
      },
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });

    // Codex effective: 1920M - 1810M = 110M; Devin effective: 1.65M -> 111.65M total effective.
    expect(kpis.effectiveTokens).toBe(111_650_000);
    expect(kpis.totalTokens).toBe(1_921_650_000);
    expect(kpis.hasCacheBreakdown).toBe(true);
    // Previous effective: 960M - 905M = 55M -> +103% delta.
    expect(kpis.periodDeltaPercent).toBeCloseTo(((111_650_000 - 55_000_000) / 55_000_000) * 100, 1);
    // Cache hit rate across Codex (1810/1910) + Devin (190.5/(1.49+190.5)) -> 2000.5 / 2101.99 = ~95.2%.
    expect(kpis.cacheHitRate).toBeCloseTo((2_000_500_000 / 2_101_990_000) * 100, 1);
    expect(kpis.cacheCoveredAgents).toEqual(["codex", "devin"]);
    // Today burn: 26,000 vs 14d avg 10,000 -> 2.6x abnormal.
    expect(kpis.todayTokens).toBe(26_000);
    expect(kpis.dailyAverage14).toBe(10_000);
    expect(kpis.todayBurnRatio).toBeCloseTo(2.6, 2);
    expect(kpis.todayBurnElevated).toBe(true);
    // Combined 30d USD estimate: 120.5 + 63.7 = 184.2, today = 6.0.
    expect(kpis.estimatedApiCost30d).toBeCloseTo(184.2, 2);
    expect(kpis.estimatedApiCostToday).toBeCloseTo(6.0, 2);
    expect(kpis.costProviders).toEqual(["codex", "claude"]);
  });

  it("returns null metrics (never 0) when filtering by Antigravity without native token breakdown", () => {
    const kpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_tokens: 0,
        reasoning_tokens: 0,
        session_count: 4,
      },
      agents: [],
      baselinePoints: [],
      localCosts: { codex: costSnapshot("codex", 100, 5) },
      agentFilter: "antigravity",
      today: "2026-12-16",
      range: "30d",
    });

    expect(kpis.tokenDetailsUnavailable).toBe(true);
    expect(kpis.effectiveTokens).toBeNull();
    expect(kpis.cacheHitRate).toBeNull();
    expect(kpis.todayTokens).toBeNull();
    expect(kpis.estimatedApiCost30d).toBeNull();
  });

  it("does not leak Codex/Claude USD cost when filtered to Devin", () => {
    const kpis = computeInsightsKpis({
      summary: { ...baseSummary, total_tokens: 1_650_000 },
      agents: [mixedAgents[1]],
      baselinePoints: [],
      localCosts: { codex: costSnapshot("codex", 100, 5), claude: costSnapshot("claude", 50, 2) },
      agentFilter: "devin",
      today: "2026-12-16",
      range: "30d",
    });

    expect(kpis.estimatedApiCost30d).toBeNull();
    expect(kpis.costProviders).toEqual([]);
  });

  it("does not deduct cache from Devin or Hermes totals when cache_tokens <= input_tokens", () => {
    const lightCacheDevin: AgentUsageBreakdown = {
      agent: "devin",
      total_tokens: 1_650_000,
      input_tokens: 1_490_000,
      output_tokens: 160_000,
      cache_tokens: 190_000,
      reasoning_tokens: 0,
      session_count: 12,
      quality: "exact",
    };
    const devinKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: lightCacheDevin.total_tokens,
        input_tokens: lightCacheDevin.input_tokens,
        output_tokens: lightCacheDevin.output_tokens,
        cache_tokens: lightCacheDevin.cache_tokens,
      },
      agents: [lightCacheDevin],
      baselinePoints: [],
      agentFilter: "devin",
      today: "2026-12-16",
      range: "30d",
    });

    expect(devinKpis.effectiveTokens).toBe(1_650_000);
    expect(devinKpis.cacheHitRate).toBeCloseTo((190_000 / (1_490_000 + 190_000)) * 100, 2);

    const hermesRow: AgentUsageBreakdown = {
      agent: "hermes",
      total_tokens: 1_000_000,
      input_tokens: 900_000,
      output_tokens: 100_000,
      cache_tokens: 200_000,
      reasoning_tokens: 0,
      session_count: 5,
      quality: "exact",
    };
    const hermesKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: hermesRow.total_tokens,
        input_tokens: hermesRow.input_tokens,
        output_tokens: hermesRow.output_tokens,
        cache_tokens: hermesRow.cache_tokens,
      },
      agents: [hermesRow],
      baselinePoints: [],
      agentFilter: "hermes",
      today: "2026-12-16",
      range: "30d",
    });

    expect(hermesKpis.effectiveTokens).toBe(1_000_000);
    expect(hermesKpis.cacheHitRate).toBeCloseTo((200_000 / 1_100_000) * 100, 2);
  });

  it("deducts cache from DeepSeek Harness totals where total = uncached input + output + cache", () => {
    const deepSeekRow: AgentUsageBreakdown = {
      agent: "deepseek-harness",
      total_tokens: 1_000_000,
      input_tokens: 200_000,
      output_tokens: 50_000,
      cache_tokens: 750_000,
      reasoning_tokens: 0,
      session_count: 3,
      quality: "incomplete",
    };
    const kpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: deepSeekRow.total_tokens,
        input_tokens: deepSeekRow.input_tokens,
        output_tokens: deepSeekRow.output_tokens,
        cache_tokens: deepSeekRow.cache_tokens,
      },
      agents: [deepSeekRow],
      baselinePoints: [],
      agentFilter: "deepseek-harness",
      today: "2026-12-16",
      range: "all",
    });

    expect(kpis.effectiveTokens).toBe(250_000);
    expect(kpis.cacheHitRate).toBeCloseTo((750_000 / 950_000) * 100, 2);
  });
});

describe("InsightsKpiRow", () => {
  beforeEach(() => initializeI18n("zh-CN"));
  afterEach(cleanup);

  it("renders the 4 P0-3 KPI cards and never renders decorative streak on the overview row", () => {
    const kpis = computeInsightsKpis({
      summary: baseSummary,
      agents: mixedAgents,
      previousAgents: [
        {
          ...mixedAgents[0],
          total_tokens: 960_000_000,
          input_tokens: 955_000_000,
          cache_tokens: 905_000_000,
        },
      ],
      baselinePoints: dailyPoints("2026-12-16", 10_000, 26_000),
      localCosts: { codex: costSnapshot("codex", 120.5, 4.25) },
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });

    render(<InsightsKpiRow kpis={kpis} rangeLabel="2026-11-17 — 2026-12-16" />);

    expect(screen.getByText(tr("insights.kpi.effectiveTokens"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.cacheHitRate"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.todayBurn"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.estimatedApiCost"))).toBeTruthy();
    expect(screen.queryByText(tr("insights.currentStreak"))).toBeNull();
    expect(screen.getByText(/2\.6×/)).toBeTruthy();
    expect(screen.getByText(/\$120\.50|\$121/)).toBeTruthy();
  });
});
