// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationWords } from "@/core/i18n";
import type { ConversationEvent, SendWhileRunning } from "@agentkib/web-client";
import {
  CompactionBoundaryRow,
  SendWhileRunningProvider,
  SessionDetail,
  SessionTranscript,
  compactionBoundaryScopeText,
  compactionVisibilityCopy,
  compactionVisibilityText,
  composerSendStateCopy,
  contextUsageCopy,
  createCompactionAttributionEpisode,
  findAttributedCompactionBoundary,
  projectTranscriptCompaction,
  resolveCompactionLiveBannerState,
  resolveContextUsageLevel,
  webLayoutCopy,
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
        attachments: true,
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
    client: {
      sessionQueue: vi.fn(async () => ({
        sessionId: "session-p16",
        data: [],
        paused: false,
      })),
    },
    historySearchOpen: false,
    control: vi.fn(async () => true),
    runSessionAction: vi.fn(async () => ({ ok: true })),
    refresh: vi.fn(),
    ...overrides,
  } as unknown as SessionController;
}

function renderWithPreference(ui: ReactNode, preference: SendWhileRunning | "pending" = "queue") {
  const source = {
    sendWhileRunningPreference:
      preference === "pending"
        ? () => new Promise<{ preference: SendWhileRunning | null }>(() => {})
        : async () => ({ preference }),
    onSendWhileRunningChanged: () => () => {},
  };
  return render(<SendWhileRunningProvider source={source}>{ui}</SendWhileRunningProvider>);
}

beforeEach(() => {
  state = makeSession();
  vi.mocked(useSession).mockImplementation(() => ({ ...state }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("P16 pure projection and attribution helpers", () => {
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

  it("separates loaded message counts from user turns and separates hasEarlierPage from canLoadEarlier", () => {
    const empty = projectTranscriptCompaction([
      { role: "user", events: [{ id: "u1", content: "Hi" }] },
      { role: "assistant", events: [{ id: "a1", content: "Hello" }] },
    ]);
    expect(empty.latestBoundaryMessageIndex).toBe(-1);
    expect(empty.boundaryCount).toBe(0);
    expect(empty.beforeLatestBoundaryMessageCount).toBe(0);
    expect(empty.beforeLatestBoundaryUserTurnCount).toBe(0);

    const multi = projectTranscriptCompaction(
      [
        { role: "assistant", events: [{ id: "a0", content: "Leading assistant excerpt" }] },
        { role: "boundary", events: [{ id: "b1", content: undefined }] },
        { role: "report", events: [{ id: "r1", content: "Worker report" }] },
        { role: "user", events: [{ id: "u2", content: "Second" }] },
        { role: "boundary", events: [{ id: "b2", content: "Key points kept" }] },
        { role: "user", events: [{ id: "u3", content: "Third" }] },
      ],
      { hasEarlierPage: true, canLoadEarlier: false },
    );
    expect(multi.latestBoundaryMessageIndex).toBe(4);
    expect(multi.latestBoundaryEventId).toBe("b2");
    expect(multi.boundaryCount).toBe(2);
    expect(multi.beforeLatestBoundaryMessageCount).toBe(3);
    expect(multi.beforeLatestBoundaryUserTurnCount).toBe(1);
    expect(multi.boundaryMeta.get("b1")).toEqual({
      ordinalInLoaded: 1,
      totalLoaded: 2,
      isLatest: false,
      precedingLoadedMessages: 1,
      precedingLoadedUserTurns: 0,
      hasEarlierPage: true,
      canLoadEarlier: false,
      summaryText: undefined,
    });
    expect(multi.boundaryMeta.get("b2")).toEqual({
      ordinalInLoaded: 2,
      totalLoaded: 2,
      isLatest: true,
      precedingLoadedMessages: 3,
      precedingLoadedUserTurns: 1,
      hasEarlierPage: true,
      canLoadEarlier: false,
      summaryText: "Key points kept",
    });

    // canLoadEarlier is forced false when hasEarlierPage is false.
    const impossible = projectTranscriptCompaction(
      [{ role: "boundary", events: [{ id: "b-only", content: undefined }] }],
      { hasEarlierPage: false, canLoadEarlier: true },
    );
    expect(impossible.boundaryMeta.get("b-only")).toMatchObject({
      hasEarlierPage: false,
      canLoadEarlier: false,
    });
  });

  it("attributes only newly emitted compaction boundaries after the episode baseline and rejects prepended pages", () => {
    const baseEvents: ConversationEvent[] = [
      { id: "u1", kind: "user-message", content: "hi", attachment_count: 0, truncated: false },
      {
        id: "codex-compaction:old",
        kind: "compaction-boundary",
        compaction_trigger: "unknown",
        attachment_count: 0,
        truncated: false,
      },
      { id: "a1", kind: "agent-message", content: "ok", attachment_count: 0, truncated: false },
    ];
    const episode = createCompactionAttributionEpisode("scope-1", baseEvents);

    // Same events after interrupted/failed compaction -> never attributes the old boundary.
    expect(findAttributedCompactionBoundary(baseEvents, episode)).toBeUndefined();

    // Prepended earlier page with an older boundary -> still never attributed to this compaction.
    const withPrependedEarlier: ConversationEvent[] = [
      {
        id: "codex-compaction:ancient",
        kind: "compaction-boundary",
        compaction_trigger: "unknown",
        attachment_count: 0,
        truncated: false,
      },
      ...baseEvents,
    ];
    expect(findAttributedCompactionBoundary(withPrependedEarlier, episode)).toBeUndefined();

    // Newly emitted boundary appended strictly after baseline -> attributed accurately.
    const withNewBoundary: ConversationEvent[] = [
      ...withPrependedEarlier,
      {
        id: "codex-compaction:new",
        kind: "compaction-boundary",
        compaction_trigger: "unknown",
        attachment_count: 0,
        truncated: false,
      },
      { id: "a2", kind: "agent-message", content: "after", attachment_count: 0, truncated: false },
    ];
    expect(findAttributedCompactionBoundary(withNewBoundary, episode)).toBe("codex-compaction:new");

    // Episode started while page was unloaded cannot blindly claim pre-existing boundaries.
    const unloadedEpisode = createCompactionAttributionEpisode("scope-1", null);
    expect(findAttributedCompactionBoundary(baseEvents, unloadedEpisode)).toBeUndefined();

    // Empty loaded page can attribute a freshly emitted boundary.
    const emptyPageEpisode = createCompactionAttributionEpisode("scope-1", []);
    expect(findAttributedCompactionBoundary([], emptyPageEpisode)).toBeUndefined();
    expect(
      findAttributedCompactionBoundary(
        [
          {
            id: "b-first",
            kind: "compaction-boundary",
          },
        ],
        emptyPageEpisode,
      ),
    ).toBe("b-first");
  });

  it("resolves live banner states without equating stale reasons or cleared activity to completion", () => {
    expect(
      resolveCompactionLiveBannerState({
        online: false,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueSubmit: { mode: "queue-primary" },
      }),
    ).toBeNull();
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        suppressed: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueSubmit: { mode: "queue-primary" },
      }),
    ).toBeNull();
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueSubmit: { mode: "queue-primary" },
      }),
    ).toEqual({ kind: "compacting", mode: "queue-primary" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueSubmit: { mode: "queue-alternate", shortcut: "⌘Enter" },
      }),
    ).toEqual({ kind: "compacting", mode: "queue-alternate", alternateShortcut: "⌘Enter" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueSubmit: { mode: "unavailable" },
      }),
    ).toEqual({ kind: "compacting", mode: "edit-only" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: true,
        queueAddSupported: true,
      }),
    ).toEqual({ kind: "compacting", mode: "queue-supported" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: true,
        afterCompaction: false,
        composerEditable: false,
      }),
    ).toEqual({ kind: "compacting", mode: "readonly" });

    // Without an attributed boundary, neither afterCompaction nor compaction-completed claims completion.
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: false,
        afterCompaction: true,
        usageReason: "context-usage-unconfirmed",
        usageState: "stale",
        composerEditable: true,
      }),
    ).toEqual({ kind: "awaiting-usage" });
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: false,
        afterCompaction: false,
        usageReason: "compaction-completed",
        usageState: "stale",
        composerEditable: true,
      }),
    ).toEqual({ kind: "awaiting-usage" });

    // Only a boundary verified as newly emitted by this compaction enters the completed state.
    expect(
      resolveCompactionLiveBannerState({
        online: true,
        compacting: false,
        afterCompaction: true,
        usageReason: "context-usage-unconfirmed",
        usageState: "stale",
        composerEditable: true,
        attributedBoundaryEventId: "codex-compaction:new",
      }),
    ).toEqual({ kind: "completed", boundaryEventId: "codex-compaction:new" });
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

