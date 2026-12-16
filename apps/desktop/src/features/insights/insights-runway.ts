import type { QuotaProvider, QuotaSnapshot } from "@/core/types";
import {
  flattenQuotaWindows,
  isQuotaProviderSupported,
  quotaFreshness,
  quotaRemaining,
  quotaSample,
  quotaSeverity,
  type QuotaDisplayWindow,
  type QuotaSeverity,
} from "@/features/quota/quota";
import { localDate, type InsightsDates } from "./insights-range";

export interface QuotaRunwayItem {
  providerId: string;
  providerName: string;
  accountLabel?: string;
  windowLabel: string;
  windowKind: string;
  usedPercent: number;
  remainingPercent: number;
  timeElapsedPercent: number | null;
  paceRatio: number | null;
  resetAtMs: number | null;
  msUntilReset: number | null;
  msUntilExhaustion: number | null;
  projectedExhaustAtMs: number | null;
  willExceedBeforeReset: boolean;
  exhausted: boolean;
  stale: boolean;
  severity: QuotaSeverity;
  durationMinutes: number | null;
}

export interface QuotaRunwaySummary {
  items: QuotaRunwayItem[];
  nextExpiryMs: number;
}

const PACE_ALERT_THRESHOLD = 1.15;
// Guard against unstable divide-by-near-zero ETA spikes during the first few minutes after window reset.
const MIN_ELAPSED_PERCENT_FOR_PROJECTION = 2;
const URGENT_REMAINING_THRESHOLD = 15;
const DANGER_EXHAUSTION_HORIZON_MS = 12 * 3_600_000;
const DAY_MINUTES = 24 * 60;
const TWO_WEEK_MINUTES = 14 * DAY_MINUTES;

function isMultiDayWindow(item: QuotaDisplayWindow): boolean {
  const duration = item.window.duration_minutes;
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= DAY_MINUTES) {
    return true;
  }
  const descriptor = `${item.window.kind} ${item.window.label}`.toLowerCase();
  return descriptor.includes("week") || descriptor.includes("secondary");
}

function evaluateWindow(
  snapshot: QuotaSnapshot,
  provider: QuotaProvider,
  display: QuotaDisplayWindow,
  now: number,
): QuotaRunwayItem | null {
  const remaining = quotaRemaining(display.window);
  if (remaining === undefined) return null;

  const rawUsed =
    typeof display.window.used_percent === "number" && Number.isFinite(display.window.used_percent)
      ? display.window.used_percent
      : 100 - remaining;
  const usedPercent = Math.max(0, Math.min(100, rawUsed));
  const remainingPercent = Math.max(0, Math.min(100, remaining));
  const exhausted = remainingPercent <= 0 || usedPercent >= 100;

  const sample = quotaSample(snapshot, provider, display.account);
  const stale = quotaFreshness(sample, now) !== "fresh";

  const parsedReset = display.window.reset_at ? Date.parse(display.window.reset_at) : NaN;
  const resetAtMs = Number.isFinite(parsedReset) ? parsedReset : null;
  const msUntilReset = resetAtMs !== null ? Math.max(0, resetAtMs - now) : null;

  const rawDuration = display.window.duration_minutes;
  const durationMinutes =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? rawDuration
      : null;

  let timeElapsedPercent: number | null = null;
  let elapsedMs: number | null = null;
  if (resetAtMs !== null && durationMinutes !== null && resetAtMs > now) {
    const durationMs = durationMinutes * 60_000;
    const windowStartMs = resetAtMs - durationMs;
    elapsedMs = Math.max(0, Math.min(durationMs, now - windowStartMs));
    timeElapsedPercent = (elapsedMs / durationMs) * 100;
  }

  let paceRatio: number | null = null;
  let msUntilExhaustion: number | null = null;
  let projectedExhaustAtMs: number | null = null;
  let willExceedBeforeReset = false;

  if (
    !stale &&
    !exhausted &&
    timeElapsedPercent !== null &&
    elapsedMs !== null &&
    timeElapsedPercent >= MIN_ELAPSED_PERCENT_FOR_PROJECTION &&
    usedPercent > 0 &&
    resetAtMs !== null
  ) {
    paceRatio = usedPercent / timeElapsedPercent;
    if (paceRatio > PACE_ALERT_THRESHOLD) {
      const candidateMs = ((100 - usedPercent) / usedPercent) * elapsedMs;
      if (Number.isFinite(candidateMs) && candidateMs > 0 && now + candidateMs < resetAtMs) {
        msUntilExhaustion = candidateMs;
        projectedExhaustAtMs = now + candidateMs;
        willExceedBeforeReset = true;
      }
    }
  }

  let severity: QuotaSeverity = quotaSeverity(remainingPercent);
  if (exhausted) {
    severity = "danger";
  } else if (willExceedBeforeReset && msUntilExhaustion !== null) {
    if (msUntilExhaustion <= DANGER_EXHAUSTION_HORIZON_MS) severity = "danger";
    else if (severity === "healthy") severity = "warning";
  }

  return {
    providerId: provider.id,
    providerName: provider.name,
    accountLabel:
      display.accountLabel ?? provider.identity?.account_email ?? provider.identity?.plan,
    windowLabel: display.window.label,
    windowKind: display.window.kind,
    usedPercent,
    remainingPercent,
    timeElapsedPercent,
    paceRatio,
    resetAtMs,
    msUntilReset,
    msUntilExhaustion,
    projectedExhaustAtMs,
    willExceedBeforeReset,
    exhausted,
    stale,
    severity,
    durationMinutes,
  };
}

