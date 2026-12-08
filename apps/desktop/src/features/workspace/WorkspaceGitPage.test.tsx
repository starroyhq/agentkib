// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import type {
  GitCommitPage,
  GitCommitSummary,
  GitWorkspaceSummary,
  WorkspaceSummary,
} from "@/core/types";
import { WorkspaceGitPage } from "./WorkspaceGitPage";
import { createIpcRegistrar } from "../../../electron/main/ipc/registrar";
import { RuntimeRequestError, type RuntimeHost } from "../../../electron/main/runtime-host";
import { ipcRenderer } from "../../../electron/preload/ipc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) =>
      structuredClone(await handlers.get(channel)!({}, ...args)),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
  },
}));

vi.mock("@/core/api", () => ({
  api: {
    workspaceGitSummary: vi.fn(),
    workspaceGitHistory: vi.fn(),
    gitCommitFiles: vi.fn(),
    gitDiff: vi.fn(),
  },
}));

const workspace = { id: "ws", name: "Repo", path: "/repo" } as WorkspaceSummary;
const summary: GitWorkspaceSummary = {
  repository_root: "/repo",
  worktree_root: "/repo",
  head: "main",
  ahead: 0,
  behind: 0,
  stash_count: 0,
  detached: false,
  refs: [],
  changes: [],
};
const commit = (oid: string, subject: string): GitCommitSummary => ({
  oid,
  parents: [],
  subject,
  author_name: "Dev",
  authored_at: "2026-09-01T00:00:00Z",
  refs: [],
});
const page = (commits: GitCommitSummary[], next_cursor?: string): GitCommitPage => ({
  commits,
  next_cursor,
  repository_fingerprint: "fp",
});

function renderPage(subview?: Parameters<typeof WorkspaceGitPage>[0]["subview"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceGitPage workspace={workspace} subview={subview} />
    </QueryClientProvider>,
  );
}

