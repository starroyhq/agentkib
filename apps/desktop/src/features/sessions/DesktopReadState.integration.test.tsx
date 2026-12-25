// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationEvent,
  type ConversationReadState,
  type Live,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { EmbeddedConversation } from "./conversation/desktop-embedded-conversation";
const state: ConversationReadState = {
  source: "codex-native",
  status: "unread",
  freshness: "current",
  version: "native:opaque",
  firstUnread: { type: "result", resultId: "terminal", turnId: "turn" },
  latestResult: {
    id: "terminal",
    turnId: "turn",
    itemId: null,
    outcome: "cancelled",
    completedAt: "2026-11-19T06:17:05.000Z",
  },
};
const event: ConversationEvent = {
  id: "answer",
  kind: "agent-message",
  turn_id: "turn",
  content: "Actual terminal result",
  attachment_count: 0,
  truncated: false,
};
function setup({
  writeFailure,
  initial = state,
  events = [event],
  warnings = [],
  live = { sessionId: "s", status: "idle", revision: 1, sendEnabled: false, approvals: [] },
  agent = "codex",
}: {
  writeFailure?: "unknown" | "conflict";
  initial?: ConversationReadState;
  events?: ConversationEvent[];
  warnings?: string[];
  live?: Live;
  agent?: "codex" | "claude-code";
} = {}) {
  let readState = initial;
  let stream: SessionStreamHandlers | undefined;
  let seq = 0;
  const emit = (type: string, payload: object) =>
    stream!.event(
      "session-event",
      JSON.stringify({
        protocolVersion: 2,
        subscriptionId: "stream",
        sessionId: "s",
        runtimeBootId: "runtime",
        epoch: "epoch",
        seq: ++seq,
        cursor: `cursor-${seq}`,
        type,
        payload,
      }),
    );
  const request = vi.fn(async (path: string, body?: unknown) => {
    const operation = path.split("?")[0];
    if (operation === "access")
      return {
        status: "approved",
        protocolVersion: 2,
        readStateVersion: 1,
        bootId: "boot",
        csrfToken: "csrf",
        experimentalEnabled: false,
        device: { id: "local", name: "Desktop", send: false, approve: false },
      };
    if (operation === "catalog")
      return {
        indexEnabled: true,
        workspaces: [{ id: "w", name: "Project", path: "/test" }],
        sessions: [
          {
            id: "s",
            workspace_id: "w",
            agent,
            title: "Read only",
            archived: false,
            sidechain: false,
            availability: "readable",
            readState,
          },
        ],
      };
    if (operation === "events") return { events, warnings };
    if (operation === "live") return live;
    if (operation === "read-state") {
      if (body) {
        if (writeFailure === "unknown") throw new ApiError(504, "outcome_unknown");
        if (writeFailure === "conflict" && readState.version === initial.version) {
          readState = { ...readState, version: "native:new" };
          throw new ApiError(409, "read_state_conflict");
        }
        readState = { ...readState, status: "read", firstUnread: null };
      }
      return { readState };
    }
    return {
      sessionId: "s",
      status: "idle",
      available: false,
      features: {},
      models: [],
      workspaces: [],
    };
  });
  const bridge: ConversationClientBridge = {
    async request<T>(path: string, body?: unknown) {
      return (await request(path, body)) as T;
    },
    stream(id, handlers) {
      if (id === "s") stream = handlers;
      queueMicrotask(handlers.open);
      return () => {
        if (stream === handlers) stream = undefined;
      };
    },
    uploadAttachment: vi.fn(),
  };
  return {
    request,
    client: new WebClient(undefined, { type: "same-origin" }, bridge),
    emit,
    complete(answer: ConversationEvent, result: ConversationReadState) {
      events = [answer];
      readState = result;
      live = { ...live, status: "idle", turnId: undefined, revision: live.revision + 1 };
    },
    acknowledgements: () =>
      request.mock.calls
        .filter(([path, body]) => path === "read-state" && body)
        .map(([, body]) => body),
  };
}

async function conversation(client: WebClient) {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <EmbeddedConversation
        client={client}
        sessionId="s"
        locale="en-US"
        onSessionChange={vi.fn()}
      />,
    );
  });
  const viewport = view.container.querySelector<HTMLElement>(".reader-scroll")!;
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 900 },
  });
  viewport.scrollTop = 180;
  fireEvent.wheel(viewport, { deltaY: -120 });
  fireEvent.scroll(viewport);
  return { ...view, focus, viewport };
}

