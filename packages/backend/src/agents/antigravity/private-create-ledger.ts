import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  hasOriginRequestId,
  verifyManagedBindingRegistrationSchema,
  type ManagedBinding,
  type ManagedBindingIdentity,
} from "../../sessions/managed-bindings";
import { AcpUndispatchedError } from "./antigravity-acp";
import { readOriginBindingFrom } from "./create-origin-binding";

function hasTable(database: DatabaseSync, name: string) {
  return (
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !==
    undefined
  );
}

/** A default-library binding, including a tombstone, survives catalog key drift. */
function hasDefaultBindingAssociation(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string | null,
  provider: ManagedBindingIdentity["provider"],
  table: "required" | "optional",
) {
  if (table === "required") verifyManagedBindingRegistrationSchema(database);
  else if (!hasTable(database, "managed_bindings")) {
    // Compatibility: Ordinary unbound sessions can predate the managed bindings table.
    return false;
  }
  return !!database
    .prepare(`
      SELECT 1 FROM managed_bindings
      WHERE session_id=? OR (provider=? AND storage_scope='provider-default'
        AND native_id=? COLLATE NOCASE) LIMIT 1
    `)
    .get(sessionId, provider, nativeId);
}

function hasCreateConflict(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string | null,
  readPhysicalIdentity?: () => string | null,
  settledRequestId?: string,
) {
  let physicalIdentity: string | null | undefined;
  database.function("agy_current_physical_identity", { directOnly: true }, () => {
    if (physicalIdentity === undefined) physicalIdentity = readPhysicalIdentity?.() ?? null;
    return physicalIdentity;
  });
  const columns = new Set(
    database
      .prepare("PRAGMA table_info(managed_commands)")
      .all()
      .map(({ name }) => name),
  );
  if (!columns.has("evidence")) return false;
  // Compatibility: Old command ledgers may not have an intent snapshot column.
  const snapshot = columns.has("submitted_intent_snapshot")
    ? "CASE WHEN json_valid(submitted_intent_snapshot) THEN submitted_intent_snapshot END"
    : "NULL";
  // Compatibility: Legacy command ledgers do not carry a separate settlement state.
  const outstanding = columns.has("settlement_state")
    ? "(phase='dispatched' OR settlement_state='withheld')"
    : "phase='dispatched'";

  // A different physical domain requires both the shared lease and its recorded binding.
  const otherDomain = hasTable(database, "managed_bindings")
    ? `EXISTS (
      SELECT 1 FROM managed_bindings shared
      WHERE shared.storage_scope='shared-slot'
        AND shared.native_id=json_extract(evidence,'$.nativeId') COLLATE NOCASE
        AND shared.slot_id=json_extract(evidence,'$.agyLease.slotId')
        AND shared.host_id=json_extract(evidence,'$.agyLease.bindingHostId')
        AND shared.created_at=json_extract(evidence,'$.agyLease.bindingCreatedAt')
        AND shared.session_id<>$sessionId
        AND (json_extract(evidence,'$.agyCreateSessionId') IS NULL
          OR shared.session_id=json_extract(evidence,'$.agyCreateSessionId'))
        AND (json_extract(receipt,'$.sessionId') IS NULL
          OR shared.session_id=json_extract(receipt,'$.sessionId'))
    )`
    : "0";

  return !!database
    .prepare(`
      WITH creates AS (
        SELECT request_id, session_id, ${outstanding} AS outstanding,
          CASE WHEN json_valid(evidence) THEN evidence END AS evidence,
          CASE WHEN json_valid(result) THEN result END AS receipt,
          ${snapshot} AS intent
        FROM managed_commands
      ), associations AS (
        SELECT request_id, json_type(evidence,'$.agyPrivateCreate') IS NOT NULL AS private_create,
          coalesce(session_id=$sessionId
            OR json_extract(evidence,'$.agyCreateSessionId')=$sessionId
            OR json_extract(receipt,'$.sessionId')=$sessionId
            OR json_extract(evidence,'$.nativeId')=$nativeId COLLATE NOCASE
            OR json_extract(receipt,'$.nativeId')=$nativeId COLLATE NOCASE
            OR CASE WHEN $admission=1 AND outstanding AND length(json_extract(evidence,'$.cliDatabaseIdentity'))>0
              THEN coalesce(json_extract(evidence,'$.cliDatabaseIdentity')=agy_current_physical_identity(), $nativeId IS NOT NULL)
              ELSE 0 END, 0) AS direct_match,
          $admission=1 AND outstanding AND $nativeId IS NOT NULL
            AND (session_id='antigravity-create:' || request_id
              OR json_extract(intent,'$.source')='antigravity-managed-create')
            AND NOT coalesce(length(trim(json_extract(evidence,'$.agyCreateSessionId')))>0,0)
            AND NOT coalesce(length(trim(json_extract(receipt,'$.sessionId')))>0,0)
            AND NOT coalesce(length(json_extract(evidence,'$.cliDatabaseIdentity'))>0,0)
            AS unlocated
        FROM creates
        WHERE (session_id GLOB 'antigravity-create:*'
          OR json_extract(evidence,'$.agyCreateSessionId')=$sessionId
          OR json_type(evidence,'$.agyPrivateCreate') IS NOT NULL
          OR (json_extract(evidence,'$.operation')='create'
            AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed')
          OR json_extract(intent,'$.source')='antigravity-managed-create')
        AND NOT (json_type(evidence,'$.agyPrivateCreate') IS NULL AND ${otherDomain})
      )
      SELECT 1 FROM associations
      WHERE (direct_match OR unlocated)
        AND ($settledRequestId IS NULL OR private_create
          OR (direct_match AND request_id<>$settledRequestId))
      LIMIT 1
    `)
    .get({
      sessionId,
      nativeId,
      admission: Number(readPhysicalIdentity !== undefined),
      settledRequestId: settledRequestId ?? null,
    });
}

