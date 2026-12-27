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

const originalClientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    writable: true,
    value() {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      return range && Object.hasOwn(range, "getClientRects") ? range.getClientRects() : [];
    },
  });
  document.documentElement.dataset.platform = "macos";
  document.getSelection()?.removeAllRanges();
});

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  delete document.documentElement.dataset.platform;
  vi.restoreAllMocks();
  if (originalClientRects) {
    Object.defineProperty(Range.prototype, "getClientRects", originalClientRects);
  } else {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
  }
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

it("keeps history references read-only in an Antigravity shallow session", () => {
  vi.mocked(useSession).mockReturnValue({
    selected: "session-shallow",
    current: { id: "session-shallow", agent: "antigravity" },
    client: {},
    locale: "en-US",
    t: dictionaries["en-US"],
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { accessMode: "full", send: true, approve: true, files: false },
    },
    capabilities: {
      sessionId: "session-shallow",
      supportTier: "shallow",
      executionMode: "acp-managed",
      status: "idle",
      features: { send: { available: true } },
    },
    page: {
      events: [
        {
          id: "a1",
          kind: "agent-message",
          content: "Shallow response body",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: [],
      next_cursor: null,
    },
    live: {
      sessionId: "session-shallow",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      approvals: [],
      questions: [],
    },
    online: true,
    controlReady: true,
    busy: false,
    canSend: true,
    canStop: false,
    message: "Draft",
    setMessage: vi.fn(),
    scroll: { current: null },
    setModal: vi.fn(),
    control: vi.fn(),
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
  selectText(bubble, "Shallow response body");
  fireEvent.mouseUp(bubble);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
});

it("F7 multi-range: keeps Paired Web toolbar and quotes both segments when first range scrolls out in Firefox multi-range selection", () => {
  const control = vi.fn();
  const timestamp = "2026-12-15T07:15:00.000Z";
  const expectedTime = new Date(timestamp).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  function Harness() {
    const [message, setMessage] = useState("KEEP");
    vi.mocked(useSession).mockReturnValue({
      selected: "session-web-multi",
      current: { id: "session-web-multi", agent: "codex" },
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
            id: "a-multi",
            kind: "agent-message",
            timestamp,
            content: "```ts\nconst alpha = item.status;\n```",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: null,
      },
      live: {
        sessionId: "session-web-multi",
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
  viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
  const pre = view.container.querySelector<HTMLElement>("pre.session-code-block-content")!;
  pre.style.overflowX = "auto";
  pre.getBoundingClientRect = () => makeRect(180, 257, 766, 80); // [257, 1023]

  const findText = (needle: string): Text => {
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (node.textContent?.includes(needle)) return node as Text;
    }
    throw new Error(`Missing text ${needle}`);
  };
  const firstNode = findText("const");
  const itemNode = findText("item");
  const statusNode = findText("status");

  let firstRect = makeRect(200, 271, 39.17, 20);
  let secondRect = makeRect(200, 686.17, 86.16, 20);

  const range1 = document.createRange();
  range1.setStart(firstNode, firstNode.data.indexOf("const"));
  range1.setEnd(firstNode, firstNode.data.indexOf("const") + "const".length);
  range1.getBoundingClientRect = () => firstRect;
  range1.getClientRects = () => [firstRect] as unknown as DOMRectList;

  const range2 = document.createRange();
  range2.setStart(itemNode, itemNode.data.indexOf("item"));
  range2.setEnd(statusNode, statusNode.data.indexOf("status") + "status".length);
  range2.getBoundingClientRect = () => secondRect;
  range2.getClientRects = () => [secondRect] as unknown as DOMRectList;

  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    if (this.startContainer === firstNode) return [firstRect] as unknown as DOMRectList;
    if (this.startContainer === itemNode || this.startContainer === statusNode) {
      return [secondRect] as unknown as DOMRectList;
    }
    return [] as unknown as DOMRectList;
  });

  const activeRanges = [range1, range2];
  vi.spyOn(document, "getSelection").mockReturnValue({
    get rangeCount() {
      return activeRanges.length;
    },
    get isCollapsed() {
      return activeRanges.length === 0;
    },
    getRangeAt(index: number) {
      return activeRanges[index]!;
    },
    removeAllRanges() {
      activeRanges.length = 0;
    },
  } as unknown as Selection);

  // Horizontal scroll moves range1 out to [21, 60.17] while range2 stays visible at [436.17, 522.33]
  fireEvent.mouseUp(pre);
  expect(screen.getByRole("toolbar", { name: "Quote selection" })).toBeInTheDocument();
  firstRect = makeRect(200, 21, 39.17, 20);
  secondRect = makeRect(200, 436.17, 86.16, 20);
  fireEvent.scroll(pre);
  expect(screen.getByRole("toolbar", { name: "Quote selection" })).toBeInTheDocument();

  // Option+Shift+Q inserts both selected segments without unselected gap text and zero control calls
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  const textarea = view.container.querySelector<HTMLTextAreaElement>(
    '[data-slot="session-composer"] > textarea[data-slot="textarea"]',
  )!;
  expect(textarea.value).toBe(
    `KEEP\n\n> \`\`\`\n> const\n> item.status\n> \`\`\`\n>\n> — Codex · ${expectedTime}\n\n`,
  );
  expect(textarea.value).not.toContain("alpha");
  expect(control).not.toHaveBeenCalled();

  // When both ranges scroll out of [257, 1023], toolbar withdraws and Option+Shift+Q leaves draft untouched
  fireEvent.change(textarea, { target: { value: "KEEP" } });
  activeRanges.splice(0, activeRanges.length, range1, range2);
  fireEvent.mouseUp(pre);
  expect(screen.getByRole("toolbar", { name: "Quote selection" })).toBeInTheDocument();
  secondRect = makeRect(200, 1100, 86.16, 20);
  fireEvent.scroll(pre);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(textarea.value).toBe("KEEP");
  expect(control).not.toHaveBeenCalled();
});

it("F7续: merges Firefox overlapping/adjacent code ranges into a single quoted line on Paired Web", () => {
  const control = vi.fn();
  const timestamp = "2026-12-15T07:15:00.000Z";
  const expectedTime = new Date(timestamp).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  function Harness() {
    const [message, setMessage] = useState("KEEP");
    vi.mocked(useSession).mockReturnValue({
      selected: "session-web-overlap",
      current: { id: "session-web-overlap", agent: "codex" },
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
            id: "a-overlap",
            kind: "agent-message",
            timestamp,
            content: "```ts\nconst selectedItems = item.status;\n```",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: null,
      },
      live: {
        sessionId: "session-web-overlap",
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
  viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
  const pre = view.container.querySelector<HTMLElement>("pre.session-code-block-content")!;
  pre.style.overflowX = "auto";
  pre.getBoundingClientRect = () => makeRect(180, 257, 766, 80);

  const findText = (needle: string): Text => {
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (node.textContent?.includes(needle)) return node as Text;
    }
    throw new Error(`Missing text ${needle}`);
  };
  const identNode = findText("selectedItems");
  const start = identNode.data.indexOf("selectedItems");
  const rect = makeRect(200, 320, 120, 20);

  const makeRange = (from: number, to: number) => {
    const range = document.createRange();
    range.setStart(identNode, start + from);
    range.setEnd(identNode, start + to);
    range.getBoundingClientRect = () => rect;
    range.getClientRects = () => [rect] as unknown as DOMRectList;
    return range;
  };

  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    return [rect] as unknown as DOMRectList;
  });

  // Firefox-normalized adjacent ranges ("select" + "edItems") from overlapping drag
  const activeRanges: Range[] = [makeRange(0, 6), makeRange(6, 13)];
  vi.spyOn(document, "getSelection").mockReturnValue({
    get rangeCount() {
      return activeRanges.length;
    },
    get isCollapsed() {
      return activeRanges.length === 0;
    },
    getRangeAt(index: number) {
      return activeRanges[index]!;
    },
    removeAllRanges() {
      activeRanges.length = 0;
    },
  } as unknown as Selection);

  const textarea = view.container.querySelector<HTMLTextAreaElement>(
    '[data-slot="session-composer"] > textarea[data-slot="textarea"]',
  )!;

  // Button click quotes a single unbroken identifier line
  fireEvent.mouseUp(pre);
  fireEvent.click(screen.getByRole("button", { name: /Quote/ }));
  expect(textarea.value).toBe(
    `KEEP\n\n> \`\`\`\n> selectedItems\n> \`\`\`\n>\n> — Codex · ${expectedTime}\n\n`,
  );
  expect(control).not.toHaveBeenCalled();

  // Reverse overlapping drag + Option+Shift+Q shortcut also yields one unbroken line
  fireEvent.change(textarea, { target: { value: "KEEP" } });
  activeRanges.splice(0, activeRanges.length, makeRange(6, 13), makeRange(0, 8));
  fireEvent.mouseUp(pre);
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(textarea.value).toBe(
    `KEEP\n\n> \`\`\`\n> selectedItems\n> \`\`\`\n>\n> — Codex · ${expectedTime}\n\n`,
  );
  expect(control).not.toHaveBeenCalled();
});

it("blocks quoting and dismisses active toolbar in Antigravity degraded refused and replacement states (#1095)", () => {
  const control = vi.fn();
  const setMessage = vi.fn();

  function DegradedHarness({ mode }: { mode: "writable" | "refused" | "replacement" }) {
    vi.mocked(useSession).mockReturnValue({
      selected: "session-agy",
      current: { id: "session-agy", agent: "antigravity" },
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
            id: "a-agy",
            kind: "agent-message",
            content: "Antigravity response body",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
        next_cursor: null,
      },
      capabilities: {
        sessionId: "session-agy",
        status: mode === "replacement" ? "unsupported" : "supported",
        reason: mode === "replacement" ? "control-outcome-unconfirmed" : undefined,
        features: { send: { enabled: mode !== "replacement" } },
      },
      live: {
        sessionId: "session-agy",
        status: mode === "replacement" ? "unsupported" : "idle",
        reason: mode === "replacement" ? "control-outcome-unconfirmed" : undefined,
        revision: 1,
        sendEnabled: mode === "writable",
        approvals: [],
      },
      writeRefusal:
        mode === "refused"
          ? {
              sessionId: "session-agy",
              reason: "session-unavailable",
              revision: 1,
            }
          : undefined,
      liveContentVersion: 1,
      online: true,
      controlReady: true,
      busy: false,
      canSend: mode === "writable",
      canStop: false,
      message: "Draft kept",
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

  // Activate while writable
  const view = render(<DegradedHarness mode="writable" />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
  const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
  selectText(bubble, "Antigravity response");
  fireEvent.mouseUp(bubble);
  expect(screen.getByRole("toolbar", { name: "Quote selection" })).toBeInTheDocument();

  // Degraded refused state keeps textarea mounted & enabled, yet MUST withdraw and block quoting
  view.rerender(<DegradedHarness mode="refused" />);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  selectText(bubble, "Antigravity response");
  fireEvent.mouseUp(bubble);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  fireEvent.keyDown(window, { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true });
  expect(setMessage).not.toHaveBeenCalled();

  // Degraded replacement state MUST also block quoting
  view.rerender(<DegradedHarness mode="replacement" />);
  selectText(bubble, "Antigravity response");
  fireEvent.mouseUp(bubble);
  expect(screen.queryByRole("toolbar", { name: "Quote selection" })).toBeNull();
  expect(setMessage).not.toHaveBeenCalled();
  expect(control).not.toHaveBeenCalled();
});
