import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { controlReceiptFingerprint } from "../../sessions/control-receipts";
import { enqueueLeadReport } from "../../sessions/queue-personal-send";
import type { ReturnedTerminalReport } from "./claude-bridge-reports";
import type { ClaudeHostState, ClaudeHostWork } from "./claude-host-state";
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

export class ClaudeHandbackDispatchPending extends Error {
  constructor() {
    super("held:input-pending");
  }
}

export function claudeHandbackHasWork(state: ClaudeHostState | null): boolean {
  return state?.work.some(({ status }) => status === "claimed" || status === "dispatched") === true;
}

export function assertClaudeHandbackWorkSettled(state: ClaudeHostState | null): void {
  if (state?.work.some(({ status }) => status === "claimed")) throw new Error("held:input-pending");
  if (state?.work.some(({ status }) => status === "dispatched"))
    throw new ClaudeHandbackDispatchPending();
}

export function claudeReportsForTerminal(work: readonly ClaudeHostWork[]) {
  return work.flatMap((item) => {
    if (item.kind !== "report" || item.status !== "pending" || typeof item.input !== "string")
      return [];
    const [id = item.id, ...mergedIds] = new Set(item.workerReportIds);
    return [
      {
        workId: item.id,
        report: { id, text: item.input, mergedIds, independent: item.independentReport },
      },
    ];
  });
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

export function importTerminalReportBatches(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  reportDeviceId: string,
  reports: readonly ReturnedTerminalReport[],
  dedupeSettledReports = false,
): boolean {
  let imported = false;
  const imports = (state.terminalReportImports ??= Object.create(null));
  const owned = hostReportIds(state.work);
  for (const { id, text, mergedIds = [], independent } of reports) {
    const reportIds = [id, ...mergedIds];
    const alreadyImported = (reportId: string) =>
      dedupeSettledReports && terminalReportReplay(state, reportId) !== undefined;
    if (reportIds.every((reportId) => owned.has(reportId) || alreadyImported(reportId))) continue;
    // A batch with settled and new IDs has no reliable boundary for trimming the original text.
    if (
      reportIds.some(
        (reportId) =>
          alreadyImported(reportId) &&
          !state.work.some(
            (work) => work.status === "pending" && work.workerReportIds?.includes(reportId),
          ),
      )
    )
      throw new Error("claude-terminal-report-unconfirmed");
    const batchIds = new Set(reportIds);
    // An older host may have extended the terminal copy after a crash. Its batch
    // already contains any pending managed report fully covered by these IDs.
    state.work = state.work.filter(
      (work) =>
        work.kind !== "report" ||
        work.status !== "pending" ||
        !work.workerReportIds?.length ||
        work.workerReportIds.some((id) => !batchIds.has(id)),
    );
    const workId = state.work.some((work) => work.id === id) ? randomUUID() : id;
    enqueueLeadReport(
      state,
      database,
      sessionId,
      reportDeviceId,
      text,
      reportIds,
      workId,
      independent,
    );
    imported = true;
    for (const reportId of reportIds) owned.add(reportId);
    imports[id] = {
      deviceId: reportDeviceId,
      length: text.length,
      fingerprint: controlReceiptFingerprint(text),
      mergedIds: [...mergedIds],
    };
  }
  return imported;
}

export function terminalReportReplay(
  state: ClaudeHostState,
  id: string,
  deviceId?: string,
): boolean | undefined {
  const imports = state.terminalReportImports ?? {};
  const primary = Object.hasOwn(imports, id) ? imports[id] : undefined;
  if (primary) {
    // Replay the enqueue result the bridge gave the orchestrator, even if several
    // bridge batches were combined into one managed turn.
    if (deviceId !== undefined && primary.deviceId !== deviceId)
      throw new Error("request-id-reused-with-different-input");
    return false;
  }
  const merged = Object.values(imports).find(({ mergedIds }) => mergedIds.includes(id));
  if (merged) {
    if (deviceId !== undefined && merged.deviceId !== deviceId)
      throw new Error("request-id-reused-with-different-input");
    return true;
  }
  // Older handovers used the primary bridge report ID as both work and request ID.
  const legacy = state.work.find(
    (work) => work.kind === "report" && work.id === id && work.requestId === id,
  );
  if (legacy) {
    if (deviceId !== undefined && legacy.deviceId !== deviceId)
      throw new Error("request-id-reused-with-different-input");
    return false;
  }
}
