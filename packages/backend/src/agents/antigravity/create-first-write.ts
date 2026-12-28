import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import {
  beginManagedLedgerWrite,
  claimManagedCommand,
  notifyManagedCommandResolution,
  openManagedLedger,
} from "../../managed-ledger";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import { isRecord } from "./antigravity-frame-value";
import { ANTIGRAVITY_EXECUTION_MODE } from "./recovery-ledger";
import { recordAntigravityPromptTerminal, type AntigravityPromptTerminal } from "./prompt-terminal";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";
import type { UpgradeCommandRow } from "./upgrade-command-candidates";
import { notifyD4SettlementObserver, settlementStatus } from "../../d4/settlement-observer";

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

const claimMatch = `request_id=$requestId AND session_id=$claimId AND device_id=$deviceId
  AND fingerprint=$fingerprint AND claim_version=1 AND evidence=$evidence`;

export function claimAntigravityCreate(
  host: { dataDir: string; runtimeBootId: string },
  request: { requestId: string; deviceId: string; workspaceId: string },
  fingerprint: string,
) {
  const { requestId, deviceId, workspaceId } = request;
  const claimId = `antigravity-create:${requestId}`;
  const evidence = {
    operation: "create",
    workspaceId,
    runtimeBootId: host.runtimeBootId,
    executionMode: ANTIGRAVITY_EXECUTION_MODE,
    claimedAt: Date.now(),
  };
  const previous = claimManagedCommand(
    host.dataDir,
    requestId,
    claimId,
    fingerprint,
    deviceId,
    evidence,
  );
  const key = { requestId, claimId, deviceId, fingerprint, evidence: JSON.stringify(evidence) };
  if (!previous) activeCreates.set(key, host.dataDir);
  let dispatchedKey: CreateClaimKey | undefined;
  return {
    previous,
    release: () => activeCreates.delete(key),
    dispatch(record: AntigravityRunnerRecord) {
      // The first-write transaction adds the association used to reconcile this prompt.
      const dispatchedEvidence = dispatchAntigravityFirstWrite(
        host.dataDir,
        workspaceId,
        key,
        record,
      );
      dispatchedKey = { ...key, evidence: dispatchedEvidence };
    },
    settle(phase: "prepared" | "dispatched", outcome: Record<string, unknown>) {
      const expected = phase === "prepared" ? key : dispatchedKey;
      if (expected) return settleAntigravityCreate(host.dataDir, expected, phase, outcome);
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
        );
        if (settled) return settled;
      } catch {
        // The refusal remains valid when the optional binding proof cannot be recorded.
      }
      return settleAntigravityCreate(host.dataDir, key, "prepared", outcome);
    },
    terminal(record: AntigravityRunnerRecord, terminal: AntigravityPromptTerminal) {
      if (dispatchedKey)
        recordAntigravityPromptTerminal(
          host.dataDir,
          {
            ...dispatchedKey,
            sessionId: claimId,
          },
          record,
          terminal,
        );
    },
  };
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
): string {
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
    database = openManagedLedger(dataDir, false, shared ? 0 : undefined);
    if (!database) throw refuse();
    const cliDatabaseIdentity = record.idleCliVersion.cliDatabaseIdentity;
    let association = JSON.stringify({
      nativeId,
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
    const current = database
      .prepare(
        `SELECT request_id FROM managed_commands WHERE ${claimMatch} AND phase='prepared' AND result IS NULL`,
      )
      .get(key);
    if (typeof current?.request_id !== "string") throw refuse();
    authorizeQueueEvidenceWrite("dispatch", key.requestId, current.request_id, [key, association]);
    const updated = database
      .prepare(`UPDATE managed_commands SET phase='dispatched', evidence=json_patch(evidence,$association)
        WHERE ${claimMatch} AND phase='prepared' AND result IS NULL
        RETURNING evidence`)
      .get({ ...key, association });
    if (typeof updated?.evidence !== "string") throw refuse();
    if (database.isTransaction) database.exec("COMMIT");
    return updated.evidence;
  } catch {
    if (database?.isTransaction) database.exec("ROLLBACK");
    throw refuse();
  } finally {
    database?.close();
  }
}

function settleAntigravityCreate(
  dataDir: string,
  key: CreateClaimKey,
  phase: "prepared" | "dispatched",
  outcome: Record<string, unknown>,
  association?: Record<string, unknown>,
  record?: AntigravityRunnerRecord,
): Record<string, unknown> | undefined {
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    if (association) {
      beginManagedLedgerWrite(database);
      const binding = record?.binding;
      const lease = record?.runner.sharedLease;
      if (!binding || !lease) return;
      const current = readManagedBindingFrom(database, binding);
      if (
        current.status !== "active" ||
        !sameManagedBinding(current.binding, binding) ||
        !sharedSlotLeaseMatches(database, lease)
      )
        return;
    }
    const claim = database
      .prepare(
        `SELECT request_id,evidence FROM managed_commands WHERE ${claimMatch} AND phase=$phase AND result IS NULL`,
      )
      .get({ ...key, phase });
    if (typeof claim?.request_id === "string") {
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
      authorizeQueueEvidenceWrite("settle", key.requestId, claim.request_id, [
        key,
        phase,
        outcome,
        association,
      ]);
      const { changes } = database
        .prepare(`UPDATE managed_commands SET phase='resolved',result=$result
        ${association ? ",evidence=json_patch(evidence,$association)" : ""}
        WHERE ${claimMatch} AND phase=$phase AND result IS NULL`)
        .run({
          ...key,
          phase,
          result: JSON.stringify(outcome),
          ...(association && { association: JSON.stringify(association) }),
        });
      if (database.isTransaction && outcome.accepted === true && record) {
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
          !sessionId ||
          nativeId !== record.nativeId ||
          !workspaceId ||
          !runtimeBootId ||
          !cliDatabaseIdentity
        )
          throw new Error("create-origin-incomplete");
        database
          .prepare(`INSERT INTO managed_session_origins(session_id,create_request_id,native_id,device_id,workspace_id,runtime_boot_id,cli_database_identity,request_fingerprint,claim_id,created_at,origin_state)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(session_id) DO UPDATE SET create_request_id=excluded.create_request_id,native_id=excluded.native_id,device_id=excluded.device_id,workspace_id=excluded.workspace_id,runtime_boot_id=excluded.runtime_boot_id,cli_database_identity=excluded.cli_database_identity,request_fingerprint=excluded.request_fingerprint,claim_id=excluded.claim_id,origin_state=excluded.origin_state`)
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
      }
      if (database.isTransaction) database.exec("COMMIT");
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
    const prior = database
      .prepare(`SELECT result FROM managed_commands
        WHERE ${claimMatch} AND phase='resolved' AND json_valid(result)`)
      .get(key);
    if (typeof prior?.result !== "string") return;
    const recorded: unknown = JSON.parse(prior.result);
    if (isRecord(recorded)) return recorded;
  } finally {
    database.close();
  }
}
