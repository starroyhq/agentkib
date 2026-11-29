import { validNativeMessageId } from "./lead-report-receipts.js";

export function outboxItem(command, kind, turnId) {
  return {
    // The host lists and withdraws the message under the command that sent it.
    id: command.commandId,
    requestId: validNativeMessageId(command.requestId) ? command.requestId : undefined,
    kind,
    text: command.text,
    // The turn a steer waits for; null once it waits for the next one.
    turnId,
    status: "pending",
    // The revision a refused dispatch was tried at; it is tried again once that changes.
    retryRevision: null,
    // A refused append waits for the end of its turn and goes out as the next prompt.
    appendRefused: false,
    createdAt: Date.now(),
  };
}

/** The native UUID is evidence of an append, even when the command was queued earlier. */
export async function appendNativeSteer($, text) {
  let appended;
  try {
    appended = await $.session.append({
      message: { type: "user", content: [{ type: "text", text }] },
    });
  } catch {
    return { status: "unknown" };
  }
  if (!appended || typeof appended !== "object" || "deny" in appended) return { status: "refused" };
  return typeof appended.uuid === "string"
    ? { status: "delivered", messageId: appended.uuid }
    : { status: "unknown" };
}
