import type { InsightsQuery } from "@/core/types";
import type { InsightsRange } from "./InsightsTypes";

export function insightsQuerySignature(query: InsightsQuery | null): string {
  if (!query) return "";
  return JSON.stringify([
    query.from ?? null,
    query.to ?? null,
    query.agent ?? null,
    query.workspace_id ?? null,
    query.repository_group_id ?? null,
  ]);
}

export interface InsightsDates {
  from: string;
  to: string;
}
export interface InsightsQueryDates {
  from?: string;
  to?: string;
}
export interface InsightsRangeSelection {
  range: InsightsRange;
  custom: InsightsDates;
}
export const INSIGHTS_RANGE_STORAGE_KEY = "agentkib.insights.range.v1";
export const insightRanges: InsightsRange[] = [
  "today",
  "quota-week",
  "7d",
  "30d",
  "90d",
  "year",
  "52w",
  "all",
  "custom",
];
export function localDate(value: Date) {
  return `${String(value.getFullYear()).padStart(4, "0")}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}
export function shiftCalendarDate(day: string, deltaDays: number): string {
  const shifted = new Date(`${day}T12:00:00`);
  shifted.setDate(shifted.getDate() + deltaDays);
  return localDate(shifted);
}
function validDay(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}
export function dateSpan({ from, to }: InsightsDates) {
  return (
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1
  );
}
export function validCustomDates(value: InsightsDates, today: string) {
  return (
    validDay(today) &&
    validDay(value.from) &&
    validDay(value.to) &&
    value.from <= value.to &&
    value.to <= today &&
    dateSpan(value) <= 366
  );
}
export function insightsDates(
  range: InsightsRange,
  today: string,
  custom?: InsightsDates,
  quotaWeek?: InsightsDates,
): InsightsDates {
  if (range === "custom" && custom && validCustomDates(custom, today)) return custom;
  if (range === "today") return { from: today, to: today };
  if (range === "quota-week" && quotaWeek && validCustomDates(quotaWeek, today)) {
    return { from: quotaWeek.from, to: today };
  }
  if (range === "year") return { from: `${today.slice(0, 4)}-01-01`, to: today };
  const days =
    range === "7d" || range === "quota-week"
      ? 7
      : range === "90d"
        ? 90
        : range === "52w" || range === "all"
          ? 364
          : 30;
  return { from: shiftCalendarDate(today, -(days - 1)), to: today };
}
/** Wire bounds for insightsView; "all" omits from/to so backend includes day-less aggregates. */
export function insightsQueryDates(
  range: InsightsRange,
  today: string,
  custom?: InsightsDates,
  quotaWeek?: InsightsDates,
): InsightsQueryDates {
  if (range === "all") return { from: undefined, to: undefined };
  return insightsDates(range, today, custom, quotaWeek);
}
/** Equal-length calendar window immediately preceding `dates`, for period-over-period deltas. */
export function previousPeriodDates(dates: InsightsDates): InsightsDates {
  const span = Math.max(1, dateSpan(dates));
  const previousTo = shiftCalendarDate(dates.from, -1);
  const previousFrom = shiftCalendarDate(previousTo, -(span - 1));
  return { from: previousFrom, to: previousTo };
}
const RANGE_LABEL_KEYS: Record<InsightsRange, string> = {
  today: "insights.rangeToday",
  "quota-week": "insights.rangeQuotaWeek",
  "7d": "insights.range7d",
  "30d": "insights.range30d",
  "90d": "insights.range90d",
  year: "insights.rangeYear",
  "52w": "insights.range52w",
  all: "insights.rangeAll",
  custom: "insights.rangeCustom",
};
export function insightsRangeLabelKey(range: InsightsRange): string {
  return RANGE_LABEL_KEYS[range];
}
export function readInsightsRange(today: string): InsightsRangeSelection {
  const defaultSelection: InsightsRangeSelection = {
    range: "30d",
    custom: insightsDates("30d", today),
  };
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(INSIGHTS_RANGE_STORAGE_KEY) ?? "null",
    );
    if (!stored || typeof stored !== "object") return defaultSelection;
    const value = stored as Record<string, unknown>;
    if (typeof value.range !== "string" || !insightRanges.includes(value.range as InsightsRange))
      return defaultSelection;
    const custom = value.custom as InsightsDates | undefined;
    if (
      !custom ||
      typeof custom.from !== "string" ||
      typeof custom.to !== "string" ||
      !validCustomDates(custom, today)
    )
      return value.range === "custom"
        ? defaultSelection
        : { ...defaultSelection, range: value.range as InsightsRange };
    return { range: value.range as InsightsRange, custom };
  } catch {
    return defaultSelection;
  }
}
export function saveInsightsRange(selection: InsightsRangeSelection) {
  try {
    window.localStorage.setItem(INSIGHTS_RANGE_STORAGE_KEY, JSON.stringify(selection));
  } catch {
    /* Browsing remains available when preference storage is disabled. */
  }
}
