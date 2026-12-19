// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import {
  BasicSessionComposer,
  QUOTE_MAX_CHARS,
  SafeMarkdown,
  SessionDetail,
  SessionTranscript,
  formatQuoteShortcut,
  formatTranscriptQuote,
  insertQuoteIntoDraft,
  matchesQuoteShortcut,
  quoteShortcutSpec,
} from "@agentkib/session-ui";
import { initializeI18n } from "@/core/i18n";
import { matchesShortcut, shortcutDefinitions } from "@/core/keyboard-shortcuts";
import { ShortcutHelpDialog } from "@/features/app/ShortcutHelpDialog";

const labels = {
  process: "执行过程",
  tools: "个工具",
  failed: "失败",
  incomplete: "未完成",
  details: "详情",
  attachments: "附件",
  truncated: "已截断",
  unknownTool: "工具",
  loading: "加载中",
  warnings: "警告",
  earlier: "更早消息",
  message: "输入消息",
  addContext: "添加上下文",
  send: "发送",
  stop: "停止",
};

function makeRect(top: number, left = 40, width = 180, height = 20): DOMRect {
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

function selectDomRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
  rect: DOMRect = makeRect(160),
) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  range.getBoundingClientRect = () => rect;
  range.getClientRects = () => [rect] as unknown as DOMRectList;
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

function createDomRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
  getRect: () => DOMRect,
) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  range.getBoundingClientRect = () => getRect();
  range.getClientRects = () => [getRect()] as unknown as DOMRectList;
  return range;
}

function mockMultiRangeSelection(ranges: Range[]) {
  const activeRanges = [...ranges];
  const selection = {
    get rangeCount() {
      return activeRanges.length;
    },
    get isCollapsed() {
      return activeRanges.length === 0 || activeRanges.every((item) => item.collapsed);
    },
    getRangeAt(index: number) {
      return activeRanges[index]!;
    },
    removeAllRanges() {
      activeRanges.length = 0;
    },
  } as unknown as Selection;
  vi.spyOn(document, "getSelection").mockReturnValue(selection);
  return {
    selection,
    setRanges(next: Range[]) {
      activeRanges.splice(0, activeRanges.length, ...next);
    },
  };
}

function clearDomSelection() {
  document.getSelection()?.removeAllRanges();
}

function findTextNode(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.textContent?.includes(needle)) return node as Text;
  }
  throw new Error(`Text node containing ${JSON.stringify(needle)} not found`);
}

const originalClientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");

beforeEach(() => {
  // JSDOM does not lay text out. Share the selection fixture's geometry with
  // the ranges created to measure individual selected text nodes.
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
  clearDomSelection();
});

afterEach(() => {
  cleanup();
  clearDomSelection();
  delete document.documentElement.dataset.platform;
  vi.restoreAllMocks();
  if (originalClientRects) {
    Object.defineProperty(Range.prototype, "getClientRects", originalClientRects);
  } else {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
  }
});

describe("transcript quote formatting and draft insertion", () => {
  it("formats markdown blockquote with agent attribution and message time", () => {
    const timestamp = "2026-12-15T06:30:00.000Z";
    const expectedTime = new Date(timestamp).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const formatted = formatTranscriptQuote({
      text: "第一行内容\n第二行内容",
      role: "assistant",
      agentLabel: "Research Agent",
      timestamp,
      locale: "zh-CN",
    });
    expect(formatted).toBe(`> 第一行内容\n> 第二行内容\n>\n> — Research Agent · ${expectedTime}`);
  });

  it("uses localized user label for user messages and omits missing timestamp cleanly", () => {
    expect(
      formatTranscriptQuote({
        text: "我的提问",
        role: "user",
        agentLabel: "Research Agent",
        locale: "zh-CN",
      }),
    ).toBe("> 我的提问\n>\n> — 你");

    expect(
      formatTranscriptQuote({
        text: "My question",
        role: "user",
        agentLabel: "Research Agent",
        locale: "en-US",
      }),
    ).toBe("> My question\n>\n> — You");
  });

  it("caps quoted text at 2000 Unicode code points and appends a localized truncation notice", () => {
    const exact = "a".repeat(QUOTE_MAX_CHARS);
    const exactResult = formatTranscriptQuote({
      text: exact,
      role: "assistant",
      agentLabel: "Agent",
      locale: "zh-CN",
    });
    expect(exactResult).toContain(`> ${exact}`);
    expect(exactResult).not.toContain("已截断");

    const overflow = `${"🚀".repeat(QUOTE_MAX_CHARS)}XYZ`;
    const zhResult = formatTranscriptQuote({
      text: overflow,
      role: "assistant",
      agentLabel: "Agent",
      locale: "zh-CN",
    });
    expect(zhResult).toContain(`> ${"🚀".repeat(QUOTE_MAX_CHARS)}…（已截断）`);
    expect(zhResult).not.toContain("XYZ");

    const enResult = formatTranscriptQuote({
      text: "x".repeat(QUOTE_MAX_CHARS + 50),
      role: "assistant",
      agentLabel: "Agent",
      locale: "en-US",
    });
    expect(enResult).toContain("… (truncated)");

    const hantResult = formatTranscriptQuote({
      text: "x".repeat(QUOTE_MAX_CHARS + 1),
      role: "assistant",
      agentLabel: "Agent",
      locale: "zh-Hant",
    });
    expect(hantResult).toContain("…（已截斷）");

    const jaResult = formatTranscriptQuote({
      text: "x".repeat(QUOTE_MAX_CHARS + 1),
      role: "assistant",
      agentLabel: "Agent",
      locale: "ja-JP",
    });
    expect(jaResult).toContain("…（省略）");
  });

  it("inserts quotes cleanly into empty draft, end of draft, or caret offset without extra blank lines", () => {
    const quote = "> 片段\n>\n> — Agent · 10:00";

    expect(insertQuoteIntoDraft("", quote, null)).toEqual({
      text: `${quote}\n\n`,
      caret: quote.length + 2,
    });

    const appended = insertQuoteIntoDraft("请看下面", quote, null);
    expect(appended.text).toBe(`请看下面\n\n${quote}\n\n`);
    expect(appended.caret).toBe(appended.text.length);

    const middle = insertQuoteIntoDraft("前缀后缀", quote, { start: 2, end: 2 });
    expect(middle.text).toBe(`前缀\n\n${quote}\n\n后缀`);

    const secondQuote = insertQuoteIntoDraft(
      `${quote}\n\n`,
      "> 第二段\n>\n> — Agent · 10:01",
      null,
    );
    expect(secondQuote.text).toBe(`${quote}\n\n> 第二段\n>\n> — Agent · 10:01\n\n`);

    // F2: caret must cross reused paragraph newlines so subsequent typing lands before DEF
    const noNewline = insertQuoteIntoDraft("ABCDEF", quote, { start: 3, end: 3 });
    const oneNewline = insertQuoteIntoDraft("ABC\nDEF", quote, { start: 3, end: 3 });
    const twoNewlines = insertQuoteIntoDraft("ABC\n\nDEF", quote, { start: 3, end: 3 });
    const expectedText = `ABC\n\n${quote}\n\nDEF`;
    const expectedCaret = expectedText.indexOf("DEF");
    expect(noNewline).toEqual({ text: expectedText, caret: expectedCaret });
    expect(oneNewline).toEqual({ text: expectedText, caret: expectedCaret });
    expect(twoNewlines).toEqual({ text: expectedText, caret: expectedCaret });
  });
});

