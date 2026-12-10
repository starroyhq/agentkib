import { lazy, Suspense, useCallback, useMemo } from "react";
import { useAgentProviderPolicy } from "./agent-provider-policy";
import { useAgentTools } from "@/features/settings/agent-tools-query";
import { AgentsSkeleton } from "@/features/agents/AgentsSkeleton";
import { Button } from "@agentkib/ui/button";
import { useI18n } from "@/core/useI18n";
import {
  useHomeCatalog,
  useHomeInsightsStatus,
  useHomeInstallations,
  useHomeRemoteGateways,
  useHomeWorkspaces,
} from "@/features/home/home-query";
import type { WorkspaceSummary } from "@/core/types";
import type { AgentFilter } from "@/components/AppSidebar";
import type { AgentKind } from "@/core/types";
import { api } from "@/core/api";
import { useInsightsRefreshJob } from "@/features/insights/insights-query";

const AgentsPageLazy = lazy(() =>
  import("@/features/agents/AgentsPage").then(({ AgentsPage }) => ({ default: AgentsPage })),
);

export function ConnectedAgents({
  selectedAgent,
  filter = "all",
  onSelectedAgentChange,
  onFilterChange,
  onOpen,
}: {
  selectedAgent?: AgentKind;
  filter?: AgentFilter;
  onSelectedAgentChange: (agent: AgentKind) => void;
  onFilterChange: (filter: AgentFilter) => void;
  onOpen: (workspace: WorkspaceSummary) => Promise<void>;
}) {
  const { tr } = useI18n();
  const installationsQuery = useHomeInstallations();
  // The Agent settings list only consumes existing version data. It does not start probes.
  const cachedTools = useAgentTools({ enabled: false });
  const agentSwitchSettings = useAgentProviderPolicy();
  const catalogQuery = useHomeCatalog();
  const assets = useMemo(
    () => (catalogQuery.data ?? []).filter((asset) => asset.scope === "agent-home"),
    [catalogQuery.data],
  );
  const workspacesQuery = useHomeWorkspaces();
  const gatewaysQuery = useHomeRemoteGateways();
  const insightsQuery = useHomeInsightsStatus();
  const { refetch: refetchInsights } = insightsQuery;
  const { data: insightsJob } = useInsightsRefreshJob();
  const refreshUsage = useCallback(
    async (force: boolean) => {
      const receipt = await api.requestRefresh("insights", force);
      // A joined refresh publishes its new status when the active job finishes.
      if (force && receipt.disposition !== "already-running")
        await refetchInsights({ cancelRefetch: false });
    },
    [refetchInsights],
  );
  const installations = installationsQuery.data ?? [];
  const workspaces = workspacesQuery.data ?? [];
  const remoteGateways = gatewaysQuery.data ?? [];

  if (installationsQuery.isPending) return <AgentsSkeleton />;
  if (installationsQuery.isError && installationsQuery.data === undefined) {
    return (
      <section
        role="alert"
        className="grid min-h-[420px] place-content-center justify-items-center gap-3 rounded-2xl border border-border bg-card p-8 text-center"
      >
        <h2 className="text-base font-semibold">{tr("nav.agents")}</h2>
        <p className="text-sm text-muted-foreground">{tr("errors.generic")}</p>
        <Button onClick={() => void installationsQuery.refetch()}>{tr("runtime.retry")}</Button>
      </section>
    );
  }

  return (
    <div className="@container/agents">
      <Suspense fallback={<AgentsSkeleton />}>
        <AgentsPageLazy
          installations={installations}
          agentTools={cachedTools.data?.tools}
          agentSwitchSettings={agentSwitchSettings}
          assets={assets}
          workspaces={workspaces}
          remoteGateways={remoteGateways}
          insightsStatus={insightsQuery.data}
          insightsRefreshState={insightsJob?.state}
          onRefreshUsage={refreshUsage}
          loading={{
            assets: catalogQuery.isPending,
            workspaces: workspacesQuery.isPending,
            gateways: gatewaysQuery.isPending,
            insights: insightsQuery.isPending,
          }}
          errors={{
            assets: catalogQuery.isError && catalogQuery.data === undefined,
            workspaces: workspacesQuery.isError && workspacesQuery.data === undefined,
            gateways: gatewaysQuery.isError && gatewaysQuery.data === undefined,
            insights: insightsQuery.isError && insightsQuery.data === undefined,
          }}
          onRetry={{
            assets: () => void catalogQuery.refetch(),
            workspaces: () => void workspacesQuery.refetch(),
            gateways: () => void gatewaysQuery.refetch(),
            insights: () => void insightsQuery.refetch(),
          }}
          onOpen={onOpen}
          filter={filter}
          selectedAgent={selectedAgent}
          onSelectedAgentChange={onSelectedAgentChange}
          onFilterChange={onFilterChange}
          onClearFilters={() => onFilterChange("all")}
        />
      </Suspense>
    </div>
  );
}
