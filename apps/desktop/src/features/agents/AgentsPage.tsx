import { useDelayedBusy } from "@agentkib/session-ui";
import { useI18n } from "@/core/useI18n";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Input } from "@agentkib/ui/input";
import { Button } from "@agentkib/ui/button";
import { Badge } from "@agentkib/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@agentkib/ui/tabs";
import { Search } from "lucide-react";
import { cn } from "cn";
import type {
  AgentInstallation,
  AgentKind,
  AgentToolStatus,
  CatalogAsset,
  InsightsStatus,
  RefreshState,
  RemoteGatewaySummary,
  WorkspaceSummary,
} from "@/core/types";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { agentSupportsInsights } from "@/features/insights/insights";
import { agentSupport } from "@/features/agents/agent-capabilities";
import { usePathDisplay } from "@/lib/usePathDisplay";
import { useAgentViewStore, type AgentDetailSection } from "./agent-view-store";
import type { AgentFilter } from "@/components/AppSidebar";
import { AGENT_LABELS as agentLabels } from "@/core/agents";
import { AgentOverviewPanel } from "./AgentOverviewPanel";
import { AgentAssetsPanel } from "./AgentAssetsPanel";
import { AgentWorkspacesPanel } from "./AgentWorkspacesPanel";
import { AgentUsagePanel } from "./AgentUsagePanel";
import {
  DisabledAgentDetails,
  useAgentSwitchSettings,
  type AgentSwitchSettings,
} from "./agent-switch-settings";

const agentKinds: AgentKind[] = [
  "codex",
  "claude-code",
  "antigravity",
  "cursor",
  "opencode",
  "open-claw",
  "hermes",
  "grok-build",
  "deepseek-harness",
  "devin",
];

const stagedAgentSwitches = new Set<AgentKind>(["antigravity", "devin"]);

function moveRowFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  if (!(event.target instanceof HTMLElement)) return;
  const control = event.target.closest("[data-agent-row-select], [data-agent-row-switch]");
  const row = control?.closest('[role="listitem"]');
  if (!row) return;
  const rows = Array.from(event.currentTarget.querySelectorAll('[role="listitem"]'));
  const next = rows[rows.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1)];
  if (!next) return;
  event.preventDefault();
  const nextSwitch = control?.hasAttribute("data-agent-row-switch")
    ? next.querySelector<HTMLElement>("[data-agent-row-switch]:not(:disabled)")
    : undefined;
  (nextSwitch ?? next.querySelector<HTMLElement>("[data-agent-row-select]"))?.focus();
}

