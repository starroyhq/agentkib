import type { AgentKind, QuotaProvider, QuotaSnapshot } from "@/core/types";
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
import type { InsightsAgentFilter } from "./InsightsTypes";

export type QuotaRunwayStatus =
  | "exhausted"
  | "projected-hit-pending"
  | "projected-hit"
  | "above-pace-unalerted"
  | "on-track"
  | "insufficient-data"
  | "reset-elapsed"
  | "stale";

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
  resetElapsed: boolean;
  status: QuotaRunwayStatus;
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

const PROVIDER_AGENT_MATCHERS: Array<{ agent: AgentKind; tokens: string[] }> = [
  { agent: "codex", tokens: ["codex"] },
  { agent: "claude-code", tokens: ["claude"] },
  { agent: "cursor", tokens: ["cursor"] },
  { agent: "open-claw", tokens: ["openclaw", "open-claw"] },
  { agent: "hermes", tokens: ["hermes"] },
];

export function quotaProviderToAgent(
  provider: Pick<QuotaProvider, "id" | "name">,
): AgentKind | undefined {
  const descriptor = `${provider.id} ${provider.name}`.toLowerCase();
  for (const matcher of PROVIDER_AGENT_MATCHERS) {
    if (matcher.tokens.some((token) => descriptor.includes(token))) {
      return matcher.agent;
    }
  }
  return undefined;
}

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
): { item: QuotaRunwayItem; staleAt: number; sampledAtMs: number } | null {
  const remaining = quotaRemaining(display.window);
  if (remaining === undefined) return null;

  const rawUsed =
    typeof display.window.used_percent === "number" && Number.isFinite(display.window.used_percent)
      ? display.window.used_percent
      : 100 - remaining;
  const usedPercent = Math.max(0, Math.min(100, rawUsed));
  const remainingPercent = Math.max(0, Math.min(100, remaining));
  const readingExhausted = remainingPercent <= 0 || usedPercent >= 100;

  const sample = quotaSample(snapshot, provider, display.account);
  const stale = quotaFreshness(sample, now) !== "fresh";

  const parsedSampled = sample.measuredAt
    ? Date.parse(sample.measuredAt)
    : Date.parse(snapshot.fetched_at ?? snapshot.generated_at);
  const sampledAtMs = Number.isFinite(parsedSampled) ? Math.min(parsedSampled, now) : now;

  const parsedReset = display.window.reset_at ? Date.parse(display.window.reset_at) : NaN;
  const resetAtMs = Number.isFinite(parsedReset) ? parsedReset : null;
  const resetElapsed = resetAtMs !== null && now >= resetAtMs;
  const msUntilReset = resetAtMs !== null ? Math.max(0, resetAtMs - now) : null;

  const rawDuration = display.window.duration_minutes;
  const durationMinutes =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? rawDuration
      : null;

  let timeElapsedPercent: number | null = null;
  let sampleElapsedMs: number | null = null;
  if (resetAtMs !== null && durationMinutes !== null && resetAtMs > sampledAtMs) {
    const durationMs = durationMinutes * 60_000;
    const windowStartMs = resetAtMs - durationMs;
    sampleElapsedMs = Math.max(0, Math.min(durationMs, sampledAtMs - windowStartMs));
    timeElapsedPercent = (sampleElapsedMs / durationMs) * 100;
  }

  let paceRatio: number | null = null;
  let msUntilExhaustion: number | null = null;
  let projectedExhaustAtMs: number | null = null;
  let willExceedBeforeReset = false;
  let status: QuotaRunwayStatus;

  const activeExhausted = !stale && !resetElapsed && readingExhausted;

  if (resetElapsed) {
    status = "reset-elapsed";
  } else if (stale) {
    status = "stale";
  } else if (activeExhausted) {
    status = "exhausted";
  } else if (
    timeElapsedPercent === null ||
    sampleElapsedMs === null ||
    timeElapsedPercent < MIN_ELAPSED_PERCENT_FOR_PROJECTION ||
    resetAtMs === null
  ) {
    status = "insufficient-data";
  } else {
    paceRatio = usedPercent / timeElapsedPercent;
    if (usedPercent > 0 && paceRatio > 1) {
      const msFromSampleToExhaust = ((100 - usedPercent) / usedPercent) * sampleElapsedMs;
      const candidateExhaustAt = sampledAtMs + msFromSampleToExhaust;
      if (Number.isFinite(candidateExhaustAt) && candidateExhaustAt < resetAtMs) {
        projectedExhaustAtMs = candidateExhaustAt;
        msUntilExhaustion = Math.max(0, candidateExhaustAt - now);
        willExceedBeforeReset = true;
        if (now >= candidateExhaustAt) {
          status = "projected-hit-pending";
        } else if (paceRatio > PACE_ALERT_THRESHOLD) {
          status = "projected-hit";
        } else {
          status = "above-pace-unalerted";
        }
      } else {
        status = "on-track";
      }
    } else {
      status = "on-track";
    }
  }

  let severity: QuotaSeverity = stale || resetElapsed ? "healthy" : quotaSeverity(remainingPercent);
  if (activeExhausted) {
    severity = "danger";
  } else if (!stale && !resetElapsed) {
    if (status === "projected-hit-pending") {
      severity = "danger";
    } else if (status === "projected-hit" && msUntilExhaustion !== null) {
      if (msUntilExhaustion <= DANGER_EXHAUSTION_HORIZON_MS) severity = "danger";
      else if (severity === "healthy") severity = "warning";
    }
  }

  return {
    staleAt: sample.staleAt,
    sampledAtMs,
    item: {
      providerId: provider.id,
      providerName: provider.name,
      accountLabel:
        display.accountLabel ?? provider.identity?.account_email ?? provider.identity?.plan,
      windowLabel: display.window.label,
      windowKind: display.window.kind,
      usedPercent,
      remainingPercent,
      timeElapsedPercent: resetElapsed ? null : timeElapsedPercent,
      paceRatio,
      resetAtMs,
      msUntilReset,
      msUntilExhaustion,
      projectedExhaustAtMs,
      willExceedBeforeReset,
      exhausted: activeExhausted,
      stale,
      resetElapsed,
      status,
      severity,
      durationMinutes,
    },
  };
}

