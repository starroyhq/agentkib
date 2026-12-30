// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { QuotaProvider, QuotaSnapshot, QuotaWindow } from "@/core/types";
import { buildQuotaRunway, findActiveQuotaWeekDates, quotaClockHorizon } from "./insights-runway";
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

  it("does not treat a 24-hour quota window as a quota week", () => {
    const daily = makeWindow({
      label: "Daily",
      duration_minutes: 24 * 60,
      reset_at: new Date(NOW + 12 * 60 * 60_000).toISOString(),
    });
    expect(
      findActiveQuotaWeekDates(
        makeSnapshot([makeProvider({ windows: [daily] })]),
        "2026-12-16",
        NOW,
      ),
    ).toBeUndefined();
  });
  it("prioritizes an active 5h window projected to hit limit in 15m over a healthy 7d window (F4)", () => {
    const short5h = makeWindow({
      kind: "primary",
      label: "5h",
      used_percent: 80,
      remaining_percent: 20, // above 15% threshold!
      duration_minutes: 300,
      // 60m elapsed out of 300m (20%), 80% used -> 15m left to cap!
      reset_at: new Date(NOW + 240 * 60_000).toISOString(),
    });
    const weekly7d = makeWindow({
      kind: "secondary",
      label: "Weekly",
      used_percent: 20,
      remaining_percent: 80,
      duration_minutes: 7 * 24 * 60,
      reset_at: new Date(NOW + 3.5 * 86_400_000).toISOString(),
    });
    const provider = makeProvider({
      windows: [weekly7d, short5h],
      updated_at: new Date(NOW).toISOString(),
    });
    const runway = buildQuotaRunway(makeSnapshot([provider]), NOW);
    expect(runway.items[0].windowLabel).toBe("5h");
    expect(runway.items[0].willExceedBeforeReset).toBe(true);
    expect(runway.items[0].msUntilExhaustion).toBeCloseTo(15 * 60_000, -3);
  });

  it("never labels 1.125x pace or <2% elapsed as on-track to clear reset (F4)", () => {
    initializeI18n("zh-CN");
    // 7d window: 80% elapsed, 90% used -> 1.125x pace (below 1.15 alert, but WILL hit cap ~18.7h before reset).
    const abovePace = makeWindow({
      used_percent: 90,
      remaining_percent: 10,
      duration_minutes: 7 * 24 * 60,
      reset_at: new Date(NOW + 0.2 * 7 * 86_400_000).toISOString(),
    });
    const providerAbove = makeProvider({
      windows: [abovePace],
      updated_at: new Date(NOW).toISOString(),
    });
    const { rerender } = render(
      <InsightsRunwayStrip snapshot={makeSnapshot([providerAbove])} now={NOW} />,
    );
    expect(screen.queryByText(/按当前节奏可平稳至重置/)).toBeNull();

    // <2% elapsed (5m into 5h window): insufficient data, NOT on-track!
    const earlyWindow = makeWindow({
      kind: "primary",
      label: "5h",
      used_percent: 10,
      remaining_percent: 90,
      duration_minutes: 300,
      reset_at: new Date(NOW + 295 * 60_000).toISOString(),
    });
    rerender(
      <InsightsRunwayStrip
        snapshot={makeSnapshot([
          makeProvider({ windows: [earlyWindow], updated_at: new Date(NOW).toISOString() }),
        ])}
        now={NOW}
      />,
    );
    expect(screen.queryByText(/按当前节奏可平稳至重置/)).toBeNull();
  });

  it("anchors pace and projected exhaustion timestamp to sample time instead of decaying with wall clock (F4)", () => {
    const sampleAt = NOW;
    const windowStart = sampleAt - 60 * 60_000;
    const resetAt = windowStart + 300 * 60_000; // 5h window, 60m elapsed (20%) at sampleAt
    const win = makeWindow({
      kind: "primary",
      label: "5h",
      used_percent: 25, // 25% / 20% = 1.25x at sample time; ETA = sampleAt + 180m
      remaining_percent: 75,
      duration_minutes: 300,
      reset_at: new Date(resetAt).toISOString(),
    });
    const snapshot: QuotaSnapshot = {
      schema_version: 1,
      backend: "native",
      generated_at: new Date(sampleAt).toISOString(),
      fetched_at: new Date(sampleAt).toISOString(),
      stale_after_seconds: 900, // 15m TTL
      freshness: "fresh",
      providers: [makeProvider({ windows: [win], updated_at: new Date(sampleAt).toISOString() })],
    };

    const laterNow = sampleAt + 14 * 60_000; // 14 minutes later, still fresh!
    const runway = buildQuotaRunway(snapshot, laterNow);
    expect(runway.items[0].paceRatio).toBeCloseTo(1.25, 2);
    expect(runway.items[0].willExceedBeforeReset).toBe(true);
    expect(runway.items[0].projectedExhaustAtMs).toBeCloseTo(sampleAt + 180 * 60_000, -3);
    expect(runway.items[0].msUntilExhaustion).toBeCloseTo(166 * 60_000, -3);
  });

  it("marks past-reset 100% windows as reset-elapsed instead of active exhausted and prefers fresh windows (F4)", () => {
    initializeI18n("zh-CN");
    const pastResetExhausted = makeWindow({
      kind: "primary",
      label: "5h",
      used_percent: 100,
      remaining_percent: 0,
      duration_minutes: 300,
      reset_at: new Date(NOW - 60_000).toISOString(),
    });
    const activeWeekly = makeWindow({
      kind: "secondary",
      label: "Weekly",
      used_percent: 40,
      remaining_percent: 60,
      duration_minutes: 7 * 24 * 60,
      reset_at: new Date(NOW + 4 * 86_400_000).toISOString(),
    });
    // Past-reset 100% window must NOT shadow an active fresh window on the same provider.
    const mixed = buildQuotaRunway(
      makeSnapshot([
        makeProvider({
          windows: [pastResetExhausted, activeWeekly],
          updated_at: new Date(NOW - 30_000).toISOString(),
        }),
      ]),
      NOW,
    );
    expect(mixed.items[0].windowLabel).toBe("Weekly");

    // When only a past-reset 100% window exists, it must NOT render "额度已触顶" as live fact.
    render(
      <InsightsRunwayStrip
        snapshot={makeSnapshot([
          makeProvider({
            windows: [pastResetExhausted],
            updated_at: new Date(NOW - 30_000).toISOString(),
          }),
        ])}
        now={NOW}
      />,
    );
    expect(screen.queryByText(/额度已触顶/)).toBeNull();
  });

  it("binds quota-week lookup to the selected agent and ignores stale windows", () => {
    const claude = makeProvider({
      id: "claude",
      name: "Claude Code",
      windows: [
        makeWindow({
          remaining_percent: 10,
          used_percent: 90,
          reset_at: new Date(NOW + 3 * 86_400_000).toISOString(),
        }),
      ],
      updated_at: new Date(NOW - 30_000).toISOString(),
    });
    const codexStale = makeProvider({
      id: "codex",
      name: "Codex",
      windows: [makeWindow({ reset_at: new Date(NOW + 5 * 86_400_000).toISOString() })],
      updated_at: new Date(NOW - 3600_000).toISOString(),
    });
    // Filtering by codex must NOT pick Claude's window, and must ignore stale Codex window.
    expect(
      findActiveQuotaWeekDates(makeSnapshot([claude, codexStale]), "2026-12-16", NOW, "codex"),
    ).toBeUndefined();
  });

  it("picks the earliest upcoming reset, stale expiry, or projected exhaustion in quotaClockHorizon and flags past-ETA pending refresh (F4)", () => {
    const earlyReset = NOW + 15_000;
    const lateReset = NOW + 5 * 86_400_000;
    const providerA = makeProvider({
      id: "codex",
      name: "Codex",
      windows: [makeWindow({ reset_at: new Date(earlyReset).toISOString() })],
      updated_at: new Date(NOW - 580_000).toISOString(), // stale in 20s (TTL 600s)
    });
    const providerB = makeProvider({
      id: "claude",
      name: "Claude Code",
      windows: [makeWindow({ reset_at: new Date(lateReset).toISOString() })],
      updated_at: new Date(NOW - 10_000).toISOString(), // stale in 590s
    });
    const horizon = quotaClockHorizon(makeSnapshot([providerA, providerB]), NOW);
    expect(horizon.resetAt).toBe(earlyReset);
    expect(horizon.staleAt).toBe(NOW + 20_000);
    expect(horizon.nextTransitionAt).toBe(earlyReset);

    // 5h window at min 60 with 80% used -> projected hit at min 75; at min 76 (still fresh under 20m TTL) -> projected-hit-pending!
    const sampleAt = NOW;
    const win = makeWindow({
      kind: "primary",
      label: "5h",
      used_percent: 80,
      remaining_percent: 20,
      duration_minutes: 300,
      reset_at: new Date(sampleAt + 240 * 60_000).toISOString(),
    });
    const snap: QuotaSnapshot = {
      schema_version: 1,
      backend: "native",
      generated_at: new Date(sampleAt).toISOString(),
      fetched_at: new Date(sampleAt).toISOString(),
      stale_after_seconds: 1200,
      freshness: "fresh",
      providers: [makeProvider({ windows: [win], updated_at: new Date(sampleAt).toISOString() })],
    };
    const pastEta = buildQuotaRunway(snap, sampleAt + 16 * 60_000);
    expect(pastEta.items[0].status).toBe("projected-hit-pending");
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
