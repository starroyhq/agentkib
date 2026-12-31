import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  isAgyManagedProfileEvidence,
  submittedIntentSnapshotIsProven,
} from "../../managed/submitted-intent-replay";
import { readManagedLedgerSchemaVersion } from "../../managed/managed-ledger-schema";
import {
  readManagedBindingFrom,
  managedBindingOriginColumn,
  type ManagedBinding,
  type ManagedBindingIdentity,
} from "../../sessions/managed-bindings";
import { readSharedSlotOwnerFrom } from "../../sessions/shared-slot-leases";
import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_NATIVE_ID_PATTERN } from "./antigravity-local-store";
import { isRecord } from "./antigravity-frame-value";
import { readCreateOriginSql, readOriginBindingFrom } from "./create-origin-binding";
import { verifiedCreateWithoutPrompt } from "./upgrade-command-candidates";
import { exactBindingLease } from "./upgrade-command-proof";
import {
  classifyReleasedCreateDomain,
  releasedPendingCreate,
  type ReleasedCreateContext,
} from "./released-create-proof";

type Target = { sessionId: string; nativeId?: string; workspaceId?: string };
type Action =
  | {
      kind: "create";
      target: Required<Target>;
      physicalIdentity: () => string | null;
      requestId: string;
    }
  | {
      kind: "unbound";
      target: Target;
      physicalIdentity: () => string | null;
      privateFacility: boolean;
      released: ReleasedCreateContext;
    }
  | {
      kind: "bound";
      target: Required<Target>;
      physicalIdentity: () => string | null;
      binding: ManagedBinding;
      runtimeBootId: string;
      verifyPrivateScope: (physicalIdentity: string) => void;
    };

type Verdict = "allowed" | "resolve-target" | "refused";

type Command = {
  request_id: string;
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  evidence: string | null;
  result: string | null;
  intent: string | null;
  ledger_row_state: string | null;
  preservation_state: string | null;
  settlement_state: string | null;
};

function hasTable(database: DatabaseSync, name: string) {
  const row = database.prepare("SELECT type FROM sqlite_schema WHERE name=?").get(name);
  if (row && row.type !== "table") throw new Error("invalid-create-evidence-source");
  return row !== undefined;
}

function readRecord(serialized: string | null) {
  if (!serialized) return undefined;
  try {
    const value: unknown = JSON.parse(serialized);
    if (isRecord(value)) return value;
  } catch {
    // Classification retains the original row and its other evidence.
  }
}

function sameNative(left: unknown, right: unknown) {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    left.toLowerCase() === right.toLowerCase()
  );
}

function currentNative(value: unknown): value is string {
  return typeof value === "string" && ANTIGRAVITY_NATIVE_ID_PATTERN.test(value);
}

function physicalId(value: unknown): value is string {
  return typeof value === "string" && /^\d+:\d+$/.test(value);
}

