// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent, WorkerReportPart } from "@agentkib/web-client";
import { displaySessionTitle } from "@agentkib/session-catalog";
import { AgentMark } from "@agentkib/agent-identity";
import {
  SessionTranscript,
  WorkerDisplayNameProvider,
  workerReportBadgeAndTone,
  workerReportSummaryText,
} from "@agentkib/session-ui";
import workerReportsFixture from "../../../../../../../../packages/runtime-protocol/test/fixtures/worker-reports.json";

const fixture = workerReportsFixture as unknown as {
  events: ConversationEvent[];
};

const baseProps = {
  labels: {
    process: "执行过程",
    tools: "次工具调用",
    failed: "失败",
    attachments: "附件",
    truncated: "已截断",
    unknownTool: "工具",
  },
  locale: "zh-CN",
  earlierLabel: "加载更早记录",
};

afterEach(cleanup);

describe("Worker report cards in SessionTranscript", () => {
  it("renders every recorded worker report kind from the protocol fixture without model-side prompt leaks or forbidden terms", () => {
    const onOpenSession = vi.fn();
    for (const event of fixture.events) {
      if (!event.worker_reports?.parts.length) continue;
      const { container, unmount } = render(
        <SessionTranscript
          {...baseProps}
          events={[event]}
          agentMark={(agent) => <AgentMark agent={agent} size={16} />}
          onOpenSession={onOpenSession}
        />,
      );
      expect(container.querySelector('[data-message-role="report"]')).not.toBeNull();
      expect(container.querySelector('[data-user-message-bubble="true"]')).toBeNull();
      const text = container.textContent ?? "";
      expect(text, event.id).not.toContain("[AgentKib report]");
      expect(text, event.id).not.toContain("Below is the worker's last reply");
      expect(text, event.id).not.toContain("Use worker_read");
      expect(text, event.id).not.toContain("[AgentKib report ID:");
      expect(text, event.id).not.toContain("宿主机");
      expect(text, event.id).not.toContain("限额");
      expect(text, event.id).not.toContain("续跑");
      unmount();
    }
  });

  it("keeps unverified messages starting with [AgentKib report] as ordinary user bubbles", () => {
    const plain = fixture.events.find((event) => event.id === "message-without-delivery")!;
    const { container } = render(<SessionTranscript {...baseProps} events={[plain]} />);
    expect(container.querySelector('[data-message-role="user"]')).not.toBeNull();
    expect(container.querySelector('[data-message-role="report"]')).toBeNull();
    expect(container.querySelector('[data-user-message-bubble="true"]')).toHaveTextContent(
      plain.content!,
    );
  });

  it("renders events containing an unknown worker report part kind as ordinary user messages without throwing", () => {
    const known = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const unknownPart = {
      ...known.worker_reports!.parts[0],
      kind: "future-worker-report-kind",
    } as unknown as WorkerReportPart;

    expect(workerReportBadgeAndTone(unknownPart, "zh-CN")).toEqual({
      badge: "已结束",
      tone: "neutral",
      actionKind: "open",
    });
    expect(workerReportSummaryText(unknownPart, "zh-CN")).toBeUndefined();

    const unknownOnlyEvent: ConversationEvent = {
      ...known,
      id: "unknown-report-only",
      content: "[AgentKib report] future kind summary text",
      worker_reports: {
        reportId: "future-only",
        parts: [unknownPart],
      },
    };
    const mixedEvent: ConversationEvent = {
      ...known,
      id: "unknown-report-mixed",
      content: "[AgentKib report] mixed known and future kinds",
      worker_reports: {
        reportId: "future-mixed",
        parts: [known.worker_reports!.parts[0], unknownPart],
      },
    };

    for (const event of [unknownOnlyEvent, mixedEvent]) {
      const { container, unmount } = render(<SessionTranscript {...baseProps} events={[event]} />);
      expect(container.querySelector('[data-message-role="user"]')).not.toBeNull();
      expect(container.querySelector('[data-message-role="report"]')).toBeNull();
      expect(container.querySelector('[data-user-message-bubble="true"]')).toHaveTextContent(
        event.content!,
      );
      unmount();
    }
  });

  it("uses agentMark for real Agent icons and defaults to initial letter only when omitted", () => {
    const event = fixture.events.find((item) => item.id === "turn-ended-completed")!;
    const withMark = render(
      <SessionTranscript
        {...baseProps}
        events={[event]}
        agentMark={(agent) => <AgentMark agent={agent} size={16} />}
      />,
    );
    expect(withMark.container.querySelector(".ak-agent-mark")).not.toBeNull();
    withMark.unmount();

    const withoutMark = render(<SessionTranscript {...baseProps} events={[event]} />);
    expect(withoutMark.container.querySelector(".ak-agent-mark")).toBeNull();
    expect(withoutMark.container.querySelector('[title="codex"]')).toHaveTextContent("C");
  });

  it("renders short replies directly and collapses replies exceeding 6 lines or 320 chars", () => {
    const shortEvent = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const longReply = Array.from({ length: 8 }, (_, index) => `Line ${index + 1} result`).join(
      "\n",
    );
    const longEvent: ConversationEvent = {
      ...shortEvent,
      id: "turn-ended-long",
      worker_reports: {
        reportId: "long-report-id",
        parts: [{ ...shortEvent.worker_reports!.parts[0], reply: longReply }],
      },
    };

    const shortView = render(<SessionTranscript {...baseProps} events={[shortEvent]} />);
    expect(
      shortView.container.querySelector('[data-worker-report-reply="expanded"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("button", { name: "展开全部" })).not.toBeInTheDocument();
    shortView.unmount();

    const longView = render(<SessionTranscript {...baseProps} events={[longEvent]} />);
    expect(
      longView.container.querySelector('[data-worker-report-reply="collapsed"]'),
    ).not.toBeNull();
    const expandButton = screen.getByRole("button", { name: "展开全部" });
    fireEvent.click(expandButton);
    expect(
      longView.container.querySelector('[data-worker-report-reply="expanded"]'),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(
      longView.container.querySelector('[data-worker-report-reply="collapsed"]'),
    ).not.toBeNull();
  });

  it("groups batched reports with requiresUser pinned on top, unified short copy, and opens the worker session", () => {
    const batched = fixture.events.find((event) => event.id === "batch-mixed")!;
    const onOpenSession = vi.fn();
    render(
      <SessionTranscript
        {...baseProps}
        events={[batched]}
        agentMark={(agent) => <AgentMark agent={agent} size={16} />}
        onOpenSession={onOpenSession}
      />,
    );

    const group = screen.getByRole("region", { name: "收到 3 条 Worker 汇报" });
    expect(within(group).getByText("1 需你处理")).toBeVisible();
    expect(within(group).getByText("1 失败")).toBeVisible();
    expect(within(group).getByText("1 已完成")).toBeVisible();
    expect(
      within(group).getByText("部分较长的汇报已省略细节，完整记录在对应的 Worker 会话里。"),
    ).toBeVisible();

    const items = group.querySelectorAll<HTMLElement>("[data-worker-report-item]");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveAttribute("data-worker-report-item", "waiting-approval");
    expect(within(items[0]).getByText("等你审批")).toBeVisible();
    expect(within(items[0]).getByText("git status --short")).toBeVisible();
    expect(within(items[1]).getByText("已完成")).toBeVisible();
    expect(within(items[1]).getByText("The worktree checks passed.")).toBeVisible();
    expect(within(items[1]).queryByText(/Unit tests passed/)).not.toBeInTheDocument();
    expect(within(items[2]).getByText("失败")).toBeVisible();

    fireEvent.click(within(items[0]).getByRole("button", { name: "去处理" }));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("worker-session-b");

    fireEvent.click(within(group).getByRole("button", { name: "全部展开" }));
    expect(within(items[1]).getByText(/Unit tests passed/)).toBeVisible();
    expect(within(group).getByRole("button", { name: "全部收起" })).toBeVisible();
  });

  it("merges consecutive back-to-back worker report events into a single group", () => {
    const first = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const second = fixture.events.find((event) => event.id === "waiting-question-person")!;
    render(<SessionTranscript {...baseProps} events={[first, second]} />);

    const group = screen.getByRole("region", { name: "收到 2 条 Worker 汇报" });
    const items = group.querySelectorAll<HTMLElement>("[data-worker-report-item]");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute("data-worker-report-item", "waiting-question");
    expect(within(items[0]).getByText("等你回答")).toBeVisible();
    expect(items[1]).toHaveAttribute("data-worker-report-item", "turn-ended");
    expect(within(items[1]).getByText("Validation")).toBeVisible();
    expect(items[0].querySelector("[data-worker-role-label]")).toBeNull();
  });

  it("displays the recorded workerRoleLabel badge on single report cards and omits it when absent", () => {
    const withRole = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const withoutRole = fixture.events.find((event) => event.id === "turn-ended-ended")!;

    const firstRender = render(<SessionTranscript {...baseProps} events={[withRole]} />);
    const roleBadge = firstRender.container.querySelector("[data-worker-role-label]");
    expect(roleBadge).toHaveTextContent("Validation");
    firstRender.unmount();

    const secondRender = render(<SessionTranscript {...baseProps} events={[withoutRole]} />);
    expect(secondRender.container.querySelector("[data-worker-role-label]")).toBeNull();
  });

  it("shows only the first question preview by default when multiple questions are waiting and expands the rest on click", () => {
    const base = fixture.events.find((event) => event.id === "waiting-question-person")!;
    const multiQuestionEvent: ConversationEvent = {
      ...base,
      id: "waiting-question-multi",
      worker_reports: {
        reportId: "multi-q",
        parts: [
          {
            ...base.worker_reports!.parts[0],
            waitingItems: [
              { kind: "question", summary: "Question 1: shape" },
              { kind: "question", summary: "Question 2: fruit" },
              { kind: "question", summary: "Question 3: pet" },
              { kind: "question", summary: "Question 4: layout" },
            ],
          },
        ],
      },
    };
    render(<SessionTranscript {...baseProps} events={[multiQuestionEvent]} />);
    expect(screen.getByText("Question 1: shape")).toBeVisible();
    expect(screen.queryByText("Question 2: fruit")).not.toBeInTheDocument();
    expect(screen.queryByText("Question 4: layout")).not.toBeInTheDocument();

    const expand = screen.getByRole("button", { name: "展开其余 3 题" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expand);
    expect(screen.getByText("Question 2: fruit")).toBeVisible();
    expect(screen.getByText("Question 4: layout")).toBeVisible();

    const collapse = screen.getByRole("button", { name: "收起其余 3 题" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapse);
    expect(screen.queryByText("Question 2: fruit")).not.toBeInTheDocument();
  });

  it("resolves conversation titles from the authorized catalog across single, batched, renamed, removed, empty, and missing workers", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const compactEvent: ConversationEvent = {
      ...completed,
      id: "compact-ended",
      worker_reports: {
        reportId: "compact-1",
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "sess-auth-8f2a",
            workerName: "worker-1",
            workerRoleLabel: "后端",
            reply: undefined,
          },
        ],
      },
    };
    const { rerender } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        displayTitle={displaySessionTitle}
        sessions={[
          {
            id: "sess-auth-8f2a",
            title: "登录鉴权改造",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
        ]}
      >
        <SessionTranscript {...baseProps} events={[compactEvent]} />
      </WorkerDisplayNameProvider>,
    );
    const compactRegion = screen.getByRole("region", { name: "Worker 汇报：登录鉴权改造" });
    expect(within(compactRegion).getByText("登录鉴权改造")).toBeVisible();
    expect(within(compactRegion).getByText("后端")).toBeVisible();
    expect(within(compactRegion).queryByText("worker-1")).not.toBeInTheDocument();
    expect(compactRegion.querySelector("[data-worker-disambiguator]")).toBeNull();

    // Renamed and removed from Lead orchestration, still in catalog: updates live to the new title.
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        displayTitle={displaySessionTitle}
        sessions={[{ id: "sess-auth-8f2a", title: "OAuth 令牌刷新" }]}
      >
        <SessionTranscript {...baseProps} events={[compactEvent]} />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：OAuth 令牌刷新" })).toBeInTheDocument();
    expect(screen.queryByText("worker-1")).not.toBeInTheDocument();

    // Empty or internal-wrapper title follows displaySessionTitle ("未命名会话"), not worker-N.
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        displayTitle={displaySessionTitle}
        sessions={[
          { id: "sess-auth-8f2a", title: "<environment_context>hidden</environment_context>" },
        ]}
      >
        <SessionTranscript {...baseProps} events={[compactEvent]} />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：未命名会话" })).toBeInTheDocument();
    expect(screen.queryByText("worker-1")).not.toBeInTheDocument();

    // Missing from catalog (deleted, unloaded, or unauthorized): quietly returns worker-N with no "已删除".
    rerender(
      <WorkerDisplayNameProvider leadId="lead-1" untitled="未命名会话" sessions={[]}>
        <SessionTranscript {...baseProps} events={[compactEvent]} />
      </WorkerDisplayNameProvider>,
    );
    const missingRegion = screen.getByRole("region", { name: "Worker 汇报：worker-1" });
    expect(within(missingRegion).getByText("worker-1")).toBeVisible();
    expect(missingRegion.textContent).not.toContain("已删除");
    expect(missingRegion.textContent).not.toContain("deleted");
  });

  it("omits the role badge when conversation title matches workerRoleLabel ignoring whitespace and case", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const matchedCase: ConversationEvent = {
      ...completed,
      id: "dedup-role",
      worker_reports: {
        reportId: "dedup-1",
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "sess-arch-1111",
            workerName: "worker-2",
            workerRoleLabel: "  Validation ",
          },
        ],
      },
    };
    const { container } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[{ id: "sess-arch-1111", title: "validation" }]}
      >
        <SessionTranscript {...baseProps} events={[matchedCase]} />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：validation" })).toBeInTheDocument();
    expect(container.querySelector("[data-worker-role-label]")).toBeNull();
  });

  it("disambiguates with muted last-4 sessionId only when display name AND role match in the same team or batch, and truncates long names", () => {
    const batched = fixture.events.find((event) => event.id === "batch-mixed")!;
    const [p0, p1, p2] = batched.worker_reports!.parts;
    const sameNameDifferentRole: ConversationEvent = {
      ...batched,
      id: "batch-diff-role",
      worker_reports: {
        reportId: "batch-diff-role",
        parts: [
          {
            ...p1,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: "主审",
          },
          {
            ...p2,
            workerSessionId: "session-bbbb1c3d",
            workerName: "worker-2",
            workerRoleLabel: "复审",
          },
        ],
      },
    };
    const { container, rerender } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "session-aaaa8f2a",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "session-bbbb1c3d",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
        ]}
      >
        <SessionTranscript {...baseProps} events={[sameNameDifferentRole]} />
      </WorkerDisplayNameProvider>,
    );
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);
    expect(screen.getByText("主审")).toBeVisible();
    expect(screen.getByText("复审")).toBeVisible();

    // Same display name (untitled) and both without role -> append muted last 4 chars of sessionId.
    const sameUntitledNoRole: ConversationEvent = {
      ...batched,
      id: "batch-untitled-collision",
      worker_reports: {
        reportId: "batch-untitled-collision",
        parts: [
          {
            ...p0,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
          {
            ...p1,
            workerSessionId: "session-bbbb1c3d",
            workerName: "worker-2",
            workerRoleLabel: undefined,
          },
          {
            ...p2,
            workerSessionId: "session-cccc9999",
            workerName: "worker-3",
            workerRoleLabel: "长名字职责",
          },
        ],
      },
    };
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          { id: "session-aaaa8f2a", title: "" },
          { id: "session-bbbb1c3d", title: "" },
          {
            id: "session-cccc9999",
            title: "非常长的对话标题用于在合批折叠行里验证单行截断而不会把右侧标签挤掉",
          },
        ]}
      >
        <SessionTranscript {...baseProps} events={[sameUntitledNoRole]} />
      </WorkerDisplayNameProvider>,
    );
    const suffixes = [...container.querySelectorAll("[data-worker-disambiguator]")].map(
      (node) => node.textContent,
    );
    // p1 has requiresUser=true and is pinned ahead of p0 by sortWorkerReportEntries.
    expect(suffixes).toEqual(["· 1c3d", "· 8f2a"]);

    const longNameEl = screen.getByText(
      "非常长的对话标题用于在合批折叠行里验证单行截断而不会把右侧标签挤掉",
    );
    expect(longNameEl.className).toContain("truncate");
    expect(longNameEl.className).toContain("min-w-0");
    expect(longNameEl.className).not.toContain("shrink-0");
    expect(longNameEl.parentElement?.className).not.toContain("shrink-0");
    expect(screen.getByText("长名字职责").className).toContain("shrink-0");

    // Same display name AND same role label (ignoring outer whitespace & case) -> append muted last-4.
    const sameNameSameRole: ConversationEvent = {
      ...batched,
      id: "batch-same-role",
      worker_reports: {
        reportId: "batch-same-role",
        parts: [
          {
            ...p0,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: "Frontend",
          },
          {
            ...p2,
            workerSessionId: "session-bbbb1c3d",
            workerName: "worker-2",
            workerRoleLabel: " frontend ",
          },
        ],
      },
    };
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          { id: "session-aaaa8f2a", title: "代码审查" },
          { id: "session-bbbb1c3d", title: "代码审查" },
        ]}
      >
        <SessionTranscript {...baseProps} events={[sameNameSameRole]} />
      </WorkerDisplayNameProvider>,
    );
    expect(
      [...container.querySelectorAll("[data-worker-disambiguator]")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["· 8f2a", "· 1c3d"]);

    // Same sessionId appearing twice in one batch must NOT self-collide.
    const sameSessionTwice: ConversationEvent = {
      ...batched,
      id: "batch-same-session",
      worker_reports: {
        reportId: "batch-same-session",
        parts: [
          {
            ...p1,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
          {
            ...p2,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
        ],
      },
    };
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[{ id: "session-aaaa8f2a", title: "" }]}
      >
        <SessionTranscript {...baseProps} events={[sameSessionTwice]} />
      </WorkerDisplayNameProvider>,
    );
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);

    // Single card does NOT disambiguate when the other teammate in the catalog has unknown role (no panel data and no report on page).
    const singleUntitled: ConversationEvent = {
      ...batched,
      id: "single-team-collision",
      worker_reports: {
        reportId: "single-team-collision",
        parts: [
          {
            ...p1,
            workerSessionId: "session-aaaa8f2a",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
        ],
      },
    };
    const teammateSingle: ConversationEvent = {
      ...batched,
      id: "single-team-peer",
      worker_reports: {
        reportId: "single-team-peer",
        parts: [
          {
            ...p2,
            workerSessionId: "session-bbbb1c3d",
            workerName: "worker-2",
            workerRoleLabel: undefined,
          },
        ],
      },
    };
    const separatorUser: ConversationEvent = {
      id: "user-between-reports",
      kind: "user-message",
      content: "继续推进",
      attachment_count: 0,
      truncated: false,
    };
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "session-aaaa8f2a",
            title: "",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "session-bbbb1c3d",
            title: "",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
        ]}
      >
        <SessionTranscript {...baseProps} events={[singleUntitled]} />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：未命名会话" })).toBeInTheDocument();
    expect(container.querySelector("[data-worker-disambiguator]")).toBeNull();

    // Once the teammate also reports with no role on the page, both current team members disambiguate.
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "session-aaaa8f2a",
            title: "",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "session-bbbb1c3d",
            title: "",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[singleUntitled, separatorUser, teammateSingle]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(
      screen.getByRole("region", { name: "Worker 汇报：未命名会话 · 8f2a" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Worker 汇报：未命名会话 · 1c3d" }),
    ).toBeInTheDocument();
    expect(
      [...container.querySelectorAll("[data-worker-disambiguator]")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["· 8f2a", "· 1c3d"]);
  });

  it("invalidates aliases colliding with canonical IDs or claimed by multiple rows, reads singular indexedSessionId, and canonicalizes leadId and suffix", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const reportEvent = (
      id: string,
      workerSessionId: string,
      workerName: string,
      workerRoleLabel?: string,
    ): ConversationEvent => ({
      ...completed,
      id,
      worker_reports: {
        reportId: id,
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId,
            workerName,
            workerRoleLabel,
          },
        ],
      },
    });
    const divider: ConversationEvent = {
      id: "divider-msg",
      kind: "user-message",
      content: "下一批",
      attachment_count: 0,
      truncated: false,
    };

    // 1. Alias colliding with another row's canonical ID never hijacks that canonical ID;
    //    alias claimed by two distinct rows is invalidated for both.
    const { container, rerender } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "canon-a-1111",
            title: "真正的 A",
            indexedSessionId: "shared-alias",
          },
          {
            id: "canon-b-2222",
            title: "冒领者 B",
            indexedSessionIds: ["canon-a-1111", "shared-alias"],
          },
          {
            id: "canon-c-4444",
            title: "冒领者 C",
            indexedSessionIds: ["shared-alias"],
          },
          {
            id: "claude-canon-3333",
            title: "Claude 单数字段",
            indexedSessionId: "claude-old-alias",
          },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[
            reportEvent("r-canon", "canon-a-1111", "worker-1"),
            divider,
            reportEvent("r-shared", "shared-alias", "worker-2"),
            { ...divider, id: "divider-2" },
            reportEvent("r-claude", "claude-old-alias", "worker-3"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：真正的 A" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Worker 汇报：worker-2" })).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Worker 汇报：Claude 单数字段" }),
    ).toBeInTheDocument();
    expect(container.querySelector("[data-worker-disambiguator]")).toBeNull();

    // 2. Canonical leadId comparison + canonical row ID last-4 suffix across old-ID and new-ID cards.
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-canon"
        untitled="未命名会话"
        sessions={[
          {
            id: "lead-canon",
            title: "主控",
            indexedSessionId: "lead-old-alias",
            orchestration: { role: "lead", workers: 2, paused: false },
          },
          {
            id: "worker-canon-9e0f",
            title: "代码审查",
            indexedSessionId: "worker-old-1234",
            indexedSessionIds: ["worker-old-1234"],
            orchestration: { role: "worker", leadId: "lead-old-alias", name: "worker-1" },
          },
          {
            id: "worker-peer-7777",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-canon", name: "worker-2" },
          },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[
            reportEvent("r-old-id", "worker-old-1234", "worker-1", "主审"),
            divider,
            reportEvent("r-new-id", "worker-canon-9e0f", "worker-1", "主审"),
            { ...divider, id: "divider-peer" },
            reportEvent("r-peer", "worker-peer-7777", "worker-2", "主审"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );
    // Both old-ID and new-ID cards of the same Worker must use canonical suffix 9e0f (never 1234).
    const regions = screen.getAllByRole("region", { name: "Worker 汇报：代码审查 · 9e0f" });
    expect(regions).toHaveLength(2);
    expect(screen.queryByRole("region", { name: /1234/ })).not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Worker 汇报：代码审查 · 7777" }),
    ).toBeInTheDocument();
  });

  it("scopes disambiguation to current team or same batch and never disambiguates unauthorized worker-N defaults", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const makeSingle = (
      id: string,
      workerSessionId: string,
      workerName: string,
      workerRoleLabel?: string,
    ): ConversationEvent => ({
      ...completed,
      id,
      worker_reports: {
        reportId: id,
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId,
            workerName,
            workerRoleLabel,
          },
        ],
      },
    });
    const divider: ConversationEvent = {
      id: "user-divider",
      kind: "user-message",
      content: "继续",
      attachment_count: 0,
      truncated: false,
    };

    // (a) Unauthorized entries across different batches: worker-1 slot reused twice, neither in catalog -> no suffix!
    const { container, rerender } = render(
      <WorkerDisplayNameProvider leadId="lead-1" untitled="未命名会话" sessions={[]}>
        <SessionTranscript
          {...baseProps}
          events={[
            makeSingle("unauth-1", "missing-sess-12aa", "worker-1"),
            divider,
            makeSingle("unauth-2", "missing-sess-41bb", "worker-1"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getAllByRole("region", { name: "Worker 汇报：worker-1" })).toHaveLength(2);
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);
    expect(container.textContent).not.toContain("12aa");
    expect(container.textContent).not.toContain("41bb");

    // (b) Different-batch old reporters (both removed from team, still in catalog with same title) -> no suffix!
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          { id: "removed-12aa", title: "对接支付" },
          { id: "removed-41bb", title: "对接支付" },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[
            makeSingle("old-batch-1", "removed-12aa", "worker-1"),
            divider,
            makeSingle("old-batch-2", "removed-41bb", "worker-1"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getAllByRole("region", { name: "Worker 汇报：对接支付" })).toHaveLength(2);
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);

    // (c) Same-batch card: two authorized same-name same-role entries disambiguate, while an unauthorized entry does not.
    const sameBatchMixed: ConversationEvent = {
      ...completed,
      id: "same-batch-mixed",
      worker_reports: {
        reportId: "same-batch-mixed",
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "batch-auth-8f2a",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "batch-auth-1c3d",
            workerName: "worker-2",
            workerRoleLabel: undefined,
          },
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "batch-unauth-99ee",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId: "batch-unauth-77ff",
            workerName: "worker-1",
            workerRoleLabel: undefined,
          },
        ],
      },
    };
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          { id: "batch-auth-8f2a", title: "worker-1" },
          { id: "batch-auth-1c3d", title: "worker-1" },
        ]}
      >
        <SessionTranscript {...baseProps} events={[sameBatchMixed]} />
      </WorkerDisplayNameProvider>,
    );
    expect(
      [...container.querySelectorAll("[data-worker-disambiguator]")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["· 8f2a", "· 1c3d"]);
    expect(container.textContent).not.toContain("99ee");
    expect(container.textContent).not.toContain("77ff");

    // (d) Panel data loaded with confirmed role: matching role disambiguates, different role does not.
    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "team-a-1111",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "team-b-2222",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
        ]}
        panelWorkers={[
          { sessionId: "team-a-1111", roleLabel: null },
          { sessionId: "team-b-2222", roleLabel: "主审" },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[makeSingle("panel-diff", "team-a-1111", "worker-1")]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(screen.getByRole("region", { name: "Worker 汇报：代码审查" })).toBeInTheDocument();
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);

    rerender(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "team-a-1111",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "team-b-2222",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
        ]}
        panelWorkers={[
          { sessionId: "team-a-1111", roleLabel: null },
          { sessionId: "team-b-2222", roleLabel: null },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[makeSingle("panel-same", "team-a-1111", "worker-1")]}
        />
      </WorkerDisplayNameProvider>,
    );
    expect(
      screen.getByRole("region", { name: "Worker 汇报：代码审查 · 1111" }),
    ).toBeInTheDocument();
  });

  it("does not disambiguate a visible non-team reporter against a current team member sharing title and role", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const makeSingle = (
      id: string,
      workerSessionId: string,
      workerName: string,
      workerRoleLabel?: string,
    ): ConversationEvent => ({
      ...completed,
      id,
      worker_reports: {
        reportId: id,
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId,
            workerName,
            workerRoleLabel,
          },
        ],
      },
    });
    const divider: ConversationEvent = {
      id: "user-divider-non-team",
      kind: "user-message",
      content: "继续",
      attachment_count: 0,
      truncated: false,
    };

    const { container } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "team-pay-1111",
            title: "对接支付",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "former-pay-2222",
            title: "对接支付",
          },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[
            makeSingle("single-member", "team-pay-1111", "worker-1", "后端"),
            divider,
            makeSingle("single-former", "former-pay-2222", "worker-2", "后端"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );

    expect(screen.getAllByRole("region", { name: "Worker 汇报：对接支付" })).toHaveLength(2);
    expect(container.querySelectorAll("[data-worker-disambiguator]")).toHaveLength(0);
    expect(container.textContent).not.toContain("1111");
    expect(container.textContent).not.toContain("2222");
  });

  it("applies containment deduplication for worker role labels across report cards", () => {
    const completed = fixture.events.find((event) => event.id === "turn-ended-completed")!;
    const makeSingle = (
      id: string,
      workerSessionId: string,
      workerName: string,
      workerRoleLabel: string,
    ): ConversationEvent => ({
      ...completed,
      id,
      worker_reports: {
        reportId: id,
        parts: [
          {
            ...completed.worker_reports!.parts[0],
            workerSessionId,
            workerName,
            workerRoleLabel,
          },
        ],
      },
    });
    const makeDivider = (id: string): ConversationEvent => ({
      id,
      kind: "user-message",
      content: "继续",
      attachment_count: 0,
      truncated: false,
    });
    const { container } = render(
      <WorkerDisplayNameProvider
        leadId="lead-1"
        untitled="未命名会话"
        sessions={[
          {
            id: "w-arch",
            title: "架构设计",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
          },
          {
            id: "w-rev",
            title: "代码审查",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
          },
          {
            id: "w-fe",
            title: "Frontend refactor",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-3" },
          },
          {
            id: "w-distinct",
            title: "修复登录鉴权超时问题",
            orchestration: { role: "worker", leadId: "lead-1", name: "worker-4" },
          },
        ]}
      >
        <SessionTranscript
          {...baseProps}
          events={[
            makeSingle("r-1", "w-arch", "worker-1", "架构"),
            makeDivider("div-1"),
            makeSingle("r-2", "w-rev", "worker-2", "审查"),
            makeDivider("div-2"),
            makeSingle("r-3", "w-fe", "worker-3", "frontend"),
            makeDivider("div-3"),
            makeSingle("r-4", "w-distinct", "worker-4", "前端"),
          ]}
        />
      </WorkerDisplayNameProvider>,
    );
    const regions = screen.getAllByRole("region");
    expect(regions).toHaveLength(4);
    expect(within(regions[0]).queryByText("架构")).toBeNull();
    expect(within(regions[1]).queryByText("审查")).toBeNull();
    expect(within(regions[2]).queryByText("frontend")).toBeNull();
    expect(within(regions[3]).getByText("前端")).toBeVisible();
    expect(container.querySelectorAll("[data-worker-role-label]")).toHaveLength(1);
  });
});
