// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationWords } from "@/core/i18n";
import { SessionReader } from "./desktop-session-reader";
import { useSession } from "../../desktop-session-context";
import {
  SessionActivitiesProvider,
  SessionActivityButton,
  SessionPanelsContext,
  UserTodoProvider,
  useUserTodos,
  webLayoutCopy,
  type TranscriptReadingPosition,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { contextUsageCopy } from "@agentkib/session-ui";
import { WebClient, type ArtifactEntry, type ConversationEvent } from "@agentkib/web-client";

vi.mock("../../desktop-session-context", () => ({ useSession: vi.fn() }));
vi.mock("./desktop-session-operations", () => ({ DesktopSessionOperations: () => null }));

type Session = ReturnType<typeof useSession>;
let state: Session;
let viewportHeight: number;
let contentHeight: number;
let composerHeight: number;
let frameId: number;
let frames: Map<number, FrameRequestCallback>;
let observers: Set<TestResizeObserver>;
let positions: WeakMap<Element, number>;

class TestResizeObserver implements ResizeObserver {
  targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    observers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    observers.delete(this);
  }
}

const item = (
  id: string,
  content: string,
  kind: ConversationEvent["kind"] = "agent-message",
): ConversationEvent => ({
  id,
  kind,
  content,
  attachment_count: 0,
  truncated: false,
});

function flushFrames() {
  act(() => {
    for (let round = 0; frames.size && round < 20; round++) {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    }
  });
  expect(frames.size).toBe(0);
}

function resize() {
  act(() => {
    for (const observer of [...observers]) {
      const entries = [...observer.targets].map((target) => ({
        target,
        contentRect: target.getBoundingClientRect(),
      })) as ResizeObserverEntry[];
      observer.callback(entries, observer);
    }
  });
  flushFrames();
}

function reader() {
  const view = render(<SessionReader />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  flushFrames();
  return { ...view, viewport, update: () => view.rerender(<SessionReader />) };
}

function reply(content = "Native reply") {
  state = {
    ...state,
    pendingSend: undefined,
    liveContentVersion: (state.liveContentVersion ?? 0) + 1,
    page: { ...state.page!, events: [...state.page!.events, item("reply", content)] },
  } as Session;
}

beforeEach(() => {
  viewportHeight = 400;
  contentHeight = 1000;
  composerHeight = 80;
  frameId = 0;
  frames = new Map();
  observers = new Set();
  positions = new WeakMap();
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, 0, this.classList.contains("reader-composer") ? composerHeight : 0);
  });
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => frames.delete(id)),
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("reader-scroll") ? viewportHeight : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("reader-scroll") ? contentHeight : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return positions.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
    this: Element,
    next: number,
  ) {
    positions.set(this, Math.max(0, Math.min(next, contentHeight - viewportHeight)));
  });
  state = {
    selected: "session",
    current: { id: "session", agent: "codex" },
    locale: "en-US",
    t: conversationWords("en-US"),
    access: { protocolVersion: 2, experimentalEnabled: false },
    page: { events: [item("initial", "Earlier reply")], warnings: [], next_cursor: null },
    live: { sessionId: "session", status: "idle", revision: 1, sendEnabled: true, approvals: [] },
    liveContentVersion: 1,
    online: true,
    controlReady: true,
    busy: false,
    canSend: false,
    canStop: false,
    message: "Saved draft",
    setMessage: vi.fn(),
    scroll: { current: null },
    setModal: vi.fn(),
    control: vi.fn(),
    earlier: vi.fn(),
  } as unknown as Session;
  vi.mocked(useSession).mockImplementation(() => state);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["en-US", "Codex could not start the turn."],
  ["zh-CN", "Codex 无法开始本轮。"],
  ["zh-Hant", "Codex 無法開始這一輪。"],
  ["ja-JP", "Codex がターンを開始できませんでした。"],
] as const)("shows Codex's start rejection in the %s reader", (locale, label) => {
  const message = "The selected model is unavailable for this account.";
  state = {
    ...state,
    locale,
    t: conversationWords(locale),
    notice: "notDispatched",
    noticeReason: undefined,
    noticeSource: "send",
    live: {
      ...state.live!,
      turnStartError: { reason: "codex-turn-start-rejected", message },
    },
  };
  const view = reader();
  expect(screen.getByText(`${label} ${message}`)).toBeVisible();
  state = { ...state, notice: undefined, live: { ...state.live!, turnStartError: null } };
  view.update();
  expect(screen.queryByText(message, { exact: false })).not.toBeInTheDocument();
});

