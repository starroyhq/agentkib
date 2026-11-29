import {
  ApiError,
  type Access,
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
    cleanup: "进程退出未确认，仅供查看",
    stopped: "会话已停止，仅供查看",
    endProcess: "结束进程",
    fork: "另开分叉继续",
  },
  "zh-Hant": {
    checking: "核對中",
    cleanup: "程序尚未確認結束，僅供查看",
    stopped: "對話已停止，僅供查看",
    endProcess: "結束程序",
    fork: "另開分支繼續",
  },
  "en-US": {
    checking: "Checking",
    cleanup: "Process exit unconfirmed, read-only",
    stopped: "Session stopped, read-only",
    endProcess: "End process",
    fork: "Fork & continue",
  },
  "ja-JP": {
    checking: "確認中",
    cleanup: "プロセスの終了未確認（閲覧のみ）",
    stopped: "会話停止（閲覧のみ）",
    endProcess: "プロセスを終了",
    fork: "分岐して続ける",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

function unavailableStatus(
  reason: string | undefined,
  copy: (typeof recoveryCopy)[InteractionLocale],
) {
  switch (reason) {
    case "claude-owner-check-unavailable":
      return copy.cleanup;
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
  const showChecking = useDelayedBusy(checking);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!visible) return null;
  const canRefresh = access.status === "approved";
  const feature =
    capabilities?.sessionId === sessionId &&
    (scope !== undefined || capabilities.executionMode === "claude-managed")
      ? capabilities.features.reconcile
      : undefined;
  const canEnd =
    canRefresh &&
    access.protocolVersion === 2 &&
    access.experimentalEnabled &&
    access.device?.manage &&
    capabilities?.sessionId === sessionId &&
    capabilities?.features["end-process"]?.available === true &&
    Number.isSafeInteger(revision);
  const canFork =
    canRefresh &&
    access.device?.manage &&
    capabilities?.sessionId === sessionId &&
    capabilities.features["recovery-fork"]?.available === true &&
    fork !== undefined;
  const copy = claudeConnectionCopy[locale];
  const recovery = recoveryCopy[locale];
  const disabledReason =
    feature?.available === false ? unavailableStatus(feature.reason, recovery) : undefined;
  const status = showChecking ? recovery.checking : (disabledReason ?? copy.managedUnconfirmed);
  const tone: SessionStatusSlotTone = showChecking
    ? "blue"
    : canEnd || canFork || disabledReason || failure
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
  if (!showChecking && canEnd) {
    actions.push({
      id: "end-process",
      label: recovery.endProcess,
      variant: "outline",
      disabled: busy || checking,
      busy: checking,
      onClick: () => void endOwnedProcess(),
    });
  }
  if (!showChecking && canFork) {
    actions.push({
      id: "recovery-fork",
      label: recovery.fork,
      variant: "outline",
      disabled: busy || checking,
      onClick: () => void fork(),
    });
  }

  return (
    <SessionStatusSlot
      slot="B"
      tone={tone}
      label={status}
      scope={scope}
      busy={checking}
      actions={actions}
    />
  );
}