function rowsForCreateProof(database: DatabaseSync, target: Target, requestIds: string[]) {
  const columns = new Set(
    database
      .prepare("PRAGMA table_info(managed_commands)")
      .all()
      .map(({ name }) => name),
  );
  // Compatibility: Old command ledgers may not have an intent snapshot column.
  const snapshot = columns.has("submitted_intent_snapshot") ? "submitted_intent_snapshot" : "NULL";
  // Compatibility: Legacy command ledgers do not carry a separate settlement state.
  const state = (name: string) => (columns.has(name) ? name : "NULL");
  const evidence = "CASE WHEN json_valid(evidence) THEN evidence END";
  const result = "CASE WHEN json_valid(result) THEN result END";
  const intent = `CASE WHEN json_valid(${snapshot}) THEN ${snapshot} END`;
  // Bring in every create marker and direct association. JSON errors only
  // disable that document's lookup keys. They do not exclude the row.
  return database
    .prepare(`SELECT request_id,session_id,fingerprint,device_id,claim_version,phase,evidence,result,
      ${snapshot} AS intent,${state("ledger_row_state")} AS ledger_row_state,
      ${state("preservation_state")} AS preservation_state,${state("settlement_state")} AS settlement_state
    FROM managed_commands
    WHERE session_id GLOB 'antigravity-create:*'
      OR request_id IN (SELECT value FROM json_each($requests))
      OR json_extract(${evidence},'$.agyCreateSessionId')=$sessionId
      OR json_type(${evidence},'$.agyPrivateCreate') IS NOT NULL
      OR (json_extract(${evidence},'$.operation')='create'
        AND json_extract(${evidence},'$.executionMode')='antigravity-acp-managed')
      OR json_extract(${intent},'$.source')='antigravity-managed-create'
      OR json_extract(${intent},'$.productionEntry')='session-provider.create'
      OR (json_extract(${result},'$.operation') IN ('create','antigravity-create')
        AND (json_extract(${result},'$.sessionId')=$sessionId
          OR json_extract(${result},'$.nativeId')=$nativeId COLLATE NOCASE))
      OR (json_extract(${evidence},'$.operation')='create'
        AND (session_id=$sessionId OR json_extract(${evidence},'$.nativeId')=$nativeId COLLATE NOCASE))
      OR (json_extract(${intent},'$.operation')='create'
        AND json_extract(${intent},'$.sessionId')= 'antigravity-create:' || request_id)
    `)
    .iterate({
      sessionId: target.sessionId,
      nativeId: target.nativeId ?? null,
      requests: JSON.stringify(requestIds),
    }) as Iterable<Command>;
}

function bindingsForTarget(database: DatabaseSync, target: Target) {
  // Compatibility: Ordinary unbound sessions can predate the managed bindings table.
  if (!hasTable(database, "managed_bindings")) return [];
  return database
    .prepare(`SELECT session_id AS sessionId, provider, host_id AS hostId
    FROM managed_bindings
    WHERE session_id=? OR (provider='antigravity' AND native_id=? COLLATE NOCASE)`)
    .all(target.sessionId, target.nativeId ?? null)
    .map((row) => {
      if (
        row.provider !== "antigravity" ||
        typeof row.hostId !== "string" ||
        typeof row.sessionId !== "string"
      )
        throw new Error("invalid-create-binding");
      const binding = readManagedBindingFrom(database, {
        provider: "antigravity",
        sessionId: row.sessionId,
        hostId: row.hostId,
      });
      if (!("binding" in binding)) throw new Error("invalid-create-binding");
      return binding.binding;
    });
}

function readOrigins(database: DatabaseSync, target: Target, selected?: ManagedBinding) {
  // Compatibility: Unversioned ledgers can predate the origin table.
  if (!hasTable(database, "managed_session_origins")) {
    if (readManagedLedgerSchemaVersion(database) !== 0)
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    return [];
  }
  // Compile the real read even when no row is associated.
  database.prepare(readCreateOriginSql);
  return database
    .prepare(`SELECT session_id AS sessionId,create_request_id AS requestId
    FROM managed_session_origins WHERE session_id=? OR native_id=? COLLATE NOCASE OR create_request_id=?`)
    .all(target.sessionId, target.nativeId ?? null, selected?.originRequestId ?? null)
    .map((row) => {
      if (typeof row.sessionId !== "string" || typeof row.requestId !== "string")
        throw new Error("invalid-create-origin");
      return { sessionId: row.sessionId, requestId: row.requestId };
    });
}

function provesSharedRefusalIdentity(
  row: Command,
  evidence: Record<string, unknown>,
  receipt: Record<string, unknown> | undefined,
) {
  const intent = readRecord(row.intent);
  const identity = intent?.targetIdentity;
  return !!(
    intent &&
    submittedIntentSnapshotIsProven(intent) &&
    intent.operation === "create" &&
    intent.source === "antigravity-managed-create" &&
    intent.productionEntry === "session-provider.create" &&
    intent.requestId === row.request_id &&
    intent.intentId === row.request_id &&
    intent.attemptId === row.request_id &&
    intent.sessionId === row.session_id &&
    intent.deviceId === row.device_id &&
    intent.workspaceId === evidence.workspaceId &&
    intent.runtimeBootId === evidence.runtimeBootId &&
    isRecord(identity) &&
    identity.sessionId === row.session_id &&
    identity.deviceId === row.device_id &&
    identity.workspaceId === evidence.workspaceId &&
    identity.runtimeBootId === evidence.runtimeBootId &&
    intent.fingerprint === row.fingerprint &&
    evidence.fingerprint === row.fingerprint &&
    receipt?.fingerprint === row.fingerprint &&
    receipt.requestFingerprint === row.fingerprint
  );
}