function selectPrimaryWindow(
  snapshot: QuotaSnapshot,
  provider: QuotaProvider,
  now: number,
): { item: QuotaRunwayItem; staleAt: number } | null {
  const candidates = flattenQuotaWindows(provider)
    .map((display) => {
      const evaluated = evaluateWindow(snapshot, provider, display, now);
      if (!evaluated) return null;
      const sample = quotaSample(snapshot, provider, display.account);
      return { display, item: evaluated, staleAt: sample.staleAt };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (!candidates.length) return null;

  const urgent = candidates
    .filter(
      (entry) => entry.item.exhausted || entry.item.remainingPercent <= URGENT_REMAINING_THRESHOLD,
    )
    .sort((left, right) => left.item.remainingPercent - right.item.remainingPercent);
  if (urgent.length) return { item: urgent[0].item, staleAt: urgent[0].staleAt };

  const multiDay = candidates
    .filter((entry) => isMultiDayWindow(entry.display))
    .sort(
      (left, right) =>
        (right.item.durationMinutes ?? 0) - (left.item.durationMinutes ?? 0) ||
        left.item.remainingPercent - right.item.remainingPercent,
    );
  if (multiDay.length) return { item: multiDay[0].item, staleAt: multiDay[0].staleAt };

  candidates.sort((left, right) => left.item.remainingPercent - right.item.remainingPercent);
  return { item: candidates[0].item, staleAt: candidates[0].staleAt };
}

const SEVERITY_RANK: Record<QuotaSeverity, number> = {
  danger: 0,
  warning: 1,
  healthy: 2,
};

export function buildQuotaRunway(
  snapshot: QuotaSnapshot | undefined,
  now: number,
): QuotaRunwaySummary {
  if (!snapshot) return { items: [], nextExpiryMs: NaN };
  const selected = snapshot.providers
    .filter((provider) => provider.enabled && isQuotaProviderSupported(provider))
    .map((provider) => selectPrimaryWindow(snapshot, provider, now))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  selected.sort(
    (left, right) =>
      SEVERITY_RANK[left.item.severity] - SEVERITY_RANK[right.item.severity] ||
      left.item.remainingPercent - right.item.remainingPercent ||
      left.item.providerName.localeCompare(right.item.providerName),
  );

  const upcomingExpiries = selected
    .flatMap((entry) => [entry.staleAt, entry.item.resetAtMs ?? NaN])
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > now);

  return {
    items: selected.map((entry) => entry.item),
    nextExpiryMs: upcomingExpiries.length ? Math.min(...upcomingExpiries) : NaN,
  };
}

/** Pure timestamp horizon for scheduling quota countdown ticks without reading Date.now() in render. */
export function quotaClockHorizon(snapshot: QuotaSnapshot | undefined): {
  resetAt: number;
  staleAt: number;
} {
  if (!snapshot) return { resetAt: NaN, staleAt: NaN };
  const resets: number[] = [];
  const stales: number[] = [];
  for (const provider of snapshot.providers) {
    if (!provider.enabled || !isQuotaProviderSupported(provider)) continue;
    for (const display of flattenQuotaWindows(provider)) {
      const resetMs = display.window.reset_at ? Date.parse(display.window.reset_at) : NaN;
      if (Number.isFinite(resetMs)) resets.push(resetMs);
      const sample = quotaSample(snapshot, provider, display.account);
      if (Number.isFinite(sample.staleAt)) stales.push(sample.staleAt);
    }
  }
  return {
    resetAt: resets.length ? Math.max(...resets) : NaN,
    staleAt: stales.length ? Math.max(...stales) : NaN,
  };
}

/** Derives [windowStart, today] from the primary active weekly quota window for the quota-week filter. */
export function findActiveQuotaWeekDates(
  snapshot: QuotaSnapshot | undefined,
  today: string,
  now: number,
): InsightsDates | undefined {
  if (!snapshot) return undefined;
  const weeklyWindows = snapshot.providers
    .filter((provider) => provider.enabled && isQuotaProviderSupported(provider))
    .flatMap((provider) => flattenQuotaWindows(provider))
    .filter((display) => {
      const duration = display.window.duration_minutes;
      const resetMs = display.window.reset_at ? Date.parse(display.window.reset_at) : NaN;
      return (
        typeof duration === "number" &&
        Number.isFinite(duration) &&
        duration >= DAY_MINUTES &&
        duration <= TWO_WEEK_MINUTES &&
        Number.isFinite(resetMs) &&
        resetMs > now
      );
    })
    .sort((left, right) => {
      const leftRemaining = quotaRemaining(left.window) ?? 101;
      const rightRemaining = quotaRemaining(right.window) ?? 101;
      return leftRemaining - rightRemaining;
    });

  const primary = weeklyWindows[0];
  if (!primary?.window.reset_at || !primary.window.duration_minutes) return undefined;
  const resetMs = Date.parse(primary.window.reset_at);
  const startMs = resetMs - primary.window.duration_minutes * 60_000;
  const from = localDate(new Date(startMs));
  return { from: from <= today ? from : today, to: today };
}
