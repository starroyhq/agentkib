import { withManagedLedgerReader } from "../../managed-ledger";
import { captureLeadReadAuthority } from "../../orchestration/role-changes";
import type { DatabaseSync } from "node:sqlite";
import { readRecordedWorkerDispatch } from "../../orchestration/worker-dispatch-ledger";
import { hasAgyQueuedReport } from "../../orchestration/agy-report-custody";
import { hasWorkerReportRequest } from "../../worker-report-ledger";
import type { ScheduledQueueTerminalSource } from "../../sessions/control-claim-observation";
import {
  hasHistoricalAgyQueueDispatch,
  hasQueueDispatchReference,
  readQueuePrivateEvidence,
} from "../../sessions/queue-private-evidence";
import { serialQueueKey } from "../../sessions/serial-queue-requests";
import { readSharedSlotLeaseForSlot } from "../../sessions/shared-slot-leases";
import { submittedIntentSnapshotIsProven } from "../../managed/submitted-intent-replay";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isRecord } from "./antigravity-frame-value";
import type { AntigravityRunnerRecord, AntigravityTarget } from "./session-target";
import { exactBindingLease } from "./upgrade-command-proof";
import {
  antigravityQuotaTerminal,
  isRetainedAntigravityQuotaTerminal,
  type QuotaLedgerState,
} from "./quota-terminal-state";

type Facts = Record<string, unknown>;
type OriginalClaim = {
  requestId: string;
  sessionId: string;
  deviceId: string | null;
  fingerprint: string;
};

function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function quotaAssignments(db: DatabaseSync, sessionId: string) {
  return hasTable(db, "orchestration_leads")
    ? db
        .prepare(
          `SELECT lead.session_id AS leadId, json_extract(lead.record,'$.deviceId') AS deviceId,
      json_extract(lead.record,'$.reason') AS pauseReason,
      json_extract(lead.record,'$.createdAt') AS leadGeneration,
      json_extract(lead.record,'$.scope') AS leadScope,
      json_extract(lane.value,'$.id') AS laneId, json_extract(lane.value,'$.workspaceId') AS workspaceId
      FROM orchestration_leads lead, json_each(lead.record,'$.lanes') lane
      WHERE lane.type='object' AND json_extract(lane.value,'$.sessionId')=? LIMIT 2`,
        )
        .all(sessionId)
    : [];
}

function recordedQuotaDispatch(
  db: DatabaseSync,
  dataDir: string,
  sessionId: string,
  workspaceId: string,
  deviceId: string | null,
  dispatchId: string,
  assignments: ReturnType<typeof quotaAssignments>,
) {
  const [current] = assignments;
  if (
    assignments.length !== 1 ||
    typeof current?.leadId !== "string" ||
    typeof current.laneId !== "string" ||
    typeof current.deviceId !== "string" ||
    current.deviceId !== deviceId ||
    current.workspaceId !== workspaceId ||
    current.pauseReason === "authorization-changed"
  )
    return;
  return readRecordedWorkerDispatch(
    dataDir,
    {
      sessionId: current.leadId,
      deviceId: current.deviceId,
    },
    { id: current.laneId, sessionId: sessionId, workspaceId },
    dispatchId,
    db,
  );
}

export type AntigravityQuotaSendSource = "personal" | "worker" | "report";

type DispatchTarget = Pick<OriginalClaim, "requestId" | "sessionId" | "deviceId"> & {
  workspaceId: string;
};
type Operator = { kind: "personal" } | { kind: "worker"; leadId: string; identity: string };

export type AntigravityQuotaAuthority = {
  requestId: string;
  kind: Operator["kind"];
  current(snapshot?: DatabaseSync): boolean;
};

