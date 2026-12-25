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
  buildQuoteSourceEventOrder,
  extractRangeText,
  formatTranscriptQuote,
  historyMessageText,
  measureReferenceBody,
  parseCrossSessionHeader,
  parseMessageContentBlocks,
  parseQuoteAttribution,
  referencePreviewCopy,
  referenceRecordKindLabel,
  resolveHistoryReferenceOrigin,
  resolveQuoteSource,
  resolveQuoteSourceResult,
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

  it("enforces unfiltered sequence boundaries, strict uniqueness, and per-candidate timestamp conflict exclusion (F1)", () => {
    const t1410 = "2026-12-24T06:10:00.000Z";
    const t1411 = "2026-12-24T06:11:00.000Z";
    const t1430 = "2026-12-24T06:30:00.000Z";
    const label1410 = new Date(t1410).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const label1430 = new Date(t1430).toLocaleTimeString("zh-CN", {
      hour: "numeric",
      minute: "2-digit",
    });
    const pureQuote1430 = formatTranscriptQuote({
      text: "继续做回归",
      role: "assistant",
      agentLabel: "Agent",
      timestamp: t1430,
      locale: "zh-CN",
    });

    // Pure quote at index 0 followed by a same-minute reply must NOT jump forward (with or without explicit eventOrder).
    const pureFirstEvents: ConversationEvent[] = [
      makeEvent({ id: "q0", kind: "user-message", timestamp: t1430, content: pureQuote1430 }),
      makeEvent({ id: "a1", kind: "agent-message", timestamp: t1430, content: "继续做回归" }),
    ];
    expect(
      resolveQuoteSourceResult({
        currentEventId: "q0",
        candidates: buildQuoteSourceCandidates(pureFirstEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(pureFirstEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toEqual({ status: "missing", source: null });
    expect(
      resolveQuoteSourceResult({
        currentEventId: "q0",
        candidates: buildQuoteSourceCandidates(pureFirstEvents, "zh-CN"),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toEqual({ status: "missing", source: null });

    // Pure quote between a unique preceding source and a later identical reply still jumps to preceding source (with or without explicit eventOrder).
    const pureMiddleEvents: ConversationEvent[] = [
      makeEvent({ id: "a0", kind: "agent-message", timestamp: t1430, content: "继续做回归" }),
      makeEvent({ id: "q1", kind: "user-message", timestamp: t1430, content: pureQuote1430 }),
      makeEvent({ id: "a2", kind: "agent-message", timestamp: t1430, content: "继续做回归" }),
    ];
    expect(
      resolveQuoteSourceResult({
        currentEventId: "q1",
        candidates: buildQuoteSourceCandidates(pureMiddleEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(pureMiddleEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toMatchObject({ status: "matched", source: { eventId: "a0" } });
    expect(
      resolveQuoteSourceResult({
        currentEventId: "q1",
        candidates: buildQuoteSourceCandidates(pureMiddleEvents, "zh-CN"),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toMatchObject({ status: "matched", source: { eventId: "a0" } });

    // Unknown or omitted currentEventId must NEVER open the entire candidate window,
    // even when the window contains a single uniquely matching candidate (`a1` in `pureFirstEvents`).
    expect(
      resolveQuoteSourceResult({
        currentEventId: "not-in-table",
        candidates: buildQuoteSourceCandidates(pureFirstEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(pureFirstEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toEqual({ status: "ambiguous", source: null });
    expect(
      resolveQuoteSourceResult({
        currentEventId: undefined,
        candidates: buildQuoteSourceCandidates(pureFirstEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(pureFirstEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toEqual({ status: "ambiguous", source: null });

    // Duplicate same-minute messages are ambiguous — never guess first or last.
    const dupEvents: ConversationEvent[] = [
      makeEvent({ id: "d1", kind: "agent-message", timestamp: t1410, content: "继续做回归" }),
      makeEvent({ id: "d2", kind: "agent-message", timestamp: t1410, content: "继续做回归" }),
      makeEvent({ id: "u3", kind: "user-message", timestamp: t1411, content: "引文消息" }),
    ];
    expect(
      resolveQuoteSourceResult({
        currentEventId: "u3",
        candidates: buildQuoteSourceCandidates(dupEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(dupEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1410,
      }),
    ).toEqual({ status: "ambiguous", source: null });

    // Missing-timestamp candidate must NOT mask an explicit 14:11 conflict or be falsely jumped to for 14:30.
    const missingTimeAndConflictEvents: ConversationEvent[] = [
      makeEvent({ id: "m0", kind: "agent-message", content: "继续做回归" }),
      makeEvent({ id: "m1", kind: "agent-message", timestamp: t1411, content: "继续做回归" }),
      makeEvent({ id: "u2", kind: "user-message", timestamp: t1430, content: "引文消息" }),
    ];
    expect(
      resolveQuoteSourceResult({
        currentEventId: "u2",
        candidates: buildQuoteSourceCandidates(missingTimeAndConflictEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(missingTimeAndConflictEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toEqual({ status: "ambiguous", source: null });

    // Explicit conflict (14:11) eliminated, leaving unique verified 14:30 match.
    const conflictPlusVerifiedEvents: ConversationEvent[] = [
      makeEvent({ id: "v0", kind: "agent-message", timestamp: t1411, content: "继续做回归" }),
      makeEvent({ id: "v1", kind: "agent-message", timestamp: t1430, content: "继续做回归" }),
      makeEvent({ id: "u2", kind: "user-message", timestamp: t1430, content: "引文消息" }),
    ];
    expect(
      resolveQuoteSourceResult({
        currentEventId: "u2",
        candidates: buildQuoteSourceCandidates(conflictPlusVerifiedEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(conflictPlusVerifiedEvents),
        bodyText: "继续做回归",
        author: "Agent",
        timestampLabel: label1430,
      }),
    ).toMatchObject({ status: "matched", source: { eventId: "v1" } });

    // Unattributed-time duplicate without timestampLabel is ambiguous; single char needle is ambiguous.
    expect(
      resolveQuoteSourceResult({
        currentEventId: "u3",
        candidates: buildQuoteSourceCandidates(dupEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(dupEvents),
        bodyText: "继续做回归",
        author: "Agent",
      }),
    ).toEqual({ status: "ambiguous", source: null });
    expect(
      resolveQuoteSourceResult({
        currentEventId: "u3",
        candidates: buildQuoteSourceCandidates(dupEvents, "zh-CN"),
        eventOrder: buildQuoteSourceEventOrder(dupEvents),
        bodyText: "好",
        author: "Agent",
      }),
    ).toEqual({ status: "ambiguous", source: null });
  });

  it("classifies history reference origin strictly from explicit session IDs (F3)", () => {
    expect(resolveHistoryReferenceOrigin({})).toBe("unverified");
    expect(resolveHistoryReferenceOrigin({ currentSessionId: "s1" })).toBe("unverified");
    expect(resolveHistoryReferenceOrigin({ sourceSessionId: "   ", currentSessionId: "s1" })).toBe(
      "unverified",
    );
    expect(resolveHistoryReferenceOrigin({ sourceSessionId: "s1" })).toBe("unverified");
    expect(resolveHistoryReferenceOrigin({ sourceSessionId: "s1", currentSessionId: "s1" })).toBe(
      "same-session",
    );
    expect(resolveHistoryReferenceOrigin({ sourceSessionId: "s2", currentSessionId: "s1" })).toBe(
      "cross-session",
    );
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

  it("1c. F1 transcript regression: pure quote never jumps forward, ambiguous duplicates and unverified times refuse to jump", () => {
    const t1410 = "2026-12-24T06:10:00.000Z";
    const t1411 = "2026-12-24T06:11:00.000Z";
    const t1430 = "2026-12-24T06:30:00.000Z";
    const pureQuote1430 = formatTranscriptQuote({
      text: "继续做回归",
      role: "assistant",
      agentLabel: "Agent",
      timestamp: t1430,
      locale: "zh-CN",
    });
    const onBeforeJump = vi.fn();

    // Case A: Window has ONLY pure quote first + later same-minute assistant reply -> zero jump button.
    const viewA = render(
      <SessionTranscript
        events={[
          makeEvent({
            id: "pure-first",
            kind: "user-message",
            timestamp: t1430,
            content: pureQuote1430,
          }),
          makeEvent({
            id: "later-reply",
            kind: "agent-message",
            timestamp: t1430,
            content: "继续做回归",
          }),
        ]}
        labels={transcriptLabels}
        locale="zh-CN"
        earlierLabel="更早消息"
        onBeforeJump={onBeforeJump}
      />,
    );
    const cardA = viewA.container.querySelector<HTMLElement>('[data-reference-kind="quote"]')!;
    expect(within(cardA).queryByRole("button", { name: /定位/ })).toBeNull();
    expect(within(cardA).getByText("原消息未在当前视图")).toHaveAttribute(
      "data-reference-source-status",
      "missing",
    );
    expect(onBeforeJump).not.toHaveBeenCalled();
    viewA.unmount();

    // Case B: Pure quote preceded by unique source AND followed by same-minute identical reply -> jumps strictly backward.
    const viewB = render(
      <SessionTranscript
        events={[
          makeEvent({
            id: "earlier-src",
            kind: "agent-message",
            timestamp: t1430,
            content: "继续做回归",
          }),
          makeEvent({
            id: "pure-mid",
            kind: "user-message",
            timestamp: t1430,
            content: pureQuote1430,
          }),
          makeEvent({
            id: "later-dup",
            kind: "agent-message",
            timestamp: t1430,
            content: "继续做回归",
          }),
        ]}
        labels={transcriptLabels}
        locale="zh-CN"
        earlierLabel="更早消息"
        onBeforeJump={onBeforeJump}
      />,
    );
    const jumpBtnB = viewB.getByRole("button", { name: "定位到 Agent 的原消息" });
    expect(jumpBtnB).toHaveAttribute("data-reference-jump", "earlier-src");
    fireEvent.click(jumpBtnB);
    expect(onBeforeJump).toHaveBeenCalledTimes(1);
    expect(viewB.container.querySelector('[data-event-id="earlier-src"]')).toHaveAttribute(
      "data-reference-jump-highlight",
      "true",
    );
    expect(viewB.container.querySelector('[data-event-id="later-dup"]')).not.toHaveAttribute(
      "data-reference-jump-highlight",
    );
    viewB.unmount();

    // Case C: Two identical replies in the same minute -> ambiguous status, no jump button.
    const quote1410 = formatTranscriptQuote({
      text: "继续做回归",
      role: "assistant",
      agentLabel: "Agent",
      timestamp: t1410,
      locale: "zh-CN",
    });
    const viewC = render(
      <SessionTranscript
        events={[
          makeEvent({
            id: "dup-1",
            kind: "agent-message",
            timestamp: t1410,
            content: "继续做回归",
          }),
          makeEvent({
            id: "dup-2",
            kind: "agent-message",
            timestamp: t1410,
            content: "继续做回归",
          }),
          makeEvent({
            id: "u-dup",
            kind: "user-message",
            timestamp: t1411,
            content: `${quote1410}\n\n请核对`,
          }),
        ]}
        labels={transcriptLabels}
        locale="zh-CN"
        earlierLabel="更早消息"
      />,
    );
    const cardC = viewC.container.querySelector<HTMLElement>('[data-reference-kind="quote"]')!;
    expect(within(cardC).queryByRole("button", { name: /定位/ })).toBeNull();
    expect(within(cardC).getByText("无法确定原消息")).toHaveAttribute(
      "data-reference-source-status",
      "ambiguous",
    );
    expect(within(cardC).queryByText("原消息未在当前视图")).toBeNull();
    viewC.unmount();

    // Case D: Missing-timestamp candidate + explicit 14:11 candidate with 14:30 quote -> ambiguous, never jumps to 14:11.
    const viewD = render(
      <SessionTranscript
        events={[
          makeEvent({ id: "no-time", kind: "agent-message", content: "继续做回归" }),
          makeEvent({
            id: "wrong-time",
            kind: "agent-message",
            timestamp: t1411,
            content: "继续做回归",
          }),
          makeEvent({
            id: "u-time",
            kind: "user-message",
            timestamp: t1430,
            content: pureQuote1430,
          }),
        ]}
        labels={transcriptLabels}
        locale="zh-CN"
        earlierLabel="更早消息"
      />,
    );
    const cardD = viewD.container.querySelector<HTMLElement>('[data-reference-kind="quote"]')!;
    expect(within(cardD).queryByRole("button", { name: /定位/ })).toBeNull();
    expect(within(cardD).getByText("无法确定原消息")).toHaveAttribute(
      "data-reference-source-status",
      "ambiguous",
    );
    viewD.unmount();
  });

  it("1d. F2 collapsed process jump: expands folded process region, waits for mount, scrolls, highlights, and handles re-collapse", () => {
    vi.useFakeTimers();
    const t1 = "2026-12-24T06:40:00.000Z";
    const t2 = "2026-12-24T06:42:00.000Z";
    const processQuote = formatTranscriptQuote({
      text: "正在核验折叠过程里的定位回调路径",
      role: "assistant",
      agentLabel: "Review Agent",
      timestamp: t1,
      locale: "zh-CN",
    });

    const events: ConversationEvent[] = [
      makeEvent({
        id: "u1",
        kind: "user-message",
        turn_id: "turn-1",
        timestamp: t1,
        content: "请排查",
      }),
      makeEvent({
        id: "proc-commentary",
        kind: "agent-message",
        turn_id: "turn-1",
        message_phase: "commentary",
        timestamp: t1,
        content: "正在核验折叠过程里的定位回调路径",
      }),
      makeEvent({
        id: "final-1",
        kind: "agent-message",
        turn_id: "turn-1",
        message_phase: "final_answer",
        turn_meta: { outcome: "completed" },
        timestamp: t1,
        content: "已给出结论。",
      }),
      makeEvent({
        id: "u2",
        kind: "user-message",
        turn_id: "turn-2",
        timestamp: t2,
        content: `${processQuote}\n\n请展开这一步的细节`,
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

      // Process commentary starts collapsed and unmounted by FoldRegion.
      const processToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-controls^="process-"]',
      )!;
      expect(processToggle).toHaveAttribute("aria-expanded", "false");
      expect(container.querySelector('[data-event-id="proc-commentary"]')).toBeNull();

      const jumpBtn = screen.getByRole("button", { name: "定位到 Review Agent 的原消息" });
      expect(jumpBtn).toHaveAttribute("data-reference-jump", "proc-commentary");

      // First click auto-expands the process fold and completes scroll + highlight + announcement.
      fireEvent.click(jumpBtn);

      expect(processToggle).toHaveAttribute("aria-expanded", "true");
      const mountedCommentary = container.querySelector<HTMLElement>(
        '[data-event-id="proc-commentary"]',
      );
      expect(mountedCommentary).not.toBeNull();
      expect(mountedCommentary).toHaveAttribute("data-reference-jump-highlight", "true");
      expect(onBeforeJump).toHaveBeenCalledTimes(1);
      expect(scrollTo).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-reference-jump-status="true"]')).toHaveTextContent(
        "已定位到原消息",
      );

      act(() => {
        vi.advanceTimersByTime(REFERENCE_JUMP_HIGHLIGHT_MS);
      });
      expect(mountedCommentary).not.toHaveAttribute("data-reference-jump-highlight");

      // Manually collapse the process again, then jump a second time.
      fireEvent.click(processToggle);
      expect(processToggle).toHaveAttribute("aria-expanded", "false");
      expect(container.querySelector('[data-event-id="proc-commentary"]')).toBeNull();

      fireEvent.click(jumpBtn);
      expect(processToggle).toHaveAttribute("aria-expanded", "true");
      const remounted = container.querySelector<HTMLElement>('[data-event-id="proc-commentary"]');
      expect(remounted).not.toBeNull();
      expect(remounted).toHaveAttribute("data-reference-jump-highlight", "true");
      expect(onBeforeJump).toHaveBeenCalledTimes(2);
      expect(scrollTo).toHaveBeenCalledTimes(2);
    } finally {
      viewport.remove();
    }
  });

  it("1e. F2 mid-collapse jump: reverses an exiting FoldRegion instead of jumping to an inert exiting target", () => {
    const t1 = "2026-12-24T06:40:00.000Z";
    const t2 = "2026-12-24T06:42:00.000Z";
    const processQuote = formatTranscriptQuote({
      text: "正在核验退场动画中的过程定位",
      role: "assistant",
      agentLabel: "Review Agent",
      timestamp: t1,
      locale: "zh-CN",
    });

    const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
    const mockAnimate = vi.fn(function (this: HTMLElement) {
      return {
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        finish: vi.fn(),
      } as unknown as Animation;
    });
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      writable: true,
      value: mockAnimate,
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      makeRect(180, 0, 600, 120),
    );

    const events: ConversationEvent[] = [
      makeEvent({
        id: "u1",
        kind: "user-message",
        turn_id: "turn-1",
        timestamp: t1,
        content: "请排查",
      }),
      makeEvent({
        id: "proc-exiting",
        kind: "agent-message",
        turn_id: "turn-1",
        message_phase: "commentary",
        timestamp: t1,
        content: "正在核验退场动画中的过程定位",
      }),
      makeEvent({
        id: "final-1",
        kind: "agent-message",
        turn_id: "turn-1",
        message_phase: "final_answer",
        turn_meta: { outcome: "completed" },
        timestamp: t1,
        content: "已完成。",
      }),
      makeEvent({
        id: "u2",
        kind: "user-message",
        turn_id: "turn-2",
        timestamp: t2,
        content: `${processQuote}\n\n回跳检查`,
      }),
    ];

    const onBeforeJump = vi.fn();
    try {
      const { container } = render(
        <SessionTranscript
          events={events}
          labels={transcriptLabels}
          locale="zh-CN"
          earlierLabel="更早消息"
          onBeforeJump={onBeforeJump}
        />,
      );
      const processToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-controls^="process-"]',
      )!;
      // Open then trigger collapse so FoldRegion enters data-fold-state="exiting" (inert, still mounted).
      fireEvent.click(processToggle);
      expect(processToggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(processToggle);
      expect(processToggle).toHaveAttribute("aria-expanded", "false");
      expect(container.querySelector('[data-fold-state="exiting"]')).not.toBeNull();

      // Clicking jump while exiting must reopen the fold and highlight the non-exiting target.
      const jumpBtn = screen.getByRole("button", { name: "定位到 Review Agent 的原消息" });
      fireEvent.click(jumpBtn);
      expect(processToggle).toHaveAttribute("aria-expanded", "true");
      expect(container.querySelector('[data-fold-state="exiting"]')).toBeNull();
      expect(container.querySelector('[data-event-id="proc-exiting"]')).toHaveAttribute(
        "data-reference-jump-highlight",
        "true",
      );
      expect(onBeforeJump).toHaveBeenCalledTimes(1);
    } finally {
      if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
      else Reflect.deleteProperty(HTMLElement.prototype, "animate");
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

  it("keeps card hooks stable when a reused card changes nested depth", () => {
    const view = render(
      <ReferencePreviewCard kind="quote" depth={1} locale="zh-CN" author="助手" bodyText="好">
        <span>好</span>
      </ReferencePreviewCard>,
    );

    view.rerender(
      <ReferencePreviewCard kind="quote" depth={3} locale="zh-CN" author="助手" bodyText="好">
        <span>好</span>
      </ReferencePreviewCard>,
    );
    view.rerender(
      <ReferencePreviewCard kind="quote" depth={2} locale="zh-CN" author="助手" bodyText="好">
        <span>好</span>
      </ReferencePreviewCard>,
    );
    expect(view.container.querySelector('[data-reference-depth="2"]')).not.toBeNull();
  });

  it("uses neutral hover guidance when a short quote cannot be attributed", () => {
    expect(referencePreviewCopy("zh-CN").sourceAmbiguousHint).toBe(
      "当前无法确认原消息，请手动核对引用内容",
    );
    expect(referencePreviewCopy("en-US").sourceAmbiguousHint).toContain(
      "check the quoted text manually",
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

  it("5. F3 + S1 history reference: labels unverified serialized blocks neutrally, guards against title-as-ID guessing, and distinguishes verified same-session vs cross-session", () => {
    const sameSessionId = "session-current-1";
    const serializedSameSessionMessage = historyMessageText("请核对这条本会话历史：", [
      {
        reference: {
          sessionId: sameSessionId,
          recordId: "rec-1",
          chunkId: "chunk-1",
          sourceRevision: "rev-1",
          start: 0,
          end: 20,
          contentHash: "hash-1",
        },
        title: "API · Security Review",
        agent: "custom-agent",
        kind: "tool-output",
        toolName: "read",
        content: "token_scope=per_host",
      },
      {
        reference: {
          sessionId: sameSessionId,
          recordId: "rec-2",
          chunkId: "chunk-2",
          sourceRevision: "rev-1",
          start: 0,
          end: 10,
          contentHash: "hash-2",
        },
        title: "API · Security Review",
        agent: "custom-agent",
        kind: "assistant",
        toolName: null,
        content: "第二条同名标题片段。",
      },
      {
        reference: {
          sessionId: "session-other-99",
          recordId: "rec-3",
          chunkId: "chunk-3",
          sourceRevision: "rev-1",
          start: 0,
          end: 10,
          contentHash: "hash-3",
        },
        title: null,
        agent: "custom-agent",
        kind: "assistant",
        toolName: null,
        content: "保留只读边界即可。",
      },
    ]);

    const platform = makePlatform({ "custom-agent": "Custom Agent" });
    const onOpenSession = vi.fn();
    const { container } = render(
      <SessionPlatformProvider platform={platform}>
        <SessionTranscript
          sessionId={sameSessionId}
          events={[
            makeEvent({ id: "u1", kind: "user-message", content: serializedSameSessionMessage }),
          ]}
          labels={transcriptLabels}
          locale="zh-CN"
          earlierLabel="更早消息"
          onOpenSession={onOpenSession}
        />
      </SessionPlatformProvider>,
    );

    const cards = container.querySelectorAll<HTMLElement>('[data-reference-kind="cross-session"]');
    expect(cards).toHaveLength(3);

    // F3: Serialized history references lack sourceSessionId, so they MUST be labeled neutrally as "历史引用".
    expect(container.textContent).not.toContain("跨会话引用");
    expect(container.textContent).not.toContain("来自其他会话");

    // S1: Even with a real onOpenSession callback and two identical titled no-ID headers, ZERO open-session buttons render.
    expect(container.querySelectorAll("[data-reference-open-session]")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "打开来源会话" })).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();

    const first = cards[0]!;
    expect(first).toHaveAttribute("data-reference-origin", "unverified");
    expect(first).toHaveAttribute("aria-label", "历史引用：API · Security Review");
    expect(within(first).getByText("历史引用").closest("[data-reference-badge]")).toHaveAttribute(
      "data-reference-badge",
      "history",
    );
    expect(within(first).getByText("API · Security Review")).toBeInTheDocument();
    expect(within(first).getByText("Custom Agent")).toBeInTheDocument();
    expect(within(first).getByText("工具输出")).toBeInTheDocument();
    expect(within(first).getByText("read")).toBeInTheDocument();
    expect(first.querySelector("pre.session-ref-cross-code")).toHaveTextContent(
      "token_scope=per_host",
    );
    expect(within(first).getByText("历史记录引用片段")).toHaveAttribute(
      "data-reference-source-status",
      "history-unverified",
    );

    const third = cards[2]!;
    expect(within(third).getByText("未命名会话")).toBeInTheDocument();
    expect(within(third).getByText("助手")).toBeInTheDocument();
    expect(within(third).getByText("保留只读边界即可。")).toBeInTheDocument();

    // Direct standalone no-ID card with real onOpenSession callback must still refuse to guess sessionId from title (S1).
    const noIdDirect = render(
      <CrossSessionReferenceCard
        locale="zh-CN"
        currentSessionId={sameSessionId}
        onOpenSession={onOpenSession}
        reference={{
          rawHeader: "Shared Title · custom-agent · assistant",
          title: "Shared Title",
          agent: "custom-agent",
          recordKind: "assistant",
          content: "No source ID excerpt",
        }}
      />,
    );
    expect(noIdDirect.container.querySelector("[data-reference-open-session]")).toBeNull();
    expect(noIdDirect.queryByRole("button", { name: "打开来源会话" })).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
    noIdDirect.unmount();

    // F3 verified same-session: explicit sourceSessionId === currentSessionId renders "本会话历史" with no cross-session jump.
    const sameSessionCard = render(
      <CrossSessionReferenceCard
        locale="zh-CN"
        currentSessionId={sameSessionId}
        onOpenSession={onOpenSession}
        reference={{
          rawHeader: "Current Thread · custom-agent · assistant",
          title: "Current Thread",
          agent: "custom-agent",
          recordKind: "assistant",
          content: "Same-session excerpt",
          sourceSessionId: sameSessionId,
        }}
      />,
    );
    const sameAside = sameSessionCard.container.querySelector<HTMLElement>(
      '[data-slot="reference-preview"]',
    )!;
    expect(sameAside).toHaveAttribute("data-reference-origin", "same-session");
    expect(sameAside).toHaveAttribute("aria-label", "本会话历史引用：Current Thread");
    expect(
      within(sameAside).getByText("本会话历史").closest("[data-reference-badge]"),
    ).toHaveAttribute("data-reference-badge", "same-session");
    expect(within(sameAside).getByText("来自当前会话的历史片段")).toHaveAttribute(
      "data-reference-source-status",
      "same-session-history",
    );
    expect(within(sameAside).queryByRole("button", { name: "打开来源会话" })).toBeNull();
    sameSessionCard.unmount();

    // F3 verified cross-session: explicit sourceSessionId !== currentSessionId shows "跨会话引用" and open action.
    const crossSessionCard = render(
      <CrossSessionReferenceCard
        locale="zh-CN"
        currentSessionId={sameSessionId}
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
    const crossAside = crossSessionCard.container.querySelector<HTMLElement>(
      '[data-slot="reference-preview"]',
    )!;
    expect(crossAside).toHaveAttribute("data-reference-origin", "cross-session");
    expect(
      within(crossAside).getByText("跨会话引用").closest("[data-reference-badge]"),
    ).toHaveAttribute("data-reference-badge", "cross-session");
    const openBtn = within(crossAside).getByRole("button", { name: "打开来源会话" });
    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("session-other-42");
    crossSessionCard.unmount();

    // Verified cross-session without callback still shows honest external hint.
    const crossReadOnly = render(
      <CrossSessionReferenceCard
        locale="zh-CN"
        currentSessionId={sameSessionId}
        reference={{
          rawHeader: "Design Doc · custom-agent · assistant",
          title: "Design Doc",
          agent: "custom-agent",
          recordKind: "assistant",
          content: "Read-only external excerpt",
          sourceSessionId: "session-other-42",
        }}
      />,
    );
    expect(crossReadOnly.getByText("来自其他会话的引用片段")).toHaveAttribute(
      "data-reference-source-status",
      "cross-session-external",
    );
    crossReadOnly.unmount();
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
      copy.historyBadge,
      copy.historyRegion("Design Spec"),
      copy.historyOriginHint,
      copy.sameSessionBadge,
      copy.sameSessionRegion("Design Spec"),
      copy.sameSessionOriginHint,
      copy.crossSessionBadge,
      copy.crossSessionRegion("Design Spec"),
      copy.untitledSession,
      copy.jumpToSource,
      copy.jumpToSourceLabel("Alice"),
      copy.sourceAmbiguous,
      copy.sourceAmbiguousHint,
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

  it("aligns session nouns per locale terminology spec and renders localized DOM copy across all 4 locales", () => {
    expect(referencePreviewCopy("zh-CN").crossSessionBadge).toContain("会话");
    expect(referencePreviewCopy("zh-CN").sameSessionBadge).toContain("会话");
    expect(referencePreviewCopy("zh-Hant").crossSessionBadge).toContain("對話");
    expect(referencePreviewCopy("zh-Hant").sameSessionBadge).toContain("對話");
    expect(referencePreviewCopy("en-US").openSourceSession).toContain("session");
    expect(referencePreviewCopy("en-US").sameSessionBadge).toContain("session");
    expect(referencePreviewCopy("ja-JP").crossSessionBadge).toContain("会話");
    expect(referencePreviewCopy("ja-JP").sameSessionBadge).toContain("会話");

    const expectedByLocale = [
      {
        locale: "zh-CN",
        historyBadge: "历史引用",
        ambiguous: "无法确定原消息",
        sameSession: "本会话历史",
      },
      {
        locale: "zh-Hant",
        historyBadge: "歷史引用",
        ambiguous: "無法確定原訊息",
        sameSession: "目前對話歷史",
      },
      {
        locale: "en-US",
        historyBadge: "History reference",
        ambiguous: "Original message ambiguous",
        sameSession: "Current session history",
      },
      {
        locale: "ja-JP",
        historyBadge: "履歴引用",
        ambiguous: "元のメッセージを特定できません",
        sameSession: "この会話の履歴",
      },
    ] as const;

    for (const item of expectedByLocale) {
      const t = "2026-12-24T06:10:00.000Z";
      const dupQuote = formatTranscriptQuote({
        text: "Repeated status line",
        role: "assistant",
        agentLabel: "Agent",
        timestamp: t,
        locale: item.locale,
      });
      const view = render(
        <>
          <SessionTranscript
            sessionId="s-local"
            events={[
              makeEvent({
                id: "a1",
                kind: "agent-message",
                timestamp: t,
                content: "Repeated status line",
              }),
              makeEvent({
                id: "a2",
                kind: "agent-message",
                timestamp: t,
                content: "Repeated status line",
              }),
              makeEvent({
                id: "u1",
                kind: "user-message",
                timestamp: t,
                content: `${dupQuote}\n\n[History reference: Spec · agent-x · assistant]\nExcerpt\n[/History reference]`,
              }),
            ]}
            labels={transcriptLabels}
            locale={item.locale}
            earlierLabel="Earlier"
          />
          <CrossSessionReferenceCard
            locale={item.locale}
            currentSessionId="s-local"
            reference={{
              rawHeader: "Spec · agent-x · assistant",
              title: "Spec",
              agent: "agent-x",
              recordKind: "assistant",
              content: "Same session excerpt",
              sourceSessionId: "s-local",
            }}
          />
        </>,
      );
      expect(view.getByText(item.ambiguous)).toBeInTheDocument();
      expect(view.getByText(item.historyBadge)).toBeInTheDocument();
      expect(view.getByText(item.sameSession)).toBeInTheDocument();
      view.unmount();
    }
  });
});