describe("WorkspaceGitPage data loading", () => {
  beforeAll(async () => {
    await initializeI18n("en-US");
    // jsdom 没有实现元素滚动。
    window.Element.prototype.scrollTo ??= () => undefined;
  });
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("does not request history for a directory that is not a Git repository", async () => {
    vi.mocked(api.workspaceGitSummary).mockResolvedValue(undefined as never);
    renderPage();
    await waitFor(() => expect(api.workspaceGitSummary).toHaveBeenCalledOnce());
    await waitFor(() => expect(document.querySelector("[aria-busy]")).toBeNull());
    expect(api.workspaceGitHistory).not.toHaveBeenCalled();
  });

  it("fetches the next history page once and reuses cached pages when going back", async () => {
    vi.mocked(api.workspaceGitSummary).mockResolvedValue(summary);
    vi.mocked(api.workspaceGitHistory).mockImplementation(async (_id, query) =>
      query?.cursor === "page-2"
        ? page([commit("b".repeat(40), "Second page commit")])
        : page([commit("a".repeat(40), "First page commit")], "page-2"),
    );
    renderPage();
    expect(await screen.findByText("First page commit")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: tr("git.nextPage") }));
    expect(await screen.findByText("Second page commit")).toBeTruthy();
    expect(api.workspaceGitHistory).toHaveBeenLastCalledWith(
      "ws",
      expect.objectContaining({ cursor: "page-2" }),
    );

    fireEvent.click(screen.getByRole("button", { name: tr("git.previousPage") }));
    expect(await screen.findByText("First page commit")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: tr("git.nextPage") }));
    expect(await screen.findByText("Second page commit")).toBeTruthy();
    expect(api.workspaceGitHistory).toHaveBeenCalledTimes(2);
  });

  it("returns to the first page when foreground refresh detects a rewritten ref", async () => {
    let rewritten = false;
    vi.mocked(api.workspaceGitSummary).mockImplementation(async () => ({
      ...summary,
      head_oid: (rewritten ? "d" : "a").repeat(40),
    }));
    vi.mocked(api.workspaceGitHistory).mockImplementation(async (_id, query) => {
      // 模拟 force-push：刷新后历史只剩一页。
      if (rewritten) return page([commit("d".repeat(40), "Rewritten history")]);
      return query?.cursor === "page-2"
        ? page([commit("b".repeat(40), "Second page commit")])
        : page([commit("a".repeat(40), "First page commit")], "page-2");
    });
    renderPage();
    expect(await screen.findByText("First page commit")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: tr("git.nextPage") }));
    expect(await screen.findByText("Second page commit")).toBeTruthy();

    rewritten = true;
    vi.mocked(api.workspaceGitHistory).mockClear();
    expect(screen.queryByRole("button", { name: tr("common.refresh") })).toBeNull();
    fireEvent.focus(window);
    expect(await screen.findByText("Rewritten history")).toBeTruthy();
    expect(api.workspaceGitHistory).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.workspaceGitHistory).mock.calls[0][1]?.cursor).toBeUndefined();
  });

  it("offers retry only on failure and removes it after a successful read", async () => {
    vi.mocked(api.workspaceGitSummary)
      .mockRejectedValueOnce(new Error("Cannot read Git"))
      .mockResolvedValue(summary);
    vi.mocked(api.workspaceGitHistory).mockResolvedValue(page([commit("a".repeat(40), "Commit")]));
    renderPage();

    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: tr("git.retry") }));
    expect(await screen.findByText("Commit")).toBeTruthy();
    expect(screen.queryByRole("button", { name: tr("git.retry") })).toBeNull();
  });

  it("keeps the cached summary and resumes polling after runtime admission fills", async () => {
    vi.useFakeTimers();
    try {
      const busy = new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: { detail: REMOTE_ERROR_CODES.queueFull, stage: "not-dispatched" },
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce(summary)
        .mockRejectedValueOnce(busy)
        .mockRejectedValueOnce(busy)
        .mockRejectedValueOnce(busy)
        .mockResolvedValue({ ...summary, head: "recovered-branch" });
      const registrar = createIpcRegistrar({
        assertTrustedRenderer: () => {},
        runtime: () => ({ request }) as unknown as RuntimeHost,
      });
      registrar.forward("agentkib:test:git-summary", "workspace.gitSummary");
      vi.mocked(api.workspaceGitSummary).mockImplementation(() =>
        ipcRenderer.invoke("agentkib:test:git-summary"),
      );
      vi.mocked(api.workspaceGitHistory).mockResolvedValue(page([]));
      renderPage();
      const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      await advance(0);
      expect(screen.getByText("main")).toBeTruthy();

      await advance(15_000);
      expect(request).toHaveBeenCalledTimes(2);
      await advance(150);
      expect(request).toHaveBeenCalledTimes(3);
      await advance(300);
      expect(request).toHaveBeenCalledTimes(4);
      expect(screen.getByText("main")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();

      await advance(15_000);
      expect(request).toHaveBeenCalledTimes(5);
      expect(screen.getByText("recovered-branch")).toBeTruthy();
    } finally {
      cleanup();
      handlers.clear();
      vi.useRealTimers();
    }
  });

  it("recovers on the next poll when a cold summary exhausts its busy retries", async () => {
    vi.useFakeTimers();
    try {
      const busy = new Error(REMOTE_ERROR_CODES.queueFull);
      vi.mocked(api.workspaceGitSummary)
        .mockRejectedValueOnce(busy)
        .mockRejectedValueOnce(busy)
        .mockRejectedValueOnce(busy)
        .mockResolvedValue({ ...summary, head: "recovered-branch" });
      vi.mocked(api.workspaceGitHistory).mockResolvedValue(page([]));
      renderPage();
      const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      await advance(0);
      expect(api.workspaceGitSummary).toHaveBeenCalledTimes(1);
      await advance(450);
      expect(api.workspaceGitSummary).toHaveBeenCalledTimes(3);
      expect(api.workspaceGitHistory).not.toHaveBeenCalled();
      await advance(14_999);
      expect(api.workspaceGitSummary).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(api.workspaceGitSummary).toHaveBeenCalledTimes(4);
      expect(screen.getByText("recovered-branch")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("stops polling when the cold summary fails permanently", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.workspaceGitSummary).mockRejectedValue(new Error("Cannot read Git"));
      renderPage();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(api.workspaceGitSummary).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert")).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("does not move the highlight to another commit when a filter hides the one being viewed (U167)", async () => {
    const first = commit("a".repeat(40), "First commit");
    const viewed = commit("b".repeat(40), "Viewed commit");
    vi.mocked(api.workspaceGitSummary).mockResolvedValue(summary);
    vi.mocked(api.workspaceGitHistory).mockImplementation(async (_id, options) =>
      (options as { author?: string } | undefined)?.author ? page([first]) : page([first, viewed]),
    );
    vi.mocked(api.gitCommitFiles).mockResolvedValue([]);
    renderPage();
    fireEvent.click(await screen.findByRole("option", { name: /Viewed commit/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Back to Git/ }));
    expect(
      (await screen.findByRole("option", { name: /Viewed commit/ })).getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.change(screen.getByRole("textbox", { name: "Author" }), {
      target: { value: "someone" },
    });
    await waitFor(() => expect(screen.queryByRole("option", { name: /Viewed commit/ })).toBeNull());
    const firstAfterFilter = await screen.findByRole("option", { name: /First commit/ });
    expect(screen.queryByRole("option", { name: /Viewed commit/ })).toBeNull();
    expect(firstAfterFilter.getAttribute("aria-selected")).toBe("false");
  });

  it("keeps the chosen commit when paging: the new page highlights nothing, the old one restores it (U167)", async () => {
    vi.mocked(api.workspaceGitSummary).mockResolvedValue(summary);
    vi.mocked(api.workspaceGitHistory).mockImplementation(async (_id, query) =>
      query?.cursor === "page-2"
        ? page([commit("c".repeat(40), "Second page commit")])
        : page(
            [commit("a".repeat(40), "First commit"), commit("b".repeat(40), "Chosen commit")],
            "page-2",
          ),
    );
    vi.mocked(api.gitCommitFiles).mockResolvedValue([]);
    renderPage();
    const selected = (name: RegExp) =>
      screen.getByRole("option", { name }).getAttribute("aria-selected");
    fireEvent.click(await screen.findByRole("option", { name: /Chosen commit/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Back to Git/ }));
    await screen.findByRole("option", { name: /Chosen commit/ });
    expect(selected(/Chosen commit/)).toBe("true");
    // Fetched, then cached: neither turn of the page picks its first commit.
    for (let turn = 0; turn < 2; turn++) {
      fireEvent.click(screen.getByRole("button", { name: tr("git.nextPage") }));
      await screen.findByRole("option", { name: /Second page commit/ });
      expect(selected(/Second page commit/)).toBe("false");
      fireEvent.click(screen.getByRole("button", { name: tr("git.previousPage") }));
      await screen.findByRole("option", { name: /Chosen commit/ });
      expect(selected(/Chosen commit/)).toBe("true");
      expect(selected(/First commit/)).toBe("false");
    }
  });

  it("loads commit files and the commit diff for a commit subview", async () => {
    const oid = "c".repeat(40);
    vi.mocked(api.workspaceGitSummary).mockResolvedValue(summary);
    vi.mocked(api.workspaceGitHistory).mockResolvedValue(page([commit(oid, "Detail commit")]));
    vi.mocked(api.gitCommitFiles).mockResolvedValue([{ status: "M", path: "src/app.ts" }]);
    vi.mocked(api.gitDiff).mockResolvedValue({
      patch: "",
      binary: false,
      submodule: false,
      encoding_lossy: false,
      truncated: false,
    });
    renderPage({ kind: "commit", oid });
    // 文件以目录树显示，叶子节点只显示文件名。
    expect(await screen.findByText("app.ts")).toBeTruthy();
    expect(api.gitCommitFiles).toHaveBeenCalledWith("ws", oid);
    await waitFor(() =>
      expect(api.gitDiff).toHaveBeenCalledWith("ws", { kind: "commit", oid, path: undefined }),
    );
  });
});
