import type { DatabaseSync } from "node:sqlite";
import { authorizeQueueEvidenceWrite } from "../../sessions/queue-evidence-commit";
import { activityBlocks } from "../../session-activity";
import { antigravityControlFailure } from "./dispatch-refusal";
import {
  claimManagedCommand,
  notifyManagedCommandResolution,
  openManagedLedger,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { traceAntigravityCommandClaim } from "./admission-trace";
import { notifyD4SettlementObserver, settlementStatus } from "../../d4/settlement-observer";
import { isRecord } from "./antigravity-frame-value";
import { antigravityRecoveryEvidence } from "./recovery-ledger";
import {
  observeScheduledControlSource,
  observeScheduledPreflightRefusal,
  scheduledControlAuthority,
} from "../../sessions/control-claim-observation";
import { readManagedBindingFrom } from "../../sessions/managed-bindings";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { isDeepStrictEqual } from "node:util";
import type { AntigravityControl, AntigravitySessionHost } from "./session-host";
import { sameManagedBinding, type AntigravityRunnerRecord } from "./session-target";
import {
  submittedPreservationState,
  submittedSettlementState,
} from "../../managed/submitted-intent-state";

export function observeAntigravityPromptSource(
  requestId: string,
  record: AntigravityRunnerRecord,
  currentSource: () => string | null,
) {
  const { binding, runner, idleCliVersion } = record;
  const { cliDatabaseIdentity: source } = idleCliVersion;
  const lease = runner.sharedLease;
  const expected = { ...antigravityRecoveryEvidence(record), cliDatabaseIdentity: source };
  observeScheduledControlSource(requestId, (database, declarations) => {
    for (const declaration of declarations) {
      if (!isRecord(declaration)) continue;
      if (
        Object.entries(expected).some(
          ([key, value]) =>
            declaration[key] !== undefined && !isDeepStrictEqual(declaration[key], value),
        ) ||
        (!("agyLease" in expected) && declaration.agyLease !== undefined)
      )
        return "X";
    }
    if (!binding) return "P";
    try {
      const current = readManagedBindingFrom(database, binding);
      if (current.status !== "active" || !sameManagedBinding(current.binding, binding)) return "X";
      if (
        binding.storageScope === "shared-slot" &&
        (!lease || !sharedSlotLeaseMatches(database, lease))
      )
        return "X";
      return source && currentSource() === source ? "P" : "M";
    } catch {
      return "M";
    }
  });
}

export function refuseAntigravityControlPreflight(
  host: AntigravitySessionHost,
  request: AntigravityControl,
  error: unknown,
  started: number,
) {
  observeScheduledPreflightRefusal(request.requestId);
  return {
    accepted: false,
    completed: false,
    sessionId: request.sessionId,
    controlOutcome: "not-dispatched",
    ...antigravityControlFailure(error, request.operation, true, started),
    requestId: request.requestId,
    runtimeBootId: host.runtimeBootId,
  };
}

export function refuseAntigravityCompactingControl(
  host: AntigravitySessionHost,
  request: AntigravityControl,
  live: Parameters<typeof activityBlocks>[0],
) {
  if (activityBlocks(live, request.operation)) {
    observeScheduledPreflightRefusal(request.requestId);
    return host.compactingRejection(request, host.runtimeBootId);
  }
}

function submittedResourceRefs(input: unknown): unknown {
  if (input === undefined) return null;
  if (!Array.isArray(input)) throw new Error("invalid-resource-reference");
  return input.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("invalid-resource-reference");
    const value = entry as Record<string, unknown>;
    if (typeof value.kind !== "string" || !value.kind.trim())
      throw new Error("invalid-resource-reference");
    const result: Record<string, string> = { kind: value.kind };
    for (const key of ["id", "relativePath"]) {
      if (value[key] === undefined) continue;
      if (typeof value[key] !== "string" || !value[key].trim())
        throw new Error("invalid-resource-reference");
      if (key === "relativePath") {
        const relative = value[key];
        if (
          relative.startsWith("/") ||
          relative.startsWith("\\") ||
          /^[A-Za-z]:[\\/]/.test(relative) ||
          relative.split("/").some((part) => part === "." || part === "..")
        )
          throw new Error("invalid-resource-reference");
      }
      result[key] = value[key];
    }
    return result;
  });
}

function submittedInputSnapshot(input: unknown[] | undefined): unknown {
  if (!input?.length) return null;
  return input.map((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return null;
    const value = part as Record<string, unknown>;
    const keys = ["type", "text", "id", "name", "mime", "size", "version"];
    return Object.fromEntries(keys.flatMap((key) => (key in value ? [[key, value[key]]] : [])));
  });
}