const ACTIVE_STATUS_PRIORITY: Record<QuotaRunwayStatus, number> = {
  exhausted: 0,
  "projected-hit-pending": 1,
  "projected-hit": 2,
  "above-pace-unalerted": 3,
  "insufficient-data": 4,
  "on-track": 4,
  "reset-elapsed": 5,
  stale: 6,
};

function selectPrimaryWindow(
  snapshot: QuotaSnapshot,
  provider: QuotaProvider,
  now: number,
): { item: QuotaRunwayItem; staleAt: number } | null {
  const candidates = flattenQuotaWindows(provider)
    .map((display) => {
      const evaluated = evaluateWindow(snapshot, provider, display, now);
      return evaluated ? { display, ...evaluated } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (!candidates.length) return null;

  const active = candidates.filter((entry) => !entry.item.stale && !entry.item.resetElapsed);
  if (active.length) {
    // 1. Currently exhausted or projected to hit cap before reset: earliest exhaustion wins!
    const atRisk = active.filter(
      (entry) =>
        entry.item.status === "exhausted" ||
        entry.item.status === "projected-hit-pending" ||
        entry.item.status === "projected-hit" ||
        entry.item.status === "above-pace-unalerted",
    );
    if (atRisk.length) {
      atRisk.sort(
        (left, right) =>
          ACTIVE_STATUS_PRIORITY[left.item.status] - ACTIVE_STATUS_PRIORITY[right.item.status] ||
          (left.item.projectedExhaustAtMs ?? Number.POSITIVE_INFINITY) -
            (right.item.projectedExhaustAtMs ?? Number.POSITIVE_INFINITY) ||
          left.item.remainingPercent - right.item.remainingPercent ||
          (left.item.durationMinutes ?? Number.POSITIVE_INFINITY) -
            (right.item.durationMinutes ?? Number.POSITIVE_INFINITY),
      );
      return { item: atRisk[0].item, staleAt: atRisk[0].staleAt };
    }

    // 2. Low remaining without projection data (e.g. missing reset_at but <= 15% left).
    const urgentRemaining = active
      .filter((entry) => entry.item.remainingPercent <= URGENT_REMAINING_THRESHOLD)
      .sort((left, right) => left.item.remainingPercent - right.item.remainingPercent);
    if (urgentRemaining.length) {
      return { item: urgentRemaining[0].item, staleAt: urgentRemaining[0].staleAt };
    }

    // 3. Otherwise prefer the multi-day / weekly window.
    const multiDay = active
      .filter((entry) => isMultiDayWindow(entry.display))
      .sort(
        (left, right) =>
          (right.item.durationMinutes ?? 0) - (left.item.durationMinutes ?? 0) ||
          left.item.remainingPercent - right.item.remainingPercent,
      );
    if (multiDay.length) return { item: multiDay[0].item, staleAt: multiDay[0].staleAt };

    active.sort((left, right) => left.item.remainingPercent - right.item.remainingPercent);
    return { item: active[0].item, staleAt: active[0].staleAt };
  }

  // Only when every window on this provider is stale or past reset.
  candidates.sort(
    (left, right) =>
      Number(isMultiDayWindow(right.display)) - Number(isMultiDayWindow(left.display)) ||
      right.sampledAtMs - left.sampledAtMs,
  );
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
      Number(left.item.stale || left.item.resetElapsed) -
        Number(right.item.stale || right.item.resetElapsed) ||
      SEVERITY_RANK[left.item.severity] - SEVERITY_RANK[right.item.severity] ||
      (left.item.projectedExhaustAtMs ?? Number.POSITIVE_INFINITY) -
        (right.item.projectedExhaustAtMs ?? Number.POSITIVE_INFINITY) ||
      left.item.remainingPercent - right.item.remainingPercent ||
      left.item.providerName.localeCompare(right.item.providerName),
  );

  const upcomingExpiries = selected
    .flatMap((entry) => [
      entry.staleAt,
      entry.item.resetAtMs ?? NaN,
      entry.item.projectedExhaustAtMs ?? NaN,
    ])
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > now);

  return {
    items: selected.map((entry) => entry.item),
    nextExpiryMs: upcomingExpiries.length ? Math.min(...upcomingExpiries) : NaN,
  };
}

