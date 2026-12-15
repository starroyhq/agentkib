// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { QuotaProvider, QuotaSnapshot, QuotaWindow } from "@/core/types";
import { buildQuotaRunway, findActiveQuotaWeekDates } from "./insights-runway";
import { InsightsRunwayStrip } from "./InsightsRunwayStrip";

const NOW = Date.parse("2026-12-16T12:00:00Z");

function makeWindow(overrides: Partial<QuotaWindow> = {}): QuotaWindow {
  return {
    kind: "secondary",
    label: "Weekly",
    used_percent: 58,
    remaining_percent: 42,
    usage_known: true,
    duration_minutes: 7 * 24 * 60,
    reset_at: new Date(NOW + 5 * 86_400_000).toISOString(),
    ...overrides,
  };
}

function makeProvider(overrides: Partial<QuotaProvider> = {}): QuotaProvider {
  return {
    id: "codex",
    name: "Codex",
    enabled: true,
    windows: [makeWindow()],
    accounts: [],
    updated_at: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  };
}

function makeSnapshot(
  providers: QuotaProvider[],
  freshness: QuotaSnapshot["freshness"] = "fresh",
): QuotaSnapshot {
  return {
    schema_version: 1,
    backend: "native",
    generated_at: new Date(NOW - 60_000).toISOString(),
    fetched_at: new Date(NOW - 60_000).toISOString(),
    stale_after_seconds: 600,
    freshness,
    providers,
  };
}

describe("insights quota runway math", () => {
  it("compares elapsed time against quota used and projects exhaustion before reset", () => {
    // 2 days elapsed out of 7 (28.57% elapsed), 58% used -> pace ~2.03x -> hits 100% in ~1.45 days (< 5 days to reset).
    const runway = buildQuotaRunway(makeSnapshot([makeProvider()]), NOW);
    expect(runway.items).toHaveLength(1);
    const [item] = runway.items;
    expect(item.providerId).toBe("codex");
    expect(item.usedPercent).toBe(58);
    expect(item.timeElapsedPercent).toBeCloseTo((2 / 7) * 100, 1);
    expect(item.paceRatio).toBeGreaterThan(2);
    expect(item.willExceedBeforeReset).toBe(true);
    expect(item.msUntilExhaustion).toBeGreaterThan(0);
    expect(item.msUntilExhaustion!).toBeLessThan(5 * 86_400_000);
    expect(item.severity).toBe("warning");
  });

  it("does not project exhaustion when quota burn is on or below steady pace", () => {
    const provider = makeProvider({
      windows: [
        makeWindow({
          used_percent: 25,
          remaining_percent: 75,
          reset_at: new Date(NOW + 4 * 86_400_000).toISOString(), // 3/7 days = 42.9% elapsed
        }),
      ],
    });
    const runway = buildQuotaRunway(makeSnapshot([provider]), NOW);
    expect(runway.items[0].willExceedBeforeReset).toBe(false);
    expect(runway.items[0].severity).toBe("healthy");
  });

  it("suppresses live exhaustion projections when the quota snapshot is stale", () => {
    const provider = makeProvider({
      updated_at: new Date(NOW - 3600_000).toISOString(),
    });
    const runway = buildQuotaRunway(makeSnapshot([provider], "stale"), NOW);
    expect(runway.items[0].stale).toBe(true);
    expect(runway.items[0].willExceedBeforeReset).toBe(false);
  });

  it("skips unsupported providers and ignores disabled providers", () => {
    const runway = buildQuotaRunway(
      makeSnapshot([
        makeProvider({ id: "antigravity", name: "Antigravity" }),
        makeProvider({ id: "claude", name: "Claude Code", enabled: false }),
      ]),
      NOW,
    );
    expect(runway.items).toEqual([]);
  });

  it("derives the active weekly quota window dates for the quota-week range preset", () => {
    const dates = findActiveQuotaWeekDates(makeSnapshot([makeProvider()]), "2026-12-16", NOW);
    expect(dates).toEqual({ from: "2026-12-14", to: "2026-12-16" });
  });
});

describe("InsightsRunwayStrip", () => {
  beforeEach(() => initializeI18n("zh-CN"));
  afterEach(cleanup);

  it("hides cleanly when no supported quota data and no limited sessions exist", () => {
    const { container } = render(<InsightsRunwayStrip now={NOW} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders dual time-vs-quota progress, honest window-pace projection, limited slot, and quota link", () => {
    const onOpenQuota = vi.fn();
    render(
      <InsightsRunwayStrip
        snapshot={makeSnapshot([makeProvider()])}
        now={NOW}
        limitedSessionCount={2}
        onOpenQuota={onOpenQuota}
      />,
    );
    expect(screen.getByText(tr("insights.runway.title"))).toBeTruthy();
    expect(screen.getByText(/Codex/)).toBeTruthy();
    expect(screen.getByText("已用 58%")).toBeTruthy();
    expect(screen.getByText("时间已过 29% · 额度已用 58%")).toBeTruthy();
    expect(screen.getByText(/按本窗均速预计.*触顶/)).toBeTruthy();
    expect(screen.getByText(tr("insights.runway.limitedSessions", { count: 2 }))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: tr("insights.runway.openQuota") }));
    expect(onOpenQuota).toHaveBeenCalledWith("codex");
  });
});
