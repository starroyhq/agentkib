import type { SessionOrchestration, SessionSchedule } from "@agentkib/web-client";
import { useEffect, useEffectEvent, useReducer } from "react";
import { catalogCopy } from "../../catalog-copy";
import { useDelayedBusy } from "../../delayed-busy";
import { DelayedSpinner } from "../../loading-feedback";
import type { InteractionLocale } from "../../interaction-model";
import {
  hasUsageLimitHold,
  sessionTurnStatusLabel,
  usageLimitContinueAt,
  type SessionTurnStatus,
} from "../../usage-limit-copy";
import { composerTerm } from "./composer-layout-copy";
import { sessionAgentCopy } from "./session-agent-copy";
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

export function SessionHeaderIdentity({
  locale,
  role,
}: {
  locale: InteractionLocale;
  role?: SessionOrchestration["role"];
}) {
  if (role !== "lead" && role !== "worker") return null;
  const copy = catalogCopy[locale];
  return (
    <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">
      {role === "lead" ? copy.projectAgent : copy.worker}
    </span>
  );
}

type SchedulingStatusProps = {
  locale: InteractionLocale;
  live?: SessionTurnStatus | null;
  schedule?: SessionSchedule;
  orchestration?: SessionOrchestration;
  recheckQuota?: () => void;
};

export function SessionHeaderSchedulingStatus({
  locale,
  live,
  schedule,
  orchestration,
  recheckQuota,
}: SchedulingStatusProps) {
  const lead = orchestration?.role === "lead" ? orchestration : undefined;
  const delegation = lead?.paused ? lead : undefined;
  const quotaDelegation = delegation?.reason === "usage-limit";
  const quotaQueue = schedule?.paused === true && schedule.reason === "usage-limit";
  const continueAt = usageLimitContinueAt(live?.usageLimit);
  const queuePaused = schedule?.paused === true && schedule.reason !== "released";
  const workerDispatchPaused =
    orchestration?.role === "worker" && schedule?.workerQueueRequiresResume === true;
  const mayContinue =
    (!schedule?.paused || (quotaQueue && !schedule.requiresReconcile)) &&
    (!delegation || quotaDelegation);
  const deadline = live?.status === "idle" && mayContinue ? continueAt : null;
  const sessionId = live?.sessionId;
  const [, updateClock] = useReducer((revision: number) => revision + 1, 0);
  const recheck = useEffectEvent(() => recheckQuota?.());
  useEffect(() => {
    if (deadline === null) return;
    // Re-read once when the shown time is due, without polling a still-held session.
    let timer: ReturnType<typeof setTimeout>;
    function arm(at: number) {
      const wait = Math.max(0, at - Date.now());
      timer = setTimeout(
        () => {
          if (Date.now() < at) arm(at);
          else {
            updateClock();
            recheck();
          }
        },
        Math.min(wait, 2_147_483_647),
      );
    }
    arm(deadline);
    return () => clearTimeout(timer);
  }, [deadline, sessionId]);
  const copy = sessionAgentCopy[locale];
  const turnLabel = sessionTurnStatusLabel(locale, live, { mayContinue });
  const quotaDuringTurn = live?.status !== "idle" && hasUsageLimitHold(live?.usageLimit);
  // The host can still require a resume when the expired reservation left no queued work.
  const staleQuotaHold =
    live?.status === "idle" &&
    live.usageLimit?.manual === "stale" &&
    schedule?.paused === false &&
    schedule.workerQueueRequiresResume === true;
  const quotaLabel =
    (live?.status === "idle" ? turnLabel : undefined) ||
    (quotaDelegation || quotaQueue || quotaDuringTurn || staleQuotaHold
      ? composerTerm(locale, "usageLimited")
      : null);
  const delegationLabel = quotaDelegation
    ? `${copy.projectAgentDelegationPaused} · ${quotaLabel}`
    : copy.projectAgentDelegationPaused;
  const queueLabel =
    quotaQueue && !quotaDelegation
      ? `${copy.sessionQueuePaused} · ${quotaLabel}`
      : copy.sessionQueuePaused;
  const reportsLabel = lead?.reportsUnavailable
    ? copy.reportsUnavailable
    : lead?.reports !== undefined && lead.reports > 0
      ? copy.pendingReports(lead.reports)
      : undefined;
  const style = "min-w-0 truncate text-xs text-muted-foreground";
  return (
    <>
      {live?.status !== "idle" && turnLabel && (
        <span role="status" className={style}>
          {turnLabel}
        </span>
      )}
      {!quotaQueue && !quotaDelegation && quotaLabel && (
        <span role="status" className={style}>
          {quotaLabel}
        </span>
      )}
      {queuePaused && (
        <span role="status" className={style}>
          {queueLabel}
        </span>
      )}
      {delegation && (
        <span role="status" className={style}>
          {delegationLabel}
        </span>
      )}
      {workerDispatchPaused && (
        <span role="status" className={style}>
          {copy.workerDispatchPaused}
        </span>
      )}
      {reportsLabel && (
        <span role="status" className={style}>
          {reportsLabel}
        </span>
      )}
    </>
  );
}

type ConnectionStatusProps = {
  locale: InteractionLocale;
  status: ReturnType<typeof sessionDisplayState>;
  reconnecting: boolean;
};

export function SessionHeaderStatus({
  locale,
  status,
  reconnecting,
  live,
  schedule,
  orchestration,
  recheckQuota,
}: ConnectionStatusProps & SchedulingStatusProps) {
  const connected = !status.offline && !reconnecting;
  return (
    <>
      <SessionHeaderConnectionStatus locale={locale} status={status} reconnecting={reconnecting} />
      <SessionHeaderSchedulingStatus
        locale={locale}
        live={connected ? live : undefined}
        schedule={connected ? schedule : undefined}
        orchestration={orchestration}
        recheckQuota={recheckQuota}
      />
    </>
  );
}

function SessionHeaderConnectionStatus({ locale, status, reconnecting }: ConnectionStatusProps) {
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
  if (!status.label || status.label === copy.ready) return null;
  if (status.label === copy.running)
    return (
      <span role="status" aria-label={status.label} title={status.label}>
        <span aria-hidden className="block size-1.5 rounded-full bg-status-running" />
      </span>
    );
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
