import { hasVerifiedAgyReportMembers, queueWorkLifecycle } from "./sessions/agy-legacy-queue-hold";
import { authorizeQueueEvidenceWrite } from "./sessions/queue-evidence-commit";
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
import {
  agyQueuedReportIsFrozen,
  agyReportHasWithdrawal,
  hasAgyQueuedReport,
} from "./orchestration/agy-report-custody";
import { serialQueueKey } from "./sessions/serial-queue-requests";
import { serialPersonalQueueIsVerified } from "./sessions/personal-queue-attempt-facts";
import { readQueuePrivateEvidence } from "./sessions/queue-private-evidence";
import { messageText } from "./session-events";
import {
  leadReportAttemptId,
  isRecordedLeadBriefing,
  leadReportWithdrawalId,
} from "./orchestration/lead-report-identities";
import type { LeadReportCanSend, LeadReportOptions, QueuedReportRouting } from "./report-delivery";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { readControlReceipt } from "./control-receipt";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "./managed-ledger";
import {
  agyReportControlFingerprint,
  hasHeldReportAttempt,
  matchesHistoricalAgyReportCommand,
  reportAttemptScopeMatches,
} from "./orchestration/report-sources";
import { observeAttempt, permits } from "./sessions/evidence-adjudication";
import { transitionAuthority } from "./sessions/transition-authority";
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
  canQueueReport?(database: DatabaseSync): boolean;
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

/** The current offer stopped before calling the control adapter. */
export class LeadReportUnclaimed extends LeadReportNotDispatched {}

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

type AcpReportAttempt = TransferFact & { operation?: "send" | "queue-add" };

