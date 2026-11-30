import {
  ApiError,
  type Access,
  type Live,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import { useEffect, useRef, useState } from "react";
import type { InteractionLocale } from "../../interaction-model";
import { useDelayedBusy } from "../../delayed-busy";
import {
  SessionStatusSlot,
  type SessionStatusSlotAction,
  type SessionStatusSlotTone,
} from "../../session-status-slot";
import { claudeConnectionCopy } from "./connection-copy";

const recoveryCopy = {
  "zh-CN": {
    checking: "核对中",
    occupied: "占用中",
    backgroundProcess: "后台进程",
    stopped: "会话已停止，仅供查看",
    endProcess: "结束进程",
    fork: "另开分叉继续",
  },
  "zh-Hant": {
    checking: "核對中",
    occupied: "佔用中",
    backgroundProcess: "背景程序",
    stopped: "對話已停止，僅供查看",
    endProcess: "結束程序",
    fork: "另開分支繼續",
  },
  "en-US": {
    checking: "Checking",
    occupied: "In use",
    backgroundProcess: "Background process",
    stopped: "Session stopped, read-only",
    endProcess: "End process",
    fork: "Fork & continue",
  },
  "ja-JP": {
    checking: "確認中",
    occupied: "使用中",
    backgroundProcess: "バックグラウンドプロセス",
    stopped: "会話停止（閲覧のみ）",
    endProcess: "プロセスを終了",
    fork: "分岐して続ける",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

function executionLeaseReason(execution: unknown): string | undefined {
  if (!execution || typeof execution !== "object" || !("lease" in execution)) return undefined;
  const lease = (execution as { lease?: { reason?: unknown } }).lease;
  return typeof lease?.reason === "string" ? lease.reason : undefined;
}

export type HostReconciliationPhase = "reconciling" | "unconfirmed";

/**
 * Projects host-observed reconciliation phase from negotiated `live.state.reconciliation`
 * (authoritative when present, including explicit `null`) or top-level `live.reconciliation`.
 */
export function hostReconciliationPhase(live: Live | undefined): HostReconciliationPhase | null {
  if (!live) return null;
  const source =
    live.state && "reconciliation" in live.state && live.state.reconciliation !== undefined
      ? live.state.reconciliation
      : live.reconciliation;
  if (!source || typeof source !== "object") return null;
  const phase = (source as { phase?: unknown }).phase;
  if (phase === "reconciling") return "reconciling";
  if (phase === "unconfirmed" || phase === "reconcile-failed") return "unconfirmed";
  return null;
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

function stoppedStatus(reason: string | undefined, copy: (typeof recoveryCopy)[InteractionLocale]) {
  switch (reason) {
    case "claude-background-task":
    case "claude-unrequested-turn":
    case "claude-protocol-violation":
      return copy.stopped;
    default:
      return undefined;
  }
}

export function ClaudeSessionReconcile({
  visible,
  sessionId,
  access,
  live,
  capabilities,
  client,
  busy,
  locale,
  scope,
  extraActions,
  revision,
  fork,
  refresh,
}: {
  visible: boolean;
  sessionId: string;
  access: Access;
  live?: Live;
  capabilities?: SessionCapabilities;
  client: WebClient;
  busy: boolean;
  locale: InteractionLocale;
  scope?: string;
  extraActions?: readonly SessionStatusSlotAction[];
  revision?: number;
  fork?: () => Promise<unknown>;
  refresh: () => Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const writerBlocked = scope === undefined && isWriterUnconfirmed(live, capabilities, sessionId);
  const hostReconciling =
    visible && !writerBlocked && hostReconciliationPhase(live) === "reconciling";
  const showChecking = useDelayedBusy(checking || hostReconciling);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!visible) return null;
  if (hostReconciling && !checking && !showChecking) return null;
  const canRefresh = access.status === "approved";
  const feature =
    capabilities?.sessionId === sessionId &&
    (scope !== undefined || capabilities.executionMode === "claude-managed")
      ? capabilities.features.reconcile
      : undefined;
  const canEnd =
    writerBlocked &&
    canRefresh &&
    access.protocolVersion === 2 &&
    access.experimentalEnabled &&
    access.device?.manage &&
    capabilities?.sessionId === sessionId &&
    capabilities?.features["end-process"]?.available === true &&
    Number.isSafeInteger(revision);
  const hasRecoveryForkFeature =
    writerBlocked &&
    capabilities?.sessionId === sessionId &&
    capabilities.features["recovery-fork"] !== undefined &&
    fork !== undefined;
  const canFork =
    hasRecoveryForkFeature &&
    canRefresh &&
    access.device?.manage &&
    capabilities?.features["recovery-fork"]?.available === true;
  const copy = claudeConnectionCopy[locale];
  const recovery = recoveryCopy[locale];
  const stoppedReason =
    !writerBlocked && feature?.available === false
      ? stoppedStatus(feature.reason, recovery)
      : undefined;
  const status = showChecking
    ? recovery.checking
    : writerBlocked
      ? recovery.occupied
      : (stoppedReason ?? copy.managedUnconfirmed);
  const slotScope = showChecking
    ? scope
    : writerBlocked
      ? (scope ?? recovery.backgroundProcess)
      : scope;
  const tone: SessionStatusSlotTone = showChecking
    ? "blue"
    : writerBlocked || stoppedReason || failure
      ? "red"
      : "amber";

  async function endOwnedProcess() {
    if (!canRefresh || !canEnd || pending.current || busy) return;
    pending.current = true;
    setChecking(true);
    let failed = false;
    try {
      const result = await client.managedAction("reconcile", {
        agent: "claude-code",
        bootId: access.bootId,
        sessionId,
        requestId: crypto.randomUUID(),
        endOwnedProcess: true,
        expectedRevision: revision,
      });
      if (result.reconciled !== true) failed = true;
    } catch (error) {
      failed = error instanceof ApiError || true;
    }
    try {
      if (mounted.current) await refresh();
    } catch {
      failed = true;
    } finally {
      pending.current = false;
      if (mounted.current) {
        setFailure(failed);
        setChecking(false);
      }
    }
  }

  const actions: SessionStatusSlotAction[] = showChecking ? [] : [...(extraActions ?? [])];
  if (!showChecking && writerBlocked) {
    actions.push({
      id: "end-process",
      label: recovery.endProcess,
      variant: "outline",
      disabled: !canEnd || busy || checking,
      busy: checking,
      onClick: () => void endOwnedProcess(),
    });
    if (hasRecoveryForkFeature) {
      actions.push({
        id: "recovery-fork",
        label: recovery.fork,
        variant: "outline",
        disabled: !canFork || busy || checking,
        onClick: () => void fork(),
      });
    }
  }

  return (
    <SessionStatusSlot
      slot="B"
      tone={tone}
      label={status}
      scope={slotScope}
      busy={checking || hostReconciling}
      busyImmediate={showChecking}
      actions={actions}
    />
  );
}
