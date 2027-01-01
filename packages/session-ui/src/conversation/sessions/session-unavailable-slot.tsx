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
import {
  isQueueResumable,
  latestSessionSchedule,
  personStoppedQueue,
  queueResumeWriteBlocked,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import { usageLimitContinueAt, usageLimitTime } from "../../usage-limit-copy";
import { bindQueueAction, type queueWriteGrant } from "./queue-write-grant";
import { queuePauseReason, type QueueRecoveryReason } from "./queue-pause-recovery";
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
  authorizationHint: string;
  checkAuthorization: string;
  check: string;
  pauseUnverified: string;
  stateChanged: string;
  resumedDuringTurn: string;
  restartQueueLabel: string;
  restartQueueHint: string;
  confirmQueueAfterRestart: string;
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
    turnBlocked: "当前轮次结束前无法恢复",
    authorizationHint: "请在设备授权设置中确认权限。",
    checkAuthorization: "重新核验授权",
    pauseUnverified: "原因待核",
    stateChanged: "会话状态已变化，请重新读取",
    resumedDuringTurn: "队列已恢复，等待当前轮结束",
    restartQueueLabel: "重启后需确认待发队列",
    restartQueueHint: "确认后，待发消息可以继续发送。",
    confirmQueueAfterRestart: "确认并恢复队列",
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
    turnBlocked: "目前回合結束前無法恢復",
    authorizationHint: "請在裝置授權設定中確認權限。",
    checkAuthorization: "重新核驗授權",
    pauseUnverified: "原因待核",
    stateChanged: "會話狀態已變更，請重新讀取",
    resumedDuringTurn: "佇列已恢復，等待目前回合結束",
    restartQueueLabel: "重新啟動後需確認待傳佇列",
    restartQueueHint: "確認後，待傳訊息可以繼續傳送。",
    confirmQueueAfterRestart: "確認並恢復佇列",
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
    turnBlocked: "Resume is blocked by the current turn",
    authorizationHint: "Check the permissions in device access settings.",
    checkAuthorization: "Recheck authorization",
    pauseUnverified: "Reason unverified",
    stateChanged: "Session state changed. Read it again.",
    resumedDuringTurn: "Queue resumed · Waiting for the current turn",
    restartQueueLabel: "Confirm the queue after restart",
    restartQueueHint: "Confirm to let pending messages continue sending.",
    confirmQueueAfterRestart: "Confirm and resume queue",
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
    turnBlocked: "現在のターンが終了するまで再開できません",
    authorizationHint: "デバイスのアクセス設定で権限を確認してください。",
    checkAuthorization: "認証状態を再確認",
    pauseUnverified: "理由未確認",
    stateChanged: "セッションの状態が変わりました。再読み込みしてください。",
    resumedDuringTurn: "キューを再開しました · 現在のターンの終了待ち",
    restartQueueLabel: "再起動後のキューを確認してください",
    restartQueueHint: "確認すると、送信待ちのメッセージを送信できるようになります。",
    confirmQueueAfterRestart: "確認してキューを再開",
    check: "確認",
  },
} satisfies Record<InteractionLocale, SlotCopy>;

