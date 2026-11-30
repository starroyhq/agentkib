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
  hostReconciliationPhase,
} from "../../agents/claude-code/session-reconcile";
import { isCodexFollowerUnavailable } from "../../agents/session-turn-controls";
import { useDelayedBusy } from "../../delayed-busy";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";
import type { PendingControl } from "./pending-controls";

const SEND_OUTCOME_KINDS: readonly PendingControl["kind"][] = ["send", "steer", "queue-add"];

const slotCopy = {
  "zh-CN": {
    queueScope: "队列",
    queuePaused: "排队已暂停",
    resume: "恢复",
    resuming: "恢复中",
    resumeFailed: "恢复失败",
    retry: "重试",
    followUnavailable: "跟随不可用",
    refresh: "刷新",
    checking: "核对中",
    outcomeUnconfirmed: "结果未确认",
    notSent: "未发送",
    notRun: "未执行",
  },
  "zh-Hant": {
    queueScope: "佇列",
    queuePaused: "排隊已暫停",
    resume: "恢復",
    resuming: "恢復中",
    resumeFailed: "恢復失敗",
    retry: "重試",
    followUnavailable: "跟隨不可用",
    refresh: "重新整理",
    checking: "核對中",
    outcomeUnconfirmed: "結果未確認",
    notSent: "未傳送",
    notRun: "未執行",
  },
  "en-US": {
    queueScope: "Queue",
    queuePaused: "Queue paused",
    resume: "Resume",
    resuming: "Resuming",
    resumeFailed: "Resume failed",
    retry: "Retry",
    followUnavailable: "Follow unavailable",
    refresh: "Refresh",
    checking: "Checking",
    outcomeUnconfirmed: "Outcome unconfirmed",
    notSent: "Not sent",
    notRun: "Not run",
  },
  "ja-JP": {
    queueScope: "キュー",
    queuePaused: "キュー一時停止",
    resume: "再開",
    resuming: "再開中",
    resumeFailed: "再開失敗",
    retry: "再試行",
    followUnavailable: "フォロー利用不可",
    refresh: "更新",
    checking: "確認中",
    outcomeUnconfirmed: "結果未確認",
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
 * Slot B dock bar directly above the composer for unavailable session states:
 * 1. Turn or host queue unconfirmed outcome (single merged reconcile entry)
 * 2. Host queue paused (without locking manual sending; yields to scheduled usage-limit countdown)
 * 3. Codex App follow unavailable (`codex-desktop-ipc-unavailable`)
 */
export function SessionUnavailableSlot({
  sessionId,
  access,
  live,
  capabilities,
  client,
  online,
  controlReady,
  busy,
  locale,
  bannerReconcileOutcome,
  notice,
  noticeReason,
  actionUnavailableReason,
  selectedOutcomes,
  canContinueOutcome,
  notDispatchedText,
  notDispatchedActionKind = "send",
  showNotDispatched = false,
  showUncertain = false,
  onRetrySend,
  blocksOutcome,
  revision,
  fork,
  refresh,
  runSessionAction,
  extraReconcileActions,
}: {
  sessionId: string;
  access: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  client: WebClient;
  online: boolean;
  controlReady: boolean;
  busy: boolean;
  locale: InteractionLocale;
  bannerReconcileOutcome: boolean;
  notice?: string;
  noticeReason?: string;
  actionUnavailableReason?: string | null;
  selectedOutcomes?: readonly PendingControl[];
  canContinueOutcome?: (entry: PendingControl) => boolean;
  continueOutcome?: (requestId: string) => void;
  notDispatchedText?: string;
  notDispatchedActionKind?: "send" | "control";
  showNotDispatched?: boolean;
  showUncertain?: boolean;
  onRetrySend?: () => Promise<unknown> | void;
  blocksOutcome?: (action: SessionAction) => boolean;
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
  runSessionAction?: (action: SessionAction) => Promise<unknown>;
  extraReconcileActions?: readonly SessionStatusSlotAction[];
}) {
  const copy = slotCopy[locale];
  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const schedule = latestSessionSchedule(sessionId, selectedLive, capabilities);
  const pendingSendOutcome = selectedOutcomes?.find((item) =>
    SEND_OUTCOME_KINDS.includes(item.kind),
  );
  const hostTurnUnconfirmed =
    selectedLive?.status === "outcome-unknown" ||
    selectedLive?.reason === "control-outcome-unconfirmed";
  const turnNeedsReconcile =
    bannerReconcileOutcome &&
    selectedLive?.executionMode === "claude-managed" &&
    (hostTurnUnconfirmed || !pendingSendOutcome);
  const resumeQueueAvailable =
    capabilities?.sessionId === sessionId &&
    capabilities.features["queue-resume"]?.available === true;
  const queueNeedsReconcile =
    schedule?.paused === true && schedule.requiresReconcile === true && !resumeQueueAvailable;
  const usageLimitScheduled =
    selectedLive?.status === "idle" && selectedLive.usageLimit?.continueAt != null;
  const queuePaused =
    !turnNeedsReconcile &&
    !queueNeedsReconcile &&
    schedule?.paused === true &&
    !usageLimitScheduled;
  const codexUnavailable =
    !turnNeedsReconcile &&
    !queueNeedsReconcile &&
    !queuePaused &&
    isSessionCodexFollowUnavailable({
      sessionId,
      live: selectedLive,
      capabilities,
      notice,
      noticeReason,
      actionUnavailableReason,
    });
  const pendingSendSettled = pendingSendOutcome
    ? canContinueOutcome?.(pendingSendOutcome) === true
    : false;
  const checkingPendingSend =
    !turnNeedsReconcile &&
    !queueNeedsReconcile &&
    !queuePaused &&
    !codexUnavailable &&
    !!pendingSendOutcome &&
    !pendingSendSettled;
  // U44 + D7b: Keep Slot B silent for <300ms after auto-reconciliation begins.
  const showCheckingPendingSend = useDelayedBusy(checkingPendingSend);
  const hostPhase = hostReconciliationPhase(selectedLive);
  const hostReconcileActive =
    !turnNeedsReconcile &&
    !queueNeedsReconcile &&
    !queuePaused &&
    !codexUnavailable &&
    !pendingSendOutcome &&
    !showNotDispatched &&
    hostPhase !== null;
  const [hostReconcileShownFor, setHostReconcileShownFor] = useState<string>();
  if (
    hostReconcileShownFor !== undefined &&
    (!hostReconcileActive || hostReconcileShownFor !== sessionId)
  ) {
    setHostReconcileShownFor(undefined);
  }
  useEffect(() => {
    if (!hostReconcileActive) return;
    const timer = setTimeout(() => setHostReconcileShownFor(sessionId), 300);
    return () => clearTimeout(timer);
  }, [hostReconcileActive, sessionId]);
  const showHostReconciliation = hostReconcileActive && hostReconcileShownFor === sessionId;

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

  if (turnNeedsReconcile || queueNeedsReconcile) {
    return (
      <ClaudeSessionReconcile
        key={JSON.stringify([sessionId, access.bootId, access.device?.id])}
        visible
        sessionId={sessionId}
        access={access}
        live={selectedLive}
        capabilities={capabilities}
        client={client}
        busy={busy}
        locale={locale}
        scope={!turnNeedsReconcile && queueNeedsReconcile ? copy.queueScope : undefined}
        extraActions={extraReconcileActions}
        revision={revision}
        fork={fork}
        refresh={refresh}
      />
    );
  }

  if (queuePaused) {
    const resumeFeature =
      capabilities?.sessionId === sessionId ? capabilities.features["queue-resume"] : undefined;
    const resumeFailed = resumeFailedRevision === scheduleScope;
    const canResume = !!(
      runSessionAction &&
      access.status === "approved" &&
      access.experimentalEnabled &&
      online &&
      controlReady &&
      !busy &&
      !resuming &&
      !blocksOutcome?.("queue-resume") &&
      resumeFeature?.available === true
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
    return (
      <SessionStatusSlot
        slot="B"
        tone={resuming ? "blue" : resumeFailed ? "red" : "amber"}
        label={resumeFailed ? copy.resumeFailed : copy.queuePaused}
        busy={resuming}
        actions={[
          {
            id: "queue-resume",
            label: resuming ? copy.resuming : resumeFailed ? copy.retry : copy.resume,
            variant: "outline",
            disabled: !canResume,
            busy: resuming,
            onClick: () => void resumeQueue(),
          },
        ]}
      />
    );
  }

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

  if (pendingSendOutcome) {
    if (pendingSendSettled) {
      return (
        <SessionStatusSlot slot="B" tone="amber" label={copy.outcomeUnconfirmed} actions={[]} />
      );
    }
    if (!showCheckingPendingSend) return null;
    return (
      <SessionStatusSlot
        slot="B"
        tone="blue"
        label={copy.checking}
        busy
        busyImmediate
        actions={[]}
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

  if (hostReconcileActive) {
    if (!showHostReconciliation) return null;
    if (hostPhase === "reconciling") {
      return (
        <SessionStatusSlot
          slot="B"
          tone="blue"
          label={copy.checking}
          busy
          busyImmediate
          actions={[]}
        />
      );
    }
    return <SessionStatusSlot slot="B" tone="amber" label={copy.outcomeUnconfirmed} actions={[]} />;
  }

  if (showUncertain) {
    return <SessionStatusSlot slot="B" tone="amber" label={copy.outcomeUnconfirmed} actions={[]} />;
  }

  return null;
}