it("updates activities for the displayed session without showing another session's activity", () => {
  const activity = {
    id: "review",
    kind: "subagent",
    title: "Review changes",
    status: "running",
  } as const;
  const content = () => (
    <SessionActivitiesProvider session={state}>
      <SessionActivityButton
        Button={Button}
        sessionId={state.selected}
        locale={state.locale}
        capabilities={{
          kinds: ["subagent"],
          canOpenSubagentHistory: false,
          canStopIndividually: false,
        }}
        live={state.live}
      />
      <SessionReader />
    </SessionActivitiesProvider>
  );
  const view = render(content());
  expect(screen.queryByRole("dialog", { name: "Session activities" })).toBeNull();

  state = { ...state, live: { ...state.live!, activities: [activity] } };
  view.rerender(content());
  const activityButton = screen.getByRole("button", { name: "Session activities" });
  expect(activityButton).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("dialog", { name: "Session activities" })).toBeNull();
  fireEvent.click(activityButton);
  const panel = screen.getByRole("dialog", { name: "Session activities" });
  expect(view.container.querySelector("section.reader-scroll")).not.toContainElement(panel);
  expect(screen.getByText(activity.title)).toBeInTheDocument();
  expect(screen.getByLabelText("Running")).toBeInTheDocument();

  state = {
    ...state,
    live: { ...state.live!, activities: [{ ...activity, status: "completed" }] },
  };
  view.rerender(content());
  expect(screen.getByText("Completed")).toBeInTheDocument();

  state = { ...state, live: { ...state.live!, sessionId: "another-session" } };
  view.rerender(content());
  expect(screen.queryByText(activity.title)).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "Session activities" })).toBeNull();
});

it("opens a transcript file in place of the selected activity output", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1280px)",
    addEventListener() {},
    removeEventListener() {},
  }));
  const output = {
    id: "activity-output",
    name: "activity.txt",
    kind: "file",
    mime: "text/plain",
    size: 10,
    modifiedAt: "2026-12-01T00:00:00Z",
    revision: "activity-1",
    previewKind: "text",
  } satisfies ArtifactEntry;
  const referenced = { ...output, id: "reference", name: "report.txt", revision: "report-1" };
  const client = new WebClient();
  const request = vi.spyOn(client, "request").mockImplementation(async (path) => {
    if (path === "files/workspaces") return { workspaces: [{ id: "workspace", name: "Project" }] };
    if (path.startsWith("artifacts/resolve?")) return { artifact: referenced };
    if (path.startsWith("artifacts?")) return { artifacts: [output] };
    if (path.startsWith("files/text?"))
      return { text: path.includes("artifactId=reference") ? "Referenced file" : "Activity file" };
    throw new Error(`Unexpected request: ${path}`);
  });
  state = {
    ...state,
    client,
    access: {
      ...state.access!,
      status: "approved",
      device: { ...state.access?.device, files: true },
    },
    current: { ...state.current!, availability: "readable", workspace_id: "workspace" },
    page: { ...state.page!, events: [item("path", "Report: \`src/report.txt\`")] },
  } as Session;
  function ReaderWithPanels() {
    const [filesOpen, setFilesOpen] = useState(false);
    return (
      <SessionActivitiesProvider session={state}>
        <SessionPanelsContext
          value={{ filesOpen, setFilesOpen, actionsOpen: false, setActionsOpen: vi.fn() }}
        >
          <SessionActivityButton Button={Button} sessionId={state.selected} locale={state.locale} />
          <SessionReader />
        </SessionPanelsContext>
      </SessionActivitiesProvider>
    );
  }

  await act(async () => {
    render(<ReaderWithPanels />);
  });
  fireEvent.click(screen.getByRole("button", { name: "Session activities" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "activity.txt" }));
  });
  expect(screen.getByText("Activity file")).toBeVisible();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "src/report.txt" }));
  });
  expect(screen.queryByText("Activity file")).not.toBeInTheDocument();
  expect(screen.getByText("Referenced file")).toBeVisible();
  expect(request).toHaveBeenCalledWith(
    "artifacts/resolve?workspaceId=workspace&sessionId=session&reference=src%2Freport.txt",
    undefined,
    expect.any(AbortSignal),
  );
});

