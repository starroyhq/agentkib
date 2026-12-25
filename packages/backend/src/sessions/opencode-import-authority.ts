import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { acquireOpenCodeAuthorityLock } from "./opencode-import-lock";
import { beginSqliteWrite, sqliteLockFailure } from "../sqlite-lock-timing";

const TABLE = "opencode_import_authority_v1";
const HASH = /^[a-f0-9]{64}$/;
const EPOCH = /^[a-f0-9]{32}$/;

type TargetKind = "database" | "data-root";
export type OpenCodeImportAction = "import" | "verify";

export interface OpenCodeImportScope {
  readonly registeredId: string;
  readonly archiveWorkspaceId: string;
  readonly project: string;
  readonly roots: readonly string[];
  readonly targetKind: TargetKind;
  readonly realmId: string;
  readonly providerEpoch: string;
  readonly physicalTargetDigest: string;
  readonly rules: string;
  readonly actions: readonly OpenCodeImportAction[];
  readonly continuity: "current" | "unknown";
}

export interface OpenCodeImportAuthority {
  readonly registeredId: string;
  readonly targetKind: TargetKind;
  readonly scopeEpoch: string;
  readonly scopeDigest: string;
}

function rejected(): Error {
  return new Error("preview-required");
}

const archive = (row: "OLD" | "NEW") =>
  `COALESCE(NULLIF(${row}.manifest_workspace_id, ''), ${row}.id)`;
const workspaceIds = (aliases: string) => `registered_id IN (${aliases})
    OR registered_id IN (SELECT id FROM workspaces WHERE manifest_workspace_id IN (${aliases}))`;
const excluded = (paths: string) =>
  `registered_id IN (SELECT id FROM workspaces WHERE canonical_path IN (${paths}))`;
const trigger = (
  table: "workspaces" | "excluded_workspaces",
  event: "insert" | "update" | "delete",
  where: string,
  when = "",
) => `CREATE TRIGGER opencode_import_authority_${table}_${event}_v1
AFTER ${event.toUpperCase()} ON ${table}${when}
BEGIN
  UPDATE opencode_import_authority_v1
  SET active = 0, scope_epoch = lower(hex(randomblob(16)))
  WHERE active = 1 AND (
    ${where}
  );
END`;

const schema = [
  `CREATE TABLE ${TABLE} (
  registered_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('database', 'data-root')),
  scope_epoch TEXT NOT NULL CHECK (length(scope_epoch) = 32),
  scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  PRIMARY KEY (registered_id, target_kind)
) STRICT`,
  trigger("workspaces", "insert", workspaceIds(`NEW.id, ${archive("NEW")}`)),
  trigger(
    "workspaces",
    "update",
    workspaceIds(`OLD.id, NEW.id, ${archive("OLD")}, ${archive("NEW")}`),
    `\nWHEN OLD.id IS NOT NEW.id
  OR OLD.canonical_path IS NOT NEW.canonical_path
  OR ${archive("OLD")} IS NOT ${archive("NEW")}`,
  ),
  trigger("workspaces", "delete", workspaceIds(`OLD.id, ${archive("OLD")}`)),
  trigger("excluded_workspaces", "insert", excluded("NEW.canonical_path")),
  trigger(
    "excluded_workspaces",
    "update",
    excluded("OLD.canonical_path, NEW.canonical_path"),
    "\nWHEN OLD.canonical_path IS NOT NEW.canonical_path",
  ),
  trigger("excluded_workspaces", "delete", excluded("OLD.canonical_path")),
] as const;

const schemaNames = [
  TABLE,
  ...["workspaces", "excluded_workspaces"].flatMap((table) =>
    ["insert", "update", "delete"].map((event) => `opencode_import_authority_${table}_${event}_v1`),
  ),
];

function readSchema(database: DatabaseSync) {
  return database
    .prepare(`SELECT name, sql FROM sqlite_schema WHERE name IN (${schemaNames.map(() => "?")})`)
    .all(...schemaNames);
}

// Compatibility: Shared schema 15 writers must still invalidate OpenCode authority.
export function installOpenCodeImportAuthority(database: DatabaseSync): void {
  // A partial or unknown schema cannot prove that the workspace invalidators covered prior writes.
  if (readSchema(database).length === 0) database.exec(schema.join(";\n"));
}

function knownSchema(database: DatabaseSync): boolean {
  const rows = readSchema(database);
  return schemaNames.every((name, index) =>
    rows.some((row) => row.name === name && row.sql === schema[index]),
  );
}

function readWorkspace(database: DatabaseSync, scope: OpenCodeImportScope) {
  return database
    .prepare(
      `SELECT w.canonical_path AS project, COALESCE(NULLIF(w.manifest_workspace_id,''),w.id) AS archive
     FROM workspaces AS w
     WHERE w.id = ? AND NOT EXISTS (
       SELECT 1 FROM excluded_workspaces WHERE canonical_path = w.canonical_path
     ) AND NOT EXISTS (
       SELECT 1 FROM workspaces AS other WHERE other.id <> w.id AND (
         other.id = ? OR other.manifest_workspace_id IN (?, ?)
       )
     )`,
    )
    .get(
      scope.registeredId,
      scope.archiveWorkspaceId,
      scope.registeredId,
      scope.archiveWorkspaceId,
    );
}

