import { z } from "zod";
import { createHash } from "node:crypto";
import type { Sql, Row } from "../sql";

export const SESSION_SCOPE_REGISTRY_TABLE = "session_scope_registry";
export const SESSION_SCOPE_REGISTRY_META_TABLE = "session_scope_registry_meta";

export const sessionScopeSchema = z.enum(["owned", "imported"]);
export const sessionScopeEvidenceSchema = z.enum(["created", "explicit-import"]);

export type SessionScope = z.infer<typeof sessionScopeSchema>;
export type SessionScopeEvidence = z.infer<typeof sessionScopeEvidenceSchema>;

/** Stable, non-reversible identity evidence shared by registration and read verification. */
export function sessionScopeNativeIdentityHash(agent: string, nativeRef: string): string {
  return `sha256:${createHash("sha256").update(agent).update("\0").update(nativeRef).digest("hex")}`;
}

const nonempty = z.string().trim().min(1).max(512);

export const sessionScopeRecordSchema = z
  .object({
    sessionId: nonempty,
    workspaceId: nonempty,
    agent: nonempty,
    scope: sessionScopeSchema,
    evidence: sessionScopeEvidenceSchema,
    nativeIdentityHash: z.string().trim().min(1).max(512).nullable(),
    sourceHostId: z.string().trim().min(1).max(512).nullable(),
    recordedAt: nonempty,
    revokedAt: z.string().trim().min(1).max(64).nullable(),
  })
  .superRefine((record, context) => {
    if (record.scope === "owned" && record.evidence !== "created")
      context.addIssue({ code: "custom", path: ["evidence"], message: "owned-requires-created" });
    if (record.scope === "owned" && !record.nativeIdentityHash)
      context.addIssue({
        code: "custom",
        path: ["nativeIdentityHash"],
        message: "owned-requires-native-identity",
      });
    if (record.scope === "imported" && record.evidence !== "explicit-import")
      context.addIssue({
        code: "custom",
        path: ["evidence"],
        message: "imported-requires-explicit-import",
      });
  });

export type SessionScopeRecord = z.infer<typeof sessionScopeRecordSchema>;

export const sessionScopeClaimSchema = z.object({
  sessionId: nonempty,
  workspaceId: nonempty,
  agent: nonempty,
  scope: sessionScopeSchema,
  nativeIdentityHash: z.string().trim().min(1).max(512).nullable(),
  sourceHostId: z.string().trim().min(1).max(512).nullable(),
});

export type SessionScopeClaim = z.infer<typeof sessionScopeClaimSchema>;

export interface SessionScopeRegistryLookup extends SessionScopeRecord {
  registryGeneration: bigint;
}

export interface SessionScopeIdentityClaim {
  sessionId: string;
  workspaceId: string;
  agent: string;
  scope: SessionScope;
  nativeIdentityHash: string | null;
}

/** Single source of truth for the full active scope identity check. */
export function matchesSessionScope(
  record: SessionScopeRecord | undefined,
  claim: SessionScopeIdentityClaim,
): boolean {
  return (
    !!record &&
    record.revokedAt === null &&
    record.sessionId === claim.sessionId &&
    record.workspaceId === claim.workspaceId &&
    record.agent === claim.agent &&
    record.scope === claim.scope &&
    record.nativeIdentityHash === claim.nativeIdentityHash
  );
}

export class SessionScopeConflictError extends Error {
  constructor(message: "session-scope-conflict" | "session-scope-revoked") {
    super(message);
    this.name = "SessionScopeConflictError";
  }
}

export function sessionScopeRegistrySql(): string {
  return `
CREATE TABLE IF NOT EXISTS session_scope_registry (
  session_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('owned','imported')),
  evidence TEXT NOT NULL CHECK(evidence IN ('created','explicit-import')),
  native_identity_hash TEXT,
  source_host_id TEXT,
  recorded_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK(scope != 'owned' OR (evidence = 'created' AND native_identity_hash IS NOT NULL)),
  CHECK(scope != 'imported' OR evidence = 'explicit-import')
);
CREATE INDEX IF NOT EXISTS idx_session_scope_registry_lookup
  ON session_scope_registry(workspace_id, agent, scope, session_id);
CREATE TABLE IF NOT EXISTS session_scope_registry_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  registry_generation INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO session_scope_registry_meta(id, registry_generation) VALUES (1, 0);
`;
}

function rowRecord(row: Row): SessionScopeRecord {
  return sessionScopeRecordSchema.parse({
    sessionId: String(row.session_id),
    workspaceId: String(row.workspace_id),
    agent: String(row.agent),
    scope: row.scope,
    evidence: row.evidence,
    nativeIdentityHash:
      row.native_identity_hash === null || row.native_identity_hash === undefined
        ? null
        : String(row.native_identity_hash),
    sourceHostId:
      row.source_host_id === null || row.source_host_id === undefined
        ? null
        : String(row.source_host_id),
    recordedAt: String(row.recorded_at),
    revokedAt:
      row.revoked_at === null || row.revoked_at === undefined ? null : String(row.revoked_at),
  });
}

function registryGeneration(row: Row | undefined): bigint {
  if (!row) return 0n;
  const value = row.registry_generation;
  if (typeof value === "bigint") return value;
  return BigInt(String(value ?? 0));
}

/**
 * The registry stores only positive ownership/import evidence. Missing rows are
 * intentionally interpreted by readers as quarantined and are never materialized here.
 */
export class SessionScopeRegistry {
  constructor(private readonly sql: Sql) {}