it.each(["live-first", "history-first"])(
  "renders the persisted terminal reply once when projection overlaps (%s)",
  (order) => {
    const nativeTurnId = "native-prompt";
    const text = "One native assistant response";
    const history = {
      ...state.page!,
      events: [
        ...state.page!.events,
        { ...item("native-user", "Question", "user-message"), turn_id: nativeTurnId },
        { ...item("native-assistant", text), turn_id: nativeTurnId },
      ],
    };
    const live = {
      ...state.live!,
      executionMode: "claude-follower",
      executionLocation: "terminal",
      status: "running",
      turnId: "bridge-turn",
      transcriptTurnId: nativeTurnId,
      streamText: text,
    } satisfies Session["live"];
    state = {
      ...state,
      current: { ...state.current!, agent: "claude-code" },
      page: order === "history-first" ? history : state.page,
      live: order === "live-first" ? live : state.live,
    };
    const view = reader();
    expect(screen.getAllByText(text)).toHaveLength(1);
    state = { ...state, page: history, live };
    view.update();

    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(view.container.querySelector('[data-event-id="native-assistant"]')).toBeTruthy();
    expect(view.container.querySelector('[data-event-id^="session-live:"]')).toBeNull();
    // Live can be ahead of the saved transcript or replay a shorter preview.
    state = { ...state, live: { ...live, streamText: text + " Still streaming" } };
    view.update();
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getByText("Still streaming")).toBeVisible();
    expect(
      view.container.querySelector('[data-event-id="session-live:native-prompt"]'),
    ).toBeTruthy();

    state = { ...state, live: { ...live, streamText: "One native" } };
    view.update();
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(view.container.querySelector('[data-event-id^="session-live:"]')).toBeNull();

    state = { ...state, live: { ...live, transcriptTurnId: "another-prompt" } };
    view.update();
    expect(screen.getAllByText(text)).toHaveLength(2);
  },
);

it("keeps unproved managed output out of the transcript when block projection is advertised", () => {
  const text = "A synthetic preview without a block identity";
  state = {
    ...state,
    current: { ...state.current!, agent: "claude-code" },
    live: {
      ...state.live!,
      status: "running",
      turnId: "managed-turn",
      executionMode: "claude-managed",
      executionLocation: "agentkib",
      blockIdentityProjection: true,
      streamText: text,
    },
  };
  const view = reader();
  expect(screen.queryByText(text)).toBeNull();
  expect(view.container.querySelector('[data-event-id^="session-live:"]')).toBeNull();

  state = {
    ...state,
    page: {
      ...state.page!,
      events: [...state.page!.events, { ...item("native-reply", text), turn_id: "managed-turn" }],
    },
  };
  view.update();
  expect(screen.getAllByText(text)).toHaveLength(1);
  expect(view.container.querySelector('[data-event-id="native-reply"]')).toBeTruthy();

  // A state patch after handover can retain the optional flag from the old mode.
  state = {
    ...state,
    live: {
      ...state.live!,
      executionMode: "claude-follower",
      executionLocation: "terminal",
      transcriptTurnId: "terminal-turn",
      streamText: "Fresh synthetic terminal output",
    },
  };
  view.update();
  expect(screen.getByText("Fresh synthetic terminal output")).toBeVisible();
});

it.each([
  ["takeover-unconfirmed", "Confirming takeover"],
  ["handback-unconfirmed", "Confirming return"],
  ["writer-unconfirmed", "In use"],
  [null, "Writes locked"],
] as const)(
  "keeps the %s write fence at the send position when no recovery is available",
  (reason, label) => {
    state.current = { ...state.current!, agent: "claude-code", availability: "readable" };
    state.access = {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { accessMode: "full", send: true, manage: true },
    } as Session["access"];
    state.client = {} as Session["client"];
    state.capabilities = {
      sessionId: "session",
      executionMode: "claude-managed",
      status: "outcome-unknown",
      features: { send: { available: false } },
    };
    state.live = {
      ...state.live!,
      executionMode: "claude-managed",
      status: "outcome-unknown",
      sendEnabled: false,
      state: reason
        ? ({ lease: { state: "pending", reason } } as NonNullable<
            NonNullable<Session["live"]>["state"]
          >)
        : undefined,
    };
    const view = reader();
    const form = () => view.container.querySelector('[data-slot="session-composer"]');
    expect(form()?.querySelector('[data-slot="composer-primary-status"]')).toHaveTextContent(label);
    expect(form()?.querySelector('[data-slot="composer-primary-action"]')).toBeNull();
    expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();
    state = {
      ...state,
      live: { ...state.live, status: "idle", sendEnabled: true, state: undefined },
      canSend: true,
    };
    view.update();
    expect(form()?.querySelector('[data-slot="composer-primary-status"]')).toBeNull();
    expect(form()?.querySelector('[data-slot="composer-primary-action"]')).toBeEnabled();
  },
);

