// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, Live, UserTodoEntry } from "@agentkib/web-client";
import {
  createTerminalGoneStore,
  homeSessionCopy,
  interactionCardCopy,
  readStateCopy,
  sessionInteractionItems,
  terminalGoneAuthScope,
  userTodoCopy,
} from "@agentkib/session-ui";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import type { HomeReplies } from "@/features/home/home-replies";
import { homeSessionGroups } from "@/features/home/home-sessions";
import { computeScrollFade } from "./MenuBarPopover";
import { filterMenuBarReview, MenuBarSessions, summarizeMenuBarRunning } from "./menubar-sessions";
import {
  countActionableMenuBarTodos,
  isInlinePopoverTodo,
  selectMenuBarTodos,
  todoExpansionKey,
  type MenuBarTodosModel,
} from "./menubar-todos";
import { MenuBarRemote, MenuBarRemotePill, useMenuBarRemote } from "./menubar-remote";
import { usePopoverMaterial } from "./use-popover";
import type { PopoverMaterial } from "../../../electron/api";
import type { WebAdminStatus } from "../../../electron/main/web/service";
import type {
  DesktopAccountRequest,
  DesktopAccountStatus,
} from "../../../electron/main/account/state";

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
    updated_at: "2026-11-11T10:00:00.000Z",
    archived: false,
    sidechain: false,
    availability: "readable",
    ...extra,
  };
}

function unreadResult(outcome: "completed" | "failed" = "completed") {
  return {
    source: "agentkib" as const,
    status: "unread" as const,
    freshness: "current" as const,
    version: "1",
    firstUnread: { type: "result" as const, resultId: "r", turnId: "t" },
    latestResult: { id: "r", turnId: "t", itemId: null, outcome, completedAt: null },
  };
}

