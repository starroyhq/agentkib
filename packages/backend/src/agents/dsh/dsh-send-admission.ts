import type { DshBridgeCommand } from "@agentkib/runtime-protocol";
import {
  personalSendAdmission,
  type PersonalSendAdmission,
} from "../../sessions/queue-personal-send";

export function stableDshWireValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableDshWireValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableDshWireValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export type DshPersonalSendQueue = (
  admission: PersonalSendAdmission,
  input: { input: unknown; requiresAttachments: boolean },
) => Record<string, unknown> | undefined;

export const dshRefusal = (error: string | undefined) =>
  error === "session/writer-held" ? "dsh-session-in-use" : error;

export function queueDshPlainSend(
  queue: DshPersonalSendQueue | undefined,
  value: Record<string, unknown>,
  fingerprint: string,
  prepared: { live: Record<string, unknown>; command: DshBridgeCommand },
) {
  const { command, live } = prepared;
  if (
    !queue ||
    command.type !== "prompt" ||
    typeof live.workspaceId !== "string" ||
    live.usageLimit
  )
    return;
  // Slash commands are evaluated by DSH's own registry on the direct prompt path.
  if (command.content.some((part) => part.type === "text" && part.text.trimStart().startsWith("/")))
    return;
  return queue(
    personalSendAdmission(value, fingerprint, live.workspaceId, { executionMode: "dsh-follower" }),
    {
      input: Array.isArray(value.input) ? command.content : (value.text ?? value.input),
      requiresAttachments: Array.isArray(value.input),
    },
  );
}
