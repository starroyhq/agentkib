import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { ManagedBinding, ManagedBindingIdentity } from "../../sessions/managed-bindings";
import { AcpUndispatchedError } from "./antigravity-acp";

function hasTable(database: DatabaseSync, name: string) {
  return (
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !==
    undefined
  );
}

function hasCreateAssociation(database: DatabaseSync, sessionId: string, nativeId: string | null) {
  if (
    !database
      .prepare("SELECT 1 FROM pragma_table_info('managed_commands') WHERE name='evidence'")
      .get()
  )
    return false;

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

  return !!database
    .prepare(`
      WITH creates AS (
        SELECT CASE WHEN json_valid(evidence) THEN evidence END AS evidence,
          CASE WHEN json_valid(result) THEN result END AS receipt
        FROM managed_commands WHERE session_id GLOB 'antigravity-create:*'
      )
      SELECT 1 FROM creates
      WHERE (
        json_extract(evidence,'$.agyCreateSessionId')=$sessionId
        OR (
          ($nativeId IS NOT NULL OR json_type(evidence,'$.agyPrivateCreate') IS NOT NULL)
          AND json_extract(receipt,'$.sessionId')=$sessionId
        )
        OR json_extract(evidence,'$.nativeId')=$nativeId COLLATE NOCASE
        OR json_extract(receipt,'$.nativeId')=$nativeId COLLATE NOCASE
      ) AND NOT (
        json_type(evidence,'$.agyPrivateCreate') IS NULL AND ${otherDomain}
      ) LIMIT 1
    `)
    .get({ sessionId, nativeId });
}

function hasCreateOrigin(database: DatabaseSync, sessionId: string, nativeId: string) {
  if (!hasTable(database, "managed_session_origins")) return false;
  const otherDomain = hasTable(database, "managed_bindings")
    ? `EXISTS (
      SELECT 1 FROM managed_bindings shared WHERE shared.session_id=origin.session_id
        AND shared.storage_scope='shared-slot' AND shared.native_id=origin.native_id COLLATE NOCASE
        AND (shared.origin_request_id IS NULL OR shared.origin_request_id=origin.create_request_id)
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

function hasPrivateCreateHistory(dataDir: string, sessionId: string, nativeId: string | null) {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) =>
        (nativeId !== null && hasCreateOrigin(database, sessionId, nativeId)) ||
        hasCreateAssociation(database, sessionId, nativeId),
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
export function assertNoUnboundPrivateCreate(dataDir: string, sessionId: string) {
  if (hasPrivateCreateHistory(dataDir, sessionId, null))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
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
    database
      .prepare(`
      SELECT 1 FROM managed_bindings
      WHERE session_id=? OR (provider=? AND storage_scope='provider-default'
        AND native_id=? COLLATE NOCASE) LIMIT 1
    `)
      .get(sessionId, provider, nativeId) ||
    hasCreateOrigin(database, sessionId, nativeId) ||
    hasCreateAssociation(database, sessionId, nativeId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