type LiveAgyReport = Readonly<{
  operation: string;
  runtimeBootId: unknown;
  workspaceId: unknown;
  expectedRevision: unknown;
  createdAt?: string;
  fingerprint: string;
}>;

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
  live?: LiveAgyReport & { reply: Record<string, unknown> },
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
    (operation !== "send" && operation !== "queue-add") ||
    (live &&
      (operation !== live.operation ||
        row.fingerprint !== live.fingerprint ||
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
  const proof = workerReportAttemptProof(database, sessionId, requestId, report);
  if (
    !live &&
    !matchesHistoricalAgyReportCommand(
      evidence!,
      result,
      { ...target, deviceId, fingerprint: row.fingerprint },
      batch.text,
    )
  )
    return { state: "unknown" };
  const settled = transitionAuthority({
    kind: "attempt",
    observations,
    action: "settle",
    facts: {
      ...permits,
      H: proof === "matches" ? "P" : proof === "conflict" ? "X" : "M",
    },
  }).verdict!;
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

/** Positive queue acceptance is useful only while the matching item actually has custody. */
function hasAgyReportCustody(
  database: DatabaseSync,
  target: LeadReportTarget,
  batch: LeadReportBatch,
  fact: AcpReportAttempt,
  origin: ReturnType<typeof readQueueFact>,
): boolean {
  const workspaceId = origin?.workspaceId;
  if (
    typeof workspaceId !== "string" ||
    origin?.queueProofV1 === undefined ||
    origin.queueTailV1 === undefined ||
    !fact.itemId ||
    fact.requestId !== target.requestId ||
    !fact.attemptId
  )
    return false;
  const key = serialQueueKey(target.sessionId, {
    agent: "antigravity",
    workspaceId,
    nativeId: target.sessionId,
  });
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='claude_host_states'").get())
    return false;
  const stored = database
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(key);
  const state = readQueueFact(typeof stored?.record === "string" ? stored.record : null);
  if (state?.version !== 1 || !Array.isArray(state.work)) return false;
  const work = state.work.map(queueFact).filter((item) => item !== undefined);
  if (work.length !== state.work.length) return false;
  const owners = work.filter((item) => item.id === fact.itemId);
  const item = owners[0];
  const scope = {
    key,
    sessionId: target.sessionId,
    nativeId: target.sessionId,
    workspaceId,
    executionMode: "antigravity-acp-managed",
  };
  return (
    owners.length === 1 &&
    item?.kind === "queue" &&
    item.status === "pending" &&
    item.requestId === fact.attemptId &&
    item.originRequestId === target.requestId &&
    item.input === batch.text &&
    transitionAuthority({
      kind: "queue-lifecycle",
      action: "advance",
      lifecycle: queueWorkLifecycle(database, work, item, scope),
    }).effect === "allow" &&
    hasVerifiedAgyReportMembers(
      database,
      target.sessionId,
      target.requestId,
      batch.text,
      item.workerReportIds,
    ) &&
    !agyQueuedReportIsFrozen(database, target.sessionId, fact.itemId, target.requestId) &&
    readQueuePrivateEvidence(database, item, scope).status === "verified" &&
    serialPersonalQueueIsVerified(database, work, item, scope)
  );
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
    authorizeQueueEvidenceWrite("retain", target.requestId, row.request_id, [
      target,
      row,
      "unknown",
    ]);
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
  held?: ReadonlySet<string>,
): TransferFact {
  if (hasHeldReportAttempt(database, target, batch)) return { state: "unknown" };
  const get = database.prepare(
    "SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence FROM managed_commands WHERE request_id=?",
  );
  if (agyReportHasWithdrawal(database, target.sessionId, target.requestId))
    return { state: "unknown" };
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
    );
    if (
      agyReportHasWithdrawal(
        database,
        target.sessionId,
        requestId,
        attemptFact !== "unwritten" ? attemptFact.itemId : undefined,
      )
    )
      return { state: "unknown" };
    if (attemptFact !== "unwritten") return attemptFact;
  }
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
    transferredReport?: LeadReportCanSend["transferredReport"],
  ): { requestId: string; operation?: AcpReportAttempt["operation"] } {
    const dataDir = this.controls.dataDir?.();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const attempt = withManagedLedgerReader(dataDir, (database) =>
      this.#readAgyDelivery(
        database,
        sessionId,
        deviceId,
        baseId,
        batch,
        undefined,
        transferredReport,
      ),
    );
    if (!attempt) {
      if (transferredReport?.retryUnclaimed)
        throw new LeadReportUnclaimed("control-outcome-unconfirmed");
      throw new Error("control-outcome-unconfirmed");
    }
    return attempt;
  }

  #readAgyDelivery(
    database: DatabaseSync,
    sessionId: string,
    deviceId: string,
    baseId: string,
    batch: LeadReportBatch,
    fresh?: string,
    transferredReport?: LeadReportCanSend["transferredReport"],
  ): { requestId: string; operation?: AcpReportAttempt["operation"] } | undefined {
    if (
      transferredReport &&
      !transferredReport.owns(database, { sessionId, requestId: baseId }, deviceId, batch)
    )
      return;
    if (
      hasHeldReportAttempt(database, { sessionId, requestId: baseId }, batch) ||
      agyReportHasWithdrawal(database, sessionId, baseId)
    )
      return;
    const get = database.prepare("SELECT * FROM managed_commands WHERE request_id=?");
    for (let ordinal = 0; ; ordinal++) {
      const requestId = leadReportAttemptId(baseId, ordinal);
      if (
        this.#heldAttempts.has(requestId) ||
        agyReportHasWithdrawal(database, sessionId, requestId)
      )
        return;
      if (requestId === fresh && ordinal > 0) return { requestId };
      const row = get.get(requestId) as QueueEvidenceRow | undefined;
      if (row) {
        const verdict = adjudicateAcpReportAttempt(
          database,
          { sessionId, requestId },
          deviceId,
          batch,
          row,
        );
        if (verdict === "unwritten") continue;
        if (
          verdict.state === "delivered" ||
          (verdict.state === "queued" &&
            hasAgyReportCustody(
              database,
              { sessionId, requestId },
              batch,
              verdict,
              readQueueFact(row.evidence),
            ))
        )
          return { requestId, operation: verdict.operation };
        return;
      }
      const proof = workerReportAttemptProof(
        database,
        sessionId,
        requestId,
        reportEvidence({ sessionId, requestId }, batch),
      );
      if (ordinal === 0 && transferredReport?.retryUnclaimed && proof === "matches")
        return { requestId };
      if (proof === "missing") return { requestId };
      const refusal = this.#unclaimedRefusals.get(requestId);
      return proof === "matches" &&
        refusal?.sessionId === sessionId &&
        refusal.deviceId === deviceId &&
        leadReportBatchMatches(batch, refusal.batch)
        ? { requestId }
        : undefined;
    }
  }

  #validateAgyReply(
    baseId: string,
    target: LeadReportTarget,
    deviceId: string,
    batch: LeadReportBatch,
    reply: Record<string, unknown>,
    scope: LiveAgyReport,
    reachedWriteGuard: boolean,
    onSettlement?: (verify: (database: DatabaseSync) => void) => void,
    transferredReport?: LeadReportCanSend["transferredReport"],
  ) {
    const dataDir = this.controls.dataDir?.();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const { requestId, sessionId } = target;
    this.#unclaimedRefusals.delete(requestId);
    let attempt: QueueEvidenceRow | undefined;
    const read = (database: DatabaseSync, allowUnclaimed = false) => {
      const row = database
        .prepare("SELECT * FROM managed_commands WHERE request_id=?")
        .get(requestId) as QueueEvidenceRow | undefined;
      const held = hasHeldReportAttempt(database, target, batch);
      const transferStillOwned =
        transferredReport?.owns(database, target, deviceId, batch) !== false;
      const retainsPredecessors =
        baseId === requestId ||
        this.#readAgyDelivery(
          database,
          sessionId,
          deviceId,
          baseId,
          batch,
          requestId,
          transferredReport,
        )?.requestId === requestId;
      if (row) {
        if (
          row.session_id === sessionId &&
          row.device_id === deviceId &&
          readQueueFact(row.evidence)?.operation === scope.operation
        )
          attempt = row;
        const fact = adjudicateAcpReportAttempt(database, target, deviceId, batch, row, {
          ...scope,
          reply,
        });
        // A resolved no-write observation conveys no permission to offer again.
        // Keep it when the independent custody check is temporarily unavailable.
        if (fact === "unwritten") return fact;
        if (held || !transferStillOwned || !retainsPredecessors)
          return { state: "unknown" } as const;
        if (
          fact.state === "queued" &&
          !hasAgyReportCustody(database, target, batch, fact, readQueueFact(row.evidence))
        )
          return { state: "unknown" } as const;
        return fact;
      }
      return !held &&
        transferStillOwned &&
        retainsPredecessors &&
        allowUnclaimed &&
        !reachedWriteGuard &&
        typeof scope.runtimeBootId === "string" &&
        reply.requestId === requestId &&
        reply.sessionId === sessionId &&
        reply.runtimeBootId === scope.runtimeBootId &&
        reportAttemptScopeMatches(undefined, reply, scope) &&
        transitionAuthority({
          kind: "attempt",
          observations: [
            observeAttempt(reply, undefined, {
              operation: scope.operation,
              requestId,
              sessionId,
              runtimeBootId: scope.runtimeBootId,
            }),
          ],
          facts: permits,
          action: "recover",
        }).verdict === "replace" &&
        workerReportAttemptProof(database, sessionId, requestId, reportEvidence(target, batch)) ===
          "matches"
        ? "unwritten"
        : undefined;
    };
    const accepted = (fact: ReturnType<typeof read> | null) =>
      fact && fact !== "unwritten" && (fact.state === "delivered" || fact.state === "queued");
    const fact = withManagedLedgerReader(dataDir, (database) => read(database, true));
    if (fact === "unwritten") {
      if (!attempt) {
        this.#unclaimedRefusals.set(requestId, { sessionId, deviceId, batch });
        if (this.#unclaimedRefusals.size > 128)
          this.#unclaimedRefusals.delete(this.#unclaimedRefusals.keys().next().value!);
      }
      return;
    }
    if (fact && accepted(fact)) {
      onSettlement?.((database) => {
        const current = read(database);
        if (!current || current === "unwritten" || !accepted(current))
          throw new LeadReportOutcomeUnconfirmed();
      });
      return;
    }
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

  #matchesBatch(sessionId: string, expected: LeadReportBatch, row: Record<string, unknown>) {
    const batch = this.#batch(sessionId, row);
    return batch && leadReportBatchMatches({ ...expected, independent: undefined }, batch);
  }

  async transferQueued(
    sessionId: string,
    antigravity = false,
  ): Promise<readonly LeadReportBatch[]> {
    const queue = await this.controls.queue(sessionId);
    if (!queue?.data || queue.nextCursor) throw new Error("report-queue-unavailable");
    if (!antigravity) return queue.data.flatMap((row) => this.#batch(sessionId, row) ?? []);
    if (!completeQueue(queue)) throw new Error("report-queue-unavailable");
    const dataDir = this.controls.dataDir?.();
    if (!dataDir) throw new Error("report-receipt-unavailable");
    const rows = withManagedLedgerReader(dataDir, (database) =>
      queue.data
        .filter(({ archived }) => archived !== true)
        .map((row) => {
          const requestId =
            typeof row.clientUserMessageId === "string" ? row.clientUserMessageId : undefined;
          if (typeof row.id !== "string") throw new Error("control-outcome-unconfirmed");
          return { row, report: hasAgyQueuedReport(database, sessionId, row.id, requestId) };
        }),
    );
    if (!rows) throw new Error("report-receipt-unavailable");
    return rows.flatMap(({ row, report }) => {
      const batch = this.#batch(sessionId, row);
      if (!batch && report) throw new Error("control-outcome-unconfirmed");
      return batch ?? [];
    });
  }

  async checkTransferredReport(
    target: LeadReportTarget,
    reportId: string,
    deviceId: string,
    withdraw: boolean,
    expected: LeadReportBatch,
    verifyAcp = false,
    mayWithdraw?: (database?: DatabaseSync) => boolean,
    onVerification?: (verify: (database: DatabaseSync) => boolean) => void,
  ): Promise<LeadReportTransferState> {
    const { sessionId, requestId } = target;
    if (verifyAcp) {
      if (withdraw) return "unknown";
      const dataDir = this.controls.dataDir?.();
      if (!dataDir) return "unknown";
      const inspect = (database: DatabaseSync) =>
        readAcpReportTransfer(database, target, deviceId, expected, this.#heldAttempts);
      try {
        const observed = withManagedLedgerReader(dataDir, inspect);
        if (!observed || observed.state === "unknown") return "unknown";
        if (observed.state === "queued") {
          const queue = await this.controls.queue(sessionId);
          if (!completeQueue(queue)) return "unknown";
          const rows = queue.data.filter(
            ({ id, clientUserMessageId }) =>
              id === observed.itemId || clientUserMessageId === observed.requestId,
          );
          const row = rows[0];
          if (
            rows.length !== 1 ||
            !row ||
            row.id !== observed.itemId ||
            row.clientUserMessageId !== observed.requestId ||
            row.requestId !== observed.attemptId ||
            messageText(row.input) !== expected.text ||
            (row.status !== "pending" && row.status !== undefined) ||
            !this.#matchesBatch(sessionId, expected, row) ||
            !isDeepStrictEqual(withManagedLedgerReader(dataDir, inspect), observed)
          )
            return "unknown";
          // Positive custody can block transfer. It never grants permission to withdraw.
          return "withdrawable";
        }
        onVerification?.((database) => isDeepStrictEqual(inspect(database), observed));
        return observed.state;
      } catch {
        return "unknown";
      }
    }

    try {
      const receiptReader = this.controls.transferReceipt ?? this.controls.receipt;
      const removal = await this.#delivery(sessionId, deviceId, leadReportWithdrawalId(requestId), {
        receiptReader,
        deleting: true,
      });
      if (removal.operation === "queue-delete") return "clear";
      const delivery = await this.#delivery(sessionId, deviceId, requestId, { receiptReader });
      if (delivery.operation === "send") return "delivered";
      const live = withdraw ? await this.controls.live(sessionId) : undefined;
      const queue = await this.controls.queue(sessionId);
      const row = queue?.data?.find((entry) => {
        const batch = this.#batch(sessionId, entry);
        return batch && (batch.id === reportId || batch.mergedIds?.includes(reportId));
      });
      if (!row) {
        if (queue?.data?.some((entry) => entry.clientUserMessageId === delivery.requestId))
          return "unknown";
        if (delivery.operation) return queue?.data && !queue.nextCursor ? "delivered" : "unknown";
        return "clear";
      }
      if (
        !this.#matchesBatch(sessionId, expected, row) ||
        (row.status !== "pending" && row.status !== undefined)
      )
        return "unknown";
      if (!withdraw) return "withdrawable";
      if (typeof row.id !== "string" || !live || (mayWithdraw && !mayWithdraw())) return "unknown";
      const assertWithdrawal = (database?: DatabaseSync) => {
        if (mayWithdraw?.(database) === false) throw new Error("control-outcome-unconfirmed");
      };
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
        mayWithdraw && {
          beforeDispatch: assertWithdrawal,
          beforeQueueWithdrawal: assertWithdrawal,
        },
      );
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
    const reportLaneIds = canSend?.queueRouting?.sourceLaneIds?.length
      ? [...new Set(canSend.queueRouting.sourceLaneIds)]
      : undefined;
    const ledgerDataDir = this.controls.dataDir?.();
    let independentBriefing = false;
    if (verifyAgy && options?.independent && ledgerDataDir && canSend && reportId) {
      try {
        independentBriefing =
          withManagedLedgerReader(ledgerDataDir, (database) =>
            isRecordedLeadBriefing(
              database,
              sessionId,
              reportId,
              text,
              options.requestId,
              canSend.leadCreatedAt,
            ),
          ) === true;
      } catch {
        independentBriefing = false;
      }
    }
    const independentDelivery =
      independentBriefing || (!verifyAgy && options?.independent === true);
    const expectedReportLanes =
      verifyAgy && independentBriefing
        ? undefined
        : verifyAgy || canSend?.queueRouting?.sourceLaneIds
          ? (reportLaneIds ?? null)
          : undefined;
    const preControlFailure = (reason: string, cause?: unknown) =>
      appendAfter
        ? new LeadReportNotDispatched(reason, { cause })
        : new LeadReportUnclaimed(reason, { cause });
    const control = async (
      live: Record<string, unknown>,
      value: Record<string, unknown>,
      expectedQueuedText?: string,
      batch?: LeadReportBatch,
    ) => {
      if (!verifyAgy && canSend && !canSend())
        throw preControlFailure("report-authorization-changed");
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
      const dataDir = this.controls.dataDir?.();
      if (verifyAgy && !dataDir) throw new Error("report-receipt-unavailable");
      const scope =
        verifyAgy && batch && dataDir && !independentBriefing
          ? {
              operation: String(value.operation),
              runtimeBootId: live.runtimeBootId,
              workspaceId: live.workspaceId,
              expectedRevision: live.revision,
              createdAt:
                canSend.leadCreatedAt ??
                withManagedLedgerReader(dataDir, (database) =>
                  reportLeadGeneration(database, sessionId),
                ) ??
                undefined,
              fingerprint: agyReportControlFingerprint(request, live.workspaceId),
            }
          : undefined;
      const target = { sessionId, requestId: String(value.requestId) };
      const expectedRouting = canSend.queueRouting
        ? structuredClone(canSend.queueRouting)
        : undefined;
      const transferredReport = canSend.transferredReport;
      const matchesIntent = (database: DatabaseSync) =>
        !scope ||
        !batch ||
        (!hasHeldReportAttempt(database, target, batch) &&
          workerReportAttemptProof(
            database,
            sessionId,
            target.requestId,
            reportEvidence(target, batch),
          ) === "matches" &&
          transferredReport?.owns(database, target, deviceId, batch) !== false &&
          (baseId === target.requestId
            ? !agyReportHasWithdrawal(database, sessionId, target.requestId)
            : this.#readAgyDelivery(
                database,
                sessionId,
                deviceId,
                baseId!,
                batch,
                target.requestId,
                transferredReport,
              )?.requestId === target.requestId));
      let refusal: { error: unknown } | undefined;
      let reachedWriteGuard = false;
      const result = await this.controls.control(request, {
        queueRouting: expectedRouting,
        ...(expectedQueuedText !== undefined && { expectedQueuedText }),
        ...(scope && {
          canQueueReport: (database: DatabaseSync) =>
            canSend.canCommit?.(database) !== false && matchesIntent(database),
        }),
        beforeDispatch() {
          try {
            if (canSend()) {
              if (
                scope &&
                dataDir &&
                withManagedLedgerReader(dataDir, matchesIntent, "no-wait") !== true
              )
                throw new Error("control-outcome-unconfirmed");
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
      if (scope && batch && baseId)
        this.#validateAgyReply(
          baseId,
          target,
          deviceId,
          batch,
          result,
          scope,
          reachedWriteGuard,
          canSend.onSettlement,
          transferredReport,
        );
      if (refusal && result?.accepted !== true && result?.controlOutcome === "not-dispatched")
        throw refusal.error;
      return result;
    };
    const baseId = options?.requestId ?? reportId;
    const batch = reportId
      ? {
          id: reportId,
          text,
          mergedIds: options?.reportIds?.slice(1),
          ...(independentDelivery && { independent: true as const }),
        }
      : undefined;
    if (verifyAgy && (!baseId || !batch || !canSend))
      throw new Error("report-authorization-changed");
    const delivery = baseId
      ? verifyAgy && batch
        ? this.#agyDelivery(sessionId, deviceId, baseId, batch, canSend?.transferredReport)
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
      if (verifyAgy && batch && baseId) {
        canSend?.onSettlement?.((database) => {
          const current = this.#readAgyDelivery(
            database,
            sessionId,
            deviceId,
            baseId,
            batch,
            undefined,
            canSend.transferredReport,
          );
          if (
            !current ||
            current.operation !== delivery.operation ||
            current.requestId !== delivery.requestId
          )
            throw new LeadReportOutcomeUnconfirmed();
        });
      }
      if (
        !verifyAgy &&
        (independentDelivery || options?.standalone || delivery.operation === "queue-update")
      ) {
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
      throw preControlFailure(String(error), error);
    });
    // A Codex automatic continue in flight still has its live limit; a queue-add would clear it.
    if (live.executionMode === "codex-managed" && live.usageLimit != null)
      throw new LeadReportUsageLimit("usage-limit");
    const busy = sessionTurnInProgress(live.status);
    const independent =
      independentDelivery || options?.standalone || !!canSend?.queueRouting?.quitLaneId;
    // Reading an idle Codex queue can start a separate process and acquire the writer lease.
    // Its guarded send checks both queues on the authorized connection instead.
    const codexAdmission =
      !!canSend &&
      !busy &&
      !appendAfter &&
      (live.executionMode === "codex-managed" || live.executionMode === "codex-follower");
    const waiting =
      verifyAgy || independent || appendAfter || codexAdmission
        ? undefined
        : this.#waiting.get(sessionId);
    const queue =
      (!busy && !appendAfter && !codexAdmission) || waiting
        ? await this.controls.queue(sessionId).catch(() => null)
        : null;
    const complete = completeQueue(queue);
    const operation =
      !appendAfter &&
      (codexAdmission ||
        (!busy &&
          complete &&
          !queue.data.some(({ archived }) => archived !== true) &&
          !queue.paused &&
          !queue.requiresResume))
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
      if (
        typeof row?.id === "string" &&
        row.clientUserMessageId === waiting.requestId &&
        (row.status === undefined || row.status === "pending") &&
        messageText(row.input) === waiting.text
      ) {
        const joined = `${waiting.text}\n\n${text}`;
        if (dataDir && reportId)
          appendWorkerReportMessage(
            dataDir,
            sessionId,
            waiting.requestId,
            waiting.text,
            options?.reportIds ?? [reportId],
            joined,
            expectedReportLanes,
          );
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
        );
        if (updated?.accepted === true) {
          this.#waiting.set(sessionId, {
            requestId: waiting.requestId,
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
    if (verifyAgy && canSend && !canSend()) throw preControlFailure("report-authorization-changed");
    if (dataDir && reportId && !independentDelivery) {
      const bound = bindWorkerReportMessage(
        dataDir,
        sessionId,
        { type: "request", id: requestId },
        options?.reportIds ?? [reportId],
        text,
        expectedReportLanes,
      );
      if (verifyAgy && !bound) throw preControlFailure("control-outcome-unconfirmed");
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
    if (!verifyAgy) {
      if (operation === "queue-add" && !independent)
        this.#waiting.set(sessionId, { requestId, text });
      else this.#waiting.delete(sessionId);
    }
    return false;
  }
}
