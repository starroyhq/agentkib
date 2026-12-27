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

export type AntigravityPromptTerminal = { rpcId: string; outcome: string; at: number };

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
    observeManagedCommandCompletion(
      dataDir,
      claim.sessionId,
      { permitMissingRequestId: false },
      {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        workspaceId: String(evidence.workspaceId ?? ""),
        runtimeBootId: String(evidence.runtimeBootId ?? ""),
      },
      {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId: claim.requestId,
        sessionId: claim.sessionId,
        runtimeBootId: evidence.runtimeBootId,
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
        "SELECT request_id FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=? AND evidence=?",
      )
      .get(
        claim.requestId,
        claim.sessionId,
        claim.deviceId ?? "",
        claim.fingerprint,
        claim.evidence,
      );
    if (typeof owner?.request_id !== "string") return;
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
        `UPDATE managed_commands SET evidence=json_set(evidence,'$.agyPromptTerminal',json(?),'$.cliDatabaseIdentity',?)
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
