import { createHash } from "node:crypto";

/** Separate a todo's durable receipt and its staged reply from the client action ID. */
export function userTodoRequestId(purpose: "action" | "reply", todoId: string, requestId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["user-todo", purpose, todoId, requestId]))
    .digest();
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
