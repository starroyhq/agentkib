import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionMenuCapabilitiesCache,
  SessionMenuCapabilitiesCacheProvider,
} from "@agentkib/session-ui";
import { ApiError, type ConversationSessionSummary } from "@agentkib/web-client";
import { SessionRowMenu } from "@/features/conversation/features/catalog/session-row-menu";
import { SessionCatalog } from "@/features/conversation/features/catalog/session-catalog";
import { useSession } from "@/features/conversation/web-session-context";
import { sessionCopyForSurface, sessionReason } from "@/features/conversation/session-copy";

vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: vi.fn(),
}));
const copy = sessionCopyForSurface("en-US", "web");
const client = {
  sessionCapabilities: vi.fn(),
  managedResumeCommand: vi.fn(),
  access: vi.fn(),
  live: vi.fn(),
  sessionAction: vi.fn(),
};
const context = { client, locale: "en-US", refresh: vi.fn(), dropDeletedSession: vi.fn() };
const summary = (agent: string, archived = false) =>
  ({
    id: "session",
    agent,
    title: "Synthetic session",
    workspace_id: "workspace",
    archived,
    sidechain: false,
    availability: "readable",
  }) as ConversationSessionSummary;
const missingHistory = {
  ...summary("claude-code"),
  continuation: {
    status: "outcome-unknown",
    executionLocation: null,
    reason: "claude-transcript-missing",
  },
} satisfies ConversationSessionSummary;
const features = (value: Record<string, { available: boolean; reason?: string }>) =>
  client.sessionCapabilities.mockResolvedValue({ sessionId: "session", features: value });
beforeEach(() => {
  for (const mock of [...Object.values(client), context.refresh, context.dropDeletedSession])
    mock.mockReset();
  client.access.mockResolvedValue({ status: "approved", bootId: "boot", csrfToken: "" });
  client.live.mockResolvedValue({ sessionId: "session", revision: 3, status: "idle" });
  client.sessionAction.mockResolvedValue({ accepted: true });
  vi.mocked(useSession).mockReturnValue(context as unknown as ReturnType<typeof useSession>);
});
afterEach(cleanup);
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));

