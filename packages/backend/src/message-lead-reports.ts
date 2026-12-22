import { REMOTE_ERROR_CODES, sessionTurnInProgress } from "@agentkib/runtime-protocol";
import { controlRequestFingerprint } from "./control-delivery-trace";
import { recordLocalRuntimeTrace } from "./local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_REPORT_METHOD } from "./local-runtime-trace";
import {
  leadReportBatchMatches,
  type LeadReportBatch,
  type LeadReportTarget,
  type LeadReportTransferState,
} from "./orchestration/lead-report-transfer-types";
import { messageText } from "./session-events";
import {
  leadReportAttemptId,
  leadReportWithdrawalId,
} from "./orchestration/lead-report-identities";
import type { LeadReportCanSend, LeadReportOptions, QueuedReportRouting } from "./report-delivery";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readControlReceipt } from "./control-receipt";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "./managed-ledger";
import { reportAttemptScopeMatches } from "./orchestration/report-sources";
import { adjudicateAttempt, observeAttempt, permits } from "./sessions/evidence-adjudication";
import { queueReadFactsChanged } from "./sessions/queue-read-world";
import { commitReadDeliveryFacts } from "./sessions/read-delivery-write";
import {
  queueFact,
  readQueueFact,
  type QueueEvidenceRow,
} from "./sessions/queue-evidence-snapshot";
import {
  appendWorkerReportMessage,
  bindWorkerReportMessage,
  hasWorkerReportRequest,
  readWorkerReportMessageIds,
  workerReportAttemptProof,
} from "./worker-report-ledger";

export type LeadReportDispatch = {
  queueRouting?: QueuedReportRouting;
  /** A report may only extend the pending tail whose text it read. */
  expectedQueuedText?: string;
  /** Recheck permission at the final synchronous write boundary and throw to prevent the write. */
  beforeDispatch(): void;
  beforeQueueWithdrawal?(
    database: DatabaseSync,
    item: Readonly<{ id: string; originRequestId?: string; requestId: string; input: unknown }>,
  ): void;
};

type LeadMessageQueue = {
  data?: Array<Record<string, unknown>>;
  nextCursor?: unknown;
  complete?: boolean;
  paused?: boolean;
  requiresResume?: boolean;
};

function completeQueue(queue: LeadMessageQueue | null): queue is LeadMessageQueue & {
  data: Array<Record<string, unknown>>;
} {
  return Array.isArray(queue?.data) && !queue.nextCursor && queue.complete !== false;
}

type LeadMessageReceipt = {
  found: boolean;
  sessionId?: string;
  status?: string;
  operation?: unknown;
  ack?: unknown;
};

function ownerWaitStatus(ack: unknown) {
  if (typeof ack !== "object" || !ack || !("status" in ack)) return;
  if (ack.status === "waiting-for-owner" || ack.status === "cancelled") return ack.status;
}

/**
 * What a Project Agent's reports go through when they are messages to it: AgentKib's own controls
 * of a Codex session it runs, or of a DeepSeek Harness session through the DSH bridge.
 */
export type LeadMessageControls = {
  dataDir?(): string | undefined;
  live(sessionId: string): Promise<Record<string, unknown>>;
  control(
    value: Record<string, unknown>,
    report?: LeadReportDispatch,
  ): Promise<Record<string, unknown>>;
  queue(sessionId: string): Promise<LeadMessageQueue | null>;
  receipt?(requestId: string, deviceId: string): LeadMessageReceipt | Promise<LeadMessageReceipt>;
  transferReceipt?(requestId: string, deviceId: string): LeadMessageReceipt;
};

/** The provider has not applied a report, so it can be retried safely. */
export class LeadReportNotDispatched extends Error {}

/** A report whose write evidence cannot justify delivery or another offer. */
export class LeadReportOutcomeUnconfirmed extends Error {
  constructor() {
    super("control-outcome-unconfirmed");
  }
}

export function leadReportReceiptReader(dataDirectory: () => string | undefined) {
  return (requestId: string, deviceId: string) => {
    const dataDir = dataDirectory();
    if (!dataDir) throw new LeadReportNotDispatched("report-receipt-unavailable");
    return readControlReceipt(dataDir, { requestId, deviceId });
  };
}

/** Transfer planning cannot settle old receipts or initialize the ledger. */
export function leadReportTransferReceiptReader(dataDirectory: () => string | undefined) {
  return (requestId: string, deviceId: string): LeadMessageReceipt => {
    const dataDir = dataDirectory();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const receipt = withManagedLedgerReader<LeadMessageReceipt>(dataDir, (database) => {
      const row = database
        .prepare(
          "SELECT session_id, device_id, phase, evidence, result FROM managed_commands WHERE request_id=?",
        )
        .get(requestId);
      if (!row) return { found: false };
      if (row.device_id !== deviceId) throw new Error("report-receipt-mismatch");
      const evidence = typeof row.evidence === "string" ? JSON.parse(row.evidence) : null;
      const ack = typeof row.result === "string" ? JSON.parse(row.result) : null;
      let status = "unknown";
      if (row.phase === "resolved") {
        if (ack?.controlOutcome === "accepted" && ack.accepted === true) status = "accepted";
        if (ack?.controlOutcome === "not-dispatched" && ack.accepted === false)
          status = "not-dispatched";
      }
      return {
        found: true,
        sessionId: String(row.session_id),
        operation: evidence?.operation,
        status,
        ack,
      };
    });
    if (!receipt) throw new Error("report-receipt-unavailable");
    return receipt;
  };
}

