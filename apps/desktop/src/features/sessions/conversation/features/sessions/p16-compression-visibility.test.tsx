// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationWords } from "@/core/i18n";
import type { ConversationEvent, ContextUsage } from "@agentkib/web-client";
import {
  CompactionBoundaryRow,
  SessionDetail,
  SessionTranscript,
  compactionVisibilityCopy,
  compactionVisibilityText,
  contextUsageCopy,
  projectTranscriptCompaction,
  resolveCompactionLiveBannerState,
  resolveContextUsageLevel,
} from "@agentkib/session-ui";
import boundaryFixture from "../../../../../../../../packages/runtime-protocol/test/fixtures/conversation-compaction-boundaries.json";
import { ContextUsageGauge } from "../../context-usage";
import { SessionReader as DesktopSessionReader } from "./desktop-session-reader";
import { useSession } from "../../desktop-session-context";
import { sessionDisplayState } from "../../desktop-session-display";
import type { SessionController } from "../../desktop-session-controller";
import { sessionCopy } from "../../session-copy";

vi.mock("../../desktop-session-context", () => ({ useSession: vi.fn() }));
vi.mock("./desktop-session-operations", () => ({ DesktopSessionOperations: () => null }));
vi.mock("../../desktop-session-composer", () => ({
  SessionComposer: () => {
    const session = useSession();
    return (
      <div data-slot="session-composer">
        <textarea
          data-slot="textarea"
          aria-label="Draft input"
          value={session.message}
          onChange={(event) => session.setMessage(event.currentTarget.value)}
        />
      </div>
    );
  },
}));

const labels = {
  process: "执行过程",
  tools: "次工具调用",
  failed: "失败",
  attachments: "附件",
  truncated: "已截断",
  unknownTool: "工具",
};

const fixture = boundaryFixture as unknown as {
  claudeCode: { events: ConversationEvent[] };
  codex: { events: ConversationEvent[] };
};

let state: SessionController;

function makeSession(overrides: Partial<SessionController> = {}): SessionController {
  return {
    locale: "zh-CN",
    t: conversationWords("zh-CN"),
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      bootId: "boot-p16",
      device: {
        id: "dev-p16",
        accessMode: "full",
        send: true,
        approve: true,
        manage: true,
        advancedControl: true,
      },
    },
    selected: "session-p16",
    current: {
      id: "session-p16",
      agent: "claude-code",
      availability: "readable",
      origin: "interactive",
      workspace_id: "ws-1",
    },
    online: true,
    controlReady: true,
    busy: false,
    canSend: true,
    canStop: false,
    message: "",
    setMessage: vi.fn((next: string) => {
      state = { ...state, message: next };
    }),
    historyReferences: [],
    setHistoryReferences: vi.fn(),
    sourceTitle: () => undefined,
    scroll: { current: null },
    page: {
      events: fixture.claudeCode.events,
      warnings: [],
    },
    live: {
      sessionId: "session-p16",
      status: "idle",
      revision: 1,
      sendEnabled: true,
      executionMode: "claude-managed",
      approvals: [],
      questions: [],
      usage: { available: true, state: "ready", reportId: 1, usedTokens: 40, contextWindow: 100 },
    },
    capabilities: {
      sessionId: "session-p16",
      status: "idle",
      executionMode: "claude-managed",
      features: {
        send: { available: true },
        "queue-add": { available: true },
      },
    },
    client: {},
    historySearchOpen: false,
    control: vi.fn(),
    refresh: vi.fn(),
    ...overrides,
  } as unknown as SessionController;
}

