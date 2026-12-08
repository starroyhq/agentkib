import type { InteractionLocale } from "../interaction-model";
import { sessionCopy } from "../conversation/sessions/session-copy";

function genericDeleteDetail(locale: InteractionLocale): string {
  switch (locale) {
    case "zh-CN":
      return "会删除 AgentKib 里的记录和这个会话的上传文件，不能恢复。";
    case "zh-Hant":
      return "會刪除 AgentKib 裡的紀錄和這段對話的上傳檔案，無法復原。";
    case "ja-JP":
      return "AgentKib の記録とこの会話のアップロードが削除され、元に戻せません。";
    case "en-US":
      return "AgentKib's records and this session's uploads are deleted. This can't be undone.";
  }
}

/** Delete confirmation copy: dedicated Codex/Claude copy, AgentKib-only copy for all other agents. */
export function sessionDeleteDetail(agent: string | undefined, locale: InteractionLocale): string {
  if (agent === "claude-code") return sessionCopy[locale].deleteClaudeDetail;
  if (agent === "codex") return sessionCopy[locale].deleteCodexDetail;
  return genericDeleteDetail(locale);
}