function provesOtherSharedDomain(
  database: DatabaseSync,
  row: Command,
  evidence: Record<string, unknown> | undefined,
  receipt: Record<string, unknown> | undefined,
  target: Target,
  sharedBindings: ManagedBinding[],
  getPhysicalIdentity: () => string | null,
) {
  if (
    !evidence ||
    !isAgyManagedProfileEvidence(evidence) ||
    evidence.agyPrivateCreate !== undefined ||
    row.session_id === target.sessionId
  )
    return false;
  const historical = evidence.agyLease;
  if (!isRecord(historical) || typeof historical.bindingHostId !== "string") return false;
  const key = evidence.agyCreateSessionId ?? receipt?.sessionId;
  if (typeof key !== "string" || key === target.sessionId) return false;
  // Resolve the historical command's binding even if it has a different native ID.
  const recalled = sharedBindings.find((binding) => binding.sessionId === key);
  const own = recalled
    ? { binding: recalled }
    : readManagedBindingFrom(database, {
        provider: "antigravity",
        sessionId: key,
        hostId: historical.bindingHostId,
      });
  if (!("binding" in own)) return false;
  const shared = own.binding;
  if (
    shared.storageScope !== "shared-slot" ||
    !exactBindingLease(evidence, shared) ||
    evidence.workspaceId !== shared.workspaceId ||
    (receipt?.sessionId != null && receipt.sessionId !== key) ||
    (receipt?.nativeId !== undefined && !sameNative(receipt.nativeId, shared.nativeId)) ||
    (shared.originRequestId != null && shared.originRequestId !== row.request_id) ||
    !physicalId(evidence.cliDatabaseIdentity) ||
    evidence.cliDatabaseIdentity === getPhysicalIdentity()
  )
    return false;
  if (!shared.slotId) return false;
  const current = readSharedSlotOwnerFrom(database, shared.slotId);
  const leaseProven =
    !!current &&
    current.bindingHostId === historical.bindingHostId &&
    typeof historical.leaseEpoch === "number" &&
    (current.leaseEpoch > historical.leaseEpoch ||
      (current.leaseEpoch === historical.leaseEpoch &&
        current.slotId === shared.slotId &&
        current.hostInstanceId === historical.hostInstanceId));
  if (
    !leaseProven ||
    row.phase !== "resolved" ||
    row.ledger_row_state !== "resolved" ||
    row.preservation_state !== "not-applicable"
  )
    return false;
  if (row.settlement_state === "rejected")
    return (
      verifiedCreateWithoutPrompt(row, evidence, receipt, key) &&
      provesSharedRefusalIdentity(row, evidence, receipt)
    );
  return (
    row.settlement_state === "completed" &&
    hasSettledNeighborOrigin(database, key, row.request_id, shared)
  );
}

function definitelyDifferentTarget(
  target: Target,
  evidence: Record<string, unknown> | undefined,
  receipt: Record<string, unknown> | undefined,
  sessionKey: (native: string) => string,
  savedPhysicalIdentity: unknown,
  getPhysicalIdentity: () => string | null,
  otherTrajectory: (native: string) => string | null,
) {
  const other = evidence?.nativeId;
  if (!currentNative(other) || sameNative(other, target.nativeId)) return false;
  const key = sessionKey(other);
  if (
    key === target.sessionId ||
    (evidence?.agyCreateSessionId !== key && receipt?.sessionId !== key) ||
    (evidence?.agyCreateSessionId !== undefined && evidence.agyCreateSessionId !== key) ||
    (receipt?.sessionId !== undefined && receipt.sessionId !== key) ||
    (receipt?.nativeId !== undefined && !sameNative(receipt.nativeId, other))
  )
    return false;
  if (!target.nativeId) return false;
  const own = getPhysicalIdentity();
  const different = otherTrajectory(other);
  return (
    !!own &&
    !!different &&
    own !== different &&
    (savedPhysicalIdentity === undefined || savedPhysicalIdentity === different)
  );
}

