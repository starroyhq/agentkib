import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  leadReportBatchMatches,
  type LeadReportBatch,
  type LeadReportTransferState,
} from "../../orchestration/lead-report-transfer-types";
import {
  active,
  receiptObject,
  retireLegacyArchive,
  normalizeClaudeScheduleStop,
} from "./claude-schedule-recovery";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state";
import { terminalReportReplay } from "./claude-terminal-handback";

/** Evidence owned by the managed route, read without creating or settling a receipt. */
export function readManagedClaudeReportReplay(
  dataDir: string,
  sessionId: string,
  reportId?: string,
  requestId = reportId,
): boolean | undefined {
  if (!reportId || !requestId) return;
  return (
    withManagedLedgerReader(dataDir, (database) => {
      if (database.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_commands'").get()) {
        const row = database
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(requestId) as
          | {
              session_id: string;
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
          )
            return result.merged === true;
        }
      }
      const state = peekClaudeHostState(database, sessionId);
      return state ? terminalReportReplay(state, reportId) : undefined;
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

export function claudeLeadReportBatch(item: ClaudeHostWork): LeadReportBatch | undefined {
  if (item.kind !== "report" || typeof item.input !== "string") return;
  const [id = item.id, ...mergedIds] = item.workerReportIds ?? [];
  return { id, text: item.input, mergedIds, independent: item.independentReport };
}

export function claudeTransferQueuedReports(state: ClaudeHostState | null): LeadReportBatch[] {
  return (state?.work ?? []).filter(active).flatMap((item) => claudeLeadReportBatch(item) ?? []);
}

export function claudeTransferReportState(
  state: ClaudeHostState | null,
  reportId: string,
  expected: LeadReportBatch,
  missing: () => "clear" | "unknown",
): LeadReportTransferState | ClaudeHostWork {
  const matches = state?.work.filter(
    (item) =>
      item.kind === "report" && (item.id === reportId || item.workerReportIds?.includes(reportId)),
  );
  const delivered = matches?.filter((item) => item.status === "succeeded");
  if (delivered?.length)
    return delivered.some(
      (item) => expected.mergedIds?.every((id) => item.workerReportIds?.includes(id)) ?? true,
    )
      ? "delivered"
      : "unknown";
  const active = matches?.filter((item) => item.status !== "cancelled" || item.dispatchedAt);
  if (active && active.length > 1) return "unknown";
  const work = active?.[0];
  if (!work) {
    if (matches?.length) return "clear";
    return missing();
  }
  const batch = claudeLeadReportBatch(work);
  return work.status === "pending" && batch && leadReportBatchMatches(expected, batch)
    ? work
    : "unknown";
}

/** Catalog readers must not take over another process's recovery generation. */
export function observeClaudeHostState(
  dataDir: string,
  sessionId: string,
  scheduling: {
    requireQueueConfirmation?: true;
    turnMayHitLimit?: (sessionId: string) => boolean;
  },
  mode?: "no-wait",
): ClaudeHostState | null {
  return withManagedLedgerReader(
    dataDir,
    (database) => {
      const state = peekClaudeHostState(database, sessionId);
      if (state) {
        retireLegacyArchive(state);
        normalizeClaudeScheduleStop(
          state,
          scheduling.requireQueueConfirmation,
          scheduling.turnMayHitLimit?.(sessionId),
        );
      }
      return state;
    },
    mode,
  );
}
