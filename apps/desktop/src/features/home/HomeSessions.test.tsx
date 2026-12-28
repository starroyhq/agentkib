// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createTerminalGoneStore,
  homeSessionCopy,
  interactionCardCopy,
  readStateCopy,
  sessionContinuationCopy,
} from "@agentkib/session-ui";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import type { Approval, Live } from "@agentkib/web-client";
import { HomeSessions, type HomeSessionsState } from "./HomeSessions";
import { sessionCopy } from "@/features/sessions/conversation/session-copy";
import type { HomeReplies } from "./home-replies";

const workspace = {
  id: "workspace",
  name: "northstar-api",
  path: "/work/northstar-api",
  status: "healthy",
  sources: [],
  asset_count: 0,
  warning_count: 0,
} as WorkspaceSummary;

function session(
  id: string,
  title: string,
  extra: Partial<ConversationSessionSummary> = {},
): ConversationSessionSummary {
  return {
    id,
    workspace_id: workspace.id,
    agent: "codex",
    title,
    updated_at: "2026-11-09T00:00:00.000Z",
    archived: false,
    sidechain: false,
    availability: "readable",
    ...extra,
  };
}

function renderSessions(
  sessions: ConversationSessionSummary[],
  state: HomeSessionsState = "ready",
  extra: Partial<Parameters<typeof HomeSessions>[0]> = {},
) {
  const props = {
    onOpen: vi.fn(),
    onShowAll: vi.fn(),
    onEnableIndex: vi.fn().mockResolvedValue(undefined),
    onRetry: vi.fn().mockResolvedValue(undefined),
    onRetrySources: vi.fn().mockResolvedValue(undefined),
  };
  render(
    <AppDialogProvider>
      <HomeSessions
        state={state}
        sessions={sessions}
        workspaces={[workspace]}
        {...props}
        {...extra}
      />
    </AppDialogProvider>,
  );
  return props;
}

const home = homeSessionCopy("en-US");
const groupNamed = (name: string) => screen.getByRole("region", { name });

