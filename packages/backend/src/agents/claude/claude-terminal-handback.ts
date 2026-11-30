import { REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state";
import { receiptObject } from "./claude-schedule-recovery";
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
    if (item.kind !== "report" || item.status !== "pending" || typeof item.input !== "string")
      return [];
    const [id = item.id, ...mergedIds] = new Set(item.workerReportIds);
    return [{ workId: item.id, report: { id, text: item.input, mergedIds } }];
  });
}

export function terminalReportReplay(
  state: ClaudeHostState,
  deviceId: string,
  id: string,
): boolean | undefined {
  const imports = state.terminalReportImports ?? {};
  const primary = Object.hasOwn(imports, id) ? imports[id] : undefined;
  if (primary) {
    // Replay the enqueue result the bridge gave the orchestrator, even if several
    // bridge batches were combined into one managed turn.
    if (primary.deviceId !== deviceId) throw new Error("request-id-reused-with-different-input");
    return false;
  }
  const merged = Object.values(imports).find(({ mergedIds }) => mergedIds.includes(id));
  if (merged) {
    if (merged.deviceId !== deviceId) throw new Error("request-id-reused-with-different-input");
    return true;
  }
  // Older handovers used the primary bridge report ID as both work and request ID.
  const legacy = state.work.find(
    (work) => work.kind === "report" && work.id === id && work.requestId === id,
  );
  if (legacy) {
    if (legacy.deviceId !== deviceId) throw new Error("request-id-reused-with-different-input");
    return false;
  }
}

export function hostReportIds(work: readonly ClaudeHostWork[]): Set<string> {
  const ids = new Set<string>();
  for (const item of work) {
    if (item.kind !== "report") continue;
    for (const id of item.workerReportIds ?? []) ids.add(id);
    // Handback uses the work ID for an anonymous report.
    if (!item.workerReportIds?.length || item.id === item.requestId) ids.add(item.id);
  }
  return ids;
}

/** Evidence owned by the managed route, read without creating or settling a receipt. */
export function readManagedClaudeReportReplay(
  dataDir: string,
  sessionId: string,
  deviceId: string,
  reportId: string,
): boolean | undefined {
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (database.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_commands'").get()) {
        const row = database
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(reportId) as
          | {
              session_id: string;
              device_id?: string;
              phase: string;
              evidence?: string | null;
              result: string | null;
            }
          | undefined;
        if (row?.session_id === sessionId && row.phase === "resolved") {
          const evidence = receiptObject(row.evidence ?? null);
          const result = receiptObject(row.result);
          if (
            evidence?.operation === "orchestration-report" &&
            evidence.executionMode === "claude-managed" &&
            result?.accepted === true &&
            result.controlOutcome === "accepted"
          ) {
            if (row.device_id !== deviceId)
              throw new Error("request-id-reused-with-different-input");
            return result.merged === true;
          }
        }
      }
      const state = peekClaudeHostState(database, sessionId);
      return state ? terminalReportReplay(state, deviceId, reportId) : undefined;
    }) ?? undefined
  );
}

export function peekClaudeHostState(
  database: DatabaseSync,
  sessionId: string,
): ClaudeHostState | null {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
    return null;
  const row = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(sessionId) as { record: string } | undefined;
  if (!row) return null;
  return JSON.parse(row.record) as ClaudeHostState;
}
