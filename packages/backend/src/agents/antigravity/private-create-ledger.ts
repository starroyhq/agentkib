import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  hasOriginRequestId,
  type ManagedBinding,
  type ManagedBindingIdentity,
} from "../../sessions/managed-bindings";
import { AcpUndispatchedError } from "./antigravity-acp";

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
  if (!hasTable(database, "managed_bindings")) {
    if (table === "required") throw new AcpUndispatchedError("control-outcome-unconfirmed");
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

function hasCreateAssociation(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string | null,
  includeAmbiguous: boolean,
  mode: "association" | "admission",
) {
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
  const unsettled = columns.has("settlement_state")
    ? "(phase='dispatched' OR settlement_state='withheld')"
    : "phase='dispatched'";

  // A partial match is counterevidence to using the ordinary default-library path.
  // Only a lease corroborated by its recorded binding proves a different domain.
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

  // The claim key or frozen snapshot can identify a dispatched create after its
  // target evidence is lost. An unbound write cannot proceed without proving a
  // different target; this uncertainty does not attribute the row to a binding.
  return !!database
    .prepare(`
      WITH creates AS (
        SELECT request_id, session_id, phase, ${unsettled} AS unsettled,
          CASE WHEN json_valid(evidence) THEN evidence END AS evidence,
          CASE WHEN json_valid(result) THEN result END AS receipt,
          ${snapshot} AS intent
        FROM managed_commands
      )
      SELECT 1 FROM creates
      WHERE (
        $admission=1 AND unsettled
        AND (session_id='antigravity-create:' || request_id
          OR json_extract(intent,'$.source')='antigravity-managed-create')
        AND NOT (
          coalesce(json_type(evidence,'$.agyCreateSessionId')='text'
            AND length(trim(json_extract(evidence,'$.agyCreateSessionId'))) > 0, 0)
          OR coalesce(json_type(evidence,'$.nativeId')='text'
            AND length(trim(json_extract(evidence,'$.nativeId'))) > 0, 0)
          OR coalesce(json_type(receipt,'$.nativeId')='text'
            AND length(trim(json_extract(receipt,'$.nativeId'))) > 0, 0)
          OR coalesce(json_type(receipt,'$.sessionId')='text'
            AND length(trim(json_extract(receipt,'$.sessionId'))) > 0, 0)
        )
      ) OR (
        (session_id GLOB 'antigravity-create:*'
          OR json_extract(evidence,'$.agyCreateSessionId')=$sessionId
          OR json_type(evidence,'$.agyPrivateCreate') IS NOT NULL
          OR (json_extract(evidence,'$.operation')='create'
            AND json_extract(evidence,'$.executionMode')='antigravity-acp-managed')
          OR json_extract(intent,'$.source')='antigravity-managed-create')
        AND (json_extract(evidence,'$.agyCreateSessionId')=$sessionId
          OR (
            ($includeAmbiguous=1 OR json_type(evidence,'$.agyPrivateCreate') IS NOT NULL
              OR (phase IN ('prepared','dispatched') AND $nativeId IS NOT NULL)
              OR ($admission=1 AND unsettled))
            AND (session_id=$sessionId OR json_extract(receipt,'$.sessionId')=$sessionId
              OR json_extract(evidence,'$.nativeId')=$nativeId COLLATE NOCASE
              OR json_extract(receipt,'$.nativeId')=$nativeId COLLATE NOCASE)
          ))
        AND NOT (json_type(evidence,'$.agyPrivateCreate') IS NULL AND ${otherDomain})
      ) LIMIT 1
    `)
    .get({
      sessionId,
      nativeId,
      includeAmbiguous: Number(includeAmbiguous),
      admission: Number(mode === "admission"),
    });
}

function hasCreateOrigin(database: DatabaseSync, sessionId: string, nativeId: string | null) {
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
      WHERE origin.session_id=$sessionId
        OR (origin.native_id=$nativeId COLLATE NOCASE AND NOT ${otherDomain})
      LIMIT 1
    `)
    .get({ sessionId, nativeId });
}

function hasPrivateCreateHistory(
  dataDir: string,
  sessionId: string,
  nativeId: string | null,
  includeAmbiguous: boolean,
) {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) =>
        (includeAmbiguous && hasCreateOrigin(database, sessionId, nativeId)) ||
        hasCreateAssociation(database, sessionId, nativeId, includeAmbiguous, "association"),
      "no-wait",
    ) === true
  );
}

// Compatibility: Ordinary default bindings without private create evidence keep their existing admission.
export function needsPrivateCreateProof(dataDir: string, binding?: ManagedBinding) {
  return (
    binding?.storageScope === "provider-default" &&
    (!!binding.originRequestId ||
      hasPrivateCreateHistory(dataDir, binding.sessionId, binding.nativeId, true))
  );
}

/** A first prompt may reach the native library before the binding commits. */
export function assertNoUnboundPrivateCreate(
  dataDir: string,
  sessionId: string,
  nativeId: string | undefined,
  privateFacility: boolean,
) {
  // Compatibility: Ordinary and shallow completed creates may have an origin without a managed binding.
  // Direct private or outstanding evidence still fences those targets.
  const native = nativeId ?? null;
  const conflict = withManagedLedgerReader(
    dataDir,
    (database) =>
      hasDefaultBindingAssociation(database, sessionId, native, "antigravity", "optional") ||
      (privateFacility && hasCreateOrigin(database, sessionId, native)) ||
      hasCreateAssociation(database, sessionId, native, privateFacility, "admission"),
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
) {
  if (
    hasDefaultBindingAssociation(database, sessionId, nativeId, provider, "required") ||
    hasCreateOrigin(database, sessionId, nativeId) ||
    hasCreateAssociation(database, sessionId, nativeId, true, "admission")
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
