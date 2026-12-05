// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_AGENT_URGENT_TODO } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { requestUserTodo } from "../../../packages/backend/src/orchestration/user-todo-request";
import type { RuntimeHost } from "../electron/main/runtime-host";
import { NotificationPolicyStore } from "../electron/main/push/policy";
import { createSessionNotifications } from "../electron/main/push/session-notifications";

const mocks = vi.hoisted(() => ({
  show: vi.fn<(notice: unknown, valid?: () => boolean | Promise<boolean>) => Promise<boolean>>(),
}));

vi.mock("electron", () => ({ powerMonitor: { getSystemIdleState: () => "active" } }));
vi.mock("../electron/main/push/desktop-notification-platform", () => ({
  createDesktopNotificationPlatform: () => ({
    status: vi.fn().mockResolvedValue("authorized"),
    show: mocks.show,
    dismiss: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  }),
}));
vi.mock("../electron/main/push/notifier", () => ({
  PushNotifier: class {
    update() {}
    refresh() {}
    async stop() {}
  },
}));

it.each(["create", "upgrade"] as const)(
  "shows one local notification for a committed blocking todo (%s)",
  verifyBlockingTodo,
);

it("does not reissue a blocking notice for an older todo after lowering it and restarting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-test-todo-restart-"));
  const leadId = "indexed-lead";
  const workspaceId = "workspace";
  const urgentTodo = vi.fn();
  const start = (bootId: string) =>
    new OrchestrationService(
      directory,
      bootId,
      {
        session: (id) => (id === leadId ? { workspaceId, agent: "codex", title: "Lead" } : null),
        live: async () => ({ status: "idle" }),
        control: async () => ({}),
        events: async () => [],
        workspaces: () => [{ id: workspaceId, name: "Workspace" }],
        urgentTodo,
      },
      () => true,
    );
  let owner = start("before-restart");
  try {
    owner.designate({ sessionId: leadId, workspaceId, deviceId: "desktop-local" });
    const leadCreatedAt = owner.registry.get(leadId)!.createdAt;
    const todo = owner.userTodos.store.write((writes) =>
      writes.create({
        workspaceId,
        origin: { leadSessionId: leadId, leadCreatedAt },
        kind: "action",
        title: "Older blocking todo",
        body: "Private todo body",
        urgency: "blocking",
      }),
    );
    expect(owner.userTodos.store.get(todo)).not.toHaveProperty("blockingNoticeIssued");
    const update = async (revision: number, urgency: "normal" | "blocking") =>
      JSON.parse(
        (
          await owner.call(leadId, "worker_usertodo", {
            action: "update",
            id: todo.id,
            revision,
            urgency,
          })
        ).text,
      );
    const lowered = await update(todo.revision, "normal");
    expect(lowered).toMatchObject({ accepted: true, todo: { urgency: "normal" } });
    expect(urgentTodo).not.toHaveBeenCalled();
    await owner.close();
    owner = start("after-restart");
    const raised = await update(lowered.todo.revision, "blocking");
    expect(raised).toMatchObject({ accepted: true, todo: { urgency: "blocking" } });
    expect(urgentTodo).not.toHaveBeenCalled();
    expect(owner.userTodos.store.get(todo)).toMatchObject({ blockingNoticeIssued: true });
  } finally {
    await owner.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function verifyBlockingTodo(operation: "create" | "upgrade") {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-test-urgent-todo-"));
  const policy = new NotificationPolicyStore(directory);
  const runtime = new EventEmitter() as RuntimeHost;
  const events = vi.fn();
  runtime.on("notification", events);
  const leadId = "indexed-lead";
  const owner = new OrchestrationService(
    directory,
    "fixture",
    {
      session: (id) =>
        id === leadId ? { workspaceId: "workspace", agent: "codex", title: "Lead" } : null,
      live: async () => ({ status: "idle" }),
      control: async () => ({}),
      events: async () => [],
      workspaces: () => [{ id: "workspace", name: "Workspace" }],
      urgentTodo: (notice) => runtime.emit("notification", PROJECT_AGENT_URGENT_TODO, notice),
    },
    () => true,
  );
  mocks.show.mockReset().mockImplementation(async (_notice, valid) => (await valid?.()) ?? true);
  await policy.initialize();
  const notifications = createSessionNotifications(runtime, {
    remote: {
      onPushChanged: vi.fn(),
      runtime: async (request: Record<string, unknown>) =>
        requestUserTodo(owner.userTodos, request),
    } as unknown as Parameters<typeof createSessionNotifications>[1]["remote"],
    policy,
    workerStatus: async () => ({ worker: false, delegated: false }),
    computerName: async () => "Mac",
    trace: undefined,
    locale: () => "en-US",
    isViewing: () => false,
    open: vi.fn(),
    handle: vi.fn(),
    observeSession: vi.fn(),
    refreshCatalog: vi.fn(),
  });
  try {
    owner.designate({ sessionId: leadId, workspaceId: "workspace", deviceId: "desktop-local" });
    notifications.update([
      {
        title: "Lead",
        agent: "codex",
        workspace_id: "workspace",
        availability: "readable",
        updated_at: "2026-12-05T00:00:00Z",
        id: "catalog-row",
        indexedSessionId: leadId,
        orchestration: { role: "lead" },
      },
    ]);
    const add = async (urgency: "normal" | "blocking") =>
      JSON.parse(
        (
          await owner.call(leadId, "worker_usertodo", {
            action: "add",
            kind: "action",
            urgency,
            title: urgency + " fixture",
            body: "Private todo body",
          })
        ).text,
      );
    const normal = await add("normal");
    expect(normal).toMatchObject({ accepted: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.show).not.toHaveBeenCalled();
    const update = async (todo: { id: string; revision: number }, urgency: "normal" | "blocking") =>
      JSON.parse(
        (
          await owner.call(leadId, "worker_usertodo", {
            action: "update",
            id: todo.id,
            revision: todo.revision,
            urgency,
          })
        ).text,
      );
    const blocking =
      operation === "create" ? await add("blocking") : await update(normal.todo, "blocking");
    expect(blocking).toMatchObject({ accepted: true });
    if (operation === "create") expect(await add("blocking")).toMatchObject({ accepted: true });
    await vi.waitFor(() =>
      expect(mocks.show).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: "catalog-row",
          notificationKey: "todo:indexed-lead",
          body: "To-dos · 1 blocking",
        }),
        expect.any(Function),
      ),
    );
    await expect(mocks.show.mock.results[0]?.value).resolves.toBe(true);
    const lowered = await update(blocking.todo, "normal");
    const raised = await update(lowered.todo, "blocking");
    expect(raised.todo).toMatchObject({ urgency: "blocking" });
    expect(raised.todo).not.toHaveProperty("blockingNoticeIssued");
    expect(
      owner.userTodos.store.get({ id: blocking.todo.id, workspaceId: "workspace" }),
    ).toMatchObject({
      blockingNoticeIssued: true,
    });
    expect(events).toHaveBeenCalledExactlyOnceWith(PROJECT_AGENT_URGENT_TODO, {
      sessionId: leadId,
      todoId: blocking.todo.id,
    });
    const readOpen = () =>
      requestUserTodo(owner.userTodos, {
        operation: "user-todo",
        todoAction: "notification-open",
        workspaces: ["workspace"],
        input: { workspaceId: "workspace", leadSessionId: leadId, ids: [blocking.todo.id] },
      });
    expect(readOpen()).toEqual([blocking.todo.id]);
    const withdrawn = await owner.call(leadId, "worker_usertodo", {
      action: "withdraw",
      id: blocking.todo.id,
      revision: raised.todo.revision,
    });
    expect(JSON.parse(withdrawn.text)).toMatchObject({
      accepted: true,
      todo: { state: "withdrawn" },
    });
    expect(readOpen()).toEqual([]);
  } finally {
    await notifications.stop();
    await owner.close();
    await rm(directory, { recursive: true, force: true });
  }
}
