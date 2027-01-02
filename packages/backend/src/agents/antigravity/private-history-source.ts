import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  failClosedManagedReplay,
  isAgyManagedProfileEvidence,
  type ManagedCommandReplayRow,
} from "../../managed/submitted-intent-replay";
import type { ManagedBinding } from "../../sessions/managed-bindings";
import { readAntigravityTargetRepair } from "../../sessions/worker-restart-budget";
import { antigravityShallowSupport } from "./acp-enabled";
import { isRecord } from "./antigravity-frame-value";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { readCreateOriginSql } from "./create-origin-binding";
import { privateCreateConfigured, privateCreateScope } from "./private-create";
import { assertPrivateBindingAction } from "./private-create-ledger";
import { readUpgradeCommandRecord, type UpgradeCommandRow } from "./upgrade-command-candidates";
import {
  hasAntigravityAcceptanceCounterevidence,
  hasAntigravityRefusalCounterevidence,
} from "./upgrade-command-proof";

const unconfirmed = () => new Error("control-outcome-unconfirmed");

/** The private create is settled under its synthetic key. Check subsequent attempts separately. */
function assertSettledHistory(database: DatabaseSync, binding: ManagedBinding, physical: string) {
  const evidence = "CASE WHEN json_valid(evidence) THEN evidence END";
  const receipt = "CASE WHEN json_valid(result) THEN result END";
  const intent =
    "CASE WHEN json_valid(submitted_intent_snapshot) THEN submitted_intent_snapshot END";
  const rows = database
    .prepare(`SELECT request_id,session_id,device_id,claim_version,fingerprint,phase,evidence,result,
      submitted_intent_snapshot,ledger_row_state,preservation_state,settlement_state
      FROM managed_commands WHERE request_id<>$origin AND (
        session_id=$session
        OR json_extract(${receipt},'$.sessionId')=$session
        OR json_extract(${receipt},'$.cliDatabaseIdentity')=$physical
        OR json_extract(${evidence},'$.sessionId')=$session
        OR json_extract(${evidence},'$.cliDatabaseIdentity')=$physical
        OR json_extract(${intent},'$.sessionId')=$session
        OR json_extract(${intent},'$.targetIdentity.sessionId')=$session
        OR json_extract(${intent},'$.targetIdentity.physicalLibraryIdentity')=$physical
        OR (json_type(${evidence},'$.agyLease') IS NOT 'object' AND (
          json_extract(${evidence},'$.nativeId')=$native COLLATE NOCASE
          OR json_extract(${receipt},'$.nativeId')=$native COLLATE NOCASE
          OR json_extract(${intent},'$.targetIdentity.nativeId')=$native COLLATE NOCASE))
      )`)
    .iterate({
      origin: binding.originRequestId ?? null,
      session: binding.sessionId,
      native: binding.nativeId,
      physical,
    }) as Iterable<UpgradeCommandRow & ManagedCommandReplayRow>;
  for (const row of rows) {
    const proof = readUpgradeCommandRecord(row.evidence);
    const result = readUpgradeCommandRecord(row.result);
    if (
      !proof ||
      !result ||
      row.session_id !== binding.sessionId ||
      row.claim_version !== 1 ||
      row.phase !== "resolved" ||
      row.ledger_row_state !== "resolved" ||
      row.preservation_state !== "not-applicable" ||
      proof.executionMode !== "antigravity-acp-managed" ||
      typeof proof.operation !== "string" ||
      proof.workspaceId !== binding.workspaceId ||
      !row.device_id ||
      typeof proof.runtimeBootId !== "string" ||
      !proof.runtimeBootId ||
      result.runtimeBootId !== proof.runtimeBootId ||
      result.requestId !== row.request_id ||
      result.sessionId !== binding.sessionId ||
      proof.agyLease !== undefined ||
      result.agyLease !== undefined ||
      proof.reason === "control-outcome-unconfirmed" ||
      result.reason === "control-outcome-unconfirmed"
    )
      throw unconfirmed();
    const target = { sessionId: binding.sessionId, requestId: row.request_id };
    if (
      row.settlement_state === "rejected" &&
      result.accepted === false &&
      result.completed === false &&
      result.controlOutcome === "not-dispatched" &&
      !hasAntigravityRefusalCounterevidence(result, proof, row.device_id, target)
    )
      continue;
    if (
      row.settlement_state !== "completed" ||
      result.accepted !== true ||
      result.completed !== true ||
      result.controlOutcome !== "accepted" ||
      proof.nativeId !== binding.nativeId ||
      proof.cliDatabaseIdentity !== physical ||
      (row.submitted_intent_snapshot !== null && !isAgyManagedProfileEvidence(proof)) ||
      hasAntigravityAcceptanceCounterevidence(result, proof, row.device_id, false, target) ||
      failClosedManagedReplay(row, row.request_id)
    )
      throw unconfirmed();
    if (proof.operation === "send") {
      const terminal = proof.agyPromptTerminal;
      if (
        !isAgyManagedProfileEvidence(proof) ||
        !isRecord(terminal) ||
        typeof terminal.rpcId !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(terminal.rpcId) ||
        typeof terminal.at !== "number" ||
        !Number.isSafeInteger(terminal.at) ||
        terminal.at < binding.createdAt ||
        !["completed", "max_tokens", "max_turn_requests"].includes(String(terminal.outcome))
      )
        throw unconfirmed();
    }
  }
}

