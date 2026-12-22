import type { DatabaseSync } from "node:sqlite";
import {
  controlRequestFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { AntigravityRecoveryBlocker } from "../../sessions/antigravity-recovery-evidence";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isSerialQueueControl } from "../../sessions/serial-session-queue";
import { isRecord } from "./antigravity-frame-value";
import { antigravityCreateInProgress } from "./create-first-write";
import { isDeepStrictEqual } from "node:util";
import {
  antigravityCommandCandidates,
  confirmedCreateReceipt,
  verifiedCreateWithoutPrompt,
  type AntigravityCommandCandidate as Candidate,
} from "./upgrade-command-candidates";
import { exactBindingLease, hasNativeWriteAnchor } from "./upgrade-command-proof";
import { currentUnsentAntigravityTask } from "./upgrade-derived-work";

export type Host = { dataDir: string; runtimeBootId: string | undefined };
export type ActiveControl = {
  requestId: string;
  deviceId: string | null;
  fingerprint: string;
  evidence: Record<string, unknown>;
};

type State = "registered" | "zero-write" | "settled" | "resident" | "unresolved";
type Reason = AntigravityRecoveryBlocker["reason"];
type Fact = {
  candidate: Candidate;
  state: State;
  operation: "send" | "create" | "control";
  attribution: "binding" | "workspace-candidate" | "unverified";
  exactReceipt: boolean;
  acceptance: "accepted" | "possibly-dispatched" | "unverified";
  nativeExecution: boolean;
  parentTerminal: boolean;
  exactOrigin: boolean;
  source?: string;
  portable: boolean;
  blocker?: AntigravityRecoveryBlocker;
};

function primaryOperation(candidate: Candidate): Fact["operation"] {
  if (candidate.linkedCreate || candidate.workspaceCreate) return "create";
  return candidate.evidence?.operation === "send" || candidate.missingCommand ? "send" : "control";
}

export function commandBlocker(candidate: Candidate, binding: ManagedBinding, reason: Reason) {
  const { row, evidence, result, linkedCreate, conflict } = candidate;
  const owned =
    !conflict &&
    (result?.sessionId == null || result.sessionId === binding.sessionId) &&
    (row.session_id === binding.sessionId ||
      (linkedCreate && evidence?.agyCreateSessionId === binding.sessionId));
  const numbered =
    controlRequestFingerprint(row.request_id) ?? workerReviewRequestFingerprint(row.request_id);
  return { reason, ...(owned && numbered && { blockingRequestId: row.request_id }) };
}