function quotaOperator(
  db: DatabaseSync,
  dataDir: string,
  target: DispatchTarget,
  source: AntigravityQuotaSendSource | undefined,
  queue?: ScheduledQueueTerminalSource,
): Operator | undefined {
  const { requestId, sessionId, deviceId, workspaceId } = target;
  const origin = queue?.originRequestId ?? requestId;
  if (
    (!queue && source !== "personal" && source !== "worker") ||
    (queue && !queue.originRequestId) ||
    hasWorkerReportRequest(db, sessionId, origin) ||
    (queue && hasAgyQueuedReport(db, sessionId, queue.id, origin))
  )
    return;
  const assignments = quotaAssignments(db, sessionId);
  const workerDispatch =
    hasTable(db, "worker_dispatches") &&
    db.prepare("SELECT 1 FROM worker_dispatches WHERE request_id=?").get(origin);
  if (!workerDispatch)
    return assignments.length === 0 &&
      !queue?.workerTaskRequestId &&
      (queue || source === "personal")
      ? { kind: "personal" }
      : undefined;
  if (
    (!queue && source !== "worker") ||
    (queue?.workerTaskRequestId && queue.workerTaskRequestId !== origin)
  )
    return;
  const [assignment] = assignments;
  if (typeof assignment?.leadId !== "string" || typeof assignment.leadGeneration !== "string")
    return;
  const recorded = recordedQuotaDispatch(
    db,
    dataDir,
    sessionId,
    workspaceId,
    deviceId,
    origin,
    assignments,
  );
  if (
    !recorded ||
    (queue
      ? recorded.operation !== "queue-add" ||
        recorded.item?.id !== queue.id ||
        recorded.item.sessionId !== sessionId
      : recorded.operation !== "send")
  )
    return;
  return {
    kind: "worker",
    leadId: assignment.leadId,
    identity: JSON.stringify([
      assignment.leadId,
      assignment.leadGeneration,
      assignment.laneId,
      assignment.deviceId,
      assignment.workspaceId,
      assignment.leadScope,
      origin,
    ]),
  };
}

/** Capture the route while the actual native write still owns the dispatch and queue edition. */
export function captureAntigravityQuotaAuthority(
  dataDir: string,
  target: DispatchTarget,
  source: AntigravityQuotaSendSource | undefined,
  verifySource: () => boolean,
  queue?: ScheduledQueueTerminalSource,
): AntigravityQuotaAuthority | undefined {
  try {
    const read = (db: DatabaseSync) => quotaOperator(db, dataDir, target, source, queue);
    const original = withManagedLedgerReader(dataDir, read, "no-wait");
    if (!original || !verifySource()) return;
    const authorized =
      original.kind === "worker" && captureLeadReadAuthority(dataDir, original.leadId);
    return {
      requestId: target.requestId,
      kind: original.kind,
      current(snapshot) {
        try {
          const current = snapshot
            ? read(snapshot)
            : withManagedLedgerReader(dataDir, read, "no-wait");
          return (
            current?.kind === original.kind &&
            (original.kind === "personal" ||
              (current.kind === "worker" &&
                current.identity === original.identity &&
                !!authorized &&
                authorized())) &&
            verifySource()
          );
        } catch {
          return false;
        }
      },
    };
  } catch {
    return;
  }
}

type QuotaOrigin = Pick<AntigravityTarget, "nativeId" | "workspaceId"> & {
  binding: ManagedBinding;
  physicalLibrary: string;
  runtimeBootId: string;
};

function matchesFields(record: Facts, expected: Facts, allowMissing = false) {
  return Object.entries(expected).every(
    ([key, value]) => record[key] === value || (allowMissing && record[key] === undefined),
  );
}