/** A historical create generation proves the old target only. It never grants a new attachment. */
export function privateHistorySource(
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  binding: ManagedBinding,
  sessionKey: (native: string) => string,
) {
  if (
    antigravityShallowSupport(environment) ||
    !privateCreateConfigured(environment) ||
    binding.provider !== "antigravity" ||
    binding.storageScope !== "provider-default" ||
    binding.ownershipMode !== "agentkib-managed" ||
    binding.slotId !== null ||
    binding.retiredAt !== null ||
    !binding.originRequestId ||
    binding.workspaceRoot !== binding.verifiedCwd ||
    sessionKey(binding.nativeId) !== binding.sessionId
  )
    throw new Error("session-unavailable");
  const scope = privateCreateScope({ dataDir, environment }, binding.verifiedCwd);
  const local = new AntigravityLocalStore(scope.environment);
  const root = local.cliRoot();
  if (!root) throw new Error("session-unavailable");
  const version = local.proveHistoryWorkspace(binding.nativeId, binding.verifiedCwd);
  const physical = version.cliDatabaseIdentity;
  if (!physical || !version.cli || version.appIde !== null) throw new Error("session-unavailable");
  const proven = withManagedLedgerReader(
    dataDir,
    (database) => {
      database.exec("BEGIN");
      try {
        const origin = database.prepare(readCreateOriginSql).get(binding.sessionId);
        if (
          typeof origin?.runtimeBootId !== "string" ||
          !origin.runtimeBootId ||
          !origin.deviceId ||
          !origin.requestFingerprint ||
          readAntigravityTargetRepair(database, binding) !== "clear"
        )
          throw unconfirmed();
        // Reuse the private origin, current binding and neighboring create checks in this
        // read transaction. The original generation remains valid across a backend restart.
        assertPrivateBindingAction(
          dataDir,
          binding,
          origin.runtimeBootId,
          physical,
          sessionKey,
          (id) => local.trajectoryVersion(id, true, true).cliDatabaseIdentity,
          scope.verify,
          database,
        );
        assertSettledHistory(database, binding, physical);
        return true;
      } finally {
        database.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
  if (!proven) throw unconfirmed();
  scope.verify();
  const current = local.trajectoryVersion(binding.nativeId, true, true);
  if (current.cli !== version.cli || current.appIde !== null)
    throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
  return { version: { ...version, cliDatabaseIdentity: physical }, root };
}
