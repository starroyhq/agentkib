import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { StoredUserTodo, UserTodoLoginOrigin, UserTodoStore } from "./user-todo-store";

export type HostLoginSource = UserTodoLoginOrigin["host"];
export type HostLoginAction = "login" | "resume";
export type HostLoginTodoHold = {
  source: HostLoginSource;
  action: HostLoginAction;
  sessions: readonly { sessionId: string; workspaceId: string }[];
  noticeIssued: boolean;
};

type Target = {
  source: HostLoginSource;
  action: HostLoginAction;
  workspaceId: string;
  count: number;
  sessionId: string;
  noticeIssued: boolean;
};
export type HostLoginTodoNotice = {
  source: HostLoginSource;
  workspaceId: string;
  todoId: string;
  sessionId: string;
};

const names: Record<HostLoginSource["agent"], string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
};
const generationKey = ({ agent, scope, hold }: HostLoginSource) =>
  JSON.stringify([agent, scope, hold]);
const todoKey = (source: HostLoginSource, workspaceId: string) =>
  JSON.stringify([generationKey(source), workspaceId]);

function targetsFor(holds: readonly HostLoginTodoHold[]): Map<string, Target> {
  const targets = new Map<string, Target>();
  for (const hold of holds) {
    const byWorkspace = new Map<string, Set<string>>();
    for (const { workspaceId, sessionId } of hold.sessions) {
      const sessions = byWorkspace.get(workspaceId) ?? new Set();
      sessions.add(sessionId);
      byWorkspace.set(workspaceId, sessions);
    }
    for (const [workspaceId, sessions] of [...byWorkspace].sort(([a], [b]) => a.localeCompare(b))) {
      const { agent, scope, hold: generation } = hold.source;
      const source: HostLoginSource = { kind: "login", agent, scope, hold: generation };
      const { action, noticeIssued } = hold;
      targets.set(todoKey(source, workspaceId), {
        source,
        action,
        noticeIssued,
        workspaceId,
        count: sessions.size,
        sessionId: sessions.values().next().value!,
      });
    }
  }
  return targets;
}

/** The provider hold owns the decision. This service only reconciles its workspace-scoped todos. */
export class HostLoginTodos {
  #targets = new Map<string, Target>();

  constructor(
    private readonly store: UserTodoStore,
    private readonly changed: () => void,
  ) {}

  #target(todo: StoredUserTodo) {
    return "host" in todo.origin
      ? this.#targets.get(todoKey(todo.origin.host, todo.workspaceId))
      : undefined;
  }

  isActive(todo: StoredUserTodo): boolean {
    return this.#target(todo) !== undefined;
  }

  /** Run after committing the holds, including once on restart. A missing row is repaired here. */
  reconcile(holds: readonly HostLoginTodoHold[], now = new Date()): HostLoginTodoNotice[] {
    const targets = targetsFor(holds);
    const at = now.toISOString();
    const active = new Set(holds.map(({ source }) => generationKey(source)));
    const notices = new Map<string, HostLoginTodoNotice>();
    let changed = false;
    this.store.write((writes) => {
      const existing = new Map<string, StoredUserTodo>();
      const retained = new Map<string, string[]>();
      for (const todo of writes.loginTodos()) {
        if (!("host" in todo.origin)) continue;
        const { workspaceId, origin } = todo;
        const key = todoKey(origin.host, workspaceId);
        existing.set(key, todo);
        const ids = retained.get(workspaceId) ?? [];
        if (active.has(generationKey(origin.host))) ids.push(todo.id);
        retained.set(workspaceId, ids);
        if (!targets.has(key) && todo.state === "open") {
          writes.update(todo, todo.revision, { state: "done", closedAt: at, deferred: false }, at);
          changed = true;
        }
      }
      for (const [
        key,
        { source, workspaceId, action, sessionId, count, noticeIssued },
      ] of targets) {
        const previous = existing.get(key);
        // A user who closed the item can reopen it while this hold still exists.
        if (previous?.state === "done" && previous.closedBy === "user") continue;
        const title =
          action === "login" ? `${names[source.agent]} 未登录` : `${names[source.agent]} 等待恢复`;
        const body = `${count} 个会话已暂停`;
        let todo = previous;
        if (!todo) {
          todo = writes.create(
            {
              workspaceId,
              origin: { host: source },
              kind: "action",
              urgency: "blocking",
              title,
              body,
            },
            at,
          );
          changed = true;
        } else if (todo.state !== "open" || todo.title !== title || todo.body !== body) {
          todo = writes.update(
            todo,
            todo.revision,
            { title, body, state: "open", closedAt: undefined },
            at,
          )!;
          changed = true;
        }
        const generation = generationKey(source);
        if (action === "login" && !noticeIssued && !todo.deferred && !notices.has(generation))
          notices.set(generation, { source, workspaceId, todoId: todo.id, sessionId });
      }
      for (const [workspaceId, ids] of retained) writes.prune(workspaceId, now, ids);
    });
    this.#targets = targets;
    if (changed) this.changed();
    // The coordinator reserves the once-per-hold marker before delivering a candidate.
    return [...notices.values()];
  }

  localAction(todo: StoredUserTodo): HostLoginAction | undefined {
    return todo.state === "open" ? this.#target(todo)?.action : undefined;
  }

  /** Called only by a desktop-owned handler. Paths and membership come from the hold. */
  authorize(todoId: string, revision: number, workspaces: readonly string[]) {
    const todo = this.store.find(todoId, workspaces);
    if (!todo) throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
    if (todo.revision !== revision) throw new Error(REMOTE_ERROR_CODES.userTodoChanged);
    const target = todo.state === "open" && this.#target(todo);
    if (!target) throw new Error(REMOTE_ERROR_CODES.userTodoAlreadyResolved);
    return { action: target.action, source: target.source };
  }
}
