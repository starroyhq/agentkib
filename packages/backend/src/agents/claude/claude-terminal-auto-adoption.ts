import { randomUUID } from "node:crypto";
import { projectAgentRoleReason, REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { object } from "./claude-managed-io";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTerminalReturnEvidence } from "./claude-terminal-return-evidence";

export function automaticClaudeHandoverRefusal(
  dataDir: string,
  record: ClaudeRecord | null,
): string | undefined {
  if (!record?.released || record.terminalReturn === "terminal") return;
  if (record.terminalReturn === "manual") return codes.claudeTerminalHandoverNotResumed;
  if (
    record.terminalReturn !== undefined ||
    !readClaudeTerminalReturnEvidence(dataDir, record.id, record.terminalHandoverAt)
  )
    return codes.claudeTerminalHandoverResumeUnconfirmed;
}

export function installReturnedClaudeTerminal(
  record: ClaudeRecord | undefined,
  save: (record: ClaudeRecord) => void,
  accept: (returned?: boolean) => void,
) {
  if (!record?.released || record.terminalReturn === "terminal")
    return accept(record?.terminalHandover);
  const returned = { ...record, terminalReturn: "terminal" as const };
  if (record.terminalHandover) {
    // The verified foreground process is already evidence of a return.
    save(returned);
    return accept(true);
  }
  accept();
  try {
    save(returned);
  } catch {
    // The terminal already holds the lease; a lost marker only delays future automatic adoption.
    console.warn("Claude terminal return could not be recorded");
  }
}

export async function adoptExitedClaudeTerminal(options: {
  sessionId: string;
  runtimeBootId: string;
  canAdopt: () => boolean;
  record: () => ClaudeRecord | null;
  source: () => ClaudeTerminalHandoverSource | undefined;
  returnRefusal: (record: ClaudeRecord | null) => string | undefined;
  live: () => Promise<unknown>;
  adopt: (value: Record<string, unknown>, bindingId: string) => Promise<unknown>;
  refused?: (reason: string, source?: ClaudeTerminalHandoverSource) => void;
}): Promise<boolean> {
  let source: ClaudeTerminalHandoverSource | undefined;
  const refuse = (reason: string) => {
    options.refused?.(
      projectAgentRoleReason(reason) ?? codes.claudeTerminalHandoverUnavailable,
      source,
    );
    return false;
  };
  try {
    if (!options.canAdopt()) {
      source = options.source();
      return refuse("report-authorization-changed");
    }
    const record = options.record();
    if (record && !record.released) return false;
    source = options.source();
    if (!source) return refuse("claude-terminal-handover-unavailable");
    const refusal = source.reason ?? options.returnRefusal(record);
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
