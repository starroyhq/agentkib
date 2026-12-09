// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionDetail, WorkerDisplayNameProvider } from "@agentkib/session-ui";
import type { ConversationEvent, ConversationSentAttachment } from "@agentkib/web-client";
import { SessionIndexRail } from "../../../../../../../../packages/session-ui/src/session-index-rail";
import type { SessionIndexEntry } from "../../../../../../../../packages/session-ui/src/session-index-source";
import reportFixture from "../../../../../../../../packages/runtime-protocol/test/fixtures/worker-reports.json";

const railCss = readFileSync(
  join(__dirname, "../../../../../../../../packages/session-ui/src/session-index-rail.css"),
  "utf8",
);

/** Width declarations of every rule that styles an index line outside hover and the current turn. */
function restingWidths() {
  return [...railCss.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) =>
      selector!
        .split(",")
        .some(
          (part) =>
            part.includes(".session-index-line") &&
            !part.includes("data-distance") &&
            !part.includes("aria-current"),
        ),
    )
    .flatMap(([, selector, body]) =>
      [...body!.matchAll(/(width|--index-line)\s*:\s*([^;]+);/g)].map(
        ([, property, value]) => `${selector!.trim()} { ${property}: ${value!.trim()} }`,
      ),
    );
}

const label = "Session index";
let width: number;
let readerHeight: number;
let composerHeight: number;
let finePointer: boolean;
let reduceMotion: boolean;
const observers = new Set<ResizeObserverCallback>();
const scroll = vi.fn();
const earlier = vi.fn();

beforeEach(() => {
  width = 920;
  readerHeight = 600;
  composerHeight = 60;
  finePointer = true;
  reduceMotion = false;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(readonly callback: ResizeObserverCallback) {
        observers.add(callback);
      }
      observe() {}
      disconnect() {
        observers.delete(this.callback);
      }
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion") ? reduceMotion : finePointer,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const anchor = this.dataset.turnAnchor;
      const top = anchor ? 100 + 120 * Math.max(0, anchors().indexOf(this)) : 0;
      const height = this.classList.contains("reader-composer") ? composerHeight : readerHeight;
      return new DOMRect(0, top, width, height);
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("session-index-list") ? 400 : readerHeight;
    },
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
  vi.stubGlobal("scrollTo", scroll);
  HTMLElement.prototype.scrollTo = scroll;
});
afterEach(() => {
  cleanup();
  observers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  scroll.mockClear();
  earlier.mockClear();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
});

function anchors() {
  return [...document.querySelectorAll("[data-turn-anchor]")];
}
function resize(next: number) {
  width = next;
  act(() => {
    for (const callback of observers) callback([], {} as ResizeObserver);
  });
}
function event(
  id: string,
  kind: ConversationEvent["kind"],
  content: string,
  turn = id,
): ConversationEvent {
  return { id, kind, content, turn_id: turn, attachment_count: 0, truncated: false };
}

const report = (reportFixture.events as unknown as ConversationEvent[]).filter(
  (item) => item.id === "turn-ended-completed" || item.id === "turn-ended-cancelled",
);
const first = event("user-1", "user-message", "Could you check this?");
const response = event(
  "reply",
  "agent-message",
  "## Fixed **two** [tests](https://example.test/details) in ui_index_test.",
  first.id,
);
const hiddenProgress = {
  ...event("progress", "agent-message", "Unrelated progress", first.id),
  message_phase: "commentary" as const,
};
const last = {
  ...event("file-user", "user-message", ""),
  attachment_count: 1,
  attachments: [
    {
      name: "trace.json",
      kind: "file",
      mimeType: "application/json",
      size: 128,
      available: true,
    } satisfies ConversationSentAttachment,
  ],
};
const history = [
  event("orphan", "agent-message", "Previous reply outside this page"),
  first,
  hiddenProgress,
  response,
  ...report,
  event("report-reply", "agent-message", "I reviewed the Worker reports."),
  last,
];

function detail(events: ConversationEvent[], layout: "desktop" | "web" = "desktop") {
  const viewportRef = createRef<HTMLElement>();
  const content = (
    <SessionDetail
      layout={layout}
      sessionId="session"
      locale="en-US"
      labels={{
        process: "Process",
        tools: "tools",
        failed: "Failed",
        attachments: "Attachments",
        truncated: "Truncated",
        unknownTool: "Tool",
        loading: "Loading",
        warnings: "Warnings",
        earlier: "Load earlier messages",
      }}
      jumpLabel="Jump to latest"
      viewportRef={viewportRef}
      history={{ page: { events, next_cursor: "earlier", warnings: [] }, loadEarlier: earlier }}
      composer={<textarea aria-label="Message" />}
    />
  );
  return { ...render(content), viewportRef };
}