describe("F1: failure, interruption, cancellation, and independent sources never misreport completion", () => {
  const oldBoundary: ConversationEvent = {
    id: "codex-compaction:old",
    kind: "compaction-boundary",
    timestamp: "2026-12-24T09:00:00.000Z",
    compaction_trigger: "unknown",
    attachment_count: 0,
    truncated: false,
  };
  const baseEvents: ConversationEvent[] = [
    {
      id: "u-before",
      kind: "user-message",
      content: "上一轮问题",
      attachment_count: 0,
      truncated: false,
    },
    oldBoundary,
    {
      id: "a-after-old",
      kind: "agent-message",
      content: "旧边界之后的回复",
      attachment_count: 0,
      truncated: false,
    },
  ];

  it.each(["interrupted", "failed"] as const)(
    "Codex %s compaction with existing old boundary reports only awaiting-usage and never points to old boundary",
    (outcome) => {
      state = makeSession({
        current: {
          id: "session-codex",
          agent: "codex",
          availability: "readable",
          origin: "interactive",
          workspace_id: "ws-1",
          archived: false,
          sidechain: false,
        },
        selected: "session-codex",
        page: { events: baseEvents, warnings: [] },
        live: {
          sessionId: "session-codex",
          status: "running",
          turnId: "turn-1",
          revision: 1,
          sendEnabled: false,
          executionMode: "codex-managed",
          activity: null,
          approvals: [],
          questions: [],
          usage: {
            available: true,
            state: "ready",
            reportId: 1,
            usedTokens: 82,
            contextWindow: 100,
          },
        },
        capabilities: {
          sessionId: "session-codex",
          status: "running",
          executionMode: "codex-managed",
          features: { send: { available: false }, "queue-add": { available: true } },
        },
      });
      const view = renderWithPreference(<DesktopSessionReader />);

      // item/started(contextCompaction)
      state = {
        ...state,
        live: {
          ...state.live!,
          revision: 2,
          activity: "compacting",
          usage: {
            available: true,
            state: "pending",
            reportId: 1,
            usedTokens: 82,
            contextWindow: 100,
            reason: "session-compacting",
          },
        },
      };
      view.rerender(
        <SendWhileRunningProvider
          source={{
            sendWhileRunningPreference: async () => ({ preference: "queue" }),
            onSendWhileRunningChanged: () => () => {},
          }}
        >
          <DesktopSessionReader />
        </SendWhileRunningProvider>,
      );
      expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).not.toBeNull();

      // turn/completed(interrupted | failed): activity clears, usage becomes stale context-usage-unconfirmed, no new boundary.
      state = {
        ...state,
        live: {
          ...state.live!,
          status: "idle",
          turnId: undefined,
          revision: 3,
          activity: null,
          reason: outcome === "failed" ? "turn-failed" : undefined,
          usage: {
            available: true,
            state: "stale",
            reportId: 1,
            usedTokens: 82,
            contextWindow: 100,
            reason: "context-usage-unconfirmed",
          },
        },
      };
      view.rerender(
        <SendWhileRunningProvider
          source={{
            sendWhileRunningPreference: async () => ({ preference: "queue" }),
            onSendWhileRunningChanged: () => () => {},
          }}
        >
          <DesktopSessionReader />
        </SendWhileRunningProvider>,
      );

      expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
      const awaiting = view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]');
      expect(awaiting).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);
      expect(awaiting).not.toHaveTextContent("压缩已完成");
      expect(screen.queryByRole("button", { name: "查看边界" })).toBeNull();

      // Prepending an earlier history page containing an older boundary must not trigger false completion.
      state = {
        ...state,
        page: {
          events: [
            {
              id: "codex-compaction:earlier-page",
              kind: "compaction-boundary",
              timestamp: "2026-12-24T08:00:00.000Z",
              compaction_trigger: "unknown",
              attachment_count: 0,
              truncated: false,
            },
            ...baseEvents,
          ],
          warnings: [],
        },
      };
      view.rerender(
        <SendWhileRunningProvider
          source={{
            sendWhileRunningPreference: async () => ({ preference: "queue" }),
            onSendWhileRunningChanged: () => () => {},
          }}
        >
          <DesktopSessionReader />
        </SendWhileRunningProvider>,
      );
      expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
      expect(
        view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
      ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);

      // Fresh confirmed usage clears the awaiting-usage banner.
      state = {
        ...state,
        live: {
          ...state.live!,
          revision: 4,
          usage: {
            available: true,
            state: "ready",
            reportId: 2,
            usedTokens: 83,
            contextWindow: 100,
          },
        },
      };
      view.rerender(
        <SendWhileRunningProvider
          source={{
            sendWhileRunningPreference: async () => ({ preference: "queue" }),
            onSendWhileRunningChanged: () => () => {},
          }}
        >
          <DesktopSessionReader />
        </SendWhileRunningProvider>,
      );
      expect(
        view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
      ).toBeNull();
    },
  );

  it("Codex item/completed with a newly emitted boundary reports completed and jumps to the new boundary instead of the old one", () => {
    const newBoundary: ConversationEvent = {
      id: "codex-compaction:new",
      kind: "compaction-boundary",
      timestamp: "2026-12-24T09:10:00.000Z",
      compaction_trigger: "unknown",
      attachment_count: 0,
      truncated: false,
    };
    state = makeSession({
      current: {
        id: "session-codex-ok",
        agent: "codex",
        availability: "readable",
        origin: "interactive",
        workspace_id: "ws-1",
        archived: false,
        sidechain: false,
      },
      selected: "session-codex-ok",
      page: { events: baseEvents, warnings: [] },
      live: {
        sessionId: "session-codex-ok",
        status: "running",
        turnId: "turn-1",
        revision: 1,
        sendEnabled: false,
        executionMode: "codex-managed",
        activity: "compacting",
        approvals: [],
        questions: [],
        usage: {
          available: true,
          state: "pending",
          reportId: 1,
          usedTokens: 86,
          contextWindow: 100,
          reason: "session-compacting",
        },
      },
    });
    const view = render(<DesktopSessionReader />);

    // item/completed emits codex-compaction:new and clears activity.
    state = {
      ...state,
      page: { events: [...baseEvents, newBoundary], warnings: [] },
      live: {
        ...state.live!,
        status: "idle",
        turnId: undefined,
        revision: 2,
        activity: null,
        usage: {
          available: true,
          state: "stale",
          reportId: 1,
          usedTokens: 86,
          contextWindow: 100,
          reason: "context-usage-unconfirmed",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);

    const completed = view.container.querySelector('[data-slot="compaction-completed-hint"]');
    expect(completed).toHaveTextContent(compactionVisibilityCopy["zh-CN"].completedAwaitingUsage);

    const viewport = state.scroll.current!;
    const oldEl = viewport.querySelector<HTMLElement>(
      '[data-compaction-anchor="codex-compaction:old"]',
    )!;
    const newEl = viewport.querySelector<HTMLElement>(
      '[data-compaction-anchor="codex-compaction:new"]',
    )!;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400));
    vi.spyOn(oldEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 760, 28));
    vi.spyOn(newEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 420, 760, 28));
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;

    fireEvent.click(screen.getByRole("button", { name: "查看边界" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 396, behavior: "smooth" });
  });

  it.each(["cancelled", "failed", "completed"] as const)(
    "Antigravity ACP terminal compaction (%s) with reason compaction-completed and no boundary never claims completion",
    () => {
      state = makeSession({
        current: {
          id: "session-ag",
          agent: "antigravity",
          availability: "readable",
          origin: "interactive",
          workspace_id: "ws-1",
          archived: false,
          sidechain: false,
        },
        selected: "session-ag",
        page: {
          events: [
            {
              id: "ag-u1",
              kind: "user-message",
              content: "继续",
              attachment_count: 0,
              truncated: false,
            },
          ],
          warnings: [],
        },
        live: {
          sessionId: "session-ag",
          status: "running",
          revision: 1,
          sendEnabled: false,
          executionMode: "acp-managed",
          activity: "compacting",
          approvals: [],
          questions: [],
          usage: {
            available: true,
            state: "pending",
            reportId: 1,
            usedTokens: 70,
            contextWindow: 100,
          },
        },
        capabilities: {
          sessionId: "session-ag",
          status: "running",
          executionMode: "acp-managed",
          features: {
            send: { available: false },
            "queue-add": { available: true },
          },
        },
      });
      const view = render(<DesktopSessionReader />);
      expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).not.toBeNull();

      // AntigravityRunnerUpdates sets reason: "compaction-completed" for cancelled, failed, and completed alike.
      state = {
        ...state,
        live: {
          ...state.live!,
          revision: 2,
          activity: null,
          usage: {
            available: true,
            state: "stale",
            reportId: 1,
            usedTokens: 70,
            contextWindow: 100,
            reason: "compaction-completed",
          },
        },
      };
      view.rerender(<DesktopSessionReader />);

      // Also cover ACP sessions with no prior usage reading (available: false, state: "unavailable").
      state = {
        ...state,
        live: {
          ...state.live!,
          revision: 3,
          usage: {
            available: false,
            state: "unavailable",
            reason: "compaction-completed",
          },
        },
      };
      view.rerender(<DesktopSessionReader />);
      expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
      expect(
        view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
      ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);
      expect(screen.queryByRole("button", { name: "查看边界" })).toBeNull();
    },
  );

  it("Claude treats clearing activity and receiving a new compact_boundary as independent sources", () => {
    state = makeSession({
      page: { events: fixture.claudeCode.events, warnings: [] },
      live: {
        sessionId: "session-p16",
        status: "running",
        revision: 1,
        sendEnabled: false,
        executionMode: "claude-managed",
        activity: "compacting",
        approvals: [],
        questions: [],
        usage: {
          available: true,
          state: "pending",
          reportId: 1,
          usedTokens: 90,
          contextWindow: 100,
          reason: "context-report-pending",
        },
      },
    });
    const view = render(<DesktopSessionReader />);

    // Step 1: Claude status frame clears activity and sets stale compaction-completed BEFORE any new boundary arrives.
    state = {
      ...state,
      live: {
        ...state.live!,
        revision: 2,
        activity: null,
        usage: {
          available: true,
          state: "stale",
          reportId: 1,
          usedTokens: 90,
          contextWindow: 100,
          reason: "compaction-completed",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
    expect(
      view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
    ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);
    expect(screen.queryByRole("button", { name: "查看边界" })).toBeNull();

    // Step 2: Independent compact_boundary arrives later -> upgrades to completed targeting the new boundary only.
    const claudeNewBoundary: ConversationEvent = {
      id: "compaction-boundary-new",
      kind: "compaction-boundary",
      timestamp: "2026-12-24T09:30:00.000Z",
      compaction_trigger: "auto",
      attachment_count: 0,
      truncated: false,
    };
    state = {
      ...state,
      page: { events: [...fixture.claudeCode.events, claudeNewBoundary], warnings: [] },
    };
    view.rerender(<DesktopSessionReader />);
    expect(
      view.container.querySelector('[data-slot="compaction-completed-hint"]'),
    ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].completedAwaitingUsage);

    const viewport = state.scroll.current!;
    const oldEl = viewport.querySelector<HTMLElement>(
      '[data-compaction-anchor="compaction-boundary-528"]',
    )!;
    const newEl = viewport.querySelector<HTMLElement>(
      '[data-compaction-anchor="compaction-boundary-new"]',
    )!;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400));
    vi.spyOn(oldEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 760, 28));
    vi.spyOn(newEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 524, 760, 28));
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;

    fireEvent.click(screen.getByRole("button", { name: "查看边界" }));
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 500, behavior: "smooth" });
  });

  it("never reports completion or jumps to an old boundary on initial mount with stale compaction-completed or after a second failed compaction", () => {
    // 1) Initial mount already showing stale compaction-completed + an existing old boundary.
    state = makeSession({
      page: { events: baseEvents, warnings: [] },
      live: {
        sessionId: "session-p16",
        status: "idle",
        revision: 5,
        sendEnabled: true,
        executionMode: "claude-managed",
        activity: null,
        approvals: [],
        questions: [],
        usage: {
          available: true,
          state: "stale",
          reportId: 5,
          usedTokens: 60,
          contextWindow: 100,
          reason: "compaction-completed",
        },
      },
    });
    const view = render(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
    expect(
      view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
    ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);
    expect(screen.queryByRole("button", { name: "查看边界" })).toBeNull();

    // 2) First compaction succeeds with boundary-1 -> second compaction starts immediately and fails without a new boundary.
    state = {
      ...state,
      live: {
        ...state.live!,
        revision: 6,
        activity: "compacting",
        usage: {
          available: true,
          state: "pending",
          reportId: 5,
          usedTokens: 60,
          contextWindow: 100,
          reason: "session-compacting",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);

    const firstNewBoundary: ConversationEvent = {
      id: "compaction-new-1",
      kind: "compaction-boundary",
      timestamp: "2026-12-24T09:40:00.000Z",
      compaction_trigger: "auto",
      attachment_count: 0,
      truncated: false,
    };
    state = {
      ...state,
      page: { events: [...baseEvents, firstNewBoundary], warnings: [] },
      live: {
        ...state.live!,
        revision: 7,
        activity: null,
        usage: {
          available: true,
          state: "stale",
          reportId: 5,
          usedTokens: 60,
          contextWindow: 100,
          reason: "compaction-completed",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).not.toBeNull();

    // Second compaction starts before fresh usage arrives, then fails with no second boundary.
    state = {
      ...state,
      live: {
        ...state.live!,
        revision: 8,
        activity: "compacting",
        usage: {
          available: true,
          state: "pending",
          reportId: 5,
          usedTokens: 60,
          contextWindow: 100,
          reason: "session-compacting",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);

    state = {
      ...state,
      live: {
        ...state.live!,
        revision: 9,
        activity: null,
        usage: {
          available: true,
          state: "stale",
          reportId: 5,
          usedTokens: 60,
          contextWindow: 100,
          reason: "compaction-completed",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);
    expect(view.container.querySelector('[data-slot="compaction-completed-hint"]')).toBeNull();
    expect(
      view.container.querySelector('[data-slot="compaction-awaiting-usage-hint"]'),
    ).toHaveTextContent(compactionVisibilityCopy["zh-CN"].awaitingUsage);
    expect(screen.queryByRole("button", { name: "查看边界" })).toBeNull();
  });
});

describe("F2: honest loaded-order markers, assistant-leading pages, and separated earlier-page vs loader state", () => {
  it("leaves transcripts without compaction markers completely untouched", () => {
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
    expect(container.querySelector("[data-compaction-before-latest-banner]")).toBeNull();
    expect(container.querySelector("[data-compaction-position]")).toBeNull();
  });

  it("never denies a visible assistant message before a boundary and distinguishes hasEarlierPage from canLoadEarlier", async () => {
    const user = userEvent.setup();
    const assistantLeading = fixture.claudeCode.events.slice(0, 2);

    // 1) No earlier page: acknowledges 1 loaded message (0 user turns) and no earlier pages.
    const view = render(
      <SessionTranscript
        events={assistantLeading}
        labels={labels}
        locale="zh-CN"
        hasEarlier={false}
        earlierLabel="加载更早记录"
      />,
    );
    const toggle = screen.getByRole("button", {
      name: compactionVisibilityCopy["zh-CN"].showDetails,
    });
    await user.click(toggle);
    const detail = view.container.querySelector('[data-compaction-detail="true"]')!;
    expect(detail).toHaveTextContent(
      "此标记之前已加载 1 条消息（其中 0 轮用户对话） · 无更早记录页",
    );
    expect(detail).not.toHaveTextContent("暂无更早对话记录");
    expect(detail).not.toHaveTextContent("已出窗");

    // 2) Has earlier page AND loader callback: acknowledges both the visible message and loadable earlier pages.
    view.rerender(
      <SessionTranscript
        events={assistantLeading}
        labels={labels}
        locale="zh-CN"
        hasEarlier
        onLoadEarlier={vi.fn()}
        earlierLabel="加载更早记录"
      />,
    );
    expect(detail).toHaveTextContent(
      "此标记之前已加载 1 条消息（其中 0 轮用户对话） · 另有更早记录页，可向上加载",
    );

    // 3) SessionDetail with page.next_cursor present but no loadEarlier callback: separates cursor from loader capability.
    cleanup();
    const viewportRef = createRef<HTMLElement>();
    const detailView = render(
      <SessionDetail
        layout="desktop"
        sessionId="session-cursor-no-loader"
        locale="zh-CN"
        labels={{
          ...labels,
          loading: "加载中",
          warnings: "提示",
          earlier: "加载更早记录",
        }}
        jumpLabel="跳到最新"
        viewportRef={viewportRef}
        history={{
          page: {
            events: assistantLeading,
            next_cursor: "cursor-earlier",
            warnings: [],
          },
        }}
        composer={<textarea aria-label="Message" />}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: compactionVisibilityCopy["zh-CN"].showDetails }),
    );
    const cursorOnlyDetail = detailView.container.querySelector('[data-compaction-detail="true"]')!;
    expect(cursorOnlyDetail).toHaveTextContent(
      "此标记之前已加载 1 条消息（其中 0 轮用户对话） · 另有更早记录页（当前视图暂无法加载）",
    );
  });

  it("uses loaded-marker order copy across transcript, boundary details, summary disclosure, and index rail", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SessionTranscript
        events={fixture.claudeCode.events}
        labels={labels}
        locale="zh-CN"
        hasEarlier={false}
        earlierLabel="加载更早记录"
      />,
    );

    const beforeBanner = container.querySelector('[data-compaction-before-latest-banner="true"]');
    expect(beforeBanner).toHaveTextContent(compactionVisibilityCopy["zh-CN"].beforeLatestBanner);
    expect(beforeBanner).not.toHaveTextContent("已出窗");
    expect(container.querySelectorAll('[data-compaction-position="before-latest"]')).toHaveLength(
      3,
    );
    expect(container.querySelectorAll('[data-compaction-position="after-latest"]')).toHaveLength(1);

    const blocks = container.querySelectorAll("[data-compaction-boundary-block]");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveAttribute("data-compaction-latest", "false");
    expect(blocks[1]).toHaveAttribute("data-compaction-latest", "true");
    expect(blocks[0]).toHaveTextContent(compactionVisibilityCopy["zh-CN"].earlierBoundaryNote);
    expect(blocks[1]).toHaveTextContent(compactionVisibilityCopy["zh-CN"].latestBoundaryNote);
    expect(blocks[1]).not.toHaveTextContent("已出窗");

    // Separators still have zero buttons inside `[data-compaction-boundary]`.
    expect(container.querySelectorAll("[data-compaction-boundary] button")).toHaveLength(0);

    const latestToggle = within(blocks[1] as HTMLElement).getByRole("button", {
      name: compactionVisibilityCopy["zh-CN"].showDetails,
    });
    await user.click(latestToggle);
    const detail = blocks[1]!.querySelector('[data-compaction-detail="true"]')!;
    expect(detail).toHaveTextContent("手动触发（/compact）");
    expect(detail).toHaveTextContent("此标记之前已加载 3 条消息（含 1 轮用户对话） · 无更早记录页");
    expect(detail.querySelector('[data-compaction-summary="unavailable"]')).toHaveTextContent(
      compactionVisibilityCopy["zh-CN"].detailSummaryUnavailable,
    );

    // Optional protocol summary text remains supported when present.
    cleanup();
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
          precedingLoadedMessages: 6,
          precedingLoadedUserTurns: 3,
          hasEarlierPage: false,
          canLoadEarlier: false,
          summaryText: "Retained architecture decisions and open test failures.",
        }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "View summary" }));
    expect(document.querySelector('[data-compaction-summary="present"]')).toHaveTextContent(
      "Retained architecture decisions and open test failures.",
    );
    expect(document.querySelector('[data-compaction-detail="true"]')).toHaveTextContent(
      "6 loaded messages (3 user turns) appear before this marker · No earlier pages",
    );
  });

  it("marks turns before the latest loaded compaction marker on the index rail and preview card", () => {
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
    expect(
      rail.querySelectorAll('.session-index-line[data-before-compaction-marker="true"]'),
    ).toHaveLength(2);

    const turn1 = within(rail).getByRole("button", { name: "Turn 1" });
    fireEvent.mouseEnter(turn1);
    act(() => vi.advanceTimersByTime(80));
    expect(
      container.querySelector('[data-session-index-before-compaction="true"]'),
    ).toHaveTextContent(compactionVisibilityCopy["en-US"].indexBeforeLatestBadge);

    const turn3 = within(rail).getByRole("button", { name: "Turn 3" });
    fireEvent.mouseEnter(turn3);
    expect(container.querySelector('[data-session-index-before-compaction="true"]')).toBeNull();
  });
});

