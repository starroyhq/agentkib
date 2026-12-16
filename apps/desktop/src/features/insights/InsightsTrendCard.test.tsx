// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { HeatmapPoint } from "@/core/types";
import { TokenTrendCard } from "./InsightsComponents";

const point = (date: string, tokens: number): HeatmapPoint => ({
  date,
  tokens,
  my_commits: 0,
  all_commits: 0,
  attributed_commits: 0,
  sessions: 0,
  quality: "exact",
});
describe("Insights trend details", () => {
  beforeEach(() => initializeI18n("en-US"));
  afterEach(cleanup);
  it("exposes exact daily values on hover and keyboard focus without permanent dots", () => {
    const { container } = render(
      <TokenTrendCard
        points={[point("2026-11-01", 0), point("2026-11-02", 100), point("2026-11-03", 20)]}
        metric="tokens"
        metricLabel="Token"
        granularity="day"
      />,
    );
    expect(container.querySelector('path[stroke-width="2.25"]')?.getAttribute("d")).toContain(
      " C ",
    );
    expect(container.querySelector('path[stroke-width="2.25"]')).toBeTruthy();
    const first = screen.getByRole("img", { name: "Nov 1, 2026, Token: 0" });
    const second = screen.getByRole("img", { name: "Nov 2, 2026, Token: 100" });
    expect(container.querySelectorAll('circle[style="opacity: 0;"]')).toHaveLength(3);
    fireEvent.mouseEnter(second);
    expect(screen.getByRole("tooltip").textContent).toBe("Nov 2, 2026, Token: 100");
    fireEvent.focus(first);
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(second);
    expect(screen.getByRole("tooltip").textContent).toContain("100");
    fireEvent.keyDown(second, { key: "End" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Nov 3, 2026, Token: 20");
    fireEvent.blur(document.activeElement!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
  it("keeps missing dates disconnected and allows daily detail from weekly aggregation", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <TokenTrendCard
        points={[point("2026-11-01", 10), point("2026-11-03", 30), point("2026-11-04", 40)]}
        metric="tokens"
        metricLabel="Token"
        granularity="week"
      />,
    );
    await user.click(screen.getByRole("combobox", { name: tr("insights.trendGranularity") }));
    await user.click(await screen.findByRole("option", { name: tr("insights.byDay") }));
    const path = container.querySelector('path[stroke-width="2.25"]')!.getAttribute("d")!;
    expect(path.match(/M /g)).toHaveLength(2);
    expect(screen.queryByRole("img", { name: "Nov 2, 2026, Token: 0" })).toBeNull();
    expect(screen.getByRole("img", { name: "Nov 3, 2026, Token: 30" })).toBeTruthy();
  });

  it("renders Y-axis ticks, 14-day baseline, crosshair, no preserveAspectRatio distortion, and dashed trailing partial week", () => {
    initializeI18n("zh-CN");
    // 2026-11-02 (Mon) .. 2026-11-18 (Wed): 2 full weeks + 3-day trailing partial week (3/7 days).
    const seriesDays = Array.from({ length: 17 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 10, 2 + index)).toISOString().slice(0, 10);
      return point(date, 10_000);
    });
    const { container } = render(
      <TokenTrendCard
        points={seriesDays}
        metric="tokens"
        metricLabel="Token"
        granularity="week"
        today="2026-11-18"
      />,
    );
    const svg = container.querySelector("svg")!;
    // Must not distort geometry with preserveAspectRatio="none".
    expect(svg.getAttribute("preserveAspectRatio")).not.toBe("none");
    // Left Y-axis ticks must render numeric labels.
    expect(container.querySelectorAll("[data-trend-yaxis-tick]").length).toBeGreaterThanOrEqual(2);
    // 14-day average baseline line must render.
    expect(container.querySelector("[data-trend-baseline]")).toBeTruthy();
    // Trailing incomplete week must render as a dashed segment and annotate 本周至今（3/7 天）.
    const partialPath = container.querySelector('path[data-trend-partial="true"]');
    expect(partialPath).toBeTruthy();
    expect(partialPath?.getAttribute("stroke-dasharray")).toBeTruthy();
    expect(screen.getByText(/本周至今（3\/7 天）/)).toBeTruthy();
    // Hovering a point reveals the vertical crosshair line.
    const partialTarget = screen.getByRole("img", {
      name: /^2026年11月16日.*本周至今（3\/7 天）/,
    });
    fireEvent.mouseEnter(partialTarget);
    expect(container.querySelector('[data-trend-crosshair="true"]')).toBeTruthy();
    expect(screen.getByRole("tooltip").textContent).toContain("本周至今（3/7 天）");
  });

  it("uses neutral partial-bucket labels for historical custom ranges not ending today and renders month-scaled baseline", () => {
    initializeI18n("zh-CN");
    // 2026-01-01 .. 2026-02-14 (Jan=31d full, Feb=14/28d partial), today is 2026-12-16.
    const historicalDays = Array.from({ length: 45 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
      return point(date, 1000);
    });
    const { container } = render(
      <TokenTrendCard
        points={historicalDays}
        metric="tokens"
        metricLabel="Token"
        granularity="month"
        today="2026-12-16"
      />,
    );
    expect(container.querySelector('path[data-trend-baseline="true"]')).toBeTruthy();
    expect(screen.getByText(/月内已含（14\/28 天）/)).toBeTruthy();
    expect(screen.queryByText(/本月至今/)).toBeNull();
  });

  it("annotates leading partial week and uses neutral label for clipped-start week ending today", () => {
    initializeI18n("zh-CN");
    // 2026-12-09 (Wed) .. 2026-12-16 (Wed): leading 5/7 week + trailing 3/7 week.
    const midWeekSpan = Array.from({ length: 8 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 11, 9 + index)).toISOString().slice(0, 10);
      return point(date, 1000);
    });
    const { rerender } = render(
      <TokenTrendCard
        points={midWeekSpan}
        metric="tokens"
        metricLabel="Token"
        granularity="week"
        today="2026-12-16"
      />,
    );
    expect(screen.getByRole("img", { name: /^2026年12月9日.*周内已含（5\/7 天）/ })).toBeTruthy();
    expect(screen.getByRole("img", { name: /^2026年12月14日.*本周至今（3\/7 天）/ })).toBeTruthy();

    // 2026-12-09 (Wed) .. 2026-12-13 (Sun) ending today (Sun): Mon-Tue were clipped off, NOT "本周至今"!
    const clippedCurrentWeek = Array.from({ length: 5 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 11, 9 + index)).toISOString().slice(0, 10);
      return point(date, 1000);
    });
    rerender(
      <TokenTrendCard
        points={clippedCurrentWeek}
        metric="tokens"
        metricLabel="Token"
        granularity="week"
        today="2026-12-13"
      />,
    );
    expect(screen.queryByText(/本周至今/)).toBeNull();
    expect(screen.getByText(/周内已含（5\/7 天）/)).toBeTruthy();
  });

  it("re-attaches ResizeObserver when transitioning from empty to data and tracks narrow widths down to 80px", () => {
    initializeI18n("en-US");
    let observerCallback: ResizeObserverCallback | undefined;
    let observedTarget: Element | null = null;
    let currentWidth = 1000;
    class MockRO implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe(target: Element) {
        observedTarget = target;
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockRO);
    try {
      const { container, rerender } = render(
        <TokenTrendCard points={[]} metric="tokens" metricLabel="Token" granularity="day" />,
      );
      expect(observedTarget).toBeNull();

      rerender(
        <TokenTrendCard
          points={[point("2026-11-01", 10), point("2026-11-02", 20)]}
          metric="tokens"
          metricLabel="Token"
          granularity="day"
        />,
      );
      expect(observedTarget).not.toBeNull();
      Object.defineProperty(observedTarget!, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ width: currentWidth, height: 170 }),
      });

      // Shrink from 1000px to 80px -> viewBox must update to 0 0 80 170 so Y-axis/SVG/tooltip stay aligned.
      currentWidth = 80;
      act(() => {
        observerCallback?.([], {} as ResizeObserver);
      });
      expect(container.querySelector('svg[role="group"]')?.getAttribute("viewBox")).toBe(
        "0 0 80 170",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
