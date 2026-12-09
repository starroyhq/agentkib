import { createHmac, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  RUNTIME_METHODS,
  sessionCollection,
  type SessionCollection,
} from "@agentkib/runtime-protocol";
import { ANTIGRAVITY_ACP_DISABLED } from "./agents/antigravity/acp-enabled";
import type { IndexedCodexCandidate } from "./agents/codex/indexed-scope-change";
import { agentSchema, parameters, type AGENTS } from "./rpc";
import { canRetrySessionSource, parseSessionSourceReasons } from "./session-source-reasons";
import { Sql, positive, type Row } from "./sql";
import { canonicalize, isDirectory, lexicalPathIdentity, pathIdentity } from "./paths";
import { exists, withinLexical } from "./files";
import { timestamp } from "./timestamps";
import { compareUtf8, storedTime, utcNow } from "./workspaces";
type Agent = (typeof AGENTS)[number];
export function sessionIdentity(salt: string, agent: Agent, nativeRef: string): string {
  return createHmac("sha256", salt)
    .update(`conversation:${agent === "open-claw" ? "openclaw" : agent}:${nativeRef}`)
    .digest("hex");
}
export interface SessionOwner {
  id: string;
  aliases: string[];
}
type AttributableWorkspace = { id: string; path: string };
export interface SessionStoreOwnership {
  attributableWorkspaces?: () => readonly AttributableWorkspace[];
  explicitCatalog?: () => boolean;
  nonProjectDirectory?: (path: string) => boolean;
  /** The currently assigned owner for each pinned indexed session ID. */
  pinnedWorkspaces?: () => ReadonlyMap<string, string>;
}
const columns =
  "id,workspace_id,agent,title,created_at,updated_at,message_count,git_branch,archived,sidechain,availability,origin,spawned_by_session_id,forked_from_session_id";
function visibleClassification(table: string) {
  return `(${table}.agent!='codex' OR NOT EXISTS (
    SELECT 1 FROM schema_meta WHERE key='codex_session_classification_stale:' || ${table}.id
  ))`;
}
const supported = [
  "codex",
  "claude-code",
  "opencode",
  "open-claw",
  "hermes",
  "grok-build",
  "antigravity",
  "cursor",
  "deepseek-harness",
  "devin",
];
export interface NativeSession {
  native_ref: string;
  agent: Agent;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
  message_count: number | null;
  git_branch: string | null;
  archived: boolean;
  sidechain: boolean;
  availability: "readable" | "metadata-only";
  origin: "interactive" | "auxiliary" | "execution" | "unknown";
  spawned_by_session_id?: string | null;
  forked_from_session_id?: string | null;
  /** The session's working directory; the catalog derives its git worktree from it. */
  cwd?: string | null;
  /** Codex records the origin remote, which places a deleted Codex worktree's sessions. */
  git_origin_url?: string | null;
}
export interface SessionDirectory {
  cwd: string | null;
  git_origin_url: string | null;
}
function time(value: unknown): string | null {
  if (value === null) return null;
  const parsed = timestamp(value);
  if (parsed === null) throw new Error("Invalid conversation timestamp");
  return parsed;
}
/** Shared with normalized providers so a root and its nested aliases own one stable session ID. */
export function sessionWorkspaceRoot(
  value: string,
  home: string | null = homedir(),
): string | null {
  if (!path.isAbsolute(value)) return null;
  let cwd: string;
  try {
    cwd = canonicalize(value);
  } catch {
    return null;
  }
  let resolvedHome: string | null = null;
  try {
    if (home) resolvedHome = canonicalize(home);
  } catch {}
  if (!isDirectory(cwd) || path.dirname(cwd) === cwd || cwd === resolvedHome) return null;
  for (
    let current = cwd;
    path.dirname(current) !== current && current !== resolvedHome;
    current = path.dirname(current)
  )
    if (
      [
        ".agentkib",
        ".git",
        "AGENTS.md",
        "CLAUDE.md",
        ".codex",
        ".claude",
        ".cursor",
        ".opencode",
        "opencode.json",
        "opencode.jsonc",
        ".grok",
        ".dsh",
        ".devin",
      ].some((marker) => exists(path.join(current, marker)))
    )
      return current;
  return cwd;
}
export class SessionStore {
  #identitySalt?: string;
  // A reversible lookup hint, never a workspace or transcript authorization.
  readonly #nativeRefs = new Map<string, string>();
  readonly #activityObservers = new Map<(ids: readonly string[]) => void, ReadonlySet<string>>();

  observeIndexActivity(agents: ReadonlySet<string>, observe: (ids: readonly string[]) => void) {
    this.#activityObservers.set(observe, agents);
    return () => this.#activityObservers.delete(observe);
  }

