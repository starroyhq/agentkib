import type { DatabaseSync } from "node:sqlite";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isRecord } from "./antigravity-frame-value";
import { ANTIGRAVITY_EXECUTION_MODE as EXECUTION_MODE } from "./recovery-ledger";
import { exactBindingLease, matchesBindingOrigin } from "./upgrade-command-proof";

type JsonRecord = Record<string, unknown>;
export type UpgradeCommandRow = {
  request_id: string;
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

function commandBindingCandidate(row: UpgradeCommandRow, binding: ManagedBinding) {
  const evidence = readUpgradeCommandRecord(row.evidence);
  const result = readUpgradeCommandRecord(row.result);
  const syntheticCreate = row.session_id.startsWith("antigravity-create:");
  const linkedCreate =
    syntheticCreate &&
    (evidence?.agyCreateSessionId === binding.sessionId ||
      result?.sessionId === binding.sessionId ||
      matchesBindingOrigin(evidence, binding));
  const workspaceCreate =
    syntheticCreate &&
    evidence?.operation === "create" &&
    evidence.workspaceId === binding.workspaceId &&
    evidence.agyCreateSessionId === undefined &&
    result?.sessionId === undefined;
  if (row.session_id !== binding.sessionId && !linkedCreate && !workspaceCreate) return;
  const validScope =
    evidence?.executionMode === EXECUTION_MODE &&
    evidence.workspaceId === binding.workspaceId &&
    (!linkedCreate || evidence.operation === "create");
  return {
    evidence: validScope ? evidence : undefined,
    result,
    linkedCreate,
    contradictoryCreate:
      linkedCreate &&
      (!validScope ||
        !exactBindingLease(evidence, binding) ||
        evidence.agyCreateSessionId !== binding.sessionId ||
        (result?.sessionId !== undefined && result.sessionId !== binding.sessionId)),
  };
}

/** Select possible relationships before checking whether the evidence is complete. */
export function* antigravityCommandCandidates(
  database: DatabaseSync,
  binding: ManagedBinding,
  requestId?: string,
) {
  // The original create is unique for a binding, independent of boot or receipt state.
  let seenCreate = false;
  const rows = database
    .prepare(
      `SELECT request_id, session_id, device_id, phase, claim_version, evidence, result
         FROM managed_commands
         WHERE (session_id=?1 OR session_id LIKE 'antigravity-create:%')
         ORDER BY rowid`,
    )
    .iterate(binding.sessionId) as Iterable<UpgradeCommandRow>;
  for (const row of rows) {
    const relation = commandBindingCandidate(row, binding);
    if (!relation) continue;
    const duplicateCreate = relation.linkedCreate && seenCreate;
    seenCreate ||= relation.linkedCreate;
    if (requestId === undefined || row.request_id === requestId)
      yield {
        row,
        ...relation,
        contradictoryCreate: relation.contradictoryCreate || duplicateCreate,
      };
  }
}
