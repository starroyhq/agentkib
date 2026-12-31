import { withManagedLedgerReader } from "../../managed-ledger";
import { captureLeadReadAuthority } from "../../orchestration/role-changes";
import type { DatabaseSync } from "node:sqlite";
import { readRecordedWorkerDispatch } from "../../orchestration/worker-dispatch-ledger";
import { hasAgyQueuedReport } from "../../orchestration/agy-report-custody";
import { hasWorkerReportRequest } from "../../worker-report-ledger";
import type { ScheduledQueueTerminalSource } from "../../sessions/control-claim-observation";
import { readQueuePrivateEvidence } from "../../sessions/queue-private-evidence";
import { serialQueueKey } from "../../sessions/serial-queue-requests";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { isRecord } from "./antigravity-frame-value";
import type { AntigravityRunnerRecord, AntigravityTarget } from "./session-target";
import { exactBindingLease } from "./upgrade-command-proof";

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

function matchesQuotaCommandOrigin(
  db: DatabaseSync,
  claim: OriginalClaim,
  origin: QuotaOrigin,
  evidence: Facts,
  snapshot: unknown,
  result: Facts,
): boolean {
  const { binding, nativeId, workspaceId, physicalLibrary, runtimeBootId } = origin;
  const bindingProof = evidence.agyLease;
  if (
    !isRecord(bindingProof) ||
    !isRecord(snapshot) ||
    !isRecord(snapshot.targetIdentity) ||
    evidence.executionMode !== "antigravity-acp-managed" ||
    evidence.fingerprint !== claim.fingerprint ||
    evidence.workspaceId !== workspaceId ||
    evidence.nativeId !== nativeId ||
    evidence.cliDatabaseIdentity !== physicalLibrary ||
    evidence.runtimeBootId !== runtimeBootId ||
    result.requestId !== claim.requestId ||
    result.sessionId !== binding.sessionId ||
    result.runtimeBootId !== runtimeBootId ||
    snapshot.version !== 1 ||
    snapshot.operation !== evidence.operation ||
    snapshot.requestId !== claim.requestId ||
    snapshot.attemptId !== claim.requestId ||
    snapshot.intentId !== claim.requestId ||
    snapshot.fingerprint !== claim.fingerprint ||
    snapshot.deviceId !== claim.deviceId ||
    snapshot.workspaceId !== workspaceId ||
    snapshot.sessionId !== claim.sessionId ||
    snapshot.runtimeBootId !== runtimeBootId ||
    snapshot.targetIdentity.sessionId !== claim.sessionId ||
    snapshot.targetIdentity.deviceId !== claim.deviceId ||
    snapshot.targetIdentity.workspaceId !== workspaceId ||
    snapshot.targetIdentity.runtimeBootId !== runtimeBootId
  )
    return false;
  if (evidence.operation === "create")
    return (
      claim.sessionId === `antigravity-create:${claim.requestId}` &&
      evidence.agyCreateSessionId === binding.sessionId &&
      result.nativeId === nativeId &&
      result.workspaceId === workspaceId &&
      snapshot.source === "antigravity-managed-create" &&
      snapshot.text !== null &&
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
    evidence.operation === "send" &&
    claim.sessionId === binding.sessionId &&
    evidence.requestId === claim.requestId &&
    evidence.deviceId === claim.deviceId &&
    evidence.sessionId === binding.sessionId &&
    snapshot.source === "antigravity-managed-control" &&
    snapshot.targetIdentity.nativeId === nativeId &&
    snapshot.targetIdentity.physicalLibraryIdentity === physicalLibrary &&
    isRecord(leaseGeneration) &&
    leaseGeneration.bindingHostId === binding.hostId &&
    leaseGeneration.slotId === bindingProof.slotId &&
    leaseGeneration.leaseEpoch === bindingProof.leaseEpoch
  );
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
      fingerprint, evidence, result, submitted_intent_snapshot AS snapshot
      FROM managed_commands WHERE request_id=? AND claim_version=1
      AND json_extract(evidence,'$.agyPromptTerminal.outcome')='usage-limit'
      AND json_extract(evidence,'$.agyPromptTerminal.at')=?
      AND json_extract(evidence,'$.agyPromptTerminal.rpcId')=?
      AND json_extract(evidence,'$.agyPromptTerminal.quota.attachmentGeneration')=?
      AND json_extract(evidence,'$.agyPromptTerminal.quota.kind')=?`)
    .get(quota.requestId, quota.savedAt, quota.rpcId, quota.attachmentGeneration, quota.kind) as
    | (OriginalClaim & { evidence: string; result: string | null; snapshot: string | null })
    | undefined;
  if (!claim?.result || !claim.snapshot) return false;
  const evidence: unknown = JSON.parse(claim.evidence);
  const result: unknown = JSON.parse(claim.result);
  if (!isRecord(evidence) || !isRecord(result)) return false;
  // A restart may retire the original lease. Check the historical bind and boot
  // against the stored claim and immutable submission, never the current lease.
  const runtimeBootId = evidence.runtimeBootId;
  return (
    typeof runtimeBootId === "string" &&
    !!runtimeBootId &&
    exactBindingLease(evidence, target.binding) &&
    matchesQuotaCommandOrigin(
      db,
      claim,
      { ...target, runtimeBootId },
      evidence,
      JSON.parse(claim.snapshot),
      result,
    )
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
    result.accepted !== true ||
    !matchesQuotaCommandOrigin(
      db,
      claim,
      { binding, nativeId, workspaceId, physicalLibrary, runtimeBootId },
      evidence,
      snapshot,
      result,
    )
  )
    return false;
  if (evidence.operation === "create") return true;
  if (authority?.requestId !== claim.requestId || !authority.current(db)) return false;
  if (evidence.serialQueueBound !== true)
    return evidence.queueProofV1 === undefined && result.completed !== true;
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
  if (!queuedTerminal || queuedTerminal.key !== key) return false;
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
    result.completed !== true &&
    chain.status === "verified" &&
    chain.latestAttempt === claim.requestId
  );
}