type TransferFact = {
  state: "clear" | "delivered" | "queued" | "unknown";
  itemId?: string;
  requestId?: string;
  attemptId?: string;
};

type AcpReportAttempt = TransferFact & { operation?: "send" | "queue-add" | "queue-update" };

function reportEvidence(target: LeadReportTarget, batch: LeadReportBatch) {
  return {
    reportId: batch.id,
    text: batch.text,
    verifyTarget: { ...target, reportIds: [batch.id, ...(batch.mergedIds ?? [])] },
  };
}

function reportLeadGeneration(database: DatabaseSync, sessionId: string): string | undefined {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return;
  const row = database
    .prepare(`SELECT json_extract(record,'$.createdAt') AS generation
    FROM orchestration_leads WHERE session_id=?`)
    .get(sessionId);
  return typeof row?.generation === "string" ? row.generation : undefined;
}

function adjudicateAcpReportAttempt(
  database: DatabaseSync,
  target: LeadReportTarget,
  deviceId: string,
  batch: LeadReportBatch,
  row: QueueEvidenceRow,
  live?: {
    operation: string;
    reply: Record<string, unknown>;
    runtimeBootId: unknown;
    workspaceId: unknown;
    createdAt?: string;
  },
  projection: "exact" | "edit-tail" | "queue-ancestor" = "exact",
): AcpReportAttempt | "unwritten" {
  const { requestId, sessionId } = target;
  const evidence = readQueueFact(row.evidence);
  const result = readQueueFact(row.result);
  const operation = evidence?.operation;
  const runtimeBootId = evidence?.runtimeBootId;
  if (
    row.phase !== "resolved" ||
    row.claim_version !== 1 ||
    row.session_id !== sessionId ||
    row.device_id !== deviceId ||
    (operation !== "send" && operation !== "queue-add" && operation !== "queue-update") ||
    (live &&
      (operation !== live.operation ||
        !reportAttemptScopeMatches(evidence, result, live) ||
        !reportAttemptScopeMatches(evidence, live.reply, live))) ||
    (!live &&
      !reportAttemptScopeMatches(evidence, result, {
        workspaceId: evidence?.workspaceId,
        createdAt: historicalReportGeneration(database, target, evidence),
      }))
  )
    return { state: "unknown" };
  const report = reportEvidence(target, batch);
  const scope = {
    requestId,
    deviceId,
    sessionId,
    operation,
    runtimeBootId: live?.runtimeBootId ?? runtimeBootId,
    executionMode: "antigravity-acp-managed",
  };
  const asReceipt = (
    ack: Record<string, unknown> | undefined,
    privateClaim?: Record<string, unknown>,
  ) => {
    const { queuedSubmission, ...body } = ack ?? {};
    return observeAttempt(
      operation !== "send" && queuedSubmission !== undefined ? body : ack,
      privateClaim,
      scope,
    );
  };
  const submission = queueFact(result?.queuedSubmission);
  const immediate = queueFact(live?.reply.queuedSubmission);
  const observations = [asReceipt(result, evidence)];
  if (live) observations.push(asReceipt(live.reply));
  const acceptsQueuedProof = operation !== "send" && submission !== undefined;
  const requiredProjection =
    operation === "queue-update" && acceptsQueuedProof && projection === "edit-tail"
      ? "edit-tail"
      : operation === "queue-add" && acceptsQueuedProof && projection === "queue-ancestor"
        ? "queue-ancestor"
        : "exact";
  const proof = workerReportAttemptProof(
    database,
    sessionId,
    requestId,
    report,
    requiredProjection,
  );
  const settled = adjudicateAttempt(observations, {
    ...permits,
    H: proof === "matches" ? "P" : proof === "conflict" ? "X" : "M",
  });
  if (
    settled === "replace" &&
    result?.queuedSubmission === undefined &&
    live?.reply.queuedSubmission === undefined
  )
    return "unwritten";
  if (settled !== "accepted") return { state: "unknown" };
  if (operation === "send") return { state: "delivered", requestId, operation };
  const itemId = submission?.id;
  const attemptId = submission?.requestId;
  if (
    typeof itemId !== "string" ||
    typeof attemptId !== "string" ||
    submission?.clientUserMessageId !== requestId ||
    (submission.status !== undefined && submission.status !== "pending") ||
    (live &&
      (immediate?.id !== itemId ||
        immediate?.requestId !== attemptId ||
        immediate?.clientUserMessageId !== requestId ||
        immediate.status !== submission.status))
  )
    return { state: "unknown" };
  return { state: "queued", itemId, requestId, attemptId, operation };
}

