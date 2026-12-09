// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserTodos } from "@agentkib/session-ui";
import { WebClient, type Access, type ConversationTaskSummary } from "@agentkib/web-client";
import { deferred } from "@/test/deferred";
import { useAppStore } from "@/stores/app-store";
import { desktopReadScope } from "./read-state-scope";
import { DesktopConversationWindowProvider } from "./DesktopConversationWindow";
import { DesktopUserTodoProvider, useDesktopUserTodoGrantStatus } from "./DesktopUserTodoProvider";
import { UserTodoNavigationBridge } from "./UserTodoNavigationBridge";
import type { RuntimeInfo } from "@/core/types";

const mocks = vi.hoisted(() => ({
  client: undefined as WebClient | undefined,
  accountStatus: undefined as ((status: unknown) => void) | undefined,
  accountRequest: vi.fn(),
}));

vi.mock("@/core/conversation-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/conversation-bridge")>()),
  hasDesktopConversation: () => true,
  createDesktopConversationClient: () => mocks.client!,
}));

vi.mock("@/core/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/desktop")>()),
  desktopApi: () => ({
    account: {
      onStatus: (listener: (status: unknown) => void) => {
        mocks.accountStatus = listener;
        return () => {
          mocks.accountStatus = undefined;
        };
      },
      request: mocks.accountRequest,
    },
  }),
}));

const empty = { entries: [], count: 0 };
const taskSummary: ConversationTaskSummary = {
  version: "v1",
  coverage: { complete: true, sources: [] },
  groups: {
    pendingApproval: empty,
    pendingAnswer: empty,
    running: empty,
    needsReview: empty,
    failed: empty,
    completed: empty,
  },
  userTodos: { entries: [], count: 0 },
};

const approvedAccess = {
  status: "approved",
  csrfToken: "csrf-fixture",
  taskSummaryVersion: 1,
  protocolVersion: 2,
  device: { id: "desktop", send: true },
} as Access;

