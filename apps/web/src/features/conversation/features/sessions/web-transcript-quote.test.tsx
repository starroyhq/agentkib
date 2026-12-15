// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "../../i18n";
import { useSession } from "../../web-session-context";
import { SessionReader } from "./web-session-reader";

vi.mock("../../web-session-context", () => ({ useSession: vi.fn() }));
vi.mock("../../web-session-navigation", () => ({ useSessionNavigate: () => vi.fn() }));
vi.mock("./web-session-operations", () => ({ WebSessionOperations: () => null }));

type Session = ReturnType<typeof useSession>;

function makeRect(top: number, left = 40, width = 200, height = 20): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function selectText(element: HTMLElement, text: string, rect = makeRect(200)) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const index = node.textContent?.indexOf(text) ?? -1;
    if (index >= 0) {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + text.length);
      range.getBoundingClientRect = () => rect;
      range.getClientRects = () => [rect] as unknown as DOMRectList;
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return range;
    }
  }
  throw new Error(`Could not find text ${JSON.stringify(text)}`);
}

beforeEach(() => {
  document.documentElement.dataset.platform = "macos";
  document.getSelection()?.removeAllRanges();
});

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  delete document.documentElement.dataset.platform;
  vi.restoreAllMocks();
});

it("quotes selected transcript text into the Paired Web composer via button or Option/Alt+Shift+Q without hijacking Cmd+L or Cmd+Shift+L", () => {
  const control = vi.fn();
  const timestamp = "2026-12-15T07:15:00.000Z";
  const expectedTime = new Date(timestamp).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  function Harness() {
    const [message, setMessage] = useState("Draft note");
    vi.mocked(useSession).mockReturnValue({
      selected: "session-web",
      current: { id: "session-web", agent: "codex" },
      client: {},
      locale: "en-US",
      t: dictionaries["en-US"],
      access: {
        status: "approved",
        protocolVersion: 2,
        experimentalEnabled: true,
        device: { accessMode: "full", send: true, approve: true, files: false },
      },
      page: {
        events: [
          {
            id: "a1",
            kind: "agent-message",
            timestamp,
            content: "Review the **exact output** from the Web reader.",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: null,
      },
      live: {
        sessionId: "session-web",
        status: "idle",
        revision: 1,
        sendEnabled: true,
        approvals: [],
      },
      liveContentVersion: 1,
      online: true,
      controlReady: true,
      busy: false,
      canSend: true,
      canStop: false,
      message,
      setMessage,
      scroll: { current: null },
      setModal: vi.fn(),
      control,
      earlier: vi.fn(),
      historyReferences: [],
      setHistoryReferences: vi.fn(),
      refresh: vi.fn(),
      sourceTitle: vi.fn(),
      historySearchOpen: false,
    } as unknown as Session);
    return <SessionReader />;
  }

  const view = render(<Harness />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

  const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
  selectText(bubble, "exact output");
  fireEvent.mouseUp(bubble);

  const toolbar = screen.getByRole("toolbar", { name: "Quote selection" });
  expect(toolbar).toBeInTheDocument();
  expect(toolbar).toHaveTextContent("⌥⇧Q");

  // Browser-reserved Cmd+L and Cmd+Shift+L must NOT hijack browser shortcuts on Web
  fireEvent.keyDown(window, { key: "l", metaKey: true });
  fireEvent.keyDown(window, { key: "l", metaKey: true, shiftKey: true });
  const textarea = view.container.querySelector<HTMLTextAreaElement>(
    '[data-slot="session-composer"] > textarea[data-slot="textarea"]',
  )!;
  expect(textarea.value).toBe("Draft note");

  // Option+Shift+Q (macOS produces key "Œ" with code "KeyQ") inserts blockquote without sending
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(textarea.value).toBe(`Draft note\n\n> exact output\n>\n> — Codex · ${expectedTime}\n\n`);
  expect(control).not.toHaveBeenCalled();
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
});

it("F3: disables quoting and withdraws active toolbar when Claude managed write lock engages", () => {
  const control = vi.fn();
  const setMessage = vi.fn();

  function LockedHarness({
    locked,
    leaseReason,
  }: {
    locked: boolean;
    leaseReason?: "takeover-unconfirmed" | "handback-unconfirmed";
  }) {
    vi.mocked(useSession).mockReturnValue({
      selected: "session-claude",
      current: { id: "session-claude", agent: "claude-code" },
      client: {},
      locale: "en-US",
      t: dictionaries["en-US"],
      access: {
        status: "approved",
        protocolVersion: 2,
        experimentalEnabled: true,
        device: { accessMode: "full", send: true, approve: true, files: false },
      },
      page: {
        events: [
          {
            id: "a1",
            kind: "agent-message",
            content: "Managed response body",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: null,
      },
      live: locked
        ? {
            sessionId: "session-claude",
            executionMode: "claude-managed",
            status: "outcome-unknown",
            revision: 2,
            sendEnabled: false,
            approvals: [],
            ...(leaseReason ? { state: { lease: { reason: leaseReason } } } : {}),
          }
        : {
            sessionId: "session-claude",
            executionMode: "claude-managed",
            status: "idle",
            revision: 1,
            sendEnabled: true,
            approvals: [],
          },
      liveContentVersion: 1,
      online: true,
      controlReady: true,
      busy: false,
      canSend: !locked,
      canStop: false,
      message: "Original",
      setMessage,
      scroll: { current: null },
      setModal: vi.fn(),
      control,
      earlier: vi.fn(),
      historyReferences: [],
      setHistoryReferences: vi.fn(),
      refresh: vi.fn(),
      sourceTitle: vi.fn(),
      historySearchOpen: false,
    } as unknown as Session);
    return <SessionReader />;
  }

  // Case 1: Already in Writes locked state -> toolbar must not activate
  const view = render(<LockedHarness locked />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
  expect(screen.getByText("Writes locked")).toBeInTheDocument();

  const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
  selectText(bubble, "Managed response");
  fireEvent.mouseUp(bubble);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(setMessage).not.toHaveBeenCalled();

  // Case 2: Selection made while unlocked, then takeover-unconfirmed write lock engages -> toolbar immediately disappears
  view.rerender(<LockedHarness locked={false} />);
  selectText(bubble, "Managed response");
  fireEvent.mouseUp(bubble);
  expect(screen.getByRole("toolbar", { name: "Quote selection" })).toBeInTheDocument();

  view.rerender(<LockedHarness locked leaseReason="takeover-unconfirmed" />);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(setMessage).not.toHaveBeenCalled();
  expect(control).not.toHaveBeenCalled();
});

it("keeps the quote toolbar inactive in a read-only Paired Web session", () => {
  vi.mocked(useSession).mockReturnValue({
    selected: "session-ro",
    current: { id: "session-ro", agent: "codex" },
    locale: "en-US",
    t: dictionaries["en-US"],
    access: {
      protocolVersion: 2,
      experimentalEnabled: false,
      device: { accessMode: "read-only", send: false, approve: false, files: false },
    },
    page: {
      events: [
        {
          id: "a1",
          kind: "agent-message",
          content: "Read only response body",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: [],
      next_cursor: null,
    },
    live: null,
    liveContentVersion: 1,
    online: true,
    controlReady: false,
    busy: false,
    canSend: false,
    canStop: false,
    message: "",
    setMessage: vi.fn(),
    scroll: { current: null },
    setModal: vi.fn(),
    control: vi.fn(),
    earlier: vi.fn(),
    historyReferences: [],
    setHistoryReferences: vi.fn(),
    refresh: vi.fn(),
    sourceTitle: vi.fn(),
    historySearchOpen: false,
  } as unknown as Session);

  const view = render(<SessionReader />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

  const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
  selectText(bubble, "Read only response");
  fireEvent.mouseUp(bubble);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
});
