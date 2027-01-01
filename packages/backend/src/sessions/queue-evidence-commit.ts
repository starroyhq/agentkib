import type { DatabaseSync } from "node:sqlite";
import type { EffectSourceCheck } from "../managed/effect-permission";
import { stageEffectPermission } from "../managed/managed-write-epoch";
import { stableJson } from "./control-fingerprint";
import { replayQueueEffectReceipt } from "./queue-evidence-row";
import {
  consumeTransitionPermit,
  transitionAuthority,
  type TransitionIntent,
} from "./transition-authority";
import { assertPersistedScheduledControlOwnership } from "./scheduled-control-ownership";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../managed/submitted-intent-state";
import { isAgyManagedProfileEvidence } from "../managed/submitted-intent-replay";

type EvidenceWrite = Extract<TransitionIntent, { kind: "queue-evidence-write" }>["write"];

/** Used at the conditional SQL write after its operation has independently identified the owner. */
export function authorizeQueueEvidenceWrite(
  write: EvidenceWrite,
  expectedOwner: string,
  visibleOwner: string,
  conditionAndChange: readonly unknown[],
): void {
  const subject = stableJson([expectedOwner, conditionAndChange]);
  const decision = transitionAuthority({
    kind: "queue-evidence-write",
    subject,
    write,
    visibleOwner,
    expectedOwner,
  });
  if (decision.effect !== "allow-queue-evidence-write")
    throw new Error("control-outcome-unconfirmed");
  consumeTransitionPermit(decision.permit, write, subject, [`command:${write}`]);
}

/* write-port: managed-command-dispatch */
export function dispatchManagedCommandInTransaction(
  database: DatabaseSync,
  requestId: string,
  source?: EffectSourceCheck,
): void {
  const prepared = database
    .prepare("SELECT * FROM managed_commands WHERE request_id=?")
    .get(requestId);
  if (!prepared || prepared.phase !== "prepared") throw new Error("control-ledger-not-prepared");
  assertPersistedScheduledControlOwnership(
    database,
    prepared as Parameters<typeof assertPersistedScheduledControlOwnership>[1],
  );
  authorizeQueueEvidenceWrite("dispatch", requestId, String(prepared.request_id), [prepared]);
  const mark = database.prepare(
    "UPDATE managed_commands SET phase='dispatched',ledger_row_state='dispatched' WHERE request_id=? AND phase='prepared'",
  );
  if (source) stageEffectPermission(database, source);
  if (mark.run(requestId).changes !== 1) throw new Error("control-ledger-not-prepared");
}

/** Store a local settings change and its receipt together. Neither can survive alone. */
export type PreparedSettingsReceipt = {
  requestId: string;
  result: Record<string, unknown>;
};

/* write-port: managed-command-settlement */
export function resolvePreparedManagedCommand(
  database: DatabaseSync,
  sessionId: string,
  { requestId, result }: PreparedSettingsReceipt,
): void {
  const current = database
    .prepare("SELECT * FROM managed_commands WHERE request_id=?")
    .get(requestId);
  if (!current || current.session_id !== sessionId || current.phase !== "prepared")
    throw new Error("control-ledger-not-prepared");
  if (replayQueueEffectReceipt(current, result)) return;
  authorizeQueueEvidenceWrite("settle", sessionId, current.session_id, [current, result]);
  let agyProfile = false;
  try {
    agyProfile = isAgyManagedProfileEvidence(
      current.evidence ? JSON.parse(String(current.evidence)) : null,
    );
  } catch {
    agyProfile = false;
  }
  const changed = agyProfile
    ? database
        .prepare(
          "UPDATE managed_commands SET phase='resolved',result=?,ledger_row_state='resolved',preservation_state=?,settlement_state=? WHERE request_id=? AND session_id=? AND phase='prepared'",
        )
        .run(
          JSON.stringify(result),
          submittedPreservationState(result),
          submittedSettlementState(result),
          requestId,
          sessionId,
        ).changes
    : database
        .prepare(
          "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=? AND session_id=? AND phase='prepared'",
        )
        .run(JSON.stringify(result), requestId, sessionId).changes;
  if (changed !== 1) throw new Error("control-ledger-not-prepared");
}
