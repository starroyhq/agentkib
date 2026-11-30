import { lstatSync } from "node:fs";
import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  managedSessionHasPendingCommands,
  notifyManagedCommandResolution,
  openManagedLedger,
  readPendingManagedCommands,
  withManagedLedgerReader,
  type UnknownManagedCommands,
} from "../../managed-ledger";
import type { UsageLimitHit } from "../../usage-limit";
import {
  claudeInputReadBytesAvailable,
  createClaudeInputReadBudget,
  readClaudeDeliveredInputs,
  readClaudeInputDelivery,
} from "./claude-input-delivery";
import type { bindControlReceipt } from "../../sessions/control-receipts";
import { claudeCommandKind } from "./claude-receipt-scope";
import { coldClaudeHandoverTurn, settledClaudeSnapshot } from "./claude-execution";
import { terminationCodeOf } from "./claude-frame-policy";
import { validClaudeDeviceId, type ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeRunnerSnapshot } from "./claude-managed-runner";
import { uuidPattern } from "./claude-quit-evidence";
import {
  readClaudeManagedCompletion,
  readClaudeManagedFailure,
} from "./claude-terminal-turn-evidence";
import { sameClaudeTranscript } from "./claude-transcript-proof";
import { restrictClaudeLiveControls } from "./claude-reconciliation-state";

const CLAUDE_RECEIPT_READ_TIMEOUT_MS = 2_000;

export function readClaudeReconcileRequest(value: Record<string, unknown>, bootId: string) {
  const { requestId, deviceId, expectedRevision } = value;
  const end = value.endOwnedProcess === true;
  const allowed = new Set([
    "operation",
    "sessionId",
    "requestId",
    "deviceId",
    "endOwnedProcess",
    "runtimeBootId",
    "expectedRevision",
  ]);
  if (
    !validClaudeDeviceId(deviceId) ||
    typeof requestId !== "string" ||
    !uuidPattern.test(requestId) ||
    (value.endOwnedProcess !== undefined && !end) ||
    (end && (value.runtimeBootId !== bootId || !Number.isSafeInteger(expectedRevision))) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-reconcile");
  return {
    requestId,
    deviceId,
    end,
    expectedRevision: end ? (expectedRevision as number) : undefined,
  };
}

export const ORPHANED_CLAUDE_COMMAND = "orphaned-claude-command";

export function claudeRecoveredFailure(limit?: UsageLimitHit) {
  return {
    success: false,
    usage: null,
    usageLimit: limit && (limit.resetsAt === null || limit.resetsAt > Date.now()) ? limit : null,
    autoContinue: false,
  };
}

/** An idle runner can still carry the previous request's result after a failed write. */
export function completedClaudeRunnerTurn(snapshot: ClaudeRunnerSnapshot): boolean {
  const { status, turnId, terminalResult, lastOutcome, exitedForegroundTurnId } = snapshot;
  if (!turnId || exitedForegroundTurnId === turnId) return false;
  if (terminalResult) return terminalResult.turnId === turnId;
  return status === "idle" && lastOutcome === "cancelled";
}

export function unresolvedClaudeRunnerTurn(snapshot: ClaudeRunnerSnapshot): string | undefined {
  if (snapshot.exitedForegroundTurnId) return snapshot.exitedForegroundTurnId;
  if (snapshot.status === "outcome-unknown" && snapshot.terminalResult?.turnId !== snapshot.turnId)
    return snapshot.turnId;
}

const legacyForegroundResult =
  /^claude-protocol-violation: Claude result with unresolved foreground tasks(?: \(Claude Code [\d.]+, newer than the [\d.]+ AgentKib verified\))?$/;

function endedForegroundTurn(record: ClaudeRecord): string | undefined {
  const { snapshot } = record;
  if (record.released || record.fresh) return;
  // Owned-tree exit is independent of whether a queued steer ever began.
  const pendingSteer = Array.isArray(snapshot.pendingSteeringIds)
    ? snapshot.pendingSteeringIds
    : [];
  const exited = snapshot.exitedForegroundTurnId;
  if (
    (snapshot.status === "idle" || snapshot.status === "outcome-unknown") &&
    typeof exited === "string" &&
    uuidPattern.test(exited) &&
    !pendingSteer.includes(exited) &&
    !confirmedSteeringInputs(record)?.includes(exited)
  )
    return exited;
  if (pendingSteer.length) return;
  const id =
    typeof snapshot.reason === "string" &&
    legacyForegroundResult.test(snapshot.reason) &&
    snapshot.status === "outcome-unknown"
      ? snapshot.turnId
      : undefined;
  return typeof id === "string" && uuidPattern.test(id) ? id : undefined;
}

/** The runner records this only after the owned process tree has stopped. */
export type ClaudeSteeringRecovery = { version: 1; inputIds: string[] };

export function claudeSteeringCompletionPending(record: ClaudeRecord | null, requestId: string) {
  const pending = record?.snapshot.pendingSteeringIds;
  return Array.isArray(pending) && pending.includes(requestId);
}

function verifiedHandoverCandidate(record: ClaudeRecord | null): string | undefined {
  const ids = record?.snapshot.pendingSteeringIds;
  if (!Array.isArray(ids) || ids.length === 0) return coldClaudeHandoverTurn(record);
}

function confirmedSteeringInputs(record: ClaudeRecord | null): string[] | undefined {
  if (record?.snapshot.status !== "outcome-unknown") return;
  const { steeringRecovery, pendingSteeringIds, reason } = record.snapshot;
  if (
    (terminationCodeOf(reason) !== "claude-unrequested-turn" &&
      reason !== "claude-steering-start-unconfirmed") ||
    !steeringRecovery ||
    typeof steeringRecovery !== "object" ||
    !("version" in steeringRecovery) ||
    steeringRecovery.version !== 1 ||
    !("inputIds" in steeringRecovery)
  )
    return;
  const ids = steeringRecovery.inputIds;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((id): id is string => typeof id === "string" && uuidPattern.test(id)) ||
    new Set(ids).size !== ids.length ||
    !Array.isArray(pendingSteeringIds) ||
    pendingSteeringIds.length !== ids.length ||
    ids.some((id) => !pendingSteeringIds.includes(id) || record.completedRequests.includes(id))
  )
    return;
  return ids;
}