beforeEach(() => {
  state = makeSession();
  vi.mocked(useSession).mockImplementation(() => ({ ...state }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("P16 pure projection helpers", () => {
  it("classifies context usage levels and prioritizes compacting", () => {
    expect(resolveContextUsageLevel(undefined, false)).toBe("none");
    expect(resolveContextUsageLevel(Number.NaN, false)).toBe("none");
    expect(resolveContextUsageLevel(0, false)).toBe("normal");
    expect(resolveContextUsageLevel(79.9, false)).toBe("normal");
    expect(resolveContextUsageLevel(80, false)).toBe("high");
    expect(resolveContextUsageLevel(91.9, false)).toBe("high");
    expect(resolveContextUsageLevel(92, false)).toBe("critical");
    expect(resolveContextUsageLevel(100, false)).toBe("critical");
    expect(resolveContextUsageLevel(98, true)).toBe("compacting");
    expect(resolveContextUsageLevel(undefined, true)).toBe("compacting");
  });

  it("projects out-of-window counts, latest boundary, unloaded earlier flag, and optional summary", () => {
    const empty = projectTranscriptCompaction([
      { role: "user", events: [{ id: "u1", content: "Hi" }] },
      { role: "assistant", events: [{ id: "a1", content: "Hello" }] },
    ]);
    expect(empty.latestBoundaryMessageIndex).toBe(-1);
    expect(empty.boundaryCount).toBe(0);
    expect(empty.outOfWindowMessageCount).toBe(0);

    const multi = projectTranscriptCompaction(
      [
        { role: "user", events: [{ id: "u1", content: "First" }] },
        { role: "assistant", events: [{ id: "a1", content: "First reply" }] },
        { role: "boundary", events: [{ id: "b1", content: undefined }] },
        { role: "user", events: [{ id: "u2", content: "Second" }] },
        { role: "boundary", events: [{ id: "b2", content: "Key points kept" }] },
        { role: "user", events: [{ id: "u3", content: "Third" }] },
      ],
      true,
    );
    expect(multi.latestBoundaryMessageIndex).toBe(4);
    expect(multi.latestBoundaryEventId).toBe("b2");
    expect(multi.boundaryCount).toBe(2);
    expect(multi.outOfWindowMessageCount).toBe(3);
    expect(multi.outOfWindowTurnCount).toBe(2);
    expect(multi.boundaryMeta.get("b1")).toEqual({
      ordinalInLoaded: 1,
      totalLoaded: 2,
      isLatest: false,
      precedingLoadedTurns: 1,
      hasUnloadedEarlier: true,
      summaryText: undefined,
    });
    expect(multi.boundaryMeta.get("b2")).toEqual({
      ordinalInLoaded: 2,
      totalLoaded: 2,
      isLatest: true,
      precedingLoadedTurns: 2,
      hasUnloadedEarlier: true,
      summaryText: "Key points kept",
    });
  });

  it("resolves live banner states strictly from existing signals", () => {
    expect(
      resolveCompactionLiveBannerState({
        online: false,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueAddAvailable: true,
      }),
    ).toBeNull();
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        suppressed: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueAddAvailable: true,
      }),
    ).toBeNull();
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueAddAvailable: true,
      }),
    ).toEqual({ kind: "compacting", mode: "queue" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueAddAvailable: false,
      }),
    ).toEqual({ kind: "compacting", mode: "wait" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: false,
        queueAddAvailable: false,
      }),
    ).toEqual({ kind: "compacting", mode: "readonly" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: false,
        afterCompaction: true,
        composerEditable: true,
        queueAddAvailable: true,
        latestBoundaryEventId: "b-latest",
      }),
    ).toEqual({ kind: "completed", latestBoundaryEventId: "b-latest" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: false,
        afterCompaction: false,
        usageReason: "compaction-completed",
        composerEditable: true,
        queueAddAvailable: false,
      }),
    ).toEqual({ kind: "completed", latestBoundaryEventId: undefined });
  });
});

describe("P16 context usage ring progressive forewarning and compacting state", () => {
  const trigger = () => screen.getByRole("img", { name: sessionCopy["zh-CN"].contextUsage });

  it("reflects normal, high, critical, and compacting levels without breaking existing descriptions", () => {
    const view = render(<ContextUsageGauge />);
    expect(trigger()).toHaveAttribute("data-usage-level", "normal");

    state.live = {
      ...state.live!,
      usage: { available: true, state: "ready", reportId: 2, usedTokens: 84, contextWindow: 100 },
    };
    view.rerender(<ContextUsageGauge />);
    expect(trigger()).toHaveAttribute("data-usage-level", "high");

    state.live = {
      ...state.live!,
      usage: { available: true, state: "ready", reportId: 3, usedTokens: 95, contextWindow: 100 },
    };
    view.rerender(<ContextUsageGauge />);
    expect(trigger()).toHaveAttribute("data-usage-level", "critical");

    state.live = { ...state.live!, activity: "compacting" };
    view.rerender(<ContextUsageGauge />);
    expect(trigger()).toHaveAttribute("data-usage-level", "compacting");
    expect(trigger().querySelector('[data-slot="context-usage-ring"]')).toHaveAttribute(
      "data-compacting",
      "true",
    );
    expect(
      trigger().querySelector('[data-slot="context-usage-compacting-arc"]'),
    ).toBeInTheDocument();
    expect(trigger().querySelector("circle[pathLength]")).toBeNull();
  });
});