export function AgentsPage({
  installations,
  assets,
  workspaces,
  remoteGateways,
  insightsStatus,
  insightsRefreshState,
  onRefreshUsage,
  onOpen,
  filter,
  selectedAgent,
  onSelectedAgentChange,
  onClearFilters,
  loading = {},
  errors = {},
  onRetry = {},
  agentSwitchSettings,
  agentTools = [],
}: {
  installations: AgentInstallation[];
  assets: CatalogAsset[];
  workspaces: WorkspaceSummary[];
  remoteGateways: RemoteGatewaySummary[];
  insightsStatus?: InsightsStatus;
  insightsRefreshState?: RefreshState;
  onRefreshUsage?: (force: boolean) => Promise<unknown>;
  onOpen: (workspace: WorkspaceSummary) => Promise<void>;
  filter: AgentFilter;
  selectedAgent?: AgentKind;
  onSelectedAgentChange: (agent: AgentKind) => void;
  onFilterChange?: (filter: AgentFilter) => void;
  onClearFilters?: () => void;
  loading?: Partial<Record<"assets" | "workspaces" | "gateways" | "insights", boolean>>;
  errors?: Partial<Record<"assets" | "workspaces" | "gateways" | "insights", boolean>>;
  onRetry?: Partial<Record<"assets" | "workspaces" | "gateways" | "insights", () => void>>;
  agentSwitchSettings?: AgentSwitchSettings;
  agentTools?: readonly AgentToolStatus[];
}) {
  const { tr } = useI18n();
  const eligibleSwitches = useMemo(() => {
    const eligible: AgentSwitchSettings = {};
    for (const { agent, installed, configured } of installations) {
      if (!installed && !configured) continue;
      const setting = agentSwitchSettings?.[agent];
      if (setting) eligible[agent] = setting;
      else if (!stagedAgentSwitches.has(agent)) eligible[agent] = { enabled: true };
    }
    return eligible;
  }, [agentSwitchSettings, installations]);
  const agentSwitches = useAgentSwitchSettings(eligibleSwitches);
  const hasPolicySnapshot = agentSwitchSettings !== undefined;
  const showWorkspaceCountsLoading = useDelayedBusy(
    Boolean(loading.workspaces || loading.gateways),
  );
  const displayPath = usePathDisplay();
  const initialSelectionDone = useRef(Boolean(selectedAgent));
  const [selected, setSelected] = useState<AgentKind>(selectedAgent ?? "codex");
  const section = useAgentViewStore((state) => state.sections[selected] ?? "overview");
  const saveSection = useAgentViewStore((state) => state.setSection);
  const setSection = (nextSection: AgentDetailSection) => saveSection(selected, nextSection);
  const agentQuery = useAgentViewStore((state) => state.query);
  const setAgentQuery = useAgentViewStore((state) => state.setQuery);
  const [assetQuery, setAssetQuery] = useState("");
  const [assetKind, setAssetKind] = useState("all");
  const installation = installations.find((item) => item.agent === selected);
  const provider = insightsStatus?.providers.find((item) => item.agent === selected);
  const homeAssets = useMemo(
    () => assets.filter((item) => item.agent === selected),
    [assets, selected],
  );
  const assetKinds = useMemo(
    () => [...new Set(homeAssets.map((item) => item.kind))].sort(),
    [homeAssets],
  );
  const visibleHomeAssets = useMemo(
    () =>
      homeAssets.filter(
        (item) =>
          `${item.name} ${item.path} ${item.kind}`
            .toLowerCase()
            .includes(assetQuery.toLowerCase()) &&
          (assetKind === "all" || item.kind === assetKind),
      ),
    [assetKind, assetQuery, homeAssets],
  );
  const linkedWorkspaces = useMemo(
    () =>
      workspaces.filter((workspace) =>
        workspace.sources.some((source) => source.agent === selected),
      ),
    [selected, workspaces],
  );
  const recentLinkedWorkspaces = useMemo(
    () =>
      [...linkedWorkspaces].sort((left, right) =>
        (right.last_active_at ?? "").localeCompare(left.last_active_at ?? ""),
      ),
    [linkedWorkspaces],
  );
  const homeAssetKinds = useMemo(() => {
    const counts = homeAssets.reduce(
      (result, asset) => result.set(asset.kind, (result.get(asset.kind) ?? 0) + 1),
      new Map<string, number>(),
    );
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [homeAssets]);
  const selectedRemoteGateways = useMemo(
    () => remoteGateways.filter((gateway) => gateway.kind === selected),
    [remoteGateways, selected],
  );
  const support = agentSupport(installation);
  const agentsWithData = useMemo(() => {
    const agents = new Set<AgentKind>();
    for (const workspace of workspaces)
      for (const source of workspace.sources) if (source.agent) agents.add(source.agent);
    for (const asset of assets) if (asset.agent) agents.add(asset.agent);
    for (const gateway of remoteGateways)
      if (gateway.workspaces.length > 0 || gateway.assets.length > 0) agents.add(gateway.kind);
    for (const item of insightsStatus?.providers ?? [])
      if (item.available && item.imported_events > 0) agents.add(item.agent);
    return agents;
  }, [assets, insightsStatus, remoteGateways, workspaces]);
  const visibleAgentKinds = useMemo(
    () =>
      agentKinds
        .filter((agent) => {
          const item = installations.find((value) => value.agent === agent);
          if (!agentLabels[agent].toLowerCase().includes(agentQuery.trim().toLowerCase()))
            return false;
          if (filter === "enabled") return Boolean(item?.installed);
          if (filter === "available") return Boolean(item?.configured && !item.installed);
          return true;
        })
        .sort((left, right) => {
          const leftInstalled = installations.find((item) => item.agent === left)?.installed
            ? 1
            : 0;
          const rightInstalled = installations.find((item) => item.agent === right)?.installed
            ? 1
            : 0;
          return (
            rightInstalled - leftInstalled ||
            // A policy change can remove related data without moving the Agent row.
            (leftInstalled && !hasPolicySnapshot
              ? Number(agentsWithData.has(right)) - Number(agentsWithData.has(left))
              : 0)
          );
        }),
    [agentQuery, agentsWithData, filter, hasPolicySnapshot, installations],
  );

  useEffect(() => {
    if (selectedAgent) {
      initialSelectionDone.current = true;
      setSelected(selectedAgent);
      saveSection(selectedAgent, "overview");
    }
  }, [selectedAgent, saveSection]);

  useEffect(() => {
    // Wait for all sources, otherwise the first completed query would choose the Agent.
    // A deliberate click or deep link always wins over a later async response.
    if (
      initialSelectionDone.current ||
      Object.values(loading).some(Boolean) ||
      Object.values(errors).some(Boolean)
    )
      return;
    const next =
      visibleAgentKinds.find((agent) => agentsWithData.has(agent)) ?? visibleAgentKinds[0];
    if (!next) return;
    initialSelectionDone.current = true;
    setSelected(next);
    saveSection(next, "overview");
  }, [agentsWithData, errors, loading, saveSection, visibleAgentKinds]);

  // Search and filters only change the list (U167): the selected Agent is replaced only once it
  // is gone from every list, not when the current one merely hides it.
  useEffect(() => {
    if (visibleAgentKinds.length > 0 && !agentKinds.includes(selected)) {
      const next = visibleAgentKinds[0];
      setSelected(next);
      saveSection(next, "overview");
      if (initialSelectionDone.current) onSelectedAgentChange(next);
    }
  }, [onSelectedAgentChange, selected, visibleAgentKinds, saveSection]);

  useEffect(() => {
    setAssetQuery("");
    setAssetKind("all");
  }, [selected]);

  const clearFilters = () => {
    setAgentQuery("");
    onClearFilters?.();
  };
  // The right side keeps the selected Agent even while the list hides it (U167).
  const selectedVisible = agentKinds.includes(selected);
  const pageTabs: AgentDetailSection[] = agentSupportsInsights(selected)
    ? ["overview", "assets", "workspaces", "usage"]
    : ["overview", "assets", "workspaces"];

  return (
    <div className="grid min-w-0 items-start gap-4 @[740px]/agents:grid-cols-[280px_minmax(0,1fr)] @[740px]/agents:gap-5">
      <aside
        className="min-w-0 rounded-2xl border border-border bg-card p-3"
        aria-label={tr("nav.agents")}
        onKeyDown={moveRowFocus}
      >
        <section className="agent-sidebar-tools mb-3">
          <label className="flex h-9 min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-3">
            <Search size={14} className="text-muted-foreground" aria-hidden="true" />
            <Input
              className="h-8 border-0 px-0 shadow-none focus-visible:ring-0"
              aria-label={tr("common.search")}
              value={agentQuery}
              onChange={(event) => setAgentQuery(event.target.value)}
              placeholder={tr("common.search")}
            />
          </label>
        </section>
        <div className="agent-sidebar-list [&_small]:leading-normal">
          <div className="grid gap-1">
            {([true, false] as const).map((installed) => {
              const group = visibleAgentKinds.filter(
                (agent) =>
                  Boolean(installations.find((item) => item.agent === agent)?.installed) ===
                  installed,
              );
              if (!group.length) return null;
              return (
                <section key={String(installed)} className="grid gap-1">
                  <h3 className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">
                    {tr(installed ? "agents.group.installed" : "agents.group.uninstalled")}
                  </h3>
                  <div role="list" className="grid gap-1">
                    {group.map((agent) => {
                      const item = installations.find((value) => value.agent === agent);
                      const remoteCount = remoteGateways
                        .filter((gateway) => gateway.kind === agent)
                        .reduce((total, gateway) => total + gateway.workspaces.length, 0);
                      const workspaceCount = workspaces.filter((workspace) =>
                        workspace.sources.some((source) => source.agent === agent),
                      ).length;
                      const count = workspaceCount + remoteCount;
                      const isSelected = selected === agent;
                      const disabled = eligibleSwitches[agent]?.enabled === false;
                      const tool = agentTools.find((entry) => entry.agent === agent);
                      const version = item?.version ?? tool?.current_version;
                      return (
                        <div
                          key={agent}
                          role="listitem"
                          className={cn(
                            "flex min-h-14 min-w-0 items-center rounded-[10px] border transition-colors",
                            isSelected
                              ? "border-foreground/20 bg-muted/55 dark:bg-muted/45"
                              : "border-transparent hover:border-border hover:bg-muted/35",
                          )}
                        >
                          <Button
                            variant="bare"
                            size="content"
                            data-sidebar-navigate
                            data-agent-row-select
                            aria-pressed={isSelected}
                            className="flex min-w-0 flex-1 items-center justify-start gap-2.5 rounded-[10px] py-2 pr-1.5 pl-2.5 text-left focus-visible:ring-2 focus-visible:ring-inset"
                            onClick={() => {
                              initialSelectionDone.current = true;
                              setSelected(agent);
                              saveSection(agent, "overview");
                              onSelectedAgentChange(agent);
                            }}
                          >
                            <span
                              className={cn(
                                "[&>div]:size-7 [&_svg]:size-7",
                                (disabled || !item?.installed) && "opacity-45 grayscale",
                              )}
                            >
                              <AgentIcon agent={agent} />
                            </span>
                            <span className="min-w-0">
                              <strong
                                className={cn(
                                  "flex items-center gap-1 text-[13.5px]",
                                  isSelected ? "font-semibold" : "font-medium",
                                  disabled || !item?.installed
                                    ? "text-muted-foreground"
                                    : "text-foreground",
                                )}
                              >
                                <span className="truncate">{agentLabels[agent]}</span>
                                {agent === "deepseek-harness" && (
                                  <Badge variant="outline" className="shrink-0 text-[10.5px]">
                                    {tr("common.beta")}
                                  </Badge>
                                )}
                              </strong>{" "}
                              <small className="mt-0.5 block truncate text-[11.5px] text-muted-foreground tabular-nums">
                                {disabled
                                  ? tr("common.disabled")
                                  : item?.installed
                                    ? (version ??
                                      (loading.workspaces || loading.gateways
                                        ? showWorkspaceCountsLoading && (
                                            <span
                                              className="block h-3 w-12 animate-pulse rounded bg-muted motion-reduce:animate-none"
                                              role="status"
                                              aria-label={tr("common.loading")}
                                            />
                                          )
                                        : errors.workspaces || errors.gateways
                                          ? tr("errors.generic")
                                          : count > 0
                                            ? tr("agents.workspaceCount", { count })
                                            : tr("agents.noWorkspacesYet")))
                                    : tr("common.notInstalled")}
                                {!disabled &&
                                  item?.installed &&
                                  version &&
                                  tool?.state === "update-available" && (
                                    <span className="text-primary-text">
                                      {" "}
                                      · {tr("agents.updateAvailable")}
                                    </span>
                                  )}
                                {!disabled && !item?.installed && item?.configured && (
                                  <> · {tr("agents.localDataFound")}</>
                                )}
                              </small>
                              {agentSwitches.failed.includes(agent) && (
                                <small role="alert" className="block truncate text-destructive">
                                  {tr("errors.generic")}
                                </small>
                              )}
                            </span>
                          </Button>
                          {eligibleSwitches[agent] && (
                            <div className="shrink-0 py-2 pr-2.5 pl-1.5">
                              {agentSwitches.control(agent, true)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
            {!visibleAgentKinds.length && (
              <div className="grid justify-items-center gap-2 px-3 py-8 text-center">
                <p className="text-sm text-muted-foreground">{tr("agents.noAgents")}</p>
                <Button variant="outline" size="sm" onClick={clearFilters}>
                  {tr("common.clear")}
                </Button>
              </div>
            )}
          </div>
        </div>
      </aside>

      <div className="min-w-0">
        {!selectedVisible ? (
          <Card className="grid min-h-[420px] place-content-center justify-items-center gap-3 rounded-2xl border-border p-8 text-center shadow-sm">
            <Search size={28} className="text-muted-foreground" />
            <h2 className="text-base font-semibold">{tr("agents.noAgents")}</h2>
            <Button variant="outline" onClick={clearFilters}>
              {tr("common.clear")}
            </Button>
          </Card>
        ) : eligibleSwitches[selected]?.enabled === false ? (
          <DisabledAgentDetails agent={selected} control={agentSwitches.control(selected)} />
        ) : (
          <Card className="min-h-[420px] overflow-hidden rounded-2xl border-border shadow-sm">
            <CardHeader className="flex min-h-[78px] flex-row flex-wrap items-center gap-3 border-b border-border px-5 py-4">
              <AgentIcon agent={selected} />
              <div className="mr-auto min-w-0">
                <h2 className="truncate text-lg font-semibold tracking-tight">
                  {agentLabels[selected]}{" "}
                  <Badge variant="outline" className="ml-2 align-middle text-xs font-normal">
                    {tr(installation?.installed ? "common.installed" : "common.notInstalled")}
                  </Badge>
                </h2>
                {installation?.version && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {installation.version}
                  </span>
                )}
              </div>
              {installation?.home && (
                <code
                  title={installation.home}
                  className="order-3 w-full truncate text-xs text-muted-foreground"
                >
                  {displayPath(installation.home)}
                </code>
              )}
              {selected === "deepseek-harness" && (
                <Badge variant="outline">{tr("common.beta")}</Badge>
              )}
              {eligibleSwitches[selected] && (
                <div className="ml-auto shrink-0 self-start">{agentSwitches.control(selected)}</div>
              )}
              <Tabs
                value={section}
                onValueChange={(value) => setSection(value as AgentDetailSection)}
                className="order-4 w-full min-w-0"
              >
                <TabsList
                  className="segmented-control !h-auto w-fit max-w-full justify-start overflow-x-auto"
                  variant="default"
                  aria-label={agentLabels[selected]}
                >
                  {pageTabs.map((value) => (
                    <TabsTrigger
                      className="segmented-control-item h-9 min-h-9 flex-none px-3"
                      value={value}
                      key={value}
                    >
                      {tr(`agents.section.${value}`)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </CardHeader>

            {section === "overview" && (
              <AgentOverviewPanel
                agent={selected}
                installation={installation}
                support={support}
                provider={provider}
                linkedWorkspaces={linkedWorkspaces}
                recentLinkedWorkspaces={recentLinkedWorkspaces}
                homeAssets={homeAssets}
                homeAssetKinds={homeAssetKinds}
                remoteGateways={selectedRemoteGateways}
                workspacesPending={loading.workspaces ?? false}
                workspacesError={errors.workspaces ?? false}
                assetsPending={loading.assets ?? false}
                assetsError={errors.assets ?? false}
                gatewaysPending={loading.gateways ?? false}
                gatewaysError={errors.gateways ?? false}
                insightsPending={loading.insights ?? false}
                insightsError={errors.insights ?? false}
                onOpenWorkspace={onOpen}
                onRetryWorkspaces={onRetry.workspaces ?? (() => undefined)}
                onRetryAssets={onRetry.assets ?? (() => undefined)}
                onRetryGateways={onRetry.gateways ?? (() => undefined)}
                onRetryInsights={onRetry.insights ?? (() => undefined)}
              />
            )}
            {section === "assets" && (
              <AgentAssetsPanel
                homeAssets={homeAssets}
                assetKinds={assetKinds}
                visibleAssets={visibleHomeAssets}
                query={assetQuery}
                kind={assetKind}
                loading={loading.assets ?? false}
                error={errors.assets ?? false}
                onQueryChange={setAssetQuery}
                onKindChange={setAssetKind}
                onRetry={onRetry.assets ?? (() => undefined)}
              />
            )}
            {section === "workspaces" && (
              <AgentWorkspacesPanel
                workspaces={linkedWorkspaces}
                remoteGateways={selectedRemoteGateways}
                loading={(loading.workspaces ?? false) || (loading.gateways ?? false)}
                error={(errors.workspaces ?? false) || (errors.gateways ?? false)}
                onOpen={onOpen}
                onRetry={
                  errors.workspaces
                    ? (onRetry.workspaces ?? (() => undefined))
                    : (onRetry.gateways ?? (() => undefined))
                }
              />
            )}
            {section === "usage" && (
              <AgentUsagePanel
                key={selected}
                agent={selected}
                provider={provider}
                loading={Boolean(
                  loading.insights ||
                  insightsRefreshState === "queued" ||
                  insightsRefreshState === "running",
                )}
                error={Boolean(errors.insights || insightsRefreshState === "failed")}
                onRetry={onRetry.insights ?? (() => undefined)}
                onRefresh={onRefreshUsage}
              />
            )}
          </Card>
        )}
      </div>
      {agentSwitches.dialog}
    </div>
  );
}