export function claimAntigravityControl(
  host: AntigravitySessionHost,
  request: AntigravityControl,
  fingerprint: string,
  record: AntigravityRunnerRecord,
) {
  const { requestId, sessionId } = request;
  const deviceId = request.deviceId ?? null;
  const submittedIntentSnapshot = {
    version: 1,
    operation: request.operation,
    intentId: request.requestId,
    requestId,
    attemptId: request.requestId,
    // The current protocol uses requestId as the canonical intent/attempt ID.
    fingerprint,
    sessionId,
    workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
    deviceId,
    runtimeBootId: host.runtimeBootId,
    targetIdentity: {
      sessionId,
      workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
      deviceId,
      runtimeBootId: host.runtimeBootId,
      nativeId: record.nativeId,
      physicalLibraryIdentity: record.idleCliVersion.cliDatabaseIdentity,
      leaseGeneration: record.runner.sharedLease
        ? {
            bindingHostId: record.runner.sharedLease.bindingHostId,
            slotId: record.runner.sharedLease.slotId,
            leaseEpoch: record.runner.sharedLease.leaseEpoch,
          }
        : null,
    },
    source: "antigravity-managed-control",
    productionEntry: "session-provider.control",
    observedAt: Date.now(),
    text: request.text ?? null,
    input: submittedInputSnapshot(request.input),
    historyReferences: request.historyReferences ?? null,
    historyInputHash: request.historyInputHash ?? null,
    resourceRefs: submittedResourceRefs(request.resourceRefs),
    options: {
      model: request.model ?? null,
      effort: request.effort ?? null,
      serviceTier: request.serviceTier ?? null,
      mode: request.mode ?? null,
      permissionMode: request.permissionMode ?? null,
    },
  };
  const evidence = {
    operation: request.operation,
    requestId,
    sessionId,
    deviceId,
    fingerprint,
    workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
    runtimeBootId: host.runtimeBootId,
    expectedRevision: request.expectedRevision,
    turnId: request.turnId ?? null,
    nativeRequestId: request.approvalId ?? null,
    executionMode: "antigravity-acp-managed",
    ...(scheduledControlAuthority(requestId) && { serialQueueBound: true }),
    ...antigravityRecoveryEvidence(record),
    cliDatabaseIdentity: record.idleCliVersion.cliDatabaseIdentity,
    ...(scheduledControlAuthority(requestId) && {
      cliDatabaseIdentity: record.idleCliVersion.cliDatabaseIdentity,
    }),
    ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
  };
  const previous = traceAntigravityCommandClaim(() =>
    claimManagedCommand(
      host.dataDir,
      requestId,
      sessionId,
      fingerprint,
      deviceId,
      evidence,
      submittedIntentSnapshot,
    ),
  );
  return {
    previous,
    identity: { requestId, sessionId, fingerprint, deviceId, evidence, submittedIntentSnapshot },
  };
}

export type AntigravityControlClaim = {
  requestId: string;
  sessionId: string;
  fingerprint: string;
  deviceId: string | null;
  evidence: Record<string, unknown>;
  submittedIntentSnapshot?: Record<string, unknown>;
};
const claimKey =
  "request_id=? AND session_id=? AND fingerprint=? AND device_id=? AND claim_version=1 AND evidence=?";

function claimParameters({
  requestId,
  sessionId,
  fingerprint,
  deviceId,
  evidence,
}: AntigravityControlClaim) {
  return [requestId, sessionId, fingerprint, deviceId ?? "", JSON.stringify(evidence)] as const;
}

export function canContinueAntigravityDefaultControl(
  dataDir: string,
  claim: AntigravityControlClaim,
  dispatchDatabase?: DatabaseSync,
): boolean {
  const read = (database: DatabaseSync) => {
    // Later setters share the original claim. Every other dispatched command still blocks.
    const row = database
      .prepare(`SELECT
        EXISTS(SELECT 1 FROM managed_commands WHERE ${claimKey}
          AND phase IN ('prepared','dispatched') AND result IS NULL) AND
        NOT EXISTS(SELECT 1 FROM managed_commands WHERE session_id=? AND request_id<>?
          AND phase='dispatched') AS allowed`)
      .get(...claimParameters(claim), claim.sessionId, claim.requestId);
    return row?.allowed === 1;
  };
  return dispatchDatabase
    ? read(dispatchDatabase)
    : (withManagedLedgerReader(dataDir, read) ?? false);
}

/** Settle a refusal only while the original command claim is still intact. */
export function settleAntigravityControlRefusal(
  dataDir: string,
  claim: AntigravityControlClaim,
  result: Record<string, unknown>,
  phase: "prepared" | "dispatched" = "prepared",
): Record<string, unknown> | undefined {
  const identity = claimParameters(claim);
  const database = openManagedLedger(dataDir);
  if (!database) throw new Error("session-unavailable");
  try {
    const current = database
      .prepare(
        `SELECT request_id FROM managed_commands WHERE ${claimKey} AND phase=? AND result IS NULL`,
      )
      .get(...identity, phase);
    if (typeof current?.request_id === "string") {
      authorizeQueueEvidenceWrite("settle", claim.requestId, current.request_id, [
        identity,
        phase,
        result,
      ]);
      const { changes } = database
        .prepare(`UPDATE managed_commands SET phase='resolved',ledger_row_state='resolved',preservation_state=?,settlement_state=?,result=?
        WHERE ${claimKey} AND phase=? AND result IS NULL`)
        .run(
          submittedPreservationState(result),
          submittedSettlementState(result),
          JSON.stringify(result),
          ...identity,
          phase,
        );
      if (changes === 1) {
        if (result.controlOutcome !== "unknown")
          notifyManagedCommandResolution(dataDir, claim.requestId);
        notifyD4SettlementObserver({
          source: result.controlOutcome === "unknown" ? "unknown-withheld" : "refusal",
          requestId: claim.requestId,
          status: settlementStatus(result),
        });
        return result;
      }
    }
    const prior = database
      .prepare(`SELECT result FROM managed_commands WHERE ${claimKey} AND phase='resolved'`)
      .get(...identity);
    if (typeof prior?.result !== "string") return;
    const recorded: unknown = JSON.parse(prior.result);
    if (isRecord(recorded)) return recorded;
  } finally {
    database.close();
  }
}
