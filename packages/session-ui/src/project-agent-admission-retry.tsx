import { useEffect, useReducer } from "react";
import { projectAgentLocale } from "./project-agent-copy";
import type { ProjectAgentNoticeClock } from "./conversation/sessions/project-agent-notice";

function timeLeft(retryAt: number | undefined, clock: ProjectAgentNoticeClock | undefined) {
  // Compatibility: Older hosts omit the Worker recheck time.
  if (typeof retryAt !== "number" || !Number.isSafeInteger(retryAt) || retryAt < 0) return 0;
  const now = clock ? clock.hostTime + (performance.now() - clock.receivedAt) : Date.now();
  return retryAt - now;
}

export function ProjectAgentAdmissionRetry({
  locale,
  retryAt,
  clock,
}: {
  locale: string;
  retryAt?: number;
  clock?: ProjectAgentNoticeClock;
}) {
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const remaining = timeLeft(retryAt, clock);
  const unit = remaining > 60_000 ? "minute" : "second";
  const interval = unit === "minute" ? 60_000 : 1_000;
  const count = Math.ceil(remaining / interval);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      const left = timeLeft(retryAt, clock);
      if (left <= 0) return;
      const step = left > 60_000 ? 60_000 : 1_000;
      timer = setTimeout(
        () => {
          refresh();
          schedule();
        },
        left - (Math.ceil(left / step) - 1) * step,
      );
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