function matchesCurrentBinding(current: ManagedBinding | undefined, selected: ManagedBinding) {
  return (
    current?.retiredAt === null &&
    current.sessionId === selected.sessionId &&
    current.hostId === selected.hostId &&
    current.nativeId === selected.nativeId &&
    current.createdAt === selected.createdAt &&
    current.workspaceId === selected.workspaceId &&
    current.workspaceRoot === selected.workspaceRoot &&
    current.verifiedCwd === selected.verifiedCwd &&
    current.storageScope === selected.storageScope &&
    current.ownershipMode === selected.ownershipMode &&
    (current.originRequestId ?? null) === (selected.originRequestId ?? null)
  );
}

function hasSettledNeighborOrigin(
  database: DatabaseSync,
  key: string,
  requestId: string,
  sharedBinding?: ManagedBinding,
) {
  if (!hasTable(database, "managed_session_origins")) return false;
  const origin = readOriginBindingFrom(database, key, sharedBinding && { sharedBinding });
  return origin?.createRequestId === requestId && origin.claimFailureFields.length === 0;
}

function hasCreateRegistration(database: DatabaseSync, row: Command, nativeId?: string) {
  if (!hasTable(database, "managed_session_origins"))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  if (
    database
      .prepare(`SELECT 1 FROM managed_session_origins
      WHERE create_request_id=? OR claim_id=? OR native_id=? COLLATE NOCASE LIMIT 1`)
      .get(row.request_id, row.session_id, nativeId ?? null)
  )
    return true;
  if (!hasTable(database, "managed_bindings")) return false;
  const origin = managedBindingOriginColumn(database);
  return !!database
    .prepare(`SELECT 1 FROM managed_bindings
    WHERE ${origin}=? OR (provider='antigravity' AND native_id=? COLLATE NOCASE) LIMIT 1`)
    .get(row.request_id, nativeId ?? null);
}