describe("transcript quote shortcut conflict checks", () => {
  it("keeps desktop Cmd/Ctrl+L free of conflicts with every registered desktop shortcut", () => {
    for (const platform of ["macos", "windows", "linux"] as const) {
      const spec = quoteShortcutSpec("desktop", platform === "macos" ? "macos" : "other");
      const syntheticEvent = {
        key: spec.key,
        metaKey: platform === "macos",
        ctrlKey: platform !== "macos",
        shiftKey: spec.shift,
        altKey: spec.alt,
      };
      expect(
        matchesQuoteShortcut(syntheticEvent, "desktop", platform === "macos" ? "macos" : "other"),
      ).toBe(true);
      for (const definition of shortcutDefinitions) {
        expect(matchesShortcut(syntheticEvent, definition, platform)).toBe(false);
      }
    }
    expect(formatQuoteShortcut("desktop", "macos")).toBe("⌘L");
    expect(formatQuoteShortcut("desktop", "other")).toBe("Ctrl+L");
  });

  it("uses Option/Alt+Shift+Q on Web to avoid browser Cmd/Ctrl+L and Cmd/Ctrl+Shift+L conflicts", () => {
    expect(formatQuoteShortcut("web", "macos")).toBe("⌥⇧Q");
    expect(formatQuoteShortcut("web", "other")).toBe("Alt+Shift+Q");
    // Browser-reserved Cmd+L, Cmd+Shift+L, Ctrl+L, Ctrl+Shift+L must not fire on Web
    expect(
      matchesQuoteShortcut(
        { key: "l", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        "web",
        "macos",
      ),
    ).toBe(false);
    expect(
      matchesQuoteShortcut(
        { key: "l", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        "web",
        "macos",
      ),
    ).toBe(false);
    expect(
      matchesQuoteShortcut(
        { key: "l", metaKey: false, ctrlKey: true, shiftKey: true, altKey: false },
        "web",
        "other",
      ),
    ).toBe(false);
    // macOS Option+Shift+Q produces composed key "Œ" with code "KeyQ"
    expect(
      matchesQuoteShortcut(
        { key: "Œ", code: "KeyQ", metaKey: false, ctrlKey: false, shiftKey: true, altKey: true },
        "web",
        "macos",
      ),
    ).toBe(true);
    // Standard Alt+Shift+Q on Windows/Linux and synthetic key "q"
    expect(
      matchesQuoteShortcut(
        { key: "Q", code: "KeyQ", metaKey: false, ctrlKey: false, shiftKey: true, altKey: true },
        "web",
        "other",
      ),
    ).toBe(true);
    expect(
      matchesQuoteShortcut(
        { key: "q", metaKey: false, ctrlKey: false, shiftKey: true, altKey: true },
        "web",
        "macos",
      ),
    ).toBe(true);
    // Must not fire when Cmd or Ctrl is also held (e.g. macOS Cmd+Opt+Shift+Q log out)
    expect(
      matchesQuoteShortcut(
        { key: "Œ", code: "KeyQ", metaKey: true, ctrlKey: false, shiftKey: true, altKey: true },
        "web",
        "macos",
      ),
    ).toBe(false);
  });
});

describe("transcript quote selection, toolbar, and composer integration", () => {
  function DemoReader({
    events,
    initialDraft = "",
    readOnly = false,
    onSend = vi.fn(async () => {}),
  }: {
    events: ConversationEvent[];
    initialDraft?: string;
    readOnly?: boolean;
    onSend?: () => Promise<void>;
  }) {
    const viewportRef = useRef<HTMLElement | null>(null);
    const [message, setMessage] = useState(initialDraft);
    return (
      <SessionDetail
        layout="desktop"
        sessionId="s1"
        locale="zh-CN"
        labels={labels}
        jumpLabel="回到最新"
        viewportRef={viewportRef}
        history={{
          page: { events, warnings: [] },
        }}
        quote={
          readOnly
            ? undefined
            : {
                agentLabel: "Agent Alpha",
                message,
                onChangeMessage: setMessage,
              }
        }
        composer={
          readOnly ? (
            <div>只读会话</div>
          ) : (
            <BasicSessionComposer
              sessionId="s1"
              locale="zh-CN"
              labels={labels}
              value={message}
              busy={false}
              canSend
              canStop={false}
              onChange={setMessage}
              onSend={onSend}
              onStop={vi.fn()}
              references={null}
              contextUsage={null}
            />
          )
        }
      />
    );
  }

  it("shows floating toolbar on bubble selection, dismisses on collapse or scroll-out, and inserts into composer without sending", () => {
    const onSend = vi.fn(async () => {});
    const timestamp = "2026-12-15T06:45:00.000Z";
    const expectedTime = new Date(timestamp).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const view = render(
      <DemoReader
        onSend={onSend}
        events={[
          {
            id: "a1",
            kind: "agent-message",
            timestamp,
            content: "查看 **重点内容** 以及 [文档链接](https://example.com)。",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(100, 0, 800, 400);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const startText = findTextNode(bubble, "查看");
    const endText = findTextNode(bubble, "文档链接");
    let currentRect = makeRect(220, 120, 200, 20);
    const range = selectDomRange(startText, 0, endText, endText.data.length, currentRect);
    range.getBoundingClientRect = () => currentRect;
    range.getClientRects = () => [currentRect] as unknown as DOMRectList;

    fireEvent.mouseUp(bubble);
    const toolbar = screen.getByRole("toolbar", { name: "引用选中内容" });
    expect(toolbar).toBeInTheDocument();
    expect(toolbar.className).toContain("bg-popover");
    expect(toolbar.className).toContain("border-border");

    // Scrolling selection out of viewport bounds immediately dismisses the toolbar
    currentRect = makeRect(40, 120, 200, 20); // bottom=60 <= viewport.top=100
    fireEvent.scroll(viewport);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Bring selection back into viewport and re-activate
    currentRect = makeRect(220, 120, 200, 20);
    fireEvent.mouseUp(bubble);
    const button = screen.getByRole("button", { name: /引用/ });
    fireEvent.click(button);

    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    // Rendered plain text without restoring **bold** or [link](url) markdown source
    expect(textarea.value).toBe(
      `> 查看 重点内容 以及 文档链接\n>\n> — Agent Alpha · ${expectedTime}\n\n`,
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Collapsing selection dismisses toolbar
    selectDomRange(startText, 0, endText, endText.data.length, currentRect);
    fireEvent.mouseUp(bubble);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    act(() => {
      clearDomSelection();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it("clips cross-bubble selection to only the first bubble", () => {
    const view = render(
      <DemoReader
        events={[
          {
            id: "u1",
            kind: "user-message",
            timestamp: "2026-12-15T06:00:00.000Z",
            content: "第一个气泡里的文字",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "a1",
            kind: "agent-message",
            timestamp: "2026-12-15T06:01:00.000Z",
            content: "第二个气泡里的回复",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    expect(bodies).toHaveLength(2);
    const firstText = findTextNode(bodies[0]!, "第一个气泡里的文字");
    const secondText = findTextNode(bodies[1]!, "第二个气泡里的回复");
    selectDomRange(firstText, 3, secondText, 5, makeRect(180));
    fireEvent.mouseUp(bodies[1]!);

    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toContain("> 气泡里的文字");
    expect(textarea.value).not.toContain("第二个气泡");
    expect(textarea.value).toContain("— 你");
  });

  it("preserves verbatim indentation inside code blocks without leaking toolbar chrome", () => {
    const view = render(
      <DemoReader
        events={[
          {
            id: "a-code",
            kind: "agent-message",
            content: "说明：\n\n```ts\nfunction demo() {\n  const x = 1;\n  return x;\n}\n```",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const codeEl = view.container.querySelector<HTMLElement>(
      "pre.session-code-block-content code",
    )!;
    selectDomRange(codeEl, 0, codeEl, codeEl.childNodes.length, makeRect(200));
    fireEvent.mouseUp(codeEl);

    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      "> ```\n> function demo() {\n>   const x = 1;\n>   return x;\n> }\n> ```\n>\n> — Agent Alpha\n\n",
    );
    expect(textarea.value).not.toContain("TypeScript");
  });

  it("triggers quote via Cmd+L on desktop when selection is active and ignores editable targets", () => {
    const onSend = vi.fn(async () => {});
    const view = render(
      <DemoReader
        initialDraft="前置说明"
        onSend={onSend}
        events={[
          {
            id: "a1",
            kind: "agent-message",
            content: "需要确认的配置项",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const textNode = findTextNode(bubble, "需要确认的配置项");
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);

    // Pressing Cmd+L while focus is inside textarea must NOT hijack input
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: "l", metaKey: true });
    expect(textarea.value).toBe("前置说明");

    // Pressing Cmd+L outside editable inputs inserts quote into draft
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toBe("前置说明\n\n> 需要确认的配置项\n>\n> — Agent Alpha\n\n");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not activate toolbar for non-bubble transcript text or read-only sessions", () => {
    const onQuote = vi.fn();
    const view = render(
      <SessionTranscript
        events={[
          {
            id: "a1",
            kind: "agent-message",
            timestamp: "2026-12-15T06:45:00.000Z",
            content: "正常气泡正文",
            attachment_count: 0,
            truncated: false,
          },
        ]}
        labels={labels}
        locale="zh-CN"
        earlierLabel="更早消息"
        quote={{ layout: "desktop", agentLabel: "Agent Alpha", onQuote }}
      />,
    );

    const timeEl = view.container.querySelector("time")!;
    const timeText = timeEl.firstChild!;
    selectDomRange(timeText, 0, timeText, (timeText.textContent ?? "").length, makeRect(200));
    fireEvent.mouseUp(timeEl);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    cleanup();
    const roView = render(
      <DemoReader
        readOnly
        events={[
          {
            id: "a1",
            kind: "agent-message",
            content: "只读会话正文",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );
    const roBubble = roView.container.querySelector<HTMLElement>("[data-message-body]")!;
    const roText = findTextNode(roBubble, "只读会话正文");
    selectDomRange(roText, 0, roText, roText.data.length, makeRect(200));
    fireEvent.mouseUp(roBubble);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it("inserts at the composer caret position, preserves multi-paragraph plain text, flips below near top edge, and supports Ctrl+L on Windows", () => {
    document.documentElement.dataset.platform = "windows";
    const view = render(
      <DemoReader
        initialDraft="前文后文"
        events={[
          {
            id: "a-multi",
            kind: "agent-message",
            content: "第一段正文\n\n第二段正文",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(100, 0, 800, 400);

    // Place caret at offset 2 inside existing draft ("前文|后文")
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    textarea.setSelectionRange(2, 2);
    fireEvent.select(textarea);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const firstP = findTextNode(bubble, "第一段正文");
    const secondP = findTextNode(bubble, "第二段正文");
    // Selection near top of viewport (top=112, viewport.top=100) flips toolbar below
    selectDomRange(firstP, 0, secondP, secondP.data.length, makeRect(112, 120, 200, 40));
    fireEvent.mouseUp(bubble);

    const toolbar = screen.getByRole("toolbar", { name: "引用选中内容" });
    expect(toolbar).toHaveAttribute("data-placement", "below");
    expect(toolbar).toHaveTextContent("Ctrl+L");

    // Escape dismisses without inserting
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    expect(textarea.value).toBe("前文后文");

    // Re-activate and trigger via Ctrl+L on Windows
    selectDomRange(firstP, 0, secondP, secondP.data.length, makeRect(220, 120, 200, 40));
    fireEvent.mouseUp(bubble);
    fireEvent.keyDown(window, { key: "l", ctrlKey: true });

    expect(textarea.value).toBe(
      "前文\n\n> 第一段正文\n>\n> 第二段正文\n>\n> — Agent Alpha\n\n后文",
    );
    expect(document.activeElement).toBe(textarea);
  });

  it("F1: ignores inline queue textarea selection, interaction, and enabled state when quoting into the main composer", () => {
    function QueueComposerHarness({ mainBusy = false }: { mainBusy?: boolean }) {
      const viewportRef = useRef<HTMLElement | null>(null);
      const [message, setMessage] = useState("ABCDEFGHIJ");
      const [queueDraft, setQueueDraft] = useState("later");
      return (
        <SessionDetail
          layout="desktop"
          sessionId="s-queue"
          locale="zh-CN"
          labels={labels}
          jumpLabel="回到最新"
          viewportRef={viewportRef}
          history={{
            page: {
              events: [
                {
                  id: "a1",
                  kind: "agent-message",
                  content: "exact output",
                  attachment_count: 0,
                  truncated: false,
                },
              ],
              warnings: [],
            },
          }}
          quote={{
            agentLabel: "Agent Alpha",
            message,
            onChangeMessage: setMessage,
          }}
          composer={
            <BasicSessionComposer
              sessionId="s-queue"
              locale="zh-CN"
              labels={labels}
              value={message}
              busy={mainBusy}
              canSend={!mainBusy}
              canStop={false}
              onChange={setMessage}
              onSend={vi.fn(async () => {})}
              onStop={vi.fn()}
              references={null}
              contextUsage={null}
              beforeComposer={
                <form>
                  <textarea
                    data-slot="textarea"
                    aria-label="编辑待投项"
                    value={queueDraft}
                    onChange={(event) => setQueueDraft(event.currentTarget.value)}
                  />
                </form>
              }
            />
          }
        />
      );
    }

    const view = render(<QueueComposerHarness />);
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    // Select "ate" [1,4) inside the queue editor rendered before the main composer
    const queueTextarea = screen.getByLabelText("编辑待投项") as HTMLTextAreaElement;
    const mainTextarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.focus(queueTextarea);
    queueTextarea.setSelectionRange(1, 4);
    fireEvent.select(queueTextarea);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const textNode = findTextNode(bubble, "exact output");
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));

    // Main draft must append cleanly without deleting "BCD"; focus goes to main composer
    expect(mainTextarea.value).toBe("ABCDEFGHIJ\n\n> exact output\n>\n> — Agent Alpha\n\n");
    expect(queueTextarea.value).toBe("later");
    expect(document.activeElement).toBe(mainTextarea);

    // Subcase 2: main composer caret previously placed at "ABC|DEFGHIJ", then queue selects [1,4)
    fireEvent.change(mainTextarea, { target: { value: "ABCDEFGHIJ" } });
    fireEvent.focus(mainTextarea);
    mainTextarea.setSelectionRange(3, 3);
    fireEvent.select(mainTextarea);
    fireEvent.focus(queueTextarea);
    queueTextarea.setSelectionRange(1, 4);
    fireEvent.select(queueTextarea);
    viewport.focus();
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(mainTextarea.value).toBe("ABC\n\n> exact output\n>\n> — Agent Alpha\n\nDEFGHIJ");
    expect(queueTextarea.value).toBe("later");
    expect(document.activeElement).toBe(mainTextarea);

    // Subcase 3: main composer disabled while queue editor stays enabled must disable quoting
    view.rerender(<QueueComposerHarness mainBusy />);
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it("F4: refocuses the main textarea and collapses selection when quoting identical text over a full selection", () => {
    const initialQuote = "> 重复引用\n>\n> — Agent Alpha\n\n";
    const view = render(
      <DemoReader
        initialDraft={initialQuote}
        events={[
          {
            id: "a-same",
            kind: "agent-message",
            content: "重复引用",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    textarea.setSelectionRange(0, initialQuote.length);
    fireEvent.select(textarea);

    // Blur to transcript section as happens when dragging text in the transcript
    viewport.focus();
    expect(document.activeElement).toBe(viewport);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const textNode = findTextNode(bubble, "重复引用");
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));

    expect(textarea.value).toBe(initialQuote);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(initialQuote.length);
    expect(textarea.selectionEnd).toBe(initialQuote.length);
  });

  it("F5: ignores code toolbar labels on direct selection and excludes code copy-failure status text", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const view = render(
      <DemoReader
        events={[
          {
            id: "a-chrome",
            kind: "agent-message",
            content: "代码前正文\n\n```ts\nconst ok = 1;\n```\n\n代码后正文",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    // Selecting strictly the language label "TypeScript" inside the toolbar must NOT activate toolbar
    const langLabel = view.container.querySelector<HTMLElement>(
      ".session-code-block-language span",
    )!;
    const langText = langLabel.firstChild!;
    selectDomRange(langText, 0, langText, (langText.textContent ?? "").length, makeRect(180));
    fireEvent.mouseUp(langLabel);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Trigger copy failure so .session-code-block-error renders visible error text
    const copyButton = view.container.querySelector<HTMLButtonElement>(
      ".session-code-block-actions button:last-of-type",
    )!;
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    const errorEl = view.container.querySelector<HTMLElement>(".session-code-block-error")!;
    expect(errorEl.textContent?.trim()).toBeTruthy();

    // Selecting across prose before code through prose after code must exclude the copy-failure message
    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const beforeText = findTextNode(bubble, "代码前正文");
    const afterText = findTextNode(bubble, "代码后正文");
    selectDomRange(beforeText, 0, afterText, afterText.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));

    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      "> 代码前正文\n>\n> ```\n> const ok = 1;\n> ```\n>\n> 代码后正文\n>\n> — Agent Alpha\n\n",
    );
    expect(textarea.value).not.toContain(errorEl.textContent!.trim());
    expect(textarea.value).not.toContain("TypeScript");
  });

  it("F6: preserves selected leading blank lines inside code blocks and multiple blank lines in mixed prose+code selections", () => {
    const view = render(
      <DemoReader
        events={[
          {
            id: "a-blank-code",
            kind: "agent-message",
            content:
              "前段说明\n\n```ts\nfunction demo() {\n  const first = 7;\n\n\n  return first;\n}\n```\n\n后段说明",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    // Pure code selection starting right after "7;" -> "\n\n\n  return first;\n}"
    const codeEl = view.container.querySelector<HTMLElement>(
      "pre.session-code-block-content code",
    )!;
    const blankNode = findTextNode(codeEl, ";\n\n\n");
    const semiOffset = blankNode.data.indexOf(";") + 1;
    selectDomRange(blankNode, semiOffset, codeEl, codeEl.childNodes.length, makeRect(200));
    fireEvent.mouseUp(codeEl);
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));

    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      "> ```\n>\n>\n>\n>   return first;\n> }\n> ```\n>\n> — Agent Alpha\n\n",
    );

    // Reset draft and test mixed prose + code selection preserving both blank lines inside code
    fireEvent.change(textarea, { target: { value: "" } });
    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const beforeText = findTextNode(bubble, "前段说明");
    const afterText = findTextNode(bubble, "后段说明");
    selectDomRange(beforeText, 0, afterText, afterText.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));

    expect(textarea.value).toBe(
      "> 前段说明\n>\n> ```\n> function demo() {\n>   const first = 7;\n>\n>\n>   return first;\n> }\n> ```\n>\n> 后段说明\n>\n> — Agent Alpha\n\n",
    );
  });

  it("F7: dismisses toolbar and blocks commit when nested code block scrolls selection horizontally out of view", () => {
    const view = render(
      <DemoReader
        events={[
          {
            id: "a-horiz",
            kind: "agent-message",
            content: "```ts\nconst word = 'very long horizontal line for overflow testing';\n```",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);

    const pre = view.container.querySelector<HTMLElement>("pre.session-code-block-content")!;
    pre.style.overflowX = "auto";
    pre.getBoundingClientRect = () => makeRect(180, 260, 760, 80);

    const codeText = findTextNode(pre, "const");
    let selectionRect = makeRect(200, 280, 70, 20);
    const range = selectDomRange(codeText, 0, codeText, codeText.data.length, selectionRect);
    range.getBoundingClientRect = () => selectionRect;
    range.getClientRects = () => [selectionRect] as unknown as DOMRectList;

    fireEvent.mouseUp(pre);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    // Horizontal scroll moves selection rect to [41, 111], still inside viewport [0,1280] but outside <pre> [260,1020]
    selectionRect = makeRect(200, 41, 70, 20);
    fireEvent.scroll(pre);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Shortcut while scrolled out must NOT insert anything
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe("");

    // Pre-commit visibility re-check: even if geometry leaves <pre> bounds without a scroll event, clicking Quote aborts
    selectionRect = makeRect(200, 280, 70, 20);
    fireEvent.mouseUp(pre);
    const quoteButton = screen.getByRole("button", { name: /引用/ });
    selectionRect = makeRect(200, -359, 70, 20);
    fireEvent.click(quoteButton);
    expect(textarea.value).toBe("");
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it.each(["scroll", "click", "shortcut"])(
    "F7: ignores the gap between clipped code fragments when triggered by %s",
    (trigger) => {
      const onSend = vi.fn(async () => {});
      const view = render(
        <DemoReader
          initialDraft="Keep the draft"
          onSend={onSend}
          events={[
            {
              id: "a-multiline",
              kind: "agent-message",
              content: "```ts\nconst rightSide = 1;\nconst leftSide = 2;\n```",
              attachment_count: 0,
              truncated: false,
            },
          ]}
        />,
      );
      const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
      viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
      const pre = view.container.querySelector<HTMLElement>("pre.session-code-block-content")!;
      pre.style.overflowX = "auto";
      pre.getBoundingClientRect = () => makeRect(180, 260, 760, 80);

      const start = findTextNode(pre, "rightSide");
      const end = findTextNode(pre, "leftSide");
      let right = 990;
      const leftBox = makeRect(220, 40, 70, 20);
      const rightBox = () => makeRect(200, right, 70, 20);
      const lineBreak = makeRect(200, 500, 0, 20);
      const range = selectDomRange(
        start,
        start.data.indexOf("rightSide"),
        end,
        end.data.indexOf("leftSide") + "leftSide".length,
      );
      range.getBoundingClientRect = () => makeRect(200, 40, right + 30, 40);
      range.getClientRects = () => [rightBox(), lineBreak, leftBox] as unknown as DOMRectList;
      vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
        if (this.startContainer === start) {
          return (start === end
            ? [rightBox(), lineBreak, leftBox]
            : [rightBox()]) as unknown as DOMRectList;
        }
        return (this.startContainer === end ? [leftBox] : []) as unknown as DOMRectList;
      });
      fireEvent.mouseUp(pre);
      const toolbar = screen.getByRole("toolbar", { name: "引用选中内容" });
      expect(toolbar).toBeInTheDocument();

      // The right fragment moves past the code viewport. The left fragment and
      // zero-width line break still leave an enclosing rectangle across the viewport.
      right = 1100;
      if (trigger === "scroll") {
        fireEvent.scroll(pre);
        expect(toolbar).not.toBeInTheDocument();
      }
      if (trigger === "click") fireEvent.click(screen.getByRole("button", { name: /引用/ }));
      else fireEvent.keyDown(window, { key: "l", metaKey: true });

      expect(screen.getByLabelText("输入消息")).toHaveValue("Keep the draft");
      expect(toolbar).not.toBeInTheDocument();
      expect(onSend).not.toHaveBeenCalled();
    },
  );

  it("F7 multi-range: keeps toolbar when first range scrolls out while second range in same bubble stays visible, quotes all selected segments without gap text, and withdraws when all ranges scroll out", () => {
    const onSend = vi.fn(async () => {});
    const timestamp = "2026-12-15T10:30:00.000Z";
    const expectedTime = new Date(timestamp).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const view = render(
      <DemoReader
        initialDraft="KEEP"
        onSend={onSend}
        events={[
          {
            id: "a-multi",
            kind: "agent-message",
            timestamp,
            content: "```ts\nconst alpha = item.status;\n```",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
    const pre = view.container.querySelector<HTMLElement>("pre.session-code-block-content")!;
    pre.style.overflowX = "auto";
    pre.getBoundingClientRect = () => makeRect(180, 257, 766, 80); // x in [257, 1023]

    const firstNode = findTextNode(pre, "const");
    const secondNode = findTextNode(pre, "item");
    const statusNode = findTextNode(pre, "status");
    const firstStart = firstNode.data.indexOf("const");
    const secondStart = secondNode.data.indexOf("item");
    const statusEnd = statusNode.data.indexOf("status") + "status".length;

    let firstRect = makeRect(200, 271, 39.17, 20);
    let secondRect = makeRect(200, 686.17, 86.16, 20);

    const range1 = createDomRange(
      firstNode,
      firstStart,
      firstNode,
      firstStart + "const".length,
      () => firstRect,
    );
    const range2 = createDomRange(secondNode, secondStart, statusNode, statusEnd, () => secondRect);
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      if (this.startContainer === firstNode) return [firstRect] as unknown as DOMRectList;
      if (this.startContainer === secondNode || this.startContainer === statusNode) {
        return [secondRect] as unknown as DOMRectList;
      }
      return [] as unknown as DOMRectList;
    });

    const mocked = mockMultiRangeSelection([range1, range2]);

    // Case 1: Both ranges visible (even if provided in reverse order) -> toolbar activates
    // and Cmd+L quotes BOTH segments in document order without unselected gap text
    mocked.setRanges([range2, range1]);
    fireEvent.mouseUp(pre);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      `KEEP\n\n> \`\`\`\n> const\n> item.status\n> \`\`\`\n>\n> — Agent Alpha · ${expectedTime}\n\n`,
    );
    expect(textarea.value).not.toContain("alpha");
    expect(onSend).not.toHaveBeenCalled();

    // Reset draft and re-select both ranges
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    mocked.setRanges([range1, range2]);
    fireEvent.mouseUp(pre);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    // Case 2: Scroll horizontally 250px right -> range1 at [21, 60.17] is clipped out,
    // range2 at [436.17, 522.33] stays fully visible -> toolbar remains anchored to range2 and still quotes both
    firstRect = makeRect(200, 21, 39.17, 20);
    secondRect = makeRect(200, 436.17, 86.16, 20);
    fireEvent.scroll(pre);
    const toolbarAfterScroll = screen.getByRole("toolbar", { name: "引用选中内容" });
    expect(toolbarAfterScroll).toBeInTheDocument();
    const toolbarLeft = Number.parseFloat(toolbarAfterScroll.style.left);
    expect(toolbarLeft).toBeCloseTo((436.17 + 522.33) / 2, 1);

    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toBe(
      `KEEP\n\n> \`\`\`\n> const\n> item.status\n> \`\`\`\n>\n> — Agent Alpha · ${expectedTime}\n\n`,
    );
    expect(textarea.value).not.toContain("alpha");

    // Case 3: First range is ALREADY scrolled out when user Cmd-drags second visible range -> activates immediately
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    mocked.setRanges([range1]);
    fireEvent.mouseUp(pre);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    mocked.setRanges([range1, range2]);
    fireEvent.mouseUp(pre);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    // Case 4: Second range also scrolls out -> toolbar disappears and shortcut leaves draft untouched
    secondRect = makeRect(200, 1100, 86.16, 20);
    fireEvent.scroll(pre);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toBe("KEEP");
    expect(onSend).not.toHaveBeenCalled();

    // Case 5: Pre-commit re-check when both ranges leave viewport before scroll event fires
    secondRect = makeRect(200, 436.17, 86.16, 20);
    fireEvent.mouseUp(pre);
    const quoteButton = screen.getByRole("button", { name: /引用/ });
    secondRect = makeRect(200, 1100, 86.16, 20);
    fireEvent.click(quoteButton);
    expect(textarea.value).toBe("KEEP");
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("F7 multi-range: enforces first-bubble boundary and ignores code-block chrome ranges", () => {
    const view = render(
      <DemoReader
        initialDraft="KEEP"
        events={[
          {
            id: "a-first",
            kind: "agent-message",
            content: "```ts\nconst one = 1;\n```",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "a-second",
            kind: "agent-message",
            content: "Second bubble visible text",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
    const bubbles = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const firstBubble = bubbles[0]!;
    const secondBubble = bubbles[1]!;
    const pre = firstBubble.querySelector<HTMLElement>("pre.session-code-block-content")!;
    pre.style.overflowX = "auto";
    pre.getBoundingClientRect = () => makeRect(180, 257, 766, 80);

    const codeNode = findTextNode(pre, "const");
    const chromeToolbar = firstBubble.querySelector<HTMLElement>(".session-code-block-toolbar")!;
    const chromeNode = findTextNode(chromeToolbar, "TypeScript");
    const secondNode = findTextNode(secondBubble, "Second bubble");

    let codeRect = makeRect(200, 300, 60, 20);
    const chromeRect = makeRect(160, 300, 80, 20);
    const secondRect = makeRect(320, 300, 140, 20);

    const codeRange = createDomRange(
      codeNode,
      codeNode.data.indexOf("const"),
      codeNode,
      codeNode.data.indexOf("const") + "const".length,
      () => codeRect,
    );
    const chromeRange = createDomRange(
      chromeNode,
      0,
      chromeNode,
      chromeNode.data.length,
      () => chromeRect,
    );
    const secondRange = createDomRange(
      secondNode,
      0,
      secondNode,
      "Second bubble".length,
      () => secondRect,
    );

    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      if (this.startContainer === codeNode) return [codeRect] as unknown as DOMRectList;
      if (this.startContainer === chromeNode) return [chromeRect] as unknown as DOMRectList;
      if (this.startContainer === secondNode) return [secondRect] as unknown as DOMRectList;
      return [] as unknown as DOMRectList;
    });

    // Cross-bubble multi-range: only first bubble is quoted; when first bubble's range scrolls out,
    // second bubble's visibility must NOT keep toolbar active.
    const mocked = mockMultiRangeSelection([codeRange, secondRange]);
    fireEvent.mouseUp(secondBubble);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toContain("> const");
    expect(textarea.value).not.toContain("Second bubble");

    fireEvent.change(textarea, { target: { value: "KEEP" } });
    codeRect = makeRect(200, 10, 60, 20); // offscreen relative to [257, 1023]
    mocked.setRanges([codeRange, secondRange]);
    fireEvent.mouseUp(secondBubble);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Ignored chrome visible + code offscreen in same bubble -> must NOT keep toolbar active
    mocked.setRanges([chromeRange, codeRange]);
    fireEvent.mouseUp(firstBubble);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // Ignored chrome + visible code in same bubble -> quotes only code, never chrome text
    codeRect = makeRect(200, 300, 60, 20);
    mocked.setRanges([chromeRange, codeRange]);
    fireEvent.mouseUp(firstBubble);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toContain("> const");
    expect(textarea.value).not.toContain("TypeScript");
  });

  it("F7续: merges overlapping, adjacent, contained, duplicate, and cross-span contiguous ranges without splitting identifiers while preserving disjoint gaps", () => {
    const view = render(
      <DemoReader
        initialDraft="KEEP"
        events={[
          {
            id: "a-contiguous",
            kind: "agent-message",
            content: "```ts\nconst selectedItems = item.status;\n```",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const pre = bubble.querySelector<HTMLElement>("pre.session-code-block-content")!;
    pre.style.overflowX = "auto";
    pre.getBoundingClientRect = () => makeRect(180, 257, 766, 80);

    const rect = makeRect(200, 320, 220, 20);
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      return [rect] as unknown as DOMRectList;
    });

    const identNode = findTextNode(pre, "selectedItems");
    const identOffset = identNode.data.indexOf("selectedItems");
    const identRectRange = (start: number, end: number) =>
      createDomRange(identNode, identOffset + start, identNode, identOffset + end, () => rect);

    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    const mocked = mockMultiRangeSelection([]);

    const quoteRanges = (ranges: Range[], via: "button" | "shortcut" = "button") => {
      fireEvent.change(textarea, { target: { value: "KEEP" } });
      mocked.setRanges(ranges);
      fireEvent.mouseUp(pre);
      expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
      if (via === "button") {
        fireEvent.click(screen.getByRole("button", { name: /引用/ }));
      } else {
        fireEvent.keyDown(window, { key: "l", metaKey: true });
      }
      return textarea.value;
    };

    // 1. Firefox-normalized exact adjacent split: "select" [0,6) + "edItems" [6,13)
    const adj1 = identRectRange(0, 6);
    const adj2 = identRectRange(6, 13);
    expect(quoteRanges([adj1, adj2], "button")).toBe(
      "KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );
    // Live selection Range objects must never be mutated in place
    expect(adj1.endOffset).toBe(identOffset + 6);
    expect(quoteRanges([adj1, adj2], "shortcut")).toBe(
      "KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );

    // 2. Partially overlapping ranges (forward and reverse drag order): "selected" [0,8) + "edItems" [6,13)
    expect(quoteRanges([identRectRange(0, 8), identRectRange(6, 13)])).toBe(
      "KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );
    expect(quoteRanges([identRectRange(6, 13), identRectRange(0, 8)])).toBe(
      "KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );

    // 3. Duplicate identical ranges, fully contained range, and chained overlap + adjacency
    expect(quoteRanges([identRectRange(0, 8), identRectRange(0, 8)])).toBe(
      "KEEP\n\n> ```\n> selected\n> ```\n>\n> — Agent Alpha\n\n",
    );
    expect(quoteRanges([identRectRange(0, 13), identRectRange(2, 8)])).toBe(
      "KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );
    expect(
      quoteRanges([
        identRectRange(0, 4),
        identRectRange(3, 7),
        identRectRange(7, 10),
        identRectRange(9, 13),
      ]),
    ).toBe("KEEP\n\n> ```\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n");

    // 4. Adjacent across syntax-highlighted inline span boundary: "item" + "." + "status"
    const itemNode = findTextNode(pre, "item");
    const statusNode = findTextNode(pre, "status");
    const dotNode = findTextNode(pre, ".");
    const itemRange = createDomRange(
      itemNode,
      itemNode.data.indexOf("item"),
      itemNode,
      itemNode.data.indexOf("item") + 4,
      () => rect,
    );
    const dotRange = createDomRange(
      dotNode,
      dotNode.data.indexOf("."),
      dotNode,
      dotNode.data.indexOf(".") + 1,
      () => rect,
    );
    const statusRange = createDomRange(
      statusNode,
      statusNode.data.indexOf("status"),
      statusNode,
      statusNode.data.indexOf("status") + 6,
      () => rect,
    );
    expect(quoteRanges([itemRange, dotRange, statusRange])).toBe(
      "KEEP\n\n> ```\n> item.status\n> ```\n>\n> — Agent Alpha\n\n",
    );

    // 5. Disjoint ranges separated only by whitespace/unselected code must stay separated without leaking middle source
    const constNode = findTextNode(pre, "const");
    const constRange = createDomRange(
      constNode,
      constNode.data.indexOf("const"),
      constNode,
      constNode.data.indexOf("const") + 5,
      () => rect,
    );
    expect(quoteRanges([constRange, identRectRange(0, 13)])).toBe(
      "KEEP\n\n> ```\n> const\n> selectedItems\n> ```\n>\n> — Agent Alpha\n\n",
    );
    expect(quoteRanges([constRange, itemRange])).toBe(
      "KEEP\n\n> ```\n> const\n> item\n> ```\n>\n> — Agent Alpha\n\n",
    );
  });

  it("S1: blocks underlying quote shortcut when a real ShortcutHelpDialog modal is open", () => {
    initializeI18n("zh-CN");
    function ModalHarness() {
      const [helpOpen, setHelpOpen] = useState(false);
      return (
        <>
          <DemoReader
            initialDraft="Original"
            events={[
              {
                id: "a-modal",
                kind: "agent-message",
                content: "底层会话正文",
                attachment_count: 0,
                truncated: false,
              },
            ]}
          />
          <button type="button" onClick={() => setHelpOpen(true)}>
            打开帮助
          </button>
          <ShortcutHelpDialog open={helpOpen} onOpenChange={setHelpOpen} />
        </>
      );
    }

    const view = render(<ModalHarness />);
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
    const textNode = findTextNode(bubble, "底层会话正文");
    selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
    fireEvent.mouseUp(bubble);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    // Open real ShortcutHelpDialog (uses @agentkib/ui Dialog with data-slot="dialog-content"[data-open], no aria-modal)
    fireEvent.click(screen.getByRole("button", { name: "打开帮助" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("data-slot", "dialog-content");
    expect(dialog).toHaveAttribute("data-open");
    expect(dialog).not.toHaveAttribute("aria-modal", "true");

    const closeButton = dialog.querySelector<HTMLButtonElement>("button")!;
    closeButton.focus();

    // Pressing Cmd+L (macOS) or Ctrl+L (Windows) while dialog is open must NOT mutate draft or steal focus
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.keyDown(closeButton, { key: "l", metaKey: true });
    expect(textarea.value).toBe("Original");
    expect(document.activeElement).not.toBe(textarea);

    document.documentElement.dataset.platform = "windows";
    fireEvent.keyDown(closeButton, { key: "l", ctrlKey: true });
    expect(textarea.value).toBe("Original");
    expect(document.activeElement).not.toBe(textarea);
  });

  it("F1.1: rejects selections with endpoints outside quotable message bodies while preserving cross-bubble body selections and valid multi-range filtering", () => {
    const view = render(
      <DemoReader
        initialDraft="KEEP"
        events={[
          {
            id: "u1",
            kind: "user-message",
            timestamp: "2026-12-15T06:00:00.000Z",
            content: "qrst",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "t1",
            kind: "tool-summary",
            turn_id: "turn-1",
            tool_status: "completed",
            content: "read_file",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "a1",
            kind: "agent-message",
            turn_id: "turn-1",
            timestamp: "2026-12-15T06:01:00.000Z",
            content: "ABCDE\n\n```ts\nconst codeLine = 1;\n```",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    expect(bodies).toHaveLength(2);
    const firstBody = bodies[0]!;
    const secondBody = bodies[1]!;
    const firstText = findTextNode(firstBody, "qrst");
    const secondText = findTextNode(secondBody, "ABCDE");
    const times = view.container.querySelectorAll<HTMLElement>("time");
    expect(times.length).toBeGreaterThanOrEqual(2);
    const firstTimeText = times[0]!.firstChild as Text;
    const secondTimeText = times[1]!.firstChild as Text;
    const processButton = view.container.querySelector<HTMLElement>("button[aria-expanded]")!;
    const processText = findTextNode(processButton, "执行过程");
    const toolbarLang = view.container.querySelector<HTMLElement>(
      ".session-code-block-language span",
    )!;
    const toolbarLangText = toolbarLang.firstChild as Text;
    const codeText = findTextNode(
      secondBody.querySelector("pre.session-code-block-content")!,
      "codeLine",
    );

    // 1. External drag-in: <time> -> body ABCDE must NOT activate
    selectDomRange(firstTimeText, 1, secondText, 2, makeRect(180));
    fireEvent.mouseUp(secondBody);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 2. External drag-out: body qrst -> <time> must NOT activate
    selectDomRange(firstText, 1, firstTimeText, firstTimeText.data.length, makeRect(180));
    fireEvent.mouseUp(times[0]!);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 3. Both endpoints external timestamps enclosing the second bubble must NOT activate
    selectDomRange(firstTimeText, 0, secondTimeText, secondTimeText.data.length, makeRect(180));
    fireEvent.mouseUp(times[1]!);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 4. Process row button text -> body ABCDE must NOT activate
    selectDomRange(processText, 0, secondText, 3, makeRect(180));
    fireEvent.mouseUp(secondBody);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 5. Ignored code toolbar label -> code text must NOT activate
    selectDomRange(toolbarLangText, 0, codeText, 4, makeRect(180));
    fireEvent.mouseUp(secondBody);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 6. Valid cross-bubble selection (body 1 -> body 2 crossing time/process UI) MUST still clip to first bubble
    selectDomRange(firstText, 1, secondText, 3, makeRect(180));
    fireEvent.mouseUp(secondBody);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toContain("> rst");
    expect(textarea.value).not.toContain("ABC");

    // 7. Mixed multi-range: invalid external range + valid body range -> drops invalid range and quotes valid body range
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    const invalidExternalRange = createDomRange(firstTimeText, 0, secondText, 2, () =>
      makeRect(180),
    );
    const validBodyRange = createDomRange(secondText, 2, secondText, 5, () => makeRect(210));
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      return [makeRect(210)] as unknown as DOMRectList;
    });
    mockMultiRangeSelection([invalidExternalRange, validBodyRange]);
    fireEvent.mouseUp(secondBody);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    expect(textarea.value).toContain("> CDE");
    expect(textarea.value).not.toContain("> AB");
  });

  it("R2.4: skips first bubble when only touched at a zero-character boundary without switching away from an offscreen non-empty first bubble", () => {
    const view = render(
      <DemoReader
        initialDraft="KEEP"
        events={[
          {
            id: "u1",
            kind: "user-message",
            content: "FIRST",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "a1",
            kind: "agent-message",
            content: "SECOND body",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);

    const bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const firstText = findTextNode(bodies[0]!, "FIRST");
    const secondText = findTextNode(bodies[1]!, "SECOND body");

    // Trailing offset of bubble 1 (0 selected chars in bubble 1) -> offset 3 of bubble 2 ("SEC")
    selectDomRange(firstText, firstText.data.length, secondText, 3, makeRect(200));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe("KEEP\n\n> SEC\n>\n> — Agent Alpha\n\n");

    // Counter-check: when bubble 1 DOES have selected text ("RST") that is offscreen, must NOT switch to visible bubble 2
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      if (this.startContainer === firstText) return [makeRect(-100)] as unknown as DOMRectList;
      if (this.startContainer === secondText) return [makeRect(200)] as unknown as DOMRectList;
      return [] as unknown as DOMRectList;
    });
    selectDomRange(firstText, 2, secondText, 3, makeRect(-100));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it("R2.1: binds quote selection against streaming mutations, endpoint drift, row replacement, and mid-drag updates while keeping untouched selections active", async () => {
    function StreamingHarness({
      events,
      streamText,
      liveTurnId = "turn-live",
    }: {
      events: ConversationEvent[];
      streamText?: string;
      liveTurnId?: string;
    }) {
      const viewportRef = useRef<HTMLElement | null>(null);
      const [message, setMessage] = useState("KEEP");
      return (
        <SessionDetail
          layout="desktop"
          sessionId="s-stream"
          locale="zh-CN"
          labels={labels}
          jumpLabel="回到最新"
          viewportRef={viewportRef}
          history={{
            page: { events, warnings: [] },
            live: streamText
              ? {
                  sessionId: "s-stream",
                  status: "running",
                  turnId: liveTurnId,
                  streamText,
                  approvals: [],
                }
              : null,
          }}
          quote={{ agentLabel: "Assistant", message, onChangeMessage: setMessage }}
          composer={
            <BasicSessionComposer
              sessionId="s-stream"
              locale="zh-CN"
              labels={labels}
              value={message}
              busy={false}
              canSend
              canStop={false}
              onChange={setMessage}
              onSend={vi.fn(async () => {})}
              onStop={vi.fn()}
              references={null}
              contextUsage={null}
            />
          }
        />
      );
    }

    const historyEvent: ConversationEvent = {
      id: "h-1",
      kind: "agent-message",
      content: "History paragraph untouched",
      attachment_count: 0,
      truncated: false,
    };

    const view = render(<StreamingHarness events={[historyEvent]} streamText="Short" />);
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;

    // 1. Same-node streaming append ("Short" -> "Short text extension") must dismiss toolbar and block commit
    let bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const shortNode = findTextNode(bodies[1]!, "Short");
    selectDomRange(shortNode, 0, shortNode, 5, makeRect(220));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    view.rerender(<StreamingHarness events={[historyEvent]} streamText="Short text extension" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toBe("KEEP");

    // 2. Cross-paragraph endpoint drift ("ABCD\n\nSecond part" -> "ABCD\n\nSecond part appended", endOffset 6 -> 0)
    view.rerender(<StreamingHarness events={[historyEvent]} streamText={"ABCD\n\nSecond part"} />);
    bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const p1Text = findTextNode(bodies[1]!, "ABCD");
    const p2Text = findTextNode(bodies[1]!, "Second part");
    const driftRange = selectDomRange(p1Text, 2, p2Text, 6, makeRect(220));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    view.rerender(
      <StreamingHarness events={[historyEvent]} streamText={"ABCD\n\nSecond part appended"} />,
    );
    // Simulate Chromium endpoint drift from offset 6 -> 0 after streaming re-parse
    const updatedP2 = findTextNode(
      view.container.querySelectorAll<HTMLElement>("[data-message-body]")[1]!,
      "Second part appended",
    );
    driftRange.setEnd(updatedP2, 0);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(textarea.value).toBe("KEEP");

    // 3. Untouched historical message selection remains active while streaming message grows
    bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const historyText = findTextNode(bodies[0]!, "History");
    selectDomRange(historyText, 0, historyText, "History".length, makeRect(120));
    fireEvent.mouseUp(bodies[0]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    view.rerender(
      <StreamingHarness events={[historyEvent]} streamText={"ABCD\n\nSecond part appended more"} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    expect(textarea.value).toBe("KEEP\n\n> History\n>\n> — Assistant\n\n");

    // 3b. Untouched paragraph 1 ("ABCD") inside the streaming bubble remains active when paragraph 2 appends
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const stableP1 = findTextNode(bodies[1]!, "ABCD");
    selectDomRange(stableP1, 0, stableP1, 4, makeRect(200));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    view.rerender(
      <StreamingHarness
        events={[historyEvent]}
        streamText={"ABCD\n\nSecond part appended even more"}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /引用/ }));
    expect(textarea.value).toBe("KEEP\n\n> ABCD\n>\n> — Assistant\n\n");

    // 4. Row replacement: ephemeral live row replaced by persisted history row with same content must dismiss
    fireEvent.change(textarea, { target: { value: "KEEP" } });
    view.rerender(<StreamingHarness events={[historyEvent]} streamText="Final reply" />);
    bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const liveFinalText = findTextNode(bodies[1]!, "Final reply");
    selectDomRange(liveFinalText, 0, liveFinalText, "Final reply".length, makeRect(220));
    fireEvent.mouseUp(bodies[1]!);
    expect(screen.getByRole("toolbar", { name: "引用选中内容" })).toBeInTheDocument();

    view.rerender(
      <StreamingHarness
        events={[
          historyEvent,
          {
            id: "a-persisted",
            kind: "agent-message",
            content: "Final reply",
            attachment_count: 0,
            truncated: false,
          },
        ]}
        streamText={undefined}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();

    // 5. Streaming mutation during an unfinished drag (between mousedown and mouseup) must NOT activate on that bubble
    view.rerender(<StreamingHarness events={[historyEvent]} streamText="Dragging draft" />);
    bodies = view.container.querySelectorAll<HTMLElement>("[data-message-body]");
    const liveBody = bodies[1]!;
    fireEvent.mouseDown(liveBody);
    view.rerender(<StreamingHarness events={[historyEvent]} streamText="Dragging draft mutated" />);
    const mutatedLiveBody = view.container.querySelectorAll<HTMLElement>("[data-message-body]")[1]!;
    const mutatedText = findTextNode(mutatedLiveBody, "Dragging draft mutated");
    selectDomRange(mutatedText, 0, mutatedText, 8, makeRect(220));
    fireEvent.mouseUp(mutatedLiveBody);
    expect(screen.queryByRole("toolbar", { name: "引用选中内容" })).toBeNull();
  });

  it("R2.2: inserts and replaces draft selections through a native undoable edit transaction without submitting", () => {
    const onSend = vi.fn(async () => {});
    const view = render(
      <DemoReader
        initialDraft="abcXYZdef"
        onSend={onSend}
        events={[
          {
            id: "a1",
            kind: "agent-message",
            content: "Alpha",
            attachment_count: 0,
            truncated: false,
          },
        ]}
      />,
    );

    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
    const textarea = screen.getByLabelText("输入消息") as HTMLTextAreaElement;
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;

    type UndoEntry = {
      beforeValue: string;
      beforeStart: number;
      beforeEnd: number;
      afterValue: string;
      afterCaret: number;
    };
    const undoStack: UndoEntry[] = [];
    const redoStack: UndoEntry[] = [];
    const execCommandCalls: Array<{ command: string; value: string }> = [];

    const applyTextareaValue = (
      el: HTMLTextAreaElement,
      nextValue: string,
      caretStart: number,
      caretEnd = caretStart,
    ) => {
      nativeValueSetter.call(el, nextValue);
      el.setSelectionRange(caretStart, caretEnd);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: vi.fn((command: string, _showUI?: boolean, value = "") => {
        execCommandCalls.push({ command, value });
        const active = document.activeElement;
        if (!(active instanceof HTMLTextAreaElement)) return false;
        if (command === "insertText") {
          const beforeValue = active.value;
          const beforeStart = active.selectionStart ?? beforeValue.length;
          const beforeEnd = active.selectionEnd ?? beforeValue.length;
          const afterValue =
            beforeValue.slice(0, beforeStart) + value + beforeValue.slice(beforeEnd);
          const afterCaret = beforeStart + value.length;
          undoStack.push({ beforeValue, beforeStart, beforeEnd, afterValue, afterCaret });
          redoStack.length = 0;
          applyTextareaValue(active, afterValue, afterCaret);
          return true;
        }
        if (command === "undo") {
          const entry = undoStack.pop();
          if (!entry) return false;
          redoStack.push(entry);
          applyTextareaValue(active, entry.beforeValue, entry.beforeStart, entry.beforeEnd);
          return true;
        }
        if (command === "redo") {
          const entry = redoStack.pop();
          if (!entry) return false;
          undoStack.push(entry);
          applyTextareaValue(active, entry.afterValue, entry.afterCaret);
          return true;
        }
        return false;
      }),
    });

    try {
      // Select "XYZ" [3, 6) inside "abcXYZdef"
      fireEvent.focus(textarea);
      textarea.setSelectionRange(3, 6);
      fireEvent.select(textarea);

      const bubble = view.container.querySelector<HTMLElement>("[data-message-body]")!;
      const textNode = findTextNode(bubble, "Alpha");
      selectDomRange(textNode, 0, textNode, textNode.data.length, makeRect(200));
      fireEvent.mouseUp(bubble);
      fireEvent.click(screen.getByRole("button", { name: /引用/ }));

      const expectedAfterQuote = "abc\n\n> Alpha\n>\n> — Agent Alpha\n\ndef";
      expect(execCommandCalls).toEqual([
        { command: "insertText", value: "\n\n> Alpha\n>\n> — Agent Alpha\n\n" },
      ]);
      expect(undoStack).toHaveLength(1);
      expect(textarea.value).toBe(expectedAfterQuote);
      expect(document.activeElement).toBe(textarea);
      expect(textarea.selectionStart).toBe(expectedAfterQuote.length - 3);
      expect(textarea.selectionEnd).toBe(expectedAfterQuote.length - 3);
      expect(onSend).not.toHaveBeenCalled();

      // Single undo restores "abcXYZdef" and its replaced range; single redo restores the quote
      act(() => {
        document.execCommand("undo");
      });
      expect(textarea.value).toBe("abcXYZdef");
      expect(textarea.selectionStart).toBe(3);
      expect(textarea.selectionEnd).toBe(6);

      act(() => {
        document.execCommand("redo");
      });
      expect(textarea.value).toBe(expectedAfterQuote);

      // Subsequent typing stacks cleanly after the quote transaction and unwinds in order
      act(() => {
        document.execCommand("insertText", false, "TAIL");
      });
      expect(textarea.value).toBe("abc\n\n> Alpha\n>\n> — Agent Alpha\n\nTAILdef");
      act(() => {
        document.execCommand("undo");
      });
      expect(textarea.value).toBe(expectedAfterQuote);
      act(() => {
        document.execCommand("undo");
      });
      expect(textarea.value).toBe("abcXYZdef");
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        Reflect.deleteProperty(document, "execCommand");
      }
    }
  });

  it("R2.3: keeps quoted Markdown metacharacters, links, images, code fences, truncation boundaries, and attribution literal under SafeMarkdown", () => {
    const vectors = [
      {
        raw: "# Heading",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
          expect(root.textContent).toContain("# Heading");
        },
      },
      {
        raw: "```",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("pre")).toBeNull();
          expect(root.textContent).toContain("```");
          const paragraphs = Array.from(root.querySelectorAll("blockquote > p")).map((p) =>
            p.textContent?.trim(),
          );
          expect(paragraphs).toContain("— 你");
        },
      },
      {
        raw: "<b>MARK</b>",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("b")).toBeNull();
          expect(root.textContent).toContain("<b>MARK</b>");
        },
      },
      {
        raw: "[label](https://example.invalid/)",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("a")).toBeNull();
          expect(root.textContent).toContain("[label](https://example.invalid/)");
        },
      },
      {
        raw: "[label](mailto:review@example.invalid)",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("a")).toBeNull();
          expect(root.textContent).toContain("[label](mailto:review@example.invalid)");
        },
      },
      {
        raw: "![badge](https://example.invalid/)",
        assert: (root: HTMLElement) => {
          expect(root.querySelector('img, [role="img"]')).toBeNull();
          expect(root.textContent).toContain("![badge](https://example.invalid/)");
        },
      },
      {
        raw: "![badge](./fixture.png)",
        assert: (root: HTMLElement) => {
          expect(root.querySelector('img, [role="img"]')).toBeNull();
          expect(root.textContent).toContain("![badge](./fixture.png)");
        },
      },
      {
        raw: "https://www.example.invalid/path and www.example.invalid and review@example.invalid",
        assert: (root: HTMLElement) => {
          expect(root.querySelector("a")).toBeNull();
          expect(root.textContent).toContain(
            "https://www.example.invalid/path and www.example.invalid and review@example.invalid",
          );
        },
      },
    ];

    for (const vector of vectors) {
      const formatted = formatTranscriptQuote({
        text: vector.raw,
        role: "user",
        locale: "zh-CN",
      });
      const { container, unmount } = render(<SafeMarkdown text={formatted} locale="zh-CN" />);
      vector.assert(container);
      unmount();
    }

    // Code block containing ``` must stay closed so attribution stays an independent paragraph
    const fencedQuote = formatTranscriptQuote({
      text: "const fence = '```';\n  return fence;",
      role: "assistant",
      agentLabel: "Agent Alpha",
      inCodeBlock: true,
      locale: "zh-CN",
    });
    const fencedView = render(<SafeMarkdown text={fencedQuote} locale="zh-CN" />);
    const renderedPre = fencedView.container.querySelector("blockquote pre");
    expect(renderedPre).not.toBeNull();
    expect(renderedPre!.textContent).toContain("const fence = '```';");
    expect(renderedPre!.textContent).toContain("  return fence;");
    expect(renderedPre!.textContent).not.toContain("— Agent Alpha");
    expect(fencedView.container.querySelector("blockquote > p")?.textContent).toBe("— Agent Alpha");
    fencedView.unmount();

    // Truncation MUST happen before escaping/fencing so boundary markers never break out
    const truncatedHtml = formatTranscriptQuote({
      text: `${"a".repeat(QUOTE_MAX_CHARS - 1)}<b>MARK</b>`,
      role: "user",
      locale: "zh-CN",
    });
    const truncView = render(<SafeMarkdown text={truncatedHtml} locale="zh-CN" />);
    expect(truncView.container.querySelector("b")).toBeNull();
    expect(truncView.container.textContent).toContain("<…（已截断）");
    truncView.unmount();

    // Multiline / Markdown-containing agentLabel must stay a single literal attribution line inside blockquote
    const hostileAuthor = formatTranscriptQuote({
      text: "Safe body",
      role: "assistant",
      agentLabel: "Bot\n# Injected\n[click](https://example.invalid/)\n<b>X</b>",
      locale: "zh-CN",
    });
    const authorLines = hostileAuthor.split("\n");
    expect(authorLines.every((line) => line.startsWith(">"))).toBe(true);
    const authorView = render(<SafeMarkdown text={hostileAuthor} locale="zh-CN" />);
    expect(authorView.container.querySelector("h1, a, b")).toBeNull();
    expect(authorView.container.textContent).toContain(
      "— Bot # Injected [click](https://example.invalid/) <b>X</b>",
    );
    authorView.unmount();

    // CSS toolbar animation tokens align with the shared --motion-* token registry (#1099/#1077)
    const toolbarCss = readFileSync(
      resolve(
        __dirname,
        "../../../../../../../../packages/session-ui/src/transcript-quote-toolbar.css",
      ),
      "utf8",
    );
    expect(toolbarCss).toContain("var(--motion-normal, 180ms)");
    expect(toolbarCss).toContain("var(--motion-micro, 120ms)");
    expect(toolbarCss).toContain("var(--motion-ease-standard, cubic-bezier(0.22, 1, 0.36, 1))");
  });
});
