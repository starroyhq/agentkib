/** Display identity within a verified conversation and transcript generation. */
export interface ConversationBlockIdentity {
  scope: string;
  message: string;
  index: number;
  kind: "text" | "tool-use";
}

const opaqueToken = /^[A-Za-z0-9_-]{22}$/;

/** An absent field uses the old reconciliation. Null marks a new, unverified preview. */
export function conversationBlockIdentity(value: unknown): ConversationBlockIdentity | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const { scope, message, index, kind } = value as Partial<ConversationBlockIdentity>;
  if (
    typeof scope !== "string" ||
    !opaqueToken.test(scope) ||
    typeof message !== "string" ||
    !opaqueToken.test(message) ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    (kind !== "text" && kind !== "tool-use")
  )
    return;
  return { scope, message, index, kind };
}
