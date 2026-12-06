import { createHash, randomUUID } from "node:crypto";
import { REMOTE_ERROR_CODES, type UserTodoEntry } from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { effectiveLeadScope, type Lead } from "../orchestration-registry";
import { reconcileUserTodoReplies } from "./user-todo-actions";
import { readUserTodoHistory, readUserTodoTool } from "./user-todo-input";
import { projectUserTodoSummary } from "./user-todo-projection";
import { HostLoginTodos, type HostLoginAction } from "./user-todo-login";
import {
  activeUserTodosByLead,
  UserTodoStore,
  type NewUserTodo,
  type UserTodoLeadOrigin,
  type StoredUserTodo,
} from "./user-todo-store";

export const MAX_OPEN_USER_TODOS = 50;

function leadAt(database: DatabaseSync, sessionId: string) {
  const row = database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
    .get(sessionId) as { record: string } | undefined;
  return row ? (JSON.parse(row.record) as Lead) : undefined;
}

function assertOptions(todo: Pick<NewUserTodo, "kind" | "options" | "recommended">): void {
  const { options, recommended } = todo;
  if (todo.kind !== "decision" && todo.kind !== "authorize") {
    if (!options && !recommended) return;
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  }
  const ids = new Set(options?.map(({ id }) => id));
  if (!options || ids.size !== options.length || (recommended && !ids.has(recommended.optionId)))
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
}

type UserTodoHost = {
  session: (sessionId: string) => { workspaceId: string } | null;
  changed: () => void;
  urgent?: (todo: StoredUserTodo & { origin: UserTodoLeadOrigin }) => void;
};

type SourceLinks = readonly string[] | "candidates";

export class UserTodoService {
  readonly store: UserTodoStore;
  readonly loginTodos: HostLoginTodos;
  #lastReconcile?: number;

  constructor(
    readonly dataDir: string,
    readonly host: UserTodoHost,
    readonly bootId: string = randomUUID(),
  ) {
    this.store = new UserTodoStore(dataDir);
    this.loginTodos = new HostLoginTodos(this.store, host.changed);
  }

