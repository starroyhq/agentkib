import { useEffect } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/core/api";
import { desktopApi } from "@/core/desktop";
import type { InsightsQuery } from "@/core/types";
import {
  bumpInsightsRefreshGeneration,
  getInsightsRefreshGeneration,
  insightsKeys,
} from "./insights-keys";
import { insightsQuerySignature } from "./insights-range";

export { getInsightsRefreshGeneration, insightsKeys } from "./insights-keys";

const queryDefaults = {
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
};

export function useInsightsView(query: InsightsQuery) {
  const queryClient = useQueryClient();
  const signature = insightsQuerySignature(query);
  const result = useQuery({
    ...queryDefaults,
    queryKey: insightsKeys.view(query),
    queryFn: async () => {
      const generation = getInsightsRefreshGeneration(queryClient);
      const view = await api.insightsView(query);
      return { view, generation, key: signature };
    },
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  return {
    ...result,
    data: result.data?.view,
    generation: result.data?.generation,
    resultKey: result.data?.key,
  };
}

export function useInsightsRefreshJob(enabled = true) {
  return useQuery({
    ...queryDefaults,
    enabled,
    queryKey: insightsKeys.refreshJob(),
    queryFn: async () => {
      const jobs = await api.refreshStatus();
      return jobs.find((job) => job.kind === "insights");
    },
    staleTime: 0,
    refetchInterval: (current) => {
      const state = current.state.data?.state;
      return state === "queued" || state === "running" ? 1_000 : false;
    },
  });
}

export function useInsightsRefreshMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    ...queryDefaults,
    mutationFn: (force: boolean) => api.requestRefresh("insights", force),
    // 成功后的失效只由 useInsightsQueryEvents 做：主进程对每次成功都会发 refresh 事件。
    onSuccess: (receipt) => queryClient.setQueryData(insightsKeys.refreshJob(), receipt.status),
  });
}

/**
 * 刷新成功时让统计视图与所有伴生查询同步失效的唯一入口（挂在 AppRuntimeBridge 上）。
 * 同步递增刷新代次，防止主视图、上期对比与 14 日基线在重查交错窗口内混拼不同版本数据。
 */
export function useInsightsQueryEvents() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const unlisten = desktopApi().events.onRefreshState((status) => {
      if (status.kind !== "insights") return;
      queryClient.setQueryData(insightsKeys.refreshJob(), status);
      if (status.state === "succeeded") {
        bumpInsightsRefreshGeneration(queryClient);
        void queryClient.invalidateQueries({ queryKey: insightsKeys.views() });
        void queryClient.invalidateQueries({ queryKey: insightsKeys.previousAgentsAll() });
        void queryClient.invalidateQueries({ queryKey: insightsKeys.baselineHeatmaps() });
      }
    });
    return unlisten;
  }, [queryClient]);
}
