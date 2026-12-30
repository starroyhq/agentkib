import { RefreshCw } from "lucide-react";
import { AgentMark } from "@agentkib/agent-identity";
import { cn } from "cn";
import { Button } from "@agentkib/ui/button";
import type {
  AgentKind,
  QuotaPopoverPreferences,
  QuotaProvider,
  QuotaSnapshot,
} from "@/core/types";
import { useI18n } from "@/core/useI18n";
import {
  compareQuotaProviders,
  isQuotaProviderSupported,
  lowestRemaining,
  quotaFreshness,
  quotaSeverity,
  quotaRemaining,
  quotaSample,
  visibleQuotaWindows,
  type QuotaDisplayWindow,
  type QuotaSeverity,
} from "@/features/quota/quota";
import { relativeReset, useQuotaClock } from "@/features/quota/QuotaDisplay";

/** The header has room for up to 3 enabled Agent quota pills next to remote status and the menu. */
const MAX_RINGS = 3;

/** Providers with a window the person shows, the one closest to its limit first. */
export function quotaRingProviders(
  snapshot: QuotaSnapshot | null | undefined,
  preferences: QuotaPopoverPreferences,
): QuotaProvider[] {
  return (snapshot?.providers ?? [])
    .filter((provider) => provider.enabled && isQuotaProviderSupported(provider))
    .filter((provider) => visibleQuotaWindows(provider, preferences).length > 0)
    .sort(compareQuotaProviders)
    .slice(0, MAX_RINGS);
}

function providerAgent(provider: QuotaProvider): AgentKind | undefined {
  const value = `${provider.id} ${provider.name}`.toLowerCase();
  if (value.includes("codex")) return "codex";
  if (value.includes("claude")) return "claude-code";
  if (value.includes("cursor")) return "cursor";
  return undefined;
}

const ringTone: Record<QuotaSeverity, string> = {
  healthy: "text-primary",
  warning: "text-[var(--mb-waiting)]",
  danger: "text-[var(--mb-danger)]",
};

const barTone: Record<QuotaSeverity, string> = {
  healthy: "bg-primary",
  warning: "bg-[var(--mb-waiting)]",
  danger: "bg-[var(--mb-danger)]",
};

/**
 * One Agent's quota as a compact header pill: micro-ring with Agent mark plus the tightest
 * window's remaining percentage right beside it.
 */
export function QuotaRing({
  provider,
  selected,
  onClick,
}: {
  provider: QuotaProvider;
  selected: boolean;
  onClick: () => void;
}) {
  const { tr } = useI18n();
  const remaining = lowestRemaining(provider);
  const known = remaining !== undefined;
  const value = remaining ?? 0;
  const rounded = Math.round(value);
  const severity = known ? quotaSeverity(value) : undefined;
  const exhausted = known && rounded <= 0;
  const agent = providerAgent(provider);
  const radius = 8.25;
  const length = 2 * Math.PI * radius;
  return (
    <Button
      variant="bare"
      size="content"
      aria-pressed={selected}
      aria-label={
        known
          ? tr("menubar.quotaRing", { name: provider.name, value: rounded })
          : tr("menubar.quotaRingUnknown", { name: provider.name })
      }
      className={cn(
        "menubar-pill inline-flex h-7 shrink-0 items-center gap-1 rounded-full pl-1 pr-2 text-xs font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        exhausted && "menubar-pill-danger",
        selected && "border-[var(--mb-ink)]/40 bg-[var(--mb-pill-hover)]",
      )}
      onClick={onClick}
    >
      <span className="relative grid size-5 shrink-0 place-items-center">
        <svg aria-hidden="true" viewBox="0 0 20 20" className="absolute size-5 -rotate-90">
          <circle cx="10" cy="10" r={radius} fill="none" strokeWidth="2" stroke="var(--mb-track)" />
          {known && severity && (
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              stroke="currentColor"
              strokeDasharray={`${(value / 100) * length} ${length}`}
              className={ringTone[severity]}
            />
          )}
        </svg>
        {agent ? (
          <AgentMark agent={agent} size={11} />
        ) : (
          <span className="text-[9px] font-semibold uppercase text-[var(--mb-ink-muted)]">
            {provider.name.slice(0, 1)}
          </span>
        )}
      </span>
      <span
        className={cn(
          "leading-none",
          !exhausted && severity === "danger" && "text-[var(--mb-danger)]",
          severity === "warning" && "text-[var(--mb-waiting)]",
        )}
      >
        {known ? `${rounded}%` : "—"}
      </span>
    </Button>
  );
}