/** Windows can verify existing steering receipts without launching a managed session. */
export function supportsClaudeReconcile(record: ClaudeRecord | null): boolean {
  return (
    process.platform === "darwin" ||
    process.platform === "linux" ||
    (process.platform === "win32" &&
      record?.released === false &&
      record.fresh === false &&
      confirmedSteeringInputs(record) !== undefined)
  );
}

export function claudeReconcileBlockReason(record: ClaudeRecord | null, orphaned = false) {
  const reason = record?.snapshot.reason;
  if (typeof reason === "string" && reason.startsWith("Claude process cleanup unconfirmed"))
    return REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable;
  return orphaned || confirmedSteeringInputs(record) || verifiedHandoverCandidate(record)
    ? null
    : terminationCodeOf(reason);
}

type PendingCommand = {
  request_id: string;
  phase: string;
  evidence: string | null;
  result: string | null;
};

function orphanedCommand(sessionId: string, requestId: string) {
  return JSON.stringify({
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
    reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    recovery: ORPHANED_CLAUDE_COMMAND,
    requestId,
    sessionId,
  });
}

// Validate the persisted claim and its current acknowledgement, including the
// already-written result when a retry follows a failure to save the snapshot.
const provenSteeringClaim = `session_id=? AND request_id=?
  AND CASE WHEN json_valid(evidence) THEN
        json_extract(evidence,'$.operation') IN ('steer','queue-steer')
        AND json_extract(evidence,'$.workspaceId')=?
        AND json_extract(evidence,'$.executionMode')='claude-managed'
      ELSE 0 END
  AND ((? AND phase='dispatched' AND result IS NULL)
    OR (phase='resolved' AND CASE WHEN json_valid(result) THEN
          (json_type(result,'$.accepted')='true'
            AND json_extract(result,'$.requestId')=request_id
            AND json_extract(result,'$.sessionId')=session_id
            AND COALESCE(json_extract(result,'$.controlOutcome'),'accepted')='accepted'
            AND json_type(result,'$.completed')='false'
            AND COALESCE(json_type(result,'$.completionObserved'),'false')='false')
          OR result=?
        ELSE 0 END))`;

