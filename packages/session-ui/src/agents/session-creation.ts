import {
  MANAGED_AGENTS,
  sessionProviderCapabilities,
  type ManagedAgent,
  type ManagedOptions,
  type WebClient,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../interaction-model";
import { dshCreation } from "./deepseek-harness/creation";
import { devinCreation } from "./devin/creation";

/** Hosts that predate other create providers default to this Agent when the field is absent. */
export const DEFAULT_NEW_SESSION_AGENT: ManagedAgent = "codex";

export const NEW_SESSION_AGENTS: readonly ManagedAgent[] = MANAGED_AGENTS.filter(
  (agent) => !!sessionProviderCapabilities(agent)?.create,
);

export const PROMPT_AT_CREATE_AGENTS: readonly ManagedAgent[] = NEW_SESSION_AGENTS.filter(
  (agent) => sessionProviderCapabilities(agent)?.create.mode === "with-first-message",
);

export function newSessionAgentOf(value: unknown): ManagedAgent | undefined {
  return NEW_SESSION_AGENTS.find((agent) => agent === value);
}

export type SessionCreationDescription = {
  busy?: Record<InteractionLocale, string>;
  preset?: {
    text(
      preset: NonNullable<ManagedOptions["agentPresets"]>[number],
      locale: string,
    ): { name: string; description: string | null };
    copy(locale: string): { broken: string };
  };
  terminalAction?(
    reason: string | undefined,
    locale: InteractionLocale,
  ):
    | {
        label: string;
        opened: string;
        failed: string;
        open(client: WebClient, workspaceId: string): Promise<{ terminal: string }>;
      }
    | undefined;
};

const descriptions: Partial<Record<ManagedAgent, SessionCreationDescription>> = {
  antigravity: {
    busy: {
      "zh-CN":
        "Antigravity 正忙，首条消息未发送。请先处理待审批项，等一个轮次结束后查看会话列表。若新会话已出现，请在该会话中发送。",
      "zh-Hant":
        "Antigravity 正忙，第一則訊息未送出。請先處理待核准的項目，等一個回合結束後查看對話列表。若新對話已出現，請在該對話中傳送。",
      "en-US":
        "Antigravity is busy. Your first message was not sent. Review any pending approvals and wait for a turn to finish. Check the session list. If the new session is there, send your message in it.",
      "ja-JP":
        "Antigravity は処理中です。最初のメッセージは送信されていません。承認待ちの項目があれば対応してください。ターンが終了したら一覧を確認し、新しい会話があればそこで送信してください。",
    },
  },
  "deepseek-harness": dshCreation,
  devin: devinCreation,
};

export function sessionCreationDescription(agent: ManagedAgent) {
  return descriptions[agent];
}

// Antigravity records the create request before the provider assigns the real session ID.
export function continuedCreateReceiptPlaceholder(requestId: string) {
  return `antigravity-create:${requestId}`;
}
