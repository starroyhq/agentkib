import { readSettlementSourceRow, type SettlementPreimage } from "./queue-commit-preimage";
import { verifiedArchivedQueueDiscard } from "./agy-legacy-queue-discard";
import { authorizeQueueEvidenceWrite } from "./queue-evidence-commit";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
  stableDshWireValue,
  stableJson,
} from "./control-fingerprint";
import {
  controlAttemptResult,
  hasControlAcceptanceCounterevidence,
  hasControlRefusalCounterevidence,
  hasNativeWriteAnchor,
} from "./control-attempt-facts";
import { readQueueFact, queueFact, type QueueEvidenceRow } from "./queue-evidence-row";
import { replacementDispatchId } from "./scheduled-send-proof";
import { personalQueueClaim, walkDispatchLineage } from "./queue-dispatch-lineage";

const id = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const migrationShape = z.strictObject({ nativeItemId: z.string().min(1), signature: digest });
const tailShape = z.strictObject({ requestId: id, digest });
const rootShape = z.strictObject({
  kind: z.literal("root"),
  itemId: id,
  digest,
  inputDigest: digest.optional(),
  migration: migrationShape.optional(),
});
const editShape = z.strictObject({
  kind: z.literal("edit"),
  itemId: id,
  previousRequestId: id,
  digest,
  inputDigest: digest.optional(),
});
const dispatchShape = z.strictObject({
  kind: z.literal("dispatch"),
  itemId: id,
  previousRequestId: id,
  editionRequestId: id,
  digest,
});
const withdrawalShape = z.strictObject({
  kind: z.literal("withdraw"),
  itemId: id,
  previousRequestId: id,
  originRequestId: id.optional(),
  attemptRequestId: id.optional(),
  digest,
});
const proofShape = z.discriminatedUnion("kind", [
  rootShape,
  editShape,
  dispatchShape,
  withdrawalShape,
]);
export type QueueProof = z.infer<typeof proofShape>;
type Facts = Record<string, unknown>;
type Scope = {
  sessionId: string;
  workspaceId: string;
  executionMode: string;
  key?: string;
  nativeId?: string;
  historicalSettlement?: true;
  settlementPreimage?: SettlementPreimage;
};
type Envelope = Scope & {
  requestId: string;
  deviceId: string;
  fingerprint: string;
  evidence: Facts;
};
type Verified = {
  status: "verified";
  root: Envelope;
  tail: z.infer<typeof tailShape>;
  editionRequestId: string;
  inputDigest?: string;
  latestAttempt?: string;
  migration?: z.infer<typeof migrationShape>;
  /** The released writer did not store the first reservation commitment. */
  unsealedPriorRoot?: QueueEvidenceRow;
  priorFormatRoot?: true;
};
type Rejected = { status: "legacy" | "invalid" };
export type QueuePrivateEvidence = Verified | Rejected;
const invalid: Rejected = { status: "invalid" };
// Compatibility: Pre-proof queue entries require independently verified evidence.
const preProof: Rejected = { status: "legacy" };
const modes = new Set(["antigravity-acp-managed", "acp-managed", "dsh-follower", "devin-print"]);
export const usesQueuePrivateEvidence = (mode: unknown): boolean =>
  typeof mode === "string" && modes.has(mode);

/** Old roots use random reservations. Derive the first new reservation independently of the JSON. */
export const privateQueueFirstAttempt = replacementDispatchId;
const hash = (value: unknown) => controlReceiptFingerprint(stableJson(value));

function inputDigest(input: unknown, requiresAttachments: unknown) {
  return hash(["agentkib-serial-queue-input-v1", input, requiresAttachments === true]);
}

function commitment(
  envelope: Envelope,
  event: object,
  origin: string,
  attempt: string,
  edition: string,
  content: string,
  previousDigest: string | null,
) {
  const {
    operation,
    runtimeBootId,
    expectedRevision,
    nativeId,
    runtimeId,
    idleSource,
    historyInputHash,
    publicInputHash,
    projectAgentLeadCreatedAt,
    projectAgentReportRouting,
    agyLease,
    cliDatabaseIdentity,
    bindingCreatedAt,
  } = envelope.evidence;
  return hash([
    "agentkib-serial-queue-evidence-v1",
    event,
    origin,
    attempt,
    edition,
    content,
    previousDigest,
    envelope.requestId,
    envelope.sessionId,
    envelope.deviceId,
    envelope.fingerprint,
    envelope.workspaceId,
    envelope.executionMode,
    operation,
    runtimeBootId,
    expectedRevision,
    nativeId,
    runtimeId,
    idleSource,
    historyInputHash,
    publicInputHash,
    projectAgentLeadCreatedAt,
    projectAgentReportRouting,
    agyLease,
    cliDatabaseIdentity,
    bindingCreatedAt,
  ]);
}

function rowEnvelope(row: QueueEvidenceRow, evidence: Facts): Envelope | undefined {
  if (
    row.claim_version !== 1 ||
    !row.device_id ||
    typeof evidence.workspaceId !== "string" ||
    typeof evidence.executionMode !== "string"
  )
    return;
  return {
    requestId: row.request_id,
    sessionId: row.session_id,
    deviceId: row.device_id,
    workspaceId: evidence.workspaceId,
    executionMode: evidence.executionMode,
    fingerprint: row.fingerprint,
    evidence,
  };
}