/** The chosen Agent's windows, opened in place under the header as a floating sub-tile. */
export function QuotaPanel({
  provider,
  snapshot,
  preferences,
  refreshing,
  error,
  onRefresh,
  onOpen,
}: {
  provider: QuotaProvider;
  snapshot: QuotaSnapshot;
  preferences: QuotaPopoverPreferences;
  refreshing: boolean;
  error?: string;
  onRefresh: () => void;
  onOpen: () => void;
}) {
  const { tr, formatRelativeTime } = useI18n();
  const agent = providerAgent(provider);
  const windows = visibleQuotaWindows(provider, preferences);
  const sample = quotaSample(snapshot, provider);
  const now = useQuotaClock(NaN, sample.staleAt);
  const stale = quotaFreshness(sample, now) !== "fresh";
  return (
    <section
      aria-label={provider.name}
      className="menubar-tile mx-[var(--mb-pad-x)] grid grid-cols-[minmax(0,1fr)] gap-2.5 px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        {agent && <AgentMark agent={agent} size={15} />}
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{provider.name}</h2>
        <span
          className={cn(
            "text-[11px] text-[var(--mb-ink-muted)]",
            stale && "text-[var(--mb-waiting)]",
          )}
        >
          {stale
            ? tr("quota.freshness.stale")
            : formatRelativeTime(sample.measuredAt ?? snapshot.fetched_at)}
        </span>
        <Button
          variant="bare"
          size="content"
          aria-label={tr("quota.refresh")}
          disabled={refreshing}
          className="menubar-row-button grid size-6 place-items-center rounded-md text-[var(--mb-ink-muted)] outline-none hover:text-[var(--mb-ink)] focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50"
          onClick={onRefresh}
        >
          <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
        </Button>
      </div>
      {windows.map((item) => (
        <QuotaBar key={item.key} item={item} snapshot={snapshot} provider={provider} />
      ))}
      {error && <p className="text-xs text-[var(--mb-waiting)]">{error}</p>}
      <Button
        variant="bare"
        size="content"
        className="justify-self-start rounded-md font-medium text-primary-text underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
        onClick={onOpen}
      >
        <span className="text-xs">{tr("menubar.openQuota")}</span>
      </Button>
    </section>
  );
}

function QuotaBar({
  item,
  snapshot,
  provider,
}: {
  item: QuotaDisplayWindow;
  snapshot: QuotaSnapshot;
  provider: QuotaProvider;
}) {
  const { tr } = useI18n();
  const resetAt = item.window.reset_at ? Date.parse(item.window.reset_at) : NaN;
  const sample = quotaSample(snapshot, provider, item.account);
  const now = useQuotaClock(resetAt, sample.staleAt);
  const displayRemaining = quotaRemaining(item.window);
  const known = displayRemaining !== undefined;
  const remaining = displayRemaining ?? 0;
  const severity = known ? quotaSeverity(remaining) : undefined;
  const stale = quotaFreshness(sample, now) !== "fresh";
  const reset =
    !Number.isFinite(resetAt) || resetAt <= now
      ? undefined
      : tr("quota.resets", { time: relativeReset(resetAt - now, tr) });
  const detail = known
    ? [
        tr("quota.remaining", { value: Math.round(remaining) }),
        stale ? tr("quota.freshness.stale") : reset,
      ]
        .filter(Boolean)
        .join(" · ")
    : tr("quota.unavailable");
  return (
    <div className="grid gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate font-medium">
          {item.accountLabel ? `${item.accountLabel} · ` : ""}
          {item.window.label || tr(`quota.window.${item.window.kind}`)}
        </span>
        <span
          className={cn(
            "shrink-0 tabular-nums text-[11px]",
            severity === "danger"
              ? "font-medium text-[var(--mb-danger-fg)]"
              : severity === "warning"
                ? "font-medium text-[var(--mb-waiting)]"
                : "text-[var(--mb-ink-muted)]",
          )}
        >
          {detail}
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-[var(--mb-track)]"
        role={known ? "progressbar" : undefined}
        aria-valuemin={known ? 0 : undefined}
        aria-valuemax={known ? 100 : undefined}
        aria-valuenow={known ? Math.round(remaining) : undefined}
        aria-valuetext={known ? detail : undefined}
      >
        <i
          className={cn("block h-full rounded-[inherit]", severity && barTone[severity])}
          style={{ width: `${remaining}%` }}
        />
      </div>
    </div>
  );
}
