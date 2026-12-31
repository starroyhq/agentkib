import { useEffect, useRef, useState } from "react";
import {
  REMOTE_ERROR_CODES,
  type Access,
  type Live,
  type SessionAction,
  type SessionCapabilities,
  type SessionSchedule,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import {
  ClaudeSessionReconcile,
  isWriterUnconfirmed,
  writerCleanupRestartRequired,
  writerRecoveryActions,
} from "../../agents/claude-code/session-reconcile";
import type { WriterLockDraft } from "../../agents/claude-code/writer-lock-draft";
import { isCodexFollowerUnavailable } from "../../agents/session-turn-controls";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";
import { composerTerm } from "./composer-layout-copy";
import {
  isQueueResumable,
  latestSessionSchedule,
  queueResumeWriteBlocked,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import { usageLimitContinueAt, usageLimitTime } from "../../usage-limit-copy";
import { bindQueueAction, type queueWriteGrant } from "./queue-write-grant";
import { useQueuePauseGeneration, useQueueResumeGrant } from "./queue-pause-generation";

type SlotCopy = {
  queuePaused: string;
  resume: string;
  resuming: string;
  resumeFailed: string;
  retry: string;
  followUnavailable: string;
  refresh: string;
  notSent: string;
  notRun: string;
  quotaWaiting: string;
  quotaWaitingUntil: (time: string) => string;
  authorizationRequired: string;
  checkUnconfirmed: string;
  turnBlocked: string;
  reauthorize: string;
  check: string;
};

const slotCopy = {
  "zh-CN": {
    queuePaused: "会话队列已暂停",
    resume: "恢复",
    resuming: "恢复中",
    resumeFailed: "恢复失败",
    retry: "重试",
    followUnavailable: "跟随不可用",
    refresh: "刷新",
    notSent: "未发送",
    notRun: "未执行",
    quotaWaiting: "等待额度恢复",
    quotaWaitingUntil: (time: string) => `等待额度恢复 · ${time}`,
    authorizationRequired: "需要重新授权",
    checkUnconfirmed: "需要核对未确认操作",
    turnBlocked: "当前轮次完成后继续",
    reauthorize: "重新授权",
    check: "核对",
  },
  "zh-Hant": {
    queuePaused: "會話佇列已暫停",
    resume: "恢復",
    resuming: "恢復中",
    resumeFailed: "恢復失敗",
    retry: "重試",
    followUnavailable: "跟隨不可用",
    refresh: "重新整理",
    notSent: "未傳送",
    notRun: "未執行",
    quotaWaiting: "等待額度恢復",
    quotaWaitingUntil: (time: string) => `等待額度恢復 · ${time}`,
    authorizationRequired: "需要重新授權",
    checkUnconfirmed: "需要核對未確認操作",
    turnBlocked: "目前回合完成後繼續",
    reauthorize: "重新授權",
    check: "核對",
  },
  "en-US": {
    queuePaused: "Session queue paused",
    resume: "Resume",
    resuming: "Resuming",
    resumeFailed: "Resume failed",
    retry: "Retry",
    followUnavailable: "Follow unavailable",
    refresh: "Refresh",
    notSent: "Not sent",
    notRun: "Not run",
    quotaWaiting: "Waiting for quota",
    quotaWaitingUntil: (time: string) => `Waiting for quota · ${time}`,
    authorizationRequired: "Authorization required",
    checkUnconfirmed: "Check the unconfirmed operation",
    turnBlocked: "Will continue after the current turn",
    reauthorize: "Reauthorize",
    check: "Check",
  },
  "ja-JP": {
    queuePaused: "セッションキュー一時停止",
    resume: "再開",
    resuming: "再開中",
    resumeFailed: "再開失敗",
    retry: "再試行",
    followUnavailable: "フォロー利用不可",
    refresh: "更新",
    notSent: "未送信",
    notRun: "未実行",
    quotaWaiting: "利用枠の回復待ち",
    quotaWaitingUntil: (time: string) => `利用枠の回復待ち · ${time}`,
    authorizationRequired: "再認証が必要です",
    checkUnconfirmed: "未確認の操作を確認してください",
    turnBlocked: "現在のターン完了後に続行します",
    reauthorize: "再認証",
    check: "確認",
  },
} satisfies Record<InteractionLocale, SlotCopy>;

export { latestSessionSchedule };

export function showsPausedSessionQueue(schedule?: SessionSchedule, live?: Live) {
  return (
    schedule?.paused === true &&
    !schedule.requiresReconcile &&
    schedule.reason !== "released" &&
    live?.state?.lease.reason !== "takeover-unconfirmed" &&
    !(schedule.reason === "usage-limit" && live?.usageLimit?.continueAt != null)
  );
}

export function isSessionCodexFollowUnavailable({
  sessionId,
  live,
  capabilities,
  notice,
  noticeReason,
  actionUnavailableReason,
}: {
  sessionId: string;
  live?: Live;
  capabilities?: SessionCapabilities;
  notice?: string;
  noticeReason?: string;
  actionUnavailableReason?: string | null;
}): boolean {
  if (isCodexFollowerUnavailable(live, capabilities, sessionId)) return true;
  if (live?.sessionId === sessionId || capabilities?.sessionId === sessionId) return false;
  return (
    notice === "notDispatched" &&
    (noticeReason === REMOTE_ERROR_CODES.codexDesktopIpcUnavailable ||
      actionUnavailableReason === REMOTE_ERROR_CODES.codexDesktopIpcUnavailable)
  );
}

/**
 * Slot B holds recovery actions for an unconfirmed Claude writer, a paused queue, Codex
 * follow mode and operations known to be unsent. Receipt progress belongs to message rows.
 */
export function SessionUnavailableSlot({
  draft,
  sessionId,
  access,
  live,
  capabilities,
  client,
  online,
  controlReady,
  hasPendingQueue,
  queue,
  queueSnapshot,
  queueGrant,
  queueWriteAllowed = true,
  queueReadError = false,
  inlineQueueRecovery = false,
  busy,
  locale,
  notice,
  noticeReason,
  actionUnavailableReason,
  notDispatchedText,
  notDispatchedActionKind = "send",
  showNotDispatched = false,
  onRetrySend,
  blocksOutcome,
  revision,
  fork,
  refresh,
  runSessionAction,
}: {
  draft?: WriterLockDraft;
  sessionId: string;
  access: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  client: WebClient;
  online: boolean;
  controlReady: boolean;
  hasPendingQueue?: boolean;
  queue?: SessionQueue;
  /** Snapshot owned by the mounted composer, when Slot B is rendered beside it. */
  queueSnapshot?: InlineQueueSnapshot;
  queueGrant?: ReturnType<typeof queueWriteGrant> | null;
  queueWriteAllowed?: boolean;
  queueReadError?: boolean;
  inlineQueueRecovery?: boolean;
  busy: boolean;
  locale: InteractionLocale;
  notice?: string;
  noticeReason?: string;
  actionUnavailableReason?: string | null;
  notDispatchedText?: string;
  notDispatchedActionKind?: "send" | "control" | "queue-resume";
  showNotDispatched?: boolean;
  onRetrySend?: () => Promise<unknown> | void;
  blocksOutcome?: (action: SessionAction) => boolean;
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
  runSessionAction?: (
    action: SessionAction,
    fields?: ReturnType<typeof bindQueueAction>,
  ) => Promise<unknown>;
}) {
  const copy = slotCopy[locale];
  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const schedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  const writerActions = writerRecoveryActions(
    sessionId,
    access,
    capabilities,
    revision,
    fork !== undefined,
  );
  const writerBlocked = isWriterUnconfirmed(selectedLive, capabilities, sessionId);
  const writerRecoverable = writerBlocked && (writerActions.canEnd || writerActions.canFork);
  const codexUnavailable = isSessionCodexFollowUnavailable({
    sessionId,
    live: selectedLive,
    capabilities,
    notice,
    noticeReason,
    actionUnavailableReason,
  });

  const [resumingScope, setResumingScope] = useState<string>();
  const [resumeFailedRevision, setResumeFailedRevision] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  const pendingResume = useRef(false);
  const pendingRefresh = useRef(false);
  const queueSnapshotMatches =
    queueSnapshot?.sessionId === sessionId &&
    queueSnapshot.bootId === access.bootId &&
    queueSnapshot.deviceId === access.device?.id &&
    queueSnapshot.runtimeBootId === selectedLive?.runtimeBootId;
  // Slot B consumes the mounted composer read while it is in scope.
  const slotQueueSnapshot = queueSnapshotMatches ? queueSnapshot : undefined;
  const writeGrant = slotQueueSnapshot ? slotQueueSnapshot.writeGrant : (queueGrant ?? undefined);
  const waitingForQueue = queueGrant !== undefined && !writeGrant?.isCurrent();
  const slotQueue =
    slotQueueSnapshot && slotQueueSnapshot.fresh && !slotQueueSnapshot.error
      ? slotQueueSnapshot.queue
      : queueSnapshotMatches
        ? undefined
        : queue;
  const slotHasPendingQueue =
    slotQueueSnapshot && slotQueueSnapshot.fresh && !slotQueueSnapshot.error
      ? slotQueueSnapshot.hasPendingItems
      : queueSnapshotMatches
        ? undefined
        : hasPendingQueue;
  const slotQueueReadError = queueSnapshotMatches
    ? Boolean(slotQueueSnapshot?.error || !slotQueueSnapshot?.fresh)
    : queueReadError;
  const pauseGeneration = useQueuePauseGeneration({
    sessionId,
    access,
    live,
    schedule,
    queue: slotQueue,
  });
  const scheduleScope = String(pauseGeneration);
  const resuming = resumingScope === scheduleScope;
  const queueResumable = isQueueResumable({
    sessionId,
    access,
    live: selectedLive,
    capabilities,
    hasPendingQueue: slotHasPendingQueue,
    queue: slotQueue,
    queueActionAllowed:
      queueWriteAllowed && !queueResumeWriteBlocked(noticeReason, actionUnavailableReason),
    readError: slotQueueReadError,
  });
  const queuePaused = !inlineQueueRecovery && queueResumable;
  const pauseReason = schedule?.paused === true ? schedule.reason : undefined;
  const honestPause =
    schedule?.paused === true &&
    (pauseReason === "usage-limit" ||
      pauseReason === "authorization-changed" ||
      pauseReason === "control-outcome-unconfirmed" ||
      pauseReason === "scheduled-input-unconfirmed");
  const continueAt = usageLimitContinueAt(selectedLive?.usageLimit);
  const honestPauseLabel =
    pauseReason === "usage-limit"
      ? continueAt !== null
        ? slotCopy[locale].quotaWaitingUntil(usageLimitTime(locale, continueAt))
        : slotCopy[locale].quotaWaiting
      : pauseReason === "authorization-changed"
        ? slotCopy[locale].authorizationRequired
        : pauseReason === "control-outcome-unconfirmed" ||
            pauseReason === "scheduled-input-unconfirmed"
          ? slotCopy[locale].checkUnconfirmed
          : slotCopy[locale].turnBlocked;
  const honestPauseAction =
    pauseReason === "authorization-changed"
      ? slotCopy[locale].reauthorize
      : pauseReason === "control-outcome-unconfirmed" ||
          pauseReason === "scheduled-input-unconfirmed"
        ? slotCopy[locale].check
        : undefined;
  const runHonestPauseAction = honestPauseAction
    ? async () => {
        await refresh();
      }
    : undefined;
  const canResume = !!(
    queuePaused &&
    !waitingForQueue &&
    runSessionAction &&
    online &&
    controlReady &&
    !busy &&
    resumingScope === undefined &&
    !writerBlocked &&
    !blocksOutcome?.("queue-resume")
  );

  const resumeGrant = useQueueResumeGrant(pauseGeneration, canResume);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Codex follow reconnects by itself instead of offering 刷新 (U49). The timer only follows
  // followApproved; the latest refresh comes from a ref so re-renders do not restart it.
  const followApproved = codexUnavailable && access.status === "approved";
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const followReading = useRef(false);
  useEffect(() => {
    if (!followApproved) return;
    const read = () => {
      // One read at a time, and none while the page is not visible.
      if (followReading.current || document.visibilityState === "hidden") return;
      followReading.current = true;
      void latestRefresh
        .current()
        .catch(() => undefined)
        .finally(() => {
          followReading.current = false;
        });
    };
    const timer = window.setInterval(read, 15_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [followApproved]);

  const writerRecovery = () => (
    <ClaudeSessionReconcile
      draft={draft}
      key={JSON.stringify([sessionId, access.bootId, access.device?.id])}
      sessionId={sessionId}
      access={access}
      live={selectedLive}
      capabilities={capabilities}
      client={client}
      busy={busy}
      locale={locale}
      revision={revision}
      fork={fork}
      refresh={refresh}
    />
  );

  if (writerCleanupRestartRequired(sessionId, access, selectedLive, capabilities))
    return writerRecovery();

  if (honestPause) {
    return (
      <SessionStatusSlot
        slot="B"
        tone={pauseReason === "authorization-changed" ? "red" : "amber"}
        label={honestPauseLabel}
        actions={
          runHonestPauseAction
            ? [
                {
                  id: pauseReason === "authorization-changed" ? "reauthorize" : "check",
                  label: honestPauseAction!,
                  variant: "outline",
                  disabled: busy || !online || !controlReady,
                  onClick: () => void runHonestPauseAction(),
                },
              ]
            : []
        }
      />
    );
  }

  if (canResume || (queuePaused && (resuming || waitingForQueue))) {
    const resumeFailed = canResume && resumeFailedRevision === scheduleScope;
    const resumeQueue = async () => {
      if (
        resumeGrant.current !== pauseGeneration ||
        pendingResume.current ||
        writeGrant?.isCurrent() === false ||
        slotQueueSnapshot?.isCurrent?.() === false ||
        !runSessionAction
      )
        return;
      pendingResume.current = true;
      setResumingScope(scheduleScope);
      setResumeFailedRevision(undefined);
      let ok = false;
      try {
        const fields = bindQueueAction("queue-resume", writeGrant);
        ok = Boolean(
          await (fields
            ? runSessionAction("queue-resume", fields)
            : runSessionAction("queue-resume")),
        );
      } catch {
        ok = false;
      } finally {
        pendingResume.current = false;
        if (mounted.current) {
          setResumingScope(undefined);
          if (!ok) setResumeFailedRevision(scheduleScope);
        }
      }
    };
    const resume: SessionStatusSlotAction = {
      id: "queue-resume",
      generation: pauseGeneration,
      label: resuming ? copy.resuming : resumeFailed ? copy.retry : copy.resume,
      variant: "outline",
      disabled: !canResume,
      busy: resuming,
      onClick: () => void resumeQueue(),
    };
    return (
      <SessionStatusSlot
        slot="B"
        tone={resuming ? "blue" : resumeFailed ? "red" : "amber"}
        label={resumeFailed ? copy.resumeFailed : copy.queuePaused}
        busy={resuming}
        actions={canResume || resuming ? [resume] : []}
      />
    );
  }

  if (writerRecoverable) return writerRecovery();

  if (codexUnavailable) {
    return (
      <SessionStatusSlot
        slot="B"
        tone="muted"
        label={copy.followUnavailable}
        scope="Codex"
        busy={refreshing}
      />
    );
  }

  if (showNotDispatched) {
    if (notDispatchedActionKind === "queue-resume" && inlineQueueRecovery) {
      return <SessionStatusSlot slot="B" tone="red" label={copy.resumeFailed} />;
    }
    const canRetrySlot =
      Boolean(onRetrySend) && access.status === "approved" && online && !busy && !refreshing;
    const runSlotRetry = async () => {
      if (!canRetrySlot || pendingRefresh.current || !onRetrySend) return;
      pendingRefresh.current = true;
      setRefreshing(true);
      try {
        await onRetrySend();
      } catch {
        // The retried state determines what shows next.
      } finally {
        pendingRefresh.current = false;
        if (mounted.current) setRefreshing(false);
      }
    };
    return (
      <SessionStatusSlot
        slot="B"
        tone="muted"
        label={
          notDispatchedText?.trim() ||
          (notDispatchedActionKind === "control" ? copy.notRun : copy.notSent)
        }
        busy={refreshing}
        actions={
          onRetrySend
            ? [
                {
                  id: "retry",
                  label: copy.retry,
                  variant: "outline",
                  disabled: !canRetrySlot,
                  busy: refreshing,
                  onClick: () => void runSlotRetry(),
                },
              ]
            : []
        }
      />
    );
  }

  if (
    inlineQueueRecovery &&
    queueResumable &&
    schedule?.paused === true &&
    schedule.reason === "usage-limit" &&
    selectedLive?.usageLimit?.continueAt == null
  ) {
    return <SessionStatusSlot slot="B" tone="amber" label={composerTerm(locale, "usageLimited")} />;
  }

  return null;
}
