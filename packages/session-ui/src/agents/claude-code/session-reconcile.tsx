import {
  type Access,
  type Live,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import { useEffect, useRef, useState } from "react";
import type { InteractionLocale } from "../../interaction-model";
import { SessionStatusSlot, type SessionStatusSlotAction } from "../../session-status-slot";

const recoveryCopy = {
  "zh-CN": {
    occupied: "占用中",
    backgroundProcess: "后台进程",
    endProcess: "结束进程",
    fork: "另开分叉继续",
  },
  "zh-Hant": {
    occupied: "佔用中",
    backgroundProcess: "背景程序",
    endProcess: "結束程序",
    fork: "另開分支繼續",
  },
  "en-US": {
    occupied: "In use",
    backgroundProcess: "Background process",
    endProcess: "End process",
    fork: "Fork & continue",
  },
  "ja-JP": {
    occupied: "使用中",
    backgroundProcess: "バックグラウンドプロセス",
    endProcess: "プロセスを終了",
    fork: "分岐して続ける",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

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

export function ClaudeSessionReconcile({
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
}: {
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
}) {
  const [checking, setChecking] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!isWriterUnconfirmed(live, capabilities, sessionId)) return null;
  const canRefresh = access.status === "approved";
  const canEnd =
    canRefresh &&
    access.protocolVersion === 2 &&
    access.experimentalEnabled &&
    access.device?.manage &&
    capabilities?.sessionId === sessionId &&
    capabilities?.features["end-process"]?.available === true &&
    Number.isSafeInteger(revision);
  const hasRecoveryForkFeature =
    capabilities?.sessionId === sessionId &&
    capabilities.features["recovery-fork"] !== undefined &&
    fork !== undefined;
  const canFork =
    hasRecoveryForkFeature &&
    canRefresh &&
    access.device?.manage &&
    capabilities?.features["recovery-fork"]?.available === true;
  const recovery = recoveryCopy[locale];

  async function endOwnedProcess() {
    if (!canRefresh || !canEnd || pending.current || busy) return;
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

  const actions: SessionStatusSlotAction[] = [
    {
      id: "end-process",
      label: recovery.endProcess,
      variant: "outline",
      disabled: !canEnd || busy || checking,
      busy: checking,
      onClick: () => void endOwnedProcess(),
    },
  ];
  if (hasRecoveryForkFeature) {
    actions.push({
      id: "recovery-fork",
      label: recovery.fork,
      variant: "outline",
      disabled: !canFork || busy || checking,
      onClick: () => void fork(),
    });
  }

  return (
    <SessionStatusSlot
      slot="B"
      tone="red"
      label={recovery.occupied}
      scope={recovery.backgroundProcess}
      busy={checking}
      actions={actions}
    />
  );
}
