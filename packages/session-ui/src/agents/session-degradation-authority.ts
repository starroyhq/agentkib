import type { Access, ConversationSessionSummary } from "@agentkib/web-client";
import { capabilityAccessBinding } from "../use-session-capabilities";

export function sessionDegradationAuthority(access: Access | undefined): string | undefined {
  if (access?.status !== "approved" || !access.device?.id || !access.bootId) return undefined;
  return JSON.stringify([
    capabilityAccessBinding(access),
    access.historySearch,
    access.historySearchScope,
    access.accountLogin?.accountId,
    access.accountLogin?.bound,
  ]);
}

export function scopedDegradationSession(
  authority: string | undefined,
  current: ConversationSessionSummary | undefined,
): string | undefined {
  if (!authority || !current?.workspace_id || ("remote" in current && current.remote))
    return undefined;
  return JSON.stringify([authority, current.id, current.workspace_id, current.agent]);
}

export function sessionDegradationScope(
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  return scopedDegradationSession(sessionDegradationAuthority(access), current);
}
