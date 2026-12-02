import { useEffect } from "react";
import { useContext } from "react";
import { QueryClient, QueryClientContext, notifyManager, useQuery } from "@tanstack/react-query";
import { api } from "@/core/api";
import { busyReadQueryOptions } from "@/core/read-query";
import { desktopApi } from "@/core/desktop";
import type { ContextDoctorReport, ContextDoctorSummary, RefreshJobStatus } from "@/core/types";

// React batches subscription updates; publish Query state without an extra timer.
notifyManager.setScheduler((callback) => callback());

export const queryDefaults = {
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  // Desktop queries use Electron IPC, which must keep running while the
  // browser-style online manager reports an offline state.
  networkMode: "always" as const,
  staleTime: 30_000,
};

const fallbackQueryClient = new QueryClient({
  defaultOptions: { queries: { ...queryDefaults } },
});

export function useOptionalQueryClient() {
  return useContext(QueryClientContext) ?? fallbackQueryClient;
}

export const homeKeys = {
  all: ["home"] as const,
  workspaces: () => [...homeKeys.all, "workspaces"] as const,
  doctorSummariesRoot: () => [...homeKeys.all, "doctor-summaries"] as const,
  doctorSummaries: (workspaceIds: string[]) =>
    [...homeKeys.doctorSummariesRoot(), workspaceIds] as const,
  installations: () => [...homeKeys.all, "installations"] as const,
  catalog: () => [...homeKeys.all, "catalog"] as const,
  memories: () => [...homeKeys.all, "memories"] as const,
  activity: () => [...homeKeys.all, "activity"] as const,
  continuationsRoot: () => [...homeKeys.all, "continuations"] as const,
  continuations: (workspaceId: string) => [...homeKeys.all, "continuations", workspaceId] as const,
  discovery: () => [...homeKeys.all, "discovery"] as const,
  refreshJobs: () => [...homeKeys.all, "refresh-jobs"] as const,
  remoteGateways: () => [...homeKeys.all, "remote-gateways"] as const,
  scanRoots: () => [...homeKeys.all, "scan-roots"] as const,
  excluded: () => [...homeKeys.all, "excluded"] as const,
  insightsStatus: () => [...homeKeys.all, "insights-status"] as const,
  doctorReport: (workspaceId: string) => [...homeKeys.all, "doctor-report", workspaceId] as const,
  storageOverview: () => [...homeKeys.all, "storage-overview"] as const,
  remoteStatus: () => [...homeKeys.all, "remote-status"] as const,
  relayUsage: () => [...homeKeys.all, "relay-usage"] as const,
};

/** The remote settings' own status, read once per visit; the home does not poll it. */
export function useHomeRemoteStatus() {
  return useQuery({
    ...queryDefaults,
    queryKey: homeKeys.remoteStatus(),
    queryFn: () => desktopApi().web.request({ operation: "status" }),
  });
}

/** This month's relay allowance, only while the official relay carries remote access. */
export function useHomeRelayUsage(enabled: boolean) {
  const account = desktopApi().account;
  return useQuery({
    ...queryDefaults,
    queryKey: homeKeys.relayUsage(),
    queryFn: async () => (await account!.request({ operation: "status" })).relayUsage ?? null,
    enabled: enabled && Boolean(account),
    staleTime: 60_000,
  });
}

/** 放在 homeKeys 下：存储扫描任务完成时 useHomeQueryEvents 会一并刷新它。 */
export function useHomeStorageOverview() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.storageOverview(),
      queryFn: () => api.storageOverview(),
    },
    queryClient,
  );
}

export function useHomeWorkspaces() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.workspaces(),
      queryFn: () => api.workspaces(),
    },
    queryClient,
  );
}

export function useHomeDoctorSummaries(workspaceIds: string[]) {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.doctorSummaries(workspaceIds),
      queryFn: async () => {
        if (!workspaceIds.length) return {};
        const summaries = await api.workspaceDoctorSummaries(workspaceIds);
        return Object.fromEntries(summaries.map((summary) => [summary.workspace_id, summary]));
      },
    },
    queryClient,
  );
}

