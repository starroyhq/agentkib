// @vitest-environment node
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitsTerminalReport } from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import {
  claimManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  bindUserTodoReply,
  mutateUserTodo,
  reconcileUserTodoReplies,
  settleUserTodoReply,
} from "../../../packages/backend/src/orchestration/user-todo-actions";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";

const workspaceId = "work";
const device = "device";
const leadSessionId = "lead";
const workspaces = [workspaceId];

describe("user todo choices", () => {
  let root: string;
  let service: UserTodoService;
  const make = (kind: "action" | "decision" | "authorize" = "decision", createdAt?: string) =>
    service.store.write((writes) =>
      writes.create(
        {
          workspaceId,
          kind,
          origin: { leadSessionId, leadCreatedAt: "2026-12-04T01:00:00Z" },
          title: "Check",
          body: "Pick a build.",
          urgency: "normal",
          ...(kind !== "action" && {
            options: [
              { id: "a", label: "Alpha" },
              { id: "b", label: "Beta" },
            ],
          }),
        },
        createdAt,
      ),
    );
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "agentkib-todo-choose-"));
    service = new UserTodoService(root, {
      session: (id) => (id === leadSessionId ? { workspaceId } : null),
      changed: () => {},
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(["send", "queue-add"] as const)(
    "records a choice once, only closes on matching durable %s, and preserves its receipt on replay",
    (operation) => {
      const todo = make();
      const input = {
        action: "choose",
        id: todo.id,
        revision: 1,
        requestId: randomUUID(),
        optionId: "a",
      };
      expect(() => mutateUserTodo(service, input, ["other"], device)).toThrow(
        codes.workspaceNotAuthorized,
      );
      const result = mutateUserTodo(service, input, workspaces, device);
      const dispatch = result.dispatch!;
      expect(dispatch).toMatchObject({
        text: "待办 #1：Alpha",
        sessionId: leadSessionId,
        workspaceId,
      });
      expect(dispatch.requestId).not.toBe(input.requestId);
      expect(mutateUserTodo(service, input, workspaces, device).dispatch).toBeUndefined();
      const rejected = mutateUserTodo(
        service,
        { ...input, requestId: randomUUID() },
        workspaces,
        "other",
      );
      expect(rejected).toEqual({
        accepted: false,
        reason: codes.userTodoAlreadyResolved,
        todo: service.entry(service.store.get(todo)!, workspaces),
      });
      expect(
        bindUserTodoReply(service, workspaceId, todo.id, device, dispatch.requestId, operation),
      ).toBe(true);
      expect(
        bindUserTodoReply(service, workspaceId, todo.id, device, dispatch.requestId, operation),
      ).toBe(false);
      settleUserTodoReply(service, service.store.get(todo)!);
      expect(service.store.get(todo)).toMatchObject({
        state: "chosen",
        delivery: { state: "unknown" },
      });

      claimManagedCommand(root, dispatch.requestId, leadSessionId, "fixture", device, {
        operation,
      });
      finishManagedCommand(root, dispatch.requestId, {
        accepted: true,
        controlOutcome: "accepted",
      });
      const restarted = new UserTodoService(root, service.host);
      reconcileUserTodoReplies(restarted);
      expect(mutateUserTodo(restarted, input, workspaces, device)).toMatchObject({
        accepted: true,
        todo: {
          state: "done",
          delivery: { state: "accepted", ...(operation === "queue-add" && { queued: true }) },
        },
      });
    },
  );

  it.each([false, true])(
    "archives an existing choice after reading its accepted send receipt without an outcome (restart: %s)",
    (restart) => {
      const todo = make("authorize");
      const choice = {
        action: "choose",
        id: todo.id,
        revision: todo.revision,
        requestId: randomUUID(),
        optionId: "a",
      };
      const { requestId } = mutateUserTodo(service, choice, workspaces, device).dispatch!;
      expect(bindUserTodoReply(service, workspaceId, todo.id, device, requestId, "send")).toBe(
        true,
      );
      expect(settleUserTodoReply(service, service.store.get(todo)!)).toMatchObject({
        state: "chosen",
        delivery: { state: "unknown" },
      });

      const runtimeBootId = "fixture-runtime";
      claimManagedCommand(root, requestId, leadSessionId, "fixture", device, {
        operation: "send",
        runtimeBootId,
      });
      finishManagedCommand(root, requestId, {
        accepted: true,
        completed: false,
        requestId,
        sessionId: leadSessionId,
        runtimeBootId,
      });

      const reader = restart ? new UserTodoService(root, service.host) : service;
      expect(reader.summary(workspaces)).toEqual({ count: 0, entries: [] });
      expect(reader.history({ workspaceId }, workspaces).entries).toMatchObject([
        {
          id: todo.id,
          kind: "authorize",
          state: "done",
          choice: { optionId: "a" },
          delivery: { state: "accepted" },
          closedBy: "user",
        },
      ]);
      const repeated = mutateUserTodo(reader, choice, workspaces, device);
      expect(repeated).toMatchObject({ accepted: true, todo: { state: "done" } });
      expect(repeated.dispatch).toBeUndefined();
    },
  );

  it("reopens a choice interrupted before dispatch admission, but preserves an admitted choice without a receipt", () => {
    const choose = (todo: ReturnType<typeof make>) => ({
      action: "choose",
      id: todo.id,
      revision: 1,
      requestId: randomUUID(),
      optionId: "a",
    });
    const unbound = make();
    const bound = make();
    const first = mutateUserTodo(service, choose(unbound), workspaces, device).dispatch!;
    const second = mutateUserTodo(service, choose(bound), workspaces, device).dispatch!;
    expect(
      bindUserTodoReply(service, workspaceId, bound.id, device, second.requestId, "send"),
    ).toBe(true);
    reconcileUserTodoReplies(service);
    expect(service.store.get(unbound)).toMatchObject({
      state: "chosen",
      delivery: { state: "pending" },
    });
    const restarted = new UserTodoService(root, service.host);
    reconcileUserTodoReplies(restarted);
    expect(service.store.get(unbound)).toMatchObject({
      state: "open",
      delivery: { state: "not-dispatched", reason: codes.requestInterrupted },
    });
    expect(
      bindUserTodoReply(service, workspaceId, unbound.id, device, first.requestId, "send"),
    ).toBe(false);
    expect(service.store.get(bound)).toMatchObject({
      state: "chosen",
      delivery: { state: "unknown" },
    });
  });

  it("reconciles old choices in the same boot and fences off the original unbound request", () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      const choose = (id: string) =>
        mutateUserTodo(
          service,
          {
            action: "choose",
            id,
            revision: 1,
            requestId: randomUUID(),
            optionId: "a",
          },
          workspaces,
          device,
        ).dispatch!;
      const unbound = make();
      const bound = make();
      const first = choose(unbound.id);
      const second = choose(bound.id);
      expect(
        bindUserTodoReply(service, workspaceId, bound.id, device, second.requestId, "send"),
      ).toBe(true);
      expect(service.summary(workspaces).count).toBe(0);
      reconcileUserTodoReplies(service, now + 119_999);
      expect(service.store.get(unbound)?.state).toBe("chosen");
      expect(service.store.get(bound)?.state).toBe("chosen");
      claimManagedCommand(root, second.requestId, leadSessionId, "fixture", device, {
        operation: "send",
      });
      finishManagedCommand(root, second.requestId, { accepted: true, controlOutcome: "accepted" });
      vi.setSystemTime(now + 120_000);
      expect(service.summary(workspaces)).toMatchObject({
        count: 1,
        entries: [
          {
            id: unbound.id,
            state: "open",
            delivery: { state: "not-dispatched", reason: codes.requestInterrupted },
          },
        ],
      });
      expect(
        bindUserTodoReply(service, workspaceId, unbound.id, device, first.requestId, "send"),
      ).toBe(false);
      expect(service.store.get(bound)).toMatchObject({
        state: "done",
        delivery: { state: "accepted" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the longest allowed supplementary-plane reply through the terminal send budget", () => {
    const todo = make();
    const number = Number.MAX_SAFE_INTEGER;
    service.store.write((_writes, database) =>
      database
        .prepare(
          "UPDATE user_todos SET number=?, record=json_set(record, '$.number', ?) WHERE id=?",
        )
        .run(number, number, todo.id),
    );
    const choose = (text: string) =>
      mutateUserTodo(
        service,
        {
          action: "choose",
          id: todo.id,
          revision: todo.revision,
          requestId: randomUUID(),
          text,
        },
        workspaces,
        device,
      );
    const { replyLengthCases } = JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/runtime-protocol/test/fixtures/user-todos.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { replyLengthCases: Array<{ scalar: string; count: number; accepted: boolean }> };
    for (const { scalar, count, accepted } of replyLengthCases.toReversed()) {
      const text = scalar.repeat(count);
      if (!accepted) {
        expect(() => choose(text)).toThrow(codes.invalidInput);
        continue;
      }
      const { dispatch } = choose(text);
      expect(dispatch?.text).toBe(`待办 #${number}：${text}`);
      expect(fitsTerminalReport(dispatch!.text)).toBe(true);
    }
  });

  it("retains a deferred revision, rejects ambiguous or oversize text, and records a choice without sending after deletion", () => {
    const todo = make();
    const key = { id: todo.id, revision: 1 };
    expect(
      mutateUserTodo(
        service,
        { ...key, action: "defer", requestId: randomUUID(), on: true },
        workspaces,
        device,
      ),
    ).toMatchObject({ todo: { revision: 1, deferred: true } });
    expect(service.summary(workspaces)).toMatchObject({ count: 0, entries: [{ deferred: true }] });
    const choice = { ...key, action: "choose", requestId: randomUUID() };
    expect(() =>
      mutateUserTodo(service, { ...choice, optionId: "a", text: "custom" }, workspaces, device),
    ).toThrow("invalid_input");
    expect(() =>
      mutateUserTodo(service, { ...choice, text: "x".repeat(4001) }, workspaces, device),
    ).toThrow("invalid_input");
    service.sourceDeleted(leadSessionId);
    const result = mutateUserTodo(
      service,
      { ...choice, text: "x".repeat(4000) },
      workspaces,
      device,
    );
    expect(result).toMatchObject({
      todo: {
        state: "done",
        deferred: false,
        source: { state: "deleted" },
        delivery: { state: "skipped" },
      },
    });
    expect(result.dispatch).toBeUndefined();
  });

  it("reopens only a definitively refused choice, retaining the reason and using a different reply ID for the next choice", () => {
    const todo = make();
    const choose = {
      action: "choose",
      id: todo.id,
      revision: 1,
      requestId: randomUUID(),
      text: "Use this build",
    };
    const first = mutateUserTodo(service, choose, workspaces, device);
    expect(first.dispatch?.text).toBe("待办 #1：Use this build");
    const reopened = settleUserTodoReply(service, service.store.get(todo)!, "operation_busy");
    expect(reopened).toMatchObject({
      state: "open",
      delivery: { state: "not-dispatched", reason: "operation_busy" },
    });
    expect(mutateUserTodo(service, choose, workspaces, device)).toMatchObject({
      todo: { state: "open" },
    });
    const retry = mutateUserTodo(
      service,
      { ...choose, requestId: randomUUID(), revision: reopened.revision },
      workspaces,
      device,
    );
    expect(retry.dispatch?.requestId).not.toBe(first.dispatch?.requestId);
  });

  it("keeps a newly closed older action at the 200-item archive limit", () => {
    const now = Date.now();
    const old = make("action", new Date(now - 2 * 86_400_000).toISOString());
    const yesterday = new Date(now - 86_400_000).toISOString();
    const seeded = service.store.write((writes) =>
      Array.from({ length: 200 }, () => {
        const item = writes.create(
          {
            workspaceId,
            kind: "action",
            origin: old.origin,
            title: "Another action",
            body: "An already closed action.",
            urgency: "normal",
          },
          yesterday,
        );
        return writes.update(
          item,
          item.revision,
          { state: "done", closedAt: yesterday },
          yesterday,
        )!;
      }),
    );
    const archive = () =>
      service.store.history(workspaceId, undefined, undefined, Number.MAX_SAFE_INTEGER, 201);
    expect(archive()).toHaveLength(200);
    const closed = mutateUserTodo(
      service,
      { action: "close", id: old.id, revision: old.revision, requestId: randomUUID() },
      workspaces,
      device,
    );
    expect(closed).toMatchObject({
      accepted: true,
      todo: { id: old.id, number: 1, state: "done" },
    });
    expect(archive()).toHaveLength(200);
    expect(service.store.get(seeded[0]!)).toBeUndefined();
    expect(service.store.get(seeded.at(-1)!)).toBeDefined();
    expect(
      mutateUserTodo(
        service,
        {
          action: "reopen",
          id: old.id,
          revision: closed.todo!.revision,
          requestId: randomUUID(),
        },
        workspaces,
        device,
      ),
    ).toMatchObject({ accepted: true, todo: { id: old.id, state: "open" } });
  });

  it("binds archive cursors to their scope and never reuses numbers after expiry", () => {
    function close() {
      const todo = make("action");
      mutateUserTodo(
        service,
        { action: "close", id: todo.id, revision: 1, requestId: randomUUID() },
        workspaces,
        device,
      );
      return todo;
    }
    const first = close();
    const second = close();
    const { entries, nextCursor } = service.history({ workspaceId, limit: 1 }, workspaces);
    expect(entries[0]?.id).toBe(second.id);
    expect(service.history({ workspaceId, cursor: nextCursor }, workspaces).entries[0]?.id).toBe(
      first.id,
    );
    expect(() =>
      service.history({ workspaceId, kind: "action", cursor: nextCursor }, workspaces),
    ).toThrow("invalid_input");
    expect(() => service.history({ workspaceId }, [])).toThrow(codes.workspaceNotAuthorized);
    service.store.write((writes) => writes.prune(workspaceId, new Date("2100-01-01")));
    expect(service.history({ workspaceId }, workspaces).entries).toEqual([]);
    expect(service.store.find(second.id, workspaces)).toBeUndefined();
    expect(make().number).toBe(3);
  });
});
