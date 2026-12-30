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
  it("computes provable effective tokens, cache hit rate, period delta, today burn ratio, and 30d API estimate for exact Codex", () => {
    const codexOnlySummary: InsightsSummary = {
      ...baseSummary,
      total_tokens: 1_920_000_000,
      input_tokens: 1_910_000_000,
      output_tokens: 13_700_000,
      cache_tokens: 1_810_000_000,
    };
    const kpis = computeInsightsKpis({
      summary: codexOnlySummary,
      agents: [mixedAgents[0]],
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
      baselineAgent: "codex",
      baselineAgent: "codex",
    });

    // Codex exact: effective = 1920M - 1810M = 110M, total = 1920M.
    expect(kpis.effectiveTokens).toBe(110_000_000);
    expect(kpis.totalTokens).toBe(1_920_000_000);
    expect(kpis.hasCacheBreakdown).toBe(true);
    // Previous effective: 960M - 905M = 55M -> +100% delta.
    expect(kpis.periodDeltaPercent).toBeCloseTo(100, 1);
    // Exact Codex cache hit rate: 1810 / 1910 = ~94.76%.
    expect(kpis.cacheHitRate).toBeCloseTo((1_810_000_000 / 1_910_000_000) * 100, 1);
    expect(kpis.cacheCoveredAgents).toEqual(["codex"]);
    // Today burn: 26,000 vs 14d avg 10,000 -> 2.6x abnormal.
    expect(kpis.todayTokens).toBe(26_000);
    expect(kpis.dailyAverage14).toBe(10_000);
    expect(kpis.todayBurnRatio).toBeCloseTo(2.6, 2);
    expect(kpis.todayBurnElevated).toBe(true);
    // Combined 30d USD estimate: 120.5 + 63.7 = 184.2, today = 6.0.
    expect(kpis.estimatedApiCost30d).toBeCloseTo(184.2, 2);
    expect(kpis.estimatedApiCostToday).toBeCloseTo(6.0, 2);
    expect(kpis.costProviders).toEqual(["codex", "claude"]);

    // Mixed Codex + Devin (R+W combined): headline effective/cache must be null (partial coverage), unified throughput = 1920M + (1.65M + 190.5M).
    const mixedKpis = computeInsightsKpis({
      summary: baseSummary,
      agents: mixedAgents,
      baselinePoints: dailyPoints("2026-12-16", 10_000, 26_000),
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });
    expect(mixedKpis.effectiveTokens).toBeNull();
    expect(mixedKpis.effectiveCoverage).toBe("partial");
    expect(mixedKpis.verifiedEffectiveSubsetTokens).toBe(110_000_000);
    expect(mixedKpis.totalTokens).toBe(2_112_150_000);
    expect(mixedKpis.cacheHitRate).toBeNull();
    expect(mixedKpis.cacheCoverage).toBe("partial");
    expect(mixedKpis.verifiedCacheSubsetRate).toBeCloseTo((1_810_000_000 / 1_910_000_000) * 100, 1);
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

  it("keeps session-only activity unknown instead of presenting zero tokens as full coverage", () => {
    const kpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_tokens: 0,
        session_count: 3,
        active_days: 1,
      },
      agents: [
        {
          agent: "claude-code",
          total_tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_tokens: 0,
          reasoning_tokens: 0,
          session_count: 3,
          quality: "exact",
        },
      ],
      baselinePoints: dailyPoints("2026-12-16", 0, 0),
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });

    expect(kpis.effectiveTokens).toBeNull();
    expect(kpis.effectiveCoverage).toBe("unprovable");
    expect(kpis.totalTokens).toBeNull();
    expect(kpis.todayBurnState).toBe("unknown");
    expect(kpis.todayTokens).toBeNull();
  });

  it("does not use all-agent summary totals for an empty selected agent scope", () => {
    const kpis = computeInsightsKpis({
      summary: { ...baseSummary, total_tokens: 500_000, session_count: 2 },
      agents: [
        {
          agent: "codex",
          total_tokens: 500_000,
          input_tokens: 500_000,
          output_tokens: 0,
          cache_tokens: 0,
          reasoning_tokens: 0,
          session_count: 2,
          quality: "exact",
        },
      ],
      baselinePoints: [],
      agentFilter: "claude-code",
      today: "2026-12-16",
      range: "30d",
      baselineAgent: "codex",
      baselineAgent: "codex",
    });

    expect(kpis.effectiveTokens).toBeNull();
    expect(kpis.effectiveCoverage).toBe("empty");
    expect(kpis.totalTokens).toBeNull();
  });

  it("does not record a burn baseline from points belonging to another agent scope", () => {
    const kpis = computeInsightsKpis({
      summary: { ...baseSummary, total_tokens: 0, session_count: 2 },
      agents: [
        {
          agent: "claude-code",
          total_tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_tokens: 0,
          reasoning_tokens: 0,
          session_count: 2,
          quality: "exact",
        },
      ],
      baselinePoints: dailyPoints("2026-12-16", 100, 200),
      agentFilter: "claude-code",
      today: "2026-12-16",
      range: "30d",
      baselineAgent: "codex",
    });
    expect(kpis.todayBurnState).toBe("unknown");
    expect(kpis.todayBurnRatio).toBeNull();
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

  it("proves effective tokens and 0% hit only when cache_tokens === 0 on Devin/DeepSeek, and leaves Hermes/OpenClaw/Claude unverified", () => {
    const devinZeroCache: AgentUsageBreakdown = {
      agent: "devin",
      total_tokens: 1_650_000,
      input_tokens: 1_490_000,
      output_tokens: 160_000,
      cache_tokens: 0,
      reasoning_tokens: 0,
      session_count: 12,
      quality: "exact",
    };
    const devinZero = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: devinZeroCache.total_tokens,
        input_tokens: devinZeroCache.input_tokens,
        output_tokens: devinZeroCache.output_tokens,
        cache_tokens: 0,
      },
      agents: [devinZeroCache],
      baselinePoints: [],
      agentFilter: "devin",
      today: "2026-12-16",
      range: "30d",
    });

    expect(devinZero.effectiveTokens).toBe(1_650_000);
    expect(devinZero.cacheHitRate).toBe(0);
    expect(devinZero.totalTokens).toBe(1_650_000);

    // Hermes / OpenClaw cannot confirm whether native I/T include cache even when cache_tokens === 0.
    const hermesRow: AgentUsageBreakdown = {
      agent: "hermes",
      total_tokens: 1_000_000,
      input_tokens: 900_000,
      output_tokens: 100_000,
      cache_tokens: 0,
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
        cache_tokens: 0,
      },
      agents: [hermesRow],
      baselinePoints: [],
      agentFilter: "hermes",
      today: "2026-12-16",
      range: "30d",
    });

    expect(hermesKpis.effectiveTokens).toBeNull();
    expect(hermesKpis.cacheHitRate).toBeNull();
    expect(hermesKpis.totalTokens).toBeNull();
    expect(hermesKpis.rawReportedTokens).toBe(1_000_000);

    const openClawRow: AgentUsageBreakdown = {
      agent: "open-claw",
      total_tokens: 170,
      input_tokens: 100,
      output_tokens: 10,
      cache_tokens: 60,
      reasoning_tokens: 0,
      session_count: 1,
      quality: "exact",
    };
    const openClawKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 170,
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 60,
      },
      agents: [openClawRow],
      baselinePoints: [],
      agentFilter: "open-claw",
      today: "2026-12-16",
      range: "30d",
    });
    expect(openClawKpis.effectiveTokens).toBeNull();
    expect(openClawKpis.cacheHitRate).toBeNull();
    expect(openClawKpis.totalTokens).toBeNull();
  });

  it("reports unified throughput (I + O + R + W) for Devin with cache without claiming unsplit effective or hit rate", () => {
    const devinReadCache: AgentUsageBreakdown = {
      agent: "devin",
      total_tokens: 110,
      input_tokens: 100,
      output_tokens: 10,
      cache_tokens: 90,
      reasoning_tokens: 0,
      session_count: 1,
      quality: "exact",
    };
    const kpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 110,
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 90,
      },
      agents: [devinReadCache],
      baselinePoints: [],
      agentFilter: "devin",
      today: "2026-12-16",
      range: "30d",
    });
    expect(kpis.totalTokens).toBe(200);
    expect(kpis.effectiveTokens).toBeNull();
    expect(kpis.cacheHitRate).toBeNull();
  });
  it("never treats combined cache read+write as cache hits or exact effective tokens for Devin and DeepSeek Harness (F1)", () => {
    const devinWriteOnly: AgentUsageBreakdown = {
      agent: "devin",
      total_tokens: 110,
      input_tokens: 100,
      output_tokens: 10,
      cache_tokens: 40, // R=0, W=40 combined in RPC response
      reasoning_tokens: 0,
      session_count: 1,
      quality: "exact",
    };
    const devinKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 110,
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 40,
      },
      agents: [devinWriteOnly],
      baselinePoints: [],
      agentFilter: "devin",
      today: "2026-12-16",
      range: "30d",
    });

    expect(devinKpis.effectiveTokens).toBeNull();
    expect(devinKpis.cacheHitRate).toBeNull();
    // Unified throughput I + O + R + W = 110 + 40 = 150.
    expect(devinKpis.totalTokens).toBe(150);

    const deepSeekWriteOnly: AgentUsageBreakdown = {
      agent: "deepseek-harness",
      total_tokens: 150,
      input_tokens: 100,
      output_tokens: 10,
      cache_tokens: 40, // R=0, W=40 combined in RPC response
      reasoning_tokens: 0,
      session_count: 1,
      quality: "incomplete",
    };
    const deepSeekKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 150,
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 40,
      },
      agents: [deepSeekWriteOnly],
      baselinePoints: [],
      agentFilter: "deepseek-harness",
      today: "2026-12-16",
      range: "all",
    });

    expect(deepSeekKpis.effectiveTokens).toBeNull();
    expect(deepSeekKpis.cacheHitRate).toBeNull();
    expect(deepSeekKpis.totalTokens).toBe(150);
  });

  it("distinguishes known 0% cache hit on exact Codex from unverified sources and refuses mixed heterogeneous totals (F1)", () => {
    const codexZeroCache: AgentUsageBreakdown = {
      agent: "codex",
      total_tokens: 110,
      input_tokens: 100,
      output_tokens: 10,
      cache_tokens: 0,
      reasoning_tokens: 0,
      session_count: 2,
      quality: "exact",
    };
    const zeroHit = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 110,
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 0,
      },
      agents: [codexZeroCache],
      baselinePoints: [],
      agentFilter: "codex",
      today: "2026-12-16",
      range: "30d",
    });
    expect(zeroHit.effectiveTokens).toBe(110);
    expect(zeroHit.cacheHitRate).toBe(0);

    const codexIncomplete: AgentUsageBreakdown = {
      agent: "codex",
      total_tokens: 500,
      input_tokens: 0,
      output_tokens: 0,
      cache_tokens: 0,
      reasoning_tokens: 0,
      session_count: 1,
      quality: "incomplete",
    };
    const incompleteKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 500,
        input_tokens: 0,
        output_tokens: 0,
        cache_tokens: 0,
      },
      agents: [codexIncomplete],
      baselinePoints: [],
      agentFilter: "codex",
      today: "2026-12-16",
      range: "all",
    });
    expect(incompleteKpis.effectiveTokens).toBeNull();
    expect(incompleteKpis.cacheHitRate).toBeNull();
    expect(incompleteKpis.totalTokens).toBeNull();

    const claudeRow: AgentUsageBreakdown = {
      agent: "claude-code",
      total_tokens: 200_000,
      input_tokens: 0,
      output_tokens: 0,
      cache_tokens: 0,
      reasoning_tokens: 0,
      session_count: 4,
      quality: "exact",
    };
    const mixedCodexClaude = computeInsightsKpis({
      summary: { ...baseSummary, total_tokens: 200_110 },
      agents: [codexZeroCache, claudeRow],
      baselinePoints: [],
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });
    expect(mixedCodexClaude.effectiveTokens).toBeNull();
    expect(mixedCodexClaude.cacheHitRate).toBeNull();
    expect(mixedCodexClaude.totalTokens).toBeNull();
  });

  it("distinguishes empty ledger, undated-only sources, sparse new installs, and mixed daily regimes for Today Burn (F2)", () => {
    const emptyPoints = dailyPoints("2026-12-16", 0, 0).map((p) => ({ ...p, sessions: 0 }));
    const emptyLedger = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_tokens: 0,
        reasoning_tokens: 0,
        session_count: 0,
        active_days: 0,
      },
      agents: [],
      baselinePoints: emptyPoints,
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });
    expect(emptyLedger.effectiveTokens).toBeNull();
    expect(emptyLedger.todayTokens).toBeNull();
    expect(emptyLedger.todayBurnRatio).toBeNull();

    // New install: 13 padded zeros, yesterday 100, today 150 -> must NOT report 21x abnormal burn!
    const newInstallPoints = emptyPoints.map((p, index) => ({
      ...p,
      tokens: index === 13 ? 100 : index === 14 ? 150 : 0,
      sessions: index >= 13 ? 1 : 0,
    }));
    const newInstall = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 250,
        input_tokens: 200,
        output_tokens: 50,
        cache_tokens: 0,
        active_days: 2,
        coverage_from: "2026-12-15",
        coverage_to: "2026-12-16",
      },
      agents: [
        {
          agent: "codex",
          total_tokens: 250,
          input_tokens: 200,
          output_tokens: 50,
          cache_tokens: 0,
          reasoning_tokens: 0,
          session_count: 2,
          quality: "exact",
        },
      ],
      baselinePoints: newInstallPoints,
      agentFilter: "codex",
      today: "2026-12-16",
      range: "30d",
    });
    expect(newInstall.todayTokens).toBe(150);
    expect(newInstall.todayBurnRatio).toBeNull();
    expect(newInstall.todayBurnElevated).toBe(false);

    // DeepSeek Harness only emits undated aggregates -> today burn is null (never 0).
    const deepSeekOnly = computeInsightsKpis({
      summary: { ...baseSummary, total_tokens: 500, active_days: 0 },
      agents: [
        {
          agent: "deepseek-harness",
          total_tokens: 500,
          input_tokens: 400,
          output_tokens: 100,
          cache_tokens: 0,
          reasoning_tokens: 0,
          session_count: 2,
          quality: "incomplete",
        },
      ],
      baselinePoints: emptyPoints,
      agentFilter: "deepseek-harness",
      today: "2026-12-16",
      range: "all",
    });
    expect(deepSeekOnly.todayTokens).toBeNull();

    // Mixed heterogeneous daily sources (Codex + Devin) under All must not directly compute burn ratio.
    const mixedDaily = computeInsightsKpis({
      summary: baseSummary,
      agents: mixedAgents,
      baselinePoints: dailyPoints("2026-12-16", 10_000, 26_000),
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });
    expect(mixedDaily.todayTokens).toBeNull();
    expect(mixedDaily.todayBurnRatio).toBeNull();
  });

  it("treats unpriced-only $0.00 cost as unavailable, renders sub-cent amounts as <$0.01, and separates today cost providers", () => {
    const unpricedZero: LocalCostSnapshot = {
      ...costSnapshot("codex", 0, 0),
      last_30_days: { cost_usd: 0, tokens: 100, partial: true },
      today: { date: "2026-12-16", cost_usd: 0, tokens: 100, partial: true, models: [] },
      unpriced_models: ["unknown-model"],
      models: [{ model: "unknown-model", cost_usd: null, tokens: 100, partial: true }],
    };
    const unpricedKpis = computeInsightsKpis({
      summary: baseSummary,
      agents: [mixedAgents[0]],
      baselinePoints: [],
      localCosts: { codex: unpricedZero },
      agentFilter: "codex",
      today: "2026-12-16",
      range: "30d",
    });
    expect(unpricedKpis.estimatedApiCost30d).toBeNull();
    expect(unpricedKpis.estimatedApiCostToday).toBeNull();

    const subCentCodex = costSnapshot("codex", 0.000355, 0.000355);
    const staleTodayClaude: LocalCostSnapshot = {
      ...costSnapshot("claude", 12, 0),
      today: { date: "2026-12-15", cost_usd: 1.5, tokens: 500, partial: false, models: [] },
    };
    const subCentKpis = computeInsightsKpis({
      summary: baseSummary,
      agents: [mixedAgents[0]],
      baselinePoints: [],
      localCosts: { codex: subCentCodex },
      agentFilter: "codex",
      today: "2026-12-16",
      range: "30d",
    });
    initializeI18n("en-US");
    render(<InsightsKpiRow kpis={subCentKpis} rangeLabel="2026-11-17 — 2026-12-16" />);
    expect(screen.getByText("<$0.01")).toBeTruthy();
    cleanup();

    const mixedCostKpis = computeInsightsKpis({
      summary: baseSummary,
      agents: [mixedAgents[0]],
      baselinePoints: [],
      localCosts: { codex: costSnapshot("codex", 10, 2), claude: staleTodayClaude },
      agentFilter: "all",
      today: "2026-12-16",
      range: "30d",
    });
    expect(mixedCostKpis.costProviders).toEqual(["codex", "claude"]);
    expect(mixedCostKpis.estimatedApiCostToday).toBeCloseTo(2, 2);
  });

  it("treats Cursor as lacking native token metrics just like Antigravity", () => {
    const cursorKpis = computeInsightsKpis({
      summary: {
        ...baseSummary,
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_tokens: 0,
        session_count: 3,
        active_days: 0,
      },
      agents: [],
      baselinePoints: dailyPoints("2026-12-16", 0, 0),
      agentFilter: "cursor",
      today: "2026-12-16",
      range: "30d",
    });
    expect(cursorKpis.tokenDetailsUnavailable).toBe(true);
    expect(cursorKpis.effectiveTokens).toBeNull();
    expect(cursorKpis.todayTokens).toBeNull();
  });
});