const approval: Approval = {
  requestId: 42,
  turnId: "turn",
  method: "item/commandExecution/requestApproval",
  command: "pnpm test --filter auth",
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
const questionSession = session("question", "Write the API docs", {
  agent: "claude-code",
  continuation: { status: "waiting-input" },
});
const runningSession = session("running", "Refactor the canvas drag", {
  continuation: { status: "running", executionLocation: "terminal" },
});
const appRunSession = session("codex-app", "Check the nightly retries", {
  externalTurn: { status: "running", startedAt: "2026-11-11T09:55:48.000Z" },
});
const doneSession = session("done", "Tidy the release notes", {
  readState: unreadResult("completed"),
});

function renderSessions(
  sessions: ConversationSessionSummary[],
  {
    value,
    expanded,
    runningExpanded,
  }: { value?: HomeReplies; expanded?: string; runningExpanded?: boolean } = {},
) {
  const props = { onExpand: vi.fn(), onOpen: vi.fn() };
  const rendered = render(
    <MenuBarSessions
      groups={homeSessionGroups(sessions, { recent: 0 })}
      describe={(item) => ({ title: item.title ?? item.id, workspace: workspace.name })}
      replies={value}
      workspacePath={() => workspace.path}
      expanded={expanded}
      runningExpanded={runningExpanded}
      {...props}
    />,
  );
  return { ...props, unmount: rendered.unmount };
}

const home = homeSessionCopy("en-US");
const card = interactionCardCopy("en-US");
const read = readStateCopy("en-US");
const group = (name: string) => screen.getByRole("region", { name });

describe("menu bar sessions", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);

  it("lists what waits, a collapsed 1-line running summary, and unread results", () => {
    renderSessions([doneSession, runningSession, questionSession, approvalSession]);
    const regions = screen
      .getAllByRole("region")
      .map((region) => region.getAttribute("aria-label"));
    expect(regions).toEqual([home.needsYou, home.inProgress, read.pending]);
    expect(within(group(home.needsYou)).getByRole("heading")).toHaveTextContent(
      `${home.needsYou}2`,
    );
    expect(
      within(group(home.needsYou)).getByRole("button", { name: /Fix the login timeout/ }),
    ).toHaveTextContent(`northstar-api · ${card.waitingApproval}`);

    const inProgress = group(home.inProgress);
    const summaryButton = within(inProgress).getByRole("button", {
      name: tr("menubar.runningSummary", { count: 1 }),
    });
    expect(summaryButton).toHaveAttribute("aria-expanded", "false");
    expect(within(inProgress).queryByText("Refactor the canvas drag")).not.toBeInTheDocument();

    fireEvent.click(summaryButton);
    expect(summaryButton).toHaveAttribute("aria-expanded", "true");
    expect(
      within(inProgress).getByRole("button", { name: /Refactor the canvas drag/ }),
    ).toHaveTextContent(`northstar-api · ${tr("menubar.placeTerminal")}`);

    expect(
      within(group(read.pending)).getByRole("button", { name: /Tidy the release notes/ }),
    ).toHaveTextContent(`northstar-api · ${read.completed}`);
  });

  it("hides in-progress completely when 0 sessions run and shows lead/worker breakdown for 5 mixed sessions", () => {
    const { unmount } = renderSessions([doneSession]);
    expect(screen.queryByRole("region", { name: home.inProgress })).not.toBeInTheDocument();
    unmount();

    const mixed = [
      session("lead-1", "Coordinate release", {
        continuation: { status: "running", executionLocation: "agentkib" },
        orchestration: { role: "lead", workers: 4, paused: false },
      }),
      ...Array.from({ length: 4 }, (_, index) =>
        session(`worker-${index + 1}`, `Worker lane ${index + 1}`, {
          continuation: { status: "running", executionLocation: "agentkib" },
          orchestration: { role: "worker", leadId: "lead-1", name: `worker-${index + 1}` },
        }),
      ),
    ];
    expect(summarizeMenuBarRunning(mixed.map((item) => ({ session: item })))).toEqual({
      total: 5,
      leads: 1,
      workers: 4,
      hasBreakdown: true,
    });

    renderSessions(mixed);
    const inProgress = group(home.inProgress);
    const toggle = within(inProgress).getByRole("button", {
      name: /Running 5 sessions/,
    });
    expect(toggle).toHaveTextContent("Running 5 sessions");
    expect(toggle).toHaveTextContent("1 Project Agent · 4 Worker");
    fireEvent.click(toggle);
    // Expanded preview is capped at 3 items.
    expect(within(inProgress).getAllByRole("listitem")).toHaveLength(3);
  });

  it("omits running breakdown when only one session role is active", () => {
    const workersOnly = Array.from({ length: 4 }, (_, index) =>
      session(`worker-only-${index + 1}`, `Worker task ${index + 1}`, {
        continuation: { status: "running", executionLocation: "agentkib" },
        orchestration: { role: "worker", leadId: "lead-1", name: `worker-${index + 1}` },
      }),
    );
    const { unmount } = renderSessions(workersOnly);
    const workersToggle = within(group(home.inProgress)).getByRole("button", {
      name: /Running 4 sessions/,
    });
    expect(workersToggle).toHaveTextContent(/^Running 4 sessions$/);
    expect(workersToggle).not.toHaveTextContent(/Project Agent|Worker/);
    unmount();

    const leadsOnly = [
      session("lead-a", "Lead A", {
        continuation: { status: "running", executionLocation: "agentkib" },
        orchestration: { role: "lead", workers: 0, paused: false },
      }),
      session("lead-b", "Lead B", {
        continuation: { status: "running", executionLocation: "agentkib" },
        orchestration: { role: "lead", workers: 0, paused: false },
      }),
    ];
    renderSessions(leadsOnly);
    const leadsToggle = within(group(home.inProgress)).getByRole("button", {
      name: /Running 2 sessions/,
    });
    expect(leadsToggle).toHaveTextContent(/^Running 2 sessions$/);
    expect(leadsToggle).not.toHaveTextContent(/Project Agent|Worker/);
  });

  it("matches ui-terminology Project Agent and Worker labels across all four locales", async () => {
    try {
      await initializeI18n("zh-CN");
      expect(tr("menubar.runningBreakdown", { leads: 1, workers: 4 })).toBe(
        "1 项目 Agent · 4 Worker",
      );
      await initializeI18n("zh-Hant");
      expect(tr("menubar.runningBreakdown", { leads: 1, workers: 4 })).toBe(
        "1 專案 Agent · 4 Worker",
      );
      await initializeI18n("en-US");
      expect(tr("menubar.runningBreakdown", { leads: 1, workers: 4 })).toBe(
        "1 Project Agent · 4 Worker",
      );
      await initializeI18n("ja-JP");
      expect(tr("menubar.runningBreakdown", { leads: 1, workers: 4 })).toBe(
        "1 プロジェクト Agent · 4 ワーカー",
      );
    } finally {
      await initializeI18n("en-US");
    }
  });

  it("drops ordinary completed workers from review, keeps leads, standalone and failed workers, and caps at 3", () => {
    const workerDone1 = session("worker-done-1", "Background worker finished 1", {
      readState: unreadResult("completed"),
      orchestration: { role: "worker", leadId: "lead-1", name: "api" },
    });
    const workerDone2 = session("worker-done-2", "Background worker finished 2", {
      readState: unreadResult("completed"),
      orchestration: { role: "worker", leadId: "lead-1", name: "ui" },
    });
    const workerFailed = session("worker-failed", "Worker build failed", {
      updated_at: "2026-11-11T10:05:00.000Z",
      readState: unreadResult("failed"),
      orchestration: { role: "worker", leadId: "lead-1", name: "tests" },
    });
    const leadDone = session("lead-done", "Lead summary ready", {
      updated_at: "2026-11-11T10:04:00.000Z",
      readState: unreadResult("completed"),
      orchestration: { role: "lead", workers: 3, paused: false },
    });
    const standalone1 = session("s1", "Standalone review 1", {
      updated_at: "2026-11-11T10:03:00.000Z",
      readState: unreadResult("completed"),
    });
    const standalone2 = session("s2", "Standalone review 2", {
      updated_at: "2026-11-11T10:02:00.000Z",
      readState: unreadResult("completed"),
    });

    const groups = homeSessionGroups(
      [workerDone1, workerDone2, workerFailed, leadDone, standalone1, standalone2],
      { recent: 0 },
    );
    expect(filterMenuBarReview(groups.review).map((item) => item.session.id)).toEqual([
      "worker-failed",
      "lead-done",
      "s1",
      "s2",
    ]);

    renderSessions([workerDone1, workerDone2, workerFailed, leadDone, standalone1, standalone2]);
    const reviewRegion = group(read.pending);
    expect(within(reviewRegion).getByRole("heading")).toHaveTextContent(`${read.pending}4`);
    const items = within(reviewRegion).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(reviewRegion).getByText("Worker build failed")).toBeInTheDocument();
    expect(within(reviewRegion).getByText("Lead summary ready")).toBeInTheDocument();
    expect(within(reviewRegion).getByText("Standalone review 1")).toBeInTheDocument();
    expect(within(reviewRegion).queryByText("Standalone review 2")).not.toBeInTheDocument();
    expect(
      within(reviewRegion).queryByText("Background worker finished 1"),
    ).not.toBeInTheDocument();
    expect(
      within(reviewRegion).queryByText("Background worker finished 2"),
    ).not.toBeInTheDocument();
  });

  it("hides the review section entirely when only ordinary completed workers are unread", () => {
    const workerDone = session("worker-only", "Quiet worker", {
      readState: unreadResult("completed"),
      orchestration: { role: "worker", leadId: "lead-1", name: "api" },
    });
    renderSessions([workerDone]);
    expect(screen.queryByRole("region", { name: read.pending })).not.toBeInTheDocument();
  });

  it("omits AgentKib location on AgentKib-managed running rows and shows non-ticking relative time", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-11-11T10:00:00.000Z"));
      const managedRun = session("managed-run", "Run background verification", {
        updated_at: "2026-11-11T09:56:00.000Z",
        continuation: { status: "running", executionLocation: "agentkib" },
      });
      renderSessions([managedRun, runningSession, appRunSession], { runningExpanded: true });
      const inProgress = group(home.inProgress);

      const managedRow = within(inProgress).getByRole("button", {
        name: /Run background verification/,
      });
      expect(managedRow).toHaveTextContent("northstar-api · 4 minutes ago");
      expect(managedRow).not.toHaveTextContent("AgentKib");

      const terminalRow = within(inProgress).getByRole("button", {
        name: /Refactor the canvas drag/,
      });
      expect(terminalRow).toHaveTextContent(`northstar-api · ${tr("menubar.placeTerminal")}`);

      const externalRow = within(inProgress).getByRole("button", {
        name: /Check the nightly retries/,
      });
      expect(externalRow).toHaveTextContent("northstar-api · Codex · 4 minutes ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a fast approval read quiet and shows only a skeleton if the read takes longer", async () => {
    const { value, live } = replies();
    live.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      renderSessions([approvalSession], { value, expanded: "approval" });
      act(() => vi.advanceTimersByTime(299));
      expect(screen.queryByRole("status", { name: home.loadingRequest })).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("status", { name: home.loadingRequest })).toBeVisible();
      expect(screen.queryByText(home.loadingRequest)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers the open approval in one click, keeps compact 1-line layout with Deny before primary Allow once, and folds once nothing waits", async () => {
    const { value, live } = replies();
    live.mockResolvedValueOnce(waiting).mockResolvedValueOnce({ ...waiting, approvals: [] });
    const props = renderSessions([approvalSession], { value, expanded: "approval" });
    expect(await screen.findByText("pnpm test --filter auth")).toBeInTheDocument();
    // Compact approval card omits the redundant question heading when a command block is shown.
    expect(screen.queryByText(/to run this command/i)).not.toBeInTheDocument();

    const moreButton = screen.getByRole("button", { name: card.moreOptions });
    const denyButton = screen.getByRole("button", { name: card.deny });
    const allowButton = screen.getByRole("button", { name: card.allowOnce });
    // Order: More options (left) -> Deny -> Allow once (primary, right).
    expect(
      moreButton.compareDocumentPosition(denyButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      denyButton.compareDocumentPosition(allowButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(allowButton).toHaveClass("bg-primary");
    expect(denyButton).not.toHaveClass("bg-primary");
    expect(moreButton).toHaveClass("text-muted-foreground");
    expect(moreButton).not.toHaveClass("text-primary-text");

    fireEvent.click(allowButton);
    await waitFor(() =>
      expect(value.reply).toHaveBeenCalledWith(approvalSession, {
        kind: "approve",
        approval,
        decision: "accept",
      }),
    );
    await waitFor(() => expect(props.onExpand).toHaveBeenCalledWith(undefined));
    expect(value.markAnswered).toHaveBeenCalledWith("approval");
  });

  it("disables shallow approval and stop actions in the real menu-bar tree", async () => {
    const shallow = session("shallow", "Approve the shallow task", {
      agent: "antigravity",
      continuation: { status: "awaiting-approval" },
    });
    const shallowRunning = session("shallow-running", "Run the shallow task", {
      agent: "antigravity",
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const fixture = replies();
    const { value, live } = fixture;
    value.client = {
      ...value.client,
      sessionCapabilities: vi.fn(async (sessionId: string) => ({
        sessionId,
        supportTier: "shallow" as const,
        executionMode: "acp-managed",
        status: "idle" as const,
        features: { send: { available: true }, stop: { available: false } },
      })),
    } as unknown as HomeReplies["client"];
    live.mockResolvedValue({ ...waiting, sessionId: shallow.id, executionMode: "acp-managed" });
    renderSessions([shallow, shallowRunning], {
      value,
      expanded: shallow.id,
      runningExpanded: true,
    });
    expect(await screen.findByRole("button", { name: /Allow once/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: tr("menubar.stop") })).not.toBeInTheDocument();
  });

  it("offers deny-and-stop when the request has no plain denial", async () => {
    const { value, live } = replies();
    live.mockResolvedValue({
      ...waiting,
      approvals: [{ ...approval, availableDecisions: ["accept", "cancel"] }],
    });
    renderSessions([approvalSession], { value, expanded: "approval" });
    fireEvent.click(await screen.findByRole("button", { name: card.denyAndStop }));
    await waitFor(() =>
      expect(value.reply).toHaveBeenCalledWith(
        approvalSession,
        expect.objectContaining({ decision: "cancel" }),
      ),
    );
  });

  it("opens the session for more options, a question or a result", async () => {
    const { value } = replies();
    const props = renderSessions([approvalSession, questionSession, doneSession], {
      value,
      expanded: "approval",
    });
    fireEvent.click(await screen.findByRole("button", { name: card.moreOptions }));
    fireEvent.click(screen.getByRole("button", { name: /Write the API docs/ }));
    fireEvent.click(screen.getByRole("button", { name: /Tidy the release notes/ }));
    expect(props.onOpen.mock.calls.map(([item]) => item.id)).toEqual([
      "approval",
      "question",
      "done",
    ]);
  });

  it("folds and unfolds an approval row instead of opening it", () => {
    const { value } = replies();
    const props = renderSessions([approvalSession], { value });
    fireEvent.click(screen.getByRole("button", { name: /Fix the login timeout/ }));
    expect(props.onExpand).toHaveBeenCalledWith("approval");
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it("stops a running turn from its expanded row, which waits for the list to drop it", async () => {
    const { value } = replies();
    renderSessions([runningSession], { value, runningExpanded: true });
    const stop = screen.getByRole("button", { name: tr("menubar.stop") });
    fireEvent.click(stop);
    await waitFor(() => expect(value.stop).toHaveBeenCalledWith(runningSession));
    expect(stop).toBeDisabled();
  });

  it("says when a turn cannot be stopped from here", async () => {
    const { value } = replies({ stop: vi.fn(async () => ({ status: "gone" as const })) });
    renderSessions([runningSession], { value, runningExpanded: true });
    fireEvent.click(screen.getByRole("button", { name: tr("menubar.stop") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(tr("menubar.stopElsewhere"));
    expect(screen.getByRole("button", { name: tr("menubar.stop") })).toBeEnabled();
  });

  it("offers no stop for a turn another app runs", () => {
    const { value } = replies();
    renderSessions([appRunSession], { value, runningExpanded: true });
    expect(screen.queryByRole("button", { name: tr("menubar.stop") })).not.toBeInTheDocument();
  });

  it("locks submitted approval A for 5s in menu bar without retry when refresh still contains A", async () => {
    vi.useFakeTimers();
    try {
      const { value, live } = replies();
      live.mockResolvedValue(waiting);
      vi.mocked(value.reply).mockResolvedValueOnce({
        status: "gone",
        stale: "handled-elsewhere",
      });
      const props = renderSessions([approvalSession], { value, expanded: "approval" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("pnpm test --filter auth")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: card.allowOnce }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const stalePill = screen.getByText("Handled elsewhere");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
      const allow = screen.getByRole("button", { name: card.allowOnce });
      const deny = screen.getByRole("button", { name: card.deny });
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
      expect(screen.queryByText("pnpm test --filter auth")).not.toBeInTheDocument();
      expect(props.onExpand).toHaveBeenCalledWith(undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps vanished approval A locked for 5s in menu bar before revealing clean approval B", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 43,
        command: "pnpm lint --filter web",
      };
      const { value, live } = replies();
      live
        .mockResolvedValueOnce({ ...waiting, approvals: [approval, approvalB] })
        .mockResolvedValueOnce({ ...waiting, revision: 4, approvals: [approvalB] })
        .mockResolvedValue({ ...waiting, revision: 5, approvals: [] });
      vi.mocked(value.reply)
        .mockResolvedValueOnce({ status: "gone", stale: "expired" })
        .mockResolvedValueOnce({ status: "accepted", requestId: "r-b" });

      const props = renderSessions([approvalSession], { value, expanded: "approval" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("pnpm test --filter auth")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: card.allowOnce }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // A stays visible and locked for 5s; B does not inherit A's refusal as a retryable error.
      expect(screen.getByText("pnpm test --filter auth")).toBeVisible();
      const stalePill = screen.getByText("Expired");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: card.allowOnce })).toBeDisabled();
      expect(screen.getByRole("button", { name: card.deny })).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Expired")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Expired")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(props.onExpand).not.toHaveBeenCalled();
      expect(screen.getByText("pnpm lint --filter web")).toBeVisible();
      const allowB = screen.getByRole("button", { name: card.allowOnce });
      expect(allowB).toBeEnabled();
      fireEvent.click(allowB);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(value.reply).toHaveBeenCalledTimes(2);
      expect(value.reply).toHaveBeenLastCalledWith(approvalSession, {
        kind: "approve",
        approval: approvalB,
        decision: "accept",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps approval A blocked in menu bar after 5s auto-collapse and reopening when stale live still returns A", async () => {
    vi.useFakeTimers();
    try {
      const { value, live } = replies();
      live.mockResolvedValue(waiting);
      vi.mocked(value.reply).mockResolvedValueOnce({
        status: "gone",
        stale: "handled-elsewhere",
      });
      const groups = homeSessionGroups([approvalSession], { recent: 0 });
      function StatefulMenuBar() {
        const [expanded, setExpanded] = useState<string | undefined>("approval");
        return (
          <MenuBarSessions
            groups={groups}
            describe={(session) => ({ title: session.title ?? "", workspace: "AgentKib" })}
            replies={value}
            workspacePath={() => "/tmp/agentkib"}
            expanded={expanded}
            onExpand={setExpanded}
            onOpen={vi.fn()}
          />
        );
      }
      render(<StatefulMenuBar />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: card.allowOnce }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(value.reply).toHaveBeenCalledTimes(1);

      // Wait 5s -> row auto-folds and unmounts MenuBarApproval.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      const rowBtn = screen.getByRole("button", { name: /Fix the login timeout/ });
      expect(rowBtn).toHaveAttribute("aria-expanded", "false");

      // Reopen row while live STILL returns stale A -> A must stay non-actionable, submit count remains 1.
      fireEvent.click(rowBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(rowBtn).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("button", { name: card.allowOnce })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: card.deny })).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(value.reply).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps approval A's 5s terminal window open and defers markAnswered when approval B is accepted early in menu bar", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 43,
        command: "pnpm lint --filter web",
      };
      const { value, live } = replies();
      live
        .mockResolvedValueOnce({ ...waiting, approvals: [approvalB] })
        .mockResolvedValue({ ...waiting, revision: 4, approvals: [] });
      let settleReplyB!: (result: { status: "accepted"; requestId: string }) => void;
      vi.mocked(value.reply).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleReplyB = resolve;
          }),
      );
      const groups = homeSessionGroups([approvalSession], { recent: 0 });
      function StatefulMenuBar() {
        const [expanded, setExpanded] = useState<string | undefined>("approval");
        return (
          <MenuBarSessions
            groups={groups}
            describe={(session) => ({ title: session.title ?? "", workspace: "AgentKib" })}
            replies={value}
            workspacePath={() => workspace.path}
            expanded={expanded}
            onExpand={setExpanded}
            onOpen={vi.fn()}
          />
        );
      }
      render(<StatefulMenuBar />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("pnpm lint --filter web")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: card.allowOnce }));
      expect(value.reply).toHaveBeenCalledTimes(1);

      // Record approval A as terminally gone in the same session's store while B's accept finishes.
      const builtA = sessionInteractionItems(waiting, value.access!, {
        locale: "en-US",
        sessionId: approvalSession.id,
        agent: "Codex",
        workspacePath: workspace.path,
        canStop: false,
        ready: true,
        uncertain: false,
      }).items[0]!;
      act(() => {
        value.terminalGone!.markGone(
          terminalGoneAuthScope(value.client.origin, value.access),
          approvalSession.id,
          builtA,
          "handled-elsewhere",
          0,
        );
        settleReplyB({ status: "accepted", requestId: "r-b" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Row stays expanded showing A's terminal badge for 5s; markAnswered is deferred.
      const rowBtn = screen.getByRole("button", { name: /Fix the login timeout/ });
      expect(rowBtn).toHaveAttribute("aria-expanded", "true");
      expect(value.markAnswered).not.toHaveBeenCalled();
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(screen.getByText("pnpm test --filter auth")).toBeVisible();
      expect(screen.getByRole("button", { name: card.allowOnce })).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(value.markAnswered).not.toHaveBeenCalled();

      // Once A's 5s badge expires, row folds and deferred markAnswered fires.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(rowBtn).toHaveAttribute("aria-expanded", "false");
      expect(value.markAnswered).toHaveBeenCalledExactlyOnceWith(approvalSession.id);
    } finally {
      vi.useRealTimers();
    }
  });
  it("counts a terminal approval in slot four and leaves another session collapsed after refill", async () => {
    vi.useFakeTimers();
    const { value, live } = replies();
    try {
      const sameSessionApproval = { ...approval, requestId: 43, command: "pnpm lint" };
      const otherSession = session("other-approval", "Approve another session", {
        updated_at: "2026-11-11T09:00:00.000Z",
        continuation: { status: "awaiting-approval" },
      });
      live
        .mockResolvedValueOnce({ ...waiting, approvals: [approval, sameSessionApproval] })
        .mockResolvedValueOnce({ ...waiting, revision: 4, approvals: [sameSessionApproval] })
        .mockResolvedValue({ ...waiting, revision: 5, approvals: [] });
      vi.mocked(value.reply)
        .mockResolvedValueOnce({ status: "gone", stale: "handled-elsewhere" })
        .mockResolvedValueOnce({ status: "accepted", requestId: "same-session-accepted" });

      const todos: MenuBarTodosModel = {
        entries: [1, 2, 3, 4].map((n) => makeTodo(`todo-${n}`, n)),
        canWrite: true,
        busy: new Set(),
        feedback: new Map(),
        sourceSession: () => undefined,
        workspaceName: () => workspace.name,
        onChoose: vi.fn(),
        onOpenSource: vi.fn(),
      };
      function StatefulMenuBar() {
        const [expanded, setExpanded] = useState<string | undefined>(approvalSession.id);
        const [answered, setAnswered] = useState(false);
        return (
          <MenuBarSessions
            groups={homeSessionGroups(answered ? [otherSession] : [approvalSession, otherSession], {
              recent: 0,
            })}
            todos={todos}
            describe={(row) => ({ title: row.title ?? row.id })}
            replies={{ ...value, markAnswered: () => setAnswered(true) }}
            workspacePath={() => workspace.path}
            expanded={expanded}
            onExpand={setExpanded}
            onOpen={vi.fn()}
          />
        );
      }
      const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
      render(<StatefulMenuBar />);
      await flush();
      fireEvent.click(screen.getByRole("button", { name: card.allowOnce }));
      await flush(4_999);

      const priority = within(
        screen.getByRole("region", { name: tr("menubar.needsYouWithTodos") }),
      );
      let items = priority.getAllByRole("listitem");
      expect(items).toHaveLength(4);
      expect(within(items[3]!).getByText("Handled elsewhere")).toBeVisible();
      expect(within(items[3]!).getByRole("button", { name: card.allowOnce })).toBeDisabled();
      expect(priority.queryByRole("button", { name: /Approve another session/ })).toBeNull();
      expect(
        priority.getByRole("button", { name: tr("menubar.priorityOverflow", { count: 2 }) }),
      ).toBeVisible();

      await flush(1);
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(within(items[3]!).getByText("pnpm lint")).toBeVisible();
      fireEvent.click(within(items[3]!).getByRole("button", { name: card.allowOnce }));
      await flush();

      items = priority.getAllByRole("listitem");
      expect(items).toHaveLength(4);
      const next = within(items[3]!).getByRole("button", { name: /Approve another session/ });
      expect(next).toHaveAttribute("aria-expanded", "false");
      expect(priority.queryByRole("button", { name: card.allowOnce })).toBeNull();
      expect(
        priority.getByRole("button", { name: tr("menubar.priorityOverflow", { count: 1 }) }),
      ).toBeVisible();
      expect(value.reply).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      value.terminalGone?.dispose();
      vi.useRealTimers();
    }
  });
});

function remoteStatus(
  relay: Partial<NonNullable<WebAdminStatus["config"]["relay"]>> | undefined,
  phase?: string,
) {
  return {
    running: true,
    localUrl: "http://127.0.0.1:1430",
    experimentalAvailable: true,
    pending: [],
    devices: [{ id: "phone", name: "iPhone", send: true, approve: true, createdAt: 1 }],
    config: {
      relay: relay ? { enabled: true, brokerUrl: "https://relay.example", ...relay } : undefined,
    },
    relay: phase ? { phase } : undefined,
  } as unknown as WebAdminStatus;
}

function RemotePillHarness({ status, onClick }: { status?: WebAdminStatus; onClick: () => void }) {
  const remote = useMenuBarRemote(status, vi.fn(), vi.fn());
  return <MenuBarRemotePill remote={remote} onClick={onClick} />;
}

describe("menu bar remote access", () => {
  const request = vi.fn();
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    request.mockReset();
    Object.assign(window.agentkibDesktop as object, { web: { request } });
  });
  afterEach(cleanup);

  it("stays out until remote access has been set up", () => {
    const { container: menuContainer } = render(
      <MenuBarRemote
        status={remoteStatus(undefined)}
        onChanged={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    expect(menuContainer).toBeEmptyDOMElement();

    const { container: pillContainer } = render(
      <RemotePillHarness status={remoteStatus(undefined)} onClick={vi.fn()} />,
    );
    expect(pillContainer).toBeEmptyDOMElement();
  });

  it("renders a compact device count pill when ready and an amber interrupted pill on disconnect", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <RemotePillHarness status={remoteStatus({}, "ready")} onClick={onClick} />,
    );
    const onlinePill = screen.getByRole("button", { name: /Remote access/ });
    expect(onlinePill).toHaveTextContent("1 device");
    expect(onlinePill).not.toHaveClass("menubar-pill-warning");
    fireEvent.click(onlinePill);
    expect(onClick).toHaveBeenCalledOnce();

    rerender(<RemotePillHarness status={remoteStatus({}, "offline")} onClick={onClick} />);
    const interruptedPill = screen.getByRole("button", { name: /Remote access/ });
    expect(interruptedPill).toHaveTextContent(tr("menubar.remoteInterrupted"));
    expect(interruptedPill).toHaveClass("menubar-pill-warning");
  });

  it("says how remote access is doing and pauses it with the switch", async () => {
    request.mockResolvedValue({});
    const onChanged = vi.fn();
    render(
      <MenuBarRemote
        status={remoteStatus({}, "ready")}
        onChanged={onChanged}
        onOpenSettings={vi.fn()}
      />,
    );
    expect(screen.getByText(/1 device/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: tr("menubar.remote") }));
    await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: "relay-stop" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("names the devices that are online", () => {
    const status = remoteStatus({}, "ready");
    const iphone = { id: "phone", name: "iPhone", send: true, approve: true, createdAt: 1 };
    const ipad = { id: "pad", name: "iPad", send: true, approve: true, createdAt: 2 };
    status.devices = [
      { ...iphone, online: true },
      { ...ipad, online: false },
    ];
    const { unmount } = render(
      <MenuBarRemote status={status} onChanged={vi.fn()} onOpenSettings={vi.fn()} />,
    );
    expect(screen.getByText(tr("menubar.deviceOnline", { name: "iPhone" }))).toBeInTheDocument();
    unmount();
    status.devices = [
      { ...iphone, online: true },
      { ...ipad, online: true },
    ];
    render(<MenuBarRemote status={status} onChanged={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByText("iPhone and 1 more online")).toBeInTheDocument();
  });

  it("updates its account status and opens browser sign-in from one action", async () => {
    let publish: ((next: DesktopAccountStatus) => void) | undefined;
    const onOpenSettings = vi.fn();
    const accountRequest = vi.fn(async (_request: DesktopAccountRequest) => ({
      phase: "signed-out" as const,
      secureStorage: true,
    }));
    const release = vi.fn();
    Object.assign(window.agentkibDesktop as object, {
      account: {
        request: accountRequest,
        onStatus: (listener: (next: DesktopAccountStatus) => void) => {
          publish = listener;
          return release;
        },
      },
    });
    const { unmount } = render(
      <MenuBarRemote
        status={remoteStatus({ brokerUrl: "https://api.agentkib.com" }, "ready")}
        onChanged={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    await waitFor(() => expect(accountRequest).toHaveBeenCalledWith({ operation: "status" }));
    expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument();

    act(() =>
      publish?.({ phase: "signed-out", secureStorage: true, error: "account_login_required" }),
    );
    expect(screen.getByText("Account signed out")).toBeVisible();
    expect(screen.queryByText(/1 device/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    await waitFor(() => expect(accountRequest).toHaveBeenCalledWith({ operation: "login" }));
    expect(accountRequest.mock.calls.filter(([input]) => input.operation === "login")).toHaveLength(
      1,
    );
    expect(onOpenSettings).not.toHaveBeenCalled();
    act(() => publish?.({ phase: "signed-in", secureStorage: true }));
    expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument();
    expect(screen.queryByText("Account signed out")).not.toBeInTheDocument();
    unmount();
    expect(release).toHaveBeenCalledOnce();
  });

  it("resumes with the saved connection, and sends the person to the remote page when it cannot", async () => {
    request.mockRejectedValueOnce(new Error("account_login_required"));
    const onOpenSettings = vi.fn();
    render(
      <MenuBarRemote
        status={remoteStatus({ enabled: false, frpcPath: "/opt/frpc" })}
        onChanged={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: tr("menubar.remote") }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith({
        operation: "remote-enable",
        brokerUrl: "https://relay.example",
        frpcPath: "/opt/frpc",
      }),
    );
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalled());
  });
});

function MaterialHarness() {
  const material = usePopoverMaterial();
  return <output data-testid="material">{material}</output>;
}

describe("popover material hook", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.popoverMaterial;
    delete document.documentElement.dataset.popoverGlassWindow;
    document.documentElement.style.removeProperty("--mb-glass-radius");
  });

  it("syncs native material including macOS 26 glass, preserves glass corner radius on live solid switch, and forces solid on reduced transparency", async () => {
    let publish: ((next: PopoverMaterial) => void) | undefined;
    const unsubscribe = vi.fn();
    const mediaListeners = new Set<() => void>();
    let reduced = false;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (media: string) => ({
        media,
        get matches() {
          return media.includes("prefers-reduced-transparency") ? reduced : false;
        },
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener(_event: string, listener: () => void) {
          mediaListeners.add(listener);
        },
        removeEventListener(_event: string, listener: () => void) {
          mediaListeners.delete(listener);
        },
        dispatchEvent: () => false,
      }),
    });
    const prevDesktop = window.agentkibDesktop;
    Object.assign(window.agentkibDesktop as object, {
      platform: "darwin",
      shell: { popoverMaterial: vi.fn(async () => "glass" as const) },
      events: {
        ...(prevDesktop as { events?: Record<string, unknown> }).events,
        onPopoverMaterialChanged: (listener: (next: PopoverMaterial) => void) => {
          publish = listener;
          return unsubscribe;
        },
      },
    });
    try {
      const { unmount } = render(<MaterialHarness />);
      await waitFor(() => expect(screen.getByTestId("material")).toHaveTextContent("glass"));
      expect(document.documentElement.dataset.popoverMaterial).toBe("glass");
      expect(document.documentElement.dataset.popoverGlassWindow).toBe("true");
      expect(document.documentElement.style.getPropertyValue("--mb-glass-radius")).toBe("24px");

      // Switching live to solid keeps popoverGlassWindow locked until window closes & rebuilds.
      act(() => publish?.("solid"));
      expect(screen.getByTestId("material")).toHaveTextContent("solid");
      expect(document.documentElement.dataset.popoverMaterial).toBe("solid");
      expect(document.documentElement.dataset.popoverGlassWindow).toBe("true");

      act(() => publish?.("acrylic"));
      expect(screen.getByTestId("material")).toHaveTextContent("acrylic");

      reduced = true;
      act(() => {
        for (const listener of mediaListeners) listener();
      });
      expect(screen.getByTestId("material")).toHaveTextContent("solid");
      expect(document.documentElement.dataset.popoverMaterial).toBe("solid");

      unmount();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("uses 100% opaque hex status badge tokens in solid and accessibility media modes with zero backdrop-filter", () => {
    const css = readFileSync(path.resolve(import.meta.dirname, "menubar-popover.css"), "utf8");
    expect(css).not.toMatch(/backdrop-filter\s*:/);

    const solidLight = css.match(
      /\.menubar-popover\[data-material="solid"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    const solidDark = css.match(
      /:root\[data-theme="dark"\]\s+\.menubar-popover\[data-material="solid"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    const mediaBlock = css.match(
      /@media\s*\(prefers-reduced-transparency:\s*reduce\)[^{]*\{([\s\S]*?)\n\}/,
    )?.[1];
    const mediaLight = mediaBlock?.match(/\n\s*\.menubar-popover\s*\{([\s\S]*?)\}/)?.[1];
    const mediaDark = mediaBlock?.match(
      /:root\[data-theme="dark"\]\s+\.menubar-popover\s*\{([\s\S]*?)\}/,
    )?.[1];

    const opaqueStatusTokens = [
      "--mb-waiting-bg",
      "--mb-waiting-border",
      "--mb-success-bg",
      "--mb-danger-bg",
      "--mb-danger-border",
    ];
    const solidBorderTokens = [
      "--mb-shell-border",
      "--mb-tile-border",
      "--mb-pill-border",
      "--mb-menu-border",
    ];
    for (const block of [solidLight, solidDark, mediaLight, mediaDark]) {
      expect(block).toBeTruthy();
      for (const token of opaqueStatusTokens) {
        expect(block).toMatch(new RegExp(`${token}:\\s*#[0-9a-fA-F]{6};`));
      }
      for (const token of solidBorderTokens) {
        expect(block).toMatch(new RegExp(`${token}:\\s*#64748b;`));
      }
    }

    const contrastBlock = css.match(
      /@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/,
    )?.[1];
    const contrastLight = contrastBlock?.match(
      /\.menubar-popover,\s*\n\s*\.menubar-popover\[data-material="solid"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    const contrastDark = contrastBlock?.match(
      /:root\[data-theme="dark"\]\s+\.menubar-popover,\s*\n\s*:root\[data-theme="dark"\]\s+\.menubar-popover\[data-material="solid"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    expect(contrastLight).toBeTruthy();
    expect(contrastDark).toBeTruthy();
    for (const token of solidBorderTokens) {
      expect(contrastLight).toMatch(new RegExp(`${token}:\\s*#475569;`));
      expect(contrastDark).toMatch(new RegExp(`${token}:\\s*#94a3b8;`));
    }
    expect(contrastLight).toMatch(/--mb-footer-border:\s*var\(--mb-shell-border\);/);
    expect(contrastDark).toMatch(/--mb-footer-border:\s*var\(--mb-shell-border\);/);

    // Design calibration (D26 §2.1 / 2026-12-08 real-device audit): waiting & danger text tokens.
    const baseLight = css.match(/\n\.menubar-popover\s*\{([\s\S]*?)\}/)?.[1];
    const baseDark = css.match(
      /:root\[data-theme="dark"\]\s+\.menubar-popover\s*\{([\s\S]*?)\}/,
    )?.[1];
    expect(baseLight).toMatch(/--mb-waiting:\s*#92400e;/);
    expect(baseLight).toMatch(/--mb-danger:\s*#b91c1c;/);
    expect(baseDark).toMatch(/--mb-danger:\s*#fca5a5;/);

    // U273 §4 / §6: high-contrast disabled ink targets ~4.2-4.8:1 on actual solid disabled
    // surfaces and keeps clear luminance separation from enabled titles and detail lines.
    const hexColor = (value: string) =>
      [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255);
    const luminance = (rgb: number[]) =>
      [0.2126, 0.7152, 0.0722].reduce(
        (sum, weight, index) =>
          sum +
          weight *
            (rgb[index]! <= 0.04045 ? rgb[index]! / 12.92 : ((rgb[index]! + 0.055) / 1.055) ** 2.4),
        0,
      );
    const ratio = (firstHex: string, secondHex: string) => {
      const [low, high] = [luminance(hexColor(firstHex)), luminance(hexColor(secondHex))].sort(
        (a, b) => a - b,
      );
      return (high + 0.05) / (low + 0.05);
    };
    const tokenHex = (block: string | undefined, name: string) => {
      const value = block?.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6});`))?.[1];
      expect(value, `${name} hex`).toBeTruthy();
      return value!;
    };
    for (const [mode, baseBlock, solidBlock, contrastBlockSlice] of [
      ["light", baseLight, solidLight, contrastLight],
      ["dark", baseDark, solidDark, contrastDark],
    ] as const) {
      const disabledFg = tokenHex(contrastBlockSlice, "--mb-disabled-fg");
      const disabledRowBg = tokenHex(baseBlock, "--mb-disabled-row-bg");
      const disabledBtnBg = tokenHex(baseBlock, "--mb-disabled-bg");
      const enabledTitle = tokenHex(solidBlock, "--mb-ink");
      const enabledDetail = tokenHex(solidBlock, "--mb-ink-muted");

      const vsRow = ratio(disabledFg, disabledRowBg);
      const vsBtn = ratio(disabledFg, disabledBtnBg);
      const vsTitle = ratio(disabledFg, enabledTitle);
      const vsDetail = ratio(disabledFg, enabledDetail);

      expect(vsRow, `${mode} disabled vs option row`).toBeGreaterThanOrEqual(4.2);
      expect(vsRow, `${mode} disabled vs option row`).toBeLessThanOrEqual(4.8);
      expect(vsBtn, `${mode} disabled vs button`).toBeGreaterThanOrEqual(4.2);
      expect(vsBtn, `${mode} disabled vs button`).toBeLessThanOrEqual(4.8);
      expect(vsTitle, `${mode} disabled vs enabled title`).toBeGreaterThanOrEqual(3);
      expect(vsDetail, `${mode} disabled vs enabled detail`).toBeGreaterThanOrEqual(1.9);
    }

    // MB-2 / MB-3 / MB-4: near-solid content cards (88% light / 86% dark), lightly translucent
    // header pills, and 100% solid overflow menu in glass mode.
    const glassLight = css.match(
      /\n\n\.menubar-popover\[data-material="glass"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    const glassDark = css.match(
      /:root\[data-theme="dark"\]\s+\.menubar-popover\[data-material="glass"\]\s*\{([\s\S]*?)\}/,
    )?.[1];
    expect(glassLight).toMatch(/--mb-tile-bg:\s*rgba\(255,\s*255,\s*255,\s*0\.88\);/);
    expect(glassLight).toMatch(/--mb-pill-bg:\s*rgba\(255,\s*255,\s*255,\s*0\.72\);/);
    expect(glassLight).toMatch(/--mb-menu-bg:\s*#ffffff;/);
    expect(glassDark).toMatch(/--mb-tile-bg:\s*rgba\(28,\s*31,\s*38,\s*0\.86\);/);
    expect(glassDark).toMatch(/--mb-pill-bg:\s*rgba\(38,\s*41,\s*50,\s*0\.28\);/);
    expect(glassDark).toMatch(/--mb-menu-bg:\s*#1e2128;/);

    // U273 / D26 §2.1: solid primary hover & solid disabled tokens (no whole-control opacity).
    expect(css).toMatch(/--mb-primary-hover:\s*color-mix\(/);
    expect(css).toMatch(/--mb-disabled-bg:\s*#[0-9a-fA-F]{6};/);
    expect(css).toMatch(/--mb-disabled-row-bg:\s*#[0-9a-fA-F]{6};/);
    expect(css).toMatch(/--mb-disabled-fg:\s*#[0-9a-fA-F]{6};/);

    // MB-5: solid and reduced-transparency/high-contrast modes disable mask-image and separate the footer with a 1px solid line
    // that switches to the strengthened outer frame border color under prefers-contrast: more.
    expect(css).toMatch(
      /\.menubar-popover\[data-material="solid"\]\s+\.menubar-scroll\[data-scroll-fade\]\s*\{[^}]*mask-image:\s*none;/,
    );
    expect(css).toMatch(
      /\.menubar-popover\[data-material="solid"\]\s+\.menubar-footer\s*\{[^}]*border-top:\s*1px solid var\(--mb-footer-border,\s*var\(--mb-divider\)\);/,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-transparency:\s*reduce\)[\s\S]*\.menubar-popover\s+\.menubar-scroll\[data-scroll-fade\]\s*\{[^}]*mask-image:\s*none;/,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-transparency:\s*reduce\)[\s\S]*\.menubar-popover\s+\.menubar-footer\s*\{[^}]*border-top:\s*1px solid var\(--mb-footer-border,\s*var\(--mb-divider\)\);/,
    );
  });
});

function makeTodo(id: string, number: number, extra: Partial<UserTodoEntry> = {}): UserTodoEntry {
  return {
    id,
    workspaceId: workspace.id,
    number,
    revision: 1,
    title: `Todo #${number}`,
    kind: "decision",
    body: "Choose how to resolve conflict",
    options: [
      { id: "a", label: "Merge changes" },
      { id: "b", label: "Keep local" },
    ],
    urgency: "blocking",
    source: { state: "active", sessionId: "lead-1", turnId: "turn-4" },
    state: "open",
    deferred: false,
    createdAt: "2026-12-06T09:00:00.000Z",
    updatedAt: "2026-12-06T09:00:00.000Z",
    ...extra,
  };
}

describe("menu bar P13 todos selector and priority group", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);

  it("filters out deferred and closed todos, prioritizes open todos before chosen receipts, then blocking and newest first", () => {
    const normalOld = makeTodo("normal-old", 10, {
      urgency: "normal",
      updatedAt: "2026-12-06T08:00:00.000Z",
    });
    const normalNew = makeTodo("normal-new", 11, {
      urgency: "normal",
      updatedAt: "2026-12-06T10:00:00.000Z",
    });
    const blockingOld = makeTodo("blocking-old", 12, {
      urgency: "blocking",
      updatedAt: "2026-12-06T08:30:00.000Z",
    });
    const blockingChosen = makeTodo("blocking-chosen", 13, {
      urgency: "blocking",
      state: "chosen",
      delivery: { state: "unknown" },
      updatedAt: "2026-12-06T11:00:00.000Z",
    });
    const deferredTodo = makeTodo("deferred", 14, { deferred: true });
    const doneTodo = makeTodo("done", 15, { state: "done" });

    const all = [normalOld, deferredTodo, doneTodo, blockingOld, normalNew, blockingChosen];
    expect(selectMenuBarTodos(all).map(({ id }) => id)).toEqual([
      "blocking-old",
      "normal-new",
      "normal-old",
      "blocking-chosen",
    ]);
    expect(countActionableMenuBarTodos(all)).toBe(3);

    expect(isInlinePopoverTodo(blockingOld)).toBe(true);
    expect(isInlinePopoverTodo(blockingChosen)).toBe(false);
    expect(isInlinePopoverTodo(makeTodo("act", 16, { kind: "action", options: undefined }))).toBe(
      false,
    );
    expect(isInlinePopoverTodo(makeTodo("no-opts", 17, { options: [] }))).toBe(false);
  });

  it("merges approvals and P13 todos into one priority section with combined count and ordering", () => {
    const blockingTodo = makeTodo("t-block", 12, {
      title: "Offline merge strategy",
      urgency: "blocking",
      updatedAt: "2026-12-06T09:00:00.000Z",
    });
    const normalTodo = makeTodo("t-normal", 13, {
      title: "Run database migration",
      kind: "action",
      options: undefined,
      urgency: "normal",
      updatedAt: "2026-12-06T10:00:00.000Z",
    });
    const todosModel: MenuBarTodosModel = {
      entries: selectMenuBarTodos([normalTodo, blockingTodo]),
      canWrite: true,
      busy: new Set(),
      feedback: new Map(),
      sourceSession: () => undefined,
      workspaceName: () => workspace.name,
      onChoose: vi.fn(),
      onOpenSource: vi.fn(),
    };
    const groups = homeSessionGroups([approvalSession], { recent: 0 });
    render(
      <MenuBarSessions
        groups={groups}
        todos={todosModel}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    const prioritySection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(prioritySection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}3`,
    );
    const items = within(prioritySection).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("#12 Offline merge strategy");
    expect(items[1]).toHaveTextContent("#13 Run database migration");
    expect(items[2]).toHaveTextContent("Fix the login timeout");
  });

  it("caps the priority group at 4 items with P13 todos first, keeps real total count, and opens home on overflow click", () => {
    const onOpenHome = vi.fn();
    const todos = [1, 2].map((index) =>
      makeTodo(`t-${index}`, 10 + index, {
        title: `Todo item ${index}`,
        urgency: index === 1 ? "blocking" : "normal",
        updatedAt: `2026-12-06T09:0${index}:00.000Z`,
      }),
    );
    const todosModel: MenuBarTodosModel = {
      entries: selectMenuBarTodos(todos),
      canWrite: true,
      busy: new Set(),
      feedback: new Map(),
      sourceSession: () => undefined,
      workspaceName: () => workspace.name,
      onChoose: vi.fn(),
      onOpenSource: vi.fn(),
    };
    const extraApprovalA = session("approval-extra-a", "Approve release build", {
      continuation: { status: "awaiting-approval" },
    });
    const extraApprovalB = session("approval-extra-b", "Approve deploy script", {
      continuation: { status: "awaiting-approval" },
    });
    const groups = homeSessionGroups(
      [approvalSession, questionSession, extraApprovalA, extraApprovalB],
      { recent: 0 },
    );
    render(
      <MenuBarSessions
        groups={groups}
        todos={todosModel}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
        onOpenHome={onOpenHome}
      />,
    );

    const prioritySection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(prioritySection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}6`,
    );
    const items = within(prioritySection).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("#11 Todo item 1");
    expect(items[1]).toHaveTextContent("#12 Todo item 2");
    expect(items[2]).toHaveTextContent("Fix the login timeout");
    expect(items[3]).toHaveTextContent("Write the API docs");

    const overflowButton = within(prioritySection).getByRole("button", {
      name: tr("menubar.priorityOverflow", { count: 2 }),
    });
    fireEvent.click(overflowButton);
    expect(onOpenHome).toHaveBeenCalledOnce();
  });

  it("uses dynamic three-way priority headings and hides overflow when at or below 4 items", () => {
    const todoCopy = userTodoCopy("en-US");
    const todos = [1, 2, 3, 4, 5].map((index) =>
      makeTodo(`only-${index}`, 20 + index, {
        title: `Only todo ${index}`,
        updatedAt: `2026-12-06T09:0${index}:00.000Z`,
      }),
    );
    const makeModel = (entries: UserTodoEntry[]): MenuBarTodosModel => ({
      entries: selectMenuBarTodos(entries),
      canWrite: true,
      busy: new Set(),
      feedback: new Map(),
      sourceSession: () => undefined,
      workspaceName: () => workspace.name,
      onChoose: vi.fn(),
      onOpenSource: vi.fn(),
    });

    // Todos only with 5 entries -> "To-dos" heading, count 5, 4 visible items, singular overflow ("1 more item ...").
    render(
      <MenuBarSessions
        groups={homeSessionGroups([], { recent: 0 })}
        todos={makeModel(todos)}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const todoOnlySection = screen.getByRole("region", { name: todoCopy.groupTitle });
    expect(within(todoOnlySection).getByRole("heading")).toHaveTextContent(
      `${todoCopy.groupTitle}5`,
    );
    expect(within(todoOnlySection).getAllByRole("listitem")).toHaveLength(4);
    expect(
      within(todoOnlySection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();

    // Exactly 4 items -> no overflow button.
    cleanup();
    render(
      <MenuBarSessions
        groups={homeSessionGroups([approvalSession], { recent: 0 })}
        todos={makeModel(todos.slice(0, 3))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const exactFourSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(exactFourSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}4`,
    );
    expect(within(exactFourSection).getAllByRole("listitem")).toHaveLength(4);
    expect(
      within(exactFourSection).queryByRole("button", { name: /View in main window/i }),
    ).not.toBeInTheDocument();

    // 1 todo + 5 approvals -> todo keeps slot 0, approvals take remaining 3 slots, real count is 6, overflow is 2.
    cleanup();
    const fiveApprovals = [1, 2, 3, 4, 5].map((index) =>
      session(`app-${index}`, `Approval ${index}`, {
        continuation: { status: "awaiting-approval" },
      }),
    );
    render(
      <MenuBarSessions
        groups={homeSessionGroups(fiveApprovals, { recent: 0 })}
        todos={makeModel(todos.slice(0, 1))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const heavyApprovalSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(heavyApprovalSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}6`,
    );
    const heavyItems = within(heavyApprovalSection).getAllByRole("listitem");
    expect(heavyItems).toHaveLength(4);
    expect(heavyItems[0]).toHaveTextContent("#21 Only todo 1");
    expect(heavyItems[1]).toHaveTextContent("Approval 1");
    expect(heavyItems[2]).toHaveTextContent("Approval 2");
    expect(heavyItems[3]).toHaveTextContent("Approval 3");
    expect(
      within(heavyApprovalSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 2 }),
      }),
    ).toBeInTheDocument();
  });

  it("excludes result-unknown chosen todos from the badge while capping and overflowing by actual row count (M769)", () => {
    const todoCopy = userTodoCopy("en-US");
    const onOpenSource = vi.fn();
    const openBlocking = makeTodo("open-block", 31, {
      title: "Approve release branch",
      urgency: "blocking",
      updatedAt: "2026-12-06T09:00:00.000Z",
    });
    const openNormal = makeTodo("open-normal", 32, {
      title: "Pick staging region",
      urgency: "normal",
      updatedAt: "2026-12-06T09:05:00.000Z",
    });
    const chosenNewer = makeTodo("chosen-1", 33, {
      title: "Unconfirmed cache flush",
      urgency: "blocking",
      state: "chosen",
      choice: { optionId: "merge" },
      delivery: { state: "unknown" },
      updatedAt: "2026-12-06T11:00:00.000Z",
    });
    const chosenOlder = makeTodo("chosen-2", 34, {
      title: "Unconfirmed index rebuild",
      urgency: "normal",
      state: "chosen",
      choice: { optionId: "merge" },
      delivery: { state: "unknown" },
      updatedAt: "2026-12-06T10:30:00.000Z",
    });
    const makeModel = (entries: UserTodoEntry[]): MenuBarTodosModel => ({
      entries: selectMenuBarTodos(entries),
      canWrite: true,
      busy: new Set(),
      feedback: new Map(),
      sourceSession: () => undefined,
      workspaceName: () => workspace.name,
      onChoose: vi.fn(),
      onOpenSource,
    });

    // Mixed list: 1 approval + 2 open todos + 2 chosen receipts = 5 actual rows, badge = 3.
    render(
      <MenuBarSessions
        groups={homeSessionGroups([approvalSession], { recent: 0 })}
        todos={makeModel([chosenOlder, openNormal, chosenNewer, openBlocking])}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const mixedSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(mixedSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}3`,
    );
    const mixedItems = within(mixedSection).getAllByRole("listitem");
    expect(mixedItems).toHaveLength(4);
    expect(mixedItems[0]).toHaveTextContent("#31 Approve release branch");
    expect(mixedItems[1]).toHaveTextContent("#32 Pick staging region");
    expect(mixedItems[2]).toHaveTextContent("#33 Unconfirmed cache flush");
    expect(mixedItems[3]).toHaveTextContent("Fix the login timeout");
    expect(
      within(mixedSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();

    // Chosen receipt only: section stays visible with no count badge, row remains clickable to jump to source.
    cleanup();
    render(
      <MenuBarSessions
        groups={homeSessionGroups([], { recent: 0 })}
        todos={makeModel([chosenNewer])}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const receiptOnlySection = screen.getByRole("region", { name: todoCopy.groupTitle });
    expect(within(receiptOnlySection).getByRole("heading")).toHaveTextContent(
      new RegExp(`^${todoCopy.groupTitle}$`),
    );
    const receiptRow = within(receiptOnlySection).getByRole("button", {
      name: /#33 Unconfirmed cache flush/,
    });
    expect(receiptRow).toHaveTextContent(todoCopy.chosenUnconfirmed);
    fireEvent.click(receiptRow);
    expect(onOpenSource).toHaveBeenCalledWith(chosenNewer);
  });

  it("computes scroll fade mask states for non-overflow, top, middle, and bottom positions", () => {
    expect(computeScrollFade({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 })).toBe("none");
    expect(computeScrollFade({ scrollTop: 0, clientHeight: 360, scrollHeight: 360 })).toBe("none");
    expect(computeScrollFade({ scrollTop: 0, clientHeight: 360, scrollHeight: 361 })).toBe("none");
    expect(computeScrollFade({ scrollTop: 0, clientHeight: 360, scrollHeight: 520 })).toBe(
      "bottom",
    );
    expect(computeScrollFade({ scrollTop: 40, clientHeight: 360, scrollHeight: 520 })).toBe("both");
    expect(computeScrollFade({ scrollTop: 160, clientHeight: 360, scrollHeight: 520 })).toBe("top");
    expect(computeScrollFade({ scrollTop: 159.5, clientHeight: 360, scrollHeight: 520 })).toBe(
      "top",
    );
  });

  it("reserves at least 1 priority slot for realtime approvals or questions when >= 4 todos exist and keeps expanded #4 on cold-start shrink", () => {
    const todos = [1, 2, 3, 4, 5].map((index) =>
      makeTodo(`res-${index}`, 40 + index, {
        title: `Todo ${index}`,
        urgency: "blocking",
        updatedAt: `2026-12-06T09:0${5 - index}:00.000Z`,
      }),
    );
    const makeModel = (entries: UserTodoEntry[]): MenuBarTodosModel => ({
      entries: selectMenuBarTodos(entries),
      canWrite: true,
      busy: new Set(),
      feedback: new Map(),
      sourceSession: () => undefined,
      workspaceName: () => workspace.name,
      onChoose: vi.fn(),
      onOpenSource: vi.fn(),
    });

    // Rule 1: Without realtime needsYou, 4 todos fill all 4 slots with no overflow.
    render(
      <MenuBarSessions
        groups={homeSessionGroups([], { recent: 0 })}
        todos={makeModel(todos.slice(0, 4))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const fourTodoSection = screen.getByRole("region", { name: userTodoCopy("en-US").groupTitle });
    const fourTodoItems = within(fourTodoSection).getAllByRole("listitem");
    expect(fourTodoItems).toHaveLength(4);
    expect(fourTodoItems.map((el) => el.textContent)).toEqual([
      expect.stringContaining("#41 Todo 1"),
      expect.stringContaining("#42 Todo 2"),
      expect.stringContaining("#43 Todo 3"),
      expect.stringContaining("#44 Todo 4"),
    ]);
    expect(
      within(fourTodoSection).queryByRole("button", { name: /View in main window/i }),
    ).not.toBeInTheDocument();

    // Rule 2 (approvals): 5 todos + 2 approvals -> top 3 todos + 1st approval, overflow 3.
    cleanup();
    const approvalA = session("app-a", "Approve deploy", {
      continuation: { status: "awaiting-approval" },
    });
    const approvalB = session("app-b", "Approve migration", {
      continuation: { status: "awaiting-approval" },
    });
    render(
      <MenuBarSessions
        groups={homeSessionGroups([approvalA, approvalB], { recent: 0 })}
        todos={makeModel(todos)}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const reservedApprovalSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    expect(within(reservedApprovalSection).getByRole("heading")).toHaveTextContent(
      `${tr("menubar.needsYouWithTodos")}7`,
    );
    const reservedApprovalItems = within(reservedApprovalSection).getAllByRole("listitem");
    expect(reservedApprovalItems).toHaveLength(4);
    expect(reservedApprovalItems[0]).toHaveTextContent("#41 Todo 1");
    expect(reservedApprovalItems[1]).toHaveTextContent("#42 Todo 2");
    expect(reservedApprovalItems[2]).toHaveTextContent("#43 Todo 3");
    expect(reservedApprovalItems[3]).toHaveTextContent("Approve deploy");
    expect(
      within(reservedApprovalSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 3 }),
      }),
    ).toBeInTheDocument();

    // Rule 2 (questions): 4 todos + 1 question -> top 3 todos + question, overflow 1.
    cleanup();
    render(
      <MenuBarSessions
        groups={homeSessionGroups([questionSession], { recent: 0 })}
        todos={makeModel(todos.slice(0, 4))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const reservedQuestionSection = screen.getByRole("region", {
      name: tr("menubar.needsYouWithTodos"),
    });
    const reservedQuestionItems = within(reservedQuestionSection).getAllByRole("listitem");
    expect(reservedQuestionItems).toHaveLength(4);
    expect(reservedQuestionItems[0]).toHaveTextContent("#41 Todo 1");
    expect(reservedQuestionItems[1]).toHaveTextContent("#42 Todo 2");
    expect(reservedQuestionItems[2]).toHaveTextContent("#43 Todo 3");
    expect(reservedQuestionItems[3]).toHaveTextContent("Write the API docs");
    expect(
      within(reservedQuestionSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();

    // Rule 3: 4 todos + 1 approval with #4 expanded -> keeps #1, #2, #4 + approval, overflow 1 (#3).
    cleanup();
    const { rerender } = render(
      <MenuBarSessions
        groups={homeSessionGroups([approvalA], { recent: 0 })}
        todos={makeModel(todos.slice(0, 4))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        expanded={todoExpansionKey("res-4")}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const draftSection = screen.getByRole("region", { name: tr("menubar.needsYouWithTodos") });
    const draftItems = within(draftSection).getAllByRole("listitem");
    expect(draftItems).toHaveLength(4);
    expect(draftItems[0]).toHaveTextContent("#41 Todo 1");
    expect(draftItems[1]).toHaveTextContent("#42 Todo 2");
    expect(draftItems[2]).toHaveTextContent("#44 Todo 4");
    expect(draftItems[3]).toHaveTextContent("Approve deploy");
    expect(within(draftItems[2]!).getByRole("button", { name: /#44 Todo 4/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(
      within(draftSection).getByRole("button", {
        name: tr("menubar.priorityOverflow", { count: 1 }),
      }),
    ).toBeInTheDocument();

    // Once #4 collapses, the list returns cleanly to #1, #2, #3 + approval.
    rerender(
      <MenuBarSessions
        groups={homeSessionGroups([approvalA], { recent: 0 })}
        todos={makeModel(todos.slice(0, 4))}
        describe={(s) => ({ title: s.title ?? "", workspace: workspace.name })}
        workspacePath={() => workspace.path}
        expanded={undefined}
        onExpand={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    const collapsedItems = within(draftSection).getAllByRole("listitem");
    expect(collapsedItems[0]).toHaveTextContent("#41 Todo 1");
    expect(collapsedItems[1]).toHaveTextContent("#42 Todo 2");
    expect(collapsedItems[2]).toHaveTextContent("#43 Todo 3");
    expect(collapsedItems[3]).toHaveTextContent("Approve deploy");
  });
});
