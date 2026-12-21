// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { mergeLatestHistoryWarnings } from "@agentkib/conversation-state";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HistorySearchPanel,
  SessionDetail,
  UNKNOWN_REASON_PHRASE,
  catalogIncompletePhrase,
  dshCachedHistoryPhrase,
  historyAccessScope,
  presentCatalogNotUpdated,
  presentCatalogReadError,
  presentCatalogSourceReason,
  presentHistoryFailure,
  presentHistoryPageWarnings,
  presentHistorySearchError,
  presentReasonCode,
} from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  conversationHistoryFailure,
  decodeApiError,
  type Access,
  type ConversationCatalog,
  type ConversationEventPage,
  type HistorySearchStatus,
} from "@agentkib/web-client";
import { initializeI18n, tr } from "@/core/i18n";
import { catalogReadError } from "@/features/sessions/catalog-read-error";
import { HistoryError, HistoryWarning } from "@/features/sessions/HistoryFeedback";
import { SessionSourceNotices } from "@/features/sessions/SessionSourceNotices";
import { render as renderWithDesktopPlatform } from "../../desktop-reader-test-utils";

const LOCALES = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;

const REGISTERED_CODES: Array<
  [string, "refresh" | "retry" | "search-again" | "open-settings" | "none"]
> = [
  // after-refresh
  ["stale_cursor", "refresh"],
  ["TRANSCRIPT_CURSOR_STALE", "refresh"],
  ["devin-source-changed", "refresh"],
  ["history-read-missing", "refresh"],
  // after-backoff
  ["history-read-failed", "retry"],
  ["runtime_read_timeout", "retry"],
  ["catalog_read_timeout", "retry"],
  ["TRANSCRIPT_UNREADABLE", "retry"],
  ["dsh-history-unavailable", "retry"],
  ["dsh-history-timeout", "retry"],
  ["devin-source-busy", "retry"],
  ["devin-source-unavailable", "retry"],
  ["source-unavailable", "retry"],
  ["source-partial", "retry"],
  // after-user-action
  ["devin-source-corrupt", "none"],
  ["devin-source-denied", "none"],
  ["devin-source-record", "none"],
  ["devin-source-unsafe", "none"],
  ["devin-source-unsupported", "none"],
  // never & coverage
  ["TRANSCRIPT_CURSOR_INVALID", "none"],
  ["TRANSCRIPT_SCAN_STATE_LIMIT", "none"],
  ["claude-transcript-missing", "none"],
  ["CLAUDE_TRANSCRIPT_MISSING", "none"],
  ["devin-source-limit", "none"],
  ["antigravity-acp-disabled", "none"],
  // search & reference
  ["history-source-stale", "search-again"],
  ["history-search-cursor-stale", "search-again"],
  ["history-source-changed", "search-again"],
  ["history-source-owner-changed", "search-again"],
  ["history-owner-changed", "search-again"],
  ["history-search-cache-unavailable", "none"],
  ["history-source-unavailable", "retry"],
  ["history-search-disabled", "open-settings"],
  ["history-search-cursor-invalid", "search-again"],
  ["history-reference-range-invalid", "none"],
  ["history-references-too-large", "none"],
  ["history-search-input-invalid", "none"],
  // catalog
  ["operation_busy", "retry"],
  ["rate_limited", "retry"],
  ["catalog_stale", "refresh"],
  ["stale_boot", "refresh"],
  ["access_changed", "refresh"],
  ["access_ended", "none"],
  ["account_login_required", "none"],
  ["permission_denied", "none"],
  ["response_too_large", "none"],
];

