import { interactionCopy, sessionContinuationCopy } from "@agentkib/session-ui";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationSessionSummary } from "@agentkib/web-client";
import { SessionCatalog } from "@/features/conversation/features/catalog/session-catalog";

const workspaces = [
  { id: "alpha", name: "project", path: "/work/client-a/project" },
  { id: "beta", name: "project", path: "/work/client-b/project" },
];

const sessions = [
  {
    id: "primary",
    workspace_id: "alpha",
    title: "Primary session",
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    updated_at: "2026-09-08T00:00:00Z",
  },
  {
    id: "newest",
    workspace_id: "beta",
    title: "Newest session",
    agent: "claude-code",
    availability: "readable",
    archived: false,
    sidechain: false,
    updated_at: "2026-09-09T00:00:00Z",
  },
  {
    id: "helper",
    workspace_id: "alpha",
    title: "Helper session",
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    origin: "auxiliary",
  },
  {
    id: "metadata",
    workspace_id: "alpha",
    title: "Metadata session",
    agent: "codex",
    availability: "metadata-only",
    archived: false,
    sidechain: false,
  },
] as ConversationSessionSummary[];

afterEach(() => {
  cleanup();
  localStorage.removeItem("agentkib.web.collapsed-leads");
});

describe("SessionCatalog", () => {
  it("keeps all pins and a selected worker's lead outside the default five", () => {
    const roots: ConversationSessionSummary[] = Array.from({ length: 9 }, (_, index) => ({
      ...sessions[0],
      id: `root-${index + 1}`,
      title: `Session ${index + 1}`,
      pinned: index < 6,
      updated_at: new Date(Date.UTC(2026, 10, 20 - index)).toISOString(),
    }));
    roots[7].orchestration = { role: "lead", workers: 1, paused: false };
    const worker = {
      ...sessions[0],
      id: "worker",
      title: "Review worker",
      orchestration: { role: "worker" as const, leadId: "root-8", name: "reviewer" },
    };
    localStorage.setItem("agentkib.web.collapsed-leads", JSON.stringify({ "root-8": true }));
    const props = {
      sessions: [...roots, worker],
      workspaces,
      onSelect: vi.fn(),
      readContext: {},
    };
    const { rerender } = render(<SessionCatalog {...props} selected="" />);
    const rowIds = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-session-menu-row]")).map((row) =>
        row.dataset.directoryAnchor?.slice("session:".length),
      );
    expect(rowIds()).toEqual(["root-1", "root-2", "root-3", "root-4", "root-5", "root-6"]);
    rerender(<SessionCatalog {...props} selected="worker" />);
    expect(rowIds()).toEqual([
      "root-1",
      "root-2",
      "root-3",
      "root-4",
      "root-5",
      "root-6",
      "root-8",
      "worker",
    ]);
    expect(screen.getByRole("button", { name: /Review worker/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("scopes temporary expansion to one host and shows all search matches", () => {
    const rows = Array.from({ length: 8 }, (_, index) => ({
      ...sessions[0],
      id: `row-${index + 1}`,
      title: `Searchable session ${index + 1}`,
      updated_at: new Date(Date.UTC(2026, 10, 20 - index)).toISOString(),
    }));
    const props = { sessions: rows, workspaces, onSelect: vi.fn(), selected: "", readContext: {} };
    const { unmount } = render(<SessionCatalog {...props} pendingSessions={{ "row-8": true }} />);
    const toggle = screen.getByRole("button", { name: /^显示更多/ });
    expect(
      within(toggle).getByTitle(sessionContinuationCopy("zh-CN").groupWaiting(1)),
    ).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: /Searchable session 8/ })).toBeVisible();
    unmount();

    const secondView = render(<SessionCatalog {...props} />);
    expect(screen.getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /Searchable session 8/ })).toBeVisible();
    secondView.rerender(<SessionCatalog {...props} readContext={{}} />);
    expect(screen.queryByRole("button", { name: /Searchable session 8/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "搜索会话" }), {
      target: { value: "Searchable" },
    });
    expect(screen.getByRole("button", { name: /Searchable session 8/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /^显示更多/ })).not.toBeInTheDocument();
  });

  it("offers a retry only when the directory could not be read", () => {
    const onRetry = vi.fn();
    const props = { sessions, workspaces, selected: "", onSelect: vi.fn(), onRetry };
    const view = render(<SessionCatalog {...props} />);
    expect(screen.queryByRole("button", { name: "刷新" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    view.rerender(<SessionCatalog {...props} status="error" />);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it.each([
    ["zh-CN", "项目信息不可用，请更新电脑上的 AgentKib。"],
    ["zh-Hant", "專案資訊不可用，請更新電腦上的 AgentKib。"],
    ["en-US", "Project information unavailable. Update AgentKib on your computer."],
    ["ja-JP", "プロジェクト情報を取得できません。コンピューター上の AgentKib を更新してください。"],
  ] as const)(
    "directs a legacy Web catalog to update the computer application in %s",
    (locale, notice) => {
      const onSelect = vi.fn();
      render(
        <SessionCatalog sessions={sessions} selected="" onSelect={onSelect} locale={locale} />,
      );
      expect(screen.getByRole("status")).toHaveTextContent(notice);
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it("reorders rows after an accepted catalog update without changing selection", () => {
    const props = { sessions, workspaces, selected: "primary", onSelect: vi.fn() };
    const view = render(<SessionCatalog {...props} />);
    const rows = () =>
      screen
        .getAllByRole("button", { name: /^(Codex|Claude Code) ·/ })
        .map((node) => node.getAttribute("aria-label"));
    expect(rows()[0]).toContain("Newest session");
    view.rerender(
      <SessionCatalog
        {...props}
        sessions={sessions.map((item) =>
          item.id === "primary" ? { ...item, updated_at: "2026-10-20T03:00:00Z" } : item,
        )}
      />,
    );
    expect(rows()[0]).toContain("Primary session");
    expect(screen.getByRole("button", { name: /Primary session/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });
  it("groups duplicate workspace names by path identity and hides auxiliary sessions by default", () => {
    render(
      <SessionCatalog sessions={sessions} workspaces={workspaces} selected="" onSelect={vi.fn()} />,
    );

    expect(screen.getByRole("button", { name: /Newest session/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Helper session/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Metadata session/ })).toBeNull();
    expect(screen.getByRole("button", { name: /client-b/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /client-a/ })).toBeVisible();
  });

  it("supports search and selection without an auxiliary visibility option", () => {
    const onSelect = vi.fn();
    render(
      <SessionCatalog
        sessions={sessions}
        workspaces={workspaces}
        selected=""
        onSelect={onSelect}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "搜索会话" }), {
      target: { value: "Newest" },
    });
    expect(screen.getByRole("button", { name: /Newest session/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Helper session/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Newest session/ }));
    expect(onSelect).toHaveBeenCalledWith("newest");

    const options = screen.getByRole("button", { name: "目录选项" });
    expect(options).toHaveTextContent(/^$/);
    fireEvent.click(options);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "记录类型" }), {
      target: { value: "all" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "搜索会话" }), {
      target: { value: "Helper" },
    });
    expect(screen.queryByRole("button", { name: /Helper session/ })).toBeNull();
  });

  it("opens the filter controls below the name search and preserves their values when closed", async () => {
    const user = userEvent.setup();
    render(
      <SessionCatalog sessions={sessions} workspaces={workspaces} selected="" onSelect={vi.fn()} />,
    );
    const search = screen.getByRole("textbox", { name: "搜索会话" });
    const options = screen.getByRole("button", { name: "目录选项" });
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("combobox", { name: "记录类型" })).not.toBeInTheDocument();

    options.focus();
    await user.keyboard("{Enter}");
    expect(options).toHaveAttribute("aria-expanded", "true");
    const records = screen.getByRole("combobox", { name: "记录类型" });
    expect(document.getElementById(options.getAttribute("aria-controls")!)).toContainElement(
      records,
    );
    expect(search.compareDocumentPosition(records) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.selectOptions(records, "metadata");
    expect(screen.getByRole("button", { name: /Metadata session/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Newest session/ })).not.toBeInTheDocument();

    options.focus();
    await user.keyboard("[Space]");
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("combobox", { name: "记录类型" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Metadata session/ })).toBeVisible();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("combobox", { name: "记录类型" })).toHaveValue("metadata");
  });

  it("counts five ordinary conversations without the 36 execution records", () => {
    const ordinary: ConversationSessionSummary[] = Array.from({ length: 5 }, (_, index) => ({
      ...sessions[0],
      id: `ordinary-${index}`,
      title: index === 0 ? undefined : `Ordinary ${index}`,
      origin: index === 1 ? "unknown" : "interactive",
      ...(index === 2 ? { executionMode: "codex-managed" } : {}),
      ...(index === 3 ? { forked_from_session_id: "parent" } : {}),
    }));
    const executions: ConversationSessionSummary[] = Array.from({ length: 36 }, (_, index) => ({
      ...sessions[0],
      id: `exec-${index}`,
      title: undefined,
      origin: "execution",
    }));
    render(
      <SessionCatalog
        sessions={[...ordinary, ...executions]}
        workspaces={[workspaces[0]]}
        selected=""
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "project · 5" })).toBeVisible();
    expect(screen.getByRole("button", { name: /未命名会话/ })).toBeVisible();
    expect(screen.getAllByRole("button", { name: /^Codex ·/ })).toHaveLength(5);
  });

  it.each(["projectless", "unclassified"])(
    "keeps ordinary conversations in the %s collection while hiding internal records from counts and search",
    (kind) => {
      const collection = { id: `session-collection:codex:${kind}`, name: kind, path: "" };
      const ordinary: ConversationSessionSummary = {
        ...sessions[0],
        workspace_id: collection.id,
        origin: "unknown",
      };
      render(
        <SessionCatalog
          sessions={[
            ordinary,
            { ...ordinary, id: "execution", title: "Execution record", origin: "execution" },
            { ...ordinary, id: "auxiliary", title: "Auxiliary record", origin: "auxiliary" },
          ]}
          workspaces={[collection]}
          selected=""
          onSelect={vi.fn()}
        />,
      );
      expect(screen.getByRole("button", { name: `${kind} · 1` })).toBeVisible();
      expect(screen.getByRole("button", { name: /Primary session/ })).toBeVisible();
      fireEvent.change(screen.getByRole("textbox", { name: "搜索会话" }), {
        target: { value: "record" },
      });
      expect(
        screen.queryByRole("button", { name: /Execution record|Auxiliary record/ }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: `${kind} · 1` })).toBeNull();
    },
  );
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "labels an old Codex runtime as view-only in %s without probing rows",
    (locale) => {
      render(
        <SessionCatalog
          locale={locale}
          selected=""
          onSelect={vi.fn()}
          workspaces={workspaces}
          sessions={[
            {
              ...sessions[0],
              continuation: { status: "unsupported", reason: "codex-cli-version-too-old" },
            },
          ]}
        />,
      );
      expect(screen.getByText(sessionContinuationCopy(locale).viewOnly)).toBeVisible();
    },
  );
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "keeps runtime dots distinct from pending interactions in %s",
    (locale) => {
      const copy = sessionContinuationCopy(locale);
      render(
        <SessionCatalog
          locale={locale}
          workspaces={workspaces}
          selected=""
          onSelect={vi.fn()}
          pendingSessions={{ running: true }}
          sessions={[
            { ...sessions[0], id: "idle", title: "Idle" },
            {
              ...sessions[0],
              id: "running",
              title: "Running",
              continuation: { status: "starting", executionLocation: "agentkib" },
            },
            {
              ...sessions[1],
              id: "terminal",
              title: "Terminal",
              continuation: { status: "idle", executionLocation: "terminal" },
            },
            {
              ...sessions[1],
              id: "busy",
              title: "Busy",
              continuation: {
                status: "idle",
                executionLocation: "external",
                ownershipReason: "claude-owner-busy",
              },
            },
            {
              ...sessions[1],
              id: "unsupported",
              title: "Unsupported",
              continuation: { status: "unsupported", reason: "platform-unsupported" },
            },
          ]}
        />,
      );
      const runningSession = screen.getByRole("button", { name: /Codex · Running/ });
      expect(runningSession).toHaveAccessibleName(new RegExp(copy.running));
      // A running turn turns, as on the phone.
      expect(within(runningSession).getByTitle(copy.running)).toHaveClass("animate-spin");
      const terminalSession = screen.getByRole("button", { name: /Claude Code · Terminal/ });
      expect(terminalSession).toHaveAccessibleName(new RegExp(copy.terminalBadge));
      const terminalDot = within(terminalSession).getByTitle(copy.terminalBadge);
      expect(terminalDot).toHaveAttribute("data-terminal", "true");
      expect(terminalDot).toHaveClass("border-emerald-600/80");
      // Use elsewhere is confirmed after opening a session, never guessed in the list.
      expect(screen.queryByRole("status", { name: copy.busy("Claude Code") })).toBeNull();
      expect(screen.queryByRole("status", { name: copy.viewOnly })).toBeNull();
      expect(within(runningSession).getByTitle(interactionCopy[locale].pending)).toHaveClass(
        "bg-amber-500",
      );
      // Static runtime metadata is included in each session's accessible name, not a live region.
      expect(screen.queryAllByRole("status")).toHaveLength(0);
    },
  );
  it.each([
    ["zh-CN", "没有匹配的会话"],
    ["zh-Hant", "沒有符合的對話"],
    ["en-US", "No matching sessions"],
    ["ja-JP", "該当する会話はありません"],
  ] as const)("uses session terminology in empty search feedback in %s", (locale, noResults) => {
    render(
      <SessionCatalog
        locale={locale}
        sessions={sessions}
        workspaces={workspaces}
        selected=""
        onSelect={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "No such session title" } });
    expect(screen.getByText(noResults)).toBeVisible();
  });
});

