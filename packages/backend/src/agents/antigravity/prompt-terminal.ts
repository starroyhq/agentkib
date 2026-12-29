import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import {
  beginManagedLedgerWrite,
  observeManagedCommandCompletion,
  openManagedLedger,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { traceAntigravityAdmission } from "./admission-trace";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";
import { notifyD4ReceiptObserver } from "../../d4/receipt-observer";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../../managed/submitted-intent-state";

export type AntigravityPromptTerminal = { rpcId: string; outcome: string; at: number };

const COMPLETED_TERMINAL_OUTCOMES = new Set(["completed", "max_tokens", "max_turn_requests"]);

function provesTerminalCompletion(
  claim: Claim,
  evidence: Record<string, unknown>,
  nativeId: string,
  runtimeBootId: string | undefined,
  terminal: AntigravityPromptTerminal,
) {
  return (
    COMPLETED_TERMINAL_OUTCOMES.has(terminal.outcome) &&
    terminal.rpcId.length > 0 &&
    claim.requestId.length > 0 &&
    claim.sessionId.length > 0 &&
    typeof evidence.workspaceId === "string" &&
    evidence.workspaceId.length > 0 &&
    evidence.runtimeBootId === runtimeBootId &&
    evidence.nativeId === nativeId
  );
}

function completionResult(
  claim: Claim,
  runtimeBootId: string | undefined,
  terminal: AntigravityPromptTerminal,
  proven: boolean,
  previous: Record<string, unknown> = {},
  cancelledWithPendingDerived = false,
) {
  const cancelled = terminal.outcome === "cancelled";
  const withheldCancellation = cancelled && cancelledWithPendingDerived;
  return {
    requestId: typeof previous.requestId === "string" ? previous.requestId : claim.requestId,
    sessionId: typeof previous.sessionId === "string" ? previous.sessionId : claim.sessionId,
    runtimeBootId:
      typeof previous.runtimeBootId === "string" ? previous.runtimeBootId : runtimeBootId,
    ...previous,
    accepted: true,
    completed: proven,
    completionObserved: proven,
    controlOutcome: proven
      ? "accepted"
      : cancelled && !withheldCancellation
        ? "cancelled"
        : "unknown",
    ...(!proven && (!cancelled || withheldCancellation)
      ? { reason: "control-outcome-unconfirmed" }
      : {}),
  };
}

type Claim = {
  requestId: string;
  sessionId: string;
  deviceId: string | null;
  fingerprint: string;
  evidence: string;
};

function claimRuntimeBootId(claim: Claim): string | undefined {
  try {
    const evidence = JSON.parse(claim.evidence) as Record<string, unknown>;
    return typeof evidence.runtimeBootId === "string" ? evidence.runtimeBootId : undefined;
  } catch {
    return undefined;
  }
}

/** Record the original parent's terminal without changing its receipt or certifying descendants. */
export function recordAntigravityPromptTerminal(
  dataDir: string,
  claim: Claim,
  { binding, runner, idleCliVersion, nativeId }: AntigravityRunnerRecord,
  terminal: AntigravityPromptTerminal,
): void {
  const runtimeBootId = claimRuntimeBootId(claim);
  const lease = runner.sharedLease;
  const originalDatabase = idleCliVersion.cliDatabaseIdentity;
  if (binding?.storageScope !== "shared-slot") {
    let evidence: Record<string, unknown>;
    try {
      evidence = JSON.parse(claim.evidence) as Record<string, unknown>;
    } catch {
      notifyD4ReceiptObserver({
        source: "prompt-terminal",
        requestId: claim.requestId,
        sessionId: claim.sessionId,
        nativeId,
        runtimeBootId,
        outcome: terminal.outcome,
        status: "unverified",
      });
      return;
    }
    const terminalProvesCompletion = provesTerminalCompletion(
      claim,
      evidence,
      nativeId,
      runtimeBootId,
      terminal,
    );
    observeManagedCommandCompletion(
      dataDir,
      claim.sessionId,
      { permitMissingRequestId: false },
      {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        workspaceId: String(evidence.workspaceId ?? ""),
        runtimeBootId: String(evidence.runtimeBootId ?? ""),
        nativeId: String(evidence.nativeId ?? nativeId),
      },
      {
        ...completionResult(
          claim,
          evidence.runtimeBootId as string | undefined,
          terminal,
          terminalProvesCompletion,
        ),
      },
    );
    notifyD4ReceiptObserver({
      source: "prompt-terminal",
      requestId: claim.requestId,
      sessionId: claim.sessionId,
      nativeId,
      runtimeBootId,
      outcome: terminal.outcome,
    });
    return;
  }
  if (!lease || !originalDatabase) {
    notifyD4ReceiptObserver({
      source: "prompt-terminal",
      requestId: claim.requestId,
      sessionId: claim.sessionId,
      nativeId,
      runtimeBootId,
      outcome: terminal.outcome,
      status: "unverified",
    });
    return;
  }
  const started = performance.now();
  let outcome: "recorded" | "unverified" = "unverified";
  let database: ReturnType<typeof openManagedLedger> = null;
  try {
    database = openManagedLedger(dataDir, false, 0);
    if (!database) return;
    beginManagedLedgerWrite(database);
    const current = readManagedBindingFrom(database, binding);
    if (
      current.status !== "active" ||
      !sameManagedBinding(current.binding, binding) ||
      !sharedSlotLeaseMatches(database, lease)
    )
      return;
    // The create receipt lives under its original control scope, independent
    // of the session ID it allocated. Bind both identities before recording.
    const owner = database
      .prepare(
        "SELECT request_id,result FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=? AND evidence=?",
      )
      .get(
        claim.requestId,
        claim.sessionId,
        claim.deviceId ?? "",
        claim.fingerprint,
        claim.evidence,
      );
    if (typeof owner?.request_id !== "string") return;
    let previousResult: Record<string, unknown> = {};
    try {
      const parsed = owner.result === null ? null : JSON.parse(String(owner.result));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        previousResult = parsed as Record<string, unknown>;
    } catch {
      // The failed terminal will remain fenced below.
    }
    let evidence: Record<string, unknown>;
    try {
      evidence = JSON.parse(claim.evidence) as Record<string, unknown>;
    } catch {
      return;
    }
    const completionProven = provesTerminalCompletion(
      claim,
      evidence,
      nativeId,
      runtimeBootId,
      terminal,
    );
    const cancelledWithPendingDerived =
      terminal.outcome === "cancelled" &&
      database
        .prepare(
          `SELECT 1 FROM managed_commands
             WHERE session_id=? AND request_id<>?
               AND (
                 json_extract(evidence,'$.queueProofV1.previousRequestId')=?
                 OR json_extract(evidence,'$.queueProofV1.originRequestId')=?
                 OR (json_extract(result,'$.accepted')=1 AND json_extract(result,'$.completed') IS NOT 1)
               )
               AND (phase<>'resolved' OR COALESCE(settlement_state,'pending') IN ('pending','withheld'))
             LIMIT 1`,
        )
        .get(claim.sessionId, claim.requestId, claim.requestId, claim.requestId) !== undefined;
    const completionResultValue = completionResult(
      claim,
      evidence.runtimeBootId as string | undefined,
      terminal,
      completionProven,
      previousResult,
      cancelledWithPendingDerived,
    );
    const settleCompletion = completionProven && evidence.operation === "send";
    authorizeQueueEvidenceWrite("retain", claim.requestId, owner.request_id, [
      current.binding.sessionId,
      claim,
      binding.createdAt,
      lease.leaseEpoch,
      lease.hostInstanceId,
      terminal,
      originalDatabase,
    ]);
    const changed = database
      .prepare(
        settleCompletion
          ? `UPDATE managed_commands SET evidence=json_set(evidence,'$.agyPromptTerminal',json(?),'$.cliDatabaseIdentity',?),
         result=?,ledger_row_state='resolved',preservation_state=?,settlement_state=?
       WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?
         AND claim_version=1 AND phase='resolved' AND evidence=?
         AND json_extract(evidence,'$.workspaceId')=?
         AND json_extract(evidence,'$.nativeId')=?
         AND json_extract(evidence,'$.agyLease.slotId')=?
         AND json_extract(evidence,'$.agyLease.bindingCreatedAt')=?
         AND json_extract(evidence,'$.agyLease.leaseEpoch')=?
         AND json_extract(evidence,'$.agyLease.hostInstanceId')=?
         AND json_extract(result,'$.accepted')=1
         AND json_extract(result,'$.requestId')=request_id
         AND json_extract(result,'$.sessionId')=?
         AND json_extract(result,'$.runtimeBootId')=json_extract(evidence,'$.runtimeBootId')`
          : `UPDATE managed_commands SET evidence=json_set(evidence,'$.agyPromptTerminal',json(?),'$.cliDatabaseIdentity',?)
             ,result=?,ledger_row_state='resolved',preservation_state=?,settlement_state=?
       WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?
         AND claim_version=1 AND phase='resolved' AND evidence=?
         AND json_extract(evidence,'$.workspaceId')=?
         AND json_extract(evidence,'$.nativeId')=?
         AND json_extract(evidence,'$.agyLease.slotId')=?
         AND json_extract(evidence,'$.agyLease.bindingCreatedAt')=?
         AND json_extract(evidence,'$.agyLease.leaseEpoch')=?
         AND json_extract(evidence,'$.agyLease.hostInstanceId')=?
         AND json_extract(result,'$.accepted')=1
         AND json_extract(result,'$.requestId')=request_id
         AND json_extract(result,'$.sessionId')=?
         AND json_extract(result,'$.runtimeBootId')=json_extract(evidence,'$.runtimeBootId')`,
      )
      .run(
        JSON.stringify(terminal),
        originalDatabase,
        JSON.stringify(completionResultValue),
        submittedPreservationState(completionResultValue),
        submittedSettlementState(completionResultValue),
        claim.requestId,
        claim.sessionId,
        claim.deviceId ?? "",
        claim.fingerprint,
        claim.evidence,
        binding.workspaceId,
        binding.nativeId,
        lease.slotId,
        binding.createdAt,
        lease.leaseEpoch,
        lease.hostInstanceId,
        binding.sessionId,
      ).changes;
    database.exec("COMMIT");
    if (changed === 1) outcome = "recorded";
  } catch {
    // No committed evidence means the upgrade guard keeps the command fenced.
  } finally {
    database?.close();
    traceAntigravityAdmission({ stage: "prompt-terminal", result: outcome }, started);
    notifyD4ReceiptObserver({
      source: "prompt-terminal",
      requestId: claim.requestId,
      sessionId: claim.sessionId,
      nativeId,
      runtimeBootId,
      outcome: terminal.outcome,
      status: outcome,
    });
  }
}
