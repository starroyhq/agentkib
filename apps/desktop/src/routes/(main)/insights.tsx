import { useI18n } from "@/core/useI18n";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CircleAlert, RefreshCw } from "lucide-react";
import { useDelayedBusy } from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@agentkib/ui/tabs";
import { InsightsSkeleton } from "@/features/insights/InsightsSkeleton";
import { createFileRoute, useNavigate, useSearch } from "@tanstack/react-router";
import type { InsightsSection } from "@/features/insights/InsightsPage";
import { useHomeWorkspaces } from "@/features/home/home-query";
import { insightsRefreshError } from "@/features/insights/insights";
import {
  useInsightsRefreshJob,
  useInsightsRefreshMutation,
} from "@/features/insights/insights-query";

const InsightsPageLazy = lazy(() =>
  import("@/features/insights/InsightsPage").then(({ InsightsPage }) => ({
    default: InsightsPage,
  })),
);

type InsightsSearch = { insightsSection?: InsightsSection };

function InsightsRoute() {
  const { localizeMessage, tr } = useI18n();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as InsightsSearch;
  const section = search.insightsSection ?? "overview";
  const workspacesQuery = useHomeWorkspaces();
  const refreshJobQuery = useInsightsRefreshJob();
  const { mutateAsync, isPending } = useInsightsRefreshMutation();
  const requestedOnEntry = useRef(false);
  useEffect(() => {
    if (requestedOnEntry.current) return;
    requestedOnEntry.current = true;
    void mutateAsync(false).catch(() => undefined);
  }, [mutateAsync]);
  const [refreshError, setRefreshError] = useState<{ message: string; at: number }>();
  const workspaces = workspacesQuery.data ?? [];
  const refreshJob = refreshJobQuery.data;
  const refreshing = isPending || refreshJob?.state === "queued" || refreshJob?.state === "running";
  const showRefresh = useDelayedBusy(refreshing);
  const bannerError = insightsRefreshError(refreshError, refreshJob, localizeMessage);

  const setSection = (nextSection: InsightsSection) => {
    void navigate({
      to: "/insights",
      search: (current) => ({ ...current, insightsSection: nextSection }) as never,
    });
  };

  const refresh = async () => {
    setRefreshError(undefined);
    try {
      await mutateAsync(true);
    } catch (error) {
      setRefreshError({ message: localizeMessage(error), at: Date.now() });
    }
  };

  const openQuota = (providerId?: string) => {
    void navigate({
      to: "/quota",
      search: (current) => ({ ...current, quotaProvider: providerId }) as never,
    });
  };

  return (
    <div className="relative grid gap-5 pb-8" data-view={section}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 w-fit max-w-[calc(100%-3rem)] overflow-hidden">
          <Tabs
            value={section}
            onValueChange={(value) => setSection(value as InsightsSection)}
            className="min-w-0"
          >
            <TabsList
              className="segmented-control !h-auto w-fit max-w-full justify-start"
              variant="default"
              aria-label={tr("nav.insights")}
            >
              {["overview", "tokens", "milestones", "sources"].map((value) => (
                <TabsTrigger
                  className="segmented-control-item h-9 min-h-9 flex-none px-3"
                  key={value}
                  value={value}
                >
                  {tr(`insights.section.${value}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        <Button
          variant="outline"
          size="icon"
          className="size-10 shrink-0 rounded-xl"
          aria-label={tr("insights.refresh")}
          title={tr("insights.refresh")}
          onClick={() => void refresh()}
          disabled={refreshing}
        >
          <RefreshCw
            size={15}
            className={showRefresh ? "animate-spin motion-reduce:animate-none" : undefined}
          />
        </Button>
      </div>
      {bannerError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive-text"
        >
          <CircleAlert size={16} />
          {bannerError}
        </div>
      )}
      <Suspense fallback={<InsightsSkeleton section={section} />}>
        <InsightsPageLazy section={section} workspaces={workspaces} onOpenQuota={openQuota} />
      </Suspense>
    </div>
  );
}

export const Route = createFileRoute("/(main)/insights")({
  staticData: { appRoute: { kind: "global", page: "insights" } },
  component: InsightsRoute,
});
