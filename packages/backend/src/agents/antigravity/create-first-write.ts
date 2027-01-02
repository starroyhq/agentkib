import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import {
  beginManagedLedgerWrite,
  claimManagedCommand,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "../../managed-ledger";
import {
  ensureManagedBindingSchema,
  readManagedBindingFrom,
  registerManagedCreateBinding,
  type ManagedBinding,
  type ManagedBindingIdentity,
} from "../../sessions/managed-bindings";
import { readOriginBindingFrom } from "./create-origin-binding";
import { assertNewPrivateCreateIdentity } from "./private-create-ledger";
import {
  replaySettledCreateSql,
  privateCreatePending,
  dispatchCreateSql,
  selectPreparedCreateSql,
  selectDispatchedPrivateCreateSql,
  selectCreateSettlementSql,
  selectCreateSnapshotSql,
  settleCreateSql,
  insertCreateOriginSql,
  verifyPrivateCreateRegistration,
} from "./create-registration";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import { isRecord } from "./antigravity-frame-value";
import { ANTIGRAVITY_EXECUTION_MODE } from "./recovery-ledger";
import { recordAntigravityPromptTerminal, type AntigravityPromptTerminal } from "./prompt-terminal";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";
import type { UpgradeCommandRow } from "./upgrade-command-candidates";
import { notifyD4SettlementObserver, settlementStatus } from "../../d4/settlement-observer";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../../managed/submitted-intent-state";
import { normalizeManagedAgyResult } from "../../managed/submitted-intent-replay";

const activeCreates = new Map<CreateClaimKey, string>();

/** A creating session may coexist with an operation on an independently bound neighbor. */
export function antigravityCreateInProgress(dataDir: string, row: UpgradeCommandRow) {
  if (row.claim_version !== 1 || row.phase !== "prepared" || row.result !== null) return false;
  for (const [claim, scope] of activeCreates)
    if (
      scope === dataDir &&
      claim.requestId === row.request_id &&
      claim.claimId === row.session_id &&
      claim.fingerprint === row.fingerprint &&
      claim.deviceId === row.device_id &&
      claim.evidence === row.evidence
    )
      return true;
  return false;
}

type SharedCreateSettlement = (database: DatabaseSync, identity: string) => void;
type PrivateCreateSettlement = {
  identity: ManagedBindingIdentity;
  verify(): void;
  publish(binding: ManagedBinding): void;
};

type CreateClaimKey = {
  requestId: string;
  claimId: string;
  deviceId: string;
  fingerprint: string;
  evidence: string;
};

export function antigravityCreateOutcome(
  request: { requestId: string; deviceId: string; workspaceId: string },
  fingerprint: string,
  runtimeBootId: string,
  outcome: "accepted" | "not-dispatched" | "unknown",
  extra: Record<string, unknown> = {},
) {
  return {
    accepted: outcome === "accepted",
    completed: outcome === "accepted",
    completionObserved: outcome === "accepted",
    requestId: request.requestId,
    deviceId: request.deviceId,
    workspaceId: request.workspaceId,
    requestFingerprint: fingerprint,
    runtimeBootId,
    executionMode: "acp-managed",
    controlOutcome: outcome,
    ...extra,
  };
}

export function claimAntigravityCreate(
  host: { dataDir: string; runtimeBootId: string },
  request: { requestId: string; deviceId: string; workspaceId: string },
  fingerprint: string,
  intent?: {
    prompt?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    privateCreate?: boolean;
  },
) {
  const { requestId, deviceId, workspaceId } = request;
  const claimId = `antigravity-create:${requestId}`;
  const evidence = {
    operation: "create",
    fingerprint,
    workspaceId,
    runtimeBootId: host.runtimeBootId,
    executionMode: ANTIGRAVITY_EXECUTION_MODE,
    claimedAt: Date.now(),
  };
  const submittedIntentSnapshot = {
    version: 1,
    operation: "create",
    intentId: request.requestId,
    requestId,
    attemptId: request.requestId,
    // The current protocol uses requestId as the canonical intent/attempt ID.
    fingerprint,
    sessionId: claimId,
    workspaceId,
    deviceId,
    runtimeBootId: host.runtimeBootId,
    targetIdentity: {
      sessionId: claimId,
      workspaceId,
      deviceId,
      runtimeBootId: host.runtimeBootId,
      nativeId: null,
      physicalLibraryIdentity: null,
      leaseGeneration: null,
    },
    source: "antigravity-managed-create",
    productionEntry: "session-provider.create",
    observedAt: Date.now(),
    text: intent?.prompt ?? null,
    input: null,
    historyReferences: null,
    options: {
      model: intent?.model ?? null,
      effort: intent?.effort ?? null,
      permissionMode: intent?.permissionMode ?? null,
    },
  };
  const previous = claimManagedCommand(
    host.dataDir,
    requestId,
    claimId,
    fingerprint,
    deviceId,
    evidence,
    submittedIntentSnapshot,
  );
  const key = { requestId, claimId, deviceId, fingerprint, evidence: JSON.stringify(evidence) };
  const frozen = JSON.stringify(submittedIntentSnapshot);
  if (!previous) activeCreates.set(key, host.dataDir);
  let dispatchedKey: CreateClaimKey | undefined;
  return {
    previous,
    release: () => activeCreates.delete(key),
    submittedIntentSnapshot,
    provePrivatePreflight(
      database: NonNullable<ReturnType<typeof openManagedLedger>>,
      identity: ManagedBindingIdentity,
      physicalIdentity: string,
      sessionKey: (native: string) => string,
      trajectory: (native: string) => string | null,
    ) {
      verifyPrivateCreateRegistration(database, key);
      assertPreparedPrivateCreate(database, key, frozen);
      assertNewPrivateCreateIdentity(
        database,
        identity,
        physicalIdentity,
        key.requestId,
        sessionKey,
        trajectory,
      );
    },
    preparePrivateBinding() {
      const database = openManagedLedger(host.dataDir);
      if (!database) throw new Error("session-unavailable");
      try {
        ensureManagedBindingSchema(database);
      } finally {
        database.close();
      }
    },
    dispatch(
      record: AntigravityRunnerRecord,
      sessionId: string,
      privateDispatch?: Pick<PrivateCreateSettlement, "identity" | "verify"> & {
        sessionKey(native: string): string;
        trajectory(native: string): string | null;
      },
    ) {
      // The first-write transaction adds the association used to reconcile this prompt.
      const dispatchedEvidence = dispatchAntigravityFirstWrite(
        host.dataDir,
        workspaceId,
        key,
        record,
        sessionId,
        privateDispatch && { ...privateDispatch, frozen },
      );
      dispatchedKey = { ...key, evidence: dispatchedEvidence };
    },
    settle(
      phase: "prepared" | "dispatched",
      outcome: Record<string, unknown>,
      settledRecord?: AntigravityRunnerRecord,
      privateSettlement?: PrivateCreateSettlement,
      verifyShared?: SharedCreateSettlement,
    ) {
      const expected = phase === "prepared" ? key : dispatchedKey;
      if (expected)
        return settleAntigravityCreate(
          host.dataDir,
          expected,
          phase,
          outcome,
          undefined,
          settledRecord,
          host.runtimeBootId,
          privateSettlement,
          intent?.privateCreate,
          verifyShared,
        );
    },
    settleBeforeFirstPrompt(outcome: Record<string, unknown>, record: AntigravityRunnerRecord) {
      const association = sharedCreateEvidence(record, workspaceId);
      const cliDatabaseIdentity = record.idleCliVersion.cliDatabaseIdentity;
      if (!association || !cliDatabaseIdentity)
        return settleAntigravityCreate(host.dataDir, key, "prepared", outcome);
      try {
        const settled = settleAntigravityCreate(
          host.dataDir,
          key,
          "prepared",
          outcome,
          { ...association, agyFirstPromptWritten: false, cliDatabaseIdentity },
          record,
          host.runtimeBootId,
        );
        if (settled) return settled;
      } catch {
        // The refusal remains valid when the optional binding proof cannot be recorded.
      }
      return settleAntigravityCreate(
        host.dataDir,
        key,
        "prepared",
        outcome,
        undefined,
        undefined,
        host.runtimeBootId,
      );
    },
    terminal(
      record: AntigravityRunnerRecord,
      terminal: AntigravityPromptTerminal,
      verifyQuotaSource: () => boolean,
    ) {
      if (dispatchedKey)
        return recordAntigravityPromptTerminal(
          host.dataDir,
          {
            ...dispatchedKey,
            sessionId: claimId,
          },
          record,
          terminal,
          host.runtimeBootId,
          verifyQuotaSource,
        );
    },
  };
}

function assertPreparedPrivateCreate(
  database: NonNullable<ReturnType<typeof openManagedLedger>>,
  key: CreateClaimKey,
  frozen: string,
) {
  const row = database.prepare(selectPreparedCreateSql(privateCreatePending)).get(key);
  if (!row || row.submitted_intent_snapshot !== frozen)
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

function sharedCreateEvidence(record: AntigravityRunnerRecord, workspaceId: string) {
  const { binding, nativeId, runner } = record;
  const lease = runner.sharedLease;
  if (
    binding?.storageScope !== "shared-slot" ||
    !lease ||
    lease.slotId !== binding.slotId ||
    lease.bindingHostId !== binding.hostId ||
    binding.nativeId !== nativeId ||
    binding.workspaceId !== workspaceId
  )
    return;
  return {
    agyCreateSessionId: binding.sessionId,
    nativeId,
    agyLease: {
      bindingHostId: lease.bindingHostId,
      bindingCreatedAt: binding.createdAt,
      slotId: lease.slotId,
      leaseEpoch: lease.leaseEpoch,
      hostInstanceId: lease.hostInstanceId,
    },
  };
}

/** Keep the original create replay key, even if the first prompt's result is lost. */
function dispatchAntigravityFirstWrite(
  dataDir: string,
  workspaceId: string,
  key: CreateClaimKey,
  record: AntigravityRunnerRecord,
  sessionId: string,
  privateDispatch?: Pick<PrivateCreateSettlement, "identity" | "verify"> & {
    sessionKey(native: string): string;
    trajectory(native: string): string | null;
    frozen: string;
  },
): string {
  const privateIdentity = privateDispatch?.identity;
  const pending = privateDispatch ? privateCreatePending : "";
  const { binding, nativeId, runner } = record;
  const shared = binding?.storageScope === "shared-slot";
  const lease = runner.sharedLease;
  const refuse = () => new AcpUndispatchedError("control-outcome-unconfirmed");
  if (
    shared &&
    (!lease ||
      lease.slotId !== binding.slotId ||
      lease.bindingHostId !== binding.hostId ||
      binding.nativeId !== nativeId ||
      binding.workspaceId !== workspaceId)
  )
    throw refuse();

  let database: ReturnType<typeof openManagedLedger> = null;
  try {
    database = openManagedLedger(
      dataDir,
      false,
      shared ? 0 : undefined,
      privateDispatch ? "prepared" : "migrate",
    );
    if (!database) throw refuse();
    const cliDatabaseIdentity = record.idleCliVersion.cliDatabaseIdentity;
    if (privateIdentity) {
      beginManagedLedgerWrite(database);
      verifyPrivateCreateRegistration(database, key);
      assertPreparedPrivateCreate(database, key, privateDispatch.frozen);
      assertNewPrivateCreateIdentity(
        database,
        privateIdentity,
        cliDatabaseIdentity,
        key.requestId,
        privateDispatch.sessionKey,
        privateDispatch.trajectory,
      );
    }
    if (privateDispatch && !cliDatabaseIdentity) throw refuse();
    let association = JSON.stringify({
      nativeId,
      // session/new proves this association before the default trajectory exists.
      agyCreateSessionId: sessionId,
      ...(privateIdentity && { agyPrivateCreate: true }),
      ...(cliDatabaseIdentity ? { cliDatabaseIdentity } : {}),
    });
    if (shared && lease) {
      beginManagedLedgerWrite(database);
      const current = readManagedBindingFrom(database, binding);
      if (
        current.status !== "active" ||
        !sameManagedBinding(current.binding, binding) ||
        !sharedSlotLeaseMatches(database, lease)
      )
        throw refuse();
      association = JSON.stringify({
        ...sharedCreateEvidence(record, workspaceId),
        ...(cliDatabaseIdentity ? { cliDatabaseIdentity } : {}),
      });
    }
    const current = database.prepare(selectPreparedCreateSql(pending)).get(key);
    if (typeof current?.request_id !== "string") throw refuse();
    authorizeQueueEvidenceWrite("dispatch", key.requestId, current.request_id, [key, association]);
    const updated = database.prepare(dispatchCreateSql(pending)).get({ ...key, association });
    if (typeof updated?.evidence !== "string") throw refuse();
    if (privateDispatch) {
      // SQLite RETURNING reports the values before AFTER triggers run.
      const stored = database
        .prepare(selectDispatchedPrivateCreateSql)
        .get({ ...key, evidence: updated.evidence });
      if (!stored || stored.submitted_intent_snapshot !== privateDispatch.frozen) throw refuse();
      privateDispatch.verify();
    }
    if (database.isTransaction) database.exec("COMMIT");
    return updated.evidence;
  } catch {
    if (database?.isTransaction) database.exec("ROLLBACK");
    throw refuse();
  } finally {
    database?.close();
  }
}

function verifySharedCreateSettlement(
  database: DatabaseSync,
  record: AntigravityRunnerRecord,
  evidence: Record<string, unknown>,
  outcome: Record<string, unknown>,
  verify: SharedCreateSettlement,
) {
  const { binding, runner, workspaceId } = record;
  const lease = runner.sharedLease;
  const association = sharedCreateEvidence(record, workspaceId);
  const identity = evidence.cliDatabaseIdentity;
  if (
    !binding ||
    !lease ||
    !association ||
    evidence.agyCreateSessionId !== binding.sessionId ||
    outcome.sessionId !== binding.sessionId ||
    evidence.nativeId !== association.nativeId ||
    evidence.workspaceId !== workspaceId ||
    !isDeepStrictEqual(evidence.agyLease, association.agyLease) ||
    typeof identity !== "string" ||
    !identity ||
    !runner.connected ||
    !sharedSlotLeaseMatches(database, lease)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  const current = readManagedBindingFrom(database, binding);
  if (current.status !== "active" || !sameManagedBinding(current.binding, binding))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  verify(database, identity);
}

function settleAntigravityCreate(
  dataDir: string,
  key: CreateClaimKey,
  phase: "prepared" | "dispatched",
  outcome: Record<string, unknown>,
  association?: Record<string, unknown>,
  record?: AntigravityRunnerRecord,
  expectedRuntimeBootId?: string,
  privateSettlement?: PrivateCreateSettlement,
  privateCreate = false,
  verifyShared?: SharedCreateSettlement,
): Record<string, unknown> | undefined {
  const pending = privateCreate ? privateCreatePending : "";
  const database = openManagedLedger(
    dataDir,
    false,
    undefined,
    privateCreate ? "prepared" : "migrate",
  );
  if (!database) throw new Error("session-unavailable");
  try {
    const persistOrigin = outcome.accepted === true && !!record;
    const sharedSettlement = persistOrigin && record?.binding?.storageScope === "shared-slot";
    if (sharedSettlement && (phase !== "dispatched" || !verifyShared))
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    if (privateSettlement) {
      if (!persistOrigin || phase !== "dispatched")
        throw new AcpUndispatchedError("create-binding-unverified");
    }
    if (association || persistOrigin) {
      beginManagedLedgerWrite(database);
      const binding = record?.binding;
      const lease = record?.runner.sharedLease;
      if (association && (!binding || !lease)) return;
      if (persistOrigin && record && !record.idleCliVersion.cliDatabaseIdentity) return;
      if (binding && lease) {
        const current = readManagedBindingFrom(database, binding);
        if (
          current.status !== "active" ||
          !sameManagedBinding(current.binding, binding) ||
          !sharedSlotLeaseMatches(database, lease)
        )
          return;
      }
    }
    const claim = database.prepare(selectCreateSettlementSql(pending)).get({ ...key, phase });
    if (typeof claim?.request_id === "string") {
      let claimEvidence: Record<string, unknown>;
      try {
        claimEvidence = JSON.parse(String(claim.evidence)) as Record<string, unknown>;
      } catch {
        return;
      }
      const snapshot = database
        .prepare(selectCreateSnapshotSql)
        .get(key.requestId, key.claimId, key.deviceId, key.fingerprint) as
        | { submitted_intent_snapshot: string | null }
        | undefined;
      outcome = normalizeManagedAgyResult(
        outcome,
        JSON.stringify(claimEvidence),
        snapshot?.submitted_intent_snapshot,
        {
          requestId: key.requestId,
          sessionId: key.claimId,
          deviceId: key.deviceId,
          fingerprint: key.fingerprint,
          operation: "create",
          workspaceId:
            typeof claimEvidence.workspaceId === "string" ? claimEvidence.workspaceId : undefined,
          runtimeBootId:
            typeof claimEvidence.runtimeBootId === "string"
              ? claimEvidence.runtimeBootId
              : undefined,
          nativeId: typeof claimEvidence.nativeId === "string" ? claimEvidence.nativeId : undefined,
          physicalLibraryIdentity:
            typeof claimEvidence.cliDatabaseIdentity === "string"
              ? claimEvidence.cliDatabaseIdentity
              : undefined,
          bindingHostId:
            typeof (claimEvidence.agyLease as Record<string, unknown> | undefined)
              ?.bindingHostId === "string"
              ? (claimEvidence.agyLease as Record<string, string>).bindingHostId
              : undefined,
          slotId:
            typeof (claimEvidence.agyLease as Record<string, unknown> | undefined)?.slotId ===
            "string"
              ? (claimEvidence.agyLease as Record<string, string>).slotId
              : undefined,
          leaseEpoch:
            typeof (claimEvidence.agyLease as Record<string, unknown> | undefined)?.leaseEpoch ===
            "number"
              ? (claimEvidence.agyLease as Record<string, number>).leaseEpoch
              : undefined,
        },
      ).result;
      if (
        privateSettlement &&
        (outcome.accepted !== true ||
          outcome.completed !== true ||
          outcome.completionObserved !== true ||
          outcome.controlOutcome !== "accepted" ||
          claimEvidence.agyPrivateCreate !== true ||
          claimEvidence.agyCreateSessionId !== privateSettlement.identity.sessionId ||
          outcome.sessionId !== privateSettlement.identity.sessionId ||
          privateSettlement.identity.originRequestId !== key.requestId)
      )
        throw new AcpUndispatchedError("create-binding-unverified");
      if (outcome.accepted === true || outcome.controlOutcome === "accepted") {
        let persistedEvidence: unknown;
        try {
          persistedEvidence = JSON.parse(String(claim.evidence));
        } catch {
          return;
        }
        if (
          !isRecord(persistedEvidence) ||
          typeof persistedEvidence.nativeId !== "string" ||
          persistedEvidence.nativeId !== outcome.nativeId
        )
          return;
      }
      const checkShared =
        sharedSettlement && record && verifyShared
          ? () =>
              verifySharedCreateSettlement(database, record, claimEvidence, outcome, verifyShared)
          : undefined;
      if (checkShared) {
        if (outcome.accepted !== true || outcome.controlOutcome !== "accepted") return;
        checkShared();
      }
      authorizeQueueEvidenceWrite("settle", key.requestId, claim.request_id, [
        key,
        phase,
        outcome,
        association,
      ]);
      const { changes } = database.prepare(settleCreateSql(pending, !!association)).run({
        ...key,
        phase,
        result: JSON.stringify(outcome),
        preservation: submittedPreservationState(outcome),
        settlement: submittedSettlementState(outcome),
        ...(association && { association: JSON.stringify(association) }),
      });
      if ((privateSettlement || checkShared) && changes !== 1)
        throw new AcpUndispatchedError("create-binding-unverified");
      if (changes === 1 && database.isTransaction && outcome.accepted === true && record) {
        const result = outcome;
        const evidence = JSON.parse(String(claim.evidence)) as Record<string, unknown>;
        const sessionId = typeof result.sessionId === "string" ? result.sessionId : "";
        const nativeId = typeof result.nativeId === "string" ? result.nativeId : "";
        const workspaceId =
          typeof evidence.workspaceId === "string" ? evidence.workspaceId : record.workspaceId;
        const runtimeBootId = typeof result.runtimeBootId === "string" ? result.runtimeBootId : "";
        const cliDatabaseIdentity =
          typeof evidence.cliDatabaseIdentity === "string" ? evidence.cliDatabaseIdentity : "";
        if (
          result.accepted !== true ||
          result.completed !== true ||
          result.controlOutcome !== "accepted" ||
          !sessionId ||
          nativeId !== record.nativeId ||
          result.workspaceId !== record.workspaceId ||
          !workspaceId ||
          workspaceId !== record.workspaceId ||
          !runtimeBootId ||
          runtimeBootId !== expectedRuntimeBootId ||
          !cliDatabaseIdentity ||
          cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity
        )
          throw new AcpUndispatchedError("create-origin-incomplete");
        const origin = database
          .prepare(insertCreateOriginSql)
          .run(
            sessionId,
            key.requestId,
            nativeId,
            key.deviceId,
            workspaceId,
            runtimeBootId,
            cliDatabaseIdentity,
            key.fingerprint,
            key.claimId,
            Date.now(),
            "accepted-completed",
          );
        if ((privateSettlement || checkShared) && origin.changes !== 1)
          throw new AcpUndispatchedError("create-origin-incomplete");
      }
      if (privateSettlement) {
        privateSettlement.verify();
        const binding = registerManagedCreateBinding(database, privateSettlement.identity);
        const stored = readManagedBindingFrom(database, privateSettlement.identity);
        const origin = readOriginBindingFrom(
          database,
          privateSettlement.identity.sessionId,
          "private-create",
        );
        if (
          stored.status !== "active" ||
          !sameManagedBinding(stored.binding, binding) ||
          !origin ||
          origin.claimFailureFields.length ||
          origin.createRequestId !== key.requestId ||
          origin.nativeId !== binding.nativeId ||
          origin.workspaceId !== binding.workspaceId ||
          origin.runtimeBootId !== expectedRuntimeBootId ||
          origin.cliDatabaseIdentity !== record?.idleCliVersion.cliDatabaseIdentity
        )
          throw new AcpUndispatchedError("create-binding-unverified");
        privateSettlement.verify();
        database.exec("COMMIT");
        privateSettlement.publish(binding);
      } else if (database.isTransaction) {
        checkShared?.();
        database.exec("COMMIT");
      }
      if (changes === 1) {
        notifyManagedCommandResolution(dataDir, key.requestId);
        notifyD4SettlementObserver({
          source: "create",
          requestId: key.requestId,
          status: settlementStatus(outcome),
        });
        return outcome;
      }
    }
    if (privateCreate) return;
    const prior = database.prepare(replaySettledCreateSql).get(key);
    if (typeof prior?.result !== "string") return;
    const recorded: unknown = JSON.parse(prior.result);
    if (isRecord(recorded)) return recorded;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}