/** The terminal writer fills the canonical identities. Only its input may be sparse. */
function matchesQuotaReceipt(
  result: Facts,
  claim: OriginalClaim,
  origin: QuotaOrigin,
  operation: "create" | "send",
  bindingProof: Facts,
  stage: "before-terminal" | "historical",
) {
  const { binding, runtimeBootId, nativeId, workspaceId, physicalLibrary } = origin;
  const create = operation === "create";
  if (
    (stage === "before-terminal" && result.status === "not-dispatched") ||
    !matchesFields(result, {
      requestId: claim.requestId,
      sessionId: binding.sessionId,
      runtimeBootId,
      ...(create && { requestFingerprint: claim.fingerprint, nativeId, workspaceId }),
    }) ||
    !matchesFields(
      result,
      {
        deviceId: claim.deviceId,
        operation,
        fingerprint: claim.fingerprint,
        nativeId,
        workspaceId,
        cliDatabaseIdentity: physicalLibrary,
      },
      stage === "before-terminal",
    ) ||
    !matchesFields(
      result,
      {
        requestFingerprint: claim.fingerprint,
        executionMode: create ? "acp-managed" : "antigravity-acp-managed",
        ...(create && { agyFirstPromptWritten: true }),
      },
      true,
    )
  )
    return false;
  const receiptLease = result.agyLease;
  return (
    receiptLease === undefined ||
    (isRecord(receiptLease) &&
      matchesFields(receiptLease, {
        bindingHostId: bindingProof.bindingHostId,
        slotId: bindingProof.slotId,
        hostInstanceId: bindingProof.hostInstanceId,
        leaseEpoch: bindingProof.leaseEpoch,
      }) &&
      matchesFields(receiptLease, { bindingCreatedAt: binding.createdAt }, true))
  );
}

function matchesHistoricalQuotaLease(db: DatabaseSync, evidence: Facts, binding: ManagedBinding) {
  const proof = evidence.agyLease;
  if (
    binding.storageScope !== "shared-slot" ||
    !binding.slotId ||
    !isRecord(proof) ||
    !exactBindingLease(evidence, binding)
  )
    return false;
  const latest = readSharedSlotLeaseForSlot(db, binding.slotId);
  if (!latest) return false;
  // The lease ledger keeps only the most recent epoch per auth root.
  // A surviving same-epoch row must still corroborate the actual writer.
  return (
    latest.leaseEpoch > Number(proof.leaseEpoch) ||
    (latest.leaseEpoch === proof.leaseEpoch &&
      latest.slotId === proof.slotId &&
      latest.bindingHostId === proof.bindingHostId &&
      latest.hostInstanceId === proof.hostInstanceId &&
      latest.process !== null)
  );
}

function matchesQuotaCommandOrigin(
  db: DatabaseSync,
  claim: OriginalClaim,
  origin: QuotaOrigin,
  evidence: Facts,
  snapshot: unknown,
  result: Facts,
  stage: "before-terminal" | "historical",
): boolean {
  const { binding, nativeId, workspaceId, physicalLibrary, runtimeBootId } = origin;
  const operation = evidence.operation;
  const bindingProof = evidence.agyLease;
  if (
    (operation !== "create" && operation !== "send") ||
    !isRecord(bindingProof) ||
    !claim.deviceId ||
    !claim.fingerprint ||
    !isRecord(snapshot) ||
    !submittedIntentSnapshotIsProven(snapshot) ||
    !isRecord(snapshot.targetIdentity) ||
    !matchesFields(evidence, {
      executionMode: "antigravity-acp-managed",
      fingerprint: claim.fingerprint,
      workspaceId,
      nativeId,
      cliDatabaseIdentity: physicalLibrary,
      runtimeBootId,
    }) ||
    !matchesFields(snapshot, {
      operation,
      requestId: claim.requestId,
      attemptId: claim.requestId,
      intentId: claim.requestId,
      fingerprint: claim.fingerprint,
      deviceId: claim.deviceId,
      workspaceId,
      sessionId: claim.sessionId,
      runtimeBootId,
    }) ||
    !matchesFields(snapshot.targetIdentity, {
      sessionId: claim.sessionId,
      deviceId: claim.deviceId,
      workspaceId,
      runtimeBootId,
    }) ||
    !matchesQuotaReceipt(result, claim, origin, operation, bindingProof, stage)
  )
    return false;
  if (operation === "create")
    return (
      claim.sessionId === `antigravity-create:${claim.requestId}` &&
      evidence.agyCreateSessionId === binding.sessionId &&
      evidence.serialQueueBound === undefined &&
      evidence.queueProofV1 === undefined &&
      matchesFields(
        evidence,
        {
          agyFirstPromptWritten: true,
          requestId: claim.requestId,
          sessionId: claim.sessionId,
          deviceId: claim.deviceId,
        },
        true,
      ) &&
      snapshot.source === "antigravity-managed-create" &&
      snapshot.productionEntry === "session-provider.create" &&
      typeof snapshot.text === "string" &&
      matchesFields(snapshot.targetIdentity, {
        nativeId: null,
        physicalLibraryIdentity: null,
        leaseGeneration: null,
      }) &&
      db
        .prepare(`SELECT 1 FROM managed_session_origins
        WHERE session_id=? AND create_request_id=? AND native_id=? AND device_id=? AND workspace_id=?
        AND runtime_boot_id=? AND cli_database_identity=? AND request_fingerprint=? AND claim_id=?
        AND origin_state='accepted-completed'`)
        .get(
          binding.sessionId,
          claim.requestId,
          nativeId,
          claim.deviceId,
          workspaceId,
          runtimeBootId,
          physicalLibrary,
          claim.fingerprint,
          claim.sessionId,
        ) !== undefined
    );
  const leaseGeneration = snapshot.targetIdentity.leaseGeneration;
  return (
    claim.sessionId === binding.sessionId &&
    evidence.requestId === claim.requestId &&
    evidence.deviceId === claim.deviceId &&
    evidence.sessionId === binding.sessionId &&
    evidence.agyCreateSessionId === undefined &&
    (evidence.serialQueueBound === undefined || evidence.serialQueueBound === true) &&
    snapshot.source === "antigravity-managed-control" &&
    snapshot.productionEntry === "session-provider.control" &&
    snapshot.targetIdentity.nativeId === nativeId &&
    snapshot.targetIdentity.physicalLibraryIdentity === physicalLibrary &&
    isRecord(leaseGeneration) &&
    leaseGeneration.bindingHostId === binding.hostId &&
    leaseGeneration.slotId === bindingProof.slotId &&
    leaseGeneration.leaseEpoch === bindingProof.leaseEpoch
  );
}