it("replaces only the matching pending terminal input after the send boundary", () => {
  const text = "Repeat this prompt";
  state = {
    ...state,
    current: { ...state.current!, agent: "claude-code" },
    live: { ...state.live!, executionMode: "claude-follower", executionLocation: "terminal" },
    page: {
      ...state.page!,
      events: [
        { ...item("previous-input", text, "user-message"), turn_id: "previous-input" },
        ...state.page!.events,
      ],
    },
    pendingSend: { sessionId: "session", text, afterEventId: "initial" },
  };
  const view = reader();
  expect(screen.getAllByText(text)).toHaveLength(2);
  expect(view.container.querySelector('[data-event-id="session-pending:user"]')).toBeTruthy();

  state = {
    ...state,
    page: {
      ...state.page!,
      events: [
        ...state.page!.events,
        { ...item("new-input", text, "user-message"), turn_id: "new-input" },
      ],
    },
  };
  view.update();
  expect(screen.getAllByText(text)).toHaveLength(2);
  expect(view.container.querySelector('[data-event-id="session-pending:user"]')).toBeNull();
  expect(view.container.querySelector('[data-event-id="new-input"]')).toBeTruthy();
});

describe("reader follows user intent across transcript and viewport layout", () => {
  it("keeps following a pending row and its native replacement despite layout scroll events", () => {
    const view = reader();
    expect(view.viewport.scrollTop).toBe(600);
    contentHeight = 1160;
    state = {
      ...state,
      pendingSend: { sessionId: "session", text: "My pending message", afterEventId: "initial" },
    };
    view.update();
    expect(screen.getByText("My pending message")).toBeInTheDocument();
    flushFrames();
    expect(view.viewport.scrollTop).toBe(760);

    // Browser anchoring/layout can emit scroll without a wheel, touch, key, or
    // scrollbar gesture. Its new gap must not revoke the existing follow intent.
    contentHeight = 1360;
    fireEvent.scroll(view.viewport);
    state = {
      ...state,
      page: {
        ...state.page!,
        events: [...state.page!.events, item("native-user", "My pending message", "user-message")],
      },
    } as Session;
    reply();
    view.update();
    resize();
    expect(view.viewport.scrollTop).toBe(960);
    expect(screen.getAllByText("My pending message")).toHaveLength(1);
    expect(screen.getByText("Native reply")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest }),
    ).not.toBeInTheDocument();
  });

  it("stays at the bottom when only the composer changes the viewport height", () => {
    const view = reader();
    viewportHeight = 280;
    fireEvent.scroll(view.viewport);
    resize();
    expect(view.viewport.scrollTop).toBe(720);
    expect(state.control).not.toHaveBeenCalled();
  });

  it("keeps the latest result visible when a growing composer shrinks the transcript viewport", () => {
    const view = reader();
    expect(view.viewport).not.toContainElement(view.container.querySelector(".reader-composer"));
    composerHeight = 200;
    viewportHeight = 280;
    resize();
    expect(view.viewport.scrollTop).toBe(720);
    expect(state.control).not.toHaveBeenCalled();
  });

  it("preserves an older reading position while typing and new output arrives", () => {
    state.access = {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { accessMode: "full", send: true, manage: true },
    } as Session["access"];
    state.client = {} as Session["client"];
    const view = reader();
    fireEvent.wheel(view.viewport, { deltaY: -200 });
    view.viewport.scrollTop = 200;
    fireEvent.scroll(view.viewport);

    const editor = screen.getByRole("textbox", { name: state.t.message });
    // Chromium can scroll an ancestor to reveal the caret in a sticky descendant.
    expect(view.viewport).not.toContainElement(editor);
    fireEvent.change(editor, { target: { value: "Draft\nSecond line" } });
    expect(state.setMessage).toHaveBeenCalledWith("Draft\nSecond line");
    composerHeight = 200;
    viewportHeight = 280;
    contentHeight = 1300;
    reply();
    view.update();
    resize();
    expect(view.viewport.scrollTop).toBe(200);
    expect(screen.getByText("Native reply")).toBeVisible();
    expect(screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest })).toBeVisible();
  });

  it("preserves a deliberate upward read and resumes when returning to latest", () => {
    const view = reader();
    fireEvent.wheel(view.viewport, { deltaY: -200 });
    view.viewport.scrollTop = 200;
    fireEvent.scroll(view.viewport);
    contentHeight = 1300;
    reply();
    view.update();
    resize();
    expect(view.viewport.scrollTop).toBe(200);
    const latest = screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest });
    expect(latest).toBeVisible();
    fireEvent.click(latest);
    flushFrames();
    expect(view.viewport.scrollTop).toBe(900);
    expect(
      screen.queryByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest }),
    ).not.toBeInTheDocument();
    contentHeight = 1500;
    resize();
    expect(view.viewport.scrollTop).toBe(1100);
  });

  it("shows an icon-only bottom control for older content without waiting for new messages", () => {
    const view = reader();
    view.viewport.scrollTop = 450;
    fireEvent.scroll(view.viewport);
    const bottom = screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest });
    expect(bottom).toBeVisible();
    expect(bottom.textContent).toBe("");
    expect(screen.queryByText(webLayoutCopy["en-US"].jumpToLatest)).not.toBeInTheDocument();
    fireEvent.click(bottom);
    flushFrames();
    expect(view.viewport.scrollTop).toBe(600);
    expect(
      screen.queryByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest }),
    ).not.toBeInTheDocument();
  });

  it("does not pull an older reading position down for a new local pending message", () => {
    const view = reader();
    fireEvent.wheel(view.viewport, { deltaY: -200 });
    view.viewport.scrollTop = 200;
    fireEvent.scroll(view.viewport);
    contentHeight = 1200;
    state = {
      ...state,
      pendingSend: { sessionId: "session", text: "Send while reading", afterEventId: "initial" },
    };
    view.update();
    resize();
    expect(view.viewport.scrollTop).toBe(200);
    expect(screen.getByText("Send while reading")).toBeInTheDocument();
  });

  it("keeps the earlier-history anchor after prepend and later layout changes", async () => {
    let view!: ReturnType<typeof reader>;
    const loadEarlier = vi.fn(async () => {
      contentHeight += 300;
      state = {
        ...state,
        page: {
          ...state.page!,
          events: [item("older", "Older page"), ...state.page!.events],
          next_cursor: undefined,
        },
      } as Session;
      view.update();
      // The controller restores the prepended page's existing message anchor.
      view.viewport.scrollTop = 300;
      fireEvent.scroll(view.viewport);
    });
    state = { ...state, page: { ...state.page!, next_cursor: "older" }, earlier: loadEarlier };
    view = reader();
    expect(screen.queryByRole("button", { name: state.t.earlier })).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.wheel(view.viewport, { deltaY: -600 });
      view.viewport.scrollTop = 0;
      fireEvent.scroll(view.viewport);
    });
    resize();
    expect(loadEarlier).toHaveBeenCalledOnce();
    expect(screen.getByText("Older page")).toBeInTheDocument();
    expect(view.viewport.scrollTop).toBe(300);
    expect(
      screen.queryByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest }),
    ).toBeVisible();
  });

  it("anchors to bottom synchronously on first mount and auto-loads earlier once near top", async () => {
    const loadEarlier = vi.fn(async () => {});
    state = {
      ...state,
      page: { ...state.page!, next_cursor: "cursor-1" },
      earlier: loadEarlier,
    };
    const view = render(<SessionReader />);
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    // Synchronously anchored to bottom before any animation frame fires (no top flash).
    expect(viewport.scrollTop).toBe(600);
    expect(screen.queryByRole("button", { name: state.t.earlier })).not.toBeInTheDocument();

    fireEvent.wheel(viewport, { deltaY: -500 });
    viewport.scrollTop = 120;
    fireEvent.scroll(viewport);
    expect(loadEarlier).toHaveBeenCalledOnce();

    // Subsequent scroll with the same cursor does not double-trigger.
    viewport.scrollTop = 40;
    fireEvent.scroll(viewport);
    expect(loadEarlier).toHaveBeenCalledOnce();
  });

  it("shows loading state, prevents concurrent duplicate triggers, and loads next cursor on upward scroll", async () => {
    let finishFirst!: () => void;
    let calls = 0;
    const loadEarlier = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          finishFirst = resolve;
        });
      }
      return Promise.resolve();
    });
    state = {
      ...state,
      page: { ...state.page!, next_cursor: "cursor-1" },
      earlier: loadEarlier,
    };
    const view = reader();

    fireEvent.wheel(view.viewport, { deltaY: -500 });
    view.viewport.scrollTop = 80;
    fireEvent.scroll(view.viewport);
    // Rapid wheel and scroll while the first promise is still in flight must not double-dispatch.
    fireEvent.wheel(view.viewport, { deltaY: -200 });
    view.viewport.scrollTop = 10;
    fireEvent.scroll(view.viewport);
    expect(loadEarlier).toHaveBeenCalledOnce();

    state = { ...state, loadingEarlier: true };
    view.update();
    expect(view.container.querySelector('[data-earlier-status="loading"]')).toHaveTextContent(
      "Loading earlier records…",
    );

    await act(async () => finishFirst());
    state = {
      ...state,
      loadingEarlier: false,
      page: {
        ...state.page!,
        events: [item("older-1", "First older page"), ...state.page!.events],
        next_cursor: "cursor-2",
      },
    };
    view.update();
    expect(view.container.querySelector('[data-earlier-status="loading"]')).toBeNull();

    // Advancing to a new cursor allows the next upward scroll near top to auto-load page 2.
    view.viewport.scrollTop = 240;
    fireEvent.scroll(view.viewport);
    view.viewport.scrollTop = 60;
    fireEvent.scroll(view.viewport);
    expect(loadEarlier).toHaveBeenCalledTimes(2);
  });

  it("shows inline failure with manual retry, blocks auto-retry loops, and deduplicates retry clicks", async () => {
    let resolveRetry!: () => void;
    const loadEarlier = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveRetry = resolve;
          }),
      );
    state = {
      ...state,
      page: { ...state.page!, next_cursor: "cursor-fail" },
      earlier: loadEarlier,
    };
    const view = reader();

    await act(async () => {
      view.viewport.scrollTop = 80;
      fireEvent.scroll(view.viewport);
    });
    expect(loadEarlier).toHaveBeenCalledOnce();
    const alert = view.container.querySelector('[data-earlier-status="error"]');
    expect(alert).toHaveTextContent("Earlier records could not be loaded");

    // Additional upward scroll or wheel at top must not enter an automatic retry loop.
    fireEvent.wheel(view.viewport, { deltaY: -120 });
    view.viewport.scrollTop = 0;
    fireEvent.scroll(view.viewport);
    expect(loadEarlier).toHaveBeenCalledOnce();

    // Rapid double-click on Retry dispatches only one retry request.
    const retry = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(loadEarlier).toHaveBeenCalledTimes(2);

    await act(async () => resolveRetry());
    state = {
      ...state,
      page: {
        ...state.page!,
        events: [item("recovered", "Recovered earlier"), ...state.page!.events],
        next_cursor: undefined,
      },
    };
    view.update();
    expect(view.container.querySelector('[data-earlier-status="error"]')).toBeNull();
    expect(screen.getByText("Recovered earlier")).toBeVisible();
  });

  it("auto-loads on first upward scroll after an async initial page arrives and on upward wheel at scrollTop 0", async () => {
    const loadEarlier = vi.fn(async () => {});
    state = { ...state, page: undefined, earlier: loadEarlier };
    const view = reader();

    state = {
      ...state,
      page: {
        events: [item("initial", "Initial")],
        warnings: [],
        next_cursor: "cursor-async-1",
      },
    };
    view.update();
    expect(view.viewport.scrollTop).toBe(600);

    // First upward scroll after async page load must not be missed.
    await act(async () => {
      view.viewport.scrollTop = 100;
      fireEvent.scroll(view.viewport);
    });
    expect(loadEarlier).toHaveBeenCalledOnce();

    // When already at scrollTop 0 with a new cursor, upward wheel still triggers loading.
    state = {
      ...state,
      page: {
        ...state.page!,
        events: [item("older-async", "Older async"), ...state.page!.events],
        next_cursor: "cursor-async-2",
      },
    };
    view.update();
    view.viewport.scrollTop = 0;
    fireEvent.wheel(view.viewport, { deltaY: -120 });
    expect(loadEarlier).toHaveBeenCalledTimes(2);
  });
});