  #project(
    rows: readonly StoredUserTodo[],
    workspaces: readonly string[],
    sourceLinks?: SourceLinks,
  ) {
    const scope = new Set(workspaces);
    const readSessions =
      sourceLinks && sourceLinks !== "candidates" ? new Set(sourceLinks) : undefined;
    const generations = this.store.leadGenerations([
      ...new Set(
        rows.flatMap(({ origin }) =>
          "host" in origin || origin.deleted ? [] : [origin.leadSessionId],
        ),
      ),
    ]);
    return projectUserTodoSummary(
      rows,
      (origin) =>
        origin.deleted
          ? "deleted"
          : generations.get(origin.leadSessionId) === origin.leadCreatedAt
            ? "active"
            : "released",
      (id) =>
        sourceLinks === "candidates" ||
        ((readSessions?.has(id) ?? true) && scope.has(this.host.session(id)?.workspaceId ?? "")),
    );
  }

  reconcile(now = Date.now()): void {
    if (this.#lastReconcile !== undefined) {
      const elapsed = now - this.#lastReconcile;
      if (elapsed >= 0 && elapsed < 60_000) return;
    }
    reconcileUserTodoReplies(this, now);
    this.#lastReconcile = now;
  }

  summary(workspaces: readonly string[], sourceLinks?: SourceLinks) {
    this.reconcile();
    return this.#project(this.store.active(workspaces), workspaces, sourceLinks);
  }

  entry(
    todo: StoredUserTodo,
    workspaces: readonly string[],
    sourceLinks?: "candidates",
  ): UserTodoEntry {
    return this.#project([todo], workspaces, sourceLinks).entries[0]!;
  }

  /** Local desktop projection. The remote summary and history use entry or #project. */
  desktopEntry(
    todo: StoredUserTodo,
    workspaces: readonly string[],
  ): UserTodoEntry & { hostAction?: HostLoginAction } {
    if (!workspaces.includes(todo.workspaceId))
      throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    const entry = this.entry(todo, workspaces);
    const hostAction = this.loginTodos.localAction(todo);
    return hostAction ? { ...entry, hostAction } : entry;
  }

  history(input: unknown, workspaces: readonly string[], sourceLinks?: "candidates") {
    const { workspaceId, kind, number, cursor, limit = 30 } = readUserTodoHistory(input);
    if (!workspaces.includes(workspaceId))
      throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    const context = createHash("sha256")
      .update(JSON.stringify([workspaceId, kind, number]))
      .digest("base64url");
    let before = Number.MAX_SAFE_INTEGER;
    if (cursor) {
      const [scope, bound, extra] = cursor.split(".");
      before = Number(bound);
      if (extra !== undefined || scope !== context || !Number.isSafeInteger(before) || before <= 0)
        throw new Error(REMOTE_ERROR_CODES.invalidInput);
    }
    const rows = this.store.history(workspaceId, kind, number, before, limit + 1);
    const page = rows.slice(0, limit);
    const result = this.#project(page, workspaces, sourceLinks);
    return {
      entries: result.entries,
      ...(rows.length > limit && {
        nextCursor: context + "." + page.at(-1)!.number,
      }),
    };
  }

  sourceDeleted(sessionId: string) {
    if (this.store.markSourceDeleted(sessionId)) this.host.changed();
  }

  tool(lead: Lead, raw: unknown): unknown {
    const input = readUserTodoTool(raw);
    const workspaceId = this.host.session(lead.sessionId)?.workspaceId;
    if (!workspaceId) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    const origin = { leadSessionId: lead.sessionId, leadCreatedAt: lead.createdAt };
    if (input.action === "list") {
      const snapshot = this.store.readLead((database) => ({
        current: this.#assertLead(database, lead),
        rows: activeUserTodosByLead(database, origin),
      }));
      if (!snapshot) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
      const workspaces = effectiveLeadScope(snapshot.current, workspaceId, []).workspaceIds;
      return { accepted: true, ...this.#project(snapshot.rows, workspaces) };
    }
    let notify = false;
    let changed = false;
    const todo = this.store.write((writes, database) => {
      const current = this.#assertLead(database, lead);
      if (input.action === "add") {
        const { action: _action, onBehalfOf, ...fields } = input;
        assertOptions(fields);
        const active = writes.activeByLead(origin);
        const duplicate = active.find(
          ({ kind, title, body }) =>
            kind === fields.kind && title === fields.title && body === fields.body,
        );
        if (duplicate) return duplicate;
        if (active.length >= MAX_OPEN_USER_TODOS)
          throw new Error(REMOTE_ERROR_CODES.userTodoLimitReached);
        const lane =
          onBehalfOf?.worker && current.lanes.find(({ name }) => name === onBehalfOf.worker);
        if (onBehalfOf?.worker && !lane) throw new Error(REMOTE_ERROR_CODES.workerNotAssigned);
        const source = {
          ...origin,
          ...(onBehalfOf && {
            onBehalfOf: {
              label: onBehalfOf.label,
              ...(lane && { sessionId: lane.sessionId }),
            },
          }),
        };
        changed = true;
        const urgency = fields.urgency ?? "normal";
        notify = urgency === "blocking";
        writes.prune(workspaceId, new Date());
        return writes.create({
          ...fields,
          workspaceId,
          origin: source,
          urgency,
          ...(notify && { blockingNoticeIssued: true }),
        });
      }
      const item = writes.getByLead(input.id, origin);
      if (!item) throw new Error(REMOTE_ERROR_CODES.userTodoChanged);
      if (item.revision !== input.revision) throw new Error(REMOTE_ERROR_CODES.userTodoChanged);
      changed = true;
      const now = new Date();
      if (input.action === "withdraw") {
        if (item.state !== "open") throw new Error(REMOTE_ERROR_CODES.userTodoAlreadyResolved);
        const next = writes.update(
          item,
          item.revision,
          {
            state: "withdrawn",
            closedBy: "lead",
            closedAt: now.toISOString(),
          },
          now.toISOString(),
        )!;
        writes.prune(item.workspaceId, now);
        return next;
      }
      const { action: _action, id: _id, revision: _revision, ...patch } = input;
      if (item.state !== "open" && Object.keys(patch).some((field) => field !== "leadNote"))
        throw new Error(REMOTE_ERROR_CODES.userTodoAlreadyResolved);
      if (
        item.origin.onBehalfOf &&
        ["body", "title", "options", "recommended"].some((field) => Object.hasOwn(patch, field))
      )
        throw new Error(REMOTE_ERROR_CODES.invalidInput);
      assertOptions({ ...item, ...patch });
      notify =
        patch.urgency === "blocking" && item.urgency !== "blocking" && !item.blockingNoticeIssued;
      // Compatibility: Older blocking todos have no notice marker.
      const noticeIssued = notify || item.urgency === "blocking";
      return writes.update(
        item,
        item.revision,
        {
          ...patch,
          ...(noticeIssued && { blockingNoticeIssued: true }),
        },
        now.toISOString(),
      )!;
    });
    if (changed) this.host.changed();
    if (notify && !("host" in todo.origin)) this.host.urgent?.({ ...todo, origin: todo.origin });
    return {
      accepted: true,
      todo: this.entry(todo, effectiveLeadScope(lead, workspaceId, []).workspaceIds),
    };
  }

  #assertLead(database: DatabaseSync, lead: Lead) {
    const current = leadAt(database, lead.sessionId);
    if (!current || current.createdAt !== lead.createdAt)
      throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    if (current.deviceId !== lead.deviceId || current.reason === "authorization-changed")
      throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    return current;
  }
}
