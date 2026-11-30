import {
  REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT,
  type ConversationBlockIdentity,
} from "./generated/remote-contract";

const properties = REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT.schema.properties;
const scopeToken = new RegExp(properties.scope.pattern);
const messageToken = new RegExp(properties.message.pattern);

/** A history page can carry the verified scope even when its rows lack block identities. */
export function conversationBlockSourceScope(value: unknown): string | undefined {
  return typeof value === "string" && scopeToken.test(value) ? value : undefined;
}

/** Legacy block reconciliation applies to an absent field. Null marks an unverified preview. */
export function conversationBlockIdentity(value: unknown): ConversationBlockIdentity | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const { scope: rawScope, message, index, kind } = value as Partial<ConversationBlockIdentity>;
  const scope = conversationBlockSourceScope(rawScope);
  if (
    scope === undefined ||
    typeof message !== "string" ||
    !messageToken.test(message) ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < properties.index.minimum ||
    index > properties.index.maximum ||
    kind === undefined ||
    !properties.kind.enum.includes(kind)
  )
    return;
  return { scope, message, index, kind };
}