function historicalReportGeneration(
  database: DatabaseSync,
  target: LeadReportTarget,
  evidence: Record<string, unknown> | undefined,
) {
  return (
    reportLeadGeneration(database, target.sessionId) ??
    (typeof evidence?.projectAgentLeadCreatedAt === "string"
      ? evidence.projectAgentLeadCreatedAt
      : undefined)
  );
}

function retainUnconfirmedReportAttempt(
  dataDir: string,
  target: LeadReportTarget,
  row: QueueEvidenceRow,
) {
  const database = openManagedLedger(dataDir, false, 0);
  if (!database) return false;
  try {
    // Keep the raw receipt. The private outcome records that it cannot
    // establish either a delivered or an unwritten result on its own.
    beginManagedLedgerWrite(database);
    const changed =
      database
        .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.outcome','unknown')
      WHERE request_id=? AND session_id=? AND device_id=? AND phase='resolved'
        AND claim_version=1 AND json_valid(evidence) AND fingerprint=? AND result IS ?
        AND evidence IS ? AND json_type(evidence,'$.outcome') IS NULL`)
        .run(
          target.requestId,
          target.sessionId,
          row.device_id,
          row.fingerprint,
          row.result,
          row.evidence,
        ).changes === 1;
    commitReadDeliveryFacts(database, dataDir, () => {
      if (changed) queueReadFactsChanged(dataDir, "ledger", [target.sessionId]);
    });
    return changed;
  } finally {
    database.close();
  }
}

function readAcpReportTransfer(
  database: DatabaseSync,
  target: LeadReportTarget,
  deviceId: string,
  batch: LeadReportBatch,
  queueAncestor = true,
  held?: ReadonlySet<string>,
): TransferFact {
  if (hasHeldReportAttempt(database, target, batch)) return { state: "unknown" };
  const get = database.prepare(
    "SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence FROM managed_commands WHERE request_id=?",
  );
  if (get.get(leadReportWithdrawalId(target.requestId))) return { state: "unknown" };
  for (let attempt = 0; ; attempt++) {
    const requestId = leadReportAttemptId(target.requestId, attempt);
    if (held?.has(requestId)) return { state: "unknown" };
    const row = get.get(requestId) as QueueEvidenceRow | undefined;
    if (!row)
      return {
        state:
          attempt === 0 || hasWorkerReportRequest(database, target.sessionId, requestId)
            ? "unknown"
            : "clear",
      };
    const attemptFact = adjudicateAcpReportAttempt(
      database,
      { ...target, requestId },
      deviceId,
      batch,
      row,
      undefined,
      queueAncestor ? "queue-ancestor" : "exact",
    );
    if (attemptFact !== "unwritten") return attemptFact;
  }
}

function hasHeldReportAttempt(
  database: DatabaseSync,
  target: LeadReportTarget,
  batch: LeadReportBatch,
) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_leads'").get())
    return false;
  return (
    database
      .prepare(`WITH retained AS (
    SELECT lead.session_id, report.value FROM orchestration_leads AS lead,
      json_each(lead.record,'$.reportDeliveries') AS report
    UNION ALL SELECT lead.session_id, report.value FROM orchestration_leads AS lead,
      json_each(lead.record,'$.providerParkedReports') AS report)
    SELECT 1 FROM retained WHERE
      (session_id=? OR json_extract(value,'$.verifyTarget.sessionId')=?)
      AND json_extract(value,'$.reportId')=?
      AND json_extract(value,'$.failure.code')='legacy-outcome-unknown' LIMIT 1`)
      .get(target.sessionId, target.sessionId, batch.id) !== undefined
  );
}

/** A native usage hold was observed before sending any controls. */
export class LeadReportUsageLimit extends LeadReportNotDispatched {
  constructor(
    message: string,
    readonly resumeWhen: "native-reset" | "user" = "native-reset",
  ) {
    super(message);
  }
}

export function leadReportUsageHold(
  limited: boolean | "manual-resume",
  allowManual: boolean | undefined,
): LeadReportUsageLimit | undefined {
  if (!limited || (limited === "manual-resume" && allowManual)) return;
  return new LeadReportUsageLimit(
    "usage-limit",
    limited === "manual-resume" ? "user" : "native-reset",
  );
}

/**
 * The reports for Codex and DeepSeek Harness Project Agents (docs/agents/project-agent.md). A
 * report is a message AgentKib sends the lead in the name of the device that set it up: at once
 * when it is idle with an empty, unpaused queue, else queued in arrival order. Consecutive
 * reports can share an unedited pending row at the very end of a complete queue.
 */
export class MessageLeadReports {
  /** The report each lead has waiting in Codex's queue, by the request that queued it. */
  #waiting = new Map<string, { requestId: string; text: string }>();
  #sending = new Map<string, Promise<boolean>>();
  #unclaimedRefusals = new Map<
    string,
    { sessionId: string; deviceId: string; batch: LeadReportBatch }
  >();
  // Keep an in-process fence if both durable ledgers are temporarily unwritable.
  #heldAttempts = new Set<string>();

  constructor(private readonly controls: LeadMessageControls) {}

  /** Sends or queues the report; true when it joined one still waiting. Throws when refused. */
  async send(
    sessionId: string,
    deviceId: string,
    text: string,
    canSend?: LeadReportCanSend,
    reportId?: string,
    options?: LeadReportOptions,
    verifyAgy = false,
  ): Promise<boolean> {
    // Normal and quit reports can both become deliverable at once. Read the next
    // control revision only after the previous report's send or update settles.
    const previous = this.#sending.get(sessionId);
    const send = () => this.#send(sessionId, deviceId, text, canSend, reportId, options, verifyAgy);
    const pending = previous ? previous.then(send, send) : send();
    this.#sending.set(sessionId, pending);
    try {
      return await pending;
    } finally {
      if (this.#sending.get(sessionId) === pending) this.#sending.delete(sessionId);
    }
  }

  #agyDelivery(
    sessionId: string,
    deviceId: string,
    baseId: string,
    batch: LeadReportBatch,
  ): { requestId: string; operation?: AcpReportAttempt["operation"] } {
    const dataDir = this.controls.dataDir?.();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const attempt = withManagedLedgerReader(dataDir, (database) => {
      if (hasHeldReportAttempt(database, { sessionId, requestId: baseId }, batch)) return undefined;
      const get = database.prepare("SELECT * FROM managed_commands WHERE request_id=?");
      for (let ordinal = 0; ; ordinal++) {
        const requestId = leadReportAttemptId(baseId, ordinal);
        if (this.#heldAttempts.has(requestId)) return undefined;
        const row = get.get(requestId) as QueueEvidenceRow | undefined;
        if (row) {
          const verdict = adjudicateAcpReportAttempt(
            database,
            { sessionId, requestId },
            deviceId,
            batch,
            row,
            undefined,
            "edit-tail",
          );
          if (verdict === "unwritten") continue;
          if (verdict.state === "delivered" || verdict.state === "queued")
            return { requestId, operation: verdict.operation };
          return undefined;
        }
        const proof = workerReportAttemptProof(
          database,
          sessionId,
          requestId,
          reportEvidence({ sessionId, requestId }, batch),
        );
        if (proof === "missing") return { requestId };
        const refusal = this.#unclaimedRefusals.get(requestId);
        return proof === "matches" &&
          refusal?.sessionId === sessionId &&
          refusal.deviceId === deviceId &&
          leadReportBatchMatches(batch, refusal.batch)
          ? { requestId }
          : undefined;
      }
    });
    if (!attempt) throw new Error("control-outcome-unconfirmed");
    return attempt;
  }

  #validateAgyReply(
    target: LeadReportTarget,
    deviceId: string,
    batch: LeadReportBatch,
    operation: string,
    reply: Record<string, unknown>,
    scope: { runtimeBootId: unknown; workspaceId: unknown; createdAt?: string },
    reachedWriteGuard: boolean,
    expectedItem?: string,
    localMerge?: LeadReportBatch,
  ) {
    const dataDir = this.controls.dataDir?.();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const { requestId, sessionId } = target;
    this.#unclaimedRefusals.delete(requestId);
    let attempt: QueueEvidenceRow | undefined;
    const fact = withManagedLedgerReader(dataDir, (database) => {
      const row = database
        .prepare("SELECT * FROM managed_commands WHERE request_id=?")
        .get(requestId) as QueueEvidenceRow | undefined;
      if (row) {
        if (
          row.session_id === sessionId &&
          row.device_id === deviceId &&
          readQueueFact(row.evidence)?.operation === operation
        )
          attempt = row;
        const metadata = {
          operation,
          reply,
          ...scope,
          createdAt: scope.createdAt ?? reportLeadGeneration(database, sessionId),
        };
        const own = adjudicateAcpReportAttempt(
          database,
          target,
          deviceId,
          batch,
          row,
          metadata,
          "edit-tail",
        );
        if (own === "unwritten" || !localMerge || own.state !== "queued") return own;
        return adjudicateAcpReportAttempt(database, target, deviceId, localMerge, row, metadata);
      }
      if (
        !reachedWriteGuard &&
        typeof scope.runtimeBootId === "string" &&
        reply.requestId === requestId &&
        reply.sessionId === sessionId &&
        reply.runtimeBootId === scope.runtimeBootId &&
        adjudicateAttempt(
          [
            observeAttempt(reply, undefined, {
              operation,
              requestId,
              sessionId,
              runtimeBootId: scope.runtimeBootId,
            }),
          ],
          permits,
        ) === "replace" &&
        workerReportAttemptProof(database, sessionId, requestId, reportEvidence(target, batch)) ===
          "matches"
      ) {
        this.#unclaimedRefusals.set(requestId, { sessionId, deviceId, batch });
        if (this.#unclaimedRefusals.size > 128)
          this.#unclaimedRefusals.delete(this.#unclaimedRefusals.keys().next().value!);
        return "unwritten";
      }
      return undefined;
    });
    if (
      fact === "unwritten" ||
      fact?.state === "delivered" ||
      (fact?.state === "queued" && (!expectedItem || fact.itemId === expectedItem))
    )
      return;
    this.#heldAttempts.add(requestId);
    try {
      if (attempt && retainUnconfirmedReportAttempt(dataDir, target, attempt))
        this.#heldAttempts.delete(requestId);
    } catch {
      // Retain the in-memory fence while the ledger is unwritable.
    }
    throw new LeadReportOutcomeUnconfirmed();
  }

  async #delivery(
    sessionId: string,
    deviceId: string,
    reportId: string,
    {
      receiptReader = this.controls.receipt,
      deleting = false,
      withdrawWaiting,
    }: {
      receiptReader?: LeadMessageControls["receipt"];
      deleting?: boolean;
      withdrawWaiting?: (requestId: string) => Promise<boolean>;
    } = {},
  ) {
    const read = async (requestId: string) => {
      const receipt = await receiptReader?.(requestId, deviceId);
      if (!receipt) throw new Error("report-receipt-unavailable");
      return receipt;
    };
    for (let attempt = 0; ; attempt++) {
      const requestId = leadReportAttemptId(reportId, attempt);
      const receipt = await read(requestId).catch(() => {
        throw new Error("report-receipt-unavailable");
      });
      if (!receipt.found) return { requestId };
      const operation = receipt.operation;
      if (
        receipt.sessionId !== sessionId ||
        (deleting
          ? operation !== "queue-delete"
          : operation !== "send" && operation !== "queue-add" && operation !== "queue-update")
      )
        throw new Error("report-receipt-mismatch");
      if (receipt.status === "accepted") {
        const waiting = operation === "send" && ownerWaitStatus(receipt.ack);
        if (!waiting) return { requestId, operation };
        if (waiting === "cancelled") continue;
        if (await withdrawWaiting?.(requestId)) {
          // A queue deletion can also dismiss a submission interrupted during dispatch.
          // Only a cancellation on the original receipt proves that it never sent.
          const original = await read(requestId).catch(() => undefined);
          if (
            original?.found &&
            original.sessionId === sessionId &&
            original.operation === "send" &&
            original.status === "accepted" &&
            ownerWaitStatus(original.ack) === "cancelled"
          )
            continue;
        }
        throw new Error("control-outcome-unconfirmed");
      }
      if (
        receipt.status !== "not-dispatched" ||
        !receipt.ack ||
        (receipt.ack as Record<string, unknown>).controlOutcome !== "not-dispatched"
      )
        throw new Error("control-outcome-unconfirmed");
      // A resolved refusal is cached under the old command ID. Advance only when
      // there is a durable receipt proving that command could not have sent the report.
    }
  }

  #batch(sessionId: string, row: Record<string, unknown>): LeadReportBatch | undefined {
    const requestId = row.clientUserMessageId;
    const text = messageText(row.input);
    const dataDir = this.controls.dataDir?.();
    if (!dataDir || typeof requestId !== "string" || !text) return;
    const ids = readWorkerReportMessageIds(dataDir, sessionId, requestId, text);
    const [id, ...mergedIds] = ids ?? [];
    if (id) return { id, text, mergedIds };
  }

  async transferQueued(sessionId: string): Promise<readonly LeadReportBatch[]> {
    const queue = await this.controls.queue(sessionId);
    if (!queue?.data || queue.nextCursor) throw new Error("report-queue-unavailable");
    return queue.data.flatMap((row) => this.#batch(sessionId, row) ?? []);
  }

  async checkTransferredReport(
    target: LeadReportTarget,
    reportId: string,
    deviceId: string,
    withdraw: boolean,
    expected: LeadReportBatch,
    verifyAcp = false,
    mayWithdraw?: (database?: DatabaseSync) => boolean,
  ): Promise<LeadReportTransferState> {
    const { sessionId, requestId } = target;
    try {
      const readAcp = (): TransferFact => {
        const dataDir = this.controls.dataDir?.();
        return (
          (dataDir &&
            withManagedLedgerReader(dataDir, (database) =>
              readAcpReportTransfer(database, target, deviceId, expected, true, this.#heldAttempts),
            )) || { state: "unknown" }
        );
      };
      let acp = verifyAcp ? readAcp() : undefined;
      let proofTarget = target;
      if (acp?.state === "delivered" || acp?.state === "unknown") return acp.state;
      const receiptReader = this.controls.transferReceipt ?? this.controls.receipt;
      const removal = acp
        ? { requestId: leadReportWithdrawalId(requestId) }
        : await this.#delivery(sessionId, deviceId, leadReportWithdrawalId(requestId), {
            receiptReader,
            deleting: true,
          });
      if ("operation" in removal && removal.operation === "queue-delete") return "clear";
      const delivery = acp
        ? { requestId }
        : await this.#delivery(sessionId, deviceId, requestId, { receiptReader });
      if (delivery.operation === "send") return "delivered";
      const live = withdraw ? await this.controls.live(sessionId) : undefined;
      const queue = await this.controls.queue(sessionId);
      const matchesBatch = (entry: Record<string, unknown>) => {
        const batch = this.#batch(sessionId, entry);
        return batch && (batch.id === reportId || batch.mergedIds?.includes(reportId));
      };
      const matches = acp ? queue?.data?.filter(matchesBatch) : undefined;
      if (matches && matches.length > 1) return "unknown";
      const row = matches ? matches[0] : queue?.data?.find(matchesBatch);
      if (acp) {
        const current = readAcp();
        if (
          current.state !== acp.state ||
          current.itemId !== acp.itemId ||
          current.requestId !== acp.requestId ||
          current.attemptId !== acp.attemptId
        )
          return "unknown";
        if (!completeQueue(queue)) return "unknown";
        // A merge atomically moves the old queue row to the latest edit's request.
        if (
          current.state === "queued" &&
          row &&
          row.id === current.itemId &&
          typeof row.clientUserMessageId === "string" &&
          row.clientUserMessageId !== current.requestId
        ) {
          proofTarget = { sessionId, requestId: row.clientUserMessageId };
          const updated = this.controls.dataDir?.();
          const moved =
            updated &&
            withManagedLedgerReader(updated, (database) =>
              readAcpReportTransfer(
                database,
                proofTarget,
                deviceId,
                expected,
                false,
                this.#heldAttempts,
              ),
            );
          if (!moved || moved.state !== "queued" || moved.itemId !== current.itemId)
            return "unknown";
          acp = moved;
        }
      }
      if (!row) {
        if (acp?.state === "queued") return "unknown";
        if (queue?.data?.some((entry) => entry.clientUserMessageId === delivery.requestId))
          return "unknown";
        if (delivery.operation) return queue?.data && !queue.nextCursor ? "delivered" : "unknown";
        return "clear";
      }
      const batch = this.#batch(sessionId, row);
      if (
        !batch ||
        (acp &&
          (acp.state !== "queued" ||
            row.id !== acp.itemId ||
            row.clientUserMessageId !== acp.requestId ||
            row.requestId !== acp.attemptId)) ||
        !leadReportBatchMatches({ ...expected, independent: undefined }, batch) ||
        (row.status !== "pending" && row.status !== undefined)
      )
        return "unknown";
      if (!withdraw) return "withdrawable";
      if (typeof row.id !== "string" || !live || (mayWithdraw && !mayWithdraw())) return "unknown";
      const observed = acp;
      const heldAttempts = this.#heldAttempts;
      let applied = false;
      const reply = await this.controls.control(
        {
          operation: "queue-delete",
          sessionId,
          deviceId,
          requestId: removal.requestId,
          queuedSubmissionId: row.id,
          expectedRevision: live.revision,
          runtimeBootId: live.runtimeBootId,
          experimentalEnabled: true,
        },
        observed && {
          beforeDispatch: () => undefined,
          beforeQueueWithdrawal(database, item) {
            if (mayWithdraw && !mayWithdraw(database))
              throw new Error("control-outcome-unconfirmed");
            const current = readAcpReportTransfer(
              database,
              target,
              deviceId,
              expected,
              true,
              heldAttempts,
            );
            const source =
              proofTarget === target
                ? current
                : readAcpReportTransfer(
                    database,
                    proofTarget,
                    deviceId,
                    expected,
                    false,
                    heldAttempts,
                  );
            if (
              current.state !== "queued" ||
              current.itemId !== item.id ||
              source.state !== "queued" ||
              source.itemId !== item.id ||
              source.requestId !== item.originRequestId ||
              source.attemptId !== item.requestId ||
              item.id !== observed.itemId ||
              item.originRequestId !== observed.requestId ||
              item.requestId !== observed.attemptId ||
              messageText(item.input) !== expected.text
            )
              throw new Error("control-outcome-unconfirmed");
            applied = true;
          },
        },
      );
      if (
        acp &&
        (!applied ||
          reply.requestId !== removal.requestId ||
          reply.sessionId !== sessionId ||
          reply.runtimeBootId !== live.runtimeBootId ||
          reply.controlOutcome !== "accepted")
      )
        return "unknown";
      return reply.accepted === true ? "clear" : "unknown";
    } catch {
      return "unknown";
    }
  }

  async #send(
    sessionId: string,
    deviceId: string,
    text: string,
    canSend: LeadReportCanSend | undefined,
    reportId: string | undefined,
    options: LeadReportOptions | undefined,
    verifyAgy: boolean,
    appendAfter?: { requestId: string; reason: string },
  ): Promise<boolean> {
    const control = async (
      live: Record<string, unknown>,
      value: Record<string, unknown>,
      expectedQueuedText?: string,
      batch?: LeadReportBatch,
      localMerge?: LeadReportBatch,
    ) => {
      if (canSend && !canSend()) throw new LeadReportNotDispatched("report-authorization-changed");
      if (verifyAgy) this.#unclaimedRefusals.delete(String(value.requestId));
      const request = {
        sessionId,
        deviceId,
        runtimeBootId: live.runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...value,
      };
      if (!canSend) return this.controls.control(request);
      let refusal: { error: unknown } | undefined;
      let reachedWriteGuard = false;
      const dataDir = this.controls.dataDir?.();
      const result = await this.controls.control(request, {
        queueRouting: canSend.queueRouting,
        ...(expectedQueuedText !== undefined && { expectedQueuedText }),
        beforeDispatch() {
          try {
            if (canSend()) {
              if (verifyAgy && batch) {
                const target = { sessionId, requestId: String(value.requestId) };
                const current =
                  dataDir &&
                  withManagedLedgerReader(
                    dataDir,
                    (database) =>
                      workerReportAttemptProof(
                        database,
                        sessionId,
                        target.requestId,
                        reportEvidence(target, batch),
                      ),
                    "no-wait",
                  );
                if (current !== "matches") throw new Error("control-outcome-unconfirmed");
              }
              reachedWriteGuard = true;
              return;
            }
          } catch (error) {
            refusal = { error };
            throw error;
          }
          refusal = { error: new LeadReportNotDispatched("report-authorization-changed") };
          throw new Error(REMOTE_ERROR_CODES.accessChanged);
        },
      });
      if (verifyAgy && batch)
        this.#validateAgyReply(
          { sessionId, requestId: String(value.requestId) },
          deviceId,
          batch,
          String(value.operation),
          result,
          {
            runtimeBootId: live.runtimeBootId,
            workspaceId: live.workspaceId,
            createdAt: canSend.leadCreatedAt,
          },
          reachedWriteGuard,
          typeof value.queuedSubmissionId === "string" ? value.queuedSubmissionId : undefined,
          localMerge,
        );
      if (refusal && result?.accepted !== true && result?.controlOutcome === "not-dispatched")
        throw refusal.error;
      return result;
    };
    const baseId = options?.requestId ?? reportId;
    const batch = reportId
      ? { id: reportId, text, mergedIds: options?.reportIds?.slice(1) }
      : undefined;
    if (verifyAgy && (!baseId || !batch || !canSend))
      throw new Error("report-authorization-changed");
    const delivery = baseId
      ? verifyAgy && batch
        ? this.#agyDelivery(sessionId, deviceId, baseId, batch)
        : await this.#delivery(sessionId, deviceId, baseId, {
            withdrawWaiting: async (requestId) => {
              try {
                const live = await this.controls.live(sessionId);
                const result = await control(live, {
                  operation: "queue-delete",
                  ownerWaitOnly: true,
                  requestId: leadReportWithdrawalId(requestId),
                  queuedSubmissionId: requestId,
                });
                return result?.accepted === true;
              } catch {
                return false;
              }
            },
          })
      : undefined;
    if (delivery?.operation !== undefined) {
      if (options?.independent || delivery.operation === "queue-update") {
        // If the queue update's response was lost, our in-memory text could predate it.
        this.#waiting.delete(sessionId);
      }
      return delivery.operation === "queue-update";
    }
    // A rejected command ID cannot be reused for a different operation. Only append after
    // the receipt ledger has confirmed the refusal and advanced to the next attempt.
    if (appendAfter && delivery?.requestId === appendAfter.requestId)
      throw new LeadReportNotDispatched(appendAfter.reason);
    const live = await this.controls.live(sessionId).catch((error: unknown) => {
      throw new LeadReportNotDispatched(String(error), { cause: error });
    });
    // A Codex automatic continue in flight still has its live limit; a queue-add would clear it.
    if (live.executionMode === "codex-managed" && live.usageLimit != null)
      throw new LeadReportUsageLimit("usage-limit");
    const busy = sessionTurnInProgress(live.status);
    const independent = options?.independent || !!canSend?.queueRouting?.quitLaneId;
    // Reading an idle Codex queue can start a separate process and acquire the writer lease.
    // Its guarded send checks both queues on the authorized connection instead.
    const codexAdmission =
      !!canSend &&
      !busy &&
      !appendAfter &&
      (live.executionMode === "codex-managed" || live.executionMode === "codex-follower");
    const waiting =
      independent || appendAfter || codexAdmission ? undefined : this.#waiting.get(sessionId);
    const queue =
      (!busy && !appendAfter && !codexAdmission) || waiting
        ? await this.controls.queue(sessionId).catch(() => null)
        : null;
    const complete = completeQueue(queue);
    const operation =
      codexAdmission ||
      (!busy && complete && !queue.data.length && !queue.paused && !queue.requiresResume)
        ? "send"
        : "queue-add";
    const dataDir = this.controls.dataDir?.();
    const requestId = delivery?.requestId ?? randomUUID();
    const append = (reason: string) =>
      this.#send(sessionId, deviceId, text, canSend, reportId, options, verifyAgy, {
        requestId,
        reason,
      });
    if (waiting && complete) {
      const row = queue.data.at(-1);
      const members =
        verifyAgy && dataDir && batch
          ? readWorkerReportMessageIds(dataDir, sessionId, waiting.requestId, waiting.text)
          : undefined;
      if (
        typeof row?.id === "string" &&
        row.clientUserMessageId === waiting.requestId &&
        (row.status === undefined || row.status === "pending") &&
        messageText(row.input) === waiting.text &&
        (!verifyAgy ||
          (members?.length &&
            batch &&
            ![batch.id, ...(batch.mergedIds ?? [])].some((id) => members.includes(id))))
      ) {
        const joined = `${waiting.text}\n\n${text}`;
        const merged =
          members?.length && batch
            ? {
                id: members[0]!,
                text: joined,
                mergedIds: [...members.slice(1), batch.id, ...(batch.mergedIds ?? [])],
              }
            : undefined;
        if (dataDir && reportId)
          appendWorkerReportMessage(
            dataDir,
            sessionId,
            waiting.requestId,
            waiting.text,
            options?.reportIds ?? [reportId],
            joined,
          );
        if (
          verifyAgy &&
          dataDir &&
          batch &&
          !bindWorkerReportMessage(
            dataDir,
            sessionId,
            { type: "request", id: requestId },
            [batch.id, ...(batch.mergedIds ?? [])],
            batch.text,
          )
        )
          throw new Error("control-outcome-unconfirmed");
        const updated = await control(
          live,
          {
            operation: "queue-update",
            requestId,
            queuedSubmissionId: row.id,
            text: joined,
          },
          waiting.text,
          batch,
          merged,
        );
        if (updated?.accepted === true) {
          this.#waiting.set(sessionId, {
            requestId: verifyAgy ? requestId : waiting.requestId,
            text: joined,
          });
          return true;
        }
        if (
          updated?.controlOutcome === "not-dispatched" &&
          (updated.reason ?? updated.error) === REMOTE_ERROR_CODES.queueItemUnavailableDetail
        ) {
          this.#waiting.delete(sessionId);
          return append("report-queue-update-refused");
        }
        if (updated?.accepted !== false || updated.controlOutcome === "unknown")
          throw new Error(String(updated?.reason ?? updated?.error ?? "report-undelivered"));
        if (delivery) {
          if (updated.controlOutcome === "not-dispatched")
            throw new LeadReportNotDispatched("report-queue-update-refused");
          throw new Error("control-outcome-unconfirmed");
        }
        return append("report-queue-update-refused");
      }
    }
    if (dataDir && reportId) {
      const bound = bindWorkerReportMessage(
        dataDir,
        sessionId,
        { type: "request", id: requestId },
        options?.reportIds ?? [reportId],
        text,
      );
      if (verifyAgy && !bound) throw new Error("control-outcome-unconfirmed");
    }
    const started = performance.now();
    const result = await control(
      live,
      {
        operation,
        requestId,
        text,
      },
      undefined,
      batch,
    );
    if (result?.accepted !== true) {
      const reason = String(result?.reason ?? result?.error ?? "report-undelivered");
      if (result?.controlOutcome === "not-dispatched") {
        if (operation === "send" && reason === REMOTE_ERROR_CODES.sessionBusy)
          return append(reason);
        const codexOccupied =
          reason === REMOTE_ERROR_CODES.codexOwnerBusy ||
          reason === REMOTE_ERROR_CODES.codexWaitingForOwner;
        if (codexOccupied)
          recordLocalRuntimeTrace({
            kind: "request",
            method: LOCAL_RUNTIME_TRACE_REPORT_METHOD,
            operation,
            stage: "report-delivery",
            durationMs: performance.now() - started,
            outcome: "refused",
            reason,
            requestFingerprint: controlRequestFingerprint(requestId),
          });
        const occupied = codexOccupied || reason === REMOTE_ERROR_CODES.sessionOpenElsewhere;
        throw new LeadReportNotDispatched(
          occupied ? REMOTE_ERROR_CODES.sessionOpenElsewhere : reason,
        );
      }
      throw new Error(reason);
    }
    if (ownerWaitStatus(result)) throw new Error("control-outcome-unconfirmed");
    if (operation === "queue-add" && !independent)
      this.#waiting.set(sessionId, { requestId, text });
    else this.#waiting.delete(sessionId);
    return false;
  }
}
