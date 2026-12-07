import type { InteractionLocale } from "../interaction-model";
import { sessionCopy } from "../conversation/sessions/session-copy";

const agentDisplayNames: Record<string, string> = {
  devin: "Devin",
  "deepseek-harness": "DeepSeek Harness",
  antigravity: "Antigravity",
  cursor: "Cursor",
  opencode: "OpenCode",
  "open-claw": "OpenClaw",
  hermes: "Hermes",
  "grok-build": "Grok Build",
};

function namedDeleteDetail(name: string, locale: InteractionLocale): string {
  switch (locale) {
    case "zh-CN":
      return `会话会从 ${name} 中删除，不能恢复。AgentKib 里的记录和这个会话的上传文件一并删除。`;
    case "zh-Hant":
      return `對話會從 ${name} 中刪除，無法復原。AgentKib 裡的紀錄和這段對話的上傳檔案一併刪除。`;
    case "ja-JP":
      return `会話は ${name} から削除され、元に戻せません。AgentKib の記録とこの会話のアップロードも削除されます。`;
    case "en-US":
      return `The session is deleted from ${name}. This can't be undone. AgentKib's records and this session's uploads are deleted too.`;
  }
}

function genericDeleteDetail(locale: InteractionLocale): string {
  switch (locale) {
    case "zh-CN":
      return "这个会话会被永久删除，不能恢复。AgentKib 里的记录和这个会话的上传文件一并删除。";
    case "zh-Hant":
      return "這段對話會被永久刪除，無法復原。AgentKib 裡的紀錄和這段對話的上傳檔案一併刪除。";
    case "ja-JP":
      return "この会話は完全に削除され、元に戻せません。AgentKib の記録とこの会話のアップロードも削除されます。";
    case "en-US":
      return "This session is deleted permanently. This can't be undone. AgentKib's records and this session's uploads are deleted too.";
  }
}

/** Delete confirmation copy tailored to the session's Agent without assuming Codex. */
export function sessionDeleteDetail(agent: string | undefined, locale: InteractionLocale): string {
  if (agent === "claude-code") return sessionCopy[locale].deleteClaudeDetail;
  if (agent === "codex") return sessionCopy[locale].deleteCodexDetail;
  const name =
    agent && Object.hasOwn(agentDisplayNames, agent) ? agentDisplayNames[agent] : undefined;
  return name ? namedDeleteDetail(name, locale) : genericDeleteDetail(locale);
}
