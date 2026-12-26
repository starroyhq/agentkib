import {
  mutateLeadReport,
  openLeadReportDraft,
  saveLeadWithReportCommit,
} from "./lead-report-commit";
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
  awaitsProviderResume,
  openReportBatch,
  sealReportBatch,
  type ReportDelivery,
} from "../report-delivery";
import type { LeadReportBatch, LeadReportTarget } from "./lead-report-transfer-types";
import { hasHeldReportAttempt, uniqueReportVersionIndex } from "./report-sources";
import { workerReportAttemptProof } from "../worker-report-ledger";
import {
  controlReceiptFingerprint,
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "../sessions/control-receipts";
import { hasActivationWork } from "../sessions/provider-activation-work";
import { commitReadDeliveryFacts } from "../sessions/read-delivery-write";
import { prepareRoleReadPublication, protectedRoleBindings } from "./role-read-observation";
import { activeUserTodosByLead, type StoredUserTodo } from "./user-todo-store";

type TeamLead = Lead & {
  teamRevision?: number;
  lanes: (Lane & { temporaryTeamCover?: number })[];
};

export type LeadTransferContext = {
  deviceId: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  authorizedWorkspaceIds?: readonly string[];
  assertCurrent(): void;
};

export type PrepareLeadTransfer = (
  source: Readonly<Lead>,
  next: Lead,
  database: DatabaseSync,
  todos: readonly StoredUserTodo[],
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
function moveLeadChildren(
  database: DatabaseSync,
  previous: Lead,
  next: Lead & { transferredAt: string },
  todos: readonly StoredUserTodo[],
): void {
  if (tableExists(database, "worker_dispatches"))
    database
      .prepare("UPDATE worker_dispatches SET lead_id=? WHERE lead_id=?")
      .run(next.sessionId, previous.sessionId);
  for (const statement of [
    "UPDATE orchestration_worker_tasks SET lead_id=? WHERE lead_id=?",
    "UPDATE orchestration_worker_turn_aliases SET lead_id=? WHERE lead_id=?",
    "UPDATE orchestration_report_keys SET lead_id=? WHERE lead_id=?",
  ])
    database.prepare(statement).run(next.sessionId, previous.sessionId);

  // Compatibility: Older ledgers may omit the review table.
  if (tableExists(database, "orchestration_worker_reviews"))
    database
      .prepare(`UPDATE orchestration_worker_reviews
      SET lead_id=?, record=json_set(record,'$.leadId',?) WHERE lead_id=?`)
      .run(next.sessionId, next.sessionId, previous.sessionId);
  // Reopen choices that have not acquired a dispatch. Bound replies keep their original target.
  // Compatibility: A ledger without recorded user todos can still transfer a lead.
  if (todos.length)
    database
      .prepare(`WITH moving AS MATERIALIZED (
        SELECT id,
          state='chosen' AND json_type(record,'$.reply')='object'
            AND json_extract(record,'$.reply.operation') IS NULL AS unbound,
          state='chosen' AND json_extract(record,'$.reply.operation') IS NOT NULL AS bound
        FROM user_todos
        WHERE id IN (SELECT value FROM json_each(?))
      )
      UPDATE user_todos SET revision=revision+1,
        state=CASE WHEN moving.unbound THEN 'open' ELSE state END,
        record=json_set(CASE
          WHEN moving.unbound THEN json_remove(json_set(record,'$.state','open',
            '$.delivery',json_object('state','not-dispatched','reason',?)),'$.choice','$.reply')
          WHEN moving.bound THEN json_insert(record,'$.reply.targetSessionId',
            json_extract(record,'$.origin.leadSessionId'))
          ELSE record END,
          '$.origin.leadSessionId',?,'$.origin.leadCreatedAt',?,
          '$.updatedAt',?,'$.revision',revision+1)
      FROM moving WHERE user_todos.id=moving.id`)
      .run(
        JSON.stringify(todos.map(({ id }) => id)),
        REMOTE_ERROR_CODES.staleState,
        next.sessionId,
        next.createdAt,
        next.transferredAt,
      );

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
) {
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

/** The reverse receipt keeps a recipient recognizable if its lead markers are lost. */
export function hasReportTransferTarget(database: DatabaseSync, lead: Lead): boolean {
  return !!database
    .prepare(`
    SELECT 1 FROM managed_commands WHERE json_valid(result)
      AND json_extract(result,'$.targetSessionId')=?
      AND json_extract(result,'$.createdAt')=? LIMIT 1`)
    .get(lead.sessionId, lead.createdAt);
}

/** The recipient's generation has exactly one matching committed handoff. */
export function readReportTransferReceipt(database: DatabaseSync, lead: Lead) {
  if (!lead.transferredAt || !lead.previousLeadSessionId) return;
  const rows = database
    .prepare(`
    SELECT request_id, fingerprint FROM managed_commands WHERE session_id=? AND device_id=?
      AND phase='resolved' AND claim_version=1 AND json_valid(evidence) AND json_valid(result)
      AND json_extract(evidence,'$.operation')=?
      AND json_type(result,'$.accepted')='true' AND json_type(result,'$.completed')='true'
      AND json_extract(result,'$.controlOutcome')='accepted'
      AND json_extract(result,'$.sessionId')=session_id
      AND json_extract(result,'$.requestId')=request_id
      AND json_extract(result,'$.targetSessionId')=?
      AND json_extract(result,'$.createdAt')=?
    LIMIT 2`)
    .all(
      lead.previousLeadSessionId,
      lead.deviceId,
      REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT.operation,
      lead.sessionId,
      lead.createdAt,
    );
  const row = rows.length === 1 ? rows[0] : undefined;
  if (
    typeof row?.request_id === "string" &&
    typeof row.fingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(row.fingerprint)
  )
    return { requestId: row.request_id, fingerprint: row.fingerprint };
}

/** Recheck exact recipient custody at offer, queue/write boundary and settlement. */
export function ownsTransferredReport(
  database: DatabaseSync,
  lead: Lead,
  report: ReportDelivery,
  baseId: string,
  handoff: ReturnType<typeof readReportTransferReceipt>,
  target: LeadReportTarget,
  deviceId: string,
  batch: LeadReportBatch,
): boolean {
  if (
    !handoff ||
    target.sessionId !== lead.sessionId ||
    deviceId !== lead.deviceId ||
    batch.id !== report.reportId ||
    batch.text !== report.text ||
    batch.mergedIds?.length ||
    !!batch.independent !== (report.kind === "lead-briefing") ||
    report.verifyTarget ||
    hasHeldReportAttempt(database, { sessionId: lead.sessionId, requestId: baseId }, batch)
  )
    return false;
  const current = readStoredLead(database, lead.sessionId) ?? null;
  const index = uniqueReportVersionIndex(database, lead, current, report);
  const receipt = current && readReportTransferReceipt(database, current);
  return (
    current !== null &&
    index >= 0 &&
    current.previousLeadSessionId === lead.previousLeadSessionId &&
    current.transferredAt === lead.transferredAt &&
    awaitsProviderResume(current.reportDeliveries![index]!) &&
    receipt?.requestId === handoff.requestId &&
    receipt.fingerprint === handoff.fingerprint &&
    workerReportAttemptProof(database, lead.sessionId, baseId, report, true) === "matches"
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
/* write-port: lead-transfer-commit */
export function commitLeadTransfer(
  database: DatabaseSync,
  dataDir: string,
  request: ProjectAgentLeadTransferInput,
  context: LeadTransferContext,
  isWorker: (id: string) => boolean,
  prepare?: PrepareLeadTransfer,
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
    const sourceRow = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(sessionId);
    const source = readStoredLead(database, sessionId);
    if (!source || typeof sourceRow?.record !== "string")
      throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    const previousRoleBindings = protectedRoleBindings(sessionId, source);
    if (source.createdAt !== expectedLeadCreatedAt || source.revision !== expectedRevision)
      throw new Error(REMOTE_ERROR_CODES.staleState);
    if (readStoredLead(database, targetSessionId))
      throw new Error(REMOTE_ERROR_CODES.sessionIsAProjectAgent);
    if (isWorker(targetSessionId)) throw new Error(REMOTE_ERROR_CODES.sessionIsAWorker);
    openLeadReportDraft(database, source);

    const todos = activeUserTodosByLead(database, {
      leadSessionId: source.sessionId,
      leadCreatedAt: source.createdAt,
    });
    const workspaces = context.authorizedWorkspaceIds;
    if (
      workspaces &&
      (source.lanes.some(
        (lane) => typeof lane?.workspaceId !== "string" || !workspaces.includes(lane.workspaceId),
      ) ||
        todos.some(({ workspaceId }) => !workspaces.includes(workspaceId)))
    )
      throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    const next = transferredLead(source, request, context);
    openLeadReportDraft(database, next, sessionId);
    const open = openReportBatch(next);
    if (open) mutateLeadReport(next, "seal", () => sealReportBatch(open));
    prepare?.(source, next, database, todos);
    const publishReadRoles = prepareRoleReadPublication(
      dataDir,
      previousRoleBindings,
      protectedRoleBindings(targetSessionId, next),
    );
    saveLeadWithReportCommit(database, targetSessionId, null, next, next);
    moveLeadChildren(database, source, next, todos);
    // The normal release path withdraws unstarted Worker tasks. Transfer keeps them intact.
    saveLeadWithReportCommit(database, sessionId, sourceRow.record, null, source, "transfer");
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
    commitReadDeliveryFacts(database, dataDir, publishReadRoles);
    return result;
  } catch (error) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {
      // Preserve the operation failure.
    }
    throw error;
  }
}