export function useHomeInstallations(enabled = true) {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.installations(),
      enabled,
      queryFn: () => api.agentInstallations(),
    },
    queryClient,
  );
}

export function useHomeCatalog() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.catalog(),
      queryFn: () => api.catalogAssets(),
    },
    queryClient,
  );
}

export function useHomeMemories() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.memories(),
      queryFn: () => api.globalMemories(),
    },
    queryClient,
  );
}

export function useHomeActivity() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.activity(),
      queryFn: () => api.activity(),
    },
    queryClient,
  );
}

export function useHomeDiscovery() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.discovery(),
      queryFn: () => api.discoveryReport(),
    },
    queryClient,
  );
}

export function useHomeRefreshJobs() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.refreshJobs(),
      queryFn: () => api.refreshStatus(),
      staleTime: 0,
    },
    queryClient,
  );
}

export function useHomeRemoteGateways() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.remoteGateways(),
      queryFn: () => api.remoteGateways(),
    },
    queryClient,
  );
}

export function useHomeScanRoots() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.scanRoots(),
      queryFn: () => api.scanRoots(),
    },
    queryClient,
  );
}

export function useHomeExcluded() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.excluded(),
      queryFn: () => api.excludedWorkspaces(),
    },
    queryClient,
  );
}

export function useHomeInsightsStatus() {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      ...busyReadQueryOptions,
      queryKey: homeKeys.insightsStatus(),
      queryFn: () => api.insightsStatus(),
    },
    queryClient,
  );
}

export function useHomeDoctorReport(workspaceId: string) {
  const queryClient = useOptionalQueryClient();
  return useQuery(
    {
      ...queryDefaults,
      queryKey: homeKeys.doctorReport(workspaceId),
      queryFn: async () => {
        let report: ContextDoctorReport;
        try {
          report = await api.workspaceDoctorReport(workspaceId);
        } catch (error) {
          queryClient.setQueriesData<Record<string, ContextDoctorSummary>>(
            { queryKey: [...homeKeys.all, "doctor-summaries"] },
            (current) => {
              if (!current || !Object.hasOwn(current, workspaceId)) return current;
              const next = { ...current };
              delete next[workspaceId];
              return next;
            },
          );
          throw error;
        }
        queryClient.setQueriesData<Record<string, ContextDoctorSummary>>(
          {
            queryKey: [...homeKeys.all, "doctor-summaries"],
            predicate: (query) => {
              const requestedIds = query.queryKey[2];
              return Array.isArray(requestedIds) && requestedIds.includes(workspaceId);
            },
          },
          (current) => (current ? { ...current, [workspaceId]: report.summary } : current),
        );
        return report;
      },
      staleTime: 0,
    },
    queryClient,
  );
}

export function useHomeQueryEvents() {
  const queryClient = useOptionalQueryClient();
  useEffect(() => {
    const unlisten = desktopApi().events.onRefreshState((status) => {
      queryClient.setQueryData<RefreshJobStatus[]>(homeKeys.refreshJobs(), (current = []) => [
        ...current.filter((job) => job.kind !== status.kind),
        status,
      ]);
      if (status.state !== "succeeded") return;
      if (status.kind === "discovery" || status.kind === "insights") {
        void queryClient.invalidateQueries({ queryKey: homeKeys.all });
      }
      if (status.kind === "gateways") {
        void queryClient.invalidateQueries({ queryKey: homeKeys.remoteGateways() });
      }
      if (status.kind === "storage") {
        void queryClient.invalidateQueries({ queryKey: homeKeys.all });
      }
      // Diagnostics are read from the kept summaries; reread them once a refresh stored new ones.
      if (status.kind === "doctor") {
        void queryClient.invalidateQueries({ queryKey: homeKeys.doctorSummariesRoot() });
      }
    });
    return unlisten;
  }, [queryClient]);
}