describe("reader active turn status", () => {
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "keeps one localized label for the same running turn in %s",
    (locale) => {
      state = {
        ...state,
        locale,
        t: conversationWords(locale),
        live: { ...state.live!, status: "running", turnId: "turn-1" },
        canStop: false,
      };
      const view = reader();
      const status = () => view.container.querySelector('[data-session-turn-status="running"]');
      expect(status()).toBeVisible();
      expect(status()).toHaveTextContent(/…/);
      expect(status()?.closest(".reader-composer")).toBeNull();
      expect(status()?.querySelector("svg")).toHaveClass("motion-safe:animate-spin");
      const text = status()?.textContent;
      state = { ...state, live: { ...state.live!, revision: 10, streamText: "Live update" } };
      view.update();
      expect(status()?.textContent).toBe(text);

      state = { ...state, live: { ...state.live!, status: "waiting-input" } };
      view.update();
      expect(status()).toBeNull();
    },
  );

  it("falls back to verified external activity when the owner has not attached", () => {
    state = {
      ...state,
      current: {
        ...state.current!,
        externalTurn: { status: "running", startedAt: "2026-11-19T07:02:00.000Z" },
      },
      live: { ...state.live!, status: "idle", ownershipReason: "claude-owner-busy" },
    };
    const view = reader();
    const status = () => view.container.querySelector('[data-session-turn-status="running"]');
    expect(status()).toBeVisible();

    state = { ...state, live: { ...state.live!, ownershipReason: undefined } };
    view.update();
    expect(status()).toBeNull();
  });
});