beforeAll(() => initializeI18n("zh-CN"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("reason-code presentation", () => {
  it("maps every checklist reason code across all 4 locales without trailing periods or raw codes", () => {
    for (const [code, expectedAction] of REGISTERED_CODES) {
      for (const locale of LOCALES) {
        const result = presentReasonCode(code, locale);
        expect(result.action).toBe(expectedAction);
        expect(result.phrase.length).toBeGreaterThan(0);
        expect(result.phrase).not.toContain(code);
        expect(result.phrase).not.toMatch(/[。.!！]$/);
        if (expectedAction === "none") {
          expect(result.actionLabel).toBeUndefined();
        } else {
          expect(result.actionLabel).toBeTruthy();
        }
      }
    }
  });

  it.each([
    ["zh-CN", "队列中有待发消息"],
    ["zh-Hant", "佇列中有待發訊息"],
    ["en-US", "Queued messages pending"],
    ["ja-JP", "送信待ちのメッセージがあります"],
  ] as const)("presents a pending host queue release refusal in %s", (locale, phrase) => {
    expect(presentReasonCode("host-queue-pending", locale)).toEqual({ phrase, action: "none" });
  });

  it("maps unknown reason codes uniformly to 操作未完成 without exposing raw text", () => {
    for (const locale of LOCALES) {
      const unknown = presentReasonCode("unregistered_internal_xyz: /secret/path", locale);
      expect(unknown.phrase).toBe(UNKNOWN_REASON_PHRASE[locale]);
      expect(unknown.action).toBe("none");
      expect(unknown.actionLabel).toBeUndefined();
      expect(unknown.phrase).not.toContain("secret");
      expect(unknown.phrase).not.toContain("unregistered");
    }
    const unknownFuture = presentReasonCode("future-code", "zh-CN");
    expect(unknownFuture).toEqual({
      phrase: "操作未完成",
      action: "none",
    });
  });

  it("maps history failure retry policies to refresh, retry, or no button", () => {
    expect(
      presentHistoryFailure({ reason: "stale_cursor", retry: "after-refresh" }, "zh-CN"),
    ).toEqual({ phrase: "历史已更新", action: "refresh", actionLabel: "刷新" });
    expect(
      presentHistoryFailure({ reason: "runtime_read_timeout", retry: "after-backoff" }, "zh-CN"),
    ).toEqual({ phrase: "历史读取超时", action: "retry", actionLabel: "重试" });
    expect(
      presentHistoryFailure(
        { reason: "devin-source-corrupt", retry: "after-user-action" },
        "zh-CN",
      ),
    ).toEqual({ phrase: "Devin 会话库已损坏", action: "none" });
    expect(
      presentHistoryFailure({ reason: "TRANSCRIPT_CURSOR_INVALID", retry: "never" }, "zh-CN"),
    ).toEqual({ phrase: "历史页位置无效", action: "none" });
    expect(
      presentHistoryFailure(
        { reason: "request_failed", retry: "unclassified", unregistered: true },
        "zh-CN",
      ),
    ).toEqual({ phrase: "操作未完成", action: "none" });
    const decodedUnknown = decodeApiError(
      500,
      { error: "request_failed", reason: "neon32_unknown_example" },
      "events?sessionId=s",
    );
    expect(presentHistoryFailure(conversationHistoryFailure(decodedUnknown), "zh-CN")).toEqual({
      phrase: "操作未完成",
      action: "none",
    });
  });

  it("shows a retry for the active session's history without exposing the busy code", () => {
    const error = decodeApiError(
      500,
      { error: "request_failed", reason: "session-busy" },
      "events?sessionId=s",
    );
    expect(presentHistoryFailure(conversationHistoryFailure(error), "zh-CN")).toEqual({
      phrase: "会话忙碌，历史暂不可读",
      action: "retry",
      actionLabel: "重试",
    });
    const retry = vi.fn();
    renderWithDesktopPlatform(<HistoryError error={new Error("session-busy")} onRetry={retry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("会话忙碌，历史暂不可读");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("handles DSH cached vs offline warnings and hides raw unknown warnings", () => {
    const cached = presentHistoryPageWarnings(["dsh-history-unavailable"], true, "zh-CN");
    expect(cached.suppressEmptyState).toBe(false);
    expect(cached.items).toEqual([
      {
        code: "dsh-history-unavailable",
        phrase: dshCachedHistoryPhrase("zh-CN"),
        action: "retry",
        actionLabel: "重试",
      },
    ]);

    const offline = presentHistoryPageWarnings(["dsh-history-timeout"], false, "zh-CN");
    expect(offline.suppressEmptyState).toBe(true);
    expect(offline.items).toEqual([
      {
        code: "dsh-history-timeout",
        phrase: "DeepSeek Harness 历史读取超时",
        action: "retry",
        actionLabel: "重试",
      },
    ]);

    const raw = presentHistoryPageWarnings(["RAW_INTERNAL_ERROR /tmp/foo"], true, "zh-CN");
    expect(raw.items).toEqual([
      { code: "RAW_INTERNAL_ERROR /tmp/foo", phrase: "操作未完成", action: "none" },
    ]);
  });

  it("treats antigravity-acp-disabled as coverage rather than a catalog failure", () => {
    expect(presentCatalogSourceReason("antigravity-acp-disabled", "zh-CN")).toBeUndefined();
    expect(presentCatalogSourceReason("devin-source-changed", "zh-CN")).toEqual({
      phrase: "Devin 会话来源已变更",
      action: "refresh",
      actionLabel: "刷新",
    });
    expect(catalogIncompletePhrase("zh-CN")).toBe("会话目录未完整读取");
  });

  it.each([
    ["zh-CN", "目录未更新", "重试"],
    ["zh-Hant", "目錄未更新", "重試"],
    ["en-US", "Catalog not updated", "Retry"],
    ["ja-JP", "一覧未更新", "再試行"],
  ] as const)(
    "uses a short retained-directory status and retry label in %s",
    (locale, phrase, actionLabel) => {
      expect(presentCatalogNotUpdated(locale)).toEqual({ phrase, action: "retry", actionLabel });
      expect(catalogIncompletePhrase(locale)).not.toBe(phrase);
    },
  );

  it("maps catalog read errors including rate_limited and response_too_large", () => {
    expect(presentCatalogReadError(new ApiError(504, "outcome_unknown"), "zh-CN")).toEqual({
      phrase: "会话目录读取超时",
      action: "retry",
      actionLabel: "重试",
    });
    expect(presentCatalogReadError(new ApiError(429, "rate_limited"), "zh-CN")).toEqual({
      phrase: "会话目录正忙",
      action: "retry",
      actionLabel: "重试",
    });
    expect(presentCatalogReadError(new ApiError(409, "operation_busy"), "zh-CN")).toEqual({
      phrase: "暂时繁忙",
      action: "retry",
      actionLabel: "重试",
    });
    expect(presentCatalogReadError(new ApiError(409, "operation_busy"), "zh-Hant")).toEqual({
      phrase: "暫時忙碌",
      action: "retry",
      actionLabel: "重試",
    });
    expect(presentCatalogReadError(new ApiError(409, "operation_busy"), "ja-JP")).toEqual({
      phrase: "一時的に混雑しています",
      action: "retry",
      actionLabel: "再試行",
    });
    expect(presentCatalogReadError(new ApiError(409, "operation_busy"), "en-US")).toEqual({
      phrase: "Temporarily busy",
      action: "retry",
      actionLabel: "Retry",
    });
    expect(presentCatalogReadError(new ApiError(413, "response_too_large"), "zh-CN")).toEqual({
      phrase: "会话目录超出读取上限",
      action: "none",
    });
    expect(presentCatalogReadError(new Error("private internal error"), "zh-CN")).toEqual({
      phrase: "暂时读不到会话目录",
      action: "retry",
      actionLabel: "重试",
    });
    expect(catalogReadError(new ApiError(429, "rate_limited"), tr)).toBe(
      tr("sessions.catalogReadBusy"),
    );
    expect(catalogReadError(new ApiError(413, "response_too_large"), tr)).toBe(
      tr("sessions.catalogReadTooLarge"),
    );
  });

  it("maps search errors cleanly without exposing raw messages", () => {
    expect(presentHistorySearchError(new ApiError(409, "history-source-stale"), "zh-CN")).toEqual({
      phrase: "搜索结果已过期",
      action: "search-again",
      actionLabel: "重新搜索",
    });
    expect(
      presentHistorySearchError(new ApiError(403, "history-search-disabled"), "zh-CN"),
    ).toEqual({
      phrase: "历史搜索已停用",
      action: "open-settings",
      actionLabel: "打开设置",
    });
    expect(
      presentHistorySearchError(new ApiError(400, "history-reference-range-invalid"), "zh-CN"),
    ).toEqual({
      phrase: "引用范围无效或过大",
      action: "none",
    });
    expect(presentHistorySearchError(new Error("raw stack trace /Users/secret"), "zh-CN")).toEqual({
      phrase: "操作未完成",
      action: "none",
    });
  });
});

describe("SessionDetail page warnings", () => {
  const labels = {
    loading: "加载中",
    warnings: "警告",
    earlier: "更早",
    user: "用户",
    assistant: "助手",
    tool: "工具",
    details: "详情",
    empty: "无记录",
    truncated: "已截断",
    attachment: "附件",
    compacted: "已压缩",
    compactedAuto: "自动压缩",
    compactedManual: "手动压缩",
    loadingEarlier: "加载中",
    process: "过程",
    tools: "工具",
    failed: "失败",
    attachments: "附件",
    unknownTool: "未知工具",
  };

  it("renders DSH cached history phrase + retry button without raw warning strings", () => {
    const onRetryHistory = vi.fn();
    const page: ConversationEventPage = {
      events: [
        {
          id: "e1",
          kind: "agent-message",
          content: "Cached reply",
          attachment_count: 0,
          truncated: false,
        },
      ],
      warnings: ["dsh-history-unavailable"],
    };
    rtlRender(
      <SessionDetail
        layout="desktop"
        sessionId="s1"
        locale="zh-CN"
        labels={labels}
        jumpLabel="回到底部"
        viewportRef={createRef<HTMLElement>()}
        history={{ page, onRetryHistory }}
        composer={<div />}
      />,
    );
    expect(screen.getByText("正在显示上次读到的历史")).toBeVisible();
    expect(screen.queryByText(/dsh-history-unavailable/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetryHistory).toHaveBeenCalledOnce();
  });

  it("renders DSH offline failure phrase without empty-thread notice when uncached", () => {
    const page: ConversationEventPage = {
      events: [],
      warnings: ["dsh-history-unavailable"],
    };
    rtlRender(
      <SessionDetail
        layout="desktop"
        sessionId="s1"
        locale="zh-CN"
        labels={labels}
        jumpLabel="回到底部"
        viewportRef={createRef<HTMLElement>()}
        history={{
          page,
          onRetryHistory: vi.fn(),
          readObservation: {
            status: "ready",
            events: true,
            readState: {
              status: "unread",
              freshness: "current",
              version: "v1",
              firstUnread: { type: "threadStart" },
            },
          } as never,
        }}
        composer={<div />}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("DeepSeek Harness 历史暂不可用");
    expect(document.querySelector("[data-read-result='threadStart']")).toBeNull();
  });

  it("maps unknown page warnings to 操作未完成 without leaking raw text", () => {
    const page: ConversationEventPage = {
      events: [],
      warnings: ["SECRET_RAW_WARNING_CODE"],
    };
    rtlRender(
      <SessionDetail
        layout="desktop"
        sessionId="s1"
        locale="zh-CN"
        labels={labels}
        jumpLabel="回到底部"
        viewportRef={createRef<HTMLElement>()}
        history={{ page }}
        composer={<div />}
      />,
    );
    expect(screen.getByText("操作未完成")).toBeVisible();
    expect(screen.queryByText(/SECRET_RAW_WARNING_CODE/)).toBeNull();
  });

  it.each(["desktop", "web"] as const)(
    "shows removed Claude history as a status without retry in %s",
    (layout) => {
      rtlRender(
        <SessionDetail
          layout={layout}
          sessionId="s1"
          locale="zh-CN"
          labels={labels}
          jumpLabel="回到底部"
          viewportRef={createRef<HTMLElement>()}
          history={{
            page: { events: [], warnings: ["CLAUDE_TRANSCRIPT_MISSING"] },
            onRetryHistory: vi.fn(),
          }}
          composer={<div />}
        />,
      );
      expect(screen.getByRole("status")).toHaveTextContent("原生历史已移除");
      expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
      expect(screen.queryByText(labels.empty)).not.toBeInTheDocument();
    },
  );

  it("clears the missing-history status when a fresh page sees the restored transcript", () => {
    expect(
      mergeLatestHistoryWarnings(["CLAUDE_TRANSCRIPT_MISSING", "TRANSCRIPT_DAMAGED_LINES"], []),
    ).toEqual(["TRANSCRIPT_DAMAGED_LINES"]);
  });
});

describe("HistorySearchPanel reason-code phrases and buttons", () => {
  const coverage = {
    total: 1,
    ready: 1,
    building: 0,
    partial: 0,
    stale: 0,
    unavailable: 0,
    limitations: [],
  };
  const status: HistorySearchStatus = {
    enabled: true,
    generation: "g1",
    bytes: 0,
    limitBytes: 1000,
    budgetExceeded: false,
    coverage,
    sources: [],
  };
  const grant: Access = {
    protocolVersion: 2,
    status: "approved",
    csrfToken: "csrf",
    bootId: "boot",
    experimentalEnabled: true,
    historySearch: true,
    historySearchScope: "scope",
    device: { id: "d1", name: "Test", send: true, approve: true },
  };
  const catalog: ConversationCatalog = { indexEnabled: true, workspaces: [], sessions: [] };

  it("shows 重新搜索 for history-source-stale and retries the search", async () => {
    const client = new WebClient(vi.fn());
    vi.spyOn(client, "access").mockResolvedValue(grant);
    vi.spyOn(client, "catalog").mockResolvedValue(catalog);
    vi.spyOn(client, "historyStatus").mockResolvedValue(status);
    const searchSpy = vi
      .spyOn(client, "historySearch")
      .mockRejectedValueOnce(new ApiError(409, "history-source-stale"))
      .mockResolvedValueOnce({ hits: [], status, nextCursor: null, limited: false });

    renderWithDesktopPlatform(
      <HistorySearchPanel
        client={client}
        locale="zh-CN"
        scope={historyAccessScope(grant)}
        initialQuery="hello"
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("搜索结果已过期");
    expect(alert).not.toHaveTextContent("history-source-stale");
    const retryBtn = screen.getByRole("button", { name: "重新搜索" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(2));
  });

  it("hides action button for history-search-input-invalid and unknown errors", async () => {
    const client = new WebClient(vi.fn());
    vi.spyOn(client, "access").mockResolvedValue(grant);
    vi.spyOn(client, "catalog").mockResolvedValue(catalog);
    vi.spyOn(client, "historyStatus").mockResolvedValue(status);
    vi.spyOn(client, "historySearch").mockRejectedValueOnce(
      new ApiError(400, "history-search-input-invalid"),
    );

    renderWithDesktopPlatform(
      <HistorySearchPanel
        client={client}
        locale="zh-CN"
        scope={historyAccessScope(grant)}
        initialQuery="bad"
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("搜索条件无效");
    expect(screen.queryByRole("button", { name: "重新搜索" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });
});

describe("HistoryFeedback and SessionSourceNotices registered reason codes", () => {
  it("hides retry button on after-user-action Devin errors and shows phrase", () => {
    const onRetry = vi.fn();
    rtlRender(<HistoryError error={new ApiError(500, "devin-source-corrupt")} onRetry={onRetry} />);
    expect(screen.getByText("Devin 会话库已损坏")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
  });

  it("maps registered DSH warnings in HistoryWarning without exposing raw code", () => {
    rtlRender(<HistoryWarning warning="dsh-history-unavailable" />);
    expect(screen.getByText("DeepSeek Harness 历史暂不可用")).toBeVisible();
    expect(screen.queryByText(/dsh-history-unavailable/)).toBeNull();
  });

  it("hides retry button on SessionSourceNotices when actionKind is none", () => {
    rtlRender(
      <SessionSourceNotices
        statuses={[]}
        sessions={[]}
        refreshing={false}
        onRetry={vi.fn()}
        directorySummary="Devin 会话库已损坏"
        directoryDetails={[
          { key: "issue:devin:corrupt", label: "Devin", content: <p>Devin 会话库已损坏</p> },
        ]}
        actionKind="none"
      />,
    );
    expect(screen.getByText("Devin 会话库已损坏")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
  });
});