function hasProvenClaudeSteeringReceipts(dataDir: string, record: ClaudeRecord): boolean {
  const ids = confirmedSteeringInputs(record);
  if (!ids) return false;
  try {
    return (
      withManagedLedgerReader(dataDir, (database) => {
        const lookup = database.prepare(
          `SELECT 1 FROM managed_commands WHERE ${provenSteeringClaim}`,
        );
        return ids.every((id) =>
          lookup.get(record.id, id, record.workspaceId, 1, orphanedCommand(record.id, id)),
        );
      }) === true
    );
  } catch {
    return false;
  }
}

export function hasPendingClaudeSteeringRecovery(dataDir: string, record: ClaudeRecord | null) {
  return !!record && hasProvenClaudeSteeringReceipts(dataDir, record);
}

export function claudeReconcileUnavailableReason(
  dataDir: string,
  record: ClaudeRecord | null,
  orphaned = false,
) {
  if (!supportsClaudeReconcile(record)) return REMOTE_ERROR_CODES.platformUnsupported;
  if (!record || record.released) return null;
  if (process.platform === "win32" && !hasProvenClaudeSteeringReceipts(dataDir, record))
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  return claudeReconcileBlockReason(record, orphaned);
}

export function hasOtherPendingClaudeReceipts(
  dataDir: string,
  sessionId: string,
  reconcileId: string,
): boolean {
  if (process.platform !== "win32")
    return readPendingManagedCommands(dataDir, sessionId).some(
      (row) => row.requestId !== reconcileId,
    );
  return (
    withManagedLedgerReader(dataDir, (database) =>
      Boolean(
        database
          .prepare(
            "SELECT 1 FROM managed_commands WHERE session_id=? AND request_id<>? AND phase IN ('prepared','dispatched') LIMIT 1",
          )
          .get(sessionId, reconcileId),
      ),
    ) ?? true
  );
}

type Retirement = {
  excludeId?: string;
  steeringIds?: string[];
  runtimeBootId?: string;
  preparedScheduleIds?: ReadonlySet<string>;
  completedTurnId?: string;
  delivered?: ReadonlySet<string>;
  incompleteRanges?: ReadonlySet<string>;
  holdUnproven?: boolean;
  endedForegroundTurnId?: string;
  handback?: true;
  steeringOnly?: boolean;
};

