import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "./antigravity-frame-value";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  failClosedManagedReplay,
  isAgyManagedProfileEvidence,
  type ManagedCommandReplayRow,
} from "../../managed/submitted-intent-replay";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { exactBindingLease } from "./upgrade-command-proof";

type OriginProfile =
  | "private-create"
  | { sharedBinding: ManagedBinding; requireSessionAssociation?: true };

type OriginBinding = {
  sessionId: string;
  createRequestId: string;
  nativeId: string;
  deviceId: string;
  workspaceId: string;
  runtimeBootId: string;
  cliDatabaseIdentity: string;
  requestFingerprint: string;
  claimId: string;
  originState: string;
  claimFailureFields: string[];
};

export const readCreateOriginSql = `SELECT session_id AS sessionId,create_request_id AS createRequestId,native_id AS nativeId,
  device_id AS deviceId,workspace_id AS workspaceId,runtime_boot_id AS runtimeBootId,
  cli_database_identity AS cliDatabaseIdentity,request_fingerprint AS requestFingerprint,
  claim_id AS claimId,origin_state AS originState
  FROM managed_session_origins WHERE session_id=?`;

export function readOriginBinding(
  dataDir: string,
  sessionId: string,
  profile?: OriginProfile,
): OriginBinding | undefined {
  return (
    withManagedLedgerReader(dataDir, (database) =>
      readOriginBindingFrom(database, sessionId, profile),
    ) ?? undefined
  );
}

export function readOriginBindingFrom(
  database: DatabaseSync,
  sessionId: string,
  profile?: OriginProfile,
): OriginBinding | undefined {
  const origin = database.prepare(readCreateOriginSql).get(sessionId) as OriginBinding | undefined;
  if (!origin) return undefined;
  const claim = database
    .prepare("SELECT * FROM managed_commands WHERE request_id=?")
    .get(origin.createRequestId) as
    | (ManagedCommandReplayRow & {
        request_id: string;
        claim_version: number;
      })
    | undefined;
  const claimFailureFields: string[] = [];
  const shared = typeof profile === "object" ? profile.sharedBinding : undefined;
  if (origin.originState !== "accepted-completed") claimFailureFields.push("originState");
  if (!/^\d+:\d+$/.test(origin.cliDatabaseIdentity)) claimFailureFields.push("cliDatabaseIdentity");
  if (!claim) claimFailureFields.push("createClaim");
  else {
    if (claim.request_id !== origin.createRequestId) claimFailureFields.push("createRequestId");
    if (claim.session_id !== origin.claimId) claimFailureFields.push("claimId");
    if (claim.device_id !== origin.deviceId) claimFailureFields.push("deviceId");
    if (claim.fingerprint !== origin.requestFingerprint)
      claimFailureFields.push("requestFingerprint");
    if (claim.phase !== "resolved") claimFailureFields.push("claimPhase");
    if (claim.claim_version !== 1 || failClosedManagedReplay(claim, origin.createRequestId))
      claimFailureFields.push("claimReceipt");
    if (origin.claimId !== `antigravity-create:${origin.createRequestId}`)
      claimFailureFields.push("claimId");
    if (
      claim.ledger_row_state !== "resolved" ||
      claim.preservation_state !== "not-applicable" ||
      claim.settlement_state !== "completed"
    )
      claimFailureFields.push("claimSettlement");
    let evidence: Record<string, unknown> | undefined;
    try {
      const parsed = claim.evidence ? JSON.parse(claim.evidence) : undefined;
      if (isRecord(parsed)) evidence = parsed;
    } catch {
      claimFailureFields.push("claimEvidence");
    }
    if (!evidence) claimFailureFields.push("claimEvidence");
    else {
      if (evidence.operation !== "create") claimFailureFields.push("claimOperation");
      if (
        shared
          ? shared.storageScope !== "shared-slot" ||
            shared.sessionId !== sessionId ||
            !exactBindingLease(evidence, shared) ||
            evidence.agyPrivateCreate !== undefined
          : Object.hasOwn(evidence, "agyLease")
      )
        claimFailureFields.push("claimLease");
      if (
        Object.hasOwn(evidence, "agyFirstPromptWritten") &&
        evidence.agyFirstPromptWritten !== true
      )
        claimFailureFields.push("claimFirstPromptWritten");
      // Compatibility: Released non-private create evidence may omit the real session key.
      const oldNonPrivate =
        profile !== "private-create" &&
        !(typeof profile === "object" && profile.requireSessionAssociation) &&
        !Object.hasOwn(evidence, "agyPrivateCreate") &&
        !Object.hasOwn(evidence, "agyCreateSessionId");
      if (
        !isAgyManagedProfileEvidence(evidence) ||
        (!oldNonPrivate && evidence.agyCreateSessionId !== origin.sessionId) ||
        (profile === "private-create" && evidence.agyPrivateCreate !== true)
      )
        claimFailureFields.push("claimAssociation");
      if (evidence.workspaceId !== origin.workspaceId) claimFailureFields.push("workspaceId");
      if (evidence.runtimeBootId !== origin.runtimeBootId) claimFailureFields.push("runtimeBootId");
      if (evidence.nativeId !== origin.nativeId) claimFailureFields.push("nativeId");
      if (evidence.cliDatabaseIdentity !== origin.cliDatabaseIdentity)
        claimFailureFields.push("cliDatabaseIdentity");
    }
    if (!claim.result) claimFailureFields.push("claimResult");
    else {
      let result: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(claim.result);
        if (isRecord(parsed)) result = parsed;
      } catch {
        claimFailureFields.push("claimResult");
      }
      if (!result) claimFailureFields.push("claimResult");
      else {
        if (!shared && Object.hasOwn(result, "agyLease")) claimFailureFields.push("claimLease");
        if (result.accepted !== true) claimFailureFields.push("claimAccepted");
        if (result.completed !== true) claimFailureFields.push("claimCompleted");
        if (result.completionObserved !== true) claimFailureFields.push("completionObserved");
        if (result.controlOutcome !== "accepted") claimFailureFields.push("controlOutcome");
        if (result.requestId !== origin.createRequestId) claimFailureFields.push("requestId");
        if (result.sessionId !== origin.sessionId) claimFailureFields.push("sessionId");
        if (result.deviceId !== origin.deviceId) claimFailureFields.push("deviceId");
        if (result.workspaceId !== origin.workspaceId) claimFailureFields.push("workspaceId");
        if (result.runtimeBootId !== origin.runtimeBootId) claimFailureFields.push("runtimeBootId");
        if (result.requestFingerprint !== origin.requestFingerprint)
          claimFailureFields.push("requestFingerprint");
        if (result.nativeId !== origin.nativeId) claimFailureFields.push("nativeId");
        if (result.cliDatabaseIdentity !== origin.cliDatabaseIdentity)
          claimFailureFields.push("cliDatabaseIdentity");
      }
    }
  }
  return { ...origin, claimFailureFields };
}