/** Pure earliest-transition horizon across all enabled quota windows for timely re-renders. */
export function quotaClockHorizon(
  snapshot: QuotaSnapshot | undefined,
  now = Date.now(),
): {
  resetAt: number;
  staleAt: number;
  nextTransitionAt: number;
} {
  if (!snapshot) return { resetAt: NaN, staleAt: NaN, nextTransitionAt: NaN };
  const upcomingResets: number[] = [];
  const upcomingStales: number[] = [];
  const upcomingExhausts: number[] = [];
  for (const provider of snapshot.providers) {
    if (!provider.enabled || !isQuotaProviderSupported(provider)) continue;
    for (const display of flattenQuotaWindows(provider)) {
      const resetMs = display.window.reset_at ? Date.parse(display.window.reset_at) : NaN;
      if (Number.isFinite(resetMs) && resetMs > now) upcomingResets.push(resetMs);
      const sample = quotaSample(snapshot, provider, display.account);
      if (Number.isFinite(sample.staleAt) && sample.staleAt > now) {
        upcomingStales.push(sample.staleAt);
      }
      const evaluated = evaluateWindow(snapshot, provider, display, now);
      if (
        evaluated?.item.projectedExhaustAtMs !== null &&
        evaluated?.item.projectedExhaustAtMs !== undefined &&
        evaluated.item.projectedExhaustAtMs > now
      ) {
        upcomingExhausts.push(evaluated.item.projectedExhaustAtMs);
      }
    }
  }
  const resetAt = upcomingResets.length ? Math.min(...upcomingResets) : NaN;
  const staleAt = upcomingStales.length ? Math.min(...upcomingStales) : NaN;
  const allUpcoming = [...upcomingResets, ...upcomingStales, ...upcomingExhausts];
  return {
    resetAt,
    staleAt,
    nextTransitionAt: allUpcoming.length ? Math.min(...allUpcoming) : NaN,
  };
}

/** Derives [windowStart, today] from the primary fresh active weekly quota window for the selected agent. */
export function findActiveQuotaWeekDates(
  snapshot: QuotaSnapshot | undefined,
  today: string,
  now: number,
  agentFilter: InsightsAgentFilter = "all",
): InsightsDates | undefined {
  if (!snapshot) return undefined;
  const weeklyWindows = snapshot.providers
    .filter((provider) => {
      if (!provider.enabled || !isQuotaProviderSupported(provider)) return false;
      if (agentFilter !== "all") {
        return quotaProviderToAgent(provider) === agentFilter;
      }
      return true;
    })
    .flatMap((provider) => flattenQuotaWindows(provider).map((display) => ({ provider, display })))
    .filter(({ provider, display }) => {
      const sample = quotaSample(snapshot, provider, display.account);
      if (quotaFreshness(sample, now) !== "fresh") return false;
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
      const leftRemaining = quotaRemaining(left.display.window) ?? 101;
      const rightRemaining = quotaRemaining(right.display.window) ?? 101;
      return leftRemaining - rightRemaining;
    });

  const primary = weeklyWindows[0]?.display;
  if (!primary?.window.reset_at || !primary.window.duration_minutes) return undefined;
  const resetMs = Date.parse(primary.window.reset_at);
  const startMs = resetMs - primary.window.duration_minutes * 60_000;
  const from = localDate(new Date(startMs));
  return { from: from <= today ? from : today, to: today };
}