function claudeReceiptScope(encoded: string | null): Record<string, unknown> | null {
  if (encoded === null) return null;
  try {
    const scope: unknown = JSON.parse(encoded);
    return scope && typeof scope === "object" && !Array.isArray(scope)
      ? (scope as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function coldOrphanedReceipt(
  scope: Record<string, unknown> | null,
  record: ClaudeRecord,
  bootId: string,
): boolean {
  const kind = claudeCommandKind(scope);
  return (
    scope?.executionMode === "claude-managed" &&
    scope.workspaceId === record.workspaceId &&
    typeof scope.runtimeBootId === "string" &&
    scope.runtimeBootId.length > 0 &&
    scope.runtimeBootId !== bootId &&
    kind !== "lease"
  );
}

export type ClaudeRecoveryObservation = { commands: UnknownManagedCommands; host: ClaudeHostState };

export function claudeHasColdRecovery(
  dataDir: string,
  record: ClaudeRecord | null,
  bootId: string,
  pendingScheduled?: () => boolean,
  commands?: UnknownManagedCommands,
) {
  if (!record || record.released) return false;
  if (process.platform === "win32") return hasProvenClaudeSteeringReceipts(dataDir, record);
  if (
    endedForegroundTurn(record) ||
    confirmedSteeringInputs(record) ||
    (record.snapshot.status !== "idle" && !record.fresh)
  )
    return true;
  return (
    (commands ?? readPendingManagedCommands(dataDir, record.id)).some(
      ({ evidence }) =>
        claudeCommandKind(evidence) === "unclassified" ||
        coldOrphanedReceipt(evidence, record, bootId) ||
        (evidence?.executionMode === "claude-managed" &&
          evidence.workspaceId === record.workspaceId &&
          claudeCommandKind(evidence) !== "lease"),
    ) ||
    ((process.platform === "darwin" || process.platform === "linux") &&
      pendingScheduled?.() === true)
  );
}

/** Only the caller holding the session lease and verifying the old writer is gone may retire these. */
function retireOrphanedCommands(
  dataDir: string,
  record: ClaudeRecord,
  {
    excludeId,
    steeringIds,
    runtimeBootId,
    preparedScheduleIds,
    completedTurnId,
    delivered,
    incompleteRanges,
    holdUnproven,
    endedForegroundTurnId,
    handback,
    steeringOnly = false,
  }: Retirement,
): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) return !steeringIds;
  const resolved: string[] = [];
  try {
    beginManagedLedgerWrite(database);
    const rows = steeringOnly
      ? []
      : (database
          .prepare(
            "SELECT request_id,phase,evidence,result FROM managed_commands WHERE session_id=? AND (? IS NULL OR request_id<>?) AND phase IN ('prepared','dispatched')",
          )
          .all(record.id, excludeId ?? null, excludeId ?? null) as PendingCommand[]);

    const retire = database.prepare(
      "UPDATE managed_commands SET phase='resolved',result=? WHERE session_id=? AND request_id=? AND phase=? AND result IS NULL",
    );
    const retireSteering = database.prepare(
      `UPDATE managed_commands SET phase='resolved',result=? WHERE ${provenSteeringClaim}`,
    );
    for (const { request_id: requestId, phase, evidence, result } of rows) {
      const scope = claudeReceiptScope(evidence);
      const kind = claudeCommandKind(scope);
      if (
        handback &&
        scope?.executionMode === "claude-follower" &&
        scope.workspaceId === record.workspaceId &&
        kind !== "unclassified" &&
        kind !== "lease"
      )
        continue;
      if (kind === "lease") {
        if (handback) return false;
        continue;
      }
      if (result !== null) return false;
      const previousUnclassified =
        kind === "unclassified" &&
        (!scope || !scope.runtimeBootId || scope.runtimeBootId !== runtimeBootId) &&
        (scope?.workspaceId === undefined || scope.workspaceId === record.workspaceId) &&
        (scope?.executionMode === undefined || scope.executionMode === "claude-managed");
      if (
        !previousUnclassified &&
        (scope?.executionMode !== "claude-managed" || scope.workspaceId !== record.workspaceId)
      )
        return false;
      if (
        !previousUnclassified &&
        runtimeBootId !== undefined &&
        requestId !== endedForegroundTurnId &&
        !coldOrphanedReceipt(scope, record, runtimeBootId)
      )
        continue;
      const identity = { requestId, sessionId: record.id };
      const completed = kind === "send" && requestId === completedTurnId;
      const accepted = completed || delivered?.has(requestId);
      // An exited writer cannot report its applied settings, and the transcript cannot prove them.
      if (
        phase === "dispatched" &&
        !accepted &&
        ((holdUnproven && kind !== "settings") || incompleteRanges?.has(requestId))
      )
        continue;
      const outcome =
        phase === "prepared"
          ? JSON.stringify({
              ...identity,
              accepted: false,
              completed: false,
              controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
              reason: REMOTE_ERROR_CODES.requestInterrupted,
              ...(scope?.operation === "send" && preparedScheduleIds?.has(requestId)
                ? {}
                : { recovery: ORPHANED_CLAUDE_COMMAND }),
            })
          : accepted
            ? JSON.stringify({
                ...identity,
                accepted: true,
                completed: completed === true,
                controlOutcome: "accepted",
                completionObserved: completed === true,
                reconciled: true,
              })
            : orphanedCommand(record.id, requestId);
      if (retire.run(outcome, record.id, requestId, phase).changes !== 1) return false;
      resolved.push(requestId);
    }
    for (const id of steeringIds ?? []) {
      if (handback && resolved.includes(id)) continue;
      if (!delivered?.has(id) && (holdUnproven || incompleteRanges?.has(id))) continue;
      const result = delivered?.has(id)
        ? JSON.stringify({
            requestId: id,
            sessionId: record.id,
            accepted: true,
            completed: false,
            controlOutcome: "accepted",
            completionObserved: false,
            reconciled: true,
          })
        : orphanedCommand(record.id, id);
      // A steer may already have an input ACK. Retire only its unconfirmed completion.
      if (
        retireSteering.run(result, record.id, id, record.workspaceId, Number(steeringOnly), result)
          .changes !== 1
      )
        return false;
      resolved.push(id);
    }
    database.exec("COMMIT");
    for (const id of resolved) notifyManagedCommandResolution(dataDir, id);
    return true;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

async function readReceiptDeliveries(
  dataDir: string,
  record: ClaudeRecord,
  transcript: () => string,
  steeringIds: readonly string[] = [],
  steeringOnly = false,
  scheduleIds?: ReadonlySet<string>,
) {
  const requests: Array<{ requestId: string; kind: "send" | "steer" }> = steeringIds.map(
    (requestId) => ({ requestId, kind: "steer" }),
  );
  const marked: Array<{ requestId: string; kind: "send" | "steer"; mark: unknown }> = [];
  const pending = steeringOnly ? [] : readPendingManagedCommands(dataDir, record.id);
  const candidates = new Map(pending.map(({ requestId, evidence }) => [requestId, evidence]));
  if (!steeringOnly && scheduleIds?.size)
    withManagedLedgerReader(dataDir, (database) => {
      const read = database.prepare(
        "SELECT evidence FROM managed_commands WHERE request_id=? AND session_id=? AND phase='resolved'",
      );
      for (const id of scheduleIds) {
        if (candidates.has(id)) continue;
        const row = read.get(id, record.id) as { evidence: string | null } | undefined;
        const evidence = claudeReceiptScope(row?.evidence ?? null);
        if (evidence?.operation === "send") candidates.set(id, evidence);
      }
    });
  for (const [requestId, evidence] of candidates) {
    if (evidence?.executionMode !== "claude-managed" || evidence.workspaceId !== record.workspaceId)
      continue;
    const operation = evidence.operation;
    if (operation !== "send" && operation !== "steer" && operation !== "queue-steer") continue;
    const kind = operation === "send" ? "send" : "steer";
    if (evidence.transcriptMark) marked.push({ requestId, kind, mark: evidence.transcriptMark });
    else requests.push({ requestId, kind });
  }
  if (!requests.length && !marked.length) return;
  try {
    const file = transcript();
    const version = lstatSync(file, { bigint: true });
    const budget = createClaudeInputReadBudget({ timeoutMs: CLAUDE_RECEIPT_READ_TIMEOUT_MS });
    const delivered = new Set(
      await readClaudeDeliveredInputs(file, record.nativeId, requests, budget),
    );
    const incompleteRanges = new Set<string>();
    if (!claudeInputReadBytesAvailable(budget))
      for (const { requestId } of requests)
        if (!delivered.has(requestId)) incompleteRanges.add(requestId);
    for (const { mark, ...request } of marked) {
      if (delivered.has(request.requestId)) continue;
      if (!claudeInputReadBytesAvailable(budget)) {
        incompleteRanges.add(request.requestId);
        continue;
      }
      const proof = await readClaudeInputDelivery(file, record.nativeId, request, { mark, budget });
      if (proof.status === "delivered") delivered.add(request.requestId);
      else if (
        proof.coverage === "partial" ||
        (proof.coverage === "unknown" && !claudeInputReadBytesAvailable(budget))
      )
        incompleteRanges.add(request.requestId);
    }
    return { delivered, incompleteRanges, file, version };
  } catch {
    // Errors only withhold delivery proof.
    return undefined;
  }
}

function stillDelivered(delivery: Awaited<ReturnType<typeof readReceiptDeliveries>>) {
  if (!delivery) return;
  try {
    if (sameClaudeTranscript(delivery.version, lstatSync(delivery.file, { bigint: true })))
      return delivery.delivered;
  } catch {
    // A source change can invalidate proof, never establish that an input was not sent.
  }
}

/** Handback has already stopped its owned writer. Do not retire the terminal's receipts. */
export async function retireClaudeManagedReceiptsForHandback(
  dataDir: string,
  record: ClaudeRecord,
  transcript: () => string,
  assertCurrent: () => Promise<void> | void,
  releaseRequestId?: string,
): Promise<boolean> {
  const ids = record.snapshot.pendingSteeringIds;
  if (
    ids !== undefined &&
    (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && uuidPattern.test(id)))
  )
    return false;
  const steeringIds = Array.isArray(ids) ? (ids as string[]) : [];
  const delivery = await readReceiptDeliveries(dataDir, record, transcript, steeringIds);
  await assertCurrent();
  return retireOrphanedCommands(dataDir, record, {
    excludeId: releaseRequestId,
    delivered: stillDelivered(delivery),
    ...(Array.isArray(ids) && ids.length ? { steeringIds: ids } : {}),
    handback: true,
  });
}

export async function reconcileColdClaudeSession(
  record: ClaudeRecord,
  options: {
    dataDir: string;
    reconcileId?: string;
    runtimeBootId?: string;
    preparedScheduleIds?: ReadonlySet<string>;
    steeringOnly?: boolean;
    holdUnproven?: boolean;
    forWrite?: boolean;
    observeDelivery?: (delivered: ReadonlySet<string> | undefined, incomplete: boolean) => void;
    current: () => boolean;
    transcript: () => string;
    verifyNoOwner: () => Promise<void>;
    onFailedTurn?: (turnId: string, usageLimit?: UsageLimitHit) => void;
  },
): Promise<boolean> {
  const { dataDir, reconcileId, runtimeBootId, steeringOnly, current, transcript, verifyNoOwner } =
    options;
  if (record.released) return false;
  const steeringIds = confirmedSteeringInputs(record);
  if (steeringOnly && (!steeringIds || !hasProvenClaudeSteeringReceipts(dataDir, record)))
    return false;
  const expiredForegroundTurn =
    !steeringOnly && (runtimeBootId || reconcileId) ? endedForegroundTurn(record) : undefined;
  const pending = () => managedSessionHasPendingCommands(dataDir, record.id);
  const orphaned =
    !steeringOnly && runtimeBootId !== undefined
      ? readPendingManagedCommands(dataDir, record.id)
      : [];
  const snapshotTurn = record.snapshot.turnId;
  const orphanedTurn =
    record.snapshot.status === "outcome-unknown" &&
    typeof snapshotTurn === "string" &&
    orphaned.some(
      ({ requestId, evidence }) => requestId === snapshotTurn && evidence?.operation === "send",
    )
      ? snapshotTurn
      : undefined;
  const turnId = expiredForegroundTurn ?? verifiedHandoverCandidate(record) ?? orphanedTurn;
  const retire =
    (steeringOnly && !!steeringIds) ||
    orphaned.length > 0 ||
    (!steeringOnly && !!options.preparedScheduleIds?.size) ||
    expiredForegroundTurn !== undefined ||
    (runtimeBootId !== undefined && record.snapshot.status !== "idle" && !record.fresh);
  if (
    claudeReconcileBlockReason(record, retire) ||
    (!reconcileId && !retire && (!turnId || pending()))
  )
    return false;

  let file: string | null = null;
  try {
    if (turnId) file = transcript();
  } catch {
    // A missing transcript cannot prove delivery or completion.
  }
  const reason = record.snapshot.reason;
  const failedTurnId =
    expiredForegroundTurn &&
    expiredForegroundTurn === snapshotTurn &&
    record.snapshot.status === "outcome-unknown" &&
    record.snapshot.turnOrigin === "host" &&
    typeof reason === "string" &&
    legacyForegroundResult.test(reason)
      ? expiredForegroundTurn
      : undefined;
  const failure =
    file && failedTurnId
      ? await readClaudeManagedFailure(file, record.nativeId, failedTurnId)
      : undefined;
  const delivery = await readReceiptDeliveries(
    dataDir,
    record,
    transcript,
    steeringIds,
    steeringOnly,
    options.preparedScheduleIds,
  );
  const proof =
    failure?.version ??
    (file && turnId ? await readClaudeManagedCompletion(file, record.nativeId, turnId) : null);
  if (
    !proof &&
    !retire &&
    (!reconcileId || (!steeringIds && terminationCodeOf(record.snapshot.reason) !== null))
  )
    return false;
  await verifyNoOwner();
  if (
    !current() ||
    (file && transcript() !== file) ||
    (proof && file && !sameClaudeTranscript(proof, lstatSync(file, { bigint: true })))
  )
    return false;
  const delivered = stillDelivered(delivery);
  if (
    reconcileId || retire
      ? !retireOrphanedCommands(dataDir, record, {
          excludeId: reconcileId,
          steeringIds,
          steeringOnly,
          runtimeBootId: options.holdUnproven ? runtimeBootId : undefined,
          preparedScheduleIds: steeringOnly ? undefined : options.preparedScheduleIds,
          completedTurnId: proof ? turnId : undefined,
          delivered,
          incompleteRanges: options.forWrite ? undefined : delivery?.incompleteRanges,
          holdUnproven: options.holdUnproven,
          endedForegroundTurnId: expiredForegroundTurn,
        })
      : pending()
  )
    return false;

  options.observeDelivery?.(delivered, !options.forWrite && !!delivery?.incompleteRanges.size);
  if (!proof && options.holdUnproven && turnId && record.snapshot.status !== "idle") return true;
  if (proof && turnId && !record.completedRequests.includes(turnId))
    record.completedRequests.push(turnId);
  const terminalResult = record.snapshot.terminalResult as
    | { turnId?: unknown; success?: unknown }
    | undefined;
  const completed =
    typeof snapshotTurn === "string" &&
    record.completedRequests.includes(snapshotTurn) &&
    terminalResult?.turnId === snapshotTurn &&
    terminalResult.success === true;
  const settled: Record<string, unknown> = settledClaudeSnapshot(
    record.snapshot,
    proof ? (turnId ?? null) : completed ? snapshotTurn : null,
  );
  if (expiredForegroundTurn) {
    delete settled.exitedForegroundTurnId;
    // A final native reply can establish delivery, even when the turn failed.
    settled.lastOutcome = null;
  }
  const pendingSteering = steeringIds?.filter(
    (id) =>
      !delivered?.has(id) &&
      (options.holdUnproven || (!options.forWrite && delivery?.incompleteRanges.has(id))),
  );
  if (pendingSteering?.length) {
    // Retain the verified native binding until the remaining receipts finish the next scan.
    record.snapshot.pendingSteeringIds = pendingSteering;
    record.snapshot.steeringRecovery = { version: 1, inputIds: pendingSteering };
    return true;
  }
  if (steeringIds) {
    delete settled.pendingSteeringIds;
    delete settled.steeringRecovery;
    if (
      !proof &&
      !expiredForegroundTurn &&
      typeof snapshotTurn === "string" &&
      record.completedRequests.includes(snapshotTurn) &&
      terminalResult?.turnId === snapshotTurn
    ) {
      settled.turnId = snapshotTurn;
      settled.lastOutcome = record.snapshot.lastOutcome;
    }
  }
  if (failure && failedTurnId) {
    settled.lastOutcome = "failed";
    options.onFailedTurn?.(failedTurnId, failure.usageLimit);
  } else if (!proof && expiredForegroundTurn) {
    settled.lastOutcome = "cancelled";
  }
  // Historical receipt settlement is not a change to the current write target's revision.
  settled.revision = record.snapshot.revision;
  record.snapshot =
    record.snapshot.status === "idle" && !expiredForegroundTurn
      ? { ...settled, turnId: record.snapshot.turnId, lastOutcome: record.snapshot.lastOutcome }
      : settled;
  return true;
}

export async function runClaudeReconcile(
  receipt: ReturnType<typeof bindControlReceipt>,
  {
    requestId,
    sessionId,
    deviceId,
    workspaceId,
    runtimeBootId,
    expectedRevision,
  }: {
    requestId: string;
    sessionId: string;
    deviceId: string;
    workspaceId: string;
    runtimeBootId: string;
    expectedRevision?: number;
  },
  readLive: () => Promise<Record<string, unknown>>,
  recover: (live: Record<string, unknown>) => Promise<boolean>,
  hasPending: () => boolean,
  started: (live: Record<string, unknown>) => void,
  settled: (live: Record<string, unknown>, reason: string | null, recovered?: boolean) => void,
) {
  let live = await readLive();
  const prior = receipt.claim(sessionId, deviceId, {
    operation: "reconcile",
    workspaceId,
    executionMode: "claude-managed",
    runtimeBootId,
    ...(expectedRevision === undefined ? {} : { expectedRevision, endOwnedProcess: true }),
  });
  if (prior) return prior;
  const identity = { requestId, sessionId, runtimeBootId };
  let settling = false;
  try {
    started(live);
    let reason: string | undefined;
    let recovered = false;
    if (live.status === "outcome-unknown" || hasPending()) {
      recovered = await recover(live).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          ![
            REMOTE_ERROR_CODES.claudeOwnerBusy,
            REMOTE_ERROR_CODES.claudeBackgroundSessionRunning,
            REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable,
          ].some((code) => code === error.message)
        )
          throw error;
        reason = error.message;
        return false;
      });
      live = recovered ? await readLive() : await readLive().catch(() => live);
    }
    const pending = hasPending();
    const reconciled = live.status === "idle" && !pending;
    const failure = reconciled ? null : (reason ?? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    settling = true;
    settled(live, pending || live.status === "outcome-unknown" ? failure : null, recovered);
    const result = {
      ...identity,
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      reconciled,
      ...(failure ? { reason: failure } : {}),
      live: restrictClaudeLiveControls(live),
    };
    receipt.finish(result);
    return result;
  } catch (error) {
    try {
      receipt.finish({
        ...identity,
        accepted: false,
        completed: false,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
      });
    } finally {
      // An interrupted observation still ends the active check. Keep the original
      // error and receipt outcome if the failure observation cannot be written.
      if (!settling)
        try {
          settled(live, REMOTE_ERROR_CODES.claudeOwnerCheckUnavailable);
        } catch {}
    }
    throw error;
  }
}