describe("P16 non-blocking live compaction banner and completion transition", () => {
  it("shows queue-aware non-blocking hint during compaction, keeps textarea editable, and transitions cleanly", () => {
    const scrollTo = vi.fn();
    state.live = { ...state.live!, activity: "compacting" };
    const view = render(<DesktopSessionReader />);
    const banner = view.container.querySelector('[data-slot="compaction-live-banner"]');
    expect(banner).toHaveAttribute("data-compaction-mode", "queue");
    expect(banner).toHaveTextContent(compactionVisibilityCopy["zh-CN"].liveCompactingQueue);

    // Exact bare status text remains unique inside the transcript area.
    expect(screen.getAllByText(contextUsageCopy["zh-CN"].compacting)).toHaveLength(1);

    // Composer textarea stays completely unblocked while compacting.
    const textarea = screen.getByLabelText("Draft input");
    expect(textarea).toBeEnabled();
    fireEvent.change(textarea, { target: { value: "整理完之后帮我继续检查测试" } });
    expect(state.setMessage).toHaveBeenCalledWith("整理完之后帮我继续检查测试");

    // Disable queue-add capability -> switches honestly to wait mode.
    state = {
      ...state,
      capabilities: {
        ...state.capabilities!,
        features: { send: { available: true }, "queue-add": { available: false } },
      },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toHaveAttribute(
      "data-compaction-mode",
      "wait",
    );

    // Compaction ends before fresh usage report arrives -> shows completed waiting hint with jump button.
    state = {
      ...state,
      live: { ...state.live!, activity: null, revision: 2 },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toBeNull();
    const completed = view.container.querySelector('[data-slot="compaction-completed-hint"]');
    expect(completed).toHaveTextContent(compactionVisibilityCopy["zh-CN"].completedAwaitingUsage);

    const viewport = state.scroll.current!;
    viewport.scrollTo = scrollTo;
    fireEvent.click(screen.getByRole("button", { name: "查看边界" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // Once a verified post-compaction report arrives -> completed hint clears automatically.
    const freshUsage: ContextUsage = {
      available: true,
      state: "ready",
      reportId: 2,
      usedTokens: 18,
      contextWindow: 100,
    };
    state = { ...state, live: { ...state.live!, usage: freshUsage } };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
  });

  it("hides compaction banner when offline or switching sessions and shows readonly copy without send access", () => {
    state = makeSession({
      access: {
        status: "approved",
        protocolVersion: 2,
        experimentalEnabled: true,
        bootId: "boot-p16",
        csrfToken: "csrf-p16",
        device: { id: "dev-ro", name: "Read-only", send: false, approve: false },
      },
      live: {
        sessionId: "session-p16",
        status: "idle",
        revision: 1,
        sendEnabled: false,
        activity: "compacting",
        approvals: [],
        questions: [],
      },
    });
    const view = render(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toHaveAttribute(
      "data-compaction-mode",
      "readonly",
    );

    state = { ...state, online: false };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toBeNull();

    state = {
      ...state,
      online: true,
      selected: "other-session",
      current: { ...state.current!, id: "other-session" },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toBeNull();
  });
});

describe("P16 timeline boundaries, amnesia boundary, and honest summary disclosure", () => {
  it("leaves transcripts without compaction boundaries completely untouched", () => {
    const events: ConversationEvent[] = [
      { id: "u1", kind: "user-message", content: "Hello", attachment_count: 0, truncated: false },
      { id: "a1", kind: "agent-message", content: "Hi", attachment_count: 0, truncated: false },
    ];
    const { container } = render(
      <SessionTranscript
        events={events}
        labels={labels}
        locale="zh-CN"
        earlierLabel="加载更早记录"
      />,
    );
    expect(container.querySelector("[data-compaction-out-of-window-banner]")).toBeNull();
    expect(container.querySelector("[data-compaction-window]")).toBeNull();
  });

  it("marks out-of-window history, latest amnesia boundary, and honest unloaded-earlier details", async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(
      <SessionTranscript
        events={fixture.claudeCode.events}
        labels={labels}
        locale="zh-CN"
        hasEarlier={false}
        earlierLabel="加载更早记录"
      />,
    );

    const outBanner = container.querySelector('[data-compaction-out-of-window-banner="true"]');
    expect(outBanner).toHaveTextContent(compactionVisibilityCopy["zh-CN"].outOfWindowBanner);
    expect(container.querySelectorAll('[data-compaction-window="out-of-window"]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-compaction-window="active"]')).toHaveLength(1);

    const blocks = container.querySelectorAll("[data-compaction-boundary-block]");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveAttribute("data-compaction-latest", "false");
    expect(blocks[1]).toHaveAttribute("data-compaction-latest", "true");
    expect(blocks[0]).toHaveTextContent(compactionVisibilityCopy["zh-CN"].earlierBoundaryNote);
    expect(blocks[1]).toHaveTextContent(compactionVisibilityCopy["zh-CN"].latestBoundaryNote);

    // Separators still have zero buttons inside `[data-compaction-boundary]`.
    expect(container.querySelectorAll("[data-compaction-boundary] button")).toHaveLength(0);

    // Expand latest boundary details.
    const latestToggle = within(blocks[1] as HTMLElement).getByRole("button", {
      name: compactionVisibilityCopy["zh-CN"].showDetails,
    });
    expect(latestToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(latestToggle);
    expect(latestToggle).toHaveAttribute("aria-expanded", "true");
    const detail = blocks[1]!.querySelector('[data-compaction-detail="true"]')!;
    expect(detail).toHaveTextContent("手动触发（/compact）");
    expect(detail).toHaveTextContent("上方 1 轮已加载对话已出窗，原文仍保留供查阅");
    expect(detail.querySelector('[data-compaction-summary="unavailable"]')).toHaveTextContent(
      compactionVisibilityCopy["zh-CN"].detailSummaryUnavailable,
    );

    // When `hasEarlier` is true, scope text honestly discloses unloaded earlier history.
    rerender(
      <SessionTranscript
        events={fixture.claudeCode.events}
        labels={labels}
        locale="zh-CN"
        hasEarlier={true}
        earlierLabel="加载更早记录"
      />,
    );
    expect(blocks[1]!.querySelector('[data-compaction-detail="true"]')).toHaveTextContent(
      "另有未加载的更早历史",
    );
  });

  it("displays summary text honestly if a future protocol provides content on a boundary event", async () => {
    const user = userEvent.setup();
    render(
      <CompactionBoundaryRow
        locale="en-US"
        event={{
          id: "b-summary",
          timestamp: "2026-12-24T09:10:00.000Z",
          compaction_trigger: "auto",
          content: "Retained architecture decisions and open test failures.",
        }}
        meta={{
          ordinalInLoaded: 1,
          totalLoaded: 1,
          isLatest: true,
          precedingLoadedTurns: 4,
          hasUnloadedEarlier: false,
          summaryText: "Retained architecture decisions and open test failures.",
        }}
      />,
    );
    const toggle = screen.getByRole("button", { name: "View summary" });
    await user.click(toggle);
    expect(document.querySelector('[data-compaction-summary="present"]')).toHaveTextContent(
      "Retained architecture decisions and open test failures.",
    );
    expect(document.querySelector('[data-compaction-detail="true"]')).toHaveTextContent(
      "4 loaded turns above are out of active context",
    );
  });
});

describe("P16 session index rail out-of-window awareness", () => {
  it("marks turns before the latest compaction boundary on the index rail and preview card", () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 960, 600),
    );
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

    const events: ConversationEvent[] = [
      {
        id: "u1",
        kind: "user-message",
        turn_id: "t1",
        content: "Turn 1",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "a1",
        kind: "agent-message",
        turn_id: "t1",
        content: "Reply 1",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "u2",
        kind: "user-message",
        turn_id: "t2",
        content: "Turn 2",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "a2",
        kind: "agent-message",
        turn_id: "t2",
        content: "Reply 2",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "b1",
        kind: "compaction-boundary",
        compaction_trigger: "auto",
        timestamp: "2026-12-24T09:00:00.000Z",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "u3",
        kind: "user-message",
        turn_id: "t3",
        content: "Turn 3",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "a3",
        kind: "agent-message",
        turn_id: "t3",
        content: "Reply 3",
        attachment_count: 0,
        truncated: false,
      },
    ];
    const viewportRef = createRef<HTMLElement>();
    const { container } = render(
      <SessionDetail
        layout="desktop"
        sessionId="session-rail-p16"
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
          earlier: "Load earlier",
        }}
        jumpLabel="Jump to latest"
        viewportRef={viewportRef}
        history={{ page: { events, warnings: [] } }}
        composer={<textarea aria-label="Message" />}
      />,
    );

    const rail = screen.getByRole("navigation", { name: "Session index" });
    expect(rail.querySelectorAll('.session-index-line[data-out-of-window="true"]')).toHaveLength(2);

    const turn1 = within(rail).getByRole("button", { name: "Turn 1" });
    fireEvent.mouseEnter(turn1);
    act(() => vi.advanceTimersByTime(80));
    expect(container.querySelector('[data-session-index-out-of-window="true"]')).toHaveTextContent(
      compactionVisibilityCopy["en-US"].indexOutOfWindowBadge,
    );

    const turn3 = within(rail).getByRole("button", { name: "Turn 3" });
    fireEvent.mouseEnter(turn3);
    expect(container.querySelector('[data-session-index-out-of-window="true"]')).toBeNull();
    vi.useRealTimers();
  });
});

describe("P16 header display state consistency for Claude Code and Codex", () => {
  it.each([
    ["claude-code", "claude-managed", "agentkib", undefined],
    ["claude-code", "claude-follower", "terminal", "terminal"],
    ["codex", "codex-managed", "agentkib", undefined],
    ["codex", "codex-follower", "external", "codex"],
  ] as const)(
    "reports compacting status cleanly for %s (%s) instead of view-only or generic running",
    (agent, executionMode, executionLocation, expectedContinuation) => {
      const s = makeSession({
        current: {
          id: "session-p16",
          agent,
          availability: "readable",
          origin: "interactive",
          workspace_id: "ws-1",
          archived: false,
          sidechain: false,
        },
        canSend: false,
        live: {
          sessionId: "session-p16",
          status: "running",
          revision: 2,
          sendEnabled: false,
          executionMode,
          executionLocation,
          terminalSend: true,
          activity: "compacting",
          approvals: [],
          questions: [],
        },
      });
      const result = sessionDisplayState(s, "desktop");
      expect(result.label).toBe(contextUsageCopy["zh-CN"].compacting);
      expect(result.tone).toBe("active");
      expect(result.continuation).toBe(expectedContinuation);
    },
  );
});

describe("P16 four-locale copy completeness and terminology compliance", () => {
  const locales = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;

  it("provides complete non-empty localized copy without trailing periods or host jargon", () => {
    const baseKeys = Object.keys(compactionVisibilityCopy["zh-CN"]).sort();
    for (const locale of locales) {
      const dict = compactionVisibilityText(locale);
      expect(Object.keys(dict).sort()).toEqual(baseKeys);
      for (const [key, value] of Object.entries(dict)) {
        expect(value.trim(), `${locale}.${key} non-empty`).not.toBe("");
        expect(value, `${locale}.${key} no trailing period`).not.toMatch(/[。.]$/);
        expect(value, `${locale}.${key} no host jargon`).not.toMatch(/主机|主機/);
      }
      expect(dict.detailScopeTurns).toContain("{count}");
      expect(dict.detailScopeTurnsWithEarlier).toContain("{count}");
    }
  });
});
