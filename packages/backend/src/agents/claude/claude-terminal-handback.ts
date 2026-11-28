import type { ClaudeHostWork } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeForegroundProcess } from "./claude-session-owner";

export function assertNewClaudeForeground(
  record: Pick<ClaudeRecord, "terminalHandoverAt" | "terminalHandoverInstanceId">,
  foreground: ClaudeForegroundProcess | undefined,
  instanceId?: string,
): asserts foreground is ClaudeForegroundProcess {
  if (instanceId && instanceId === record.terminalHandoverInstanceId)
    throw new Error("stale-instance");
  if (!foreground) throw new Error("held:terminal-unverified");
  // lstart is collected in UTC at second precision. A plugin reload can change its
  // instance ID without starting a new CLI process.
  if (record.terminalHandoverAt) {
    const bornAt = Date.parse(`${foreground.start} UTC`);
    const handoverSecond = Math.floor(Date.parse(record.terminalHandoverAt) / 1000) * 1000;
    if (!Number.isFinite(bornAt)) throw new Error("held:terminal-unverified");
    if (bornAt <= handoverSecond) throw new Error("stale-instance");
  }
}

export function claudeReportsForTerminal(work: readonly ClaudeHostWork[]) {
  return work.flatMap((item) => {
    if (item.kind !== "report" || item.status !== "pending") return [];
    if (typeof item.input !== "string") throw new Error("claude-terminal-report-unconfirmed");
    const [id = item.id, ...mergedIds] = new Set(item.workerReportIds);
    return [{ workId: item.id, report: { id, text: item.input, mergedIds } }];
  });
}
