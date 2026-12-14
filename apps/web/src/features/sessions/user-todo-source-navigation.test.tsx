import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionDetail, UserTodoHome, UserTodoProvider } from "@agentkib/session-ui";
import {
  WebClient,
  type Access,
  type ConversationEvent,
  type ConversationTaskSummary,
  type UserTodoEntry,
} from "@agentkib/web-client";
import { render } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "@/features/conversation/i18n";

const todo: UserTodoEntry = {
  id: "decision",
  workspaceId: "workspace",
  number: 1,
  revision: 1,
  kind: "decision",
  title: "Confirm the plan",
  body: "Read the original turn",
  urgency: "blocking",
  source: { state: "active", sessionId: "lead", turnId: "requested-turn" },
  state: "open",
  deferred: false,
  createdAt: "2026-12-05T01:00:00Z",
  updatedAt: "2026-12-05T01:00:00Z",
};

function message(turnId: string): ConversationEvent {
  return {
    id: `event-for-${turnId}`,
    turn_id: turnId,
    kind: "user-message",
    content: turnId,
    truncated: false,
    attachment_count: 0,
  };
}

function setup(source = todo.source) {
  const client = new WebClient(undefined, { type: "same-origin" });
  const empty = { count: 0, entries: [] };
  const snapshot: ConversationTaskSummary = {
    version: "1",
    coverage: { complete: true, sources: [] },
    groups: {
      pendingApproval: empty,
      pendingAnswer: empty,
      running: empty,
      needsReview: empty,
      failed: empty,
      completed: empty,
    },
    userTodos: { count: 1, entries: [{ ...todo, source }] },
  };
  vi.spyOn(client, "taskSummary").mockResolvedValue(snapshot);
  const access = {
    status: "approved",
    taskSummaryVersion: 1,
    protocolVersion: 2,
    device: { id: "fixture", send: false },
  } as Access;
  return { client, access };
}

afterEach(cleanup);

it.each(["desktop", "web"] as const)(
  "opens a source absent from the directory and seeks an earlier turn in the %s reader",
  async (layout) => {
    const { client, access } = setup();
    const readEarlier = vi.fn();
    function Reader({ sessionId }: { sessionId: string }) {
      const viewportRef = useRef<HTMLElement>(null);
      const [older, setOlder] = useState(false);
      const latest = message("latest-turn");
      return (
        <SessionDetail
          layout={layout}
          sessionId={sessionId}
          sourceJumpEnabled
          locale="en-US"
          labels={dictionaries["en-US"]}
          viewportRef={viewportRef}
          jumpLabel="Back to bottom"
          composer={null}
          history={{
            page: {
              events: older ? [message("requested-turn"), latest] : [latest],
              warnings: [],
              next_cursor: older ? undefined : "earlier",
            },
            loadEarlier: () => {
              readEarlier();
              setOlder(true);
            },
          }}
        />
      );
    }
    function Harness() {
      const [sessionId, setSessionId] = useState("");
      return sessionId ? (
        <Reader sessionId={sessionId} />
      ) : (
        <UserTodoHome locale="en-US" sessions={[]} workspaces={[]} onNavigate={setSessionId} />
      );
    }
    const actual = HTMLElement.prototype.getBoundingClientRect;
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.dataset.transcriptTurnId === "requested-turn"
          ? new DOMRect(0, 420, 500, 35)
          : actual.call(this);
      });
    let scrolled!: () => void;
    const scrollCompleted = new Promise<void>((resolve) => {
      scrolled = resolve;
    });
    const setScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!.set!;
    const scroll = vi
      .spyOn(Element.prototype, "scrollTop", "set")
      .mockImplementation(function (this: Element, value) {
        setScroll.call(this, value);
        if (value === 396 && this.matches(".reader-scroll")) scrolled();
      });
    try {
      const view = render(
        <UserTodoProvider client={client} access={access}>
          <Harness />
        </UserTodoProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "View thread" }));
      await screen.findByText("requested-turn");
      expect(readEarlier).toHaveBeenCalledTimes(1);
      await act(() => scrollCompleted);
      expect(view.container.querySelector(".reader-scroll")?.scrollTop).toBe(396);
    } finally {
      bounds.mockRestore();
      scroll.mockRestore();
    }
  },
);

it("bounds automatic paging for a missing source turn and leaves manual paging available", async () => {
  const { client, access } = setup();
  const reads = vi.fn();
  function Harness() {
    const [page, setPage] = useState(0);
    const viewportRef = useRef<HTMLElement>(null);
    return (
      <>
        <UserTodoHome locale="en-US" workspaces={[]} onNavigate={() => {}} />
        <SessionDetail
          layout="web"
          sessionId="lead"
          sourceJumpEnabled
          locale="en-US"
          labels={dictionaries["en-US"]}
          viewportRef={viewportRef}
          jumpLabel="Back to bottom"
          composer={null}
          history={{
            page: {
              events: [message("latest-turn")],
              warnings: [],
              next_cursor: page < 8 ? `earlier-${page}` : undefined,
            },
            loadEarlier: () => {
              reads(page);
              setPage(page + 1);
            },
          }}
        />
      </>
    );
  }
  const { container } = render(
    <UserTodoProvider client={client} access={access}>
      <Harness />
    </UserTodoProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "View thread" }));
  expect(reads.mock.calls).toEqual([[0], [1], [2]]);
  expect(screen.queryByRole("button", { name: dictionaries["en-US"].earlier })).toBeNull();
  const viewport = container.querySelector<HTMLElement>("section.reader-scroll")!;
  fireEvent.wheel(viewport, { deltaY: -120 });
  expect(reads.mock.calls).toEqual([[0], [1], [2], [3]]);
  expect(screen.getByText("latest-turn")).toBeVisible();
});

it("hides the source action when the host omits the authorized session ID", async () => {
  const { client, access } = setup({ state: "active" });
  render(
    <UserTodoProvider client={client} access={access}>
      <UserTodoHome
        locale="en-US"
        sessions={[{ id: "lead", title: "Lead" }]}
        workspaces={[]}
        onNavigate={vi.fn()}
      />
    </UserTodoProvider>,
  );
  await screen.findByText(todo.body);
  expect(screen.queryByRole("button", { name: "View thread" })).not.toBeInTheDocument();
});