function classifyHistory(
  database: DatabaseSync,
  action: Action,
  sessionKey: (native: string) => string,
  trajectory: (native: string) => string | null,
): Verdict {
  const { target } = action;
  const bindings = bindingsForTarget(database, target);
  const shared = bindings.filter((binding) => binding.storageScope === "shared-slot");
  const defaults = bindings.filter((binding) => binding.storageScope === "provider-default");
  const selected = action.kind === "bound" ? action.binding : undefined;
  if (shared.some((binding) => binding.sessionId === target.sessionId)) return "refused";

  if (selected) {
    if (defaults.length !== 1 || !matchesCurrentBinding(defaults[0], selected)) return "refused";
  } else if (defaults.length) return "refused";

  let havePhysical = false;
  let sampled: string | null = null;
  const physical = () => {
    if (!havePhysical) {
      havePhysical = true;
      sampled = action.physicalIdentity();
    }
    return sampled;
  };
  const unresolvedTarget = !target.nativeId;
  const origins = readOrigins(database, target, selected);
  const sameOrigin = origins.filter(({ sessionId }) => sessionId === target.sessionId);
  if (sameOrigin.length > 1 || (sameOrigin.length && action.kind === "create")) return "refused";
  const origin = sameOrigin.length
    ? readOriginBindingFrom(
        database,
        target.sessionId,
        action.kind === "bound" ? "private-create" : undefined,
      )
    : undefined;
  let authorizedRequest: string | undefined;
  if (sameOrigin.length) {
    if (
      !origin ||
      origin.claimFailureFields.length ||
      (action.kind === "unbound" && action.privateFacility) ||
      sessionKey(origin.nativeId) !== target.sessionId ||
      (target.workspaceId !== undefined && origin.workspaceId !== target.workspaceId) ||
      (target.nativeId &&
        (origin.nativeId !== target.nativeId || origin.cliDatabaseIdentity !== physical()))
    )
      return "refused";
    if (action.kind === "bound") {
      const { binding } = action;
      if (
        origin.createRequestId !== binding.originRequestId ||
        origin.workspaceId !== binding.workspaceId ||
        origin.runtimeBootId !== action.runtimeBootId ||
        !physical()
      )
        return "refused";
      action.verifyPrivateScope(physical()!);
    }
    authorizedRequest = origin.createRequestId;
  } else if (selected?.originRequestId) return "refused";
  // Compatibility: Old default bindings without a create origin still require a full history scan.

  const history = new Set(origins.map((row) => row.requestId));
  if (selected?.originRequestId) history.add(selected.originRequestId);
  for (const row of rowsForCreateProof(database, target, [...history])) {
    if (action.kind === "create" && row.request_id === action.requestId) continue; // exact preimage is proven by the caller
    const evidence = readRecord(row.evidence);
    const receipt = readRecord(row.result);
    const sharedDomain = provesOtherSharedDomain(
      database,
      row,
      evidence,
      receipt,
      target,
      shared,
      physical,
    );
    if (sharedDomain) {
      history.delete(row.request_id);
      continue;
    }
    const direct =
      row.session_id === target.sessionId ||
      evidence?.agyCreateSessionId === target.sessionId ||
      receipt?.sessionId === target.sessionId ||
      sameNative(evidence?.nativeId, target.nativeId) ||
      sameNative(receipt?.nativeId, target.nativeId) ||
      origins.some(({ requestId }) => requestId === row.request_id);
    const sameFile =
      physicalId(evidence?.cliDatabaseIdentity) &&
      !!target.nativeId &&
      evidence.cliDatabaseIdentity === physical();
    history.delete(row.request_id);
    if (row.request_id === authorizedRequest) {
      if (evidence?.agyPrivateCreate !== undefined && action.kind === "unbound") return "refused";
      continue;
    }
    if (
      row.phase === "resolved" &&
      row.ledger_row_state === "resolved" &&
      row.preservation_state === "not-applicable" &&
      row.settlement_state === "rejected" &&
      evidence &&
      verifiedCreateWithoutPrompt(row, evidence, receipt)
    )
      continue;
    if (direct || sameFile) return "refused";
    // A shared candidate must prove its own slot and lease before it is independent.
    if (evidence?.agyLease !== undefined) {
      if (unresolvedTarget) continue;
      return "refused";
    }

    // A completed neighbor can corroborate the real key through its receipt.
    const otherNative = evidence?.nativeId;
    const otherKey = evidence?.agyCreateSessionId ?? receipt?.sessionId;
    if (
      target.nativeId &&
      currentNative(otherNative) &&
      typeof otherKey === "string" &&
      sessionKey(otherNative) === otherKey &&
      otherKey !== target.sessionId &&
      !sameNative(otherNative, target.nativeId)
    ) {
      if (
        definitelyDifferentTarget(
          target,
          evidence,
          receipt,
          sessionKey,
          evidence?.cliDatabaseIdentity,
          physical,
          trajectory,
        )
      )
        continue;
      // The old file may have been retired normally. Separate, mutually
      // consistent modern dispatch identities still identify two sessions.
      if (
        evidence?.agyCreateSessionId === otherKey &&
        !receipt &&
        physicalId(evidence.cliDatabaseIdentity) &&
        physical() &&
        evidence.cliDatabaseIdentity !== physical()
      )
        continue;
      if (
        row.phase === "resolved" &&
        receipt?.sessionId === otherKey &&
        sameNative(receipt.nativeId, otherNative) &&
        receipt.cliDatabaseIdentity === evidence?.cliDatabaseIdentity &&
        hasSettledNeighborOrigin(database, otherKey, row.request_id)
      )
        continue;
    }

    if (unresolvedTarget) continue;
    if (
      action.kind === "unbound" &&
      !action.privateFacility &&
      target.nativeId &&
      target.workspaceId &&
      sessionKey(target.nativeId) === target.sessionId
    ) {
      const candidate = releasedPendingCreate(
        row,
        evidence,
        readRecord(row.intent),
        action.released.runtimeBootId,
      );
      // Compatibility: An unlocated older create cannot authorize another target.
      // A unique settled origin only permits its own non-private continuation.
      const settledNeighbor =
        authorizedRequest &&
        evidence &&
        isAgyManagedProfileEvidence(evidence) &&
        !Object.hasOwn(evidence, "agyPrivateCreate") &&
        !Object.hasOwn(evidence, "agyLease") &&
        !Object.hasOwn(evidence, "agyCreateSessionId") &&
        row.phase === "dispatched" &&
        row.ledger_row_state === "dispatched" &&
        row.settlement_state === "pending" &&
        row.result === null;
      if (candidate || settledNeighbor) {
        const ownFile = physical();
        const oldFile = currentNative(otherNative) ? trajectory(otherNative) : null;
        // Current physical association is counterevidence even when the old
        // workspace or summary has retired, or the target has a settled origin.
        if (ownFile && oldFile === ownFile) return "refused";
        if (candidate && hasCreateRegistration(database, row, candidate.nativeId)) return "refused";
        if (candidate) {
          const domain = classifyReleasedCreateDomain(
            candidate,
            { nativeId: target.nativeId, workspaceId: target.workspaceId },
            ownFile,
            oldFile,
            action.released,
          );
          if (domain === "conflict") return "refused";
          if (domain === "independent") continue;
        }
        if (settledNeighbor && ownFile) continue;
      }
    }
    return "refused";
  }
  if (history.size) return "refused";
  return unresolvedTarget ? "resolve-target" : "allowed";
}

