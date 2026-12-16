import type { HeatmapPoint } from "@/core/types";
import { dateSpan, shiftCalendarDate } from "./insights-range";
import type { HeatmapMetric } from "./InsightsTypes";

export type TrendGranularity = "day" | "week" | "month";
export interface TrendPoint {
  date: string;
  endDate: string;
  value: number | null;
}
export interface TrendCoordinate {
  x: number;
  y: number;
}
export interface TrendBucketInfo {
  dayCount: number;
  expectedDays: number;
  isPartial: boolean;
  isLeadingPartial: boolean;
  isTrailingPartial: boolean;
  isStartsAtBoundary: boolean;
  isEndsAtBoundary: boolean;
}
export interface TrendYAxisScale {
  max: number;
  ticks: number[];
}
export interface TrendAverage14 {
  dailyAverage: number | null;
  scaledBaseline: number | null;
  referenceEndDate: string | null;
  referenceDayCount: number;
  rollingValues: Array<number | null>;
  /** Per-bucket 14-day baseline scaled to each bucket's natural calendar length (1 / 7 / 28-31 days). */
  baselineValues: Array<number | null>;
}

function localDay(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const result = new Date(0);
  // Noon avoids changes to the local date in zones that advance the clock at midnight.
  result.setHours(12, 0, 0, 0);
  result.setFullYear(year, month - 1, day);
  return result.getFullYear() === year &&
    result.getMonth() === month - 1 &&
    result.getDate() === day
    ? result
    : null;
}

function dateKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function bucketKey(date: Date, granularity: TrendGranularity): string {
  if (granularity === "month") return dateKey(date).slice(0, 7);
  if (granularity === "day") return dateKey(date);
  const monday = new Date(date);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return dateKey(monday);
}

function calendarDaysInMonth(date: string): number {
  const [year, month] = date.split("-").map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return 30;
  return new Date(year, month, 0).getDate();
}

/** Missing dates invalidate their bucket; recorded zeroes remain meaningful zeroes. */
export function buildTrendSeries(
  points: HeatmapPoint[],
  metric: HeatmapMetric,
  granularity: TrendGranularity,
): TrendPoint[] {
  const values = new Map<string, number | null>();
  for (const point of points) {
    if (!localDay(point.date)) continue;
    const value = point[metric];
    const valid = Number.isFinite(value) && value >= 0 ? value : null;
    const previous = values.get(point.date);
    // Conflicting duplicates do not establish an exact value for that day.
    values.set(point.date, values.has(point.date) && previous !== valid ? null : valid);
  }
  const dates = [...values.keys()].sort();
  if (!dates.length) return [];
  const current = localDay(dates[0])!;
  const last = localDay(dates.at(-1)!)!.getTime();
  const result: TrendPoint[] = [];
  let key: string | undefined;
  while (current.getTime() <= last) {
    const date = dateKey(current);
    const nextKey = bucketKey(current, granularity);
    if (nextKey !== key) {
      result.push({ date, endDate: date, value: 0 });
      key = nextKey;
    }
    const bucket = result[result.length - 1];
    bucket.endDate = date;
    const value = values.get(date);
    if (value === undefined || value === null) bucket.value = null;
    else if (bucket.value !== null) {
      const sum = bucket.value + value;
      bucket.value = Number.isFinite(sum) ? sum : null;
    }
    // Natural calendar days keep the range correct across DST changes.
    current.setDate(current.getDate() + 1);
  }
  return result;
}

export function inspectTrendBucket(
  point: TrendPoint,
  granularity: TrendGranularity,
  index: number,
  total: number,
): TrendBucketInfo {
  const dayCount = Math.max(1, dateSpan({ from: point.date, to: point.endDate }));
  const expectedDays =
    granularity === "day" ? 1 : granularity === "week" ? 7 : calendarDaysInMonth(point.date);
  const startDay = localDay(point.date);
  const endDay = localDay(point.endDate);
  const isStartsAtBoundary =
    granularity === "day"
      ? true
      : granularity === "week"
        ? startDay?.getDay() === 1
        : point.date.endsWith("-01");
  const isEndsAtBoundary =
    granularity === "day"
      ? true
      : granularity === "week"
        ? endDay?.getDay() === 0
        : endDay?.getDate() === expectedDays;
  const isPartial = granularity !== "day" && dayCount < expectedDays;
  return {
    dayCount,
    expectedDays,
    isPartial,
    isLeadingPartial: isPartial && index === 0 && !isStartsAtBoundary,
    isTrailingPartial: isPartial && index === total - 1 && !isEndsAtBoundary,
    isStartsAtBoundary,
    isEndsAtBoundary,
  };
}

/** Computes 4 clean top-to-bottom Y-axis tick values (niceMax .. 0). */
export function computeYAxisScale(maxValue: number): TrendYAxisScale {
  const safeMax = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 0;
  if (safeMax <= 3) {
    return { max: 3, ticks: [3, 2, 1, 0] };
  }
  const segments = 3;
  const rawStep = safeMax / segments;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const niceNormalized =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  const step = niceNormalized * magnitude;
  const max = step * segments;
  return {
    max,
    ticks: [max, step * 2, step, 0],
  };
}

