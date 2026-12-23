import { useEffect, useState } from "react";
import { projectAgentLocale } from "./project-agent-copy";

export function ProjectAgentAdmissionRetry({
  locale,
  retryAt,
}: {
  locale: string;
  retryAt?: number;
}) {
  const [now, setNow] = useState(Date.now);
  const remaining =
    typeof retryAt === "number" && Number.isSafeInteger(retryAt)
      ? retryAt - Math.max(now, Date.now())
      : 0;
  const unit = remaining > 60_000 ? "minute" : "second";
  const interval = unit === "minute" ? 60_000 : 1_000;
  const count = Math.ceil(remaining / interval);
  useEffect(() => {
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), remaining - (count - 1) * interval);
    return () => clearTimeout(timer);
  }, [remaining, count, interval]);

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