async function finishReadCheck() {
  // Advance the read coalescer, then the animation frame and the foreground dwell.
  await act(async () => vi.advanceTimersByTimeAsync(100));
  await act(async () => vi.advanceTimersByTimeAsync(220));
}

function scrollToEnd(viewport: HTMLElement) {
  viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  fireEvent.scroll(viewport);
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
});
describe("actual desktop reader read-state integration", () => {
  it("shows a fresh Codex terminal with the same ID after retiring the old one on a partial page", async () => {
    const live: Live = {
      sessionId: "s",
      executionMode: "codex-follower",
      status: "idle",
      revision: 1,
      sendEnabled: false,
      approvals: [],
    };
    const prompt = { ...event, id: "prompt", kind: "user-message" as const, content: "Prompt" };
    const marker: ConversationEvent = {
      ...event,
      id: "codex-turn-end:turn",
      content: undefined,
      turn_meta: { outcome: "completed", duration_ms: 2312 },
    };
    const f = setup({
      initial: { ...state, status: "read", firstUnread: null, latestResult: null },
      events: [prompt],
      live,
    });
    const { container, viewport } = await conversation(f.client);
    scrollToEnd(viewport);
    const terminals = () =>
      [...container.querySelectorAll('[data-terminal-turn-id="turn"]')].map((row) =>
        row.getAttribute("data-terminal-outcome"),
      );
    const publish = async (items: ConversationEvent[], removedItemIds: string[] = []) => {
      await act(async () => {
        f.emit("snapshot", {
          live: { ...live, revision: ++live.revision },
          items: [prompt, ...items],
          replaceItems: true,
          preserveItemsOutsideCoverage: true,
          removedItemIds,
        });
      });
    };
    await publish([marker]);
    expect(terminals()).toEqual(["completed"]);
    await publish([], [marker.id]);
    expect(terminals()).toEqual([]);
    await publish([{ ...marker, turn_meta: { outcome: "aborted", duration_ms: 9531 } }]);
    expect(terminals()).toEqual(["aborted"]);
  });

  it.each([
    {
      agent: "claude-code",
      mode: "claude-managed",
      address: "live:turn:assistant:0",
      startsWithPreview: true,
      source: "agentkib",
      turnId: "managed-turn",
      outcome: "ended",
    },
    {
      agent: "codex",
      mode: "codex-managed",
      address: "event-441",
      startsWithPreview: false,
      source: "codex-native",
      turnId: "turn",
      outcome: "completed",
    },
  ] as const)(
    "acknowledges a completed $agent result at its original display address",
    async ({ agent, mode, address, startsWithPreview, source, turnId, outcome }) => {
      const block_identity = {
        scope: "a".repeat(22),
        message: "b".repeat(22),
        index: 0,
        kind: "text",
      } as const;
      const answer = { ...event, id: "native-answer", block_identity };
      const final: ConversationReadState = {
        ...state,
        source,
        latestResult: {
          ...state.latestResult!,
          turnId,
          itemId: answer.id,
          outcome,
        },
      };
      const running: Live = {
        sessionId: "s",
        revision: 1,
        status: "running",
        executionMode: mode,
        turnId: "turn",
        sendEnabled: false,
        approvals: [],
      };
      const f = setup({
        agent,
        initial: {
          ...final,
          status: "read",
          version: "native:before",
          firstUnread: null,
          latestResult: null,
        },
        live: running,
        events: startsWithPreview ? [] : [{ ...answer, id: address }],
      });
      const { container, focus, viewport } = await conversation(f.client);
      act(() => {
        f.emit("snapshot", { live: running, items: [], preserveItemsOutsideCoverage: true });
        if (startsWithPreview)
          f.emit("text-delta", {
            text: answer.content,
            offset: 0,
            turnId: "turn",
            itemId: address,
            ephemeral: true,
            block_identity,
          });
      });
      expect(container.querySelector(`[data-event-id="${address}"]`)).toBeInTheDocument();
      focus.mockReturnValue(true);
      scrollToEnd(viewport);
      await finishReadCheck();
      expect(f.acknowledgements()).toEqual([]);

      act(() => {
        f.complete(answer, final);
        f.emit("snapshot", {
          live: { ...running, revision: 2, status: "idle", turnId: undefined },
          items: [answer],
          blockSourceScope: block_identity.scope,
          removedItemIds: startsWithPreview ? [address] : [],
          preserveItemsOutsideCoverage: true,
        });
        f.emit("invalidate", { domains: ["read-state"] });
      });
      // The completed result arrives during the previous observation's reuse window.
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(container.querySelector(`[data-event-id="${address}"]`)).toHaveTextContent(
        answer.content!,
      );
      expect(container.querySelector(`[data-event-id="${answer.id}"]`)).toBeNull();
      expect(container.querySelector('[data-read-result="terminal"]')).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(220));
      expect(f.acknowledgements()).toEqual([
        { sessionId: "s", expectedVersion: "native:opaque", seenResultId: "terminal" },
      ]);
    },
  );

  it("acknowledges a result from the bottom of the focused window despite history warnings", async () => {
    const f = setup({ warnings: ["TRANSCRIPT_SCAN_BUDGET"] });
    const { focus, viewport } = await conversation(f.client);
    expect(screen.getByText("Actual terminal result")).toBeVisible();
    expect(screen.getByText("Showing partial history")).toBeVisible();
    expect(screen.queryByText(/TRANSCRIPT_SCAN_BUDGET/)).toBeNull();

    focus.mockReturnValue(true);
    fireEvent.focus(window);
    await finishReadCheck();
    expect(f.acknowledgements()).toEqual([]);

    focus.mockReturnValue(false);
    scrollToEnd(viewport);
    await finishReadCheck();
    expect(f.acknowledgements()).toEqual([]);

    focus.mockReturnValue(true);
    fireEvent.focus(window);
    await finishReadCheck();
    expect(f.acknowledgements()).toEqual([
      { sessionId: "s", expectedVersion: "native:opaque", seenResultId: "terminal" },
    ]);
    expect(f.request.mock.calls.some(([path]) => /adopt|reconcile|requests\//.test(path))).toBe(
      false,
    );
  });

  it("reconciles an unknown ACK with a GET without posting again on a passive refresh", async () => {
    const f = setup({ writeFailure: "unknown" });
    const { focus, viewport } = await conversation(f.client);
    focus.mockReturnValue(true);
    scrollToEnd(viewport);
    await finishReadCheck();
    expect(f.acknowledgements()).toHaveLength(1);
    const afterPost = f.request.mock.calls.findIndex(
      ([path, body]) => path === "read-state" && body,
    );
    expect(
      f.request.mock.calls
        .slice(afterPost + 1)
        .some(([path, body]) => path === "read-state?sessionId=s" && !body),
    ).toBe(true);
    fireEvent.focus(window);
    await finishReadCheck();
    expect(f.acknowledgements()).toHaveLength(1);
  });

  it("uses the refreshed version after a definite conflict while still reading at the bottom", async () => {
    const f = setup({ writeFailure: "conflict" });
    const { focus, viewport } = await conversation(f.client);
    focus.mockReturnValue(true);
    scrollToEnd(viewport);
    await finishReadCheck();
    expect(f.acknowledgements()).toHaveLength(1);
    // Advance the first conflict backoff, including its bounded jitter.
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await finishReadCheck();
    expect(f.acknowledgements()).toEqual([
      { sessionId: "s", expectedVersion: "native:opaque", seenResultId: "terminal" },
      { sessionId: "s", expectedVersion: "native:new", seenResultId: "terminal" },
    ]);
  });

  it("keeps an older cancellation on its turn above a newer running turn", async () => {
    const f = setup({
      events: [
        event,
        { ...event, id: "new", turn_id: "new-turn", kind: "user-message", content: "New prompt" },
        {
          ...event,
          id: "codex-turn-end:new-turn",
          turn_id: "new-turn",
          content: "",
          turn_meta: { outcome: "aborted" },
        },
      ],
      live: {
        sessionId: "s",
        revision: 2,
        status: "running",
        turnId: "new-turn",
        sendEnabled: false,
        approvals: [],
      },
    });
    const view = await conversation(f.client);
    await finishReadCheck();
    const prompt = screen.getByText("New prompt");
    const marker = screen.getByText("Cancelled");
    expect(marker).toHaveAttribute("data-read-result", "terminal");
    expect(screen.getAllByText("Cancelled")).toHaveLength(1);
    expect(marker.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.container.querySelector('[data-session-turn-status="running"]')).toBeVisible();
    view.focus.mockReturnValue(true);
    scrollToEnd(view.viewport);
    await finishReadCheck();
    expect(f.acknowledgements()).toEqual([
      { sessionId: "s", expectedVersion: "native:opaque", seenResultId: "terminal" },
    ]);
  });
});