describe("reader compaction status belongs to the conversation", () => {
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows a single concise status after the transcript in %s",
    (locale) => {
      state = {
        ...state,
        locale,
        t: conversationWords(locale),
        live: { ...state.live!, activity: "compacting" },
      };
      const view = reader();
      const status = screen.getByText(contextUsageCopy[locale].compacting);
      expect(status).toHaveAttribute("role", "status");
      expect(status.closest(".reader-content")).not.toBeNull();
      expect(status.closest(".reader-composer")).toBeNull();
      const transcript = screen.getByText("Earlier reply");
      expect(
        transcript.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getAllByText(contextUsageCopy[locale].compacting)).toHaveLength(1);

      state = { ...state, live: { ...state.live!, activity: undefined } };
      view.update();
      expect(screen.queryByText(contextUsageCopy[locale].compacting)).not.toBeInTheDocument();
    },
  );

  it("does not show a previous session's compaction after selection changes", () => {
    state = { ...state, live: { ...state.live!, activity: "compacting" } };
    const view = reader();
    expect(screen.getByText(contextUsageCopy["en-US"].compacting)).toBeInTheDocument();
    state = {
      ...state,
      selected: "other-session",
      current: { ...state.current!, id: "other-session" },
    };
    view.update();
    expect(screen.queryByText(contextUsageCopy["en-US"].compacting)).not.toBeInTheDocument();
  });
});

