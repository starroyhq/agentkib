import type { DatabaseSync } from "node:sqlite";
import type { EvidenceAxis } from "./evidence-adjudication";

type Fact = Record<string, unknown>;
type Scope = { sessionId: string; workspaceId: string };
export type QueueEvidenceRow = {
  request_id: string;
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};

export function queueFact(value: unknown): Fact | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fact) : undefined;
}

export function readQueueFact(value: string | null) {
  try {
    return value === null ? undefined : queueFact(JSON.parse(value));
  } catch {
    return undefined;
  }
}

const asId = (value: unknown) => (typeof value === "string" && value ? value : undefined);

type Association = {
  item: string;
  ids: string[];
  origin?: string;
  attempt?: string;
  binding: EvidenceAxis;
};
type Withdrawal = { row: QueueEvidenceRow; proof: Fact };
const jsonObject = (name: "result" | "evidence" | "record") =>
  `CASE WHEN json_valid(${name}) THEN ${name} ELSE '{}' END`;

/** Admission and edit receipts outlive the current queue and its bounded settled-ID cache. */
export function queueEvidenceSnapshot(db: DatabaseSync, work: readonly Fact[], scope: Scope) {
  const rows = db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE session_id=?
      OR json_extract(${jsonObject("result")},'$.sessionId')=?`)
    .all(scope.sessionId, scope.sessionId) as QueueEvidenceRow[];
  const readClaim = db.prepare(
    "SELECT session_id,evidence FROM managed_commands WHERE request_id=?",
  );
  const edges = new Map<string, Association[]>();
  const withdrawals = new Map<string, Withdrawal[]>();
  const append = <T>(index: Map<string, T[]>, key: string, entry: T) => {
    const entries = index.get(key);
    if (entries) entries.push(entry);
    else index.set(key, [entry]);
  };
  const connect = (
    item: unknown,
    references: readonly unknown[],
    origin?: string,
    attempt?: unknown,
    binding: EvidenceAxis = "P",
  ) => {
    const id = asId(item);
    if (!id) return;
    const ids = [
      ...new Set([id, ...references, origin, attempt].flatMap((value) => asId(value) ?? [])),
    ];
    const entry = { item: id, ids, origin, attempt: asId(attempt), binding };
    for (const key of ids) append(edges, key, entry);
  };

  for (const item of work) {
    if (item.kind !== "queue") continue;
    connect(item.id, [item.originRequestId], undefined, item.requestId);
  }
  for (const row of rows) {
    const evidence = readQueueFact(row.evidence);
    const result = readQueueFact(row.result);
    const withdrawal = queueFact(evidence?.queuedWithdrawal);
    if (withdrawal) {
      const entry = { row, proof: withdrawal };
      for (const key of new Set([withdrawal.originRequestId, withdrawal.itemId]))
        if (typeof key === "string") append(withdrawals, key, entry);
    }
    const submission = queueFact(result?.queuedSubmission);
    if (!submission) continue;
    const operation = evidence?.operation;
    // Older native queue acknowledgements have a native item ID and no host-attempt ID.
    // DSH cut/transfer is validated against the migration journal before creating host work.
    if (!asId(submission.requestId)) continue;
    const edit = operation === "queue-update";
    if (!edit && operation !== "queue-add" && (operation !== "send" || result?.status !== "queued"))
      continue;
    // Ownership comes from the admission. An edited input has a different receipt
    // but still references the exact same stable item.
    if (edit && row.session_id !== scope.sessionId) continue;
    const origin = !edit ? row.request_id : undefined;
    const custody = queueFact(evidence?.queuedSubmission);
    connect(
      submission.id,
      [row.request_id, submission.clientUserMessageId, custody?.requestId],
      origin,
      submission.requestId,
      row.session_id !== scope.sessionId ||
        (result?.sessionId !== undefined && result.sessionId !== scope.sessionId) ||
        (evidence?.workspaceId !== undefined && evidence.workspaceId !== scope.workspaceId)
        ? "X"
        : row.claim_version !== 1 || row.phase !== "resolved"
          ? "M"
          : "P",
    );
  }

  function ownership(
    references: readonly unknown[],
    { checkClaimRoles = true } = {},
  ): EvidenceAxis {
    const pending = references.flatMap((value) => asId(value) ?? []);
    const visited = new Set<string>();
    const seen = new Set<Association>();
    const owners = new Set<string>();
    const items = new Set<string>();
    const attempts = new Set<string>();
    let missing = false;
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const edge of edges.get(id) ?? []) {
        if (seen.has(edge)) continue;
        seen.add(edge);
        pending.push(...edge.ids);
        items.add(edge.item);
        if (edge.origin) owners.add(edge.origin);
        if (edge.binding === "X") return "X";
        if (edge.binding === "M") missing = true;
        if (edge.attempt) attempts.add(edge.attempt);
      }
    }
    if (items.size > 1 || owners.size > 1) return "X";
    for (const attempt of attempts) {
      if (owners.has(attempt) || items.has(attempt)) return "X";
      const claim = readClaim.get(attempt);
      if (
        checkClaimRoles &&
        claim &&
        (claim.session_id !== scope.sessionId ||
          readQueueFact(typeof claim.evidence === "string" ? claim.evidence : null)?.operation !==
            "send")
      )
        return "X";
    }
    return missing ? "M" : "P";
  }

  return {
    ownership,
    withdrawalsFor(origin: string, item: unknown) {
      return [
        ...new Set([
          ...(withdrawals.get(origin) ?? []),
          ...(typeof item === "string" ? (withdrawals.get(item) ?? []) : []),
        ]),
      ];
    },
  };
}

export type QueueEvidenceSnapshot = ReturnType<typeof queueEvidenceSnapshot>;

/** The outer command owns its receipt only after accounting for still-reserved attempts. */
export function queueAttemptReserved(db: DatabaseSync, requestId: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
    return false;
  return !!db
    .prepare(`SELECT 1 FROM claude_host_states,
    json_each(${jsonObject("record")}, '$.work') AS work
    WHERE session_id >= 'serial-session-queue:' AND session_id < 'serial-session-queue:\uffff'
      AND CASE WHEN work.type='object' THEN json_extract(work.value,'$.requestId') END=?
    LIMIT 1`)
    .get(requestId);
}

/** A removed serial item can still own a number. Claude's native schedule has its own claim path. */
export function queueAttemptOwned(db: DatabaseSync, requestId: string): boolean {
  return (
    queueAttemptReserved(db, requestId) ||
    !!db
      .prepare(`SELECT 1 FROM managed_commands
    WHERE json_extract(${jsonObject("evidence")},'$.executionMode') IN (
      'acp-managed','antigravity-acp-managed','devin-print','dsh-follower'
    ) AND (json_extract(${jsonObject("result")},'$.queuedSubmission.id')=?
      OR json_extract(${jsonObject("result")},'$.queuedSubmission.requestId')=?
      OR json_extract(${jsonObject("evidence")},'$.queuedSubmission.requestId')=?
      OR json_extract(${jsonObject("evidence")},'$.queuedWithdrawal.attemptRequestId')=?)
    LIMIT 1`)
      .get(requestId, requestId, requestId, requestId)
  );
}

/** Validate the complete proposed set before claiming any of these IDs. */
export function queueIdsAvailable(db: DatabaseSync, ids: readonly string[]): boolean {
  if (new Set(ids).size !== ids.length) return false;
  for (const id of ids) {
    const recorded = db
      .prepare(`SELECT 1 FROM managed_commands
      WHERE request_id=? OR json_extract(${jsonObject("result")},'$.queuedSubmission.id')=?
        OR json_extract(${jsonObject("result")},'$.queuedSubmission.requestId')=?
        OR json_extract(${jsonObject("evidence")},'$.queuedSubmission.requestId')=?
        OR json_extract(${jsonObject("evidence")},'$.queuedWithdrawal.attemptRequestId')=? LIMIT 1`)
      .get(id, id, id, id, id);
    if (recorded || queueAttemptReserved(db, id)) return false;
  }
  return true;
}
