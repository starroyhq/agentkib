import {
  REMOTE_ERROR_CODES,
  REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT,
  type ProjectAgentLeadTransferInput,
  type ProjectAgentLeadTransferResult,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { beginManagedLedgerWrite, withManagedLedgerReader } from "../managed-ledger";
import type { Lane, Lead } from "../orchestration-registry";
import {
  controlReceiptFingerprint,
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "../sessions/control-receipts";
import { hasActivationWork } from "../sessions/provider-activation-work";

type TeamLead = Lead & {
  teamRevision?: number;
  lanes: (Lane & { temporaryTeamCover?: number })[];
};

export type LeadTransferContext = {
  deviceId: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  assertCurrent(): void;
};

export type PrepareLeadTransfer = (
  source: Readonly<Lead>,
  next: Lead,
  database: DatabaseSync,
) => void;

function tableExists(database: DatabaseSync, name: string): boolean {
  return !!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function readStoredLead(database: DatabaseSync, sessionId: string): TeamLead | undefined {
  const row = database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
    .get(sessionId);
  if (typeof row?.record !== "string") return undefined;
  // Read without normalizing lanes, report queues or the host boot ID.
  const lead = JSON.parse(row.record) as TeamLead;
  if (lead.version !== 1 || !Array.isArray(lead.lanes) || lead.sessionId !== sessionId)
    throw new Error("invalid-lead-record");
  return lead;
}

/** Keep this list covered by the test that enumerates ledger tables with lead_id. */
function moveLeadChildren(database: DatabaseSync, previous: Lead, next: Lead): void {
  for (const table of [
    "orchestration_worker_tasks",
    "orchestration_worker_turn_aliases",
    "orchestration_report_keys",
  ])
    database
      .prepare(`UPDATE ${table} SET lead_id=? WHERE lead_id=?`)
      .run(next.sessionId, previous.sessionId);

  // Compatibility: Older ledgers may omit the review table.
  if (tableExists(database, "orchestration_worker_reviews"))
    database
      .prepare(`UPDATE orchestration_worker_reviews
      SET lead_id=?, record=json_set(record,'$.leadId',?) WHERE lead_id=?`)
      .run(next.sessionId, next.sessionId, previous.sessionId);
  // Compatibility: A ledger without recorded user todos can still transfer a lead.
  if (tableExists(database, "user_todos"))
    database
      .prepare(`UPDATE user_todos SET revision=revision+1,
      record=json_set(record,'$.origin.leadSessionId',?,'$.origin.leadCreatedAt',?,'$.revision',revision+1)
      WHERE state IN ('open','chosen')
        AND json_extract(record,'$.origin.leadSessionId')=?
        AND json_extract(record,'$.origin.leadCreatedAt')=?
        AND json_extract(record,'$.origin.deleted') IS NULL`)
      .run(next.sessionId, next.createdAt, previous.sessionId, previous.createdAt);

  if (hasActivationWork(database)) {
    database
      .prepare(`INSERT OR IGNORE INTO provider_activation_work(kind,owner,item)
      SELECT kind,?,CASE WHEN kind='lead' THEN ? ELSE item END FROM provider_activation_work
      WHERE owner=? AND (kind='report' OR (kind='lead' AND item=?))`)
      .run(next.sessionId, next.createdAt, previous.sessionId, previous.createdAt);
    database
      .prepare("DELETE FROM provider_activation_work WHERE owner=? AND kind IN ('lead','report')")
      .run(previous.sessionId);
  }
}

function transferredLead(
  source: TeamLead,
  request: ProjectAgentLeadTransferInput,
  context: LeadTransferContext,
): TeamLead {
  const now = Date.now();
  const createdAt = new Date(Math.max(now, Date.parse(source.createdAt) + 1)).toISOString();
  const next = {
    ...structuredClone(source),
    previousLeadSessionId: source.sessionId,
    sessionId: request.targetSessionId,
    createdAt,
    revision: source.revision + 1,
    transferredAt: new Date(now).toISOString(),
  };
  if (context.sourceWorkspaceId !== context.targetWorkspaceId) {
    next.teamRevision = (next.teamRevision ?? 0) + 1;
    for (const lane of next.lanes) {
      if (lane && typeof lane === "object") delete lane.temporaryTeamCover;
    }
  }
  return next;
}

function leadTransferFingerprint(request: ProjectAgentLeadTransferInput, deviceId: string): string {
  return controlReceiptFingerprint(
    JSON.stringify([
      request.operation,
      deviceId,
      request.sessionId,
      request.targetSessionId,
      request.expectedLeadCreatedAt,
      request.expectedRevision,
    ]),
  );
}

/** Read the original device's success before resolving current source and target roles. */
export function readLeadTransferReplay(
  dataDir: string,
  request: ProjectAgentLeadTransferInput,
  deviceId: string,
) {
  return withManagedLedgerReader(dataDir, (database) => {
    if (!tableExists(database, "managed_commands")) return null;
    const row = database
      .prepare(
        "SELECT fingerprint, device_id, evidence, result, phase FROM managed_commands WHERE request_id=?",
      )
      .get(request.requestId);
    if (!row) return null;
    if (
      row.device_id !== deviceId ||
      row.fingerprint !== leadTransferFingerprint(request, deviceId)
    )
      throw new Error("request-id-reused-with-different-input");
    if (
      row.phase !== "resolved" ||
      typeof row.result !== "string" ||
      typeof row.evidence !== "string"
    )
      throw new Error("control-outcome-unconfirmed");
    const result = JSON.parse(row.result) as ProjectAgentLeadTransferResult;
    const evidence = JSON.parse(row.evidence) as { workspaceId?: string; operation?: string };
    if (
      result.accepted !== true ||
      result.completed !== true ||
      result.controlOutcome !== "accepted" ||
      result.requestId !== request.requestId ||
      result.sessionId !== request.sessionId ||
      result.targetSessionId !== request.targetSessionId ||
      !evidence.workspaceId ||
      evidence.operation !== REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT.operation
    )
      throw new Error("control-outcome-unconfirmed");
    return { result, sourceWorkspaceId: evidence.workspaceId };
  });
}

/** The caller owns the connection and has reserved both sessions before entering this write. */
export function commitLeadTransfer(
  database: DatabaseSync,
  request: ProjectAgentLeadTransferInput,
  context: LeadTransferContext,
  isWorker: (id: string) => boolean,
  prepare?: PrepareLeadTransfer,
  sealedRevision?: number,
): ProjectAgentLeadTransferResult {
  const {
    operation,
    requestId,
    sessionId,
    targetSessionId,
    expectedLeadCreatedAt,
    expectedRevision,
  } = request;
  if (
    operation !== REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT.operation ||
    sessionId === targetSessionId
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  const fingerprint = leadTransferFingerprint(request, context.deviceId);
  beginManagedLedgerWrite(database);
  try {
    context.assertCurrent();
    const replay = replayControlReceiptInTransaction(database, requestId, fingerprint, false);
    if (replay) {
      database.exec("COMMIT");
      return replay as ProjectAgentLeadTransferResult;
    }
    const source = readStoredLead(database, sessionId);
    if (!source) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    if (
      source.createdAt !== expectedLeadCreatedAt ||
      source.revision !== (sealedRevision ?? expectedRevision)
    )
      throw new Error(REMOTE_ERROR_CODES.staleState);
    if (readStoredLead(database, targetSessionId))
      throw new Error(REMOTE_ERROR_CODES.sessionIsAProjectAgent);
    if (isWorker(targetSessionId)) throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);

    const next = transferredLead(source, request, context);
    prepare?.(source, next, database);
    database
      .prepare("INSERT INTO orchestration_leads(session_id,record) VALUES(?,?)")
      .run(targetSessionId, JSON.stringify(next));
    moveLeadChildren(database, source, next);
    // The normal release path withdraws unstarted Worker tasks. Transfer keeps them intact.
    database.prepare("DELETE FROM orchestration_leads WHERE session_id=?").run(sessionId);
    const result: ProjectAgentLeadTransferResult = {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      requestId,
      sessionId,
      targetSessionId,
      revision: next.revision,
      createdAt: next.createdAt,
    };
    finishControlReceiptInTransaction(database, {
      requestId,
      sessionId,
      fingerprint,
      deviceId: context.deviceId,
      evidence: { operation, workspaceId: context.sourceWorkspaceId },
      result,
    });
    context.assertCurrent();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