describe("git worktrees and program-started sessions", () => {
  const checkout = {
    repository_group_id: "repo",
    kind: "primary" as const,
    primary_path: "/work/atlas",
    name: null,
    branch: "main",
    status: "present" as const,
  };
  const repository = [
    { id: "main", name: "atlas", path: "/work/atlas", checkout },
    {
      id: "h1a",
      name: "atlas",
      path: "/codex/worktrees/h1a/atlas",
      checkout: { ...checkout, kind: "worktree" as const, name: "h1a" },
    },
  ];

  it("marks the retained group without warning and keeps other catalog failures visible", () => {
    const props = { sessions, workspaces, selected: "", onSelect: vi.fn(), complete: false };
    const progress = { workspaceId: "alpha", agent: "codex", progressOnly: true as const };
    const failure = { workspaceId: "beta", agent: "claude-code" };
    const notice = "会话目录未完整读取";
    const view = render(<SessionCatalog {...props} incompleteSources={[progress]} />);
    expect(screen.getByRole("button", { name: /目录未更新/ })).toBeVisible();
    expect(screen.getAllByText("目录未更新")).toHaveLength(1);
    expect(screen.queryByText(notice)).toBeNull();
    expect(screen.getByRole("button", { name: /Primary session/ })).toBeVisible();
    view.rerender(<SessionCatalog {...props} incompleteSources={[progress, failure]} />);
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.getByText("目录未更新")).toBeVisible();
    view.rerender(
      <SessionCatalog {...props} incompleteSources={[{ ...progress, agent: "claude-code" }]} />,
    );
    expect(screen.queryByText("目录未更新")).toBeNull();
    view.rerender(<SessionCatalog {...props} />);
    expect(screen.getByText(notice)).toBeVisible();
    view.rerender(<SessionCatalog {...props} complete incompleteSources={[]} />);
    expect(screen.queryByText(notice)).toBeNull();
    expect(screen.queryByText("目录未更新")).toBeNull();
  });
  const row = (
    id: string,
    workspace_id: string,
    extra: Partial<ConversationSessionSummary> = {},
  ): ConversationSessionSummary => ({
    id,
    workspace_id,
    title: `${id} session`,
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    updated_at: "2026-09-08T00:00:00Z",
    ...extra,
  });

  it("merges a repository's worktrees into one group and marks worktree rows with an icon", () => {
    const worktree = {
      repository_group_id: "repo",
      name: "h1a",
      path: "/codex/worktrees/h1a/atlas",
      branch: "codex/h1a",
      status: "present" as const,
    };
    render(
      <SessionCatalog
        sessions={[row("main", "main"), row("wt", "h1a", { worktree })]}
        workspaces={repository}
        selected=""
        onSelect={vi.fn()}
        locale="zh-CN"
      />,
    );
    expect(screen.getAllByRole("region")).toHaveLength(1);
    const label = "在 git 工作树 h1a 中运行 · 分支 codex/h1a · /codex/worktrees/h1a/atlas";
    expect(screen.getByRole("img", { name: label })).toHaveAttribute("title", label);
    expect(screen.getByRole("button", { name: /wt session/ })).toHaveAccessibleName(
      expect.stringContaining(label),
    );
    expect(screen.getByRole("button", { name: /atlas · 1 个工作树: h1a · 2/ })).toBeVisible();
  });

  it("lists program-started sessions only when the option is on", () => {
    const onExecutionChange = vi.fn();
    const records = [row("ordinary", "main"), row("pen", "main", { origin: "execution" })];
    const { rerender } = render(
      <SessionCatalog
        sessions={records}
        workspaces={repository}
        selected=""
        onSelect={vi.fn()}
        locale="en-US"
        onExecutionChange={onExecutionChange}
      />,
    );
    expect(screen.queryByText("pen session")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Catalog options" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Show program-started sessions" }));
    expect(onExecutionChange).toHaveBeenCalledWith(true);
    rerender(
      <SessionCatalog
        sessions={records}
        workspaces={repository}
        selected=""
        onSelect={vi.fn()}
        locale="en-US"
        execution
        onExecutionChange={onExecutionChange}
      />,
    );
    expect(
      screen.getByRole("button", { name: /pen session · Started by a program/ }),
    ).toBeVisible();
  });

  it("hides unresolved relationship labels in catalog rows", () => {
    const worker: ConversationSessionSummary = {
      ...sessions[0],
      id: "worker",
      title: "Fixture session",
      origin: "interactive",
      forked_from_session_id: "private-parent",
      orchestration: { role: "worker", leadId: "private-parent", name: "worker-fixture" },
    };
    const { rerender } = render(
      <SessionCatalog sessions={[worker]} workspaces={workspaces} selected="" onSelect={vi.fn()} />,
    );
    const row = screen.getByRole("button", { name: /Fixture session/ });
    expect(row).toHaveAccessibleName("Codex · Fixture session");

    const lead: ConversationSessionSummary = {
      ...sessions[0],
      id: "private-parent",
      title: "Visible Lead",
      orchestration: { role: "lead", workers: 1, paused: false },
    };
    rerender(
      <SessionCatalog
        sessions={[worker, lead]}
        workspaces={workspaces}
        selected=""
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /Fixture session/ })).toHaveAccessibleName(
      /Worker.*Visible Lead/,
    );
  });

  it("orders nested Workers by activity without the top-level pin partition", () => {
    const lead = row("lead", "main", {
      agent: "claude-code",
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const worker = (id: string, updated_at: string, pinned: boolean) =>
      row(id, "main", {
        title: id,
        updated_at,
        pinned,
        orchestration: { role: "worker", leadId: lead.id, name: id },
      });
    const old = worker("pinned", "2026-12-10", true);
    const recent = worker("recent", "2026-12-12", false);
    const { container } = render(
      <SessionCatalog
        sessions={[old, lead, recent]}
        workspaces={[repository[0]]}
        selected=""
        onSelect={vi.fn()}
      />,
    );
    const nested = container.querySelector<HTMLElement>('[data-lead-workers-group="lead"]')!;
    expect(
      Array.from(
        nested.querySelectorAll<HTMLElement>("[data-session-menu-row]"),
        (el) => el.dataset.directoryAnchor,
      ),
    ).toEqual(["session:recent", "session:pinned"]);
  });

  it("groups Workers under their Project Agent and persists collapse state across remounts", () => {
    const lead = row("lead-1", "main", {
      agent: "claude-code",
      title: "Release lead",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = row("worker-1", "main", {
      title: "API worker",
      orchestration: { role: "worker", leadId: "lead-1", name: "api" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const { container, unmount } = render(
      <SessionCatalog
        sessions={[lead, worker]}
        workspaces={[repository[0]]}
        selected=""
        onSelect={vi.fn()}
        locale="zh-CN"
      />,
    );
    expect(container.querySelector('[data-lead-workers-group="lead-1"]')).not.toBeNull();
    const toggle = screen.getByRole("button", { name: "收起 1 个 Worker" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(container.querySelector('[data-lead-workers-group="lead-1"]')).toBeNull();
    expect(screen.getByRole("button", { name: "展开 1 个 Worker" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    unmount();
    const remounted = render(
      <SessionCatalog
        sessions={[lead, worker]}
        workspaces={[repository[0]]}
        selected=""
        onSelect={vi.fn()}
        locale="zh-CN"
      />,
    );
    expect(remounted.container.querySelector('[data-lead-workers-group="lead-1"]')).toBeNull();
    expect(screen.getByRole("button", { name: "展开 1 个 Worker" })).toBeVisible();
  });

  it("keeps one Worker status visible and the existing Lead row as the team entry", () => {
    const lead = row("lead-1", "main", {
      title: "Release lead",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = row("worker-1", "main", {
      title: "API worker",
      orchestration: { role: "worker", leadId: lead.id, name: "api" },
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const onSelect = vi.fn();
    const props = {
      sessions: [lead, worker],
      workspaces: [repository[0]],
      selected: worker.id,
      locale: "en-US" as const,
      onSelect,
    };
    const { container, rerender } = render(
      <SessionCatalog {...props} pendingSessions={{ [worker.id]: true }} />,
    );
    const workerButton = screen.getByRole("button", { name: /API worker/ });
    const pending = interactionCopy["en-US"].pending;
    const running = sessionContinuationCopy("en-US").running;
    expect(within(workerButton).getByTitle(pending)).toBeVisible();
    expect(within(workerButton).queryByTitle(running)).not.toBeInTheDocument();
    expect(workerButton).toHaveAccessibleName(new RegExp(pending));

    const leadButton = screen.getByRole("button", { name: /Release lead.*Project Agent/ });
    expect(container.querySelector(`[data-lead-workers-group="${lead.id}"]`)).not.toContainElement(
      leadButton,
    );
    fireEvent.click(leadButton);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(lead.id);

    rerender(<SessionCatalog {...props} />);
    expect(within(workerButton).getByTitle(running)).toBeVisible();
    expect(within(workerButton).queryByTitle(pending)).not.toBeInTheDocument();
  });
});
