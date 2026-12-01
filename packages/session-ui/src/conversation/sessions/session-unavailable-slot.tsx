import { useEffect, useRef, useState } from "react";
import {
  REMOTE_ERROR_CODES,
  type Access,
  type Live,
  type SessionAction,
  type SessionCapabilities,
  type SessionSchedule,
  type WebClient,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import {
  ClaudeSessionReconcile,
  isWriterUnconfirmed,
  type ClaudePausedQueueStatus,
  writerRecoveryActions,
} from "../../agents/claude-code/session-reconcile";
import { isCodexFollowerUnavailable } from "../../agents/session-turn-controls";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";

const slotCopy = {
  "zh-CN": {
    queuePaused: "排队已暂停",
    resume: "恢复",
    resuming: "恢复中",
    resumeFailed: "恢复失败",
    retry: "重试",
    followUnavailable: "跟随不可用",
    refresh: "刷新",
    notSent: "未发送",
    notRun: "未执行",
  },
  "zh-Hant": {
    queuePaused: "排隊已暫停",
    resume: "恢復",
    resuming: "恢復中",
    resumeFailed: "恢復失敗",
    retry: "重試",
    followUnavailable: "跟隨不可用",
    refresh: "重新整理",
    notSent: "未傳送",
    notRun: "未執行",
  },
  "en-US": {
    queuePaused: "Queue paused",
    resume: "Resume",
    resuming: "Resuming",
    resumeFailed: "Resume failed",
    retry: "Retry",
    followUnavailable: "Follow unavailable",
    refresh: "Refresh",
    notSent: "Not sent",
    notRun: "Not run",
  },
  "ja-JP": {
    queuePaused: "キュー一時停止",
    resume: "再開",
    resuming: "再開中",
    resumeFailed: "再開失敗",
    retry: "再試行",
    followUnavailable: "フォロー利用不可",
    refresh: "更新",
    notSent: "未送信",
    notRun: "未実行",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

/** Returns the freshest schedule snapshot across live state and capabilities for `sessionId`. */
export function latestSessionSchedule(
  sessionId: string,
  live?: Live,
  capabilities?: SessionCapabilities,
): SessionSchedule | undefined {
  const liveSchedule = live?.sessionId === sessionId ? live.schedule : undefined;
  const capSchedule = capabilities?.sessionId === sessionId ? capabilities.schedule : undefined;
  if (liveSchedule && capSchedule) {
    return capSchedule.revision > liveSchedule.revision ? capSchedule : liveSchedule;
  }
  return liveSchedule ?? capSchedule;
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
  sessionId,
  access,
  live,
  capabilities,
  client,
  online,
  controlReady,
  hasPendingQueue = false,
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
  sessionId: string;
  access: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  client: WebClient;
  online: boolean;
  controlReady: boolean;
  hasPendingQueue?: boolean;
  busy: boolean;
  locale: InteractionLocale;
  notice?: string;
  noticeReason?: string;
  actionUnavailableReason?: string | null;
  notDispatchedText?: string;
  notDispatchedActionKind?: "send" | "control";
  showNotDispatched?: boolean;
  onRetrySend?: () => Promise<unknown> | void;
  blocksOutcome?: (action: SessionAction) => boolean;
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
  runSessionAction?: (action: SessionAction) => Promise<unknown>;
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
  const usageLimitPause =
    !schedule?.requiresReconcile &&
    selectedLive?.status === "idle" &&
    selectedLive.usageLimit?.continueAt != null;
  const resumeFeature =
    capabilities?.sessionId === sessionId ? capabilities.features["queue-resume"] : undefined;
  const queuePaused =
    schedule?.paused === true &&
    hasPendingQueue &&
    !usageLimitPause &&
    schedule.reason !== "released" &&
    selectedLive?.state?.lease.reason !== "takeover-unconfirmed";
  const codexUnavailable = isSessionCodexFollowUnavailable({
    sessionId,
    live: selectedLive,
    capabilities,
    notice,
    noticeReason,
    actionUnavailableReason,
  });

  const [resuming, setResuming] = useState(false);
  const [resumeFailedRevision, setResumeFailedRevision] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  const pendingResume = useRef(false);
  const pendingRefresh = useRef(false);
  const scheduleScope = `${sessionId}:${schedule?.revision ?? ""}:${schedule?.paused ?? ""}`;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const writerRecovery = (pausedQueue?: ClaudePausedQueueStatus) => (
    <ClaudeSessionReconcile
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
      pausedQueue={pausedQueue}
    />
  );

  if (queuePaused) {
    const resumeUnblocked =
      !writerBlocked && !schedule.requiresReconcile && resumeFeature?.available === true;
    const resumeFailed = resumeUnblocked && resumeFailedRevision === scheduleScope;
    const canResume = !!(
      runSessionAction &&
      access.status === "approved" &&
      access.experimentalEnabled &&
      online &&
      controlReady &&
      !busy &&
      !resuming &&
      !blocksOutcome?.("queue-resume") &&
      resumeUnblocked
    );
    const resumeQueue = async () => {
      if (!canResume || pendingResume.current || !runSessionAction) return;
      pendingResume.current = true;
      setResuming(true);
      setResumeFailedRevision(undefined);
      let ok = false;
      try {
        ok = Boolean(await runSessionAction("queue-resume"));
      } catch {
        ok = false;
      } finally {
        pendingResume.current = false;
        if (mounted.current) {
          setResuming(false);
          if (!ok) setResumeFailedRevision(scheduleScope);
        }
      }
    };
    const resume: SessionStatusSlotAction = {
      id: "queue-resume",
      label: resuming ? copy.resuming : resumeFailed ? copy.retry : copy.resume,
      variant: "outline",
      disabled: !canResume,
      busy: resuming,
      onClick: () => void resumeQueue(),
    };
    if (writerRecoverable) return writerRecovery({ label: copy.queuePaused, resume });
    return (
      <SessionStatusSlot
        slot="B"
        tone={resuming ? "blue" : resumeFailed ? "red" : "amber"}
        label={resumeFailed ? copy.resumeFailed : copy.queuePaused}
        busy={resuming}
        actions={[resume]}
      />
    );
  }

  if (writerRecoverable) return writerRecovery();

  const canRefreshSlot = access.status === "approved" && !busy && !refreshing;
  const runSlotRefresh = async () => {
    if (!canRefreshSlot || pendingRefresh.current) return;
    pendingRefresh.current = true;
    setRefreshing(true);
    try {
      await refresh();
    } catch {
      // The refreshed live state determines whether control recovered.
    } finally {
      pendingRefresh.current = false;
      if (mounted.current) setRefreshing(false);
    }
  };

  if (codexUnavailable) {
    return (
      <SessionStatusSlot
        slot="B"
        tone="muted"
        label={copy.followUnavailable}
        scope="Codex"
        busy={refreshing}
        actions={[
          {
            id: "refresh",
            label: copy.refresh,
            variant: "outline",
            disabled: !canRefreshSlot,
            busy: refreshing,
            onClick: () => void runSlotRefresh(),
          },
        ]}
      />
    );
  }

  if (showNotDispatched) {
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
