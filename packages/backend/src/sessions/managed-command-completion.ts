import type { DatabaseSync } from "node:sqlite";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";
import { replayQueueEffectReceipt } from "./queue-evidence-row";
import { queueReadFactsChanged } from "./queue-read-world";
import { commitReadDeliveryFacts } from "./read-delivery-write";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../managed/submitted-intent-state";
import {
  isAgyManagedProfileEvidence,
  bindAgyResultIdentity,
  isProvenAgySendCompletion,
  readCurrentAgyLease,
} from "../managed/submitted-intent-replay";

export type ManagedCompletionCapabilities = { permitMissingRequestId: boolean };
type CompletionRow = {
  request_id: string;
  device_id: string;
  fingerprint: string;
  phase: string;
  evidence: string | null;
  result: string | null;
  submitted_intent_snapshot: string | null;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
  return object(value) && typeof value[key] === "string" ? value[key] : undefined;
}

function requestIdOf(result: Record<string, unknown>): string | null | "invalid" {
  const value = result.requestId;
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" ? value : "invalid";
}

/**
 * Completes a native observation only when its provider-specific identity can
 * be proven. AGY never falls back from a missing request ID. Claude and DSH may
 * use one unique native evidence match, which preserves their older empty-ID
 * receipt shape without allowing a session-wide scan.
 */
/* write-port: antigravity-private-terminal-completion */
export function observeManagedCommandCompletion(
  database: DatabaseSync,
  dataDir: string,
  sessionId: string,
  capabilities: ManagedCompletionCapabilities,
  expectedEvidence: Record<string, string>,
  result: Record<string, unknown>,
  beginWrite: (database: DatabaseSync) => void,
  terminalWitness?: Record<string, unknown>,
): void {
  if (typeof expectedEvidence.executionMode !== "string" || !expectedEvidence.executionMode) return;
  const requestId = requestIdOf(result);
  if (requestId === "invalid") return;
  try {
    beginWrite(database);
    const rows = database
      .prepare(
        "SELECT request_id,device_id,fingerprint,phase,evidence,result,submitted_intent_snapshot FROM managed_commands WHERE session_id=? " +
          (requestId === null ? "" : "AND request_id=? ") +
          "AND (phase='dispatched' OR (phase='resolved' AND json_extract(result,'$.accepted')=1 AND json_extract(result,'$.completed') IS NOT 1))",
      )
      .all(...(requestId === null ? [sessionId] : [sessionId, requestId])) as CompletionRow[];
    const matches = rows.filter((row) => {
      let evidence: unknown;
      try {
        evidence = row.evidence === null ? null : JSON.parse(row.evidence);
      } catch {
        return false;
      }
      return (
        object(evidence) &&
        Object.entries(expectedEvidence).every(([key, value]) => evidence[key] === value)
      );
    });
    // Compatibility: Claude/DSH legacy receipts may omit request IDs. Missing IDs are compatible
    // only for Claude/DSH and only with one exact
    // native evidence match. AGY stays fenced rather than scanning its session.
    if (requestId === null && (!capabilities.permitMissingRequestId || matches.length !== 1)) {
      database.exec("ROLLBACK");
      return;
    }
    for (const row of matches) {
      let ack: unknown;
      try {
        ack = row.result === null ? null : JSON.parse(row.result);
      } catch {
        ack = null;
      }
      let agyManaged = false;
      let parsedEvidence: unknown = null;
      let submittedIntentSnapshot: unknown;
      try {
        submittedIntentSnapshot = row.submitted_intent_snapshot
          ? JSON.parse(row.submitted_intent_snapshot)
          : null;
      } catch {
        submittedIntentSnapshot = null;
      }
      try {
        parsedEvidence = row.evidence ? JSON.parse(row.evidence) : null;
        agyManaged = isAgyManagedProfileEvidence(parsedEvidence);
      } catch {
        agyManaged = false;
      }
      const identity = {
        requestId: row.request_id,
        sessionId,
        deviceId: row.device_id,
        fingerprint: row.fingerprint,
        operation: stringField(parsedEvidence, "operation"),
        workspaceId: stringField(parsedEvidence, "workspaceId"),
        runtimeBootId: stringField(parsedEvidence, "runtimeBootId"),
        nativeId: stringField(parsedEvidence, "nativeId"),
        physicalLibraryIdentity: stringField(parsedEvidence, "cliDatabaseIdentity"),
        currentLease: readCurrentAgyLease(database, parsedEvidence),
      } satisfies Parameters<typeof isProvenAgySendCompletion>[4];
      const proofResult =
        agyManaged && object(parsedEvidence)
          ? (bindAgyResultIdentity(result, parsedEvidence, identity) ?? result)
          : result;
      // Validate the same evidence the cold reader will see after this transaction commits.
      const completionEvidence =
        agyManaged &&
        identity.operation === "send" &&
        object(parsedEvidence) &&
        parsedEvidence.agyPromptTerminal == null &&
        terminalWitness
          ? { ...parsedEvidence, agyPromptTerminal: terminalWitness }
          : parsedEvidence;
      const provenCompletion =
        !agyManaged ||
        isProvenAgySendCompletion(
          proofResult,
          completionEvidence,
          submittedIntentSnapshot,
          undefined,
          identity,
        );
      const held =
        row.phase === "resolved" && object(ack)
          ? {
              ...ack,
              ...((result.controlOutcome === "unknown" ||
                result.controlOutcome === "cancelled") && {
                accepted: result.controlOutcome === "cancelled",
                completed: false,
                completionObserved: false,
                controlOutcome: result.controlOutcome,
                ...(result.controlOutcome === "unknown" && {
                  reason: result.reason ?? "control-outcome-unconfirmed",
                }),
              }),
            }
          : { ...result, requestId: row.request_id };
      const completed = provenCompletion
        ? {
            ...(row.phase === "resolved" && object(ack)
              ? ack
              : { ...proofResult, requestId: row.request_id }),
            accepted: true,
            completed: true,
            completionObserved: true,
            controlOutcome: "accepted",
          }
        : agyManaged && result.controlOutcome !== "cancelled"
          ? {
              ...held,
              accepted: false,
              completed: false,
              completionObserved: false,
              controlOutcome: "unknown",
              reason: result.reason ?? "submitted-intent-unproven",
            }
          : held;
      if (replayQueueEffectReceipt(row, completed)) continue;
      const durableEvidence =
        provenCompletion && completionEvidence !== parsedEvidence
          ? JSON.stringify(completionEvidence)
          : null;
      authorizeQueueEvidenceWrite("settle", row.request_id, row.request_id, [
        sessionId,
        row,
        expectedEvidence,
        completed,
        durableEvidence,
      ]);
      database
        .prepare("UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?")
        .run(JSON.stringify(completed), row.request_id);
      if (agyManaged)
        database
          .prepare(
            "UPDATE managed_commands SET ledger_row_state='resolved',preservation_state=?,settlement_state=?,evidence=COALESCE(?,evidence) WHERE request_id=?",
          )
          .run(
            submittedPreservationState(completed),
            submittedSettlementState(completed),
            durableEvidence,
            row.request_id,
          );
    }
    commitReadDeliveryFacts(database, dataDir, () =>
      queueReadFactsChanged(dataDir, "ledger", [sessionId]),
    );
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Keep the native evidence write failure if SQLite ended the transaction.
    }
    throw error;
  }
}