describe("a session row's menu in the browser", () => {
  it("names an untitled session as its row does", () => {
    render(<SessionRowMenu session={{ ...summary("codex"), title: undefined }} />);
    expect(screen.getByRole("button", { name: copy.rowMenu })).toHaveAttribute(
      "title",
      "Untitled session",
    );
  });
  it("deletes after confirming and drops the row at once", async () => {
    features({ delete: { available: true } });
    render(<SessionRowMenu session={summary("codex")} />);
    await act(async () => {
      openMenu();
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
    expect(await screen.findByRole("dialog", { name: copy.deleteTitle })).toHaveTextContent(
      copy.deleteCodexDetail,
    );
    expect(client.sessionAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: copy.deleteConfirm }));
    await waitFor(() => expect(context.dropDeletedSession).toHaveBeenCalledWith("session"));
    expect(client.sessionAction).toHaveBeenCalledExactlyOnceWith(
      "delete",
      expect.objectContaining({ sessionId: "session", bootId: "boot", expectedRevision: 3 }),
      "codex",
    );
  });

  it.each([
    [
      "en-US",
      { role: "lead", workers: 2, reports: 1, paused: false },
      "This also stops it from being a Project Agent. 2 workers return to ordinary sessions (unstarted tasks are withdrawn), and 1 pending report is discarded.",
    ],
    [
      "en-US",
      { role: "lead", workers: 0, reports: 2, paused: false },
      "This also stops it from being a Project Agent, and 2 pending reports are discarded.",
    ],
    [
      "ja-JP",
      { role: "lead", workers: 1, reports: 2, paused: false },
      "プロジェクト Agent も解除され、ワーカー 1 件は通常の会話に戻ります（未実行のタスクは取り消されます）。未配信の報告 2 件は破棄されます。",
    ],
    [
      "ja-JP",
      { role: "lead", workers: 0, reports: 1, paused: false },
      "プロジェクト Agent も解除され、未配信の報告 1 件は破棄されます。",
    ],
    [
      "zh-CN",
      { role: "lead", workers: 3, reports: 2, paused: false },
      "同时取消项目 Agent，3 个 Worker 变回普通会话（未开跑的派活撤回），2 条待投汇报会丢弃。",
    ],
    [
      "zh-Hant",
      { role: "lead", workers: 1, reports: 0, paused: false },
      "同時取消專案 Agent，1 個 Worker 變回一般對話（尚未執行的派工會撤回）。",
    ],
    [
      "en-US",
      { role: "lead", workers: 2, reportsUnavailable: true, paused: false },
      "This also stops it from being a Project Agent.",
    ],
    ["zh-CN", { role: "lead", workers: 0, reports: 0, paused: false }, "同时取消项目 Agent。"],
    ["zh-Hant", { role: "lead", workers: 5, paused: false }, "同時取消專案 Agent。"],
    [
      "en-US",
      { role: "worker", leadId: "lead", name: "worker" },
      "It is also removed from its Project Agent.",
    ],
  ] as const)(
    "shows the %s deletion consequences for %j before submitting",
    async (locale, orchestration, consequence) => {
      const copy = sessionCopyForSurface(locale, "web");
      vi.mocked(useSession).mockReturnValue({ ...context, locale } as unknown as ReturnType<
        typeof useSession
      >);
      features({ delete: { available: true } });
      render(<SessionRowMenu session={{ ...summary("codex"), orchestration }} />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
      const dialog = await screen.findByRole("dialog", { name: copy.deleteTitle });
      expect(dialog).toHaveTextContent(copy.deleteCodexDetail);
      expect(within(dialog).getByText(consequence)).toBeVisible();
      expect(dialog).toHaveAccessibleDescription(`${copy.deleteCodexDetail} ${consequence}`);
      await waitFor(() =>
        expect(within(dialog).getByRole("button", { name: copy.cancel })).toHaveFocus(),
      );
      expect(
        within(dialog)
          .getAllByRole("button")
          .map((button) => button.textContent),
      ).toEqual([copy.cancel, copy.deleteConfirm]);
      expect(client.sessionAction).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      action: "rename",
      title: copy.rename,
      confirmLabel: copy.rename,
      menuLabel: copy.rename,
      code: "follower-operation-unverified",
      message: sessionReason("en-US", "follower-operation-unverified", "web").text,
    },
    {
      action: "delete",
      title: copy.deleteTitle,
      confirmLabel: copy.deleteConfirm,
      menuLabel: copy.delete,
      code: "codex-owner-busy",
      message: copy.deleteOwnerBusy,
    },
  ])("keeps the $action dialog open on failure and retries there", async (scenario) => {
    features({ [scenario.action]: { available: true } });
    client.sessionAction.mockRejectedValueOnce(new ApiError(409, scenario.code, "not-dispatched"));
    render(<SessionRowMenu session={summary("codex")} />);
    await act(async () => {
      openMenu();
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: scenario.menuLabel }));
    const dialog = await screen.findByRole("dialog", { name: scenario.title });
    const submit = within(dialog).getByRole("button", { name: scenario.confirmLabel });
    fireEvent.click(submit);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(scenario.message);
    expect(context.refresh).not.toHaveBeenCalled();
    expect(context.dropDeletedSession).not.toHaveBeenCalled();

    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(submit);
    await waitFor(() => expect(context.refresh).toHaveBeenCalledExactlyOnceWith(true));
    expect(client.sessionAction).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog", { name: scenario.title })).not.toBeInTheDocument();
  });

  it("keeps a Claude session without an archive item", async () => {
    features({ rename: { available: true }, delete: { available: true } });
    render(<SessionRowMenu session={summary("claude-code")} />);
    openMenu();
    await screen.findByRole("menuitem", { name: copy.delete });
    expect(screen.queryByRole("menuitem", { name: copy.archive })).not.toBeInTheDocument();
  });

  it("hides missing history from the catalog without deleting the session", async () => {
    const onRemovedFromList = vi.fn();
    client.sessionCapabilities.mockResolvedValue({
      sessionId: "session",
      reason: "claude-transcript-missing",
      features: { archive: { available: true }, delete: { available: false } },
    });
    client.sessionAction.mockResolvedValue({ accepted: true, completed: true, archived: true });
    render(<SessionRowMenu session={missingHistory} onRemovedFromList={onRemovedFromList} />);
    openMenu();
    const remove = await screen.findByRole("menuitem", { name: "Remove from list" });
    expect(screen.queryByRole("menuitem", { name: copy.archive })).not.toBeInTheDocument();
    fireEvent.click(remove);
    await waitFor(() => expect(onRemovedFromList).toHaveBeenCalledExactlyOnceWith("session"));
    expect(context.refresh).toHaveBeenCalledExactlyOnceWith(true);
    expect(context.dropDeletedSession).not.toHaveBeenCalled();
    expect(client.sessionAction).toHaveBeenCalledExactlyOnceWith(
      "archive",
      expect.objectContaining({ sessionId: "session", bootId: "boot", expectedRevision: 3 }),
      "claude-code",
    );
  });

  it("keeps the session selected if the host refuses to hide it", async () => {
    const onRemovedFromList = vi.fn();
    client.sessionCapabilities.mockResolvedValue({
      sessionId: "session",
      reason: "claude-transcript-missing",
      features: { archive: { available: true } },
    });
    client.sessionAction.mockRejectedValue(
      new ApiError(409, "operation-unavailable", "not-dispatched"),
    );
    render(<SessionRowMenu session={missingHistory} onRemovedFromList={onRemovedFromList} />);
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from list" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(client.sessionAction).toHaveBeenCalledTimes(1);
    expect(onRemovedFromList).not.toHaveBeenCalled();
    expect(context.dropDeletedSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      agent: "codex",
      reason: "follower-operation-unverified",
      deleteReason: "codex-owner-busy",
      deleteCopy: copy.deleteOwnerBusy,
    },
    {
      agent: "claude-code",
      reason: "claude-desktop-session",
      deleteReason: "claude-owner-busy",
      deleteCopy: copy.deleteClaudeOwnerBusy,
    },
  ])(
    "shows unavailable $agent actions as disabled labels",
    async ({ agent, reason, deleteReason, deleteCopy }) => {
      const unavailable = { available: false, reason };
      const supportsArchive = agent === "codex";
      features({
        rename: unavailable,
        ...(supportsArchive ? { archive: unavailable } : {}),
        delete: { available: false, reason: deleteReason },
      });
      render(<SessionRowMenu session={summary(agent)} />);
      await act(async () => openMenu());
      await screen.findByRole("menuitem", { name: copy.delete });
      for (const name of [copy.rename, ...(supportsArchive ? [copy.archive] : []), copy.delete]) {
        const item = screen.getByRole("menuitem", { name });
        expect(item).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(item);
      }
      expect(
        screen.queryByText(sessionReason("en-US", reason, "web").text),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(deleteCopy)).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(client.sessionAction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["claude-transcript-missing", true, true],
    ["claude-transcript-missing", false, false],
    [undefined, true, false],
  ])(
    "only offers Claude archive for missing history with permission (%s, %s)",
    async (reason, available, offered) => {
      client.sessionCapabilities.mockResolvedValue({
        sessionId: "session",
        reason,
        features: { archive: { available } },
      });
      render(<SessionRowMenu session={offered ? summary("claude-code") : missingHistory} />);
      await act(async () => openMenu());
      const name = /^(Archive|Remove from list)$/;
      if (offered)
        expect(await screen.findByRole("menuitem", { name })).not.toHaveAttribute("aria-disabled");
      else expect(screen.queryByRole("menuitem", { name })).not.toBeInTheDocument();
    },
  );

  it("is rendered beside the row, never inside its button", () => {
    render(
      <SessionCatalog
        sessions={[summary("codex")]}
        workspaces={[{ id: "workspace", name: "Workspace", path: "/synthetic" }]}
        selected=""
        onSelect={vi.fn()}
        locale="en-US"
        rowMenu={(row) => <SessionRowMenu session={row} />}
      />,
    );
    const menu = screen.getByRole("button", { name: copy.rowMenu });
    expect(menu).toHaveAccessibleDescription("Synthetic session");
    // A button inside the row's button would be invalid and unreachable.
    expect(menu.parentElement?.closest("button")).toBeNull();
    expect(menu.parentElement?.querySelectorAll(":scope > button")).toHaveLength(2);
  });

  it("opens the same read-only menu on right click and from the keyboard", async () => {
    const onSelect = vi.fn();
    render(
      <SessionCatalog
        sessions={[summary("codex")]}
        workspaces={[{ id: "workspace", name: "Workspace", path: "/synthetic" }]}
        selected=""
        onSelect={onSelect}
        locale="en-US"
        rowMenu={(row) => <SessionRowMenu session={row} sidebar />}
      />,
    );
    const row = screen.getByRole("button", { name: /Synthetic session/ });
    expect(fireEvent.contextMenu(row, { clientX: 91, clientY: 57 })).toBe(false);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      within(menu).getByRole("menuitem", { name: /Copy AgentKib session ID/ }),
    ).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
    expect(client.sessionCapabilities).not.toHaveBeenCalled();
  });

  it("reuses the currently open session's capabilities immediately without an extra request", () => {
    vi.mocked(useSession).mockReturnValue({
      ...context,
      selected: "session",
      capabilities: {
        sessionId: "session",
        executionMode: "codex-managed",
        status: "idle",
        features: {
          rename: { available: true },
          archive: { available: false, reason: "session-busy" },
          delete: { available: true },
        },
      },
    } as unknown as ReturnType<typeof useSession>);
    render(<SessionRowMenu session={summary("codex")} />);
    openMenu();
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("menuitem", { name: copy.archive })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(client.sessionCapabilities).not.toHaveBeenCalled();
  });

  it("keeps cached capabilities on reopen and refreshes silently in the background", async () => {
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    render(<SessionRowMenu session={summary("codex")} />);
    await act(async () => openMenu());
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    let settle!: (value: {
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }) => void;
    client.sessionCapabilities.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    openMenu();
    const rename = screen.getByRole("menuitem", { name: copy.rename });
    expect(rename).not.toHaveAttribute("aria-disabled");
    expect(rename).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () =>
      settle({
        sessionId: "session",
        features: { rename: { available: false }, delete: { available: true } },
      }),
    );
    expect(rename).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
      "aria-disabled",
    );
  });

  it("shows a trailing skeleton after 300ms on first capability load without graying out", async () => {
    vi.useFakeTimers();
    try {
      let settle!: (value: {
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }) => void;
      client.sessionCapabilities.mockReturnValueOnce(
        new Promise((resolve) => {
          settle = resolve;
        }),
      );
      render(<SessionRowMenu session={summary("codex")} />);
      openMenu();
      const rename = screen.getByRole("menuitem", { name: copy.rename });
      expect(rename).not.toHaveAttribute("aria-disabled", "true");
      expect(rename).toHaveAttribute("aria-busy", "true");
      expect(rename.querySelector("[data-menu-capability-skeleton]")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(rename.querySelector('[data-menu-capability-skeleton="true"]')).toBeInTheDocument();
      expect(rename).not.toHaveAttribute("aria-disabled", "true");
      await act(async () =>
        settle({ sessionId: "session", features: { rename: { available: true } } }),
      );
      expect(rename.querySelector("[data-menu-capability-skeleton]")).toBeNull();
      expect(rename).not.toHaveAttribute("aria-busy");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["zh-CN", "读取失败", "重试"],
    ["zh-Hant", "讀取失敗", "重試"],
    ["en-US", "Failed to load", "Retry"],
    ["ja-JP", "読み込み失敗", "再試行"],
  ] as const)(
    "shows a localized failure row with keyboard-reachable Retry in %s and recovers on Enter",
    async (locale, failedText, retryText) => {
      const user = userEvent.setup();
      const localCopy = sessionCopyForSurface(locale, "web");
      vi.mocked(useSession).mockReturnValue({ ...context, locale } as unknown as ReturnType<
        typeof useSession
      >);
      client.sessionCapabilities.mockRejectedValueOnce(new Error("network down"));
      render(<SessionRowMenu session={summary("codex")} />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: localCopy.rowMenu }));
      });
      const menu = screen.getByRole("menu");
      expect(within(menu).getByRole("alert")).toHaveTextContent(failedText);
      const retryItem = within(menu).getByRole("menuitem", { name: new RegExp(retryText) });
      const rename = within(menu).getByRole("menuitem", { name: localCopy.rename });
      expect(rename).not.toHaveAttribute("aria-disabled", "true");

      act(() => menu.focus());
      await user.keyboard("{ArrowDown}");
      expect(retryItem).toHaveFocus();

      client.sessionCapabilities.mockResolvedValueOnce({
        sessionId: "session",
        features: { rename: { available: true } },
      });
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      const openMenu = screen.getByRole("menu");
      expect(openMenu).toBeInTheDocument();
      expect(openMenu.contains(document.activeElement)).toBe(true);
      expect(rename).not.toHaveAttribute("aria-disabled");
    },
  );

  it("does not reuse cached capabilities when Web access bootId changes", async () => {
    const cache = createSessionMenuCapabilitiesCache();
    vi.mocked(useSession).mockReturnValue({
      ...context,
      access: {
        status: "approved",
        bootId: "boot-1",
        device: { id: "dev-1", organize: true },
      },
    } as unknown as ReturnType<typeof useSession>);
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    const view = render(
      <SessionMenuCapabilitiesCacheProvider value={cache}>
        <SessionRowMenu session={summary("codex")} />
      </SessionMenuCapabilitiesCacheProvider>,
    );
    openMenu();
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    vi.mocked(useSession).mockReturnValue({
      ...context,
      access: {
        status: "approved",
        bootId: "boot-2",
        device: { id: "dev-1", organize: true },
      },
    } as unknown as ReturnType<typeof useSession>);
    client.sessionCapabilities.mockReturnValueOnce(new Promise(() => {}));
    view.rerender(
      <SessionMenuCapabilitiesCacheProvider value={cache}>
        <SessionRowMenu session={summary("codex")} />
      </SessionMenuCapabilitiesCacheProvider>,
    );
    openMenu();
    expect(screen.getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("shows pin disabled when pinningAvailable is false and hides it when pinningAvailable is omitted", () => {
    const first = render(
      <SessionRowMenu session={{ ...summary("codex"), pinned: false, pinningAvailable: false }} />,
    );
    openMenu();
    const disabledPin = screen.getByRole("menuitem", { name: "Pin session" });
    expect(disabledPin).toHaveAttribute("aria-disabled", "true");
    first.unmount();

    render(<SessionRowMenu session={{ ...summary("codex"), pinned: false }} />);
    openMenu();
    expect(screen.queryByRole("menuitem", { name: /pin session/i })).not.toBeInTheDocument();
  });

  it("omits Copy resume command for a Devin session on paired Web", async () => {
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
    try {
      vi.mocked(useSession).mockReturnValue({
        ...context,
        access: {
          status: "approved",
          bootId: "boot",
          device: { id: "dev-1", organize: true },
        },
      } as unknown as ReturnType<typeof useSession>);
      features({
        rename: { available: true },
        delete: { available: false, reason: "unsupported-operation" },
      });
      render(<SessionRowMenu session={summary("devin")} sidebar />);
      await act(async () => openMenu());
      expect(await screen.findByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(
        screen.getByRole("menuitem", { name: /Copy AgentKib session ID/ }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("menuitem", { name: "Copy resume command" }),
      ).not.toBeInTheDocument();
      expect(client.managedResumeCommand).not.toHaveBeenCalled();
    } finally {
      if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