function directoryIdentity(directory: string) {
  const st = lstatSync(directory, { bigint: true });
  if (!st.isDirectory() || realpathSync.native(directory) !== directory) throw rejected();
  return [directory, String(st.dev), String(st.ino), String(st.birthtimeNs), String(st.mode)];
}

function scopeDigest(database: DatabaseSync, scope: OpenCodeImportScope): string {
  const workspace = readWorkspace(database, scope);
  const actions = [...new Set(scope.actions)].sort();
  if (
    workspace?.archive !== scope.archiveWorkspaceId ||
    workspace.project !== scope.project ||
    scope.continuity !== "current" ||
    !scope.realmId ||
    !scope.providerEpoch ||
    !scope.rules ||
    !HASH.test(scope.physicalTargetDigest) ||
    !["database", "data-root"].includes(scope.targetKind) ||
    !actions.length ||
    actions.some((value) => value !== "import" && value !== "verify")
  )
    throw rejected();

  return createHash("sha256")
    .update(
      JSON.stringify([
        1,
        scope.registeredId,
        scope.archiveWorkspaceId,
        directoryIdentity(scope.project),
        [...new Set(scope.roots)].sort().map(directoryIdentity),
        scope.targetKind,
        scope.realmId,
        scope.providerEpoch,
        scope.physicalTargetDigest,
        scope.rules,
        actions,
      ]),
    )
    .digest("hex");
}

type SynchronousEffect<Result> = () => Result & { readonly then?: never };

/** Internal registration authority. There is no RPC or capability that creates a grant from user input. */
export class OpenCodeImportAuthorityRegistry {
  constructor(
    private readonly database: DatabaseSync,
    private readonly dataDir?: string,
  ) {}

  #readCurrent(scope: OpenCodeImportScope): OpenCodeImportAuthority | undefined {
    if (!knownSchema(this.database)) return;
    const digest = scopeDigest(this.database, scope);
    const row = this.database
      .prepare(
        `SELECT scope_epoch, scope_digest FROM ${TABLE}
       WHERE registered_id = ? AND target_kind = ? AND active = 1`,
      )
      .get(scope.registeredId, scope.targetKind);
    if (
      row?.scope_digest !== digest ||
      typeof row.scope_epoch !== "string" ||
      !EPOCH.test(row.scope_epoch)
    )
      return;
    return Object.freeze({
      registeredId: scope.registeredId,
      targetKind: scope.targetKind,
      scopeEpoch: row.scope_epoch,
      scopeDigest: digest,
    });
  }

  read(scope: OpenCodeImportScope): OpenCodeImportAuthority | undefined {
    try {
      return this.#readCurrent(scope);
    } catch {
      return undefined;
    }
  }

  grant(scope: OpenCodeImportScope): OpenCodeImportAuthority {
    return this.#withWriteGate(() => {
      const digest = scopeDigest(this.database, scope);
      const epoch = randomBytes(16).toString("hex");
      this.database
        .prepare(
          `INSERT INTO opencode_import_authority_v1 (registered_id,target_kind,scope_epoch,scope_digest,active)
         VALUES (?,?,?,?,1)
         ON CONFLICT(registered_id,target_kind) DO UPDATE
         SET scope_epoch=excluded.scope_epoch, scope_digest=excluded.scope_digest, active=1`,
        )
        .run(scope.registeredId, scope.targetKind, epoch, digest);
      return Object.freeze({
        registeredId: scope.registeredId,
        targetKind: scope.targetKind,
        scopeEpoch: epoch,
        scopeDigest: digest,
      });
    });
  }

  revoke(registeredId: string, targetKind: TargetKind): void {
    this.#withWriteGate(() => {
      this.database
        .prepare(
          `UPDATE opencode_import_authority_v1 SET active=0, scope_epoch=?
         WHERE registered_id=? AND target_kind=? AND active=1`,
        )
        .run(randomBytes(16).toString("hex"), registeredId, targetKind);
    });
  }

  withCurrentAuthorization<Result>(
    expected: OpenCodeImportAuthority,
    action: OpenCodeImportAction,
    readCurrent: () => OpenCodeImportScope,
    effect: SynchronousEffect<Result>,
  ): Result {
    return this.#withWriteGate(() => {
      let scope: OpenCodeImportScope;
      try {
        scope = readCurrent();
      } catch {
        throw rejected();
      }
      const current = this.read(scope);
      if (
        !current ||
        !scope.actions.includes(action) ||
        current.registeredId !== expected.registeredId ||
        current.targetKind !== expected.targetKind ||
        current.scopeEpoch !== expected.scopeEpoch ||
        current.scopeDigest !== expected.scopeDigest
      )
        throw rejected();
      return effect();
    });
  }

  #withWriteGate<Result>(operation: () => Result): Result {
    if (!this.dataDir || this.database.isTransaction) throw rejected();
    const release = acquireOpenCodeAuthorityLock(this.dataDir);
    try {
      try {
        // The workspace itself can also be written by older releases. The database writer
        // reservation serializes their triggers with this last check and one immediate effect.
        beginSqliteWrite(this.database, "shared-store");
      } catch (error) {
        if (sqliteLockFailure(error)) throw new Error("import-busy");
        throw rejected();
      }
      try {
        if (!knownSchema(this.database)) throw rejected();
        const result = operation();
        this.database.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.database.isTransaction) this.database.exec("ROLLBACK");
        throw error;
      }
    } finally {
      release();
    }
  }
}
