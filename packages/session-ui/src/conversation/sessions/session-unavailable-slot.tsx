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
import { ClaudeSessionReconcile } from "../../agents/claude-code/session-reconcile";
import { isCodexFollowerUnavailable } from "../../agents/session-turn-controls";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";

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
  const turnNeedsReconcile =
    bannerReconcileOutcome && selectedLive?.executionMode === "claude-managed";
  const queueNeedsReconcile = schedule?.paused === true && schedule.requiresReconcile === true;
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

  if (codexUnavailable) {
    const canRefresh = access.status === "approved" && !busy && !refreshing;
    const refreshCodex = async () => {
      if (!canRefresh || pendingRefresh.current) return;
      pendingRefresh.current = true;
      setRefreshing(true);
      try {
        await refresh();
      } catch {
        // The refreshed live state determines whether following recovered.
      } finally {
        pendingRefresh.current = false;
        if (mounted.current) setRefreshing(false);
      }
    };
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
            disabled: !canRefresh,
            busy: refreshing,
            onClick: () => void refreshCodex(),
          },
        ]}
      />
    );
  }

  return null;
}
