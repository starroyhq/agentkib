import { useLayoutEffect, useState } from "react";
import { projectAgentLocale } from "./project-agent-copy";
import type { ProjectAgentNoticeClock } from "./conversation/sessions/project-agent-notice";
import { projectAgentRetryRemaining } from "./project-agent-worker-admission";

export function ProjectAgentAdmissionRetry({
  locale,
  retryAt,
  clock,
}: {
  locale: string;
  retryAt?: number;
  clock?: ProjectAgentNoticeClock;
}) {
  // Each timer delivers a fresh time sample even when the overview has not changed.
  const [sample, setSample] = useState<{
    clock?: ProjectAgentNoticeClock;
    retryAt?: number;
    now: number;
  }>();
  const remaining =
    sample && sample.clock === clock && sample.retryAt === retryAt
      ? projectAgentRetryRemaining(retryAt, clock, sample.now)
      : 0;
  const unit = remaining > 60_000 ? "minute" : "second";
  const interval = unit === "minute" ? 60_000 : 1_000;
  const count = Math.ceil(remaining / interval);
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      const now = performance.now();
      const left = projectAgentRetryRemaining(retryAt, clock, now);
      setSample({ clock, retryAt, now });
      if (left <= 0) return;
      const step = left > 60_000 ? 60_000 : 1_000;
      timer = setTimeout(schedule, left - (Math.ceil(left / step) - 1) * step);
    }
    schedule();
    return () => clearTimeout(timer);
  }, [retryAt, clock]);

  if (remaining <= 0) return null;
  const time = new Intl.RelativeTimeFormat(projectAgentLocale(locale)).format(count, unit);
  const label =
    locale === "zh-Hant"
      ? `${time}重新核驗`
      : locale.startsWith("zh")
        ? `${time}重新核验`
        : locale.startsWith("ja")
          ? `${time}に再確認`
          : `Check again ${time}`;
  return (
    <p data-worker-admission-retry="" className="m-0 text-xs text-muted-foreground">
      {label}
    </p>
  );
}
