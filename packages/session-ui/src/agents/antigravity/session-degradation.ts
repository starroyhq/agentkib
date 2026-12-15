import type {
  ConversationSessionSummary,
  Live,
  ResolvedHistoryReference,
  SessionCapabilities,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";

export type SessionDegradationDraft = {
  text: string;
  files: File[];
  references: readonly ResolvedHistoryReference[];
};

export type DegradedWriteRefusal =
  | "control-outcome-unconfirmed"
  | "session-read-only"
  | "session-open-elsewhere"
  | "session-unavailable"
  | "control_preflight_rejected"
  | "antigravity-usage-limited";

function isWriteRefusal(reason: unknown): reason is DegradedWriteRefusal {
  return (
    reason === "control-outcome-unconfirmed" ||
    reason === "session-read-only" ||
    reason === "session-open-elsewhere" ||
    reason === "session-unavailable" ||
    reason === "control_preflight_rejected"
  );
}

export function antigravityWriteRefusal(
  reasons: (string | undefined)[],
): DegradedWriteRefusal | undefined {
  return (
    reasons.find(isWriteRefusal) ?? reasons.find((reason) => reason === "antigravity-usage-limited")
  );
}

export const antigravityDegradationCopy = {
  "zh-CN": {
    stopped: "无法确认上次任务是否已停止 · 已暂停在此会话继续",
    stoppedSend: "本次未发送 · 无法确认上次任务是否已停止",
    viewOnly: "仅可查看",
    external: "已在其他终端或应用中打开 · 本次未发送",
    unverified: "会话状态暂无法确认 · 本次未发送",
    unverifiedStatus: "状态未确认",
    paused: "已暂停继续",
    outcome: "结果未确认",
    outcomeSend: "本次发送结果未确认 · 不会自动重发",
    continue: "开新会话继续",
    newSession: "开新会话",
    saved: "草稿已保留",
    cached: "仅显示本地已缓存记录",
    cold: "为防唤醒未确认的旧任务，暂未加载此记录",
    limited: "用量受限",
    quota: "额度可用后发消息继续",
  },
  "zh-Hant": {
    stopped: "無法確認上次任務是否已停止 · 已暫停在此對話繼續",
    stoppedSend: "本次未傳送 · 無法確認上次任務是否已停止",
    viewOnly: "僅可查看",
    external: "已在其他終端機或應用程式中開啟 · 本次未傳送",
    unverified: "對話狀態暫無法確認 · 本次未傳送",
    unverifiedStatus: "狀態未確認",
    paused: "已暫停繼續",
    outcome: "結果未確認",
    outcomeSend: "本次傳送結果未確認 · 不會自動重發",
    continue: "開新對話繼續",
    newSession: "開新對話",
    saved: "草稿已保留",
    cached: "僅顯示本機已快取記錄",
    cold: "為防喚醒未確認的舊任務，暫未載入此記錄",
    limited: "用量受限",
    quota: "額度可用後發訊息繼續",
  },
  "ja-JP": {
    stopped: "前回のタスク停止を確認できないため、この会話での続行を一時停止しています",
    stoppedSend: "未送信 · 前回のタスク停止を確認できません",
    viewOnly: "閲覧のみ",
    external: "他のターミナルまたはアプリで使用中 · 未送信",
    unverified: "会話の状態を現在確認できません · 未送信",
    unverifiedStatus: "状態未確認",
    paused: "続行を一時停止中",
    outcome: "結果未確認",
    outcomeSend: "今回の送信結果は未確認 · 自動再送なし",
    continue: "新しい会話で続行",
    newSession: "新しい会話",
    saved: "下書きを保持済み",
    cached: "ローカルに保存済みの記録のみ表示中",
    cold: "未確認の旧タスク再稼働を防ぐため、この記録は読み込んでいません",
    limited: "使用量制限",
    quota: "利用枠回復後にメッセージ送信で続行",
  },
  "en-US": {
    stopped: "Can't confirm the last task stopped · Paused in this session",
    stoppedSend: "Not sent · Can't confirm the last task stopped",
    viewOnly: "View only",
    external: "Open in another terminal or app · Not sent",
    unverified: "Can't verify session state · Not sent",
    unverifiedStatus: "State unverified",
    paused: "Continuation paused",
    outcome: "Outcome unconfirmed",
    outcomeSend: "Send outcome unconfirmed · Won't retry",
    continue: "Continue in new session",
    newSession: "New session",
    saved: "Draft saved",
    cached: "Showing locally cached history only",
    cold: "History not loaded to avoid waking unconfirmed prior work",
    limited: "Usage limited",
    quota: "Send a message once quota is available",
  },
} satisfies Record<InteractionLocale, Record<string, string>>;

export type SessionDegradationCopy = (typeof antigravityDegradationCopy)["en-US"];

export type SessionDegradationState =
  | { kind: "replacement"; label: "stopped" | "viewOnly" | "unverifiedStatus" }
  | { kind: "refused"; label: "stoppedSend" | "external" | "unverified" }
  | { kind: "outcome"; send: boolean }
  | { kind: "usage" };

type Source = {
  selected: string;
  current?: ConversationSessionSummary;
  live?: Live;
  capabilities?: SessionCapabilities;
  notice?: string;
  noticeReason?: string;
  noticeSource?: string;
  hasSendOutcome?: boolean;
  waitingForSendOutcome?: boolean;
};

export function antigravityDegradation({
  selected,
  current,
  live,
  capabilities,
  notice,
  noticeReason,
  noticeSource,
  hasSendOutcome,
  waitingForSendOutcome,
}: Source): SessionDegradationState | undefined {
  if (!current || current.id !== selected || current.agent !== "antigravity") return;
  const observed = live?.sessionId === selected ? live : undefined;
  const capability = capabilities?.sessionId === selected ? capabilities : undefined;
  const reason = observed?.reason || capability?.features.send?.reason || capability?.reason;
  const send = noticeSource === "send" || noticeSource === "steer" || noticeSource === "queue-add";
  if (hasSendOutcome || (send && notice === "uncertain")) return { kind: "outcome", send: true };
  if (waitingForSendOutcome) return { kind: "outcome", send: false };
  if (send && notice === "notDispatched" && isWriteRefusal(noticeReason)) {
    if (noticeReason === "session-read-only") return { kind: "replacement", label: "viewOnly" };
    if (noticeReason === "control-outcome-unconfirmed")
      return { kind: "refused", label: "stoppedSend" };
    return {
      kind: "refused",
      label: current.externalTurn?.status === "running" ? "external" : "unverified",
    };
  }
  if (observed?.status === "outcome-unknown") return { kind: "outcome", send: false };
  // Only the unsupported projection attests a static guard. An unknown result is a receipt state.
  if (observed?.status === "unsupported" && reason === "control-outcome-unconfirmed")
    return { kind: "replacement", label: "stopped" };
  if (current.availability === "metadata-only" || reason === "session-read-only")
    return { kind: "replacement", label: "viewOnly" };
  if (observed?.status === "unsupported" && isWriteRefusal(reason))
    return { kind: "replacement", label: "unverifiedStatus" };
  if (
    (send && notice === "notDispatched" && noticeReason === "antigravity-usage-limited") ||
    (observed?.status === "idle" &&
      (observed.reason === "antigravity-usage-limited" ||
        observed.feedback?.some(({ code }) => code === "antigravity-usage-limited")))
  )
    return { kind: "usage" };
}

export function antigravityDegradationBadge(
  state: SessionDegradationState,
): keyof Pick<
  SessionDegradationCopy,
  "viewOnly" | "unverifiedStatus" | "paused" | "outcome" | "limited"
> {
  if (state.kind === "usage") return "limited";
  if (state.kind === "outcome") return "outcome";
  if (state.label === "viewOnly") return "viewOnly";
  return state.label === "stopped" || state.label === "stoppedSend" ? "paused" : "unverifiedStatus";
}