describe("InsightsKpiRow", () => {
  beforeEach(() => initializeI18n("zh-CN"));
  afterEach(cleanup);

  it("renders the 4 P0-3 KPI cards, period-to-date annotation, and never renders decorative streak on the overview row", () => {
    const kpis = computeInsightsKpis({
      summary: baseSummary,
      agents: [mixedAgents[0]],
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
      agentFilter: "codex",
      today: "2026-12-16",
      range: "today",
      periodEndsToday: true,
      workspaceFiltered: true,
    });

    render(<InsightsKpiRow kpis={kpis} rangeLabel="2026-12-16 — 2026-12-16" />);

    expect(screen.getByText(tr("insights.kpi.effectiveTokens"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.cacheHitRate"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.todayBurn"))).toBeTruthy();
    expect(screen.getByText(tr("insights.kpi.estimatedApiCost"))).toBeTruthy();
    expect(screen.queryByText(tr("insights.currentStreak"))).toBeNull();
    expect(screen.getByText(/截至当前较上期/)).toBeTruthy();
    expect(screen.getByText(/2\.6×/)).toBeTruthy();
    expect(screen.getByText(/\$120\.50|\$121/)).toBeTruthy();
    expect(screen.getByText(/本机全量/)).toBeTruthy();
  });
});
