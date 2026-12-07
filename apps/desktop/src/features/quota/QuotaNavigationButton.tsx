import { Button } from "@agentkib/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { QuotaProvider, QuotaSnapshot } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { cn } from "cn";
import { flattenQuotaWindows, quotaFreshness, quotaRemaining, quotaSample } from "./quota";
import { useQuotaClock } from "./QuotaDisplay";

const agents = [
  {
    id: "codex",
    name: "Codex",
    stroke: "stroke-neutral-700 dark:stroke-white",
    dot: "bg-neutral-700 dark:bg-white",
  },
  {
    id: "claude",
    name: "Claude Code",
    stroke: "stroke-[#d97757]",
    dot: "bg-[#d97757]",
  },
] as const;

function minimumWindow(providers: QuotaProvider[], agent: "codex" | "claude") {
  return providers
    .filter((provider) => {
      const id = provider.id.trim().toLowerCase();
      return provider.enabled && (id === agent || (agent === "claude" && id === "claude-code"));
    })
    .flatMap(flattenQuotaWindows)
    .flatMap((item) => {
      const remaining = quotaRemaining(item.window);
      return remaining === undefined ? [] : [{ ...item, remaining }];
    })
    .reduce<(ReturnType<typeof flattenQuotaWindows>[number] & { remaining: number }) | undefined>(
      (minimum, item) => (!minimum || item.remaining < minimum.remaining ? item : minimum),
      undefined,
    );
}

export function QuotaNavigationButton({
  snapshot,
  label,
  active,
  shortcut,
  onClick,
}: {
  snapshot?: QuotaSnapshot;
  label: string;
  active: boolean;
  shortcut?: string;
  onClick: () => void;
}) {
  const { tr } = useI18n();
  const sampled = agents.map((agent) => {
    const item = minimumWindow(snapshot?.providers ?? [], agent.id);
    const provider = snapshot?.providers.find(({ id }) => id === item?.providerId);
    return {
      ...agent,
      item,
      sample: snapshot && item ? quotaSample(snapshot, provider, item.account) : undefined,
    };
  });
  const nextExpiry = Math.min(
    ...sampled.map(({ sample }) => sample?.staleAt ?? NaN).filter((expiry) => expiry > Date.now()),
  );
  const now = useQuotaClock(NaN, Number.isFinite(nextExpiry) ? nextExpiry : NaN);
  const segments = sampled.map(({ sample, item, ...agent }) => {
    const remaining = item?.remaining;
    const stale = !!sample && quotaFreshness(sample, now) !== "fresh";
    return {
      ...agent,
      item,
      remaining,
      stale,
      description:
        remaining === undefined
          ? tr("quota.unavailable")
          : `${tr("quota.remaining", { value: Math.round(remaining) })} · ${tr("quota.lowestRemaining")}`,
    };
  });
  const description = segments
    .map(
      (segment) =>
        `${segment.name}: ${segment.description}${segment.stale ? ` · ${tr("quota.freshness.stale")}` : ""}`,
    )
    .join("; ");
  const codexLength = (segments[0].remaining ?? 0) / 2;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="bare"
            size="content"
            className={cn("activity-bar-item", active && "activity-bar-item-active")}
            aria-label={label}
            aria-description={description}
            aria-current={active ? "page" : undefined}
            aria-keyshortcuts={shortcut}
            onClick={onClick}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              strokeWidth="2.4"
              aria-hidden="true"
            >
              <circle
                cx="12"
                cy="12"
                r="10.5"
                stroke="var(--sidebar-foreground)"
                opacity="0.22"
                strokeDasharray={
                  segments.every((segment) => segment.remaining === undefined) ? "2 3" : undefined
                }
              />
              <g transform="rotate(-90 12 12)">
                {segments.map((segment) => {
                  const length = (segment.remaining ?? 0) / 2;
                  return length > 0 ? (
                    <circle
                      key={segment.id}
                      cx="12"
                      cy="12"
                      r="10.5"
                      pathLength="100"
                      className={segment.stroke}
                      opacity={segment.stale ? 0.55 : 1}
                      strokeDasharray={`${length} ${100 - length}`}
                      strokeDashoffset={segment.id === "codex" ? 0 : -codexLength}
                    />
                  ) : null;
                })}
              </g>
            </svg>
            <span className="sr-only">{label}</span>
          </Button>
        }
      />
      <TooltipContent side="right" className="max-w-72">
        <div className="font-medium">{label}</div>
        {segments.map((segment) => (
          <div key={segment.id} className="mt-2">
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  segment.remaining === 0 ? "bg-[var(--red)]" : segment.dot,
                )}
                aria-hidden="true"
              />
              <span>
                {segment.name} · {segment.description}
              </span>
            </div>
            {segment.item && (
              <div className="mt-0.5 pl-3.5 text-muted-foreground">
                {segment.item.accountLabel && `${segment.item.accountLabel} · `}
                {segment.item.window.label || tr(`quota.window.${segment.item.window.kind}`)}
              </div>
            )}
            {segment.stale && (
              <div className="mt-0.5 pl-3.5 text-muted-foreground">{tr("quota.staleReset")}</div>
            )}
          </div>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}