describe("F3: compaction banner matches real SessionComposer submit actions across preferences and capabilities", () => {
  function setupCodexCompacting(overrides: Partial<SessionController> = {}) {
    state = makeSession({
      selected: "session-codex-f3",
      current: {
        id: "session-codex-f3",
        agent: "codex",
        availability: "readable",
        origin: "interactive",
        workspace_id: "ws-1",
        archived: false,
        sidechain: false,
      },
      canSend: false,
      canStop: true,
      message: "next",
      live: {
        sessionId: "session-codex-f3",
        status: "running",
        turnId: "turn-1",
        revision: 1,
        sendEnabled: false,
        stopEnabled: true,
        executionMode: "codex-managed",
        activity: "compacting",
        approvals: [],
        questions: [],
        usage: {
          available: true,
          state: "pending",
          reportId: 1,
          usedTokens: 88,
          contextWindow: 100,
          reason: "session-compacting",
        },
      },
      capabilities: {
        sessionId: "session-codex-f3",
        status: "running",
        executionMode: "codex-managed",
        features: {
          send: { available: false },
          stop: { available: true },
          steer: { available: false },
          "queue-add": { available: true },
        },
      },
      ...overrides,
    });
  }

  it("shows queue-primary and submits queue-add on Enter when Codex prefers queue", async () => {
    setupCodexCompacting();
    const view = renderWithPreference(<DesktopSessionReader />, "queue");
    await act(async () => {});

    const banner = view.container.querySelector('[data-slot="compaction-live-banner"]');
    expect(banner).toHaveAttribute("data-compaction-mode", "queue-primary");
    expect(banner).toHaveTextContent(compactionVisibilityCopy["zh-CN"].liveCompactingQueuePrimary);

    // Exact bare status text remains unique inside the transcript area.
    expect(screen.getAllByText(contextUsageCopy["zh-CN"].compacting)).toHaveLength(1);

    const input = screen.getByRole("textbox", { name: state.t.message });
    expect(input).toBeEnabled();
    expect(
      screen.getByRole("button", { name: composerSendStateCopy["zh-CN"].queueAddUnverified }),
    ).toBeEnabled();

    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", { text: "next" });
  });

  it("keeps the compaction banner edit-only for a local panel shortcut", async () => {
    setupCodexCompacting({ message: "/effort" });
    const view = renderWithPreference(<DesktopSessionReader />, "queue");
    await act(async () => {});

    expect(view.container.querySelector('[data-slot="compaction-live-banner"]')).toHaveAttribute(
      "data-compaction-mode",
      "edit-only",
    );
    const input = screen.getByRole("textbox", { name: state.t.message });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(state.runSessionAction).not.toHaveBeenCalled();
    expect(input).toHaveValue("/effort");
  });

  it("shows queue-alternate when Codex prefers steer, keeps Stop primary, ignores Enter, and queues on Meta+Enter", async () => {
    setupCodexCompacting();
    const view = renderWithPreference(<DesktopSessionReader />, "steer");
    await act(async () => {});

    const banner = view.container.querySelector('[data-slot="compaction-live-banner"]');
    expect(banner).toHaveAttribute("data-compaction-mode", "queue-alternate");
    expect(banner).toHaveTextContent("当前支持排队");
    expect(banner).not.toHaveTextContent("提交将加入待发队列");

    // Primary button is Stop, NOT queue-add.
    expect(screen.getByRole("button", { name: state.t.stop })).toBeEnabled();

    const input = screen.getByRole("textbox", { name: state.t.message });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(state.runSessionAction).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await act(async () => {});
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", { text: "next" });
  });

  it("falls back to edit-only without promising post-compaction send when queue-add is unavailable or preference is pending", async () => {
    setupCodexCompacting({
      capabilities: {
        sessionId: "session-codex-f3",
        status: "running",
        executionMode: "codex-managed",
        features: {
          send: { available: false },
          stop: { available: true },
          steer: { available: false },
          "queue-add": { available: false },
        },
      },
    });
    const view = renderWithPreference(<DesktopSessionReader />, "queue");
    await act(async () => {});

    const banner = view.container.querySelector('[data-slot="compaction-live-banner"]');
    expect(banner).toHaveAttribute("data-compaction-mode", "edit-only");
    expect(banner).toHaveTextContent(compactionVisibilityCopy["zh-CN"].liveCompactingEditOnly);
    expect(banner).not.toHaveTextContent("完成后即可发送");
    expect(banner).not.toHaveTextContent("提交将加入待发队列");

    const input = screen.getByRole("textbox", { name: state.t.message });
    expect(input).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await act(async () => {});
    expect(state.runSessionAction).not.toHaveBeenCalled();

    // Even when queue-add is available, an unconfirmed preference stays edit-only rather than overpromising.
    cleanup();
    setupCodexCompacting();
    const pendingView = renderWithPreference(<DesktopSessionReader />, "pending");
    await act(async () => {});
    const pendingBanner = pendingView.container.querySelector(
      '[data-slot="compaction-live-banner"]',
    );
    expect(pendingBanner).toHaveAttribute("data-compaction-mode", "edit-only");
    expect(pendingBanner).not.toHaveTextContent("提交将加入待发队列");

    // When draft exceeds the route message limit (invalid draft), banner also drops to edit-only instead of claiming Enter queues.
    cleanup();
    setupCodexCompacting({
      access: {
        ...makeSession().access!,
        messageTextLimitBytes: 16_000,
      },
      message: "a".repeat(16_001),
    });
    const oversizedView = renderWithPreference(<DesktopSessionReader />, "queue");
    await act(async () => {});
    const oversizedBanner = oversizedView.container.querySelector(
      '[data-slot="compaction-live-banner"]',
    );
    expect(oversizedBanner).toHaveAttribute("data-compaction-mode", "edit-only");
    expect(oversizedBanner).not.toHaveTextContent("提交将加入待发队列");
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

describe("F4: jumping to a newly completed compaction boundary pauses transcript follow across frames and new replies", () => {
  it("stays at the boundary target (600 -> 200 -> 200) when subsequent replies arrive without wheel input", () => {
    let viewportHeight = 400;
    let contentHeight = 1000;
    const composerHeight = 80;
    let frameId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    const observers = new Set<TestResizeObserver>();
    const positions = new WeakMap<Element, number>();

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

    vi.stubGlobal("ResizeObserver", TestResizeObserver);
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
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.classList.contains("reader-composer"))
          return new DOMRect(0, 0, 800, composerHeight);
        if (this.classList.contains("reader-scroll")) return new DOMRect(0, 0, 800, viewportHeight);
        if ((this as HTMLElement).dataset?.compactionAnchor === "codex-compaction:new") {
          // With viewport.scrollTop = 600 and viewportRect.top = 0, target top = 600 + (-376) - 0 - 24 = 200.
          const currentScroll = positions.get(this.closest(".reader-scroll")!) ?? 0;
          return new DOMRect(0, 224 - currentScroll, 760, 28);
        }
        return new DOMRect(0, 0, 0, 0);
      },
    );

    const initialEvents: ConversationEvent[] = [
      {
        id: "u-scroll-1",
        kind: "user-message",
        content: "第一轮消息",
        attachment_count: 0,
        truncated: false,
      },
      {
        id: "a-scroll-1",
        kind: "agent-message",
        content: "第一轮回复",
        attachment_count: 0,
        truncated: false,
      },
    ];
    const earlier = vi.fn();
    state = makeSession({
      selected: "session-scroll-f4",
      current: {
        id: "session-scroll-f4",
        agent: "codex",
        availability: "readable",
        origin: "interactive",
        workspace_id: "ws-1",
        archived: false,
        sidechain: false,
      },
      earlier,
      page: { events: initialEvents, warnings: [], next_cursor: "cursor-earlier" },
      liveContentVersion: 1,
      live: {
        sessionId: "session-scroll-f4",
        status: "running",
        revision: 1,
        sendEnabled: false,
        executionMode: "codex-managed",
        activity: "compacting",
        approvals: [],
        questions: [],
        usage: {
          available: true,
          state: "pending",
          reportId: 1,
          usedTokens: 85,
          contextWindow: 100,
          reason: "session-compacting",
        },
      },
    });

    const view = render(<DesktopSessionReader />);
    const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
    viewport.scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
      const top = typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
    }) as typeof viewport.scrollTo;

    flushFrames();
    expect(viewport.scrollTop).toBe(600);

    // Compaction finishes and emits a new boundary.
    const eventsWithBoundary: ConversationEvent[] = [
      ...initialEvents,
      {
        id: "codex-compaction:new",
        kind: "compaction-boundary",
        timestamp: "2026-12-24T09:15:00.000Z",
        compaction_trigger: "unknown",
        attachment_count: 0,
        truncated: false,
      },
    ];
    state = {
      ...state,
      page: { events: eventsWithBoundary, warnings: [], next_cursor: "cursor-earlier" },
      liveContentVersion: 2,
      live: {
        ...state.live!,
        revision: 2,
        activity: null,
        usage: {
          available: true,
          state: "stale",
          reportId: 1,
          usedTokens: 85,
          contextWindow: 100,
          reason: "context-usage-unconfirmed",
        },
      },
    };
    view.rerender(<DesktopSessionReader />);
    flushFrames();
    expect(viewport.scrollTop).toBe(600);

    // Click "查看边界" without touching the wheel and flush frames.
    fireEvent.click(screen.getByRole("button", { name: "查看边界" }));
    flushFrames();
    expect(viewport.scrollTop).toBe(200);

    // Subsequent assistant reply arrives and grows scrollHeight from 1000 to 1200 (bottom = 800).
    contentHeight = 1200;
    state = {
      ...state,
      liveContentVersion: 3,
      page: {
        events: [
          ...eventsWithBoundary,
          {
            id: "a-scroll-2",
            kind: "agent-message",
            content: "压缩后的新回复到达，不应把视口拖回底部",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      },
    };
    view.rerender(<DesktopSessionReader />);
    resize();

    // Must stay pinned at 200 rather than snapping to 800, and index-jump guard prevents top prefetch.
    expect(viewport.scrollTop).toBe(200);
    expect(earlier).not.toHaveBeenCalled();

    // Jump-to-latest control is available to explicitly resume following.
    const jumpLatest = screen.getByRole("button", { name: webLayoutCopy["zh-CN"].jumpToLatest });
    fireEvent.click(jumpLatest);
    flushFrames();
    expect(viewport.scrollTop).toBe(800);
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

describe("P16 four-locale copy completeness, terminology compliance, and honest boundaries", () => {
  const locales = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;

  it("provides complete non-empty localized copy without trailing periods, host jargon, or overclaiming copy", () => {
    const baseKeys = Object.keys(compactionVisibilityCopy["zh-CN"]).sort();
    for (const locale of locales) {
      const dict = compactionVisibilityText(locale);
      expect(Object.keys(dict).sort()).toEqual(baseKeys);
      for (const [key, value] of Object.entries(dict)) {
        expect(value.trim(), `${locale}.${key} non-empty`).not.toBe("");
        expect(value, `${locale}.${key} no trailing period`).not.toMatch(/[。.]$/);
        expect(value, `${locale}.${key} no host jargon`).not.toMatch(/主机|主機/);
        // F2: never overclaim "out of window" / "stays in context"
        expect(value, `${locale}.${key} no out-of-window overclaim`).not.toMatch(
          /已出窗|ウィンドウ外|out of (the active )?context|stays in context/i,
        );
      }
      // F1: awaitingUsage must never claim completion.
      expect(dict.awaitingUsage).not.toMatch(/已完成|finished|完了/);
      // F3: edit-only copy must never guarantee post-compaction send.
      expect(dict.liveCompactingEditOnly).not.toMatch(
        /完成后即可发送|完成後即可傳送|send once finished|完了後に送信/,
      );
      expect(dict.liveCompactingQueueAlternate).toContain("{shortcut}");

      // Exercise all 9 scope combinations cleanly across all 4 locales.
      for (const [messages, turns] of [
        [0, 0],
        [1, 0],
        [2, 0],
        [1, 1],
        [3, 1],
        [4, 2],
      ] as const) {
        for (const [hasEarlierPage, canLoadEarlier] of [
          [false, false],
          [true, true],
          [true, false],
        ] as const) {
          const text = compactionBoundaryScopeText(locale, {
            precedingLoadedMessages: messages,
            precedingLoadedUserTurns: turns,
            hasEarlierPage,
            canLoadEarlier,
          });
          expect(text).not.toContain("{messages}");
          expect(text).not.toContain("{turns}");
        }
      }
    }
  });
});