  generation(): bigint {
    return registryGeneration(
      this.sql.one(
        `SELECT registry_generation FROM ${SESSION_SCOPE_REGISTRY_META_TABLE} WHERE id=1`,
      ),
    );
  }

  get(sessionId: string): SessionScopeRegistryLookup | undefined {
    const record = this.sql.one(
      `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
       FROM ${SESSION_SCOPE_REGISTRY_TABLE} WHERE session_id=?`,
      sessionId,
    );
    if (!record) return undefined;
    return { ...rowRecord(record), registryGeneration: this.generation() };
  }

  readForSessions(sessionIds: readonly string[]): Map<string, SessionScopeRecord> {
    const rows = this.sql.rows(
      `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
       FROM ${SESSION_SCOPE_REGISTRY_TABLE} WHERE session_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(sessionIds),
    );
    return new Map(
      rows.map((row) => {
        const record = rowRecord(row);
        return [record.sessionId, record];
      }),
    );
  }

  allows(input: SessionScopeClaim): boolean {
    const claim = sessionScopeClaimSchema.parse(input);
    const record = this.get(claim.sessionId);
    return matchesSessionScope(record, claim) && record?.sourceHostId === claim.sourceHostId;
  }

  list(workspaceId: string, scope?: SessionScope): SessionScopeRegistryLookup[] {
    const rows = scope
      ? this.sql.rows(
          `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
           FROM ${SESSION_SCOPE_REGISTRY_TABLE}
           WHERE workspace_id=? AND scope=? AND revoked_at IS NULL ORDER BY session_id`,
          workspaceId,
          scope,
        )
      : this.sql.rows(
          `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
           FROM ${SESSION_SCOPE_REGISTRY_TABLE}
           WHERE workspace_id=? AND revoked_at IS NULL ORDER BY session_id`,
          workspaceId,
        );
    const generation = this.generation();
    return rows.map((row) => ({ ...rowRecord(row), registryGeneration: generation }));
  }

  register(record: SessionScopeRecord): SessionScopeRegistryLookup {
    try {
      return this.sql.transaction(() => this.registerInTransaction(record));
    } catch (error) {
      if (error instanceof SessionScopeConflictError)
        this.sql.transaction(() => this.#advanceGeneration());
      throw error;
    }
  }

  /** Call only inside an existing Sql.transaction. */
  registerInTransaction(input: SessionScopeRecord): SessionScopeRegistryLookup {
    const record = sessionScopeRecordSchema.parse(input);
    const current = this.sql.one(
      `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
       FROM ${SESSION_SCOPE_REGISTRY_TABLE} WHERE session_id=?`,
      record.sessionId,
    );
    if (current) {
      const existing = rowRecord(current);
      if (existing.revokedAt) throw new SessionScopeConflictError("session-scope-revoked");
      if (
        existing.workspaceId !== record.workspaceId ||
        existing.agent !== record.agent ||
        existing.scope !== record.scope ||
        existing.evidence !== record.evidence ||
        existing.nativeIdentityHash !== record.nativeIdentityHash ||
        existing.sourceHostId !== record.sourceHostId
      )
        throw new SessionScopeConflictError("session-scope-conflict");
      return { ...existing, registryGeneration: this.generation() };
    }
    this.sql.run(
      `INSERT INTO ${SESSION_SCOPE_REGISTRY_TABLE}
       (session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      record.sessionId,
      record.workspaceId,
      record.agent,
      record.scope,
      record.evidence,
      record.nativeIdentityHash,
      record.sourceHostId,
      record.recordedAt,
      record.revokedAt,
    );
    const generation = this.#advanceGeneration();
    return { ...record, registryGeneration: generation };
  }

  /** Atomically register positive evidence and publish the associated index fact. */
  registerAndPublish<T>(record: SessionScopeRecord, publish: () => T): T {
    try {
      return this.sql.transaction(() => {
        this.registerInTransaction(record);
        return publish();
      });
    } catch (error) {
      if (error instanceof SessionScopeConflictError)
        this.sql.transaction(() => this.#advanceGeneration());
      throw error;
    }
  }

  revoke(sessionId: string, revokedAt: string): SessionScopeRegistryLookup {
    return this.sql.transaction(() => this.revokeInTransaction(sessionId, revokedAt));
  }

  /** Persist a conflict observation after the transaction that rejected it rolled back. */
  recordConflict(): bigint {
    return this.sql.transaction(() => this.#advanceGeneration());
  }

  /** Call only inside an existing Sql.transaction. Revocation leaves a tombstone. */
  revokeInTransaction(sessionId: string, revokedAt: string): SessionScopeRegistryLookup {
    const current = this.sql.one(
      `SELECT session_id,workspace_id,agent,scope,evidence,native_identity_hash,source_host_id,recorded_at,revoked_at
       FROM ${SESSION_SCOPE_REGISTRY_TABLE} WHERE session_id=?`,
      sessionId,
    );
    if (!current) throw new Error("session-scope-not-found");
    const existing = rowRecord(current);
    if (existing.revokedAt) return { ...existing, registryGeneration: this.generation() };
    this.sql.run(
      `UPDATE ${SESSION_SCOPE_REGISTRY_TABLE} SET revoked_at=? WHERE session_id=?`,
      revokedAt,
      sessionId,
    );
    return {
      ...existing,
      revokedAt,
      registryGeneration: this.#advanceGeneration(),
    };
  }

  #advanceGeneration(): bigint {
    this.sql.run(
      `UPDATE ${SESSION_SCOPE_REGISTRY_META_TABLE}
       SET registry_generation=registry_generation+1 WHERE id=1`,
    );
    return this.generation();
  }
}
