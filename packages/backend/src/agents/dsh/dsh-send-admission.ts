import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { workerToolReason } from "../../orchestration-tool-results";
import type { DshBridgeCommand } from "@agentkib/runtime-protocol";
import type { DshCommandResult } from "./dsh-command-delivery";
import {
  personalSendAdmission,
  type PersonalSendAdmission,
} from "../../sessions/queue-personal-send";

export type DshPersonalSendQueue = (
  admission: PersonalSendAdmission,
  input: { input: unknown; requiresAttachments: boolean },
) => Record<string, unknown> | undefined;

export const dshRefusal = (error: string | undefined) =>
  error === "session/writer-held" ? "dsh-session-in-use" : error;

export function dshUndelivered(type: DshBridgeCommand["type"], error: unknown) {
  const reason =
    error instanceof LeadCallerAbandonedError
      ? error.reason
      : type === "answer"
        ? workerToolReason(error)
        : undefined;
  return { ok: false as const, error: reason ?? "not-dispatched", beforeHandoff: true as const };
}

export function classifyDshStop(
  result: DshCommandResult,
  nativeId: string,
  turn: number,
): DshCommandResult {
  if (result.ok) {
    const receipt = result.value as {
      sessionId?: unknown;
      turn?: unknown;
      accepted?: unknown;
    } | null;
    if (receipt?.sessionId === nativeId && receipt.turn === turn && receipt.accepted === true)
      return result;
  } else if (
    result.beforeHandoff ||
    ["stale-turn", "dsh-stop-unavailable", "not-dispatched"].includes(result.error ?? "")
  ) {
    return result;
  }
  // A failure without proof that it preceded the native handoff leaves the original stop unknown.
  return { ok: false, error: "unknown" };
}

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
  return queue(personalSendAdmission(value, fingerprint, live.workspaceId, "dsh-follower"), {
    input: Array.isArray(value.input) ? command.content : (value.text ?? value.input),
    requiresAttachments: Array.isArray(value.input),
  });
}