function matchesQuotaDispatch(
  db: DatabaseSync,
  claim: OriginalClaim,
  workspaceId: string,
  evidence: Facts,
  observedQueue?: boolean,
) {
  const queued = evidence.serialQueueBound === true;
  if (observedQueue !== undefined && observedQueue !== queued) return false;
  return queued
    ? hasHistoricalAgyQueueDispatch(db, claim, workspaceId, evidence.queueProofV1)
    : evidence.queueProofV1 === undefined && !hasQueueDispatchReference(db, claim.requestId);
}

export function verifiesHistoricalAntigravityQuota(
  db: DatabaseSync,
  target: Omit<QuotaOrigin, "runtimeBootId">,
  quota: {
    requestId: string;
    rpcId: string;
    attachmentGeneration: number;
    kind: string;
    savedAt: number;
  },
): boolean {
  const claim = db
    .prepare(`SELECT request_id AS requestId, session_id AS sessionId, device_id AS deviceId,
      fingerprint,evidence,result,submitted_intent_snapshot AS snapshot,
      phase,ledger_row_state,preservation_state,settlement_state
      FROM managed_commands WHERE request_id=? AND claim_version=1`)
    .get(quota.requestId) as
    | (OriginalClaim &
        QuotaLedgerState & { evidence: string; result: string | null; snapshot: string | null })
    | undefined;
  if (!claim?.result || !claim.snapshot) return false;
  const evidence: unknown = JSON.parse(claim.evidence);
  const result: unknown = JSON.parse(claim.result);
  if (
    !isRecord(evidence) ||
    !isRecord(result) ||
    !isRetainedAntigravityQuotaTerminal(claim, result)
  )
    return false;
  const terminal = antigravityQuotaTerminal.safeParse(evidence.agyPromptTerminal);
  if (
    !terminal.success ||
    terminal.data.at !== quota.savedAt ||
    terminal.data.rpcId !== quota.rpcId ||
    terminal.data.quota.kind !== quota.kind ||
    terminal.data.quota.attachmentGeneration !== quota.attachmentGeneration
  )
    return false;
  // A restart may retire the original lease. Check the historical bind and boot
  // against the stored claim and immutable submission, never the current lease.
  const runtimeBootId = evidence.runtimeBootId;
  return (
    typeof runtimeBootId === "string" &&
    !!runtimeBootId &&
    matchesHistoricalQuotaLease(db, evidence, target.binding) &&
    matchesQuotaCommandOrigin(
      db,
      claim,
      { ...target, runtimeBootId },
      evidence,
      JSON.parse(claim.snapshot),
      result,
      "historical",
    ) &&
    (evidence.operation === "create" ||
      matchesQuotaDispatch(db, claim, target.workspaceId, evidence))
  );
}