export function sessionQueueRecoveryCopy(
  locale: InteractionLocale,
  reason: QueueRecoveryReason,
  live?: Live,
) {
  const copy = slotCopy[locale];
  const continueAt = usageLimitContinueAt(live?.usageLimit);
  const labels = {
    quota:
      continueAt === null
        ? copy.quotaWaiting
        : copy.quotaWaitingUntil(usageLimitTime(locale, continueAt)),
    authorization: copy.authorizationRequired,
    unconfirmed: copy.checkUnconfirmed,
    unverified: copy.pauseUnverified,
    turn: copy.turnBlocked,
    stale: copy.stateChanged,
    restart: copy.restartQueueLabel,
  };
  return {
    label: labels[reason],
    hint:
      reason === "authorization"
        ? copy.authorizationHint
        : reason === "restart"
          ? copy.restartQueueHint
          : undefined,
    confirm: reason === "restart" ? copy.confirmQueueAfterRestart : undefined,
    check:
      reason === "authorization"
        ? copy.checkAuthorization
        : reason !== "quota" && reason !== "turn"
          ? copy.check
          : undefined,
  };
}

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
  queueResumeRefusal: refusal,
  queueResumedDuringTurn,
  notDispatchedText,
  notDispatchedActionKind = "send",
  showNotDispatched = false,
  onRetrySend,
  blocksOutcome,
  revision,
  fork,
  refresh,
  recheckQueue = refresh,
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
  queueResumeRefusal?: QueueRecoveryReason;
  queueResumedDuringTurn?: boolean;
  notDispatchedText?: string;
  notDispatchedActionKind?: "send" | "control" | "queue-resume";
  showNotDispatched?: boolean;
  onRetrySend?: () => Promise<unknown> | void;
  blocksOutcome?: (action: SessionAction) => boolean;
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
  recheckQueue?: () => Promise<void>;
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
    personStopPausesQueue: personStoppedQueue(sessionId, selectedLive, capabilities),
  });
  const scheduleScope = String(pauseGeneration);
  const resuming = resumingScope === scheduleScope;
  const pause = queuePauseReason(
    sessionId,
    schedule,
    slotQueue,
    personStoppedQueue(sessionId, selectedLive, capabilities),
  );
  const intent = pause === "restart" ? "restart" : "manual";
  const queueResumable = isQueueResumable({
    sessionId,
    access,
    live: selectedLive,
    capabilities,
    hasPendingQueue: slotHasPendingQueue,
    queue: slotQueue,
    intent,
    queueActionAllowed:
      queueWriteAllowed && !queueResumeWriteBlocked(noticeReason, actionUnavailableReason),
    readError: slotQueueReadError,
  });
  const queuePaused = !inlineQueueRecovery && queueResumable;
  const verifyRecovery = async () => {
    if (pendingRefresh.current) return;
    pendingRefresh.current = true;
    setRefreshing(true);
    try {
      await recheckQueue();
    } finally {
      pendingRefresh.current = false;
      if (mounted.current) setRefreshing(false);
    }
  };
  const canResume = !!(
    queuePaused &&
    !waitingForQueue &&
    (intent !== "restart" || writeGrant?.isCurrent() === true) &&
    runSessionAction &&
    online &&
    controlReady &&
    !busy &&
    resumingScope === undefined &&
    !writerBlocked &&
    !blocksOutcome?.("queue-resume")
  );

  const resumeGrant = useQueueResumeGrant(pauseGeneration, canResume);
  const restartConfirming = intent === "restart" && queuePaused && (canResume || resuming);
  const recovery = refusal ?? (pause === "manual" || restartConfirming ? undefined : pause);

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

  if (
    writerCleanupRestartRequired(sessionId, access, selectedLive, capabilities) ||
    writerRecoverable
  )
    return writerRecovery();

  if (
    recovery &&
    (!showNotDispatched || notDispatchedActionKind === "queue-resume") &&
    !(selectedLive?.status === "outcome-unknown" && pause === "unconfirmed" && !refusal)
  ) {
    const isAuthorization = recovery === "authorization";
    const { label, hint, check } = sessionQueueRecoveryCopy(locale, recovery, selectedLive);
    return (
      <SessionStatusSlot
        slot="B"
        tone={isAuthorization ? "red" : "amber"}
        label={recovery === "unverified" ? `${copy.queuePaused} · ${label}` : label}
        scope={hint}
        actions={
          check
            ? [
                {
                  id: isAuthorization ? "check-authorization" : "check",
                  label: check,
                  variant: "outline",
                  disabled: busy || refreshing || !online || access.status !== "approved",
                  busy: refreshing,
                  onClick: () => void verifyRecovery().catch(() => undefined),
                },
              ]
            : []
        }
      />
    );
  }

  if (queueResumedDuringTurn)
    return <SessionStatusSlot slot="B" tone="muted" label={copy.resumedDuringTurn} />;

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
        const fields = bindQueueAction("queue-resume", writeGrant, undefined, intent);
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
      id: intent === "restart" ? "confirm-queue-restart" : "queue-resume",
      generation: pauseGeneration,
      label: resuming
        ? copy.resuming
        : intent === "restart"
          ? copy.confirmQueueAfterRestart
          : resumeFailed
            ? copy.retry
            : copy.resume,
      variant: "outline",
      disabled: !canResume,
      busy: resuming,
      onClick: () => void resumeQueue(),
    };
    return (
      <SessionStatusSlot
        slot="B"
        tone={resuming ? "blue" : resumeFailed ? "red" : "amber"}
        label={
          resumeFailed
            ? copy.resumeFailed
            : intent === "restart"
              ? copy.restartQueueLabel
              : copy.queuePaused
        }
        scope={intent === "restart" ? copy.restartQueueHint : undefined}
        busy={resuming}
        actions={canResume || resuming ? [resume] : []}
      />
    );
  }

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

  return null;
}
