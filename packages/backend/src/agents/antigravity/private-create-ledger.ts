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

function hasPrivateClaim(
  database: DatabaseSync,
  sessionId: string,
  nativeId: string | null = null,
) {
  return (
    database
      .prepare(`
    SELECT 1 FROM managed_commands
    WHERE CASE WHEN json_valid(evidence) THEN
      json_extract(evidence,'$.agyPrivateCreate')=1 AND (
        json_extract(evidence,'$.agyCreateSessionId')=?
        OR json_extract(evidence,'$.nativeId')=? COLLATE NOCASE
      )
    ELSE 0 END LIMIT 1
  `)
      .get(sessionId, nativeId) !== undefined
  );
}

function hasPrivateCreateHistory(dataDir: string, sessionId: string, includeOrigin: boolean) {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        if (
          includeOrigin &&
          hasTable(database, "managed_session_origins") &&
          database
            .prepare("SELECT 1 FROM managed_session_origins WHERE session_id=?")
            .get(sessionId)
        )
          return true;
        return (
          database
            .prepare("SELECT 1 FROM pragma_table_info('managed_commands') WHERE name='evidence'")
            .get() !== undefined && hasPrivateClaim(database, sessionId)
        );
      },
      "no-wait",
    ) === true
  );
}

// Compatibility: Ordinary default bindings without private create evidence keep their existing admission.
export function needsPrivateCreateProof(dataDir: string, binding?: ManagedBinding) {
  return (
    binding?.storageScope === "provider-default" &&
    (!!binding.originRequestId || hasPrivateCreateHistory(dataDir, binding.sessionId, true))
  );
}

/** A first prompt may reach the native library before the binding commits. */
export function assertNoUnboundPrivateCreate(dataDir: string, sessionId: string) {
  if (hasPrivateCreateHistory(dataDir, sessionId, false))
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
    database
      .prepare(`
      SELECT 1 FROM managed_session_origins
      WHERE session_id=? OR native_id=? COLLATE NOCASE LIMIT 1
    `)
      .get(sessionId, nativeId) ||
    hasPrivateClaim(database, sessionId, nativeId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
