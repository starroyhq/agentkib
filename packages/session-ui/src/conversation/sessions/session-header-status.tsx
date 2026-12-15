import { useDelayedBusy } from "../../delayed-busy";
import { DelayedSpinner } from "../../loading-feedback";
import type { InteractionLocale } from "../../interaction-model";
import { sessionTurnStatusLabel, type SessionTurnStatus } from "../../usage-limit-copy";
import type { sessionDisplayState } from "./session-display-state";
import { webLayoutCopy } from "./web-layout-copy";
import "../../agents/antigravity/session-degradation.css";

export function SessionWriterRestartBadge({ label }: { label: string }) {
  return (
    <span
      role="status"
      className="shrink-0 whitespace-nowrap rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-800 dark:text-red-300"
    >
      {label}
    </span>
  );
}

export function SessionHeaderStatus({
  locale,
  status,
  reconnecting,
  live,
}: {
  locale: InteractionLocale;
  status: ReturnType<typeof sessionDisplayState>;
  reconnecting: boolean;
  live?: SessionTurnStatus | null;
}) {
  const showReconnect = useDelayedBusy(reconnecting, 2000);
  const copy = webLayoutCopy[locale];
  if (status.degradation === "usage")
    return (
      <span
        role="status"
        className="agy-degradation rounded-full border px-2 py-0.5 text-xs"
        data-tone="amber"
      >
        {status.label}
      </span>
    );
  if (reconnecting && status.label !== copy.uncertain)
    return showReconnect ? (
      <span
        role="status"
        aria-label={copy.streamReconnecting}
        title={copy.streamReconnecting}
        className="inline-flex shrink-0 items-center"
      >
        <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
      </span>
    ) : null;
  if (status.writerRestart) return <SessionWriterRestartBadge label={status.writerRestart} />;
  const turnLabel = !status.offline && sessionTurnStatusLabel(locale, live);
  if (turnLabel)
    return (
      <span role="status" className="min-w-0 truncate text-muted-foreground">
        {turnLabel}
      </span>
    );
  if (!status.label || status.label === copy.ready) return null;
  // The title keeps the status dot while the transcript owns the receipt.
  if (status.continuation === "status-unknown" || status.label === copy.uncertain)
    return (
      <span role="status" aria-label={status.reason || status.label} title={status.label}>
        <span aria-hidden className="block size-1.5 rounded-full bg-amber-500" />
      </span>
    );
  if (status.label === copy.verifying || (status.loading && status.continuation !== "starting"))
    return (
      <span
        role="status"
        aria-label={status.label}
        title={status.label}
        className="inline-flex shrink-0 items-center"
      >
        <DelayedSpinner active />
      </span>
    );

  const label =
    status.label === copy.readonly || status.label === copy.unverified
      ? copy.readonlyShort
      : status.label === copy.uncertain
        ? copy.uncertainShort
        : status.label;
  return (
    <span
      role="status"
      className={`shrink-0 whitespace-nowrap ${status.tone === "warning" ? "text-amber-700 dark:text-amber-300" : ""}`}
    >
      {label}
    </span>
  );
}
