// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";
import {
  CrossSessionReferenceCard,
  REFERENCE_COLLAPSE_CHARS,
  REFERENCE_HOVER_CLOSE_DELAY_MS,
  REFERENCE_HOVER_OPEN_DELAY_MS,
  REFERENCE_JUMP_HIGHLIGHT_MS,
  ReferencePreviewCard,
  SafeMarkdown,
  SessionPlatformProvider,
  SessionTranscript,
  buildQuoteSourceCandidates,
  extractRangeText,
  formatTranscriptQuote,
  measureReferenceBody,
  parseCrossSessionHeader,
  parseMessageContentBlocks,
  parseQuoteAttribution,
  referencePreviewCopy,
  referenceRecordKindLabel,
  resolveQuoteSource,
  type SessionPlatform,
} from "@agentkib/session-ui";

const transcriptLabels = {
  process: "执行过程",
  tools: "个工具",
  failed: "失败",
  attachments: "附件",
  truncated: "已截断",
  unknownTool: "工具",
};

function makeEvent(
  partial: Partial<ConversationEvent> & Pick<ConversationEvent, "id" | "kind" | "content">,
): ConversationEvent {
  return {
    attachment_count: 0,
    truncated: false,
    ...partial,
  };
}

function makeRect(top: number, left = 0, width = 480, height = 80): DOMRect {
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

function makePlatform(agentNames: Record<string, string> = {}): SessionPlatform {
  return {
    kind: "desktop",
    historySearch: {
      entry: "window",
      filter: "select",
      agentName: (agent: string) => agentNames[agent] ?? agent,
      isSessionVisible: () => true,
    },
  } as unknown as SessionPlatform;
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reference-preview-model pure parsers and source resolution", () => {
  it("parses em-dash attribution with or without localized timestamps and rejects non-attributions", () => {
    expect(parseQuoteAttribution("— Research Bot · 14:30")).toEqual({
      author: "Research Bot",
      timestampLabel: "14:30",
    });
    expect(parseQuoteAttribution("— Research Bot · 2:30 PM")).toEqual({
      author: "Research Bot",
      timestampLabel: "2:30 PM",
    });
    expect(parseQuoteAttribution("— Alpha · Beta · 下午2:30")).toEqual({
      author: "Alpha · Beta",
      timestampLabel: "下午2:30",
    });
    expect(parseQuoteAttribution("— 你")).toEqual({ author: "你" });
    expect(parseQuoteAttribution("— Team · Core")).toEqual({ author: "Team · Core" });
    expect(parseQuoteAttribution("- list item")).toBeNull();
    expect(parseQuoteAttribution("-- double dash")).toBeNull();
    expect(parseQuoteAttribution("— line 1\nline 2")).toBeNull();
  });

  it("parses cross-session history reference headers from right to left and preserves middle dots in titles", () => {
    expect(parseCrossSessionHeader("Sprint 1 · Auth · agent-a · tool-output · read")).toEqual({
      title: "Sprint 1 · Auth",
      agent: "agent-a",
      recordKind: "tool-output",
      toolName: "read",
    });
    expect(parseCrossSessionHeader("Untitled · agent-b · assistant")).toEqual({
      title: null,
      agent: "agent-b",
      recordKind: "assistant",
      toolName: undefined,
    });
    expect(parseCrossSessionHeader("Untitled")).toEqual({
      title: null,
    });
  });

  it("splits cross-session blocks while ignoring markers inside code fences and unclosed blocks", () => {
    const text = [
      "Please verify this excerpt:",
      "",
      "[History reference: Release Check · agent-a · assistant]",
      "Line 1",
      "Line 2",
      "[/History reference]",
      "",
      "```md",
      "[History reference: Inside Code · agent-a · user]",
      "must stay code",
      "[/History reference]",
      "```",
      "",
      "[History reference: Unclosed · agent-a · user]",
      "still plain markdown",
    ].join("\n");

    const blocks = parseMessageContentBlocks(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ kind: "markdown", text: "Please verify this excerpt:" });
    expect(blocks[1]).toEqual({
      kind: "cross-session-reference",
      reference: {
        rawHeader: "Release Check · agent-a · assistant",
        title: "Release Check",
        agent: "agent-a",
        recordKind: "assistant",
        toolName: undefined,
        content: "Line 1\nLine 2",
      },
    });
    expect(blocks[2]?.kind).toBe("markdown");
    if (blocks[2]?.kind === "markdown") {
      expect(blocks[2].text).toContain("must stay code");
      expect(blocks[2].text).toContain("still plain markdown");
    }
  });

  it("measures collapse thresholds for plain, multi-line, long single-line, and rich quotes", () => {
    expect(measureReferenceBody("Short single line").collapsible).toBe(false);
    expect(measureReferenceBody("a\nb\nc\nd").collapsible).toBe(false);
    expect(measureReferenceBody("a\nb\nc\nd\ne").collapsible).toBe(true);
    expect(measureReferenceBody("x".repeat(REFERENCE_COLLAPSE_CHARS + 1)).collapsible).toBe(true);
    expect(measureReferenceBody("a\nb\nc\nd", { hasCodeBlock: true }).collapsible).toBe(true);
  });

  it("resolves strictly preceding in-session source messages and rejects wrong-time or future events", () => {
    const t1 = "2026-12-24T06:10:00.000Z";
    const t2 = "2026-12-24T06:25:00.000Z";
    const expectedTime1 = new Date(t1).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const events: ConversationEvent[] = [
      makeEvent({
        id: "e1",
        kind: "agent-message",
        timestamp: t1,
        content: "Cache TTL stays **300 seconds** across `shared-read` paths.",
      }),
      makeEvent({
        id: "e2",
        kind: "user-message",
        timestamp: t1,
        content: "> Cache TTL stays 300 seconds\n>\n> — Research Bot\n\nConfirmed.",
      }),
      makeEvent({
        id: "e3",
        kind: "agent-message",
        timestamp: t2,
        content: "Different update later.",
      }),
      makeEvent({
        id: "e4",
        kind: "user-message",
        timestamp: t2,
        content: "Quoting e1 again.",
      }),
    ];

    const candidates = buildQuoteSourceCandidates(events, "zh-CN");
    expect(
      resolveQuoteSource({
        currentEventId: "e4",
        candidates,
        bodyText: "Cache TTL stays 300 seconds…（已截断）",
        author: "Research Bot",
        timestampLabel: expectedTime1,
      }),
    ).toMatchObject({ eventId: "e1", role: "assistant" });

    // Timestamp disagreement must not jump to a wrong-time message.
    expect(
      resolveQuoteSource({
        currentEventId: "e4",
        candidates,
        bodyText: "Cache TTL stays 300 seconds",
        author: "Research Bot",
        timestampLabel: "03:00",
      }),
    ).toBeNull();

    // Role constraint: quoting as "你" must not jump to an assistant event.
    expect(
      resolveQuoteSource({
        currentEventId: "e4",
        candidates,
        bodyText: "Cache TTL stays 300 seconds",
        author: "你",
      }),
    ).toBeNull();

    // Never resolves to itself or later events.
    expect(
      resolveQuoteSource({
        currentEventId: "e1",
        candidates,
        bodyText: "Different update later.",
        author: "Research Bot",
      }),
    ).toBeNull();
  });
});

