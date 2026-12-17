// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_SEND_QUEUE_CAPABILITY,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_USER_TODO_CONTRACT,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
  type UserTodoMutationResult,
} from "@agentkib/runtime-protocol";
import { decodeApiError } from "@agentkib/web-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { requestUserTodo } from "../../../packages/backend/src/orchestration/user-todo-request";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { LocalConversationResponse } from "../electron/main/web/conversation-transport";
import {
  matchUserTodoRead,
  matchUserTodoWrite,
  readUserTodos,
} from "../electron/main/web/routes/user-todos";
import { HostScopeReplica } from "../electron/main/web/scope-replica";
import type { PostRouteContext } from "../electron/main/web/service-types";
import { WebAccessService } from "../electron/main/web/service";

describe("user todo conversation routes", () => {
  let root: string;
  let todos: UserTodoService;
  let web: WebAccessService;
  let received: Record<string, unknown>[];
  let busy: boolean;
  let executionMode: "codex-managed" | "devin-print";
  let runtimeCapabilities: string[];
  let loseReply: boolean;
  let catalogIncludesLead: boolean;
  let sourceWorkspace: string;
  let session: { id: string; workspace_id: string; agent: string };
  let scoped: boolean;
  let bindingConflict: boolean;
  let attribution: number;
  let waitForWorker: (() => Promise<void>) | undefined;
  let scopeReplica: HostScopeReplica;
  let hasScopeReplica: boolean;
  let sourceReads: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentkib-todo-route-"));
    received = [];
    busy = false;
    executionMode = "codex-managed";
    runtimeCapabilities = [SESSION_SCOPE_PROOF_CAPABILITY, SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY];
    loseReply = false;
    catalogIncludesLead = true;
    sourceWorkspace = "workspace";
    scoped = bindingConflict = false;
    attribution = 1;
    waitForWorker = undefined;
    hasScopeReplica = true;
    sourceReads = 0;
    session = { id: "lead", workspace_id: "workspace", agent: "codex" };
    const workspace = { id: "workspace", path: root, name: "Workspace" };
    const stamp = () => ({ boot: "fixture-boot", registry: 1, attribution });
    scopeReplica = new HostScopeReplica({
      registry: async () => ({
        ...stamp(),
        digest: "registered-workspaces",
        workspaces: [workspace],
        indexEnabled: true,
      }),
      version: async () => ({ ...stamp(), digest: "registered-workspaces" }),
    });
    scopeReplica.connect(stamp().boot);
    scopeReplica.observeProof(stamp());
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
      scopeRuntime: () => ({
        boot: stamp().boot,
        capabilities: runtimeCapabilities,
      }),
      scopeReplica: () => (hasScopeReplica ? scopeReplica : undefined),
      scopedSessionReads: async () => scoped,
      workspaceRequest: async () => [workspace],
      sessionRequest: async ({ host: { request, scope } }) => {
        switch (request.operation) {
          case "user-todo":
            return requestUserTodo(todos, request);
          case "catalog":
            return { workspaces: [workspace], sessions: catalogIncludesLead ? [session] : [] };
          case "catalog-scope": {
            sourceReads++;
            const id = String(request.sessionId);
            if (id === "worker") await waitForWorker?.();
            const workspaceId = id === session.id ? sourceWorkspace : "workspace";
            const result = {
              handled: true,
              session:
                id === session.id || id === "worker"
                  ? { ...session, id, workspace_id: workspaceId }
                  : null,
            };
            if (!scope) return result;
            if (
              !result.session ||
              workspaceId !== workspace.id ||
              (bindingConflict && id === session.id)
            ) {
              const { rpcCode, detail } = REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc;
              throw new RuntimeRequestError({
                code: rpcCode,
                message: detail,
                data: {
                  detail,
                  scopeReason: bindingConflict ? "binding-conflict" : "outside-claim",
                },
              });
            }
            return {
              scope: {
                ...stamp(),
                session: {
                  requested: id,
                  canonical: id,
                  registered: true,
                  workspaceId,
                  agent: session.agent,
                },
              },
              result,
            };
          }
          case "live":
            return {
              runtimeBootId: "runtime",
              revision: 1,
              status: busy ? "running" : "idle",
              sendEnabled: !busy,
              queueEnabled: busy,
              executionMode,
              workspaceId: "workspace",
            };
          case "capabilities":
            return {
              executionMode,
              features: { "queue-add": { available: true } },
            };
          case "provider-validate-control":
            return { result: { available: true, requiresSend: true } };
          case "queue-add":
          case "send": {
            received.push(request);
            if (loseReply) throw new Error("fixture lost the reply after dispatch");
            const id = String(request.requestId);
            const runtimeBootId = "runtime";
            claimManagedCommand(root, id, session.id, "fixture", String(request.deviceId), {
              operation: request.operation,
              runtimeBootId,
            });
            const plainDevinSend =
              executionMode === "devin-print" &&
              request.operation === "send" &&
              request.allowQueue !== true;
            const ack = {
              accepted: true,
              requestId: id,
              ...(plainDevinSend
                ? { completed: false, sessionId: session.id, runtimeBootId }
                : { controlOutcome: "accepted" }),
              ...(request.allowQueue === true && {
                queuedSubmission: { id: randomUUID(), requestId: randomUUID() },
              }),
            };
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
        origin: {
          leadSessionId: session.id,
          leadCreatedAt: "2026-12-04T00:00:00Z",
          turnId: "source-turn",
        },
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

  it.each([true, false])(
    "preserves the todo receipt when the idle Devin host negotiates queued sends (%s)",
    async (supported) => {
      session.agent = "devin";
      executionMode = "devin-print";
      runtimeCapabilities.push(REMOTE_CAPABILITIES.access.sendQueueVersion);
      if (supported) runtimeCapabilities.push(ACP_SEND_QUEUE_CAPABILITY);
      const todo = decision();
      const choice = {
        action: "choose",
        id: todo.id,
        revision: 1,
        requestId: randomUUID(),
        optionId: "a",
      };
      const result = await web.localRequest("/user-todo", choice);
      expect(result).toMatchObject({
        status: 200,
        body: { accepted: true, todo: { state: "done" } },
      });
      expect((result.body as UserTodoMutationResult).todo?.delivery).toEqual(
        supported ? { state: "accepted", queued: true } : { state: "accepted" },
      );
      expect(await web.localRequest("/user-todo", choice)).toEqual(result);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ sessionId: session.id, operation: "send" });
      expect(received[0]?.allowQueue).toBe(supported ? true : undefined);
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

  it.each([
    { scenario: "unsafe integer runtime", evidenceBoot: 9_007_199_254_740_992 },
    { scenario: "object mistaken for text", evidenceBoot: {}, ack: { runtimeBootId: "{}" } },
    {
      scenario: "array mistaken for text",
      evidenceBoot: ["old"],
      ack: { runtimeBootId: '["old"]' },
    },
    { scenario: "another device", ack: { deviceId: "other-device" } },
    { scenario: "another operation", ack: { operation: "stop" } },
    { scenario: "a queued operation", ack: { operation: "queue-add" } },
    { scenario: "waiting for the owner", ack: { status: "waiting-for-owner" } },
    { scenario: "unconfirmed delivery", ack: { status: "unknown" } },
    { scenario: "queued without a submission", ack: { status: "queued" } },
    { scenario: "preflight refusal", ack: { error: "control-preflight-rejected" } },
    { scenario: "native write error", ack: { status: "sent", nativeError: "turn start rejected" } },
    { scenario: "orphaned Claude submission", ack: { recovery: "orphaned-claude-command" } },
    { scenario: "orphaned DSH submission", ack: { recovery: "orphaned-dsh-idle-prompt" } },
    { scenario: "legacy prepared command", ack: { recovery: "legacy-prepared" } },
    {
      scenario: "an ill-formed runtime that SQLite presents as replacement characters",
      evidenceBoot: "\ud800",
      ack: { runtimeBootId: "\ufffd\ufffd\ufffd" },
    },
    {
      scenario: "matching ill-formed runtimes",
      evidenceBoot: "\ud800",
      ack: { runtimeBootId: "\ud800" },
    },
  ])(
    "keeps the summary readable and the choice pending for $scenario",
    async ({ evidenceBoot = "runtime", ack }) => {
      loseReply = true;
      session.agent = "devin";
      executionMode = "devin-print";
      const todo = decision();
      const input = {
        action: "choose",
        id: todo.id,
        revision: todo.revision,
        requestId: randomUUID(),
        optionId: "b",
      };
      expect(await web.localRequest("/user-todo", input)).toMatchObject({
        status: 200,
        body: { todo: { state: "chosen", delivery: { state: "unknown" } } },
      });
      const chosen = todos.store.get(todo)!;
      const { reply } = chosen;
      expect(reply).toMatchObject({ deviceId: "desktop-local", operation: "send" });
      const requestId = reply!.requestId;
      claimManagedCommand(root, requestId, session.id, "fixture", "desktop-local", {
        operation: "send",
        runtimeBootId: evidenceBoot,
      });
      finishManagedCommand(root, requestId, {
        accepted: true,
        completed: false,
        requestId,
        sessionId: session.id,
        runtimeBootId: "runtime",
        ...ack,
      });
      const open = decision();

      for (let restart = 0; restart < 2; restart++) {
        todos = new UserTodoService(root, todos.host);
        expect(await web.localRequest("catalog?taskSummary=1")).toMatchObject({
          status: 200,
          body: {
            taskSummary: {
              userTodos: {
                count: 1,
                entries: expect.arrayContaining([
                  expect.objectContaining({ id: open.id, state: "open" }),
                  expect.objectContaining({
                    id: todo.id,
                    state: "chosen",
                    choice: expect.objectContaining({ optionId: "b" }),
                    delivery: { state: "unknown" },
                  }),
                ]),
              },
            },
          },
        });
        expect(await web.localRequest("/user-todo?workspaceId=workspace")).toMatchObject({
          status: 200,
          body: { entries: [] },
        });
        expect(todos.store.get(todo)).toEqual(chosen);
      }
      expect(received).toEqual([expect.objectContaining({ operation: "send", requestId })]);
    },
  );

  it.each(["workspace", "outside-grant"])(
    "uses the same source link authorization off the catalog page (%s)",
    async (scope) => {
      catalogIncludesLead = false;
      sourceWorkspace = scope;
      session.workspace_id = "virtual-collection";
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
          ? { state: "released", sessionId: session.id, turnId: "source-turn" }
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

  it("keeps the todo but omits all source links when the host has no scope replica", async () => {
    hasScopeReplica = false;
    const todo = decision();
    todos.store.write((writes) =>
      writes.update(todo, todo.revision, {
        origin: { ...todo.origin, onBehalfOf: { label: "Worker", sessionId: "worker" } },
      }),
    );
    const summary = await web.localRequest("catalog?taskSummary=1");
    expect(summary).toMatchObject({
      status: 200,
      body: { taskSummary: { userTodos: { entries: [{ id: todo.id }] } } },
    });
    const body = summary.body as { taskSummary: { userTodos: { entries: unknown[] } } };
    expect(body.taskSummary.userTodos.entries[0]).toHaveProperty("source", {
      state: "released",
      onBehalfOf: { label: "Worker" },
    });
    expect(sourceReads).toBe(0);
  });

  it("omits source IDs on a scoped binding conflict even if the unclaimed lookup succeeds", async () => {
    scoped = true;
    bindingConflict = true;
    const todo = decision();
    const summary = await web.localRequest("catalog?taskSummary=1");
    expect(summary).toMatchObject({
      status: 200,
      body: { taskSummary: { userTodos: { entries: [{ id: todo.id }] } } },
    });
    const body = summary.body as { taskSummary: { userTodos: { entries: unknown[] } } };
    expect(body.taskSummary.userTodos.entries[0]).toHaveProperty("source", { state: "released" });
    const mutation = await web.localRequest("/user-todo", {
      action: "defer",
      id: todo.id,
      revision: todo.revision,
      requestId: randomUUID(),
      on: true,
    });
    expect(mutation.status).toBe(200);
    expect(mutation.body).toHaveProperty("todo.source", { state: "released" });
  });

  it("drops a Lead link whose proof expires while another source is still being checked", async () => {
    scoped = true;
    const todo = decision();
    todos.store.write((writes) =>
      writes.update(todo, todo.revision, {
        origin: { ...todo.origin, onBehalfOf: { label: "Worker", sessionId: "worker" } },
      }),
    );
    const leadProven = Promise.withResolvers<void>();
    const workerStarted = Promise.withResolvers<void>();
    const allowWorker = Promise.withResolvers<void>();
    const observe = scopeReplica.observeProof.bind(scopeReplica);
    vi.spyOn(scopeReplica, "observeProof").mockImplementation((scope) => {
      observe(scope);
      leadProven.resolve();
    });
    waitForWorker = () => {
      workerStarted.resolve();
      return allowWorker.promise;
    };
    const pending = web.localRequest("catalog?taskSummary=1");
    try {
      await Promise.race([
        Promise.all([leadProven.promise, workerStarted.promise]),
        pending.then(() => {
          throw new Error("Summary finished before both lookups started");
        }),
      ]);
      sourceWorkspace = "outside-grant";
      attribution++;
      scopeReplica.observe({ boot: "fixture-boot", registry: 1, attribution });
    } finally {
      allowWorker.resolve();
    }
    const reply = await pending;
    expect(reply.status).toBe(200);
    const body = reply.body as { taskSummary: { userTodos: { entries: unknown[] } } };
    expect(body.taskSummary.userTodos.entries[0]).toHaveProperty("source", {
      state: "released",
      onBehalfOf: { label: "Worker", sessionId: "worker" },
    });
  });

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