describe("UserTodoNavigationBridge", () => {
  beforeEach(() => {
    useAppStore.getState().reset();
    useAppStore.getState().setRuntime({ app_name: "AgentKib" } as RuntimeInfo);
    mocks.accountStatus = undefined;
    mocks.accountRequest.mockReset();
    mocks.accountRequest.mockResolvedValue({
      phase: "signed-in",
      account: { id: "acct-1" },
      device: { deviceId: "dev-1", ownership: "self" },
    });
  });

  afterEach(() => {
    cleanup();
    useAppStore.getState().reset();
  });

  it("retains a turn-bearing request until DesktopUserTodoProvider authorizes in the same scope", async () => {
    const accessGate = deferred<Access>();
    const accessRequested = deferred<void>();
    const transport = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(
        typeof url === "string" ? url : url.toString(),
        "https://fixture.test",
      ).pathname;
      if (pathname.endsWith("/access")) {
        accessRequested.resolve();
        return Response.json(await accessGate.promise);
      }
      if (pathname.endsWith("/catalog")) return Response.json({ taskSummary });
      throw new Error(`Unexpected route: ${pathname}`);
    });
    mocks.client = new WebClient(transport);

    let latestTodos: ReturnType<typeof useUserTodos>;
    let latestGrant: ReturnType<typeof useDesktopUserTodoGrantStatus>;
    const readySignal = deferred<NonNullable<ReturnType<typeof useUserTodos>>["sourceJump"]>();
    function Probe() {
      const todos = useUserTodos();
      latestTodos = todos;
      latestGrant = useDesktopUserTodoGrantStatus();
      if (todos?.sourceJump) readySignal.resolve(todos.sourceJump);
      return null;
    }

    render(
      <DesktopConversationWindowProvider>
        <DesktopUserTodoProvider>
          <UserTodoNavigationBridge />
          <Probe />
        </DesktopUserTodoProvider>
      </DesktopConversationWindowProvider>,
    );

    await accessRequested.promise;
    const sameScopeKey = desktopReadScope().key;
    expect(latestTodos).toBeUndefined();
    expect(latestGrant?.state).toBe("pending");

    // Deliver cross-window request while DesktopUserTodoProvider is still awaiting client.access().
    act(() => {
      useAppStore.getState().setTodoSourceJumpRequest({
        sessionId: "s-todo",
        turnId: "turn-delayed",
        scopeKey: sameScopeKey,
      });
    });

    // Must remain queued rather than being dropped before the Provider becomes ready.
    expect(useAppStore.getState().todoSourceJumpRequest).toEqual({
      sessionId: "s-todo",
      turnId: "turn-delayed",
      scopeKey: sameScopeKey,
    });
    expect(latestTodos).toBeUndefined();

    await act(async () => {
      accessGate.resolve(approvedAccess);
      await accessGate.promise;
    });

    const armed = await readySignal.promise;
    expect(latestGrant?.state).toBe("ready");
    expect(armed).toMatchObject({ sessionId: "s-todo", turnId: "turn-delayed" });
    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();
  });

  it("clears a pending turn-bearing request when authorization scope changes before the Provider is ready", async () => {
    const firstAccess = deferred<Access>();
    const secondAccess = deferred<Access>();
    const firstRequested = deferred<void>();
    const secondRequested = deferred<void>();
    let accessCalls = 0;
    const transport = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(
        typeof url === "string" ? url : url.toString(),
        "https://fixture.test",
      ).pathname;
      if (pathname.endsWith("/access")) {
        accessCalls += 1;
        if (accessCalls === 1) {
          firstRequested.resolve();
          return Response.json(await firstAccess.promise);
        }
        secondRequested.resolve();
        return Response.json(await secondAccess.promise);
      }
      if (pathname.endsWith("/catalog")) return Response.json({ taskSummary });
      throw new Error(`Unexpected route: ${pathname}`);
    });
    mocks.client = new WebClient(transport);

    let latestTodos: ReturnType<typeof useUserTodos>;
    const providerReady = deferred<void>();
    function Probe() {
      const todos = useUserTodos();
      latestTodos = todos;
      if (todos) providerReady.resolve();
      return null;
    }

    render(
      <DesktopConversationWindowProvider>
        <DesktopUserTodoProvider>
          <UserTodoNavigationBridge />
          <Probe />
        </DesktopUserTodoProvider>
      </DesktopConversationWindowProvider>,
    );

    await firstRequested.promise;
    const initialScopeKey = desktopReadScope().key;

    act(() => {
      useAppStore.getState().setTodoSourceJumpRequest({
        sessionId: "s-todo",
        turnId: "turn-old-scope",
        scopeKey: initialScopeKey,
      });
    });
    expect(useAppStore.getState().todoSourceJumpRequest?.turnId).toBe("turn-old-scope");

    // Switching to another account scope explicitly invalidates the pending request.
    act(() => {
      mocks.accountStatus?.({
        phase: "signed-in",
        account: { id: "acct-2" },
        device: { deviceId: "dev-2", ownership: "self" },
      });
    });

    await secondRequested.promise;
    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();

    await act(async () => {
      secondAccess.resolve(approvedAccess);
      await secondAccess.promise;
    });
    await providerReady.promise;
    expect(latestTodos?.sourceJump).toBeUndefined();
  });

  it("clears a pending turn-bearing request when authorization settles as unapproved or fails", async () => {
    const accessGate = deferred<Access>();
    const accessRequested = deferred<void>();
    const transport = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(
        typeof url === "string" ? url : url.toString(),
        "https://fixture.test",
      ).pathname;
      if (pathname.endsWith("/access")) {
        accessRequested.resolve();
        return Response.json(await accessGate.promise);
      }
      throw new Error(`Unexpected route: ${pathname}`);
    });
    mocks.client = new WebClient(transport);

    render(
      <DesktopConversationWindowProvider>
        <DesktopUserTodoProvider>
          <UserTodoNavigationBridge />
        </DesktopUserTodoProvider>
      </DesktopConversationWindowProvider>,
    );

    await accessRequested.promise;
    act(() => {
      useAppStore.getState().setTodoSourceJumpRequest({
        sessionId: "s-todo",
        turnId: "turn-denied",
        scopeKey: desktopReadScope().key,
      });
    });
    expect(useAppStore.getState().todoSourceJumpRequest?.turnId).toBe("turn-denied");

    await act(async () => {
      accessGate.resolve({ status: "unpaired" } as unknown as Access);
      await accessGate.promise;
    });

    expect(useAppStore.getState().todoSourceJumpRequest).toBeUndefined();
  });
});