describe("reference preview component matrix", () => {
  it("1. short quote: renders author, time, summary, and jumps back to the original message with highlight pulse", () => {
    vi.useFakeTimers();
    const t1 = "2026-12-24T06:30:00.000Z";
    const expectedTime = new Date(t1).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const quoteMarkdown = formatTranscriptQuote({
      text: "The cache TTL is 300 seconds.",
      role: "assistant",
      agentLabel: "Review Agent",
      timestamp: t1,
      locale: "zh-CN",
    });

    const events: ConversationEvent[] = [
      makeEvent({
        id: "orig-1",
        kind: "agent-message",
        timestamp: t1,
        content: "The cache TTL is **300 seconds**.",
      }),
      makeEvent({
        id: "reply-1",
        kind: "user-message",
        timestamp: "2026-12-24T06:32:00.000Z",
        content: `${quoteMarkdown}\n\nLet us keep that value.`,
      }),
    ];

    const onBeforeJump = vi.fn();
    const viewport = document.createElement("div");
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 });
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
    document.body.appendChild(viewport);

    try {
      const { container } = render(
        <SessionTranscript
          events={events}
          labels={transcriptLabels}
          locale="zh-CN"
          earlierLabel="更早消息"
          viewportRef={{ current: viewport }}
          onBeforeJump={onBeforeJump}
        />,
        { container: viewport },
      );

      const card = container.querySelector<HTMLElement>(
        '[data-slot="reference-preview"][data-reference-kind="quote"]',
      );
      expect(card).not.toBeNull();
      expect(card).toHaveAttribute("data-reference-depth", "1");
      expect(within(card!).getByText("Review Agent")).toBeInTheDocument();
      expect(within(card!).getByText(`· ${expectedTime}`)).toBeInTheDocument();
      expect(within(card!).getByText("The cache TTL is 300 seconds.")).toBeInTheDocument();
      // Attribution line is promoted into the header, never duplicated in body.
      expect(within(card!).queryByText(`— Review Agent · ${expectedTime}`)).toBeNull();
      // Short quote is not collapsed.
      expect(card!.querySelector('[data-reference-collapsed="true"]')).toBeNull();

      const originalNode = container.querySelector<HTMLElement>('[data-event-id="orig-1"]')!;
      originalNode.getBoundingClientRect = () => makeRect(320, 0, 600, 60);

      const jumpButton = screen.getByRole("button", { name: "定位到 Review Agent 的原消息" });
      expect(jumpButton).toHaveAttribute("data-reference-jump", "orig-1");
      fireEvent.click(jumpButton);

      expect(onBeforeJump).toHaveBeenCalledTimes(1);
      expect(scrollTo).toHaveBeenCalledWith({
        top: Math.max(0, 320 - Math.round(600 * 0.24)),
        behavior: "smooth",
      });
      expect(originalNode).toHaveAttribute("data-reference-jump-highlight", "true");
      expect(container.querySelector('[data-reference-jump-status="true"]')).toHaveTextContent(
        "已定位到原消息",
      );

      act(() => {
        vi.advanceTimersByTime(REFERENCE_JUMP_HIGHLIGHT_MS);
      });
      expect(originalNode).not.toHaveAttribute("data-reference-jump-highlight");
      expect(container.querySelector('[data-reference-jump-status="true"]')).toBeNull();
    } finally {
      viewport.remove();
    }
  });

  it("1b. short quote jump uses instant scroll under prefers-reduced-motion: reduce", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const quoteMarkdown = formatTranscriptQuote({
      text: "Reduced motion anchor text",
      role: "user",
      locale: "en-US",
    });
    const events: ConversationEvent[] = [
      makeEvent({ id: "u1", kind: "user-message", content: "Reduced motion anchor text" }),
      makeEvent({ id: "a1", kind: "agent-message", content: quoteMarkdown }),
    ];

    const viewport = document.createElement("div");
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    viewport.getBoundingClientRect = () => makeRect(0, 0, 800, 400);
    document.body.appendChild(viewport);

    try {
      const { container } = render(
        <SessionTranscript
          events={events}
          labels={transcriptLabels}
          locale="en-US"
          earlierLabel="Earlier"
          viewportRef={{ current: viewport }}
        />,
        { container: viewport },
      );
      const target = container.querySelector<HTMLElement>('[data-event-id="u1"]')!;
      target.getBoundingClientRect = () => makeRect(200, 0, 500, 50);

      fireEvent.click(screen.getByRole("button", { name: "Jump to original message from You" }));
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" }));
    } finally {
      viewport.remove();
    }
  });

  it("2. long quote: collapses by default, shows hover preview after delay, and toggles inline expansion", () => {
    vi.useFakeTimers();
    const longText = Array.from({ length: 8 }, (_, idx) => `第 ${idx + 1} 行关键结论内容`).join(
      "\n",
    );
    const quoteMarkdown = formatTranscriptQuote({
      text: longText,
      role: "assistant",
      agentLabel: "Planner",
      locale: "zh-CN",
    });

    const { container } = render(
      <SafeMarkdown text={quoteMarkdown} locale="zh-CN" referencePreview />,
    );
    const card = container.querySelector<HTMLElement>('[data-slot="reference-preview"]')!;
    card.getBoundingClientRect = () => makeRect(300, 0, 520, 140);

    expect(card.querySelector('[data-reference-collapsed="true"]')).not.toBeNull();
    expect(card.querySelector('[data-reference-fade="true"]')).not.toBeNull();

    const toggle = screen.getByRole("button", { name: "展开全部（8 行）" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Hover peek opens after 160ms intent delay without changing inline collapsed state.
    fireEvent.mouseEnter(card);
    act(() => {
      vi.advanceTimersByTime(REFERENCE_HOVER_OPEN_DELAY_MS - 10);
    });
    expect(screen.queryByRole("region", { name: "引用完整预览" })).toBeNull();

    act(() => {
      vi.advanceTimersByTime(20);
    });
    const hoverPreview = screen.getByRole("region", { name: "引用完整预览" });
    expect(hoverPreview).toHaveAttribute("data-placement", "above");
    expect(hoverPreview).toHaveTextContent("第 8 行关键结论内容");
    expect(card.querySelector('[data-reference-collapsed="true"]')).not.toBeNull();

    // Escape dismisses hover preview immediately.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "引用完整预览" })).toBeNull();

    // Hover near top of viewport flips placement below.
    card.getBoundingClientRect = () => makeRect(40, 0, 520, 140);
    fireEvent.mouseEnter(card);
    act(() => {
      vi.advanceTimersByTime(REFERENCE_HOVER_OPEN_DELAY_MS);
    });
    expect(screen.getByRole("region", { name: "引用完整预览" })).toHaveAttribute(
      "data-placement",
      "below",
    );

    // Mouse leave closes hover preview after grace delay.
    fireEvent.mouseLeave(card);
    act(() => {
      vi.advanceTimersByTime(REFERENCE_HOVER_CLOSE_DELAY_MS);
    });
    expect(screen.queryByRole("region", { name: "引用完整预览" })).toBeNull();

    // Clicking expand pins full inline expansion and removes fade mask.
    fireEvent.click(toggle);
    expect(card.querySelector('[data-reference-collapsed="true"]')).toBeNull();
    expect(card.querySelector('[data-reference-fade="true"]')).toBeNull();
    const collapseButton = screen.getByRole("button", { name: "收起引用" });
    expect(collapseButton).toHaveAttribute("aria-expanded", "true");

    // Collapse back works cleanly.
    fireEvent.click(collapseButton);
    expect(card.querySelector('[data-reference-collapsed="true"]')).not.toBeNull();
  });

  it("3. nested quote: keeps depth 2 compact and folds depth 3+ by default with on-demand toggle", () => {
    const nestedMarkdown = [
      "> 第一层外层摘要",
      ">",
      "> > 第二层子引用",
      "> >",
      "> > > 第三层深层嵌套内容",
      ">",
      "> — 审核员",
    ].join("\n");

    const { container } = render(
      <SafeMarkdown text={nestedMarkdown} locale="zh-CN" referencePreview />,
    );

    const depth1 = container.querySelector('[data-reference-depth="1"]');
    const depth2 = container.querySelector('[data-reference-depth="2"]');
    const depth3 = container.querySelector('[data-reference-depth="3+"]');
    expect(depth1).not.toBeNull();
    expect(depth2).not.toBeNull();
    expect(depth3).not.toBeNull();

    // Depth 2 unattributed omits redundant header chrome.
    expect(depth2!.querySelector(":scope > [data-reference-header]")).toBeNull();

    // Depth 3+ starts collapsed to prevent narrow-bubble squeeze.
    expect(depth3).toHaveAttribute("data-nested-collapsed", "true");
    expect(screen.queryByText("第三层深层嵌套内容")).toBeNull();

    const nestedButton = screen.getByRole("button", { name: "展开第 3 层嵌套引用" });
    expect(nestedButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(nestedButton);

    expect(depth3).toHaveAttribute("data-nested-collapsed", "false");
    expect(screen.getByText("第三层深层嵌套内容")).toBeVisible();
    expect(screen.getByRole("button", { name: "收起嵌套引用" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("4. missing source: distinguishes unattributed quotes and unloaded attributed sources without fake jump buttons", () => {
    const events: ConversationEvent[] = [
      makeEvent({
        id: "m1",
        kind: "assistant" as never,
        content: "",
      }),
      makeEvent({
        id: "m2",
        kind: "agent-message",
        content: [
          "> 这是一段没有标注作者和时间的纯引用",
          "",
          "> 这条原消息不在当前已加载窗口内",
          ">",
          "> — Earlier Agent · 09:15",
        ].join("\n"),
      }),
    ];

    const { container } = render(
      <SessionTranscript
        events={events}
        labels={transcriptLabels}
        locale="zh-CN"
        earlierLabel="更早消息"
      />,
    );

    const unattributed = container.querySelector<HTMLElement>(
      '[data-reference-kind="unattributed"]',
    );
    expect(unattributed).not.toBeNull();
    expect(within(unattributed!).getByText("未标注来源")).toBeInTheDocument();
    expect(within(unattributed!).queryByRole("button")).toBeNull();

    const missingSource = container.querySelector<HTMLElement>('[data-reference-kind="quote"]');
    expect(missingSource).not.toBeNull();
    expect(within(missingSource!).getByText("Earlier Agent")).toBeInTheDocument();
    expect(within(missingSource!).getByText("· 09:15")).toBeInTheDocument();
    const status = within(missingSource!).getByText("原消息未在当前视图");
    expect(status).toHaveAttribute("data-reference-source-status", "missing");
    expect(status).toHaveAttribute("title", "原消息可能位于更早的未加载历史中，或已不在当前会话");
    expect(within(missingSource!).queryByRole("button", { name: /定位/ })).toBeNull();
  });

  it("5. cross-session reference: parses serialized History reference blocks, localizes Untitled, and supports explicit session jump", () => {
    const message = [
      "参考上次的审查结论：",
      "",
      "[History reference: API · Security Review · custom-agent · tool-output · read]",
      "token_scope=per_host",
      "[/History reference]",
      "",
      "[History reference: Untitled · custom-agent · assistant]",
      "保留只读边界即可。",
      "[/History reference]",
    ].join("\n");

    const platform = makePlatform({ "custom-agent": "Custom Agent" });
    const { container } = render(
      <SessionPlatformProvider platform={platform}>
        <SessionTranscript
          events={[makeEvent({ id: "u1", kind: "user-message", content: message })]}
          labels={transcriptLabels}
          locale="zh-CN"
          earlierLabel="更早消息"
        />
      </SessionPlatformProvider>,
    );

    const cards = container.querySelectorAll<HTMLElement>('[data-reference-kind="cross-session"]');
    expect(cards).toHaveLength(2);

    const first = cards[0]!;
    expect(within(first).getByText("跨会话引用")).toBeInTheDocument();
    expect(within(first).getByText("API · Security Review")).toBeInTheDocument();
    expect(within(first).getByText("Custom Agent")).toBeInTheDocument();
    expect(within(first).getByText("工具输出")).toBeInTheDocument();
    expect(within(first).getByText("read")).toBeInTheDocument();
    expect(first.querySelector("pre.session-ref-cross-code")).toHaveTextContent(
      "token_scope=per_host",
    );
    expect(within(first).getByText("来自其他会话的引用片段")).toBeInTheDocument();
    expect(within(first).queryByRole("button", { name: "打开来源会话" })).toBeNull();

    const second = cards[1]!;
    expect(within(second).getByText("未命名会话")).toBeInTheDocument();
    expect(within(second).getByText("助手")).toBeInTheDocument();
    expect(within(second).getByText("保留只读边界即可。")).toBeInTheDocument();

    // Direct structured card with explicit sourceSessionId wires open-source-session action.
    const onOpenSession = vi.fn();
    render(
      <CrossSessionReferenceCard
        locale="zh-CN"
        onOpenSession={onOpenSession}
        reference={{
          rawHeader: "Design Doc · custom-agent · assistant",
          title: "Design Doc",
          agent: "custom-agent",
          recordKind: "assistant",
          content: "Structured excerpt",
          sourceSessionId: "session-other-42",
        }}
      />,
    );
    const openBtn = screen.getByRole("button", { name: "打开来源会话" });
    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("session-other-42");
  });

  it("6. keeps quote card chrome excluded from Quote v1 text extraction via data-quote-ignore", () => {
    const quoteMarkdown = formatTranscriptQuote({
      text: "Actual quoted body text",
      role: "assistant",
      agentLabel: "Bot",
      locale: "zh-CN",
    });

    const { container } = render(
      <ReferencePreviewCard
        kind="quote"
        locale="zh-CN"
        author="Bot"
        timestampLabel="14:30"
        sourceEventId="orig-1"
        onJumpToEvent={vi.fn()}
        bodyText={quoteMarkdown}
      >
        <p>Actual quoted body text</p>
      </ReferencePreviewCard>,
    );

    const range = document.createRange();
    range.selectNodeContents(container);
    const extracted = extractRangeText(range, false, container);
    expect(extracted).toBe("Actual quoted body text");
    expect(extracted).not.toContain("定位原消息");
    expect(extracted).not.toContain("Bot");
  });

  it("7. keeps SafeMarkdown literal CLI output and standalone default Markdown blockquotes untouched", () => {
    const literalView = render(<SafeMarkdown text="> <name>" literal locale="zh-CN" />);
    expect(literalView.container.querySelector('[data-slot="reference-preview"]')).toBeNull();
    expect(literalView.container.querySelector("blockquote")?.textContent?.trim()).toBe("<name>");
    literalView.unmount();

    const docView = render(<SafeMarkdown text="> Doc note" locale="zh-CN" />);
    expect(docView.container.querySelector('[data-slot="reference-preview"]')).toBeNull();
    expect(docView.container.querySelector("blockquote")?.textContent?.trim()).toBe("Doc note");
  });
});

describe("four-language reference preview copy gate", () => {
  const locales = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;

  it.each(locales)("provides complete, period-free, terminology-aligned copy for %s", (locale) => {
    const copy = referencePreviewCopy(locale);
    const renderedStrings = [
      copy.quoteRegion,
      copy.quoteRegionBy("Alice"),
      copy.unattributed,
      copy.crossSessionBadge,
      copy.crossSessionRegion("Design Spec"),
      copy.untitledSession,
      copy.jumpToSource,
      copy.jumpToSourceLabel("Alice"),
      copy.sourceNotInView,
      copy.sourceNotInViewHint,
      copy.openSourceSession,
      copy.crossSessionOriginHint,
      copy.expandQuote(12),
      copy.expandQuoteShort,
      copy.collapseQuote,
      copy.hoverPreviewLabel,
      copy.nestedQuoteLabel(3),
      copy.expandNested(3),
      copy.collapseNested,
      copy.kindUser,
      copy.kindAssistant,
      copy.kindToolInput,
      copy.kindToolOutput,
      copy.jumpedAnnouncement,
      referenceRecordKindLabel("user", locale),
      referenceRecordKindLabel("assistant", locale),
      referenceRecordKindLabel("tool-input", locale),
      referenceRecordKindLabel("tool-output", locale),
    ];

    for (const phrase of renderedStrings) {
      expect(phrase.trim().length, `${locale}: ${phrase}`).toBeGreaterThan(0);
      expect(phrase, `${locale} trailing period`).not.toMatch(/[。.．]$/);
      expect(phrase, `${locale} disallowed host term`).not.toMatch(/主机|主機/);
    }
  });

  it("aligns session nouns per locale terminology spec", () => {
    expect(referencePreviewCopy("zh-CN").crossSessionBadge).toContain("会话");
    expect(referencePreviewCopy("zh-Hant").crossSessionBadge).toContain("對話");
    expect(referencePreviewCopy("en-US").openSourceSession).toContain("session");
    expect(referencePreviewCopy("ja-JP").crossSessionBadge).toContain("会話");
  });
});
