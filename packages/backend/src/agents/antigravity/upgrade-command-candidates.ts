import type { DatabaseSync } from "node:sqlite";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { personalQueueAttemptFacts } from "../../sessions/personal-queue-attempt-facts";
import { isRecord } from "./antigravity-frame-value";
import { ANTIGRAVITY_EXECUTION_MODE as EXECUTION_MODE } from "./recovery-ledger";
import {
  conflictsWithBindingOrigin,
  exactBindingLease,
  hasAntigravityAcceptanceCounterevidence,
  hasAntigravityRefusalCounterevidence,
  hasNativeWriteAnchor,
  matchesBindingOrigin,
} from "./upgrade-command-proof";
import { antigravityDerivedCandidates, type DerivedCandidate } from "./upgrade-derived-work";

type JsonRecord = Record<string, unknown>;
export type UpgradeCommandRow = {
  request_id: string;
  fingerprint: string;
  session_id: string;
  device_id: string | null;
  phase: string;
  claim_version: number;
  evidence: string | null;
  result: string | null;
};

export function readUpgradeCommandRecord(value: string | null): JsonRecord | undefined {
  if (!value) return;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return;
  }
}

function identifier(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function verifiedCreateWithoutPrompt(
  row: UpgradeCommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  sessionId?: string,
) {
  return (
    row.session_id === `antigravity-create:${row.request_id}` &&
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    evidence.operation === "create" &&
    identifier(evidence.runtimeBootId) !== undefined &&
    result?.requestId === row.request_id &&
    result.runtimeBootId === evidence.runtimeBootId &&
    result.controlOutcome === "not-dispatched" &&
    result.accepted === false &&
    result.completed === false &&
    result.sessionId == null &&
    !hasAntigravityRefusalCounterevidence(result, evidence, row.device_id, {
      requestId: row.request_id,
      sessionId,
    }) &&
    !hasNativeWriteAnchor(evidence) &&
    (sessionId
      ? evidence.agyFirstPromptWritten === false
      : evidence.agyCreateSessionId == null &&
        evidence.nativeId === undefined &&
        evidence.agyLease === undefined &&
        evidence.cliDatabaseIdentity === undefined)
  );
}

export function confirmedCreateReceipt(
  row: UpgradeCommandRow,
  evidence: JsonRecord | undefined,
  result: JsonRecord | undefined,
  sessionId: string,
) {
  return !!(
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    identifier(evidence?.runtimeBootId) &&
    result?.requestId === row.request_id &&
    result.runtimeBootId === evidence?.runtimeBootId &&
    result.sessionId === sessionId &&
    evidence?.agyFirstPromptWritten !== false &&
    result.accepted === true &&
    result.completed === true &&
    !hasAntigravityAcceptanceCounterevidence(result, evidence, row.device_id, false, {
      requestId: row.request_id,
      sessionId,
    }) &&
    (result.controlOutcome === undefined || result.controlOutcome === "accepted")
  );
}

export type AntigravityCommandCandidate = {
  row: UpgradeCommandRow;
  evidence: JsonRecord | undefined;
  result: JsonRecord | undefined;
  linkedCreate: boolean;
  workspaceCreate: boolean;
  conflict: boolean;
  missingCommand: boolean;
  derived?: DerivedCandidate;
  personalQueue?: ReturnType<typeof personalQueueAttemptFacts>;
  archivedLocalReceipt?: true;
};

function hasOtherPhysicalOrigin(evidence: JsonRecord, binding: ManagedBinding) {
  const lease = evidence.agyLease;
  return (
    identifier(evidence.nativeId) !== undefined &&
    isRecord(lease) &&
    identifier(lease.slotId) !== undefined &&
    identifier(lease.bindingHostId) !== undefined &&
    Number.isSafeInteger(lease.bindingCreatedAt) &&
    !matchesBindingOrigin(evidence, binding)
  );
}

function commandBindingCandidate(
  row: UpgradeCommandRow,
  binding: ManagedBinding,
  derived?: DerivedCandidate,
  missingCommand = false,
): AntigravityCommandCandidate | undefined {
  const evidence = readUpgradeCommandRecord(row.evidence);
  const result = readUpgradeCommandRecord(row.result);
  const syntheticCreate = row.session_id.startsWith("antigravity-create:");
  const create =
    syntheticCreate || evidence?.operation === "create" || evidence?.agyCreateSessionId != null;
  const receiptTarget = identifier(result?.sessionId);
  const originTarget = identifier(evidence?.agyCreateSessionId);
  const physicalMatch = matchesBindingOrigin(evidence, binding);
  const linkedCreate =
    create &&
    (originTarget === binding.sessionId ||
      receiptTarget === binding.sessionId ||
      physicalMatch ||
      row.session_id === binding.sessionId);
  const workspaceCreate =
    create &&
    evidence?.workspaceId === binding.workspaceId &&
    !originTarget &&
    !receiptTarget &&
    !physicalMatch &&
    !hasOtherPhysicalOrigin(evidence, binding);
  const direct = row.session_id === binding.sessionId;
  if (
    !direct &&
    !linkedCreate &&
    !workspaceCreate &&
    !derived &&
    receiptTarget !== binding.sessionId &&
    !physicalMatch
  )
    return;
  const scoped =
    evidence?.executionMode === EXECUTION_MODE && evidence.workspaceId === binding.workspaceId;
  const conflict = !!(
    derived?.invalid ||
    missingCommand ||
    !scoped ||
    (workspaceCreate && evidence?.operation !== "create") ||
    (receiptTarget && receiptTarget !== binding.sessionId) ||
    (originTarget && originTarget !== binding.sessionId) ||
    conflictsWithBindingOrigin(evidence, binding) ||
    (derived &&
      (!direct ||
        (derived.queue &&
          (evidence?.operation !== "send" ||
            (derived.deviceId !== undefined && row.device_id !== derived.deviceId))))) ||
    (derived?.attempt === "started" && result?.controlOutcome === "not-dispatched") ||
    (!direct && !syntheticCreate) ||
    (linkedCreate &&
      (row.session_id !== `antigravity-create:${row.request_id}` ||
        evidence?.operation !== "create" ||
        originTarget !== binding.sessionId ||
        !exactBindingLease(evidence, binding) ||
        (evidence.agyFirstPromptWritten === false &&
          (hasNativeWriteAnchor(evidence) ||
            result?.accepted === true ||
            result?.completed === true))))
  );
  return {
    row,
    evidence: scoped ? evidence : undefined,
    result,
    linkedCreate,
    workspaceCreate,
    conflict,
    missingCommand,
    derived,
  };
}

const json = (field: string) => `CASE WHEN json_valid(${field}) THEN ${field} ELSE '{}' END`;

/**
 * Any positive link keeps a candidate. Scope, settlement, and receipt visibility
 * are checked only after this union is complete, for both admission and diagnosis.
 */
export function* antigravityCommandCandidates(database: DatabaseSync, binding: ManagedBinding) {
  const { derived, queueItems, queueHistory, scope, archivedLocalReceipts } =
    antigravityDerivedCandidates(database, binding);
  const rows = database
    .prepare(`
    SELECT request_id, fingerprint, session_id, device_id, phase, claim_version, evidence, result
    FROM managed_commands
    WHERE session_id=$sessionId OR session_id LIKE 'antigravity-create:%'
      OR request_id IN (SELECT value FROM json_each($derived))
      OR json_extract(${json("result")},'$.sessionId')=$sessionId
      OR json_extract(${json("evidence")},'$.agyCreateSessionId')=$sessionId
      OR (json_extract(${json("evidence")},'$.operation')='create'
        AND json_extract(${json("evidence")},'$.workspaceId')=$workspaceId)
      OR (json_extract(${json("evidence")},'$.nativeId')=$nativeId
        AND json_extract(${json("evidence")},'$.agyLease.slotId')=$slotId
        AND json_extract(${json("evidence")},'$.agyLease.bindingHostId')=$hostId
        AND json_extract(${json("evidence")},'$.agyLease.bindingCreatedAt')=$createdAt)
    ORDER BY rowid
  `)
    .iterate({
      sessionId: binding.sessionId,
      workspaceId: binding.workspaceId,
      nativeId: binding.nativeId,
      slotId: binding.slotId,
      hostId: binding.hostId,
      createdAt: binding.createdAt,
      derived: JSON.stringify([...derived.keys()]),
    }) as Iterable<UpgradeCommandRow>;
  let firstCreate: AntigravityCommandCandidate | undefined;
  let duplicateCreate = false;
  for (const row of rows) {
    const candidate = commandBindingCandidate(row, binding, derived.get(row.request_id));
    derived.delete(row.request_id);
    if (!candidate) continue;
    if (!candidate.linkedCreate) {
      const archive =
        !candidate.conflict && !candidate.derived && archivedLocalReceipts.has(row.request_id);
      yield archive
        ? { ...candidate, archivedLocalReceipt: true as const }
        : {
            ...candidate,
            personalQueue: personalQueueAttemptFacts(
              database,
              queueItems,
              row,
              scope,
              queueHistory,
            ),
          };
    } else if (!firstCreate) firstCreate = candidate;
    else {
      duplicateCreate = true;
      yield { ...candidate, conflict: true };
    }
  }
  if (firstCreate) yield { ...firstCreate, conflict: firstCreate.conflict || duplicateCreate };
  for (const [id, reference] of derived) {
    const candidate = commandBindingCandidate(
      {
        request_id: id,
        fingerprint: "",
        session_id: binding.sessionId,
        device_id: null,
        phase: "",
        claim_version: 0,
        evidence: null,
        result: null,
      },
      binding,
      reference,
      true,
    );
    if (candidate) yield candidate;
  }
}