function hasLocalEnvelope(e: Envelope) {
  const { runtimeBootId, expectedRevision } = e.evidence;
  return (
    digest.safeParse(e.fingerprint).success &&
    typeof runtimeBootId === "string" &&
    !!runtimeBootId &&
    typeof expectedRevision === "number" &&
    Number.isSafeInteger(expectedRevision) &&
    expectedRevision >= 0
  );
}

export function queueRootEvidence(envelope: Envelope, item: Facts, firstAttempt: string): Facts {
  const itemId = id.parse(item.id);
  if (
    !hasLocalEnvelope(envelope) ||
    privateQueueFirstAttempt(itemId, envelope.requestId) !== firstAttempt
  )
    throw new Error("control-outcome-unconfirmed");
  const content = inputDigest(item.input, item.requiresAttachments);
  const root = { kind: "root", itemId, inputDigest: content } as const;
  const seal = commitment(
    envelope,
    root,
    envelope.requestId,
    firstAttempt,
    envelope.requestId,
    content,
    null,
  );
  return {
    queueProofV1: { ...root, digest: seal },
    queueTailV1: { requestId: envelope.requestId, digest: seal },
  };
}

function relatedRows(db: DatabaseSync, itemId: string, origin: unknown, attempt: unknown) {
  return db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id IN (?,?,?)
      OR CASE WHEN json_valid(result) THEN json_extract(result,'$.queuedSubmission.id') END=?
      OR CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.queueProofV1.itemId')=? OR
        json_extract(evidence,'$.queuedWithdrawal.itemId')=?
      END`)
    .all(
      itemId,
      typeof origin === "string" ? origin : "",
      typeof attempt === "string" ? attempt : "",
      itemId,
      itemId,
      itemId,
    ) as QueueEvidenceRow[];
}

function localAdmission(
  row: QueueEvidenceRow,
  envelope: Envelope,
  itemId: string,
  clientId = envelope.requestId,
) {
  const result = readQueueFact(row.result);
  const item = queueFact(result?.queuedSubmission);
  return row.phase === "resolved" &&
    result?.accepted === true &&
    result.controlOutcome === "accepted" &&
    result.completed === false &&
    result.requestId === envelope.requestId &&
    result.sessionId === envelope.sessionId &&
    result.runtimeBootId === envelope.evidence.runtimeBootId &&
    item?.id === itemId &&
    item.clientUserMessageId === clientId &&
    item.status === "pending" &&
    typeof item.requestId === "string"
    ? item.requestId
    : undefined;
}

function unwritten(row: QueueEvidenceRow, e: Envelope): boolean {
  const scope = {
    operation: "send",
    requestId: e.requestId,
    sessionId: e.sessionId,
    deviceId: e.deviceId,
    workspaceId: e.workspaceId,
    executionMode: e.executionMode,
    runtimeBootId: e.evidence.runtimeBootId,
    expectedRevision: e.evidence.expectedRevision,
  };
  const result = readQueueFact(row.result);
  return (
    row.phase === "resolved" &&
    result?.requestId === e.requestId &&
    result.sessionId === e.sessionId &&
    result.runtimeBootId === scope.runtimeBootId &&
    controlAttemptResult(result, scope) === "unwritten" &&
    !hasControlRefusalCounterevidence(e.evidence, scope)
  );
}

function readScopedQueueState(db: DatabaseSync, key: string | undefined) {
  if (!key) return;
  const row = db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key);
  return readQueueFact(typeof row?.record === "string" ? row.record : null);
}

function definitivelyRefusedPriorControl(
  row: QueueEvidenceRow,
  evidence: Facts | undefined,
  result: Facts | undefined,
  scope: Scope,
) {
  if (!evidence || row.phase !== "resolved") return false;
  const expected = {
    operation: evidence.operation,
    requestId: row.request_id,
    sessionId: scope.sessionId,
    deviceId: row.device_id,
    workspaceId: scope.workspaceId,
    executionMode: scope.executionMode,
    runtimeBootId: evidence.runtimeBootId,
    expectedRevision: evidence.expectedRevision,
  };
  return (
    row.session_id === expected.sessionId &&
    controlAttemptResult(result, expected) === "unwritten" &&
    !hasControlRefusalCounterevidence(evidence, expected)
  );
}

function verifiedOtherWithdrawal(
  db: DatabaseSync,
  row: QueueEvidenceRow,
  evidence: Facts | undefined,
  result: Facts | undefined,
  item: Facts,
  origin: Envelope,
  scope: Scope,
) {
  const envelope = evidence && rowEnvelope(row, evidence);
  if (!envelope || !hasLocalEnvelope(envelope)) return false;
  const expected = {
    operation: "queue-delete",
    requestId: envelope.requestId,
    sessionId: scope.sessionId,
    runtimeBootId: envelope.evidence.runtimeBootId,
    deviceId: envelope.deviceId,
    executionMode: scope.executionMode,
    workspaceId: scope.workspaceId,
    expectedRevision: envelope.evidence.expectedRevision,
  };
  if (
    row.phase !== "resolved" ||
    row.session_id !== scope.sessionId ||
    result?.requestId !== expected.requestId ||
    result.sessionId !== expected.sessionId ||
    result.runtimeBootId !== expected.runtimeBootId ||
    result.completed !== true ||
    result.controlOutcome !== "accepted" ||
    controlAttemptResult(result, expected) !== "accepted" ||
    hasControlAcceptanceCounterevidence(envelope.evidence, expected) ||
    hasNativeWriteAnchor(envelope.evidence) ||
    hasNativeWriteAnchor(result)
  )
    return false;
  const proof = withdrawalShape.safeParse(envelope.evidence.queueProofV1);
  const upload = queueFact(envelope.evidence.queuedWithdrawal);
  const neighbor = proof.data?.itemId ?? upload?.itemId;
  if (
    !id.safeParse(neighbor).success ||
    neighbor === item.id ||
    [proof.data?.originRequestId, upload?.originRequestId].includes(origin.requestId) ||
    [proof.data?.attemptRequestId, upload?.attemptRequestId].includes(item.requestId)
  )
    return false;
  if (proof.success) {
    if (upload && upload.itemId !== neighbor) return false;
    const predecessor = personalQueueClaim(db, proof.data.previousRequestId);
    const oldResult = predecessor && readQueueFact(predecessor.result);
    const oldEvidence = predecessor && readQueueFact(predecessor.evidence);
    return (
      predecessor?.session_id === scope.sessionId &&
      (queueFact(oldResult?.queuedSubmission)?.id === neighbor ||
        queueFact(oldEvidence?.queueProofV1)?.itemId === neighbor)
    );
  }
  return (
    envelope.evidence.queueProofV1 === undefined &&
    id.safeParse(upload?.originRequestId).success &&
    id.safeParse(upload?.initialRequestId).success &&
    id.safeParse(upload?.attemptRequestId).success
  );
}

function priorWithdrawalBlocks(db: DatabaseSync, item: Facts, scope: Scope, origin: Envelope) {
  const stored =
    readSettlementSourceRow(db, scope.settlementPreimage, scope.key) ??
    readScopedQueueState(db, scope.key);
  const settled = stored?.settledRequests;
  if (Array.isArray(settled) && (settled.includes(item.id) || settled.includes(origin.requestId)))
    return true;
  const rows = db
    .prepare(`SELECT * FROM managed_commands WHERE session_id=?
    AND CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.operation') END='queue-delete'`)
    .iterate(scope.sessionId);
  for (const row of rows) {
    const evidence = readQueueFact(typeof row.evidence === "string" ? row.evidence : null);
    if (
      (typeof evidence?.workspaceId === "string" && evidence.workspaceId !== scope.workspaceId) ||
      (typeof evidence?.executionMode === "string" &&
        evidence.executionMode !== scope.executionMode)
    )
      continue;
    const result = readQueueFact(typeof row.result === "string" ? row.result : null);
    if (definitivelyRefusedPriorControl(row as QueueEvidenceRow, evidence, result, scope)) continue;
    const discard = queueFact(evidence?.archivedQueueDiscard);
    if (discard && discard.itemId !== item.id && discard.originRequestId !== origin.requestId) {
      const archived = (Array.isArray(stored?.work) ? stored.work : []).find(
        (entry) =>
          entry?.id === discard.itemId &&
          entry?.status === "cancelled" &&
          entry.outcomeUnconfirmed === true,
      );
      if (archived && verifiedArchivedQueueDiscard(row as QueueEvidenceRow, scope, archived))
        continue;
    }
    // A witness for another item is useful only when its receipt and target agree.
    if (verifiedOtherWithdrawal(db, row as QueueEvidenceRow, evidence, result, item, origin, scope))
      continue;
    return true;
  }
  return false;
}

