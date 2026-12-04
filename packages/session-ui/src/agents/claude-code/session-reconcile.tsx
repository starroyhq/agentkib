import {
  type Access,
  type Live,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import { useEffect, useRef, useState } from "react";
import type { InteractionLocale } from "../../interaction-model";
import { useSessionPlatform } from "../../session-platform";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";
import type { SessionSurface } from "../../session-surface-copy";
import { WriterLockDraftChip, type WriterLockDraft } from "./writer-lock-draft";

const recoveryCopy = {
  "zh-CN": {
    occupied: "占用中",
    takeover: "接管确认中",
    handback: "交还确认中",
    writeLocked: "写入锁定",
    restartMac: "需重启 Mac",
    restartComputer: "需重启电脑",
    backgroundProcess: "后台进程",
    endProcess: "结束进程",
    fork: "另开分叉继续",
    lockFork: "建立分支",
  },
  "zh-Hant": {
    occupied: "佔用中",
    takeover: "接管確認中",
    handback: "交還確認中",
    writeLocked: "寫入鎖定",
    restartMac: "需重啟 Mac",
    restartComputer: "需重啟電腦",
    backgroundProcess: "背景程序",
    endProcess: "結束程序",
    fork: "另開分支繼續",
    lockFork: "建立分支",
  },
  "en-US": {
    occupied: "In use",
    takeover: "Confirming takeover",
    handback: "Confirming return",
    writeLocked: "Writes locked",
    restartMac: "Restart Mac",
    restartComputer: "Restart computer",
    backgroundProcess: "Background process",
    endProcess: "End process",
    fork: "Fork & continue",
    lockFork: "Fork session",
  },
  "ja-JP": {
    occupied: "使用中",
    takeover: "引き継ぎ確認中",
    handback: "返却確認中",
    writeLocked: "書き込みロック中",
    restartMac: "Mac を再起動",
    restartComputer: "コンピューターを再起動",
    backgroundProcess: "バックグラウンドプロセス",
    endProcess: "プロセスを終了",
    fork: "分岐して続ける",
    lockFork: "分岐を作成",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

export function writerCleanupRestartRequired(
  sessionId: string,
  access?: Access | null,
  live?: Live | null,
  capabilities?: SessionCapabilities,
) {
  return (
    access?.status === "approved" &&
    !!live &&
    live.sessionId === sessionId &&
    live.executionMode === "claude-managed" &&
    live.status === "outcome-unknown" &&
    live.sendEnabled === false &&
    (!live.state?.lease || live.state.lease.reason === "writer-unconfirmed") &&
    capabilities?.sessionId === sessionId &&
    capabilities.features["writer-cleanup-restart"]?.available === true
  );
}

export function writerCleanupRestartLabel(locale: InteractionLocale, surface: SessionSurface) {
  const copy = recoveryCopy[locale];
  return surface === "desktop" ? copy.restartMac : copy.restartComputer;
}

function executionLeaseReason(execution: unknown): string | undefined {
  if (!execution || typeof execution !== "object" || !("lease" in execution)) return undefined;
  const lease = (execution as { lease?: { reason?: unknown } }).lease;
  return typeof lease?.reason === "string" ? lease.reason : undefined;
}

/**
 * D7b / U118: End-process and recovery-fork controls belong strictly to physical
 * owned-child blockage (`writer-unconfirmed`), never ordinary outcome-unknown states.
 * When current live session state carries an authoritative lease projection, trust it
 * over stale capabilities or top-level execution fields for the same session.
 */
export function isWriterUnconfirmed(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  sessionId: string,
): boolean {
  const selectedLive = live?.sessionId === sessionId ? live : undefined;
  const selectedCaps = capabilities?.sessionId === sessionId ? capabilities : undefined;
  if (
    selectedLive?.executionMode !== "claude-managed" ||
    selectedLive.status !== "outcome-unknown" ||
    selectedLive.sendEnabled !== false
  )
    return false;
  // The host offers 结束进程 exactly when its own process is stuck; trust that directly.
  if (selectedCaps?.features?.["end-process"]?.available === true) return true;
  const liveLease = selectedLive?.state?.lease;
  if (liveLease) {
    return liveLease.reason === "writer-unconfirmed";
  }
  const sendControl = selectedLive?.state?.controls?.send;
  return (
    selectedLive?.state?.turn?.cause === "writer-unconfirmed" ||
    (sendControl?.state === "disabled" && sendControl.reason === "writer-unconfirmed") ||
    executionLeaseReason(selectedLive?.execution) === "writer-unconfirmed" ||
    executionLeaseReason(selectedCaps?.execution) === "writer-unconfirmed" ||
    selectedLive?.reason === "writer-unconfirmed"
  );
}

export function writerRecoveryActions(
  sessionId: string,
  access: Access,
  capabilities?: SessionCapabilities,
  revision?: number,
  hasFork = false,
) {
  const features = capabilities?.sessionId === sessionId ? capabilities.features : undefined;
  const canManage = access.status === "approved" && access.device?.manage;
  return {
    canEnd: !!(
      canManage &&
      access.protocolVersion === 2 &&
      access.experimentalEnabled &&
      features?.["end-process"]?.available &&
      Number.isSafeInteger(revision)
    ),
    canFork: !!(canManage && hasFork && features?.["recovery-fork"]?.available),
    hasRecoveryForkFeature: hasFork && features?.["recovery-fork"] !== undefined,
  };
}

export function claudeComposerWriteLock(
  sessionId: string,
  access: Access,
  locale: InteractionLocale,
  live?: Live,
  capabilities?: SessionCapabilities,
  hasFork = false,
): string | undefined {
  if (
    live?.sessionId !== sessionId ||
    live.executionMode !== "claude-managed" ||
    live.sendEnabled !== false ||
    live.status !== "outcome-unknown" ||
    access.status !== "approved" ||
    !access.device?.send
  )
    return;
  const copy = recoveryCopy[locale];
  const lease = live.state?.lease?.reason;
  if (lease === "takeover-unconfirmed") return copy.takeover;
  if (lease === "handback-unconfirmed") return copy.handback;
  if (isWriterUnconfirmed(live, capabilities, sessionId)) {
    const { canEnd, canFork } = writerRecoveryActions(
      sessionId,
      access,
      capabilities,
      live.revision,
      hasFork,
    );
    return canEnd || canFork ? undefined : copy.occupied;
  }
  // Older hosts can prove the write fence without describing the pending lease.
  if (!live.state) return copy.writeLocked;
}

export type ClaudePausedQueueStatus = {
  label: string;
  resume: SessionStatusSlotAction;
};

export function ClaudeSessionReconcile({
  draft,
  sessionId,
  access,
  live,
  capabilities,
  client,
  busy,
  locale,
  revision,
  fork,
  refresh,
  pausedQueue,
}: {
  draft?: WriterLockDraft;
  sessionId: string;
  access: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  client: WebClient;
  busy: boolean;
  locale: InteractionLocale;
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
  pausedQueue?: ClaudePausedQueueStatus;
}) {
  const { kind } = useSessionPlatform();
  const [checking, setChecking] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { canEnd, canFork, hasRecoveryForkFeature } = writerRecoveryActions(
    sessionId,
    access,
    capabilities,
    revision,
    fork !== undefined,
  );
  const restart = writerCleanupRestartRequired(sessionId, access, live, capabilities);
  if (!restart && ((!canEnd && !canFork) || !isWriterUnconfirmed(live, capabilities, sessionId)))
    return null;
  const recovery = recoveryCopy[locale];

  async function endOwnedProcess() {
    if (!canEnd || pending.current || busy) return;
    pending.current = true;
    setChecking(true);
    try {
      await client.managedAction("reconcile", {
        agent: "claude-code",
        bootId: access.bootId,
        sessionId,
        requestId: crypto.randomUUID(),
        endOwnedProcess: true,
        expectedRevision: revision,
      });
    } catch {
      // The refreshed live state determines whether the writer recovered.
    }
    try {
      if (mounted.current) await refresh();
    } catch {
      // Preserve the current writer state until an authoritative update.
    } finally {
      pending.current = false;
      if (mounted.current) setChecking(false);
    }
  }

  const actions: SessionStatusSlotAction[] = [];
  if (!restart || canEnd) {
    actions.push({
      id: "end-process",
      label: recovery.endProcess,
      variant: "outline",
      disabled: !canEnd || busy || checking,
      busy: checking,
      onClick: () => void endOwnedProcess(),
    });
  }
  if (restart ? canFork : hasRecoveryForkFeature) {
    actions.push({
      id: "recovery-fork",
      label: restart ? recovery.lockFork : recovery.fork,
      variant: "outline",
      disabled: !canFork || busy || checking,
      onClick: () => void fork?.(),
    });
  }
  if (pausedQueue) actions.push(pausedQueue.resume);

  return (
    <SessionStatusSlot
      slot="B"
      composerLock={restart}
      tone="red"
      label={
        restart
          ? `${recovery.writeLocked} · ${writerCleanupRestartLabel(locale, kind)}`
          : recovery.occupied
      }
      scope={restart ? undefined : (pausedQueue?.label ?? recovery.backgroundProcess)}
      accessory={restart && draft && <WriterLockDraftChip draft={draft} locale={locale} />}
      busy={checking}
      actions={actions}
    />
  );
}
