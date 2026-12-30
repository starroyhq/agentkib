// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n } from "@/core/i18n";
import type { AgentUsageBreakdown, InsightsView, RefreshJobStatus } from "@/core/types";
import { InsightsPage } from "./InsightsPage";
import { INSIGHTS_RANGE_STORAGE_KEY } from "./insights-range";
import {
  insightsKeys,
  useInsightsQueryEvents,
  useInsightsRefreshJob,
  useInsightsRefreshMutation,
  useInsightsView,
} from "./insights-query";
import { useInsightsBaselineHeatmap, useInsightsPreviousUsage } from "./insights-supplement-query";

const events = vi.hoisted(() => ({
  refresh: undefined as ((status: unknown) => void) | undefined,
}));
vi.mock("@/core/api", () => ({
  api: {
    insightsView: vi.fn(),
    agentUsageBreakdown: vi.fn(),
    insightsHeatmap: vi.fn(),
    refreshStatus: vi.fn(),
    requestRefresh: vi.fn(),
  },
}));
vi.mock("@/core/desktop", () => ({
  desktopApi: () => ({
    events: {
      onRefreshState: (listener: (status: unknown) => void) => {
        events.refresh = listener;
        return () => (events.refresh = undefined);
      },
    },
  }),
}));

const succeeded = {
  kind: "insights",
  state: "succeeded",
  request_id: "previous",
} as unknown as RefreshJobStatus;
const handles: { mutate?: () => Promise<unknown> } = {};

function Page() {
  // 与路由 + 页面一致：两处各挂一个 refresh job 观察者。
  useInsightsRefreshJob();
  useInsightsRefreshJob();
  useInsightsView({ from: "2026-01-01", to: "2026-03-01" });
  const { mutateAsync } = useInsightsRefreshMutation();
  useEffect(() => {
    handles.mutate = () => mutateAsync(true);
  });
  return null;
}
function Bridge({ children }: { children: ReactNode }) {
  useInsightsQueryEvents();
  return children;
}

describe("insights query invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.insightsView).mockResolvedValue({} as never);
    vi.mocked(api.refreshStatus).mockResolvedValue([succeeded]);
  });
  afterEach(cleanup);

  it("refetches the view once per successful refresh and not merely on mount", async () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <Bridge>
          <Page />
        </Bridge>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(api.refreshStatus).toHaveBeenCalled());
    await act(async () => {});
    // 上一次刷新早已成功：挂载时不能因此再失效一次。
    expect(api.insightsView).toHaveBeenCalledTimes(1);

    const done = { ...succeeded, request_id: "manual" };
    vi.mocked(api.requestRefresh).mockImplementation(async () => {
      // 主进程在 invoke 返回前就发出了成功事件。
      events.refresh?.(done);
      return { kind: "insights", disposition: "queued", request_id: "manual", status: done };
    });
    await act(async () => {
      await handles.mutate!();
    });
    await waitFor(() => expect(api.insightsView).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(api.insightsView).toHaveBeenCalledTimes(2);
    expect(api.refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("invalidates main view, prior-period breakdown, and baseline heatmap together on refresh success (F3)", async () => {
    vi.mocked(api.agentUsageBreakdown).mockResolvedValue([]);
    vi.mocked(api.insightsHeatmap).mockResolvedValue([]);
    const client = new QueryClient();
    const viewQuery = { from: "2026-12-10", to: "2026-12-16" };
    const previousQuery = { from: "2026-12-03", to: "2026-12-09" };
    const baselineQuery = { from: "2026-12-02", to: "2026-12-16" };

    function MultiQueryPage() {
      useInsightsView(viewQuery);
      useInsightsPreviousUsage(previousQuery, false);
      useInsightsBaselineHeatmap(baselineQuery, false);
      return null;
    }

    render(
      <QueryClientProvider client={client}>
        <Bridge>
          <MultiQueryPage />
        </Bridge>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(api.insightsView).toHaveBeenCalledTimes(1);
      expect(api.agentUsageBreakdown).toHaveBeenCalledTimes(1);
      expect(api.insightsHeatmap).toHaveBeenCalledTimes(1);
    });

    act(() => {
      events.refresh?.({ ...succeeded, request_id: "refresh-2" });
    });

    await waitFor(() => {
      expect(api.insightsView).toHaveBeenCalledTimes(2);
      expect(api.agentUsageBreakdown).toHaveBeenCalledTimes(2);
      expect(api.insightsHeatmap).toHaveBeenCalledTimes(2);
    });
    expect(insightsKeys.views()).toBeTruthy();
  });

  it("suppresses period delta during staggered post-refresh fetches instead of mixing old prior period with new view (F3)", async () => {
    initializeI18n("zh-CN");
    window.localStorage.setItem(
      INSIGHTS_RANGE_STORAGE_KEY,
      JSON.stringify({ range: "30d", custom: { from: "2026-11-17", to: "2026-12-16" } }),
    );
    const makeRow = (total: number): AgentUsageBreakdown => ({
      agent: "codex",
      total_tokens: total,
      input_tokens: total,
      output_tokens: 0,
      cache_tokens: 0,
      reasoning_tokens: 0,
      session_count: 1,
      quality: "exact",
    });
    const makeView = (total: number): InsightsView => ({
      summary: {
        total_tokens: total,
        input_tokens: total,
        output_tokens: 0,
        cache_tokens: 0,
        reasoning_tokens: 0,
        session_count: 1,
        my_commits: 0,
        all_commits: 0,
        attributed_commits: 0,
        active_days: 1,
        current_streak: 1,
        longest_streak: 1,
        quality: "exact",
      },
      heatmap: [],
      agents: [makeRow(total)],
      models: [],
      workspaces: [],
      repositories: [],
      achievements: [],
      status: { running: false, providers: [] },
    });

    let resolveNextPrevious: ((rows: AgentUsageBreakdown[]) => void) | undefined;
    vi.mocked(api.insightsView)
      .mockResolvedValueOnce(makeView(100))
      .mockResolvedValueOnce(makeView(200));
    vi.mocked(api.agentUsageBreakdown)
      .mockResolvedValueOnce([makeRow(100)])
      .mockImplementationOnce(
        () =>
          new Promise<AgentUsageBreakdown[]>((resolve) => {
            resolveNextPrevious = resolve;
          }),
      );
    vi.mocked(api.insightsHeatmap).mockResolvedValue([]);

    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <Bridge>
          <InsightsPage section="overview" workspaces={[]} />
        </Bridge>
      </QueryClientProvider>,
    );

    // Initial generation 0: 100 vs 100 -> 0%.
    await waitFor(() => expect(screen.getByText(/较上期 0%/)).toBeTruthy());

    // Refresh completes -> view resolves fast to 200 while previous is still in-flight (old cache had 100).
    act(() => {
      events.refresh?.({ ...succeeded, request_id: "refresh-staggered" });
    });

    await waitFor(() => expect(api.insightsView).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.agentUsageBreakdown).toHaveBeenCalledTimes(2));
    // Must NEVER display bogus +100% by mixing gen-1 view (200) with gen-0 previous (100)!
    expect(screen.queryByText(/\+100%/)).toBeNull();

    // Once gen-1 previous resolves to 200, delta returns cleanly as 0%.
    await act(async () => {
      resolveNextPrevious?.([makeRow(200)]);
    });
    await waitFor(() => expect(screen.getByText(/较上期 0%/)).toBeTruthy());
  });
});
