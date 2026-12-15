import { useContext } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { api } from "@/core/api";
import { queryDefaults, useOptionalQueryClient } from "@/core/query-client";
import { busyReadQueryOptions } from "@/core/read-query";
import { homeKeys } from "@/features/home/home-query";
import { localCostKeys } from "@/features/quota/local-cost-query";
import { quotaKeys } from "@/features/quota/quota-query";
import type {
  AgentInstallation,
  AgentUsageBreakdown,
  HeatmapPoint,
  InsightsQuery,
  LocalCostProvider,
  LocalCostSnapshot,
  QuotaSnapshot,
} from "@/core/types";

const supplementKeys = {
  previousAgents: (query: InsightsQuery | null) => ["insights", "previous-agents", query] as const,
  baselineHeatmap: (query: InsightsQuery | null) =>
    ["insights", "baseline-heatmap", query] as const,
};

/** Read-only quota snapshot shared with /quota; stays idle in isolated tests without a QueryClient. */
export function useInsightsQuotaSnapshot(disabled: boolean): QuotaSnapshot | undefined {
  const activeClient = useContext(QueryClientContext);
  const queryClient = useOptionalQueryClient();
  const query = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: quotaKeys.snapshot(),
      enabled: Boolean(activeClient && !disabled && typeof api.quotaSnapshot === "function"),
      queryFn: async () => (await api.quotaSnapshot()) ?? null,
    },
    queryClient,
  );
  return query.data ?? undefined;
}

/** Read-only cached 30-day API cost snapshots for Codex and Claude without triggering active polling. */
export function useInsightsLocalCosts(
  disabled: boolean,
): Partial<Record<LocalCostProvider, LocalCostSnapshot | null>> {
  const activeClient = useContext(QueryClientContext);
  const queryClient = useOptionalQueryClient();
  const canRead = Boolean(activeClient && !disabled && typeof api.localCostSnapshot === "function");

  const codexQuery = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: localCostKeys.snapshot("codex"),
      enabled: canRead,
      queryFn: async () => (await api.localCostSnapshot("codex")) ?? null,
    },
    queryClient,
  );
  const claudeQuery = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: localCostKeys.snapshot("claude"),
      enabled: canRead,
      queryFn: async () => (await api.localCostSnapshot("claude")) ?? null,
    },
    queryClient,
  );

  return {
    codex: codexQuery.data ?? null,
    claude: claudeQuery.data ?? null,
  };
}

/** Lightweight read-only prior-period agent usage breakdown for period-over-period delta calculation. */
export function useInsightsPreviousUsage(
  query: InsightsQuery | null,
  disabled: boolean,
): AgentUsageBreakdown[] | undefined {
  const activeClient = useContext(QueryClientContext);
  const queryClient = useOptionalQueryClient();
  const result = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: supplementKeys.previousAgents(query),
      enabled: Boolean(
        activeClient && !disabled && query && typeof api.agentUsageBreakdown === "function",
      ),
      queryFn: () => api.agentUsageBreakdown(query!),
    },
    queryClient,
  );
  return result.data;
}

/** Lightweight 15-day heatmap baseline used only when the active view span is shorter than 15 days. */
export function useInsightsBaselineHeatmap(
  query: InsightsQuery | null,
  disabled: boolean,
): HeatmapPoint[] | undefined {
  const activeClient = useContext(QueryClientContext);
  const queryClient = useOptionalQueryClient();
  const result = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: supplementKeys.baselineHeatmap(query),
      enabled: Boolean(
        activeClient && !disabled && query && typeof api.insightsHeatmap === "function",
      ),
      queryFn: () => api.insightsHeatmap(query!),
    },
    queryClient,
  );
  return result.data;
}

/** Read-only installed agent inventory used to keep the Agent filter honest under U140. */
export function useInsightsInstalledAgents(disabled: boolean): AgentInstallation[] | undefined {
  const activeClient = useContext(QueryClientContext);
  const queryClient = useOptionalQueryClient();
  const result = useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.installations(),
      enabled: Boolean(activeClient && !disabled && typeof api.agentInstallations === "function"),
      queryFn: () => api.agentInstallations(),
    },
    queryClient,
  );
  return result.data;
}
