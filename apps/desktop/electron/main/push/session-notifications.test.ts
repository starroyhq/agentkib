// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeSession } from "@agentkib/session-catalog";
import {
  PROJECT_AGENT_URGENT_TODO,
  type DesktopNotificationPermission,
} from "@agentkib/runtime-protocol";
import type { IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import type { TrustedIpcHandler } from "../ipc/registrar";
import { NotificationPolicyStore } from "./policy";
import { createSessionNotifications } from "./session-notifications";

const mocks = vi.hoisted(() => ({
  status: vi.fn<() => Promise<DesktopNotificationPermission>>(),
  requestPermission: vi.fn<() => Promise<DesktopNotificationPermission>>(),
  show: vi.fn<
    (
      notice: { sessionId: string; body: string },
      valid?: () => boolean | Promise<boolean>,
    ) => Promise<boolean>
  >(),
  permissionChanged: vi.fn<() => void>(),
}));

vi.mock("electron", () => ({ powerMonitor: { getSystemIdleState: () => "active" } }));
vi.mock("./desktop-notification-platform", () => ({
  createDesktopNotificationPlatform: () => ({
    status: mocks.status,
    requestPermission: mocks.requestPermission,
    show: mocks.show,
    openSettings: vi.fn(),
    dismiss: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  }),
}));
vi.mock("./desktop-notification-startup", () => ({
  createDesktopNotificationStartup: () => ({
    watchWindow: vi.fn(),
    reportStartupReady: vi.fn(),
    notifyPermissionChanged: mocks.permissionChanged,
    stop: vi.fn(),
  }),
}));
vi.mock("./notifier", () => ({
  PushNotifier: class {
    update() {}
    refresh() {}
    async stop() {}
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function completed(id: string): HomeSession {
  return {
    id: "session",
    title: "Session",
    workspace_id: "workspace",
    agent: "codex",
    availability: "readable",
    updated_at: "2026-11-28T10:00:00Z",
    continuation: { status: "idle" },
    readState: {
      status: "unread",
      freshness: "current",
      latestResult: { id, outcome: "completed" },
      firstUnread: { type: "result" },
    },
  };
}

it("recovers a timed-out macOS permission request on catalog activity without a window event", async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const directory = await mkdtemp(join(tmpdir(), "agentkib-test-desktop-notifications-"));
  const policy = new NotificationPolicyStore(directory);
  const handlers = new Map<string, TrustedIpcHandler>();
  const runtime = { on: vi.fn(), off: vi.fn() };
  const frame = {};
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
  const invoke = (operation: string) => handlers.get(`agentkib:notifications:${operation}`)!(event);
  const late = deferred<DesktopNotificationPermission>();
  const published = deferred<void>();
  mocks.permissionChanged.mockImplementation(() => published.resolve());
  mocks.status.mockResolvedValue("not-determined");
  mocks.requestPermission.mockResolvedValue("unknown");
  mocks.show.mockResolvedValue(true);
  await policy.initialize();
  const notifications = createSessionNotifications(runtime, {
    remote: {
      onPushChanged: vi.fn(),
      runtime: vi.fn().mockResolvedValue(["urgent"]),
    } as unknown as Parameters<typeof createSessionNotifications>[1]["remote"],
    policy,
    workerStatus: async () => ({ worker: false, delegated: false }),
    computerName: async () => "Mac",
    trace: undefined,
    locale: () => "en-US",
    isViewing: () => false,
    open: vi.fn(),
    handle: (channel, handler) => handlers.set(channel, handler),
    observeSession: vi.fn(),
    refreshCatalog: vi.fn(),
  });
  try {
    await expect(invoke("status")).resolves.toMatchObject({ permission: "not-determined" });
    notifications.update([completed("previous")]);
    await expect(invoke("request-permission")).resolves.toMatchObject({ permission: "unknown" });
    // The system can still report not-determined while the timed-out dialog is open.
    await expect(invoke("status")).resolves.toMatchObject({ permission: "unknown" });
    mocks.status.mockClear().mockReturnValue(late.promise);
    notifications.update([completed("next")]);
    notifications.update([completed("next")]);
    expect(mocks.status).toHaveBeenCalledOnce();
    expect(mocks.show).not.toHaveBeenCalled();

    late.resolve("authorized");
    await published.promise;
    await notifications.desktop.refresh();
    expect(mocks.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "session", body: "Completed" }),
      expect.any(Function),
    );
    expect(mocks.requestPermission).toHaveBeenCalledOnce();

    mocks.show.mockClear();
    const notice = runtime.on.mock.calls.find(([method]) => method === "notification")?.[1];
    expect(notice).toBeTypeOf("function");
    const payload = { sessionId: "session", todoId: "urgent", text: "Do not show this" };
    notice(PROJECT_AGENT_URGENT_TODO, payload);
    notice(PROJECT_AGENT_URGENT_TODO, payload);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: "session",
        notificationKey: "todo:session",
        body: "To-dos · 1 blocking",
      }),
      expect.any(Function),
    );
  } finally {
    await notifications.stop();
    await rm(directory, { recursive: true, force: true });
    Object.defineProperty(process, "platform", { value: originalPlatform });
  }
});