describe("HomeSessions", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);

  it("filters worker children only from the desktop home rows", () => {
    const lead = session("lead", "Lead session", {
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = session("worker", "Worker session", {
      orchestration: { role: "worker", leadId: lead.id, name: "api" },
    });

    renderSessions([lead, worker]);

    expect(screen.getByRole("button", { name: /Lead session/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Worker session/ })).toBeNull();
  });

  it("shows a pin-only menu beside a pinned recent row without opening the session", () => {
    const props = renderSessions([
      session("newer", "Newest unpinned", { updated_at: "2026-11-10T00:00:00Z" }),
      session("pinned", "Older pinned", { pinned: true, pinningAvailable: false }),
    ]);
    const recent = groupNamed(home.recentSessions);
    const first = within(recent).getAllByRole("listitem")[0]!;
    const browse = within(first).getByRole("button", { name: /Older pinned/ });
    const menu = within(first).getByRole("button", { name: sessionCopy["en-US"].rowMenu });
    expect(browse).not.toContainElement(menu);
    expect(within(browse).getByRole("img", { name: "Pinned" })).toBeInTheDocument();
    fireEvent.click(menu);
    expect(screen.getByRole("menuitem", { name: "Unpin session" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.queryByRole("menuitem", { name: "Rename" })).not.toBeInTheDocument();
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it("lists what needs the person, running turns and unread results in order", () => {
    const approval = session("approval", "Fix the login timeout", {
      continuation: { status: "awaiting-approval" },
    });
    const props = renderSessions([
      approval,
      session("question", "Write the API docs", {
        agent: "claude-code",
        continuation: { status: "waiting-input" },
      }),
      session("done", "Check the nightly retries", {
        readState: {
          source: "agentkib",
          status: "unread",
          freshness: "current",
          version: "1",
          firstUnread: { type: "result", resultId: "r", turnId: "t" },
          latestResult: {
            id: "r",
            turnId: "t",
            itemId: null,
            outcome: "failed",
            completedAt: null,
          },
        },
      }),
      session("dsh", "Refactor the canvas drag", {
        agent: "deepseek-harness",
        continuation: { status: "running", executionLocation: "external" },
      }),
    ]);
    const needs = groupNamed(home.needsYou);
    const running = groupNamed(home.inProgress);
    const pending = groupNamed(readStateCopy("en-US").pending);
    expect(screen.getAllByRole("region")).toEqual([needs, running, pending]);
    expect(within(needs).getByRole("heading")).toHaveTextContent(`${home.needsYou}2`);
    const approvalRow = within(needs).getByRole("button", { name: /Fix the login timeout/ });
    expect(approvalRow).toHaveTextContent("Codex · northstar-api ·");
    // Both rows read the one word "Needs you" (ruling 2); the card says which kind.
    expect(approvalRow).toHaveTextContent("Needs you");
    expect(within(needs).getByRole("button", { name: /Write the API docs/ })).toHaveTextContent(
      "Needs you",
    );
    expect(
      within(pending).getByRole("button", {
        name: /Check the nightly retries/,
      }),
    ).toHaveTextContent(readStateCopy("en-US").failed);
    expect(
      within(running).getByRole("button", {
        name: /Refactor the canvas drag/,
      }),
    ).toHaveTextContent(sessionContinuationCopy("en-US").runningIn("DeepSeek Harness"));
    expect(screen.queryByText(home.allClear)).toBeNull();
    expect(screen.queryByRole("region", { name: home.recentSessions })).toBeNull();

    fireEvent.click(approvalRow);
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(approval);
  });

  it("says how long a turn in another client has run", () => {
    const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    renderSessions([
      session("app", "Upgrade dependencies", { externalTurn: { status: "running", startedAt } }),
    ]);
    const row = screen.getByRole("button", { name: /Upgrade dependencies/ });
    expect(row).toHaveTextContent(
      `Codex · northstar-api · ${home.runningFor.replace("{duration}", "4 minutes")}`,
    );
    expect(row).toHaveTextContent(sessionContinuationCopy("en-US").runningIn("Codex"));
  });

  it("keeps recent sessions and opens the directory from a named icon", async () => {
    const recent = session("recent", "Tidy the routes", { agent: "claude-code" });
    const props = renderSessions([recent]);
    expect(screen.getByRole("heading", { name: home.allClear })).toBeVisible();
    expect(screen.getByText(home.allClearHint)).toBeVisible();
    expect(screen.queryByRole("region", { name: home.needsYou })).toBeNull();
    const list = screen.getByRole("region", { name: home.recentSessions });
    fireEvent.click(within(list).getByRole("button", { name: /Tidy the routes/ }));
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(recent);
    const allSessions = within(list).getByRole("button", { name: tr("home.viewAll") });
    expect(allSessions).toHaveTextContent(/^$/);
    const user = userEvent.setup();
    await user.hover(allSessions);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(tr("home.viewAll"));
    await user.tab();
    expect(allSessions).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(props.onShowAll).toHaveBeenCalledOnce();
  });

  it("names a worktree session after its repository, as the directory does", () => {
    const checkout = {
      repository_group_id: "repo",
      kind: "primary" as const,
      primary_path: "/work/atlas",
      name: null,
      branch: "main",
      status: "present" as const,
    };
    render(
      <HomeSessions
        state="ready"
        sessions={[
          session("gone", "Old experiment", {
            workspace_id: "work",
            agent: "claude-code",
            worktree: {
              repository_group_id: "repo",
              name: "gone",
              path: "/work/atlas-worktrees/gone",
              branch: null,
              status: "deleted",
            },
          }),
          session("notes", "Tidy notes", { workspace_id: "work", agent: "claude-code" }),
        ]}
        workspaces={[
          { ...workspace, id: "atlas", name: "atlas", path: "/work/atlas", checkout },
          { ...workspace, id: "work", name: "work", path: "/work" },
        ]}
        onOpen={vi.fn()}
        onShowAll={vi.fn()}
        onEnableIndex={vi.fn()}
        onRetry={vi.fn()}
        onRetrySources={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /Old experiment/ })).toHaveTextContent(
      "Claude Code · atlas ·",
    );
    expect(screen.getByRole("button", { name: /Tidy notes/ })).toHaveTextContent(
      "Claude Code · work ·",
    );
  });

  it("offers to turn the session index on without revealing cached sessions", () => {
    const props = renderSessions([session("cached", "Cached private session")], "disabled");
    expect(screen.getByText(tr("conversations.indexDisabled"))).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: tr("home.enableIndex") }));
    expect(props.onEnableIndex).toHaveBeenCalledOnce();
    expect(screen.queryByText("Cached private session")).toBeNull();
  });

  it("shows labeled placeholder rows after a slow first read", () => {
    vi.useFakeTimers();
    try {
      renderSessions([session("cached", "Cached private session")], "loading");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(300));
      expect(
        screen.getByRole("status", { name: tr("home.continuationsScanning") }),
      ).not.toHaveTextContent(tr("home.continuationsScanning"));
      expect(screen.queryByText("Cached private session")).toBeNull();
      expect(screen.queryByRole("heading")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains a failed read and retries it", () => {
    const props = renderSessions([], "error", { error: "Source unavailable" });
    expect(screen.getByText("Source unavailable")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it("keeps source recovery available even when there are no sessions", () => {
    const props = renderSessions([], "ready", { unavailableAgents: ["antigravity"] });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(tr("sessions.sourceUnavailable", { agent: "Antigravity" }));
    fireEvent.click(within(status).getByRole("button", { name: "Retry" }));
    expect(props.onRetrySources).toHaveBeenCalledOnce();
  });

  it("notes an installed Agent whose sessions could not be read, with a retry", () => {
    const props = renderSessions([session("recent", "Tidy the routes")], "ready", {
      unavailableAgents: ["antigravity"],
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      tr("sessions.sourceUnavailable", { agent: "Antigravity" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetrySources).toHaveBeenCalledOnce();
  });
});

describe("HomeSessions answering in place", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);

  const approval: Approval = {
    requestId: 7,
    turnId: "turn",
    method: "item/commandExecution/requestApproval",
    command: "pnpm test",
    cwd: workspace.path,
    availableDecisions: ["accept", "decline"],
    supported: true,
  };
  const waiting: Live = {
    sessionId: "approval",
    status: "waiting-approval",
    revision: 3,
    sendEnabled: false,
    approvals: [approval],
    questions: [],
  };
  function replies(extra: Partial<HomeReplies> = {}) {
    const live = vi.fn(async () => waiting);
    const value: HomeReplies = {
      client: { live } as unknown as HomeReplies["client"],
      access: {
        status: "approved",
        csrfToken: "csrf",
        bootId: "boot",
        experimentalEnabled: true,
        device: { id: "desktop", name: "Desktop", send: true, approve: true },
      },
      unconfirmed: new Set(),
      answered: new Set(),
      reply: vi.fn(async () => ({ status: "accepted" as const, requestId: "r" })),
      stop: vi.fn(async () => ({ status: "accepted" as const, requestId: "s" })),
      markAnswered: vi.fn(),
      terminalGone: createTerminalGoneStore(),
      ...extra,
    };
    return { value, live };
  }
  const approvalSession = session("approval", "Fix the login timeout", {
    continuation: { status: "awaiting-approval" },
  });

  it("opens the approval card in its row and answers it there", async () => {
    const { value, live } = replies();
    live.mockResolvedValueOnce(waiting).mockResolvedValueOnce({ ...waiting, approvals: [] });
    const props = renderSessions([approvalSession], "ready", { replies: value });
    const row = screen.getByRole("button", { name: /Fix the login timeout/ });
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(props.onOpen).not.toHaveBeenCalled();
    const card = await screen.findByRole("region", {
      name: interactionCardCopy("en-US").waitingApproval,
    });
    expect(card).toHaveTextContent("pnpm test");
    fireEvent.click(within(card).getByRole("button", { name: /Allow once/ }));
    await waitFor(() =>
      expect(value.reply).toHaveBeenCalledExactlyOnceWith(
        { ...approvalSession },
        { kind: "approve", approval, decision: "accept" },
      ),
    );
    await waitFor(() => expect(value.markAnswered).toHaveBeenCalledWith("approval"));
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("folds the row when the outcome is unknown and never sends again", async () => {
    const { value } = replies({
      reply: vi.fn(async () => ({ status: "unknown" as const, requestId: "r", durable: true })),
    });
    renderSessions([approvalSession], "ready", { replies: value });
    const row = screen.getByRole("button", { name: /Fix the login timeout/ });
    fireEvent.click(row);
    const card = await screen.findByRole("region", {
      name: interactionCardCopy("en-US").waitingApproval,
    });
    fireEvent.click(within(card).getByRole("button", { name: /Allow once/ }));
    await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "false"));
    expect(value.reply).toHaveBeenCalledOnce();
    expect(value.markAnswered).not.toHaveBeenCalled();
  });

  it("opens the original session from its unconfirmed outcome without filling an action slot", () => {
    const { value } = replies({ unconfirmed: new Set(["approval"]) });
    const props = renderSessions([approvalSession], "ready", { replies: value });
    expect(screen.queryByRole("region", { name: home.needsYou })).toBeNull();
    const row = within(groupNamed(home.verifyResult)).getByRole("button", {
      name: /Fix the login timeout/,
    });
    expect(row).not.toHaveAttribute("aria-expanded");
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(approvalSession);
  });

  it("links an unavailable approval to its session without offering a decision", () => {
    const { value, live } = replies();
    const blocked = session("blocked", "Publish branch", {
      agent: "antigravity",
      continuation: { status: "awaiting-approval", reason: "interaction-not-actionable" },
    });
    const props = renderSessions([blocked, approvalSession], "ready", { replies: value });
    const row = within(groupNamed("Approval unavailable")).getByRole("button", {
      name: /Publish branch/,
    });
    expect(row).not.toHaveAttribute("aria-expanded");
    expect(within(groupNamed(home.needsYou)).queryByText("Publish branch")).toBeNull();
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(blocked);
    expect(live).not.toHaveBeenCalled();
    expect(value.reply).not.toHaveBeenCalled();
  });

  it("keeps an answered request off the list and still opens the session from the card", async () => {
    const { value } = replies({ answered: new Set(["approval"]) });
    const other = session("question", "Write the API docs", {
      agent: "claude-code",
      continuation: { status: "waiting-input" },
    });
    const props = renderSessions([approvalSession, other], "ready", { replies: value });
    expect(screen.queryByRole("button", { name: /Fix the login timeout/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Write the API docs/ }));
    fireEvent.click(await screen.findByRole("button", { name: home.openSession }));
    expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(other);
  });

  it("says when the request no longer waits", async () => {
    const { value, live } = replies();
    live.mockResolvedValue({ ...waiting, approvals: [] });
    renderSessions([approvalSession], "ready", { replies: value });
    fireEvent.click(screen.getByRole("button", { name: /Fix the login timeout/ }));
    expect(await screen.findByText(home.requestGone)).toBeVisible();
  });

  it.each([
    ["zh-CN", "已失效", "已在别处处理"],
    ["zh-Hant", "已失效", "已在別處處理"],
    ["ja-JP", "期限切れ", "他で対応済み"],
    ["en-US", "Expired", "Handled elsewhere"],
  ] as const)("uses U68 short stale copy on home in %s", (locale, gone, elsewhere) => {
    const copy = homeSessionCopy(locale);
    expect(copy.requestGone).toBe(gone);
    expect(copy.requestHandledElsewhere).toBe(elsewhere);
  });

  it("distinguishes expired and handled-elsewhere in desktop HomeInteraction", async () => {
    const { value, live } = replies();
    live.mockResolvedValueOnce(waiting).mockResolvedValue({ ...waiting, approvals: [] });
    vi.mocked(value.reply).mockResolvedValueOnce({ status: "gone", stale: "handled-elsewhere" });
    renderSessions([approvalSession], "ready", { replies: value });
    fireEvent.click(screen.getByRole("button", { name: /Fix the login timeout/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Allow once/ }));
    expect(await screen.findByText("Handled elsewhere")).toBeVisible();
    expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();

    cleanup();
    const expiredReplies = replies();
    expiredReplies.live
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue({ ...waiting, approvals: [] });
    vi.mocked(expiredReplies.value.reply).mockResolvedValueOnce({
      status: "gone",
      stale: "expired",
    });
    renderSessions([approvalSession], "ready", { replies: expiredReplies.value });
    fireEvent.click(screen.getByRole("button", { name: /Fix the login timeout/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Allow once/ }));
    expect(await screen.findByText("Expired")).toBeVisible();
    expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
  });

  it("locks submitted request A for 5s without retry when refresh still contains A", async () => {
    vi.useFakeTimers();
    try {
      const { value, live } = replies();
      live.mockResolvedValue(waiting);
      vi.mocked(value.reply).mockResolvedValueOnce({
        status: "gone",
        stale: "handled-elsewhere",
      });
      renderSessions([approvalSession], "ready", { replies: value });
      const row = screen.getByRole("button", { name: /Fix the login timeout/ });
      fireEvent.click(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const card = screen.getByRole("region", {
        name: interactionCardCopy("en-US").waitingApproval,
      });
      fireEvent.click(within(card).getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const stalePill = within(card).getByText("Handled elsewhere");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(within(card).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(card.querySelector("[data-interaction-failure]")).toBeNull();
      const allow = within(card).getByRole("button", { name: /Allow once/ });
      const deny = within(card).getByRole("button", { name: /Deny/ });
      expect(allow).toBeDisabled();
      expect(deny).toBeDisabled();
      fireEvent.click(allow);
      expect(value.reply).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(row).toHaveAttribute("aria-expanded", "false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps terminal state locked on vanished request A for 5s while request B stays actionable", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 8,
        command: "pnpm lint",
      };
      const { value, live } = replies();
      live
        .mockResolvedValueOnce({ ...waiting, approvals: [approval, approvalB] })
        .mockResolvedValueOnce({ ...waiting, revision: 4, approvals: [approvalB] })
        .mockResolvedValue({ ...waiting, revision: 5, approvals: [] });
      vi.mocked(value.reply)
        .mockResolvedValueOnce({ status: "gone", stale: "handled-elsewhere" })
        .mockResolvedValueOnce({ status: "accepted", requestId: "r-b" });

      renderSessions([approvalSession], "ready", { replies: value });
      fireEvent.click(screen.getByRole("button", { name: /Fix the login timeout/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialCard = screen.getByRole("region", {
        name: interactionCardCopy("en-US").waitingApproval,
      });
      expect(initialCard).toHaveTextContent("pnpm test");
      fireEvent.click(within(initialCard).getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const lockedCard = screen.getByRole("region", {
        name: interactionCardCopy("en-US").waitingApproval,
      });
      expect(lockedCard).toHaveTextContent("pnpm test");
      const stalePill = within(lockedCard).getByText("Handled elsewhere");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(within(lockedCard).getByRole("button", { name: /Allow once/ })).toBeDisabled();
      expect(within(lockedCard).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(lockedCard.querySelector("[data-interaction-failure]")).toBeNull();

      // Pager lets the user inspect B cleanly without A's terminal status leaking onto it.
      fireEvent.click(
        within(lockedCard).getByRole("button", { name: interactionCardCopy("en-US").next }),
      );
      const cardB = screen.getByRole("region", {
        name: interactionCardCopy("en-US").waitingApproval,
      });
      expect(cardB).toHaveTextContent("pnpm lint");
      expect(within(cardB).queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(within(cardB).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(within(cardB).getByRole("button", { name: /Allow once/ })).toBeEnabled();

      // Return to A and confirm A stays locked until 5s elapses, then only B remains.
      fireEvent.click(
        within(cardB).getByRole("button", { name: interactionCardCopy("en-US").previous }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      const remainingCard = screen.getByRole("region", {
        name: interactionCardCopy("en-US").waitingApproval,
      });
      expect(remainingCard).toHaveTextContent("pnpm lint");
      expect(within(remainingCard).getByRole("button", { name: /Allow once/ })).toBeEnabled();
      fireEvent.click(within(remainingCard).getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(value.reply).toHaveBeenCalledTimes(2);
      expect(value.reply).toHaveBeenLastCalledWith(
        { ...approvalSession },
        { kind: "approve", approval: approvalB, decision: "accept" },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps request A blocked across manual collapse, 5s auto-collapse, and reopen when stale live still returns A", async () => {
    vi.useFakeTimers();
    try {
      const { value, live } = replies();
      live.mockResolvedValue(waiting);
      vi.mocked(value.reply).mockResolvedValueOnce({
        status: "gone",
        stale: "handled-elsewhere",
      });
      renderSessions([approvalSession], "ready", { replies: value });
      const row = screen.getByRole("button", { name: /Fix the login timeout/ });

      // Expand and submit A -> terminally refused.
      fireEvent.click(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(value.reply).toHaveBeenCalledTimes(1);

      // Manually collapse at t=1s and reopen at t=2s -> A stays locked with remaining 3s window.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(row);
      expect(row).toHaveAttribute("aria-expanded", "false");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      const lockedAllow = screen.getByRole("button", { name: /Allow once/ });
      expect(lockedAllow).toBeDisabled();
      fireEvent.click(lockedAllow);
      expect(value.reply).toHaveBeenCalledTimes(1);

      // Wait remaining 3s -> auto-collapses.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(row).toHaveAttribute("aria-expanded", "false");

      // Reopen after 5s while live STILL returns stale A -> A must stay non-actionable, submit count remains 1.
      fireEvent.click(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(row).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("button", { name: /Allow once/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Deny/ })).not.toBeInTheDocument();
      expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
      expect(value.reply).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps request A's 5s terminal window open when request B is accepted before A expires", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 8,
        command: "pnpm lint",
      };
      const { value, live } = replies();
      live
        .mockResolvedValueOnce({ ...waiting, approvals: [approval, approvalB] })
        .mockResolvedValueOnce({ ...waiting, revision: 4, approvals: [approvalB] })
        .mockResolvedValue({ ...waiting, revision: 5, approvals: [] });
      vi.mocked(value.reply)
        .mockResolvedValueOnce({ status: "gone", stale: "handled-elsewhere" })
        .mockResolvedValueOnce({ status: "accepted", requestId: "r-b" });

      renderSessions([approvalSession], "ready", { replies: value });
      const row = screen.getByRole("button", { name: /Fix the login timeout/ });
      fireEvent.click(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Submit A -> gone.
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();

      // Within A's 5s window (at t=1s), switch to B and accept B.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(screen.getByRole("button", { name: interactionCardCopy("en-US").next }));
      expect(screen.getByText("pnpm lint")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Row MUST stay expanded showing A's terminal badge for the remaining 4s; markAnswered deferred.
      expect(row).toHaveAttribute("aria-expanded", "true");
      expect(value.markAnswered).not.toHaveBeenCalled();
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(screen.getByText("pnpm test")).toBeVisible();
      expect(screen.getByRole("button", { name: /Allow once/ })).toBeDisabled();

      // Still visible at t=4.9s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3900);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(value.markAnswered).not.toHaveBeenCalled();

      // At t=5.1s, A's badge expires, row collapses, and deferred markAnswered fires.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(row).toHaveAttribute("aria-expanded", "false");
      expect(value.markAnswered).toHaveBeenCalledWith(approvalSession.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders waiting, failed, completed and running home rows using D22 semantic status tokens", () => {
    renderSessions([
      session("waiting-row", "Approve deploy", {
        continuation: { status: "awaiting-approval" },
      }),
      session("running-row", "Build packages", {
        continuation: { status: "running", executionLocation: "agentkib" },
      }),
      session("failed-row", "Nightly migration failed", {
        readState: {
          source: "agentkib",
          status: "unread",
          freshness: "current",
          version: "1",
          firstUnread: { type: "result", resultId: "r-fail", turnId: "t-fail" },
          latestResult: {
            id: "r-fail",
            turnId: "t-fail",
            itemId: null,
            outcome: "failed",
            completedAt: null,
          },
        },
      }),
      session("completed-row", "Release notes ready", {
        readState: {
          source: "agentkib",
          status: "unread",
          freshness: "current",
          version: "2",
          firstUnread: { type: "result", resultId: "r-ok", turnId: "t-ok" },
          latestResult: {
            id: "r-ok",
            turnId: "t-ok",
            itemId: null,
            outcome: "completed",
            completedAt: null,
          },
        },
      }),
    ]);

    const cases = [
      {
        label: /Approve deploy/,
        soft: "bg-status-waiting-soft",
        text: "text-status-waiting-text",
      },
      {
        label: /Build packages/,
        soft: "bg-status-running-soft",
        text: "text-status-running-text",
      },
      {
        label: /Nightly migration failed/,
        soft: "bg-status-failed-soft",
        text: "text-status-failed-text",
      },
      {
        label: /Release notes ready/,
        soft: "bg-status-completed-soft",
        text: "text-status-completed-text",
      },
    ] as const;

    for (const { label, soft, text } of cases) {
      const row = screen.getByRole("button", { name: label });
      const iconCircle = row.querySelector("span.rounded-full")!;
      const pill = row.querySelector("span.rounded-md")!;
      expect(iconCircle.className).toContain(soft);
      expect(iconCircle.className).toContain(text);
      expect(pill.className).toContain(soft);
      expect(pill.className).toContain(text);
      expect(row.innerHTML).not.toMatch(/bg-amber-500\/10|bg-emerald-500\/10|bg-destructive\/10/);
      expect(row.innerHTML).not.toMatch(/text-amber-700|text-emerald-700/);
    }
  });

  it("renders the all-clear home status icon with D22 completed semantic tokens", () => {
    renderSessions([session("idle", "Idle recent session")]);
    const heading = screen.getByRole("heading", { name: home.allClear });
    const badge = heading.parentElement!.querySelector("span.rounded-full")!;
    expect(badge.className).toContain("bg-status-completed-soft");
    expect(badge.className).toContain("text-status-completed-text");
    expect(badge.className).not.toContain("bg-emerald-500/10");
  });
});
