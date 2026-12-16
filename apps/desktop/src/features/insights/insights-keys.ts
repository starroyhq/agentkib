import type { QueryClient } from "@tanstack/react-query";
import type { InsightsQuery } from "@/core/types";

const clientRefreshGeneration = new WeakMap<QueryClient, number>();

export function getInsightsRefreshGeneration(queryClient: QueryClient | undefined): number {
  return queryClient ? (clientRefreshGeneration.get(queryClient) ?? 0) : 0;
}

export function bumpInsightsRefreshGeneration(queryClient: QueryClient): number {
  const next = getInsightsRefreshGeneration(queryClient) + 1;
  clientRefreshGeneration.set(queryClient, next);
  return next;
}

export const insightsKeys = {
  all: ["insights"] as const,
  views: () => [...insightsKeys.all, "view"] as const,
  view: (query: InsightsQuery) => [...insightsKeys.views(), query] as const,
  previousAgentsAll: () => [...insightsKeys.all, "previous-agents"] as const,
  previousAgents: (query: InsightsQuery | null) =>
    [...insightsKeys.previousAgentsAll(), query] as const,
  baselineHeatmaps: () => [...insightsKeys.all, "baseline-heatmap"] as const,
  baselineHeatmap: (query: InsightsQuery | null) =>
    [...insightsKeys.baselineHeatmaps(), query] as const,
  refreshJob: () => [...insightsKeys.all, "refresh-job"] as const,
};