function readActionProof(
  dataDir: string,
  action: Action,
  sessionKey: (native: string) => string,
  trajectory: (native: string) => string | null,
  dispatchDatabase?: DatabaseSync,
) {
  if (dispatchDatabase) return classifyHistory(dispatchDatabase, action, sessionKey, trajectory);
  return withManagedLedgerReader(
    dataDir,
    (database) => {
      database.exec("BEGIN");
      try {
        return classifyHistory(database, action, sessionKey, trajectory);
      } finally {
        database.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
}

const refuse = () => new AcpUndispatchedError("control-outcome-unconfirmed");

/** A first prompt may reach the native library before its binding commits. */
export function assertNoUnboundPrivateCreate(
  dataDir: string,
  target: Target,
  privateFacility: boolean,
  trajectory: (native: string) => string | null,
  sessionKey: (native: string) => string,
  released: ReleasedCreateContext,
  dispatchDatabase?: DatabaseSync,
) {
  const decision = readActionProof(
    dataDir,
    {
      kind: "unbound",
      target,
      privateFacility,
      released,
      physicalIdentity: () => (target.nativeId ? trajectory(target.nativeId) : null),
    },
    sessionKey,
    trajectory,
    dispatchDatabase,
  );
  if (decision === "allowed" || (!target.nativeId && decision === "resolve-target")) return;
  // A fresh data root has no ledger before any managed action.
  if (decision === null && !privateFacility) return;
  throw refuse();
}

export function assertPrivateBindingAction(
  dataDir: string,
  binding: ManagedBinding,
  runtimeBootId: string,
  physicalIdentity: string | null,
  sessionKey: (native: string) => string,
  trajectory: (native: string) => string | null,
  verifyPrivateScope: (physicalIdentity: string) => void,
  dispatchDatabase?: DatabaseSync,
) {
  if (
    readActionProof(
      dataDir,
      {
        kind: "bound",
        target: binding,
        binding,
        runtimeBootId,
        physicalIdentity: () => physicalIdentity,
        verifyPrivateScope,
      },
      sessionKey,
      trajectory,
      dispatchDatabase,
    ) !== "allowed"
  )
    throw refuse();
}

/** Both the preflight snapshot and the dispatch transaction adjudicate the same target. */
export function assertNewPrivateCreateIdentity(
  database: DatabaseSync,
  identity: ManagedBindingIdentity,
  physicalIdentity: string | null,
  requestId: string,
  sessionKey: (native: string) => string,
  trajectory: (native: string) => string | null,
) {
  if (
    !physicalIdentity ||
    sessionKey(identity.nativeId) !== identity.sessionId ||
    classifyHistory(
      database,
      {
        kind: "create",
        target: identity,
        requestId,
        physicalIdentity: () => physicalIdentity,
      },
      sessionKey,
      trajectory,
    ) !== "allowed"
  )
    throw refuse();
}