  /** A bounded keyset page through indexed, non-auxiliary conversations. */
  nextReadObservations(after: string, agents: readonly string[], limit: number): string[] {
    const list = JSON.stringify(agents);
    const read = (cursor: string, count: number) =>
      this.sql
        .rows(
          `SELECT id FROM conversation_sessions
         WHERE id>? AND origin IS NOT 'auxiliary' AND agent IN (SELECT value FROM json_each(?))
           AND ${visibleClassification("conversation_sessions")}
       UNION ALL SELECT id FROM conversation_collection_sessions
         WHERE id>? AND origin IS NOT 'auxiliary' AND agent IN (SELECT value FROM json_each(?))
           AND ${visibleClassification("conversation_collection_sessions")}
       ORDER BY id LIMIT ?`,
          cursor,
          list,
          cursor,
          list,
          count,
        )
        .flatMap(({ id }) => (typeof id === "string" ? [id] : []));
    const ids = read(after, limit);
    if (after && ids.length < limit)
      ids.push(...read("", limit - ids.length).filter((id) => id <= after));
    return ids;
  }

  nativeRefHint(id: string): string | undefined {
    return this.#nativeRefs.get(id);
  }

  constructor(
    readonly sql: Sql,
    readonly workspacePath: (id: string) => string,
    private readonly onAttributionChanged?: () => void,
    private readonly newlyIndexedChangesScope?: (
      workspace: string,
      candidates: readonly IndexedCodexCandidate[],
    ) => boolean,
    private readonly ownership: SessionStoreOwnership = {},
  ) {}
  request(method: string, value: unknown) {
    const { workspaceId } = parameters(z.object({ workspaceId: z.string() }), value);
    return method === RUNTIME_METHODS.workspaceSessions
      ? this.list(workspaceId)
      : this.status(workspaceId);
  }
  list(id: string, ids?: readonly string[]) {
    const table = sessionTable(id);
    const rows = ids
      ? this.sql.rows(
          `SELECT session.* FROM json_each(?) ids CROSS JOIN ${table} session
           ON session.id=ids.value WHERE session.workspace_id=? AND ${visibleClassification("session")}`,
          JSON.stringify(ids),
          id,
        )
      : this.sql.rows(
          `SELECT ${columns} FROM ${table} WHERE workspace_id=? AND ${visibleClassification(table)}
           ORDER BY COALESCE(updated_at,created_at) DESC,id DESC`,
          id,
        );
    return rows.map(sessionRow);
  }
  registeredCatalogScope(id: string) {
    const row = this.sql.one(
      `SELECT s.workspace_id,w.canonical_path,s.agent,s.availability
       FROM conversation_sessions s JOIN workspaces w ON w.id=s.workspace_id
       WHERE s.id=? AND ${visibleClassification("s")}`,
      id,
    );
    if (row)
      return {
        workspaceId: String(row.workspace_id),
        path: String(row.canonical_path),
        agent: String(row.agent),
        availability: String(row.availability),
      };
  }
  preferredCatalogAlias(workspace: string, ids: Iterable<string>): string | undefined {
    const row = this.sql.one(
      `SELECT s.id FROM json_each(?) AS alias CROSS JOIN conversation_sessions AS s
       ON s.id=alias.value WHERE s.workspace_id=? AND s.origin IS NOT 'auxiliary'
       AND ${visibleClassification("s")}
       ORDER BY COALESCE(s.updated_at,s.created_at) DESC,s.id DESC LIMIT 1`,
      JSON.stringify([...ids]),
      workspace,
    );
    if (typeof row?.id === "string") return row.id;
  }
  catalogScopes(agent: Agent, ids: readonly string[]): string[] {
    const wanted = JSON.stringify(ids);
    return this.sql
      .rows(
        `SELECT workspace_id FROM conversation_sessions
           WHERE id IN (SELECT value FROM json_each(?)) AND agent=?
         UNION SELECT workspace_id FROM conversation_collection_sessions
           WHERE id IN (SELECT value FROM json_each(?)) AND agent=?`,
        wanted,
        agent,
        wanted,
        agent,
      )
      .map(({ workspace_id }) => String(workspace_id));
  }
  catalogCollections(agent: Agent): SessionCollection[] {
    return this.sql
      .rows(
        `SELECT workspace_id FROM conversation_collection_sessions WHERE agent=?
       UNION SELECT workspace_id FROM conversation_collection_status WHERE agent=?`,
        agent,
        agent,
      )
      .flatMap(({ workspace_id }) => sessionCollection(String(workspace_id)) ?? []);
  }
  /** Working directories for catalog presentation; listings never expose them directly. */
  directories(ids: Iterable<string>): Map<string, SessionDirectory> {
    const wanted = JSON.stringify([...new Set(ids)]);
    return new Map(
      this.sql
        .rows(
          `SELECT id,cwd,git_origin_url FROM conversation_sessions
             WHERE cwd IS NOT NULL AND id IN (SELECT value FROM json_each(?))
           UNION ALL SELECT id,cwd,git_origin_url FROM conversation_collection_sessions
             WHERE cwd IS NOT NULL AND id IN (SELECT value FROM json_each(?))`,
          wanted,
          wanted,
        )
        .map((row) => [
          String(row.id),
          {
            cwd: row.cwd as string | null,
            git_origin_url: row.git_origin_url as string | null,
          },
        ]),
    );
  }
  codexClassificationPending(id: string): boolean {
    return !!this.sql.one(
      "SELECT 1 FROM schema_meta WHERE key=?",
      `codex_session_classification_pending:${id}`,
    );
  }
  codexClassificationStale(id: string): boolean {
    return !!this.sql.one(
      "SELECT 1 FROM schema_meta WHERE key=?",
      `codex_session_classification_stale:${id}`,
    );
  }
  get(id: string) {
    const row =
      this.sql.one(`SELECT ${columns} FROM conversation_sessions WHERE id=?`, id) ??
      this.sql.one(`SELECT ${columns} FROM conversation_collection_sessions WHERE id=?`, id);
    return row ? sessionRow(row) : null;
  }
  status(id: string) {
    const now = Date.now();
    return this.sql
      .rows(
        `SELECT workspace_id,agent,session_count,last_attempt_at,last_success_at,error_key,error_detail FROM ${statusTable(id)} WHERE workspace_id=? ORDER BY agent`,
        id,
      )
      .map((row) => {
        const success = time(row.last_success_at),
          attempt = time(row.last_attempt_at);
        const agent = agentSchema.parse(row.agent);
        let errorKey = row.error_key as string | null;
        let errorDetail = row.error_detail as string | null;
        if (errorKey !== null && errorDetail?.includes(ANTIGRAVITY_ACP_DISABLED)) {
          const reasons = parseSessionSourceReasons(errorDetail);
          if (reasons.includes(ANTIGRAVITY_ACP_DISABLED)) {
            // Legacy Antigravity ACP index failure. Keep a local refresh due
            // and report any other read errors until it runs.
            const active = reasons.filter((reason) => reason !== ANTIGRAVITY_ACP_DISABLED);
            if (active.length) errorDetail = JSON.stringify(active);
            if (!active.some(canRetrySessionSource)) errorKey = null;
          }
        }
        return {
          workspace_id: String(row.workspace_id),
          agent,
          freshness: success
            ? Math.trunc((now - Date.parse(success)) / 60000) < 5 && row.error_detail === null
              ? "fresh"
              : "stale"
            : "unavailable",
          session_count: positive(row.session_count),
          last_attempt_at: attempt,
          last_success_at: success,
          error_key: errorKey,
          error_detail: errorDetail,
        };
      });
  }
  clear(workspace: string | null): void {
    this.#writeAttribution(() => {
      if (workspace === null)
        this.sql.run(
          "DELETE FROM schema_meta WHERE key GLOB 'codex_session_classification_pending:*' OR key GLOB 'codex_session_classification_stale:*'",
        );
      else
        this.sql.run(
          `DELETE FROM schema_meta WHERE key=? OR (
            key GLOB 'codex_session_classification_stale:*' AND (
              EXISTS (SELECT 1 FROM (${cachedSessionOwners}) AS session
                WHERE schema_meta.key='codex_session_classification_stale:' || session.id AND session.workspace_id=?)
              OR (value=? AND NOT EXISTS (SELECT 1 FROM (${cachedSessionOwners}) AS session
                WHERE schema_meta.key='codex_session_classification_stale:' || session.id))
            )
          )`,
          `codex_session_classification_pending:${workspace}`,
          workspace,
          workspace,
        );
      let changed = false;
      for (const table of [
        "conversation_sessions",
        "conversation_index_status",
        "conversation_collection_sessions",
        "conversation_collection_status",
      ]) {
        const deleted =
          workspace === null
            ? this.sql.run(`DELETE FROM ${table}`)
            : this.sql.run(`DELETE FROM ${table} WHERE workspace_id=?`, workspace);
        if (
          deleted &&
          (table === "conversation_sessions" || table === "conversation_collection_sessions")
        )
          changed = true;
      }
      return changed;
    });
  }
  id(agent: Agent, nativeRef: string): string {
    return sessionIdentity(this.identitySalt(), agent, nativeRef);
  }
  identitySalt(): string {
    if (this.#identitySalt !== undefined) return this.#identitySalt;
    let salt = this.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")?.value;
    if (!salt) {
      this.sql.run(
        "INSERT OR IGNORE INTO schema_meta(key,value) VALUES ('conversation_salt',?)",
        randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      );
      salt = this.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")!.value;
    }
    const value = String(salt);
    // A salt written by an enclosing transaction may still be rolled back.
    if (!this.sql.database.isTransaction) this.#identitySalt = value;
    return value;
  }
  canAttributeTo(workspace: string): boolean {
    return (
      !!sessionCollection(workspace) ||
      !this.ownership.attributableWorkspaces ||
      this.ownership.attributableWorkspaces().some(({ id }) => id === workspace)
    );
  }

  attributableWorkspaces(): readonly AttributableWorkspace[] {
    return this.ownership.attributableWorkspaces
      ? [...this.ownership.attributableWorkspaces()].sort(
          (a, b) => b.path.length - a.path.length || compareUtf8(a.id, b.id),
        )
      : this.registeredWorkspaces();
  }
  explicitCatalog(): boolean {
    return this.ownership.explicitCatalog?.() === true;
  }
  registeredWorkspaces(): readonly AttributableWorkspace[] {
    const explicit = this.explicitCatalog();
    return this.sql
      .rows(
        `SELECT id,canonical_path FROM workspaces
         ${explicit ? "WHERE canonical_path NOT IN (SELECT home FROM agent_installations WHERE home IS NOT NULL)" : ""}
         ORDER BY length(canonical_path) DESC,id`,
      )
      .map(({ id, canonical_path }) => ({ id: String(id), path: String(canonical_path) }))
      .filter(({ path }) => !explicit || !this.ownership.nonProjectDirectory?.(path));
  }
  attributableWorkspaceFor(cwd: string) {
    const directory = canonicalize(cwd);
    const workspaces = this.explicitCatalog()
      ? this.registeredWorkspaces()
      : this.attributableWorkspaces();
    const owner = workspaces.find(({ path }) => withinLexical(directory, path));
    return owner && this.canAttributeTo(owner.id) ? owner : undefined;
  }

  owner(workspace: string, attributable?: readonly AttributableWorkspace[]): SessionOwner {
    if (this.explicitCatalog()) return { id: workspace, aliases: [] };
    const root = sessionWorkspaceRoot(this.workspacePath(workspace));
    if (!root) return { id: workspace, aliases: [] };
    const rootIdentity = pathIdentity(root);
    const candidates = (attributable ?? this.attributableWorkspaces()).filter((value) => {
      if (!withinLexical(pathIdentity(value.path), rootIdentity)) return false;
      const candidate = sessionWorkspaceRoot(value.path);
      return candidate !== null && pathIdentity(candidate) === rootIdentity;
    });
    candidates.sort((a, b) => {
      const rootA = pathIdentity(a.path) === pathIdentity(root),
        rootB = pathIdentity(b.path) === pathIdentity(root);
      return (
        Number(!rootA) - Number(!rootB) ||
        a.path.split(path.sep).filter(Boolean).length -
          b.path.split(path.sep).filter(Boolean).length ||
        compareUtf8(pathIdentity(a.path), pathIdentity(b.path)) ||
        compareUtf8(a.id, b.id)
      );
    });
    return { id: candidates[0]?.id ?? workspace, aliases: candidates.map((value) => value.id) };
  }
  sync(
    workspace: string,
    agent: Agent,
    sessions: NativeSession[],
    complete = true,
    normalizedOwner?: SessionOwner,
    retainedMetadataIds: readonly string[] = [],
    nativeRefs?: readonly string[],
    catalog?: {
      nestedWorkspaces?: readonly string[];
      previous: ReadonlyMap<string, { workspace_id: string; updated_at: string | null }>;
    },
  ): void {
    if (!supported.includes(agent))
      throw new Error("Conversation indexing is not supported for this Agent");
    const collection = sessionCollection(workspace);
    if (collection && agent !== "codex") throw new Error("Collection provider is unavailable");
    if (!collection && !this.sql.one("SELECT id FROM workspaces WHERE id=?", workspace))
      throw new Error("Workspace does not exist");
    const table = sessionTable(workspace),
      status = statusTable(workspace);
    // Prepare opaque IDs and validate the entire batch before replacing any cache.
    const indexedSessions = sessions.map((session) => {
      if (session.agent !== agent) throw new Error("Conversation batch contains a different Agent");
      const parent = (ref: string | null | undefined) =>
        ref && ref !== session.native_ref ? this.id(agent, ref) : null;
      return {
        ...session,
        id: this.id(agent, session.native_ref),
        created_at: time(session.created_at),
        updated_at: time(session.updated_at),
        spawned_by_session_id: parent(session.spawned_by_session_id),
        forked_from_session_id: parent(session.forked_from_session_id),
      };
    });
    const indexed = storedTime(utcNow());
    const explicit = this.explicitCatalog();
    const directories = new Map<string, string>();
    if (explicit && !collection)
      for (const { cwd } of indexedSessions)
        if (cwd && path.isAbsolute(cwd) && !directories.has(cwd))
          directories.set(cwd, pathIdentity(cwd));
    const isCodex = agent === "codex";
    const probe = this.newlyIndexedChangesScope;
    const observers = [...this.#activityObservers].filter(([, agents]) => agents.has(agent));
    const activity: string[] = [];
    let prepared: typeof indexedSessions = [];
    this.#writeAttribution(() => {
      const attributable = this.ownership.attributableWorkspaces && this.attributableWorkspaces();
      const attributableIds = attributable && new Set(attributable.map(({ id }) => id));
      // A provider scan can finish after its workspace was removed from the
      // sidebar. Leave the old rows for reattachment or a live owner's scan.
      if (!collection && attributableIds && !attributableIds.has(workspace)) return false;
      const pinned = this.ownership.pinnedWorkspaces?.();
      const registered = explicit
        ? this.registeredWorkspaces().map(({ id, path }) => ({
            id,
            path: lexicalPathIdentity(path),
          }))
        : undefined;
      const ownerStillAttributable =
        !explicit &&
        normalizedOwner &&
        (!attributableIds ||
          (attributableIds.has(normalizedOwner.id) &&
            normalizedOwner.aliases.every((id) => attributableIds.has(id))));
      const owner = ["open-claw", "hermes", "grok-build"].includes(agent)
        ? ownerStillAttributable
          ? normalizedOwner
          : this.owner(workspace, attributable)
        : { id: workspace, aliases: [] };
      // One role snapshot governs every write in this scan, including rows the
      // provider omitted and rows that would otherwise move across tables.
      const pinnedIds = JSON.stringify(pinned ? [...pinned.keys()] : []);
      const observedOwners = new Map<string, string | undefined>();
      const observedOwner = (cwd: string | null | undefined) => {
        if (!registered || !cwd) return undefined;
        const directory = directories.get(cwd);
        if (!directory) return undefined;
        if (!observedOwners.has(directory))
          observedOwners.set(
            directory,
            registered.find(({ path }) => withinLexical(directory, path))?.id,
          );
        return observedOwners.get(directory);
      };
      prepared = indexedSessions.filter(({ id, cwd }) => {
        const assignment = pinned?.get(id);
        if (assignment !== undefined) return assignment === owner.id || assignment === workspace;
        const observed = observedOwner(cwd);
        return observed === undefined || observed === owner.id;
      });
      // The deepest registered workspace owns a session. An enclosing workspace (such as the
      // home folder) lists the same sessions, but must not take rows a nested one already holds.
      const nestedWorkspaces = collection
        ? []
        : registered
          ? this.#nestedWorkspaces(workspace, owner, registered, lexicalPathIdentity)
          : (catalog?.nestedWorkspaces ?? this.#nestedWorkspaces(workspace, owner, attributable));
      const nested = JSON.stringify(nestedWorkspaces);
      const preparedIds = JSON.stringify(prepared.map((session) => session.id));
      // Only a verified delta can explicitly move its previous nested row to
      // the enclosing workspace. Ordinary scans retain the nested-owner guard.
      const reparented = new Map<string, string>();
      if (catalog && nestedWorkspaces.length) {
        for (const { id, cwd } of prepared) {
          const previous = catalog.previous.get(id)?.workspace_id;
          if (
            previous &&
            nestedWorkspaces.includes(previous) &&
            (!explicit || observedOwner(cwd) === workspace)
          )
            reparented.set(id, previous);
        }
      }
      const priorActivity =
        observers.length && !catalog
          ? new Map(
              this.sql
                .rows(
                  `SELECT id,updated_at FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`,
                  preparedIds,
                )
                .map(({ id, updated_at }) => [id, updated_at]),
            )
          : undefined;
      // Use the same nested-workspace exclusion as the upsert. A Codex row
      // hidden during classification changes scope once the marker is cleared.
      const staysInScanWorkspace =
        pinned && workspace !== owner.id
          ? [...pinned].flatMap(([id, assignment]) => (assignment === workspace ? [id] : []))
          : [];
      let changed =
        prepared.length > 0 &&
        !!this.sql.one(
          `SELECT 1 FROM ${table} AS session
           WHERE id IN (SELECT value FROM json_each(?))
             AND (workspace_id NOT IN (SELECT value FROM json_each(?))
                  OR EXISTS (SELECT 1 FROM json_each(?) AS move
                             WHERE move.key=session.id AND move.value=session.workspace_id))
             AND (workspace_id<>CASE
                    WHEN session.id IN (SELECT value FROM json_each(?)) THEN ?
                    ELSE ?
                  END OR agent<>? OR (agent='codex' AND EXISTS
               (SELECT 1 FROM schema_meta WHERE key='codex_session_classification_stale:' || session.id)))
           LIMIT 1`,
          preparedIds,
          nested,
          JSON.stringify(Object.fromEntries(reparented)),
          JSON.stringify(staysInScanWorkspace),
          workspace,
          owner.id,
          agent,
        );
      let checkCommitted: (() => boolean) | false = false;
      if (!changed && probe && isCodex && prepared.length > 0) {
        const existing = new Set(
          this.sql
            .rows(
              `SELECT id FROM conversation_sessions WHERE id IN (SELECT value FROM json_each(?))
               UNION ALL SELECT id FROM conversation_collection_sessions
                 WHERE id IN (SELECT value FROM json_each(?))`,
              preparedIds,
              preparedIds,
            )
            .map(({ id }) => String(id)),
        );
        const newlyIndexed = prepared.filter(({ id }) => !existing.has(id));
        if (newlyIndexed.length) checkCommitted = () => probe(workspace, newlyIndexed);
      }
      for (const alias of owner.aliases.filter((id) => id !== owner.id)) {
        if (
          this.sql.run(
            `UPDATE conversation_sessions SET workspace_id=? WHERE workspace_id=? AND agent=?
             AND id NOT IN (SELECT value FROM json_each(?))`,
            owner.id,
            alias,
            agent,
            pinnedIds,
          )
        )
          changed = true;
        this.sql.run(
          `UPDATE conversation_index_status SET session_count=(
             SELECT COUNT(*) FROM conversation_sessions WHERE workspace_id=? AND agent=?
           ) WHERE workspace_id=? AND agent=?`,
          alias,
          agent,
          alias,
          agent,
        );
      }
      if (complete && owner.id === workspace) {
        if (nativeRefs) {
          changed =
            this.#replaceRows(
              table,
              preparedIds,
              pinnedIds,
              "workspace_id=? AND agent=? AND id IN (SELECT value FROM json_each(?))",
              workspace,
              agent,
              JSON.stringify(nativeRefs.map((ref) => this.id(agent, ref))),
            ) || changed;
        } else if (retainedMetadataIds.length) {
          const retained = JSON.stringify(retainedMetadataIds);
          changed =
            this.#replaceRows(
              table,
              preparedIds,
              pinnedIds,
              "workspace_id=? AND agent=? AND id NOT IN (SELECT value FROM json_each(?))",
              workspace,
              agent,
              retained,
            ) || changed;
          this.sql.run(
            `UPDATE ${table} SET availability='metadata-only' WHERE workspace_id=? AND agent=? AND id IN (SELECT value FROM json_each(?))`,
            workspace,
            agent,
            retained,
          );
        } else {
          changed =
            this.#replaceRows(
              table,
              preparedIds,
              pinnedIds,
              "workspace_id=? AND agent=?",
              workspace,
              agent,
            ) || changed;
        }
      }
      for (const session of prepared) {
        const workspaceId = pinned?.get(session.id) ?? owner.id;
        // Moving into/out of a collection retains the stable opaque ID and removes
        // the old cached ownership, including records created by earlier releases.
        if (
          this.sql.run(
            `DELETE FROM ${collection ? "conversation_sessions" : "conversation_collection_sessions"} WHERE id=?`,
            session.id,
          )
        )
          changed = true;
        const updatedAt = storedTime(session.updated_at);
        const formerNestedWorkspace = reparented.get(session.id);
        const excluded = formerNestedWorkspace
          ? JSON.stringify(nestedWorkspaces.filter((id) => id !== formerNestedWorkspace))
          : nested;
        const written = this.sql.run(
          `INSERT INTO ${table}(${columns},cwd,git_origin_url,last_indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,agent=excluded.agent,title=excluded.title,created_at=excluded.created_at,updated_at=excluded.updated_at,message_count=excluded.message_count,git_branch=excluded.git_branch,archived=excluded.archived,sidechain=excluded.sidechain,availability=excluded.availability,origin=excluded.origin,spawned_by_session_id=excluded.spawned_by_session_id,forked_from_session_id=excluded.forked_from_session_id,cwd=excluded.cwd,git_origin_url=excluded.git_origin_url,last_indexed_at=excluded.last_indexed_at WHERE ${table}.workspace_id NOT IN (SELECT value FROM json_each(?))`,
          session.id,
          workspaceId,
          agent,
          session.title,
          session.created_at === null ? null : storedTime(session.created_at),
          updatedAt,
          session.message_count === null ? null : BigInt(Math.max(0, session.message_count)),
          session.git_branch,
          Number(session.archived),
          Number(session.sidechain),
          session.availability,
          session.origin,
          session.spawned_by_session_id,
          session.forked_from_session_id,
          typeof session.cwd === "string" && path.isAbsolute(session.cwd) ? session.cwd : null,
          typeof session.git_origin_url === "string" && session.git_origin_url.trim()
            ? session.git_origin_url.trim()
            : null,
          indexed,
          excluded,
        );
        const previous = observers.length ? catalog?.previous.get(session.id) : undefined;
        const priorUpdatedAt = previous
          ? storedTime(previous.updated_at)
          : priorActivity?.get(session.id);
        if (
          written &&
          updatedAt &&
          session.origin !== "auxiliary" &&
          priorUpdatedAt !== undefined &&
          priorUpdatedAt !== updatedAt
        )
          activity.push(session.id);
        // A row kept by a nested workspace was not rewritten, so its marker stays.
        if (isCodex)
          this.sql.run(
            `DELETE FROM schema_meta WHERE key=? AND EXISTS (SELECT 1 FROM ${table} WHERE id=? AND workspace_id=?)`,
            `codex_session_classification_stale:${session.id}`,
            session.id,
            workspaceId,
          );
      }
      if (owner.id !== workspace)
        this.sql.run(
          "UPDATE conversation_index_status SET session_count=(SELECT COUNT(*) FROM conversation_sessions WHERE workspace_id=? AND agent=?) WHERE workspace_id=? AND agent=?",
          owner.id,
          agent,
          owner.id,
          agent,
        );
      const count = positive(
        this.sql.one(
          `SELECT COUNT(*) AS count FROM ${table} WHERE workspace_id=? AND agent=?`,
          workspace,
          agent,
        )?.count,
      );
      if (nativeRefs && catalog?.nestedWorkspaces)
        this.sql.run(
          `INSERT INTO ${status}(workspace_id,agent,session_count,last_attempt_at,last_success_at,error_key,error_detail)
           VALUES (?,?,?,?,?,NULL,NULL) ON CONFLICT(workspace_id,agent) DO UPDATE SET
           session_count=excluded.session_count,last_attempt_at=excluded.last_attempt_at,
           last_success_at=excluded.last_success_at,error_key=NULL,error_detail=NULL`,
          workspace,
          agent,
          count,
          indexed,
          indexed,
        );
      else if (nativeRefs)
        this.sql.run(
          `UPDATE ${status} SET session_count=? WHERE workspace_id=? AND agent=?`,
          count,
          workspace,
          agent,
        );
      else
        this.sql.run(
          `INSERT INTO ${status}(workspace_id,agent,session_count,last_attempt_at,last_success_at,error_key,error_detail) VALUES (?,?,?,?,?,NULL,NULL) ON CONFLICT(workspace_id,agent) DO UPDATE SET session_count=excluded.session_count,last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,error_key=NULL,error_detail=NULL`,
          workspace,
          agent,
          count,
          indexed,
          indexed,
        );
      if (!nativeRefs && isCodex) {
        if (complete)
          this.sql.run(
            `DELETE FROM schema_meta WHERE
             (key=? AND NOT EXISTS (SELECT 1 FROM schema_meta AS stale WHERE stale.value=?
                AND stale.key IN (SELECT 'codex_session_classification_stale:' || value FROM json_each(?))))
             OR (key GLOB 'codex_session_classification_stale:*' AND value=?
                AND key NOT IN (SELECT 'codex_session_classification_stale:' || value FROM json_each(?)))`,
            `codex_session_classification_pending:${workspace}`,
            workspace,
            pinnedIds,
            workspace,
            pinnedIds,
          );
        else
          this.sql.run(
            `DELETE FROM schema_meta WHERE key=? AND NOT EXISTS (
              SELECT 1 FROM ${table} AS session JOIN schema_meta AS stale
                ON stale.key='codex_session_classification_stale:' || session.id
              WHERE session.workspace_id=? AND session.agent='codex'
            )`,
            `codex_session_classification_pending:${workspace}`,
            workspace,
          );
      }
      return changed || checkCommitted;
    });
    for (const { id, native_ref } of prepared) {
      this.#nativeRefs.delete(id);
      this.#nativeRefs.set(id, native_ref);
      if (this.#nativeRefs.size > 20_000)
        this.#nativeRefs.delete(this.#nativeRefs.keys().next().value!);
    }
    if (activity.length) for (const [observe] of observers) observe(activity);
  }
  #writeAttribution(operation: () => boolean | (() => boolean)): void {
    const changed = this.sql.transaction(operation);
    if (typeof changed === "function" ? changed() : changed) this.onAttributionChanged?.();
  }
  #replaceRows(
    table: string,
    preparedIds: string,
    pinnedIds: string,
    where: string,
    ...values: SQLInputValue[]
  ): boolean {
    // Complete scans replace their slice atomically. Rows reinserted in the same
    // workspace preserve attribution even if their title or activity changed.
    const replaceable = `(${where}) AND id NOT IN (SELECT value FROM json_each(?))`;
    const missing = this.sql.one(
      `SELECT 1 FROM ${table} WHERE ${replaceable}
       AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
      ...values,
      pinnedIds,
      preparedIds,
    );
    this.sql.run(`DELETE FROM ${table} WHERE ${replaceable}`, ...values, pinnedIds);
    return !!missing;
  }
  /** Registered workspaces strictly inside this one, except those merged into its owner. */
  #nestedWorkspaces(
    workspace: string,
    owner: SessionOwner,
    attributable?: readonly AttributableWorkspace[],
    identity = pathIdentity,
  ): string[] {
    let base: string;
    try {
      base = identity(this.workspacePath(workspace));
    } catch {
      return [];
    }
    const merged = new Set([workspace, owner.id, ...owner.aliases]);
    return (attributable ?? this.attributableWorkspaces())
      .filter(({ id, path }) => {
        if (merged.has(id)) return false;
        const candidate = identity(path);
        return candidate !== base && withinLexical(candidate, base);
      })
      .map(({ id }) => id);
  }
  /** Drop the cached rows of conversations deleted at their source; the next scan agrees. */
  forget(ids: readonly string[]): void {
    this.#writeAttribution(() => {
      let changed = false;
      for (const id of new Set(ids)) {
        const owners = this.sql.rows(
          `SELECT workspace_id,agent FROM (${cachedSessionAgents}) WHERE id=?`,
          id,
        );
        this.sql.run("DELETE FROM conversation_sessions WHERE id=?", id);
        this.sql.run("DELETE FROM conversation_collection_sessions WHERE id=?", id);
        this.sql.run(
          "DELETE FROM schema_meta WHERE key=?",
          `codex_session_classification_stale:${id}`,
        );
        for (const owner of owners) {
          changed = true;
          const workspace = String(owner.workspace_id);
          const agent = String(owner.agent);
          this.sql.run(
            `UPDATE ${statusTable(workspace)} SET session_count=(SELECT COUNT(*) FROM ${sessionTable(workspace)} WHERE workspace_id=? AND agent=?) WHERE workspace_id=? AND agent=?`,
            workspace,
            agent,
            workspace,
            agent,
          );
        }
      }
      return changed;
    });
  }
  failure(workspace: string, agent: Agent, detail: string, retryable = true): void {
    this.sql.run(
      `INSERT INTO ${statusTable(workspace)}(workspace_id,agent,session_count,last_attempt_at,last_success_at,error_key,error_detail) VALUES (?,?,0,?,NULL,?,?) ON CONFLICT(workspace_id,agent) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,error_key=excluded.error_key,error_detail=excluded.error_detail`,
      workspace,
      agent,
      storedTime(utcNow()),
      retryable ? "errors.conversations.sourceUnavailable" : null,
      detail,
    );
  }
}
const cachedSessionOwners =
  "SELECT id,workspace_id FROM conversation_sessions UNION ALL SELECT id,workspace_id FROM conversation_collection_sessions";
const cachedSessionAgents =
  "SELECT id,workspace_id,agent FROM conversation_sessions UNION ALL SELECT id,workspace_id,agent FROM conversation_collection_sessions";
function sessionTable(id: string): string {
  return sessionCollection(id) ? "conversation_collection_sessions" : "conversation_sessions";
}
function statusTable(id: string): string {
  return sessionCollection(id) ? "conversation_collection_status" : "conversation_index_status";
}
function sessionRow(row: Row) {
  const origin = z.enum(["interactive", "auxiliary", "execution", "unknown"]).safeParse(row.origin);
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    agent: agentSchema.parse(row.agent),
    title: row.title as string | null,
    created_at: time(row.created_at),
    updated_at: time(row.updated_at),
    message_count: row.message_count === null ? null : positive(row.message_count),
    git_branch: row.git_branch as string | null,
    archived: Boolean(row.archived),
    sidechain: Boolean(row.sidechain),
    availability: z.enum(["readable", "metadata-only"]).parse(row.availability),
    origin: origin.success ? origin.data : "unknown",
    spawned_by_session_id: row.spawned_by_session_id as string | null,
    forked_from_session_id: row.forked_from_session_id as string | null,
  };
}