export function isOwnedAntigravityQuotaTerminal(
  db: DatabaseSync,
  claim: OriginalClaim,
  target: AntigravityRunnerRecord,
  evidence: Facts,
  snapshot: unknown,
  result: Facts,
  runtimeBootId: string | undefined,
  authority?: AntigravityQuotaAuthority,
  queuedTerminal?: ScheduledQueueTerminalSource,
): boolean {
  const { binding, runner, workspaceId, nativeId, idleCliVersion } = target;
  const lease = runner.sharedLease;
  const bindingProof = evidence.agyLease;
  const physicalLibrary = idleCliVersion.cliDatabaseIdentity;
  if (
    !binding ||
    !lease ||
    !isRecord(bindingProof) ||
    !physicalLibrary ||
    !runtimeBootId ||
    evidence.agyPromptTerminal !== undefined ||
    bindingProof.bindingHostId !== binding.hostId ||
    bindingProof.bindingCreatedAt !== binding.createdAt ||
    bindingProof.slotId !== binding.slotId ||
    bindingProof.slotId !== lease.slotId ||
    bindingProof.leaseEpoch !== lease.leaseEpoch ||
    bindingProof.hostInstanceId !== lease.hostInstanceId ||
    lease.bindingHostId !== binding.hostId ||
    !matchesQuotaCommandOrigin(
      db,
      claim,
      { binding, nativeId, workspaceId, physicalLibrary, runtimeBootId },
      evidence,
      snapshot,
      result,
      "before-terminal",
    )
  )
    return false;
  if (evidence.operation === "create") return true;
  if (
    authority?.requestId !== claim.requestId ||
    !authority.current(db) ||
    !matchesQuotaDispatch(db, claim, workspaceId, evidence, queuedTerminal !== undefined)
  )
    return false;
  if (!queuedTerminal) return true;
  // The serial queue key uses the catalog ID, while the prompt proof above
  // uses the provider's native ID.
  const queueScope = {
    sessionId: binding.sessionId,
    agent: "antigravity",
    workspaceId,
    nativeId: binding.sessionId,
    executionMode: "antigravity-acp-managed",
  };
  const key = serialQueueKey(binding.sessionId, queueScope);
  if (queuedTerminal.key !== key) return false;
  const row = db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key);
  if (typeof row?.record !== "string") return false;
  const state: unknown = JSON.parse(row.record);
  if (!isRecord(state) || !Array.isArray(state.work) || state.bootId !== runtimeBootId)
    return false;
  const candidates = state.work.filter(
    (item) =>
      isRecord(item) &&
      item.kind === "queue" &&
      item.requestId === claim.requestId &&
      item.deviceId === claim.deviceId,
  );
  if (candidates.length !== 1) return false;
  const [item] = candidates;
  if (
    item.id !== queuedTerminal.id ||
    item.originRequestId !== queuedTerminal.originRequestId ||
    item.dispatchedAt !== queuedTerminal.dispatchedAt ||
    item.withdrawnBy !== undefined ||
    item.requiresAttachments !== queuedTerminal.requiresAttachments ||
    !["dispatched", "unknown", "succeeded"].includes(String(item.status))
  )
    return false;
  // The accepted queue projection may redact its input. The frozen edition is
  // from the actual dispatch transaction and the proof chain is still re-read.
  const chain = readQueuePrivateEvidence(
    db,
    { ...item, input: queuedTerminal.input },
    {
      ...queueScope,
      key,
    },
  );
  return (
    chain.status === "verified" &&
    // Compatibility: Only restart-verifiable queue editions can own an AGY quota terminal.
    !chain.priorFormatRoot &&
    chain.latestAttempt === claim.requestId
  );
}
