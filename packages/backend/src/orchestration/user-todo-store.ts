import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { UserTodoEntry, UserTodoSource } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";
import { markUserTodoSourceDeleted } from "./deleted-leads";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_todos (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    number INTEGER NOT NULL CHECK (number > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    UNIQUE(workspace_id, number)
  );
  CREATE INDEX IF NOT EXISTS user_todos_active_workspace
    ON user_todos(workspace_id, number DESC) WHERE state IN ('open','chosen');
`;

// The original lead binding survives a released lead and stays outside the wire view.
export type UserTodoLeadOrigin = {
  leadSessionId: string;
  leadCreatedAt: string;
  turnId?: string;
  onBehalfOf?: UserTodoSource["onBehalfOf"];
  deleted?: true;
};

export type UserTodoLoginOrigin = {
  host: {
    kind: "login";
    agent: "codex" | "claude-code";
    scope: string;
    hold: string;
  };
};
export type UserTodoOrigin = UserTodoLeadOrigin | UserTodoLoginOrigin;

export type UserTodoReply = {
  bootId: string;
  deviceId: string;
  requestId: string;
  operation?: "send" | "queue-add";
  targetSessionId?: string;
};

export type StoredUserTodo = Omit<UserTodoEntry, "source"> & {
  origin: UserTodoOrigin;
  reply?: UserTodoReply;
  blockingNoticeIssued?: true;
};

export type NewUserTodo = Pick<
  StoredUserTodo,
  | "workspaceId"
  | "origin"
  | "kind"
  | "title"
  | "body"
  | "leadNote"
  | "urgency"
  | "blocks"
  | "options"
  | "recommended"
  | "blockingNoticeIssued"
>;

type UserTodoKey = Pick<StoredUserTodo, "id" | "workspaceId">;
export type UserTodoOwner = Pick<UserTodoLeadOrigin, "leadSessionId" | "leadCreatedAt">;
export type UserTodoPatch = Partial<
  Omit<StoredUserTodo, keyof UserTodoKey | "number" | "revision" | "createdAt" | "updatedAt">
>;
type Row = { record: string };

function hasUserTodos(database: DatabaseSync): boolean {
  return !!database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='user_todos'")
    .get();
}

const decode = ({ record }: Row): StoredUserTodo => JSON.parse(record) as StoredUserTodo;

const sourceMatch = `json_extract(record,'$.origin.leadSessionId')=?
  AND json_extract(record,'$.origin.leadCreatedAt')=?
  AND json_extract(record,'$.origin.deleted') IS NULL`;

export function activeUserTodosByLead(
  database: DatabaseSync,
  origin: UserTodoOwner,
): StoredUserTodo[] {
  if (!hasUserTodos(database)) return [];
  const rows = database
    .prepare(`SELECT id, workspace_id, record FROM user_todos
      WHERE state IN ('open','chosen') AND ${sourceMatch}
      ORDER BY workspace_id, number DESC, id`)
    .all(origin.leadSessionId, origin.leadCreatedAt) as (Row & {
    id: string;
    workspace_id: string;
  })[];
  return rows.map((row) => ({ ...decode(row), id: row.id, workspaceId: row.workspace_id }));
}

export function recentUserTodoDecisions(
  database: DatabaseSync,
  origin: UserTodoOwner,
  cutoffAt: number | undefined,
  workspaceIds: readonly string[] | undefined,
  limit: number,
): StoredUserTodo[] {
  if (!hasUserTodos(database)) return [];
  const cutoff = cutoffAt === undefined ? null : new Date(cutoffAt).toISOString();
  const workspaces = workspaceIds ? JSON.stringify(workspaceIds) : null;
  const rows = database
    .prepare(`SELECT record FROM user_todos WHERE state='done' AND ${sourceMatch}
      AND json_extract(record,'$.kind') IN ('decision','authorize')
      AND (? IS NULL OR json_extract(record,'$.closedAt')>?)
      AND (? IS NULL OR workspace_id IN (SELECT value FROM json_each(?)))
      ORDER BY json_extract(record,'$.closedAt') DESC, id LIMIT ?`)
    .all(
      origin.leadSessionId,
      origin.leadCreatedAt,
      cutoff,
      cutoff,
      workspaces,
      workspaces,
      limit,
    ) as Row[];
  return rows.map(decode);
}

function readTodo(database: DatabaseSync, { workspaceId, id }: UserTodoKey) {
  const row = database
    .prepare("SELECT record FROM user_todos WHERE workspace_id=? AND id=? AND state <> 'pruned'")
    .get(workspaceId, id) as Row | undefined;
  return row && decode(row);
}

/** Writes compose under one transaction. Callers provide the authorized scope and action policy. */
export class UserTodoWrites {
  constructor(private readonly database: DatabaseSync) {}

  get(key: UserTodoKey) {
    return readTodo(this.database, key);
  }

  activeByLead(origin: UserTodoOwner): StoredUserTodo[] {
    return activeUserTodosByLead(this.database, origin);
  }

  getByLead(id: string, origin: UserTodoOwner) {
    const row = this.database
      .prepare(`SELECT record FROM user_todos WHERE id=? AND state<>'pruned' AND ${sourceMatch}`)
      .get(id, origin.leadSessionId, origin.leadCreatedAt) as Row | undefined;
    const todo = row && decode(row);
    if (todo && !("host" in todo.origin)) return { ...todo, origin: todo.origin };
  }

  loginTodos(): StoredUserTodo[] {
    const rows = this.database
      .prepare(`SELECT record FROM user_todos WHERE state <> 'pruned'
        AND json_extract(record,'$.origin.host.kind')='login' ORDER BY workspace_id, number`)
      .all() as Row[];
    return rows.map(decode);
  }

  prune(workspaceId: string, now: Date, retainedLoginTodos?: readonly string[]): void {
    const cutoff = new Date(now.getTime() - 90 * 24 * 60 * 60_000).toISOString();
    // The hold reconciliation knows when a dismissed login todo may stop preventing recreation.
    const retained = retainedLoginTodos ? JSON.stringify(retainedLoginTodos) : null;
    this.database
      .prepare(`WITH closed AS (
      SELECT id, number, COALESCE(json_extract(record,'$.closedAt'), json_extract(record,'$.updatedAt')) AS closed_at,
        json_extract(record,'$.kind') IN ('decision','authorize') AS decision
      FROM user_todos WHERE workspace_id=? AND state IN ('done','withdrawn','stale')
        AND (json_extract(record,'$.origin.host.kind') IS NOT 'login'
          OR (? IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))))
    ), archive AS (
      SELECT id, closed_at, decision,
        row_number() OVER (
          PARTITION BY decision ORDER BY closed_at DESC, number DESC
        ) AS position
      FROM closed
    )
    UPDATE user_todos SET state='pruned', record='{}' WHERE id IN (
      SELECT id FROM archive WHERE (decision AND position > 500)
        OR (NOT decision AND (position > 200 OR closed_at < ?))
    )`)
      .run(workspaceId, retained, retained, cutoff);
    // If the highest number was pruned, retain its number with the content erased.
    this.database
      .prepare(`DELETE FROM user_todos WHERE workspace_id=? AND state='pruned'
        AND number < (SELECT max(number) FROM user_todos WHERE workspace_id=?)`)
      .run(workspaceId, workspaceId);
  }

  create(input: NewUserTodo, now = new Date().toISOString()): StoredUserTodo {
    const { number } = this.database
      .prepare("SELECT coalesce(max(number), 0) + 1 AS number FROM user_todos WHERE workspace_id=?")
      .get(input.workspaceId) as { number: number };
    const record: StoredUserTodo = {
      ...input,
      id: randomUUID(),
      number,
      revision: 1,
      state: "open",
      deferred: false,
      createdAt: now,
      updatedAt: now,
    };
    this.database
      .prepare(`INSERT INTO user_todos(id, workspace_id, number, revision, state, record)
        VALUES(?,?,?,?,?,?)`)
      .run(
        record.id,
        record.workspaceId,
        number,
        record.revision,
        record.state,
        JSON.stringify(record),
      );
    return record;
  }

  update(
    key: UserTodoKey,
    revision: number,
    patch: UserTodoPatch,
    now = new Date().toISOString(),
    changeContent = true,
  ): StoredUserTodo | undefined {
    const current = this.get(key);
    if (!current || current.revision !== revision) return;
    const next: StoredUserTodo = {
      ...current,
      ...patch,
      revision: changeContent ? revision + 1 : revision,
      updatedAt: now,
    };
    const result = this.database
      .prepare(`UPDATE user_todos SET revision=?, state=?, record=?
        WHERE workspace_id=? AND id=? AND revision=?`)
      .run(next.revision, next.state, JSON.stringify(next), key.workspaceId, key.id, revision);
    if (result.changes !== 1) return;
    return next;
  }
}

export class UserTodoStore {
  constructor(private readonly dataDir: string) {}

  get(key: UserTodoKey): StoredUserTodo | undefined {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        hasUserTodos(database) ? readTodo(database, key) : undefined,
      ) ?? undefined
    );
  }

  blockingNoticeIds(workspaceId: string, leadSessionId: string, ids: readonly string[]): string[] {
    return (
      withManagedLedgerReader(this.dataDir, (database) => {
        if (!hasUserTodos(database)) return [];
        const rows = database
          .prepare(`SELECT id FROM user_todos
            WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id=? AND state='open'
              AND json_extract(record, '$.urgency')='blocking'
              AND json_extract(record, '$.origin.leadSessionId')=?
              AND json_extract(record, '$.origin.deleted') IS NULL`)
          .all(JSON.stringify(ids), workspaceId, leadSessionId) as { id: string }[];
        return rows.map(({ id }) => id);
      }) ?? []
    );
  }

  active(workspaceIds: readonly string[]): StoredUserTodo[] {
    if (!workspaceIds.length) return [];
    return (
      withManagedLedgerReader(this.dataDir, (database) => {
        // Compatibility: A ledger written by an older host might not have the user todo table.
        if (!hasUserTodos(database)) return [];
        const rows = database
          .prepare(`SELECT record FROM user_todos
            WHERE workspace_id IN (SELECT value FROM json_each(?))
              AND state IN ('open','chosen')
            ORDER BY workspace_id, number DESC`)
          .all(JSON.stringify(workspaceIds)) as Row[];
        return rows.map(decode);
      }) ?? []
    );
  }

  readLead<T>(read: (database: DatabaseSync) => T): T | undefined {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        database
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_leads'")
          .get()
          ? read(database)
          : undefined,
      ) ?? undefined
    );
  }

  leadGenerations(sessionIds: readonly string[]): Map<string, string> {
    if (!sessionIds.length) return new Map();
    return (
      this.readLead((database) => {
        const rows = database
          .prepare(`SELECT session_id, json_extract(record,'$.createdAt') AS generation
        FROM orchestration_leads WHERE session_id IN (SELECT value FROM json_each(?))`)
          .all(JSON.stringify(sessionIds)) as { session_id: string; generation: string }[];
        return new Map(rows.map(({ session_id, generation }) => [session_id, generation]));
      }) ?? new Map()
    );
  }

  awaitingReplies(): StoredUserTodo[] {
    return (
      this.#read((database) =>
        (database.prepare("SELECT record FROM user_todos WHERE state='chosen'").all() as Row[]).map(
          decode,
        ),
      ) ?? []
    );
  }

  find(id: string, workspaces: readonly string[]): StoredUserTodo | undefined {
    return this.#read((database) => {
      const row = database
        .prepare(`SELECT record FROM user_todos WHERE id=? AND state <> 'pruned'
        AND workspace_id IN (SELECT value FROM json_each(?))`)
        .get(id, JSON.stringify(workspaces)) as Row | undefined;
      return row && decode(row);
    });
  }

  history(
    workspaceId: string,
    kind: StoredUserTodo["kind"] | undefined,
    number: number | undefined,
    before: number,
    limit: number,
  ): StoredUserTodo[] {
    return (
      this.#read((database) => {
        const rows = database
          .prepare(`SELECT record FROM user_todos
        WHERE workspace_id=? AND state IN ('done','withdrawn','stale')
          AND number < ? AND (? IS NULL OR number=?)
          AND (? IS NULL OR json_extract(record,'$.kind')=?)
        ORDER BY number DESC LIMIT ?`)
          .all(
            workspaceId,
            before,
            number ?? null,
            number ?? null,
            kind ?? null,
            kind ?? null,
            limit,
          ) as Row[];
        return rows.map(decode);
      }) ?? []
    );
  }

  markSourceDeleted(sessionId: string): boolean {
    const hasSource = this.#read((database) =>
      database
        .prepare(
          "SELECT 1 FROM user_todos WHERE json_extract(record,'$.origin.leadSessionId')=? AND json_extract(record,'$.origin.deleted') IS NULL LIMIT 1",
        )
        .get(sessionId),
    );
    if (!hasSource) return false;
    return this.write((_writes, database) => markUserTodoSourceDeleted(database, sessionId));
  }

  #read<T>(read: (database: DatabaseSync) => T): T | undefined {
    return (
      withManagedLedgerReader(this.dataDir, (database) =>
        hasUserTodos(database) ? read(database) : undefined,
      ) ?? undefined
    );
  }

  /** Run a synchronous mutation, with the same connection available for command receipts. */
  write<T>(run: (writes: UserTodoWrites, database: DatabaseSync) => T): T {
    const database = openManagedLedger(this.dataDir, true)!;
    try {
      beginManagedLedgerWrite(database);
      if (!hasUserTodos(database)) database.exec(SCHEMA);
      const result = run(new UserTodoWrites(database), database);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    } finally {
      database.close();
    }
  }
}
