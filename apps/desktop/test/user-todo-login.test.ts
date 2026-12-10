// @vitest-environment node
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { mutateUserTodo } from "../../../packages/backend/src/orchestration/user-todo-actions";
import type { HostLoginTodoHold } from "../../../packages/backend/src/orchestration/user-todo-login";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";

const now = new Date("2026-12-06T10:00:00.000Z");
const workspace = "first";
const other = "second";
const newHold = (): HostLoginTodoHold => ({
  source: { kind: "login", agent: "claude-code", scope: "a".repeat(64), hold: randomUUID() },
  action: "login",
  noticeIssued: false,
  sessions: [
    { sessionId: "worker-a", workspaceId: workspace },
    { sessionId: "worker-a", workspaceId: workspace },
    { sessionId: "worker-b", workspaceId: other },
    { sessionId: "worker-c", workspaceId: other },
  ],
});
const host = { session: () => null, changed: vi.fn() };

describe("managed login todos", () => {
  let root: string;
  let service: UserTodoService;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "agentkib-login-todos-"));
    service = new UserTodoService(root, host);
    host.changed.mockClear();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("repairs missing rows, splits workspace counts, and returns one notice per generation", () => {
    const hold = newHold();
    const [notice] = service.loginTodos.reconcile([hold], now);
    expect(notice).toMatchObject({ workspaceId: workspace, sessionId: "worker-a" });
    expect(service.summary([workspace])).toMatchObject({
      count: 1,
      entries: [
        {
          id: notice!.todoId,
          kind: "action",
          urgency: "blocking",
          title: "Claude Code 未登录",
          body: "1 个会话已暂停",
          source: { state: "active" },
        },
      ],
    });
    const [first] = service.store.active([workspace]);
    expect(first?.origin).toEqual({ host: hold.source });
    expect(service.summary([other])).toMatchObject({
      count: 1,
      entries: [{ body: "2 个会话已暂停" }],
    });
    expect(service.summary(["outside"])).toEqual({ count: 0, entries: [] });
    expect(service.summary([workspace], "candidates").entries[0]?.source).toEqual({
      state: "active",
    });
    expect(service.desktopEntry(first!, [workspace])).toMatchObject({ hostAction: "login" });
    expect(JSON.stringify(service.summary([workspace]))).not.toContain(hold.source.scope);
    expect(service.summary([workspace]).entries[0]).not.toHaveProperty("hostAction");

    const restarted = new UserTodoService(root, host);
    expect(restarted.loginTodos.reconcile([{ ...hold, noticeIssued: true }], now)).toEqual([]);
    expect(restarted.store.active([workspace, other])).toHaveLength(2);
    expect(restarted.store.active([workspace])[0]?.id).toBe(first!.id);
    expect(host.changed).toHaveBeenCalledOnce();
    expect(
      restarted.store.write((w) =>
        w.activeByLead({
          leadSessionId: "worker-a",
          leadCreatedAt: now.toISOString(),
        }),
      ),
    ).toEqual([]);
    expect(restarted.store.markSourceDeleted("worker-a")).toBe(false);
  });

  it("reuses the row for explicit resume and settles it when the hold ends", () => {
    const hold = newHold();
    service.loginTodos.reconcile([hold], now);
    const [first] = service.store.active([workspace]);
    const { id, revision } = first!;
    expect(() => service.loginTodos.authorize(id, revision, [other])).toThrow(
      codes.workspaceNotAuthorized,
    );
    expect(service.loginTodos.authorize(id, revision, [workspace])).toEqual({
      action: "login",
      source: hold.source,
    });
    expect(service.loginTodos.reconcile([{ ...hold, action: "resume" }], now)).toEqual([]);
    expect(() => service.loginTodos.authorize(id, revision, [workspace])).toThrow(
      codes.userTodoChanged,
    );
    const updated = service.store.get(first!)!;
    expect(updated).toMatchObject({ id, revision: revision + 1, title: "Claude Code 等待恢复" });
    expect(service.desktopEntry(updated, [workspace])).toMatchObject({ hostAction: "resume" });

    const restarted = new UserTodoService(root, host);
    restarted.loginTodos.reconcile([], now);
    const closed = restarted.store.get(first!)!;
    expect(closed).toMatchObject({ state: "done", closedAt: now.toISOString() });
    expect(closed).not.toHaveProperty("closedBy");
    expect(restarted.summary([workspace]).count).toBe(0);
    expect(
      mutateUserTodo(
        restarted,
        {
          action: "reopen",
          id,
          revision: closed.revision,
          requestId: randomUUID(),
        },
        [workspace],
        "device",
      ),
    ).toMatchObject({ accepted: false, reason: codes.userTodoAlreadyResolved });
  });

  it("preserves dismissal through restart and records actions without a real lead", () => {
    const hold = newHold();
    service.loginTodos.reconcile([hold], now);
    const [first] = service.store.active([workspace]);
    const close = {
      action: "close",
      id: first!.id,
      revision: first!.revision,
      requestId: randomUUID(),
    };
    expect(mutateUserTodo(service, close, [workspace], "device")).toMatchObject({
      accepted: true,
      todo: { id: first!.id, state: "done", closedBy: "user" },
    });
    const restarted = new UserTodoService(root, host);
    const late = new Date("2027-04-06T10:00:00.000Z");
    restarted.store.write((writes) => writes.prune(workspace, late));
    restarted.loginTodos.reconcile([{ ...hold, noticeIssued: true }], late);
    expect(restarted.store.active([workspace])).toEqual([]);
    expect(mutateUserTodo(restarted, close, [workspace], "device")).toMatchObject({
      accepted: true,
    });
    const db = openManagedLedger(root)!;
    try {
      expect(db.prepare("SELECT session_id FROM managed_commands").all()).toEqual([
        { session_id: "host:login:claude-code" },
      ]);
    } finally {
      db.close();
    }
    const next = { ...hold, source: { ...hold.source, hold: randomUUID() } };
    restarted.loginTodos.reconcile([next], now);
    expect(restarted.store.active([workspace])).toHaveLength(1);
    expect(restarted.store.active([workspace])[0]?.id).not.toBe(first!.id);
  });
});