describe("loaded session index", () => {
  it("adapts to the reader's width, short sessions and touch-only Web", () => {
    const desktop = detail(history);
    expect(screen.getByRole("navigation", { name: label })).toBeInTheDocument();
    resize(919);
    expect(screen.queryByRole("navigation", { name: label })).toBeNull();
    desktop.unmount();

    resize(920);
    const short = detail([first, response, last]);
    expect(screen.queryByRole("navigation", { name: label })).toBeNull();
    short.unmount();

    finePointer = false;
    const touch = detail(history, "web");
    expect(screen.queryByRole("navigation", { name: label })).toBeNull();
    touch.unmount();
    finePointer = true;
    const mouseWeb = detail(history, "web");
    expect(screen.getByRole("navigation", { name: label })).toBeInTheDocument();
    mouseWeb.unmount();

    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    detail(history, "web");
    expect(screen.queryByRole("navigation", { name: label })).toBeNull();
  });

  it("keeps the index visible in a short reader above a tall composer", () => {
    readerHeight = 300;
    composerHeight = 220;
    const { container, viewportRef } = detail(history);
    expect(viewportRef.current).not.toContainElement(container.querySelector(".reader-composer"));
    expect(screen.getByRole("navigation", { name: label })).toBeVisible();
  });

  it("uses the full reader height for the index with a separate composer", () => {
    readerHeight = 600;
    composerHeight = 150;
    const { container } = detail(history, "web");
    expect(container.querySelector(".session-index-layer")).toHaveStyle({ height: "600px" });
  });

  it("indexes loaded user messages and the Worker report group, with bounded plain previews", () => {
    vi.useFakeTimers();
    const { container } = detail(history);
    const rail = within(screen.getByRole("navigation", { name: label }));
    expect(rail.getAllByRole("button")).toHaveLength(4);
    expect(container.querySelectorAll('[data-kind="report"]')).toHaveLength(1);
    expect(rail.getByRole("button", { name: "trace.json" })).toBeInTheDocument();
    const turn = rail.getByRole("button", { name: "Could you check this?" });
    fireEvent.mouseEnter(turn);
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
    act(() => vi.advanceTimersByTime(80));
    expect(container.querySelector("[data-session-index-preview]")?.textContent).toBe(
      "Could you check this?Fixed two tests in ui_index_test.",
    );
    fireEvent.mouseEnter(rail.getByRole("button", { name: /Worker A · 2 Worker reports/ }));
    expect(container.querySelector("[data-session-index-preview]")?.textContent).toBe(
      "Worker A · 2 Worker reportsI reviewed the Worker reports.",
    );
    fireEvent.mouseEnter(rail.getByRole("button", { name: "trace.json" }));
    expect(container.querySelector("[data-session-index-preview]")?.textContent).toBe("trace.json");
    fireEvent.mouseLeave(screen.getByRole("navigation", { name: label }));
    act(() => vi.advanceTimersByTime(120));
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
  });

  it("rests user and Worker report lines at one length, told apart only by ink", () => {
    expect(restingWidths()).toEqual([".session-index-line { width: var(--index-line, 8px) }"]);
    const { container } = detail(history);
    const lines = [...container.querySelectorAll(".session-index-line")];
    expect(new Set(lines.map((line) => line.getAttribute("data-kind")))).toEqual(
      new Set(["user", "report"]),
    );
    expect(lines.filter((line) => line.hasAttribute("data-distance"))).toEqual([]);
  });

  it("drops the hover ripple as soon as the pointer leaves the index", () => {
    vi.useFakeTimers();
    const { container } = detail(history);
    const nav = screen.getByRole("navigation", { name: label });
    const turn = within(nav).getByRole("button", { name: "Could you check this?" });
    fireEvent.mouseEnter(turn);
    act(() => vi.advanceTimersByTime(80));
    expect(turn.querySelector(".session-index-line")).toHaveAttribute("data-distance", "0");
    expect(container.querySelectorAll("[data-distance]").length).toBeGreaterThan(1);

    fireEvent.mouseLeave(nav);
    expect(container.querySelectorAll("[data-distance]")).toHaveLength(0);
    expect(container.querySelector("[data-session-index-preview]")).not.toBeNull();
    act(() => vi.advanceTimersByTime(120));
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
    expect(container.querySelectorAll("[data-distance]")).toHaveLength(0);
  });

  it("keeps the hover on the previewed line while the pointer is on its preview", () => {
    vi.useFakeTimers();
    const { container } = detail(history);
    const nav = screen.getByRole("navigation", { name: label });
    const turn = within(nav).getByRole("button", { name: "Could you check this?" });
    fireEvent.mouseEnter(turn);
    act(() => vi.advanceTimersByTime(80));
    fireEvent.mouseLeave(nav);
    const card = container.querySelector("[data-session-index-preview]")!;
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(500));
    expect(container.querySelector("[data-session-index-preview]")).not.toBeNull();
    expect(turn.querySelector(".session-index-line")).toHaveAttribute("data-distance", "0");
    expect(container.querySelectorAll("[data-distance]").length).toBeGreaterThan(1);

    fireEvent.mouseLeave(card);
    expect(container.querySelectorAll("[data-distance]")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(120));
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
  });

  it("closes a lingering preview on Escape at once", () => {
    vi.useFakeTimers();
    const { container } = detail(history);
    const nav = screen.getByRole("navigation", { name: label });
    const turn = within(nav).getByRole("button", { name: "Could you check this?" });
    fireEvent.mouseEnter(turn);
    act(() => vi.advanceTimersByTime(80));
    fireEvent.mouseLeave(nav);
    act(() => vi.advanceTimersByTime(60));
    expect(container.querySelector("[data-session-index-preview]")).not.toBeNull();
    fireEvent.keyDown(turn, { key: "Escape" });
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
  });

  it("jumps to a loaded turn without paging and loads earlier only from that button", () => {
    const { viewportRef } = detail(history);
    const rail = within(screen.getByRole("navigation", { name: label }));
    const firstTurn = rail.getByRole("button", { name: "Could you check this?" });
    expect(earlier).not.toHaveBeenCalled();
    const viewport = viewportRef.current!;
    viewport.scrollTop = 500;
    fireEvent.scroll(viewport);
    fireEvent.click(firstTurn);
    expect(scroll).toHaveBeenCalledWith({ top: 576, behavior: "smooth" });
    expect(firstTurn).toHaveAttribute("aria-current", "location");
    viewport.scrollTop = 76;
    fireEvent.scroll(viewport);
    expect(earlier).not.toHaveBeenCalled();
    fireEvent.click(rail.getByRole("button", { name: "Load earlier messages" }));
    expect(earlier).toHaveBeenCalledOnce();
  });

  it("keeps one keyboard tab stop and a bounded window for 1,000 loaded turns", () => {
    reduceMotion = true;
    const entries: SessionIndexEntry[] = Array.from({ length: 1000 }, (_, index) => ({
      id: String(index),
      anchorId: String(index),
      kind: "user",
      title: "User " + (index + 1),
      reply: "Reply",
    }));
    function Fixture() {
      const [reader, setReader] = useState<HTMLDivElement | null>(null);
      return (
        <div ref={setReader}>
          <div className="reader-content">
            {entries.map(({ id }) => (
              <article key={id} data-turn-anchor={id} />
            ))}
          </div>
          {reader && (
            <SessionIndexRail
              host={{
                reader: { current: reader },
                layout: "desktop",
                onNavigate: vi.fn(),
              }}
              entries={entries}
              locale="en-US"
              earlierLabel="Load earlier messages"
              loadingEarlier={false}
            />
          )}
        </div>
      );
    }
    const { container } = render(<Fixture />);
    const rail = screen.getByRole("navigation", { name: label });
    expect(within(rail).getAllByRole("button").length).toBeLessThanOrEqual(64);
    const tabs = () => rail.querySelectorAll('button[tabindex="0"]');
    expect(tabs()).toHaveLength(1);
    act(() => (tabs()[0] as HTMLElement).focus());
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toHaveAccessibleName("User 1000");
    expect(container.querySelector("[data-session-index-preview]")).toHaveTextContent("User 1000");
    expect(rail.querySelectorAll("[data-distance]").length).toBe(1);
    fireEvent.click(document.activeElement!);
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: "auto" }));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toHaveAccessibleName("User 1");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toHaveAccessibleName("User 2");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toHaveAccessibleName("User 1");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(container.querySelector("[data-session-index-preview]")).toBeNull();
    expect(tabs()).toHaveLength(1);
  });

  it("shows the resolved Worker conversation title (with disambiguator when colliding) in index rail hover previews", () => {
    vi.useFakeTimers();
    const singleReport = report[0]!;
    const workerSessionId = singleReport.worker_reports!.parts[0]!.workerSessionId;
    const eventsWithSingle = [
      first,
      response,
      {
        ...singleReport,
        worker_reports: {
          ...singleReport.worker_reports!,
          parts: [
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "sess-index-8f2a",
              workerRoleLabel: undefined,
            },
          ],
        },
      },
      event("report-reply", "agent-message", "Reviewed."),
      last,
    ];
    const viewportRef = createRef<HTMLElement>();
    const { container, rerender } = render(
      <WorkerDisplayNameProvider
        leadId="session"
        untitled="Untitled session"
        sessions={[
          {
            id: "sess-index-8f2a",
            title: "Auth token refactor",
            orchestration: { role: "worker", leadId: "session", name: "worker-1" },
          },
          { id: workerSessionId, title: "Other worker" },
        ]}
      >
        <SessionDetail
          layout="desktop"
          sessionId="session"
          locale="en-US"
          labels={{
            process: "Process",
            tools: "tools",
            failed: "Failed",
            attachments: "Attachments",
            truncated: "Truncated",
            unknownTool: "Tool",
            loading: "Loading",
            warnings: "Warnings",
            earlier: "Load earlier messages",
          }}
          jumpLabel="Jump to latest"
          viewportRef={viewportRef}
          history={{
            page: { events: eventsWithSingle, next_cursor: "earlier", warnings: [] },
            loadEarlier: earlier,
          }}
          composer={<textarea aria-label="Message" />}
        />
      </WorkerDisplayNameProvider>,
    );
    const rail = within(screen.getByRole("navigation", { name: label }));
    const reportButton = rail.getByRole("button", { name: "Auth token refactor · Completed" });
    fireEvent.mouseEnter(reportButton);
    act(() => vi.advanceTimersByTime(80));
    expect(container.querySelector("[data-session-index-preview]")?.textContent).toBe(
      "Auth token refactor · CompletedReviewed.",
    );

    // Two untitled teammates without known role for the second member -> no speculative suffix.
    rerender(
      <WorkerDisplayNameProvider
        leadId="session"
        untitled="Untitled session"
        sessions={[
          {
            id: "sess-index-8f2a",
            title: "",
            orchestration: { role: "worker", leadId: "session", name: "worker-1" },
          },
          {
            id: "sess-index-1c3d",
            title: "",
            orchestration: { role: "worker", leadId: "session", name: "worker-2" },
          },
        ]}
      >
        <SessionDetail
          layout="desktop"
          sessionId="session"
          locale="en-US"
          labels={{
            process: "Process",
            tools: "tools",
            failed: "Failed",
            attachments: "Attachments",
            truncated: "Truncated",
            unknownTool: "Tool",
            loading: "Loading",
            warnings: "Warnings",
            earlier: "Load earlier messages",
          }}
          jumpLabel="Jump to latest"
          viewportRef={viewportRef}
          history={{
            page: { events: eventsWithSingle, next_cursor: "earlier", warnings: [] },
            loadEarlier: earlier,
          }}
          composer={<textarea aria-label="Message" />}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(rail.getByRole("button", { name: "Untitled session · Completed" })).toBeInTheDocument();

    // Once panel data confirms both untitled teammates have no role -> index hover includes disambiguator suffix.
    rerender(
      <WorkerDisplayNameProvider
        leadId="session"
        untitled="Untitled session"
        sessions={[
          {
            id: "sess-index-8f2a",
            title: "",
            orchestration: { role: "worker", leadId: "session", name: "worker-1" },
          },
          {
            id: "sess-index-1c3d",
            title: "",
            orchestration: { role: "worker", leadId: "session", name: "worker-2" },
          },
        ]}
        panelWorkers={[
          { sessionId: "sess-index-8f2a", roleLabel: null },
          { sessionId: "sess-index-1c3d", roleLabel: null },
        ]}
      >
        <SessionDetail
          layout="desktop"
          sessionId="session"
          locale="en-US"
          labels={{
            process: "Process",
            tools: "tools",
            failed: "Failed",
            attachments: "Attachments",
            truncated: "Truncated",
            unknownTool: "Tool",
            loading: "Loading",
            warnings: "Warnings",
            earlier: "Load earlier messages",
          }}
          jumpLabel="Jump to latest"
          viewportRef={viewportRef}
          history={{
            page: { events: eventsWithSingle, next_cursor: "earlier", warnings: [] },
            loadEarlier: earlier,
          }}
          composer={<textarea aria-label="Message" />}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(
      rail.getByRole("button", { name: "Untitled session · 8f2a · Completed" }),
    ).toBeInTheDocument();

    // Unauthorized entries across separate batches keep plain worker-1 in the index rail without leaking ID fragments.
    const unauthEvents: ConversationEvent[] = [
      first,
      {
        ...singleReport,
        id: "unauth-report-1",
        worker_reports: {
          reportId: "unauth-1",
          parts: [
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "missing-12aa",
              workerName: "worker-1",
              workerRoleLabel: undefined,
            },
          ],
        },
      },
      event("mid-reply", "agent-message", "Between reports."),
      {
        ...singleReport,
        id: "unauth-report-2",
        worker_reports: {
          reportId: "unauth-2",
          parts: [
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "missing-41bb",
              workerName: "worker-1",
              workerRoleLabel: undefined,
            },
          ],
        },
      },
      last,
    ];
    rerender(
      <WorkerDisplayNameProvider leadId="session" untitled="Untitled session" sessions={[]}>
        <SessionDetail
          layout="desktop"
          sessionId="session"
          locale="en-US"
          labels={{
            process: "Process",
            tools: "tools",
            failed: "Failed",
            attachments: "Attachments",
            truncated: "Truncated",
            unknownTool: "Tool",
            loading: "Loading",
            warnings: "Warnings",
            earlier: "Load earlier messages",
          }}
          jumpLabel="Jump to latest"
          viewportRef={viewportRef}
          history={{
            page: { events: unauthEvents, next_cursor: "earlier", warnings: [] },
            loadEarlier: earlier,
          }}
          composer={<textarea aria-label="Message" />}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(rail.getAllByRole("button", { name: "worker-1 · Completed" })).toHaveLength(2);
    expect(rail.queryByRole("button", { name: /12aa|41bb/ })).not.toBeInTheDocument();

    // Batched index heading compares only within the same batch, ignoring same-title team members outside it.
    const batchedWithOutsideTeamPeer: ConversationEvent[] = [
      first,
      {
        ...singleReport,
        id: "batched-report-1",
        worker_reports: {
          reportId: "batch-1",
          parts: [
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "team-batch-1111",
              workerName: "worker-1",
              workerRoleLabel: "Backend",
            },
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "team-batch-2222",
              workerName: "worker-2",
              workerRoleLabel: "Frontend",
            },
          ],
        },
      },
      event("lead-between-batch", "agent-message", "Checking outside peer."),
      {
        ...singleReport,
        id: "outside-team-peer",
        worker_reports: {
          reportId: "outside-1",
          parts: [
            {
              ...singleReport.worker_reports!.parts[0]!,
              workerSessionId: "team-outside-3333",
              workerName: "worker-3",
              workerRoleLabel: "Backend",
            },
          ],
        },
      },
      last,
    ];
    rerender(
      <WorkerDisplayNameProvider
        leadId="session"
        untitled="Untitled session"
        sessions={[
          {
            id: "team-batch-1111",
            title: "Code review",
            orchestration: { role: "worker", leadId: "session", name: "worker-1" },
          },
          {
            id: "team-batch-2222",
            title: "Frontend delivery",
            orchestration: { role: "worker", leadId: "session", name: "worker-2" },
          },
          {
            id: "team-outside-3333",
            title: "Code review",
            orchestration: { role: "worker", leadId: "session", name: "worker-3" },
          },
        ]}
      >
        <SessionDetail
          layout="desktop"
          sessionId="session"
          locale="en-US"
          labels={{
            process: "Process",
            tools: "tools",
            failed: "Failed",
            attachments: "Attachments",
            truncated: "Truncated",
            unknownTool: "Tool",
            loading: "Loading",
            warnings: "Warnings",
            earlier: "Load earlier messages",
          }}
          jumpLabel="Jump to latest"
          viewportRef={viewportRef}
          history={{
            page: { events: batchedWithOutsideTeamPeer, next_cursor: "earlier", warnings: [] },
            loadEarlier: earlier,
          }}
          composer={<textarea aria-label="Message" />}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(
      rail.getByRole("button", { name: "Code review · 2 Worker reports" }),
    ).toBeInTheDocument();
    expect(
      rail.getByRole("button", { name: "Code review · 3333 · Completed" }),
    ).toBeInTheDocument();
    expect(rail.queryByRole("button", { name: /Code review · 1111/ })).not.toBeInTheDocument();
  });
});
