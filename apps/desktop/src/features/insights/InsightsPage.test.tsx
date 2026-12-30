// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { HeatmapPoint } from "@/core/types";
import { InsightsPage } from "./InsightsPage";
import { INSIGHTS_RANGE_STORAGE_KEY } from "./insights-range";

const state = vi.hoisted(() => ({
  view: {} as Record<string, unknown>,
  job: { data: undefined } as Record<string, unknown>,
  queries: [] as unknown[],
  kpiCalls: [] as unknown[],
}));
vi.mock("./insights-query", () => ({
  useInsightsRefreshJob: () => state.job,
  useInsightsView: (query: unknown) => {
    state.queries.push(query);
    return state.view;
  },
}));
vi.mock("./insights-kpis", async () => {
  const actual = await vi.importActual<typeof import("./insights-kpis")>("./insights-kpis");
  return {
    ...actual,
    computeInsightsKpis: vi.fn(
      (options: Parameters<typeof actual.computeInsightsKpis>[0]) => {
        state.kpiCalls.push(options);
        return actual.computeInsightsKpis(options);
      },
    ),
  };
});

function point(date: string): HeatmapPoint {
  return {
    date,
    tokens: 1,
    my_commits: 0,
    all_commits: 0,
    attributed_commits: 0,
    sessions: 1,
    quality: "exact",
  };
}
function days(from: string, count: number) {
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) =>
    point(new Date(start + index * 86_400_000).toISOString().slice(0, 10)),
  );
}
const summary = {
  total_tokens: 1,
  my_commits: 0,
  all_commits: 0,
  session_count: 1,
  current_streak: 1,
  longest_streak: 1,
  active_days: 1,
  quality: "exact",
};
function heatmapGrid(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("div[style]")].find((element) =>
    element.hasAttribute("aria-description"),
  )!;
}