describe("retained transcript reading position", () => {
  it("restores an older reading position across unmount/remount once history is ready, while bottom-following sessions stay at the bottom", () => {
    const retained = new Map<string, TranscriptReadingPosition>();
    const readingPosition = {
      read: (id: string) => retained.get(id),
      write: (id: string, position: TranscriptReadingPosition | undefined) => {
        if (position) retained.set(id, position);
        else retained.delete(id);
      },
    };
    const events = Array.from({ length: 6 }, (_, index) => ({
      ...item(`evt-${index}`, `Turn ${index}`),
      turn_id: `turn-${index}`,
    }));
    state = {
      ...state,
      selected: "s-scroll",
      current: { ...state.current!, id: "s-scroll" },
      page: { events, warnings: [], next_cursor: undefined },
      live: { ...state.live!, sessionId: "s-scroll" },
      readingPosition,
    } as Session;

    const first = reader();
    expect(first.viewport.scrollTop).toBe(600);
    fireEvent.wheel(first.viewport, { deltaY: -200 });
    first.viewport.scrollTop = 220;
    fireEvent.scroll(first.viewport);
    first.unmount();

    // Remount before history finishes loading, then deliver history page.
    state = { ...state, page: undefined, readingPosition } as Session;
    const returned = reader();
    expect(returned.viewport.scrollTop).toBe(0);
    state = {
      ...state,
      page: { events, warnings: [], next_cursor: undefined },
      readingPosition,
    } as Session;
    returned.update();
    flushFrames();
    expect(returned.viewport.scrollTop).toBe(220);
    expect(screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest })).toBeVisible();

    // Resuming latest clears saved position so a subsequent return continues following.
    fireEvent.click(screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest }));
    flushFrames();
    expect(returned.viewport.scrollTop).toBe(600);
    returned.unmount();

    const followingAgain = reader();
    expect(followingAgain.viewport.scrollTop).toBe(600);
    contentHeight = 1300;
    reply();
    followingAgain.update();
    resize();
    expect(followingAgain.viewport.scrollTop).toBe(900);
  });

  it("lets an active turn deep link override a previously saved reading position", () => {
    const retained = new Map<string, TranscriptReadingPosition>([
      ["s-deep", { following: false, scrollTop: 180, anchorEventId: "evt-1", anchorOffset: 10 }],
    ]);
    const events = [
      { ...item("evt-1", "First turn", "user-message"), turn_id: "turn-1" },
      { ...item("evt-2", "First answer"), turn_id: "turn-1" },
      { ...item("evt-3", "Target turn", "user-message"), turn_id: "turn-target" },
      { ...item("evt-4", "Target answer"), turn_id: "turn-target" },
    ];
    state = {
      ...state,
      selected: "s-deep",
      current: { ...state.current!, id: "s-deep" },
      page: { events, warnings: [], next_cursor: undefined },
      live: { ...state.live!, sessionId: "s-deep" },
      readingPosition: {
        read: (id: string) => retained.get(id),
        write: (id: string, position: TranscriptReadingPosition | undefined) => {
          if (position) retained.set(id, position);
          else retained.delete(id);
        },
      },
    } as Session;
    const client = new WebClient();
    vi.spyOn(client, "taskSummary").mockResolvedValue({
      version: "1",
      groups: {
        pendingApproval: { count: 0, entries: [] },
        pendingAnswer: { count: 0, entries: [] },
        running: { count: 0, entries: [] },
        needsReview: { count: 0, entries: [] },
        failed: { count: 0, entries: [] },
        completed: { count: 0, entries: [] },
      },
      coverage: { complete: true, sources: [] },
      userTodos: { count: 0, entries: [] },
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.classList.contains("reader-composer")) return new DOMRect(0, 0, 0, composerHeight);
        if (this.getAttribute("data-transcript-turn-id") === "turn-target") {
          const viewport = this.closest("section.reader-scroll");
          const scrollTop = viewport ? (positions.get(viewport) ?? 0) : 0;
          return new DOMRect(0, 524 - scrollTop, 300, 60);
        }
        return new DOMRect(0, 0, 0, 0);
      },
    );
    function DeepLinkHarness() {
      const todos = useUserTodos();
      const [mounted, setMounted] = useState(false);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              todos?.navigateToSource({ sessionId: "s-deep", turnId: "turn-target" });
              setMounted(true);
            }}
          >
            Jump to turn
          </button>
          {mounted && <SessionReader />}
        </>
      );
    }
    const view = render(
      <UserTodoProvider
        client={client}
        access={{
          status: "approved",
          csrfToken: "csrf",
          bootId: "boot",
          experimentalEnabled: true,
          taskSummaryVersion: 1,
          device: { id: "owner", name: "Desktop", send: true, approve: true },
        }}
      >
        <DeepLinkHarness />
      </UserTodoProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Jump to turn" }));
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    flushFrames();
    expect(viewport.scrollTop).toBe(500);
  });
});
