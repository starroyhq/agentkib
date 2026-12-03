import { REMOTE_ERROR_CODES, type Live } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";

const words = {
  "zh-CN": { confirm: "在工作区内续接", restricted: "临时目录受限" },
  "zh-Hant": { confirm: "在工作區內續接", restricted: "暫存目錄受限" },
  "ja-JP": { confirm: "ワークスペース内で再開", restricted: "一時ディレクトリに制限あり" },
  "en-US": { confirm: "Resume in workspace", restricted: "Temporary directory restricted" },
} satisfies Record<InteractionLocale, { confirm: string; restricted: string }>;

export function workspaceResumeCopy(locale: string) {
  return words[locale as InteractionLocale] ?? words["en-US"];
}

export function isWorkspaceResumeRefusal(reason?: string | null) {
  return (
    reason === REMOTE_ERROR_CODES.nativePolicySandboxTmpdirMismatch ||
    reason === REMOTE_ERROR_CODES.nativePolicySandboxSlashTmpMismatch
  );
}

export function isWorkspaceResumeSend(live?: Live): live is Live {
  return (
    live?.executionMode === "codex-managed" &&
    live.status === "idle" &&
    !live.sendEnabled &&
    isWorkspaceResumeRefusal(live.sendDisabledReason)
  );
}

export type WorkspaceResumeIntent = Record<string, unknown> & {
  operation: "send" | "lead-designate" | "lead-assign-workers";
  sessionId: string;
};
export type WorkspaceResumeTickets = Readonly<Record<string, string>>;
export type ConfirmWorkspaceResume = (
  intent: WorkspaceResumeIntent,
  sessions: readonly { id: string; title?: string }[],
  locale: string,
  stillCurrent: () => boolean,
) => Promise<WorkspaceResumeTickets | undefined>;