/** Recover only a prior admission whose exact input is still independently reproducible. */
function provenPriorAdmission(
  db: DatabaseSync,
  rows: { row: QueueEvidenceRow; e?: Facts; result?: Facts }[],
  item: Facts,
  scope: Scope,
) {
  const origin = rows.find(({ row }) => row.request_id === item.originRequestId);
  if (
    !origin?.e ||
    item.editedByDeviceId !== undefined ||
    typeof item.input !== "string" ||
    item.requiresAttachments !== false
  )
    return;
  // A reopened old draft cannot use its original wire digest to erase a later committed
  // edit or withdrawal. Old receipts without a reconstructible relationship stay held.
  if (
    rows.some(
      ({ e, row, result }) =>
        (e?.operation === "queue-update" || e?.operation === "queue-delete") &&
        !definitivelyRefusedPriorControl(row, e, result, scope),
    )
  )
    return;
  const envelope = rowEnvelope(origin.row, origin.e);
  if (
    !envelope ||
    !hasLocalEnvelope(envelope) ||
    envelope.deviceId !== item.deviceId ||
    envelope.deviceId !== item.originDeviceId ||
    envelope.sessionId !== scope.sessionId ||
    envelope.workspaceId !== scope.workspaceId ||
    envelope.executionMode !== scope.executionMode
  )
    return;
  const itemId = String(item.id);
  const first = localAdmission(origin.row, envelope, itemId);
  if (
    !id.safeParse(first).success ||
    first?.[14] !== "4" ||
    priorWithdrawalBlocks(db, item, scope, envelope)
  )
    return;
  const { operation, expectedRevision, runtimeBootId, publicInputHash } = origin.e;
  const request = {
    operation,
    sessionId: scope.sessionId,
    requestId: envelope.requestId,
    deviceId: envelope.deviceId,
    runtimeBootId,
    expectedRevision,
    experimentalEnabled: true,
    text: item.input,
    ...(typeof publicInputHash === "string" && { publicInputHash }),
  };
  const encoded =
    operation === "queue-add" && scope.key
      ? claudeCommandFingerprintInput({ ...request, serialQueueTarget: scope.key })
      : operation === "send"
        ? scope.executionMode === "dsh-follower"
          ? stableDshWireValue({ ...request, runtimeBootId: undefined })
          : stableJson(request)
        : undefined;
  if (encoded === undefined || envelope.fingerprint !== controlReceiptFingerprint(encoded)) return;
  const content = inputDigest(item.input, item.requiresAttachments);
  const seal = commitment(
    envelope,
    { kind: "legacy-admission", itemId, inputDigest: content },
    envelope.requestId,
    first,
    envelope.requestId,
    content,
    null,
  );
  return { envelope, row: origin.row, first, content, seal };
}

