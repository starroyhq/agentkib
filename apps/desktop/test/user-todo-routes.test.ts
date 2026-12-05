// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REMOTE_ERROR_CODES,
  REMOTE_USER_TODO_CONTRACT,
  type UserTodoMutationResult,
} from "@agentkib/runtime-protocol";
import { decodeApiError } from "@agentkib/web-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { requestUserTodo } from "../../../packages/backend/src/orchestration/user-todo-request";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";
import { LocalConversationResponse } from "../electron/main/web/conversation-transport";
import {
  matchUserTodoRead,
  matchUserTodoWrite,
  readUserTodos,
} from "../electron/main/web/routes/user-todos";
import type { PostRouteContext } from "../electron/main/web/service-types";
import { WebAccessService } from "../electron/main/web/service";

describe("user todo conversation routes", () => {
  let root: string;
  let todos: UserTodoService;
  let web: WebAccessService;
  let received: Record<string, unknown>[];
  let busy: boolean;
  let loseReply: boolean;
  let catalogIncludesLead: boolean;
  let sourceWorkspace: string;
  let session: { id: string; workspace_id: string; agent: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentkib-todo-route-"));
    received = [];
    busy = false;
    loseReply = false;
    catalogIncludesLead = true;
    sourceWorkspace = "workspace";
    session = { id: "lead", workspace_id: "workspace", agent: "codex" };
    const workspace = { id: "workspace", path: root, name: "Workspace" };
    todos = new UserTodoService(root, {
      session: (id) => (id === session.id ? { workspaceId: session.workspace_id } : null),
      changed: () => {},
    });
    web = new WebAccessService({
      dataDir: root,
      staticDir: root,
      verifiedCodex: true,
      verifiedExperimental: true,
      supportsCatalogScope: true,
      workspaceRequest: async () => [workspace],
      sessionRequest: async ({ host: { request } }) => {
        switch (request.operation) {
          case "user-todo":
            return requestUserTodo(todos, request);
          case "catalog":
            return { workspaces: [workspace], sessions: catalogIncludesLead ? [session] : [] };
          case "catalog-scope":
            return {
              handled: true,
              session:
                request.sessionId === session.id
                  ? { ...session, workspace_id: sourceWorkspace }
                  : null,
            };
          case "live":
            return {
              runtimeBootId: "runtime",
              revision: 1,
              status: busy ? "running" : "idle",
              sendEnabled: !busy,
              queueEnabled: busy,
              executionMode: "codex-managed",
              workspaceId: "workspace",
            };
          case "capabilities":
            return {
              executionMode: "codex-managed",
              features: { "queue-add": { available: true } },
            };
          case "provider-validate-control":
            return { result: { available: true, requiresSend: true } };
          case "queue-add":
          case "send": {
            received.push(request);
            if (loseReply) throw new Error("fixture lost the reply after dispatch");
            const id = String(request.requestId);
            claimManagedCommand(root, id, session.id, "fixture", String(request.deviceId), {
              operation: request.operation,
            });
            const ack = { accepted: true, controlOutcome: "accepted", requestId: id };
            finishManagedCommand(root, id, ack);
            return ack;
          }
          default:
            throw new Error("Unexpected runtime operation " + request.operation);
        }
      },
    });
  });

  afterEach(async () => {
    await web.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const decision = () =>
    todos.store.write((writes) =>
      writes.create({
        workspaceId: "workspace",
        origin: { leadSessionId: session.id, leadCreatedAt: "2026-12-04T00:00:00Z" },
        kind: "decision",
        title: "Deployment",
        body: "Pick an option.",
        urgency: "normal",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ],
      }),
    );

  it("returns only blocking todo ids for the notification's Lead and authorized workspace", () => {
    const workspaceId = session.workspace_id;
    const otherWorkspace = "previous-workspace";
    const create = (
      workspace = workspaceId,
      leadSessionId = session.id,
      urgency: "normal" | "blocking" = "blocking",
    ) =>
      todos.store.write((writes) =>
        writes.create({
          workspaceId: workspace,
          origin: { leadSessionId, leadCreatedAt: "2026-12-04T00:00:00Z" },
          kind: "action",
          title: "Check the build",
          body: "Private fixture body.",
          urgency,
        }),
      );
    const deletedSource = create();
    todos.sourceDeleted(session.id);
    expect(todos.store.get(deletedSource)).toMatchObject({
      state: "open",
      origin: { deleted: true },
    });
    const blocking = create();
    const normal = create(workspaceId, session.id, "normal");
    const anotherLead = create(workspaceId, "another-lead");
    const previousWorkspace = create(otherWorkspace);
    const notificationOpen = (workspaceId: string, workspaces: string[], ids: string[]) =>
      requestUserTodo(todos, {
        operation: "user-todo",
        todoAction: "notification-open",
        workspaces,
        input: { workspaceId, leadSessionId: session.id, ids },
      });

    expect(
      notificationOpen(
        workspaceId,
        [workspaceId, otherWorkspace],
        [blocking, normal, anotherLead, deletedSource, previousWorkspace].map(({ id }) => id),
      ),
    ).toEqual([blocking.id]);
    expect(notificationOpen(workspaceId, [otherWorkspace], [blocking.id])).toEqual([]);
    expect(notificationOpen(otherWorkspace, [otherWorkspace], [previousWorkspace.id])).toEqual([]);
  });

  it.each(["send", "queue-add"])(
    "uses the ordinary %s route and archives a durable choice",
    async (operation) => {
      busy = operation === "queue-add";
      const todo = decision();
      const input = {
        action: "choose",
        id: todo.id,
        revision: 1,
        requestId: randomUUID(),
        optionId: "a",
      };
      const before = await web.localRequest("catalog?taskSummary=1");
      expect(before).toMatchObject({
        status: 200,
        body: { taskSummary: { userTodos: { count: 1 } } },
      });
      const response = await web.localRequest("/user-todo", input);
      expect(response, JSON.stringify(response.body)).toMatchObject({
        status: 200,
        body: {
          accepted: true,
          todo: {
            id: todo.id,
            state: "done",
            delivery: { state: "accepted", ...(busy && { queued: true }) },
            source: { state: "released" },
          },
        },
      });
      expect(received).toEqual([
        expect.objectContaining({
          sessionId: session.id,
          operation,
          deviceId: "desktop-local",
          runtimeBootId: "runtime",
          text: "待办 #1：Alpha",
        }),
      ]);
      expect(response.body).not.toHaveProperty("dispatch");
      expect(response.body).not.toHaveProperty("error");
      expect(response.body).not.toHaveProperty("reason");
      expect(await web.localRequest("/user-todo", input)).toEqual(response);
      const resolved = (response.body as UserTodoMutationResult).todo!;
      const code = REMOTE_ERROR_CODES.userTodoAlreadyResolved;
      for (const conflict of [
        { ...input, requestId: randomUUID() },
        {
          action: "defer",
          id: todo.id,
          revision: resolved.revision,
          requestId: randomUUID(),
          on: true,
        },
      ]) {
        const rejected = await web.localRequest("/user-todo", conflict);
        expect(rejected.status).toBe(409);
        expect(rejected.body).toEqual({
          accepted: false,
          error: code,
          reason: code,
          todo: resolved,
        });
        expect(decodeApiError(rejected.status, rejected.body)).toMatchObject({
          code,
          reason: code,
        });
      }
      expect(received).toHaveLength(1);
      expect(await web.localRequest("/user-todo?workspaceId=workspace")).toMatchObject({
        status: 200,
        body: { entries: [{ id: todo.id, state: "done" }] },
      });
      expect(await web.localRequest("/user-todo?workspaceId=unregistered")).toMatchObject({
        status: 403,
      });
    },
  );

  it.each(["send", "queue-add"] as const)(
    "keeps a choice pending reconciliation after the admitted %s loses its reply",
    async (operation) => {
      busy = operation === "queue-add";
      loseReply = true;
      const todo = decision();
      const input = {
        action: "choose",
        id: todo.id,
        revision: todo.revision,
        requestId: randomUUID(),
        optionId: "a",
      };
      const first = await web.localRequest("/user-todo", input);
      expect(first).toMatchObject({
        status: 200,
        body: {
          accepted: true,
          todo: { id: todo.id, state: "chosen", delivery: { state: "unknown" } },
        },
      });
      expect(await web.localRequest("/user-todo", input)).toEqual(first);
      const chosen = (first.body as UserTodoMutationResult).todo!;
      expect(
        await web.localRequest("/user-todo", {
          ...input,
          revision: chosen.revision,
          requestId: randomUUID(),
          optionId: "b",
        }),
      ).toMatchObject({
        status: 409,
        body: {
          accepted: false,
          error: REMOTE_ERROR_CODES.userTodoAlreadyResolved,
          reason: REMOTE_ERROR_CODES.userTodoAlreadyResolved,
          todo: chosen,
        },
      });
      expect(received).toEqual([expect.objectContaining({ operation, sessionId: session.id })]);
      expect(todos.store.get(todo)).toMatchObject({
        state: "chosen",
        delivery: { state: "unknown" },
        reply: { operation, requestId: received[0]?.requestId },
      });
    },
  );

  it.each(["workspace", "outside-grant"])(
    "uses the same source link authorization off the catalog page (%s)",
    async (scope) => {
      catalogIncludesLead = false;
      sourceWorkspace = scope;
      const todo = decision();
      todos.store.write((writes) => writes.update(todo, todo.revision, { title: "Updated title" }));
      const input = {
        action: "choose",
        id: todo.id,
        revision: todo.revision,
        requestId: randomUUID(),
        optionId: "a",
      };
      const rejected = await web.localRequest("/user-todo", input);
      const code = REMOTE_ERROR_CODES.userTodoChanged;
      const summary = await web.localRequest("catalog?taskSummary=1");
      expect(summary.status).toBe(200);
      const body = summary.body as { taskSummary: { userTodos: { entries: unknown[] } } };
      const current = body.taskSummary.userTodos.entries[0];
      expect(current).toMatchObject({
        id: todo.id,
        title: "Updated title",
        revision: todo.revision + 1,
      });
      const expected =
        scope === "workspace"
          ? { state: "released", sessionId: session.id }
          : { state: "released" };
      expect(current).toHaveProperty("source", expected);
      expect(rejected.status).toBe(409);
      expect(rejected.body).toEqual({ accepted: false, error: code, reason: code, todo: current });
      expect(decodeApiError(rejected.status, rejected.body)).toMatchObject({ code, reason: code });
      expect(received).toEqual([]);
      todos.store.write((writes) => writes.update(todo, todo.revision + 1, { state: "done" }));
      const history = await web.localRequest("/user-todo?workspaceId=workspace");
      expect(history).toMatchObject({ status: 200, body: { entries: [{ id: todo.id }] } });
      expect((history.body as { entries: unknown[] }).entries[0]).toHaveProperty(
        "source",
        expected,
      );
    },
  );

  it("keeps task summaries, archives, and mutations private on LAN", async () => {
    const todo = decision();
    const lan = new WebAccessService({ ...web.options, mode: "lan" });
    try {
      const path = REMOTE_USER_TODO_CONTRACT.path;
      const url = new URL(`https://example.invalid${path}?workspaceId=workspace`);
      const route: PostRouteContext = {
        url,
        path,
        hash: "desktop-local",
        res: new LocalConversationResponse(),
        req: { headers: {}, async *[Symbol.asyncIterator]() {} },
        control: { request: false, dispatched: false, priorUncertain: false },
        trustedLocal: false,
        lan: true,
        legacyCodex: false,
        legacyOperation: undefined,
        body: {
          action: "choose",
          id: todo.id,
          revision: todo.revision,
          requestId: randomUUID(),
          optionId: "a",
        },
      };
      expect(await readUserTodos(lan, ["workspace"], route.hash)).toBeUndefined();
      expect(matchUserTodoRead(lan, route)).toBeUndefined();
      expect(matchUserTodoWrite(lan, route)).toBeUndefined();
      expect(todos.store.get(todo)?.state).toBe("open");
      expect(received).toEqual([]);
    } finally {
      await lan.dispose();
    }
  });
});
