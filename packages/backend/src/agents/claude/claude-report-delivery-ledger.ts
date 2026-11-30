import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostState } from "./claude-host-state";
import { beginManagedLedgerWrite, openManagedLedger } from "../../managed-ledger";
import { controlReceiptFingerprint } from "../../sessions/control-receipts";

export class ClaudeReportIdConflict extends Error {
  constructor() {
    super("request-id-reused-with-different-input");
  }
}

export function ensureClaudeReportLedger(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS claude_report_admissions(
      session_id TEXT NOT NULL, report_id TEXT NOT NULL, merged INTEGER NOT NULL,
      terminal_ack INTEGER NOT NULL DEFAULT 0, terminal_intake INTEGER NOT NULL DEFAULT 0,
      body_fingerprint TEXT,
      PRIMARY KEY(session_id, report_id)
    );
    CREATE TABLE IF NOT EXISTS claude_terminal_report_queues(
      binding_id TEXT PRIMARY KEY, record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS claude_report_handbacks(
      session_id TEXT NOT NULL, work_id TEXT NOT NULL,
      PRIMARY KEY(session_id, work_id)
    );
  `);
}

export function writeClaudeReportLedger<T>(
  dataDir: string,
  operation: (database: DatabaseSync) => T,
): T {
  const database = openManagedLedger(dataDir, true)!;
  try {
    beginManagedLedgerWrite(database);
    ensureClaudeReportLedger(database);
    const result = operation(database);
    database.exec("COMMIT");
    return result;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

export function rememberClaudeReportAdmission(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
  merged: boolean,
  text?: string,
): void {
  database
    .prepare(`INSERT OR IGNORE INTO claude_report_admissions(session_id,report_id,merged,body_fingerprint)
      VALUES(?,?,?,?)`)
    .run(
      sessionId,
      reportId,
      Number(merged),
      text === undefined ? null : controlReceiptFingerprint(text),
    );
}

export function recordClaudeTerminalReportReceipt(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
  merged: boolean,
  native: boolean,
): void {
  // An outbox claim only fences replay. It gives no proof of native submission.
  const column = native ? "terminal_ack" : "terminal_intake";
  database
    .prepare(`INSERT INTO claude_report_admissions(session_id,report_id,merged,${column})
      VALUES(?,?,?,1)
      ON CONFLICT(session_id,report_id) DO UPDATE SET ${column}=1`)
    .run(sessionId, reportId, Number(merged));
}

export function claudeTerminalReportReplayFence(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
): boolean | undefined {
  const row = database
    .prepare(`SELECT merged FROM claude_report_admissions
      WHERE session_id=? AND report_id=? AND (terminal_ack=1 OR terminal_intake=1)`)
    .get(sessionId, reportId);
  if (row) return row.merged === 1;
}

export function readClaudeTerminalReportImports(
  database: DatabaseSync,
  sessionId: string,
): NonNullable<ClaudeHostState["terminalReportImports"]> | undefined {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='claude_host_states'")
      .get()
  )
    return;
  const row = database
    .prepare(
      "SELECT json_extract(record,'$.terminalReportImports') AS imports FROM claude_host_states WHERE session_id=?",
    )
    .get(sessionId);
  if (typeof row?.imports === "string")
    return JSON.parse(row.imports) as NonNullable<ClaudeHostState["terminalReportImports"]>;
}

export function claudeReportAdmission(
  database: DatabaseSync,
  sessionId: string,
  reportId: string,
  text: string,
): boolean | undefined {
  const row = database
    .prepare(
      "SELECT merged, body_fingerprint FROM claude_report_admissions WHERE session_id=? AND report_id=?",
    )
    .get(sessionId, reportId);
  if (row) {
    if (
      typeof row.body_fingerprint === "string" &&
      row.body_fingerprint !== controlReceiptFingerprint(text)
    )
      throw new ClaudeReportIdConflict();
    return row.merged === 1;
  }
  // Compatibility: A managed admission written before the shared ledger is also authoritative.
  const receipt = database
    .prepare(`SELECT json_extract(result,'$.merged') AS merged, fingerprint, device_id
      FROM managed_commands WHERE session_id=? AND request_id=? AND phase='resolved'
        AND json_extract(evidence,'$.operation')='orchestration-report'
        AND json_extract(result,'$.accepted')=1`)
    .get(sessionId, reportId);
  if (receipt) {
    const expected = controlReceiptFingerprint(
      JSON.stringify(["orchestration-report", sessionId, receipt.device_id, text]),
    );
    if (receipt.fingerprint !== expected) throw new ClaudeReportIdConflict();
    return receipt.merged === 1;
  }
}

export function rememberClaudeReportHandback(
  database: DatabaseSync,
  sessionId: string,
  workId: string,
): void {
  database
    .prepare("INSERT OR IGNORE INTO claude_report_handbacks VALUES(?,?)")
    .run(sessionId, workId);
}

export function hasClaudeReportHandback(
  database: DatabaseSync,
  sessionId: string,
  workId: string,
): boolean {
  return (
    database
      .prepare("SELECT 1 FROM claude_report_handbacks WHERE session_id=? AND work_id=?")
      .get(sessionId, workId) !== undefined
  );
}

export function removeTransferredReports(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
): void {
  const pending = state.work.filter((work) => work.kind === "report" && work.status === "pending");
  if (!pending.length) return;
  ensureClaudeReportLedger(database);
  const removed = new Set(
    pending.filter(
      ({ id, workerReportIds }) =>
        hasClaudeReportHandback(database, sessionId, id) ||
        (workerReportIds?.length &&
          workerReportIds.every(
            (id) => claudeTerminalReportReplayFence(database, sessionId, id) !== undefined,
          )),
    ),
  );
  if (!removed.size) return;
  state.work = state.work.filter((item) => !removed.has(item));
  state.revision++;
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