function classify(
  candidate: Candidate,
  binding: ManagedBinding,
  host: Host,
  active?: ActiveControl,
): Fact {
  const {
    row,
    evidence,
    result,
    derived,
    linkedCreate,
    workspaceCreate,
    conflict,
    missingCommand,
  } = candidate;
  const operation = primaryOperation(candidate);
  const boot = evidence?.runtimeBootId;
  const sameBoot = typeof boot === "string" && boot === host.runtimeBootId;
  const noLease = evidence?.nativeId === undefined && evidence?.agyLease === undefined;
  const exactOrigin = exactBindingLease(evidence, binding);
  const anchor = hasNativeWriteAnchor(evidence) || derived?.attempt === "started";
  const receiptTarget =
    linkedCreate && result?.controlOutcome === "not-dispatched"
      ? result.sessionId == null
      : result?.sessionId === binding.sessionId;
  const exactReceipt =
    !conflict &&
    !!evidence &&
    typeof boot === "string" &&
    boot.length > 0 &&
    row.claim_version === 1 &&
    row.phase === "resolved" &&
    result?.requestId === row.request_id &&
    result.runtimeBootId === boot &&
    receiptTarget;
  // Older internal review refusals omit `completed`. Their execution receipt still supplies the
  // same original request, host, target, and explicit pre-write outcome.
  const noCompletion =
    result?.completed === false ||
    (workerReviewRequestFingerprint(row.request_id) && result?.completed === undefined);
  const accepted = !!(
    exactReceipt &&
    result?.accepted === true &&
    typeof result.completed === "boolean" &&
    result.outcome === undefined &&
    (result.controlOutcome === undefined || result.controlOutcome === "accepted")
  );
  const terminal = evidence?.agyPromptTerminal;
  const nativeExecution =
    accepted &&
    exactOrigin &&
    isRecord(terminal) &&
    typeof terminal.rpcId === "string" &&
    /^[1-9][0-9]{0,18}$/.test(terminal.rpcId) &&
    typeof terminal.at === "number" &&
    Number.isSafeInteger(terminal.at) &&
    terminal.at >= binding.createdAt;
  const parentTerminal =
    nativeExecution &&
    ["completed", "cancelled", "max_tokens", "max_turn_requests", "refusal"].includes(
      String(terminal.outcome),
    );
  const source =
    (typeof evidence?.cliDatabaseIdentity === "string" && evidence.cliDatabaseIdentity) ||
    undefined;
  const attribution = conflict ? "unverified" : workspaceCreate ? "workspace-candidate" : "binding";
  const acceptance = accepted
    ? "accepted"
    : row.phase === "dispatched" || anchor || result?.controlOutcome === "unknown"
      ? "possibly-dispatched"
      : "unverified";
  const base = {
    candidate,
    operation,
    attribution,
    exactReceipt,
    exactOrigin,
    acceptance,
    nativeExecution,
    parentTerminal,
    source,
  } as const;
  const fact = (state: State, portable = false): Fact => ({ ...base, state, portable });
  const blocked = (reason: Reason, outcomeUnconfirmed = false): Fact => ({
    ...fact("unresolved"),
    blocker: {
      ...commandBlocker(candidate, binding, reason),
      ...(outcomeUnconfirmed && { outcomeUnconfirmed: true }),
    },
  });

  if (missingCommand && derived && currentUnsentAntigravityTask(derived))
    return fact("registered", true);
  if (conflict || !evidence)
    return blocked(
      operation === "create"
        ? "first-write-unverified"
        : derived
          ? "derived-work-unverified"
          : "old-binding-unverified",
    );
  if (workspaceCreate) {
    if (
      sameBoot &&
      row.claim_version === 1 &&
      row.phase === "prepared" &&
      row.result === null &&
      antigravityCreateInProgress(host.dataDir, row.request_id, row.evidence)
    )
      return fact("registered", true);
    return verifiedCreateWithoutPrompt(row, evidence, result, false)
      ? fact("zero-write", true)
      : blocked("old-outcome-unconfirmed");
  }
  if (linkedCreate) {
    if (verifiedCreateWithoutPrompt(row, evidence, result, true)) return fact("zero-write");
    return confirmedCreateReceipt(row, evidence, result, binding.sessionId)
      ? fact("settled")
      : blocked("first-write-unverified");
  }
  const prepared = row.claim_version === 1 && row.phase === "prepared" && row.result === null;
  if (
    sameBoot &&
    row.claim_version === 1 &&
    row.result === null &&
    boot &&
    active &&
    row.request_id === active.requestId &&
    row.fingerprint === active.fingerprint &&
    row.device_id === active.deviceId &&
    row.evidence === JSON.stringify(active.evidence) &&
    (prepared || row.phase === "dispatched")
  )
    return fact("registered");

  const queueControl = isSerialQueueControl(evidence.operation);
  const originalControl = evidence.operation === "stop" || evidence.operation === "approve";
  const restart = evidence.operation === "worker-restart";
  if (
    exactReceipt &&
    result?.controlOutcome === "not-dispatched" &&
    result.accepted === false &&
    noCompletion &&
    result.outcome === undefined &&
    !anchor &&
    (exactOrigin || noLease)
  )
    return fact("zero-write", noLease);
  if (queueControl && accepted && !anchor && (exactOrigin || noLease)) return fact("settled", true);
  if (
    evidence.operation === "settings" &&
    accepted &&
    result?.completed === true &&
    exactOrigin &&
    !anchor
  )
    return fact("settled");
  if (evidence.operation === "send" && accepted && exactOrigin && source && parentTerminal)
    return fact("settled");
  if (sameBoot && accepted && exactOrigin && originalControl) return fact("settled");
  if (sameBoot && accepted && exactOrigin && evidence.operation === "send" && terminal == null)
    return fact("resident");
  if (
    sameBoot &&
    restart &&
    noLease &&
    (accepted || (row.phase === "dispatched" && row.result === null))
  )
    return fact("resident");
  if (!exactOrigin && (!noLease || (accepted && !sameBoot)))
    return blocked("old-binding-unverified", accepted || acceptance === "possibly-dispatched");
  return blocked("old-outcome-unconfirmed");
}

export type AntigravityUpgradeSnapshot = { database: DatabaseSync; facts: Fact[] };
type Unavailable = { reason: "ledger-unavailable" | "old-binding-unverified" };

/** Every consumer uses one binding, candidate union, and classification from one read snapshot. */
export function withAntigravityUpgradeFacts<T>(
  host: Host,
  binding: ManagedBinding,
  consume: (snapshot: AntigravityUpgradeSnapshot) => T,
  active?: ActiveControl,
): T | Unavailable {
  try {
    const result = withManagedLedgerReader<{ value: T } | Unavailable>(
      host.dataDir,
      (database) => {
        const ownSnapshot = !database.isTransaction;
        if (ownSnapshot) database.exec("BEGIN");
        try {
          const current = readManagedBindingFrom(database, binding);
          if (current.status !== "active" || !isDeepStrictEqual(current.binding, binding))
            return { reason: "old-binding-unverified" } as const;
          const facts = [...antigravityCommandCandidates(database, current.binding)].map(
            (candidate) => classify(candidate, current.binding, host, active),
          );
          return { value: consume({ database, facts }) };
        } finally {
          if (ownSnapshot) database.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
    if (result && "value" in result) return result.value;
    return result ?? { reason: "ledger-unavailable" };
  } catch {
    return { reason: "ledger-unavailable" };
  }
}
