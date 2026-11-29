import type { ClaudeBridgeCommand, ClaudeBridgeIdentity } from "@agentkib/runtime-protocol";
import { acceptNativeControlReceipt, isPendingNativeReceipt } from "../../control-receipt";
import { annotateManagedInputMessage, readUnknownManagedCommands } from "../../managed-ledger";
import {
  captureClaudeTranscriptMark,
  claudeTerminalInputHash,
  readClaudeInputDelivery,
} from "./claude-input-delivery";

type Binding = {
  bindingId: string;
  revoked: boolean;
  target: { sessionId: string; nativeId: string };
};

// Keep the existing terminal wire fingerprint order for durable replay.
export function stableTerminalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableTerminalValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableTerminalValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function terminalInputClaim(
  command: ClaudeBridgeCommand,
  transcript: string | void,
  nativeId: string,
) {
  if (command.kind !== "send" && command.kind !== "steer") return {};
  const transcriptMark =
    typeof transcript === "string" ? captureClaudeTranscriptMark(transcript, nativeId) : undefined;
  return {
    terminalInputHash: claudeTerminalInputHash(command.text),
    transcriptMark,
    claimedAt: Date.now(),
  };
}

export function persistTerminalInputIdentity(
  dataDir: string,
  identity: ClaudeBridgeIdentity,
  row: Binding,
  input: {
    commandId: string;
    inputRequestId?: string;
    messageId?: string;
    status: string;
    turnId?: string;
  },
): void {
  if (
    !input.inputRequestId ||
    !input.messageId ||
    !identity.clientFeatures?.includes("input-message-ids") ||
    (input.status !== "accepted" && input.status !== "unknown")
  )
    return;
  annotateManagedInputMessage(dataDir, {
    requestId: input.inputRequestId,
    commandId: input.commandId,
    bindingId: row.bindingId,
    sessionId: row.target.sessionId,
    nativeId: row.target.nativeId,
    messageId: input.messageId,
    turnId: input.turnId,
  });
}

export function projectTerminalBridgeReceipt(value: unknown): unknown {
  if (
    !value ||
    typeof value !== "object" ||
    !("executionMode" in value) ||
    value.executionMode !== "claude-follower"
  )
    return value;
  const receipt = value as Record<string, unknown>;
  return {
    ...receipt,
    completionObserved: (receipt.ack as { completed?: boolean } | undefined)?.completed === true,
  };
}

export function terminalControlResult(
  sessionId: string,
  requestId: string,
  runtimeBootId: string,
  outcome: string,
  completed = false,
  live?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    accepted: outcome === "accepted",
    completed,
    requestId,
    sessionId,
    runtimeBootId,
    controlOutcome: outcome,
    ...(outcome === "unknown" ? { reason: "control-outcome-unconfirmed" } : {}),
    ...(live ? { live } : {}),
  };
}

export async function readTerminalBridgeReceipt<Row extends Binding>(
  value: unknown,
  deviceId: string,
  {
    dataDir,
    binding,
    transcript,
    delivered,
  }: {
    dataDir: string;
    binding: (sessionId: string, requestId: string) => Row | undefined;
    transcript: (row: Row) => string | void;
    delivered: (row: Row, requestId: string) => void;
  },
): Promise<unknown> {
  const original = projectTerminalBridgeReceipt(value);
  if (!isPendingNativeReceipt(value) || value.executionMode !== "claude-follower") return original;
  const { requestId, sessionId } = value;
  const row = binding(sessionId, requestId);
  if (!row || row.revoked) return original;
  try {
    const evidence = readUnknownManagedCommands(dataDir, sessionId).find(
      (item) => item.requestId === requestId,
    )?.evidence;
    if (
      evidence?.bindingId !== row.bindingId ||
      evidence.nativeId !== row.target.nativeId ||
      evidence.workspaceId !== value.workspaceId ||
      evidence.operation !== value.operation ||
      (evidence.operation !== "send" && evidence.operation !== "steer")
    )
      return original;
    const file = transcript(row);
    const messageId =
      typeof evidence.nativeMessageId === "string" ? evidence.nativeMessageId : undefined;
    const inputHash =
      typeof evidence.terminalInputHash === "string" ? evidence.terminalInputHash : undefined;
    if (typeof file !== "string" || (!messageId && !inputHash)) return original;
    const result = await readClaudeInputDelivery(
      file,
      row.target.nativeId,
      {
        requestId,
        kind: evidence.operation,
        terminal: { messageId, inputHash },
      },
      { mark: evidence.transcriptMark },
    );
    if (
      result.status !== "delivered" ||
      binding(sessionId, requestId) !== row ||
      row.revoked ||
      transcript(row) !== file
    )
      return original;
    const settled = acceptNativeControlReceipt(dataDir, deviceId, value);
    if ("status" in settled && settled.status === "accepted") delivered(row, requestId);
    return projectTerminalBridgeReceipt(settled);
  } catch {
    return original;
  }
}
