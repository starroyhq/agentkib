// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { requestUserTodo } from "../../../packages/backend/src/orchestration/user-todo-request";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";
import { WebAccessService } from "../electron/main/web/service";

describe("user todo conversation routes", () => {
  let root: string;
  let todos: UserTodoService;
  let web: WebAccessService;
  let received: Record<string, unknown>[];
  let busy: boolean;
  let session: { id: string; workspace_id: string; agent: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentkib-todo-route-"));
    received = [];
    busy = false;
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
      workspaceRequest: async () => [workspace],
      sessionRequest: async ({ host: { request } }) => {
        switch (request.operation) {
          case "user-todo":
            return requestUserTodo(todos, request);
          case "catalog":
            return { workspaces: [workspace], sessions: [session] };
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

  it.each(["send", "queue-add"])(
    "uses the ordinary %s route and archives a durable choice",
    async (operation) => {
      busy = operation === "queue-add";
      const todo = todos.store.write((writes) =>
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
      expect(await web.localRequest("/user-todo", input)).toEqual(response);
      expect(received).toHaveLength(1);
      expect(
        await web.localRequest("/user-todo", { ...input, requestId: randomUUID() }),
      ).toMatchObject({
        status: 409,
        body: { accepted: false, reason: "todo-already-resolved" },
      });
      expect(await web.localRequest("/user-todo?workspaceId=workspace")).toMatchObject({
        status: 200,
        body: { entries: [{ id: todo.id, state: "done" }] },
      });
      expect(await web.localRequest("/user-todo?workspaceId=unregistered")).toMatchObject({
        status: 403,
      });
    },
  );
});