/** Computes a calendar-anchored 14-day daily average, scaled granularity baseline, and daily rolling 14d curve. */
export function computeTrendAverage14(
  points: HeatmapPoint[],
  metric: HeatmapMetric,
  granularity: TrendGranularity,
  series: TrendPoint[],
): TrendAverage14 {
  const dailyMap = new Map<string, number>();
  for (const point of points) {
    if (!localDay(point.date)) continue;
    const value = point[metric];
    if (Number.isFinite(value) && value >= 0) {
      dailyMap.set(point.date, value);
    }
  }
  const sortedDates = [...dailyMap.keys()].sort();
  if (sortedDates.length < 2) {
    return {
      dailyAverage: null,
      scaledBaseline: null,
      referenceEndDate: null,
      referenceDayCount: 0,
      rollingValues: series.map(() => null),
      baselineValues: series.map(() => null),
    };
  }
  const referenceEndDate = sortedDates.at(-1)!;
  const trailingStart = shiftCalendarDate(referenceEndDate, -13);
  const trailingCalendarDates = sortedDates.filter(
    (day) => day >= trailingStart && day <= referenceEndDate,
  );
  const dailyAverage = trailingCalendarDates.length
    ? trailingCalendarDates.reduce((sum, day) => sum + (dailyMap.get(day) ?? 0), 0) /
      trailingCalendarDates.length
    : 0;

  const rollingValues = series.map((bucket) => {
    if (granularity !== "day" || bucket.value === null) return null;
    const anchor = localDay(bucket.endDate);
    if (!anchor) return null;
    let sum = 0;
    let count = 0;
    const cursor = new Date(anchor);
    for (let offset = 0; offset < 14; offset++) {
      const value = dailyMap.get(dateKey(cursor));
      if (value !== undefined) {
        sum += value;
        count++;
      }
      cursor.setDate(cursor.getDate() - 1);
    }
    return count > 0 ? sum / count : null;
  });

  const hasPositiveRolling = rollingValues.some((value) => value !== null && value > 0);
  const baselineValues: Array<number | null> =
    granularity === "day"
      ? hasPositiveRolling
        ? rollingValues
        : series.map(() => null)
      : dailyAverage <= 0
        ? series.map(() => null)
        : series.map(
            (bucket, index) =>
              dailyAverage *
              inspectTrendBucket(bucket, granularity, index, series.length).expectedDays,
          );

  const scaledBaseline =
    dailyAverage <= 0
      ? null
      : granularity === "day"
        ? dailyAverage
        : granularity === "week"
          ? dailyAverage * 7
          : (baselineValues.at(-1) ?? dailyAverage * 30);

  return {
    dailyAverage: dailyAverage > 0 ? dailyAverage : null,
    scaledBaseline,
    referenceEndDate,
    referenceDayCount: trailingCalendarDates.length,
    rollingValues,
    baselineValues,
  };
}

/** C1 cubic interpolation whose control points stay inside each pair's value bounds. */
function segmentPath(points: TrendCoordinate[]): string {
  if (!points.length) return "";
  let result = `M ${points[0].x} ${points[0].y}`;
  if (points.length === 1) return result;
  const slopes = points.slice(1).map((point, index) => {
    const previous = points[index];
    const slope = (point.y - previous.y) / (point.x - previous.x);
    return Number.isFinite(slope) ? slope : 0;
  });
  const tangents = points.map((_point, index) => {
    if (index === 0) return slopes[0];
    if (index === points.length - 1) return slopes[slopes.length - 1];
    const left = slopes[index - 1];
    const right = slopes[index];
    if (!left || !right || Math.sign(left) !== Math.sign(right)) return 0;
    const small = Math.min(Math.abs(left), Math.abs(right));
    const large = Math.max(Math.abs(left), Math.abs(right));
    const tangent = (2 * small) / (1 + small / large);
    return Number.isFinite(tangent) ? Math.sign(left) * tangent : 0;
  });
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1];
    const point = points[index];
    const third = (point.x - previous.x) / 3;
    const lower = Math.min(previous.y, point.y);
    const upper = Math.max(previous.y, point.y);
    const clamp = (value: number) => Math.max(lower, Math.min(upper, value));
    result += ` C ${previous.x + third} ${clamp(previous.y + third * tangents[index - 1])} ${point.x - third} ${clamp(point.y - third * tangents[index])} ${point.x} ${point.y}`;
  }
  return result;
}

/** Null/invalid points and non-increasing positions start a new, disconnected segment. */
export function smoothTrendPath(points: Array<TrendCoordinate | null>): string {
  const paths: string[] = [];
  let segment: TrendCoordinate[] = [];
  const finish = () => {
    if (segment.length) paths.push(segmentPath(segment));
    segment = [];
  };
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      finish();
      continue;
    }
    if (segment.length && point.x <= segment[segment.length - 1].x) finish();
    segment.push(point);
  }
  finish();
  return paths.join(" ");
}
