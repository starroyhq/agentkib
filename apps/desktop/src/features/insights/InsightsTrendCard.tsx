import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "@/core/useI18n";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Badge } from "@agentkib/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@agentkib/ui/select";
import type { HeatmapPoint } from "@/core/types";
import type { HeatmapMetric } from "./InsightsTypes";
import {
  buildTrendSeries,
  computeTrendAverage14,
  computeYAxisScale,
  inspectTrendBucket,
  smoothTrendPath,
  type TrendGranularity,
} from "./insights-trend";

const DEFAULT_PLOT_WIDTH = 520;
const PLOT_HEIGHT = 170;
const PLOT_TOP_Y = 24;
const PLOT_BOTTOM_Y = 150;
const PLOT_SPAN_Y = PLOT_BOTTOM_Y - PLOT_TOP_Y;
const PLOT_PAD_X = 8;

function valueToY(value: number, max: number): number {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return PLOT_BOTTOM_Y - ratio * PLOT_SPAN_Y;
}

export function TokenTrendCard({
  points,
  baselinePoints,
  metric,
  metricLabel,
  granularity: initialGranularity,
  today,
}: {
  points: HeatmapPoint[];
  baselinePoints?: HeatmapPoint[];
  metric: HeatmapMetric;
  metricLabel: string;
  granularity: TrendGranularity;
  today?: string;
}) {
  const { formatCompactNumber, formatNumber, locale, tr } = useI18n();
  const [granularity, setGranularity] = useState(initialGranularity);
  const [active, setActive] = useState<number | null>(null);
  const [focused, setFocused] = useState(0);
  const [plotWidth, setPlotWidth] = useState(DEFAULT_PLOT_WIDTH);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const targets = useRef<Array<SVGGElement | null>>([]);

  useEffect(() => {
    const element = plotRef.current;
    if (!element) return;
    const measure = () => {
      const next = Math.round(element.getBoundingClientRect().width);
      if (next > 80) setPlotWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const series = buildTrendSeries(points, metric, granularity);
  const bucketInfos = series.map((point, index) =>
    inspectTrendBucket(point, granularity, index, series.length),
  );
  const averageSource =
    baselinePoints && baselinePoints.length >= points.length ? baselinePoints : points;
  const average14 = computeTrendAverage14(averageSource, metric, granularity, series);

  const seriesMax = Math.max(0, ...series.map((point) => point.value ?? 0));
  const baselineMax = Math.max(
    average14.scaledBaseline ?? 0,
    ...average14.baselineValues.map((value) => value ?? 0),
  );
  const yScale = computeYAxisScale(Math.max(seriesMax, baselineMax));

  const innerWidth = Math.max(1, plotWidth - PLOT_PAD_X * 2);
  const xForIndex = (index: number) =>
    series.length === 1 ? plotWidth / 2 : PLOT_PAD_X + (index / (series.length - 1)) * innerWidth;

  const coordinates = series.map((point, index) =>
    point.value === null
      ? null
      : {
          x: xForIndex(index),
          y: valueToY(point.value, yScale.max),
        },
  );

  const lastIndex = series.length - 1;
  const trailingInfo = lastIndex >= 0 ? bucketInfos[lastIndex] : undefined;
  const hasTrailingPartial = Boolean(trailingInfo?.isTrailingPartial && coordinates[lastIndex]);
  const solidCoordinates = hasTrailingPartial ? coordinates.slice(0, lastIndex) : coordinates;
  const solidPath = smoothTrendPath(solidCoordinates);

  let partialPath = "";
  if (hasTrailingPartial && coordinates[lastIndex]) {
    const endPoint = coordinates[lastIndex]!;
    const prevPoint = lastIndex > 0 ? coordinates[lastIndex - 1] : null;
    partialPath = prevPoint
      ? `M ${prevPoint.x} ${prevPoint.y} L ${endPoint.x} ${endPoint.y}`
      : `M ${endPoint.x} ${endPoint.y}`;
  }

  const baselineCoordinates =
    granularity === "day" || granularity === "month"
      ? average14.baselineValues.map((value, index) =>
          value === null ? null : { x: xForIndex(index), y: valueToY(value, yScale.max) },
        )
      : [];
  const validBaselinePoints = baselineCoordinates.filter(
    (point): point is { x: number; y: number } => point !== null,
  );
  const baselinePath =
    granularity === "day" && validBaselinePoints.length >= 2
      ? smoothTrendPath(baselineCoordinates)
      : granularity === "month" && validBaselinePoints.length >= 2
        ? validBaselinePoints
            .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
            .join(" ")
        : "";
  const baselineY =
    !baselinePath && average14.scaledBaseline !== null
      ? valueToY(average14.scaledBaseline, yScale.max)
      : null;

  // "Token趋势" reads better as "Token 趋势": a space between a Latin metric and Han text.
  const trendLabel = tr("insights.trend", { metric: metricLabel }).replace(
    /([A-Za-z0-9])(?=\p{Script=Han})/gu,
    "$1 ",
  );
  const granularityItems = [
    { value: "day", label: tr("insights.byDay") },
    { value: "week", label: tr("insights.byWeek") },
    { value: "month", label: tr("insights.byMonth") },
  ];
  const dateFormatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const formatDate = (date: string) => dateFormatter.format(new Date(`${date}T00:00:00`));
  const dateLabel = (index: number) =>
    series[index].date === series[index].endDate
      ? formatDate(series[index].date)
      : `${formatDate(series[index].date)} — ${formatDate(series[index].endDate)}`;
  const partialTag = (index: number) => {
    const info = bucketInfos[index];
    if (!info?.isTrailingPartial) return "";
    const isCurrentPeriod = today === undefined || series[index].endDate === today;
    if (granularity === "week") {
      return tr(isCurrentPeriod ? "insights.partialWeek" : "insights.partialWeekRange", {
        elapsed: info.dayCount,
        total: info.expectedDays,
      });
    }
    return tr(isCurrentPeriod ? "insights.partialMonth" : "insights.partialMonthRange", {
      elapsed: info.dayCount,
      total: info.expectedDays,
    });
  };
  const detail = (index: number) => {
    const base = `${dateLabel(index)}, ${metricLabel}: ${series[index].value === null ? "—" : formatNumber(series[index].value)}`;
    const tag = partialTag(index);
    return tag ? `${base} · ${tag}` : base;
  };
  const available = series.flatMap((point, index) => (point.value === null ? [] : [index]));
  const tabStop = available.includes(focused) ? focused : available[0];
  const activeIndex = active !== null && coordinates[active] ? active : null;
  const moveFocus = (index: number, event: KeyboardEvent<SVGGElement>) => {
    const position = available.indexOf(index);
    const target =
      event.key === "ArrowLeft"
        ? available[position - 1]
        : event.key === "ArrowRight"
          ? available[position + 1]
          : event.key === "Home"
            ? available[0]
            : event.key === "End"
              ? available.at(-1)
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    targets.current[target]?.focus();
  };
  const xTicks = [
    ...new Set([
      0,
      Math.round((series.length - 1) / 4),
      Math.round((series.length - 1) / 2),
      Math.round(((series.length - 1) * 3) / 4),
      series.length - 1,
    ]),
  ].filter((index) => index >= 0);

  const gridYs = yScale.ticks.map((tick) => ({ tick, y: valueToY(tick, yScale.max) }));
  const trailingBadgeLabel = hasTrailingPartial ? partialTag(lastIndex) : "";
  const hitSlotWidth = series.length === 1 ? plotWidth : innerWidth / (series.length - 1);

  const baselineBadgeLabel =
    average14.dailyAverage === null
      ? ""
      : granularity === "day"
        ? tr("insights.trendAvg14", {
            value: formatCompactNumber(Math.round(average14.dailyAverage)),
          })
        : granularity === "week"
          ? tr("insights.trendAvg14Week", {
              value: formatCompactNumber(
                Math.round(average14.scaledBaseline ?? average14.dailyAverage * 7),
              ),
            })
          : tr("insights.trendAvg14Month", {
              value: formatCompactNumber(Math.round(average14.dailyAverage)),
            });

  return (
    <Card className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
      <CardHeader className="flex min-h-[58px] flex-row flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-base font-semibold">{trendLabel}</h2>
            {baselineBadgeLabel && (
              <Badge
                variant="outline"
                className="h-5 gap-1.5 border-border bg-status-waiting-soft px-2 text-[10px] font-medium text-status-waiting-text tabular-nums"
              >
                <span
                  className="inline-block h-0.5 w-3 border-t border-dashed border-current"
                  aria-hidden="true"
                />
                {baselineBadgeLabel}
              </Badge>
            )}
            {trailingBadgeLabel && (
              <Badge
                variant="outline"
                className="h-5 border-border bg-muted px-2 text-[10px] font-medium text-muted-foreground tabular-nums"
              >
                {trailingBadgeLabel}
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{metricLabel}</p>
        </div>
        <Select
          items={granularityItems}
          value={granularity}
          onValueChange={(value) => {
            if (value !== null) {
              setGranularity(value as TrendGranularity);
              setActive(null);
              setFocused(0);
            }
          }}
        >
          <SelectTrigger aria-label={tr("insights.trendGranularity")} className="w-auto">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {granularityItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </CardHeader>
      <CardContent className="px-5 pb-4 pt-5">
        {series.length ? (
          <>
            <div className="flex items-start gap-2">
              <div
                className="relative h-[170px] w-11 shrink-0 select-none text-right text-[10px] text-muted-foreground tabular-nums"
                aria-hidden="true"
              >
                {gridYs.map(({ tick, y }) => (
                  <span
                    key={tick}
                    data-trend-yaxis-tick={tick}
                    className="absolute right-0 -translate-y-1/2 leading-none"
                    style={{ top: `${y}px` }}
                  >
                    {formatCompactNumber(tick)}
                  </span>
                ))}
              </div>
              <div className="min-w-0 flex-1">
                <div ref={plotRef} className="relative" onMouseLeave={() => setActive(null)}>
                  <span
                    role="img"
                    className="sr-only"
                    aria-label={tr("insights.trendSummary", {
                      label: trendLabel,
                      values: series.map((_, index) => detail(index)).join(", "),
                    })}
                  />
                  <svg
                    viewBox={`0 0 ${plotWidth} ${PLOT_HEIGHT}`}
                    className="block h-[170px] w-full overflow-visible"
                    role="group"
                    aria-label={trendLabel}
                  >
                    {gridYs.map(({ tick, y }) => (
                      <line
                        key={tick}
                        x1="0"
                        x2={plotWidth}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        strokeOpacity=".12"
                        strokeDasharray="3 4"
                      />
                    ))}
                    {baselinePath && (
                      <path
                        data-trend-baseline="true"
                        d={baselinePath}
                        fill="none"
                        stroke="var(--status-waiting)"
                        strokeWidth="1.5"
                        strokeDasharray="4 4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {baselineY !== null && (
                      <line
                        data-trend-baseline="true"
                        x1={PLOT_PAD_X}
                        x2={plotWidth - PLOT_PAD_X}
                        y1={baselineY}
                        y2={baselineY}
                        stroke="var(--status-waiting)"
                        strokeWidth="1.5"
                        strokeDasharray="4 4"
                      />
                    )}
                    {activeIndex !== null && coordinates[activeIndex] && (
                      <line
                        data-trend-crosshair="true"
                        x1={coordinates[activeIndex]!.x}
                        x2={coordinates[activeIndex]!.x}
                        y1={PLOT_TOP_Y}
                        y2={PLOT_BOTTOM_Y}
                        stroke="var(--border-strong)"
                        strokeWidth="1"
                        strokeDasharray="3 3"
                      />
                    )}
                    {solidPath && (
                      <path
                        d={solidPath}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth="2.25"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {partialPath && (
                      <path
                        data-trend-partial="true"
                        d={partialPath}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth="2.25"
                        strokeDasharray="5 4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {coordinates.map((coordinate, index) => {
                      if (!coordinate) return null;
                      const isTrailingPoint = hasTrailingPartial && index === lastIndex;
                      const showCircle =
                        isTrailingPoint ||
                        activeIndex === index ||
                        (coordinates[index - 1] == null && coordinates[index + 1] == null);
                      return (
                        <g
                          key={series[index].date}
                          ref={(element) => {
                            targets.current[index] = element;
                          }}
                          role="img"
                          aria-label={detail(index)}
                          tabIndex={index === tabStop ? 0 : -1}
                          onFocus={() => {
                            setActive(index);
                            setFocused(index);
                          }}
                          onBlur={() => setActive(null)}
                          onMouseEnter={() => setActive(index)}
                          onKeyDown={(event) => moveFocus(index, event)}
                          className="outline-none"
                        >
                          <rect
                            x={coordinate.x - hitSlotWidth / 2}
                            y="0"
                            width={hitSlotWidth}
                            height={PLOT_HEIGHT}
                            fill="transparent"
                          />
                          <circle
                            cx={coordinate.x}
                            cy={coordinate.y}
                            r="3.5"
                            fill={isTrailingPoint ? "var(--card)" : "var(--primary)"}
                            stroke={isTrailingPoint ? "var(--primary)" : undefined}
                            strokeWidth={isTrailingPoint ? "2" : undefined}
                            style={{ opacity: showCircle ? 1 : 0 }}
                          />
                        </g>
                      );
                    })}
                  </svg>
                  {activeIndex !== null && coordinates[activeIndex] && (
                    <div
                      role="tooltip"
                      className="pointer-events-none absolute top-0 z-10 max-w-full rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
                      style={{
                        left: `${Math.max(0, Math.min(100, (coordinates[activeIndex]!.x / plotWidth) * 100))}%`,
                        transform: `translateX(${activeIndex < series.length / 3 ? 0 : activeIndex > (series.length * 2) / 3 ? -100 : -50}%)`,
                      }}
                    >
                      {detail(activeIndex)}
                    </div>
                  )}
                </div>
                <div
                  className="mt-2 flex justify-between gap-2 text-[10px] text-muted-foreground"
                  aria-hidden="true"
                >
                  {xTicks.map((index) => (
                    <span key={series[index].date}>
                      {new Intl.DateTimeFormat(locale, {
                        month: "short",
                        ...(granularity === "month" ? {} : { day: "numeric" }),
                      }).format(new Date(`${series[index].date}T00:00:00`))}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="grid min-h-[170px] place-items-center text-sm text-muted-foreground">
            {tr("insights.noRecords")}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