function hasCreateOrigin(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string | null,
  settledRequestId?: string,
) {
  if (!hasTable(database, "managed_session_origins")) return false;
  const otherDomain = hasTable(database, "managed_bindings")
    ? `EXISTS (
      SELECT 1 FROM managed_bindings shared WHERE shared.session_id=origin.session_id
        AND shared.storage_scope='shared-slot' AND shared.native_id=origin.native_id COLLATE NOCASE
        ${hasOriginRequestId(database) ? "AND (shared.origin_request_id IS NULL OR shared.origin_request_id=origin.create_request_id)" : ""}
    )`
    : "0";
  return !!database
    .prepare(`
      SELECT 1 FROM managed_session_origins origin
      WHERE ($settledRequestId IS NULL OR origin.create_request_id<>$settledRequestId)
        AND (origin.session_id=$sessionId
          OR (origin.native_id=$nativeId COLLATE NOCASE AND NOT ${otherDomain}))
      LIMIT 1
    `)
    .get({ sessionId, nativeId, settledRequestId: settledRequestId ?? null });
}

function hasPrivateCreateHistory(dataDir: string, sessionId: string, nativeId: string | null) {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) =>
        hasCreateOrigin(database, sessionId, nativeId) ||
        hasCreateConflict(database, sessionId, nativeId),
      "no-wait",
    ) === true
  );
}

// Compatibility: Ordinary default bindings without private create evidence keep their existing admission.
export function needsPrivateCreateProof(dataDir: string, binding?: ManagedBinding) {
  return (
    binding?.storageScope === "provider-default" &&
    (!!binding.originRequestId ||
      hasPrivateCreateHistory(dataDir, binding.sessionId, binding.nativeId))
  );
}

/** A first prompt may reach the native library before the binding commits. */
export function assertNoUnboundPrivateCreate(
  dataDir: string,
  sessionId: string,
  nativeId: string | undefined,
  privateFacility: boolean,
  readPhysicalIdentity: () => string | null,
) {
  const native = nativeId ?? null;
  const conflict = withManagedLedgerReader(
    dataDir,
    (database) => {
      database.exec("BEGIN");
      try {
        if (hasDefaultBindingAssociation(database, sessionId, native, "antigravity", "optional"))
          return true;
        let sampledIdentity: string | null | undefined;
        const physicalIdentity = () => {
          if (sampledIdentity === undefined) sampledIdentity = readPhysicalIdentity();
          return sampledIdentity;
        };
        // Compatibility: Ordinary and shallow completed creates may have an origin without a managed binding.
        const origin =
          !privateFacility && hasTable(database, "managed_session_origins")
            ? readOriginBindingFrom(database, sessionId)
            : undefined;
        if (
          origin &&
          (origin.claimFailureFields.length > 0 ||
            (native &&
              (origin.nativeId !== native || origin.cliDatabaseIdentity !== physicalIdentity())))
        )
          return true;
        const settledRequestId = origin?.createRequestId;
        return (
          hasCreateOrigin(database, sessionId, native, settledRequestId) ||
          hasCreateConflict(database, sessionId, native, physicalIdentity, settledRequestId)
        );
      } finally {
        database.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
  if (conflict) throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

/** Check the prospective session both before configuration and inside dispatch. */
export function assertNewPrivateCreateIdentity(
  database: DatabaseSync,
  {
    sessionId,
    provider,
    nativeId,
  }: Pick<ManagedBindingIdentity, "sessionId" | "provider" | "nativeId">,
  physicalIdentity: string | null,
) {
  if (
    hasDefaultBindingAssociation(database, sessionId, nativeId, provider, "required") ||
    hasCreateOrigin(database, sessionId, nativeId) ||
    hasCreateConflict(database, sessionId, nativeId, () => physicalIdentity)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
