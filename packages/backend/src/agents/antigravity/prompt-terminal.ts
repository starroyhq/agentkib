import type { ScheduledQueueTerminalSource } from "../../sessions/control-claim-observation";
import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import {
  beginManagedLedgerWrite,
  observeManagedCommandCompletion,
  openManagedLedger,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { readSharedSlotLease, sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { traceAntigravityAdmission } from "./admission-trace";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";
import { notifyD4ReceiptObserver } from "../../d4/receipt-observer";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../../managed/submitted-intent-state";
import {
  bindAgyResultIdentity,
  isProvenAgySendCompletion,
} from "../../managed/submitted-intent-replay";

import {
  isOwnedAntigravityQuotaTerminal,
  type AntigravityQuotaAuthority,
} from "./quota-terminal-ownership";
import { recordAntigravityQuota } from "./usage-limit-state";
import {
  antigravityQuotaTerminal,
  canRetainAntigravityQuotaTerminal,
} from "./quota-terminal-state";
import type { AntigravityQuotaKind } from "./antigravity-turn-failure";

export type AntigravityPromptTerminal = {
  rpcId: string;
  outcome: string;
  at: number;
  quota?: { kind: AntigravityQuotaKind; attachmentGeneration: number };
};

function unverifiedTerminal({ rpcId, at }: AntigravityPromptTerminal): AntigravityPromptTerminal {
  return { rpcId, at, outcome: "failed" };
}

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

/**
 * A terminal observed after the managed owner has moved to another runtime is
 * late evidence only. Keep it on the immutable command row for diagnosis, but
 * do not let it upgrade an already preserved AGY command to completed. A
 * durable pre-death terminal witness would be required for that upgrade. We
 * deliberately keep the conservative F08 behaviour until such a witness is
 * available.
 */
function recordLateTerminalAudit(
  dataDir: string,
  claim: Claim,
  terminal: AntigravityPromptTerminal,
): void {
  const database = openManagedLedger(dataDir, false);
  if (!database) return;
  try {
    beginManagedLedgerWrite(database);
    const row = database
      .prepare(
        `SELECT phase,result,ledger_row_state,preservation_state,settlement_state,evidence
           FROM managed_commands
          WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?
            AND claim_version=1`,
      )
      .get(claim.requestId, claim.sessionId, claim.deviceId ?? "", claim.fingerprint) as
      | {
          phase: string;
          result: string | null;
          ledger_row_state: string;
          preservation_state: string;
          settlement_state: string;
          evidence: string;
        }
      | undefined;
    if (!row) {
      database.exec("ROLLBACK");
      return;
    }
    let prior: Record<string, unknown> = {};
    try {
      const value = row.result === null ? null : JSON.parse(row.result);
      if (value && typeof value === "object" && !Array.isArray(value))
        prior = value as Record<string, unknown>;
    } catch {
      // A malformed prior result remains fenced below.
    }
    const alreadyCompleted =
      prior.accepted === true &&
      prior.completed === true &&
      prior.completionObserved === true &&
      prior.controlOutcome === "accepted" &&
      row.settlement_state === "completed";
    const preservedResult = alreadyCompleted
      ? row.result
      : JSON.stringify({
          ...prior,
          requestId: typeof prior.requestId === "string" ? prior.requestId : claim.requestId,
          sessionId: typeof prior.sessionId === "string" ? prior.sessionId : claim.sessionId,
          accepted: false,
          completed: false,
          completionObserved: false,
          controlOutcome: "unknown",
          reason: "owner-death-late-terminal",
        });
    authorizeQueueEvidenceWrite("retain", claim.requestId, claim.requestId, [claim, terminal]);
    database
      .prepare(
        `UPDATE managed_commands
            SET evidence=json_set(
              evidence,
              '$.agyLateTerminal',json(?),
              '$.agyLateTerminalObserved',json('true'),
              '$.agyLateTerminalObservedAt',?
            ),
            result=?,
            phase=CASE WHEN ? THEN phase ELSE 'dispatched' END,
            ledger_row_state=CASE WHEN ? THEN ledger_row_state ELSE 'dispatched' END,
            preservation_state=CASE WHEN ? THEN preservation_state ELSE 'unknown-fenced' END,
            settlement_state=CASE WHEN ? THEN settlement_state ELSE 'withheld' END
          WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?
            AND claim_version=1 AND phase IN ('resolved','dispatched')`,
      )
      .run(
        JSON.stringify(terminal),
        Date.now(),
        preservedResult,
        alreadyCompleted ? 1 : 0,
        alreadyCompleted ? 1 : 0,
        alreadyCompleted ? 1 : 0,
        alreadyCompleted ? 1 : 0,
        claim.requestId,
        claim.sessionId,
        claim.deviceId ?? "",
        claim.fingerprint,
      );
    database.exec("COMMIT");
  } catch {
    if (database.isTransaction) database.exec("ROLLBACK");
  } finally {
    database.close();
  }
}

function ownerDeathIsProven(
  dataDir: string,
  binding: AntigravityRunnerRecord["binding"],
  runner: AntigravityRunnerRecord["runner"],
  claimRuntimeBootId: string | undefined,
  currentRuntimeBootId: string | undefined,
): boolean {
  if (
    typeof currentRuntimeBootId === "string" &&
    typeof claimRuntimeBootId === "string" &&
    currentRuntimeBootId !== claimRuntimeBootId
  )
    return true;
  if (!runner.connected) return true;
  if (
    typeof claimRuntimeBootId === "string" &&
    typeof currentRuntimeBootId === "string" &&
    claimRuntimeBootId !== currentRuntimeBootId
  )
    return true;
  const lease = runner.sharedLease;
  if (binding?.storageScope !== "shared-slot" || !lease) return false;
  try {
    const current = readSharedSlotLease(dataDir, lease.authBase, { allowUnsettledRoot: true });
    return (
      !current ||
      current.state !== "active" ||
      current.slotId !== lease.slotId ||
      current.leaseEpoch !== lease.leaseEpoch ||
      current.hostInstanceId !== lease.hostInstanceId ||
      current.bindingHostId !== lease.bindingHostId
    );
  } catch {
    return true;
  }
}

/** Record the original parent's terminal without changing its receipt or certifying descendants. */
/* write-port: antigravity-prompt-terminal */
export function recordAntigravityPromptTerminal(
  dataDir: string,
  claim: Claim,
  record: AntigravityRunnerRecord,
  terminal: AntigravityPromptTerminal,
  currentRuntimeBootId?: string,
  verifyQuotaSource?: () => boolean,
  queuedTerminal?: ScheduledQueueTerminalSource,
  quotaAuthority?: AntigravityQuotaAuthority,
): boolean | void {
  const { binding, runner, idleCliVersion, nativeId } = record;
  const runtimeBootId = claimRuntimeBootId(claim);
  if (ownerDeathIsProven(dataDir, binding, runner, runtimeBootId, currentRuntimeBootId)) {
    recordLateTerminalAudit(
      dataDir,
      claim,
      terminal.quota ? unverifiedTerminal(terminal) : terminal,
    );
    notifyD4ReceiptObserver({
      source: "prompt-terminal",
      requestId: claim.requestId,
      sessionId: claim.sessionId,
      nativeId,
      runtimeBootId: currentRuntimeBootId,
      outcome: terminal.outcome,
      status: "audit-only",
    });
    return;
  }
  const lease = runner.sharedLease;
  const originalDatabase = idleCliVersion.cliDatabaseIdentity;
  if (binding?.storageScope !== "shared-slot") {
    if (terminal.quota) terminal = unverifiedTerminal(terminal);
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
      terminal,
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
        `SELECT request_id,fingerprint,result,submitted_intent_snapshot,
          phase,ledger_row_state,preservation_state,settlement_state
          FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?
          AND claim_version=1 AND evidence=?`,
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
    let submittedIntentSnapshot: unknown;
    try {
      submittedIntentSnapshot = owner.submitted_intent_snapshot
        ? JSON.parse(String(owner.submitted_intent_snapshot))
        : null;
    } catch {
      submittedIntentSnapshot = null;
    }
    if (terminal.quota) {
      if (
        evidence.agyPromptTerminal !== undefined ||
        (evidence.operation !== "create" && evidence.operation !== "send") ||
        !canRetainAntigravityQuotaTerminal(
          owner,
          previousResult,
          evidence.operation === "create" ? "create" : queuedTerminal ? "queued" : "direct",
        )
      ) {
        terminal = unverifiedTerminal(terminal);
        return;
      }
      if (
        !antigravityQuotaTerminal.safeParse(terminal).success ||
        !verifyQuotaSource?.() ||
        !isOwnedAntigravityQuotaTerminal(
          database,
          claim,
          record,
          evidence,
          submittedIntentSnapshot,
          previousResult,
          currentRuntimeBootId,
          quotaAuthority,
          queuedTerminal,
        )
      )
        terminal = unverifiedTerminal(terminal);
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
    const terminalIdentity = {
      requestId: claim.requestId,
      sessionId: claim.sessionId,
      deviceId: claim.deviceId,
      fingerprint: typeof owner.fingerprint === "string" ? owner.fingerprint : claim.fingerprint,
      operation: typeof evidence.operation === "string" ? evidence.operation : undefined,
      workspaceId: typeof evidence.workspaceId === "string" ? evidence.workspaceId : undefined,
      runtimeBootId:
        typeof evidence.runtimeBootId === "string" ? evidence.runtimeBootId : undefined,
      nativeId: typeof evidence.nativeId === "string" ? evidence.nativeId : undefined,
      physicalLibraryIdentity:
        typeof evidence.cliDatabaseIdentity === "string" ? evidence.cliDatabaseIdentity : undefined,
    } satisfies Parameters<typeof isProvenAgySendCompletion>[4];
    const terminalResult =
      bindAgyResultIdentity(completionResultValue, evidence, terminalIdentity) ??
      completionResultValue;
    const provenStoredCompletion = isProvenAgySendCompletion(
      terminalResult,
      evidence,
      submittedIntentSnapshot,
      terminal,
      terminalIdentity,
    );
    const storedCompletionResult =
      terminalResult.completed === true && !provenStoredCompletion
        ? {
            ...terminalResult,
            accepted: false,
            completed: false,
            completionObserved: false,
            controlOutcome: "unknown",
            reason: "submitted-intent-unproven",
          }
        : terminalResult;
    const settleCompletion =
      storedCompletionResult.completed === true && evidence.operation === "send";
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
        JSON.stringify(storedCompletionResult),
        submittedPreservationState(storedCompletionResult),
        submittedSettlementState(storedCompletionResult),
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
    if (terminal.quota) {
      if (
        changed !== 1 ||
        !recordAntigravityQuota(
          database,
          record,
          originalDatabase,
          claim.requestId,
          terminal.rpcId,
          terminal.at,
          terminal.quota,
        )
      )
        return;
    }
    database.exec("COMMIT");
    if (changed === 1) outcome = "recorded";
    return !!terminal.quota && outcome === "recorded";
  } catch {
    // No committed evidence means the upgrade guard keeps the command fenced.
  } finally {
    if (database?.isTransaction) database.exec("ROLLBACK");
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
