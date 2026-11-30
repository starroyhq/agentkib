import { randomUUID } from "node:crypto";
import { projectAgentRoleReason, REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { object } from "./claude-managed-io";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTerminalResumeAfter } from "./claude-terminal-turn-evidence";

/** A new lease for the same terminal instance does not prove the person opened a new terminal. */
export function automaticClaudeHandoverLeaseRefusal(
  record: ClaudeRecord | null,
  source: ClaudeTerminalHandoverSource,
): string | undefined {
  if (!record?.released) return;
  if (source.lastLeaseId) {
    if (
      source.lastLeaseId === record.terminalHandoverLeaseId ||
      (source.lastInstanceId !== undefined &&
        source.lastInstanceId === record.terminalHandoverInstanceId)
    )
      return codes.claudeTerminalHandoverNotResumed;
  } else if (!terminalResumeCutoff(record)) return codes.claudeTerminalHandoverResumeUnconfirmed;
}

export async function verifyAutomaticClaudeHandover(
  record: ClaudeRecord | null,
  source: ClaudeTerminalHandoverSource,
  transcript: string,
): Promise<void> {
  const refusal = automaticClaudeHandoverLeaseRefusal(record, source);
  if (refusal) throw new Error(refusal);
  if (!record?.released || source.lastLeaseId) return;
  const cutoff = terminalResumeCutoff(record);
  if (!cutoff || !(await readClaudeTerminalResumeAfter(transcript, source.target.nativeId, cutoff)))
    throw new Error(codes.claudeTerminalHandoverResumeUnconfirmed);
}

function terminalResumeCutoff(record: ClaudeRecord): string | undefined {
  // Compatibility: Pre-0.37.3 handbacks only recorded when the managed ownership began.
  return record.terminalReleasedAt ?? record.terminalHandoverAt;
}

export async function adoptExitedClaudeTerminal(options: {
  sessionId: string;
  runtimeBootId: string;
  canAdopt: () => boolean;
  record: () => ClaudeRecord | null;
  source: () => ClaudeTerminalHandoverSource | undefined;
  live: () => Promise<unknown>;
  adopt: (value: Record<string, unknown>, bindingId: string) => Promise<unknown>;
  refused: (reason: string) => void;
}): Promise<boolean> {
  const refuse = (reason: string) => {
    options.refused(projectAgentRoleReason(reason) ?? codes.claudeTerminalHandoverUnavailable);
    return false;
  };
  try {
    if (!options.canAdopt()) return refuse("report-authorization-changed");
    const record = options.record();
    if (record && !record.released) return false;
    const source = options.source();
    if (!source) return refuse("claude-terminal-handover-unavailable");
    const refusal = source.reason ?? automaticClaudeHandoverLeaseRefusal(record, source);
    if (refusal) return refuse(refusal);
    const live = await options.live();
    if (!object(live) || live.sendEnabled !== true)
      return refuse(object(live) && typeof live.reason === "string" ? live.reason : "session-busy");
    if (!options.canAdopt()) return refuse("report-authorization-changed");
    const result = await options.adopt(
      {
        operation: "adopt-terminal",
        sessionId: options.sessionId,
        requestId: randomUUID(),
        deviceId: "agentkib-local-owner",
        runtimeBootId: options.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
      },
      source.bindingId,
    );
    if (object(result) && result.accepted === true) return true;
    return refuse(
      object(result) && typeof result.reason === "string"
        ? result.reason
        : "claude-terminal-handover-unavailable",
    );
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "claude-terminal-handover-unavailable");
  }
}