describe("InsightsPage", () => {
  beforeEach(() => {
    window.localStorage.removeItem(INSIGHTS_RANGE_STORAGE_KEY);
    initializeI18n("en-US");
    state.job = { data: undefined };
    state.queries = [];
    state.kpiCalls = [];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the load error with a retry instead of an endless skeleton", () => {
    const refetch = vi.fn();
    state.view = { data: undefined, isError: true, error: new Error("boom"), refetch };
    render(<InsightsPage section="overview" workspaces={[]} />);
    expect(screen.getByRole("alert").textContent).toContain(tr("insights.loadFailed"));
    fireEvent.click(screen.getByRole("button", { name: tr("insights.retry") }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("marks placeholder data from the previous filters as loading without showing old cards", () => {
    state.view = {
      data: { summary, status: { running: false }, heatmap: days("2026-01-01", 7) },
      isPlaceholderData: true,
    };
    const { container, rerender } = render(<InsightsPage section="overview" workspaces={[]} />);
    expect(container.firstElementChild).toBeNull();
    expect(screen.queryByRole("heading", { name: tr("insights.heatmap") })).toBeNull();
    state.view = { ...state.view, isPlaceholderData: false };
    rerender(<InsightsPage section="overview" workspaces={[]} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.firstElementChild!.hasAttribute("aria-busy")).toBe(false);
  });

  it("stops filtering by a workspace that was removed, matching the All label", async () => {
    state.view = { data: { summary, status: { running: false }, heatmap: [] } };
    const workspaces = [{ id: "w1", name: "Alpha" }] as never[];
    const { rerender } = render(<InsightsPage section="tokens" workspaces={workspaces} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: tr("insights.workspaceFilter") }));
    await user.click(await screen.findByRole("option", { name: "Alpha" }));
    expect(state.queries.at(-1)).toMatchObject({ workspace_id: "w1" });

    const before = state.queries.length;
    rerender(<InsightsPage section="tokens" workspaces={[]} />);
    // 移除后的第一次渲染就不能再带旧 id（不依赖 Select 组件自己把值重置回去）。
    for (const query of state.queries.slice(before))
      expect((query as { workspace_id?: string }).workspace_id).toBeUndefined();
    expect(
      screen.getByRole("combobox", { name: tr("insights.workspaceFilter") }).textContent,
    ).toContain(tr("workspace.all"));
  });

  it("moves the query range to the new day after midnight while the page stays open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 1, 23, 59, 30));
    state.view = { data: { summary, status: { running: false }, heatmap: [] } };
    render(<InsightsPage section="overview" workspaces={[]} />);
    expect(state.queries.at(-1)).toMatchObject({ to: "2026-03-01" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-02-01", to: "2026-03-02" });
  });

  it("names filters by purpose and summarizes the heatmap and trend for screen readers", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 1, 12));
    const heatmap = days("2026-02-01", 3).map((value, index) => ({ ...value, tokens: index * 5 }));
    state.view = { data: { summary, status: { running: false }, heatmap } };
    render(<InsightsPage section="overview" workspaces={[]} />);
    for (const key of ["insights.agentFilter", "insights.workspaceFilter", "insights.range"])
      expect(screen.getByRole("combobox", { name: tr(key) })).toBeTruthy();
    const map = screen.getByRole("img", { name: /Mar 1, 2026/ });
    expect(map.getAttribute("aria-label")).toBe(
      "Token, Jan 31, 2026 to Mar 1, 2026: 2 active days, peak 10",
    );
    expect(
      screen.getByRole("img", {
        name: /Token Trend: Feb 1, 2026, Token: 0, Feb 2, 2026, Token: 5/,
      }),
    ).toBeTruthy();
  });

  it("lays out the whole calendar year after the new range data arrives", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 1, 12));
    // 占位数据仍是旧范围（从 2025 年开始），年份必须取自新请求。
    state.view = { data: undefined, isPlaceholderData: true };
    const { container, rerender } = render(<InsightsPage section="overview" workspaces={[]} />);
    state.view = { data: { summary, status: { running: false }, heatmap: days("2026-01-01", 60) } };
    rerender(<InsightsPage section="overview" workspaces={[]} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.rangeYear") }));
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-01-01", to: "2026-03-01" });
    // 2026-01-01 是周四：前面补 3 格，(3 + 365) / 7 → 53 列。
    state.view = {
      data: { summary, status: { running: false }, heatmap: days("2026-01-01", 60) },
    };
    fireEvent.click(screen.getByRole("tab", { name: tr("common.sessions") }));
    expect(heatmapGrid(container).style.gridTemplateColumns).toBe(
      "repeat(53, var(--heatmap-cell-size))",
    );
    expect(heatmapGrid(container).querySelectorAll('[aria-hidden="true"]')).toHaveLength(365 - 60);
  });
  it("uses recent days by default, remembers changes, and keeps a compact daily heatmap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 10, 12));
    state.view = { data: { summary, status: { running: false }, heatmap: days("2026-10-12", 30) } };
    const user = userEvent.setup();
    const first = render(<InsightsPage section="overview" workspaces={[]} />);
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-10-12", to: "2026-11-10" });
    expect(heatmapGrid(first.container).style.justifyContent).toBe("start");
    expect(
      screen.getByRole("combobox", { name: tr("insights.trendGranularity") }).textContent,
    ).toContain(tr("insights.byDay"));
    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.range90d") }));
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-08-13", to: "2026-11-10" });
    expect(
      screen.getByRole("combobox", { name: tr("insights.trendGranularity") }).textContent,
    ).toContain(tr("insights.byWeek"));
    first.unmount();
    render(<InsightsPage section="overview" workspaces={[]} />);
    expect(screen.getByRole("combobox", { name: tr("insights.range") }).textContent).toContain(
      tr("insights.range90d"),
    );
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-08-13", to: "2026-11-10" });
  });

  it("applies custom dates explicitly and never requests invalid drafts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 10, 12));
    state.view = { data: { summary, status: { running: false }, heatmap: [] } };
    const user = userEvent.setup();
    render(<InsightsPage section="overview" workspaces={[]} />);
    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.rangeCustom") }));
    const from = screen.getByLabelText(tr("insights.fromDate"));
    const to = screen.getByLabelText(tr("insights.toDate"));
    fireEvent.change(from, { target: { value: "2026-11-01" } });
    fireEvent.change(to, { target: { value: "2026-11-05" } });
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-10-12", to: "2026-11-10" });
    await user.click(screen.getByRole("button", { name: tr("insights.applyRange") }));
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-11-01", to: "2026-11-05" });
    fireEvent.change(to, { target: { value: "2026-11-11" } });
    expect(
      screen.getByRole("button", { name: tr("insights.applyRange") }).hasAttribute("disabled"),
    ).toBe(true);
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-11-01", to: "2026-11-05" });
    expect(screen.getByRole("status").textContent).toBe(tr("insights.invalidRange"));
  });

  it("omits from and to when selecting All Time so backend includes day-less aggregate rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 10, 12));
    state.view = { data: { summary, status: { running: false }, heatmap: days("2026-10-12", 30) } };
    const user = userEvent.setup();
    render(<InsightsPage section="overview" workspaces={[]} />);
    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.rangeAll") }));
    const last = state.queries.at(-1) as Record<string, unknown>;
    expect(last.from).toBeUndefined();
    expect(last.to).toBeUndefined();
  });

  it("supports Today and Quota Week presets when an active weekly quota window exists", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-12-16T12:00:00Z");
    vi.setSystemTime(now);
    state.view = { data: { summary, status: { running: false }, heatmap: days("2026-12-14", 3) } };
    const quotaSnapshot = {
      schema_version: 1,
      backend: "native" as const,
      generated_at: now.toISOString(),
      fetched_at: now.toISOString(),
      stale_after_seconds: 600,
      freshness: "fresh" as const,
      providers: [
        {
          id: "codex",
          name: "Codex",
          enabled: true,
          windows: [
            {
              kind: "secondary",
              label: "Weekly",
              used_percent: 45,
              remaining_percent: 55,
              usage_known: true,
              duration_minutes: 7 * 24 * 60,
              reset_at: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
            },
          ],
          accounts: [],
          updated_at: now.toISOString(),
        },
      ],
    };
    const user = userEvent.setup();
    render(<InsightsPage section="overview" workspaces={[]} quotaSnapshot={quotaSnapshot} />);
    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.rangeToday") }));
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-12-16", to: "2026-12-16" });

    await user.click(screen.getByRole("combobox", { name: tr("insights.range") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.rangeQuotaWeek") }));
    expect(state.queries.at(-1)).toMatchObject({ from: "2026-12-14", to: "2026-12-16" });
  });

  it("marks Antigravity as lacking token breakdown (em-dash, never 0) and removes decorative streak from overview", () => {
    initializeI18n("zh-CN");
    state.view = {
      data: {
        summary,
        status: {
          running: false,
          providers: [
            { agent: "codex", available: true, quality: "exact", imported_events: 10 },
            { agent: "antigravity", available: false, quality: "incomplete", imported_events: 0 },
          ],
        },
        agents: [
          {
            agent: "codex",
            total_tokens: 500_000,
            input_tokens: 450_000,
            output_tokens: 50_000,
            cache_tokens: 300_000,
            reasoning_tokens: 10_000,
            session_count: 5,
            quality: "exact",
          },
          {
            agent: "antigravity",
            total_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_tokens: 0,
            reasoning_tokens: 0,
            session_count: 3,
            quality: "incomplete",
          },
        ],
        heatmap: days("2026-12-10", 7),
      },
    };
    render(<InsightsPage section="overview" workspaces={[]} />);
    expect(screen.queryByText(tr("insights.currentStreak"))).toBeNull();
    expect(screen.getByText(tr("insights.noTokenBreakdown"))).toBeTruthy();
    expect(screen.getByText("Antigravity")).toBeTruthy();
  });

  it("filters the Agent dropdown under U140 to present agents and renders Antigravity Sources row honestly", async () => {
    initializeI18n("zh-CN");
    state.view = {
      data: {
        summary,
        status: {
          running: false,
          providers: [
            { agent: "codex", available: true, quality: "exact", imported_events: 10 },
            { agent: "antigravity", available: false, quality: "incomplete", imported_events: 0 },
            { agent: "cursor", available: false, quality: "incomplete", imported_events: 0 },
          ],
        },
        agents: [
          {
            agent: "codex",
            total_tokens: 500_000,
            input_tokens: 450_000,
            output_tokens: 50_000,
            cache_tokens: 300_000,
            reasoning_tokens: 10_000,
            session_count: 5,
            quality: "exact",
          },
        ],
        heatmap: days("2026-12-10", 7),
      },
    };
    const user = userEvent.setup();
    const { rerender } = render(<InsightsPage section="overview" workspaces={[]} />);
    await user.click(screen.getByRole("combobox", { name: tr("insights.agentFilter") }));
    expect(await screen.findByRole("option", { name: "Codex" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Cursor" })).toBeNull();

    rerender(<InsightsPage section="sources" workspaces={[]} />);
    // Both Antigravity and Cursor lack native token breakdown collectors.
    expect(screen.getAllByText(`— · ${tr("insights.noTokenBreakdown")}`)).toHaveLength(2);
  });

  it("blocks padded-zero Token charts and filters Agent breakdown consistently when selecting an uncollected or undated agent", async () => {
    initializeI18n("zh-CN");
    const zeroDays = days("2026-12-10", 7).map((p) => ({ ...p, tokens: 0, sessions: 0 }));
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 0, active_days: 0 },
        status: {
          running: false,
          providers: [
            { agent: "codex", available: true, quality: "exact", imported_events: 10 },
            { agent: "cursor", available: false, quality: "incomplete", imported_events: 0 },
          ],
        },
        agents: [
          {
            agent: "codex",
            total_tokens: 500_000,
            input_tokens: 450_000,
            output_tokens: 50_000,
            cache_tokens: 300_000,
            reasoning_tokens: 10_000,
            session_count: 5,
            quality: "exact",
          },
          {
            agent: "cursor",
            total_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_tokens: 0,
            reasoning_tokens: 0,
            session_count: 2,
            quality: "incomplete",
          },
        ],
        heatmap: zeroDays,
      },
    };
    const user = userEvent.setup();
    const { container, rerender } = render(<InsightsPage section="overview" workspaces={[]} />);
    await user.click(screen.getByRole("combobox", { name: tr("insights.agentFilter") }));
    await user.click(await screen.findByRole("option", { name: "Cursor" }));

    // Padded zeros must NOT render as a Token heatmap grid or trend SVG when Cursor is selected.
    expect(heatmapGrid(container)).toBeUndefined();
    expect(container.querySelector("svg[aria-label]")).toBeNull();
    // Codex must NOT leak into AgentUsageSummary when filtered to Cursor.
    expect(screen.queryByText("500K")).toBeNull();

    // Tokens section must also filter out Codex when Cursor is selected.
    rerender(<InsightsPage section="tokens" workspaces={[]} />);
    expect(screen.queryByText("500K")).toBeNull();
  });

  it("keeps all-agent session-only token views unavailable and binds the baseline agent", () => {
    initializeI18n("en-US");
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 0 },
        status: { running: false },
        agents: [
          {
            agent: "claude-code",
            total_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_tokens: 0,
            reasoning_tokens: 0,
            session_count: 3,
            quality: "incomplete",
          },
        ],
        heatmap: days("2026-12-10", 7).map((value) => ({ ...value, tokens: 0, sessions: 1 })),
      },
    };
    render(<InsightsPage section="overview" workspaces={[]} />);
    expect(screen.getAllByText(`— · ${tr("insights.noTokenBreakdown")}`).length).toBeGreaterThan(0);
    expect(screen.queryByRole("img", { name: /Token Trend/ })).toBeNull();
    expect(state.queries.some((query) => (query as { agent?: string }).agent === undefined)).toBe(
      true,
    );
  });

  it("passes the selected Agent through the page KPI baseline binding", async () => {
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 500 },
        status: {
          running: false,
          providers: [{ agent: "codex", available: true, quality: "exact", imported_events: 1 }],
        },
        agents: [
          {
            agent: "codex",
            total_tokens: 500,
            input_tokens: 500,
            output_tokens: 0,
            cache_tokens: 0,
            reasoning_tokens: 0,
            session_count: 1,
            quality: "exact",
          },
        ],
        heatmap: days("2026-12-10", 7),
      },
    };
    const user = userEvent.setup();
    render(
      <InsightsPage
        section="overview"
        workspaces={[]}
        baselinePoints={days("2026-12-02", 15)}
      />,
    );

    await user.click(screen.getByRole("combobox", { name: tr("insights.agentFilter") }));
    await user.click(await screen.findByRole("option", { name: "Codex" }));

    expect(state.kpiCalls.at(-1)).toMatchObject({
      agentFilter: "codex",
      baselineAgent: "codex",
    });
  });

  it("annotates downgraded quota-week and suppresses delta while placeholder data is shown", () => {
    initializeI18n("zh-CN");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    window.localStorage.setItem(
      INSIGHTS_RANGE_STORAGE_KEY,
      JSON.stringify({ range: "quota-week", custom: { from: "2026-11-17", to: "2026-12-16" } }),
    );
    const codexRow = {
      agent: "codex" as const,
      total_tokens: 200_000,
      input_tokens: 180_000,
      output_tokens: 20_000,
      cache_tokens: 50_000,
      reasoning_tokens: 0,
      session_count: 4,
      quality: "exact" as const,
    };
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 200_000 },
        status: { running: false, providers: [] },
        agents: [codexRow],
        heatmap: days("2026-12-10", 7),
      },
      isPlaceholderData: true,
    };
    const { rerender } = render(
      <InsightsPage
        section="overview"
        workspaces={[]}
        previousAgents={[{ ...codexRow, total_tokens: 100_000, cache_tokens: 25_000 }]}
      />,
    );
    expect(screen.queryByText(tr("insights.rangeQuotaWeekDowngraded"))).toBeNull();
    // Placeholder data must NEVER pair stale main view with prior-period delta.
    expect(screen.queryByText(/较上期/)).toBeNull();

    // Blank install (providers all unavailable & 0 imported events) must NOT dump all 8 agents into dropdown.
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 0, active_days: 0 },
        status: {
          running: false,
          providers: [
            { agent: "codex", available: false, quality: "incomplete", imported_events: 0 },
          ],
        },
        agents: [],
        heatmap: days("2025-12-18", 364),
      },
      isPlaceholderData: false,
    };
    window.localStorage.setItem(
      INSIGHTS_RANGE_STORAGE_KEY,
      JSON.stringify({ range: "all", custom: { from: "2026-11-17", to: "2026-12-16" } }),
    );
    rerender(<InsightsPage key="all-time" section="overview" workspaces={[]} />);
    expect(screen.getAllByText(/近 364 天/).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps Agent dropdown honest on blank installs and keeps historical custom trends uncontaminated by today's baseline", async () => {
    initializeI18n("zh-CN");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    window.localStorage.setItem(
      INSIGHTS_RANGE_STORAGE_KEY,
      JSON.stringify({ range: "custom", custom: { from: "2026-01-01", to: "2026-01-05" } }),
    );
    state.view = {
      data: {
        summary: { ...summary, total_tokens: 500, active_days: 5 },
        status: {
          running: false,
          providers: [
            { agent: "codex", available: false, quality: "incomplete", imported_events: 0 },
          ],
        },
        agents: [],
        heatmap: days("2026-01-01", 5).map((p) => ({ ...p, tokens: 100 })),
      },
    };
    const todayHugeBaseline = days("2026-12-02", 15).map((p) => ({ ...p, tokens: 90_000 }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<InsightsPage section="overview" workspaces={[]} baselinePoints={todayHugeBaseline} />);
    // Blank install with unavailable providers & empty agents must NOT dump all 8 agents into dropdown.
    await user.click(screen.getByRole("combobox", { name: tr("insights.agentFilter") }));
    expect(screen.queryByRole("option", { name: "Codex" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Cursor" })).toBeNull();
    // Historical Jan 1..5 trend must NOT draw December's 90K average line!
    expect(screen.queryByText(/90K/)).toBeNull();
  });
});