/** Rebuild the whole path and compare every connected record, including older editions. */
export function readQueuePrivateEvidence(db: DatabaseSync, item: Facts, scope: Scope) {
  return readQueueEvidenceChain(db, item, scope);
}

/** These references reserve an actual attempt. IDs for items and editions are separate. */
export function hasQueueDispatchReference(db: DatabaseSync, requestId: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM managed_commands WHERE request_id<>?1 AND (
      CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.queueTailV1.requestId')=?1 OR
        json_extract(evidence,'$.queuedSubmission.requestId')=?1 OR
        json_extract(evidence,'$.queuedWithdrawal.attemptRequestId')=?1
      END OR CASE WHEN json_valid(result) THEN json_extract(result,'$.queuedSubmission.requestId')=?1 END
    ) LIMIT 1`)
    .get(requestId);
}

// For quota retention only. Verify the dispatch's committed edition without using
// current work or returning any authority to replay a prompt.
export function hasHistoricalAgyQueueDispatch(
  db: DatabaseSync,
  claim: { requestId: string; sessionId: string; deviceId: string | null },
  workspaceId: string,
  witness: unknown,
): boolean {
  const dispatch = dispatchShape.safeParse(witness);
  if (!dispatch.success || !claim.deviceId) return false;
  const { itemId, editionRequestId } = dispatch.data;
  const chain = readQueueEvidenceChain(
    db,
    {
      id: itemId,
      requestId: claim.requestId,
      originRequestId: editionRequestId,
      deviceId: claim.deviceId,
      originDeviceId: claim.deviceId,
    },
    { sessionId: claim.sessionId, workspaceId, executionMode: "antigravity-acp-managed" },
    true,
  );
  return chain.status === "verified" && chain.latestAttempt === claim.requestId;
}

function readQueueEvidenceChain(
  db: DatabaseSync,
  item: Facts,
  scope: Scope,
  historicalQuota = false,
): QueuePrivateEvidence {
  if (typeof item.id !== "string" || typeof item.requestId !== "string") return invalid;
  const itemId = item.id;
  const actualAttempt = item.requestId;
  const rows = relatedRows(db, itemId, item.originRequestId, actualAttempt);
  const decoded = rows.map((row) => ({
    row,
    e: readQueueFact(row.evidence),
    result: readQueueFact(row.result),
  }));
  const versioned = decoded.filter(
    ({ e }) =>
      e &&
      Object.keys(e).some((key) => key.startsWith("queueProofV") || key.startsWith("queueTailV")),
  );
  const priorFormatRow = decoded.find(
    ({ row, e }) => row.request_id === item.originRequestId && e?.queueProofV1 === undefined,
  );
  const prior =
    historicalQuota || !priorFormatRow ? undefined : provenPriorAdmission(db, decoded, item, scope);
  const historicalMigration =
    scope.executionMode === "dsh-follower" && item.dshQueueMigration !== undefined;
  if (!versioned.length && !prior) {
    const hasNewReservation = decoded.some(({ row, result }) => {
      const first = privateQueueFirstAttempt(itemId, row.request_id);
      return queueFact(result?.queuedSubmission)?.requestId === first || actualAttempt === first;
    });
    return historicalMigration && !hasNewReservation && actualAttempt[14] === "4"
      ? preProof
      : invalid;
  }
  const unsealedPriorAttempt =
    prior && decoded.some(({ row }) => row.request_id === actualAttempt && row !== prior.row);
  if (!versioned.length && prior && (actualAttempt !== prior.first || unsealedPriorAttempt)) {
    // The original admission independently authenticates the text. Recompute
    // each old refusal's exact wire request before accepting its random successor.
    // The ownership graph independently checks reverse references to derived IDs.
    return actualAttempt[14] === "4" &&
      (actualAttempt !== prior.first || scope.historicalSettlement) &&
      typeof item.input === "string" &&
      walkDispatchLineage(
        db,
        itemId,
        prior.first,
        actualAttempt,
        scope,
        prior.envelope.deviceId,
        () => {},
        { originalText: item.input },
      )
      ? preProof
      : invalid;
  }
  if (
    versioned.some(({ e }) =>
      Object.keys(e!).some(
        (key) =>
          (key.startsWith("queueProofV") && key !== "queueProofV1") ||
          (key.startsWith("queueTailV") && key !== "queueTailV1"),
      ),
    )
  )
    return invalid;

  const events = [];
  let foundRoot:
    | {
        envelope: Envelope;
        row: QueueEvidenceRow;
        proof: z.infer<typeof rootShape>;
        tail: z.infer<typeof tailShape>;
      }
    | undefined;
  for (const { row, e, result } of decoded) {
    const parsed = proofShape.safeParse(e?.queueProofV1);
    if (!parsed.success) {
      if (row === prior?.row) continue;
      if (
        e?.queueProofV1 !== undefined ||
        e?.queueTailV1 !== undefined ||
        row.request_id === actualAttempt ||
        (queueFact(result?.queuedSubmission)?.id === itemId && result?.accepted !== false) ||
        queueFact(e?.queuedWithdrawal)?.itemId === itemId
      )
        return invalid;
      continue;
    }
    const proof = parsed.data;
    const envelope = rowEnvelope(row, e!);
    if (
      proof.itemId !== itemId ||
      !envelope ||
      envelope.sessionId !== scope.sessionId ||
      envelope.workspaceId !== scope.workspaceId ||
      envelope.executionMode !== scope.executionMode
    )
      return invalid;
    if (proof.kind === "root") {
      const tail = tailShape.safeParse(e!.queueTailV1);
      if (foundRoot || !tail.success) return invalid;
      foundRoot = { envelope, row, proof, tail: tail.data };
    } else {
      if (e!.queueTailV1 !== undefined || !hasLocalEnvelope(envelope)) return invalid;
      events.push({ envelope, row, proof });
    }
  }
  if (foundRoot && prior) return invalid;
  const root = foundRoot?.envelope ?? prior?.envelope;
  if (!root) return invalid;
  const origin = root.requestId;
  const proof = foundRoot?.proof;
  const migration = proof?.migration;
  const priorFormatTail = prior && root.evidence.queueTailV1;
  const startTail = prior && { requestId: origin, digest: prior.seal };
  const priorFormatStart =
    priorFormatTail === undefined ? startTail : tailShape.safeParse(priorFormatTail).data;
  const tail = foundRoot?.tail ?? priorFormatStart;
  let attempt = prior?.first ?? privateQueueFirstAttempt(itemId, origin);
  let editionRequestId = origin;
  let content = proof?.inputDigest ?? migration?.signature ?? prior?.content;
  let latestDigest = proof?.digest ?? prior?.seal;
  let latestRequestId = origin;
  let latestAttempt: string | undefined;
  let lastDispatch: { row: QueueEvidenceRow; envelope: Envelope } | undefined;
  let editor: string | undefined;
  if (
    !tail ||
    !content ||
    !latestDigest ||
    (prior && priorFormatTail === undefined && events.length > 0) ||
    (prior && priorFormatTail !== undefined && events.length === 0)
  )
    return invalid;
  if (proof && foundRoot) {
    const { digest: _rootDigest, ...rootEvent } = proof;
    if (
      (migration
        ? proof.inputDigest !== undefined ||
          (scope.nativeId !== undefined && root.evidence.nativeId !== scope.nativeId)
        : !hasLocalEnvelope(root) ||
          !["send", "queue-add"].includes(String(root.evidence.operation)) ||
          localAdmission(foundRoot.row, root, itemId) !== attempt) ||
      root.deviceId !== item.deviceId ||
      root.deviceId !== item.originDeviceId ||
      commitment(root, rootEvent, origin, attempt, origin, content, null) !== latestDigest
    )
      return invalid;
  }
  const next = new Map(events.map((entry) => [entry.proof.previousRequestId, entry]));
  if (next.size !== events.length) return invalid;
  const seen = new Set([origin]);
  while (true) {
    const event = next.get(latestRequestId);
    if (!event) break;
    const { envelope, row, proof } = event;
    const { digest: _eventDigest, ...payload } = proof;
    if (seen.has(envelope.requestId)) return invalid;
    seen.add(envelope.requestId);
    if (lastDispatch) {
      if (!unwritten(lastDispatch.row, lastDispatch.envelope)) return invalid;
      attempt = replacementDispatchId(itemId, attempt);
      lastDispatch = undefined;
    }
    if (proof.kind === "edit") {
      if (
        envelope.evidence.operation !== "queue-update" ||
        localAdmission(
          row,
          envelope,
          itemId,
          scope.executionMode === "dsh-follower" ? origin : envelope.requestId,
        ) !== attempt
      )
        return invalid;
      const editedContent = migration
        ? digest.safeParse(envelope.evidence.dshQueueEditInput).data
        : proof.inputDigest;
      if (!editedContent || (migration && proof.inputDigest !== undefined)) return invalid;
      content = editedContent;
      editor = envelope.deviceId;
      editionRequestId = envelope.requestId;
    } else if (proof.kind === "dispatch") {
      if (
        envelope.evidence.operation !== "send" ||
        envelope.requestId !== attempt ||
        envelope.deviceId !== root.deviceId ||
        proof.editionRequestId !== editionRequestId
      )
        return invalid;
      lastDispatch = { row, envelope };
      latestAttempt = attempt;
    } else {
      // An observed W is terminal for the original intent, even if the mutable item reappears.
      return invalid;
    }
    if (
      commitment(envelope, payload, origin, attempt, editionRequestId, content, latestDigest) !==
      proof.digest
    )
      return invalid;
    latestRequestId = envelope.requestId;
    latestDigest = proof.digest;
  }
  if (
    seen.size !== events.length + 1 ||
    tail.requestId !== latestRequestId ||
    tail.digest !== latestDigest ||
    (!historicalQuota && editor !== item.editedByDeviceId) ||
    (!migration &&
      item.originRequestId !== editionRequestId &&
      !(scope.executionMode === "dsh-follower" && item.originRequestId === origin)) ||
    (migration && item.originRequestId !== origin) ||
    (actualAttempt !== attempt &&
      (!lastDispatch ||
        !unwritten(lastDispatch.row, lastDispatch.envelope) ||
        actualAttempt !== replacementDispatchId(itemId, attempt))) ||
    (!historicalQuota &&
      !migration &&
      content !== inputDigest(item.input, item.requiresAttachments))
  )
    return invalid;
  return {
    status: "verified",
    root,
    tail,
    editionRequestId,
    latestAttempt,
    migration,
    inputDigest: content,
    ...(prior && { priorFormatRoot: true as const }),
    ...(prior && priorFormatTail === undefined && { unsealedPriorRoot: prior.row }),
  };
}

function advance(db: DatabaseSync, chain: Verified, requestId: string, nextDigest: string) {
  if (chain.unsealedPriorRoot) {
    // Install the first tail with the first event, without inventing an old proof.
    const row = chain.unsealedPriorRoot;
    authorizeQueueEvidenceWrite("tail", chain.root.requestId, row.request_id, [
      row,
      requestId,
      nextDigest,
    ]);
    const changed = db
      .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.queueTailV1',json(?))
      WHERE request_id=? AND session_id=? AND device_id=?
        AND fingerprint=? AND result=? AND evidence=? AND phase='resolved' AND claim_version=1`)
      .run(
        JSON.stringify({ requestId, digest: nextDigest }),
        row.request_id,
        row.session_id,
        row.device_id,
        row.fingerprint,
        row.result,
        row.evidence,
      ).changes;
    if (changed !== 1) throw new Error("control-outcome-unconfirmed");
    return;
  }
  authorizeQueueEvidenceWrite("tail", chain.root.requestId, chain.root.requestId, [
    chain.root,
    chain.tail,
    requestId,
    nextDigest,
  ]);
  const changed = db
    .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.queueTailV1',json(?))
    WHERE request_id=? AND session_id=? AND device_id=? AND CASE WHEN json_valid(evidence) THEN
    json_extract(evidence,'$.queueTailV1.requestId')=? AND json_extract(evidence,'$.queueTailV1.digest')=? END`)
    .run(
      JSON.stringify({ requestId, digest: nextDigest }),
      chain.root.requestId,
      chain.root.sessionId,
      chain.root.deviceId,
      chain.tail.requestId,
      chain.tail.digest,
    ).changes;
  if (changed !== 1) throw new Error("control-outcome-unconfirmed");
}

export function appendQueueProof(
  db: DatabaseSync,
  chain: Verified,
  envelope: Envelope,
  item: Facts,
  kind: "edit" | "dispatch" | "withdraw",
): QueueProof {
  if (
    !hasLocalEnvelope(envelope) ||
    typeof item.id !== "string" ||
    typeof item.requestId !== "string"
  )
    throw new Error("control-outcome-unconfirmed");
  const common = { itemId: item.id, previousRequestId: chain.tail.requestId };
  const content =
    kind === "edit"
      ? chain.migration
        ? digest.parse(envelope.evidence.dshQueueEditInput)
        : inputDigest(item.input, item.requiresAttachments)
      : chain.inputDigest!;
  const edition = kind === "edit" ? envelope.requestId : chain.editionRequestId;
  const event =
    kind === "edit"
      ? ({ ...common, kind, ...(!chain.migration && { inputDigest: content }) } as const)
      : kind === "dispatch"
        ? ({ ...common, kind, editionRequestId: edition } as const)
        : ({
            ...common,
            kind,
            ...(queueFact(envelope.evidence.queuedWithdrawal)
              ? {}
              : {
                  originRequestId: chain.root.requestId,
                  attemptRequestId: item.requestId,
                }),
          } as const);
  const nextDigest = commitment(
    envelope,
    event,
    chain.root.requestId,
    item.requestId,
    edition,
    content,
    chain.tail.digest,
  );
  advance(db, chain, envelope.requestId, nextDigest);
  return { ...event, digest: nextDigest };
}

/** Verify the original chain before publishing any part of the withdrawal. */
export function commitQueueWithdrawalProof(db: DatabaseSync, item: Facts, envelope: Envelope) {
  if (!usesQueuePrivateEvidence(envelope.executionMode)) return;
  const chain = readQueuePrivateEvidence(db, item, envelope);
  if (chain.status !== "verified") throw new Error("control-outcome-unconfirmed");
  const before = personalQueueClaim(db, chain.root.requestId);
  if (!before) throw new Error("control-outcome-unconfirmed");
  const proof = appendQueueProof(db, chain, envelope, item, "withdraw");
  const evidence = {
    ...readQueueFact(before.evidence),
    queueTailV1: { requestId: envelope.requestId, digest: proof.digest },
  };
  return {
    proof,
    reference: {
      rootRequestId: chain.root.requestId,
      requestId: envelope.requestId,
      digest: proof.digest,
    },
    verify(attachment?: { origin: string; marker: Facts }) {
      const after = personalQueueClaim(db, chain.root.requestId);
      const expected =
        attachment?.origin === chain.root.requestId
          ? { ...evidence, queuedSubmission: attachment.marker }
          : evidence;
      if (
        !after ||
        stableJson({ ...after, evidence: readQueueFact(after.evidence) }) !==
          stableJson({ ...before, evidence: expected })
      )
        throw new Error("control-outcome-unconfirmed");
    },
  };
}

export function recordMigratedQueueRoot(
  db: DatabaseSync,
  input: {
    sessionId: string;
    workspaceId: string;
    nativeId: string;
    nativeItemId: string;
    itemId: string;
    originRequestId: string;
    attemptRequestId: string;
    signature: string;
  },
): boolean {
  const {
    sessionId,
    workspaceId,
    nativeId,
    nativeItemId,
    itemId,
    originRequestId,
    attemptRequestId,
    signature,
  } = input;
  const row = db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,result,evidence
    FROM managed_commands WHERE request_id=?`)
    .get(originRequestId) as QueueEvidenceRow | undefined;
  const e = row && readQueueFact(row.evidence);
  const root = row && e && rowEnvelope(row, e);
  if (
    !root ||
    root.sessionId !== sessionId ||
    root.workspaceId !== workspaceId ||
    root.executionMode !== "dsh-follower" ||
    e!.nativeId !== nativeId ||
    e!.operation !== "queue-add" ||
    e!.queueProofV1 !== undefined ||
    e!.queueTailV1 !== undefined ||
    privateQueueFirstAttempt(itemId, originRequestId) !== attemptRequestId
  )
    return false;
  const event = { kind: "root", itemId, migration: { nativeItemId, signature } } as const;
  const seal = commitment(
    root,
    event,
    originRequestId,
    attemptRequestId,
    originRequestId,
    signature,
    null,
  );
  authorizeQueueEvidenceWrite("root", originRequestId, root.requestId, [
    input,
    row!.evidence,
    seal,
  ]);
  const changed = db
    .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,
    '$.queueProofV1',json(?),'$.queueTailV1',json(?)) WHERE request_id=? AND evidence=?`)
    .run(
      JSON.stringify({ ...event, digest: seal }),
      JSON.stringify({ requestId: originRequestId, digest: seal }),
      originRequestId,
      row!.evidence,
    ).changes;
  if (changed !== 1) throw new Error("control-outcome-unconfirmed");
  return true;
}

export type FrozenQueueProof = { tail: z.infer<typeof tailShape>; editionRequestId: string };

export function freezeQueuedProof(
  db: DatabaseSync,
  item: Facts,
  scope: Scope,
): FrozenQueueProof | undefined {
  const chain = readQueuePrivateEvidence(db, item, scope);
  if (chain.status === "invalid") throw new Error("control-outcome-unconfirmed");
  if (chain.status === "verified")
    return { tail: chain.tail, editionRequestId: chain.editionRequestId };
}

export function localQueueEvidenceEnvelope(
  value: Facts,
  workspaceId: string,
  runtimeBootId: string,
  receipt:
    | {
        executionMode: string;
        expectedRevision?: number;
        queuedWithdrawal?: unknown;
        projectAgentLeadCreatedAt?: string | null;
        projectAgentReportRouting?: unknown;
      }
    | undefined,
  migrationEvidence: Facts,
): Facts {
  return {
    operation: value.operation,
    workspaceId,
    executionMode: receipt?.executionMode ?? "claude-managed",
    runtimeBootId,
    ...(receipt?.expectedRevision !== undefined && { expectedRevision: receipt.expectedRevision }),
    ...migrationEvidence,
    ...(receipt?.queuedWithdrawal !== undefined && { queuedWithdrawal: receipt.queuedWithdrawal }),
    ...(receipt?.projectAgentLeadCreatedAt !== undefined && {
      projectAgentLeadCreatedAt: receipt.projectAgentLeadCreatedAt,
      projectAgentReportRouting: receipt.projectAgentReportRouting,
    }),
    ...(typeof value.publicInputHash === "string" && { publicInputHash: value.publicInputHash }),
    ...(typeof value.historyInputHash === "string" && { historyInputHash: value.historyInputHash }),
  };
}

export function localQueueProofWriter(
  db: DatabaseSync,
  before: readonly Facts[],
  sessionId: string,
  workspaceId: string,
  executionMode: string | undefined,
  request: Facts,
) {
  const operation = request.operation;
  const enabled = usesQueuePrivateEvidence(executionMode);
  const original =
    enabled && (operation === "queue-update" || operation === "queue-delete")
      ? before.find((work) => work.id === request.queuedSubmissionId)
      : undefined;
  const nativeId =
    original && queueFact(original.dshQueueMigration)
      ? dshNativeId(db, sessionId, original.originRequestId)
      : undefined;
  const scope = {
    sessionId,
    workspaceId,
    executionMode: executionMode ?? "",
    nativeId,
    key: typeof request.serialQueueTarget === "string" ? request.serialQueueTarget : undefined,
  };
  const chain = original && readQueuePrivateEvidence(db, original, scope);
  const frozen = original && { id: original.id, requestId: original.requestId };
  return (work: readonly Facts[], result: Facts, fingerprint: string, evidence: Facts) => {
    if (!enabled || result.accepted !== true || result.controlOutcome !== "accepted")
      return { evidence: {} };
    const envelope = {
      ...scope,
      requestId: String(request.requestId),
      deviceId: String(request.deviceId),
      fingerprint,
      evidence,
    };
    const submission = queueFact(result.queuedSubmission);
    if (operation === "queue-add" && typeof submission?.requestId === "string") {
      const item = work.find((entry) => entry.id === submission.id);
      if (!item) throw new Error("control-outcome-unconfirmed");
      return { evidence: queueRootEvidence(envelope, item, submission.requestId) };
    }
    if (!frozen || (operation !== "queue-update" && operation !== "queue-delete"))
      return { evidence: {} };
    if (chain?.status !== "verified" || (chain.priorFormatRoot && operation === "queue-update"))
      throw new Error("control-outcome-unconfirmed");
    const item =
      operation === "queue-update" ? work.find((entry) => entry.id === frozen.id) : frozen;
    if (!item) throw new Error("control-outcome-unconfirmed");
    return {
      evidence: {},
      append() {
        const before = personalQueueClaim(db, chain.root.requestId);
        if (!before) throw new Error("control-outcome-unconfirmed");
        const proof = appendQueueProof(
          db,
          chain,
          envelope,
          item,
          operation === "queue-update" ? "edit" : "withdraw",
        );
        const reference = {
          rootRequestId: chain.root.requestId,
          requestId: envelope.requestId,
          digest: proof.digest,
        };
        return {
          proof,
          reference,
          verify() {
            const after = personalQueueClaim(db, chain.root.requestId);
            const evidence = {
              ...readQueueFact(before.evidence),
              queueTailV1: {
                requestId: reference.requestId,
                digest: reference.digest,
              },
            };
            if (
              !after ||
              stableJson({ ...after, evidence: readQueueFact(after.evidence) }) !==
                stableJson({ ...before, evidence })
            )
              throw new Error("control-outcome-unconfirmed");
          },
        };
      },
    };
  };
}

function dshNativeId(db: DatabaseSync, sessionId: string, origin: unknown) {
  if (typeof origin !== "string") return;
  const row = db
    .prepare("SELECT evidence FROM managed_commands WHERE request_id=? AND session_id=?")
    .get(origin, sessionId);
  const nativeId = readQueueFact(typeof row?.evidence === "string" ? row.evidence : null)?.nativeId;
  return typeof nativeId === "string" ? nativeId : undefined;
}

export function scheduledQueueProof(
  db: DatabaseSync,
  scope: Scope & {
    key: string;
    itemId: string;
    frozenProof?: FrozenQueueProof;
  },
  receipt: {
    requestId: string;
    sessionId: string;
    deviceId: string | null;
    fingerprint: string;
    evidence: Facts;
  },
): void {
  const stored = db
    .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
    .get(scope.key);
  const work = readQueueFact(typeof stored?.record === "string" ? stored.record : null)?.work;
  const item =
    Array.isArray(work) && work.map(queueFact).find((entry) => entry?.id === scope.itemId);
  if (!item || item.requestId !== receipt.requestId || !receipt.deviceId)
    throw new Error("control-outcome-unconfirmed");
  const chain = readQueuePrivateEvidence(db, item, scope);
  if (chain.status === "legacy" && !scope.frozenProof) return;
  if (
    chain.status !== "verified" ||
    !scope.frozenProof ||
    scope.frozenProof.editionRequestId !== chain.editionRequestId ||
    scope.frozenProof.tail.requestId !== chain.tail.requestId ||
    scope.frozenProof.tail.digest !== chain.tail.digest
  )
    throw new Error("control-outcome-unconfirmed");
  receipt.evidence.queueProofV1 = appendQueueProof(
    db,
    chain,
    { ...scope, ...receipt, deviceId: receipt.deviceId },
    item,
    "dispatch",
  );
}

export function synchronousQueueRefusalProof(
  db: DatabaseSync,
  item: Facts,
  envelope: Envelope,
): Facts {
  const chain = readQueuePrivateEvidence(db, item, envelope);
  if (chain.status === "legacy") return envelope.evidence;
  if (chain.status !== "verified") throw new Error("control-outcome-unconfirmed");
  return {
    ...envelope.evidence,
    queueProofV1: appendQueueProof(db, chain, envelope, item, "dispatch"),
  };
}

export function updateCommandEvidencePreservingQueue(
  db: DatabaseSync,
  requestId: string,
  evidence: Facts,
  phase: "prepared" | "dispatched",
) {
  const current = db
    .prepare(
      "SELECT request_id,session_id,device_id,fingerprint FROM managed_commands WHERE request_id=? AND phase=?",
    )
    .get(requestId, phase);
  if (typeof current?.request_id !== "string") return 0;
  authorizeQueueEvidenceWrite("retain", requestId, current.request_id, [current, phase, evidence]);
  const value = JSON.stringify(evidence);
  return db
    .prepare(`UPDATE managed_commands SET evidence=
    CASE WHEN json_type(evidence,'$.queueProofV1') IS NOT NULL OR
      json_type(evidence,'$.queueTailV1') IS NOT NULL THEN
        json_patch(json(?), (
          SELECT json_group_object(key, value) FROM json_each(evidence)
          WHERE key IN ('queueProofV1','queueTailV1')
        ))
    ELSE ? END WHERE request_id=? AND phase=?`)
    .run(value, value, requestId, phase).changes;
}
